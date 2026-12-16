use std::collections::HashMap;
use std::io::{Read, Write};
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, RwLock,
    atomic::{AtomicBool, AtomicU64, Ordering},
};
use std::time::Duration;

use anyhow::{Context, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;

// 用户要求与 Android 一样校验并缓存公开网页资源；单文件 12MiB、整包 32MiB、最多 512 项，与 Android 清单限制同步。
const MAX_FILE: usize = 12 * 1024 * 1024;
const MAX_TOTAL: u64 = 32 * 1024 * 1024;
const MAX_MANIFEST: usize = 1024 * 1024;
const BUILTIN: &str = "builtin";
// 内置回退直接引用 elves_assets 单一真相源，与 crates/elves-harness/src/http_api.rs 严格同源，
// 避免首启 builtin 快照在后台核对时因 header 字符串格式漂移误触发无意义落盘。
const DEFAULT_HEADERS: &str = elves_assets::DEFAULT_SECURITY_HEADERS_RAW;

// 兼容旧服务页面的 PWA 检测：此 WebView 已由原生接管资源，不再注册另一套 Service Worker。
// 所有 frame（含同源子 frame）统一移除 Service Worker API，防止子 frame 绕过并注册面向远程 PWA 的 /sw.js
// 导致本机独立预览页 /file-preview.html 被 SW 拦截为 403；顶层窗口额外暴露原生缓存标记。
// Cookie、localStorage、IndexedDB 及已登录设备保持原状。
// 由 WebviewBuilder::initialization_script 在建窗阶段前置注入，Windows 与 macOS 共用同一真相源。
pub const CACHE_BOOTSTRAP: &str = r#"(() => {
  try { delete Navigator.prototype.serviceWorker; } catch {}
  if ("serviceWorker" in navigator) {
    try {
      Object.defineProperty(Navigator.prototype, "serviceWorker", { value: undefined, configurable: true });
    } catch {}
  }
  if (window.top !== window) return;
  Object.defineProperty(window, "__ELVES_NATIVE_RESOURCES__", {value: Object.freeze({version:1})});
})();"#;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub schema_version: u32,
    pub min_shell_version: u32,
    pub revision: u64,
    pub version: String,
    pub files: Vec<Resource>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Resource {
    pub path: String,
    pub content_type: String,
    pub size: u64,
    pub sha256: String,
}

fn hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn valid_path(path: &str) -> bool {
    path == "/"
        || path.starts_with('/')
            && !path.ends_with('/')
            && path
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"/._-".contains(&byte))
            && path
                .split('/')
                .skip(1)
                .all(|part| !part.is_empty() && !matches!(part, "." | ".."))
            && path != "/api"
            && !path.starts_with("/api/")
            && !matches!(
                path,
                "/app-resources.json" | "/cache-recovery.html" | "/cache-recovery.js"
            )
}
fn manifest_version(files: &[Resource]) -> String {
    let mut digest = Sha256::new();
    for file in files {
        for field in [file.path.as_bytes(), file.content_type.as_bytes()] {
            digest.update((field.len() as u64).to_be_bytes());
            digest.update(field);
        }
        digest.update(file.size.to_be_bytes());
        digest.update((file.sha256.len() as u64).to_be_bytes());
        digest.update(file.sha256.as_bytes());
    }
    format!("{:x}", digest.finalize())
}

impl Manifest {
    pub fn parse(bytes: &[u8]) -> anyhow::Result<Self> {
        ensure!(bytes.len() <= MAX_MANIFEST, "网页资源清单过大");
        let value: Self = serde_json::from_slice(bytes).context("网页资源清单格式无效")?;
        value.validate()?;
        Ok(value)
    }
    fn validate(&self) -> anyhow::Result<()> {
        ensure!(
            self.schema_version == 1 && self.min_shell_version == 1 && self.revision > 0,
            "网页资源协议不兼容，请更新客户端"
        );
        ensure!(
            elves_core::is_hex_len(&self.version, 64, true)
                && !self.files.is_empty()
                && self.files.len() <= 512,
            "网页资源清单版本或数量无效"
        );
        let mut previous = "";
        let mut total = 0_u64;
        for file in &self.files {
            ensure!(
                valid_path(&file.path)
                    && file.path.as_str() > previous
                    && elves_core::is_hex_len(&file.sha256, 64, true)
                    && file.size <= MAX_FILE as u64
                    && matches!(
                        file.content_type.as_str(),
                        "text/html; charset=utf-8"
                            | "text/css; charset=utf-8"
                            | "application/javascript; charset=utf-8"
                            | "application/json; charset=utf-8"
                            | "application/manifest+json; charset=utf-8"
                            | "image/png"
                            | "image/svg+xml"
                    ),
                "网页资源清单包含无效或保留条目"
            );
            previous = &file.path;
            total = total.checked_add(file.size).context("网页资源总大小无效")?;
        }
        ensure!(
            total <= MAX_TOTAL && self.files[0].path == "/",
            "网页资源缺少首页或超过大小限制"
        );
        ensure!(
            manifest_version(&self.files) == self.version,
            "网页资源清单摘要不匹配"
        );
        Ok(())
    }
}

/// 零拷贝静态内嵌资源或磁盘/网络下载的堆拥有字节，避免桌面端启动时把 11+ MiB 内嵌网页全量拷贝到堆上。
#[derive(Clone, Debug)]
pub enum CachedBytes {
    Static(&'static [u8]),
    Owned(Arc<[u8]>),
}

impl CachedBytes {
    pub fn as_slice(&self) -> &[u8] {
        match self {
            Self::Static(slice) => slice,
            Self::Owned(arc) => arc.as_ref(),
        }
    }
    pub fn is_empty(&self) -> bool {
        self.as_slice().is_empty()
    }
    pub fn len(&self) -> usize {
        self.as_slice().len()
    }
}

impl Deref for CachedBytes {
    type Target = [u8];
    fn deref(&self) -> &Self::Target {
        self.as_slice()
    }
}

impl AsRef<[u8]> for CachedBytes {
    fn as_ref(&self) -> &[u8] {
        self.as_slice()
    }
}

impl From<&'static [u8]> for CachedBytes {
    fn from(value: &'static [u8]) -> Self {
        Self::Static(value)
    }
}

impl From<Arc<[u8]>> for CachedBytes {
    fn from(value: Arc<[u8]>) -> Self {
        Self::Owned(value)
    }
}

impl From<Vec<u8>> for CachedBytes {
    fn from(value: Vec<u8>) -> Self {
        Self::Owned(Arc::from(value))
    }
}

fn build_entry_index(files: &[Resource]) -> HashMap<String, usize> {
    files
        .iter()
        .enumerate()
        .map(|(index, entry)| (entry.path.clone(), index))
        .collect()
}

#[derive(Clone)]
struct Snapshot {
    manifest: Arc<Manifest>,
    files: HashMap<String, CachedBytes>,
    entry_index: Arc<HashMap<String, usize>>,
    headers: String,
}

