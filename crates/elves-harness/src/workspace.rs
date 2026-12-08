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

mod mention_index;
pub(super) use mention_index::*;

#[cfg(test)]
mod tests;
