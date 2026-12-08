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
const INSTALLER_PREFIX: &str = "Elves-";
const INSTALLER_SUFFIX: &str = "-windows-x64-setup.exe";
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(100);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Installer {
    pub name: String,
    pub url: Url,
    pub size: u64,
    pub sha256: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Release {
    pub version: Version,
    pub page: Url,
    pub installer: Option<Installer>,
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
        let name = format!("{INSTALLER_PREFIX}{version}{INSTALLER_SUFFIX}");
        let installer = value["assets"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|asset| asset["name"] == name)
            .map(|asset| -> anyhow::Result<Installer> {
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
                Ok(Installer {
                    name,
                    url,
                    size,
                    sha256,
                })
            })
            .transpose()?;
        Ok(Self {
            version,
            page,
            installer,
        })
    }

    pub fn newer_than(&self, current: &str) -> anyhow::Result<bool> {
        Ok(self.version > Version::parse(current)?)
    }

    /// 从 GitHub `/releases` 列表 JSON 中过滤草稿、预发布与 `android-*` 独立发行版，
    /// 选取版本号最高的有效桌面端正式发行版；单个无效条目不影响其余合法条目。
    pub fn parse_latest_desktop_from_list(value: &Value) -> anyhow::Result<Option<Self>> {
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
            if let Ok(parsed) = Self::parse(row)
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

/// 从规范文件名 `Elves-<version>-windows-x64-setup.exe` 中解析版本号。
pub fn parse_installer_version(file_name: &str) -> Option<Version> {
    let raw = file_name
        .strip_prefix(INSTALLER_PREFIX)?
        .strip_suffix(INSTALLER_SUFFIX)?;
    Version::parse(raw).ok()
}

fn check_client() -> anyhow::Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .https_only(true)
        .user_agent(format!("Elves/{}", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(20))
        .build()?)
}

fn download_client() -> anyhow::Result<reqwest::Client> {
    // 弱网下载安装包改用连接超时 15s + 单块空闲读超时 30s，只要字节持续流入就不因固定总时长被误掐断。
    Ok(reqwest::Client::builder()
        .https_only(true)
        .user_agent(format!("Elves/{}", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(30))
        .build()?)
}

async fn fetch_json_bounded(
    client: &reqwest::Client,
    url: &str,
    max_bytes: usize,
) -> anyhow::Result<Option<Value>> {
    let response = client
        .get(url)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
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

pub async fn check() -> anyhow::Result<Option<Release>> {
    let client = check_client()?;
    if let Some(latest_json) = fetch_json_bounded(&client, RELEASE_API, 1024 * 1024).await? {
        let is_android_tag = latest_json["tag_name"]
            .as_str()
            .is_some_and(|tag| tag.to_ascii_lowercase().starts_with("android-"));
        if !is_android_tag && latest_json["draft"] != true && latest_json["prerelease"] != true {
            return Ok(Some(Release::parse(&latest_json)?));
        }
    }
    // 若 /releases/latest 命中 Android 独立发行版或返回 404，回落查询发行版列表筛选最新桌面正式版。
    let Some(list_json) =
        fetch_json_bounded(&client, RELEASES_LIST_API, MAX_RELEASE_LIST_BYTES).await?
    else {
        return Ok(None);
    };
    Release::parse_latest_desktop_from_list(&list_json)
}

/// 复验本地缓存目录中是否已存在指定版本的完整安装包（非符号链接 + 大小一致 + PE `MZ` 头 + SHA-256 一致）。
/// 若本地同名文件已损坏或被篡改则自动删除并返回 `None`，避免误启动失效文件。
pub fn verify_cached_installer(installer: &Installer, directory: &Path) -> Option<PathBuf> {
    let expected = installer.sha256.as_deref()?;
    let target = directory.join(&installer.name);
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
    let mut header = [0u8; 2];
    let mut header_filled = 0usize;
    let mut buffer = [0u8; 64 * 1024];
    loop {
        match file.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => {
                if header_filled < 2 {
                    let take = (2 - header_filled).min(n);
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
        || header_filled < 2
        || &header != b"MZ"
        || format!("{:x}", digest.finalize()) != expected
    {
        let _ = std::fs::remove_file(&target);
        return None;
    }
    Some(target)
}

/// 清理 `~/.elves/desktop/updates/` 下的历史安装包与残留临时文件：
/// - 删除所有 `version <= current_version` 的旧安装包（安装完成后新版启动自动清理）；
/// - 若指定 `keep_version`，同时删除其他版本安装包，确保目录中最多只保留 1 份最新待装包；
/// - 清理残留 `.tmp*` 临时文件（启动清理时直接清理，运行中仅清理超 5 分钟的陈旧临时文件）；
/// - 若某文件正被退出中的安装向导短暂占用，静默跳过并在下次检查/启动补删。
pub fn cleanup_obsolete_installers(
    directory: &Path,
    current_version: &Version,
    keep_version: Option<&Version>,
    clean_all_temp_files: bool,
) -> usize {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return 0;
    };
    let mut removed = 0usize;
    let stale_cutoff = Duration::from_secs(5 * 60);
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
        if let Some(version) = parse_installer_version(&name) {
            let obsolete_by_current = version <= *current_version;
            let obsolete_by_newer = keep_version.is_some_and(|keep| version != *keep);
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
    download_with_client(installer, directory, download_client()?, on_progress).await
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
        size == installer.size && format!("{:x}", digest.finalize()) == *expected,
        "安装包校验失败，请重试更新"
    );
    output.as_file_mut().rewind()?;
    let mut signature = [0; 2];
    output.as_file_mut().read_exact(&mut signature)?;
    ensure!(&signature == b"MZ", "下载文件不是 Windows 安装程序");
    output.as_file().sync_all()?;
    let target = directory.join(&installer.name);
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

/// 启动本地已校验的 Windows NSIS 图形安装程序，并经统一桌面唤醒引擎将安装向导置前显示。
/// 用户要求（2026-12-08）：下载完成后自动打开的安装包必须显示在电脑前台（即使用户下载期间已切往其他窗口）；
/// 改用 `elves_core::desktop_launch::start_visible_app`（`ShellExecuteExW SW_SHOWNORMAL` + 启动前窗口快照与前台激活），
/// 并在独立线程等待最长 8 秒以覆盖 Windows Defender 冷扫与 NSIS 固实 LZMA 自解压延迟，窗口一出现立即置前返回。
pub fn launch_installer(path: &Path) -> anyhow::Result<()> {
    let meta = std::fs::symlink_metadata(path)
        .with_context(|| format!("找不到安装包：{}", path.display()))?;
    ensure!(meta.file_type().is_file(), "安装包路径无效");
    let is_exe = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"));
    ensure!(is_exe, "安装包必须是 Windows 可执行程序");

    #[cfg(windows)]
    {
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
    #[cfg(not(windows))]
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
        let parsed = Release::parse(&value).unwrap();
        assert!(parsed.newer_than("1.0.0").unwrap());
        assert!(!parsed.newer_than("1.3.0").unwrap());

        let mut android = release();
        android["tag_name"] = json!("android-v1.2.0");
        assert!(Release::parse(&android).is_err());

        // 发行版列表中若 Android 独立版排在最前，应自动跳过并选中最高版本的桌面正式版
        let mut older_desktop = release();
        older_desktop["tag_name"] = json!("v1.1.0");
        older_desktop["html_url"] = json!("https://github.com/junxin367/Elves/releases/tag/v1.1.0");
        older_desktop["assets"][0]["name"] = json!("Elves-1.1.0-windows-x64-setup.exe");
        older_desktop["assets"][0]["browser_download_url"] = json!("https://github.com/junxin367/Elves/releases/download/v1.1.0/Elves-1.1.0-windows-x64-setup.exe");
        let list = json!([android, older_desktop, release()]);
        let picked = Release::parse_latest_desktop_from_list(&list)
            .unwrap()
            .unwrap();
        assert_eq!(picked.version, Version::parse("1.2.0").unwrap());

        value["assets"][0].as_object_mut().unwrap().remove("digest");
        assert!(
            Release::parse(&value)
                .unwrap()
                .installer
                .unwrap()
                .sha256
                .is_none()
        );
        value["assets"][0]["digest"] = json!("sha256:bad");
        assert!(Release::parse(&value).is_err());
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
            assert!(Release::parse(&value).is_err(), "{url}");
        }
        let mut value = release();
        value["assets"][0]["size"] = json!(MAX_INSTALLER_BYTES + 1);
        assert!(Release::parse(&value).is_err());
    }

    #[test]
    fn cached_installer_verification_reuses_valid_and_purges_corrupted_file() {
        let directory = tempfile::tempdir().unwrap();
        let body = b"MZ-valid-installer-payload".to_vec();
        let sha = format!("{:x}", Sha256::digest(&body));
        let asset = Installer {
            name: "Elves-0.2.0-windows-x64-setup.exe".into(),
            url: Url::parse("https://github.com/junxin367/Elves/releases/download/v0.2.0/Elves-0.2.0-windows-x64-setup.exe").unwrap(),
            size: body.len() as u64,
            sha256: Some(sha),
        };
        let path = directory.path().join(&asset.name);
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

        // 启动清理（当前版本已升级为 0.2.0）：删除 <= 0.2.0 与临时文件，保留 0.3.0 与无关文件
        let current = Version::parse("0.2.0").unwrap();
        let removed = cleanup_obsolete_installers(directory.path(), &current, None, true);
        assert_eq!(removed, 3);
        assert!(!old_installed.exists());
        assert!(!same_installed.exists());
        assert!(!stale_tmp.exists());
        assert!(newer_pending.exists());
        assert!(unrelated.exists());

        // 下载更高版本 0.4.0 后指定 keep=0.4.0：同步删除 0.3.0，只留 0.4.0
        let newest = directory.path().join("Elves-0.4.0-windows-x64-setup.exe");
        std::fs::write(&newest, b"MZ-stub").unwrap();
        let keep = Version::parse("0.4.0").unwrap();
        let removed_old_pending =
            cleanup_obsolete_installers(directory.path(), &current, Some(&keep), false);
        assert_eq!(removed_old_pending, 1);
        assert!(!newer_pending.exists());
        assert!(newest.exists());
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
                assert!(events.iter().any(|ev| !ev.verifying && ev.downloaded_bytes == 0));
                assert!(events.iter().any(|ev| ev.verifying && ev.downloaded_bytes == body.len() as u64));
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
}
