use std::collections::HashMap;
use std::ffi::{OsStr, OsString, c_void};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Component, Path, PathBuf, Prefix};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

use base64::Engine as _;
use elves_core::strip_verbatim_prefix;
use image::ImageEncoder as _;
use windows::Win32::Foundation::SIZE;
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAP, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, DIB_RGB_COLORS, DeleteDC,
    DeleteObject, GetDIBits, GetObjectW, HBITMAP, HDC, HGDIOBJ,
};
use windows::Win32::System::Registry::{
    HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
    RRF_SUBKEY_WOW6432KEY, RRF_SUBKEY_WOW6464KEY, RegGetValueW,
};
use windows::Win32::UI::Shell::{
    ExtractIconExW, IShellItemImageFactory, SHCreateItemFromParsingName, SIIGBF_ICONONLY,
};
use windows::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, HICON, ICONINFO};
use windows::core::PCWSTR;

use super::{ApiError, Application, CliSessionLaunch, FileTarget, WslShellContext};
use crate::desktop_launch::{
    ForegroundPolicy, LaunchAction, LaunchError, LaunchRequest, PendingForeground, path_title_hint,
    start_visible_app,
};

fn find_registry_path(
    subkey: &str,
    name: &str,
    resolve: impl Fn(&OsStr) -> Option<PathBuf>,
) -> Option<PathBuf> {
    let subkey: Vec<_> = subkey.encode_utf16().chain([0]).collect();
    let name: Vec<_> = name.encode_utf16().chain([0]).collect();
    let mut buffer = vec![0u16; 32_768];
    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        for view in [RRF_SUBKEY_WOW6464KEY, RRF_SUBKEY_WOW6432KEY] {
            let mut bytes = (buffer.len() * 2) as u32;
            let result = unsafe {
                RegGetValueW(
                    hive,
                    PCWSTR(subkey.as_ptr()),
                    PCWSTR(name.as_ptr()),
                    RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | view,
                    None,
                    Some(buffer.as_mut_ptr().cast()),
                    Some(&mut bytes),
                )
            };
            if result.is_ok() && bytes >= 2 && bytes as usize <= buffer.len() * 2 {
                let units = &buffer[..bytes as usize / 2];
                let end = units
                    .iter()
                    .position(|unit| *unit == 0)
                    .unwrap_or(units.len());
                let value = OsString::from_wide(&units[..end]);
                if let Some(path) = resolve(&value) {
                    return Some(path);
                }
            }
        }
    }
    None
}

fn registry_string(subkey: &str, name: &str) -> Option<PathBuf> {
    find_registry_path(subkey, name, |value| {
        let path = PathBuf::from(value.to_string_lossy().trim_matches('"'));
        (path.is_absolute() && path.exists()).then_some(path)
    })
}

fn executable(path: PathBuf) -> Option<PathBuf> {
    (path.is_absolute()
        && path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
        && path.is_file())
    .then_some(path)
}

fn app_path(name: &str) -> Option<PathBuf> {
    registry_string(
        &format!(r"Software\Microsoft\Windows\CurrentVersion\App Paths\{name}"),
        "",
    )
    .and_then(executable)
}

fn open_with_executable(command: &str, name: &str) -> Option<PathBuf> {
    // “打开方式”只用于定位 EXE，不执行登记命令、不转发 %1 或其他参数；有空格的路径必须加引号。
    let command = command.trim_start_matches([' ', '\t']);
    let program = if let Some(quoted) = command.strip_prefix('"') {
        let (program, rest) = quoted.split_once('"')?;
        if !rest.is_empty() && !rest.starts_with([' ', '\t']) {
            return None;
        }
        program
    } else {
        command.split([' ', '\t']).next()?
    };
    let path = Path::new(program);
    // 查询文件前排除 UNC 和设备命名空间；其他程序（包括命令包装器）不能冒充目标。
    let Component::Prefix(prefix) = path.components().next()? else {
        return None;
    };
    if !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
        || !path.file_name()?.eq_ignore_ascii_case(name)
    {
        return None;
    }
    executable(path.to_owned())
}

fn registered_open_with(name: &str) -> Option<PathBuf> {
    // 用户要求：只为已支持的程序追加最后一级探测，按当前用户、整机顺序查找有效登记。
    find_registry_path(
        &format!(r"Software\Classes\Applications\{name}\shell\open\command"),
        "",
        |value| open_with_executable(value.to_str()?, name),
    )
}

fn in_path(name: &str) -> Option<PathBuf> {
    std::env::var_os("PATH")
        .into_iter()
        .flat_map(|value| std::env::split_paths(&value).collect::<Vec<_>>())
        .find_map(|directory| executable(directory.join(name)))
}

fn install_roots() -> Vec<PathBuf> {
    [
        "ProgramW6432",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "LOCALAPPDATA",
    ]
    .iter()
    .filter_map(std::env::var_os)
    .map(PathBuf::from)
    .filter(|path| path.is_absolute())
    .collect()
}

fn installed(relative: &[&str]) -> Option<PathBuf> {
    install_roots()
        .into_iter()
        .find_map(|root| relative.iter().find_map(|path| executable(root.join(path))))
}

fn children(root: &Path, prefix: &str) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    // 仅扫描已知安装目录的一层，限制条数；不能遍历会话项目来查找可执行文件。
    let mut paths: Vec<_> = entries
        .take(256)
        .filter_map(Result::ok)
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .to_lowercase()
                .starts_with(&prefix.to_lowercase())
        })
        .filter(|entry| {
            entry
                .file_type()
                .is_ok_and(|kind| kind.is_dir() && !kind.is_symlink())
        })
        .map(|entry| entry.path())
        .collect();
    paths.sort_by(|left, right| right.cmp(left));
    paths
}

const APP_PROBE_CACHE_TTL: Duration = Duration::from_secs(60);

fn app_probe_cache() -> &'static Mutex<HashMap<(String, bool), (Instant, Option<PathBuf>)>> {
    static CACHE: OnceLock<Mutex<HashMap<(String, bool), (Instant, Option<PathBuf>)>>> =
        OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn icon_data_cache() -> &'static Mutex<HashMap<(PathBuf, u64, u64), Option<String>>> {
    static CACHE: OnceLock<Mutex<HashMap<(PathBuf, u64, u64), Option<String>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(super) fn find_application(target: &str, root: &Path) -> Option<PathBuf> {
    let wsl = super::super::preferences::wsl_distribution(root).is_some();
    // Git Bash/Cmder 的 Windows shell 不能可靠保留 WSL 用户及 Linux 目录，WSL 会话不提供这两个目标。
    if wsl && matches!(target, "gitBash" | "cmder") {
        return None;
    }
    let key = (target.to_owned(), wsl);
    let cached_entry = app_probe_cache()
        .lock()
        .ok()
        .and_then(|cache| cache.get(&key).cloned());
    if let Some((at, cached)) = cached_entry
        && at.elapsed() < APP_PROBE_CACHE_TTL
    {
        match cached {
            Some(path) if path.is_file() => return Some(path),
            None => return None,
            Some(_) => {}
        }
    }
    let found = find_application_uncached(target);
    if let Ok(mut cache) = app_probe_cache().lock() {
        if cache.len() >= 64 && !cache.contains_key(&key) {
            cache.clear();
        }
        cache.insert(key, (Instant::now(), found.clone()));
    }
    found
}

pub(super) fn file_manager_executable() -> Option<PathBuf> {
    executable(PathBuf::from(std::env::var_os("WINDIR")?).join("explorer.exe"))
}

