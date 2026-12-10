use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::path::{Path, PathBuf};

use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance, CoTaskMemFree};
use windows::Win32::UI::Shell::{
    AL_EFFECTIVE, ASSOCF_INIT_FIXED_PROGID, ASSOCF_INIT_IGNOREUNKNOWN, ASSOCSTR, ASSOCSTR_APPID,
    ASSOCSTR_EXECUTABLE, AT_URLPROTOCOL, ApplicationAssociationRegistration, AssocQueryStringW,
    IApplicationAssociationRegistration,
};
use windows::core::{PCWSTR, PWSTR, w};

use super::LaunchError;

/// 通过 Windows COM 接口查询指定 URL 协议（优先按传入 scheme，失败时在 http/https 之间回退）
/// 的系统默认浏览器可执行文件完整路径，不猜浏览器也不解析命令模板。
pub(super) fn resolve_default_browser_executable(scheme: &str) -> Result<PathBuf, LaunchError> {
    let prefer_http = scheme.eq_ignore_ascii_case("http");
    crate::windows_integration::ComApartment::run_in_sta(move || {
        let schemes = if prefer_http {
            [w!("http"), w!("https")]
        } else {
            [w!("https"), w!("http")]
        };
        let registration: IApplicationAssociationRegistration = unsafe {
            CoCreateInstance(
                &ApplicationAssociationRegistration,
                None,
                CLSCTX_INPROC_SERVER,
            )
        }
        .map_err(|_| LaunchError::DefaultBrowserUnavailable("无法读取系统默认浏览器".into()))?;
        let mut last_error =
            LaunchError::DefaultBrowserUnavailable("请先在系统设置中选择默认浏览器".into());
        for protocol in schemes {
            let association = match unsafe {
                registration.QueryCurrentDefault(protocol, AT_URLPROTOCOL, AL_EFFECTIVE)
            } {
                Ok(value) => value,
                Err(_) => {
                    last_error = LaunchError::DefaultBrowserUnavailable(
                        "请先在系统设置中选择默认浏览器".into(),
                    );
                    continue;
                }
            };
            let mut executable = vec![0u16; 32_768];
            let mut length = executable.len() as u32;
            let result = unsafe {
                let result = AssocQueryStringW(
                    ASSOCF_INIT_FIXED_PROGID,
                    ASSOCSTR_EXECUTABLE,
                    PCWSTR(association.as_ptr()),
                    w!("open"),
                    PWSTR(executable.as_mut_ptr()),
                    &mut length,
                );
                CoTaskMemFree(Some(association.as_ptr().cast()));
                result
            };
            if result.is_err() {
                last_error = LaunchError::DefaultBrowserUnavailable(
                    "无法识别系统默认浏览器，请先在系统设置中选择默认浏览器".into(),
                );
                continue;
            }
            if length < 2 || length as usize > executable.len() {
                last_error =
                    LaunchError::DefaultBrowserUnavailable("系统默认浏览器路径无效".into());
                continue;
            }
            let path = PathBuf::from(OsString::from_wide(&executable[..length as usize - 1]));
            if path
                .file_name()
                .is_some_and(|name| name.eq_ignore_ascii_case("OpenWith.exe"))
                || !path.is_absolute()
                || !path.is_file()
            {
                last_error =
                    LaunchError::DefaultBrowserUnavailable("系统默认浏览器路径无效".into());
                continue;
            }
            return Ok(path);
        }
        Err(last_error)
    })
    .map_err(|_| LaunchError::DefaultBrowserUnavailable("无法读取系统默认浏览器".into()))?
}

