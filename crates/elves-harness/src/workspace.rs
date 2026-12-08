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
use futures_util::{StreamExt, stream};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt};

use super::{ApiError, HarnessAuthorization, WebState};

mod fs_policy;
pub(super) mod live;
pub(super) mod preview;

use fs_policy::{
    EntryTarget, StrictWorkspacePathKind, canonical_target_allowed, classify_entry, is_link,
    open_local, probe_strict_workspace_kind, resolve_branch_dir, safe_local_path,
    tracked_local_target,
};

const MAX_STATUS_BYTES: usize = 2 * 1024 * 1024;
const MAX_FILES: usize = 2_000;
const MAX_PATHS_EXIST_BATCH: usize = 64;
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
const MAX_SEARCH_DIRECTORIES: usize = 20_000;
const MAX_SEARCH_ENTRIES: usize = 200_000;
const SEARCH_TIMEOUT: Duration = Duration::from_secs(30);
// 用户选择方案 A：行内 `@` 工作区文件/目录模糊检索常量与缓存预算。
const MENTION_SEARCH_DEFAULT_LIMIT: usize = 60;
const MENTION_SEARCH_MAX_LIMIT: usize = 100;
const MENTION_SEARCH_REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
const MENTION_INDEX_BUILD_TIMEOUT: Duration = Duration::from_secs(4);
const MENTION_SCAN_MIN_TIMEOUT: Duration = Duration::from_millis(1_500);
const MENTION_GIT_LS_TIMEOUT: Duration = Duration::from_millis(3_500);
const MENTION_GIT_STATUS_TIMEOUT: Duration = Duration::from_millis(1_200);
const MAX_MENTION_INDEX_CACHE_ROOTS: usize = 8;
const MENTION_INDEX_CACHE_TTL: Duration = Duration::from_secs(9);
const MAX_MENTION_GIT_LS_BYTES: usize = 8 * 1024 * 1024;
const MAX_MENTION_BFS_DIRECTORIES: usize = 15_000;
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
                        svg.map(|raw| {
                            format!("data:image/svg+xml;base64,{}", STANDARD.encode(raw))
                        })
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
            ChangeDiffClass::ImageUnsupported("文件内容不是受支持的 PNG、JPEG、GIF、WebP 或 ICO 图片。")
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

pub(super) async fn context_value(
    state: &WebState,
    device: crate::Device,
    payload: Value,
) -> Result<Value, ApiError> {
    let authorization = state.controller.authorization(device, None);
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    // 新建会话只读取所选项目的真实分支；继续由原生项目身份确定目录，不接受客户端传入 cwd。
    let cwd = super::workspace_context(state, &payload, &authorization).await?;
    let result = tokio::time::timeout(REQUEST_TIMEOUT, async {
        let root = resolve_workspace_root(cwd, &authorization).await?;
        let git = branch_metadata(&root, &authorization).await;
        Ok::<_, ApiError>(json!({"ok": true, "root": display_project_path(&root), "git": git}))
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
    payload: Value,
) -> Result<Value, ApiError> {
    let authorization = state.controller.authorization(device, None);
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let if_revision = requested_revision(&payload)?;
    let all_repositories = match payload.get("allRepositories") {
        None => false,
        Some(Value::Bool(value)) => *value,
        Some(_) => return Err(ApiError::new(400, "多仓库读取选项无效")),
    };
    let cwd = super::workspace_context(state, &payload, &authorization).await?;
    let result = tokio::time::timeout(REQUEST_TIMEOUT, async {
        let (live, fresh) = live_options(&payload)?;
        if live {
            let root = resolve_workspace_root(cwd.clone(), &authorization).await?;
            return state
                .controller
                .workspace_changes
                .read(
                    root.clone(),
                    format!("list:{all_repositories}"),
                    fresh,
                    std::sync::Arc::downgrade(&state.controller),
                    || async {
                        if all_repositories {
                            state
                                .controller
                                .workspace_changes
                                .repositories(root)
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
    result.as_object_mut().unwrap().extend(metadata);
    Ok(result)
}

pub(super) async fn change_value(
    state: &WebState,
    device: crate::Device,
    payload: Value,
) -> Result<Value, ApiError> {
    let authorization = state.controller.authorization(device, None);
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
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
    let cwd = super::workspace_context(state, &payload, &authorization).await?;
    let result = tokio::time::timeout(REQUEST_TIMEOUT, async {
        let (live, fresh) = live_options(&payload)?;
        let live_root = if live {
            Some(resolve_workspace_root(cwd.clone(), &authorization).await?)
        } else {
            None
        };
        let key = serde_json::to_string(&("detail", &repository, &section, &path)).unwrap();
        let read = || async {
            let workspace_root = if repository.is_some() {
                Some(resolve_workspace_root(cwd.clone(), &authorization).await?)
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
                .workspace_changes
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
    Ok(no_store(browse_workspace_value(&state, device, payload, false).await?))
}

pub(super) async fn file(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    Ok(no_store(browse_workspace_value(&state, device, payload, true).await?))
}

pub(super) async fn open_browser(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    let authorization = state
        .controller
        .authorization(device, Some("openFileInBrowser"));
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let requested = payload
        .get("path")
        .and_then(Value::as_str)
        .filter(|path| !path.trim().is_empty() && path.len() <= 16 * 1024)
        .ok_or_else(|| ApiError::new(400, "文件路径无效"))?
        .to_owned();
    let path_base = parse_path_base(&payload)?;
    let mut identity = payload.clone();
    if let Some(obj) = identity.as_object_mut() {
        obj.remove("pathBase");
    }
    let (cwd, context) = super::workspace_file_context(&state, &identity, &authorization).await?;
    let target = tokio::time::timeout(REQUEST_TIMEOUT, async {
        let (root, path) = resolve_file_target_with_base(
            cwd,
            &context,
            &requested,
            false,
            path_base,
            &authorization,
        )
        .await?;
        tokio::task::spawn_blocking(move || local_browser_file_url(&root, &path))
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
        let pending = permit.commit(|| start_system_browser(&target).map_err(anyhow::Error::from))?;
        Ok::<_, anyhow::Error>(pending.wait_foreground())
    })
    .await
    .map_err(|_| ApiError::new(503, "无法启动系统默认浏览器"))?
    .map_err(super::authorization_error)?;
    Ok(no_store(json!({"ok": true, "foreground": outcome.foreground})))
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
    reqwest::Url::from_file_path(root.join(relative))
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
        if guard.len() >= DISK_FILE_CAPS_CACHE_MAX_ENTRIES && !guard.contains_key(&key)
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
        Err(error) if matches!(error.code, 403 | 404 | 422) => Ok(empty_file_capabilities()),
        Err(error) => Err(error),
    }
}

// 用户要求（UI-005）：会话、文件与变更三处右键菜单按真实能力隐藏不适用项。
// 本只读接口返回对象能力布尔值（不返回正文或本机路径），变更项同时区分“Git 差异预览能力”与“磁盘原件访问能力”。
pub(super) async fn file_capabilities_value(
    state: &WebState,
    device: crate::Device,
    payload: Value,
) -> Result<Value, ApiError> {
    let authorization = state.controller.authorization(device, None);
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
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
        .filter(|path| !path.trim().is_empty() && path.len() <= 16 * 1024 && !path.contains('\0'))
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
            let cwd = super::workspace_context(state, &identity, &authorization).await?;
            let repo = match async {
                if let Some(repo_path) = &repository {
                    let workspace_root = resolve_workspace_root(cwd, &authorization).await?;
                    repository_in_workspace(&workspace_root, repo_path, &authorization).await
                } else {
                    Repository::discover(cwd, authorization.clone()).await
                }
            }
            .await
            {
                Ok(repo) => repo,
                Err(error) if matches!(error.code, 403 | 404 | 409 | 422) => {
                    return Ok::<_, ApiError>(empty_file_capabilities());
                }
                Err(error) => return Err(error),
            };
            let repo_root = repo.root.clone();
            let rel = requested.clone();
            // 并行执行 Git 差异可预览判定与磁盘原件能力探测，缩短变更项右键响应耗时。
            let (preview_res, disk_res) = tokio::join!(
                repo.change_can_preview(&requested, &section),
                tokio::task::spawn_blocking(move || probe_disk_capabilities_json(&repo_root, &rel))
            );
            let can_preview = match preview_res {
                Ok(value) => value,
                Err(error) if matches!(error.code, 403 | 404 | 409 | 422) => false,
                Err(error) => return Err(error),
            };
            let mut disk = disk_res.map_err(|_| ApiError::new(503, "无法确认文件能力"))??;
            // 变更列表的「打开文件 / 独立窗口打开」取决于 Git 差异可读性（文本或图片 <= 4 MiB），
            // 与磁盘原件是否存在及原件自身格式能力分开计算。
            disk["canPreview"] = json!(can_preview);
            return Ok(disk);
        }

        let (cwd, context) = super::workspace_file_context(state, &identity, &authorization).await?;
        let (root, relative, outside_workspace) = match resolve_file_target_with_scope(
            cwd,
            &context,
            &requested,
            false,
            path_base,
            &authorization,
        )
        .await
        {
            Ok(target) => target,
            // 含 .. 越界、.git、工作区根路径、WSL 越界等均统一返回无可用磁盘能力，避免前端回退到乐观静态规则。
            Err(error) if matches!(error.code, 400 | 403 | 404 | 422) => {
                return Ok(empty_file_capabilities());
            }
            Err(error) => return Err(error),
        };
        let rel_for_quote = relative.clone();
        let mut caps = tokio::task::spawn_blocking(move || probe_disk_capabilities_json(&root, &relative))
            .await
            .map_err(|_| ApiError::new(503, "无法确认文件能力"))??;
        if let Some(obj) = caps.as_object_mut() {
            // OPT-011：向右键菜单权威透出工作区内外边界与工作区根相对路径（项目外严禁返回路径防泄漏），
            // 解决 Git 子目录会话正文链接相对路径基准错位及目录/文件区分问题。
            obj.insert("outsideWorkspace".into(), json!(outside_workspace));
            if !outside_workspace && obj.get("exists") == Some(&Value::Bool(true)) && !rel_for_quote.is_empty() {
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
            Err(error) if error.code == 403 && is_absolute_workspace_path(&effective) => {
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
        cancelled,
        deadline,
    )
    .map(|(results, _)| results)
}

fn evaluate_paths_exist_batch_with_options(
    workspace_root: &Path,
    harness_roots: Vec<PathBuf>,
    classified: Vec<(String, ClassifiedPathExistTarget)>,
    // 本机客户端可查看本机任意位置的文件（见 local_unrestricted_target），正文里的外部绝对路径据此确认存在；其他设备为 false。
    local_unrestricted: bool,
    include_directories: bool,
    cancelled: &AtomicBool,
    deadline: Instant,
) -> Result<(serde_json::Map<String, Value>, serde_json::Map<String, Value>), ApiError> {
    // 对齐 harness_file_target 语义：先保留逻辑 raw_root 用于前缀匹配，再一次性预规范化 canonical_root，
    // 既避免 64 条循环中重复 canonicalize，又杜绝引擎目录含软链/Junction 时正反双向漂移。
    let prepared_harness_roots: Vec<(PathBuf, Option<PathBuf>)> = if include_directories {
        Vec::new()
    } else {
        harness_roots
            .into_iter()
            .map(|raw_root| {
                let canonical = std::fs::canonicalize(&raw_root)
                    .ok()
                    .filter(|canon| canon.is_dir() && is_allowed_local_or_same_wsl(&raw_root, canon));
                (raw_root, canonical)
            })
            .collect()
    };
    let canonical_workspace_root = if include_directories {
        std::fs::canonicalize(workspace_root)
            .ok()
            .filter(|canon| canon.is_dir())
    } else {
        None
    };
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
            // 用户/产品约束：开启 includeDirectories 时仅允许探测当前工作区物理根内的常规文件与目录，
            // 复用严格相对路径、符号链接逃逸拒绝与 `.git` 拒绝规则，绝不落入外部路径或引擎目录。
            let kind = match target {
                ClassifiedPathExistTarget::Workspace(relative) => {
                    canonical_workspace_root.as_deref().and_then(|canon_root| {
                        probe_strict_workspace_kind(workspace_root, canon_root, &relative)
                    })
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
                open_local(workspace_root, &relative).is_ok_and(|file| file.is_some())
            }
            ClassifiedPathExistTarget::ExternalAbsolute(effective) => {
                let mut matched = false;
                for (raw_root, canonical_root) in &prepared_harness_roots {
                    match project_relative_path(raw_root, &effective, false) {
                        Ok(relative) => {
                            if let Some(canonical) = canonical_root {
                                matched = open_local(canonical, &relative)
                                    .is_ok_and(|file| file.is_some());
                            }
                            break;
                        }
                        Err(error) if error.code == 403 => continue,
                        Err(_) => break,
                    }
                }
                if !matched && local_unrestricted {
                    matched = local_unrestricted_target(workspace_root, &effective)
                        .and_then(|(root, name)| open_local(&root, &name))
                        .is_ok_and(|file| file.is_some());
                }
                matched
            }
            ClassifiedPathExistTarget::Invalid => false,
        };
        map.insert(requested, Value::Bool(exists));
    }
    Ok((map, kinds))
}

// 用户选择方案 2：正文隐式文件引用批量存在性校验接口（只读），避免把无协议网址、示例路径或不存在的外部路径误标为本地文件链接。
// 严格复用工作区根与所属引擎目录边界及 open_local 重解析点/常规文件校验，仅返回 path -> bool 布尔映射，不返回正文或本机路径；
// 并通过有界排队信号量（将工作区根、引擎目录探测与阻塞磁盘检查一并限流，避免 429 触发前端 3 倍重试与全站线路熔断）、
// Drop 取消守卫及 15s deadline 防止大批量或并发取消造成阻塞池放大。
pub(super) async fn paths_exist_value(
    state: &WebState,
    device: crate::Device,
    payload: Value,
) -> Result<Value, ApiError> {
    let authorization = state.controller.authorization(device, None);
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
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
            .filter(|value| {
                !value.trim().is_empty() && value.len() <= 16 * 1024 && !value.contains('\0')
            })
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
    let (results, kinds) = tokio::time::timeout(PATHS_EXIST_TIMEOUT, async {
        // 先获取有界排队许可再执行 git/WSL/磁盘探测；排队超时或通道关闭时返回应用层 503，
        // 避免返回 429 触发前端 WS->HTTP->次通道 3 倍重试及全站线路 15-60s 熔断。
        let permit = state
            .controller
            .workspace_paths_exist_slots
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| ApiError::new(503, "路径存在性校验繁忙，请稍后重试"))?;
        let (cwd, context) = super::workspace_file_context(state, &identity, &authorization).await?;
        let workspace_root = match resolve_workspace_root(cwd.clone(), &authorization).await {
            Ok(root) => root,
            // 对齐 resolve_file_target_with_base / file_capabilities_value：工作区根不可解析时直接返回全 false，绝不落入引擎目录。
            Err(error) if matches!(error.code, 403 | 404 | 422) => {
                let mut map = serde_json::Map::with_capacity(unique_paths.len());
                for requested in unique_paths {
                    map.insert(requested, Value::Bool(false));
                }
                return Ok::<_, ApiError>((map, serde_json::Map::new()));
            }
            // Git 10s 超时归口为应用层 503，在 HTTP 路径命中 featureReadFailure，避免慢仓库触发次通道重试与全站线路熔断。
            Err(error) if error.code == 504 => return Err(ApiError::new(503, error.message)),
            Err(error) => return Err(error),
        };
        let (classified, needs_harness_roots) =
            classify_paths_exist_targets(&cwd, &workspace_root, unique_paths, path_base);
        // 工作区已解析成功时，引擎目录查询（含 WSL 子进程探测）任意失败均降级为空列表，避免单条外部示例路径毒死整批工作区文件。
        let harness_roots = if needs_harness_roots && !include_directories {
            super::preferences::harness_file_roots(&context)
                .await
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let cancelled = Arc::new(AtomicBool::new(false));
        let _cancel_guard = CancelGuard(cancelled.clone());
        let local_unrestricted = is_local_desktop(&authorization);
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            evaluate_paths_exist_batch_with_options(
                &workspace_root,
                harness_roots,
                classified,
                local_unrestricted,
                include_directories,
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
    Ok(no_store(
        paths_exist_value(&state, device, payload).await?,
    ))
}

#[derive(Clone, Debug)]
struct MentionIndexEntry {
    path: String,
    path_lower: String,
    name: String,
    name_lower: String,
    is_dir: bool,
    depth: usize,
}

#[derive(Clone, Debug)]
struct MentionChangeSet {
    exact: HashMap<String, String>,
    /// `--untracked-files=normal` 返回的未跟踪目录前缀（不含尾 `/`），用于标记其下全部文件/目录为新增变更。
    untracked_dirs: Vec<String>,
}

impl MentionChangeSet {
    fn empty() -> Self {
        Self {
            exact: HashMap::new(),
            untracked_dirs: Vec::new(),
        }
    }

    fn status_for(&self, path: &str) -> Option<&str> {
        if let Some(status) = self.exact.get(path) {
            return Some(status.as_str());
        }
        for dir in &self.untracked_dirs {
            if path == dir
                || (path.len() > dir.len()
                    && path.starts_with(dir.as_str())
                    && path.as_bytes()[dir.len()] == b'/')
            {
                return Some("A");
            }
        }
        None
    }
}

#[derive(Clone, Debug)]
struct MentionIndexSnapshot {
    loaded_at: Instant,
    last_used: Instant,
    watch_generation: Option<u64>,
    entries: Arc<Vec<MentionIndexEntry>>,
    truncated: bool,
    changes: Arc<MentionChangeSet>,
}

/// 工作区 `@` 行内文件/目录检索短 TTL 内存索引缓存：
/// 最多缓存 8 个工作区根、TTL 9 秒，并绑定 `workspace_changes` generation 变化即时失效。
#[derive(Default)]
pub(crate) struct MentionIndexCache {
    entries: std::sync::Mutex<HashMap<PathBuf, MentionIndexSnapshot>>,
}

impl MentionIndexCache {
    fn get(&self, root: &Path, watch_generation: Option<u64>) -> Option<MentionIndexSnapshot> {
        let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let valid = map.get(root).is_some_and(|snapshot| {
            snapshot.loaded_at.elapsed() < MENTION_INDEX_CACHE_TTL
                && snapshot.watch_generation == watch_generation
        });
        if !valid {
            map.remove(root);
            return None;
        }
        let snapshot = map.get_mut(root)?;
        snapshot.last_used = Instant::now();
        Some(snapshot.clone())
    }

    fn insert(&self, root: PathBuf, snapshot: MentionIndexSnapshot) {
        let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, item| item.loaded_at.elapsed() < MENTION_INDEX_CACHE_TTL);
        if !map.contains_key(&root) && map.len() >= MAX_MENTION_INDEX_CACHE_ROOTS {
            if let Some(oldest) = map
                .iter()
                .min_by_key(|(_, item)| item.last_used)
                .map(|(key, _)| key.clone())
            {
                map.remove(&oldest);
            }
        }
        map.insert(root, snapshot);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MentionSearchItem {
    path: String,
    name: String,
    kind: &'static str,
    changed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    change_status: Option<String>,
}

fn is_mention_skipped_directory(name: &str) -> bool {
    is_search_skipped_directory(name)
        || matches!(
            name.to_ascii_lowercase().as_str(),
            ".venv" | "venv" | "__pycache__" | ".gradle" | ".next" | "coverage" | "out" | "tmp"
        )
}

fn canonical_within_workspace_no_git(canonical_root: &Path, canonical_target: &Path) -> bool {
    if !canonical_target.starts_with(canonical_root) {
        return false;
    }
    canonical_target
        .strip_prefix(canonical_root)
        .ok()
        .is_some_and(|rel| {
            !rel.components().any(|comp| {
                matches!(comp, std::path::Component::Normal(name) if name.eq_ignore_ascii_case(".git"))
            })
        })
}

fn make_mention_entry(path: String, is_dir: bool) -> MentionIndexEntry {
    let name = path.rsplit('/').next().unwrap_or(&path).to_owned();
    let depth = path.bytes().filter(|&b| b == b'/').count();
    let path_lower = path.to_ascii_lowercase();
    let name_lower = name.to_ascii_lowercase();
    MentionIndexEntry {
        path,
        path_lower,
        name,
        name_lower,
        is_dir,
        depth,
    }
}

struct MentionIndexBuild {
    entries: Vec<MentionIndexEntry>,
    limit_truncated: bool,
    timed_out: bool,
    cancelled: bool,
}

impl MentionIndexBuild {
    fn truncated(&self) -> bool {
        self.limit_truncated || self.timed_out || self.cancelled
    }

    fn timed_out_or_cancelled(&self) -> bool {
        self.timed_out || self.cancelled
    }
}

/// 处理 `git ls-files -z --cached --others --exclude-standard` 字节流：
/// 严格校验每个条目及父目录位于 `canonical_root` 常规文件/目录边界内（排除 `.git` 与工作区外软链接），
/// 并在内存中补全父目录条目；显式区分受限上限截断与超时/取消中途退出，防止残缺索引写入缓存。
fn index_from_git_ls_files(
    root: &Path,
    bytes: &[u8],
    input_truncated: bool,
    cancelled: &AtomicBool,
    deadline: Instant,
) -> Result<MentionIndexBuild, ApiError> {
    let canonical_root = std::fs::canonicalize(root)
        .map_err(|_| ApiError::new(404, "项目目录不存在或无法读取"))?;
    let bytes = if input_truncated {
        &bytes[..bytes
            .iter()
            .rposition(|byte| *byte == 0)
            .map_or(0, |index| index + 1)]
    } else {
        bytes
    };
    let mut entries = Vec::new();
    let mut seen_paths = HashSet::new();
    // 缓存父目录安全校验结果（路径 -> 是否合法且在工作区内），避免对共享父目录重复 stat/canonicalize。
    let mut parent_allowed: HashMap<String, bool> = HashMap::new();
    let mut limit_truncated = input_truncated;
    let mut timed_out = false;
    let mut is_cancelled = false;

    let check_parent_chain = |rel_path: &str,
                              parent_allowed: &mut HashMap<String, bool>,
                              seen_paths: &mut HashSet<String>,
                              entries: &mut Vec<MentionIndexEntry>,
                              limit_truncated: &mut bool|
     -> bool {
        let mut dirs_to_check = Vec::new();
        let mut cursor = rel_path;
        while let Some((parent, _)) = cursor.rsplit_once('/') {
            if let Some(&ok) = parent_allowed.get(parent) {
                if !ok {
                    return false;
                }
                break;
            }
            dirs_to_check.push(parent);
            cursor = parent;
        }
        // 从浅到深校验父目录
        for parent in dirs_to_check.into_iter().rev() {
            let full = root.join(parent);
            let allowed = match std::fs::symlink_metadata(&full) {
                Ok(meta) if is_link(&meta) => {
                    match (std::fs::metadata(&full), std::fs::canonicalize(&full)) {
                        (Ok(target_meta), Ok(canon)) => {
                            target_meta.is_dir()
                                && canonical_within_workspace_no_git(&canonical_root, &canon)
                        }
                        _ => false,
                    }
                }
                Ok(meta) => meta.is_dir(),
                Err(_) => false,
            };
            parent_allowed.insert(parent.to_owned(), allowed);
            if !allowed {
                return false;
            }
            if seen_paths.insert(parent.to_owned()) {
                if entries.len() < MAX_MENTION_INDEX_ENTRIES {
                    entries.push(make_mention_entry(parent.to_owned(), true));
                } else {
                    *limit_truncated = true;
                }
            }
        }
        true
    };

    for (idx, record) in bytes.split(|&b| b == 0).enumerate() {
        if record.is_empty() {
            continue;
        }
        if idx % 256 == 0 {
            if cancelled.load(Ordering::Acquire) {
                is_cancelled = true;
                break;
            }
            if Instant::now() >= deadline {
                timed_out = true;
                break;
            }
        }
        if entries.len() >= MAX_MENTION_INDEX_ENTRIES {
            limit_truncated = true;
            break;
        }
        let Ok(raw_path) = std::str::from_utf8(record) else {
            continue;
        };
        let path = raw_path.trim_end_matches('/');
        if !safe_relative_path(path) {
            continue;
        }
        if !check_parent_chain(
            path,
            &mut parent_allowed,
            &mut seen_paths,
            &mut entries,
            &mut limit_truncated,
        ) {
            continue;
        }
        let full = root.join(path);
        let Ok(meta) = std::fs::symlink_metadata(&full) else {
            continue;
        };
        let is_dir = if is_link(&meta) {
            let (Ok(target_meta), Ok(canon)) = (std::fs::metadata(&full), std::fs::canonicalize(&full))
            else {
                continue;
            };
            if !canonical_within_workspace_no_git(&canonical_root, &canon) {
                continue;
            }
            if target_meta.is_dir() {
                true
            } else if target_meta.is_file() {
                false
            } else {
                continue;
            }
        } else if meta.is_dir() {
            true
        } else if meta.is_file() {
            false
        } else {
            continue;
        };
        if seen_paths.insert(path.to_owned()) {
            if entries.len() < MAX_MENTION_INDEX_ENTRIES {
                entries.push(make_mention_entry(path.to_owned(), is_dir));
            } else {
                limit_truncated = true;
                break;
            }
        }
    }
    Ok(MentionIndexBuild {
        entries,
        limit_truncated,
        timed_out,
        cancelled: is_cancelled,
    })
}

/// 非 Git 工作区或 `git ls-files` 失败时的 BFS 扫描兜底：
/// 跳过 `is_mention_skipped_directory`，上限 15,000 目录 / 80,000 条目，严格拒绝工作区外软链接与 `.git`；
/// 显式区分上限截断与超时/取消中途退出。
fn index_from_bfs_scan(
    root: &Path,
    cancelled: &AtomicBool,
    deadline: Instant,
) -> Result<MentionIndexBuild, ApiError> {
    let canonical_root = std::fs::canonicalize(root)
        .map_err(|_| ApiError::new(404, "项目目录不存在或无法读取"))?;
    let mut pending = VecDeque::from([String::new()]);
    let mut visited_dirs = HashSet::from([canonical_root.clone()]);
    let mut entries = Vec::new();
    let mut directories_scanned = 0usize;
    let mut limit_truncated = false;
    let mut timed_out = false;
    let mut is_cancelled = false;

    'scan: while let Some(relative) = pending.pop_front() {
        if cancelled.load(Ordering::Acquire) {
            is_cancelled = true;
            break;
        }
        if Instant::now() >= deadline {
            timed_out = true;
            break;
        }
        if directories_scanned >= MAX_MENTION_BFS_DIRECTORIES {
            limit_truncated = true;
            break;
        }
        directories_scanned += 1;
        let dir_path = if relative.is_empty() {
            root.to_path_buf()
        } else {
            root.join(&relative)
        };
        let read_dir = match std::fs::read_dir(&dir_path) {
            Ok(iter) => iter,
            Err(_) if relative.is_empty() => {
                return Err(ApiError::new(404, "项目目录不存在或无法读取"));
            }
            Err(_) => continue,
        };
        for item in read_dir {
            if cancelled.load(Ordering::Acquire) {
                is_cancelled = true;
                break 'scan;
            }
            if Instant::now() >= deadline {
                timed_out = true;
                break 'scan;
            }
            if entries.len() >= MAX_MENTION_INDEX_ENTRIES {
                limit_truncated = true;
                break 'scan;
            }
            let Ok(entry) = item else {
                continue;
            };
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
            let entry_path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&entry_path) else {
                continue;
            };
            if is_link(&meta) {
                let (Ok(target_meta), Ok(canon)) = (
                    std::fs::metadata(&entry_path),
                    std::fs::canonicalize(&entry_path),
                ) else {
                    continue;
                };
                if !canonical_within_workspace_no_git(&canonical_root, &canon) {
                    continue;
                }
                if target_meta.is_dir() {
                    if is_mention_skipped_directory(&name) {
                        continue;
                    }
                    entries.push(make_mention_entry(child.clone(), true));
                    if visited_dirs.insert(canon) {
                        pending.push_back(child);
                    }
                } else if target_meta.is_file() {
                    entries.push(make_mention_entry(child, false));
                }
            } else if meta.is_dir() {
                if is_mention_skipped_directory(&name) {
                    continue;
                }
                entries.push(make_mention_entry(child.clone(), true));
                if let Ok(canon) = std::fs::canonicalize(&entry_path) {
                    if canonical_within_workspace_no_git(&canonical_root, &canon)
                        && visited_dirs.insert(canon)
                    {
                        pending.push_back(child);
                    }
                }
            } else if meta.is_file() {
                entries.push(make_mention_entry(child, false));
            }
        }
    }
    Ok(MentionIndexBuild {
        entries,
        limit_truncated,
        timed_out,
        cancelled: is_cancelled,
    })
}

fn parse_mention_change_statuses(bytes: &[u8], input_truncated: bool) -> MentionChangeSet {
    let bytes = if input_truncated {
        &bytes[..bytes
            .iter()
            .rposition(|byte| *byte == 0)
            .map_or(0, |index| index + 1)]
    } else {
        bytes
    };
    let mut exact = HashMap::new();
    let mut untracked_dirs = Vec::new();
    let mut records = bytes.split(|&b| b == 0);
    while let Some(record) = records.next() {
        if record.len() < 4 || record[2] != b' ' {
            continue;
        }
        let x = record[0];
        let y = record[1];
        let renamed = matches!(x, b'R' | b'C') || matches!(y, b'R' | b'C');
        if renamed && records.next().is_none() {
            break;
        }
        let Ok(raw_path) = std::str::from_utf8(&record[3..]) else {
            continue;
        };
        if x == b'?' && y == b'?' {
            if let Some(dir) = raw_path.strip_suffix('/') {
                if safe_relative_path(dir) {
                    exact.entry(dir.to_owned()).or_insert_with(|| "A".to_owned());
                    untracked_dirs.push(dir.to_owned());
                }
            } else if safe_relative_path(raw_path) {
                exact
                    .entry(raw_path.to_owned())
                    .or_insert_with(|| "A".to_owned());
            }
            continue;
        }
        if !safe_relative_path(raw_path) {
            continue;
        }
        let status = if x == b'U' || y == b'U' || matches!([x, y], [b'A', b'A'] | [b'D', b'D']) {
            "U".to_owned()
        } else if y != b' ' && y != b'!' {
            char::from(y).to_string()
        } else if x != b' ' && x != b'!' {
            char::from(x).to_string()
        } else {
            continue;
        };
        exact.entry(raw_path.to_owned()).or_insert(status);
    }
    MentionChangeSet {
        exact,
        untracked_dirs,
    }
}

async fn load_mention_change_set(
    state: &WebState,
    root: &Path,
    is_git_repo: bool,
    timeout: Duration,
    authorization: &HarnessAuthorization,
) -> MentionChangeSet {
    if let Some(hot) = state.controller.workspace_changes.hot_change_statuses(root).await {
        return MentionChangeSet {
            exact: hot,
            untracked_dirs: Vec::new(),
        };
    }
    if !is_git_repo || timeout.is_zero() {
        return MentionChangeSet::empty();
    }
    let output = tokio::time::timeout(
        timeout,
        git(
            root,
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=normal",
                "--ignore-submodules=all",
            ],
            MAX_STATUS_BYTES,
            authorization,
        ),
    )
    .await;
    match output {
        Ok(Ok(out)) if out.success || out.truncated => {
            parse_mention_change_statuses(&out.bytes, out.truncated)
        }
        _ => MentionChangeSet::empty(),
    }
}

/// 子序列模糊打分（大小写已小写化）；命中返回 `Some(bonus)`（0..=40），未命中返回 `None`。
fn subsequence_fuzzy_bonus(target: &str, query: &str) -> Option<i32> {
    let mut q_chars = query.chars();
    let mut current = q_chars.next()?;
    let mut prev_matched = false;
    let mut prev_sep = true;
    let mut bonus = 0i32;
    for ch in target.chars() {
        if ch == current {
            if prev_matched {
                bonus += 4;
            }
            if prev_sep {
                bonus += 6;
            }
            prev_matched = true;
            match q_chars.next() {
                Some(next) => current = next,
                None => return Some(bonus.min(40)),
            }
        } else {
            prev_matched = false;
        }
        prev_sep = matches!(ch, '/' | '-' | '_' | '.');
    }
    None
}

/// 非空查询打分（大小写不敏感）：
/// 精确 basename(600+) > basename 前缀(500) > basename 子串(400+) > 路径段前缀(300) > 路径子串(200) > 子序列模糊(100..=140)，
/// Git 变更项小额加分(+25，小于档位间隔 100)，确保排序稳定且高相关度优先。
fn score_mention_entry(entry: &MentionIndexEntry, query_lower: &str, changed: bool) -> Option<i32> {
    let base_score = if entry.name_lower == query_lower {
        if entry.path_lower == query_lower {
            650
        } else {
            600
        }
    } else if entry.path_lower == query_lower {
        650
    } else if entry.name_lower.starts_with(query_lower) {
        500
    } else if let Some(pos) = entry.name_lower.find(query_lower) {
        let boundary_bonus = if pos > 0
            && entry.name_lower[..pos]
                .chars()
                .next_back()
                .is_some_and(|c| matches!(c, '-' | '_' | '.'))
        {
            15
        } else {
            0
        };
        400 + boundary_bonus
    } else if entry.path_lower.starts_with(query_lower)
        || entry
            .path_lower
            .find(query_lower)
            .is_some_and(|pos| pos > 0 && entry.path_lower.as_bytes()[pos - 1] == b'/')
        || (!query_lower.contains('/')
            && entry
                .path_lower
                .split('/')
                .any(|seg| seg.starts_with(query_lower)))
    {
        300
    } else if entry.path_lower.contains(query_lower) {
        200
    } else {
        100 + subsequence_fuzzy_bonus(&entry.path_lower, query_lower)?
    };
    Some(base_score + if changed { 25 } else { 0 })
}

fn select_mention_items(
    entries: &[MentionIndexEntry],
    changes: &MentionChangeSet,
    query: &str,
    limit: usize,
) -> (Vec<MentionSearchItem>, bool) {
    let normalized_query = query.trim().replace('\\', "/");
    let query_clean = normalized_query
        .strip_prefix("./")
        .filter(|rest| !rest.is_empty())
        .unwrap_or(&normalized_query);

    if query_clean.is_empty() {
        // 空查询：优先 Git 变更项，再输出工作区顶层目录与顶层文件，最后按浅层级补足。
        let mut ranked: Vec<(u8, usize, bool, usize)> = entries
            .iter()
            .enumerate()
            .map(|(idx, entry)| {
                let is_changed = changes.status_for(&entry.path).is_some();
                let group = if is_changed {
                    0u8
                } else if entry.depth == 0 && entry.is_dir {
                    1u8
                } else if entry.depth == 0 {
                    2u8
                } else {
                    3u8
                };
                (group, entry.depth, !entry.is_dir, idx)
            })
            .collect();
        let total = ranked.len();
        let cmp = |a: &(u8, usize, bool, usize), b: &(u8, usize, bool, usize)| {
            a.0.cmp(&b.0)
                .then_with(|| a.1.cmp(&b.1))
                .then_with(|| a.2.cmp(&b.2))
                .then_with(|| entries[a.3].path_lower.cmp(&entries[b.3].path_lower))
        };
        if ranked.len() > limit {
            ranked.select_nth_unstable_by(limit, cmp);
            ranked.truncate(limit);
        }
        ranked.sort_by(cmp);
        let items = ranked
            .into_iter()
            .map(|(_, _, _, idx)| {
                let entry = &entries[idx];
                let status = changes.status_for(&entry.path).map(str::to_owned);
                MentionSearchItem {
                    path: entry.path.clone(),
                    name: entry.name.clone(),
                    kind: if entry.is_dir { "directory" } else { "file" },
                    changed: status.is_some(),
                    change_status: status,
                }
            })
            .collect();
        return (items, total > limit);
    }

    let query_lower = query_clean.to_ascii_lowercase();
    let mut scored: Vec<(i32, usize, usize, usize)> = Vec::new();
    for (idx, entry) in entries.iter().enumerate() {
        let changed = changes.status_for(&entry.path).is_some();
        if let Some(score) = score_mention_entry(entry, &query_lower, changed) {
            scored.push((score, entry.depth, entry.path.len(), idx));
        }
    }
    let total = scored.len();
    let cmp = |a: &(i32, usize, usize, usize), b: &(i32, usize, usize, usize)| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| entries[a.3].path_lower.cmp(&entries[b.3].path_lower))
    };
    if scored.len() > limit {
        scored.select_nth_unstable_by(limit, cmp);
        scored.truncate(limit);
    }
    scored.sort_by(cmp);
    let items = scored
        .into_iter()
        .map(|(_, _, _, idx)| {
            let entry = &entries[idx];
            let status = changes.status_for(&entry.path).map(str::to_owned);
            MentionSearchItem {
                path: entry.path.clone(),
                name: entry.name.clone(),
                kind: if entry.is_dir { "directory" } else { "file" },
                changed: status.is_some(),
                change_status: status,
            }
        })
        .collect();
    (items, total > limit)
}

fn finalize_mention_index_build(
    state: &WebState,
    root: PathBuf,
    watch_generation: Option<u64>,
    build: MentionIndexBuild,
    changes: MentionChangeSet,
) -> Result<(PathBuf, MentionIndexSnapshot), ApiError> {
    if build.timed_out_or_cancelled() {
        if build.entries.is_empty() {
            return Err(ApiError::new(
                503,
                if build.cancelled && !build.timed_out {
                    "工作区文件检索已取消，请稍后重试"
                } else {
                    "工作区文件检索超时，请稍后重试"
                },
            ));
        }
        // 超时或取消导致的残缺索引严禁写入 9 秒缓存，仅在已有部分条目时返回受限响应。
        let now = Instant::now();
        return Ok((
            root,
            MentionIndexSnapshot {
                loaded_at: now,
                last_used: now,
                watch_generation,
                entries: Arc::new(build.entries),
                truncated: true,
                changes: Arc::new(changes),
            },
        ));
    }
    let truncated = build.truncated();
    let now = Instant::now();
    let snapshot = MentionIndexSnapshot {
        loaded_at: now,
        last_used: now,
        watch_generation,
        entries: Arc::new(build.entries),
        truncated,
        changes: Arc::new(changes),
    };
    state
        .controller
        .workspace_mention_index
        .insert(root.clone(), snapshot.clone());
    Ok((root, snapshot))
}

// 用户选择方案 A：行内 `@` 工作区文件/目录模糊检索接口（只读），严格限制于当前会话/项目物理工作区根内部，
// 绝不回退引擎目录或暴露工作区外软链接；经短 TTL + workspace_changes generation 缓存与 4 并发信号量保护热路径性能。
pub(super) async fn mention_search_value(
    state: &WebState,
    device: crate::Device,
    payload: Value,
) -> Result<Value, ApiError> {
    let authorization = state.controller.authorization(device, None);
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let obj = payload
        .as_object()
        .ok_or_else(|| ApiError::new(400, "工作区检索参数无效"))?;
    if obj
        .keys()
        .any(|key| !matches!(key.as_str(), "threadId" | "projectId" | "query" | "limit"))
    {
        return Err(ApiError::new(400, "工作区检索包含不支持的参数"));
    }
    let query = match obj.get("query") {
        None => String::new(),
        Some(Value::String(s)) if s.len() <= 256 && !s.contains('\0') => s.clone(),
        Some(_) => return Err(ApiError::new(400, "工作区检索关键词无效")),
    };
    let limit = match obj.get("limit") {
        None => MENTION_SEARCH_DEFAULT_LIMIT,
        Some(value) => value
            .as_u64()
            .map(|n| (n.min(MENTION_SEARCH_MAX_LIMIT as u64) as usize).max(1))
            .ok_or_else(|| ApiError::new(400, "工作区检索数量上限无效"))?,
    };
    let mut identity = serde_json::Map::new();
    if let Some(value) = obj.get("threadId") {
        identity.insert("threadId".into(), value.clone());
    }
    if let Some(value) = obj.get("projectId") {
        identity.insert("projectId".into(), value.clone());
    }
    let identity = Value::Object(identity);
    super::workspace_identity(&identity)?;

    let request_deadline = Instant::now() + MENTION_SEARCH_REQUEST_TIMEOUT;
    let (root, snapshot) = tokio::time::timeout(MENTION_SEARCH_REQUEST_TIMEOUT, async {
        let cwd = super::workspace_context(state, &identity, &authorization).await?;
        let root = match resolve_workspace_root(cwd, &authorization).await {
            Ok(root) => root,
            Err(error) if error.code == 504 => return Err(ApiError::new(503, error.message)),
            Err(error) => return Err(error),
        };
        let watch_generation = state
            .controller
            .workspace_changes
            .current_generation(&root)
            .await;
        if let Some(cached) = state
            .controller
            .workspace_mention_index
            .get(&root, watch_generation)
        {
            return Ok::<_, ApiError>((root, cached));
        }
        let permit = state
            .controller
            .workspace_mention_search_slots
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| ApiError::new(503, "工作区文件检索繁忙，请稍后重试"))?;
        let watch_generation = state
            .controller
            .workspace_changes
            .current_generation(&root)
            .await;
        if let Some(cached) = state
            .controller
            .workspace_mention_index
            .get(&root, watch_generation)
        {
            return Ok((root, cached));
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        let _cancel_guard = CancelGuard(cancelled.clone());

        let root_for_marker = root.clone();
        let is_git_repo = tokio::task::spawn_blocking(move || has_repository_marker(&root_for_marker))
            .await
            .unwrap_or(false);

        // 并行执行 `git ls-files` 与 `load_mention_change_set`，并为后续 `spawn_blocking` 扫描循环
        // 独立保留至少 `MENTION_SCAN_MIN_TIMEOUT` (1500ms) 的有效时间预算（不超过请求总超时）。
        let remaining_before_git = request_deadline.saturating_duration_since(Instant::now());
        let git_budget = remaining_before_git.saturating_sub(MENTION_SCAN_MIN_TIMEOUT);
        let git_ls_timeout = MENTION_GIT_LS_TIMEOUT.min(git_budget);
        let git_status_timeout = MENTION_GIT_STATUS_TIMEOUT.min(git_budget);

        let git_ls_fut = async {
            if is_git_repo && !git_ls_timeout.is_zero() {
                match tokio::time::timeout(
                    git_ls_timeout,
                    git(
                        &root,
                        &["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
                        MAX_MENTION_GIT_LS_BYTES,
                        &authorization,
                    ),
                )
                .await
                {
                    Ok(Ok(out)) if out.success || out.truncated => {
                        Some((out.bytes, out.truncated))
                    }
                    _ => None,
                }
            } else {
                None
            }
        };
        let changes_fut = load_mention_change_set(
            state,
            &root,
            is_git_repo,
            git_status_timeout,
            &authorization,
        );
        let (git_ls_result, changes) = tokio::join!(git_ls_fut, changes_fut);

        let now = Instant::now();
        let remaining_for_scan = request_deadline.saturating_duration_since(now);
        let scan_deadline = now + remaining_for_scan.min(MENTION_INDEX_BUILD_TIMEOUT);

        let root_for_scan = root.clone();
        let cancelled_for_scan = cancelled.clone();
        let build = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            if let Some((bytes, input_truncated)) = git_ls_result {
                index_from_git_ls_files(
                    &root_for_scan,
                    &bytes,
                    input_truncated,
                    &cancelled_for_scan,
                    scan_deadline,
                )
            } else {
                index_from_bfs_scan(&root_for_scan, &cancelled_for_scan, scan_deadline)
            }
        })
        .await
        .map_err(|_| ApiError::new(503, "工作区文件索引构建失败"))??;

        finalize_mention_index_build(state, root, watch_generation, build, changes)
    })
    .await
    .map_err(|_| ApiError::new(503, "工作区文件检索超时，请稍后重试"))??;

    let (items, result_truncated) =
        select_mention_items(&snapshot.entries, &snapshot.changes, &query, limit);
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    Ok(json!({
        "ok": true,
        "root": display_project_path(&root),
        "query": query,
        "truncated": snapshot.truncated || result_truncated,
        "items": items,
    }))
}

pub(super) async fn mention_search(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    Ok(no_store(
        mention_search_value(&state, device, payload).await?,
    ))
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
    let authorization = state.controller.authorization(device, None);
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let payload = json!({"threadId": thread_id});
    let (cwd, context) = super::workspace_file_context(&state, &payload, &authorization).await?;
    let result = tokio::time::timeout(REQUEST_TIMEOUT, async {
        let (root, path) =
            resolve_file_target(cwd, &context, &requested, false, &authorization).await?;
        tokio::task::spawn_blocking(move || {
            let side = read_local(&root, &path)?;
            if !side.exists() {
                return Err(ApiError::new(404, "文件不存在或已被删除"));
            }
            if side.is_unsupported() {
                return Err(ApiError::new(422, "目录或操作系统特殊文件不能在浏览器中打开"));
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
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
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
    payload: Value,
    content: bool,
) -> Result<Value, ApiError> {
    let authorization = state.controller.authorization(device, None);
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let revision = requested_revision(&payload)?;
    let requested = payload.get("path").and_then(Value::as_str).unwrap_or("");
    let query = payload
        .get("query")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    if payload.get("path").is_some_and(|value| !value.is_string()) || requested.len() > 16 * 1024 {
        return Err(ApiError::new(400, "文件路径无效"));
    }
    if payload.get("query").is_some_and(|value| !value.is_string()) || query.len() > 256 {
        return Err(ApiError::new(400, "文件搜索条件无效"));
    }
    let (cwd, context) = super::workspace_file_context(state, &payload, &authorization).await?;
    let result = tokio::time::timeout(REQUEST_TIMEOUT, async {
        let (root, path, outside_workspace) = resolve_file_target_with_scope(
            cwd,
            &context,
            requested,
            !content,
            PathBase::WorkspaceRoot,
            &authorization,
        )
        .await?;
        let (mut value, root, branch_directory) = tokio::task::spawn_blocking(move || {
            let mut value = if content {
                project_file_content(&root, &path)?
            } else if !query.trim().is_empty() {
                project_search(&root, &query)?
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
        Ok::<_, ApiError>(value)
    })
    .await
    .map_err(|_| ApiError::new(504, "读取项目文件超时，请重试"))??;
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    revision_payload(result, revision)
}

fn display_project_path(path: &Path) -> String {
    let path = path.to_string_lossy();
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        return format!("//{}", unc.replace('\\', "/"));
    }
    path.strip_prefix(r"\\?\")
        .unwrap_or(&path)
        .replace('\\', "/")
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
    let base = display_project_path(cwd);
    let base = base.trim_end_matches(['/', '\\']);
    if relative.is_empty() {
        base.to_owned()
    } else {
        format!("{base}/{relative}")
    }
}

pub(super) async fn resolve_file_target(
    cwd: PathBuf,
    context: &Value,
    requested: &str,
    allow_root: bool,
    authorization: &HarnessAuthorization,
) -> Result<(PathBuf, String), ApiError> {
    resolve_file_target_with_base(
        cwd,
        context,
        requested,
        allow_root,
        PathBase::WorkspaceRoot,
        authorization,
    )
    .await
}

pub(super) async fn resolve_file_target_with_base(
    cwd: PathBuf,
    context: &Value,
    requested: &str,
    allow_root: bool,
    base: PathBase,
    authorization: &HarnessAuthorization,
) -> Result<(PathBuf, String), ApiError> {
    resolve_file_target_with_scope(cwd, context, requested, allow_root, base, authorization)
        .await
        .map(|(root, path, _)| (root, path))
}

/// 解析目标文件并权威返回 `(逻辑根, 相对路径, 是否位于当前工作区外)`。
/// 仅命中当前会话项目工作区 `project_relative_path` 时 `outside_workspace == false`；
/// 落入所属引擎目录（`harness_file_target`）或本机无限制兜底（`local_unrestricted_target`）均为 `true`。
pub(super) async fn resolve_file_target_with_scope(
    cwd: PathBuf,
    context: &Value,
    requested: &str,
    allow_root: bool,
    base: PathBase,
    authorization: &HarnessAuthorization,
) -> Result<(PathBuf, String, bool), ApiError> {
    let effective = match base {
        PathBase::WorkspaceRoot => requested.to_owned(),
        PathBase::SessionCwd => resolve_relative_against_cwd(&cwd, requested),
    };
    let root = resolve_workspace_root(cwd, authorization).await?;
    match project_relative_path(&root, &effective, allow_root) {
        Ok(path) => return Ok((root, path, false)),
        // 文件树仍以会话项目为根；仅外部文件引用扩展到所属引擎目录。
        Err(error) if error.code == 403 && !allow_root => {}
        Err(error) => return Err(error),
    }
    let local_desktop = is_local_desktop(authorization);
    // 本机客户端的兜底不依赖引擎目录：引擎目录探测失败（如实例身份变化）时仍可继续查看本机文件；其他设备照常返回错误。
    let roots = match super::preferences::harness_file_roots(context).await {
        Ok(roots) => roots,
        Err(_) if local_desktop => Vec::new(),
        Err(error) => return Err(error),
    };
    tokio::task::spawn_blocking(move || match harness_file_target(&roots, &effective) {
        Err(error) if local_desktop && error.code == 403 => {
            local_unrestricted_target(&root, &effective).map(|(r, p)| (r, p, true))
        }
        Ok((r, p)) => Ok((r, p, true)),
        Err(error) => Err(error),
    })
    .await
    .map_err(|_| ApiError::new(503, "无法确认会话引擎文件路径"))?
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
    let candidate = root.join(&normalized);
    let canonical_target = std::fs::canonicalize(&candidate)
        .map_err(|_| ApiError::new(404, "工作区引用目标不存在或无法读取"))?;
    if !canonical_target.starts_with(canonical_root) {
        return Err(ApiError::new(403, "符号链接目标位于当前工作区外，已拒绝原位引用"));
    }
    if canonical_target
        .strip_prefix(canonical_root)
        .ok()
        .is_none_or(|rel| {
            rel.components().any(|comp| {
                matches!(comp, std::path::Component::Normal(name) if name.eq_ignore_ascii_case(".git"))
            })
        })
    {
        return Err(ApiError::new(403, "不允许引用 .git 内部元数据路径"));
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
    tokio::task::spawn_blocking(move || {
        let canonical_root = std::fs::canonicalize(&root)
            .map_err(|_| ApiError::new(404, "当前工作区目录不存在或无法读取"))?;
        resolve_strict_workspace_target_sync(&root, &canonical_root, &relative, Some(allow_dir))
    })
    .await
    .map_err(|_| ApiError::new(503, "校验工作区引用路径失败"))?
}

/// 用户选择方案 A：Codex 工作区提及批量严格解析器（单次 `resolve_workspace_root` + 单次 `spawn_blocking`）：
/// - `expected_is_dir == None` 时允许常规文件或目录，`Some(true/false)` 严格匹配目录或常规文件；
/// - 全部目标严格校验位于 `canonical_root` 内且不在 `.git` 内；单条不存在或越界时静默跳过不阻断整批发送。
pub(super) async fn resolve_strict_workspace_targets_batch(
    cwd: PathBuf,
    items: Vec<(String, Option<bool>)>,
    authorization: &HarnessAuthorization,
) -> Result<Vec<(String, PathBuf)>, ApiError> {
    if items.is_empty() {
        return Ok(Vec::new());
    }
    let root = resolve_workspace_root(cwd, authorization).await?;
    tokio::task::spawn_blocking(move || {
        let canonical_root = std::fs::canonicalize(&root)
            .map_err(|_| ApiError::new(404, "当前工作区目录不存在或无法读取"))?;
        let mut resolved = Vec::with_capacity(items.len());
        for (rel, expected_is_dir) in items {
            if let Ok(full_path) =
                resolve_strict_workspace_target_sync(&root, &canonical_root, &rel, expected_is_dir)
            {
                resolved.push((rel, full_path));
            }
        }
        Ok::<_, ApiError>(resolved)
    })
    .await
    .map_err(|_| ApiError::new(503, "批量校验工作区引用路径失败"))?
}

// 是否为 Elves 本机客户端设备。判定与 lib.rs 中其他本机专属能力一致：固定的桌面设备密钥标识，
// 其令牌在每次授权分发（prepare_dispatch）时已与本机登记的设备核对；远程设备的密钥标识来自远程访问密钥，不会相同。
fn is_local_desktop(authorization: &HarnessAuthorization) -> bool {
    authorization.device.key_id == super::desktop::DEVICE_KEY_ID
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
            Err(error) if error.code == 403 => continue,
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
    Ok(display_project_path(&super::preferences::wsl_path(
        distribution,
        &linux,
    )?))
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
            path = display_project_path(&super::preferences::wsl_path(&distribution, &path)?);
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
    let mut root_name = display_project_path(root);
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
    let path = if relative.is_empty() {
        root.to_owned()
    } else {
        safe_local_path(root, relative)?
    };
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
    Ok(
        json!({"ok": true, "root": display_project_path(root), "path": relative,
        "files": files, "truncated": truncated}),
    )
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

fn project_search(root: &Path, query: &str) -> Result<Value, ApiError> {
    let query = query.trim().to_lowercase();
    let started = Instant::now();
    let mut files = Vec::new();
    // 常规目录与符号链接目录分队列遍历，仅在出栈准备 read_dir 时登记 visited_dirs：
    // 确保任意深度的项目常规目录严格优先于浅层符号链接（避免 latest -> releases/v2 抢占原路径搜索结果）。
    let mut regular_pending = vec![(PathBuf::new(), std::fs::canonicalize(root).ok())];
    let mut linked_pending: Vec<(PathBuf, Option<PathBuf>)> = Vec::new();
    let mut visited_dirs = HashSet::new();
    let mut directories_scanned = 0usize;
    let mut entries_scanned = 0usize;
    let mut truncated = false;
    'search: while let Some((relative, canonical_self)) =
        regular_pending.pop().or_else(|| linked_pending.pop())
    {
        if let Some(canonical) = canonical_self
            && !visited_dirs.insert(canonical)
        {
            continue;
        }
        if directories_scanned >= MAX_SEARCH_DIRECTORIES || started.elapsed() >= SEARCH_TIMEOUT {
            truncated = true;
            break;
        }
        directories_scanned += 1;
        let directory = root.join(&relative);
        let entries = match std::fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(_) if relative.as_os_str().is_empty() => {
                return Err(ApiError::new(404, "项目目录不存在或无法读取"));
            }
            Err(_) => continue,
        };
        for entry in entries {
            entries_scanned += 1;
            if entries_scanned > MAX_SEARCH_ENTRIES || started.elapsed() >= SEARCH_TIMEOUT {
                truncated = true;
                break 'search;
            }
            let entry = match entry {
                Ok(entry) => entry,
                Err(_) if relative.as_os_str().is_empty() => {
                    return Err(ApiError::new(403, "无法读取项目目录"));
                }
                Err(_) => continue,
            };
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let child = if relative.as_os_str().is_empty() {
                name.clone()
            } else {
                format!("{}/{name}", relative.to_string_lossy().replace('\\', "/"))
            };
            if !safe_relative_path(&child) {
                continue;
            }
            let entry_path = entry.path();
            // 复用 fs_policy::classify_entry 统一归类普通项与符号链接/重解析点，保持与文件树完全同源的安全边界。
            match classify_entry(root, &entry_path, true) {
                Ok(EntryTarget::Directory {
                    canonical: canonical_dir,
                    is_symlink,
                }) => {
                    if is_search_skipped_directory(&name) {
                        continue;
                    }
                    if canonical_dir
                        .as_ref()
                        .is_some_and(|canonical| visited_dirs.contains(canonical))
                    {
                        continue;
                    }
                    if is_symlink {
                        linked_pending.push((PathBuf::from(&child), canonical_dir));
                    } else {
                        regular_pending.push((PathBuf::from(&child), canonical_dir));
                    }
                }
                Ok(EntryTarget::File { size, .. }) => {
                    if !child.to_ascii_lowercase().contains(&query) {
                        continue;
                    }
                    if files.len() == MAX_FILES {
                        truncated = true;
                        break 'search;
                    }
                    files.push(json!({
                        "name": name,
                        "path": child,
                        "kind": "file",
                        "size": size
                    }));
                }
                Ok(EntryTarget::Unsupported) | Err(_) => continue,
            }
        }
    }
    Ok(json!({
        "ok": true,
        "root": display_project_path(root),
        "path": "",
        "query": query,
        "files": files,
        "truncated": truncated
    }))
}

fn is_search_skipped_directory(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        ".git"
            | "node_modules"
            | ".pnpm"
            | "target"
            | "dist"
            | "build"
            | "temp"
            | "test-results"
            | ".idea"
    )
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
    let mut result = json!({"ok": true, "root": display_project_path(root), "path": path,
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
        result["dataUrl"] = json!(format!("data:image/svg+xml;base64,{}", STANDARD.encode(svg)));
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

fn git_marker_fingerprint(dir: &Path) -> Option<GitMarkerFingerprint> {
    let metadata = std::fs::symlink_metadata(dir.join(".git")).ok()?;
    if is_link(&metadata) || (!metadata.is_dir() && !metadata.is_file()) {
        return None;
    }
    Some(GitMarkerFingerprint {
        is_dir: metadata.is_dir(),
        len: metadata.len(),
        modified: metadata.modified().ok(),
    })
}

fn verify_cached_workspace_root(cwd: &Path, entry: &WorkspaceRootCacheEntry) -> Option<PathBuf> {
    let canonical_cwd = std::fs::canonicalize(cwd).ok()?;
    if canonical_cwd != entry.canonical_cwd {
        return None;
    }
    if entry.is_git_repo {
        let marker = git_marker_fingerprint(&entry.root)?;
        if Some(marker) != entry.git_marker {
            return None;
        }
        // 确认 cwd 与缓存 root 之间没有新创建的内层 .git 仓库。
        let mut cursor = canonical_cwd.as_path();
        while cursor != entry.root {
            if has_repository_marker(cursor) {
                return None;
            }
            cursor = cursor.parent()?;
        }
        if !workspace_root_matches(cwd, &entry.root) {
            return None;
        }
        return Some(entry.root.clone());
    }
    // 非 Git 工作区：若向上任意祖先目录新出现 .git 标记则失效重查。
    for ancestor in canonical_cwd.ancestors() {
        if has_repository_marker(ancestor) {
            return None;
        }
    }
    if !workspace_root_matches(cwd, &entry.root) {
        return None;
    }
    Some(entry.root.clone())
}

pub(crate) async fn resolve_workspace_root(
    cwd: PathBuf,
    authorization: &HarnessAuthorization,
) -> Result<PathBuf, ApiError> {
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let cached_entry = {
        let cache = WORKSPACE_ROOT_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
        let guard = cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .get(&cwd)
            .filter(|entry| entry.loaded_at.elapsed() < WORKSPACE_ROOT_CACHE_TTL)
            .cloned()
    };
    if let Some(entry) = cached_entry {
        let cwd_check = cwd.clone();
        if let Ok(Some(verified_root)) =
            tokio::task::spawn_blocking(move || verify_cached_workspace_root(&cwd_check, &entry))
                .await
        {
            return Ok(verified_root);
        }
    }

    let output = git(
        &cwd,
        &["rev-parse", "--show-toplevel"],
        32 * 1024,
        authorization,
    )
    .await?;
    if output.truncated {
        return Err(ApiError::new(503, "Git 仓库目录超过读取上限"));
    }
    let is_git_repo = output.success;
    let root = if output.success {
        let root = String::from_utf8(output.bytes)
            .map_err(|_| ApiError::new(422, "Git 仓库路径编码无法识别"))?;
        let root = root.strip_suffix('\n').unwrap_or(&root);
        PathBuf::from(root.strip_suffix('\r').unwrap_or(root))
    } else {
        // 非 Git 的多仓库容器以会话工作目录为边界，不要求容器自身有 .git。
        cwd.clone()
    };
    let cwd_for_cache = cwd.clone();
    let (verified_root, cache_entry) = tokio::task::spawn_blocking(move || {
        let root = std::fs::canonicalize(root)
            .map_err(|_| ApiError::new(404, "当前会话的工作目录已失效"))?;
        if !workspace_root_matches(&cwd, &root) {
            return Err(ApiError::new(403, "项目目录与当前会话不一致"));
        }
        let cache_entry = std::fs::canonicalize(&cwd).ok().map(|canonical_cwd| {
            let git_marker = if is_git_repo {
                git_marker_fingerprint(&root)
            } else {
                None
            };
            WorkspaceRootCacheEntry {
                root: root.clone(),
                canonical_cwd,
                is_git_repo,
                git_marker,
                loaded_at: Instant::now(),
            }
        });
        Ok((root, cache_entry))
    })
    .await
    .map_err(|_| ApiError::new(503, "无法读取项目目录"))??;

    if let Some(entry) = cache_entry
        && (!entry.is_git_repo || entry.git_marker.is_some())
    {
        let cache = WORKSPACE_ROOT_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
        let mut guard = cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.retain(|_, existing| existing.loaded_at.elapsed() < WORKSPACE_ROOT_CACHE_TTL);
        if guard.len() >= WORKSPACE_ROOT_CACHE_MAX_ENTRIES && !guard.contains_key(&cwd_for_cache)
            && let Some(oldest_key) = guard
                .iter()
                .min_by_key(|(_, value)| value.loaded_at)
                .map(|(key, _)| key.clone())
        {
            guard.remove(&oldest_key);
        }
        guard.insert(cwd_for_cache, entry);
    }

    Ok(verified_root)
}

fn has_repository_marker(root: &Path) -> bool {
    std::fs::symlink_metadata(root.join(".git"))
        .is_ok_and(|metadata| !is_link(&metadata) && (metadata.is_dir() || metadata.is_file()))
}

async fn repository_in_workspace(
    root: &Path,
    relative: &str,
    authorization: &HarnessAuthorization,
) -> Result<Repository, ApiError> {
    let root = root.to_owned();
    let relative = relative.to_owned();
    let selected = tokio::task::spawn_blocking(move || {
        let selected = if relative.is_empty() {
            root
        } else {
            safe_local_path(&root, &relative)?
        };
        if !has_repository_marker(&selected) {
            return Err(ApiError::new(409, "仓库目录已变化，请刷新变更列表"));
        }
        Ok(selected)
    })
    .await
    .map_err(|_| ApiError::new(503, "无法读取所选仓库目录"))??;
    let repository = Repository::discover(selected.clone(), authorization.clone()).await?;
    if repository.root != selected {
        return Err(ApiError::new(409, "仓库归属已变化，请刷新变更列表"));
    }
    Ok(repository)
}

impl WorkspaceRepositories {
    async fn discover(
        cwd: PathBuf,
        authorization: &HarnessAuthorization,
    ) -> Result<Self, ApiError> {
        let root = resolve_workspace_root(cwd, authorization).await?;
        tokio::task::spawn_blocking(move || Self::scan(root))
            .await
            .map_err(|_| ApiError::new(503, "无法发现项目内的 Git 仓库"))?
    }

    fn scan(root: PathBuf) -> Result<Self, ApiError> {
        let started = Instant::now();
        let mut pending = VecDeque::from([String::new()]);
        let mut paths = Vec::new();
        let mut directories = 0;
        let mut entries_seen = 0;
        let mut truncated = false;
        // 独立子仓库可能被外层 .gitignore 忽略；发现阶段按目录识别 .git，
        // 每个仓库的变更仍由它自己的 Git 和忽略规则计算，不跟随目录联接越出项目。
        'scan: while let Some(relative) = pending.pop_front() {
            if directories == MAX_REPOSITORY_DIRECTORIES
                || started.elapsed() >= REPOSITORY_DISCOVERY_TIMEOUT
            {
                truncated = true;
                break;
            }
            directories += 1;
            let directory = root.join(&relative);
            if has_repository_marker(&directory) {
                if paths.len() == MAX_REPOSITORIES {
                    truncated = true;
                    break;
                }
                paths.push(relative.clone());
            }
            let entries = match std::fs::read_dir(&directory) {
                Ok(entries) => entries,
                Err(_) if relative.is_empty() => {
                    return Err(ApiError::new(404, "项目目录不存在或无法读取"));
                }
                Err(_) => {
                    truncated = true;
                    continue;
                }
            };
            for entry in entries {
                entries_seen += 1;
                if entries_seen > MAX_REPOSITORY_ENTRIES
                    || started.elapsed() >= REPOSITORY_DISCOVERY_TIMEOUT
                {
                    truncated = true;
                    break 'scan;
                }
                let entry = match entry {
                    Ok(entry) => entry,
                    Err(_) => {
                        truncated = true;
                        continue;
                    }
                };
                let file_type = match entry.file_type() {
                    Ok(file_type) => file_type,
                    Err(_) => {
                        truncated = true;
                        continue;
                    }
                };
                if !file_type.is_dir() || file_type.is_symlink() {
                    continue;
                }
                let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                    truncated = true;
                    continue;
                };
                // 用户要求变更页不把 .claude/、.agents/ 内的 worktree 识别为额外仓库。
                // 这里只停止子仓库发现，主仓库中这些目录的普通文件仍由 Git 正常计算变更。
                if is_search_skipped_directory(&name)
                    || name.eq_ignore_ascii_case(".claude")
                    || name.eq_ignore_ascii_case(".agents")
                    || matches!(
                        name.as_str(),
                        ".venv"
                            | "venv"
                            | "__pycache__"
                            | ".gradle"
                            | ".next"
                            | "coverage"
                            | "out"
                            | "tmp"
                    )
                {
                    continue;
                }
                let child = if relative.is_empty() {
                    name
                } else {
                    format!("{relative}/{name}")
                };
                if !safe_relative_path(&child) {
                    truncated = true;
                    continue;
                }
                // Windows 目录联接不一定被 file_type 标为 symlink，额外按重解析属性阻断。
                match std::fs::symlink_metadata(entry.path()) {
                    Ok(metadata) if !is_link(&metadata) => pending.push_back(child),
                    Ok(_) => {}
                    Err(_) => truncated = true,
                }
            }
        }
        paths.sort();
        Ok(Self {
            root,
            paths,
            truncated,
        })
    }

    async fn listing(&self, authorization: &HarnessAuthorization) -> Result<Value, ApiError> {
        let deadline = tokio::time::Instant::now() + REPOSITORY_LIST_TIMEOUT;
        // 用户要求并发上限为 6；仍保持目录顺序，响应版本和达到列表上限后的取舍保持稳定。
        let reads = self.paths.iter().cloned().map(|path| {
            let root = self.root.clone();
            let authorization = authorization.clone();
            async move {
                let result = tokio::time::timeout_at(deadline, async {
                    let repository = repository_in_workspace(&root, &path, &authorization).await?;
                    let snapshot = repository.snapshot().await?;
                    let git = branch_metadata(&repository.root, &authorization).await;
                    Ok::<_, ApiError>((snapshot, git))
                })
                .await
                .map_err(|_| ApiError::new(504, "仓库变更读取超时，请稍后刷新"))
                .and_then(|result| result);
                (path, result)
            }
        });
        let mut snapshots = stream::iter(reads).buffered(6);
        let mut repositories = Vec::new();
        let mut files = Vec::new();
        let mut truncated = self.truncated;
        while let Some((path, snapshot)) = snapshots.next().await {
            let mut repository = json!({
                "path": &path,
                "root": self.root.join(&path).to_string_lossy(),
                "fileCount": 0,
                "truncated": false,
                "error": null,
            });
            match snapshot {
                Ok((snapshot, git)) => {
                    repository["git"] = git;
                    repository["fileCount"] = json!(snapshot.files.len());
                    repository["truncated"] = json!(snapshot.truncated);
                    truncated |= snapshot.truncated;
                    for entry in snapshot.files {
                        if files.len() == MAX_WORKSPACE_FILES {
                            truncated = true;
                            repository["truncated"] = json!(true);
                            break;
                        }
                        let mut entry = serde_json::to_value(entry)
                            .map_err(|_| ApiError::new(503, "无法生成仓库变更条目"))?;
                        entry["repository"] = json!(&path);
                        files.push(entry);
                    }
                }
                Err(error) => {
                    truncated = true;
                    repository["git"] = json!({"unavailable": true});
                    repository["error"] = json!(error.message);
                }
            }
            repositories.push(repository);
        }
        let git = repositories
            .iter()
            .find(|repository| repository["path"] == "")
            .and_then(|repository| repository.get("git"))
            .cloned()
            .unwrap_or_else(|| json!({"branch": null, "detachedHead": null}));
        Ok(json!({
            "ok": true,
            "root": self.root.to_string_lossy(),
            "git": git,
            "repositories": repositories,
            "files": files,
            "truncated": truncated,
            "message": if truncated {
                Some("部分仓库或文件未能完整读取，请查看仓库状态后刷新。")
            } else if self.paths.is_empty() {
                Some("当前项目目录及子目录中未发现 Git 仓库。")
            } else { None },
        }))
    }
}

impl Repository {
    async fn discover(cwd: PathBuf, authorization: HarnessAuthorization) -> Result<Self, ApiError> {
        authorization
            .check()
            .await
            .map_err(super::authorization_error)?;
        let raw_cwd = cwd.clone();
        let cwd = tokio::task::spawn_blocking(move || {
            std::fs::canonicalize(cwd)
                .map_err(|_| ApiError::new(404, "当前会话的工作目录不存在或无法读取"))
        })
        .await
        .map_err(|_| ApiError::new(503, "无法读取当前会话的工作目录"))??;
        // 优先复用 WORKSPACE_ROOT_CACHE 已核验的 Git 仓库根，省去每次变更右键重复拉起 git rev-parse --show-toplevel；
        // 后续 rev-parse --verify HEAD 仍会继续执行 dubious ownership 与最新 HEAD 校验。
        let cached_git_entry = {
            let cache = WORKSPACE_ROOT_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
            let guard = cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard
                .get(&raw_cwd)
                .or_else(|| guard.get(&cwd))
                .filter(|entry| {
                    entry.is_git_repo && entry.loaded_at.elapsed() < WORKSPACE_ROOT_CACHE_TTL
                })
                .cloned()
        };
        let cached_root = if let Some(entry) = cached_git_entry {
            let cwd_check = cwd.clone();
            tokio::task::spawn_blocking(move || verify_cached_workspace_root(&cwd_check, &entry))
                .await
                .ok()
                .flatten()
        } else {
            None
        };
        let root = if let Some(root) = cached_root {
            root
        } else {
            let result = git(
                &cwd,
                &["rev-parse", "--show-toplevel"],
                32 * 1024,
                &authorization,
            )
            .await?;
            if is_dubious_ownership_error(&result) {
                return Err(ApiError::new(
                    403,
                    "Git 因目录所有权校验拒绝读取该仓库，请在 Git 全局配置中添加 safe.directory 后重试",
                ));
            }
            if !result.success || result.truncated {
                return Err(ApiError::new(422, "当前会话的工作目录不在 Git 仓库中"));
            }
            let root = String::from_utf8(result.bytes)
                .map_err(|_| ApiError::new(422, "Git 仓库路径编码无法识别"))?;
            let root = root.strip_suffix('\n').unwrap_or(&root);
            let root = root.strip_suffix('\r').unwrap_or(root);
            let root = PathBuf::from(root);
            let cwd_for_entry = cwd.clone();
            let (root, marker) = tokio::task::spawn_blocking(move || {
                let canonical = std::fs::canonicalize(root)?;
                let marker = git_marker_fingerprint(&canonical);
                Ok::<_, std::io::Error>((canonical, marker))
            })
            .await
            .map_err(|_| ApiError::new(503, "无法读取 Git 仓库目录"))?
            .map_err(|_| ApiError::new(404, "Git 仓库目录已失效"))?;
            if marker.is_some() {
                let entry = WorkspaceRootCacheEntry {
                    root: root.clone(),
                    canonical_cwd: cwd_for_entry.clone(),
                    is_git_repo: true,
                    git_marker: marker,
                    loaded_at: Instant::now(),
                };
                let cache =
                    WORKSPACE_ROOT_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
                let mut guard = cache
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.retain(|_, existing| existing.loaded_at.elapsed() < WORKSPACE_ROOT_CACHE_TTL);
                if guard.len() >= WORKSPACE_ROOT_CACHE_MAX_ENTRIES
                    && !guard.contains_key(&cwd_for_entry)
                    && let Some(oldest_key) = guard
                        .iter()
                        .min_by_key(|(_, value)| value.loaded_at)
                        .map(|(key, _)| key.clone())
                {
                    guard.remove(&oldest_key);
                }
                guard.insert(cwd_for_entry, entry);
            }
            root
        };
        let head = git(
            &root,
            &["rev-parse", "--verify", "--quiet", "HEAD"],
            256,
            &authorization,
        )
        .await?;
        if is_dubious_ownership_error(&head) {
            return Err(ApiError::new(
                403,
                "Git 因目录所有权校验拒绝读取该仓库，请在 Git 全局配置中添加 safe.directory 后重试",
            ));
        }
        let head = if head.success {
            let oid = String::from_utf8_lossy(&head.bytes).trim().to_owned();
            if !valid_oid(&oid) {
                return Err(ApiError::new(503, "Git HEAD 无效"));
            }
            Some(oid)
        } else {
            None
        };
        Ok(Self {
            root,
            head,
            authorization,
        })
    }

    async fn snapshot(&self) -> Result<Snapshot, ApiError> {
        let output = git(
            &self.root,
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
                "--ignore-submodules=all",
                "--renames",
            ],
            MAX_STATUS_BYTES,
            &self.authorization,
        )
        .await?;
        if !output.success && !output.truncated {
            return Err(ApiError::new(503, "无法读取 Git 变更，请确认仓库仍可访问"));
        }
        let mut snapshot = parse_status(&output.bytes, output.truncated)?;
        // 分区批量核对内容，不为每个文件启动 Git，也不生成文本或二进制补丁。
        for section in ["staged", "unstaged"] {
            if !snapshot
                .files
                .iter()
                .any(|entry| entry.section == section && entry.status == "M")
            {
                continue;
            }
            let mut args = vec![
                "diff",
                "-z",
                "--no-ext-diff",
                "--no-textconv",
                "--no-color",
                "--ignore-submodules=all",
                "--no-renames",
                "--diff-filter=M",
            ];
            if section == "staged" {
                args.extend(["--raw", "--no-abbrev"]);
                args.push("--cached");
                if let Some(head) = self.head.as_deref() {
                    args.push(head);
                }
            } else {
                args.push("--name-only");
            }
            args.push("--");
            // 只在本次工作区查询中忽略执行权限；不修改仓库配置，也不影响已暂存内容。
            let config = if section == "unstaged" {
                &["core.filemode=false"][..]
            } else {
                &[][..]
            };
            let output = git_configured(
                &self.root,
                &args,
                MAX_STATUS_BYTES,
                Some(&self.authorization),
                config,
            )
            .await?;
            if !output.success && !output.truncated {
                return Err(ApiError::new(503, "无法核对 Git 文件内容变化"));
            }
            snapshot.truncated |= output.truncated;
            if section == "staged" {
                let contentless = contentless_index_paths(&output.bytes);
                snapshot.files.retain(|entry| {
                    entry.section != section
                        || entry.status != "M"
                        || !contentless.contains(&entry.path)
                });
            } else if !output.truncated {
                // 只有完整结果才能用“未出现”判定内容未变，截断时保留未知条目。
                let changed: HashSet<_> = output
                    .bytes
                    .split(|byte| *byte == 0)
                    .filter_map(|path| std::str::from_utf8(path).ok())
                    .collect();
                snapshot.files.retain(|entry| {
                    entry.section != section
                        || entry.status != "M"
                        || changed.contains(entry.path.as_str())
                });
            }
        }
        Ok(snapshot)
    }

    async fn listing(&self) -> Result<Value, ApiError> {
        let snapshot = self.snapshot().await?;
        let git = branch_metadata(&self.root, &self.authorization).await;
        Ok(json!({
            "ok": true,
            "root": self.root.to_string_lossy(),
            "git": git,
            "files": snapshot.files,
            "truncated": snapshot.truncated,
            "message": snapshot.truncated.then_some("部分文件因列表大小、路径安全或文件名编码限制未显示；请在电脑端查看完整列表。"),
        }))
    }

    async fn index_blob(&self, path: &str, conflict: bool) -> Result<Option<Blob>, ApiError> {
        let output = git(
            &self.root,
            &["ls-files", "--stage", "-z", "--", path],
            32 * 1024,
            &self.authorization,
        )
        .await?;
        require_complete(&output)?;
        let mut candidates = Vec::new();
        for record in output
            .bytes
            .split(|byte| *byte == 0)
            .filter(|part| !part.is_empty())
        {
            let Some(tab) = record.iter().position(|byte| *byte == b'\t') else {
                return Err(ApiError::new(503, "Git index 返回了无效条目"));
            };
            if record[tab + 1..] != *path.as_bytes() {
                continue;
            }
            let header = std::str::from_utf8(&record[..tab])
                .map_err(|_| ApiError::new(503, "Git index 返回了无效条目"))?;
            let parts: Vec<_> = header.split(' ').collect();
            if parts.len() == 3 && valid_oid(parts[1]) {
                candidates.push((
                    parts[2].to_owned(),
                    parts[0].to_owned(),
                    parts[1].to_owned(),
                ));
            }
        }
        let candidate = candidates
            .iter()
            .find(|(stage, _, _)| stage == "0")
            .or_else(|| {
                conflict
                    .then(|| candidates.iter().find(|(stage, _, _)| stage == "2"))
                    .flatten()
            });
        if let Some((_, mode, oid)) = candidate {
            Ok(Some(self.blob_metadata(mode.clone(), oid.clone()).await?))
        } else {
            Ok(None)
        }
    }

    async fn head_blob(&self, path: &str) -> Result<Option<Blob>, ApiError> {
        let Some(head) = self.head.as_deref() else {
            return Ok(None);
        };
        let output = git(
            &self.root,
            &["ls-tree", "-z", head, "--", path],
            32 * 1024,
            &self.authorization,
        )
        .await?;
        require_complete(&output)?;
        for record in output
            .bytes
            .split(|byte| *byte == 0)
            .filter(|part| !part.is_empty())
        {
            let Some(tab) = record.iter().position(|byte| *byte == b'\t') else {
                return Err(ApiError::new(503, "Git tree 返回了无效条目"));
            };
            if record[tab + 1..] != *path.as_bytes() {
                continue;
            }
            let header = std::str::from_utf8(&record[..tab])
                .map_err(|_| ApiError::new(503, "Git tree 返回了无效条目"))?;
            let parts: Vec<_> = header.split(' ').collect();
            if parts.len() == 3 && valid_oid(parts[2]) {
                return Ok(Some(
                    self.blob_metadata(parts[0].to_owned(), parts[2].to_owned())
                        .await?,
                ));
            }
        }
        Ok(None)
    }

    async fn blob_metadata(&self, mode: String, oid: String) -> Result<Blob, ApiError> {
        // Gitlinks refer to commits, not file blobs. Never traverse a submodule.
        if mode == "160000" {
            return Ok(Blob { mode, oid, size: 0 });
        }
        let output = git(
            &self.root,
            &["cat-file", "-s", &oid],
            128,
            &self.authorization,
        )
        .await?;
        require_complete(&output)?;
        let size = std::str::from_utf8(&output.bytes)
            .ok()
            .and_then(|value| value.trim().parse().ok())
            .ok_or_else(|| ApiError::new(503, "无法读取 Git 文件大小"))?;
        Ok(Blob { mode, oid, size })
    }

    async fn read_blob(&self, blob: Option<&Blob>) -> Result<Side, ApiError> {
        let Some(blob) = blob else {
            return Ok(Side::absent());
        };
        // 用户要求放开符号链接预览限制：允许读取 Git 120000 符号链接对象，仅保留 160000 子模块等非文件对象为 unsupported。
        if !matches!(blob.mode.as_str(), "100644" | "100755" | "120000") {
            return Ok(Side {
                size: blob.size,
                kind: SideKind::Unsupported,
                stamp: None,
            });
        }
        let is_symlink = blob.mode == "120000";
        let truncated = blob.size > MAX_IMAGE_BYTES as u64;
        if truncated {
            return Ok(if is_symlink {
                Side::symlink_target(blob.size, Vec::new(), true)
            } else {
                Side::regular(blob.size, Vec::new(), true, None)
            });
        }
        let output = git(
            &self.root,
            &["cat-file", "blob", &blob.oid],
            MAX_IMAGE_BYTES,
            &self.authorization,
        )
        .await?;
        require_complete(&output)?;
        if output.bytes.len() as u64 != blob.size {
            return Err(ApiError::new(
                409,
                "Git 文件在读取期间发生变化，请刷新后重试",
            ));
        }
        Ok(if is_symlink {
            Side::symlink_target(blob.size, output.bytes, false)
        } else {
            Side::regular(blob.size, output.bytes, false, None)
        })
    }

    async fn read_worktree(
        &self,
        path: &str,
        tracked_file: bool,
        git_symlink: bool,
    ) -> Result<Side, ApiError> {
        self.authorization
            .check()
            .await
            .map_err(super::authorization_error)?;
        let root = self.root.clone();
        let path = path.to_owned();
        tokio::task::spawn_blocking(move || {
            if git_symlink {
                read_symlink_or_local(&root, &path)
            } else if tracked_file {
                read_tracked_local(&root, &path)
            } else {
                read_local(&root, &path)
            }
        })
        .await
        .map_err(|_| ApiError::new(503, "无法读取工作目录文件"))?
    }

    async fn load_change_sides(&self, entry: &ChangeEntry) -> Result<ChangeSides, ApiError> {
        let old_path = entry.old_path.as_deref().unwrap_or(&entry.path);
        let conflict = entry.status == "U";
        let (before_blob, after_blob) = match entry.section.as_str() {
            "staged" => {
                tokio::try_join!(self.head_blob(old_path), self.index_blob(&entry.path, false))?
            }
            "unstaged" => (self.index_blob(old_path, conflict).await?, None),
            _ => (None, None),
        };
        // 用户要求放开符号链接与目录联接预览：普通文件变更按真实目标读取，已跟踪 120000 符号链接变更优先按链接目标文本与 Git 差异对齐。
        let tracked_file = entry.section == "unstaged"
            && old_path == entry.path
            && before_blob
                .as_ref()
                .is_some_and(|blob| matches!(blob.mode.as_str(), "100644" | "100755"));
        let git_symlink = entry.section == "unstaged"
            && before_blob
                .as_ref()
                .is_some_and(|blob| blob.mode == "120000");
        let (before, after) = if entry.section == "staged" {
            tokio::try_join!(
                self.read_blob(before_blob.as_ref()),
                self.read_blob(after_blob.as_ref())
            )?
        } else {
            tokio::try_join!(
                self.read_blob(before_blob.as_ref()),
                self.read_worktree(&entry.path, tracked_file, git_symlink)
            )?
        };
        Ok(ChangeSides {
            before_blob,
            after_blob,
            tracked_file,
            before,
            after,
        })
    }

    async fn snapshot_entry_for_preview(
        &self,
        path: &str,
        section: &str,
    ) -> Result<Option<ChangeEntry>, ApiError> {
        // 针对右键单个变更文件改用单路径 git status 窄查，避免大仓库下触发全仓 status 与全仓 rename/diff 扫描。
        let output = git(
            &self.root,
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
                "--ignore-submodules=all",
                "--no-renames",
                "--",
                path,
            ],
            MAX_STATUS_BYTES,
            &self.authorization,
        )
        .await?;
        if !output.success && !output.truncated {
            return Err(ApiError::new(503, "无法读取 Git 变更，请确认仓库仍可访问"));
        }
        let snapshot = parse_status(&output.bytes, output.truncated)?;
        let Some(entry) = snapshot
            .files
            .into_iter()
            .find(|entry| entry.path == path && entry.section == section)
        else {
            return Ok(None);
        };
        // staged 新增（A）在 --no-renames 下可能是重命名目标；为保持旧侧预览判定与全量 snapshot 100% 一致，仅此情况回退全量查 old_path。
        if section == "staged" && entry.status == "A" {
            let full = self.snapshot().await?;
            return Ok(full
                .files
                .into_iter()
                .find(|item| item.path == path && item.section == section));
        }
        if entry.status == "M" && matches!(section, "staged" | "unstaged") {
            let mut args = vec![
                "diff",
                "-z",
                "--no-ext-diff",
                "--no-textconv",
                "--no-color",
                "--ignore-submodules=all",
                "--no-renames",
                "--diff-filter=M",
            ];
            if section == "staged" {
                args.extend(["--raw", "--no-abbrev", "--cached"]);
                if let Some(head) = self.head.as_deref() {
                    args.push(head);
                }
            } else {
                args.push("--name-only");
            }
            args.push("--");
            args.push(path);
            let config = if section == "unstaged" {
                &["core.filemode=false"][..]
            } else {
                &[][..]
            };
            let diff_output = git_configured(
                &self.root,
                &args,
                MAX_STATUS_BYTES,
                Some(&self.authorization),
                config,
            )
            .await?;
            if !diff_output.success && !diff_output.truncated {
                return Err(ApiError::new(503, "无法核对 Git 文件内容变化"));
            }
            if section == "staged" {
                let contentless = contentless_index_paths(&diff_output.bytes);
                if contentless.contains(&entry.path) {
                    return Ok(None);
                }
            } else if !diff_output.truncated {
                let changed = diff_output
                    .bytes
                    .split(|byte| *byte == 0)
                    .filter_map(|item| std::str::from_utf8(item).ok())
                    .any(|item| item == entry.path);
                if !changed {
                    return Ok(None);
                }
            }
        }
        Ok(Some(entry))
    }

    async fn change_can_preview(&self, path: &str, section: &str) -> Result<bool, ApiError> {
        let Some(entry) = self.snapshot_entry_for_preview(path, section).await? else {
            return Ok(false);
        };
        let old_path = entry.old_path.as_deref().unwrap_or(&entry.path);
        let sides = self.load_change_sides(&entry).await?;
        Ok(classify_change_sides(&sides.before, &sides.after, old_path, &entry.path).can_preview())
    }

    async fn detail(&self, entry: &ChangeEntry) -> Result<Value, ApiError> {
        let old_path = entry.old_path.as_deref().unwrap_or(&entry.path);
        let conflict = entry.status == "U";
        let ChangeSides {
            before_blob,
            after_blob,
            tracked_file,
            before,
            after,
        } = self.load_change_sides(entry).await?;
        let mut truncated = before.is_truncated() || after.is_truncated();
        let mut message: Option<&str> = None;
        let mut diff = String::new();
        let kind = match classify_change_sides(&before, &after, old_path, &entry.path) {
            ChangeDiffClass::Unsupported(msg) => {
                message = Some(msg);
                "unsupported"
            }
            ChangeDiffClass::ImagePreview => "image",
            ChangeDiffClass::ImageUnsupported(msg) => {
                message = Some(msg);
                "image"
            }
            ChangeDiffClass::Binary(msg) => {
                message = Some(msg);
                "binary"
            }
            ChangeDiffClass::TextTooLarge(msg) => {
                truncated = true;
                message = Some(msg);
                "text"
            }
            ChangeDiffClass::TextDiff => {
                let output = if entry.section == "untracked" || (conflict && before_blob.is_none())
                {
                    // A delete/modify conflict can have no ours (stage 2). The
                    // selected before side is absent, so the worktree is an addition.
                    added_diff(&entry.path, after.bytes())
                } else {
                    let mut args = vec![
                        "diff",
                        "--no-ext-diff",
                        "--no-textconv",
                        "--no-color",
                        "--ignore-submodules=all",
                        "--find-renames=50%",
                        "--src-prefix=a/",
                        "--dst-prefix=b/",
                    ];
                    if entry.section == "staged" {
                        args.push("--cached");
                        if let Some(head) = self.head.as_deref() {
                            args.push(head);
                        }
                    } else if conflict {
                        // Match index_blob's stage-2 selection with a regular
                        // two-sided patch. --cc produces @@@ hunks which cannot be
                        // rendered as the standard @@ line-numbered diff contract.
                        args.push("--ours");
                    }
                    args.extend(["--", &entry.path]);
                    if old_path != entry.path {
                        args.push(old_path);
                    }
                    let output = git(&self.root, &args, MAX_DIFF_BYTES, &self.authorization).await?;
                    if !output.success && !output.truncated {
                        return Err(ApiError::new(
                            409,
                            "文件状态已变化或无法生成差异，请刷新后重试",
                        ));
                    }
                    output
                };
                diff = String::from_utf8_lossy(&output.bytes).into_owned();
                truncated |= output.truncated;
                if truncated {
                    message = Some("差异超过 4 MiB，已截断；请在电脑端查看完整差异。");
                }
                "text"
            }
        };
        // Reject stale selections and changing source identities rather than returning a
        // preview from a different section or a mixture of two index versions.
        let current = self.snapshot().await?;
        if !current.files.iter().any(|current| current == entry)
            || (entry.section == "staged"
                && self.index_blob(&entry.path, false).await? != after_blob)
            || (entry.section == "unstaged"
                && self.index_blob(old_path, conflict).await? != before_blob)
        {
            return Err(ApiError::new(
                409,
                "文件变更状态在读取期间更新，请刷新后重试",
            ));
        }
        if let Some(stamp) = &after.stamp {
            self.authorization
                .check()
                .await
                .map_err(super::authorization_error)?;
            let root = self.root.clone();
            let path = entry.path.clone();
            let current = tokio::task::spawn_blocking(move || {
                if tracked_file {
                    tracked_local_stamp(&root, &path)
                } else {
                    local_stamp(&root, &path)
                }
            })
            .await
            .map_err(|_| ApiError::new(503, "无法校验文件状态"))??;
            if current.as_ref() != Some(stamp) {
                return Err(ApiError::new(409, "文件内容在读取期间更新，请刷新后重试"));
            }
        }
        Ok(json!({
            "ok": true,
            "root": self.root.to_string_lossy(),
            "path": entry.path,
            "oldPath": entry.old_path,
            "section": entry.section,
            "kind": kind,
            "diff": diff,
            "before": before.public(kind == "image", old_path),
            "after": after.public(kind == "image", &entry.path),
            "truncated": truncated,
            "message": message,
        }))
    }
}

fn contentless_index_paths(bytes: &[u8]) -> HashSet<String> {
    // --raw --no-abbrev -z：元数据与原始路径各用 NUL 结束，内容相同的 blob ID 完全一致。
    let mut records = bytes.split_inclusive(|byte| *byte == 0);
    let mut paths = HashSet::new();
    while let Some(header) = records.next().and_then(|record| record.strip_suffix(&[0])) {
        let Some(path) = records.next().and_then(|record| record.strip_suffix(&[0])) else {
            break;
        };
        let Some(header) = header.strip_prefix(b":") else {
            continue;
        };
        let fields: Vec<_> = header.split(|byte| *byte == b' ').collect();
        if fields.len() != 5 || fields[4] != b"M" || fields[2] != fields[3] {
            continue;
        }
        if !std::str::from_utf8(fields[2]).is_ok_and(valid_oid)
            || fields[2].iter().all(|byte| *byte == b'0')
        {
            continue;
        }
        if let Ok(path) = std::str::from_utf8(path)
            && !path.is_empty()
        {
            paths.insert(path.to_owned());
        }
    }
    paths
}

fn parse_status(bytes: &[u8], input_truncated: bool) -> Result<Snapshot, ApiError> {
    // A capped command may stop inside a filename. Never turn that tail into a
    // selectable path, including the old-path half of a rename.
    let bytes = if input_truncated {
        &bytes[..bytes
            .iter()
            .rposition(|byte| *byte == 0)
            .map_or(0, |index| index + 1)]
    } else {
        bytes
    };
    let mut records = bytes.split(|byte| *byte == 0);
    let mut files = Vec::new();
    let mut truncated = input_truncated;
    while let Some(record) = records.next() {
        if record.is_empty() {
            continue;
        }
        if record.len() < 4 || record[2] != b' ' {
            return Err(ApiError::new(503, "Git 状态返回了无效条目"));
        }
        let x = record[0];
        let y = record[1];
        let renamed = matches!(x, b'R' | b'C') || matches!(y, b'R' | b'C');
        let old_path = if renamed {
            let Some(old) = records.next() else {
                if input_truncated {
                    break;
                }
                return Err(ApiError::new(503, "Git 重命名条目不完整"));
            };
            Some(std::str::from_utf8(old))
        } else {
            None
        };
        let Ok(path) = std::str::from_utf8(&record[3..]) else {
            truncated = true;
            continue;
        };
        let old_path = match old_path {
            Some(Ok(path)) => Some(path),
            Some(Err(_)) => {
                truncated = true;
                continue;
            }
            None => None,
        };
        // Git 把未跟踪的独立子仓库表示为目录占位；由多仓库发现单独读取，不当作文件预览。
        if x == b'?'
            && y == b'?'
            && path.ends_with('/')
            && safe_relative_path(&path[..path.len() - 1])
        {
            continue;
        }
        if !safe_relative_path(path) || old_path.is_some_and(|path| !safe_relative_path(path)) {
            truncated = true;
            continue;
        }
        let mut push = |section: &str, status: u8, old_path: Option<&str>| {
            if files.len() < MAX_FILES {
                files.push(ChangeEntry {
                    path: path.to_owned(),
                    old_path: old_path.map(str::to_owned),
                    status: char::from(status).to_string(),
                    section: section.to_owned(),
                });
            } else {
                truncated = true;
            }
        };
        if x == b'?' && y == b'?' {
            push("untracked", b'A', None);
        } else if x == b'U' || y == b'U' || matches!([x, y], [b'A', b'A'] | [b'D', b'D']) {
            push("unstaged", b'U', None);
        } else {
            if x != b' ' && x != b'!' {
                push(
                    "staged",
                    x,
                    matches!(x, b'R' | b'C').then_some(old_path).flatten(),
                );
            }
            if y != b' ' && y != b'!' {
                push(
                    "unstaged",
                    y,
                    matches!(y, b'R' | b'C').then_some(old_path).flatten(),
                );
            }
        }
    }
    Ok(Snapshot { files, truncated })
}

pub(crate) fn safe_relative_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 16 * 1024
        && !path.contains(['\\', ':', '\0'])
        && path.split('/').all(|part| {
            !part.is_empty()
                && part != "."
                && part != ".."
                && !part.eq_ignore_ascii_case(".git")
                && !part.ends_with([' ', '.'])
        })
}

fn valid_oid(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn require_complete(output: &GitOutput) -> Result<(), ApiError> {
    if !output.success || output.truncated {
        return Err(ApiError::new(503, "Git 文件读取失败或返回结果超过上限"));
    }
    Ok(())
}

async fn git(
    cwd: &Path,
    args: &[&str],
    limit: usize,
    authorization: &HarnessAuthorization,
) -> Result<GitOutput, ApiError> {
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    git_configured(cwd, args, limit, Some(authorization), &[]).await
}

#[cfg(test)]
async fn git_unchecked(cwd: &Path, args: &[&str], limit: usize) -> Result<GitOutput, ApiError> {
    git_configured(cwd, args, limit, None, &[]).await
}

async fn git_configured(
    cwd: &Path,
    args: &[&str],
    limit: usize,
    authorization: Option<&HarnessAuthorization>,
    extra_config: &[&str],
) -> Result<GitOutput, ApiError> {
    // 用户确认按白名单透传全局/系统 safe.directory：继续屏蔽全局 hooks/filters/外部命令，
    // 同时让本机已信任的异 SID / 迁移盘项目能正常识别分支与变更。
    let safe_directories = git_safe_directory_config().await?;
    let reads_worktree = matches!(args.first(), Some(&"status") | Some(&"diff"));
    let mut config = safe_directories.clone();
    if reads_worktree {
        config.extend(git_safe_read_config(cwd).await?);
    }
    config.extend(extra_config.iter().map(|value| (*value).to_owned()));
    // status/diff can invoke arbitrary clean/process filters while hashing a
    // worktree file. Clear every configured driver, not just the common LFS one.
    if reads_worktree {
        // 枚举仓库本地 filter.* 时必须携带同一份 safe_directories，否则 dubious ownership 仓库
        // 在此步会被 Git 跳过 .git/config 而漏清本地过滤器，进而在随后的主命令中执行。
        let filters = git_process(
            cwd,
            &[
                "config",
                "--null",
                "--name-only",
                "--get-regexp",
                r"^filter\..*\.(clean|smudge|process|required)$",
            ],
            64 * 1024,
            &safe_directories,
        )
        .await?;
        if filters.truncated {
            return Err(ApiError::new(503, "Git 过滤器配置过多，无法安全读取变更"));
        }
        for key in filters
            .bytes
            .split(|byte| *byte == 0)
            .filter(|key| !key.is_empty())
        {
            let key = std::str::from_utf8(key)
                .map_err(|_| ApiError::new(503, "Git 过滤器配置编码无效"))?;
            config.push(format!(
                "{key}={}",
                if key.ends_with(".required") {
                    "false"
                } else {
                    ""
                }
            ));
        }
    }
    if let Some(authorization) = authorization {
        authorization
            .check()
            .await
            .map_err(super::authorization_error)?;
    }
    git_process(cwd, args, limit, &config).await
}

fn is_dubious_ownership_error(output: &GitOutput) -> bool {
    !output.success
        && output.exit_code == Some(128)
        && String::from_utf8_lossy(&output.stderr)
            .to_ascii_lowercase()
            .contains("dubious ownership")
}

fn safe_directory_cache_key() -> SafeDirectoryCacheKey {
    let home = std::env::var_os("HOME");
    let userprofile = std::env::var_os("USERPROFILE");
    let xdg_config_home = std::env::var_os("XDG_CONFIG_HOME");
    let mut candidate_files = Vec::with_capacity(4);
    if let Some(dir) = home.as_ref() {
        let base = PathBuf::from(dir);
        candidate_files.push(base.join(".gitconfig"));
        if xdg_config_home.is_none() {
            candidate_files.push(base.join(".config").join("git").join("config"));
        }
    }
    if let Some(dir) = userprofile.as_ref()
        && home.as_ref() != Some(dir)
    {
        let base = PathBuf::from(dir);
        candidate_files.push(base.join(".gitconfig"));
        if xdg_config_home.is_none() && home.is_none() {
            candidate_files.push(base.join(".config").join("git").join("config"));
        }
    }
    if let Some(dir) = xdg_config_home.as_ref() {
        candidate_files.push(PathBuf::from(dir).join("git").join("config"));
    }
    let global_stamps = candidate_files
        .into_iter()
        .map(|path| {
            std::fs::metadata(path)
                .ok()
                .map(|meta| (meta.len(), meta.modified().ok()))
        })
        .collect();
    SafeDirectoryCacheKey {
        home,
        userprofile,
        xdg_config_home,
        global_stamps,
    }
}

fn parse_safe_directory_config(
    system_bytes: &[u8],
    global_bytes: &[u8],
) -> Result<Vec<String>, ApiError> {
    let mut entries = Vec::new();
    // 严格按先系统后全局的 Git 优先级求值；空值条目清空此前全部 safe.directory 记录。
    for bytes in [system_bytes, global_bytes] {
        if bytes.is_empty() {
            continue;
        }
        let trimmed = bytes.strip_suffix(b"\0").unwrap_or(bytes);
        for record in trimmed.split(|byte| *byte == 0) {
            let value = std::str::from_utf8(record)
                .map_err(|_| ApiError::new(503, "Git safe.directory 设置编码无效"))?;
            if value.is_empty() {
                entries.clear();
                continue;
            }
            if value.chars().any(char::is_control) {
                return Err(ApiError::new(503, "Git safe.directory 设置包含无效字符"));
            }
            entries.push(format!("safe.directory={value}"));
        }
    }
    if entries.len() > MAX_SAFE_DIRECTORIES {
        return Err(ApiError::new(503, "Git safe.directory 条目过多"));
    }
    Ok(entries)
}

async fn git_safe_directory_config() -> Result<Vec<String>, ApiError> {
    let cache = SAFE_DIRECTORY_CACHE.get_or_init(|| tokio::sync::Mutex::new(None));
    let key = safe_directory_cache_key();
    let mut guard = cache.lock().await;
    if let Some(entry) = guard.as_ref()
        && entry.key == key
        && entry.loaded_at.elapsed() < SAFE_DIRECTORY_CACHE_TTL
    {
        return Ok(entry.entries.clone());
    }
    // 仅在系统临时目录中按 --system / --global 读取 safe.directory，绝不接触目标仓库的 .git/config。
    let probe_dir = std::env::temp_dir();
    let probe_dir = if probe_dir.is_dir() {
        probe_dir
    } else {
        PathBuf::from(".")
    };
    let system = git_process_with_config_sources(
        &probe_dir,
        &[
            "config",
            "--null",
            "--includes",
            "--system",
            "--get-all",
            "safe.directory",
        ],
        MAX_SAFE_DIRECTORY_BYTES,
        &[],
        true,
    )
    .await?;
    if system.truncated {
        return Err(ApiError::new(503, "Git 系统 safe.directory 配置超过读取上限"));
    }
    let global = git_process_with_config_sources(
        &probe_dir,
        &[
            "config",
            "--null",
            "--includes",
            "--global",
            "--get-all",
            "safe.directory",
        ],
        MAX_SAFE_DIRECTORY_BYTES,
        &[],
        true,
    )
    .await?;
    if global.truncated {
        return Err(ApiError::new(503, "Git 全局 safe.directory 配置超过读取上限"));
    }
    let system_bytes = if system.success {
        system.bytes.as_slice()
    } else {
        &[]
    };
    let global_bytes = if global.success {
        global.bytes.as_slice()
    } else {
        &[]
    };
    let entries = parse_safe_directory_config(system_bytes, global_bytes)?;
    *guard = Some(SafeDirectoryCache {
        key,
        loaded_at: Instant::now(),
        entries: entries.clone(),
    });
    Ok(entries)
}

async fn git_safe_read_config(cwd: &Path) -> Result<Vec<String>, ApiError> {
    // 用户要求远程变更准确且高效：恢复换行、属性和忽略规则，
    // 避免全局 binary 属性丢失后对字体等大文件重复进行文本转换检查；
    // 仍隔离钩子、过滤器和外部命令，不能整体重新启用全局配置。
    // 按 Git 自身的 include / worktree 优先级读取，后出现的同名配置覆盖前值。
    let output = git_process_with_config_sources(
        cwd,
        &[
            "config",
            "--null",
            "--includes",
            "--type=bool-or-str",
            "--get-regexp",
            r"^core\.(autocrlf|eol)$",
        ],
        16 * 1024,
        &[],
        true,
    )
    .await?;
    if output.truncated || !matches!(output.exit_code, Some(0 | 1)) {
        return Err(ApiError::new(503, "无法读取 Git 换行设置"));
    }
    let mut config = parse_git_text_config(&output.bytes)?;
    // 属性和忽略路径合并读取，不增加每次 status/diff 的 Git 调用数。
    // 由 Git 展开 ~/ 并按 include、仓库及工作树顺序返回；未配置时保留 XDG 默认路径。
    let paths = git_process_with_config_sources(
        cwd,
        &[
            "config",
            "--null",
            "--includes",
            "--type=path",
            "--get-regexp",
            r"^core\.(excludesfile|attributesfile)$",
        ],
        32 * 1024,
        &[],
        true,
    )
    .await?;
    if paths.truncated || !matches!(paths.exit_code, Some(0 | 1)) {
        return Err(ApiError::new(503, "无法读取 Git 属性或忽略文件设置"));
    }
    config.extend(parse_git_path_config(&paths.bytes)?);
    Ok(config)
}

fn parse_git_path_config(bytes: &[u8]) -> Result<Vec<String>, ApiError> {
    let mut excludes = None;
    let mut attributes = None;
    for record in bytes
        .split(|byte| *byte == 0)
        .filter(|part| !part.is_empty())
    {
        let record = std::str::from_utf8(record)
            .map_err(|_| ApiError::new(503, "Git 属性或忽略文件路径编码无效"))?;
        let (key, path) = record
            .split_once('\n')
            .ok_or_else(|| ApiError::new(503, "Git 属性或忽略文件路径格式无效"))?;
        // 后出现的同名设置优先，显式空值也必须保留；仅放行这两个数据文件路径。
        match key {
            "core.excludesfile" => excludes = Some(format!("{key}={path}")),
            "core.attributesfile" => attributes = Some(format!("{key}={path}")),
            _ => return Err(ApiError::new(503, "Git 属性或忽略文件设置无效")),
        }
    }
    Ok([excludes, attributes].into_iter().flatten().collect())
}

fn parse_git_text_config(bytes: &[u8]) -> Result<Vec<String>, ApiError> {
    let mut autocrlf = None;
    let mut eol = None;
    for record in bytes
        .split(|byte| *byte == 0)
        .filter(|part| !part.is_empty())
    {
        let record =
            std::str::from_utf8(record).map_err(|_| ApiError::new(503, "Git 换行设置编码无效"))?;
        let (key, value) = record
            .split_once('\n')
            .ok_or_else(|| ApiError::new(503, "Git 换行设置格式无效"))?;
        let value = value.to_ascii_lowercase();
        match key {
            "core.autocrlf" if matches!(value.as_str(), "true" | "false" | "input") => {
                autocrlf = Some(value);
            }
            "core.eol" if matches!(value.as_str(), "lf" | "crlf" | "native") => {
                eol = Some(value);
            }
            _ => return Err(ApiError::new(503, "Git 换行设置包含无效值")),
        }
    }
    Ok([
        autocrlf.map(|value| format!("core.autocrlf={value}")),
        eol.map(|value| format!("core.eol={value}")),
    ]
    .into_iter()
    .flatten()
    .collect())
}

async fn git_process(
    cwd: &Path,
    args: &[&str],
    limit: usize,
    config: &[String],
) -> Result<GitOutput, ApiError> {
    git_process_with_config_sources(cwd, args, limit, config, false).await
}

async fn git_process_with_config_sources(
    cwd: &Path,
    args: &[&str],
    limit: usize,
    config: &[String],
    read_config_sources: bool,
) -> Result<GitOutput, ApiError> {
    let mut command = crate::process::hidden_tokio_command("git");
    command
        .arg("--no-pager")
        .arg("--literal-pathspecs")
        .args(["-c", "core.fsmonitor=false"])
        .args([
            "-c",
            if cfg!(windows) {
                "core.hooksPath=NUL"
            } else {
                "core.hooksPath=/dev/null"
            },
        ])
        .args(["-c", "diff.external="])
        .args(["-c", "core.quotePath=false"])
        .args(["-c", "status.submoduleSummary=false"])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for setting in config {
        command.args(["-c", setting]);
    }
    command.args(args);
    // Ignore inherited Git redirection, configuration injection and helper settings.
    for (key, _) in std::env::vars_os().filter(|(key, _)| {
        key.to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("GIT_")
    }) {
        command.env_remove(key);
    }
    command
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_TERMINAL_PROMPT", "0");
    if !read_config_sources {
        command.env("GIT_CONFIG_NOSYSTEM", "1").env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        );
    }
    let mut child = command
        .spawn()
        .map_err(|_| ApiError::new(503, "无法启动 Git，请在电脑端安装 Git 并确认 PATH 可用"))?;
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let read = async {
        let (output, error, status) = tokio::join!(
            bounded_read(stdout, limit),
            bounded_read(stderr, MAX_STDERR_BYTES),
            child.wait(),
        );
        let (bytes, truncated) = output.map_err(|_| ApiError::new(503, "无法读取 Git 命令结果"))?;
        let (stderr, stderr_truncated) =
            error.map_err(|_| ApiError::new(503, "无法读取 Git 错误结果"))?;
        let status = status.map_err(|_| ApiError::new(503, "无法等待 Git 命令完成"))?;
        if stderr_truncated && !truncated {
            return Err(ApiError::new(
                503,
                "Git 错误输出超过上限，请在电脑端检查仓库",
            ));
        }
        Ok(GitOutput {
            bytes,
            stderr,
            success: status.success(),
            exit_code: status.code(),
            truncated,
        })
    };
    match tokio::time::timeout(GIT_TIMEOUT, read).await {
        Ok(result) => result,
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            Err(ApiError::new(504, "Git 读取超时，请在电脑端检查仓库后重试"))
        }
    }
}

async fn bounded_read(
    reader: impl AsyncRead + Unpin,
    limit: usize,
) -> std::io::Result<(Vec<u8>, bool)> {
    let mut bytes = Vec::with_capacity(limit.min(64 * 1024));
    reader
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .await?;
    let truncated = bytes.len() > limit;
    bytes.truncate(limit);
    Ok((bytes, truncated))
}

fn stamp(metadata: &Metadata) -> FileStamp {
    FileStamp {
        size: metadata.len(),
        modified: metadata.modified().ok(),
        resolved_path: None,
    }
}

fn read_local(root: &Path, relative: &str) -> Result<Side, ApiError> {
    read_local_with_prefix(root, relative, false)
}

fn read_local_with_prefix(
    root: &Path,
    relative: &str,
    allow_prefix: bool,
) -> Result<Side, ApiError> {
    let file = match open_local(root, relative) {
        Ok(file) => file,
        Err(error) if error.code == 422 => return Ok(Side::unsupported()),
        Err(error) => return Err(error),
    };
    let Some(mut file) = file else {
        return Ok(Side::absent());
    };
    let metadata = file
        .metadata()
        .map_err(|_| ApiError::new(503, "无法读取文件属性"))?;
    if !metadata.is_file() {
        return Ok(Side {
            size: metadata.len(),
            kind: SideKind::Unsupported,
            stamp: Some(stamp(&metadata)),
        });
    }
    let truncated = metadata.len() > MAX_IMAGE_BYTES as u64;
    let mut bytes = Vec::new();
    if !truncated || allow_prefix {
        let limit = if truncated {
            MAX_IMAGE_BYTES
        } else {
            MAX_IMAGE_BYTES + 1
        };
        file.by_ref()
            .take(limit as u64)
            .read_to_end(&mut bytes)
            .map_err(|_| ApiError::new(503, "无法读取工作目录文件内容"))?;
        if bytes.len() > MAX_IMAGE_BYTES
            || bytes.len() as u64
                != if truncated {
                    MAX_IMAGE_BYTES as u64
                } else {
                    metadata.len()
                }
            || stamp(
                &file
                    .metadata()
                    .map_err(|_| ApiError::new(503, "无法校验文件属性"))?,
            ) != stamp(&metadata)
        {
            return Err(ApiError::new(409, "文件在读取期间更新，请刷新后重试"));
        }
    }
    Ok(Side::regular(
        metadata.len(),
        bytes,
        truncated,
        Some(stamp(&metadata)),
    ))
}

fn local_stamp(root: &Path, relative: &str) -> Result<Option<FileStamp>, ApiError> {
    open_local(root, relative)?
        .map(|file| file.metadata().map(|metadata| stamp(&metadata)))
        .transpose()
        .map_err(|_| ApiError::new(503, "无法校验文件属性"))
}

fn read_symlink_or_local(root: &Path, relative: &str) -> Result<Side, ApiError> {
    let path = safe_local_path(root, relative)?;
    match std::fs::symlink_metadata(&path) {
        Ok(metadata) if is_link(&metadata) => {
            if let Ok(target) = std::fs::read_link(&path) {
                let bytes = target.to_string_lossy().into_owned().into_bytes();
                let size = bytes.len() as u64;
                let truncated = bytes.len() > MAX_IMAGE_BYTES;
                return Ok(Side::symlink_target(
                    size,
                    if truncated { Vec::new() } else { bytes },
                    truncated,
                ));
            }
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Side::absent()),
        Err(_) => return Err(ApiError::new(403, "无法读取已跟踪符号链接属性")),
    }
    read_local(root, relative)
}

fn tracked_target_parts(target: &Path) -> Result<(&Path, &str), ApiError> {
    target
        .parent()
        .zip(target.file_name().and_then(|name| name.to_str()))
        .ok_or_else(|| ApiError::new(422, "已跟踪文件的实际路径无法识别"))
}

fn read_tracked_local(root: &Path, relative: &str) -> Result<Side, ApiError> {
    let target = match tracked_local_target(root, relative) {
        Ok(Some(target)) => target,
        Ok(None) => return Ok(Side::absent()),
        Err(error) if error.code == 422 => return Ok(Side::unsupported()),
        Err(error) => return Err(error),
    };
    // 目录联接可以指向本机共享目录，但只读取 index 已确认的单个普通文件。
    // 固定解析后的目标再打开，并在读后及响应前复核目标，防止联接被切换后混入另一文件。
    let (parent, name) = tracked_target_parts(&target)?;
    let mut side = read_local(parent, name)?;
    if tracked_local_target(root, relative)?.as_ref() != Some(&target) {
        return Err(ApiError::new(409, "目录联接目标已变化，请刷新后重试"));
    }
    if let Some(stamp) = &mut side.stamp {
        stamp.resolved_path = Some(target);
    }
    Ok(side)
}

fn tracked_local_stamp(root: &Path, relative: &str) -> Result<Option<FileStamp>, ApiError> {
    let Some(target) = tracked_local_target(root, relative)? else {
        return Ok(None);
    };
    let (parent, name) = tracked_target_parts(&target)?;
    let mut stamp = local_stamp(parent, name)?;
    if tracked_local_target(root, relative)?.as_ref() != Some(&target) {
        return Err(ApiError::new(409, "目录联接目标已变化，请刷新后重试"));
    }
    if let Some(stamp) = &mut stamp {
        stamp.resolved_path = Some(target);
    }
    Ok(stamp)
}

// 校验 ICO 容器帧载荷头（PNG 帧读 IHDR，DIB 帧读 BITMAPINFOHEADER 且高度为 2×图标高）。
fn ico_payload_dimensions(head: &[u8]) -> Option<(u32, u32)> {
    if head.len() >= 24 && head.starts_with(b"\x89PNG\r\n\x1a\n") && &head[12..16] == b"IHDR" {
        let w = u32::from_be_bytes([head[16], head[17], head[18], head[19]]);
        let h = u32::from_be_bytes([head[20], head[21], head[22], head[23]]);
        return (w > 0 && h > 0).then_some((w, h));
    }
    if head.len() >= 40 {
        let bi_size = u32::from_le_bytes([head[0], head[1], head[2], head[3]]);
        let bi_width = i32::from_le_bytes([head[4], head[5], head[6], head[7]]);
        let bi_height = i32::from_le_bytes([head[8], head[9], head[10], head[11]]);
        let bi_planes = u16::from_le_bytes([head[12], head[13]]);
        if matches!(bi_size, 40 | 52 | 56 | 108 | 124) && bi_width > 0 && bi_planes == 1 {
            let h = bi_height.unsigned_abs() / 2;
            if h > 0 {
                return Some((bi_width as u32, h));
            }
        }
    }
    None
}

// 仅接受 Windows ICO（idType=1，拒绝 .cur）且目录项偏移合法；首帧头落在采样窗内时一并核验 PNG/DIB 载荷签名。
fn is_ico_prefix(bytes: &[u8]) -> bool {
    if bytes.len() < 22 || bytes[0..4] != [0x00, 0x00, 0x01, 0x00] {
        return false;
    }
    let count = u16::from_le_bytes([bytes[4], bytes[5]]) as usize;
    if count == 0 || count > 256 {
        return false;
    }
    let dir_end = 6usize.saturating_add(count.saturating_mul(16));
    let res_size = u32::from_le_bytes([bytes[14], bytes[15], bytes[16], bytes[17]]) as usize;
    let offset = u32::from_le_bytes([bytes[18], bytes[19], bytes[20], bytes[21]]) as usize;
    if res_size < 24 || offset < dir_end {
        return false;
    }
    if let Some(payload) = bytes.get(offset..) {
        let avail = payload.len().min(res_size);
        if avail >= 40 || (avail >= 24 && payload.starts_with(b"\x89PNG\r\n\x1a\n")) {
            return ico_payload_dimensions(&payload[..avail]).is_some();
        }
    }
    true
}

fn raster_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else if is_ico_prefix(bytes) {
        // 用户要求文件预览增加 ICO 格式支持，复用位图预览与浏览器原图链路。
        Some("image/x-icon")
    } else {
        None
    }
}

fn raster_extension(path: &str) -> bool {
    raster_extension_mime(path).is_some()
}

fn is_svg_path(path: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|value| value.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("svg"))
}

fn css_compact_has_unsafe_marker(compact: &str) -> bool {
    if [
        "javascript:",
        "vbscript:",
        "expression(",
        "@import",
        "behavior:",
        "-moz-binding",
        "data:text/html",
        "data:image/svg",
        "image-set(",
        "-webkit-image-set(",
    ]
    .iter()
    .any(|marker| compact.contains(marker))
    {
        return true;
    }
    // 仅允许指向当前文档内部锚点的完整 url(#id) / url('#id') / url("#id")；
    // 校验至闭合 ')'，对带引号与无引号分支均禁止 '('/';'/'{'/'}'/'/'/'\\' 等结构字符，且不跳段扫描。
    let valid_fragment_id = |body: &str| {
        body.len() >= 2
            && body.starts_with('#')
            && !body[1..].contains(['"', '\'', '(', ')', ';', '{', '}', '/', '\\', ':'])
    };
    let mut search = compact;
    while let Some(idx) = search.find("url(") {
        let after = &search[idx + 4..];
        let Some(close) = after.find(')') else {
            return true;
        };
        let inside = &after[..close];
        if let Some(rest) = inside.strip_prefix('"') {
            let Some(body) = rest.strip_suffix('"') else {
                return true;
            };
            if !valid_fragment_id(body) {
                return true;
            }
        } else if let Some(rest) = inside.strip_prefix('\'') {
            let Some(body) = rest.strip_suffix('\'') else {
                return true;
            };
            if !valid_fragment_id(body) {
                return true;
            }
        } else if !valid_fragment_id(inside) {
            return true;
        }
        search = after;
    }
    false
}

fn decode_css_compact(value: &str, strip_comments: bool) -> Option<String> {
    // 遵循 CSS Syntax Level 3：解码反斜杠转义（含 \HHHHHH 与转义续行 \CRLF），
    // 遇 DEL(0x7f) / C1 控制字符(U+0080..=U+009F) fail-closed，
    // 且仅裁剪 ASCII 空白与 C0 控制字符，防止与 WHATWG URL 规范差异绕过 '#' 锚点校验。
    let chars: Vec<char> = value.chars().collect();
    let mut compact = String::with_capacity(value.len());
    let mut quote: Option<char> = None;
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if strip_comments
            && quote.is_none()
            && ch == '/'
            && i + 1 < chars.len()
            && chars[i + 1] == '*'
        {
            i += 2;
            let mut closed = false;
            while i + 1 < chars.len() {
                if chars[i] == '*' && chars[i + 1] == '/' {
                    i += 2;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                return None;
            }
            continue;
        }
        if ch == '\\' {
            i += 1;
            if i >= chars.len() {
                return None;
            }
            if chars[i] == '\r' && i + 1 < chars.len() && chars[i + 1] == '\n' {
                i += 2;
                continue;
            }
            if chars[i].is_ascii_hexdigit() {
                let mut hex_val: u32 = 0;
                let mut count = 0;
                while i < chars.len() && count < 6 && chars[i].is_ascii_hexdigit() {
                    hex_val = (hex_val << 4) | chars[i].to_digit(16).unwrap_or(0);
                    i += 1;
                    count += 1;
                }
                if i < chars.len()
                    && chars[i] == '\r'
                    && i + 1 < chars.len()
                    && chars[i + 1] == '\n'
                {
                    i += 2;
                } else if i < chars.len() && matches!(chars[i], ' ' | '\t' | '\n' | '\r' | '\x0c')
                {
                    i += 1;
                }
                let decoded = char::from_u32(hex_val)?;
                if decoded == '\0' || decoded == '\x7f' || ('\u{0080}'..='\u{009f}').contains(&decoded) {
                    return None;
                }
                if !decoded.is_ascii_whitespace() && !decoded.is_ascii_control() {
                    compact.push(decoded.to_ascii_lowercase());
                }
            } else {
                let escaped = chars[i];
                i += 1;
                if escaped == '\0' || escaped == '\x7f' || ('\u{0080}'..='\u{009f}').contains(&escaped) {
                    return None;
                }
                if !escaped.is_ascii_whitespace() && !escaped.is_ascii_control() {
                    compact.push(escaped.to_ascii_lowercase());
                }
            }
            continue;
        }
        if ch == '\x7f' || ('\u{0080}'..='\u{009f}').contains(&ch) {
            return None;
        }
        if let Some(q) = quote {
            if ch == q || matches!(ch, '\n' | '\r' | '\x0c') {
                quote = None;
            }
        } else if ch == '\'' || ch == '"' {
            quote = Some(ch);
        }
        if !ch.is_ascii_whitespace() && !ch.is_ascii_control() {
            compact.push(ch.to_ascii_lowercase());
        }
        i += 1;
    }
    Some(compact)
}

fn svg_text_has_unsafe_uri(value: &str) -> bool {
    // 双通道校验：去注释态防 u/**/rl(...) / @im/**/port 拆分绕过，保留原文态杜绝任何引号极性反转吞噬外链。
    let Some(stripped) = decode_css_compact(value, true) else {
        return true;
    };
    let Some(unstripped) = decode_css_compact(value, false) else {
        return true;
    };
    css_compact_has_unsafe_marker(&stripped) || css_compact_has_unsafe_marker(&unstripped)
}

fn svg_preview_bytes<'a>(path: &str, bytes: &'a [u8]) -> Option<&'a [u8]> {
    if !is_svg_path(path) || bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES || bytes.contains(&0)
    {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    // 使用真实 XML 解析器（禁用 DTD/实体展开），彻底防御命名空间前缀（如 <s:script>）、
    // 字符实体、属性空格（onload =）以及未列举事件属性（onbegin/onfocusin 等）绕过。
    let doc = roxmltree::Document::parse_with_options(
        text,
        roxmltree::ParsingOptions {
            allow_dtd: false,
            ..Default::default()
        },
    )
    .ok()?;
    let root_el = doc.root_element();
    if !root_el.tag_name().name().eq_ignore_ascii_case("svg")
        || root_el
            .tag_name()
            .namespace()
            .is_some_and(|ns| !ns.eq_ignore_ascii_case("http://www.w3.org/2000/svg"))
    {
        return None;
    }
    for node in doc.descendants() {
        if node.is_pi() {
            return None;
        }
        if !node.is_element() {
            continue;
        }
        // 拒绝 XHTML / MathML / XUL 等非 SVG 可激活命名空间元素（如 <h:img srcset=...>）。
        if node.tag_name().namespace().is_some_and(|ns| {
            ns.eq_ignore_ascii_case("http://www.w3.org/1999/xhtml")
                || ns.eq_ignore_ascii_case("http://www.w3.org/1998/Math/MathML")
                || ns.eq_ignore_ascii_case("http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul")
        }) {
            return None;
        }
        let tag = node.tag_name().name().to_ascii_lowercase();
        if matches!(
            tag.as_str(),
            "script"
                | "foreignobject"
                | "iframe"
                | "object"
                | "embed"
                | "applet"
                | "frame"
                | "frameset"
                | "meta"
                | "link"
                | "base"
                | "audio"
                | "video"
                | "handler"
                | "listener"
                | "animate"
                | "set"
                | "animatetransform"
                | "animatemotion"
                | "animatecolor"
                | "mpath"
        ) {
            return None;
        }
        if tag == "style" {
            // roxmltree::Node::text() 在 Comment 节点上也会返回值；仅合并真正文本子节点，跳过注释，拒绝嵌套元素。
            let mut combined = String::new();
            for child in node.children() {
                if child.is_text() {
                    if let Some(css) = child.text() {
                        combined.push_str(css);
                    }
                } else if child.is_comment() {
                    continue;
                } else {
                    return None;
                }
            }
            if svg_text_has_unsafe_uri(&combined) {
                return None;
            }
        }
        for attr in node.attributes() {
            let name = attr.name().to_ascii_lowercase();
            let val = attr.value();
            if name.starts_with("on") {
                return None;
            }
            if matches!(
                name.as_str(),
                "src" | "srcset" | "imagesrcset" | "ping" | "action" | "formaction" | "data" | "poster"
            ) {
                return None;
            }
            // 仅 href / xlink:href 允许页内 # 锚点，且按 WHATWG URL 规范仅裁剪首尾 ASCII C0 与 0x20，不裁剪 U+00A0 等非 ASCII 空白。
            if name == "href"
                && !val
                    .trim_matches(|c: char| (c as u32) <= 0x20)
                    .starts_with('#')
            {
                return None;
            }
            if svg_text_has_unsafe_uri(val) {
                return None;
            }
        }
    }
    Some(bytes)
}

fn raster_extension_mime(path: &str) -> Option<&'static str> {
    Path::new(path)
        .extension()
        .and_then(|value| value.to_str())
        .and_then(|extension| match extension.to_ascii_lowercase().as_str() {
            "png" => Some("image/png"),
            "jpg" | "jpeg" => Some("image/jpeg"),
            "gif" => Some("image/gif"),
            "webp" => Some("image/webp"),
            "ico" => Some("image/x-icon"),
            _ => None,
        })
}

fn browser_file_mime(path: &str, bytes: &[u8]) -> (&'static str, bool) {
    if let Some(mime) = raster_mime(bytes) {
        return (mime, false);
    }
    let extension = Path::new(path)
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase());
    match extension.as_deref() {
        Some("html" | "htm" | "xhtml") => ("text/html; charset=utf-8", true),
        Some("css") => ("text/css; charset=utf-8", false),
        Some("js" | "mjs" | "cjs") => ("application/javascript; charset=utf-8", false),
        Some("json" | "jsonl" | "map") => ("application/json; charset=utf-8", false),
        Some("svg") if svg_preview_bytes(path, bytes).is_some() => ("image/svg+xml", false),
        Some("xml") => ("application/xml; charset=utf-8", false),
        Some("pdf") => ("application/pdf", false),
        Some("png" | "jpg" | "jpeg" | "gif" | "webp" | "ico") => ("application/octet-stream", false),
        _ if is_text(bytes) => ("text/plain; charset=utf-8", false),
        _ => ("application/octet-stream", false),
    }
}

fn is_text(bytes: &[u8]) -> bool {
    !bytes.contains(&0) && std::str::from_utf8(bytes).is_ok()
}

fn added_diff(path: &str, bytes: &[u8]) -> GitOutput {
    let text = String::from_utf8_lossy(bytes);
    let count = text.lines().count();
    let label = serde_json::to_string(&format!("b/{path}")).unwrap_or_default();
    let mut diff = format!("--- /dev/null\n+++ {label}\n");
    if count > 0 {
        diff.push_str(&format!("@@ -0,0 +1,{count} @@\n"));
    }
    let mut truncated = false;
    for line in text.split_inclusive('\n') {
        let missing_newline = if line.ends_with('\n') {
            ""
        } else {
            "\n\\ No newline at end of file\n"
        };
        if diff.len() + line.len() + 1 + missing_newline.len() > MAX_DIFF_BYTES {
            truncated = true;
            break;
        }
        diff.push('+');
        diff.push_str(line);
        diff.push_str(missing_newline);
    }
    GitOutput {
        bytes: diff.into_bytes(),
        stderr: Vec::new(),
        success: true,
        exit_code: Some(0),
        truncated,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use fs_policy::ResolvedWorkspacePath;
    use std::fs::OpenOptions;

    #[test]
    #[cfg(windows)]
    fn wsl_session_file_references_share_project_boundary_and_reject_escapes() {
        let root = Path::new(r"\\wsl.localhost\Ubuntu\home\alice\repo");
        for requested in [
            "/home/alice/repo/src/main.rs",
            r"\\wsl$\Ubuntu\home\alice\repo\src\main.rs",
            r"\\?\UNC\wsl.localhost\Ubuntu\home\alice\repo\src\main.rs",
            "src/main.rs",
        ] {
            assert_eq!(
                project_relative_path(root, requested, false).unwrap(),
                "src/main.rs"
            );
        }
        for outside in [
            "/home/alice/repo-other/key",
            "/home/alice/repo/../key",
            r"\\wsl$\Other\home\alice\repo\key",
            "src/../../key",
        ] {
            assert!(
                project_relative_path(root, outside, false).is_err(),
                "{outside}"
            );
        }
        assert_eq!(
            project_relative_path(Path::new(r"E:\repo"), "/mnt/e/repo/README.md", false).unwrap(),
            "README.md"
        );
        assert!(workspace_root_matches(&root.join("src"), root));
        assert!(!workspace_root_matches(
            Path::new(r"\\wsl.localhost\Other\home\alice\repo"),
            root
        ));
    }

    fn fixture_dir() -> tempfile::TempDir {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
        std::fs::create_dir_all(&root).unwrap();
        tempfile::Builder::new()
            .prefix("remote-workspace-")
            .tempdir_in(root)
            .unwrap()
    }

    #[test]
    fn harness_file_access_reads_config_and_shared_skills_with_bounded_roots() {
        let fixture = fixture_dir();
        let home = std::fs::canonicalize(fixture.path()).unwrap();
        let roots = [home.join(".codex"), home.join(".agents")];
        std::fs::create_dir_all(roots[0].join("plugins/example")).unwrap();
        std::fs::create_dir_all(roots[1].join("skills/example")).unwrap();
        for (root, path, text) in [
            (&roots[0], "config.toml", "model = \"fixture-model\"\n"),
            (&roots[0], "AGENTS.md", "全局指令"),
            (&roots[0], "plugins/example/README.md", "插件说明"),
            (&roots[1], "skills/example/SKILL.md", "共享 Skill"),
        ] {
            std::fs::write(root.join(path), text).unwrap();
            let requested = display_project_path(&root.join(path));
            let (resolved, relative) = harness_file_target(&roots, &requested).unwrap();
            assert_eq!(relative, path);
            let result = project_file_content(&resolved, &relative).unwrap();
            assert_eq!(result["kind"], "text");
            assert_eq!(result["text"], text);
            assert_eq!(result["root"], display_project_path(root));
            assert_eq!(
                local_browser_file_url(&resolved, &relative).unwrap(),
                reqwest::Url::from_file_path(root.join(path)).unwrap()
            );
        }
        for outside in [
            home.join("private.txt"),
            home.join(".codex-other/config.toml"),
            home.join(".claude/settings.json"),
            roots[0].join("../private.txt"),
            roots[0].join("plugins/../../private.txt"),
            roots[0].join(".git/config"),
            roots[0].join("config.toml:stream"),
        ] {
            assert!(
                harness_file_target(&roots, &display_project_path(&outside)).is_err(),
                "{outside:?}"
            );
        }
    }

    #[test]
    fn local_unrestricted_target_reads_outside_files_but_keeps_path_safety_rules() {
        // 用户要求（2026-12-06）：本机客户端可查看项目与引擎目录之外的本机文件，仍保留路径安全约束。
        let project = fixture_dir();
        let project_root = std::fs::canonicalize(project.path()).unwrap();
        let outside = fixture_dir();
        let outside_root = std::fs::canonicalize(outside.path()).unwrap();
        std::fs::create_dir_all(outside_root.join("docs/sub")).unwrap();
        std::fs::create_dir_all(outside_root.join(".git")).unwrap();
        std::fs::write(outside_root.join("docs/note.md"), "项目外的说明").unwrap();
        std::fs::write(outside_root.join(".git/config"), "[core]").unwrap();
        let requested = display_project_path(&outside_root.join("docs/note.md"));
        let (root, relative) = local_unrestricted_target(&project_root, &requested).unwrap();
        assert_eq!(relative, "note.md");
        assert_eq!(
            display_project_path(&root),
            display_project_path(&outside_root.join("docs"))
        );
        let content = project_file_content(&root, &relative).unwrap();
        assert_eq!(content["kind"], "text");
        assert_eq!(content["text"], "项目外的说明");
        assert_eq!(
            local_browser_file_url(&root, &relative).unwrap(),
            reqwest::Url::from_file_path(outside_root.join("docs/note.md")).unwrap()
        );
        // 目录同样可以预览，下一级沿用同一规则。
        let (dir_root, dir_name) = local_unrestricted_target(
            &project_root,
            &display_project_path(&outside_root.join("docs/sub")),
        )
        .unwrap();
        assert_eq!(dir_name, "sub");
        assert_eq!(
            project_directory_preview(&dir_root, &dir_name)
                .unwrap()
                .unwrap()["kind"],
            "directory"
        );

        let drive_root = if cfg!(windows) { "C:/" } else { "/" };
        let rejected = [
            // 路径穿越、.git 内部文件、NTFS 备用数据流。
            (
                format!(
                    "{}/docs/../docs/note.md",
                    display_project_path(&outside_root)
                ),
                400,
            ),
            (display_project_path(&outside_root.join(".git/config")), 403),
            (format!("{}:stream", requested), 400),
            // 不能指定磁盘根目录本身，相对路径和“当前盘相对”写法不属于外部绝对路径。
            (drive_root.to_owned(), 400),
            ("relative/file.md".to_owned(), 403),
            ("C:config.toml".to_owned(), 403),
            // 网络路径在访问磁盘前直接拒绝。
            ("//server/share/secret.txt".to_owned(), 403),
        ];
        for (path, code) in rejected {
            let error = local_unrestricted_target(&project_root, &path).unwrap_err();
            assert_eq!(error.code, code, "{path}");
        }
        if cfg!(windows) {
            // Windows 上无盘符的 /xxx 会被系统当成当前盘根目录，不能当作本机路径。
            assert_eq!(
                local_unrestricted_target(&project_root, "/etc/hosts")
                    .unwrap_err()
                    .code,
                403
            );
        }
        assert_eq!(
            local_unrestricted_target(
                &project_root,
                &display_project_path(&outside_root.join("missing/none.md"))
            )
            .unwrap_err()
            .code,
            404
        );
    }

    #[tokio::test]
    async fn outside_project_files_are_readable_only_by_the_local_desktop_client() {
        let (_fixture, _state, repo) = fixture_repo().await;
        let outside = fixture_dir();
        let outside_root = std::fs::canonicalize(outside.path()).unwrap();
        std::fs::write(outside_root.join("secret.txt"), "本机文件").unwrap();
        let requested = display_project_path(&outside_root.join("secret.txt"));
        // 远程设备（网页、PWA、Android）仍只能访问项目与所属引擎目录。
        let remote = resolve_file_target_with_base(
            repo.root.clone(),
            &json!({}),
            &requested,
            false,
            PathBase::WorkspaceRoot,
            &repo.authorization,
        )
        .await
        .unwrap_err();
        assert_eq!(remote.code, 403);
        assert_eq!(remote.message, "只能查看当前会话项目或所属引擎目录内的文件");
        // 本机 Elves 客户端不再受此限制。
        let desktop = super::super::tests::desktop_authorization(repo.authorization.clone()).await;
        let (root, relative) = resolve_file_target_with_base(
            repo.root.clone(),
            &json!({}),
            &requested,
            false,
            PathBase::WorkspaceRoot,
            &desktop,
        )
        .await
        .unwrap();
        assert_eq!(relative, "secret.txt");
        assert_eq!(
            project_file_content(&root, &relative).unwrap()["text"],
            "本机文件"
        );
        // 项目内文件仍按原规则解析，不受兜底影响；目录列表仍以项目为根。
        std::fs::write(repo.root.join("inside.txt"), "项目内").unwrap();
        let (inside_root, inside) = resolve_file_target_with_base(
            repo.root.clone(),
            &json!({}),
            "inside.txt",
            false,
            PathBase::WorkspaceRoot,
            &desktop,
        )
        .await
        .unwrap();
        assert_eq!(
            (inside_root, inside.as_str()),
            (repo.root.clone(), "inside.txt")
        );
        let listing = resolve_file_target_with_base(
            repo.root.clone(),
            &json!({}),
            &requested,
            true,
            PathBase::WorkspaceRoot,
            &desktop,
        )
        .await
        .unwrap_err();
        assert_eq!(listing.code, 403);
    }

    #[test]
    fn paths_exist_confirms_outside_files_only_for_the_local_desktop_client() {
        let project = fixture_dir();
        let project_root = std::fs::canonicalize(project.path()).unwrap();
        let outside = fixture_dir();
        let outside_root = std::fs::canonicalize(outside.path()).unwrap();
        std::fs::write(outside_root.join("note.md"), "x").unwrap();
        let existing = display_project_path(&outside_root.join("note.md"));
        let missing = display_project_path(&outside_root.join("missing.md"));
        let evaluate = |local: bool| {
            let (classified, needs) = classify_paths_exist_targets(
                &project_root,
                &project_root,
                vec![existing.clone(), missing.clone()],
                PathBase::WorkspaceRoot,
            );
            assert!(needs);
            evaluate_paths_exist_batch(
                &project_root,
                Vec::new(),
                classified,
                local,
                &AtomicBool::new(false),
                Instant::now() + PATHS_EXIST_TIMEOUT,
            )
            .unwrap()
        };
        let remote = evaluate(false);
        assert_eq!(remote[&existing], json!(false));
        let local = evaluate(true);
        assert_eq!(
            local[&existing],
            json!(true),
            "本机客户端可确认项目外文件存在"
        );
        assert_eq!(local[&missing], json!(false));
    }

    struct WorkspaceTestBridge {
        cwd: PathBuf,
    }

    #[async_trait::async_trait]
    impl super::super::TestRemoteBackend for WorkspaceTestBridge {
        async fn call(&self, action: &str, mut payload: Value) -> anyhow::Result<Value> {
            anyhow::ensure!(action == "workspaceContext", "此测试仅解析工作目录");
            payload["ok"] = json!(true);
            payload["hostId"] = json!("local");
            payload["cwd"] = json!(self.cwd);
            Ok(payload)
        }
    }

    async fn fixture_repo() -> (tempfile::TempDir, tempfile::TempDir, Repository) {
        fixture_repo_in(fixture_dir(), true).await
    }

    async fn fixture_repo_in(
        fixture: tempfile::TempDir,
        initialize_git: bool,
    ) -> (tempfile::TempDir, tempfile::TempDir, Repository) {
        use super::super::{
            Device, HarnessController, RemoteAccessSettings, configure_access_key, hash, now_ms,
        };
        use std::sync::Arc;
        use std::sync::atomic::Ordering;
        let root = std::fs::canonicalize(fixture.path()).unwrap();
        if initialize_git {
            assert!(
                git_unchecked(&root, &["init", "--quiet"], 16 * 1024)
                    .await
                    .unwrap()
                    .success
            );
        }
        let state = fixture_dir();
        configure_access_key(state.path(), "workspace-detail-test-key").unwrap();
        // 这些回归测试已授权设备的文件读取，使用合法的无明文旧格式密钥记录。
        // 避免并行夹具反复淘汰单条 KDF 缓存导致授权过期；密钥校验由 credentials 测试覆盖。
        let key_path = state.path().join("remote-access-key.json");
        let mut key: Value = serde_json::from_slice(&std::fs::read(&key_path).unwrap()).unwrap();
        key["value"] = json!("");
        std::fs::write(key_path, serde_json::to_vec(&key).unwrap()).unwrap();
        let controller = HarnessController::with_test_backend(
            Arc::new(WorkspaceTestBridge { cwd: root.clone() }),
            state.path().to_owned(),
        )
        .unwrap();
        controller.publish_access_policy(&RemoteAccessSettings {
            enabled: true,
            read_only: true,
            ..RemoteAccessSettings::default()
        });
        controller.running.store(true, Ordering::SeqCst);
        let device = {
            let mut auth = controller.auth.lock().await;
            let device = Device {
                id: "workspace-detail-device".into(),
                name: "工作区详情回归".into(),
                token_hash: hash("workspace-detail-cookie"),
                client_id_hash: String::new(),
                created_at_ms: now_ms(),
                expires_at_ms: now_ms() + 120_000,
                last_seen_at_ms: now_ms(),
                key_id: auth.access_key.as_ref().unwrap().id.clone(),
                public_origin: None,
            };
            auth.devices.push(device.clone());
            device
        };
        let authorization = controller.authorization(device, None);
        let repo = if initialize_git {
            Repository::discover(root, authorization).await.unwrap()
        } else {
            Repository {
                root,
                authorization,
                head: None,
            }
        };
        (fixture, state, repo)
    }

    async fn fixture_detail(repo: &Repository, path: &str, section: &str) -> Value {
        let entry = repo
            .snapshot()
            .await
            .unwrap()
            .files
            .into_iter()
            .find(|entry| entry.path == path && entry.section == section)
            .unwrap();
        repo.detail(&entry).await.unwrap()
    }

    fn fixture_web_state(repo: &Repository) -> (WebState, HeaderMap) {
        let state = WebState {
            desktop: false,
            controller: repo.authorization.controller.clone(),
            settings: super::super::RemoteAccessSettings::default(),
        };
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            format!("{}=workspace-detail-cookie", super::super::COOKIE_NAME)
                .parse()
                .unwrap(),
        );
        (state, headers)
    }

    async fn fixture_response_json(response: Response) -> Value {
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let bytes = axum::body::to_bytes(response.into_body(), 16 * 1024 * 1024)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "显式运行：需要本机已运行项目指定的 Claude 测试发行版"]
    async fn workspace_preview_owned_wsl_project_reads_real_file() {
        let distribution = crate::claude::TEST_WSL_DISTRIBUTION;
        let dir = tempfile::Builder::new()
            .prefix("elves-file-preview-")
            .tempdir_in(crate::preferences::wsl_path(distribution, "/tmp").unwrap())
            .unwrap();
        let (_root, _data, repo) = fixture_repo_in(dir, false).await;
        let (s, h) = fixture_web_state(&repo);
        // 真实 WSL 文件系统，只在自建临时项目里测试；不读取实例用户配置或登录态。
        std::fs::write(repo.root.join("wide.txt"), vec![b'A'; 5 * 1024 * 1024]).unwrap();
        let result = fixture_response_json(
            preview::read(State(s), h, Json(json!({"threadId":"t","path":"wide.txt"})))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(result["kind"], "textWindow");
        assert_eq!(result["end"], 256 * 1024);
        assert!(
            result["root"]
                .as_str()
                .unwrap()
                .contains(distribution)
        );
    }

    #[tokio::test]
    async fn workspace_preview_windows_read_head_tail_bom_and_replace() {
        use std::io::{Seek, SeekFrom, Write};
        let (_root, _data, repo) = fixture_repo().await;
        let (s, h) = fixture_web_state(&repo);
        let read = |path: &str, w: Value| {
            preview::read(
                State(s.clone()),
                h.clone(),
                Json(json!({"threadId":"t","path":path,"window":w})),
            )
        };
        let mut f = File::create(repo.root.join("big.log")).unwrap();
        f.write_all(b"start").unwrap();
        f.set_len(200 * 1024 * 1024).unwrap();
        f.seek(SeekFrom::End(-(256 * 1024i64))).unwrap();
        f.write_all(&vec![b'z'; 256 * 1024]).unwrap();
        drop(f);
        // 稀疏文件头的零字节不是文本，给首部设置合法探测样本；尾部仍只读一个片段。
        let mut f = OpenOptions::new()
            .write(true)
            .open(repo.root.join("big.log"))
            .unwrap();
        f.write_all(&[b'a'; 4096]).unwrap();
        drop(f);
        let tail = fixture_response_json(read("big.log", json!({})).await.unwrap()).await;
        assert_eq!(tail["kind"], "textWindow");
        assert_eq!(tail["end"], 200 * 1024 * 1024);
        assert_eq!(tail["text"].as_str().unwrap().len(), 256 * 1024);
        let p = repo.root.join("wide.json");
        let mut bytes = vec![b'x'; 20 * 1024 * 1024];
        bytes[262143..262147].copy_from_slice("🙂".as_bytes());
        std::fs::write(&p, &bytes).unwrap();
        let first = fixture_response_json(read("wide.json", json!({})).await.unwrap()).await;
        assert_eq!(first["end"], 262143);
        let ver = &first["fileVersion"];
        let second = fixture_response_json(
            read(
                "wide.json",
                json!({"version":ver,"direction":"next","offset":first["end"]}),
            )
            .await
            .unwrap(),
        )
        .await;
        assert!(second["text"].as_str().unwrap().starts_with("🙂"));
        assert_eq!(second["start"], first["end"]);
        let previous = fixture_response_json(
            read(
                "wide.json",
                json!({"version":ver,"direction":"prev","offset":second["start"]}),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(previous["text"], first["text"]);
        std::fs::rename(&p, repo.root.join("old.json")).unwrap();
        std::fs::write(&p, &bytes).unwrap();
        assert_eq!(
            read("wide.json", json!({"version":ver,"direction":"tail"}))
                .await
                .unwrap_err()
                .code,
            409
        );
        let mut utf = vec![0xff, 0xfe];
        for _ in 0..131071 {
            utf.extend_from_slice(&[b'x', 0]);
        }
        utf.extend_from_slice(&[0x3d, 0xd8, 0x42, 0xde]);
        while utf.len() <= 4 * 1024 * 1024 {
            utf.extend_from_slice(&[b'x', 0]);
        }
        std::fs::write(repo.root.join("unicode.txt"), utf).unwrap();
        let first = fixture_response_json(read("unicode.txt", json!({})).await.unwrap()).await;
        assert_eq!(first["end"], 262144);
        let second = fixture_response_json(
            read(
                "unicode.txt",
                json!({"direction":"next","offset":first["end"],"version":first["fileVersion"]}),
            )
            .await
            .unwrap(),
        )
        .await;
        assert!(second["text"].as_str().unwrap().starts_with("🙂"));
    }

    #[tokio::test]
    async fn workspace_preview_expiry_rotation_and_in_place_change_stop_existing_streams() {
        use axum::http::Method;
        use std::io::Write;
        let (_fixture, keys, repo) = fixture_repo().await;
        let (s, h) = fixture_web_state(&repo);
        let path = repo.root.join("clip.mp4");
        let mut f = File::create(&path).unwrap();
        f.write_all(b"\0\0\0\x18ftypisom").unwrap();
        f.set_len(1024 * 1024).unwrap();
        drop(f);
        let query = json!({"threadId":"t","path":"clip.mp4"});
        let open = || preview::read(State(s.clone()), h.clone(), Json(query.clone()));
        let meta = fixture_response_json(open().await.unwrap()).await;
        let id = meta["resource"]
            .as_str()
            .unwrap()
            .rsplit('/')
            .next()
            .unwrap();
        let get = || {
            preview::media::content(
                State(s.clone()),
                AxumPath(id.into()),
                Method::GET,
                h.clone(),
            )
        };
        let mut stream = get().await.unwrap().into_body().into_data_stream();
        assert!(stream.next().await.unwrap().is_ok());
        {
            let mut a = s.controller.auth.lock().await;
            a.devices[0].expires_at_ms = crate::now_ms() - 1;
        }
        assert!(stream.next().await.unwrap().is_err());
        assert_eq!(get().await.unwrap_err().code, 401);
        drop(stream);
        {
            let mut a = s.controller.auth.lock().await;
            a.devices[0].expires_at_ms = crate::now_ms() + 120000;
        }
        let mut stream = get().await.unwrap().into_body().into_data_stream();
        assert!(stream.next().await.unwrap().is_ok());
        OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(512 * 1024)
            .unwrap();
        assert!(stream.next().await.unwrap().is_err());
        assert_eq!(get().await.unwrap_err().code, 409);
        drop(stream);
        let info = fixture_response_json(open().await.unwrap()).await;
        let id = info["resource"]
            .as_str()
            .unwrap()
            .rsplit('/')
            .next()
            .unwrap();
        let mut stream = preview::media::content(
            State(s.clone()),
            AxumPath(id.into()),
            Method::GET,
            h.clone(),
        )
        .await
        .unwrap()
        .into_body()
        .into_data_stream();
        assert!(stream.next().await.unwrap().is_ok());
        crate::configure_access_key(keys.path(), "rotated-only-for-this-isolated-fixture").unwrap();
        // 新请求实际刷新密钥及设备清单；旧响应也必须随之失效。
        assert_eq!(open().await.unwrap_err().code, 401);
        assert!(stream.next().await.unwrap().is_err());
    }

    #[tokio::test]
    async fn workspace_preview_remote_http_scope_ranges_and_revocation() {
        use std::io::{Seek, SeekFrom, Write};
        use std::sync::atomic::Ordering;
        let (_root, _data, repo) = fixture_repo().await;
        let (state, headers) = fixture_web_state(&repo);
        let mut f = File::create(repo.root.join("sample.mp4")).unwrap();
        f.write_all(b"\0\0\0\x18ftypisom").unwrap();
        f.set_len(2u64 << 30).unwrap();
        f.seek(SeekFrom::End(-4)).unwrap();
        f.write_all(b"TAIL").unwrap();
        drop(f);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mut settings = state.settings.clone();
        settings.port = addr.port();
        settings.enabled = true;
        let router = crate::web_router(state.controller.clone(), settings);
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await
            .unwrap()
        });
        let base = format!("http://{addr}");
        let url = format!("{base}/api/workspace/preview");
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let post = |v: Value| {
            client
                .post(&url)
                .header(header::ORIGIN, &base)
                .headers(headers.clone())
                .json(&v)
                .send()
        };
        let query = json!({"projectId":"p","path":"sample.mp4"});
        assert_eq!(
            client
                .post(&url)
                .json(&query)
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        assert_eq!(
            client
                .post(&url)
                .header(header::ORIGIN, &base)
                .json(&query)
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        assert_eq!(
            client
                .post(&url)
                .headers(headers.clone())
                .header(header::ORIGIN, "https://other.invalid")
                .json(&query)
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        for bad in [
            json!({"threadId":"t","projectId":"p","path":"sample.mp4"}),
            json!({"threadId":"t","path":"../outside"}),
            json!({"threadId":"t","path":"sample.mp4","cwd":"elsewhere"}),
            json!({"threadId":"t","path":"sample.mp4","download":true}),
        ] {
            assert!(post(bad).await.unwrap().status().is_client_error());
        }
        let resp = post(query.clone()).await.unwrap();
        let code = resp.status();
        let info: Value = resp.json().await.unwrap();
        assert_eq!(code, 200, "{info}");
        assert_eq!(info["kind"], "media");
        assert_eq!(info["size"], 2u64 << 30);
        let path = info["resource"].as_str().unwrap();
        let id = path.rsplit('/').next().unwrap();
        let resource = format!("{base}{path}");
        let get = || client.get(&resource).headers(headers.clone());
        let meta = client
            .head(&resource)
            .headers(headers.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(meta.status(), 200);
        assert_eq!(meta.headers()[header::ACCEPT_RANGES], "bytes");
        assert_eq!(
            meta.headers()[header::CONTENT_LENGTH],
            (2u64 << 30).to_string()
        );
        assert!(meta.bytes().await.unwrap().is_empty());
        assert_eq!(client.get(&resource).send().await.unwrap().status(), 401);
        let mut b = repo.authorization.device.clone();
        b.id = "second-device".into();
        b.token_hash = crate::hash("test-second-cookie");
        state.controller.auth.lock().await.devices.push(b);
        let mut bh = HeaderMap::new();
        bh.insert(
            header::COOKIE,
            format!("{}=test-second-cookie", crate::COOKIE_NAME)
                .parse()
                .unwrap(),
        );
        let second_info = fixture_response_json(
            preview::read(State(state.clone()), bh.clone(), Json(query.clone()))
                .await
                .unwrap(),
        )
        .await;
        let second_path = second_info["resource"].as_str().unwrap();
        assert_ne!(second_path, path);
        assert_eq!(
            client
                .get(&resource)
                .header(
                    header::COOKIE,
                    format!("{}=test-second-cookie", crate::COOKIE_NAME)
                )
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
        let tail = get()
            .header(header::RANGE, "bytes=-4")
            .send()
            .await
            .unwrap();
        assert_eq!(tail.status(), 206);
        assert_eq!(
            tail.headers()[header::CONTENT_RANGE],
            "bytes 2147483644-2147483647/2147483648"
        );
        assert_eq!(tail.bytes().await.unwrap().as_ref(), b"TAIL");
        for bad in [
            "bytes=2147483648-",
            "bytes=4-1",
            "bytes=0-1,5-9",
            "bytes=-0",
        ] {
            assert_eq!(
                get()
                    .header(header::RANGE, bad)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                416
            );
        }
        let get_stream = || {
            preview::media::content(
                State(state.clone()),
                AxumPath(id.to_owned()),
                axum::http::Method::GET,
                headers.clone(),
            )
        };
        let mut first = get_stream().await.unwrap().into_body().into_data_stream();
        let second = get_stream().await.unwrap();
        assert_eq!(get_stream().await.unwrap_err().code, 429);
        assert_eq!(first.next().await.unwrap().unwrap().len(), 64 * 1024);
        drop(second);
        let third = get_stream().await.unwrap();
        drop(third);
        let mut local = state.clone();
        local.desktop = true;
        state
            .controller
            .desktop_running
            .store(true, Ordering::SeqCst);
        let connected = crate::desktop::connect(local.clone()).await.unwrap();
        let cookie = connected.headers()[header::SET_COOKIE]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap();
        let mut lh = HeaderMap::new();
        lh.insert(
            header::HOST,
            format!("127.0.0.1:{}", local.settings.port)
                .parse()
                .unwrap(),
        );
        lh.insert(header::COOKIE, cookie.parse().unwrap());
        assert_eq!(
            preview::media::content(
                State(local.clone()),
                AxumPath(id.into()),
                axum::http::Method::HEAD,
                lh.clone()
            )
            .await
            .unwrap_err()
            .code,
            404
        );
        let local_info = fixture_response_json(
            preview::read(State(local.clone()), lh.clone(), Json(query.clone()))
                .await
                .unwrap(),
        )
        .await;
        let local_id = local_info["resource"]
            .as_str()
            .unwrap()
            .rsplit('/')
            .next()
            .unwrap();
        assert_ne!(id, local_id);
        let mut wire = get().send().await.unwrap();
        assert_eq!(wire.status(), 200);
        assert!(!wire.chunk().await.unwrap().unwrap().is_empty());
        state
            .controller
            .auth
            .lock()
            .await
            .devices
            .retain(|d| d.id != repo.authorization.device.id);
        assert!(first.next().await.unwrap().is_err());
        drop(first);
        // TCP 已交给客户端的缓冲不可能撤回；验证撤权后的真实 HTTP 响应不能正常收齐整个 2 GiB 原件。
        let interrupted = tokio::time::timeout(Duration::from_secs(10), async {
            let mut pending = 0usize;
            loop {
                match wire.chunk().await {
                    Ok(Some(b)) => {
                        pending += b.len();
                        assert!(pending < 64 * 1024 * 1024, "撤权后仍持续发送");
                    }
                    Err(_) => return true,
                    Ok(None) => return false,
                }
            }
        })
        .await
        .unwrap();
        assert!(interrupted);
        assert_eq!(get().send().await.unwrap().status(), 401);
        assert_eq!(
            client
                .head(format!("{base}{second_path}"))
                .headers(bh)
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
        state.controller.running.store(false, Ordering::SeqCst);
        lh.insert(header::RANGE, "bytes=-4".parse().unwrap());
        let lr = preview::media::content(
            State(local.clone()),
            AxumPath(local_id.into()),
            axum::http::Method::GET,
            lh.clone(),
        )
        .await
        .unwrap();
        assert_eq!(
            axum::body::to_bytes(lr.into_body(), 4)
                .await
                .unwrap()
                .as_ref(),
            b"TAIL"
        );
        std::fs::write(repo.root.join("sample.mp4"), b"replaced").unwrap();
        assert_eq!(
            preview::media::content(
                State(local),
                AxumPath(local_id.into()),
                axum::http::Method::GET,
                lh
            )
            .await
            .unwrap_err()
            .code,
            409
        );
        server.abort();
        let _ = server.await;
    }

    async fn fixture_child_repo(root: &Path, relative: &str, text: &str) -> PathBuf {
        let child = root.join(relative);
        std::fs::create_dir_all(&child).unwrap();
        assert!(
            git_unchecked(&child, &["init", "--quiet"], 16 * 1024)
                .await
                .unwrap()
                .success
        );
        std::fs::write(child.join("same.txt"), text).unwrap();
        child
    }

    #[tokio::test]
    async fn workspace_branch_context_tracks_unborn_switch_detached_and_authorization() {
        let (_fixture, _state_dir, repo) = fixture_repo().await;
        let (state, headers) = fixture_web_state(&repo);
        let request = json!({"projectId": "branch-project"});
        assert!(
            git_unchecked(
                &repo.root,
                &["symbolic-ref", "HEAD", "refs/heads/feature/新建会话"],
                16 * 1024,
            )
            .await
            .unwrap()
            .success
        );
        let current = fixture_response_json(
            context(State(state.clone()), headers.clone(), Json(request.clone()))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(current["root"], display_project_path(&repo.root));
        assert_eq!(current["git"]["branch"], "feature/新建会话");
        assert!(current["git"]["detachedHead"].is_null());
        let listing = fixture_response_json(
            changes(State(state.clone()), headers.clone(), Json(request.clone()))
                .await
                .unwrap(),
        )
        .await;
        assert!(
            git_unchecked(
                &repo.root,
                &["symbolic-ref", "HEAD", "refs/heads/release/next"],
                16 * 1024,
            )
            .await
            .unwrap()
            .success
        );
        let mut conditional = request.clone();
        conditional["ifRevision"] = listing["revision"].clone();
        let changed = fixture_response_json(
            changes(State(state.clone()), headers.clone(), Json(conditional))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(changed["git"]["branch"], "release/next");
        assert_ne!(changed["revision"], listing["revision"]);
        assert_ne!(changed["notModified"], true);

        let tree = git_unchecked(&repo.root, &["write-tree"], 256)
            .await
            .unwrap();
        assert!(tree.success);
        let tree = String::from_utf8(tree.bytes).unwrap();
        // 只在自动清理的夹具仓库创建提交对象，验证分离 HEAD，不提交当前工作仓库。
        let commit = git_unchecked(
            &repo.root,
            &[
                "-c",
                "user.name=Workspace tests",
                "-c",
                "user.email=workspace@example.invalid",
                "commit-tree",
                tree.trim(),
                "-m",
                "Workspace branch fixture",
            ],
            256,
        )
        .await
        .unwrap();
        assert!(commit.success);
        let commit = String::from_utf8(commit.bytes).unwrap().trim().to_owned();
        assert!(
            git_unchecked(
                &repo.root,
                &["update-ref", "--no-deref", "HEAD", &commit],
                256,
            )
            .await
            .unwrap()
            .success
        );
        let detached = fixture_response_json(
            context(State(state.clone()), headers.clone(), Json(request.clone()))
                .await
                .unwrap(),
        )
        .await;
        assert!(detached["git"]["branch"].is_null());
        assert_eq!(detached["git"]["detachedHead"], commit);
        // 普通夹具位于仓库内的 temp，会继承父仓库；本用例必须在仓库外创建真正的非 Git 目录。
        let non_git = tempfile::Builder::new()
            .prefix("elves-non-git-")
            .tempdir()
            .unwrap();
        assert!(
            !git_unchecked(non_git.path(), &["rev-parse", "--show-toplevel"], 16 * 1024)
                .await
                .unwrap()
                .success
        );
        assert_eq!(
            branch_metadata(non_git.path(), &repo.authorization).await,
            json!({"branch": null, "detachedHead": null})
        );
        assert_eq!(
            context(State(state.clone()), HeaderMap::new(), Json(request))
                .await
                .unwrap_err()
                .code,
            401
        );
        assert_eq!(
            context(
                State(state),
                headers,
                Json(json!({"projectId": "branch-project", "cwd": "C:/outside"})),
            )
            .await
            .unwrap_err()
            .code,
            400
        );
    }

    #[tokio::test]
    async fn workspace_multirepo_routes_include_ignored_children_and_scope_same_named_details() {
        let (_fixture, _state_dir, repo) = fixture_repo().await;
        std::fs::write(repo.root.join(".gitignore"), "web/\n").unwrap();
        std::fs::write(repo.root.join("same.txt"), "outer repository\n").unwrap();
        fixture_child_repo(&repo.root, "web/alpha", "alpha contents\n").await;
        fixture_child_repo(&repo.root, "web/beta", "beta contents\n").await;
        fixture_child_repo(&repo.root, "web/alpha/vendor/nested", "nested contents\n").await;
        for (relative, branch) in [
            ("", "main"),
            ("web/alpha", "feature/alpha"),
            ("web/beta", "release/beta"),
        ] {
            assert!(
                git_unchecked(
                    &repo.root.join(relative),
                    &["symbolic-ref", "HEAD", &format!("refs/heads/{branch}")],
                    16 * 1024,
                )
                .await
                .unwrap()
                .success
            );
        }
        let (state, headers) = fixture_web_state(&repo);
        let request = json!({"threadId":"multi-repo-thread","allRepositories":true});
        let list = fixture_response_json(
            changes(State(state.clone()), headers.clone(), Json(request.clone()))
                .await
                .unwrap(),
        )
        .await;
        let paths: Vec<_> = list["repositories"]
            .as_array()
            .unwrap()
            .iter()
            .map(|repository| repository["path"].as_str().unwrap())
            .collect();
        assert_eq!(
            paths,
            ["", "web/alpha", "web/alpha/vendor/nested", "web/beta"]
        );
        assert_eq!(list["truncated"], false);
        assert_eq!(list["files"].as_array().unwrap().len(), 5);
        assert_eq!(list["git"]["branch"], "main");
        for (relative, branch) in [("web/alpha", "feature/alpha"), ("web/beta", "release/beta")] {
            let repository = list["repositories"]
                .as_array()
                .unwrap()
                .iter()
                .find(|repository| repository["path"] == relative)
                .unwrap();
            assert_eq!(repository["git"]["branch"], branch);
            let preview = fixture_response_json(
                file(State(state.clone()), headers.clone(),
                    Json(json!({"threadId": "multi-repo-thread", "path": format!("{relative}/same.txt")})))
                    .await.unwrap(),
            ).await;
            assert_eq!(preview["git"]["branch"], branch);
        }
        for (repository, expected) in [
            ("", "outer repository"),
            ("web/alpha", "alpha contents"),
            ("web/beta", "beta contents"),
            ("web/alpha/vendor/nested", "nested contents"),
        ] {
            let detail = fixture_response_json(
                change(
                    State(state.clone()),
                    headers.clone(),
                    Json(json!({
                        "threadId":"multi-repo-thread", "repository":repository,
                        "path":"same.txt", "section":"untracked"
                    })),
                )
                .await
                .unwrap(),
            )
            .await;
            assert_eq!(detail["root"], list["root"]);
            assert_eq!(detail["repository"], repository);
            assert!(detail["diff"].as_str().unwrap().contains(expected));
            if repository == "web/alpha" {
                assert_eq!(detail["git"]["branch"], "feature/alpha");
            }
            if repository == "web/beta" {
                assert_eq!(detail["git"]["branch"], "release/beta");
            }
        }
        let mut conditional = request.clone();
        conditional["ifRevision"] = list["revision"].clone();
        let unchanged = fixture_response_json(
            changes(
                State(state.clone()),
                headers.clone(),
                Json(conditional.clone()),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(unchanged["notModified"], true);
        std::fs::write(repo.root.join("web/beta/new.txt"), "new child file").unwrap();
        let changed = fixture_response_json(
            changes(State(state.clone()), headers.clone(), Json(conditional))
                .await
                .unwrap(),
        )
        .await;
        assert_ne!(changed["revision"], list["revision"]);
        assert_eq!(changed["files"].as_array().unwrap().len(), 6);
        let legacy = fixture_response_json(
            changes(
                State(state.clone()),
                headers.clone(),
                Json(json!({"threadId":"multi-repo-thread"})),
            )
            .await
            .unwrap(),
        )
        .await;
        assert!(legacy.get("repositories").is_none());
        assert_eq!(legacy["files"].as_array().unwrap().len(), 2);
        state.controller.auth.lock().await.devices.clear();
        assert_eq!(
            changes(State(state), headers, Json(request))
                .await
                .unwrap_err()
                .code,
            401
        );
    }

    #[tokio::test]
    async fn workspace_multirepo_supports_git_files_and_isolates_broken_repositories() {
        let (_fixture, state_dir, repo) = fixture_repo().await;
        std::fs::write(
            repo.root.join(".gitignore"),
            "children/\nmetadata/\n.claude/worktrees/\n.agents/worktrees/\n",
        )
        .unwrap();
        let child = repo.root.join("children/worktree");
        let metadata = repo.root.join("metadata");
        std::fs::create_dir_all(&child).unwrap();
        assert!(
            git_unchecked(
                &repo.root,
                &[
                    "init",
                    "--quiet",
                    "--separate-git-dir",
                    metadata.to_str().unwrap(),
                    child.to_str().unwrap(),
                ],
                16 * 1024,
            )
            .await
            .unwrap()
            .success
        );
        assert!(child.join(".git").is_file());
        assert!(
            git_unchecked(
                &child,
                &["symbolic-ref", "HEAD", "refs/heads/worktree-current"],
                16 * 1024,
            )
            .await
            .unwrap()
            .success
        );
        std::fs::write(child.join("same.txt"), "worktree file\n").unwrap();
        for (index, relative) in [".claude/worktrees/hidden", ".agents/worktrees/hidden"]
            .into_iter()
            .enumerate()
        {
            let ignored = repo.root.join(relative);
            let git_dir = state_dir.path().join(format!("agent-git-{index}"));
            std::fs::create_dir_all(&ignored).unwrap();
            assert!(
                git_unchecked(
                    &repo.root,
                    &[
                        "init",
                        "--quiet",
                        "--separate-git-dir",
                        git_dir.to_str().unwrap(),
                        ignored.to_str().unwrap(),
                    ],
                    16 * 1024,
                )
                .await
                .unwrap()
                .success
            );
            assert!(ignored.join(".git").is_file());
            std::fs::write(ignored.join("same.txt"), "agent worktree file\n").unwrap();
        }
        for path in [".claude/settings.json", ".agents/README.md"] {
            std::fs::write(repo.root.join(path), "agent configuration\n").unwrap();
        }
        let broken = repo.root.join("children/broken");
        std::fs::create_dir_all(&broken).unwrap();
        std::fs::write(broken.join(".git"), "gitdir: missing-git-directory\n").unwrap();
        let (state, headers) = fixture_web_state(&repo);
        let list = fixture_response_json(
            changes(
                State(state.clone()),
                headers.clone(),
                Json(json!({"threadId":"multi-repo-thread","allRepositories":true})),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(list["repositories"].as_array().unwrap().len(), 3);
        assert_eq!(list["truncated"], true);
        assert!(list["repositories"][1]["error"].is_string());
        assert_eq!(list["repositories"][2]["error"], Value::Null);
        for path in [".claude/settings.json", ".agents/README.md"] {
            assert!(
                list["files"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|entry| entry["repository"] == "" && entry["path"] == path),
                "排除工具 worktree 不应隐藏主仓库的普通配置文件变更"
            );
        }
        let directory = fixture_response_json(
            files(
                State(state.clone()),
                headers.clone(),
                Json(json!({"threadId":"multi-repo-thread","path":"children"})),
            )
            .await
            .unwrap(),
        )
        .await;
        let worktree = directory["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|file| file["name"] == "worktree")
            .unwrap();
        assert_eq!(worktree["kind"], "directory");
        assert_eq!(worktree["repository"]["name"], "worktree");
        assert_eq!(worktree["repository"]["git"]["branch"], "worktree-current");
        let broken = directory["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|file| file["name"] == "broken")
            .unwrap();
        assert_eq!(broken["repository"]["git"]["unavailable"], true);
        let detail = fixture_response_json(
            change(
                State(state),
                headers,
                Json(json!({
                    "threadId":"multi-repo-thread", "repository":"children/worktree",
                    "path":"same.txt", "section":"untracked"
                })),
            )
            .await
            .unwrap(),
        )
        .await;
        assert!(detail["diff"].as_str().unwrap().contains("worktree file"));
    }

    #[tokio::test]
    async fn workspace_multirepo_discovery_handles_containers_and_skips_build_directories() {
        let (_fixture, _state, repo) = fixture_repo().await;
        let container = repo.root.join("container");
        fixture_child_repo(&container, "group/visible", "visible\n").await;
        fixture_child_repo(&container, "node_modules/hidden", "dependency\n").await;
        for path in [
            ".claude/worktrees/hidden",
            ".agents/worktrees/hidden",
            "group/visible/.CLAUDE/worktrees/hidden",
            "group/.AGENTS/worktrees/hidden",
        ] {
            fixture_child_repo(&container, path, "agent worktree\n").await;
        }
        fixture_child_repo(
            &container,
            "group/.claude-backup/visible",
            "ordinary repo\n",
        )
        .await;
        fixture_child_repo(
            &container,
            "group/.agents-backup/visible",
            "ordinary repo\n",
        )
        .await;
        let workspace = WorkspaceRepositories::scan(container).unwrap();
        assert_eq!(
            workspace.paths,
            [
                "group/.agents-backup/visible",
                "group/.claude-backup/visible",
                "group/visible"
            ]
        );
        assert!(!workspace.truncated);
        let list = workspace.listing(&repo.authorization).await.unwrap();
        assert_eq!(list["repositories"].as_array().unwrap().len(), 3);
        assert!(
            list["files"]
                .as_array()
                .unwrap()
                .iter()
                .any(|entry| entry["repository"] == "group/visible" && entry["path"] == "same.txt")
        );
    }

    #[tokio::test]
    async fn workspace_multirepo_details_reject_external_and_non_repository_paths() {
        let (_fixture, _state, repo) = fixture_repo().await;
        std::fs::create_dir(repo.root.join("ordinary-directory")).unwrap();
        let (state, headers) = fixture_web_state(&repo);
        for repository in [
            json!("../outside"),
            json!("/outside"),
            json!("C:/outside"),
            json!("child/.git/objects"),
            json!(false),
            Value::Null,
        ] {
            assert_eq!(
                change(
                    State(state.clone()),
                    headers.clone(),
                    Json(json!({
                        "threadId":"multi-repo-thread", "repository":repository,
                        "path":"same.txt", "section":"untracked"
                    })),
                )
                .await
                .unwrap_err()
                .code,
                400
            );
        }
        assert_eq!(
            change(
                State(state.clone()),
                headers.clone(),
                Json(json!({
                    "threadId":"multi-repo-thread", "repository":"ordinary-directory",
                    "path":"same.txt", "section":"untracked"
                })),
            )
            .await
            .unwrap_err()
            .code,
            409
        );
        assert_eq!(
            changes(
                State(state),
                headers,
                Json(json!({"threadId":"multi-repo-thread","allRepositories":"true"})),
            )
            .await
            .unwrap_err()
            .code,
            400
        );
        let snapshot = parse_status(b"?? child-repository/\0?? normal.txt\0", false).unwrap();
        assert!(!snapshot.truncated);
        assert_eq!(snapshot.files.len(), 1);
        assert_eq!(snapshot.files[0].path, "normal.txt");
    }

    #[tokio::test]
    async fn project_files_read_content_and_revalidate_without_git_changes() {
        let (_fixture, _state, repo) = fixture_repo().await;
        std::fs::create_dir(repo.root.join("docs")).unwrap();
        std::fs::write(repo.root.join("docs/说明.md"), "# 文件预览\n第二行\n").unwrap();
        std::fs::write(repo.root.join("empty.txt"), "").unwrap();
        let (state, headers) = fixture_web_state(&repo);
        let directory = fixture_response_json(
            files(
                State(state.clone()),
                headers.clone(),
                Json(json!({"threadId":"thread-1","path":""})),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(directory["files"][0]["kind"], "directory");
        assert_eq!(directory["files"][0]["name"], "docs");
        assert_eq!(directory["files"].as_array().unwrap().len(), 2);
        let payload = json!({"threadId":"thread-1","path":"docs/说明.md"});
        let first = fixture_response_json(
            file(State(state.clone()), headers.clone(), Json(payload.clone()))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(first["kind"], "text");
        assert_eq!(first["text"], "# 文件预览\n第二行\n");
        let mut conditional = payload;
        conditional["ifRevision"] = first["revision"].clone();
        let unchanged = fixture_response_json(
            file(
                State(state.clone()),
                headers.clone(),
                Json(conditional.clone()),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(unchanged["notModified"], true);
        assert!(unchanged.get("text").is_none());
        std::fs::write(repo.root.join("docs/说明.md"), "修改后的内容").unwrap();
        let changed = fixture_response_json(
            file(State(state.clone()), headers.clone(), Json(conditional))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(changed["text"], "修改后的内容");
        assert_ne!(changed["revision"], first["revision"]);
        let absolute = fixture_response_json(file(State(state.clone()), headers.clone(),
            Json(json!({"threadId":"thread-1","path":display_project_path(&repo.root.join("docs/说明.md"))})))
            .await.unwrap()).await;
        assert_eq!(absolute["path"], "docs/说明.md");
        assert_eq!(absolute["text"], changed["text"]);
        let empty = fixture_response_json(
            file(
                State(state),
                headers,
                Json(json!({"threadId":"thread-1","path":"empty.txt"})),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(empty["text"], "");
    }

    #[tokio::test]
    async fn project_files_mark_repository_roots_and_invalidate_directory_cache() {
        let (_fixture, _state, repo) = fixture_repo().await;
        let core = fixture_child_repo(&repo.root, "core", "core file").await;
        let web = fixture_child_repo(&repo.root, "group/web", "web file").await;
        for (path, branch) in [
            (&repo.root, "refs/heads/workspace-main"),
            (&core, "refs/heads/pre-production"),
            (&web, "refs/heads/feature/web/界面"),
        ] {
            assert!(
                git_unchecked(path, &["symbolic-ref", "HEAD", branch], 16 * 1024)
                    .await
                    .unwrap()
                    .success
            );
        }
        std::fs::create_dir(repo.root.join("docs")).unwrap();
        std::fs::create_dir(core.join("src")).unwrap();
        let (state, headers) = fixture_web_state(&repo);
        let request = json!({"threadId":"thread-1","path":""});
        let root = fixture_response_json(
            files(State(state.clone()), headers.clone(), Json(request.clone()))
                .await
                .unwrap(),
        )
        .await;
        let entries = root["files"].as_array().unwrap();
        let core_entry = entries.iter().find(|file| file["name"] == "core").unwrap();
        assert_eq!(core_entry["kind"], "directory");
        assert_eq!(
            core_entry["repository"],
            json!({"name": "core", "git": {"branch": "pre-production", "detachedHead": null}})
        );
        assert_eq!(root["git"]["branch"], "workspace-main");
        for name in ["docs", "group"] {
            assert!(
                entries
                    .iter()
                    .find(|file| file["name"] == name)
                    .unwrap()
                    .get("repository")
                    .is_none()
            );
        }
        for (path, name, expected) in [
            (
                "group",
                "web",
                Some(
                    json!({"name": "web", "git": {"branch": "feature/web/界面", "detachedHead": null}}),
                ),
            ),
            ("core", "src", None),
            ("core", "same.txt", None),
        ] {
            let directory = fixture_response_json(
                files(
                    State(state.clone()),
                    headers.clone(),
                    Json(json!({"threadId":"thread-1","path":path})),
                )
                .await
                .unwrap(),
            )
            .await;
            let entry = directory["files"]
                .as_array()
                .unwrap()
                .iter()
                .find(|file| file["name"] == name)
                .unwrap();
            assert_eq!(entry.get("repository"), expected.as_ref());
        }
        let mut conditional = request.clone();
        conditional["ifRevision"] = root["revision"].clone();
        let unchanged = fixture_response_json(
            files(
                State(state.clone()),
                headers.clone(),
                Json(conditional.clone()),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(unchanged["notModified"], true);
        assert!(
            git_unchecked(
                &core,
                &["symbolic-ref", "HEAD", "refs/heads/release/next"],
                16 * 1024,
            )
            .await
            .unwrap()
            .success
        );
        let switched = fixture_response_json(
            files(
                State(state.clone()),
                headers.clone(),
                Json(conditional.clone()),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_ne!(switched["notModified"], true);
        assert_ne!(switched["revision"], root["revision"]);
        let core_entry = switched["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|file| file["name"] == "core")
            .unwrap();
        assert_eq!(core_entry["repository"]["git"]["branch"], "release/next");
        assert_eq!(switched["git"]["branch"], "workspace-main");

        // 仅在自动清理的夹具中生成提交对象，验证仓库行的分离 HEAD，不提交当前工作仓库。
        let tree = git_unchecked(&core, &["write-tree"], 256).await.unwrap();
        assert!(tree.success);
        let tree = String::from_utf8(tree.bytes).unwrap();
        let commit = git_unchecked(
            &core,
            &[
                "-c",
                "user.name=Workspace tests",
                "-c",
                "user.email=workspace@example.invalid",
                "commit-tree",
                tree.trim(),
                "-m",
                "Repository branch fixture",
            ],
            256,
        )
        .await
        .unwrap();
        assert!(commit.success);
        let commit = String::from_utf8(commit.bytes).unwrap().trim().to_owned();
        assert!(
            git_unchecked(&core, &["update-ref", "--no-deref", "HEAD", &commit], 256,)
                .await
                .unwrap()
                .success
        );
        conditional["ifRevision"] = switched["revision"].clone();
        let detached = fixture_response_json(
            files(State(state.clone()), headers.clone(), Json(conditional))
                .await
                .unwrap(),
        )
        .await;
        assert_ne!(detached["revision"], switched["revision"]);
        let core_entry = detached["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|file| file["name"] == "core")
            .unwrap();
        assert_eq!(
            core_entry["repository"]["git"],
            json!({"branch": null, "detachedHead": commit})
        );

        let docs = fixture_child_repo(&repo.root, "docs", "new repository").await;
        assert!(
            git_unchecked(
                &docs,
                &["symbolic-ref", "HEAD", "refs/heads/docs-current"],
                16 * 1024,
            )
            .await
            .unwrap()
            .success
        );
        let mut conditional = request;
        conditional["ifRevision"] = root["revision"].clone();
        let updated = fixture_response_json(
            files(State(state), headers, Json(conditional))
                .await
                .unwrap(),
        )
        .await;
        assert_ne!(updated["notModified"], true);
        assert_ne!(updated["revision"], root["revision"]);
        let docs = updated["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|file| file["name"] == "docs")
            .unwrap();
        assert_eq!(
            docs["repository"],
            json!({"name": "docs", "git": {"branch": "docs-current", "detachedHead": null}})
        );
    }

    #[test]
    fn project_file_browser_native_target_uses_original_file_url() {
        let fixture = fixture_dir();
        let root = std::fs::canonicalize(fixture.path()).unwrap();
        let relative = "预览 页面 #1.html";
        let path = root.join(relative);
        std::fs::write(&path, "<!doctype html>").unwrap();
        let target = local_browser_file_url(&root, relative).unwrap();
        assert_eq!(target.scheme(), "file");
        assert_eq!(
            std::fs::canonicalize(target.to_file_path().unwrap()).unwrap(),
            path
        );
        assert!(target.query().is_none() && target.fragment().is_none());
        // 只交给系统浏览器打开原文件；不能复用 HTTP 预览的大小限制或接受项目外路径。
        let file = OpenOptions::new().write(true).open(&path).unwrap();
        file.set_len(MAX_TEXT_BYTES as u64 + 1).unwrap();
        assert_eq!(local_browser_file_url(&root, relative).unwrap(), target);
        for invalid in [
            "../private.html",
            ".git/config",
            "https://example.invalid/a.html",
        ] {
            assert!(local_browser_file_url(&root, invalid).is_err(), "{invalid}");
        }
        assert_eq!(
            local_browser_file_url(&root, "missing.html")
                .unwrap_err()
                .code,
            404
        );
    }

    #[test]
    fn open_in_file_paths_keep_preview_boundaries_and_reject_non_files() {
        let fixture = fixture_dir();
        let root = std::fs::canonicalize(fixture.path()).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/app.ts"), "export {};").unwrap();
        assert_eq!(
            open_in_file_path(&root, "src/app.ts").unwrap(),
            root.join("src/app.ts")
        );
        for invalid in ["../private.txt", ".git/config", "src"] {
            assert!(open_in_file_path(&root, invalid).is_err(), "{invalid}");
        }
        assert_eq!(
            open_in_file_path(&root, "src/missing.ts").unwrap_err().code,
            404
        );
    }

    #[tokio::test]
    async fn project_file_browser_native_open_preserves_device_and_read_only_policy() {
        let (_fixture, _state, repo) = fixture_repo().await;
        let (state, headers) = fixture_web_state(&repo);
        let request = json!({"threadId": "thread-1", "path": "AGENTS.md"});
        assert_eq!(
            open_browser(
                State(state.clone()),
                HeaderMap::new(),
                Json(request.clone())
            )
            .await
            .unwrap_err()
            .code,
            401
        );
        assert_eq!(
            open_browser(State(state), headers, Json(request))
                .await
                .unwrap_err()
                .code,
            403
        );
    }

    #[tokio::test]
    async fn project_file_browser_view_serves_sandboxed_html() {
        let (_fixture, _state, repo) = fixture_repo().await;
        std::fs::create_dir(repo.root.join("docs")).unwrap();
        let html = "<!doctype html><style>body{display:grid}</style>\
            <script>document.title='local'</script><p>preview</p>";
        std::fs::write(repo.root.join("docs/index.html"), html).unwrap();
        std::fs::write(repo.root.join("docs/style.css"), "body{color:green}").unwrap();
        std::fs::write(repo.root.join("docs/script.js"), "window.preview=true").unwrap();
        let (state, headers) = fixture_web_state(&repo);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let mut settings = state.settings.clone();
        settings.port = address.port();
        settings.enabled = true;
        // 安卓文件必须经过完整中间件后仍保留内联样式、脚本及沙箱；
        // 直接调用 view 会漏掉全局 CSP 对文件响应的二次覆盖。
        let router = crate::web_router(state.controller.clone(), settings);
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await
            .unwrap()
        });
        let base = format!("http://{address}");
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let file_url = format!("{base}/api/workspace/view/thread-1/docs/index.html");
        let response = client
            .get(&file_url)
            .headers(headers.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            "text/html; charset=utf-8"
        );
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(response.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        assert_eq!(response.headers()[header::X_FRAME_OPTIONS], "DENY");
        assert_eq!(
            response
                .headers()
                .get_all(header::CONTENT_SECURITY_POLICY)
                .iter()
                .count(),
            1,
            "不能追加全局 CSP；多个策略同时生效仍会阻止内联样式和脚本"
        );
        let policy = response.headers()[header::CONTENT_SECURITY_POLICY]
            .to_str()
            .unwrap();
        for directive in [
            "sandbox allow-scripts",
            "style-src 'self' 'unsafe-inline' data:",
            "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
            "connect-src 'none'",
            "frame-src 'none'",
            "object-src 'none'",
            "base-uri 'none'",
            "frame-ancestors 'none'",
            "form-action 'none'",
        ] {
            assert!(
                policy.split("; ").any(|part| part == directive),
                "{directive}: {policy}"
            );
        }
        assert!(!policy.contains("allow-same-origin"));
        assert_eq!(response.text().await.unwrap(), html);

        // 关联文件继续要求自己的授权，服务端不因支持 HTML 内联效果放开文件读取。
        for (file, mime, body) in [
            ("style.css", "text/css; charset=utf-8", "body{color:green}"),
            (
                "script.js",
                "application/javascript; charset=utf-8",
                "window.preview=true",
            ),
        ] {
            let response = client
                .get(format!("{base}/api/workspace/view/thread-1/docs/{file}"))
                .headers(headers.clone())
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), 200);
            assert_eq!(response.headers()[header::CONTENT_TYPE], mime);
            assert!(
                !response.headers()[header::CONTENT_SECURITY_POLICY]
                    .to_str()
                    .unwrap()
                    .contains("'unsafe-inline'")
            );
            assert_eq!(response.text().await.unwrap(), body);
        }

        let response = client.get(format!("{base}/")).send().await.unwrap();
        assert_eq!(response.status(), 200);
        let policy = response.headers()[header::CONTENT_SECURITY_POLICY]
            .to_str()
            .unwrap();
        assert!(policy.contains("script-src 'self';"));
        assert!(policy.contains("style-src 'self';"));
        assert!(policy.contains("frame-ancestors 'none'"));
        assert!(!policy.contains("'unsafe-inline'"));
        assert!(!policy.contains("sandbox allow-scripts"));
        for (url, authorized, status) in [
            (file_url.clone(), false, 401),
            (
                format!("{base}/api/workspace/view/thread-1/docs/missing.html"),
                true,
                404,
            ),
        ] {
            let mut request = client.get(url);
            if authorized {
                request = request.headers(headers.clone());
            }
            let response = request.send().await.unwrap();
            assert_eq!(response.status(), status);
            assert!(
                !response.headers()[header::CONTENT_SECURITY_POLICY]
                    .to_str()
                    .unwrap()
                    .contains("'unsafe-inline'")
            );
        }
        assert!(
            view(
                State(state),
                headers,
                AxumPath(("thread-1".to_owned(), "../secret.txt".to_owned())),
            )
            .await
            .is_err()
        );
        server.abort();
        let _ = server.await;
    }

    #[tokio::test]
    async fn project_files_search_returns_relative_paths_without_reordering_directory_entries() {
        let (_fixture, _state, repo) = fixture_repo().await;
        std::fs::create_dir(repo.root.join("src")).unwrap();
        std::fs::create_dir(repo.root.join("src/components")).unwrap();
        std::fs::write(repo.root.join("src/app.ts"), "app").unwrap();
        std::fs::write(repo.root.join("src/components/App.tsx"), "component").unwrap();
        std::fs::write(repo.root.join("README.md"), "readme").unwrap();
        let (state, headers) = fixture_web_state(&repo);
        let result = fixture_response_json(
            files(
                State(state.clone()),
                headers.clone(),
                Json(json!({"threadId":"thread-1","path":"","query":"app"})),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(result["query"], "app");
        let paths: Vec<_> = result["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["path"].as_str().unwrap())
            .collect();
        assert!(paths.contains(&"src/app.ts"));
        assert!(paths.contains(&"src/components/App.tsx"));
        assert!(!paths.contains(&"README.md"));
        assert!(paths.iter().all(|path| !path.starts_with('/')));
        assert!(paths.iter().all(|path| !path.contains('\\')));
    }

    #[tokio::test]
    async fn project_files_reject_outside_paths_and_revoked_devices() {
        let (_fixture, _state, repo) = fixture_repo().await;
        let (state, headers) = fixture_web_state(&repo);
        for path in [
            "../secret.txt",
            "docs/../../secret.txt",
            ".git/config",
            "a.txt:secret",
            "//server/share/private.txt",
        ] {
            assert!(
                file(
                    State(state.clone()),
                    headers.clone(),
                    Json(json!({"threadId":"thread-1","path":path}))
                )
                .await
                .is_err(),
                "{path}"
            );
        }
        let outside = fixture_dir();
        std::fs::write(outside.path().join("secret.txt"), "must not leak").unwrap();
        let error = file(State(state.clone()), headers.clone(),
            Json(json!({"threadId":"thread-1","path":display_project_path(&outside.path().join("secret.txt"))})))
            .await.unwrap_err();
        assert_eq!(error.code, 403);
        assert_eq!(
            files(
                State(state.clone()),
                HeaderMap::new(),
                Json(json!({"threadId":"thread-1","path":""}))
            )
            .await
            .unwrap_err()
            .code,
            401
        );
        assert_eq!(
            file(
                State(state.clone()),
                headers.clone(),
                Json(json!({"threadId":"thread-1","path":"missing.txt"}))
            )
            .await
            .unwrap_err()
            .code,
            404
        );
        state.controller.auth.lock().await.devices.clear();
        assert_eq!(
            file(
                State(state),
                headers,
                Json(json!({"threadId":"thread-1","path":"missing.txt"}))
            )
            .await
            .unwrap_err()
            .code,
            401
        );
    }

    #[test]
    fn project_files_office_spreadsheet_reads_sheets_values_dates_and_sparse_rows() {
        let fixture = fixture_dir();
        let root = std::fs::canonicalize(fixture.path()).unwrap();
        let archive = office_fixture(&[
            (
                "_rels/.rels",
                r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="root" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
            ),
            (
                "[Content_Types].xml",
                r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>"#,
            ),
            (
                "xl/workbook.xml",
                r#"<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="数据" sheetId="1" r:id="r1"/><sheet name="空表" sheetId="2" r:id="r2"/></sheets></workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="r2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>"#,
            ),
            (
                "xl/styles.xml",
                r#"<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="22"/></cellXfs></styleSheet>"#,
            ),
            (
                "xl/sharedStrings.xml",
                r#"<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>00123456789</t></si></sst>"#,
            ),
            (
                "xl/worksheets/sheet1.xml",
                r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:C1048576"/><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>手机号</t></is></c></row><row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2" s="1"><v>45943.5</v></c><c r="C2"><f>1+25</f><v>26</v></c></row><row r="1048576" ht="45"><c r="A1048576" t="inlineStr"><is><t>尾行</t></is></c></row></sheetData></worksheet>"#,
            ),
            (
                "xl/worksheets/sheet2.xml",
                r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>"#,
            ),
        ]);
        {
            use std::io::{Cursor, Write};
            let mut z = zip::ZipWriter::new_append(Cursor::new(archive.clone())).unwrap();
            for name in ["xl/media/a.bin", "xl/media/b.bin"] {
                z.start_file(
                    name,
                    zip::write::SimpleFileOptions::default()
                        .compression_method(zip::CompressionMethod::Stored),
                )
                .unwrap();
                for _ in 0..160 {
                    z.write_all(&[0; 65536]).unwrap();
                }
            }
            let bytes = z.finish().unwrap().into_inner();
            let size = bytes.len() as u64;
            assert!(size >= 20 * 1024 * 1024);
            let path = root.join("twenty.xlsx");
            std::fs::write(&path, bytes).unwrap();
            let mut f = File::open(path).unwrap();
            let v = crate::document_preview::file_window(&mut f, size, "xlsx", 1, 0).unwrap();
            assert_eq!(v["paging"]["names"], json!(["数据", "空表"]));
            assert_eq!(v["sheets"].as_array().unwrap().len(), 1);
            assert_eq!(v["sheets"][0]["name"], "空表");
            assert!(!v.to_string().contains("手机号"));
        }
        std::fs::write(root.join("report.xlsx"), archive).unwrap();
        let result = project_file_content(&root, "report.xlsx").unwrap();
        assert_eq!(result["kind"], "spreadsheet", "{result}");
        assert_eq!(result["sheets"].as_array().unwrap().len(), 2);
        assert_eq!(result["sheets"][0]["rows"][1]["cells"][0], "00123456789");
        assert_eq!(
            result["sheets"][0]["rows"][1]["cells"][1],
            "2025-10-13 12:00:00"
        );
        assert_eq!(result["sheets"][0]["rows"][1]["cells"][2], "26");
        assert_eq!(result["sheets"][0]["rows"][2]["number"], 1048576);
        assert_eq!(result["sheets"][0]["rows"][2]["height"], 60);
        assert_eq!(result["sheets"][0]["rows"].as_array().unwrap().len(), 3);
        assert_eq!(result["sheets"][0]["defaultRowHeight"], 20);
        assert!(result["sheets"][0]["rows"][0].get("height").is_none());
        assert_eq!(result["sheets"][1]["rows"], json!([]));
        assert_eq!(result["sheets"][1]["defaultRowHeight"], 20);
        assert_eq!(result["truncated"], false);
    }

    #[test]
    fn project_files_office_merged_layout_keeps_blank_rows_widths_and_rejects_overlap() {
        use super::super::document_preview::preview;
        let workbook = r#"<workbook xmlns:r="urn:r"><sheets><sheet name="合并表" r:id="r1"/></sheets></workbook>"#;
        let worksheet = r#"<worksheet><sheetFormatPr defaultRowHeight="18"/><cols><col min="1" max="1" width="7"/><col min="2" max="2" width="18"/></cols><sheetData><row r="1" ht="30"><c r="A1" s="1" t="inlineStr"><is><t>横向标题</t></is></c></row><row r="2" ht="24"/><row r="4"><c r="A4" t="inlineStr"><is><t>纵向内容</t></is></c><c r="B4"><v>26</v></c></row><row r="6" ht="15"/></sheetData><mergeCells><mergeCell ref="A1:B1"/><mergeCell ref="A4:A6"/></mergeCells></worksheet>"#;
        let make = |source: &str| {
            office_fixture(&[
                (
                    "_rels/.rels",
                    r#"<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
                ),
                ("xl/workbook.xml", workbook),
                (
                    "xl/_rels/workbook.xml.rels",
                    r#"<Relationships><Relationship Id="r1" Type="urn:relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#,
                ),
                ("xl/worksheets/sheet1.xml", source),
                (
                    "xl/styles.xml",
                    r#"<styleSheet><fonts count="2"><font><sz val="11"/></font><font><sz val="16"/><b/><i/><color rgb="00FFFFFF"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="solid"><fgColor rgb="0017365D"/></patternFill></fill></fills><cellXfs count="2"><xf fontId="0" fillId="0" numFmtId="0"/><xf fontId="1" fillId="1" numFmtId="0"><alignment horizontal="center" vertical="center" wrapText="1"/></xf></cellXfs></styleSheet>"#,
                ),
            ])
        };
        let result = preview("merged.xlsx", &make(worksheet)).unwrap();
        assert_eq!(result["kind"], "spreadsheet", "{result}");
        let sheet = &result["sheets"][0];
        assert_eq!(sheet["columnCount"], 2);
        assert_eq!(sheet["columnWidths"], json!([54, 131]));
        assert_eq!(sheet["defaultRowHeight"], 24);
        assert_eq!(sheet["rows"].as_array().unwrap().len(), 6);
        assert_eq!(sheet["rows"][0]["height"], 40);
        assert_eq!(sheet["rows"][1]["height"], 32);
        assert_eq!(sheet["rows"][2]["number"], 3);
        assert!(sheet["rows"][2].get("height").is_none());
        assert_eq!(sheet["rows"][3]["cells"], json!(["纵向内容", "26"]));
        assert_eq!(sheet["rows"][5]["height"], 20);
        assert_eq!(
            sheet["merges"][0],
            json!({"startRow":1,"endRow":1,"startColumn":0,"endColumn":1})
        );
        assert_eq!(sheet["merges"][1]["endRow"], 6);
        let style = &sheet["styles"][sheet["rows"][0]["styleIds"][0].as_u64().unwrap() as usize];
        assert_eq!(style["background"], "#17365D");
        assert_eq!(style["color"], "#FFFFFF");
        assert_eq!(style["fontSize"], 16.0);
        assert_eq!(style["bold"], true);
        assert_eq!(style["italic"], true);
        assert_eq!(style["horizontal"], "center");
        let overlap = worksheet.replace("A4:A6", "A1:A6");
        assert_eq!(
            preview("overlap.xlsx", &make(&overlap)).unwrap()["kind"],
            "unsupported"
        );
    }

    #[test]
    fn project_files_office_spreadsheet_dimensions_use_defaults_and_bound_invalid_values() {
        use super::super::document_preview::preview;
        let make = |format: &str, columns: &str, rows: &str| {
            let worksheet = format!(
                "<worksheet>{format}<cols>{columns}</cols><sheetData>{rows}</sheetData></worksheet>"
            );
            office_fixture(&[
                (
                    "_rels/.rels",
                    r#"<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
                ),
                (
                    "xl/workbook.xml",
                    r#"<workbook xmlns:r="urn:r"><sheets><sheet name="尺寸" r:id="r1"/></sheets></workbook>"#,
                ),
                (
                    "xl/_rels/workbook.xml.rels",
                    r#"<Relationships><Relationship Id="r1" Type="urn:relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#,
                ),
                ("xl/worksheets/sheet1.xml", &worksheet),
            ])
        };
        let result = preview(
            "dimensions.xlsx",
            &make(
                r#"<sheetFormatPr defaultRowHeight="18" defaultColWidth="9.5"/>"#,
                r#"<col min="1" max="1" width="1"/><col min="3" max="3" width="1e308"/><col min="4" max="4" width="NaN"/><col min="5" max="5" width="-3"/><col min="6" max="6" width="0"/><col min="7" max="7" width="inf"/>"#,
                r#"<row r="1" ht="0.1"><c r="H1"><v>1</v></c></row><row r="2" ht="1e308"><c r="A2"><v>2</v></c></row><row r="3" ht="NaN"><c r="A3"><v>3</v></c></row>"#,
            ),
        )
        .unwrap();
        assert_eq!(result["kind"], "spreadsheet", "{result}");
        let sheet = &result["sheets"][0];
        assert_eq!(
            sheet["columnWidths"],
            json!([12, 72, 480, 72, 72, 72, 72, 72])
        );
        assert_eq!(sheet["defaultRowHeight"], 24);
        assert_eq!(sheet["rows"][0]["height"], 1);
        assert_eq!(sheet["rows"][1]["height"], 2048);
        assert!(sheet["rows"][2].get("height").is_none());
        assert_eq!(sheet["rows"][0]["cells"][7], "1");
        assert_eq!(sheet["rows"].as_array().unwrap().len(), 3);

        // 非有限值、负数、零与错误文本不能进入尺寸协议；有效的超大值必须封顶。
        for invalid in ["NaN", "inf", "-1", "0", "1e999", "bad"] {
            let result = preview(
                "invalid-dimensions.xlsx",
                &make(
                    &format!(
                        r#"<sheetFormatPr defaultRowHeight="{invalid}" defaultColWidth="{invalid}"/>"#
                    ),
                    &format!(r#"<col min="1" max="2" width="{invalid}"/>"#),
                    &format!(r#"<row r="1" ht="{invalid}"><c r="B1"><v>1</v></c></row>"#),
                ),
            )
            .unwrap();
            assert_eq!(result["kind"], "spreadsheet", "{invalid}: {result}");
            let sheet = &result["sheets"][0];
            assert_eq!(sheet["defaultRowHeight"], 20, "{invalid}");
            assert_eq!(sheet["columnWidths"], json!([120, 120]), "{invalid}");
            assert!(sheet["rows"][0].get("height").is_none(), "{invalid}");
        }
        let result = preview(
            "large-defaults.xlsx",
            &make(
                r#"<sheetFormatPr defaultRowHeight="1e308" defaultColWidth="1e308"/>"#,
                "",
                r#"<row r="1"><c r="A1"><v>1</v></c></row>"#,
            ),
        )
        .unwrap();
        assert_eq!(result["kind"], "spreadsheet", "{result}");
        assert_eq!(result["sheets"][0]["defaultRowHeight"], 2048);
        assert_eq!(result["sheets"][0]["columnWidths"], json!([480]));
    }

    fn office_fixture(entries: &[(&str, &str)]) -> Vec<u8> {
        use std::io::{Cursor, Write};
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (path, text) in entries {
            zip.start_file(
                path,
                zip::write::SimpleFileOptions::default()
                    .compression_method(zip::CompressionMethod::Deflated),
            )
            .unwrap();
            zip.write_all(text.as_bytes()).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    #[tokio::test]
    async fn workspace_preview_remote_document_archive_and_image_limits() {
        use std::io::{Cursor, Write};
        let (_fixture, _dir, repo) = fixture_repo().await;
        let (s, h) = fixture_web_state(&repo);
        let get = |path: &str, w: Value| {
            preview::read(
                State(s.clone()),
                h.clone(),
                Json(json!({"threadId":"t","path":path,"window":w})),
            )
        };
        let zip = office_fixture(&[]);
        std::fs::write(repo.root.join("empty.zip"), zip).unwrap();
        let empty = fixture_response_json(get("empty.zip", json!({})).await.unwrap()).await;
        assert_eq!(empty["kind"], "archive");
        assert_eq!(empty["count"], 0);
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for i in 0..57 {
            zip.start_file(
                format!("item{i}.txt"),
                zip::write::SimpleFileOptions::default(),
            )
            .unwrap();
            zip.write_all(b"private-entry-content").unwrap();
        }
        std::fs::write(
            repo.root.join("test.zip"),
            zip.finish().unwrap().into_inner(),
        )
        .unwrap();
        let first = fixture_response_json(get("test.zip", json!({})).await.unwrap()).await;
        assert_eq!(first["items"].as_array().unwrap().len(), 50);
        assert!(!first.to_string().contains("private-entry-content"));
        assert!(first.get("resource").is_none());
        let second = fixture_response_json(
            get("test.zip", json!({"version":first["fileVersion"],"page":1}))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(second["items"].as_array().unwrap().len(), 7);
        let word = (0..54)
            .map(|i| format!("<p><r><t>paragraph-{i}</t></r></p>"))
            .collect::<String>();
        std::fs::write(
            repo.root.join("text.docx"),
            office_fixture(&[(
                "word/document.xml",
                &format!("<document><body>{word}</body></document>"),
            )]),
        )
        .unwrap();
        let first = fixture_response_json(get("text.docx", json!({})).await.unwrap()).await;
        assert_eq!(first["sections"][0]["blocks"].as_array().unwrap().len(), 50);
        assert_eq!(first["paging"]["more"], true);
        let next = fixture_response_json(
            get(
                "text.docx",
                json!({"version":first["fileVersion"],"page":1}),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(next["sections"][0]["blocks"][0]["text"], "paragraph-50");
        std::fs::write(
            repo.root.join("budget.docx"),
            office_fixture(&[("word/document.xml", &"x".repeat(16 * 1024 * 1024 + 1))]),
        )
        .unwrap();
        assert_eq!(
            fixture_response_json(get("budget.docx", json!({})).await.unwrap()).await["kind"],
            "unsupported"
        );
        let mut png = Cursor::new(Vec::new());
        image::RgbImage::from_pixel(2, 2, image::Rgb([120, 31, 44]))
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        std::fs::write(repo.root.join("small.png"), png.get_ref()).unwrap();
        let picture = fixture_response_json(get("small.png", json!({})).await.unwrap()).await;
        assert_eq!(picture["kind"], "picture");
        assert_eq!(picture["localOriginal"], false);
        assert_eq!(picture["width"], 2);
        assert!(
            picture["thumbnail"]
                .as_str()
                .unwrap()
                .starts_with("data:image/webp;base64,")
        );
        let mut oversized = png.get_ref().clone();
        oversized[16..20].copy_from_slice(&16_385_u32.to_be_bytes());
        let mut crc = flate2::Crc::new();
        crc.update(&oversized[12..29]);
        oversized[29..33].copy_from_slice(&crc.sum().to_be_bytes());
        std::fs::write(repo.root.join("oversize.png"), oversized).unwrap();
        let large_image =
            fixture_response_json(get("oversize.png", json!({})).await.unwrap()).await;
        assert_eq!(large_image["kind"], "unsupported");
        assert!(large_image.get("resource").is_none());
        let rows = (0..1101).map(|i| format!("{i},data\n")).collect::<String>();
        std::fs::write(repo.root.join("many.csv"), rows).unwrap();
        let limited = fixture_response_json(get("many.csv", json!({})).await.unwrap()).await;
        assert_eq!(limited["tableTextAvailable"], true);
        let text = fixture_response_json(
            get(
                "many.csv",
                json!({"version":limited["fileVersion"],"representation":"text"}),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(text["kind"], "textWindow");
        assert!(text["text"].as_str().unwrap().contains("1100,data"));
        std::fs::write(
            repo.root.join("bad.svg"),
            "<svg><script>alert(1)</script></svg>",
        )
        .unwrap();
        let svg = fixture_response_json(get("bad.svg", json!({})).await.unwrap()).await;
        assert_eq!(svg["kind"], "unsupported");
        assert!(svg.get("resource").is_none());
        std::fs::write(repo.root.join("binary.psd"), b"8BPS\0\0").unwrap();
        let bin = fixture_response_json(get("binary.psd", json!({})).await.unwrap()).await;
        assert_eq!(bin["size"], 6);
        assert!(bin.get("resource").is_none());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn workspace_preview_windows_scan_pdf_returns_raster_not_original() {
        use pdf_extract::{Dictionary, Document, Object, Stream};
        let (_fixture, _dir, repo) = fixture_repo().await;
        let (s, h) = fixture_web_state(&repo);
        let mut doc = Document::with_version("1.4");
        let pages = doc.new_object_id();
        let mut img = Dictionary::new();
        img.set("Type", "XObject");
        img.set("Subtype", "Image");
        img.set("Width", 1);
        img.set("Height", 1);
        img.set("ColorSpace", "DeviceRGB");
        img.set("BitsPerComponent", 8);
        let img = doc.add_object(Stream::new(img, vec![246, 12, 26]));
        let mut images = Dictionary::new();
        images.set("Picture", img);
        let mut res = Dictionary::new();
        res.set("XObject", images);
        let mut kids = Vec::new();
        for _ in 0..2 {
            let contents = doc.add_object(Stream::new(
                Dictionary::new(),
                b"q 64 0 0 64 0 0 cm /Picture Do Q".to_vec(),
            ));
            let mut page = Dictionary::new();
            page.set("Type", "Page");
            page.set("Parent", pages);
            page.set("Resources", res.clone());
            page.set("MediaBox", vec![0.into(), 0.into(), 64.into(), 64.into()]);
            page.set("Contents", contents);
            kids.push(Object::Reference(doc.add_object(page)));
        }
        let mut tree = Dictionary::new();
        tree.set("Type", "Pages");
        tree.set("Count", 2);
        tree.set("Kids", kids);
        doc.objects.insert(pages, tree.into());
        let mut catalog = Dictionary::new();
        catalog.set("Type", "Catalog");
        catalog.set("Pages", pages);
        let cid = doc.add_object(catalog);
        doc.trailer.set("Root", cid);
        doc.save(repo.root.join("scan.pdf")).unwrap();
        let get = |win: Value| {
            preview::read(
                State(s.clone()),
                h.clone(),
                Json(json!({"threadId":"t","path":"scan.pdf","window":win})),
            )
        };
        let first = fixture_response_json(get(json!({})).await.unwrap()).await;
        assert_eq!(first["kind"], "pdfPage", "{}", first["message"]);
        assert_eq!(first["pages"], 2);
        assert!(first.get("resource").is_none());
        let raw = STANDARD
            .decode(
                first["dataUrl"]
                    .as_str()
                    .unwrap()
                    .strip_prefix("data:image/png;base64,")
                    .unwrap(),
            )
            .unwrap();
        let im = image::load_from_memory(&raw).unwrap().to_rgb8();
        let center = im.get_pixel(im.width() / 2, im.height() / 2).0;
        assert!(
            center[0] > 180 && center[1] < 80,
            "页图不能是空白页: {center:?}"
        );
        assert_eq!(
            fixture_response_json(
                get(json!({"version":first["fileVersion"],"page":1}))
                    .await
                    .unwrap()
            )
            .await["page"],
            1
        );
    }

    #[test]
    fn project_files_office_documents_preserve_paragraphs_tables_and_slide_order() {
        let fixture = fixture_dir();
        let root = std::fs::canonicalize(fixture.path()).unwrap();
        let word = office_fixture(&[(
            "word/document.xml",
            r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>标题</w:t></w:r></w:p><w:p><w:r><w:t>段落 &lt;script&gt; &amp; 文字</w:t><w:br/><w:t>换行</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>姓名</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>测试</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>"#,
        )]);
        std::fs::write(root.join("read.docx"), word).unwrap();
        let result = project_file_content(&root, "read.docx").unwrap();
        assert_eq!(result["kind"], "document", "{result}");
        assert!(result["message"].is_null());
        let blocks = &result["sections"][0]["blocks"];
        assert_eq!(blocks[0]["kind"], "heading");
        assert_eq!(blocks[1]["text"], "段落 <script> & 文字\n换行");
        assert_eq!(blocks[2]["rows"][0], json!(["姓名", "测试"]));
        let ppt = office_fixture(&[
            (
                "ppt/presentation.xml",
                r#"<p:presentation xmlns:p="urn:p" xmlns:r="urn:r"><p:sldIdLst><p:sldId id="1" r:id="second"/><p:sldId id="2" r:id="first"/></p:sldIdLst></p:presentation>"#,
            ),
            (
                "ppt/_rels/presentation.xml.rels",
                r#"<Relationships><Relationship Id="first" Type="urn:relationships/slide" Target="slides/slide1.xml"/><Relationship Id="second" Type="urn:relationships/slide" Target="slides/slide2.xml"/></Relationships>"#,
            ),
            (
                "ppt/slides/slide1.xml",
                "<slide><p><t>第一页文件</t></p></slide>",
            ),
            (
                "ppt/slides/slide2.xml",
                "<slide><p><t>实际第一张</t></p></slide>",
            ),
        ]);
        std::fs::write(root.join("slides.pptx"), ppt).unwrap();
        let result = project_file_content(&root, "slides.pptx").unwrap();
        assert_eq!(result["sections"][0]["blocks"][0]["text"], "实际第一张");
        assert_eq!(result["sections"][1]["blocks"][0]["text"], "第一页文件");
    }

    #[test]
    fn project_files_office_delimited_and_open_document_formats_are_bounded() {
        let fixture = fixture_dir();
        let root = std::fs::canonicalize(fixture.path()).unwrap();
        // 与网页兼容性用例同步验证真实序列化形状：无原始布局的文件必须仍可按默认列宽预览。
        let assert_default_layout = |value: &Value| {
            assert_eq!(value["kind"], "spreadsheet");
            let sheet = &value["sheets"][0];
            assert_eq!(sheet["columnWidths"], json!([]));
            assert!(sheet.get("defaultRowHeight").is_none());
            assert_eq!(sheet["merges"], json!([]));
            assert_eq!(sheet["styles"], json!([]));
            for row in sheet["rows"].as_array().unwrap() {
                assert!(row.get("height").is_none());
                assert!(row.get("styleIds").is_none());
            }
        };
        std::fs::write(
            root.join("data.csv"),
            "\u{feff}名称,号码,说明\n测试,001234,\"换行\n逗号,引号\"",
        )
        .unwrap();
        let result = project_file_content(&root, "data.csv").unwrap();
        assert_default_layout(&result);
        assert_eq!(
            result["sheets"][0]["rows"][1]["cells"],
            json!(["测试", "001234", "换行\n逗号,引号"])
        );
        std::fs::write(root.join("data.tsv"), "名称\t值\n测试\t00123").unwrap();
        let result = project_file_content(&root, "data.tsv").unwrap();
        assert_default_layout(&result);
        assert_eq!(result["sheets"][0]["rows"][1]["cells"][1], "00123");
        let ods = office_fixture(&[(
            "content.xml",
            r#"<office:document-content xmlns:office="urn:office" xmlns:table="urn:table" xmlns:text="urn:text"><office:body><office:spreadsheet><table:table table:name="中文表"><table:table-row><table:table-cell><text:p>第一行</text:p></table:table-cell><table:table-cell table:number-columns-repeated="1000000000"/></table:table-row><table:table-row><table:table-cell><text:p>第二行</text:p></table:table-cell></table:table-row><table:table-row table:number-rows-repeated="1000000000"/></table:table></office:spreadsheet></office:body></office:document-content>"#,
        )]);
        std::fs::write(root.join("data.ods"), ods).unwrap();
        let result = project_file_content(&root, "data.ods").unwrap();
        assert_default_layout(&result);
        assert_eq!(result["sheets"][0]["name"], "中文表");
        assert_eq!(result["sheets"][0]["rows"].as_array().unwrap().len(), 2);
        assert_eq!(result["sheets"][0]["rows"][1]["cells"][0], "第二行");
        let odt = office_fixture(&[(
            "content.xml",
            r#"<office:document-content xmlns:office="urn:office" xmlns:text="urn:text"><office:body><office:text><text:h>文档</text:h><text:p>正文</text:p></office:text></office:body></office:document-content>"#,
        )]);
        std::fs::write(root.join("data.odt"), odt).unwrap();
        assert_eq!(
            project_file_content(&root, "data.odt").unwrap()["sections"][0]["blocks"][1]["text"],
            "正文"
        );
        std::fs::write(root.join("many.csv"), "a,b\n".repeat(1100)).unwrap();
        let result = project_file_content(&root, "many.csv").unwrap();
        assert_eq!(result["sheets"][0]["rows"].as_array().unwrap().len(), 1000);
        assert_eq!(result["truncated"], true);
    }

    #[test]
    fn project_files_office_pdf_extracts_readable_pages() {
        use pdf_extract::{Dictionary, Document, Object, Stream};
        let fixture = fixture_dir();
        let root = std::fs::canonicalize(fixture.path()).unwrap();
        let mut doc = Document::with_version("1.5");
        let pages = doc.new_object_id();
        let mut font = Dictionary::new();
        font.set("Type", "Font");
        font.set("Subtype", "Type1");
        font.set("BaseFont", "Helvetica");
        let font = doc.add_object(font);
        let mut fonts = Dictionary::new();
        fonts.set("F1", font);
        let mut resources = Dictionary::new();
        resources.set("Font", fonts);
        let content = doc.add_object(Stream::new(
            Dictionary::new(),
            b"BT /F1 12 Tf 40 40 Td (Online preview) Tj ET".to_vec(),
        ));
        let mut page = Dictionary::new();
        page.set("Type", "Page");
        page.set("Parent", pages);
        page.set("Resources", resources);
        page.set("MediaBox", vec![0.into(), 0.into(), 600.into(), 800.into()]);
        page.set("Contents", content);
        let page = doc.add_object(page);
        let mut page_tree = Dictionary::new();
        page_tree.set("Type", "Pages");
        page_tree.set("Count", 1);
        page_tree.set("Kids", vec![Object::Reference(page)]);
        doc.objects.insert(pages, page_tree.into());
        let mut catalog = Dictionary::new();
        catalog.set("Type", "Catalog");
        catalog.set("Pages", pages);
        let catalog = doc.add_object(catalog);
        doc.trailer.set("Root", catalog);
        let mut bytes = Vec::new();
        doc.save_to(&mut bytes).unwrap();
        std::fs::write(root.join("read.pdf"), bytes).unwrap();
        let result = project_file_content(&root, "read.pdf").unwrap();
        assert_eq!(result["kind"], "document", "{result}");
        assert!(result["message"].is_null());
        assert!(
            result["sections"][0]["blocks"][0]["text"]
                .as_str()
                .unwrap()
                .contains("Online preview")
        );
    }

    #[tokio::test]
    async fn project_files_office_keep_authorization_revisions_and_safe_failures() {
        let (_fixture, _state, repo) = fixture_repo().await;
        std::fs::write(repo.root.join("read.csv"), "A,B\n00123,测试").unwrap();
        let (state, headers) = fixture_web_state(&repo);
        let value = fixture_response_json(
            file(
                State(state.clone()),
                headers.clone(),
                Json(json!({"threadId":"thread-1","path":"read.csv"})),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(value["kind"], "spreadsheet");
        let revision = value["revision"].as_str().unwrap();
        let unchanged = fixture_response_json(
            file(
                State(state.clone()),
                headers.clone(),
                Json(json!({"threadId":"thread-1","path":"read.csv","ifRevision":revision})),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(unchanged["notModified"], true);
        assert_eq!(
            file(
                State(state),
                HeaderMap::new(),
                Json(json!({"threadId":"thread-1","path":"read.csv"}))
            )
            .await
            .unwrap_err()
            .code,
            401
        );
        for name in ["broken.xlsx", "broken.docx", "broken.pdf", "old.doc"] {
            std::fs::write(repo.root.join(name), b"\0broken").unwrap();
            assert_eq!(
                project_file_content(&repo.root, name).unwrap()["kind"],
                "unsupported"
            );
        }
        let entity = office_fixture(&[(
            "word/document.xml",
            r#"<!DOCTYPE document [<!ENTITY secret SYSTEM "file:///private.txt">]><document><body><p>&secret;</p></body></document>"#,
        )]);
        std::fs::write(repo.root.join("entity.docx"), entity).unwrap();
        assert_eq!(
            project_file_content(&repo.root, "entity.docx").unwrap()["kind"],
            "unsupported"
        );
        let huge = "x".repeat(16 * 1024 * 1024 + 1);
        let archive = office_fixture(&[("word/document.xml", &huge)]);
        std::fs::write(repo.root.join("large.docx"), archive).unwrap();
        assert_eq!(
            project_file_content(&repo.root, "large.docx").unwrap()["kind"],
            "unsupported"
        );
    }

    #[test]
    fn project_files_log_preview_reads_utf8_utf16_and_rejects_binary() {
        let fixture = fixture_dir();
        let root = std::fs::canonicalize(fixture.path()).unwrap();
        let text = "2026-11-11 INFO 日志预览 😀\r\n第二行\n";
        let utf16 = |little_endian: bool| {
            let mut bytes = if little_endian {
                vec![0xff, 0xfe]
            } else {
                vec![0xfe, 0xff]
            };
            for unit in text.encode_utf16() {
                bytes.extend(if little_endian {
                    unit.to_le_bytes()
                } else {
                    unit.to_be_bytes()
                });
            }
            bytes
        };
        for (name, bytes) in [
            ("utf8.log", text.as_bytes().to_vec()),
            (
                "bom.LOG",
                [b"\xef\xbb\xbf".as_slice(), text.as_bytes()].concat(),
            ),
            ("utf16-le.log", utf16(true)),
            ("utf16-be.log", utf16(false)),
            ("empty.log", Vec::new()),
        ] {
            std::fs::write(root.join(name), &bytes).unwrap();
            let result = project_file_content(&root, name).unwrap();
            assert_eq!(result["kind"], "text", "{name}: {result}");
            assert_eq!(result["text"], if bytes.is_empty() { "" } else { text });
            assert_eq!(result["size"], bytes.len());
            assert_eq!(result["truncated"], false);
        }
        for (name, bytes) in [
            ("binary.log", b"a\0b".as_slice()),
            ("invalid.log", b"\xff\x00".as_slice()),
            ("broken-utf16.log", b"\xff\xfe\x41".as_slice()),
            ("broken-surrogate.log", b"\xff\xfe\x3d\xd8".as_slice()),
        ] {
            std::fs::write(root.join(name), bytes).unwrap();
            let result = project_file_content(&root, name).unwrap();
            assert_eq!(result["kind"], "binary", "{name}: {result}");
            assert!(result.get("text").is_none());
        }
    }

    #[test]
    fn project_files_log_preview_bounds_large_files_and_keeps_character_boundaries() {
        let fixture = fixture_dir();
        let root = std::fs::canonicalize(fixture.path()).unwrap();
        let text = format!("{}中文", "a".repeat(MAX_TEXT_BYTES - 1));
        std::fs::write(root.join("large.log"), &text).unwrap();
        let result = project_file_content(&root, "large.log").unwrap();
        assert_eq!(result["kind"], "text");
        assert_eq!(result["size"], text.len());
        assert_eq!(result["truncated"], true);
        assert_eq!(
            result["text"].as_str().unwrap(),
            &text[..MAX_TEXT_BYTES - 1]
        );
        assert!(result["message"].as_str().unwrap().contains("4 MiB"));

        // UTF-16 前缀恰好切在 emoji 的高代理之后，不能补乱码或拒绝整份日志。
        let unit_count = (MAX_TEXT_BYTES - 4) / 2;
        let mut utf16 = vec![0xff, 0xfe];
        for _ in 0..unit_count {
            utf16.extend([b'A', 0]);
        }
        utf16.extend([0x3d, 0xd8, 0x00, 0xde]);
        std::fs::write(root.join("large-utf16.log"), &utf16).unwrap();
        let result = project_file_content(&root, "large-utf16.log").unwrap();
        assert_eq!(result["kind"], "text");
        assert_eq!(result["truncated"], true);
        assert_eq!(result["text"].as_str().unwrap(), "A".repeat(unit_count));

        // UTF-16 转成 UTF-8 后也受 4 MiB 展示上限约束，不能超过网页允许的正文总量。
        let mut utf16 = vec![0xff, 0xfe];
        for _ in 0..MAX_TEXT_BYTES / 3 + 1 {
            utf16.extend([0x2d, 0x4e]);
        }
        std::fs::write(root.join("expanded.log"), &utf16).unwrap();
        let result = project_file_content(&root, "expanded.log").unwrap();
        assert_eq!(result["kind"], "text");
        assert_eq!(result["truncated"], true);
        assert_eq!(
            result["text"].as_str().unwrap().len(),
            MAX_TEXT_BYTES / 3 * 3
        );
        assert!(read_local(&root, "large.log").unwrap().bytes().is_empty());
    }

    #[test]
    fn project_files_preview_limits_and_binary_types() {
        let fixture = fixture_dir();
        let root = std::fs::canonicalize(fixture.path()).unwrap();
        std::fs::write(root.join("binary.dat"), b"a\0b").unwrap();
        assert_eq!(
            project_file_content(&root, "binary.dat").unwrap()["kind"],
            "binary"
        );
        let png = STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=").unwrap();
        std::fs::write(root.join("image.png"), &png).unwrap();
        let image = project_file_content(&root, "image.png").unwrap();
        assert_eq!(image["kind"], "image");
        assert!(
            image["dataUrl"]
                .as_str()
                .unwrap()
                .starts_with("data:image/png;base64,")
        );
        std::fs::write(
            root.join("design.svg"),
            br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="red"/></svg>"#,
        )
        .unwrap();
        let svg = project_file_content(&root, "design.svg").unwrap();
        assert_eq!(svg["kind"], "image");
        assert_eq!(svg["mime"], "image/svg+xml");
        assert!(
            svg["dataUrl"]
                .as_str()
                .unwrap()
                .starts_with("data:image/svg+xml;base64,")
        );
        let text = "中".repeat(MAX_TEXT_BYTES / 3 - 50);
        std::fs::write(root.join("large.txt"), text).unwrap();
        let large = project_file_content(&root, "large.txt").unwrap();
        assert_eq!(large["kind"], "text");
        assert_eq!(large["truncated"], false);
        assert_eq!(
            large["text"].as_str().unwrap().len(),
            MAX_TEXT_BYTES / 3 * 3 - 150
        );
        File::create(root.join("huge.txt"))
            .unwrap()
            .set_len(MAX_IMAGE_BYTES as u64 + 1)
            .unwrap();
        assert_eq!(
            project_file_content(&root, "huge.txt").unwrap()["kind"],
            "unsupported"
        );
        std::fs::write(root.join("page.html"), "<script>alert(1)</script>").unwrap();
        assert_eq!(
            project_file_content(&root, "page.html").unwrap()["kind"],
            "text"
        );
    }

    async fn fixture_conflict_index(repo: &Repository, path: &str, stages: &[(u8, &str)]) {
        use tokio::io::AsyncWriteExt;
        let mut entries = Vec::new();
        for (stage, content) in stages {
            let source = format!("conflict-stage-{stage}.txt");
            std::fs::write(repo.root.join(&source), content.as_bytes()).unwrap();
            let output = git_unchecked(&repo.root, &["hash-object", "-w", "--", &source], 256)
                .await
                .unwrap();
            assert!(output.success);
            let oid = String::from_utf8(output.bytes).unwrap().trim().to_owned();
            assert!(valid_oid(&oid));
            entries.push((*stage, oid));
        }
        // The initial zero-mode entry removes earlier stages when the same
        // fixture is changed from UU to a delete/modify conflict.
        let mut input = format!("0 {}\t{path}\0", "0".repeat(entries[0].1.len()));
        for (stage, oid) in entries {
            input.push_str(&format!("100644 {oid} {stage}\t{path}\0"));
        }
        let mut command = crate::process::hidden_tokio_command("git");
        command
            .args(["-c", "core.fsmonitor=false", "-c"])
            .arg(if cfg!(windows) {
                "core.hooksPath=NUL"
            } else {
                "core.hooksPath=/dev/null"
            })
            .args(["update-index", "-z", "--index-info"])
            .current_dir(&repo.root)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        for (key, _) in std::env::vars_os().filter(|(key, _)| {
            key.to_string_lossy()
                .to_ascii_uppercase()
                .starts_with("GIT_")
        }) {
            command.env_remove(key);
        }
        command.env("GIT_CONFIG_NOSYSTEM", "1").env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        );
        let mut child = command.spawn().unwrap();
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(input.as_bytes()).await.unwrap();
        drop(stdin);
        let output = tokio::time::timeout(GIT_TIMEOUT, child.wait_with_output())
            .await
            .unwrap()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn workspace_status_preserves_nul_paths_and_both_sections() {
        let snapshot = parse_status(
            b"MM \xe4\xb8\xad\xe6\x96\x87 file.txt\0R  new\nname.txt\0old name.txt\0?? literal[1].txt\0UU conflict.txt\0",
            false,
        ).unwrap();
        assert_eq!(snapshot.files.len(), 5);
        assert_eq!(snapshot.files[0].path, "中文 file.txt");
        assert_eq!(snapshot.files[0].section, "staged");
        assert_eq!(snapshot.files[1].section, "unstaged");
        assert_eq!(snapshot.files[2].path, "new\nname.txt");
        assert_eq!(snapshot.files[2].old_path.as_deref(), Some("old name.txt"));
        assert_eq!(snapshot.files[3].section, "untracked");
        assert_eq!(snapshot.files[4].status, "U");
    }

    #[test]
    fn workspace_git_path_config_preserves_priority_empty_values_and_path_text() {
        let config = parse_git_path_config(
            b"core.attributesfile\n/first\0core.excludesfile\nignore\nrules\0core.attributesfile\n/final attrs\0",
        )
        .unwrap();
        assert_eq!(
            config,
            [
                "core.excludesfile=ignore\nrules",
                "core.attributesfile=/final attrs",
            ]
        );
        assert_eq!(
            parse_git_path_config(b"core.attributesfile\n\0").unwrap(),
            ["core.attributesfile="]
        );
        assert!(parse_git_path_config(b"filter.test.clean\ncommand\0").is_err());
        assert!(parse_git_path_config(b"core.attributesfile\0").is_err());
        assert!(parse_git_path_config(b"core.attributesfile\n\xff\0").is_err());
    }

    #[tokio::test]
    async fn workspace_global_ignores_match_git_in_an_isolated_home() {
        let fixture = fixture_dir();
        let mut child = crate::process::hidden_tokio_command(std::env::current_exe().unwrap());
        child
            .args([
                "--exact",
                "workspace::tests::workspace_global_ignore_fixture_child",
                "--ignored",
                "--nocapture",
            ])
            .env("ELVES_WORKSPACE_IGNORE_TEST_ROOT", fixture.path())
            .env("HOME", fixture.path().join("home"))
            .env("USERPROFILE", fixture.path().join("home"))
            .env("XDG_CONFIG_HOME", fixture.path().join("xdg"))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let output = tokio::time::timeout(Duration::from_secs(60), child.output())
            .await
            .unwrap()
            .unwrap();
        assert!(
            output.status.success(),
            "隔离忽略规则回归失败：\n{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[tokio::test]
    #[ignore = "仅由隔离 HOME 的父测试调用，不改宿主 Git 配置"]
    async fn workspace_global_ignore_fixture_child() {
        let Ok(fixture) = std::env::var("ELVES_WORKSPACE_IGNORE_TEST_ROOT") else {
            return;
        };
        let fixture = PathBuf::from(fixture);
        let root = fixture.join("repo");
        let home = fixture.join("home");
        let ignore_directory = home.join("ignore rules");
        let xdg_git = fixture.join("xdg/git");
        for directory in [&root, &ignore_directory, &xdg_git] {
            std::fs::create_dir_all(directory).unwrap();
        }
        std::fs::write(
            home.join(".gitconfig"),
            "[include]\npath = ignore-settings.gitconfig\n[core]\nautocrlf = false\n",
        )
        .unwrap();
        let included = home.join("ignore-settings.gitconfig");
        std::fs::write(
            &included,
            "[core]\nexcludesFile = \"~/ignore rules/global.ignore\"\n",
        )
        .unwrap();
        std::fs::write(ignore_directory.join("global.ignore"), ".factorypath\n").unwrap();
        assert!(
            git_unchecked(&root, &["init", "--quiet"], 16 * 1024)
                .await
                .unwrap()
                .success
        );
        std::fs::write(root.join(".factorypath"), "ignored editor configuration").unwrap();
        std::fs::write(root.join("Visible.java"), "before\n").unwrap();
        std::fs::write(root.join("local-only.tmp"), "local ignore candidate").unwrap();

        async fn compare_status(root: &Path) -> Vec<ChangeEntry> {
            let args = ["status", "--porcelain=v1", "-z", "--untracked-files=all"];
            let normal = git_process_with_config_sources(root, &args, MAX_STATUS_BYTES, &[], true)
                .await
                .unwrap();
            let remote = git_unchecked(root, &args, MAX_STATUS_BYTES).await.unwrap();
            assert!(normal.success && remote.success);
            let normal = parse_status(&normal.bytes, normal.truncated).unwrap().files;
            let remote = parse_status(&remote.bytes, remote.truncated).unwrap().files;
            assert_eq!(remote, normal);
            remote
        }
        let files = compare_status(&root).await;
        assert!(files.iter().all(|file| file.path != ".factorypath"));
        assert!(files.iter().any(|file| file.path == "Visible.java"));

        // 仓库的显式设置优先于全局设置，不能把全局忽略文件直接强加到所有仓库。
        let local_ignore = fixture.join("local.ignore");
        std::fs::write(&local_ignore, "local-only.tmp\n").unwrap();
        assert!(
            git_unchecked(
                &root,
                &[
                    "config",
                    "core.excludesFile",
                    local_ignore.to_str().unwrap()
                ],
                16 * 1024
            )
            .await
            .unwrap()
            .success
        );
        let files = compare_status(&root).await;
        assert!(files.iter().any(|file| file.path == ".factorypath"));
        assert!(files.iter().all(|file| file.path != "local-only.tmp"));
        assert!(
            git_unchecked(
                &root,
                &["config", "--unset", "core.excludesFile"],
                16 * 1024
            )
            .await
            .unwrap()
            .success
        );

        // 未配置路径时保留 Git 默认的 XDG 忽略规则；显式空值同样按 Git 原生行为处理。
        std::fs::write(&included, "[core]\n").unwrap();
        std::fs::write(xdg_git.join("ignore"), ".factorypath\n").unwrap();
        compare_status(&root).await;
        std::fs::write(&included, "[core]\nexcludesFile = \"\"\n").unwrap();
        compare_status(&root).await;
        assert!(
            git_safe_read_config(&root)
                .await
                .unwrap()
                .contains(&"core.excludesfile=".to_owned())
        );

        // 全局 binary 属性必须保留；否则 autocrlf 会使未改动的 CRLF 资源被误判为修改。
        let attribute_directory = home.join("attribute rules");
        std::fs::create_dir_all(&attribute_directory).unwrap();
        let global_attributes = attribute_directory.join("global.attributes");
        std::fs::write(&global_attributes, "*.asset binary\n").unwrap();
        std::fs::write(
            home.join(".gitconfig"),
            "[core]\nautocrlf = true\n[include]\npath = ignore-settings.gitconfig\n",
        )
        .unwrap();
        std::fs::write(
            &included,
            "[core]\nexcludesFile = \"~/ignore rules/global.ignore\"\nattributesFile = \"~/attribute rules/global.attributes\"\n",
        )
        .unwrap();
        let asset = root.join("font.asset");
        std::fs::write(&asset, "font header\r\nfont payload\r\n").unwrap();
        assert!(
            git_process_with_config_sources(
                &root,
                &["add", "--", "font.asset"],
                16 * 1024,
                &[],
                true,
            )
            .await
            .unwrap()
            .success
        );
        let original_index = std::fs::read(root.join(".git/index")).unwrap();
        let files = compare_status(&root).await;
        assert!(
            files
                .iter()
                .any(|file| file.path == "font.asset" && file.section == "staged")
        );
        assert!(
            files
                .iter()
                .all(|file| file.path != "font.asset" || file.section != "unstaged")
        );
        assert_eq!(
            git_safe_read_config(&root)
                .await
                .unwrap()
                .into_iter()
                .find_map(|value| value
                    .strip_prefix("core.attributesfile=")
                    .map(PathBuf::from))
                .unwrap(),
            global_attributes
        );

        // 保留 binary 规则不能漏报真实内容变化。
        std::fs::write(&asset, "changed font header\r\nfont payload\r\n").unwrap();
        let files = compare_status(&root).await;
        assert!(files.iter().any(|file| file.path == "font.asset"
            && file.section == "unstaged"
            && file.status == "M"));

        // 仓库配置优先于全局属性文件；取消显式配置后继续保留 Git 的 XDG 默认规则。
        let local_attributes = fixture.join("repository.attributes");
        std::fs::write(&local_attributes, "*.asset text\n").unwrap();
        assert!(
            git_unchecked(
                &root,
                &[
                    "config",
                    "core.attributesFile",
                    local_attributes.to_str().unwrap(),
                ],
                16 * 1024,
            )
            .await
            .unwrap()
            .success
        );
        compare_status(&root).await;
        assert_eq!(
            git_safe_read_config(&root)
                .await
                .unwrap()
                .into_iter()
                .find_map(|value| value
                    .strip_prefix("core.attributesfile=")
                    .map(PathBuf::from))
                .unwrap(),
            local_attributes
        );
        assert!(
            git_unchecked(
                &root,
                &["config", "--unset", "core.attributesFile"],
                16 * 1024,
            )
            .await
            .unwrap()
            .success
        );
        std::fs::write(&included, "[core]\n").unwrap();
        std::fs::write(xdg_git.join("attributes"), "*.asset binary\n").unwrap();
        compare_status(&root).await;
        std::fs::write(&included, "[core]\nattributesFile = \"\"\n").unwrap();
        compare_status(&root).await;
        assert!(
            git_safe_read_config(&root)
                .await
                .unwrap()
                .contains(&"core.attributesfile=".to_owned())
        );
        assert_eq!(
            std::fs::read(root.join(".git/index")).unwrap(),
            original_index,
            "状态读取不能更新用户的暂存索引"
        );

        // 恢复属性和忽略规则不能恢复会执行命令的全局过滤器。
        std::fs::write(
            &included,
            "[core]\nexcludesFile = \"~/ignore rules/global.ignore\"\nattributesFile = \"~/attribute rules/global.attributes\"\n[filter \"guard-test\"]\nclean = workspace-global-filter-that-must-not-execute\nrequired = true\n",
        )
        .unwrap();
        std::fs::write(root.join(".gitattributes"), "* filter=guard-test\n").unwrap();
        assert!(
            git_unchecked(&root, &["add", "--", "Visible.java"], 16 * 1024)
                .await
                .unwrap()
                .success
        );
        std::fs::write(root.join("Visible.java"), "after\n").unwrap();
        let diff = git_unchecked(
            &root,
            &[
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--",
                "Visible.java",
            ],
            16 * 1024,
        )
        .await
        .unwrap();
        assert!(diff.success);
        assert!(String::from_utf8_lossy(&diff.bytes).contains("+after"));
    }

    #[test]
    fn workspace_content_identifiers_preserve_paths_and_truncation() {
        let oid = "1".repeat(40);
        let other = "2".repeat(40);
        let zero = "0".repeat(40);
        let raw = format!(
            ":100644 100755 {oid} {oid} M\0权限 [1].sh\0\
             :100644 100755 {oid} {oid} M\0path\twith\ncontrols.txt\0\
             :100644 100644 {oid} {other} M\0modified.bin\0\
             :000000 100644 {zero} {oid} A\0new.txt\0\
             :100644 120000 {oid} {oid} T\0type-change.txt\0\
             :100644 100755 {zero} {zero} M\0unknown.txt\0\
             :100644 100755 {oid} {oid} M\0incomplete"
        );
        let paths = contentless_index_paths(raw.as_bytes());
        assert_eq!(
            paths,
            HashSet::from([
                "权限 [1].sh".to_owned(),
                "path\twith\ncontrols.txt".to_owned()
            ])
        );
    }

    #[tokio::test]
    async fn workspace_lists_omit_permission_only_modifications() {
        let (_fixture, _state, mut repo) = fixture_repo().await;
        for (path, content) in [
            ("权限 [1].sh", b"same\n".as_slice()),
            ("mode-binary.bin", b"\0same"),
            ("mode-and-content.sh", b"before\n"),
            ("both-sections.sh", b"before\n"),
            ("binary.bin", b"\0before"),
            ("empty-deleted.txt", b""),
        ] {
            std::fs::write(repo.root.join(path), content).unwrap();
        }
        for args in [&["add", "--all"][..], &["write-tree"][..]] {
            let output = git_unchecked(&repo.root, args, 16 * 1024).await.unwrap();
            assert!(output.success);
            if args[0] == "write-tree" {
                let tree = String::from_utf8(output.bytes).unwrap();
                let commit = git_unchecked(
                    &repo.root,
                    &[
                        "-c",
                        "user.name=Workspace tests",
                        "-c",
                        "user.email=workspace@example.invalid",
                        "commit-tree",
                        tree.trim(),
                        "-m",
                        "Workspace fixture",
                    ],
                    16 * 1024,
                )
                .await
                .unwrap();
                assert!(commit.success);
                let commit = String::from_utf8(commit.bytes).unwrap().trim().to_owned();
                assert!(
                    git_unchecked(&repo.root, &["update-ref", "HEAD", &commit], 16 * 1024)
                        .await
                        .unwrap()
                        .success
                );
                repo.head = Some(commit);
            }
        }
        std::fs::write(repo.root.join("mode-and-content.sh"), b"after\n").unwrap();
        assert!(
            git_unchecked(&repo.root, &["add", "--", "mode-and-content.sh"], 16 * 1024,)
                .await
                .unwrap()
                .success
        );
        assert!(
            git_unchecked(
                &repo.root,
                &[
                    "update-index",
                    "--chmod=+x",
                    "--",
                    "权限 [1].sh",
                    "mode-binary.bin",
                    "mode-and-content.sh",
                    "both-sections.sh",
                ],
                16 * 1024,
            )
            .await
            .unwrap()
            .success
        );
        std::fs::write(repo.root.join("both-sections.sh"), b"working\n").unwrap();
        std::fs::write(repo.root.join("binary.bin"), b"\0after").unwrap();
        std::fs::write(repo.root.join("empty-new.txt"), b"").unwrap();
        std::fs::remove_file(repo.root.join("empty-deleted.txt")).unwrap();
        // 临时仓库的文件为非可执行状态，因此还覆盖 index 与工作目录之间的权限差异。
        assert!(
            git_unchecked(&repo.root, &["config", "core.filemode", "true"], 16 * 1024)
                .await
                .unwrap()
                .success
        );
        let index = std::fs::read(repo.root.join(".git/index")).unwrap();
        let snapshot = repo.snapshot().await.unwrap();
        let contains = |path: &str, section: &str| {
            snapshot
                .files
                .iter()
                .any(|entry| entry.path == path && entry.section == section)
        };
        assert!(!contains("权限 [1].sh", "staged"));
        assert!(!contains("权限 [1].sh", "unstaged"));
        assert!(!contains("mode-binary.bin", "staged"));
        assert!(!contains("mode-binary.bin", "unstaged"));
        assert!(!contains("both-sections.sh", "staged"));
        assert!(contains("both-sections.sh", "unstaged"));
        assert!(contains("mode-and-content.sh", "staged"));
        assert!(!contains("mode-and-content.sh", "unstaged"));
        assert!(contains("binary.bin", "unstaged"));
        assert!(contains("empty-deleted.txt", "unstaged"));
        assert!(contains("empty-new.txt", "untracked"));
        assert_eq!(std::fs::read(repo.root.join(".git/index")).unwrap(), index);
    }

    #[test]
    fn workspace_if_revision_requires_lowercase_sha256() {
        assert_eq!(requested_revision(&json!({})).unwrap(), None);
        let valid = "0123456789abcdef".repeat(4);
        let payload = json!({"ifRevision": valid});
        assert_eq!(requested_revision(&payload).unwrap(), Some(valid.as_str()));
        for invalid in [
            Value::Null,
            json!(0),
            json!(true),
            json!([]),
            json!({}),
            json!(""),
            json!("a".repeat(63)),
            json!("a".repeat(65)),
            json!("A".repeat(64)),
            json!("g".repeat(64)),
            json!(format!("{} ", "a".repeat(63))),
            json!("中".repeat(64)),
        ] {
            assert_eq!(
                requested_revision(&json!({"ifRevision": invalid}))
                    .unwrap_err()
                    .code,
                400
            );
        }
    }

    #[test]
    fn workspace_revision_is_stable_root_scoped_and_compact() {
        let payload = json!({
            "ok": true,
            "root": "repo-one",
            "path": "large.txt",
            "section": "unstaged",
            "kind": "text",
            "diff": "+content\n".repeat(1_000),
            "before": {"exists": true, "size": 7},
            "after": {"exists": true, "size": 8},
            "truncated": false,
            "message": null,
        });
        let full = revision_payload(payload.clone(), None).unwrap();
        let revision = full["revision"].as_str().unwrap();
        assert!(requested_revision(&json!({"ifRevision": revision})).is_ok());
        assert_eq!(revision_payload(payload.clone(), None).unwrap(), full);
        assert_eq!(revision_payload(full.clone(), None).unwrap(), full);
        let compact = revision_payload(payload.clone(), Some(revision)).unwrap();
        assert_eq!(
            compact,
            json!({"ok":true,"notModified":true,"revision":revision,"root":"repo-one"})
        );
        assert!(serde_json::to_vec(&compact).unwrap().len() < 180);
        let mut other_root = payload;
        other_root["root"] = json!("repo-two");
        let changed = revision_payload(other_root, Some(revision)).unwrap();
        assert_ne!(changed["revision"], full["revision"]);
        assert!(changed.get("notModified").is_none());
        assert!(changed["diff"].is_string());
    }

    #[test]
    fn workspace_paths_reject_escape_and_git_metadata() {
        for path in [
            "/etc/passwd",
            "C:/secret",
            "../secret",
            "a/../b",
            ".git/config",
            "a/.GIT/index",
            "a\\b",
            "a:b",
            "a//b",
            "a./b",
        ] {
            assert!(!safe_relative_path(path), "{path}");
        }
        assert!(safe_relative_path("目录/a b\n[1].txt"));
    }

    #[test]
    fn workspace_status_drops_incomplete_truncated_rename() {
        let snapshot = parse_status(b" M first.txt\0R  second.txt\0old", true).unwrap();
        assert_eq!(snapshot.files.len(), 1);
        assert!(snapshot.truncated);
    }

    #[test]
    fn workspace_raster_mime_and_svg_preview_are_restricted() {
        assert_eq!(raster_mime(b"\x89PNG\r\n\x1a\nrest"), Some("image/png"));
        assert_eq!(raster_mime(b"<svg onload='alert(1)'>"), None);
        assert_eq!(raster_mime(b"<html>"), None);
        assert!(
            svg_preview_bytes(
                "safe.svg",
                br#"<svg viewBox="0 0 1 1"><path d="M0 0h1v1H0z"/></svg>"#
            )
            .is_some()
        );
        assert!(
            svg_preview_bytes("unsafe.svg", br#"<svg><script>alert(1)</script></svg>"#).is_none()
        );
        assert!(
            svg_preview_bytes(
                "unsafe.svg",
                br#"<svg><image href="https://example.com/a.png"/></svg>"#
            )
            .is_none()
        );
        assert!(svg_preview_bytes("safe.txt", br#"<svg></svg>"#).is_none());
        assert!(!is_text(b"a\0b"));
    }

    #[test]
    fn workspace_ico_preview_supports_png_and_dib_frames_and_rejects_corrupt_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();

        // 1. 真实多帧 PNG 压缩 ICO（官方 elves-app-icon.ico，含 16..256 八档）
        let app_ico = std::fs::read(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../apps/elves/src-tauri/icons/elves-app-icon.ico"),
        )
        .unwrap();
        std::fs::write(root.join("app.ico"), &app_ico).unwrap();
        assert_eq!(raster_mime(&app_ico), Some("image/x-icon"));
        assert_eq!(browser_file_mime("app.ico", &app_ico), ("image/x-icon", false));
        let mut f = File::open(root.join("app.ico")).unwrap();
        let caps = preview::probe_disk_file(&mut f, "app.ico").unwrap();
        assert!(caps.can_preview);
        assert!(caps.can_open_browser_desktop);
        assert!(caps.can_open_browser_android);
        assert!(!caps.is_text_like);
        let inspected = preview::inspect_default_for_test(root, "app.ico", true).unwrap();
        assert_eq!(inspected["kind"], "picture");
        assert_eq!(inspected["mime"], "image/x-icon");
        assert_eq!(inspected["width"], 256);
        assert_eq!(inspected["height"], 256);

        // 2. 传统 BMP/DIB 帧 ICO（32×32，DIB biHeight=64）
        let mut dib_ico = vec![0u8; 6 + 16 + 40];
        dib_ico[2] = 1; // idType = ICO
        dib_ico[4] = 1; // idCount = 1
        dib_ico[6] = 32; // width
        dib_ico[7] = 32; // height
        dib_ico[12..14].copy_from_slice(&32u16.to_le_bytes()); // bpp
        dib_ico[14..18].copy_from_slice(&40u32.to_le_bytes()); // dwBytesInRes
        dib_ico[18..22].copy_from_slice(&22u32.to_le_bytes()); // dwImageOffset
        dib_ico[22..26].copy_from_slice(&40u32.to_le_bytes()); // biSize
        dib_ico[26..30].copy_from_slice(&32i32.to_le_bytes()); // biWidth
        dib_ico[30..34].copy_from_slice(&64i32.to_le_bytes()); // biHeight = 2*32
        dib_ico[34..36].copy_from_slice(&1u16.to_le_bytes()); // biPlanes
        std::fs::write(root.join("classic.ico"), &dib_ico).unwrap();
        let mut df = File::open(root.join("classic.ico")).unwrap();
        let dcaps = preview::probe_disk_file(&mut df, "classic.ico").unwrap();
        assert!(dcaps.can_preview);
        let dinspected = preview::inspect_default_for_test(root, "classic.ico", false).unwrap();
        assert_eq!(dinspected["kind"], "picture");
        assert_eq!(dinspected["mime"], "image/x-icon");
        assert_eq!(dinspected["width"], 32);
        assert_eq!(dinspected["height"], 32);
        assert!(dinspected["thumbnail"].is_null());

        // 3. Git 变更两侧支持 ICO 图片差异预览与 data:image/x-icon;base64,...
        let before = Side::absent();
        let after = Side::regular(dib_ico.len() as u64, dib_ico.clone(), false, None);
        assert!(matches!(
            classify_change_sides(&before, &after, "classic.ico", "classic.ico"),
            ChangeDiffClass::ImagePreview
        ));
        let side_json = after.public(true, "classic.ico");
        assert_eq!(side_json["mime"], "image/x-icon");
        assert!(
            side_json["dataUrl"]
                .as_str()
                .is_some_and(|v| v.starts_with("data:image/x-icon;base64,"))
        );

        // 4. 拒绝损坏/伪造 ICO 与 .cur 光标头
        std::fs::write(root.join("fake.ico"), b"not an icon").unwrap();
        assert_eq!(browser_file_mime("fake.ico", b"not an icon"), ("application/octet-stream", false));
        let mut ff = File::open(root.join("fake.ico")).unwrap();
        assert!(!preview::probe_disk_file(&mut ff, "fake.ico").unwrap().can_preview);

        let mut oob_ico = dib_ico.clone();
        oob_ico[14..18].copy_from_slice(&9999u32.to_le_bytes());
        std::fs::write(root.join("oob.ico"), &oob_ico).unwrap();
        let mut of = File::open(root.join("oob.ico")).unwrap();
        assert!(!preview::probe_disk_file(&mut of, "oob.ico").unwrap().can_preview);

        let mut cur = dib_ico.clone();
        cur[2] = 2; // CUR
        assert_eq!(raster_mime(&cur), None);
    }

    #[test]
    fn workspace_added_diff_is_bounded() {
        let bytes = vec![b'a'; MAX_DIFF_BYTES];
        let diff = added_diff("large.txt", &bytes);
        assert!(diff.truncated);
        assert!(diff.bytes.len() <= MAX_DIFF_BYTES);
        let diff = added_diff("new.txt", b"one\ntwo");
        let text = String::from_utf8(diff.bytes).unwrap();
        assert!(text.contains("@@ -0,0 +1,2 @@"));
        assert!(text.contains("+one\n+two\n\\ No newline at end of file"));
    }

    #[tokio::test]
    async fn workspace_reader_stops_at_limit() {
        let (bytes, truncated) = bounded_read(&b"abcdef"[..], 3).await.unwrap();
        assert_eq!(bytes, b"abc");
        assert!(truncated);
    }

    #[test]
    fn workspace_local_reads_are_bounded_and_detect_missing_files() {
        let fixture = fixture_dir();
        let root = std::fs::canonicalize(fixture.path()).unwrap();
        assert!(!read_local(&root, "missing.txt").unwrap().exists());
        std::fs::write(root.join("small.txt"), b"content").unwrap();
        assert_eq!(read_local(&root, "small.txt").unwrap().bytes(), b"content");
        let file = File::create(root.join("large.bin")).unwrap();
        file.set_len(MAX_IMAGE_BYTES as u64 + 1).unwrap();
        let side = read_local(&root, "large.bin").unwrap();
        assert!(side.is_truncated());
        assert!(side.bytes().is_empty());
    }

    #[test]
    fn workspace_image_sides_preserve_missing_and_actual_mime() {
        let fixture = fixture_dir();
        let root = std::fs::canonicalize(fixture.path()).unwrap();
        std::fs::write(root.join("image.png"), b"\x89PNG\r\n\x1a\npayload").unwrap();
        let side = read_local(&root, "image.png").unwrap();
        let value = side.public(true, "image.png");
        assert_eq!(value["mime"], "image/png");
        assert!(
            value["dataUrl"]
                .as_str()
                .unwrap()
                .starts_with("data:image/png;base64,")
        );
        let value = Side::absent().public(true, "image.png");
        assert_eq!(value["exists"], false);
        assert!(value["dataUrl"].is_null());
    }

    #[tokio::test]
    async fn workspace_git_empty_head_index_and_literal_paths() {
        let fixture = fixture_dir();
        let root = std::fs::canonicalize(fixture.path()).unwrap();
        let output = git_unchecked(&root, &["init", "--quiet"], 16 * 1024)
            .await
            .unwrap();
        assert!(output.success);
        let name = "中文 [1] name.txt";
        std::fs::write(root.join(name), b"before\n").unwrap();
        let output = git_unchecked(
            &root,
            &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
            MAX_STATUS_BYTES,
        )
        .await
        .unwrap();
        let snapshot = parse_status(&output.bytes, output.truncated).unwrap();
        assert_eq!(snapshot.files[0].path, name);
        assert_eq!(snapshot.files[0].section, "untracked");
        let output = git_unchecked(&root, &["add", "--", name], 16 * 1024)
            .await
            .unwrap();
        assert!(output.success);
        let original_index = std::fs::read(root.join(".git/index")).unwrap();
        std::fs::write(root.join(name), b"after\n").unwrap();
        // A failing configured clean driver must never execute during remote reads.
        std::fs::write(root.join(".gitattributes"), b"* filter=workspace-test\n").unwrap();
        for (key, value) in [
            (
                "filter.workspace-test.clean",
                "workspace-filter-that-must-not-execute",
            ),
            ("filter.workspace-test.required", "true"),
        ] {
            let output = git_unchecked(&root, &["config", key, value], 16 * 1024)
                .await
                .unwrap();
            assert!(output.success);
        }
        let output = git_unchecked(
            &root,
            &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
            MAX_STATUS_BYTES,
        )
        .await
        .unwrap();
        assert!(output.success);
        let snapshot = parse_status(&output.bytes, output.truncated).unwrap();
        assert!(
            snapshot.files.iter().any(|entry| entry.path == name
                && entry.section == "staged"
                && entry.status == "A")
        );
        assert!(
            snapshot.files.iter().any(|entry| entry.path == name
                && entry.section == "unstaged"
                && entry.status == "M")
        );
        let output = git_unchecked(
            &root,
            &[
                "diff",
                "--cached",
                "--no-ext-diff",
                "--no-textconv",
                "--",
                name,
            ],
            MAX_DIFF_BYTES,
        )
        .await
        .unwrap();
        assert!(output.success);
        assert!(String::from_utf8_lossy(&output.bytes).contains("+before"));
        assert_eq!(
            std::fs::read(root.join(".git/index")).unwrap(),
            original_index
        );
        std::fs::remove_file(root.join(name)).unwrap();
        let output = git_unchecked(
            &root,
            &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
            MAX_STATUS_BYTES,
        )
        .await
        .unwrap();
        let snapshot = parse_status(&output.bytes, output.truncated).unwrap();
        assert!(
            snapshot.files.iter().any(|entry| entry.path == name
                && entry.section == "unstaged"
                && entry.status == "D")
        );
    }

    #[tokio::test]
    async fn workspace_details_use_index_worktree_images_deletions_and_binary() {
        let (_fixture, _state, repo) = fixture_repo().await;
        std::fs::write(repo.root.join("notes.txt"), b"index version\n").unwrap();
        std::fs::write(repo.root.join("deleted.txt"), b"deleted index content\n").unwrap();
        std::fs::write(repo.root.join("binary.bin"), b"\0index").unwrap();
        image::RgbaImage::from_pixel(1, 1, image::Rgba([0u8, 0, 255, 255]))
            .save(repo.root.join("picture.png"))
            .unwrap();
        let added = git_unchecked(
            &repo.root,
            &[
                "add",
                "--",
                "notes.txt",
                "deleted.txt",
                "binary.bin",
                "picture.png",
            ],
            16 * 1024,
        )
        .await
        .unwrap();
        assert!(added.success);
        let original_index = std::fs::read(repo.root.join(".git/index")).unwrap();
        std::fs::write(repo.root.join("notes.txt"), b"working version\n").unwrap();
        std::fs::write(repo.root.join("binary.bin"), b"\0working").unwrap();
        std::fs::remove_file(repo.root.join("deleted.txt")).unwrap();
        image::RgbaImage::from_pixel(1, 1, image::Rgba([0u8, 255, 0, 255]))
            .save(repo.root.join("picture.png"))
            .unwrap();

        let staged = fixture_detail(&repo, "notes.txt", "staged").await;
        assert_eq!(staged["kind"], "text");
        assert_eq!(staged["before"]["exists"], false);
        assert!(staged["diff"].as_str().unwrap().contains("+index version"));
        assert!(!staged["diff"].as_str().unwrap().contains("working version"));
        let unstaged = fixture_detail(&repo, "notes.txt", "unstaged").await;
        assert!(
            unstaged["diff"]
                .as_str()
                .unwrap()
                .contains("-index version")
        );
        assert!(
            unstaged["diff"]
                .as_str()
                .unwrap()
                .contains("+working version")
        );

        let unstaged_image = fixture_detail(&repo, "picture.png", "unstaged").await;
        assert_eq!(unstaged_image["kind"], "image");
        let pixel = |value: &Value| {
            let encoded = value["dataUrl"]
                .as_str()
                .unwrap()
                .split_once(',')
                .unwrap()
                .1;
            let bytes = STANDARD.decode(encoded).unwrap();
            image::load_from_memory(&bytes)
                .unwrap()
                .to_rgba8()
                .get_pixel(0, 0)
                .0
        };
        assert_eq!(pixel(&unstaged_image["before"]), [0, 0, 255, 255]);
        assert_eq!(pixel(&unstaged_image["after"]), [0, 255, 0, 255]);
        let staged_image = fixture_detail(&repo, "picture.png", "staged").await;
        assert_eq!(staged_image["before"]["exists"], false);
        assert_eq!(pixel(&staged_image["after"]), [0, 0, 255, 255]);

        std::fs::write(
            repo.root.join("design.svg"),
            br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="red"/></svg>"#,
        )
        .unwrap();
        let svg = fixture_detail(&repo, "design.svg", "untracked").await;
        assert_eq!(svg["kind"], "image");
        assert_eq!(svg["after"]["mime"], "image/svg+xml");
        assert!(
            svg["after"]["dataUrl"]
                .as_str()
                .unwrap()
                .starts_with("data:image/svg+xml;base64,")
        );

        let deleted = fixture_detail(&repo, "deleted.txt", "unstaged").await;
        assert_eq!(deleted["before"]["exists"], true);
        assert_eq!(deleted["after"]["exists"], false);
        assert!(
            deleted["diff"]
                .as_str()
                .unwrap()
                .contains("-deleted index content")
        );
        let binary = fixture_detail(&repo, "binary.bin", "unstaged").await;
        assert_eq!(binary["kind"], "binary");
        assert_eq!(binary["before"]["size"], 6);
        assert_eq!(binary["after"]["size"], 8);
        assert_eq!(binary["after"]["mime"], "application/octet-stream");
        assert!(binary["after"]["dataUrl"].is_null());
        assert_eq!(
            std::fs::read(repo.root.join(".git/index")).unwrap(),
            original_index
        );
    }

    #[tokio::test]
    async fn workspace_large_text_and_replaced_directory_are_explicit() {
        let (_fixture, _state, repo) = fixture_repo().await;
        std::fs::write(repo.root.join("large.txt"), vec![b'a'; 700 * 1024]).unwrap();
        let detail = fixture_detail(&repo, "large.txt", "untracked").await;
        assert_eq!(detail["kind"], "text");
        assert_eq!(detail["truncated"], false);
        assert!(detail["diff"].as_str().unwrap().len() > 512 * 1024);
        assert!(detail["diff"].as_str().unwrap().len() <= MAX_DIFF_BYTES);

        std::fs::write(
            repo.root.join("too-large.txt"),
            vec![b'a'; MAX_TEXT_BYTES + 1],
        )
        .unwrap();
        let detail = fixture_detail(&repo, "too-large.txt", "untracked").await;
        assert_eq!(detail["kind"], "unsupported");
        assert_eq!(detail["truncated"], true);
        assert_eq!(detail["diff"], "");
        assert!(detail["message"].as_str().unwrap().contains("4 MiB"));

        std::fs::write(repo.root.join("replaced.txt"), b"index content\n").unwrap();
        assert!(
            git_unchecked(&repo.root, &["add", "--", "replaced.txt"], 16 * 1024)
                .await
                .unwrap()
                .success
        );
        let index = git_unchecked(
            &repo.root,
            &["ls-files", "--stage", "-z", "--", "replaced.txt"],
            16 * 1024,
        )
        .await
        .unwrap();
        let index = String::from_utf8(index.bytes).unwrap();
        let oid = index.split_whitespace().nth(1).unwrap();
        assert!(valid_oid(oid));
        // 用户要求放开符号链接预览限制：Git 120000 符号链接暂存变更可按文本差异预览，
        // 而被替换为目录的工作树文件在差异视图仍显式标为不支持并保留“目录”原因说明。
        let link = format!("120000,{oid},staged-link");
        assert!(
            git_unchecked(
                &repo.root,
                &["update-index", "--add", "--cacheinfo", &link],
                16 * 1024
            )
            .await
            .unwrap()
            .success
        );
        let symlink = fixture_detail(&repo, "staged-link", "staged").await;
        assert_eq!(symlink["kind"], "text");
        assert!(symlink["diff"].as_str().unwrap().contains("index content"));
        assert!(symlink["after"]["dataUrl"].is_null());
        // 带图片/SVG 扩展名的 Git 120000 符号链接同样按链接目标文本差异预览，不误报损坏图片或不安全 SVG。
        for image_link in ["staged-logo.png", "staged-icon.svg"] {
            let entry = format!("120000,{oid},{image_link}");
            assert!(
                git_unchecked(
                    &repo.root,
                    &["update-index", "--add", "--cacheinfo", &entry],
                    16 * 1024
                )
                .await
                .unwrap()
                .success
            );
            let detail = fixture_detail(&repo, image_link, "staged").await;
            assert_eq!(detail["kind"], "text", "{image_link} 应按文本差异预览");
            assert_eq!(detail["after"]["mime"], "text/plain");
            assert!(detail["diff"].as_str().unwrap().contains("index content"));
        }
        std::fs::remove_file(repo.root.join("replaced.txt")).unwrap();
        std::fs::create_dir(repo.root.join("replaced.txt")).unwrap();
        let detail = fixture_detail(&repo, "replaced.txt", "unstaged").await;
        assert_eq!(detail["kind"], "unsupported");
        assert!(detail["message"].as_str().unwrap().contains("目录"));
    }

    #[test]
    fn workspace_symlinks_and_directory_preview_follow_allowed_targets_and_block_unsafe() {
        let fixture = fixture_dir();
        let root = std::fs::canonicalize(fixture.path()).unwrap();
        let external_fixture = fixture_dir();
        let external = std::fs::canonicalize(external_fixture.path()).unwrap();

        std::fs::create_dir_all(root.join("docs/sub")).unwrap();
        std::fs::write(root.join("docs/readme.md"), "# 内部文档\n").unwrap();
        std::fs::write(root.join("docs/sub/note.txt"), "nested").unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".git/config"), "[core]\n").unwrap();

        std::fs::create_dir_all(external.join("shared-dir/inner")).unwrap();
        std::fs::write(external.join("outside.txt"), "external file content").unwrap();
        std::fs::write(external.join("shared-dir/guide.md"), "# 共享目录文档\n").unwrap();
        std::fs::write(external.join("shared-dir/inner/deep.txt"), "deep text").unwrap();

        // 1. 普通目录可直接按目录列表预览（兼容 legacy 与 preview 两套入口），能力探测标记为可预览但不可按文件打开。
        let dir_preview = preview::inspect_default_for_test(&root, "docs", true).unwrap();
        assert_eq!(dir_preview["kind"], "directory");
        assert_eq!(dir_preview["format"], "目录");
        assert_eq!(dir_preview["count"], 2);
        assert!(dir_preview["fileVersion"].as_str().is_some_and(|v| v.len() == 64));
        let legacy_dir = project_file_content(&root, "docs").unwrap();
        assert_eq!(legacy_dir["kind"], "directory");
        assert_eq!(legacy_dir["count"], 2);
        let dir_caps = probe_disk_capabilities_json(&root, "docs").unwrap();
        assert_eq!(dir_caps["exists"], true);
        assert_eq!(dir_caps["canPreview"], true);
        assert_eq!(dir_caps["canOpenIn"], false);
        assert_eq!(dir_caps["canReveal"], false);

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(external.join("outside.txt"), root.join("link-file.txt")).unwrap();
            symlink(external.join("shared-dir"), root.join("link-dir")).unwrap();
            symlink(root.join("docs"), root.join("link-loop-dir")).unwrap();
            symlink(root.join(".git/config"), root.join("link-git-config")).unwrap();
            symlink(external.join("does-not-exist.txt"), root.join("link-broken.txt")).unwrap();
            // 在外部共享目录内构造指向项目根的循环链接，验证 project_search 防环不死循环。
            symlink(&root, external.join("shared-dir/back-to-root")).unwrap();

            // 2. 文件树将合法符号链接按真实目标归类为 file / directory，将 .git 与断链归类为 unsupported。
            let listing = project_directory(&root, "").unwrap();
            let entries = listing["files"].as_array().unwrap();
            let find_entry = |name: &str| {
                entries
                    .iter()
                    .find(|item| item["name"] == name)
                    .unwrap_or_else(|| panic!("missing entry {name}"))
            };
            assert_eq!(find_entry("link-file.txt")["kind"], "file");
            assert_eq!(
                find_entry("link-file.txt")["size"],
                "external file content".len()
            );
            assert_eq!(find_entry("link-dir")["kind"], "directory");
            assert_eq!(find_entry("link-git-config")["kind"], "unsupported");
            assert_eq!(find_entry("link-broken.txt")["kind"], "unsupported");

            // 3. 符号链接文件（指向项目外本机文件）支持内容预览、preview、浏览器与 Open in。
            let linked_legacy = project_file_content(&root, "link-file.txt").unwrap();
            assert_eq!(linked_legacy["kind"], "text");
            assert_eq!(linked_legacy["text"], "external file content");
            let linked_preview =
                preview::inspect_default_for_test(&root, "link-file.txt", true).unwrap();
            assert_eq!(linked_preview["kind"], "text");
            assert_eq!(linked_preview["text"], "external file content");
            assert!(open_in_file_path(&root, "link-file.txt").is_ok());
            assert!(local_browser_file_url(&root, "link-file.txt").is_ok());

            // 4. 符号链接目录支持展开、目录列表预览与子文件预览。
            let linked_dir_list = project_directory(&root, "link-dir").unwrap();
            assert!(
                linked_dir_list["files"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|item| item["name"] == "guide.md" && item["kind"] == "file")
            );
            let linked_dir_preview =
                preview::inspect_default_for_test(&root, "link-dir", true).unwrap();
            assert_eq!(linked_dir_preview["kind"], "directory");
            let linked_child =
                preview::inspect_default_for_test(&root, "link-dir/inner/deep.txt", true).unwrap();
            assert_eq!(linked_child["kind"], "text");
            assert_eq!(linked_child["text"], "deep text");

            // 5. project_search 跟随合法符号链接并防环，且任意深度常规目录均优先于浅层符号链接（避免 latest -> docs/sub 抢占原路径）。
            symlink(root.join("docs/sub"), root.join("latest-sub")).unwrap();
            let search = project_search(&root, "deep.txt").unwrap();
            assert!(
                search["files"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|item| item["path"] == "link-dir/inner/deep.txt")
            );
            let regular_search = project_search(&root, "docs/sub/note.txt").unwrap();
            assert!(
                regular_search["files"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|item| item["path"] == "docs/sub/note.txt"),
                "浅层符号链接不得抢占深层常规目录的搜索路径"
            );
            // 引擎目录根本身为符号链接时，harness_file_target 返回逻辑根，保证目录预览二次钻取不触发 403。
            let logical_harness_root = root.join("link-dir");
            let requested = display_project_path(&logical_harness_root.join("inner"));
            let (resolved_root, resolved_rel) =
                harness_file_target(&[logical_harness_root.clone()], &requested).unwrap();
            assert_eq!(resolved_root, logical_harness_root);
            assert_eq!(resolved_rel, "inner");
            let preview =
                preview::inspect_default_for_test(&resolved_root, &resolved_rel, true).unwrap();
            assert_eq!(preview["root"], display_project_path(&logical_harness_root));
            let drill_target = format!(
                "{}/{}",
                preview["root"].as_str().unwrap(),
                preview["files"][0]["path"].as_str().unwrap()
            );
            assert!(harness_file_target(&[logical_harness_root], &drill_target).is_ok());

            // 6. 指向 .git 的符号链接仍严格 403，断链返回 404。
            assert_eq!(
                open_local(&root, "link-git-config").unwrap_err().code,
                403
            );
            assert_eq!(
                preview::inspect_default_for_test(&root, "link-git-config", true)
                    .unwrap_err()
                    .code,
                403
            );
            assert_eq!(
                preview::inspect_default_for_test(&root, "link-broken.txt", true)
                    .unwrap_err()
                    .code,
                404
            );

            // 7. Unix 管道（FIFO）等 OS 特殊文件继续以 422 拦截，不阻塞打开。
            let fifo_path = root.join("test.fifo");
            if elves_core::process::hidden_command("mkfifo")
                .arg(&fifo_path)
                .status()
                .is_ok_and(|status| status.success())
            {
                assert_eq!(open_local(&root, "test.fifo").unwrap_err().code, 422);
                assert_eq!(
                    preview::inspect_default_for_test(&root, "test.fifo", true)
                        .unwrap_err()
                        .code,
                    422
                );
            }
        }

        #[cfg(windows)]
        {
            // Windows 目录联接（重解析点 0x400）无需管理员权限，可真实覆盖重解析点目录展开、目录预览、文件预览、防环搜索与 .git 拦截。
            let link_dir = root.join("link-dir");
            let link_git = root.join("link-git-dir");
            let back_loop = external.join("shared-dir").join("back-to-root");
            let make_junction = |link: &Path, target: &Path| {
                elves_core::process::hidden_command("cmd")
                    .args([
                        "/C",
                        "mklink",
                        "/J",
                        &link.to_string_lossy(),
                        &target.to_string_lossy(),
                    ])
                    .status()
                    .is_ok_and(|status| status.success())
            };
            if make_junction(&link_dir, &external.join("shared-dir")) {
                let _ = make_junction(&back_loop, &root);
                let listing = project_directory(&root, "").unwrap();
                let entries = listing["files"].as_array().unwrap();
                let entry = entries
                    .iter()
                    .find(|item| item["name"] == "link-dir")
                    .expect("missing link-dir");
                assert_eq!(entry["kind"], "directory");

                let linked_dir_preview =
                    preview::inspect_default_for_test(&root, "link-dir", true).unwrap();
                assert_eq!(linked_dir_preview["kind"], "directory");

                let linked_child =
                    preview::inspect_default_for_test(&root, "link-dir/inner/deep.txt", true)
                        .unwrap();
                assert_eq!(linked_child["kind"], "text");
                assert_eq!(linked_child["text"], "deep text");
                assert!(open_in_file_path(&root, "link-dir/inner/deep.txt").is_ok());

                let search = project_search(&root, "deep.txt").unwrap();
                assert!(
                    search["files"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|item| item["path"] == "link-dir/inner/deep.txt")
                );
                // 引擎目录根本身为目录联接时，harness_file_target 返回逻辑根，保证目录预览二次钻取不触发 403。
                let logical_harness_root = root.join("link-dir");
                let requested = display_project_path(&logical_harness_root.join("inner"));
                let (resolved_root, resolved_rel) =
                    harness_file_target(&[logical_harness_root.clone()], &requested).unwrap();
                assert_eq!(resolved_root, logical_harness_root);
                assert_eq!(resolved_rel, "inner");
                let preview =
                    preview::inspect_default_for_test(&resolved_root, &resolved_rel, true).unwrap();
                assert_eq!(preview["root"], display_project_path(&logical_harness_root));
                let drill_target = format!(
                    "{}/{}",
                    preview["root"].as_str().unwrap(),
                    preview["files"][0]["path"].as_str().unwrap()
                );
                assert!(harness_file_target(&[logical_harness_root], &drill_target).is_ok());

                let _ = std::fs::remove_dir(&back_loop);
                let _ = std::fs::remove_dir(&link_dir);
            }
            // 浅层目录联接指向深层常规目录 docs/sub，验证搜索优先返回常规路径 docs/sub/note.txt 而非被浅层联接抢占。
            let shallow_junction = root.join("latest-sub");
            if make_junction(&shallow_junction, &root.join("docs/sub")) {
                let regular_search = project_search(&root, "docs/sub/note.txt").unwrap();
                assert!(
                    regular_search["files"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|item| item["path"] == "docs/sub/note.txt"),
                    "浅层目录联接不得抢占深层常规目录的搜索路径"
                );
                let _ = std::fs::remove_dir(&shallow_junction);
            }
            if make_junction(&link_git, &root.join(".git")) {
                let listing = project_directory(&root, "").unwrap();
                let entries = listing["files"].as_array().unwrap();
                let git_entry = entries
                    .iter()
                    .find(|item| item["name"] == "link-git-dir")
                    .expect("missing link-git-dir");
                assert_eq!(git_entry["kind"], "unsupported");
                assert_eq!(
                    open_local(&root, "link-git-dir/config").unwrap_err().code,
                    403
                );
                let _ = std::fs::remove_dir(&link_git);
            }
        }

        // 8. 统一路径策略与 SideKind 强类型原语测试：
        // 核对逻辑/物理路径分离、目录与文件分支解析基准、以及图片/SVG 扩展名的 SymlinkTarget 永不走图片魔数分支。
        let resolved_doc = ResolvedWorkspacePath::resolve(&root, "docs/readme.md").unwrap();
        assert_eq!(resolved_doc.logical_root(), root.as_path());
        assert_eq!(resolved_doc.relative(), "docs/readme.md");
        assert_eq!(
            resolved_doc.physical_path(),
            Some(std::fs::canonicalize(root.join("docs/readme.md")).unwrap().as_path())
        );
        assert_eq!(
            resolve_branch_dir(&root, "docs/readme.md", false),
            std::fs::canonicalize(root.join("docs")).unwrap()
        );
        assert_eq!(
            resolve_branch_dir(&root, "docs", true),
            std::fs::canonicalize(root.join("docs")).unwrap()
        );
        assert!(matches!(
            classify_entry(&root, &root.join("docs"), true).unwrap(),
            EntryTarget::Directory {
                canonical: Some(_),
                is_symlink: false
            }
        ));
        let symlink_png = Side::symlink_target(14, b"../assets/a.png".to_vec(), false);
        assert!(matches!(
            classify_change_sides(&Side::absent(), &symlink_png, "logo.png", "logo.png"),
            ChangeDiffClass::TextDiff
        ));
        assert_eq!(symlink_png.public(true, "logo.png")["mime"], "text/plain");
        assert!(symlink_png.public(true, "logo.png")["dataUrl"].is_null());
        let symlink_svg = Side::symlink_target(14, b"../assets/a.svg".to_vec(), false);
        assert!(matches!(
            classify_change_sides(&Side::absent(), &symlink_svg, "icon.svg", "icon.svg"),
            ChangeDiffClass::TextDiff
        ));
        assert_eq!(symlink_svg.public(true, "icon.svg")["mime"], "text/plain");

        #[cfg(target_os = "linux")]
        {
            // Linux 下字面以 " (deleted)" 结尾的未删除普通文件应经 (dev, ino) 核对放行，不误报 409。
            std::fs::write(root.join("notes (deleted)"), "literal deleted suffix").unwrap();
            let literal = project_file_content(&root, "notes (deleted)").unwrap();
            assert_eq!(literal["kind"], "text");
            assert_eq!(literal["text"], "literal deleted suffix");
        }
    }

    #[tokio::test]
    async fn workspace_conflict_diff_uses_ours_and_standard_two_sided_hunks() {
        let (_fixture, _state, repo) = fixture_repo().await;
        let path = "冲突 [1].txt";
        let stages = [
            (1, "common\nbase\n"),
            (2, "common\nours\n"),
            (3, "common\ntheirs\n"),
        ];
        fixture_conflict_index(&repo, path, &stages).await;
        std::fs::write(repo.root.join(path), b"common\nresolved\n").unwrap();
        let index = std::fs::read(repo.root.join(".git/index")).unwrap();

        // Reproduce the rejected combined format against a real multistage
        // index, then verify the API's replacement uses the stage-2 old side.
        let combined = git_unchecked(
            &repo.root,
            &["diff", "--cc", "--no-ext-diff", "--no-textconv", "--", path],
            MAX_DIFF_BYTES,
        )
        .await
        .unwrap();
        assert!(combined.success);
        assert!(String::from_utf8_lossy(&combined.bytes).contains("@@@ "));
        let detail = fixture_detail(&repo, path, "unstaged").await;
        assert_eq!(detail["kind"], "text");
        assert_eq!(detail["before"]["exists"], true);
        assert_eq!(detail["before"]["size"], stages[1].1.len());
        assert_eq!(detail["after"]["exists"], true);
        let diff = detail["diff"].as_str().unwrap();
        assert!(diff.lines().any(|line| line.starts_with("@@ -")));
        assert!(diff.lines().any(|line| line == "-ours"));
        assert!(diff.lines().any(|line| line == "+resolved"));
        assert!(!diff.contains("@@@"));
        assert!(!diff.contains("diff --cc"));
        assert!(!diff.contains("theirs"));
        assert_eq!(std::fs::read(repo.root.join(".git/index")).unwrap(), index);

        // Ours can be absent in a delete/modify conflict. Its preview must have
        // the same missing before side and addition semantics as its metadata.
        fixture_conflict_index(&repo, path, &[(1, stages[0].1), (3, stages[2].1)]).await;
        let detail = fixture_detail(&repo, path, "unstaged").await;
        assert_eq!(detail["before"]["exists"], false);
        let diff = detail["diff"].as_str().unwrap();
        assert!(diff.lines().any(|line| line.starts_with("@@ -0,0 ")));
        assert!(diff.lines().any(|line| line == "+common"));
        assert!(diff.lines().any(|line| line == "+resolved"));
        assert!(!diff.contains("@@@"));

        fixture_conflict_index(&repo, path, &stages).await;
        std::fs::remove_file(repo.root.join(path)).unwrap();
        let detail = fixture_detail(&repo, path, "unstaged").await;
        assert_eq!(detail["after"]["exists"], false);
        let diff = detail["diff"].as_str().unwrap();
        assert!(diff.lines().any(|line| line.starts_with("@@ -")));
        assert!(diff.lines().any(|line| line == "-ours"));
        assert!(!diff.contains("@@@"));
    }

    #[tokio::test]
    async fn workspace_live_reads_keep_content_versions_and_recheck_authorization() {
        let (_fixture, _state_dir, repo) = fixture_repo().await;
        let (state, headers) = fixture_web_state(&repo);
        std::fs::write(repo.root.join("live.txt"), b"first\n").unwrap();
        let query = json!({"threadId":"thread-1","live":true,"fresh":true,"allRepositories":true});
        let listing = fixture_response_json(
            changes(State(state.clone()), headers.clone(), Json(query.clone()))
                .await
                .unwrap(),
        )
        .await;
        let detail_query = json!({"threadId":"thread-1","live":true,"fresh":true,"path":"live.txt","section":"untracked","repository":""});
        let before = fixture_response_json(
            change(
                State(state.clone()),
                headers.clone(),
                Json(detail_query.clone()),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(listing["watchId"], before["watchId"]);
        std::fs::write(repo.root.join("live.txt"), b"other\n").unwrap();
        let mut conditional = detail_query.clone();
        conditional["ifRevision"] = before["revision"].clone();
        let after = fixture_response_json(
            change(State(state.clone()), headers.clone(), Json(conditional))
                .await
                .unwrap(),
        )
        .await;
        assert_ne!(before["revision"], after["revision"]);
        assert!(after["diff"].as_str().unwrap().contains("+other"));
        let mut list_query = query.clone();
        list_query["ifRevision"] = listing["revision"].clone();
        let same = fixture_response_json(
            changes(State(state.clone()), headers.clone(), Json(list_query))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(same["notModified"], true, "正文改变不伪造列表改变");
        assert!(same["watchId"].is_string(), "小响应仍续租同一目录监听");
        assert!(
            git_unchecked(&repo.root, &["add", "live.txt"], 16 * 1024)
                .await
                .unwrap()
                .success
        );
        assert_eq!(
            change(
                State(state.clone()),
                headers.clone(),
                Json(detail_query.clone())
            )
            .await
            .unwrap_err()
            .code,
            409
        );
        let moved = fixture_response_json(
            changes(State(state.clone()), headers.clone(), Json(query))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(moved["files"][0]["section"], "staged");
        state.controller.auth.lock().await.devices.clear();
        assert_eq!(
            change(State(state), headers, Json(detail_query))
                .await
                .unwrap_err()
                .code,
            401
        );
    }

    #[tokio::test]
    async fn workspace_live_native_notifications_invalidate_shared_reads() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        let (_fixture, _state_dir, repo) = fixture_repo().await;
        let controller = &repo.authorization.controller;
        let registry = &controller.workspace_changes;
        let mut events = controller.events.subscribe();
        let file = repo.root.join("live.txt");
        std::fs::write(&file, b"first\n").unwrap();
        let calls = AtomicUsize::new(0);
        let read = || {
            registry.read(repo.root.clone(), "probe".into(), false, Arc::downgrade(controller), || async {
            calls.fetch_add(1, Ordering::Relaxed);
            Ok(json!({"ok":true,"root":repo.root,"text":std::fs::read_to_string(&file).unwrap()}))
        })
        };
        let first = read().await.unwrap();
        tokio::time::timeout(Duration::from_secs(4), async {
            while read().await.unwrap()["watchIntervalMs"] != 15000 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        std::fs::write(&file, b"other\n").unwrap();
        let after = tokio::time::timeout(Duration::from_secs(4), async {
            loop {
                let value = read().await.unwrap();
                if value["text"] == "other\n" {
                    break value;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(after["watchId"], first["watchId"]);
        assert_ne!(after["watchVersion"], first["watchVersion"]);
        let notification = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let event = events.recv().await.unwrap();
                if event["method"] == "workspace/changed" {
                    break event;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(notification["params"]["watchId"], first["watchId"]);
        assert_eq!(
            notification["params"].as_object().unwrap().len(),
            1,
            "通知不泄漏文件或工作目录"
        );
    }

    #[tokio::test]
    async fn workspace_live_concurrent_reads_share_work_and_errors_are_not_cached() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let fixture = fixture_dir();
        let registry = live::Registry::default();
        let calls = AtomicUsize::new(0);
        let read = || {
            registry.read(
                fixture.path().into(),
                "same".into(),
                false,
                Default::default(),
                || async {
                    calls.fetch_add(1, Ordering::Relaxed);
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    Ok(json!({"ok":true,"root":fixture.path(),"files":[]}))
                },
            )
        };
        let (a, b) = tokio::join!(read(), read());
        assert_eq!(a.unwrap()["watchId"], b.unwrap()["watchId"]);
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        assert!(
            registry
                .read(
                    fixture.path().into(),
                    "same".into(),
                    true,
                    Default::default(),
                    || async { Err(ApiError::new(503, "临时读取失败")) }
                )
                .await
                .is_err()
        );
        read().await.unwrap();
        assert_eq!(
            calls.load(Ordering::Relaxed),
            2,
            "主动核对失败后不复用旧成功缓存"
        );
        for _ in 0..2 {
            assert!(
                registry
                    .read(
                        fixture.path().into(),
                        "error".into(),
                        false,
                        Default::default(),
                        || async {
                            calls.fetch_add(1, Ordering::Relaxed);
                            Err(ApiError::new(403, "已撤销"))
                        }
                    )
                    .await
                    .is_err()
            );
        }
        assert_eq!(calls.load(Ordering::Relaxed), 4);
    }

    #[tokio::test]
    async fn workspace_revisions_track_visible_lists_and_same_length_content() {
        let (_fixture, _state, repo) = fixture_repo().await;
        std::fs::write(repo.root.join("notes.txt"), b"first\n").unwrap();
        image::RgbaImage::from_pixel(1, 1, image::Rgba([0u8, 0, 255, 255]))
            .save(repo.root.join("picture.png"))
            .unwrap();
        let list = revision_payload(repo.listing().await.unwrap(), None).unwrap();
        assert_eq!(
            list,
            revision_payload(repo.listing().await.unwrap(), None).unwrap()
        );
        let text =
            revision_payload(fixture_detail(&repo, "notes.txt", "untracked").await, None).unwrap();
        let image = revision_payload(
            fixture_detail(&repo, "picture.png", "untracked").await,
            None,
        )
        .unwrap();
        assert_eq!(text["root"], list["root"]);
        assert_eq!(
            image,
            revision_payload(
                fixture_detail(&repo, "picture.png", "untracked").await,
                None
            )
            .unwrap()
        );
        let original_size = std::fs::metadata(repo.root.join("notes.txt"))
            .unwrap()
            .len();
        std::fs::write(repo.root.join("notes.txt"), b"other\n").unwrap();
        assert_eq!(
            std::fs::metadata(repo.root.join("notes.txt"))
                .unwrap()
                .len(),
            original_size
        );
        let changed_text = revision_payload(
            fixture_detail(&repo, "notes.txt", "untracked").await,
            text["revision"].as_str(),
        )
        .unwrap();
        assert_ne!(changed_text["revision"], text["revision"]);
        assert!(changed_text["diff"].as_str().unwrap().contains("+other"));
        assert_eq!(
            list,
            revision_payload(repo.listing().await.unwrap(), None).unwrap()
        );

        image::RgbaImage::from_pixel(1, 1, image::Rgba([0u8, 255, 0, 255]))
            .save(repo.root.join("picture.png"))
            .unwrap();
        let changed_image = revision_payload(
            fixture_detail(&repo, "picture.png", "untracked").await,
            image["revision"].as_str(),
        )
        .unwrap();
        assert_ne!(changed_image["after"]["dataUrl"], image["after"]["dataUrl"]);
        assert_ne!(changed_image["revision"], image["revision"]);
        assert_eq!(
            list,
            revision_payload(repo.listing().await.unwrap(), None).unwrap()
        );
        std::fs::write(repo.root.join("new.txt"), b"new\n").unwrap();
        let changed_list =
            revision_payload(repo.listing().await.unwrap(), list["revision"].as_str()).unwrap();
        assert_ne!(changed_list["revision"], list["revision"]);
        assert!(changed_list["files"].is_array());
    }

    #[tokio::test]
    async fn workspace_conditional_handlers_still_validate_resource_and_authorization() {
        let (fixture, _state_dir, repo) = fixture_repo().await;
        let (state, headers) = fixture_web_state(&repo);
        std::fs::write(repo.root.join("notes.txt"), b"first\n").unwrap();
        let identity = json!({"threadId":"workspace-test-thread"});
        let list = fixture_response_json(
            changes(
                State(state.clone()),
                headers.clone(),
                Json(identity.clone()),
            )
            .await
            .unwrap(),
        )
        .await;
        let mut conditional_list = identity.clone();
        conditional_list["ifRevision"] = list["revision"].clone();
        let unchanged = fixture_response_json(
            changes(
                State(state.clone()),
                headers.clone(),
                Json(conditional_list.clone()),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(
            unchanged,
            json!({
                "ok": true,
                "notModified": true,
                "revision": list["revision"],
                "root": list["root"],
            })
        );
        let detail_request = json!({
            "threadId":"workspace-test-thread",
            "path":"notes.txt",
            "section":"untracked",
        });
        let detail = fixture_response_json(
            change(
                State(state.clone()),
                headers.clone(),
                Json(detail_request.clone()),
            )
            .await
            .unwrap(),
        )
        .await;
        let mut conditional_detail = detail_request.clone();
        conditional_detail["ifRevision"] = detail["revision"].clone();
        let unchanged = fixture_response_json(
            change(
                State(state.clone()),
                headers.clone(),
                Json(conditional_detail.clone()),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(unchanged.as_object().unwrap().len(), 4);
        assert_eq!(unchanged["notModified"], true);
        assert_eq!(unchanged["root"], list["root"]);
        for field in ["files", "diff", "before", "after"] {
            assert!(unchanged.get(field).is_none());
        }
        for invalid in [Value::Null, json!("A".repeat(64)), json!(7)] {
            let mut request = conditional_list.clone();
            request["ifRevision"] = invalid.clone();
            assert_eq!(
                changes(State(state.clone()), headers.clone(), Json(request))
                    .await
                    .unwrap_err()
                    .code,
                400
            );
            let mut request = conditional_detail.clone();
            request["ifRevision"] = invalid;
            assert_eq!(
                change(State(state.clone()), headers.clone(), Json(request))
                    .await
                    .unwrap_err()
                    .code,
                400
            );
        }
        let mut injected = conditional_detail.clone();
        injected["cwd"] = json!(repo.root);
        assert_eq!(
            change(State(state.clone()), headers.clone(), Json(injected))
                .await
                .unwrap_err()
                .code,
            400
        );
        std::fs::remove_file(repo.root.join("notes.txt")).unwrap();
        assert_eq!(
            change(
                State(state.clone()),
                headers.clone(),
                Json(conditional_detail.clone())
            )
            .await
            .unwrap_err()
            .code,
            409
        );
        fixture.close().unwrap();
        assert_eq!(
            changes(
                State(state.clone()),
                headers.clone(),
                Json(conditional_list.clone())
            )
            .await
            .unwrap_err()
            .code,
            404
        );
        state.controller.auth.lock().await.devices.clear();
        assert_eq!(
            changes(
                State(state.clone()),
                headers.clone(),
                Json(conditional_list)
            )
            .await
            .unwrap_err()
            .code,
            401
        );
        assert_eq!(
            change(State(state), headers, Json(conditional_detail))
                .await
                .unwrap_err()
                .code,
            401
        );
    }

    #[test]
    fn parse_safe_directory_config_respects_order_reset_and_validation() {
        let entries = parse_safe_directory_config(
            b"C:/system repo\0",
            b"E:/code/\xe4\xb8\xad\xe6\x96\x87 repo\0*\0",
        )
        .unwrap();
        assert_eq!(
            entries,
            vec![
                "safe.directory=C:/system repo",
                "safe.directory=E:/code/中文 repo",
                "safe.directory=*",
            ]
        );

        // 全局空值条目必须遵循 Git 原生重置语义，清空此前系统与全局已累积的条目。
        let reset = parse_safe_directory_config(
            b"C:/system-a\0C:/system-b\0",
            b"D:/before-reset\0\0E:/after-reset\0",
        )
        .unwrap();
        assert_eq!(reset, vec!["safe.directory=E:/after-reset"]);

        let cleared = parse_safe_directory_config(b"C:/system-a\0", b"\0").unwrap();
        assert!(cleared.is_empty());

        // 拒绝控制字符和非 UTF-8 内容。
        assert!(parse_safe_directory_config(b"", b"E:/bad\npath\0").is_err());
        assert!(parse_safe_directory_config(b"", b"E:/bad\tpath\0").is_err());
        assert!(parse_safe_directory_config(b"\xff\0", b"").is_err());

        // 恰好达到上限允许，超出上限拒绝。
        let at_limit = (0..MAX_SAFE_DIRECTORIES)
            .map(|idx| format!("E:/repo-{idx}\0"))
            .collect::<String>();
        assert_eq!(
            parse_safe_directory_config(b"", at_limit.as_bytes())
                .unwrap()
                .len(),
            MAX_SAFE_DIRECTORIES
        );
        let over_limit = (0..=MAX_SAFE_DIRECTORIES)
            .map(|idx| format!("E:/repo-{idx}\0"))
            .collect::<String>();
        assert!(parse_safe_directory_config(b"", over_limit.as_bytes()).is_err());
    }

    #[test]
    fn dubious_ownership_detection_distinguishes_ownership_from_non_git() {
        let dubious = GitOutput {
            bytes: Vec::new(),
            stderr: b"fatal: detected dubious ownership in repository at 'E:/code/repo'\n".to_vec(),
            success: false,
            exit_code: Some(128),
            truncated: false,
        };
        assert!(is_dubious_ownership_error(&dubious));

        let mixed_case = GitOutput {
            bytes: Vec::new(),
            stderr: b"fatal: Detected Dubious Ownership in repository".to_vec(),
            success: false,
            exit_code: Some(128),
            truncated: false,
        };
        assert!(is_dubious_ownership_error(&mixed_case));

        let non_git = GitOutput {
            bytes: Vec::new(),
            stderr: b"fatal: not a git repository (or any of the parent directories): .git\n"
                .to_vec(),
            success: false,
            exit_code: Some(128),
            truncated: false,
        };
        assert!(!is_dubious_ownership_error(&non_git));

        let success = GitOutput {
            bytes: b"main\n".to_vec(),
            stderr: b"dubious ownership".to_vec(),
            success: true,
            exit_code: Some(0),
            truncated: false,
        };
        assert!(!is_dubious_ownership_error(&success));

        let other_code = GitOutput {
            bytes: Vec::new(),
            stderr: b"fatal: detected dubious ownership".to_vec(),
            success: false,
            exit_code: Some(1),
            truncated: false,
        };
        assert!(!is_dubious_ownership_error(&other_code));
    }

    #[tokio::test]
    async fn workspace_safe_directory_whitelist_and_filter_isolation_in_isolated_home() {
        let fixture = fixture_dir();
        let mut child = crate::process::hidden_tokio_command(std::env::current_exe().unwrap());
        child
            .args([
                "--exact",
                "workspace::tests::workspace_safe_directory_fixture_child",
                "--ignored",
                "--nocapture",
            ])
            .env("ELVES_WORKSPACE_SAFE_DIR_TEST_ROOT", fixture.path())
            .env("HOME", fixture.path().join("home"))
            .env("USERPROFILE", fixture.path().join("home"))
            .env("XDG_CONFIG_HOME", fixture.path().join("xdg"))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let output = tokio::time::timeout(Duration::from_secs(60), child.output())
            .await
            .unwrap()
            .unwrap();
        assert!(
            output.status.success(),
            "safe.directory 隔离测试失败：\n{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[tokio::test]
    #[ignore = "仅由隔离 HOME 的父测试调用，不改宿主 Git 配置"]
    async fn workspace_safe_directory_fixture_child() {
        let Ok(fixture) = std::env::var("ELVES_WORKSPACE_SAFE_DIR_TEST_ROOT") else {
            return;
        };
        let fixture = PathBuf::from(fixture);
        let home = fixture.join("home");
        let xdg_git = fixture.join("xdg/git");
        let repo_dir = fixture.join("repo");
        for directory in [&home, &xdg_git, &repo_dir] {
            std::fs::create_dir_all(directory).unwrap();
        }

        // 1. 仅配置全局与 include 中的 safe.directory，且先写一条空值重置屏蔽系统配置干扰。
        std::fs::write(
            home.join("included-safe.gitconfig"),
            "[safe]\n\tdirectory = E:/trusted/from-include\n",
        )
        .unwrap();
        std::fs::write(
            home.join(".gitconfig"),
            "[safe]\n\tdirectory =\n\tdirectory = E:/trusted/first repo\n[include]\n\tpath = included-safe.gitconfig\n",
        )
        .unwrap();
        let initial = git_safe_directory_config().await.unwrap();
        assert_eq!(
            initial,
            vec![
                "safe.directory=E:/trusted/first repo",
                "safe.directory=E:/trusted/from-include",
            ]
        );

        // 2. 更新 .gitconfig 后，缓存键文件指纹立刻触发刷新，无需等待 5 秒 TTL。
        std::fs::write(
            home.join(".gitconfig"),
            "[safe]\n\tdirectory =\n\tdirectory = E:/trusted/updated-after-change\n",
        )
        .unwrap();
        let refreshed = git_safe_directory_config().await.unwrap();
        assert_eq!(
            refreshed,
            vec!["safe.directory=E:/trusted/updated-after-change"]
        );

        // 3. 空值重置必须清空此前所有条目，且目标仓库本地 .git/config 中的 safe.directory 绝不能被采纳。
        std::fs::write(home.join(".gitconfig"), "[safe]\n\tdirectory =\n").unwrap();
        assert!(git_safe_directory_config().await.unwrap().is_empty());

        assert!(
            git_unchecked(&repo_dir, &["init", "--quiet"], 16 * 1024)
                .await
                .unwrap()
                .success
        );
        assert!(
            git_unchecked(
                &repo_dir,
                &["config", "--local", "safe.directory", "*"],
                16 * 1024
            )
            .await
            .unwrap()
            .success
        );
        assert!(
            git_safe_directory_config().await.unwrap().is_empty(),
            "目标仓库 .git/config 中的 safe.directory 绝不能进入全局白名单"
        );

        // 4. 全局启用 safe.directory=* 后，仓库本地恶意 filter.* 仍须被 git_configured 清除不执行。
        std::fs::write(
            home.join(".gitconfig"),
            "[safe]\n\tdirectory =\n\tdirectory = *\n",
        )
        .unwrap();
        assert_eq!(
            git_safe_directory_config().await.unwrap(),
            vec!["safe.directory=*"]
        );
        assert!(
            git_unchecked(
                &repo_dir,
                &[
                    "config",
                    "--local",
                    "filter.guard-local.clean",
                    "workspace-local-filter-that-must-not-execute",
                ],
                16 * 1024,
            )
            .await
            .unwrap()
            .success
        );
        assert!(
            git_unchecked(
                &repo_dir,
                &["config", "--local", "filter.guard-local.required", "true"],
                16 * 1024,
            )
            .await
            .unwrap()
            .success
        );
        std::fs::write(repo_dir.join(".gitattributes"), "* filter=guard-local\n").unwrap();
        std::fs::write(repo_dir.join("tracked.txt"), "before\n").unwrap();
        assert!(
            git_unchecked(
                &repo_dir,
                &[
                    "-c",
                    "filter.guard-local.clean=",
                    "-c",
                    "filter.guard-local.required=false",
                    "add",
                    "--",
                    "tracked.txt",
                ],
                16 * 1024,
            )
            .await
            .unwrap()
            .success
        );
        std::fs::write(repo_dir.join("tracked.txt"), "after\n").unwrap();
        let diff = git_unchecked(
            &repo_dir,
            &[
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--",
                "tracked.txt",
            ],
            16 * 1024,
        )
        .await
        .unwrap();
        assert!(
            diff.success,
            "带 safe.directory=* 读取 diff 时仍应清除本地 filter，stderr={}",
            String::from_utf8_lossy(&diff.stderr)
        );
        assert!(String::from_utf8_lossy(&diff.bytes).contains("+after"));
    }

    #[tokio::test]
    #[ignore = "实机联调：需通过 ELVES_LIVE_SAFE_DIR_REPO 指定异 SID 仓库路径"]
    async fn workspace_live_dubious_ownership_repo_behavior() {
        let Ok(repo_path) = std::env::var("ELVES_LIVE_SAFE_DIR_REPO") else {
            return;
        };
        let target = PathBuf::from(&repo_path);
        assert!(target.is_dir(), "目标仓库不存在: {repo_path}");
        let (_fixture, _state, helper_repo) = fixture_repo().await;
        let auth = helper_repo.authorization.clone();

        if std::env::var("ELVES_LIVE_EXPECT_BLOCKED").ok().as_deref() == Some("1") {
            let meta = branch_metadata(&target, &auth).await;
            assert_eq!(
                meta,
                json!({"branch": null, "detachedHead": null, "unavailable": true}),
                "未信任的 dubious ownership 仓库不应伪装为无 Git 分支: {meta}"
            );
            let err = Repository::discover(target, auth).await.err().unwrap();
            assert_eq!(err.code, 403, "unexpected err: {}", err.message);
            assert!(
                err.message.contains("safe.directory"),
                "错误提示应引导配置 safe.directory: {}",
                err.message
            );
        } else {
            let meta = branch_metadata(&target, &auth).await;
            assert!(
                meta.get("unavailable").is_none(),
                "已信任仓库不应返回 unavailable: {meta}"
            );
            let branch = meta["branch"].as_str().unwrap_or("");
            assert!(!branch.is_empty(), "应读取到真实分支名: {meta}");
            let discovered = Repository::discover(target, auth).await.unwrap();
            assert!(!discovered.root.as_os_str().is_empty());
            if let Ok(expected_branch) = std::env::var("ELVES_LIVE_EXPECT_BRANCH") {
                assert_eq!(branch, expected_branch);
            }
        }
    }

    #[test]
    fn ui005_probe_disk_capabilities_distinguishes_formats_sizes_and_content() {
        let dir = fixture_dir();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        // 最小合法 1×1 PNG
        let valid_png: &[u8] = &[
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A,
            0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D', b'R',
            0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
            0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xDE,
            0x00, 0x00, 0x00, 0x0C, b'I', b'D', b'A', b'T',
            0x08, 0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00,
            0x18, 0xDD, 0x8D, 0xB4,
            0x00, 0x00, 0x00, 0x00, b'I', b'E', b'N', b'D', 0xAE, 0x42, 0x60, 0x82,
        ];
        let valid_zip = office_fixture(&[("hello.txt", "world")]);
        let valid_xlsx = office_fixture(&[
            ("_rels/.rels", "<Relationships/>"),
            ("[Content_Types].xml", "<Types/>"),
            ("xl/workbook.xml", "<workbook/>"),
        ]);
        let fake_xlsx = office_fixture(&[("[Content_Types].xml", "<Types/>")]);
        // 合法 5000×4000（2000 万像素 > 16MP 解码预算，但文件头与 IHDR CRC 有效且体积很小）的 PNG
        let mut highres_png = valid_png.to_vec();
        highres_png[16..20].copy_from_slice(&5000u32.to_be_bytes());
        highres_png[20..24].copy_from_slice(&4000u32.to_be_bytes());
        let mut crc = flate2::Crc::new();
        crc.update(&highres_png[12..29]);
        highres_png[29..33].copy_from_slice(&crc.sum().to_be_bytes());
        // 合法 ZIP 封装但单成员解压超过 16 MiB 办公预算的 .docx
        let huge_docx = office_fixture(&[("word/document.xml", &"x".repeat(16 * 1024 * 1024 + 1))]);

        // 合法 >256 KiB 且带 EXIF 标志的 Extended WebP (VP8X，图像数据后才是 EXIF，截断前 256 KiB 仍可从前 30 字节读出宽高)
        let mut ext_webp = vec![0u8; 300 * 1024];
        let riff_len = (ext_webp.len() - 8) as u32;
        ext_webp[0..4].copy_from_slice(b"RIFF");
        ext_webp[4..8].copy_from_slice(&riff_len.to_le_bytes());
        ext_webp[8..12].copy_from_slice(b"WEBP");
        ext_webp[12..16].copy_from_slice(b"VP8X");
        ext_webp[16..20].copy_from_slice(&10u32.to_le_bytes());
        ext_webp[20] = 0x08; // EXIF flag
        // 800x600 -> width-1=799 (0x031f), height-1=599 (0x0257)
        ext_webp[24..27].copy_from_slice(&[0x1f, 0x03, 0x00]);
        ext_webp[27..30].copy_from_slice(&[0x57, 0x02, 0x00]);
        // >4 MiB 含 ANSI ESC 的大日志
        let mut big_ansi_log = b"\x1b[32mINFO\x1b[0m start\n".to_vec();
        big_ansi_log.resize(MAX_TEXT_BYTES + 256, b'a');
        // <=4 MiB 有效 UTF-16LE BOM HTML 与 TXT
        let mut utf16_html = vec![0xff, 0xfe];
        for unit in "<!doctype html><p>hi</p>".encode_utf16() {
            utf16_html.extend_from_slice(&unit.to_le_bytes());
        }
        // 含 NUL 字节的伪 CSV 与伪 SVG
        let nul_csv = b"a,b\n1,\x002\n";
        let nul_svg = b"<svg xmlns=\"http://www.w3.org/2000/svg\">\x00</svg>";

        std::fs::write(root.join("app.ts"), "export const x = 1;\n").unwrap();
        std::fs::write(root.join("build.log"), "\x1b[32mINFO\x1b[0m build ok\n").unwrap();
        std::fs::write(root.join("big_ansi.log"), &big_ansi_log).unwrap();
        std::fs::write(root.join("index.html"), "<!doctype html><h1>ok</h1>").unwrap();
        std::fs::write(root.join("utf16.html"), &utf16_html).unwrap();
        std::fs::write(root.join("ok.png"), valid_png).unwrap();
        std::fs::write(root.join("bad.png"), b"not a real png").unwrap();
        std::fs::write(root.join("camera.png"), &highres_png).unwrap();
        std::fs::write(root.join("photo_exif.webp"), &ext_webp).unwrap();
        // 畸形 WebP：VP8L chunk_size=0 与 VP8L version_number!=0 均须被拒绝
        let mut bad_vp8l_size = vec![0u8; 40];
        bad_vp8l_size[0..4].copy_from_slice(b"RIFF");
        bad_vp8l_size[4..8].copy_from_slice(&32u32.to_le_bytes());
        bad_vp8l_size[8..12].copy_from_slice(b"WEBP");
        bad_vp8l_size[12..16].copy_from_slice(b"VP8L");
        bad_vp8l_size[20] = 0x2f;
        let mut bad_vp8l_ver = bad_vp8l_size.clone();
        bad_vp8l_ver[16..20].copy_from_slice(&12u32.to_le_bytes());
        bad_vp8l_ver[21..25].copy_from_slice(&(1u32 << 29).to_le_bytes());
        std::fs::write(root.join("bad_vp8l_size.webp"), &bad_vp8l_size).unwrap();
        std::fs::write(root.join("bad_vp8l_ver.webp"), &bad_vp8l_ver).unwrap();
        std::fs::write(root.join("nul.csv"), nul_csv).unwrap();
        std::fs::write(root.join("nul.svg"), nul_svg).unwrap();
        std::fs::write(root.join("png_as_txt.txt"), valid_png).unwrap();
        std::fs::write(root.join("png_as_svg.svg"), valid_png).unwrap();
        std::fs::write(root.join("png_as_mp4.mp4"), valid_png).unwrap();
        let mut big_png = valid_png.to_vec();
        big_png.resize(MAX_IMAGE_BYTES + 32, 0);
        std::fs::write(root.join("big.png"), &big_png).unwrap();
        std::fs::write(
            root.join("safe.svg"),
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>"#,
        )
        .unwrap();
        std::fs::write(
            root.join("xss.svg"),
            r#"<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>"#,
        )
        .unwrap();
        std::fs::write(root.join("spec.pdf"), b"%PDF-1.7\n1 0 obj\n<<>>\nendobj\n").unwrap();
        std::fs::write(root.join("bad.pdf"), b"not a pdf").unwrap();
        std::fs::write(root.join("report.xlsx"), &valid_xlsx).unwrap();
        std::fs::write(root.join("fake.xlsx"), &fake_xlsx).unwrap();
        std::fs::write(root.join("huge.docx"), &huge_docx).unwrap();
        std::fs::write(root.join("bundle.zip"), &valid_zip).unwrap();
        std::fs::write(root.join("bad.zip"), b"broken zip").unwrap();
        std::fs::write(root.join("demo.mp4"), b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00").unwrap();
        std::fs::write(root.join("utf8.csv"), "a,b\n1,2\n").unwrap();
        let mut gbk_csv = vec![b'a'; 4100];
        gbk_csv.extend_from_slice(&[0xD6, 0xD0, 0xCE, 0xC4]); // 4 KiB 之后出现非法 UTF-8 (GBK)
        std::fs::write(root.join("gbk.csv"), &gbk_csv).unwrap();
        std::fs::write(root.join("bad_utf16.csv"), &[0xff, 0xfe, b'a', 0x00, b'b']).unwrap(); // 奇数长度 UTF-16
        std::fs::write(root.join("old.doc"), b"\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1").unwrap();
        std::fs::write(root.join("archive.7z"), b"7z\xBC\xAF\x27\x1C\x00\x04").unwrap();
        std::fs::write(root.join("setup.exe"), b"MZ\x90\x00\x03\x00\x00\x00").unwrap();
        std::fs::write(root.join("Makefile"), "all:\n\techo hi\n").unwrap();
        std::fs::write(root.join("rawbin"), b"\x00\x01\x02\x03\x04\x00").unwrap();

        let probe = |name: &str| probe_disk_capabilities_json(&root, name).unwrap();

        let ts = probe("app.ts");
        assert_eq!(ts["exists"], true);
        assert_eq!(ts["canPreview"], true);
        assert_eq!(ts["canOpenBrowserDesktop"], false);
        assert_eq!(ts["canOpenBrowserAndroid"], false);
        assert_eq!(ts["openInCategory"], "text");

        let ansi_log = probe("build.log");
        assert_eq!(ansi_log["canPreview"], true, "含 ANSI ESC 的 .log 应可预览");
        assert_eq!(ansi_log["openInCategory"], "text", "含 ANSI ESC 的 .log 应归为文本类");

        let big_log = probe("big_ansi.log");
        assert_eq!(big_log["canPreview"], true, "> 4 MiB 含 ANSI ESC 的 .log 应与小日志一致可预览");
        assert_eq!(big_log["openInCategory"], "text", "> 4 MiB 含 ANSI ESC 的 .log 应归为文本类");

        let html = probe("index.html");
        assert_eq!(html["canPreview"], true);
        assert_eq!(html["canOpenBrowserDesktop"], true);
        assert_eq!(html["canOpenBrowserAndroid"], true);
        assert_eq!(html["openInCategory"], "text");

        let u16_html = probe("utf16.html");
        assert_eq!(u16_html["canPreview"], false, "<= 4 MiB UTF-16 HTML 暂不在线源码预览，与 file_content_from_side 一致");
        assert_eq!(u16_html["canOpenBrowserDesktop"], true, "UTF-16 BOM HTML 允许浏览器打开");
        assert_eq!(u16_html["openInCategory"], "text", "UTF-16 BOM HTML 归为文本编辑器类");

        let ext_webp_caps = probe("photo_exif.webp");
        assert_eq!(ext_webp_caps["canPreview"], true, "> 256 KiB 含 EXIF 的 Extended WebP 应可预览");
        assert_eq!(ext_webp_caps["canOpenBrowserDesktop"], true);
        assert_eq!(ext_webp_caps["canOpenBrowserAndroid"], true);
        assert_eq!(probe("bad_vp8l_size.webp")["canPreview"], false, "chunk_size=0 的畸形 VP8L 须拒判");
        assert_eq!(probe("bad_vp8l_ver.webp")["canPreview"], false, "version_number!=0 的畸形 VP8L 须拒判");

        assert_eq!(probe("nul.csv")["canPreview"], false, "含 NUL 的 CSV 不可预览");
        assert_eq!(probe("nul.csv")["openInCategory"], "nonText", "含 NUL 的 CSV 不归为文本类");
        assert_eq!(probe("nul.svg")["canPreview"], false, "含 NUL 的 SVG 不可预览");
        assert_eq!(probe("nul.svg")["canOpenBrowserDesktop"], false);

        let ok_png = probe("ok.png");
        assert_eq!(ok_png["canPreview"], true);
        assert_eq!(ok_png["canOpenBrowserDesktop"], true);
        assert_eq!(ok_png["canOpenBrowserAndroid"], true);
        assert_eq!(ok_png["openInCategory"], "nonText");

        let bad_png = probe("bad.png");
        assert_eq!(bad_png["canPreview"], false);
        assert_eq!(bad_png["canOpenBrowserDesktop"], false);
        assert_eq!(bad_png["canOpenBrowserAndroid"], false);

        let camera_png = probe("camera.png");
        assert_eq!(camera_png["canPreview"], false, "超 16MP 图片内置解码受限");
        assert_eq!(camera_png["canOpenBrowserDesktop"], true, "超 16MP 真图仍允许桌面浏览器打开");
        assert_eq!(camera_png["canOpenBrowserAndroid"], true, "超 16MP 但 <= 4 MiB 真图仍允许 Android 浏览器打开");

        let png_txt = probe("png_as_txt.txt");
        assert_eq!(png_txt["canPreview"], true);
        assert_eq!(png_txt["canOpenBrowserDesktop"], false, "非图片后缀桌面 file:// 不误开放浏览器打开");
        assert_eq!(png_txt["canOpenBrowserAndroid"], true, "Android 按签名下发 image/png");

        let png_svg = probe("png_as_svg.svg");
        assert_eq!(png_svg["canPreview"], true, "PNG 内容 + .svg 后缀与 inspect() 顺序对齐");

        let png_mp4 = probe("png_as_mp4.mp4");
        assert_eq!(png_mp4["canPreview"], false, "媒体扩展名优先于位图签名，与 inspect() 顺序对齐");
        assert_eq!(png_mp4["canOpenBrowserDesktop"], false);

        let over_png = probe("big.png");
        assert_eq!(over_png["canPreview"], true);
        assert_eq!(over_png["canOpenBrowserDesktop"], true);
        assert_eq!(over_png["canOpenBrowserAndroid"], false, "Android 超过 4 MiB 隐藏浏览器打开");

        let safe_svg = probe("safe.svg");
        assert_eq!(safe_svg["canPreview"], true);
        assert_eq!(safe_svg["canOpenBrowserDesktop"], true);
        assert_eq!(safe_svg["canOpenBrowserAndroid"], true);
        assert_eq!(safe_svg["openInCategory"], "text");

        let xss_svg = probe("xss.svg");
        assert_eq!(xss_svg["canPreview"], false);
        assert_eq!(xss_svg["canOpenBrowserDesktop"], false);
        assert_eq!(xss_svg["canOpenBrowserAndroid"], false);
        assert_eq!(xss_svg["openInCategory"], "text");

        let pdf = probe("spec.pdf");
        assert_eq!(pdf["canPreview"], true);
        assert_eq!(pdf["canOpenBrowserDesktop"], true);
        assert_eq!(pdf["canOpenBrowserAndroid"], false, "Android WebView 不支持内联 PDF");
        assert_eq!(pdf["openInCategory"], "nonText");

        let bad_pdf = probe("bad.pdf");
        assert_eq!(bad_pdf["canPreview"], false);
        assert_eq!(bad_pdf["canOpenBrowserDesktop"], false);

        let xlsx = probe("report.xlsx");
        assert_eq!(xlsx["canPreview"], true);
        assert_eq!(xlsx["canOpenBrowserDesktop"], false);
        assert_eq!(xlsx["openInCategory"], "nonText");

        let fake_xlsx_caps = probe("fake.xlsx");
        assert_eq!(fake_xlsx_caps["canPreview"], false, "缺少 _rels/.rels 的伪装 xlsx 应隐藏预览");
        assert_eq!(probe("huge.docx")["canPreview"], false, "单成员解压超 16 MiB 的 docx 应隐藏预览");

        let utf8_csv = probe("utf8.csv");
        assert_eq!(utf8_csv["canPreview"], true);
        assert_eq!(utf8_csv["openInCategory"], "text");
        assert_eq!(probe("gbk.csv")["canPreview"], false, "4 KiB 后出现非 UTF-8 的 GBK CSV 应隐藏预览");
        assert_eq!(probe("bad_utf16.csv")["canPreview"], false, "奇数长度坏 UTF-16 CSV 应隐藏预览");

        let zip = probe("bundle.zip");
        assert_eq!(zip["canPreview"], true);
        assert_eq!(zip["canOpenBrowserDesktop"], false);
        assert_eq!(zip["openInCategory"], "nonText");

        let bad_zip = probe("bad.zip");
        assert_eq!(bad_zip["canPreview"], false);

        let mp4 = probe("demo.mp4");
        assert_eq!(mp4["canPreview"], true);
        assert_eq!(mp4["canOpenBrowserDesktop"], false);
        assert_eq!(mp4["openInCategory"], "nonText");

        for unsupported in ["old.doc", "archive.7z", "setup.exe", "rawbin"] {
            let caps = probe(unsupported);
            assert_eq!(caps["exists"], true, "{unsupported}");
            assert_eq!(caps["canPreview"], false, "{unsupported}");
            assert_eq!(caps["canOpenBrowserDesktop"], false, "{unsupported}");
            assert_eq!(caps["canOpenBrowserAndroid"], false, "{unsupported}");
            assert_eq!(caps["canReveal"], true, "{unsupported}");
            assert_eq!(caps["canOpenIn"], true, "{unsupported}");
            assert_eq!(caps["openInCategory"], "nonText", "{unsupported}");
        }

        let makefile = probe("Makefile");
        assert_eq!(makefile["canPreview"], true);
        assert_eq!(makefile["canOpenBrowserDesktop"], false);
        assert_eq!(makefile["openInCategory"], "text");

        let missing = probe("does-not-exist.html");
        assert_eq!(missing["exists"], false);
        assert_eq!(missing["canPreview"], false);
        assert_eq!(missing["canReveal"], false);
        assert_eq!(missing["canOpenIn"], false);
        assert_eq!(missing["openInCategory"], "none");
    }

    #[tokio::test]
    async fn ui005_change_can_preview_separates_git_diff_from_disk_presence() {
        let (_fixture, _state, repo) = fixture_repo().await;
        let root = &repo.root;
        let valid_png: &[u8] = &[
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A,
            0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D', b'R',
            0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
            0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xDE,
            0x00, 0x00, 0x00, 0x0C, b'I', b'D', b'A', b'T',
            0x08, 0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00,
            0x18, 0xDD, 0x8D, 0xB4,
            0x00, 0x00, 0x00, 0x00, b'I', b'E', b'N', b'D', 0xAE, 0x42, 0x60, 0x82,
        ];
        let valid_xlsx = office_fixture(&[
            ("_rels/.rels", "<Relationships/>"),
            ("[Content_Types].xml", "<Types/>"),
        ]);

        std::fs::write(root.join("code.ts"), "const a = 1;\n").unwrap();
        std::fs::write(root.join("logo.png"), valid_png).unwrap();
        std::fs::write(
            root.join("icon.svg"),
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>"#,
        )
        .unwrap();
        std::fs::write(root.join("removed.ts"), "old text\n").unwrap();
        std::fs::write(root.join("removed.bin"), b"\x00\x01\x02\x03").unwrap();
        assert!(
            git_unchecked(root, &["add", "."], 16 * 1024)
                .await
                .unwrap()
                .success
        );
        assert!(
            git_unchecked(
                root,
                &[
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.com",
                    "commit",
                    "-m",
                    "init",
                ],
                16 * 1024,
            )
            .await
            .unwrap()
            .success
        );

        // 修改文本、把小 SVG 改成超过 4 MiB 的超大 SVG、新增 Office 二进制、删除文本与删除二进制
        std::fs::write(root.join("code.ts"), "const a = 2;\n").unwrap();
        std::fs::write(root.join("index.html"), "<!doctype html><p>hi</p>").unwrap();
        let mut huge_svg = String::from(r#"<svg xmlns="http://www.w3.org/2000/svg">"#);
        huge_svg.push_str(&" ".repeat(MAX_IMAGE_BYTES + 64));
        huge_svg.push_str("</svg>");
        std::fs::write(root.join("icon.svg"), huge_svg).unwrap();
        std::fs::write(root.join("sheet.xlsx"), &valid_xlsx).unwrap();
        std::fs::remove_file(root.join("removed.ts")).unwrap();
        std::fs::remove_file(root.join("removed.bin")).unwrap();

        assert_eq!(repo.change_can_preview("code.ts", "unstaged").await.unwrap(), true);
        assert_eq!(
            repo.change_can_preview("icon.svg", "unstaged").await.unwrap(),
            false,
            "SVG 一侧超过 4 MiB 时变更差异预览应返回 false"
        );
        assert_eq!(
            repo.change_can_preview("sheet.xlsx", "untracked").await.unwrap(),
            false,
            "变更列表对 Office 二进制不提供差异预览"
        );
        assert_eq!(
            probe_disk_capabilities_json(root, "sheet.xlsx").unwrap()["canPreview"],
            true,
            "同一 Office 文件在文件列表中仍可预览"
        );
        assert_eq!(
            repo.change_can_preview("removed.ts", "unstaged").await.unwrap(),
            true,
            "已删除文本变更仍可预览 Git 旧侧差异"
        );
        assert_eq!(
            probe_disk_capabilities_json(root, "removed.ts").unwrap()["exists"],
            false,
            "已删除文本变更磁盘原件不存在，隐藏 Explorer 与打开方式"
        );
        assert_eq!(
            repo.change_can_preview("removed.bin", "unstaged").await.unwrap(),
            false,
            "已删除二进制变更不可预览"
        );

        // 直接核验 file_capabilities_value 的越界 400 归一化、projectId 屏蔽 Android 浏览器及互斥参数拒绝
        let web_state = WebState {
            desktop: false,
            controller: repo.authorization.controller.clone(),
            settings: super::super::RemoteAccessSettings::default(),
        };
        let device = repo.authorization.device.clone();
        for bad_path in ["../escape.html", ".git/config"] {
            let res = file_capabilities_value(
                &web_state,
                device.clone(),
                json!({"threadId": "thread-1", "kind": "file", "path": bad_path}),
            )
            .await
            .unwrap();
            assert_eq!(res["ok"], true, "{bad_path} 应返回 200 空能力避免前端兜底亮出菜单");
            assert_eq!(res["exists"], false, "{bad_path}");
            assert_eq!(res["canPreview"], false, "{bad_path}");
            assert_eq!(res["canOpenBrowserDesktop"], false, "{bad_path}");
        }
        let thread_html = file_capabilities_value(
            &web_state,
            device.clone(),
            json!({"threadId": "thread-1", "kind": "file", "path": "index.html"}),
        )
        .await
        .unwrap();
        assert_eq!(thread_html["canOpenBrowserDesktop"], true);
        assert_eq!(thread_html["canOpenBrowserAndroid"], true);
        let project_html = file_capabilities_value(
            &web_state,
            device.clone(),
            json!({"projectId": "project-1", "kind": "file", "path": "index.html"}),
        )
        .await
        .unwrap();
        assert_eq!(project_html["canOpenBrowserDesktop"], true);
        assert_eq!(
            project_html["canOpenBrowserAndroid"],
            false,
            "新建页无 threadId 必须声明 canOpenBrowserAndroid=false"
        );
        let bad_param = file_capabilities_value(
            &web_state,
            device.clone(),
            json!({"threadId": "thread-1", "kind": "file", "path": "index.html", "section": "unstaged"}),
        )
        .await
        .unwrap_err();
        assert_eq!(bad_param.code, 400, "kind=file 不应接受 section 参数");
        let missing_identity = file_capabilities_value(
            &web_state,
            device.clone(),
            json!({"kind": "change", "section": "unstaged", "path": "../escape.ts"}),
        )
        .await
        .unwrap_err();
        assert_eq!(missing_identity.code, 400, "缺失 threadId/projectId 时须先于路径校验返回 400");

        // 核验 pathBase="cwd"：支持 file-capabilities 以会话 cwd 为基准解析相对路径，拒绝非法值与 kind="change" 混用
        let sub_dir = root.join("packages").join("app");
        std::fs::create_dir_all(&sub_dir).unwrap();
        std::fs::write(sub_dir.join("page.html"), "<!doctype html><p>sub</p>").unwrap();
        let (resolved_root, resolved_rel) = resolve_file_target_with_base(
            sub_dir.clone(),
            &json!({}),
            "./page.html",
            false,
            PathBase::SessionCwd,
            &repo.authorization,
        )
        .await
        .unwrap();
        assert_eq!(resolved_root, *root);
        assert_eq!(resolved_rel, "packages/app/page.html");
        let escaped = resolve_file_target_with_base(
            sub_dir,
            &json!({}),
            "../../../outside.html",
            false,
            PathBase::SessionCwd,
            &repo.authorization,
        )
        .await
        .unwrap_err();
        assert_eq!(escaped.code, 400, "pathBase=cwd 仍须拒绝 .. 路径穿越");
        let cwd_caps = file_capabilities_value(
            &web_state,
            device.clone(),
            json!({"threadId": "thread-1", "kind": "file", "path": "./index.html", "pathBase": "cwd"}),
        )
        .await
        .unwrap();
        assert_eq!(cwd_caps["exists"], true);
        assert_eq!(cwd_caps["canOpenBrowserDesktop"], true);
        // 同步核验 /api/workspace/preview 与 preview::resolve 剥离 pathBase 后能正常通过 workspace_identity 校验
        let preview_cwd = preview::read_value(
            &web_state,
            device.clone(),
            json!({"threadId": "thread-1", "path": "./index.html", "pathBase": "cwd"}),
        )
        .await
        .unwrap();
        assert_eq!(preview_cwd["ok"], true);
        assert_eq!(preview_cwd["path"], "index.html");
        let bad_base = file_capabilities_value(
            &web_state,
            device.clone(),
            json!({"threadId": "thread-1", "kind": "file", "path": "index.html", "pathBase": "host"}),
        )
        .await
        .unwrap_err();
        assert_eq!(bad_base.code, 400, "未知 pathBase 须返回 400");
        let change_with_base = file_capabilities_value(
            &web_state,
            device,
            json!({"threadId": "thread-1", "kind": "change", "section": "unstaged", "path": "code.ts", "pathBase": "cwd"}),
        )
        .await
        .unwrap_err();
        assert_eq!(change_with_base.code, 400, "kind=change 不应接受 pathBase");
    }

    #[test]
    fn ui005_probe_and_inspect_agree_across_disk_formats() {
        let dir = fixture_dir();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let valid_png: &[u8] = &[
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A,
            0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D', b'R',
            0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
            0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xDE,
            0x00, 0x00, 0x00, 0x0C, b'I', b'D', b'A', b'T',
            0x08, 0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00,
            0x18, 0xDD, 0x8D, 0xB4,
            0x00, 0x00, 0x00, 0x00, b'I', b'E', b'N', b'D', 0xAE, 0x42, 0x60, 0x82,
        ];
        let mut highres_png = valid_png.to_vec();
        highres_png[16..20].copy_from_slice(&5000u32.to_be_bytes());
        highres_png[20..24].copy_from_slice(&4000u32.to_be_bytes());
        let mut crc = flate2::Crc::new();
        crc.update(&highres_png[12..29]);
        highres_png[29..33].copy_from_slice(&crc.sum().to_be_bytes());

        let mut ext_webp = vec![0u8; 300 * 1024];
        let riff_len = (ext_webp.len() - 8) as u32;
        ext_webp[0..4].copy_from_slice(b"RIFF");
        ext_webp[4..8].copy_from_slice(&riff_len.to_le_bytes());
        ext_webp[8..12].copy_from_slice(b"WEBP");
        ext_webp[12..16].copy_from_slice(b"VP8X");
        ext_webp[16..20].copy_from_slice(&10u32.to_le_bytes());
        ext_webp[20] = 0x08;
        ext_webp[24..27].copy_from_slice(&[0x1f, 0x03, 0x00]);
        ext_webp[27..30].copy_from_slice(&[0x57, 0x02, 0x00]);

        let mut big_ansi_log = b"\x1b[32mINFO\x1b[0m start\n".to_vec();
        big_ansi_log.resize(MAX_TEXT_BYTES + 256, b'a');
        let mut utf16_html = vec![0xff, 0xfe];
        for unit in "<!doctype html><p>hi</p>".encode_utf16() {
            utf16_html.extend_from_slice(&unit.to_le_bytes());
        }
        let mut utf16_csv = vec![0xff, 0xfe];
        for unit in "a,b\n1,2\n".encode_utf16() {
            utf16_csv.extend_from_slice(&unit.to_le_bytes());
        }
        let valid_zip = office_fixture(&[("hello.txt", "world")]);
        let fake_xlsx = office_fixture(&[("[Content_Types].xml", "<Types/>")]);
        let huge_docx = office_fixture(&[("word/document.xml", &"x".repeat(16 * 1024 * 1024 + 1))]);

        let cases: &[(&str, &[u8])] = &[
            ("app.ts", b"export const x = 1;\n"),
            ("build.log", b"\x1b[32mINFO\x1b[0m ok\n"),
            ("big_ansi.log", &big_ansi_log),
            ("index.html", b"<!doctype html><h1>ok</h1>"),
            ("utf16.html", &utf16_html),
            ("ok.png", valid_png),
            ("bad.png", b"not a png"),
            ("camera.png", &highres_png),
            ("photo_exif.webp", &ext_webp),
            ("png_as_txt.txt", valid_png),
            ("png_as_svg.svg", valid_png),
            ("png_as_mp4.mp4", valid_png),
            ("safe.svg", br#"<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>"#),
            ("xss.svg", br#"<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>"#),
            ("nul.svg", b"<svg xmlns=\"http://www.w3.org/2000/svg\">\x00</svg>"),
            ("bad.pdf", b"not a pdf"),
            ("bundle.zip", &valid_zip),
            ("bad.zip", b"broken zip"),
            ("fake.xlsx", &fake_xlsx),
            ("huge.docx", &huge_docx),
            ("demo.mp4", b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00"),
            ("utf8.csv", b"a,b\n1,2\n"),
            ("utf16.csv", &utf16_csv),
            ("nul.csv", b"a,b\n1,\x002\n"),
            ("bad_utf16.csv", &[0xff, 0xfe, b'a', 0x00, b'b']),
            ("old.doc", b"\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1"),
            ("setup.exe", b"MZ\x90\x00\x03\x00\x00\x00"),
            ("Makefile", b"all:\n\techo hi\n"),
            ("rawbin", b"\x00\x01\x02\x03\x04\x00"),
        ];
        for (name, bytes) in cases {
            std::fs::write(root.join(name), bytes).unwrap();
            let probed = probe_disk_capabilities_json(&root, name).unwrap();
            let inspected = preview::inspect_default_for_test(&root, name, true);
            let inspect_can_preview = match inspected {
                Ok(value) => {
                    let kind = value["kind"].as_str().unwrap_or("unsupported");
                    !matches!(kind, "unsupported" | "binary")
                        || value["tableTextAvailable"] == true
                }
                Err(_) => false,
            };
            assert_eq!(
                probed["canPreview"].as_bool().unwrap(),
                inspect_can_preview,
                "probe 与 inspect 结论必须一致: {name}"
            );
        }
    }

    #[tokio::test]
    async fn ui005_p0_svg_xml_sandbox_csp_media_path_base_and_root_paths() {
        // 1. P0：svg_preview_bytes 经真实 XML 解析拦截命名空间脚本、空白事件、动画事件、PI、DTD、外链与恶意样式，同时放行合法 SVG 与官方 logo
        for malicious in [
            r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg"><s:script href="pwn.js"/></svg>"#,
            r#"<svg xmlns="http://www.w3.org/2000/svg" onload = "alert(1)"><rect width="1" height="1"/></svg>"#,
            r#"<svg xmlns="http://www.w3.org/2000/svg"><animate onbegin="alert(1)"/></svg>"#,
            r#"<?xml-stylesheet type="text/xsl" href="evil.xsl"?><svg xmlns="http://www.w3.org/2000/svg"/>"#,
            r#"<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"/>"#,
            r#"<svg xmlns="http://www.w3.org/2000/svg"><a href="pwn.html"><rect width="1" height="1"/></a></svg>"#,
            r#"<svg xmlns="http://www.w3.org/2000/svg"><style>@import url(https://evil.test/a.css);</style></svg>"#,
            r#"<svg xmlns="http://www.w3.org/2000/svg"><style>@im<!-- -->port "https://evil.test/a.css"; rect{fill:u<!-- -->rl(https://evil.test/x)}</style><rect width="1" height="1"/></svg>"#,
            r#"<svg xmlns="http://www.w3.org/2000/svg"><style><!-- /* -->@import "https://evil.test/a.css"; rect{fill:url(https://evil.test/x)}<!-- */ --></style><rect width="1" height="1"/></svg>"#,
            r#"<svg xmlns="http://www.w3.org/2000/svg"><style>@im<!--x-->port "https://evil.test/a.css"; rect{fill:u<!--x-->rl(https://evil.test/x)}</style><rect width="1" height="1"/></svg>"#,
            "<svg xmlns=\"http://www.w3.org/2000/svg\"><style>a{--x:\"\n}b{--y:\"/*\";}rect{fill:url(https://evil.test/leak);}c{--z:\"*/\";}</style><rect width=\"1\" height=\"1\"/></svg>",
            r#"<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1" style='x:url(#");--y:"/*";fill:url(https://evil.test/leak);--z:"*/"'/></svg>"#,
            r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:h="http://www.w3.org/1999/xhtml"><h:img srcset="https://evil.test/leak 1x"/></svg>"#,
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><style>a{--x:'url("#';}svg{background-image:url(https://evil.test/leak#\");}</style></svg>"##,
            r##"<svg xmlns="http://www.w3.org/2000/svg"><a href="#top" ping="#a https://evil.test/ping-leak"><rect width="1" height="1"/></a></svg>"##,
            r##"<svg xmlns="http://www.w3.org/2000/svg"><style>svg{background-image:url("\80 #x");}</style></svg>"##,
            r##"<svg xmlns="http://www.w3.org/2000/svg"><image href="&#xa0;#x" width="10" height="10"/></svg>"##,
            r#"<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1" style='--a:"/*"; background:url(https://evil.test/leak); --b:"*/"'/></svg>"#,
            r#"<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:\75rl(https://evil.test/x)"/></svg>"#,
            r#"<svg xmlns="http://www.w3.org/2000/svg"><style>@\69mport "https://evil.test/a.css";</style><rect/></svg>"#,
            r#"<svg xmlns="http://www.w3.org/2000/svg"><style>rect{background-image:image-set("https://evil.test/x.png" 1x)}</style><rect/></svg>"#,
            r#"<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://evil.test/x)"/></svg>"#,
        ] {
            assert!(
                svg_preview_bytes("evil.svg", malicious.as_bytes()).is_none(),
                "恶意 SVG 必须被拦截: {malicious}"
            );
        }
        let xml_decl_svg = br#"<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g"/></defs><rect fill="url(#g)"/></svg>"#;
        assert!(svg_preview_bytes("ok.svg", xml_decl_svg).is_some());
        let logo_bytes = std::fs::read(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/harness/icons/elves-logo.svg"),
        )
        .unwrap();
        assert!(
            svg_preview_bytes("elves-logo.svg", &logo_bytes).is_some(),
            "官方 elves-logo.svg 须通过安全校验"
        );

        // 2. P0：/api/workspace/view 对 SVG 与 XML 下发严格无脚本 sandbox CSP（不回落至 script-src 'self' 全局策略）
        let (_dir, _state_dir, repo) = fixture_repo().await;
        let (state, headers) = fixture_web_state(&repo);
        let root = &repo.root;
        std::fs::write(root.join("safe.svg"), xml_decl_svg).unwrap();
        std::fs::write(
            root.join("unsafe.svg"),
            r#"<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>"#,
        )
        .unwrap();
        assert!(local_browser_file_url(root, "safe.svg").is_ok(), "安全 SVG 允许桌面浏览器打开");
        assert_eq!(
            local_browser_file_url(root, "unsafe.svg").unwrap_err().code,
            422,
            "local_browser_file_url 须在服务端二次拦截含脚本的不安全 SVG"
        );
        std::fs::write(
            root.join("doc.xml"),
            r#"<html xmlns="http://www.w3.org/1999/xhtml"><script src="pwn.js"/></html>"#,
        )
        .unwrap();
        for (file, expected_mime) in [("safe.svg", "image/svg+xml"), ("doc.xml", "application/xml; charset=utf-8")] {
            let resp = view(
                State(state.clone()),
                headers.clone(),
                AxumPath(("thread-1".to_owned(), file.to_owned())),
            )
            .await
            .unwrap();
            assert_eq!(resp.status(), axum::http::StatusCode::OK);
            assert_eq!(resp.headers()[header::CONTENT_TYPE], expected_mime);
            let csp = resp.headers()[header::CONTENT_SECURITY_POLICY]
                .to_str()
                .unwrap();
            assert!(csp.starts_with("sandbox;"), "{file} 必须返回 sandbox CSP: {csp}");
            assert!(!csp.contains("allow-scripts"), "{file} 严禁 allow-scripts: {csp}");
            assert!(!csp.contains("allow-same-origin"), "{file} 严禁 allow-same-origin: {csp}");
            assert!(!csp.contains("script-src"), "{file} 严禁 script-src: {csp}");
        }

        // 3. P1：带 pathBase="cwd" 预览光栅图并回查注册的 media 资源不返 400/409
        let valid_png: &[u8] = &[
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A,
            0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D', b'R',
            0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
            0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xDE,
            0x00, 0x00, 0x00, 0x0C, b'I', b'D', b'A', b'T',
            0x08, 0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00,
            0x18, 0xDD, 0x8D, 0xB4,
            0x00, 0x00, 0x00, 0x00, b'I', b'E', b'N', b'D', 0xAE, 0x42, 0x60, 0x82,
        ];
        std::fs::write(root.join("shot.png"), valid_png).unwrap();
        let preview_png = preview::read_value(
            &state,
            repo.authorization.device.clone(),
            json!({"threadId": "thread-1", "path": "./shot.png", "pathBase": "cwd"}),
        )
        .await
        .unwrap();
        assert_eq!(preview_png["ok"], true);
        assert_eq!(preview_png["kind"], "picture");
        let resource = preview_png["resource"].as_str().unwrap();
        let media_id = resource.strip_prefix("/api/workspace/media/").unwrap().to_owned();
        let media_resp = preview::media::content(
            State(state.clone()),
            AxumPath(media_id),
            axum::http::Method::GET,
            headers.clone(),
        )
        .await
        .unwrap();
        assert_eq!(media_resp.status(), axum::http::StatusCode::OK);

        // 4. P2：盘符根目录与 \\wsl$\ 仓库根在 project_relative_path 下不误返 403
        #[cfg(windows)]
        {
            let drive_root = Path::new(r"\\?\E:\");
            let eff = resolve_relative_against_cwd(drive_root, "src/app.ts");
            assert_eq!(project_relative_path(drive_root, &eff, false).unwrap(), "src/app.ts");
            let wsl_dollar_root = Path::new(r"\\wsl$\Ubuntu\home\alice\repo");
            let eff_wsl = resolve_relative_against_cwd(wsl_dollar_root, "src/main.rs");
            assert_eq!(
                project_relative_path(wsl_dollar_root, &eff_wsl, false).unwrap(),
                "src/main.rs"
            );
            let wsl_root_only = Path::new(r"\\wsl$\Ubuntu\");
            assert_eq!(
                project_relative_path(wsl_root_only, "/index.html", false).unwrap(),
                "index.html"
            );
        }
        #[cfg(not(windows))]
        {
            let unix_root = Path::new("/");
            let eff = resolve_relative_against_cwd(unix_root, "src/app.ts");
            assert_eq!(project_relative_path(unix_root, &eff, false).unwrap(), "src/app.ts");
        }
    }

    #[tokio::test]
    async fn paths_exist_batch_checks_regular_files_and_rejects_escape_and_invalid_inputs() {
        let (_fixture, _state, repo) = fixture_repo().await;
        let root = &repo.root;
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join("packages").join("app")).unwrap();
        std::fs::write(root.join("src").join("app.ts"), "export const x = 1;\n").unwrap();
        std::fs::write(root.join("README.md"), "# readme\n").unwrap();
        std::fs::write(root.join("packages").join("app").join("page.md"), "# page\n").unwrap();

        let web_state = WebState {
            desktop: false,
            controller: repo.authorization.controller.clone(),
            settings: super::super::RemoteAccessSettings::default(),
        };
        let device = repo.authorization.device.clone();

        // 真实创建工作区外文件与引擎目录文件，验证不泄露工作区外存在性且相对路径绝不落入引擎目录
        let outside_file = root.parent().unwrap().join("outside-secret-check.md");
        std::fs::write(&outside_file, "secret\n").unwrap();
        let outside_abs = display_project_path(&outside_file);
        let harness_dir = root.parent().unwrap().join("fake-harness-root");
        std::fs::create_dir_all(&harness_dir).unwrap();
        std::fs::write(harness_dir.join("config.toml"), "ok = true\n").unwrap();
        let harness_abs = display_project_path(&harness_dir.join("config.toml"));

        let abs_existing = display_project_path(&root.join("src").join("app.ts"));
        let res = paths_exist_value(
            &web_state,
            device.clone(),
            json!({
                "threadId": "thread-1",
                "pathBase": "cwd",
                "paths": [
                    "src/app.ts",
                    "src/app.ts",
                    "./README.md",
                    abs_existing,
                    outside_abs,
                    "../outside-secret-check.md",
                    "antigravity.google/docs/changelog.md",
                    "path/to/missing.md",
                    "src",
                    ".git/config",
                    "../outside.md"
                ]
            }),
        )
        .await
        .unwrap();
        assert_eq!(res["ok"], true);
        let results = res["results"].as_object().unwrap();
        assert_eq!(results["src/app.ts"], json!(true));
        assert_eq!(results["./README.md"], json!(true));
        assert_eq!(results[&abs_existing], json!(true));
        assert_eq!(results[&outside_abs], json!(false), "工作区外真实存在的文件必须返回 false 不泄露存在性");
        assert_eq!(results["../outside-secret-check.md"], json!(false), ".. 穿越到工作区外真实文件必须返回 false");
        assert_eq!(results["antigravity.google/docs/changelog.md"], json!(false));
        assert_eq!(results["path/to/missing.md"], json!(false));
        assert_eq!(results["src"], json!(false), "目录不应被当作可读文件");
        assert_eq!(results[".git/config"], json!(false), ".git 内部路径必须返回 false");
        assert_eq!(results["../outside.md"], json!(false), "越界路径在批量探测中返回 false 且不中断其他项");

        // projectId 身份与默认 pathBase="workspace" 查询
        let project_res = paths_exist_value(
            &web_state,
            device.clone(),
            json!({
                "projectId": "project-1",
                "paths": ["src/app.ts", "packages/app/page.md", "does/not/exist.md"]
            }),
        )
        .await
        .unwrap();
        assert_eq!(project_res["ok"], true);
        assert_eq!(project_res["results"]["src/app.ts"], json!(true));
        assert_eq!(project_res["results"]["packages/app/page.md"], json!(true));
        assert_eq!(project_res["results"]["does/not/exist.md"], json!(false));

        // 子目录会话与引擎目录测试：直接调用生产核心 classify_paths_exist_targets + evaluate_paths_exist_batch，确保与线上零分叉
        let sub_cwd = root.join("packages").join("app");
        let eval_batch = |cwd: &Path, paths: Vec<String>, base: PathBase, roots: Vec<PathBuf>| {
            let (classified, needs) = classify_paths_exist_targets(cwd, root, paths, base);
            let cancelled = AtomicBool::new(false);
            let map = evaluate_paths_exist_batch(
                root,
                roots,
                classified,
                false,
                &cancelled,
                Instant::now() + PATHS_EXIST_TIMEOUT,
            )
            .unwrap();
            (map, needs)
        };
        let (cwd_map, cwd_needs) = eval_batch(
            &sub_cwd,
            vec![
                "./page.md".into(),
                "./README.md".into(),
                harness_abs.clone(),
                "1:foo/bar.md".into(),
                "a:b/c.md".into(),
                "C:config.toml".into(),
            ],
            PathBase::SessionCwd,
            vec![harness_dir.clone()],
        );
        assert!(cwd_needs, "含引擎绝对路径时须按需加载 harness_roots");
        assert_eq!(cwd_map["./page.md"], json!(true));
        assert_eq!(cwd_map["./README.md"], json!(false));
        assert_eq!(cwd_map[&harness_abs], json!(true), "所属引擎目录内的绝对路径在工作区有效时应正常识别");
        assert_eq!(cwd_map["1:foo/bar.md"], json!(false));
        assert_eq!(cwd_map["a:b/c.md"], json!(false));
        assert_eq!(cwd_map["C:config.toml"], json!(false));

        // 仅含非盘符冒号路径时，不得误判为外部绝对路径去触发 harness_file_roots / wsl.exe
        assert!(!is_absolute_workspace_path("1:foo/bar.md"));
        assert!(!is_absolute_workspace_path("a:b/c.md"));
        assert!(!is_absolute_workspace_path("C:config.toml"));
        assert!(is_absolute_workspace_path("C:/repo/a.md"));
        assert!(is_absolute_workspace_path(r"\\?\C:\repo\a.md"));
        assert!(is_absolute_workspace_path("/home/u/a.md"));
        let (_, colon_only_needs) = eval_batch(
            &sub_cwd,
            vec!["1:foo/bar.md".into(), "a:b/c.md".into(), "C:config.toml".into()],
            PathBase::WorkspaceRoot,
            vec![harness_dir.clone()],
        );
        assert!(!colon_only_needs, "非盘符冒号路径绝不得触发引擎目录探测");

        let (ws_map, ws_needs) = eval_batch(
            &sub_cwd,
            vec!["README.md".into(), "config.toml".into()],
            PathBase::WorkspaceRoot,
            vec![harness_dir.clone()],
        );
        assert!(!ws_needs);
        assert_eq!(ws_map["README.md"], json!(true));
        assert_eq!(ws_map["config.toml"], json!(false), "相对路径绝不能越过工作区落入引擎目录");

        // 引擎目录为符号链接/目录联接时，验证逻辑 raw_root 与 canonical_root 双向对齐 harness_file_target（不反向泄露 canonical 路径）
        #[cfg(unix)]
        {
            let link_root = root.parent().unwrap().join("fake-harness-symlink");
            if std::os::unix::fs::symlink(&harness_dir, &link_root).is_ok() {
                let logical_file = display_project_path(&link_root.join("config.toml"));
                let (sym_map, _) = eval_batch(
                    &sub_cwd,
                    vec![logical_file.clone(), harness_abs.clone()],
                    PathBase::SessionCwd,
                    vec![link_root.clone()],
                );
                assert_eq!(sym_map[&logical_file], json!(true), "逻辑引擎根路径须命中");
                assert_eq!(sym_map[&harness_abs], json!(false), "绕过逻辑根的 canonical 目标路径须拒绝，与 harness_file_target 一致");
                let _ = std::fs::remove_file(&link_root);
            }
        }
        let _ = std::fs::remove_file(&outside_file);
        let _ = std::fs::remove_dir_all(&harness_dir);

        // 校验非法参数：空数组、超上限、含空串、未知字段、非法 pathBase、非法 includeDirectories、缺失身份
        for bad in [
            json!({"threadId": "thread-1", "paths": []}),
            json!({"threadId": "thread-1", "paths": (0..=MAX_PATHS_EXIST_BATCH).map(|i| format!("src/f{i}.ts")).collect::<Vec<_>>()}),
            json!({"threadId": "thread-1", "paths": ["   "]}),
            json!({"threadId": "thread-1", "paths": ["src/app.ts\0"]}),
            json!({"threadId": "thread-1", "paths": ["src/app.ts"], "extra": 1}),
            json!({"threadId": "thread-1", "paths": ["src/app.ts"], "pathBase": "host"}),
            json!({"threadId": "thread-1", "paths": ["src/app.ts"], "includeDirectories": "true"}),
            json!({"paths": ["src/app.ts"]}),
        ] {
            let err = paths_exist_value(&web_state, device.clone(), bad)
                .await
                .unwrap_err();
            assert_eq!(err.code, 400);
        }
    }

    #[tokio::test]
    async fn paths_exist_include_directories_returns_kinds_and_rejects_escapes() {
        let (_fixture, _state, repo) = fixture_repo().await;
        let root = &repo.root;
        std::fs::create_dir_all(root.join("src").join("nested")).unwrap();
        std::fs::write(root.join("src").join("app.ts"), "export const x = 1;\n").unwrap();

        let outside_dir = root.parent().unwrap().join("paths-exist-outside-dir");
        std::fs::create_dir_all(&outside_dir).unwrap();
        let outside_file = outside_dir.join("secret.txt");
        std::fs::write(&outside_file, "secret\n").unwrap();

        let escape_dir_link = root.join("escape_dir");
        let escape_file_link = root.join("escape_file.txt");
        let git_link = root.join("git_alias");
        let inside_dir_link = root.join("src_alias");
        #[cfg(unix)]
        let symlinks_ok = std::os::unix::fs::symlink(&outside_dir, &escape_dir_link).is_ok()
            && std::os::unix::fs::symlink(&outside_file, &escape_file_link).is_ok()
            && std::os::unix::fs::symlink(root.join(".git"), &git_link).is_ok()
            && std::os::unix::fs::symlink(root.join("src"), &inside_dir_link).is_ok();
        #[cfg(windows)]
        let symlinks_ok = std::os::windows::fs::symlink_dir(&outside_dir, &escape_dir_link).is_ok()
            && std::os::windows::fs::symlink_file(&outside_file, &escape_file_link).is_ok()
            && std::os::windows::fs::symlink_dir(root.join(".git"), &git_link).is_ok()
            && std::os::windows::fs::symlink_dir(root.join("src"), &inside_dir_link).is_ok();

        let web_state = WebState {
            desktop: true,
            controller: repo.authorization.controller.clone(),
            settings: super::super::RemoteAccessSettings::default(),
        };
        let device = repo.authorization.device.clone();

        // 默认 includeDirectories=false 时保持既有行为：目录为 false 且不返回 kinds
        let default_res = paths_exist_value(
            &web_state,
            device.clone(),
            json!({
                "threadId": "thread-1",
                "paths": ["src", "src/app.ts"]
            }),
        )
        .await
        .unwrap();
        assert_eq!(default_res["results"]["src"], json!(false));
        assert_eq!(default_res["results"]["src/app.ts"], json!(true));
        assert!(default_res.get("kinds").is_none());

        // includeDirectories=true 时对文件/目录返回 kinds，严格拒绝 .git、工作区外路径与越界符号链接
        let outside_abs = display_project_path(&outside_file);
        let mut query_paths = vec![
            "src/app.ts".to_owned(),
            "src".to_owned(),
            "./src/nested".to_owned(),
            ".git".to_owned(),
            ".git/config".to_owned(),
            "../paths-exist-outside-dir/secret.txt".to_owned(),
            outside_abs.clone(),
            "does/not/exist".to_owned(),
        ];
        if symlinks_ok {
            query_paths.extend([
                "escape_dir".to_owned(),
                "escape_file.txt".to_owned(),
                "git_alias".to_owned(),
                "src_alias".to_owned(),
            ]);
        }

        let res = paths_exist_value(
            &web_state,
            device,
            json!({
                "threadId": "thread-1",
                "includeDirectories": true,
                "paths": query_paths
            }),
        )
        .await
        .unwrap();
        let results = res["results"].as_object().unwrap();
        let kinds = res["kinds"].as_object().unwrap();
        assert_eq!(results["src/app.ts"], json!(true));
        assert_eq!(kinds["src/app.ts"], json!("file"));
        assert_eq!(results["src"], json!(true));
        assert_eq!(kinds["src"], json!("directory"));
        assert_eq!(results["./src/nested"], json!(true));
        assert_eq!(kinds["./src/nested"], json!("directory"));

        for rejected in [
            ".git",
            ".git/config",
            "../paths-exist-outside-dir/secret.txt",
            outside_abs.as_str(),
            "does/not/exist",
        ] {
            assert_eq!(results[rejected], json!(false), "{rejected} 必须返回 false");
            assert!(!kinds.contains_key(rejected), "{rejected} 不得写入 kinds");
        }
        if symlinks_ok {
            assert_eq!(results["escape_dir"], json!(false));
            assert!(!kinds.contains_key("escape_dir"));
            assert_eq!(results["escape_file.txt"], json!(false));
            assert!(!kinds.contains_key("escape_file.txt"));
            assert_eq!(results["git_alias"], json!(false));
            assert!(!kinds.contains_key("git_alias"));
            assert_eq!(results["src_alias"], json!(true));
            assert_eq!(kinds["src_alias"], json!("directory"));
        }

        let _ = std::fs::remove_file(&escape_dir_link);
        let _ = std::fs::remove_file(&escape_file_link);
        let _ = std::fs::remove_file(&git_link);
        let _ = std::fs::remove_file(&inside_dir_link);
        let _ = std::fs::remove_dir_all(&outside_dir);
    }

    #[tokio::test]
    async fn mention_search_supports_empty_query_fuzzy_scoring_ignores_and_symlink_escape() {
        let (_fixture, _state, repo) = fixture_repo().await;
        let root = &repo.root;
        std::fs::create_dir_all(root.join("src").join("features")).unwrap();
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::create_dir_all(root.join("node_modules").join("pkg")).unwrap();
        std::fs::write(root.join(".gitignore"), "node_modules/\n").unwrap();
        std::fs::write(root.join("README.md"), "# readme\n").unwrap();
        std::fs::write(root.join("src").join("main.rs"), "fn main() {}\n").unwrap();
        std::fs::write(
            root.join("src").join("features").join("mention_picker.js"),
            "export const ok = true;\n",
        )
        .unwrap();
        std::fs::write(root.join("docs").join("guide.md"), "# guide\n").unwrap();
        std::fs::write(
            root.join("node_modules").join("pkg").join("index.js"),
            "module.exports = 1;\n",
        )
        .unwrap();

        // 提交初始文件后单独修改 src/main.rs，验证 Git 变更项在空查询优先排在最前
        assert!(git_unchecked(root, &["add", "."], 16 * 1024).await.unwrap().success);
        assert!(
            git_unchecked(
                root,
                &[
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.com",
                    "commit",
                    "-m",
                    "init",
                ],
                16 * 1024,
            )
            .await
            .unwrap()
            .success
        );
        std::fs::write(root.join("src").join("main.rs"), "fn main() { println!(\"changed\"); }\n")
            .unwrap();

        // 工作区外文件与指向工作区外的软链接不得出现在检索结果中
        let outside_file = root.parent().unwrap().join("mention-outside-secret.txt");
        std::fs::write(&outside_file, "secret\n").unwrap();
        let escape_link = root.join("escape_link.txt");
        #[cfg(unix)]
        let symlink_created = std::os::unix::fs::symlink(&outside_file, &escape_link).is_ok();
        #[cfg(windows)]
        let symlink_created = std::os::windows::fs::symlink_file(&outside_file, &escape_link).is_ok();

        let web_state = WebState {
            desktop: false,
            controller: repo.authorization.controller.clone(),
            settings: super::super::RemoteAccessSettings::default(),
        };
        let device = repo.authorization.device.clone();

        // 1) 空查询：Git 变更文件优先，再列工作区顶层目录/文件，且不含 .git / node_modules / 越界软链接
        let empty_res = mention_search_value(
            &web_state,
            device.clone(),
            json!({"threadId": "thread-1", "query": "", "limit": 60}),
        )
        .await
        .unwrap();
        assert_eq!(empty_res["ok"], true);
        let items = empty_res["items"].as_array().unwrap();
        assert!(!items.is_empty());
        assert_eq!(items[0]["path"], "src/main.rs");
        assert_eq!(items[0]["changed"], true);
        assert_eq!(items[0]["changeStatus"], "M");
        assert!(
            items.iter().all(|it| {
                let p = it["path"].as_str().unwrap();
                p != ".git"
                    && !p.starts_with(".git/")
                    && p != "node_modules"
                    && !p.starts_with("node_modules/")
                    && p != "escape_link.txt"
            }),
            "结果绝不能包含 .git / node_modules / 越界软链接: {items:?}"
        );
        // 顶层目录与文件应在未变更深层文件之前出现
        let src_dir_idx = items.iter().position(|it| it["path"] == "src" && it["kind"] == "directory");
        let deep_file_idx = items
            .iter()
            .position(|it| it["path"] == "src/features/mention_picker.js");
        assert!(
            src_dir_idx.is_some() && deep_file_idx.is_some() && src_dir_idx < deep_file_idx,
            "空查询应优先输出顶层目录再输出深层未变更文件"
        );

        // 2) 非空查询：大小写不敏感精确 basename > 前缀 > 子序列模糊匹配，且支持目录检索
        let fuzzy_res = mention_search_value(
            &web_state,
            device.clone(),
            json!({"projectId": "project-1", "query": "MNPK", "limit": 10}),
        )
        .await
        .unwrap();
        let fuzzy_items = fuzzy_res["items"].as_array().unwrap();
        assert!(
            fuzzy_items
                .iter()
                .any(|it| it["path"] == "src/features/mention_picker.js"),
            "子序列模糊匹配应命中 mention_picker.js: {fuzzy_items:?}"
        );

        let exact_res = mention_search_value(
            &web_state,
            device.clone(),
            json!({"threadId": "thread-1", "query": "MAIN.RS", "limit": 10}),
        )
        .await
        .unwrap();
        assert_eq!(exact_res["items"][0]["path"], "src/main.rs");

        // 3) 非 Git 目录回退 BFS 扫描：同样跳过 .git / node_modules / .venv 与越界软链接
        let non_git = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(non_git.path().join("src")).unwrap();
        std::fs::create_dir_all(non_git.path().join("node_modules").join("a")).unwrap();
        std::fs::create_dir_all(non_git.path().join(".venv").join("lib")).unwrap();
        std::fs::write(non_git.path().join("src").join("app.rs"), "fn a() {}\n").unwrap();
        std::fs::write(non_git.path().join("node_modules").join("a").join("x.js"), "").unwrap();
        std::fs::write(non_git.path().join(".venv").join("lib").join("y.py"), "").unwrap();
        let cancelled = AtomicBool::new(false);
        let bfs_build = index_from_bfs_scan(
            non_git.path(),
            &cancelled,
            Instant::now() + Duration::from_secs(4),
        )
        .unwrap();
        assert!(!bfs_build.truncated());
        let bfs_paths: Vec<&str> = bfs_build.entries.iter().map(|e| e.path.as_str()).collect();
        assert!(bfs_paths.contains(&"src"));
        assert!(bfs_paths.contains(&"src/app.rs"));
        assert!(!bfs_paths.iter().any(|p| p.contains("node_modules") || p.contains(".venv")));

        // 4) resolve_strict_workspace_targets_batch 单次解析文件与目录并静默跳过不存在/越界项
        let mut batch_inputs = vec![
            ("src/main.rs".to_owned(), None),
            ("src/features".to_owned(), None),
            ("src/missing.rs".to_owned(), None),
            ("../mention-outside-secret.txt".to_owned(), None),
            (".git/config".to_owned(), None),
        ];
        if symlink_created {
            batch_inputs.push(("escape_link.txt".to_owned(), None));
        }
        let batch_resolved = resolve_strict_workspace_targets_batch(
            root.clone(),
            batch_inputs,
            &repo.authorization,
        )
        .await
        .unwrap();
        let resolved_rels: Vec<&str> = batch_resolved.iter().map(|(r, _)| r.as_str()).collect();
        assert_eq!(resolved_rels, vec!["src/main.rs", "src/features"]);

        // 5) 非法参数返回 400
        for bad in [
            json!({"threadId": "thread-1", "query": "a".repeat(257)}),
            json!({"threadId": "thread-1", "limit": -5}),
            json!({"threadId": "thread-1", "limit": "10"}),
            json!({"threadId": "thread-1", "unknown": true}),
            json!({"query": "main"}),
        ] {
            let err = mention_search_value(&web_state, device.clone(), bad)
                .await
                .unwrap_err();
            assert_eq!(err.code, 400);
        }

        let _ = std::fs::remove_file(&escape_link);
        let _ = std::fs::remove_file(&outside_file);
    }

    #[tokio::test]
    async fn mention_search_does_not_cache_timed_out_or_cancelled_partial_index() {
        let (_fixture, _state, repo) = fixture_repo().await;
        let root = std::fs::canonicalize(&repo.root).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src").join("main.rs"), "fn main() {}\n").unwrap();

        let web_state = WebState {
            desktop: false,
            controller: repo.authorization.controller.clone(),
            settings: super::super::RemoteAccessSettings::default(),
        };

        // 1) 超时/取消扫描返回值显式区分 timed_out / cancelled 与 limit_truncated
        let expired = Instant::now() - Duration::from_millis(1);
        let bfs_timed_out = index_from_bfs_scan(&root, &AtomicBool::new(false), expired).unwrap();
        assert!(bfs_timed_out.timed_out);
        assert!(!bfs_timed_out.limit_truncated);
        assert!(bfs_timed_out.entries.is_empty());

        let git_timed_out = index_from_git_ls_files(
            &root,
            b"src/main.rs\0",
            false,
            &AtomicBool::new(false),
            expired,
        )
        .unwrap();
        assert!(git_timed_out.timed_out);
        assert!(!git_timed_out.limit_truncated);
        assert!(git_timed_out.entries.is_empty());

        let cancelled_flag = AtomicBool::new(true);
        let git_cancelled = index_from_git_ls_files(
            &root,
            b"src/main.rs\0",
            false,
            &cancelled_flag,
            Instant::now() + Duration::from_secs(4),
        )
        .unwrap();
        assert!(git_cancelled.cancelled);
        assert!(!git_cancelled.limit_truncated);

        // 2) timed_out 且 entries 为空 -> 返回 503 且不写入 9 秒缓存
        let err = finalize_mention_index_build(
            &web_state,
            root.clone(),
            Some(1),
            bfs_timed_out,
            MentionChangeSet::empty(),
        )
        .unwrap_err();
        assert_eq!(err.code, 503);
        assert!(
            web_state
                .controller
                .workspace_mention_index
                .get(&root, Some(1))
                .is_none(),
            "超时空索引绝不能污染 9 秒缓存"
        );

        // 3) timed_out 但已有部分条目 -> 返回 truncated: true 响应，同样绝不写入 9 秒缓存
        let (_, partial_snapshot) = finalize_mention_index_build(
            &web_state,
            root.clone(),
            Some(1),
            MentionIndexBuild {
                entries: vec![make_mention_entry("src/main.rs".to_owned(), false)],
                limit_truncated: false,
                timed_out: true,
                cancelled: false,
            },
            MentionChangeSet::empty(),
        )
        .unwrap();
        assert!(partial_snapshot.truncated);
        assert_eq!(partial_snapshot.entries.len(), 1);
        assert!(
            web_state
                .controller
                .workspace_mention_index
                .get(&root, Some(1))
                .is_none(),
            "超时残缺索引绝不能写入 9 秒缓存"
        );

        // 4) limit_truncated=true 属于完整有效受限索引，允许写入 9 秒缓存
        let (_, cached_snapshot) = finalize_mention_index_build(
            &web_state,
            root.clone(),
            Some(1),
            MentionIndexBuild {
                entries: vec![make_mention_entry("src/main.rs".to_owned(), false)],
                limit_truncated: true,
                timed_out: false,
                cancelled: false,
            },
            MentionChangeSet::empty(),
        )
        .unwrap();
        assert!(cached_snapshot.truncated);
        assert!(
            web_state
                .controller
                .workspace_mention_index
                .get(&root, Some(1))
                .is_some(),
            "受限上限截断的有效索引应当缓存"
        );
    }
}