fn find_application_uncached(target: &str) -> Option<PathBuf> {
    match target {
        "vscode" => app_path("Code.exe")
            .or_else(|| {
                installed(&[
                    r"Programs\Microsoft VS Code\Code.exe",
                    r"Microsoft VS Code\Code.exe",
                ])
            })
            .or_else(|| {
                in_path("code.exe").or_else(|| {
                    std::env::var_os("PATH")
                        .into_iter()
                        .flat_map(|value| std::env::split_paths(&value).collect::<Vec<_>>())
                        .find_map(|directory| executable(directory.join("../Code.exe")))
                })
            })
            .or_else(|| registered_open_with("Code.exe")),
        "visualStudio" => app_path("devenv.exe")
            .or_else(|| in_path("devenv.exe"))
            .or_else(|| {
                install_roots().iter().find_map(|base| {
                    children(&base.join("Microsoft Visual Studio"), "")
                        .into_iter()
                        .find_map(|year| {
                            children(&year, "").into_iter().find_map(|edition| {
                                executable(edition.join(r"Common7\IDE\devenv.exe"))
                            })
                        })
                })
            })
            .or_else(|| registered_open_with("devenv.exe")),
        "intellij" => app_path("idea64.exe")
            .or_else(|| app_path("idea.exe"))
            .or_else(|| in_path("idea64.exe"))
            .or_else(|| in_path("idea.exe"))
            .or_else(|| {
                install_roots().iter().find_map(|base| {
                    children(&base.join("JetBrains"), "IntelliJ IDEA")
                        .into_iter()
                        .chain(children(&base.join("Programs"), "IntelliJ IDEA"))
                        .find_map(|root| executable(root.join(r"bin\idea64.exe")))
                })
            })
            .or_else(|| {
                let root = PathBuf::from(std::env::var_os("LOCALAPPDATA")?)
                    .join(r"JetBrains\Toolbox\apps\IDEA");
                children(&root, "").into_iter().find_map(|channel| {
                    executable(channel.join(r"bin\idea64.exe")).or_else(|| {
                        children(&channel, "")
                            .into_iter()
                            .find_map(|version| executable(version.join(r"bin\idea64.exe")))
                    })
                })
            })
            .or_else(|| registered_open_with("idea64.exe"))
            .or_else(|| registered_open_with("idea.exe")),
        "sublimeText" => app_path("sublime_text.exe")
            .or_else(|| {
                installed(&[
                    r"Sublime Text\sublime_text.exe",
                    r"Sublime Text 3\sublime_text.exe",
                ])
            })
            .or_else(|| in_path("sublime_text.exe"))
            .or_else(|| registered_open_with("sublime_text.exe")),
        "githubDesktop" => app_path("GitHubDesktop.exe")
            .or_else(|| {
                let root = PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join("GitHubDesktop");
                executable(root.join("GitHubDesktop.exe")).or_else(|| {
                    children(&root, "app-")
                        .into_iter()
                        .find_map(|version| executable(version.join("GitHubDesktop.exe")))
                })
            })
            .or_else(|| registered_open_with("GitHubDesktop.exe")),
        "fileManager" => file_manager_executable(),
        "gitBash" => registry_string(r"Software\GitForWindows", "InstallPath")
            .and_then(|root| executable(root.join("git-bash.exe")))
            .or_else(|| installed(&[r"Git\git-bash.exe", r"Programs\Git\git-bash.exe"]))
            .or_else(|| in_path("git-bash.exe"))
            .or_else(|| {
                in_path("git.exe")
                    .and_then(|path| executable(path.parent()?.parent()?.join("git-bash.exe")))
            })
            .or_else(|| registered_open_with("git-bash.exe")),
        "cmder" => app_path("Cmder.exe")
            .or_else(|| in_path("Cmder.exe"))
            .or_else(|| {
                std::env::var_os("CMDER_ROOT")
                    .and_then(|root| executable(PathBuf::from(root).join("Cmder.exe")))
            })
            .or_else(|| registered_open_with("Cmder.exe")),
        // 用户要求 PowerShell 独立入口：优先已安装的 PowerShell 7，缺少时才使用系统 Windows PowerShell。
        "powershell" => app_path("pwsh.exe")
            .or_else(|| in_path("pwsh.exe"))
            .or_else(|| installed(&[r"PowerShell\7\pwsh.exe"]))
            .or_else(|| {
                std::env::var_os("WINDIR").and_then(|base| {
                    executable(
                        PathBuf::from(base).join(r"System32\WindowsPowerShell\v1.0\powershell.exe"),
                    )
                })
            })
            .or_else(|| registered_open_with("pwsh.exe")),
        "wsl" => in_path("wsl.exe").or_else(|| {
            std::env::var_os("WINDIR")
                .and_then(|base| executable(PathBuf::from(base).join(r"System32\wsl.exe")))
        }),
        "rider" => app_path("rider64.exe")
            .or_else(|| app_path("rider.exe"))
            .or_else(|| in_path("rider64.exe"))
            .or_else(|| {
                install_roots().iter().find_map(|base| {
                    children(&base.join("JetBrains"), "JetBrains Rider")
                        .into_iter()
                        .chain(children(&base.join("Programs"), "Rider"))
                        .find_map(|root| executable(root.join(r"bin\rider64.exe")))
                })
            })
            .or_else(|| {
                let root = PathBuf::from(std::env::var_os("LOCALAPPDATA")?)
                    .join(r"JetBrains\Toolbox\apps\Rider");
                children(&root, "").into_iter().find_map(|channel| {
                    executable(channel.join(r"bin\rider64.exe")).or_else(|| {
                        children(&channel, "")
                            .into_iter()
                            .find_map(|version| executable(version.join(r"bin\rider64.exe")))
                    })
                })
            })
            .or_else(|| registered_open_with("rider64.exe"))
            .or_else(|| registered_open_with("rider.exe")),
        _ => None,
    }
}

struct IconHandle(HICON);
impl Drop for IconHandle {
    fn drop(&mut self) {
        if !self.0.0.is_null() {
            unsafe {
                let _ = DestroyIcon(self.0);
            }
        }
    }
}
struct BitmapHandle(HBITMAP);
impl Drop for BitmapHandle {
    fn drop(&mut self) {
        if !self.0.0.is_null() {
            unsafe {
                let _ = DeleteObject(HGDIOBJ(self.0.0));
            }
        }
    }
}
struct DeviceContext(HDC);
impl Drop for DeviceContext {
    fn drop(&mut self) {
        if !self.0.0.is_null() {
            unsafe {
                let _ = DeleteDC(self.0);
            }
        }
    }
}

fn bitmap_pixels(dc: HDC, bitmap: HBITMAP, width: u32, height: u32) -> Option<Vec<u8>> {
    let mut pixels = vec![0_u8; width.checked_mul(height)?.checked_mul(4)? as usize];
    let mut info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            // 负高度按顶向下读取，后续无需再翻转图标。
            biHeight: -(height as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    (unsafe {
        GetDIBits(
            dc,
            bitmap,
            0,
            height,
            Some(pixels.as_mut_ptr().cast()),
            &mut info,
            DIB_RGB_COLORS,
        )
    } == height as i32)
        .then_some(pixels)
}

fn png_data_url(width: u32, height: u32, rgba: Vec<u8>) -> Option<String> {
    if rgba.len() != width.checked_mul(height)?.checked_mul(4)? as usize {
        return None;
    }
    let mut png = std::io::Cursor::new(Vec::new());
    image::codecs::png::PngEncoder::new(&mut png)
        .write_image(&rgba, width, height, image::ExtendedColorType::Rgba8)
        .ok()?;
    Some(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(png.into_inner())
    ))
}

pub(super) fn icon_data(path: &Path) -> Option<String> {
    if !path.is_absolute() || !path.extension()?.eq_ignore_ascii_case("exe") {
        return None;
    }
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as u64);
    let cache_key = (path.to_path_buf(), mtime_ms, meta.len());
    if let Ok(cache) = icon_data_cache().lock()
        && let Some(cached) = cache.get(&cache_key)
    {
        return cached.clone();
    }
    let encoded = icon_data_uncached(path);
    if let Ok(mut cache) = icon_data_cache().lock() {
        if cache.len() >= 64 && !cache.contains_key(&cache_key) {
            cache.clear();
        }
        cache.insert(cache_key, encoded.clone());
    }
    encoded
}

pub(super) fn wsl_fallback_icon() -> Option<String> {
    let candidates = [
        std::env::var_os("WINDIR").map(|base| PathBuf::from(base).join(r"System32\wsl.exe")),
        std::env::var_os("ProgramFiles").map(|base| PathBuf::from(base).join(r"WSL\wsl.exe")),
    ];
    candidates
        .into_iter()
        .flatten()
        .find_map(|path| executable(path).and_then(|exe| icon_data(&exe)))
}

pub(super) fn default_app_icon(path: &Path) -> Option<String> {
    use crate::desktop_launch::{
        resolve_file_association_app_id, resolve_file_association_executable,
    };
    // 必须展示默认应用而非文档类型图标或文件缩略图；部分商店应用只返回应用 ID，没有关联 EXE。
    resolve_file_association_executable(path)
        .filter(|exe| {
            exe == path
                || ![
                    "rundll32.exe",
                    "dllhost.exe",
                    "ApplicationFrameHost.exe",
                    "LaunchWinApp.exe",
                ]
                .iter()
                .any(|host| {
                    exe.file_name()
                        .is_some_and(|name| name.eq_ignore_ascii_case(host))
                })
        })
        .and_then(|exe| icon_data(&exe))
        .or_else(|| registered_app_icon(&resolve_file_association_app_id(path)?))
}

