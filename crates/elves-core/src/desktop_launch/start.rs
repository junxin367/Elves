use std::ffi::{OsStr, OsString};
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::process::Stdio;

use windows::Win32::Foundation::{CloseHandle, ERROR_NO_ASSOCIATION};
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::System::Threading::GetProcessId;
use windows::Win32::UI::Shell::Common::ITEMIDLIST;
use windows::Win32::UI::Shell::{
    SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
    SHOpenFolderAndSelectItems, SHParseDisplayName, ShellExecuteExW,
};
use windows::Win32::UI::WindowsAndMessaging::{AllowSetForegroundWindow, SW_SHOWNORMAL};
use windows::core::PCWSTR;

use super::LaunchError;
use crate::strip_verbatim_prefix;

fn wide(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain([0]).collect()
}

struct ShellFileItem(*mut ITEMIDLIST);

impl ShellFileItem {
    fn parse(path: &Path) -> Result<Self, LaunchError> {
        // 文件协议的相对路径使用 /；交给 Windows Shell 前转换为 \，仍使用已经校验过的根目录和原文件。
        let path = wide(OsStr::new(
            &strip_verbatim_prefix(path, false)
                .to_string_lossy()
                .replace('/', r"\"),
        ));
        let mut item = std::ptr::null_mut();
        unsafe { SHParseDisplayName(PCWSTR(path.as_ptr()), None, &mut item, 0, None) }
            .map_err(|error| LaunchError::LaunchFailed(error.to_string()))?;
        if item.is_null() {
            return Err(LaunchError::LaunchFailed(
                "无法取得所选文件的原生位置".into(),
            ));
        }
        Ok(Self(item))
    }
}

impl Drop for ShellFileItem {
    fn drop(&mut self) {
        unsafe { CoTaskMemFree(Some(self.0.cast())) };
    }
}

pub(super) fn reveal_file(path: &Path) -> Result<(), LaunchError> {
    crate::windows_integration::ComApartment::run_in_sta(|| {
        let item = ShellFileItem::parse(path)?;
        // 用户要求打开所点文件所在目录并选中文件；直接使用已校验文件的完整 Shell 身份，
        // cidl=0 表示定位该文件，避免 /select 被通用参数转义后误解析并退回“文档”等默认目录。
        // 解析或定位失败必须报错，不另开工作区根目录或自动重试。
        unsafe { SHOpenFolderAndSelectItems(item.0, None, 0) }
            .map_err(|error| LaunchError::LaunchFailed(error.to_string()))
    })
    .map_err(|error| LaunchError::LaunchFailed(error.to_string()))?
}

pub(super) fn open_with_default_app(path: &Path) -> Result<Option<u32>, LaunchError> {
    crate::windows_integration::ComApartment::run_in_sta(|| {
        let file = wide(OsStr::new(
            &strip_verbatim_prefix(path, false)
                .to_string_lossy()
                .replace('/', r"\"),
        ));
        // 用户要求本机独立客户端直接使用 Windows 当前默认关联，包括程序、脚本、安装包和快捷方式；
        // 不在 Elves 再做二次扩展名/危险关联拦截，但仍只交给 Shell 打开已授权、已校验的原文件。
        let mut info = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
            lpFile: PCWSTR(file.as_ptr()),
            nShow: SW_SHOWNORMAL.0,
            ..Default::default()
        };
        execute(&mut info).map_err(|error| {
            if error.code() == windows::core::HRESULT::from_win32(ERROR_NO_ASSOCIATION.0) {
                LaunchError::NoFileAssociation("Windows 未为此类型设置默认应用".into())
            } else {
                LaunchError::LaunchFailed(error.to_string())
            }
        })
    })
    .map_err(|error| LaunchError::LaunchFailed(error.to_string()))?
}

pub(super) fn open_url_with_shell(url: &str) -> Result<Option<u32>, LaunchError> {
    crate::windows_integration::ComApartment::run_in_sta(|| {
        let verb = wide(OsStr::new("open"));
        let target = wide(OsStr::new(url));
        let mut info = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
            lpVerb: PCWSTR(verb.as_ptr()),
            lpFile: PCWSTR(target.as_ptr()),
            nShow: SW_SHOWNORMAL.0,
            ..Default::default()
        };
        execute(&mut info).map_err(|error| LaunchError::LaunchFailed(error.to_string()))
    })
    .map_err(|error| LaunchError::LaunchFailed(error.to_string()))?
}

