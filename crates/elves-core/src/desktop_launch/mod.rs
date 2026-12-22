//! 全仓统一的桌面可见外部程序唤醒与前台激活引擎。
//!
//! 用户要求统一治理 Harness 与桌面客户端唤醒外部程序（IDE、终端、文件管理器、系统默认浏览器、
//! Default app 及 HTTP(S) 外链）的逻辑，避免部分入口因后台无窗口进程前台锁或单实例复用而停留在后台。
//! 业务授权、只读策略与路径越界校验仍由各调用方完成；本模块只提供受控启动、默认关联查询与窗口前台激活。

use std::ffi::OsString;
use std::fmt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::strip_verbatim_prefix;

#[cfg(windows)]
mod assoc;
#[cfg(windows)]
pub use assoc::{resolve_file_association_app_id, resolve_file_association_executable};
#[cfg(windows)]
mod foreground;
#[cfg(windows)]
mod start;

/// 外部程序启动后的前台窗口匹配策略。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForegroundPolicy {
    /// PowerShell / WSL 经 Windows Terminal 显式新建终端窗口：必须本次新出现且标题命中，绝不复用同目录旧终端。
    StrictNewTitled,
    /// 未经 Windows Terminal 直接新建的终端控制台：仅允许匹配本次新出现的窗口（优先标题命中），绝不复用同目录旧终端。
    FreshOnly,
    /// 编辑器、文件管理器、Git Bash、Cmder 等：命中新窗口或标题含目录/文件名即激活。
    FreshOrTitleMatch,
    /// 系统默认浏览器与 Default app：优先命中新窗口、标题匹配或启动后标题发生变化的旧窗口；
    /// 超过观察宽限期仍无变化时，按 Z-order 回退激活最顶层合法主窗口。
    BrowserOrSingleInstanceFallback,
}

/// 统一受控的可见外部程序启动动作。
#[derive(Debug, Clone)]
pub enum LaunchAction {
    /// 以可见方式启动指定可执行程序并传入独立参数（不经 cmd/PowerShell 拼接命令）。
    Executable {
        program: PathBuf,
        args: Vec<OsString>,
        current_dir: Option<PathBuf>,
        /// 目标应用的真实可执行文件路径（如由 Windows Terminal 托管时，program 为 wt.exe，
        /// target_executable 为 pwsh.exe / wsl.exe）。
        target_executable: Option<PathBuf>,
        /// 额外允许归属窗口的宿主或子进程可执行文件名（如 `WindowsTerminal.exe`、`mintty.exe`、`ConEmu64.exe`）。
        additional_owner_exe_names: Vec<String>,
        /// 是否按 Windows Terminal 约定转义参数中的分号。
        escape_wt_semicolon: bool,
        /// 存在 ELECTRON_RUN_AS_NODE 环境变量时，是否走环境隔离降级启动。
        preserve_electron_isolation: bool,
    },
    /// 使用系统默认浏览器打开已校验的 `file://`、`http://` 或 `https://` 地址。
    DefaultBrowserUrl { url: String },
    /// 使用 Windows 当前默认文件关联打开已校验原文件。
    DefaultFileAssociation { path: PathBuf },
    /// 在 Windows File Explorer 中打开文件所在目录并选中该文件。
    RevealFileInExplorer { path: PathBuf },
    /// 在 Windows File Explorer 中打开指定目录。
    OpenDirectoryInExplorer { path: PathBuf },
}

/// 外部可见程序启动请求。
#[derive(Debug, Clone)]
pub struct LaunchRequest {
    pub action: LaunchAction,
    pub foreground_policy: ForegroundPolicy,
    /// 用于窗口标题匹配的参考文本（目录名、文件名、终端专属标题或主机名）；留空时按动作自动推导。
    pub title_hint: Option<String>,
}

/// 外部程序唤醒结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LaunchOutcome {
    /// 是否已实际确认目标窗口切换至系统前台；未确认时不报错也不触发重复启动。
    pub foreground: bool,
}

/// 已完成进程启动、待在授权锁外等待窗口激活的句柄。
/// 将启动瞬间与最长 3 秒的前台轮询解耦，避免服务端持有全局授权互斥锁期间阻塞并发请求。
pub struct PendingForeground {
    #[cfg(windows)]
    snapshot: foreground::Snapshot,
    #[cfg(windows)]
    expected_executable: Option<PathBuf>,
    #[cfg(windows)]
    additional_owner_exe_names: Vec<String>,
    #[cfg(windows)]
    child: Option<u32>,
    #[cfg(windows)]
    title_hint: String,
    #[cfg(windows)]
    policy: ForegroundPolicy,
    #[cfg(not(windows))]
    foreground: bool,
}

