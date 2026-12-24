//! 公开发行版查询、流式进度下载、本地缓存安装包复验、旧包清理与安装程序拉起逻辑。
//!
//! 用户要求（2026-12-07）：
//! - 根据 GitHub（`junxin367/Elves`）最新公开正式发行版判断是否有新版本；
//! - 下载时实时上报进度驱动主导航圆环，下载校验（大小 + SHA-256 + PE `MZ`）通过后自动弹出安装程序；
//! - 若安装包已下载但尚未安装，再次点击更新时经本地快速复验直接打开已下载安装包，不重复下载；
//! - 安装完成新版首次启动后（延迟等安装向导释放文件锁）清理 `<= 当前版本` 的旧安装包，下载更高版本后也清理更旧待装包。

use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{Context, ensure};
use semver::Version;
use serde_json::Value;
use sha2::{Digest, Sha256};
use url::Url;

pub const PROJECT_URL: &str = "https://github.com/junxin367/Elves";
const RELEASE_API: &str = "https://api.github.com/repos/junxin367/Elves/releases/latest";
const RELEASES_LIST_API: &str = "https://api.github.com/repos/junxin367/Elves/releases?per_page=20";
const MAX_INSTALLER_BYTES: u64 = 256 * 1024 * 1024;
const MAX_RELEASE_LIST_BYTES: usize = 4 * 1024 * 1024;
const MAX_MANIFEST_BYTES: usize = 1024 * 1024;
const LATEST_MANIFEST_NAME: &str = "latest.json";
const INSTALLER_PREFIX: &str = "Elves-";
const WINDOWS_X64_INSTALLER_SUFFIX: &str = "-windows-x64-setup.exe";
const MACOS_ARM64_DMG_SUFFIX: &str = "-macos-arm64.dmg";
const MACOS_X64_DMG_SUFFIX: &str = "-macos-x64.dmg";
const MACOS_ARM64_ZIP_SUFFIX: &str = "-macos-arm64.app.zip";
const MACOS_X64_ZIP_SUFFIX: &str = "-macos-x64.app.zip";
const KNOWN_CACHE_SUFFIXES: [&str; 5] = [
    WINDOWS_X64_INSTALLER_SUFFIX,
    MACOS_ARM64_DMG_SUFFIX,
    MACOS_X64_DMG_SUFFIX,
    MACOS_ARM64_ZIP_SUFFIX,
    MACOS_X64_ZIP_SUFFIX,
];
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(100);

pub fn current_platform_installer_label() -> &'static str {
    if cfg!(windows) {
        "Windows 安装包"
    } else if cfg!(target_os = "macos") {
        "macOS 安装包"
    } else {
        "当前平台安装包"
    }
}

/// 当前桌面端程序编译期注入的同版本构建号（>= 1）；同 SemVer 热修递增此号，换新 SemVer 时归 1。
pub fn current_build_number() -> u64 {
    env!("ELVES_DESKTOP_BUILD_NUMBER")
        .trim()
        .parse::<u64>()
        .ok()
        .filter(|&n| n >= 1)
        .unwrap_or(1)
}

/// 格式化带构建号的完整展示版本：`build <= 1` 保持原样（如 `0.1.3`），`build > 1` 显示为 `0.1.3 (build 2)`。
pub fn format_version_with_build(version: &str, build_number: u64) -> String {
    if build_number > 1 {
        format!("{version} (build {build_number})")
    } else {
        version.to_owned()
    }
}

/// 格式化带构建号的紧凑菜单展示版本：`build <= 1` 为 `v0.1.3`，`build > 1` 为 `v0.1.3 (b2)`。
pub fn format_short_version_with_build(version: &str, build_number: u64) -> String {
    if build_number > 1 {
        format!("v{version} (b{build_number})")
    } else {
        format!("v{version}")
    }
}

fn canonical_cache_suffix_for_asset(os: &str, arch: &str, asset_name: &str) -> &'static str {
    let lower = asset_name.to_ascii_lowercase();
    match (os, arch) {
        ("macos", "aarch64") => {
            if lower.ends_with(".zip") {
                MACOS_ARM64_ZIP_SUFFIX
            } else {
                MACOS_ARM64_DMG_SUFFIX
            }
        }
        ("macos", "x86_64") => {
            if lower.ends_with(".zip") {
                MACOS_X64_ZIP_SUFFIX
            } else {
                MACOS_X64_DMG_SUFFIX
            }
        }
        _ => WINDOWS_X64_INSTALLER_SUFFIX,
    }
}

pub fn installer_cache_name_for_suffix(
    version: &Version,
    build_number: u64,
    suffix: &str,
) -> String {
    if build_number > 1 {
        format!("{INSTALLER_PREFIX}{version}-b{build_number}{suffix}")
    } else {
        format!("{INSTALLER_PREFIX}{version}{suffix}")
    }
}

/// 生成本地缓存目录 `~/.elves/desktop/updates/` 下的默认 Windows 安装包文件名（保持既有导出向后兼容）。
pub fn installer_cache_name(version: &Version, build_number: u64) -> String {
    installer_cache_name_for_suffix(version, build_number, WINDOWS_X64_INSTALLER_SUFFIX)
}