fn registered_app_icon(id: &str) -> Option<String> {
    elves_core::windows_integration::ComApartment::run_in_sta(|| {
        let item: Vec<u16> = format!(r"shell:AppsFolder\{id}")
            .encode_utf16()
            .chain([0])
            .collect();
        let factory: IShellItemImageFactory =
            unsafe { SHCreateItemFromParsingName(PCWSTR(item.as_ptr()), None) }.ok()?;
        let bitmap = BitmapHandle(
            unsafe { factory.GetImage(SIZE { cx: 32, cy: 32 }, SIIGBF_ICONONLY) }.ok()?,
        );
        let mut info = BITMAP::default();
        if unsafe {
            GetObjectW(
                HGDIOBJ(bitmap.0.0),
                size_of::<BITMAP>() as i32,
                Some((&mut info as *mut BITMAP).cast()),
            )
        } == 0
        {
            return None;
        }
        let (width, height) = (info.bmWidth.unsigned_abs(), info.bmHeight.unsigned_abs());
        if !(1..=32).contains(&width) || !(1..=32).contains(&height) {
            return None;
        }
        let dc = DeviceContext(unsafe { CreateCompatibleDC(None) });
        if dc.0.is_invalid() {
            return None;
        }
        let mut rgba = bitmap_pixels(dc.0, bitmap.0, width, height)?;
        for pixel in rgba.chunks_exact_mut(4) {
            pixel.swap(0, 2);
        }
        png_data_url(width, height, rgba)
    })
    .ok()
    .flatten()
}

fn icon_data_uncached(path: &Path) -> Option<String> {
    let path: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut large = HICON(std::ptr::null_mut());
    let mut small = HICON(std::ptr::null_mut());
    if unsafe {
        ExtractIconExW(
            PCWSTR(path.as_ptr()),
            0,
            Some(&mut large),
            Some(&mut small),
            1,
        )
    } == 0
    {
        return None;
    }
    let _large = IconHandle(large);
    let _small = IconHandle(small);
    let icon = if !large.0.is_null() { large } else { small };
    if icon.0.is_null() {
        return None;
    }
    let mut info = ICONINFO::default();
    unsafe { GetIconInfo(icon, &mut info) }.ok()?;
    let color = BitmapHandle(info.hbmColor);
    let mask = BitmapHandle(info.hbmMask);
    let source_is_mask = color.0.0.is_null();
    let source = if source_is_mask { mask.0 } else { color.0 };
    if source.0.is_null() {
        return None;
    }
    let mut bitmap = BITMAP::default();
    if unsafe {
        GetObjectW(
            HGDIOBJ(source.0),
            size_of::<BITMAP>() as i32,
            Some(&mut bitmap as *mut _ as *mut c_void),
        )
    } == 0
    {
        return None;
    }
    let width = bitmap.bmWidth.unsigned_abs();
    let mut height = bitmap.bmHeight.unsigned_abs();
    if source_is_mask && height % 2 == 0 {
        height /= 2;
    }
    if width == 0 || height == 0 || width > 256 || height > 256 {
        return None;
    }
    let dc = DeviceContext(unsafe { CreateCompatibleDC(HDC(std::ptr::null_mut())) });
    if dc.0.0.is_null() {
        return None;
    }
    let bgra = bitmap_pixels(dc.0, source, width, height)?;
    let mask = if source_is_mask {
        Some(bgra.clone())
    } else if !mask.0.0.is_null() {
        bitmap_pixels(dc.0, mask.0, width, height)
    } else {
        None
    };
    let has_alpha = !source_is_mask && bgra.chunks_exact(4).any(|pixel| pixel[3] != 0);
    let mut rgba = Vec::with_capacity(bgra.len());
    for (index, pixel) in bgra.chunks_exact(4).enumerate() {
        let alpha = if has_alpha {
            pixel[3]
        } else if mask.as_ref().is_some_and(|mask| mask[index * 4] != 0) {
            0
        } else {
            255
        };
        rgba.extend_from_slice(&[pixel[2], pixel[1], pixel[0], alpha]);
    }
    png_data_url(width, height, rgba)
}

fn is_cli_session_target(target: &str) -> bool {
    matches!(target, "wsl" | "codexCli" | "claudeCli" | "antigravityCli")
}

fn uses_terminal_host(target: &str) -> bool {
    target == "powershell" || is_cli_session_target(target)
}

fn is_batch_script(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
}

fn window_title(application: &Application, root: &Path) -> String {
    if let Some(session) = application.cli_session.as_ref() {
        return session.window_title.clone();
    }
    if let Some(shell) = application.wsl_shell.as_ref() {
        return format!("WSL · {} · {}", shell.distribution, shell.linux_cwd);
    }
    format!(
        "{} · {}",
        application.label,
        strip_verbatim_prefix(root, false).display()
    )
}

#[derive(Debug)]
struct LaunchCommandSpec {
    program: PathBuf,
    args: Vec<OsString>,
    current_dir: PathBuf,
}

fn command_spec(
    application: &Application,
    root: &Path,
    terminal: Option<&Path>,
    file: Option<&Path>,
) -> LaunchCommandSpec {
    let path = strip_verbatim_prefix(file.unwrap_or(root), false)
        .to_string_lossy()
        .into_owned();
    // 正文打开编辑器时传入原文件；终端进入文件所在目录，会话 CLI（WSL 与本机 CLI）仍按原会话身份恢复，不能执行文件内容或另建对话。
    let directory =
        if is_cli_session_target(application.target) || application.target == "githubDesktop" {
            root
        } else {
            file.and_then(Path::parent).unwrap_or(root)
        };
    let directory_path = strip_verbatim_prefix(directory, false)
        .to_string_lossy()
        .into_owned();
    let local_cli_batch = matches!(
        application.target,
        "codexCli" | "claudeCli" | "antigravityCli"
    ) && matches!(
        application.cli_session.as_ref().map(|s| &s.launch),
        Some(CliSessionLaunch::Local { .. })
    ) && is_batch_script(&application.executable);
    let direct_program = if local_cli_batch {
        crate::terminal_launch::windows_cmd_exe()
    } else {
        application.executable.clone()
    };
    let program = terminal.unwrap_or(&direct_program).to_path_buf();
    let mut args: Vec<OsString> = if terminal.is_some() {
        // 用户要求终端在当前会话目录可见打开；显式指定 PowerShell/WSL/本机 CLI，不能误用 Windows Terminal 的默认配置。
        crate::terminal_launch::wt_new_tab_prefix(
            directory,
            &window_title(application, directory),
            &direct_program,
        )
    } else {
        Vec::new()
    };
    match application.target {
        "githubDesktop" => {
            // GitHub Desktop 原生 CLI 使用 --cli-open；--path 只会启动程序而不会切到指定仓库。
            args.push(OsString::from("--cli-open"));
            args.push(strip_verbatim_prefix(root, false).into_os_string());
        }
        "gitBash" => {
            args.push(OsString::from(format!("--cd={directory_path}")));
        }
        "cmder" => {
            args.push(OsString::from("/START"));
            args.push(OsString::from(&directory_path));
        }
        "powershell" => {
            args.push(OsString::from("-NoExit"));
        }
        "wsl" => {
            // 用户要求纯 WSL 入口只进入对应 WSL 发行版、用户与工作目录的交互终端，不启动 CLI 会话。
            let shell = application
                .wsl_shell
                .as_ref()
                .expect("WSL shell context was validated");
            args.push(OsString::from("--distribution"));
            args.push(OsString::from(&shell.distribution));
            if !shell.user.is_empty() {
                args.push(OsString::from("--user"));
                args.push(OsString::from(&shell.user));
            }
            args.push(OsString::from("--cd"));
            args.push(OsString::from(&shell.linux_cwd));
        }
        "codexCli" | "claudeCli" | "antigravityCli" => {
            // 用户要求实例 CLI 会话入口无论本机还是 WSL 均统一归入对应实例入口并直接恢复当前会话：
            // - WSL 实例：在对应发行版、用户与 Linux 目录通过登录环境执行目标 CLI；
            // - 本机实例：.exe 直接执行，npm/nvm 包装的 .cmd/.bat 经 cmd.exe /c 调用。
            let session = application
                .cli_session
                .as_ref()
                .expect("CLI session launch context was validated");
            match &session.launch {
                CliSessionLaunch::Wsl {
                    distribution,
                    user,
                    linux_cwd,
                    executable,
                } => {
                    // 复用共享零双引号 WSL Bash 封装，规避 wt.exe 重拼子命令行时剥离内嵌 `"` 导致含空格路径拆词，
                    // 并对 Antigravity CLI 同步注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`。
                    let script = crate::terminal_launch::wsl_bash_exec_script(
                        application.target == "antigravityCli",
                    );
                    args.extend(crate::terminal_launch::build_wsl_login_exec_args(
                        distribution,
                        user,
                        linux_cwd,
                        crate::terminal_launch::WslBashInvocation::InlineCommand(&script),
                        executable,
                        &session.arguments,
                    ));
                }
                CliSessionLaunch::Local { .. } => {
                    if local_cli_batch {
                        args.push(OsString::from("/c"));
                        args.push(application.executable.as_os_str().to_os_string());
                    }
                    args.extend(session.arguments.iter().map(OsString::from));
                }
            }
        }
        _ => {
            args.push(OsString::from(&path));
        }
    }
    LaunchCommandSpec {
        program,
        args,
        current_dir: directory.to_path_buf(),
    }
}