impl PendingForeground {
    /// 非 Windows 平台（如 macOS `open` 命令直接切前台）立即构造完成句柄。
    #[cfg(not(windows))]
    pub fn immediate(foreground: bool) -> Self {
        Self { foreground }
    }
    /// 同步等待并将已启动的目标程序窗口激活到前台。
    pub fn wait_foreground(self) -> LaunchOutcome {
        self.wait_foreground_while(|| true)
    }

    /// 以自定义超时同步等待并将已启动的目标程序窗口激活到前台（如 NSIS 安装包冷启动自解压需略长于默认 3 秒）。
    pub fn wait_foreground_with_timeout(self, timeout: Duration) -> LaunchOutcome {
        self.wait_foreground_while_timeout(timeout, || true)
    }

    /// 在 `keep_waiting()` 返回 `true` 期间等待并将目标窗口激活到前台；
    /// 提前返回 `false` 时立即中止等待且不触发任务栏闪烁（适用于连点外链时只激活最新目标）。
    #[cfg(windows)]
    pub fn wait_foreground_while(self, keep_waiting: impl Fn() -> bool) -> LaunchOutcome {
        let activated = foreground::activate_while(
            &self.snapshot,
            self.expected_executable.as_deref(),
            &self.additional_owner_exe_names,
            self.child,
            &self.title_hint,
            self.policy,
            keep_waiting,
        );
        LaunchOutcome {
            foreground: activated,
        }
    }

    #[cfg(windows)]
    pub fn wait_foreground_while_timeout(
        self,
        timeout: Duration,
        keep_waiting: impl Fn() -> bool,
    ) -> LaunchOutcome {
        let activated = foreground::activate_while_timeout(
            &self.snapshot,
            self.expected_executable.as_deref(),
            &self.additional_owner_exe_names,
            self.child,
            &self.title_hint,
            self.policy,
            timeout,
            keep_waiting,
        );
        LaunchOutcome {
            foreground: activated,
        }
    }

    #[cfg(not(windows))]
    pub fn wait_foreground_while(self, _keep_waiting: impl Fn() -> bool) -> LaunchOutcome {
        LaunchOutcome {
            foreground: self.foreground,
        }
    }

    #[cfg(not(windows))]
    pub fn wait_foreground_while_timeout(
        self,
        _timeout: Duration,
        _keep_waiting: impl Fn() -> bool,
    ) -> LaunchOutcome {
        LaunchOutcome {
            foreground: self.foreground,
        }
    }
}

/// 统一外部唤醒错误类型，便于各上层接口保持既有 HTTP 状态码与中文提示。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LaunchError {
    /// 无法读取或未配置系统默认浏览器。
    DefaultBrowserUnavailable(String),
    /// 目标文件扩展名未配置 Windows 默认应用。
    NoFileAssociation(String),
    /// URL 协议或字符不合法。
    InvalidUrl(String),
    /// 当前操作系统不支持此唤醒能力。
    UnsupportedPlatform(String),
    /// 系统启动调用失败。
    LaunchFailed(String),
}