impl Snapshot {
    fn new(manifest: Manifest, files: HashMap<String, CachedBytes>, headers: String) -> Self {
        let entry_index = Arc::new(build_entry_index(&manifest.files));
        Self {
            manifest: Arc::new(manifest),
            files,
            entry_index,
            headers,
        }
    }
    fn matches(&self, resource: &Resource) -> Option<CachedBytes> {
        let &index = self.entry_index.get(&resource.path)?;
        if self.manifest.files.get(index) != Some(resource) {
            return None;
        }
        self.files.get(&resource.path).cloned()
    }
    fn bundled() -> Self {
        // 与 Harness 共用同一内嵌资源表，直接复用 elves-assets 编译期预计算的 SHA-256 与清单摘要，
        // 零堆拷贝、零启动期全量 SHA-256 计算。
        let mut files = HashMap::with_capacity(elves_assets::web_asset_entries().len());
        let mut entry_index = HashMap::with_capacity(elves_assets::web_asset_entries().len());
        let entries: Vec<_> = elves_assets::web_asset_entries()
            .iter()
            .enumerate()
            .map(|(idx, entry)| {
                files.insert(entry.path.to_owned(), CachedBytes::Static(entry.bytes));
                entry_index.insert(entry.path.to_owned(), idx);
                Resource {
                    path: entry.path.into(),
                    content_type: entry.content_type.into(),
                    size: entry.bytes.len() as u64,
                    sha256: entry.sha256.into(),
                }
            })
            .collect();
        let manifest = Manifest {
            schema_version: 1,
            min_shell_version: 1,
            revision: elves_assets::resource_revision(),
            version: elves_assets::web_assets_manifest_version().into(),
            files: entries,
        };
        #[cfg(debug_assertions)]
        manifest.validate().expect("invalid built-in web resources");
        Self {
            manifest: Arc::new(manifest),
            files,
            entry_index: Arc::new(entry_index),
            headers: DEFAULT_HEADERS.into(),
        }
    }
    fn with_headers(&self, headers: &str) -> Arc<Self> {
        Arc::new(Self {
            manifest: self.manifest.clone(),
            files: self.files.clone(),
            entry_index: self.entry_index.clone(),
            headers: headers.into(),
        })
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct Index {
    schema: u8,
    origin: String,
    active: String,
    previous: Option<String>,
    headers: String,
}

#[derive(Clone)]
struct Session {
    origin: String,
    epoch: u64,
    current: Arc<Snapshot>,
    next: Arc<RwLock<Arc<Snapshot>>>,
}

pub struct CachedResponse {
    pub bytes: CachedBytes,
    pub headers: String,
}

#[derive(Serialize)]
pub struct CacheInfo {
    pub status: &'static str,
    pub version: Option<String>,
    pub message: &'static str,
}

pub struct ResourceCache {
    directory: PathBuf,
    builtin: Arc<Snapshot>,
    session: RwLock<Option<Session>>,
    epoch: AtomicU64,
    enabled: AtomicBool,
    busy: AtomicBool,
    update_failed: AtomicBool,
    update_lock: Arc<tokio::sync::Mutex<()>>,
    network: reqwest::Client,
    loopback: reqwest::Client,
}

fn client(no_proxy: bool) -> anyhow::Result<reqwest::Client> {
    let builder = reqwest::Client::builder()
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(4))
        .timeout(Duration::from_secs(30))
        .user_agent(concat!("ElvesRemote/", env!("CARGO_PKG_VERSION")));
    Ok(if no_proxy {
        builder.no_proxy()
    } else {
        builder
    }
    .build()?)
}

fn loopback(url: &Url) -> bool {
    matches!(url.host(), Some(url::Host::Domain("localhost")))
        || matches!(url.host(), Some(url::Host::Ipv4(ip)) if ip.is_loopback())
        || matches!(url.host(), Some(url::Host::Ipv6(ip)) if ip.is_loopback())
}

fn desktop_workspace_headers(headers: &str, preview_port: Option<u16>) -> String {
    headers
        .split("\r\n")
        .map(|line| {
            let Some((name, policy)) = line.split_once(':') else {
                return line.to_owned();
            };
            if !name.eq_ignore_ascii_case("content-security-policy") {
                return line.to_owned();
            }
            let policy = policy
                .split(';')
                .map(|directive| {
                    let sources: Vec<_> = directive.split_ascii_whitespace().collect();
                    let mut value = directive.to_owned();
                    if sources
                        .first()
                        .is_some_and(|name| name.eq_ignore_ascii_case("connect-src"))
                    {
                        for source in ["ipc:", "http://ipc.localhost", "https://ipc.localhost"] {
                            if !sources.contains(&source) {
                                value.push(' ');
                                value.push_str(source);
                            }
                        }
                    }
                    value
                })
                .collect::<Vec<_>>()
                .join(";");
            // OPT-018：复用 elves_assets 唯一真源，仅对本机桌面主文档（`/` 与 `/file-preview.html`）
            // 补充当前端口的隔离预览 `frame-src`，确保原生缓存命中时与 Harness 响应头策略严格一致。
            let policy = match preview_port {
                Some(port) => elves_assets::desktop_html_preview_csp(&policy, port),
                None => policy,
            };
            format!("{name}:{policy}")
        })
        .collect::<Vec<_>>()
        .join("\r\n")
}

fn response_headers(response: &reqwest::Response) -> String {
    let mut headers = String::new();
    for &(name, _) in elves_assets::DEFAULT_SECURITY_HEADERS {
        if let Some(value) = response
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .filter(|value| value.len() <= 8192 && !value.contains(['\r', '\n']))
        {
            headers.push_str(&format!("{name}: {value}\r\n"));
        }
    }
    if headers.is_empty() {
        DEFAULT_HEADERS.into()
    } else {
        headers
    }
}

async fn request(
    client: &reqwest::Client,
    url: Url,
    limit: usize,
) -> anyhow::Result<(Vec<u8>, String)> {
    let request = client
        .get(url)
        .header("skip_zrok_interstitial", "1")
        .header("ngrok-skip-browser-warning", "true")
        .header("Accept-Encoding", "gzip");
    let mut response = request.send().await?;
    ensure!(response.status().is_success(), "无法取得网页资源");
    let encoded_limit = limit.saturating_add(64 * 1024);
    ensure!(
        response
            .content_length()
            .is_none_or(|size| size <= encoded_limit as u64),
        "网页资源响应过大"
    );
    let gzip = match response
        .headers()
        .get("content-encoding")
        .and_then(|value| value.to_str().ok())
    {
        None | Some("identity") => false,
        Some("gzip") => true,
        _ => anyhow::bail!("网页资源编码不受支持"),
    };
    let headers = response_headers(&response);
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            bytes.len().saturating_add(chunk.len()) <= encoded_limit,
            "网页资源响应过大"
        );
        bytes.extend_from_slice(&chunk);
    }
    if gzip {
        let mut decoded = Vec::new();
        flate2::read::GzDecoder::new(bytes.as_slice())
            .take(limit as u64 + 1)
            .read_to_end(&mut decoded)?;
        bytes = decoded;
    }
    ensure!(bytes.len() <= limit, "解压后的网页资源响应过大");
    Ok((bytes, headers))
}

pub async fn fetch_manifest(
    client: &reqwest::Client,
    origin: &Url,
) -> anyhow::Result<(Manifest, String)> {
    let (bytes, headers) =
        request(client, origin.join("app-resources.json")?, MAX_MANIFEST).await?;
    Ok((Manifest::parse(&bytes)?, headers))
}