fn validate_workspace_root(root: &Path) -> Result<(), ApiError> {
    let root_now = std::fs::canonicalize(root)
        .map_err(|_| ApiError::new(404, "会话工作目录不存在或无法读取"))?;
    if root_now != root || !root_now.is_dir() {
        return Err(ApiError::new(409, "会话工作目录已变化，请重新打开会话"));
    }
    Ok(())
}

fn title_hint_for(
    application: &Application,
    root: &Path,
    terminal: Option<&Path>,
    file: Option<&Path>,
) -> String {
    let title_path =
        if is_cli_session_target(application.target) || application.target == "githubDesktop" {
            root
        } else if application.target == "fileManager"
            || matches!(application.target, "powershell" | "gitBash" | "cmder")
        {
            file.and_then(Path::parent).unwrap_or(root)
        } else {
            file.unwrap_or(root)
        };
    if terminal.is_some() {
        window_title(application, title_path)
    } else {
        path_title_hint(title_path)
    }
}

fn additional_owner_exe_names(application: &Application, terminal: Option<&Path>) -> Vec<String> {
    match application.target {
        // PowerShell / WSL / 本机 CLI：显式通过 wt.exe 启动时宿主为 WindowsTerminal.exe；
        // 未走 wt.exe 时，Windows 11 默认终端设置也可能把控制台宿主转交给 WindowsTerminal.exe 或 OpenConsole/conhost。
        "powershell" | "wsl" | "codexCli" | "claudeCli" | "antigravityCli" => {
            crate::terminal_launch::terminal_owner_exe_names(terminal)
        }
        // Git Bash 启动器 git-bash.exe 会立即派生 mintty.exe 承载可见终端窗口。
        "gitBash" => vec!["mintty.exe".into()],
        // Cmder 启动器 Cmder.exe 会将可见窗口交给 ConEmu64.exe / ConEmu.exe。
        "cmder" => vec!["ConEmu64.exe".into(), "ConEmu.exe".into()],
        _ => Vec::new(),
    }
}

pub(super) fn start_launch(
    application: &Application,
    root: &Path,
) -> Result<PendingForeground, ApiError> {
    if application.target == "wsl" && application.wsl_shell.is_none() {
        return Err(ApiError::new(409, "当前对话没有可打开的 WSL 系统环境"));
    }
    if matches!(
        application.target,
        "codexCli" | "claudeCli" | "antigravityCli"
    ) && application.cli_session.is_none()
    {
        return Err(ApiError::new(409, "当前对话没有可恢复的终端会话"));
    }
    validate_workspace_root(root)?;
    let terminal = uses_terminal_host(application.target)
        .then(crate::terminal_launch::find_windows_terminal)
        .flatten();
    // 应用列表读取后文件可能被替换；实际启动前再次核对同一个允许根目录内的原文件，不能只相信网页路径。
    let file = application
        .file
        .as_ref()
        .map(|file| super::super::workspace::open_in_file_path(&file.root, &file.relative))
        .transpose()?;
    let title_hint = title_hint_for(application, root, terminal.as_deref(), file.as_deref());
    // 用户要求统一经 elves_core::desktop_launch 启动并激活前台：
    // PowerShell/WSL/本机 CLI 新建终端严格要求新窗口+标题匹配，编辑器/文件夹允许复用对应目录窗口。
    let request = match (application.target, file.as_deref()) {
        // 正文直达入口与“打开方式”的 Explorer 均定位已校验原文件，不能把 /select 当作普通 argv。
        ("fileManager", Some(file)) => LaunchRequest {
            action: LaunchAction::RevealFileInExplorer {
                path: file.to_path_buf(),
            },
            foreground_policy: ForegroundPolicy::FreshOrTitleMatch,
            title_hint: Some(title_hint),
        },
        _ => {
            let spec = command_spec(application, root, terminal.as_deref(), file.as_deref());
            LaunchRequest {
                action: LaunchAction::Executable {
                    program: spec.program,
                    args: spec.args,
                    current_dir: Some(spec.current_dir),
                    target_executable: Some(application.executable.clone()),
                    additional_owner_exe_names: additional_owner_exe_names(
                        application,
                        terminal.as_deref(),
                    ),
                    escape_wt_semicolon: terminal.is_some(),
                    preserve_electron_isolation: true,
                },
                foreground_policy: if uses_terminal_host(application.target) {
                    crate::terminal_launch::terminal_foreground_policy(terminal.as_deref())
                } else {
                    ForegroundPolicy::FreshOrTitleMatch
                },
                title_hint: Some(title_hint),
            }
        }
    };
    start_visible_app(&request)
        .map_err(|error| ApiError::new(422, &format!("无法启动 {}：{error}", application.label)))
}

pub(super) fn start_default_file(
    root: &Path,
    file: &FileTarget,
) -> Result<PendingForeground, ApiError> {
    validate_workspace_root(root)?;
    let file = super::super::workspace::open_in_file_path(&file.root, &file.relative)?;
    start_visible_app(&LaunchRequest {
        action: LaunchAction::DefaultFileAssociation { path: file },
        foreground_policy: ForegroundPolicy::BrowserOrSingleInstanceFallback,
        title_hint: None,
    })
    .map_err(|error| match error {
        LaunchError::NoFileAssociation(message) => {
            ApiError::new(422, format!("无法用 Default app 打开文件：{message}"))
        }
        other => ApiError::new(422, format!("无法用 Default app 打开文件：{other}")),
    })
}

fn safe_windows_onboarding_path(path: &Path) -> Option<String> {
    let raw = strip_verbatim_prefix(path, false)
        .to_string_lossy()
        .into_owned();
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() < 3
        || !bytes[0].is_ascii_alphabetic()
        || bytes[1] != b':'
        || (bytes[2] != b'\\' && bytes[2] != b'/')
        || trimmed.chars().any(|ch| {
            matches!(
                ch,
                '"' | '\'' | '&' | '|' | '<' | '>' | '^' | '%' | '$' | '`' | ';' | '\r' | '\n'
            ) || ch.is_control()
        })
    {
        return None;
    }
    Some(trimmed.to_owned())
}

fn windows_path_to_wsl_mnt(path: &Path) -> Option<String> {
    let raw = safe_windows_onboarding_path(path)?;
    let drive = (raw.as_bytes()[0] as char).to_ascii_lowercase();
    let rest = raw[3..].replace('\\', "/");
    Some(format!("/mnt/{drive}/{rest}"))
}

/// 使用 6 小时阈值清理 Windows 终端登录/引导退出信号目录下的过期临时脚本与信号文件，
/// 避免长时间停留的终端（尤其是逐行重读 `.cmd` 的窗口）被后续操作误删。
pub(crate) fn cleanup_stale_signal_files(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let max_age = Duration::from_secs(6 * 60 * 60);
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = path.symlink_metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        if meta
            .modified()
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age >= max_age)
        {
            let _ = std::fs::remove_file(&path);
        }
    }
}

/// 向 WSL 登录/引导 `.sh` 脚本追加退出信号原子写入 `on_exit` trap 块：
/// - `cleanup_suffix` 非空（如 `Some(".email")`）时，先清理对应临时辅助文件；
/// - 仅在尚未显式发信号（`signaled=0`）时，经 `.tmp` 原子替换将 `signal_payload` 写入 `signal_mnt`；
/// - 按 `trap_signals` 注册陷阱（如 `"EXIT HUP INT TERM"` 同时覆盖直接关窗/Ctrl+C，避免租约或等待轮询悬空；或 `"EXIT"`）。
pub(crate) fn push_wsl_exit_signal_trap_lines(
    lines: &mut Vec<String>,
    signal_mnt: &str,
    signal_payload: &str,
    trap_signals: &str,
    cleanup_suffix: Option<&str>,
) {
    lines.push("signaled=0".to_owned());
    lines.push("on_exit() {".to_owned());
    if let Some(suffix) = cleanup_suffix {
        lines.push(format!(
            "  rm -f '{signal_mnt}{suffix}' 2>/dev/null || true"
        ));
    }
    lines.push("  if [ \"$signaled\" -eq 0 ]; then".to_owned());
    lines.push("    signaled=1".to_owned());
    lines.push(format!(
        "    (printf '{signal_payload}\\n' > '{signal_mnt}.tmp' && mv -f '{signal_mnt}.tmp' '{signal_mnt}') 2>/dev/null || true"
    ));
    lines.push("  fi".to_owned());
    lines.push("}".to_owned());
    lines.push(format!("trap on_exit {trap_signals}"));
}