impl fmt::Display for LaunchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::DefaultBrowserUnavailable(message)
            | Self::NoFileAssociation(message)
            | Self::InvalidUrl(message)
            | Self::UnsupportedPlatform(message)
            | Self::LaunchFailed(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for LaunchError {}

/// 校验允许交给默认浏览器打开的 URL 协议与字符边界（纵深防御，阻止非预期协议与控制字符）。
#[cfg(any(windows, target_os = "macos", test))]
pub(crate) fn validate_browser_url(raw: &str) -> Result<&str, LaunchError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 32 * 1024
        || trimmed.bytes().any(|byte| byte < 0x20 || byte == 0x7f)
    {
        return Err(LaunchError::InvalidUrl("浏览器目标地址无效".into()));
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("file://")
    {
        Ok(trimmed)
    } else {
        Err(LaunchError::InvalidUrl(
            "仅允许使用浏览器打开 http、https 或 file 地址".into(),
        ))
    }
}

#[cfg(windows)]
fn default_title_hint(action: &LaunchAction) -> String {
    match action {
        LaunchAction::Executable { current_dir, .. } => current_dir
            .as_deref()
            .map(path_title_hint)
            .unwrap_or_default(),
        LaunchAction::DefaultBrowserUrl { url } => url_title_hint(url),
        LaunchAction::DefaultFileAssociation { path } => path_title_hint(path),
        LaunchAction::RevealFileInExplorer { path } => {
            path.parent().map(path_title_hint).unwrap_or_default()
        }
        LaunchAction::OpenDirectoryInExplorer { path } => path_title_hint(path),
    }
}

/// 从文件或目录路径提取小写窗口标题提示；
/// 对 Windows 盘符根目录（如 `E:\`）归一化为 `(e:)`，以匹配各语言版本 Explorer 的卷标题；
/// 同时按 `\` / `/` 解析 Windows 盘符路径末段，确保在 macOS/Linux 上执行跨平台单测结果一致。
pub fn path_title_hint(path: &Path) -> String {
    let normalized = strip_verbatim_prefix(path, false)
        .to_string_lossy()
        .into_owned();
    let trimmed = normalized.trim_end_matches(['\\', '/']);
    let bytes = trimmed.as_bytes();
    if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return format!("({}:)", (bytes[0] as char).to_ascii_lowercase());
    }
    if let Some(rest) = trimmed.strip_prefix(r"\\")
        && let Some(segment) = rest.split('\\').rfind(|part| !part.is_empty())
    {
        return segment.to_lowercase();
    }
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
        && let Some(segment) = trimmed.split(['\\', '/']).rfind(|part| !part.is_empty())
    {
        return segment.to_lowercase();
    }
    if let Some(name) = path.file_name() {
        return name.to_string_lossy().to_lowercase();
    }
    normalized.to_lowercase()
}

#[cfg(any(windows, test))]
fn url_title_hint(raw: &str) -> String {
    let Ok(url) = reqwest::Url::parse(raw) else {
        return String::new();
    };
    if url.scheme().eq_ignore_ascii_case("file") {
        if let Ok(path) = url.to_file_path() {
            return path_title_hint(&path);
        }
        return url
            .path_segments()
            .and_then(|mut segments| segments.next_back())
            .unwrap_or_default()
            .to_lowercase();
    }
    url.host_str().unwrap_or_default().to_lowercase()
}

/// 第一阶段入口：仅执行校验、启动前快照与进程唤醒，立即返回 `PendingForeground`。
/// 调用方可在释放授权互斥锁后再调用 `wait_foreground()` 等待窗口前置。
#[cfg(windows)]
pub fn start_visible_app(request: &LaunchRequest) -> Result<PendingForeground, LaunchError> {
    let title_hint = request
        .title_hint
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_lowercase)
        .unwrap_or_else(|| default_title_hint(&request.action));

    match &request.action {
        LaunchAction::Executable {
            program,
            args,
            current_dir,
            target_executable,
            additional_owner_exe_names,
            escape_wt_semicolon,
            preserve_electron_isolation,
        } => {
            let expected = target_executable.as_deref().unwrap_or(program.as_path());
            let capture_titles =
                request.foreground_policy == ForegroundPolicy::BrowserOrSingleInstanceFallback;
            let snapshot = foreground::Snapshot::capture(
                Some(expected),
                additional_owner_exe_names,
                capture_titles,
            );
            foreground::allow_existing_owners(Some(expected), additional_owner_exe_names);
            let child = start::launch_executable(
                program,
                args,
                current_dir.as_deref(),
                *escape_wt_semicolon,
                *preserve_electron_isolation,
            )?;
            Ok(PendingForeground {
                snapshot,
                expected_executable: Some(expected.to_path_buf()),
                additional_owner_exe_names: additional_owner_exe_names.clone(),
                child,
                title_hint,
                policy: request.foreground_policy,
            })
        }
        LaunchAction::DefaultBrowserUrl { url } => {
            let url = validate_browser_url(url)?;
            let lower = url.to_ascii_lowercase();
            let is_file = lower.starts_with("file://");
            let scheme = if lower.starts_with("http://") {
                "http"
            } else {
                "https"
            };
            // file:// 原文件必须显式传给实体浏览器 .exe 以绕过 .md/.txt 默认编辑器；
            // http(s):// 外链交由系统协议处理器打开，默认浏览器路径查表仅作前台窗口匹配辅助，查不到不阻断打开。
            let browser = if is_file {
                Some(assoc::resolve_default_browser_executable(scheme)?)
            } else {
                assoc::resolve_default_browser_executable(scheme).ok()
            };
            let snapshot = foreground::Snapshot::capture(browser.as_deref(), &[], true);
            foreground::allow_existing_owners(browser.as_deref(), &[]);
            let child = if is_file {
                let exe = browser
                    .as_deref()
                    .expect("file:// 已校验系统默认浏览器路径");
                start::launch_executable(exe, &[OsString::from(url)], None, false, false)?
            } else {
                start::open_url_with_shell(url)?
            };
            Ok(PendingForeground {
                snapshot,
                expected_executable: browser,
                additional_owner_exe_names: Vec::new(),
                child,
                title_hint,
                policy: request.foreground_policy,
            })
        }
        LaunchAction::DefaultFileAssociation { path } => {
            // 启动前按扩展名只读预查默认关联程序 exe，解决单实例应用（如浏览器）复用旧进程时无法追踪主窗口 PID 的盲区。
            let expected = assoc::resolve_file_association_executable(path);
            let capture_titles =
                request.foreground_policy == ForegroundPolicy::BrowserOrSingleInstanceFallback;
            let snapshot = foreground::Snapshot::capture(expected.as_deref(), &[], capture_titles);
            foreground::allow_existing_owners(expected.as_deref(), &[]);
            let child = start::open_with_default_app(path)?;
            Ok(PendingForeground {
                snapshot,
                expected_executable: expected,
                additional_owner_exe_names: Vec::new(),
                child,
                title_hint,
                policy: request.foreground_policy,
            })
        }
        LaunchAction::RevealFileInExplorer { path } => {
            let explorer = assoc::explorer_executable();
            let snapshot = foreground::Snapshot::capture(Some(&explorer), &[], false);
            foreground::allow_existing_owners(Some(&explorer), &[]);
            start::reveal_file(path)?;
            Ok(PendingForeground {
                snapshot,
                expected_executable: Some(explorer),
                additional_owner_exe_names: Vec::new(),
                child: None,
                title_hint,
                policy: request.foreground_policy,
            })
        }
        LaunchAction::OpenDirectoryInExplorer { path } => {
            let explorer = assoc::explorer_executable();
            let snapshot = foreground::Snapshot::capture(Some(&explorer), &[], false);
            foreground::allow_existing_owners(Some(&explorer), &[]);
            let target = strip_verbatim_prefix(path, false).into_os_string();
            let child = start::launch_executable(&explorer, &[target], None, false, false)?;
            Ok(PendingForeground {
                snapshot,
                expected_executable: Some(explorer),
                additional_owner_exe_names: Vec::new(),
                child,
                title_hint,
                policy: request.foreground_policy,
            })
        }
    }
}

