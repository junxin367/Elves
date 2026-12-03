use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::path::{Path, PathBuf};

use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance, CoTaskMemFree};
use windows::Win32::UI::Shell::{
    AL_EFFECTIVE, ASSOCF_INIT_FIXED_PROGID, ASSOCF_INIT_IGNOREUNKNOWN, ASSOCSTR_EXECUTABLE,
    AT_URLPROTOCOL, ApplicationAssociationRegistration, AssocQueryStringW,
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
            let association =
                match unsafe { registration.QueryCurrentDefault(protocol, AT_URLPROTOCOL, AL_EFFECTIVE) }
                {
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
                last_error = LaunchError::DefaultBrowserUnavailable("系统默认浏览器路径无效".into());
                continue;
            }
            let path = PathBuf::from(OsString::from_wide(&executable[..length as usize - 1]));
            if path
                .file_name()
                .is_some_and(|name| name.eq_ignore_ascii_case("OpenWith.exe"))
                || !path.is_absolute()
                || !path.is_file()
            {
                last_error = LaunchError::DefaultBrowserUnavailable("系统默认浏览器路径无效".into());
                continue;
            }
            return Ok(path);
        }
        Err(last_error)
    })
    .map_err(|_| LaunchError::DefaultBrowserUnavailable("无法读取系统默认浏览器".into()))?
}

/// 按文件扩展名只读预查默认关联程序可执行路径，仅用于启动后的前台窗口匹配；查不到时返回 None，不阻断 ShellExecute。
pub(super) fn resolve_file_association_executable(path: &Path) -> Option<PathBuf> {
    let ext = path.extension()?.to_str()?;
    if ext.is_empty() || ext.len() > 64 || !ext.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
        return None;
    }
    if ext.eq_ignore_ascii_case("exe") {
        return (path.is_absolute() && path.is_file()).then(|| path.to_path_buf());
    }
    let dot_ext: Vec<u16> = format!(".{ext}").encode_utf16().chain([0]).collect();
    let mut executable = vec![0u16; 32_768];
    let mut length = executable.len() as u32;
    let result = unsafe {
        AssocQueryStringW(
            ASSOCF_INIT_IGNOREUNKNOWN,
            ASSOCSTR_EXECUTABLE,
            PCWSTR(dot_ext.as_ptr()),
            w!("open"),
            PWSTR(executable.as_mut_ptr()),
            &mut length,
        )
    };
    if result.is_err() || length < 2 || length as usize > executable.len() {
        return None;
    }
    let candidate = PathBuf::from(OsString::from_wide(&executable[..length as usize - 1]));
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
        assert_eq!(resolve_file_association_executable(Path::new("README")), None);
        assert_eq!(
            resolve_file_association_executable(Path::new("file.elves_no_such_ext_99999")),
            None
        );
        // .txt 在标准 Windows 桌面环境通常有默认关联（如 notepad.exe），若存在则必须指向真实 .exe。
        if let Some(exe) = resolve_file_association_executable(Path::new("demo.txt")) {
            assert!(exe.is_absolute() && exe.is_file());
            assert!(exe.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("exe")));
        }
    }
}