/// 校验 WSL 发行版、用户名与可执行文件路径，并构造经 `wsl.exe` + `/bin/bash -l` 启动的参数列表：
/// - 优先经临时 `.sh` 脚本文件执行（零内联双引号/分号，免疫 `wt.exe` 二次重拼引号破坏）；
/// - 临时脚本不可用或路径无法映射 `/mnt/<drive>/...` 时，调用 `build_inline` 回落到 `-lc` 内联脚本。
pub(crate) fn build_wsl_terminal_script_args<S: AsRef<str>>(
    distribution: &str,
    user: &str,
    executable: &str,
    extra_args: &[S],
    script_path: Option<&Path>,
    build_inline: impl FnOnce() -> String,
) -> Result<Vec<OsString>, ApiError> {
    use crate::terminal_launch::{WslBashInvocation, build_wsl_login_exec_args};

    let dist = distribution.trim();
    let wsl_user = user.trim();
    if dist.is_empty()
        || dist
            .chars()
            .any(|ch| matches!(ch, '"' | ';') || ch.is_control())
    {
        return Err(ApiError::new(400, "WSL 发行版名称包含不支持的字符"));
    }
    if wsl_user
        .chars()
        .any(|ch| matches!(ch, '"' | ';') || ch.is_control())
    {
        return Err(ApiError::new(400, "WSL 用户名包含不支持的字符"));
    }
    if executable.chars().any(|ch| ch == '"' || ch.is_control()) {
        return Err(ApiError::new(400, "实例可执行文件路径包含不支持的字符"));
    }
    if let Some(script_mnt) = script_path.and_then(windows_path_to_wsl_mnt) {
        Ok(build_wsl_login_exec_args(
            dist,
            wsl_user,
            "~",
            WslBashInvocation::ScriptFile(&script_mnt),
            executable,
            extra_args,
        ))
    } else {
        let inline = build_inline();
        Ok(build_wsl_login_exec_args(
            dist,
            wsl_user,
            "~",
            WslBashInvocation::InlineCommand(&inline),
            executable,
            extra_args,
        ))
    }
}

fn render_windows_agy_onboarding_batch(
    executable: &str,
    signal_file: Option<&Path>,
) -> Result<String, ApiError> {
    if executable.chars().any(|ch| {
        matches!(ch, '"' | '&' | '|' | '<' | '>' | '^' | '%' | '\r' | '\n') || ch.is_control()
    }) {
        return Err(ApiError::new(
            400,
            "Antigravity 可执行文件路径包含不支持的字符",
        ));
    }
    let mut lines = vec![
        "@echo off".to_owned(),
        "chcp 65001 >nul".to_owned(),
        // 显式关闭延迟环境变量扩展，防止全局开启 DelayedExpansion 的系统将路径中的 `!` 误作变量展开。
        "setlocal DisableDelayedExpansion".to_owned(),
        format!(
            "set \"{}={}\"",
            crate::antigravity::agy_update::AGY_DISABLE_AUTO_UPDATE_ENV,
            crate::antigravity::agy_update::AGY_DISABLE_AUTO_UPDATE_VALUE
        ),
        "echo 正在启动 Antigravity CLI，请按界面提示完成首次引导；完成后输入 /exit 或按 Ctrl+C 退出并关闭窗口，再回到 Elves 点击发送重试。".to_owned(),
        "echo.".to_owned(),
        format!("call \"{executable}\""),
        "set \"ELVES_EXIT=%ERRORLEVEL%\"".to_owned(),
    ];
    if let Some(sig) = signal_file.and_then(safe_windows_onboarding_path) {
        let tmp = format!("{sig}.tmp");
        lines.push(format!(">\"{tmp}\" echo done"));
        lines.push(format!("move /y \"{tmp}\" \"{sig}\" >nul 2>nul"));
    }
    lines.push("echo.".to_owned());
    lines.push("echo Antigravity CLI 已退出，可按回车键关闭窗口并回到 Elves 重试。".to_owned());
    lines.push("pause".to_owned());
    lines.push("exit /b %ELVES_EXIT%".to_owned());
    Ok(lines.join("\r\n") + "\r\n")
}

fn render_wsl_agy_onboarding_shell(signal_file: Option<&Path>) -> String {
    let signal_mnt = signal_file.and_then(windows_path_to_wsl_mnt);
    let mut lines = vec![format!(
        "export {}={}",
        crate::antigravity::agy_update::AGY_DISABLE_AUTO_UPDATE_ENV,
        crate::antigravity::agy_update::AGY_DISABLE_AUTO_UPDATE_VALUE
    )];
    if let Some(ref mnt) = signal_mnt {
        // 同时捕获 EXIT / HUP / INT / TERM，避免用户直接关闭终端窗口或 Ctrl+C 中断时漏写 .done 导致 helper 租约悬空满 5 分钟。
        push_wsl_exit_signal_trap_lines(&mut lines, mnt, "done", "EXIT HUP INT TERM", None);
    }
    lines.push("echo \"正在启动 Antigravity CLI，请按界面提示完成首次引导；完成后输入 /exit 或按 Ctrl+C 退出并关闭窗口，再回到 Elves 点击发送重试。\"".to_owned());
    lines.push("echo \"\"".to_owned());
    lines.push("\"$@\"".to_owned());
    lines.push("code=$?".to_owned());
    if let Some(ref mnt) = signal_mnt {
        lines.push("signaled=1".to_owned());
        lines.push(format!(
            "(printf 'done\\n' > '{mnt}.tmp' && mv -f '{mnt}.tmp' '{mnt}') 2>/dev/null || true"
        ));
    }
    lines.push("echo \"\"".to_owned());
    lines.push("echo \"Antigravity CLI 已退出，可按回车键关闭窗口并回到 Elves 重试。\"".to_owned());
    lines.push("read -r _".to_owned());
    lines.push("exit \"$code\"".to_owned());
    lines.join("\n") + "\n"
}