#[cfg(target_os = "macos")]
fn run_macos_open(args: &[&std::ffi::OsStr]) -> Result<LaunchOutcome, LaunchError> {
    let status = crate::process::hidden_command("/usr/bin/open")
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map_err(|error| LaunchError::LaunchFailed(format!("启动 macOS open 失败：{error}")))?;
    if !status.success() {
        return Err(LaunchError::LaunchFailed(
            "macOS open 未能打开目标地址或路径".into(),
        ));
    }
    Ok(LaunchOutcome { foreground: true })
}

/// macOS 专用：经 `/usr/bin/open` 使用系统默认浏览器打开已校验的 `http://`、`https://` 或 `file://` 地址。
#[cfg(target_os = "macos")]
pub fn open_browser_url(raw_url: &str) -> Result<LaunchOutcome, LaunchError> {
    let url = validate_browser_url(raw_url)?;
    run_macos_open(&[std::ffi::OsStr::new(url)])
}

#[cfg(any(target_os = "macos", test))]
fn macos_open_directory_args(path: &Path) -> [&std::ffi::OsStr; 3] {
    // 显式指定 `-a Finder` 打开目录，防止名称以 `.app` 等包扩展名结尾的目录被 LaunchServices 当作应用误启动。
    [
        std::ffi::OsStr::new("-a"),
        std::ffi::OsStr::new("Finder"),
        path.as_os_str(),
    ]
}

/// macOS 专用：经 `/usr/bin/open -a Finder` 在 Finder 中打开已校验的绝对目录路径
/// （拒绝相对路径以防选项注入，并显式指定 Finder 防止 `.app` 等 bundle 目录被误启动）。
#[cfg(target_os = "macos")]
pub fn open_directory(path: &Path) -> Result<LaunchOutcome, LaunchError> {
    if !path.is_absolute() || !path.is_dir() {
        return Err(LaunchError::LaunchFailed(
            "目标目录必须是已存在的绝对路径".into(),
        ));
    }
    let args = macos_open_directory_args(path);
    run_macos_open(&args)
}