fn write_json(path: &Path, value: &impl Serialize) -> anyhow::Result<()> {
    let parent = path.parent().context("网页缓存目录无效")?;
    std::fs::create_dir_all(parent)?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    serde_json::to_writer(&mut temporary, value)?;
    temporary.flush()?;
    temporary.as_file().sync_all()?;
    temporary.persist(path).map_err(|error| error.error)?;
    Ok(())
}

fn read_limited(path: &Path, limit: usize) -> anyhow::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    std::fs::File::open(path)?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= limit, "网页缓存文件超过限制");
    Ok(bytes)
}

fn valid_headers(headers: &str) -> bool {
    headers.len() <= 40 * 1024
        && headers
            .split("\r\n")
            .filter(|line| !line.is_empty())
            .all(|line| {
                !line.contains('\n')
                    && !line.contains('\r')
                    && line.split_once(": ").is_some_and(|(name, _)| {
                        matches!(
                            name.to_ascii_lowercase().as_str(),
                            "content-security-policy"
                                | "x-frame-options"
                                | "x-content-type-options"
                                | "referrer-policy"
                        )
                    })
            })
}

fn remove_version(root: &Path, version: &str) -> anyhow::Result<()> {
    ensure!(
        elves_core::is_hex_len(version, 64, true),
        "缓存清理目标无效"
    );
    let target = root.join(version);
    let info = std::fs::symlink_metadata(&target)?;
    ensure!(!info.file_type().is_symlink(), "缓存目录不能是链接");
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(
            info.file_attributes() & 0x400 == 0,
            "缓存目录不能是重解析点"
        );
    }
    // Windows 递归清理前核对最终绝对路径，只删除此服务缓存目录内的摘要版本，不接触设置、登录与其他目录。
    ensure!(
        target.canonicalize()?.parent() == Some(root.canonicalize()?.as_path()),
        "缓存清理目标越界"
    );
    std::fs::remove_dir_all(target)?;
    Ok(())
}