/// 启动可见终端运行对应本机或 WSL 实例的纯 `agy` 以完成首次 CLI 引导（不带 `--resume`，不锁定当前会话）：
/// - 遵守用户确认方案 1（2026-12-10）及 Antigravity 约束：强制注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，
///   固定在目标用户 Home 目录启动避免额外项目信任弹窗，并持有 `agy_update::lease_helper` 防止与后台自动更新冲突。
pub(super) async fn launch_agy_onboarding(
    config: &crate::antigravity::acp::EnvConfig,
    state_dir: &Path,
    antigravity: std::sync::Arc<crate::antigravity::Antigravity>,
) -> Result<(bool, String), ApiError> {
    use crate::antigravity::agy_update::{
        AGY_DISABLE_AUTO_UPDATE_ENV, AGY_DISABLE_AUTO_UPDATE_VALUE,
    };
    use crate::terminal_launch::{
        BASH_RUN_ARGS_ZERO_DQ, find_windows_terminal, terminal_foreground_policy,
        terminal_owner_exe_names, windows_cmd_exe, windows_wsl_exe, wt_new_tab_prefix,
    };

    let is_local = config.is_local();
    // 本机 Windows 分支先经 elves_core::strip_verbatim_prefix 剥离 `\\?\` / `\\?\UNC\` 扩展路径前缀，避免 `cmd.exe` 的 `call "\\?\C:\..."` 报错。
    let normalized_local_exe = is_local.then(|| {
        strip_verbatim_prefix(Path::new(config.executable.trim()), false)
            .to_string_lossy()
            .into_owned()
    });
    let exe = normalized_local_exe
        .as_deref()
        .unwrap_or(config.executable.trim())
        .trim();
    if exe.is_empty() || exe.chars().any(|ch| ch == '"' || ch.is_control()) {
        return Err(ApiError::new(
            409,
            "未检测到当前 Antigravity 实例的有效可执行文件",
        ));
    }
    let instance_label = if is_local {
        "本机".to_owned()
    } else {
        format!("WSL {}", config.distribution.trim())
    };
    let window_title = format!("Antigravity 首次引导 · {instance_label}");
    let local_home = directories::BaseDirs::new()
        .map(|dirs| dirs.home_dir().to_path_buf())
        .filter(|path| path.is_dir())
        .unwrap_or_else(std::env::temp_dir);
    let terminal = find_windows_terminal();
    let pick_signal_dir = |candidate: PathBuf| -> Option<PathBuf> {
        let normalized = strip_verbatim_prefix(&candidate, false);
        let probe = normalized.join(format!(".write-probe-{}.tmp", uuid::Uuid::new_v4()));
        let usable = if is_local {
            safe_windows_onboarding_path(&probe).is_some()
        } else {
            windows_path_to_wsl_mnt(&probe).is_some()
        };
        if !usable {
            return None;
        }
        std::fs::create_dir_all(&normalized).ok()?;
        std::fs::write(&probe, b"").ok()?;
        let _ = std::fs::remove_file(&probe);
        Some(normalized)
    };
    let signal_dir = pick_signal_dir(state_dir.join("onboarding-signals"))
        .or_else(|| pick_signal_dir(std::env::temp_dir().join("elves-onboarding-signals")));
    if let Some(ref dir) = signal_dir {
        cleanup_stale_signal_files(dir);
    }
    let signal_path = signal_dir
        .as_ref()
        .map(|dir| dir.join(format!("agy-onboarding-{}.done", uuid::Uuid::new_v4())));
    let script_path = if let Some(ref dir) = signal_dir {
        if is_local {
            let batch_path = dir.join(format!("onboarding-{}.cmd", uuid::Uuid::new_v4()));
            let script_text = render_windows_agy_onboarding_batch(exe, signal_path.as_deref())?;
            std::fs::write(&batch_path, script_text)
                .map_err(|err| ApiError::new(500, format!("无法准备引导终端脚本：{err}")))?;
            Some(batch_path)
        } else {
            let shell_path = dir.join(format!("onboarding-{}.sh", uuid::Uuid::new_v4()));
            let script_text = render_wsl_agy_onboarding_shell(signal_path.as_deref());
            std::fs::write(&shell_path, script_text)
                .map_err(|err| ApiError::new(500, format!("无法准备引导终端脚本：{err}")))?;
            Some(shell_path)
        }
    } else {
        None
    };

    let mut args: Vec<OsString> = Vec::new();
    let (direct_program, current_dir) = if is_local {
        let Some(ref batch) = script_path else {
            return Err(ApiError::new(
                500,
                "无法准备 Antigravity 引导终端脚本，已取消启动以避免触发自更新弹窗",
            ));
        };
        if terminal.is_some() {
            args.push(OsString::from("/c"));
            args.push(batch.as_os_str().to_os_string());
            (windows_cmd_exe(), local_home.clone())
        } else {
            (batch.clone(), local_home.clone())
        }
    } else {
        let empty_extra: &[&str] = &[];
        args = build_wsl_terminal_script_args(
            &config.distribution,
            &config.user,
            exe,
            empty_extra,
            script_path.as_deref(),
            || {
                format!(
                    "export {AGY_DISABLE_AUTO_UPDATE_ENV}={AGY_DISABLE_AUTO_UPDATE_VALUE}; {BASH_RUN_ARGS_ZERO_DQ}; echo ''; echo 'Antigravity CLI 已退出，可按回车键关闭窗口并回到 Elves 重试。'; read -r _"
                )
            },
        )
        .inspect_err(|_| {
            if let Some(ref script) = script_path {
                let _ = std::fs::remove_file(script);
            }
        })?;
        (windows_wsl_exe(), local_home.clone())
    };

    let (program, final_args) = if let Some(ref wt) = terminal {
        let mut wt_args = wt_new_tab_prefix(&current_dir, &window_title, &direct_program);
        wt_args.extend(args);
        (wt.clone(), wt_args)
    } else {
        (direct_program.clone(), args)
    };
    let request = LaunchRequest {
        action: LaunchAction::Executable {
            program,
            args: final_args,
            current_dir: Some(current_dir),
            target_executable: Some(direct_program),
            additional_owner_exe_names: terminal_owner_exe_names(terminal.as_deref()),
            escape_wt_semicolon: terminal.is_some(),
            preserve_electron_isolation: true,
        },
        foreground_policy: terminal_foreground_policy(terminal.as_deref()),
        title_hint: Some(window_title),
    };

    let lease = crate::antigravity::agy_update::lease_helper(config);
    let pending = match tokio::task::spawn_blocking(move || start_visible_app(&request))
        .await
        .map_err(|err| ApiError::new(503, format!("无法打开引导终端：{err}")))
        .and_then(|res| res.map_err(|err| ApiError::new(422, format!("无法打开引导终端：{err}"))))
    {
        Ok(pending) => pending,
        Err(err) => {
            drop(lease);
            if let Some(ref script) = script_path {
                let _ = std::fs::remove_file(script);
            }
            return Err(err);
        }
    };

    // 后台等待引导终端退出写入信号文件（最长 5 分钟）后释放 helper 租约并仅清理信号文件：
    // 严禁在此处删除 `.cmd`/`.sh` 临时脚本，因为 Windows `cmd.exe` 按偏移逐行重读批处理，
    // 收到 `.done` 时终端仍停在 `pause`（或 5 分钟超时时 `agy` 仍在运行），提前删脚本会导致批处理报“找不到批处理文件”；
    // 临时脚本统一由 `cleanup_stale_signal_files` 的 6 小时过期策略回收（与登录终端一致）。
    tokio::spawn(async move {
        let _lease = lease;
        let deadline = Instant::now() + Duration::from_secs(300);
        let mut interval = tokio::time::interval(Duration::from_millis(500));
        loop {
            interval.tick().await;
            if !antigravity.is_accepting() || Instant::now() >= deadline {
                break;
            }
            if let Some(ref sig) = signal_path
                && sig.is_file()
            {
                break;
            }
        }
        if let Some(ref sig) = signal_path {
            let _ = std::fs::remove_file(sig);
            let _ = std::fs::remove_file(format!("{}.tmp", sig.display()));
        }
    });

    let outcome = tokio::task::spawn_blocking(move || pending.wait_foreground())
        .await
        .unwrap_or(crate::desktop_launch::LaunchOutcome { foreground: false });
    Ok((outcome.foreground, instance_label))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_with_registration_only_accepts_the_named_executable() {
        let name = "sublime_text.exe";
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
        std::fs::create_dir_all(&root).unwrap();
        let fixture = tempfile::Builder::new()
            .prefix("open-in-")
            .tempdir_in(root)
            .unwrap();
        let folder = fixture.path().join("编辑器 with spaces");
        std::fs::create_dir(&folder).unwrap();
        let editor = folder.join(name);
        std::fs::File::create(&editor).unwrap();
        let quoted = format!("\"{}\" --wait \"%1\"", editor.display());
        assert_eq!(
            open_with_executable(&quoted, "SUBLIME_TEXT.EXE").as_ref(),
            Some(&editor)
        );
        assert!(open_with_executable(&quoted, "Code.exe").is_none());
        let system = PathBuf::from(std::env::var_os("WINDIR").unwrap()).join("explorer.exe");
        if !system.to_string_lossy().contains([' ', '\t']) {
            assert_eq!(
                open_with_executable(&format!("  {}\t%1", system.display()), "explorer.exe"),
                Some(system)
            );
        }
        assert!(open_with_executable(&format!("{} \"%1\"", editor.display()), name).is_none());
        for invalid in [
            "",
            r#""C:\Tools\other.exe" "D:\Editor\sublime_text.exe" "%1""#,
            r#""C:\Tools\sublime_text.exe"suffix "%1""#,
            r#""C:\Tools\sublime_text.exe"#,
            r#"D:\Sublime Text\sublime_text.exe "%1""#,
            r#""sublime_text.exe" "%1""#,
            r#""C:sublime_text.exe" "%1""#,
            r#""\\server\share\sublime_text.exe" "%1""#,
            r#""\\.\pipe\sublime_text.exe" "%1""#,
        ] {
            assert_eq!(open_with_executable(invalid, name), None, "{invalid:?}");
        }
        std::fs::remove_file(editor).unwrap();
        assert_eq!(open_with_executable(&quoted, name), None);
    }

    fn application(target: &'static str, executable: &str) -> Application {
        Application {
            target,
            label: target,
            executable: executable.into(),
            wsl_shell: None,
            cli_session: None,
            file: None,
        }
    }

    fn args(spec: &LaunchCommandSpec) -> Vec<String> {
        spec.args
            .iter()
            .map(|value| value.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn editors_receive_one_workspace_path_and_terminals_receive_start_directories() {
        let root = Path::new(r"E:\工作区 with spaces\a;b");
        let idea = command_spec(
            &application("intellij", r"C:\Apps\idea64.exe"),
            root,
            None,
            None,
        );
        assert_eq!(args(&idea), [root.to_str().unwrap()]);
        let powershell = command_spec(
            &application("powershell", r"C:\Apps\pwsh.exe"),
            root,
            None,
            None,
        );
        assert_eq!(args(&powershell), ["-NoExit"]);
        assert_eq!(powershell.current_dir.as_path(), root);
        let powershell = command_spec(
            &application("powershell", r"C:\Apps\pwsh.exe"),
            root,
            Some(Path::new(r"C:\Apps\wt.exe")),
            None,
        );
        assert_eq!(powershell.program, PathBuf::from(r"C:\Apps\wt.exe"));
        let values = args(&powershell);
        assert_eq!(
            &values[..6],
            [
                "-w",
                "new",
                "new-tab",
                "-d",
                root.to_str().unwrap(),
                "--title"
            ]
        );
        assert_eq!(
            &values[7..],
            ["--suppressApplicationTitle", r"C:\Apps\pwsh.exe", "-NoExit"]
        );
    }

    #[test]
    fn file_editors_receive_exact_file_and_terminals_use_parent_directory() {
        let root = Path::new(r"E:\repo");
        let file = Path::new(r"E:\repo\子目录 with spaces\a;b.ts");
        for target in ["vscode", "visualStudio", "intellij", "sublimeText", "rider"] {
            let editor = command_spec(
                &application(target, r"C:\Apps\editor.exe"),
                root,
                None,
                Some(file),
            );
            assert_eq!(args(&editor), [file.to_str().unwrap()], "{target}");
            assert_eq!(editor.current_dir.as_path(), file.parent().unwrap());
        }
        let bash = command_spec(
            &application("gitBash", r"C:\Apps\git-bash.exe"),
            root,
            None,
            Some(file),
        );
        assert_eq!(
            args(&bash),
            [format!("--cd={}", file.parent().unwrap().display())]
        );
        let powershell = command_spec(
            &application("powershell", r"C:\Apps\pwsh.exe"),
            root,
            None,
            Some(file),
        );
        assert_eq!(args(&powershell), ["-NoExit"]);
        assert_eq!(powershell.current_dir.as_path(), file.parent().unwrap());
    }

    #[test]
    fn wsl_keeps_session_identity_even_for_a_windows_mounted_project() {
        // 1) 实例 CLI 入口（WSL Claude）进入当前会话
        let mut cli_app = application("claudeCli", r"C:\Windows\System32\wsl.exe");
        cli_app.cli_session = Some(super::super::CliSession {
            backend: "claude",
            instance_id: "claude:wsl:fixture".into(),
            launch: CliSessionLaunch::Wsl {
                distribution: "wsl-elves-us".into(),
                user: "elves-test".into(),
                linux_cwd: "/mnt/e/项目".into(),
                executable: "/home/elves-test/.local/bin/claude".into(),
            },
            arguments: vec!["--resume".into(), "native-id".into()],
            window_title: "Claude CLI · fixture [native-id]".into(),
        });
        // 2) 纯 WSL 入口仅进入对应 WSL 系统目录
        let mut wsl_app = application("wsl", r"C:\Windows\System32\wsl.exe");
        wsl_app.wsl_shell = Some(WslShellContext {
            distribution: "wsl-elves-us".into(),
            user: "elves-test".into(),
            linux_cwd: "/mnt/e/项目".into(),
        });
        for root in [
            r"E:\项目",
            r"\\wsl.localhost\wsl-elves-us\home\elves-test\项目",
        ] {
            let cli_spec = command_spec(&cli_app, Path::new(root), None, None);
            assert_eq!(
                args(&cli_spec),
                [
                    "--distribution",
                    "wsl-elves-us",
                    "--user",
                    "elves-test",
                    "--cd",
                    "/mnt/e/项目",
                    "--exec",
                    "/bin/bash",
                    "-lc",
                    crate::terminal_launch::BASH_EXEC_ARGS_ZERO_DQ,
                    "--",
                    "/home/elves-test/.local/bin/claude",
                    "--resume",
                    "native-id"
                ]
            );
            assert!(
                args(&cli_spec).iter().all(|arg| !arg.contains('"')),
                "WSL CLI 启动参数不得含双引号，避免 wt.exe 二次重拼拆词"
            );
            let mut agy_cli_app = application("antigravityCli", r"C:\Windows\System32\wsl.exe");
            agy_cli_app.cli_session = Some(super::super::CliSession {
                backend: "antigravity",
                instance_id: "antigravity:wsl:fixture".into(),
                launch: CliSessionLaunch::Wsl {
                    distribution: "wsl-elves-us".into(),
                    user: "elves-test".into(),
                    linux_cwd: "/mnt/e/项目".into(),
                    executable: "/home/elves-test/.local/bin/agy".into(),
                },
                arguments: vec!["--resume".into(), "native-id".into()],
                window_title: "Antigravity CLI · fixture [native-id]".into(),
            });
            let agy_cli_spec = command_spec(
                &agy_cli_app,
                Path::new(root),
                Some(Path::new(r"C:\Apps\wt.exe")),
                None,
            );
            let agy_args = args(&agy_cli_spec);
            assert!(agy_args.iter().all(|arg| !arg.contains('"')));
            assert!(
                agy_args
                    .iter()
                    .any(|arg| arg.contains("AGY_CLI_DISABLE_AUTO_UPDATE=true"))
            );
            let wsl_spec = command_spec(&wsl_app, Path::new(root), None, None);
            assert_eq!(
                args(&wsl_spec),
                [
                    "--distribution",
                    "wsl-elves-us",
                    "--user",
                    "elves-test",
                    "--cd",
                    "/mnt/e/项目",
                ]
            );
        }
    }

    #[test]
    fn local_cli_targets_launch_resume_command_for_exe_and_cmd_wrappers() {
        let root = Path::new(r"E:\工作区\demo");
        let mut claude_app = application("claudeCli", r"C:\Users\me\.local\bin\claude.exe");
        claude_app.cli_session = Some(super::super::CliSession {
            backend: "claude",
            instance_id: "claude:local".into(),
            launch: CliSessionLaunch::Local {
                executable: PathBuf::from(r"C:\Users\me\.local\bin\claude.exe"),
            },
            arguments: vec![
                "--resume".into(),
                "11111111-1111-4111-8111-111111111111".into(),
            ],
            window_title: "Claude CLI · demo [11111111]".into(),
        });
        let spec_wt = command_spec(&claude_app, root, Some(Path::new(r"C:\Apps\wt.exe")), None);
        assert_eq!(spec_wt.program, PathBuf::from(r"C:\Apps\wt.exe"));
        assert_eq!(
            args(&spec_wt),
            [
                "-w",
                "new",
                "new-tab",
                "-d",
                r"E:\工作区\demo",
                "--title",
                "Claude CLI · demo [11111111]",
                "--suppressApplicationTitle",
                r"C:\Users\me\.local\bin\claude.exe",
                "--resume",
                "11111111-1111-4111-8111-111111111111",
            ]
        );

        let mut codex_cmd = application("codexCli", r"C:\nvm4w\nodejs\codex.cmd");
        codex_cmd.cli_session = Some(super::super::CliSession {
            backend: "codex",
            instance_id: "codex:local".into(),
            launch: CliSessionLaunch::Local {
                executable: PathBuf::from(r"C:\nvm4w\nodejs\codex.cmd"),
            },
            arguments: vec!["resume".into(), "thread-abc12345".into()],
            window_title: "Codex CLI · demo [thread-a]".into(),
        });
        let spec_cmd = command_spec(&codex_cmd, root, Some(Path::new(r"C:\Apps\wt.exe")), None);
        let cmd_args = args(&spec_cmd);
        assert!(
            cmd_args[8].to_ascii_lowercase().ends_with("cmd.exe"),
            "batch wrapper 必须经 cmd.exe /c 启动: {cmd_args:?}"
        );
        assert_eq!(
            &cmd_args[9..],
            [
                "/c",
                r"C:\nvm4w\nodejs\codex.cmd",
                "resume",
                "thread-abc12345"
            ]
        );

        let mut agy_app = application(
            "antigravityCli",
            r"C:\Users\me\AppData\Local\agy\bin\agy.exe",
        );
        agy_app.cli_session = Some(super::super::CliSession {
            backend: "antigravity",
            instance_id: "antigravity:local".into(),
            launch: CliSessionLaunch::Local {
                executable: PathBuf::from(r"C:\Users\me\AppData\Local\agy\bin\agy.exe"),
            },
            arguments: vec!["--resume".into(), "conv-98765432".into()],
            window_title: "Antigravity CLI · demo [conv-987]".into(),
        });
        let spec_agy = command_spec(&agy_app, root, None, None);
        assert_eq!(
            spec_agy.program,
            PathBuf::from(r"C:\Users\me\AppData\Local\agy\bin\agy.exe")
        );
        assert_eq!(args(&spec_agy), ["--resume", "conv-98765432"]);
        assert_eq!(spec_agy.current_dir.as_path(), root);
    }

    #[test]
    fn icon_png_encoding_preserves_rgba_pixels() {
        use base64::Engine as _;
        let pixels = vec![255, 0, 0, 255, 0, 0, 255, 128];
        let url = png_data_url(2, 1, pixels.clone()).unwrap();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(url.strip_prefix("data:image/png;base64,").unwrap())
            .unwrap();
        let image = image::load_from_memory(&bytes).unwrap().to_rgba8();
        assert_eq!((image.width(), image.height()), (2, 1));
        assert_eq!(image.into_raw(), pixels);
    }

    fn assert_visible_png(data: &str) -> (u32, u32) {
        use base64::Engine as _;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data.strip_prefix("data:image/png;base64,").unwrap())
            .unwrap();
        let image = image::load_from_memory(&bytes).unwrap().to_rgba8();
        assert!((1..=256).contains(&image.width()) && (1..=256).contains(&image.height()));
        assert!(image.pixels().any(|pixel| pixel.0[3] != 0));
        image.dimensions()
    }

    #[test]
    fn installed_open_in_programs_use_their_native_icons_when_available() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        for spec in super::super::TARGET_SPECS {
            let Some(executable) = find_application(spec.id, root) else {
                continue;
            };
            let mut app = application(spec.id, "");
            app.executable = executable;
            let data = super::super::application_icon(&app);
            assert_eq!(data, icon_data(&app.executable), "{}", spec.label);
            if let Some(data) = data {
                eprintln!(
                    "{}：{:?}，{}",
                    spec.label,
                    assert_visible_png(&data),
                    app.executable.display()
                );
            } else {
                assert!(
                    !matches!(spec.id, "gitBash" | "wsl" | "fileManager"),
                    "{}",
                    spec.label
                );
            }
        }
    }

    #[test]
    fn session_cli_icon_never_uses_the_terminal_host_or_script_icon() {
        let exe = file_manager_executable().unwrap();
        let native = icon_data(&exe).unwrap();
        let mut app = application("claudeCli", exe.to_str().unwrap());
        let session = super::super::CliSession {
            backend: "claude",
            instance_id: "fixture".into(),
            launch: CliSessionLaunch::Local { executable: exe },
            arguments: Vec::new(),
            window_title: String::new(),
        };
        app.cli_session = Some(session.clone());
        assert_eq!(super::super::application_icon(&app), Some(native));
        for launch in [
            CliSessionLaunch::Local {
                executable: app.executable.with_extension("cmd"),
            },
            CliSessionLaunch::Wsl {
                distribution: "fixture".into(),
                user: String::new(),
                linux_cwd: "/".into(),
                executable: "/usr/bin/claude".into(),
            },
        ] {
            app.cli_session = Some(super::super::CliSession {
                launch,
                ..session.clone()
            });
            assert!(super::super::application_icon(&app).is_none());
        }
    }

    #[test]
    fn default_file_entry_uses_the_selected_files_handler_without_exposing_paths() {
        let exe = file_manager_executable().unwrap();
        let entries = super::super::build_file_target_entries(Vec::new(), false, Some(&exe));
        let expected = icon_data(&exe).unwrap();
        assert_eq!(entries[0]["icon"].as_str(), Some(expected.as_str()));
        assert!(!entries[0].to_string().contains("explorer.exe"));
        assert!(default_app_icon(Path::new("sample.elves_open_in_no_association")).is_none());
        for path in [
            Path::new("sample.md"),
            Path::new("sample.txt"),
            Path::new("sample.png"),
        ] {
            if let Some(data) = default_app_icon(path) {
                eprintln!(
                    "默认应用 {}：{:?}",
                    path.display(),
                    assert_visible_png(&data)
                );
            }
        }
    }

    #[test]
    #[ignore = "手动验收：设置预期 EXE 时只核对识别路径，否则在桌面打开指定应用"]
    fn desktop_open_in_smoke() {
        let target =
            std::env::var("ELVES_OPEN_IN_SMOKE_TARGET").unwrap_or_else(|_| "fileManager".into());
        let root =
            std::fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")).unwrap();
        let spec = super::super::target_spec(&target).unwrap();
        let (target, label) = (spec.id, spec.label);
        let executable = find_application(target, &root).expect("目标应用必须已安装");
        eprintln!("检测到 {label}: {}", executable.display());
        if let Some(expected) = std::env::var_os("ELVES_OPEN_IN_SMOKE_EXPECTED_EXE") {
            assert_eq!(
                std::fs::canonicalize(&executable).unwrap(),
                std::fs::canonicalize(expected).unwrap(),
            );
            return;
        }
        let outcome = start_launch(
            &Application {
                target,
                label,
                executable,
                wsl_shell: None,
                cli_session: None,
                file: None,
            },
            &root,
        )
        .unwrap()
        .wait_foreground();
        eprintln!("前台确认: {}", outcome.foreground);
        assert!(outcome.foreground, "启动成功但前台验收尚未通过");
    }

    #[test]
    fn push_wsl_exit_signal_trap_lines_preserves_signal_and_cleanup_variants() {
        let mnt = "/mnt/c/Users/dev/.elves/signals/agy.done";
        for (payload, trap_signals, cleanup_suffix, expect_cleanup) in [
            ("done", "EXIT HUP INT TERM", None, false),
            ("ok", "EXIT HUP INT TERM", None, false),
            ("fail", "EXIT", None, false),
            ("fail", "EXIT", Some(".email"), true),
        ] {
            let mut lines = Vec::new();
            push_wsl_exit_signal_trap_lines(&mut lines, mnt, payload, trap_signals, cleanup_suffix);
            let mut expected = vec!["signaled=0".to_owned(), "on_exit() {".to_owned()];
            if expect_cleanup {
                expected.push(format!("  rm -f '{mnt}.email' 2>/dev/null || true"));
            }
            expected.extend([
                "  if [ \"$signaled\" -eq 0 ]; then".to_owned(),
                "    signaled=1".to_owned(),
                format!(
                    "    (printf '{payload}\\n' > '{mnt}.tmp' && mv -f '{mnt}.tmp' '{mnt}') 2>/dev/null || true"
                ),
                "  fi".to_owned(),
                "}".to_owned(),
                format!("trap on_exit {trap_signals}"),
            ]);
            assert_eq!(lines, expected, "payload={payload} trap={trap_signals}");
        }
    }

    #[test]
    fn build_wsl_terminal_script_args_validates_inputs_and_selects_invocation() {
        let mut inline_called = false;
        let script_args = build_wsl_terminal_script_args(
            " wsl-elves-us ",
            " elves-test ",
            "/home/elves-test/.local/bin/agy",
            &["acp", "--login"],
            Some(Path::new(r"C:\Users\dev\.elves\login.sh")),
            || {
                inline_called = true;
                "inline-fallback".to_owned()
            },
        )
        .unwrap();
        assert!(!inline_called);
        let script_strs: Vec<String> = script_args
            .iter()
            .map(|item| item.to_string_lossy().into_owned())
            .collect();
        assert!(script_strs.contains(&"/mnt/c/Users/dev/.elves/login.sh".to_owned()));
        assert!(script_strs.contains(&"acp".to_owned()));
        assert!(script_strs.contains(&"--login".to_owned()));

        let inline_args = build_wsl_terminal_script_args(
            "wsl-elves-us",
            "",
            "/usr/bin/agy",
            &[] as &[&str],
            None,
            || "echo inline-ok".to_owned(),
        )
        .unwrap();
        let inline_strs: Vec<String> = inline_args
            .iter()
            .map(|item| item.to_string_lossy().into_owned())
            .collect();
        assert!(inline_strs.contains(&"-lc".to_owned()));
        assert!(inline_strs.contains(&"echo inline-ok".to_owned()));

        for (dist, user, exe, expected_msg) in [
            ("", "u", "/bin/agy", "WSL 发行版名称包含不支持的字符"),
            (
                "bad;dist",
                "u",
                "/bin/agy",
                "WSL 发行版名称包含不支持的字符",
            ),
            (
                "bad\"dist",
                "u",
                "/bin/agy",
                "WSL 发行版名称包含不支持的字符",
            ),
            ("wsl", "bad;user", "/bin/agy", "WSL 用户名包含不支持的字符"),
            ("wsl", "bad\nuser", "/bin/agy", "WSL 用户名包含不支持的字符"),
            (
                "wsl",
                "u",
                "/bin/a\"gy",
                "实例可执行文件路径包含不支持的字符",
            ),
            (
                "wsl",
                "u",
                "/bin/a\ngy",
                "实例可执行文件路径包含不支持的字符",
            ),
        ] {
            let err = build_wsl_terminal_script_args(dist, user, exe, &[] as &[&str], None, || {
                String::new()
            })
            .unwrap_err();
            assert_eq!(err.message, expected_msg);
        }
    }
}