fn candidate_installer_names_for_platform(os: &str, arch: &str, version: &Version) -> Vec<String> {
    match (os, arch) {
        ("windows", "x86_64") => vec![format!(
            "{INSTALLER_PREFIX}{version}{WINDOWS_X64_INSTALLER_SUFFIX}"
        )],
        ("macos", "aarch64") => vec![
            format!("{INSTALLER_PREFIX}{version}{MACOS_ARM64_DMG_SUFFIX}"),
            format!("{INSTALLER_PREFIX}{version}-aarch64-apple-darwin.dmg"),
            format!("Elves_{version}_aarch64.dmg"),
            format!("{INSTALLER_PREFIX}{version}{MACOS_ARM64_ZIP_SUFFIX}"),
            format!("{INSTALLER_PREFIX}{version}-aarch64-apple-darwin.app.zip"),
            "Elves-aarch64-apple-darwin.app.zip".to_owned(),
        ],
        ("macos", "x86_64") => vec![
            format!("{INSTALLER_PREFIX}{version}{MACOS_X64_DMG_SUFFIX}"),
            format!("{INSTALLER_PREFIX}{version}-x86_64-apple-darwin.dmg"),
            format!("Elves_{version}_x64.dmg"),
            format!("{INSTALLER_PREFIX}{version}{MACOS_X64_ZIP_SUFFIX}"),
            format!("{INSTALLER_PREFIX}{version}-x86_64-apple-darwin.app.zip"),
            "Elves-x86_64-apple-darwin.app.zip".to_owned(),
        ],
        _ => Vec::new(),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Installer {
    pub name: String,
    pub cache_name: String,
    pub url: Url,
    pub size: u64,
    pub sha256: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Release {
    pub version: Version,
    pub build_number: u64,
    pub page: Url,
    pub installer: Option<Installer>,
    pub manifest_url: Option<Url>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DownloadProgress {
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub bytes_per_second: u64,
    pub verifying: bool,
}

fn project_url(text: &str, kind: &str) -> anyhow::Result<Url> {
    let url = Url::parse(text)?;
    ensure!(
        url.scheme() == "https"
            && url.host_str() == Some("github.com")
            && url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && url
                .path()
                .starts_with(&format!("/junxin367/Elves/releases/{kind}/")),
        "发行版链接不属于 Elves 项目"
    );
    Ok(url)
}

impl Release {
    pub fn parse(value: &Value) -> anyhow::Result<Self> {
        Self::parse_for_platform(value, std::env::consts::OS, std::env::consts::ARCH)
    }

    pub fn parse_for_platform(value: &Value, os: &str, arch: &str) -> anyhow::Result<Self> {
        ensure!(
            value["draft"] != true && value["prerelease"] != true,
            "仅支持公开正式发行版"
        );
        let tag = value["tag_name"].as_str().context("发行版缺少版本号")?;
        ensure!(tag.len() <= 160, "发行版本号过长");
        ensure!(
            !tag.to_ascii_lowercase().starts_with("android-"),
            "忽略 Android 独立发行版"
        );
        let version =
            Version::parse(tag.trim_start_matches(['v', 'V'])).context("发行版本号无效")?;
        let page = project_url(
            value["html_url"].as_str().context("发行版缺少项目地址")?,
            "tag",
        )?;
        let candidates = candidate_installer_names_for_platform(os, arch, &version);
        let assets = value["assets"].as_array();
        let matched_asset = candidates.iter().find_map(|candidate| {
            assets
                .into_iter()
                .flatten()
                .find(|asset| asset["name"].as_str() == Some(candidate.as_str()))
                .map(|asset| (candidate.clone(), asset))
        });
        let installer = matched_asset
            .map(|(name, asset)| -> anyhow::Result<Installer> {
                let url = project_url(
                    asset["browser_download_url"]
                        .as_str()
                        .context("安装包地址缺失")?,
                    "download",
                )?;
                ensure!(
                    url.path_segments().and_then(|segments| segments.last()) == Some(name.as_str()),
                    "安装包文件名不匹配"
                );
                let size = asset["size"].as_u64().context("安装包大小缺失")?;
                ensure!(
                    size > 0 && size <= MAX_INSTALLER_BYTES,
                    "安装包大小超出限制"
                );
                let sha256 = match asset["digest"].as_str() {
                    None => None,
                    Some(digest) => {
                        let hash = digest
                            .strip_prefix("sha256:")
                            .context("安装包摘要类型无效")?;
                        ensure!(
                            hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()),
                            "安装包摘要无效"
                        );
                        Some(hash.to_ascii_lowercase())
                    }
                };
                let cache_suffix = canonical_cache_suffix_for_asset(os, arch, &name);
                let cache_name = installer_cache_name_for_suffix(&version, 1, cache_suffix);
                Ok(Installer {
                    cache_name,
                    name,
                    url,
                    size,
                    sha256,
                })
            })
            .transpose()?;
        let manifest_url = assets
            .into_iter()
            .flatten()
            .find(|asset| asset["name"] == LATEST_MANIFEST_NAME)
            .and_then(|asset| {
                let size = asset["size"].as_u64()?;
                if size == 0 || size > MAX_MANIFEST_BYTES as u64 {
                    return None;
                }
                let url = project_url(asset["browser_download_url"].as_str()?, "download").ok()?;
                let last = url.path_segments().and_then(|segments| segments.last())?;
                (last == LATEST_MANIFEST_NAME).then_some(url)
            });
        Ok(Self {
            version,
            build_number: 1,
            page,
            installer,
            manifest_url,
        })
    }

    /// 合并同发行版 `latest.json` 中的同版本构建号 `buildNumber`（按目标平台独立读取 SHA-256）：
    /// - Windows 读取 `assets[].sha256` 或 `installerSha256`；
    /// - macOS 读取 `assets[].sha256` 或 `macosArm64Sha256` / `macosX64Sha256`，绝不被 Windows 的 `installerSha256` 污染。
    pub fn apply_manifest(&mut self, manifest: &Value) -> bool {
        self.apply_manifest_for_platform(manifest, std::env::consts::OS, std::env::consts::ARCH)
    }

    pub fn apply_manifest_for_platform(&mut self, manifest: &Value, os: &str, arch: &str) -> bool {
        let Some(raw_ver) = manifest["version"].as_str() else {
            return false;
        };
        let Ok(parsed_ver) = Version::parse(raw_ver.trim_start_matches(['v', 'V'])) else {
            return false;
        };
        if parsed_ver != self.version {
            return false;
        }
        let Some(build_number) = manifest["buildNumber"].as_u64().filter(|&n| n >= 1) else {
            return false;
        };
        let asset_sha = self.installer.as_ref().and_then(|installer| {
            manifest["assets"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|row| row["name"].as_str() == Some(installer.name.as_str()))
                .and_then(|row| row["sha256"].as_str())
                .map(str::trim)
                .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        });
        let platform_field_sha = match (os, arch) {
            ("windows", _) => manifest["installerSha256"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            ("macos", "aarch64") => manifest["macosArm64Sha256"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            ("macos", "x86_64") => manifest["macosX64Sha256"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            _ => None,
        };
        let manifest_sha = asset_sha.or(platform_field_sha);
        let installer_sha = self
            .installer
            .as_ref()
            .and_then(|installer| installer.sha256.as_deref());
        if build_number > 1 {
            let (Some(expected), Some(actual)) = (manifest_sha, installer_sha) else {
                return false;
            };
            if !expected.eq_ignore_ascii_case(actual) {
                return false;
            }
        } else if let Some(expected) = manifest_sha {
            if installer_sha.is_some_and(|actual| !expected.eq_ignore_ascii_case(actual)) {
                return false;
            }
        }
        self.build_number = build_number;
        if let Some(installer) = self.installer.as_mut() {
            if installer.sha256.is_none()
                && let Some(expected) = manifest_sha
                && expected.len() == 64
                && expected.bytes().all(|b| b.is_ascii_hexdigit())
            {
                installer.sha256 = Some(expected.to_ascii_lowercase());
            }
            let suffix = canonical_cache_suffix_for_asset(os, arch, &installer.name);
            installer.cache_name =
                installer_cache_name_for_suffix(&self.version, build_number, suffix);
        }
        true
    }

    /// 用户要求支持 PC 端同版本热修更新：按 `(version, build_number)` 单调递增判定是否存在更新，
    /// 避免小 bug 必须升级 SemVer，同时杜绝同版本重装死循环或旧包回退误报。
    pub fn newer_than_build(&self, current: &str, current_build: u64) -> anyhow::Result<bool> {
        let parsed = Version::parse(current)?;
        Ok(self.version > parsed
            || (self.version == parsed && self.build_number > current_build.max(1)))
    }

    pub fn newer_than(&self, current: &str) -> anyhow::Result<bool> {
        self.newer_than_build(current, 1)
    }

    /// 从 GitHub `/releases` 列表 JSON 中过滤草稿、预发布与 `android-*` 独立发行版，
    /// 选取版本号最高的有效桌面端正式发行版；单个无效条目不影响其余合法条目。
    pub fn parse_latest_desktop_from_list(value: &Value) -> anyhow::Result<Option<Self>> {
        Self::parse_latest_desktop_from_list_for_platform(
            value,
            std::env::consts::OS,
            std::env::consts::ARCH,
        )
    }

    pub fn parse_latest_desktop_from_list_for_platform(
        value: &Value,
        os: &str,
        arch: &str,
    ) -> anyhow::Result<Option<Self>> {
        let rows = value.as_array().context("发行版列表格式无效")?;
        let mut best: Option<Self> = None;
        for row in rows {
            if row["draft"] == true || row["prerelease"] == true {
                continue;
            }
            let Some(tag) = row["tag_name"].as_str() else {
                continue;
            };
            if tag.to_ascii_lowercase().starts_with("android-") {
                continue;
            }
            if let Ok(parsed) = Self::parse_for_platform(row, os, arch)
                && best
                    .as_ref()
                    .is_none_or(|current| parsed.version > current.version)
            {
                best = Some(parsed);
            }
        }
        Ok(best)
    }
}

/// 从规范本地缓存文件名（Windows `.exe` 与 macOS `.dmg` / `.app.zip`）中解析 `(version, build_number)`。
pub fn parse_installer_version_and_build(file_name: &str) -> Option<(Version, u64)> {
    let after_prefix = file_name.strip_prefix(INSTALLER_PREFIX)?;
    let raw = KNOWN_CACHE_SUFFIXES
        .iter()
        .find_map(|suffix| after_prefix.strip_suffix(suffix))?;
    if let Some((ver_part, build_part)) = raw.rsplit_once("-b")
        && !build_part.is_empty()
        && build_part.bytes().all(|b| b.is_ascii_digit())
        && let Ok(build) = build_part.parse::<u64>()
        && build >= 2
        && let Ok(version) = Version::parse(ver_part)
        && version.pre.is_empty()
        && version.build.is_empty()
    {
        return Some((version, build));
    }
    Version::parse(raw).ok().map(|version| (version, 1))
}

/// 从规范文件名 `Elves-<version>-windows-x64-setup.exe`（含 `-b<build>` 缓存名）中解析版本号。
pub fn parse_installer_version(file_name: &str) -> Option<Version> {
    parse_installer_version_and_build(file_name).map(|(version, _)| version)
}

fn build_update_http_client(
    total_timeout: Option<Duration>,
    read_timeout: Option<Duration>,
) -> anyhow::Result<reqwest::Client> {
    // 弱网下载安装包改用连接超时 15s + 单块空闲读超时 30s，只要字节持续流入就不因固定总时长被误掐断。
    let mut builder = reqwest::Client::builder()
        .https_only(true)
        .user_agent(format!("Elves/{}", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(15));
    if let Some(timeout) = total_timeout {
        builder = builder.timeout(timeout);
    }
    if let Some(timeout) = read_timeout {
        builder = builder.read_timeout(timeout);
    }
    Ok(builder.build()?)
}

async fn fetch_json_with_accept_bounded(
    client: &reqwest::Client,
    url: &str,
    accept: &str,
    max_bytes: usize,
) -> anyhow::Result<Option<Value>> {
    let response = client
        .get(url)
        .header(reqwest::header::ACCEPT, accept)
        .send()
        .await
        .context("无法连接项目发布服务")?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    let mut response = response
        .error_for_status()
        .context("项目发布服务返回错误")?;
    ensure!(
        response
            .content_length()
            .is_none_or(|size| size <= max_bytes as u64),
        "发行版信息过大"
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            bytes.len().saturating_add(chunk.len()) <= max_bytes,
            "发行版信息过大"
        );
        bytes.extend_from_slice(&chunk);
    }
    Ok(Some(serde_json::from_slice(&bytes)?))
}

async fn fetch_json_bounded(
    client: &reqwest::Client,
    url: &str,
    max_bytes: usize,
) -> anyhow::Result<Option<Value>> {
    fetch_json_with_accept_bounded(client, url, "application/vnd.github+json", max_bytes).await
}

pub async fn check_for(current_version: &str) -> anyhow::Result<Option<Release>> {
    let client = build_update_http_client(Some(Duration::from_secs(20)), None)?;
    let mut release = if let Some(latest_json) =
        fetch_json_bounded(&client, RELEASE_API, 1024 * 1024).await?
    {
        let is_android_tag = latest_json["tag_name"]
            .as_str()
            .is_some_and(|tag| tag.to_ascii_lowercase().starts_with("android-"));
        if !is_android_tag && latest_json["draft"] != true && latest_json["prerelease"] != true {
            Some(Release::parse(&latest_json)?)
        } else {
            None
        }
    } else {
        None
    };
    if release.is_none() {
        // 若 /releases/latest 命中 Android 独立发行版或返回 404，回落查询发行版列表筛选最新桌面正式版。
        if let Some(list_json) =
            fetch_json_bounded(&client, RELEASES_LIST_API, MAX_RELEASE_LIST_BYTES).await?
        {
            release = Release::parse_latest_desktop_from_list(&list_json)?;
        }
    }
    let Some(mut release) = release else {
        return Ok(None);
    };
    // 仅在远端 SemVer >= 当前版本且 Release 附带 latest.json 时读取构建号元数据，
    // 支持 PC 端同版本热修更新，同时不给本地超前开发版增加额外请求。
    if let Some(manifest_url) = release.manifest_url.clone()
        && let Ok(current) = Version::parse(current_version)
        && release.version >= current
    {
        match fetch_json_with_accept_bounded(
            &client,
            manifest_url.as_str(),
            "application/json",
            MAX_MANIFEST_BYTES,
        )
        .await
        {
            Ok(Some(manifest)) => {
                release.apply_manifest(&manifest);
            }
            Ok(None) => {}
            Err(error) if release.version == current => {
                // 同版本号依赖 latest.json 判定是否存在热修 build，拉取失败向上透传避免手动检查静默漏报。
                return Err(error);
            }
            Err(_) => {
                // 更高 SemVer 升级不因 latest.json 瞬时异常阻断正常更新。
            }
        }
    }
    Ok(Some(release))
}

#[allow(dead_code)]
pub async fn check() -> anyhow::Result<Option<Release>> {
    check_for(env!("CARGO_PKG_VERSION")).await
}

fn validate_installer_header(
    file_name: &str,
    header: &[u8],
    total_size: u64,
) -> anyhow::Result<()> {
    let lower = file_name.to_ascii_lowercase();
    if lower.ends_with(".exe") {
        ensure!(header.starts_with(b"MZ"), "下载文件不是 Windows 安装程序");
        return Ok(());
    }
    if lower.ends_with(".zip") {
        ensure!(
            header.starts_with(b"PK\x03\x04"),
            "下载文件不是有效的 ZIP 应用归档"
        );
        return Ok(());
    }
    if lower.ends_with(".dmg") {
        // 压缩 UDIF `.dmg` 的 `koly` 尾块位于末尾 512 字节，头部为压缩块流；
        // 拒绝小于 512 字节或伪装成 HTML/JSON 错误页的异常响应（完整内容由 SHA-256 严格锁定）。
        ensure!(
            total_size >= 512
                && !header.is_empty()
                && !header.starts_with(b"<")
                && !header.starts_with(b"{"),
            "下载文件不是有效的 macOS 磁盘映像 (.dmg)"
        );
        return Ok(());
    }
    anyhow::bail!("不支持的安装包文件格式：{file_name}")
}

/// 复验本地缓存目录中是否已存在指定版本/构建号的完整安装包（非符号链接 + 大小一致 + 格式头校验 + SHA-256 一致）。
/// 若本地同名文件已损坏或被篡改则自动删除并返回 `None`，避免误启动失效文件。
pub fn verify_cached_installer(installer: &Installer, directory: &Path) -> Option<PathBuf> {
    let expected = installer.sha256.as_deref()?;
    let target = directory.join(&installer.cache_name);
    let meta = std::fs::symlink_metadata(&target).ok()?;
    if !meta.file_type().is_file() {
        return None;
    }
    if meta.len() != installer.size || installer.size == 0 || installer.size > MAX_INSTALLER_BYTES {
        let _ = std::fs::remove_file(&target);
        return None;
    }
    let Ok(mut file) = std::fs::File::open(&target) else {
        return None;
    };
    let mut digest = Sha256::new();
    let mut total = 0u64;
    let mut header = [0u8; 4];
    let mut header_filled = 0usize;
    let mut buffer = [0u8; 64 * 1024];
    loop {
        match file.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => {
                if header_filled < header.len() {
                    let take = (header.len() - header_filled).min(n);
                    header[header_filled..header_filled + take].copy_from_slice(&buffer[..take]);
                    header_filled += take;
                }
                total = total.saturating_add(n as u64);
                if total > installer.size {
                    let _ = std::fs::remove_file(&target);
                    return None;
                }
                digest.update(&buffer[..n]);
            }
            Err(_) => return None,
        }
    }
    if total != installer.size
        || validate_installer_header(&installer.cache_name, &header[..header_filled], total)
            .is_err()
        || !format!("{:x}", digest.finalize()).eq_ignore_ascii_case(expected)
    {
        let _ = std::fs::remove_file(&target);
        return None;
    }
    Some(target)
}

/// 清理 `~/.elves/desktop/updates/` 下的历史安装包与残留临时文件：
/// - 删除所有 `(version, build) <= (current_version, current_build)` 的旧安装包（安装完成后新版启动自动清理）；
/// - 若指定 `keep_target`，同时删除其他版本或构建号的安装包，确保目录中最多只保留 1 份最新待装包；
/// - 清理残留 `.tmp*` 临时文件（启动清理时直接清理，运行中仅清理超 5 分钟的陈旧临时文件）；
/// - 若某文件正被退出中的安装向导短暂占用，静默跳过并在下次检查/启动补删。
pub fn cleanup_obsolete_installers(
    directory: &Path,
    current_version: &Version,
    current_build: u64,
    keep_target: Option<(&Version, u64)>,
    clean_all_temp_files: bool,
) -> usize {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return 0;
    };
    let mut removed = 0usize;
    let stale_cutoff = Duration::from_secs(5 * 60);
    let current_key = (current_version, current_build.max(1));
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_file() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if let Some((version, build)) = parse_installer_version_and_build(&name) {
            let obsolete_by_current = (&version, build) <= current_key;
            let obsolete_by_newer = keep_target.is_some_and(|(keep_ver, keep_build)| {
                (&version, build) != (keep_ver, keep_build.max(1))
            });
            if (obsolete_by_current || obsolete_by_newer) && std::fs::remove_file(&path).is_ok() {
                removed += 1;
            }
            continue;
        }
        if name.starts_with(".tmp") {
            let should_remove = clean_all_temp_files
                || entry
                    .metadata()
                    .ok()
                    .and_then(|meta| meta.modified().ok())
                    .and_then(|modified| modified.elapsed().ok())
                    .is_some_and(|elapsed| elapsed >= stale_cutoff);
            if should_remove && std::fs::remove_file(&path).is_ok() {
                removed += 1;
            }
        }
    }
    removed
}

pub async fn download(installer: &Installer, directory: &Path) -> anyhow::Result<PathBuf> {
    download_with_progress(installer, directory, |_| {}).await
}

pub async fn download_with_progress<F>(
    installer: &Installer,
    directory: &Path,
    on_progress: F,
) -> anyhow::Result<PathBuf>
where
    F: FnMut(DownloadProgress),
{
    download_with_client(
        installer,
        directory,
        build_update_http_client(None, Some(Duration::from_secs(30)))?,
        on_progress,
    )
    .await
}

async fn download_with_client<F>(
    installer: &Installer,
    directory: &Path,
    client: reqwest::Client,
    mut on_progress: F,
) -> anyhow::Result<PathBuf>
where
    F: FnMut(DownloadProgress),
{
    let expected = installer
        .sha256
        .as_ref()
        .context("此发行版未提供可校验的安装包")?;
    std::fs::create_dir_all(directory)?;
    let mut output = tempfile::NamedTempFile::new_in(directory)?;
    let mut response = client
        .get(installer.url.clone())
        .send()
        .await
        .context("无法连接安装包下载地址")?
        .error_for_status()
        .context("安装包下载请求失败")?;
    ensure!(
        response
            .content_length()
            .is_none_or(|size| size == installer.size),
        "下载的安装包大小与发行信息不一致"
    );
    let mut size = 0u64;
    let mut digest = Sha256::new();
    let started_at = Instant::now();
    let mut last_emit = Instant::now() - PROGRESS_EMIT_INTERVAL;
    let mut last_percent = 0u8;

    on_progress(DownloadProgress {
        downloaded_bytes: 0,
        total_bytes: installer.size,
        bytes_per_second: 0,
        verifying: false,
    });

    while let Some(chunk) = response.chunk().await.context("下载安装包时连接中断")? {
        size = size
            .checked_add(chunk.len() as u64)
            .context("安装包大小无效")?;
        ensure!(
            size <= installer.size && size <= MAX_INSTALLER_BYTES,
            "安装包超过声明大小"
        );
        digest.update(&chunk);
        output.write_all(&chunk)?;

        let percent = compute_progress_percent(size, installer.size);
        let elapsed_since_emit = last_emit.elapsed();
        if size == installer.size
            || percent != last_percent
            || elapsed_since_emit >= PROGRESS_EMIT_INTERVAL
        {
            let elapsed_secs = started_at.elapsed().as_secs_f64().max(0.05);
            let bytes_per_second = (size as f64 / elapsed_secs) as u64;
            on_progress(DownloadProgress {
                downloaded_bytes: size,
                total_bytes: installer.size,
                bytes_per_second,
                verifying: false,
            });
            last_emit = Instant::now();
            last_percent = percent;
        }
    }

    on_progress(DownloadProgress {
        downloaded_bytes: size,
        total_bytes: installer.size,
        bytes_per_second: 0,
        verifying: true,
    });

    ensure!(
        size == installer.size && format!("{:x}", digest.finalize()).eq_ignore_ascii_case(expected),
        "安装包校验失败，请重试更新"
    );
    output.as_file_mut().rewind()?;
    let mut header = [0u8; 4];
    let read_len = output.as_file_mut().read(&mut header)?;
    validate_installer_header(&installer.cache_name, &header[..read_len], size)?;
    output.as_file().sync_all()?;
    let target = directory.join(&installer.cache_name);
    output.persist(&target).map_err(|error| error.error)?;
    Ok(target)
}

pub fn compute_progress_percent(downloaded: u64, total: u64) -> u8 {
    if total == 0 {
        return 0;
    }
    ((downloaded.saturating_mul(100)) / total).min(100) as u8
}

#[cfg(windows)]
const INSTALLER_FOREGROUND_TIMEOUT: Duration = Duration::from_secs(8);

/// 启动或挂载打开本地已校验的安装包：
/// - Windows：经统一桌面唤醒引擎启动 NSIS `.exe` 安装向导并置前显示；
/// - macOS：经 `open_with_default_app` 挂载 `.dmg` 磁盘映像（或打开 `.pkg` / 解压 `.app.zip`）并激活前台。
pub fn launch_installer(path: &Path) -> anyhow::Result<()> {
    let meta = std::fs::symlink_metadata(path)
        .with_context(|| format!("找不到安装包：{}", path.display()))?;
    ensure!(meta.file_type().is_file(), "安装包路径无效");

    #[cfg(windows)]
    {
        let is_exe = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"));
        ensure!(is_exe, "安装包必须是 Windows 可执行程序");
        use elves_core::desktop_launch::{
            ForegroundPolicy, LaunchAction, LaunchRequest, start_visible_app,
        };
        let request = LaunchRequest {
            action: LaunchAction::Executable {
                program: path.to_path_buf(),
                args: Vec::new(),
                current_dir: path.parent().map(Path::to_path_buf),
                target_executable: Some(path.to_path_buf()),
                additional_owner_exe_names: Vec::new(),
                escape_wt_semicolon: false,
                preserve_electron_isolation: false,
            },
            foreground_policy: ForegroundPolicy::FreshOnly,
            title_hint: Some("Elves".into()),
        };
        let pending = start_visible_app(&request)
            .with_context(|| format!("无法启动安装程序：{}", path.display()))?;
        let _ = std::thread::Builder::new()
            .name("elves-installer-foreground".into())
            .spawn(move || {
                let _ = pending.wait_foreground_with_timeout(INSTALLER_FOREGROUND_TIMEOUT);
            });
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        let valid_ext = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| {
                ext.eq_ignore_ascii_case("dmg")
                    || ext.eq_ignore_ascii_case("pkg")
                    || ext.eq_ignore_ascii_case("zip")
            });
        ensure!(valid_ext, "安装包必须是 macOS .dmg / .pkg / .zip 安装归档");
        let abs_path = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
        elves_core::desktop_launch::open_with_default_app(&abs_path)
            .map_err(|err| anyhow::anyhow!("{err}"))
            .with_context(|| format!("无法打开 macOS 安装包：{}", abs_path.display()))?;
        Ok(())
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        use std::process::Stdio;
        let _child = elves_core::process::hidden_command(path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .with_context(|| format!("无法启动安装程序：{}", path.display()))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn release() -> Value {
        json!({
            "tag_name": "v1.2.0",
            "html_url": "https://github.com/junxin367/Elves/releases/tag/v1.2.0",
            "assets": [{
                "name": "Elves-1.2.0-windows-x64-setup.exe",
                "size": 100,
                "browser_download_url": "https://github.com/junxin367/Elves/releases/download/v1.2.0/Elves-1.2.0-windows-x64-setup.exe",
                "digest": format!("sha256:{}", "a".repeat(64))
            }]
        })
    }

    #[test]
    fn updates_compare_versions_reject_android_tag_and_keep_missing_checksum_explicit() {
        let mut value = release();
        let parsed = Release::parse_for_platform(&value, "windows", "x86_64").unwrap();
        assert!(parsed.newer_than("1.0.0").unwrap());
        assert!(!parsed.newer_than("1.3.0").unwrap());

        let mut android = release();
        android["tag_name"] = json!("android-v1.2.0");
        assert!(Release::parse_for_platform(&android, "windows", "x86_64").is_err());

        // 发行版列表中若 Android 独立版排在最前，应自动跳过并选中最高版本的桌面正式版
        let mut older_desktop = release();
        older_desktop["tag_name"] = json!("v1.1.0");
        older_desktop["html_url"] = json!("https://github.com/junxin367/Elves/releases/tag/v1.1.0");
        older_desktop["assets"][0]["name"] = json!("Elves-1.1.0-windows-x64-setup.exe");
        older_desktop["assets"][0]["browser_download_url"] = json!(
            "https://github.com/junxin367/Elves/releases/download/v1.1.0/Elves-1.1.0-windows-x64-setup.exe"
        );
        let list = json!([android, older_desktop, release()]);
        let picked =
            Release::parse_latest_desktop_from_list_for_platform(&list, "windows", "x86_64")
                .unwrap()
                .unwrap();
        assert_eq!(picked.version, Version::parse("1.2.0").unwrap());

        value["assets"][0].as_object_mut().unwrap().remove("digest");
        assert!(
            Release::parse_for_platform(&value, "windows", "x86_64")
                .unwrap()
                .installer
                .unwrap()
                .sha256
                .is_none()
        );
        value["assets"][0]["digest"] = json!("sha256:bad");
        assert!(Release::parse_for_platform(&value, "windows", "x86_64").is_err());
    }

    #[test]
    fn updates_reject_other_repositories_untrusted_urls_and_oversize() {
        for url in [
            "https://example.com/setup.exe",
            "file:///C:/setup.exe",
            "https://github.com/other/Elves/releases/download/v1.2.0/Elves-1.2.0-windows-x64-setup.exe",
            "https://github.com/junxin367/Elves/releases/download/v1.2.0/another.exe",
        ] {
            let mut value = release();
            value["assets"][0]["browser_download_url"] = json!(url);
            assert!(
                Release::parse_for_platform(&value, "windows", "x86_64").is_err(),
                "{url}"
            );
        }
        let mut value = release();
        value["assets"][0]["size"] = json!(MAX_INSTALLER_BYTES + 1);
        assert!(Release::parse_for_platform(&value, "windows", "x86_64").is_err());
    }

    #[test]
    fn cached_installer_verification_reuses_valid_and_purges_corrupted_file() {
        let directory = tempfile::tempdir().unwrap();
        let body = b"MZ-valid-installer-payload".to_vec();
        let sha = format!("{:x}", Sha256::digest(&body));
        let asset = Installer {
            name: "Elves-0.2.0-windows-x64-setup.exe".into(),
            cache_name: "Elves-0.2.0-windows-x64-setup.exe".into(),
            url: Url::parse("https://github.com/junxin367/Elves/releases/download/v0.2.0/Elves-0.2.0-windows-x64-setup.exe").unwrap(),
            size: body.len() as u64,
            sha256: Some(sha),
        };
        let path = directory.path().join(&asset.cache_name);
        std::fs::write(&path, &body).unwrap();
        assert_eq!(
            verify_cached_installer(&asset, directory.path()).as_deref(),
            Some(path.as_path())
        );

        // 篡改内容后复验应失败并删除损坏文件
        let mut corrupted = body.clone();
        corrupted[4] = b'X';
        std::fs::write(&path, &corrupted).unwrap();
        assert!(verify_cached_installer(&asset, directory.path()).is_none());
        assert!(!path.exists());
    }

    #[test]
    fn cleanup_removes_installed_and_older_pending_installers_while_keeping_target() {
        let directory = tempfile::tempdir().unwrap();
        let old_installed = directory.path().join("Elves-0.1.0-windows-x64-setup.exe");
        let same_installed = directory.path().join("Elves-0.2.0-windows-x64-setup.exe");
        let newer_pending = directory.path().join("Elves-0.3.0-windows-x64-setup.exe");
        let stale_tmp = directory.path().join(".tmpabc123");
        let unrelated = directory.path().join("notes.txt");
        for file in [
            &old_installed,
            &same_installed,
            &newer_pending,
            &stale_tmp,
            &unrelated,
        ] {
            std::fs::write(file, b"MZ-stub").unwrap();
        }

        // 启动清理（当前版本已升级为 0.2.0 build 1）：删除 <= (0.2.0, 1) 与临时文件，保留 0.3.0 与无关文件
        let current = Version::parse("0.2.0").unwrap();
        let removed = cleanup_obsolete_installers(directory.path(), &current, 1, None, true);
        assert_eq!(removed, 3);
        assert!(!old_installed.exists());
        assert!(!same_installed.exists());
        assert!(!stale_tmp.exists());
        assert!(newer_pending.exists());
        assert!(unrelated.exists());

        // 下载更高版本 0.4.0 后指定 keep=(0.4.0, 1)：同步删除 0.3.0，只留 0.4.0
        let newest = directory.path().join("Elves-0.4.0-windows-x64-setup.exe");
        std::fs::write(&newest, b"MZ-stub").unwrap();
        let keep = Version::parse("0.4.0").unwrap();
        let removed_old_pending =
            cleanup_obsolete_installers(directory.path(), &current, 1, Some((&keep, 1)), false);
        assert_eq!(removed_old_pending, 1);
        assert!(!newer_pending.exists());
        assert!(newest.exists());

        // 同版本热修清理验证：当前 0.4.0 build 2 启动时清理 build 1 与 build 2，保留 build 3
        let hotfix_b2 = directory
            .path()
            .join("Elves-0.4.0-b2-windows-x64-setup.exe");
        let hotfix_b3 = directory
            .path()
            .join("Elves-0.4.0-b3-windows-x64-setup.exe");
        std::fs::write(&hotfix_b2, b"MZ-stub").unwrap();
        std::fs::write(&hotfix_b3, b"MZ-stub").unwrap();
        let removed_hotfix = cleanup_obsolete_installers(directory.path(), &keep, 2, None, false);
        assert_eq!(removed_hotfix, 2);
        assert!(!newest.exists());
        assert!(!hotfix_b2.exists());
        assert!(hotfix_b3.exists());
    }

    #[test]
    fn same_version_hotfix_manifest_compares_build_and_enforces_installer_sha256_binding() {
        let mut parsed = Release::parse_for_platform(&release(), "windows", "x86_64").unwrap();
        assert_eq!(parsed.build_number, 1);
        assert!(!parsed.newer_than_build("1.2.0", 1).unwrap());

        // 缺少 installerSha256 或摘要不匹配（发布中途窗口）时拒绝提升 build_number > 1
        assert!(!parsed.apply_manifest_for_platform(
            &json!({
                "version": "v1.2.0",
                "buildNumber": 2
            }),
            "windows",
            "x86_64"
        ));
        assert_eq!(parsed.build_number, 1);
        assert!(!parsed.apply_manifest_for_platform(
            &json!({
                "version": "v1.2.0",
                "buildNumber": 2,
                "installerSha256": "b".repeat(64)
            }),
            "windows",
            "x86_64"
        ));
        assert_eq!(parsed.build_number, 1);

        // 版本与 installerSha256 严格一致时启用 build 2，并切换本地缓存文件名防旧包冲突
        assert!(parsed.apply_manifest_for_platform(
            &json!({
                "version": "v1.2.0",
                "buildNumber": 2,
                "installerSha256": "a".repeat(64)
            }),
            "windows",
            "x86_64"
        ));
        assert_eq!(parsed.build_number, 2);
        assert_eq!(
            parsed.installer.as_ref().unwrap().cache_name,
            "Elves-1.2.0-b2-windows-x64-setup.exe"
        );
        assert!(parsed.newer_than_build("1.2.0", 1).unwrap());
        assert!(!parsed.newer_than_build("1.2.0", 2).unwrap());
        assert!(!parsed.newer_than_build("1.2.0", 3).unwrap());
        assert!(parsed.newer_than_build("1.1.9", 5).unwrap());
        assert!(!parsed.newer_than_build("1.2.1", 1).unwrap());
        assert_eq!(
            parse_installer_version_and_build("Elves-1.2.0-b2-windows-x64-setup.exe"),
            Some((Version::parse("1.2.0").unwrap(), 2))
        );
        assert_eq!(
            parse_installer_version_and_build("Elves-1.2.0-windows-x64-setup.exe"),
            Some((Version::parse("1.2.0").unwrap(), 1))
        );
    }

    #[tokio::test]
    async fn downloaded_update_reports_progress_verifies_content_and_cleans_failed_files() {
        for failure in ["", "checksum", "size", "executable"] {
            let directory = tempfile::tempdir().unwrap();
            let body = if failure == "executable" {
                b"not-exe".to_vec()
            } else {
                b"MZ-test-body-chunk".to_vec()
            };
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let url =
                Url::parse(&format!("http://{}/setup", listener.local_addr().unwrap())).unwrap();
            let response_body = body.clone();
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0; 2048];
                let _ = stream.read(&mut request);
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    response_body.len()
                );
                let _ = stream.write_all(header.as_bytes());
                let _ = stream.write_all(&response_body);
            });
            let asset = Installer {
                name: "Elves-1.2.0-windows-x64-setup.exe".into(),
                cache_name: "Elves-1.2.0-windows-x64-setup.exe".into(),
                url,
                size: body.len() as u64 + u64::from(failure == "size"),
                sha256: Some(if failure == "checksum" {
                    "0".repeat(64)
                } else {
                    format!("{:x}", Sha256::digest(&body))
                }),
            };
            let mut events = Vec::new();
            let result = download_with_client(
                &asset,
                directory.path(),
                reqwest::Client::builder().no_proxy().build().unwrap(),
                |progress| events.push(progress),
            )
            .await;
            server.join().unwrap();
            if failure.is_empty() {
                assert_eq!(std::fs::read(result.unwrap()).unwrap(), body);
                assert!(
                    events
                        .iter()
                        .any(|ev| !ev.verifying && ev.downloaded_bytes == 0)
                );
                assert!(
                    events
                        .iter()
                        .any(|ev| ev.verifying && ev.downloaded_bytes == body.len() as u64)
                );
            } else {
                assert!(result.is_err(), "{failure}");
                assert_eq!(
                    std::fs::read_dir(directory.path()).unwrap().count(),
                    0,
                    "{failure}"
                );
            }
        }
    }

    #[test]
    fn macos_release_parsing_and_manifest_isolation_prevent_windows_sha_cross_pollution() {
        let mac_sha = "c".repeat(64);
        let win_sha = "a".repeat(64);
        let mut rel = release();
        let mac_name = "Elves-1.2.0-macos-arm64.dmg";
        let mac_url = rel["assets"][0]["browser_download_url"]
            .as_str()
            .unwrap()
            .replace("Elves-1.2.0-windows-x64-setup.exe", mac_name);
        rel["assets"].as_array_mut().unwrap().push(json!({
            "name": mac_name,
            "size": 2048,
            "browser_download_url": mac_url,
            "digest": format!("sha256:{mac_sha}")
        }));
        let mut parsed = Release::parse_for_platform(&rel, "macos", "aarch64").unwrap();
        let inst = parsed
            .installer
            .as_ref()
            .expect("macos arm64 installer matched");
        assert_eq!(inst.name, mac_name);
        assert_eq!(inst.cache_name, mac_name);
        assert_eq!(inst.sha256.as_deref(), Some(mac_sha.as_str()));

        // 仅含 Windows installerSha256 的热修 manifest 不得误将 macOS 提升至 build 2
        assert!(!parsed.apply_manifest_for_platform(
            &json!({
                "version": "v1.2.0",
                "buildNumber": 2,
                "installerSha256": win_sha,
            }),
            "macos",
            "aarch64"
        ));
        assert_eq!(parsed.build_number, 1);

        // 携带匹配的 macosArm64Sha256 时正确提升至 build 2 并更新本地缓存名
        assert!(parsed.apply_manifest_for_platform(
            &json!({
                "version": "v1.2.0",
                "buildNumber": 2,
                "installerSha256": win_sha,
                "macosArm64Sha256": mac_sha,
            }),
            "macos",
            "aarch64"
        ));
        assert_eq!(parsed.build_number, 2);
        assert_eq!(
            parsed.installer.as_ref().unwrap().cache_name,
            "Elves-1.2.0-b2-macos-arm64.dmg"
        );
        assert_eq!(
            parse_installer_version_and_build("Elves-1.2.0-b2-macos-arm64.dmg"),
            Some((Version::parse("1.2.0").unwrap(), 2))
        );
        assert_eq!(
            parse_installer_version_and_build("Elves-1.2.0-macos-x64.app.zip"),
            Some((Version::parse("1.2.0").unwrap(), 1))
        );
    }
}