fn association_value(ext: &str, kind: ASSOCSTR) -> Option<OsString> {
    if ext.is_empty()
        || ext.len() > 64
        || !ext
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return None;
    }
    let dot_ext: Vec<u16> = format!(".{ext}").encode_utf16().chain([0]).collect();
    let mut value = vec![0u16; 32_768];
    let mut length = value.len() as u32;
    let result = unsafe {
        AssocQueryStringW(
            ASSOCF_INIT_IGNOREUNKNOWN,
            kind,
            PCWSTR(dot_ext.as_ptr()),
            w!("open"),
            PWSTR(value.as_mut_ptr()),
            &mut length,
        )
    };
    if result.is_err() || length < 2 || length as usize > value.len() {
        return None;
    }
    Some(OsString::from_wide(&value[..length as usize - 1]))
}

/// 只读预查原文件的默认应用，用于前台匹配和 Open in 图标；查不到不阻断系统打开动作。
pub fn resolve_file_association_executable(path: &Path) -> Option<PathBuf> {
    let ext = path.extension()?.to_str()?;
    if ext.eq_ignore_ascii_case("exe") {
        return (path.is_absolute() && path.is_file()).then(|| path.to_path_buf());
    }
    let candidate = PathBuf::from(association_value(ext, ASSOCSTR_EXECUTABLE)?);
    if candidate
        .file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case("OpenWith.exe"))
    {
        return None;
    }
    (candidate.is_absolute()
        && candidate
            .extension()
            .is_some_and(|item| item.eq_ignore_ascii_case("exe"))
        && candidate.is_file())
    .then_some(candidate)
}

/// 返回可安全作为 AppsFolder 单个子项使用的默认应用 ID；不解析关联命令或打开文件。
pub fn resolve_file_association_app_id(path: &Path) -> Option<String> {
    let ext = path.extension()?.to_str()?;
    if ext.eq_ignore_ascii_case("exe") {
        return None;
    }
    let id = association_value(ext, ASSOCSTR_APPID)?.into_string().ok()?;
    (id.len() <= 128
        && id.bytes().any(|b| b.is_ascii_alphanumeric())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-!{}".contains(&b)))
    .then_some(id)
}

/// 返回系统 `explorer.exe` 绝对路径，供文件定位与目录打开统一用于前台窗口归属匹配。
pub(super) fn explorer_executable() -> PathBuf {
    let root = std::env::var_os("SystemRoot")
        .or_else(|| std::env::var_os("WINDIR"))
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let candidate = root.join("explorer.exe");
    if candidate.is_file() {
        candidate
    } else {
        PathBuf::from(r"C:\Windows\explorer.exe")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn com_sta_runner_works_even_when_caller_thread_is_mta() {
        use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize};

        let result = std::thread::spawn(|| {
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            assert!(hr.is_ok(), "MTA init failed: {hr:?}");
            let explorer = crate::windows_integration::ComApartment::run_in_sta(|| {
                // 在 MTA 线程中切换到临时 STA 执行查询，不能因 RPC_E_CHANGED_MODE 失败。
                resolve_default_browser_executable("https").is_ok()
            });
            unsafe { CoUninitialize() };
            explorer
        })
        .join()
        .unwrap();
        assert!(result.is_ok(), "run_in_sta from MTA failed: {result:?}");
    }

    #[test]
    fn explorer_executable_points_to_windows_explorer() {
        let explorer = explorer_executable();
        assert!(explorer.is_absolute());
        assert!(explorer.is_file());
        assert!(
            explorer
                .file_name()
                .is_some_and(|name| name.eq_ignore_ascii_case("explorer.exe"))
        );
    }

    #[test]
    fn file_association_lookup_handles_unknown_or_missing_extensions_safely() {
        assert_eq!(
            resolve_file_association_executable(Path::new("README")),
            None
        );
        assert_eq!(
            resolve_file_association_executable(Path::new("file.elves_no_such_ext_99999")),
            None
        );
        // .txt 在标准 Windows 桌面环境通常有默认关联（如 notepad.exe），若存在则必须指向真实 .exe。
        if let Some(exe) = resolve_file_association_executable(Path::new("demo.txt")) {
            assert!(exe.is_absolute() && exe.is_file());
            assert!(
                exe.extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
            );
        }
    }
}