// ShellExecute 只接受参数字符串；按 Windows argv 规则转义每个独立参数，路径中的引号和尾部反斜杠不能变成额外命令。
fn quoted(value: &OsStr) -> Vec<u16> {
    let mut result = vec![b'"' as u16];
    let mut slashes = 0;
    for unit in value.encode_wide() {
        if unit == b'\\' as u16 {
            slashes += 1;
            continue;
        }
        result.extend(std::iter::repeat_n(
            b'\\' as u16,
            if unit == b'"' as u16 {
                slashes * 2 + 1
            } else {
                slashes
            },
        ));
        result.push(unit);
        slashes = 0;
    }
    result.extend(std::iter::repeat_n(b'\\' as u16, slashes * 2));
    result.push(b'"' as u16);
    result
}

fn is_windows_terminal(program: &Path, escape_wt_semicolon: bool) -> bool {
    escape_wt_semicolon
        || program
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("wt.exe"))
}

fn needs_visible_console(program: &Path) -> bool {
    program
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
        || program.file_name().is_some_and(|name| {
            name.eq_ignore_ascii_case("pwsh.exe")
                || name.eq_ignore_ascii_case("powershell.exe")
                || name.eq_ignore_ascii_case("wsl.exe")
                || name.eq_ignore_ascii_case("cmd.exe")
                || name.eq_ignore_ascii_case("codex.exe")
                || name.eq_ignore_ascii_case("claude.exe")
                || name.eq_ignore_ascii_case("agy.exe")
        })
}

fn prepare_arguments(args: &[OsString], is_wt: bool) -> Vec<OsString> {
    // Windows Terminal 自己也解析分号；无论走 ShellExecuteExW 还是 ELECTRON_RUN_AS_NODE 降级路径，
    // 都统一保护目录和参数中的分号，避免被拆成多标签/分屏命令。
    if !is_wt {
        return args.to_vec();
    }
    args.iter()
        .map(|argument| OsString::from(argument.to_string_lossy().replace(';', r"\;")))
        .collect()
}

pub(super) fn launch_executable(
    program: &Path,
    args: &[OsString],
    current_dir: Option<&Path>,
    escape_wt_semicolon: bool,
    preserve_electron_isolation: bool,
) -> Result<Option<u32>, LaunchError> {
    let is_wt = is_windows_terminal(program, escape_wt_semicolon);
    let effective_args = prepare_arguments(args, is_wt);

    // 保留 Electron 应用的既有环境隔离；存在该变量时继续使用已移除变量的 Command，禁止修改服务的全局环境。
    if preserve_electron_isolation && std::env::var_os("ELECTRON_RUN_AS_NODE").is_some() {
        let mut command = crate::process::visible_interactive_command(program);
        command
            .args(&effective_args)
            .env_remove("ELECTRON_RUN_AS_NODE");
        if let Some(dir) = current_dir {
            command.current_dir(dir);
        }
        if needs_visible_console(program) {
            // GUI 后台没有可继承的交互控制台；直接启动终端的降级路径必须创建可见控制台并保留交互输入输出。
            crate::process::configure_visible_console(&mut command);
            command
                .stdin(Stdio::inherit())
                .stdout(Stdio::inherit())
                .stderr(Stdio::inherit());
        } else {
            command
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
        }
        let child = command
            .spawn()
            .map_err(|error| LaunchError::LaunchFailed(error.to_string()))?;
        let pid = child.id();
        let _ = unsafe { AllowSetForegroundWindow(pid) };
        return Ok(Some(pid));
    }

    crate::windows_integration::ComApartment::run_in_sta(|| {
        let file = wide(program.as_os_str());
        let directory =
            current_dir.map(|path| wide(strip_verbatim_prefix(path, false).as_os_str()));
        let mut parameters = Vec::new();
        for argument in &effective_args {
            if !parameters.is_empty() {
                parameters.push(b' ' as u16);
            }
            parameters.extend(quoted(argument));
        }
        parameters.push(0);
        let verb = wide(OsStr::new("open"));
        let mut info = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
            lpVerb: PCWSTR(verb.as_ptr()),
            lpFile: PCWSTR(file.as_ptr()),
            lpParameters: if effective_args.is_empty() {
                PCWSTR::null()
            } else {
                PCWSTR(parameters.as_ptr())
            },
            lpDirectory: directory
                .as_ref()
                .map_or(PCWSTR::null(), |value| PCWSTR(value.as_ptr())),
            // 用户要求外部应用/浏览器/终端可见打开；不用隐藏窗口或最小化启动，也不通过 cmd/PowerShell 中转。
            nShow: SW_SHOWNORMAL.0,
            ..Default::default()
        };
        execute(&mut info).map_err(|error| LaunchError::LaunchFailed(error.to_string()))
    })
    .map_err(|error| LaunchError::LaunchFailed(error.to_string()))?
}

