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
        use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
        use windows::Win32::System::Com::{
            COINIT_APARTMENTTHREADED, COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize,
        };

        struct MtaGuard;
        impl Drop for MtaGuard {
            fn drop(&mut self) {
                unsafe { CoUninitialize() };
            }
        }

        // 先在常规线程采集基线结果，与后续 MTA 线程结果做精确比对，避免吞掉真实错误。
        let baseline = resolve_default_browser_executable("https");

        let (sta_probe_result, mta_browser_result) = std::thread::spawn(|| {
            let mta_tid = std::thread::current().id();
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            assert!(hr.is_ok(), "MTA init failed: {hr:?}");
            let _mta_guard = MtaGuard;

            // 前置条件确认：当前线程已处于 MTA，直接初始化 STA 必返 RPC_E_CHANGED_MODE。
            let direct_sta = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
            assert_eq!(
                direct_sta, RPC_E_CHANGED_MODE,
                "MTA 线程直接调用 STA 初始化应返回 RPC_E_CHANGED_MODE，实际: {direct_sta:?}"
            );

            // 验证 run_in_sta 确实切到独立 STA 线程、处于 STA 套间且可创建 COM 对象，不吞掉内层错误。
            let sta_probe = crate::windows_integration::ComApartment::run_in_sta(move || {
                assert_ne!(
                    std::thread::current().id(),
                    mta_tid,
                    "从 MTA 线程调用 run_in_sta 必须切换到独立 STA 线程执行"
                );
                let probe_mta = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
                assert_eq!(
                    probe_mta, RPC_E_CHANGED_MODE,
                    "run_in_sta 回调必须运行在 STA 套间内，实际: {probe_mta:?}"
                );
                let registration: windows::core::Result<IApplicationAssociationRegistration> = unsafe {
                    CoCreateInstance(
                        &ApplicationAssociationRegistration,
                        None,
                        CLSCTX_INPROC_SERVER,
                    )
                };
                registration.map(|_| ())
            });

            // 直接在 MTA 线程中调用真实默认浏览器查询，不得因 RPC_E_CHANGED_MODE 失败。
            let browser = resolve_default_browser_executable("https");
            (sta_probe, browser)
        })
        .join()
        .unwrap();

        let inner_com_result = sta_probe_result.expect("run_in_sta from MTA failed");
        inner_com_result.expect("CoCreateInstance inside run_in_sta from MTA failed");

        assert_eq!(
            mta_browser_result, baseline,
            "MTA 线程下查询系统默认浏览器结果必须与常规 STA 基线一致"
        );
        match mta_browser_result {
            Ok(path) => {
                assert!(
                    path.is_absolute() && path.is_file(),
                    "默认浏览器可执行路径无效: {}",
                    path.display()
                );
            }
            Err(LaunchError::DefaultBrowserUnavailable(msg)) => {
                assert_ne!(
                    msg, "无法读取系统默认浏览器",
                    "MTA 线程下不得因 COM STA 切换或 CoCreateInstance 失败返回读取异常"
                );
            }
            Err(other) => panic!("意外的默认浏览器查询错误类型: {other:?}"),
        }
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