impl ResourceCache {
    pub fn new(directory: PathBuf) -> anyhow::Result<Arc<Self>> {
        Ok(Arc::new(Self {
            directory,
            builtin: Arc::new(Snapshot::bundled()),
            session: RwLock::new(None),
            epoch: AtomicU64::new(0),
            enabled: AtomicBool::new(false),
            busy: AtomicBool::new(false),
            update_failed: AtomicBool::new(false),
            update_lock: Arc::new(tokio::sync::Mutex::new(())),
            network: client(false)?,
            loopback: client(true)?,
        }))
    }
    pub fn fork_view(&self, url: &Url) -> Arc<Self> {
        // 独立窗口共用已校验候选及下载锁，当前资源和忙碌状态各自保存；新窗口导航不能混换主窗口正在使用的资源。
        let session = self
            .session
            .read()
            .unwrap()
            .clone()
            .filter(|session| session.origin == url.origin().ascii_serialization());
        let epoch = session.as_ref().map_or(0, |session| session.epoch);
        Arc::new(Self {
            directory: self.directory.clone(),
            builtin: self.builtin.clone(),
            session: RwLock::new(session),
            epoch: AtomicU64::new(epoch),
            enabled: AtomicBool::new(self.enabled.load(Ordering::SeqCst)),
            busy: AtomicBool::new(false),
            update_failed: AtomicBool::new(false),
            update_lock: self.update_lock.clone(),
            network: self.network.clone(),
            loopback: self.loopback.clone(),
        })
    }
    pub fn enable(&self) {
        self.enabled.store(true, Ordering::SeqCst);
    }
    pub fn set_busy(&self, value: bool) {
        self.busy.store(value, Ordering::SeqCst);
    }
    pub fn is_busy(&self) -> bool {
        self.busy.load(Ordering::SeqCst)
    }
    fn origin_root(&self, origin: &str) -> PathBuf {
        self.directory.join(hex(origin.as_bytes()))
    }
    fn http(&self, url: &Url) -> &reqwest::Client {
        if loopback(url) {
            &self.loopback
        } else {
            &self.network
        }
    }
    fn index(&self, origin: &str) -> Option<Index> {
        let bytes = read_limited(&self.origin_root(origin).join("index.json"), 128 * 1024).ok()?;
        let value: Index = serde_json::from_slice(&bytes).ok()?;
        (value.schema == 1
            && value.origin == origin
            && valid_headers(&value.headers)
            && (value.active == BUILTIN || elves_core::is_hex_len(&value.active, 64, true))
            && value
                .previous
                .as_deref()
                .is_none_or(|id| id == BUILTIN || elves_core::is_hex_len(id, 64, true)))
        .then_some(value)
    }
    #[cfg(test)]
    fn load(&self, origin: &str, version: &str, headers: &str) -> anyhow::Result<Arc<Snapshot>> {
        self.load_with_min_revision(origin, version, headers, None)
    }
    fn load_with_min_revision(
        &self,
        origin: &str,
        version: &str,
        headers: &str,
        min_revision: Option<u64>,
    ) -> anyhow::Result<Arc<Snapshot>> {
        if version == BUILTIN || version == self.builtin.manifest.version {
            return Ok(self.builtin.with_headers(headers));
        }
        ensure!(
            elves_core::is_hex_len(version, 64, true),
            "网页缓存版本无效"
        );
        let root = self.origin_root(origin).join(version);
        let manifest = Manifest::parse(&read_limited(&root.join("manifest.json"), MAX_MANIFEST)?)?;
        ensure!(manifest.version == version, "网页缓存清单身份不匹配");
        // 版本升级后内置资源 revision 已高于磁盘旧缓存时直接跳过读盘与逐文件 SHA-256 校验。
        if min_revision.is_some_and(|min| manifest.revision < min) {
            anyhow::bail!("磁盘网页缓存早于当前内置版本");
        }
        let mut files = HashMap::with_capacity(manifest.files.len());
        for (position, entry) in manifest.files.iter().enumerate() {
            // 文件使用短序号名，完整 SHA-256 留在清单中校验，避免 Windows 用户目录叠加三层摘要后超长。
            let bytes = read_limited(
                &root.join(format!("{position:03}.bin")),
                entry.size as usize,
            )?;
            ensure!(
                bytes.len() as u64 == entry.size && hex(&bytes) == entry.sha256,
                "网页缓存内容损坏"
            );
            files.insert(entry.path.clone(), CachedBytes::from(bytes));
        }
        Ok(Arc::new(Snapshot::new(manifest, files, headers.into())))
    }
    pub async fn prepare(
        self: &Arc<Self>,
        url: &Url,
        previously_connected: bool,
    ) -> anyhow::Result<()> {
        if !self.enabled.load(Ordering::SeqCst) {
            return Ok(());
        }
        crate::settings::normalize_server_url(url.as_str())?;
        let origin = url.origin().ascii_serialization();
        let epoch = self.epoch.fetch_add(1, Ordering::SeqCst) + 1;
        self.busy.store(false, Ordering::SeqCst);
        let mut fresh = None;
        let cache_for_index = self.clone();
        let origin_for_index = origin.clone();
        let loaded_from_disk = tokio::task::spawn_blocking(move || {
            let index = cache_for_index.index(&origin_for_index)?;
            let min_rev = Some(cache_for_index.builtin.manifest.revision);
            let cached = cache_for_index
                .load_with_min_revision(&origin_for_index, &index.active, &index.headers, min_rev)
                .ok()
                .or_else(|| {
                    index.previous.as_deref().and_then(|id| {
                        cache_for_index
                            .load_with_min_revision(&origin_for_index, id, &index.headers, min_rev)
                            .ok()
                    })
                });
            let snapshot = cached
                .filter(|value| {
                    value.manifest.revision >= cache_for_index.builtin.manifest.revision
                })
                .unwrap_or_else(|| cache_for_index.builtin.with_headers(&index.headers));
            Some((index, snapshot))
        })
        .await
        .ok()
        .flatten();
        let (index, snapshot) = if let Some(pair) = loaded_from_disk {
            pair
        } else {
            // 首次地址必须经过公开清单验证，不能把输错地址或其他网站伪装成已连接；之后优先本地打开，不重复点连接。
            let fetched = if previously_connected {
                None
            } else {
                Some(
                    fetch_manifest(self.http(url), url)
                        .await
                        .context("无法确认远程服务地址，请检查服务是否启动")?,
                )
            };
            let headers = fetched
                .as_ref()
                .map(|(_, headers)| headers.clone())
                .unwrap_or_else(|| DEFAULT_HEADERS.into());
            let index = Index {
                schema: 1,
                origin: origin.clone(),
                active: BUILTIN.into(),
                previous: None,
                headers,
            };
            write_json(&self.origin_root(&origin).join("index.json"), &index)?;
            fresh = fetched;
            let snapshot = self.builtin.with_headers(&index.headers);
            (index, snapshot)
        };
        let _ = index;
        ensure!(self.epoch.load(Ordering::SeqCst) == epoch, "连接已切换");
        *self.session.write().unwrap() = Some(Session {
            origin: origin.clone(),
            epoch,
            current: snapshot.clone(),
            next: Arc::new(RwLock::new(snapshot)),
        });
        let cache = self.clone();
        let url = url.clone();
        // 本机回环入口已有匹配内置快照且非首次握手获取新清单时，错峰 8 秒再做后台更新检查，避免与冷启动首屏抢 CPU。
        let defer_initial_update = fresh.is_none() && loopback(&url);
        tokio::spawn(async move {
            let mut first = fresh;
            if defer_initial_update {
                tokio::time::sleep(Duration::from_secs(8)).await;
                if cache.epoch.load(Ordering::SeqCst) != epoch {
                    return;
                }
            }
            loop {
                let _ = cache.update(&url, epoch, first.take()).await;
                tokio::time::sleep(Duration::from_secs(5 * 60)).await;
                if cache.epoch.load(Ordering::SeqCst) != epoch {
                    break;
                }
            }
        });
        Ok(())
    }
    async fn idle(&self, epoch: u64) -> anyhow::Result<()> {
        while self.busy.load(Ordering::SeqCst) {
            ensure!(self.epoch.load(Ordering::SeqCst) == epoch, "连接已切换");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        ensure!(self.epoch.load(Ordering::SeqCst) == epoch, "连接已切换");
        Ok(())
    }
    async fn update(
        &self,
        url: &Url,
        epoch: u64,
        fetched: Option<(Manifest, String)>,
    ) -> anyhow::Result<()> {
        let Ok(_guard) = self.update_lock.try_lock() else {
            return Ok(());
        };
        let result = self.update_inner(url, epoch, fetched).await;
        if self.epoch.load(Ordering::SeqCst) == epoch {
            self.update_failed.store(result.is_err(), Ordering::SeqCst);
        }
        result
    }
    async fn update_inner(
        &self,
        url: &Url,
        epoch: u64,
        fetched: Option<(Manifest, String)>,
    ) -> anyhow::Result<()> {
        self.idle(epoch).await?;
        let (manifest, headers) = match fetched {
            Some(value) => value,
            None => fetch_manifest(self.http(url), url).await?,
        };
        let origin = url.origin().ascii_serialization();
        let old = self
            .session
            .read()
            .unwrap()
            .as_ref()
            .filter(|session| session.epoch == epoch && session.origin == origin)
            .map(|session| session.next.read().unwrap().clone())
            .context("连接已切换")?;
        if manifest.revision < old.manifest.revision {
            return Ok(());
        }
        if manifest.version == old.manifest.version {
            let disk_index_needs_builtin_cleanup = manifest.version
                == self.builtin.manifest.version
                && self
                    .index(&origin)
                    .is_some_and(|index| index.active != BUILTIN);
            if old.headers != headers
                || old.manifest.revision < manifest.revision
                || disk_index_needs_builtin_cleanup
            {
                let snapshot = Arc::new(Snapshot::new(manifest, old.files.clone(), headers));
                self.persist(&origin, &snapshot)?;
                if let Some(session) = self
                    .session
                    .write()
                    .unwrap()
                    .as_mut()
                    .filter(|value| value.epoch == epoch)
                {
                    *session.next.write().unwrap() = snapshot;
                }
            }
            return Ok(());
        }
        let mut files = HashMap::with_capacity(manifest.files.len());
        for entry in &manifest.files {
            self.idle(epoch).await?;
            let bytes =
                if let Some(bytes) = old.matches(entry).or_else(|| self.builtin.matches(entry)) {
                    bytes
                } else {
                    let target = url.join(&entry.path)?;
                    let (bytes, _) = request(self.http(url), target, entry.size as usize).await?;
                    ensure!(
                        bytes.len() as u64 == entry.size && hex(&bytes) == entry.sha256,
                        "网页资源摘要不匹配"
                    );
                    CachedBytes::from(bytes)
                };
            files.insert(entry.path.clone(), bytes);
        }
        self.idle(epoch).await?;
        let snapshot = Arc::new(Snapshot::new(manifest, files, headers));
        self.persist(&origin, &snapshot)?;
        if let Some(session) = self
            .session
            .write()
            .unwrap()
            .as_mut()
            .filter(|session| session.epoch == epoch)
        {
            // 完整候选仅供下次导航使用；正在阅读/发送的页面不热切换脚本，不自动刷新或重发任何请求。
            *session.next.write().unwrap() = snapshot;
        }
        Ok(())
    }
    fn persist(&self, origin: &str, snapshot: &Snapshot) -> anyhow::Result<()> {
        let root = self.origin_root(origin);
        std::fs::create_dir_all(&root)?;
        let is_builtin = snapshot.manifest.version == self.builtin.manifest.version;
        let active_id = if is_builtin {
            BUILTIN.to_string()
        } else {
            let staging = tempfile::Builder::new()
                .prefix(".candidate-")
                .tempdir_in(&root)?;
            for (position, entry) in snapshot.manifest.files.iter().enumerate() {
                std::fs::write(
                    staging.path().join(format!("{position:03}.bin")),
                    &snapshot.files[&entry.path],
                )?;
            }
            write_json(
                &staging.path().join("manifest.json"),
                snapshot.manifest.as_ref(),
            )?;
            let version = &snapshot.manifest.version;
            if root.join(version).exists() {
                remove_version(&root, version)?;
            }
            std::fs::rename(staging.path(), root.join(version))?;
            version.clone()
        };
        let old = self.index(origin);
        let previous = if is_builtin {
            // 与内嵌包完全一致时无需保留旧磁盘副本目录，释放升级残留磁盘空间。
            None
        } else {
            old.as_ref()
                .and_then(|index| {
                    if index.active == active_id {
                        index.previous.clone()
                    } else {
                        Some(index.active.clone())
                    }
                })
                .filter(|id| id != &active_id)
        };
        let index = Index {
            schema: 1,
            origin: origin.into(),
            active: active_id,
            previous,
            headers: snapshot.headers.clone(),
        };
        write_json(&root.join("index.json"), &index)?;
        // 只保留当前和上一份完整服务资源；内置包留在 EXE 中，更新失败仍可回退。
        for entry in std::fs::read_dir(&root)?.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if elves_core::is_hex_len(&name, 64, true)
                && name != index.active
                && index.previous.as_deref() != Some(&name)
            {
                let _ = remove_version(&root, &name);
            }
        }
        Ok(())
    }
    pub fn begin_navigation(&self, url: &Url) {
        if let Some(session) = self
            .session
            .write()
            .unwrap()
            .as_mut()
            .filter(|value| value.origin == url.origin().ascii_serialization())
        {
            session.current = session.next.read().unwrap().clone();
            self.busy.store(false, Ordering::SeqCst);
        }
    }
    /// 大小写不敏感匹配主机隧道域名后缀，与 `tunnel_header` 完全对齐，确保快筛相对 `Url::parse` 无假阴性。
    fn host_matches_tunnel(host: &str) -> bool {
        [
            ".ngrok-free.app",
            ".ngrok-free.dev",
            ".ngrok.app",
            ".ngrok.dev",
            ".ngrok.io",
            ".shares.zrok.io",
        ]
        .iter()
        .any(|suffix| {
            host.len() > suffix.len()
                && host.as_bytes()[host.len() - suffix.len()..]
                    .eq_ignore_ascii_case(suffix.as_bytes())
        })
    }
    /// 零分配拆出 scheme、剥离默认端口（:80/:443）后的 authority、纯 host、path-and-rest 及非规范形态标记。
    /// 返回的 `non_canonical == true` 时由调用方保守交 `Url::parse` 慢路径精确判定，确保零假阴性。
    fn split_http_uri(uri: &str) -> Option<(&str, &str, &str, &str, bool)> {
        let trimmed = uri.trim_matches(|c: char| c <= ' ');
        let Some(sep) = trimmed.find("://") else {
            // WHATWG 特殊协议允许 `http:/host` / `http:\host` 等省略 `//` 的非规范写法，仅对 http:/https: 保守转慢路径。
            let is_nonstandard_http = trimmed
                .as_bytes()
                .get(..5)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"http:"))
                || trimmed
                    .as_bytes()
                    .get(..6)
                    .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"https:"));
            return is_nonstandard_http.then_some(("", "", "", "", true));
        };
        let scheme = &trimmed[..sep];
        let default_port = if scheme.eq_ignore_ascii_case("http") {
            ":80"
        } else if scheme.eq_ignore_ascii_case("https") {
            ":443"
        } else {
            return None;
        };
        let after_scheme = &trimmed[sep + 3..];
        let auth_end = after_scheme
            .find(['/', '\\', '?', '#'])
            .unwrap_or(after_scheme.len());
        let raw_authority = &after_scheme[..auth_end];
        if raw_authority.is_empty() {
            return None;
        }
        let rest = &after_scheme[auth_end..];
        // 先剥离 userinfo（`@` 之前），避免 `user:pass@host` 的冒号被误当成端口分隔符。
        let (has_userinfo, host_port) = match raw_authority.rsplit_once('@') {
            Some((_, hp)) => (true, hp),
            None => (false, raw_authority),
        };
        if host_port.is_empty() {
            return None;
        }
        let (host, port_opt) = if host_port.starts_with('[') {
            match host_port.find(']') {
                Some(end) => {
                    let h = &host_port[..=end];
                    let after = &host_port[end + 1..];
                    (h, after.strip_prefix(':'))
                }
                None => return Some((scheme, host_port, host_port, rest, true)),
            }
        } else {
            match host_port.rsplit_once(':') {
                Some((h, p)) => (h, Some(p)),
                None => (host_port, None),
            }
        };
        let non_canonical_port = matches!(
            port_opt,
            Some(p) if p.is_empty() || (p.len() > 1 && p.starts_with('0'))
        );
        // 含 userinfo、IPv6 缩写、非 ASCII 主机、空/前导零端口或反斜杠分隔符等非规范形态时交慢路径精确判定。
        let non_canonical = has_userinfo
            || host.starts_with('[')
            || !host.is_ascii()
            || non_canonical_port
            || rest.as_bytes().contains(&b'\\')
            || trimmed.as_bytes().iter().any(|&b| b < 0x20);
        let authority = host_port.strip_suffix(default_port).unwrap_or(host_port);
        Some((scheme, authority, host, rest, non_canonical))
    }
    /// 在 UI 线程 COM 回调中提前快筛无关 URI（如非 http/https、data:/blob:、tauri.localhost 或非目标 Origin 且非隧道域名），
    /// 兼容大小写、默认端口（:80/:443）、`#` 片段及非规范 URL 形态，确保相对 `Url::parse` 慢路径无任何假阴性。
    pub fn may_intercept_uri(&self, uri: &str) -> bool {
        let Some((scheme, authority, host, rest, non_canonical)) = Self::split_http_uri(uri) else {
            return false;
        };
        if non_canonical {
            return true;
        }
        let session = self.session.read().unwrap();
        let Some(session) = session.as_ref() else {
            return false;
        };
        if let Some((origin_scheme, origin_authority, _, _, origin_non_canonical)) =
            Self::split_http_uri(&session.origin)
        {
            if origin_non_canonical {
                return true;
            }
            if scheme.eq_ignore_ascii_case(origin_scheme)
                && authority.eq_ignore_ascii_case(origin_authority)
            {
                // 本机工作区纯 /api/* 走直连服务，不命中静态缓存；含 `/.` 或 `%` 时可能经路径折叠离开 /api/，保守交慢路径。
                let path = rest.split(['?', '#']).next().unwrap_or("");
                if (path.starts_with("/api/") || path == "/api")
                    && !path.contains("/.")
                    && !path.contains('%')
                {
                    return Self::host_matches_tunnel(host);
                }
                return true;
            }
        }
        Self::host_matches_tunnel(host)
    }
    pub fn response(&self, url: &Url, method: &str) -> Option<CachedResponse> {
        self.response_with_preview_port(url, method, url.port())
    }
    pub fn response_with_preview_port(
        &self,
        url: &Url,
        method: &str,
        preview_port: Option<u16>,
    ) -> Option<CachedResponse> {
        if !matches!(method, "GET" | "HEAD") || !valid_path(url.path()) {
            return None;
        }
        let session = self.session.read().unwrap();
        let session = session
            .as_ref()
            .filter(|value| value.origin == url.origin().ascii_serialization())?;
        let &index = session.current.entry_index.get(url.path())?;
        let entry = session.current.manifest.files.get(index)?;
        let bytes = session.current.files.get(url.path())?.clone();
        // 用户要求最小修复原生缓存 IPC 的 CSP 报错，并同步 OPT-018 本机隔离源 HTML 预览 frame-src：
        // 仅对本机回环主文档（`/` 与 `/file-preview.html`）补齐 IPC 与隔离预览 frame-src 来源；
        // 在响应时处理，覆盖内置资源及既有磁盘缓存；不改远程来源、其他资源或原生命令授权。
        let headers = if matches!(url.path(), "/" | "/file-preview.html") && loopback(url) {
            desktop_workspace_headers(&session.current.headers, preview_port)
        } else {
            session.current.headers.clone()
        };
        // 为非首页已校验静态资源附加强 ETag，帮助 WebView2 复用本地解析与 V8 字节码缓存；保持 Cache-Control: no-cache 与既有策略一致。
        let etag_line = if url.path() != "/" {
            format!("ETag: \"{}\"\r\n", entry.sha256)
        } else {
            String::new()
        };
        Some(CachedResponse {
            headers: format!(
                "Content-Type: {}\r\nContent-Length: {}\r\n{}Cache-Control: no-cache\r\n{}",
                entry.content_type,
                bytes.len(),
                etag_line,
                headers
            ),
            bytes: if method == "HEAD" {
                CachedBytes::Static(&[])
            } else {
                bytes
            },
        })
    }
    pub fn tunnel_header(&self, url: &Url) -> Option<&'static str> {
        if !matches!(url.scheme(), "http" | "https") || self.session.read().unwrap().is_none() {
            return None;
        }
        let host = url.host_str()?;
        if [
            "ngrok-free.app",
            "ngrok-free.dev",
            "ngrok.app",
            "ngrok.dev",
            "ngrok.io",
        ]
        .iter()
        .any(|domain| host.ends_with(&format!(".{domain}")))
        {
            Some("ngrok-skip-browser-warning")
        } else if host.ends_with(".shares.zrok.io") {
            Some("skip_zrok_interstitial")
        } else {
            None
        }
    }
    pub fn info(&self) -> CacheInfo {
        let session = self.session.read().unwrap();
        let Some(session) = session.as_ref() else {
            return CacheInfo {
                status: if self.enabled.load(Ordering::SeqCst) {
                    "deferred"
                } else {
                    "unsupported"
                },
                version: None,
                message: "",
            };
        };
        let next = session.next.read().unwrap();
        let waiting = session.current.manifest.version != next.manifest.version;
        CacheInfo {
            status: if waiting { "waiting" } else { "ready" },
            version: Some(next.manifest.version.clone()),
            message: if waiting {
                "新版网页资源已缓存，重新打开页面后启用"
            } else if self.update_failed.load(Ordering::SeqCst) {
                "正在使用本地网页资源，更新检查暂未完成"
            } else {
                #[cfg(target_os = "macos")]
                {
                    "网页资源已在 macOS 客户端缓存"
                }
                #[cfg(not(target_os = "macos"))]
                {
                    "网页资源已在 Windows 客户端缓存"
                }
            },
        }
    }
    pub async fn refresh(&self, url: &Url) -> anyhow::Result<CacheInfo> {
        let epoch = self
            .session
            .read()
            .unwrap()
            .as_ref()
            .filter(|value| value.origin == url.origin().ascii_serialization())
            .map(|value| value.epoch)
            .context("尚未连接此服务")?;
        self.update(url, epoch, None).await?;
        Ok(self.info())
    }
    #[cfg(test)]
    pub(crate) fn install_test_pending_snapshot(
        &self,
        url: &Url,
        current_html: &str,
        next_html: &str,
    ) {
        let build = |revision: u64, text: &str| {
            let bytes = CachedBytes::from(text.as_bytes().to_vec());
            let files = vec![Resource {
                path: "/".into(),
                content_type: "text/html; charset=utf-8".into(),
                size: bytes.len() as u64,
                sha256: hex(&bytes),
            }];
            Arc::new(Snapshot::new(
                Manifest {
                    schema_version: 1,
                    min_shell_version: 1,
                    revision,
                    version: manifest_version(&files),
                    files,
                },
                HashMap::from([("/".into(), bytes)]),
                DEFAULT_HEADERS.into(),
            ))
        };
        *self.session.write().unwrap() = Some(Session {
            origin: url.origin().ascii_serialization(),
            epoch: 1,
            current: build(1, current_html),
            next: Arc::new(RwLock::new(build(2, next_html))),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    fn sample(revision: u64, text: &str) -> Snapshot {
        let bytes = CachedBytes::from(text.as_bytes().to_vec());
        let files = vec![Resource {
            path: "/".into(),
            content_type: "text/html; charset=utf-8".into(),
            size: bytes.len() as u64,
            sha256: hex(&bytes),
        }];
        Snapshot::new(
            Manifest {
                schema_version: 1,
                min_shell_version: 1,
                revision,
                version: manifest_version(&files),
                files,
            },
            HashMap::from([("/".into(), bytes)]),
            DEFAULT_HEADERS.into(),
        )
    }

    #[tokio::test]
    async fn gzip_update_is_atomic_and_an_existing_connection_reopens_offline() {
        use std::net::TcpListener;
        let directory = tempfile::tempdir().unwrap();
        let cache = ResourceCache::new(directory.path().into()).unwrap();
        cache.enable();
        let mut updated = sample(elves_assets::resource_revision() + 1, "complete-new-page");
        let management: Arc<[u8]> = Arc::from(&b"private-management-page"[..]);
        let mut updated_manifest = updated.manifest.as_ref().clone();
        updated_manifest.files.push(Resource {
            path: "/management/index.html".into(),
            content_type: "text/html; charset=utf-8".into(),
            size: management.len() as u64,
            sha256: hex(&management),
        });
        updated_manifest.version = manifest_version(&updated_manifest.files);
        updated.entry_index = Arc::new(build_entry_index(&updated_manifest.files));
        updated.manifest = Arc::new(updated_manifest);
        updated.files.insert(
            "/management/index.html".into(),
            CachedBytes::from(management.clone()),
        );
        let manifest = serde_json::to_vec(updated.manifest.as_ref()).unwrap();
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(&manifest).unwrap();
        let encoded = encoder.finish().unwrap();
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let url = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
        let server = std::thread::spawn(move || {
            for (route, bytes, extra) in [
                ("/app-resources.json", encoded, "Content-Encoding: gzip\r\n"),
                ("/", b"complete-new-page".to_vec(), ""),
                ("/management/index.html", management.to_vec(), ""),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut received = Vec::new();
                while !received.windows(4).any(|part| part == b"\r\n\r\n") {
                    let mut buffer = [0; 1024];
                    let count = stream.read(&mut buffer).unwrap();
                    assert!(count > 0 && received.len() < 8192);
                    received.extend_from_slice(&buffer[..count]);
                }
                let headers = String::from_utf8(received).unwrap().to_ascii_lowercase();
                assert!(headers.starts_with(&format!("get {route} ")));
                // 管理页已改由独立管理器提供（9d4ada9d 删除了本机管理资源的 Cookie 授权），
                // 资源缓存下载任何资源（含 /management/ 路径）都不能携带 Cookie 或授权头。
                assert!(!headers.contains("\r\ncookie:"));
                assert!(!headers.contains("\r\nauthorization:"));
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n{extra}Connection: close\r\n\r\n",
                    bytes.len()
                )
                .unwrap();
                stream.write_all(&bytes).unwrap();
            }
        });
        cache.prepare(&url, false).await.unwrap();
        assert_ne!(
            &*cache.response(&url, "GET").unwrap().bytes,
            b"complete-new-page"
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            while cache.info().status != "waiting" {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_ne!(
            &*cache.response(&url, "GET").unwrap().bytes,
            b"complete-new-page"
        );
        cache.begin_navigation(&url);
        assert_eq!(
            &*cache.response(&url, "GET").unwrap().bytes,
            b"complete-new-page"
        );
        server.join().unwrap();
        let reopened = ResourceCache::new(directory.path().into()).unwrap();
        reopened.enable();
        reopened.prepare(&url, true).await.unwrap();
        assert_eq!(
            &*reopened.response(&url, "GET").unwrap().bytes,
            b"complete-new-page"
        );
    }

    #[tokio::test]
    async fn previously_saved_origin_uses_the_built_in_bundle_without_a_new_handshake() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let url = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
        drop(listener);
        let directory = tempfile::tempdir().unwrap();
        let cache = ResourceCache::new(directory.path().into()).unwrap();
        cache.enable();
        cache.prepare(&url, true).await.unwrap();
        assert!(cache.response(&url, "GET").is_some());
        assert!(cache.info().version.is_some());
        assert_eq!(
            cache
                .index(&url.origin().ascii_serialization())
                .unwrap()
                .active,
            BUILTIN
        );
    }
    #[test]
    fn manifest_rejects_reserved_routes_tampering_duplicates_and_oversize() {
        let original = sample(1, "hello");
        let valid = serde_json::to_vec(original.manifest.as_ref()).unwrap();
        assert!(Manifest::parse(&valid).is_ok());
        for path in [
            "/api",
            "/api/session",
            "/app-resources.json",
            "/../x.js",
            "/x%2f.js",
            "//evil/x",
            "/cache-recovery.js",
        ] {
            let mut changed = original.manifest.as_ref().clone();
            changed.files[0].path = path.into();
            changed.version = manifest_version(&changed.files);
            assert!(changed.validate().is_err(), "{path}");
        }
        let mut changed = original.manifest.as_ref().clone();
        changed.files.push(changed.files[0].clone());
        changed.version = manifest_version(&changed.files);
        assert!(changed.validate().is_err());
        changed = original.manifest.as_ref().clone();
        changed.files[0].size = MAX_FILE as u64 + 1;
        changed.version = manifest_version(&changed.files);
        assert!(changed.validate().is_err());
        changed = original.manifest.as_ref().clone();
        changed.version = "0".repeat(64);
        assert!(changed.validate().is_err());
    }
    #[test]
    fn separate_window_navigation_and_activity_do_not_change_parent_resources() {
        let directory = tempfile::tempdir().unwrap();
        let cache = ResourceCache::new(directory.path().into()).unwrap();
        let url = Url::parse("http://127.0.0.1:47200/").unwrap();
        *cache.session.write().unwrap() = Some(Session {
            origin: url.origin().ascii_serialization(),
            epoch: 1,
            current: Arc::new(sample(1, "old")),
            next: Arc::new(RwLock::new(Arc::new(sample(2, "next")))),
        });
        cache.set_busy(true);
        let window = cache.fork_view(&url);
        assert!(Arc::ptr_eq(&window.update_lock, &cache.update_lock));
        assert!(Arc::ptr_eq(&window.builtin, &cache.builtin));
        assert_eq!(window.epoch.load(Ordering::SeqCst), 1);
        assert!(!window.busy.load(Ordering::SeqCst));
        window.begin_navigation(&url);
        assert_eq!(&*window.response(&url, "GET").unwrap().bytes, b"next");
        assert_eq!(&*cache.response(&url, "GET").unwrap().bytes, b"old");
        assert!(cache.busy.load(Ordering::SeqCst));
        let candidate = cache.session.read().unwrap().as_ref().unwrap().next.clone();
        *candidate.write().unwrap() = Arc::new(sample(3, "latest"));
        assert_eq!(&*window.response(&url, "GET").unwrap().bytes, b"next");
        window.begin_navigation(&url);
        assert_eq!(&*window.response(&url, "GET").unwrap().bytes, b"latest");
        assert_eq!(&*cache.response(&url, "GET").unwrap().bytes, b"old");
        let other = Url::parse("http://127.0.0.1:47201/").unwrap();
        assert!(cache.fork_view(&other).response(&url, "GET").is_none());
    }

    #[test]
    fn snapshots_switch_only_on_navigation_and_never_cache_api_or_other_origins() {
        let directory = tempfile::tempdir().unwrap();
        let cache = ResourceCache::new(directory.path().into()).unwrap();
        let old = Arc::new(sample(1, "old"));
        let next = Arc::new(sample(2, "next"));
        let url = Url::parse("http://127.0.0.1:47200/").unwrap();
        *cache.session.write().unwrap() = Some(Session {
            origin: url.origin().ascii_serialization(),
            epoch: 1,
            current: old,
            next: Arc::new(RwLock::new(next)),
        });
        let response = cache.response(&url, "GET").unwrap();
        assert_eq!(&*response.bytes, b"old");
        for source in ["ipc:", "http://ipc.localhost", "https://ipc.localhost"] {
            assert!(response.headers.contains(source));
        }
        assert!(response.headers.contains("script-src 'self';"));
        assert!(response.headers.contains("style-src 'self';"));
        assert!(
            response
                .headers
                .contains("style-src-attr 'unsafe-inline'; style-src-elem 'self' 'unsafe-inline';")
        );
        // 核验 D8 选项 A 仅在 style-src-attr / style-src-elem 放行 'unsafe-inline'，脚本等其余指令严格禁止。
        let csp_line = response
            .headers
            .lines()
            .find(|line| {
                line.to_ascii_lowercase()
                    .starts_with("content-security-policy:")
            })
            .expect("必须包含 content-security-policy 响应头");
        let csp_value = csp_line.split_once(':').unwrap().1;
        for directive in csp_value.split(';').map(str::trim) {
            if directive.is_empty()
                || directive.starts_with("style-src-attr ")
                || directive.starts_with("style-src-elem ")
            {
                continue;
            }
            assert!(
                !directive.contains("'unsafe-inline'"),
                "非 style-src-attr/style-src-elem 指令禁止包含 'unsafe-inline'：{directive}"
            );
        }
        assert_eq!(
            cache
                .session
                .read()
                .unwrap()
                .as_ref()
                .unwrap()
                .current
                .headers,
            DEFAULT_HEADERS,
            "IPC 来源只补到桌面响应，不写回公共资源快照"
        );
        assert!(
            response
                .headers
                .contains("frame-src 'self' http://*.localhost:47200"),
            "本机桌面缓存首页须补齐当前端口的隔离 HTML 预览 frame-src"
        );
        assert_eq!(
            desktop_workspace_headers(&response.headers, url.port()),
            response.headers,
            "响应重复处理不得重复添加 IPC 或 frame-src 来源"
        );
        assert!(
            cache
                .response(&url.join("/api/session").unwrap(), "GET")
                .is_none()
        );
        assert!(cache.response(&url, "POST").is_none());
        assert!(
            cache
                .response(&Url::parse("http://127.0.0.1:47201/").unwrap(), "GET")
                .is_none()
        );
        cache.begin_navigation(&url);
        assert_eq!(&*cache.response(&url, "GET").unwrap().bytes, b"next");
        assert!(cache.response(&url, "HEAD").unwrap().bytes.is_empty());
        assert_eq!(
            cache.tunnel_header(&Url::parse("https://demo.ngrok-free.app/api/images/1").unwrap()),
            Some("ngrok-skip-browser-warning")
        );
        assert_eq!(
            cache.tunnel_header(&Url::parse("https://demo.shares.zrok.io/api/session").unwrap()),
            Some("skip_zrok_interstitial")
        );
        assert!(
            cache
                .tunnel_header(&Url::parse("https://demo.ngrok-free.app.evil.example/x").unwrap())
                .is_none()
        );
        assert!(
            cache
                .response(
                    &Url::parse("https://demo.ngrok-free.app/api/images/1").unwrap(),
                    "GET"
                )
                .is_none()
        );
        let remote_url = Url::parse("https://demo.ngrok-free.app/").unwrap();
        cache.session.write().unwrap().as_mut().unwrap().origin =
            remote_url.origin().ascii_serialization();
        assert!(
            !cache
                .response(&remote_url, "GET")
                .unwrap()
                .headers
                .contains("ipc.localhost"),
            "远程来源不得获得本机工作区的 IPC CSP 例外"
        );
    }
    #[test]
    fn disk_cache_checks_hashes_keeps_previous_and_does_not_cross_service_scopes() {
        let directory = tempfile::tempdir().unwrap();
        let cache = ResourceCache::new(directory.path().into()).unwrap();
        let origin = "http://127.0.0.1:47200";
        let first = sample(1, "first");
        let second = sample(2, "second");
        let third = sample(3, "third");
        cache.persist(origin, &first).unwrap();
        cache.persist(origin, &second).unwrap();
        let index = cache.index(origin).unwrap();
        assert_eq!(index.previous.as_ref().unwrap(), &first.manifest.version);
        assert!(
            cache
                .load("http://127.0.0.1:47201", &index.active, &index.headers)
                .is_err()
        );
        let file = cache
            .origin_root(origin)
            .join(&index.active)
            .join("000.bin");
        std::fs::write(file, b"damaged").unwrap();
        assert!(cache.load(origin, &index.active, &index.headers).is_err());
        assert!(
            cache
                .load(origin, index.previous.as_ref().unwrap(), &index.headers)
                .is_ok()
        );
        cache.persist(origin, &third).unwrap();
        assert!(
            !cache
                .origin_root(origin)
                .join(&first.manifest.version)
                .exists()
        );
        assert_eq!(cache.index(origin).unwrap().active, third.manifest.version);
    }
    #[test]
    fn built_in_resources_match_public_entry_points_and_header_injection_is_rejected() {
        let snapshot = Snapshot::bundled();
        snapshot.manifest.validate().unwrap();
        let paths: HashSet<_> = snapshot.files.keys().map(String::as_str).collect();
        assert!(paths.contains("/") && paths.contains("/app.js") && paths.contains("/style.css"));
        let logo = snapshot
            .manifest
            .files
            .iter()
            .find(|file| file.path == "/icons/elves-logo.svg")
            .unwrap();
        assert_eq!(logo.content_type, "image/svg+xml");
        assert!(snapshot.files["/icons/elves-logo.svg"].starts_with(b"<svg"));
        assert!(!paths.iter().any(|path| path.starts_with("/api/")));
        assert!(!valid_headers("Set-Cookie: session=not-allowed\r\n"));
        assert!(!valid_headers("X-Frame-Options: DENY\nSet-Cookie: x\r\n"));
        assert!(valid_headers(DEFAULT_HEADERS));
    }
    #[test]
    fn may_intercept_uri_has_no_false_negatives_on_non_canonical_or_userinfo_urls() {
        let directory = tempfile::tempdir().unwrap();
        let cache = ResourceCache::new(directory.path().into()).unwrap();
        let set_origin = |origin: &str| {
            *cache.session.write().unwrap() = Some(Session {
                origin: origin.to_owned(),
                epoch: 1,
                current: Arc::new(sample(1, "old")),
                next: Arc::new(RwLock::new(Arc::new(sample(2, "next")))),
            });
        };
        set_origin("http://127.0.0.1:45223");
        // 常见无关 URI 快速跳过
        assert!(!cache.may_intercept_uri("about:blank"));
        assert!(!cache.may_intercept_uri("data:text/plain,hello"));
        assert!(!cache.may_intercept_uri("blob:http://127.0.0.1:45223/abc"));
        assert!(!cache.may_intercept_uri("https://tauri.localhost/index.html"));
        assert!(!cache.may_intercept_uri("https://example.com/app.js"));
        assert!(!cache.may_intercept_uri("http://127.0.0.1:45223/api/read/sidebar"));
        // 正常同源、大小写、片段与隧道请求必须命中
        assert!(cache.may_intercept_uri("HTTP://127.0.0.1:45223/app.js#v1"));
        assert!(cache.may_intercept_uri("https://demo.ngrok-free.app/api/images/1"));
        assert!(cache.may_intercept_uri("HTTPS://DEMO.SHARES.ZROK.IO:443/app.js"));
        // 含 userinfo、前导零端口、空端口、反斜杠与未折叠 /api/.. 路径均不得假阴性漏拦
        assert!(cache.may_intercept_uri("https://user:pass@demo.ngrok-free.app/media/1"));
        assert!(cache.may_intercept_uri("http://user@127.0.0.1:45223/app.js"));
        assert!(cache.may_intercept_uri("http://127.0.0.1:045223/app.js"));
        assert!(cache.may_intercept_uri("http://127.0.0.1:45223\\app.js"));
        assert!(cache.may_intercept_uri("http://127.0.0.1:45223/api/../app.js"));
        assert!(cache.may_intercept_uri("http://127.0.0.1:45223/api/%2e%2e/app.js"));
        set_origin("http://[::1]:45223");
        assert!(cache.may_intercept_uri("http://[0:0:0:0:0:0:0:1]:45223/app.js"));
    }

    #[test]
    fn response_with_preview_port_overrides_loopback_document_frame_src_and_tracks_busy() {
        let directory = tempfile::tempdir().unwrap();
        let cache = ResourceCache::new(directory.path().into()).unwrap();
        let url = Url::parse("http://127.0.0.1:45223/").unwrap();
        cache.install_test_pending_snapshot(&url, "v1", "v2");

        assert!(!cache.is_busy());
        cache.set_busy(true);
        assert!(cache.is_busy());

        // 默认 response 仍使用上游端口（保持 Windows 行为完全不变）。
        let default_resp = cache.response(&url, "GET").unwrap();
        assert!(
            default_resp
                .headers
                .contains("frame-src 'self' http://*.localhost:45223")
        );

        // 指定 gateway preview_port 时，主文档 frame-src 指向网关端口，不残留上游端口。
        let gateway_resp = cache
            .response_with_preview_port(&url, "GET", Some(45224))
            .unwrap();
        assert!(
            gateway_resp
                .headers
                .contains("frame-src 'self' http://*.localhost:45224")
        );
        assert!(!gateway_resp.headers.contains("http://*.localhost:45223"));
    }
}