/// macOS 专用：经 `/usr/bin/open` 使用系统默认应用打开已校验的绝对文件路径（拒绝相对路径以防选项注入）。
#[cfg(target_os = "macos")]
pub fn open_with_default_app(path: &Path) -> Result<LaunchOutcome, LaunchError> {
    if !path.is_absolute() || !path.exists() {
        return Err(LaunchError::LaunchFailed(
            "目标文件必须是已存在的绝对路径".into(),
        ));
    }
    run_macos_open(&[path.as_os_str()])
}

#[cfg(target_os = "macos")]
pub fn start_visible_app(request: &LaunchRequest) -> Result<PendingForeground, LaunchError> {
    let outcome = match &request.action {
        LaunchAction::DefaultBrowserUrl { url } => open_browser_url(url)?,
        LaunchAction::DefaultFileAssociation { path } => open_with_default_app(path)?,
        LaunchAction::OpenDirectoryInExplorer { path } => open_directory(path)?,
        LaunchAction::RevealFileInExplorer { path } => {
            if !path.is_absolute() || !path.exists() {
                return Err(LaunchError::LaunchFailed(
                    "目标文件必须是已存在的绝对路径".into(),
                ));
            }
            run_macos_open(&[std::ffi::OsStr::new("-R"), path.as_os_str()])?
        }
        LaunchAction::Executable {
            program,
            args,
            current_dir,
            ..
        } => {
            if !program.is_absolute() {
                return Err(LaunchError::LaunchFailed(
                    "目标可执行程序必须是绝对路径".into(),
                ));
            }
            let mut command = crate::process::hidden_command(program);
            command
                .args(args)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            if let Some(dir) = current_dir {
                command.current_dir(dir);
            }
            command
                .spawn()
                .map_err(|error| LaunchError::LaunchFailed(format!("启动外部应用失败：{error}")))?;
            LaunchOutcome { foreground: true }
        }
    };
    Ok(PendingForeground::immediate(outcome.foreground))
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn start_visible_app(request: &LaunchRequest) -> Result<PendingForeground, LaunchError> {
    let message = match &request.action {
        LaunchAction::DefaultBrowserUrl { .. } => {
            "当前服务系统尚不支持直接调用默认浏览器打开链接或本地文件"
        }
        LaunchAction::DefaultFileAssociation { .. } => "仅 Windows 支持使用系统默认应用打开文件",
        LaunchAction::RevealFileInExplorer { .. }
        | LaunchAction::OpenDirectoryInExplorer { .. } => "当前服务系统不支持打开桌面文件管理器",
        LaunchAction::Executable { .. } => "当前服务系统不支持打开外部桌面应用",
    };
    Err(LaunchError::UnsupportedPlatform(message.into()))
}

/// 一步式入口：以可见方式唤醒目标程序，并在允许的上下文中将对应窗口激活到前台。
pub fn launch_visible_app(request: &LaunchRequest) -> Result<LaunchOutcome, LaunchError> {
    Ok(start_visible_app(request)?.wait_foreground())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_url_validation_accepts_only_http_https_and_file_without_controls() {
        for valid in [
            "https://example.com/docs",
            "http://127.0.0.1:45223/",
            "file:///E:/repo/report.html",
        ] {
            assert!(validate_browser_url(valid).is_ok(), "{valid}");
        }
        for invalid in [
            "",
            "   ",
            "javascript:alert(1)",
            "ms-msdt:/id",
            "cmd://calc",
            "https://example.com/\nnewline",
            "file:///E:/repo/\0null.html",
        ] {
            assert!(validate_browser_url(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn url_title_hint_extracts_file_name_or_host() {
        assert_eq!(url_title_hint("file:///E:/repo/report.html"), "report.html");
        assert_eq!(
            url_title_hint("https://GitHub.com/junxin367/Elves"),
            "github.com"
        );
        assert_eq!(url_title_hint("not a url"), "");
    }

    #[test]
    fn path_title_hint_normalizes_drive_roots_and_unc_shares() {
        assert_eq!(path_title_hint(Path::new(r"E:\code\Elves")), "elves");
        assert_eq!(path_title_hint(Path::new(r"E:\")), "(e:)");
        assert_eq!(path_title_hint(Path::new(r"\\?\D:\")), "(d:)");
        assert_eq!(
            path_title_hint(Path::new(r"\\fileserver\Projects\")),
            "projects"
        );
    }

    #[test]
    fn macos_open_directory_args_always_targets_finder() {
        let args = macos_open_directory_args(Path::new("/Users/test/MyBundle.app"));
        assert_eq!(
            args,
            [
                std::ffi::OsStr::new("-a"),
                std::ffi::OsStr::new("Finder"),
                std::ffi::OsStr::new("/Users/test/MyBundle.app"),
            ]
        );
    }
}