fn execute(info: &mut SHELLEXECUTEINFOW) -> windows::core::Result<Option<u32>> {
    unsafe { ShellExecuteExW(info) }?;
    if info.hProcess.is_invalid() {
        return Ok(None);
    }
    let process_id = unsafe { GetProcessId(info.hProcess) };
    let _ = unsafe { CloseHandle(info.hProcess) };
    if process_id != 0 {
        let _ = unsafe { AllowSetForegroundWindow(process_id) };
        Ok(Some(process_id))
    } else {
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_arguments_preserve_spaces_quotes_and_trailing_slashes() {
        for (input, expected) in [
            ("", "\"\""),
            ("D:\\项目 文件\\", "\"D:\\项目 文件\\\\\""),
            ("a\"b", "\"a\\\"b\""),
            ("E:\\a;b", "\"E:\\a;b\""),
        ] {
            assert_eq!(
                String::from_utf16(&quoted(OsStr::new(input))).unwrap(),
                expected
            );
        }
    }

    #[test]
    fn wt_semicolon_escaping_and_console_detection_work_for_all_path_forms() {
        assert!(is_windows_terminal(Path::new("wt.exe"), false));
        assert!(is_windows_terminal(Path::new("C:/Apps/WT.EXE"), false));
        assert!(!is_windows_terminal(Path::new(r"C:\Apps\newt.exe"), false));
        assert!(is_windows_terminal(Path::new(r"C:\Apps\custom.exe"), true));

        assert!(needs_visible_console(Path::new("pwsh.exe")));
        assert!(needs_visible_console(Path::new(
            "C:/Windows/System32/wsl.exe"
        )));
        assert!(needs_visible_console(Path::new(
            r"C:\Windows\System32\WindowsPowerShell\v1.0\POWERSHELL.EXE"
        )));
        assert!(!needs_visible_console(Path::new(r"C:\Apps\Code.exe")));

        let args = vec![OsString::from("-d"), OsString::from(r"E:\repo\a;b")];
        assert_eq!(
            prepare_arguments(&args, true),
            vec![OsString::from("-d"), OsString::from(r"E:\repo\a\;b")]
        );
        assert_eq!(prepare_arguments(&args, false), args);
    }

    #[test]
    fn default_app_delegates_execution_and_installation_targets_to_windows_shell() {
        for file in [
            r"C:\__elves_default_app_missing__\package.EXE",
            r"C:\__elves_default_app_missing__\example.lnk",
            r"C:\__elves_default_app_missing__\run.ps1",
            r"C:\__elves_default_app_missing__\run.py",
            r"C:\__elves_default_app_missing__\setup.msix",
            r"C:\__elves_default_app_missing__\test.search-ms",
        ] {
            let error = open_with_default_app(Path::new(file)).unwrap_err();
            assert!(
                !error.to_string().contains("File Explorer"),
                "{file} was blocked by the Elves-side safety filter: {error}"
            );
        }
    }

    #[test]
    fn shell_file_items_preserve_exact_paths_with_spaces_unicode_and_commas() {
        use windows::Win32::UI::Shell::{SHGetNameFromIDList, SIGDN_FILESYSPATH};

        let _apartment = crate::windows_integration::ComApartment::init().unwrap();
        let temp_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
        std::fs::create_dir_all(&temp_root).unwrap();
        let temp_root = std::fs::canonicalize(temp_root).unwrap();
        let directory = tempfile::Builder::new()
            .prefix("explorer-selection-")
            .tempdir_in(temp_root)
            .unwrap();
        for relative in ["plain.txt", "子目录 with spaces/文档,a;b #1.md"] {
            let file = directory.path().join(relative);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, b"shell file identity").unwrap();
            for path in [
                file.clone(),
                std::path::PathBuf::from(
                    strip_verbatim_prefix(&file, false)
                        .to_string_lossy()
                        .replace('\\', "/"),
                ),
            ] {
                let item = ShellFileItem::parse(&path)
                    .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
                let name = unsafe { SHGetNameFromIDList(item.0, SIGDN_FILESYSPATH) }.unwrap();
                let actual = unsafe { name.to_string() };
                unsafe { CoTaskMemFree(Some(name.0.cast())) };
                assert_eq!(
                    std::fs::canonicalize(actual.unwrap()).unwrap(),
                    std::fs::canonicalize(&file).unwrap()
                );
            }
        }
        assert!(ShellFileItem::parse(&directory.path().join("missing.md")).is_err());
    }
}
