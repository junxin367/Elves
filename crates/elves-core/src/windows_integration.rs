#[cfg(windows)]
use std::collections::{HashMap, HashSet};
#[cfg(windows)]
use std::ffi::{OsStr, OsString};
#[cfg(windows)]
use std::iter::once;
#[cfg(windows)]
use std::os::windows::ffi::{OsStrExt, OsStringExt};
#[cfg(windows)]
use std::path::{Path, PathBuf};
#[cfg(windows)]
use std::time::{Duration, Instant};

#[cfg(windows)]
use anyhow::Context;
#[cfg(windows)]
use serde::{Deserialize, Serialize};
#[cfg(windows)]
use windows::Win32::Foundation::{
    BOOL, CloseHandle, ERROR_ACCESS_DENIED, ERROR_TIMEOUT, FILETIME, GetLastError, HANDLE, HWND,
    LPARAM, MAX_PATH, RPC_E_CHANGED_MODE, STILL_ACTIVE, WAIT_OBJECT_0, WPARAM,
};
#[cfg(windows)]
use windows::Win32::Security::{
    DuplicateTokenEx, SecurityImpersonation, TOKEN_ADJUST_DEFAULT, TOKEN_ADJUST_SESSIONID,
    TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE, TOKEN_QUERY, TokenPrimary,
};
#[cfg(windows)]
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
    CoTaskMemFree, CoUninitialize, IPersistFile,
};
#[cfg(windows)]
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
#[cfg(windows)]
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject,
};
#[cfg(windows)]
use windows::Win32::System::Registry::{
    HKEY, HKEY_CURRENT_USER, KEY_READ, KEY_SET_VALUE, REG_EXPAND_SZ, REG_SZ, RegCloseKey,
    RegCreateKeyW, RegDeleteKeyW, RegDeleteValueW, RegEnumValueW, RegOpenKeyExW, RegSetValueExW,
};
#[cfg(windows)]
use windows::Win32::System::Threading::{
    CREATE_PROCESS_LOGON_FLAGS, CREATE_UNICODE_ENVIRONMENT, CreateProcessWithTokenW,
    GetExitCodeProcess, GetProcessTimes, LOGON_WITH_PROFILE, OpenProcess, OpenProcessToken,
    PROCESS_INFORMATION, PROCESS_QUERY_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_SYNCHRONIZE, PROCESS_TERMINATE, QueryFullProcessImageNameW, STARTUPINFOW,
    TerminateProcess, WaitForSingleObject,
};
#[cfg(windows)]
use windows::Win32::UI::Shell::{
    FOLDERID_Desktop, IShellLinkW, KF_FLAG_DEFAULT, SHGetKnownFolderPath, ShellLink,
};
#[cfg(windows)]
use windows::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, EnumWindows, GetShellWindow, GetWindowThreadProcessId, IsIconic,
    IsWindowVisible, PostMessageW, RegisterWindowMessageW, SMTO_ABORTIFHUNG, SMTO_BLOCK, SW_HIDE,
    SW_RESTORE, SW_SHOWMINNOACTIVE, SendMessageTimeoutW, SetForegroundWindow, ShowWindow, WM_CLOSE,
};
#[cfg(windows)]
use windows::core::{HRESULT, Interface, PCWSTR, PWSTR};

/// 安装/卸载程序通知运行中的 Elves 桌面客户端先关闭界面并解除后台服务 Job 绑定后再退出的专用消息。
/// 用户要求（2026-12-01）：安装程序必须先关闭 Harness 客户端，再关闭服务端，避免服务端先退出导致客户端显示连接失败；
/// 旧版客户端不认识此注册消息，会安全忽略返回 0，不会像单实例参数那样把托盘窗口重新弹到前台。
pub const INSTALLER_CLOSE_CLIENT_MESSAGE: &str = "Elves.InstallerCloseClient";
pub const INSTALLER_CLOSE_CLIENT_MAGIC: usize = 0x454C_5653;
pub const INSTALLER_CLOSE_CLIENT_ACK: isize = 0x454C_5653;
/// 安装/卸载阶段检测到需要管理员权限才能关闭运行中的高权限 Elves 客户端时，
/// `--stop-clients` 返回此退出码（对应 Win32 `ERROR_ELEVATION_REQUIRED = 740`）。
pub const INSTALLER_ELEVATION_REQUIRED_EXIT_CODE: i32 = 740;
/// 安装器关闭客户端时写入用户状态目录的短期随机鉴权令牌文件（有效 10 秒，用完即清理）。
pub const INSTALLER_CLOSE_TOKEN_FILE: &str = "installer-close.token";
pub const INSTALLER_CLOSE_TOKEN_TTL_MS: u64 = 10_000;
#[cfg(windows)]
const INSTALLER_CLOSE_TOKEN_CLOCK_SKEW_MS: u64 = 2_000;
#[cfg(windows)]
const INSTALLER_CLOSE_TOKEN_MAX_BYTES: u64 = 1024;

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x08000000;
// 持久 Codex daemon 必须脱离 Harness 的 Job；proxy 仍留在 Job 内，随 Harness 一起回收。
#[cfg(windows)]
pub const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x01000000;
// DETACHED_PROCESS makes Windows ignore CREATE_NO_WINDOW. A detached shell can
// then create a visible console when it starts the actual CLI process.
#[cfg(windows)]
pub const HIDDEN_PROCESS_FLAGS: u32 = CREATE_NO_WINDOW;

#[cfg(windows)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowsProcessInfo {
    pub process_id: u32,
    pub parent_process_id: u32,
    pub exe_file: String,
    pub executable_path: Option<PathBuf>,
    /// 进程快照里的线程数。为 0 时进程不会再执行任何代码，例如 Windows 错误报告为无响应程序
    /// 留下的进程快照；安装与退出前的进程说明据此区分，见 elves-harness `service::classify_leftovers`。
    pub thread_count: u32,
}

#[cfg(windows)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowsTcpListener {
    pub port: u16,
    pub process_id: u32,
}

#[cfg(windows)]
pub struct ComApartment;

#[cfg(windows)]
impl ComApartment {
    pub fn init() -> windows::core::Result<Self> {
        unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        }
        Ok(Self)
    }

    /// 在 STA 套间中执行回调；若当前线程已被其他组件初始化为 MTA（`RPC_E_CHANGED_MODE`），
    /// 不调用 `CoUninitialize` 破坏原线程状态，改为在临时独立 STA 线程中执行并取回结果。
    pub fn run_in_sta<T, F>(f: F) -> windows::core::Result<T>
    where
        T: Send,
        F: FnOnce() -> T + Send,
    {
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        if hr.is_ok() {
            let _guard = Self;
            return Ok(f());
        }
        if hr == RPC_E_CHANGED_MODE {
            return std::thread::scope(|scope| {
                std::thread::Builder::new()
                    .name("elves-com-sta".into())
                    .spawn_scoped(scope, move || {
                        let _guard = Self::init()?;
                        Ok(f())
                    })
                    .map_err(|_| windows::core::Error::from_hresult(RPC_E_CHANGED_MODE))?
                    .join()
                    .unwrap_or_else(|_| Err(windows::core::Error::from_hresult(RPC_E_CHANGED_MODE)))
            });
        }
        Err(windows::core::Error::from_hresult(hr))
    }
}

#[cfg(windows)]
impl Drop for ComApartment {
    fn drop(&mut self) {
        unsafe {
            CoUninitialize();
        }
    }
}

#[cfg(windows)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShortcutSpec {
    pub path: PathBuf,
    pub target: PathBuf,
    pub arguments: String,
    pub working_directory: Option<PathBuf>,
    pub description: String,
    pub icon: Option<PathBuf>,
    pub show_minimized: bool,
}

#[cfg(windows)]
pub fn create_shortcut(spec: &ShortcutSpec) -> anyhow::Result<()> {
    if let Some(parent) = spec.path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let _com = ComApartment::init().context("初始化 COM 失败")?;
    unsafe {
        let shell_link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)
            .context("创建 ShellLink COM 对象失败")?;
        shell_link
            .SetPath(PCWSTR(wide_null(spec.target.as_os_str()).as_ptr()))
            .context("设置快捷方式目标失败")?;
        shell_link
            .SetArguments(PCWSTR(wide_null(spec.arguments.as_str()).as_ptr()))
            .context("设置快捷方式参数失败")?;
        if let Some(working_directory) = &spec.working_directory {
            shell_link
                .SetWorkingDirectory(PCWSTR(wide_null(working_directory.as_os_str()).as_ptr()))
                .context("设置快捷方式工作目录失败")?;
        }
        shell_link
            .SetDescription(PCWSTR(wide_null(spec.description.as_str()).as_ptr()))
            .context("设置快捷方式描述失败")?;
        if let Some(icon) = &spec.icon {
            shell_link
                .SetIconLocation(PCWSTR(wide_null(icon.as_os_str()).as_ptr()), 0)
                .context("设置快捷方式图标失败")?;
        }
        if spec.show_minimized {
            shell_link
                .SetShowCmd(SW_SHOWMINNOACTIVE)
                .context("设置快捷方式窗口模式失败")?;
        }
        let persist_file: IPersistFile = shell_link.cast().context("获取 IPersistFile 失败")?;
        persist_file
            .Save(PCWSTR(wide_null(spec.path.as_os_str()).as_ptr()), true)
            .context("保存快捷方式失败")?;
    }
    Ok(())
}

#[cfg(windows)]
pub fn desktop_dir() -> Option<PathBuf> {
    unsafe {
        let path = SHGetKnownFolderPath(&FOLDERID_Desktop, KF_FLAG_DEFAULT, None).ok()?;
        let value = path.to_string().ok().map(PathBuf::from);
        CoTaskMemFree(Some(path.as_ptr().cast()));
        value
    }
}

#[cfg(windows)]
pub fn set_current_user_string_value(subkey: &str, name: &str, value: &str) -> anyhow::Result<()> {
    with_created_current_user_key(subkey, |key| {
        let value = wide_null(value);
        let bytes = slice_as_u8(&value);
        unsafe {
            RegSetValueExW(
                key,
                PCWSTR(wide_null(name).as_ptr()),
                0,
                REG_SZ,
                Some(bytes),
            )
        }
        .ok()
        .with_context(|| format!("写入注册表值 {subkey}\\{name} 失败"))
    })
}

#[cfg(windows)]
pub fn delete_current_user_value(subkey: &str, name: &str) -> anyhow::Result<()> {
    let subkey = wide_null(subkey);
    let name = wide_null(name);
    let mut key = HKEY::default();
    if unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey.as_ptr()),
            0,
            KEY_SET_VALUE,
            &mut key,
        )
    }
    .is_err()
    {
        return Ok(());
    }
    let _guard = RegistryKeyGuard(key);
    unsafe { RegDeleteValueW(key, PCWSTR(name.as_ptr())) }
        .ok()
        .or_else(|_| Ok(()))
}

#[cfg(windows)]
pub fn read_current_user_string_values(
    subkey: &str,
) -> anyhow::Result<Vec<(String, Option<String>)>> {
    let subkey = wide_null(subkey);
    let mut key = HKEY::default();
    if unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey.as_ptr()),
            0,
            KEY_READ,
            &mut key,
        )
    }
    .is_err()
    {
        return Ok(Vec::new());
    }
    let _guard = RegistryKeyGuard(key);
    let mut values = Vec::new();
    for index in 0.. {
        let mut name = vec![0u16; 256];
        let mut name_len = name.len() as u32;
        let mut value_type = 0u32;
        let mut data = vec![0u8; 8192];
        let mut data_len = data.len() as u32;
        let result = unsafe {
            RegEnumValueW(
                key,
                index,
                PWSTR(name.as_mut_ptr()),
                &mut name_len,
                None,
                Some(&mut value_type),
                Some(data.as_mut_ptr()),
                Some(&mut data_len),
            )
        };
        if result.is_err() {
            break;
        }
        let name = OsString::from_wide(&name[..name_len as usize])
            .to_string_lossy()
            .to_string();
        let value = if value_type == REG_SZ.0 || value_type == REG_EXPAND_SZ.0 {
            let units = unsafe {
                std::slice::from_raw_parts(
                    data.as_ptr().cast::<u16>(),
                    (data_len as usize).div_ceil(2),
                )
            };
            let len = units.iter().position(|ch| *ch == 0).unwrap_or(units.len());
            Some(
                OsString::from_wide(&units[..len])
                    .to_string_lossy()
                    .to_string(),
            )
        } else {
            None
        };
        values.push((name, value));
    }
    Ok(values)
}

#[cfg(windows)]
pub fn delete_current_user_key(subkey: &str) -> anyhow::Result<()> {
    let subkey = wide_null(subkey);
    unsafe { RegDeleteKeyW(HKEY_CURRENT_USER, PCWSTR(subkey.as_ptr())) }
        .ok()
        .or_else(|_| Ok(()))
}

#[cfg(windows)]
pub fn enumerate_processes() -> Vec<WindowsProcessInfo> {
    let Ok(snapshot) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
        return Vec::new();
    };
    if snapshot.is_invalid() {
        return Vec::new();
    }
    let _guard = HandleGuard(snapshot);
    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut processes = Vec::new();
    if unsafe { Process32FirstW(snapshot, &mut entry) }.is_err() {
        return Vec::new();
    }
    loop {
        let process_id = entry.th32ProcessID;
        processes.push(WindowsProcessInfo {
            process_id,
            parent_process_id: entry.th32ParentProcessID,
            exe_file: nul_terminated_wide_to_string(&entry.szExeFile),
            executable_path: query_process_image_path(process_id),
            thread_count: entry.cntThreads,
        });
        if unsafe { Process32NextW(snapshot, &mut entry) }.is_err() {
            break;
        }
    }
    processes
}

#[cfg(windows)]
pub fn loopback_tcp_listeners() -> anyhow::Result<Vec<WindowsTcpListener>> {
    use std::mem::{offset_of, size_of, size_of_val};
    use std::net::{Ipv4Addr, Ipv6Addr};
    use windows::Win32::NetworkManagement::IpHelper::{
        MIB_TCP6ROW_OWNER_PID, MIB_TCP6TABLE_OWNER_PID, MIB_TCPROW_OWNER_PID,
        MIB_TCPTABLE_OWNER_PID,
    };
    use windows::Win32::Networking::WinSock::{AF_INET, AF_INET6};

    let mut listeners = Vec::new();
    let buffer = tcp_listener_table(AF_INET.0 as u32)?;
    let count = buffer[0] as usize;
    let offset = offset_of!(MIB_TCPTABLE_OWNER_PID, table);
    anyhow::ensure!(
        offset + count * size_of::<MIB_TCPROW_OWNER_PID>() <= size_of_val(buffer.as_slice()),
        "truncated IPv4 TCP listener table"
    );
    let rows = unsafe {
        std::slice::from_raw_parts(
            buffer
                .as_ptr()
                .cast::<u8>()
                .add(offset)
                .cast::<MIB_TCPROW_OWNER_PID>(),
            count,
        )
    };
    for row in rows {
        let address = Ipv4Addr::from(row.dwLocalAddr.to_ne_bytes());
        if address == Ipv4Addr::LOCALHOST || address.is_unspecified() {
            listeners.push(WindowsTcpListener {
                port: u16::from_be(row.dwLocalPort as u16),
                process_id: row.dwOwningPid,
            });
        }
    }

    let buffer = tcp_listener_table(AF_INET6.0 as u32)?;
    let count = buffer[0] as usize;
    let offset = offset_of!(MIB_TCP6TABLE_OWNER_PID, table);
    anyhow::ensure!(
        offset + count * size_of::<MIB_TCP6ROW_OWNER_PID>() <= size_of_val(buffer.as_slice()),
        "truncated IPv6 TCP listener table"
    );
    let rows = unsafe {
        std::slice::from_raw_parts(
            buffer
                .as_ptr()
                .cast::<u8>()
                .add(offset)
                .cast::<MIB_TCP6ROW_OWNER_PID>(),
            count,
        )
    };
    for row in rows {
        let address = Ipv6Addr::from(row.ucLocalAddr);
        if address.is_loopback() || address.is_unspecified() {
            listeners.push(WindowsTcpListener {
                port: u16::from_be(row.dwLocalPort as u16),
                process_id: row.dwOwningPid,
            });
        }
    }
    listeners.sort_unstable_by_key(|listener| (listener.port, listener.process_id));
    listeners.dedup();
    Ok(listeners)
}

#[cfg(windows)]
fn tcp_listener_table(address_family: u32) -> anyhow::Result<Vec<u32>> {
    use windows::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS};
    use windows::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, TCP_TABLE_OWNER_PID_LISTENER,
    };

    let mut size = 0;
    let mut buffer = Vec::<u32>::new();
    for _ in 0..4 {
        let table = if buffer.is_empty() {
            None
        } else {
            Some(buffer.as_mut_ptr().cast())
        };
        let result = unsafe {
            GetExtendedTcpTable(
                table,
                &mut size,
                false,
                address_family,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        };
        if result == ERROR_SUCCESS.0 {
            anyhow::ensure!(!buffer.is_empty(), "empty TCP listener table buffer");
            return Ok(buffer);
        }
        if result != ERROR_INSUFFICIENT_BUFFER.0 {
            return Err(std::io::Error::from_raw_os_error(result as i32))
                .context("failed to read TCP listener owners");
        }
        buffer.resize((size as usize).div_ceil(std::mem::size_of::<u32>()), 0);
    }
    anyhow::bail!("TCP listener table kept growing while reading owners")
}

#[cfg(windows)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessAccessStatus {
    Accessible,
    AccessDenied,
    Exited,
}

#[cfg(windows)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProcessCommandLineStatus {
    Ok(String),
    AccessDenied,
    Unavailable,
}

#[cfg(windows)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstallerCloseRequestStatus {
    Acknowledged,
    AccessDenied,
    NotHandled,
}

#[cfg(windows)]
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct RemainingElvesCleanupReport {
    pub terminated_pids: Vec<u32>,
    pub still_running_pids: Vec<u32>,
    pub skipped_other_session_pids: Vec<u32>,
    pub access_denied_pids: Vec<u32>,
}

#[cfg(windows)]
fn is_win32_error(
    error: &windows::core::Error,
    expected: windows::Win32::Foundation::WIN32_ERROR,
) -> bool {
    error.code() == HRESULT::from_win32(expected.0)
}

#[cfg(windows)]
fn process_session_id_via_kernel32(process_id: u32) -> Option<u32> {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn ProcessIdToSessionId(dw_process_id: u32, p_session_id: *mut u32) -> BOOL;
    }
    let mut session_id = 0u32;
    let ok = unsafe { ProcessIdToSessionId(process_id, &mut session_id) };
    ok.as_bool().then_some(session_id)
}

#[cfg(windows)]
fn parse_system_process_sessions(
    bytes: &[u8],
    header_size: usize,
    read_header: impl Fn(*const u8) -> (u32, usize, u32),
) -> HashMap<u32, u32> {
    let mut sessions = HashMap::new();
    let mut offset = 0usize;
    while offset
        .checked_add(header_size)
        .is_some_and(|end| end <= bytes.len())
    {
        let (next_entry_offset, raw_pid, session_id) =
            read_header(unsafe { bytes.as_ptr().add(offset) });
        if let Ok(pid) = u32::try_from(raw_pid) {
            sessions.insert(pid, session_id);
        }
        if next_entry_offset == 0 {
            break;
        }
        let Some(next_offset) = offset.checked_add(next_entry_offset as usize) else {
            break;
        };
        if next_offset <= offset || next_offset >= bytes.len() {
            break;
        }
        offset = next_offset;
    }
    sessions
}

/// 经 `NtQuerySystemInformation(SystemProcessInformation)` 一次性构建全系统 `pid -> session_id` 映射表。
/// 该内核查询无需 `OpenProcess`，即使目标进程属于其他用户会话或高权限账户，也能稳定获取真实 `SessionId`，
/// 避免 `ProcessIdToSessionId` 因跨用户返回 `ERROR_ACCESS_DENIED` 导致会话过滤被绕过。
#[cfg(windows)]
pub fn enumerate_process_sessions() -> HashMap<u32, u32> {
    #[allow(dead_code)]
    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *mut u16,
    }

    /// 与 Windows SDK `SYSTEM_PROCESS_INFORMATION` 头部（至 `SessionId`）完全一致的布局。
    #[allow(dead_code)]
    #[repr(C)]
    struct SystemProcessInformationHeader {
        next_entry_offset: u32,
        number_of_threads: u32,
        reserved1: [u8; 48],
        image_name: UnicodeString,
        base_priority: i32,
        unique_process_id: HANDLE,
        reserved2: *mut core::ffi::c_void,
        handle_count: u32,
        session_id: u32,
    }

    #[link(name = "ntdll")]
    unsafe extern "system" {
        fn NtQuerySystemInformation(
            system_information_class: u32,
            system_information: *mut core::ffi::c_void,
            system_information_length: u32,
            return_length: *mut u32,
        ) -> i32;
    }

    const SYSTEM_PROCESS_INFORMATION: u32 = 5;
    const STATUS_BUFFER_OVERFLOW: i32 = -2_147_483_643; // 0x80000005
    const STATUS_INFO_LENGTH_MISMATCH: i32 = -1_073_741_820; // 0xC0000004
    const STATUS_BUFFER_TOO_SMALL: i32 = -1_073_741_789; // 0xC0000023
    const INITIAL_BUFFER_BYTES: usize = 256 * 1024;
    const GROWTH_MARGIN_BYTES: usize = 64 * 1024;
    const MAX_BUFFER_BYTES: usize = 64 * 1024 * 1024;

    let mut byte_capacity = INITIAL_BUFFER_BYTES;
    for _ in 0..8 {
        let word_len = byte_capacity.div_ceil(std::mem::size_of::<u64>());
        let mut storage = vec![0u64; word_len];
        let buf_bytes = word_len * std::mem::size_of::<u64>();
        let Ok(buf_bytes_u32) = u32::try_from(buf_bytes) else {
            return HashMap::new();
        };
        let mut return_length: u32 = 0;
        let status = unsafe {
            NtQuerySystemInformation(
                SYSTEM_PROCESS_INFORMATION,
                storage.as_mut_ptr().cast(),
                buf_bytes_u32,
                &mut return_length,
            )
        };
        if status >= 0 {
            let valid_bytes = if return_length > 0 && (return_length as usize) <= buf_bytes {
                return_length as usize
            } else {
                buf_bytes
            };
            let bytes =
                unsafe { std::slice::from_raw_parts(storage.as_ptr().cast::<u8>(), valid_bytes) };
            return parse_system_process_sessions(
                bytes,
                std::mem::size_of::<SystemProcessInformationHeader>(),
                |entry_ptr| unsafe {
                    let header = std::ptr::read_unaligned(
                        entry_ptr.cast::<SystemProcessInformationHeader>(),
                    );
                    (
                        header.next_entry_offset,
                        header.unique_process_id.0 as usize,
                        header.session_id,
                    )
                },
            );
        }
        if matches!(
            status,
            STATUS_INFO_LENGTH_MISMATCH | STATUS_BUFFER_TOO_SMALL | STATUS_BUFFER_OVERFLOW
        ) {
            let needed = (return_length as usize)
                .saturating_add(GROWTH_MARGIN_BYTES)
                .max(byte_capacity.saturating_mul(2));
            if needed > MAX_BUFFER_BYTES {
                return HashMap::new();
            }
            byte_capacity = needed;
            continue;
        }
        return HashMap::new();
    }
    HashMap::new()
}

/// 解析目标进程的 Windows 会话 ID：优先使用 `enumerate_process_sessions()` 返回的内核映射表，
/// 仅在映射缺失时以 `ProcessIdToSessionId` 兜底。
#[cfg(windows)]
pub fn resolve_process_session_id(process_id: u32, sessions: &HashMap<u32, u32>) -> Option<u32> {
    sessions
        .get(&process_id)
        .copied()
        .or_else(|| process_session_id_via_kernel32(process_id))
}

#[cfg(windows)]
pub fn current_session_id() -> Option<u32> {
    let current_pid = std::process::id();
    process_session_id_via_kernel32(current_pid)
        .or_else(|| enumerate_process_sessions().get(&current_pid).copied())
}

#[cfg(windows)]
pub fn process_session_id(process_id: u32) -> Option<u32> {
    let sessions = enumerate_process_sessions();
    resolve_process_session_id(process_id, &sessions)
}

/// 检查当前进程是否具备终止目标进程的权限；用于普通权限安装器在停服前识别高权限运行的
/// `elves.exe` / `elves-manager.exe`（`ERROR_ACCESS_DENIED`），从而触发按需 UAC 提权。
#[cfg(windows)]
pub fn can_terminate_process(process_id: u32) -> ProcessAccessStatus {
    match unsafe { OpenProcess(PROCESS_TERMINATE, false, process_id) } {
        Ok(handle) if !handle.is_invalid() => {
            let _guard = HandleGuard(handle);
            ProcessAccessStatus::Accessible
        }
        Err(error) if is_win32_error(&error, ERROR_ACCESS_DENIED) => {
            ProcessAccessStatus::AccessDenied
        }
        _ => ProcessAccessStatus::Exited,
    }
}

#[cfg(windows)]
pub fn terminate_process_status(process_id: u32) -> ProcessAccessStatus {
    let handle = match unsafe {
        OpenProcess(
            PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION,
            false,
            process_id,
        )
    } {
        Ok(handle) if !handle.is_invalid() => handle,
        Err(error) if is_win32_error(&error, ERROR_ACCESS_DENIED) => {
            return ProcessAccessStatus::AccessDenied;
        }
        _ => return ProcessAccessStatus::Exited,
    };
    let _guard = HandleGuard(handle);
    match unsafe { TerminateProcess(handle, 0) } {
        Ok(()) => ProcessAccessStatus::Accessible,
        Err(error) if is_win32_error(&error, ERROR_ACCESS_DENIED) => {
            ProcessAccessStatus::AccessDenied
        }
        Err(_) => ProcessAccessStatus::Exited,
    }
}

#[cfg(windows)]
pub fn terminate_process(process_id: u32) -> bool {
    terminate_process_status(process_id) == ProcessAccessStatus::Accessible
}

/// 经创建时间核验后终止 Windows 进程的选项配置。
#[cfg(windows)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TerminateVerifiedOptions {
    /// 期望的进程创建时间（Win32 FILETIME 64 位值）；为 `None` 时跳过创建时间核验直接终止。
    pub expected_created: Option<u64>,
    /// 传给 `TerminateProcess` 的退出码。
    pub exit_code: u32,
    /// `TerminateProcess` 后是否经 `WaitForSingleObject` 同步等待内核完成进程退出；
    /// 为 `Some(timeout)` 时在 `OpenProcess` 中附加 `PROCESS_SYNCHRONIZE` 权限。
    pub wait_timeout: Option<Duration>,
    /// 终止前是否先经 `GetExitCodeProcess` 判定目标进程是否已退出（`code != STILL_ACTIVE`）。
    pub check_exit_code_before_terminate: bool,
}

/// 经创建时间核验后终止 Windows 进程的结果。
#[cfg(windows)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TerminateVerifiedOutcome {
    /// 已成功终止目标进程（若设置了 `wait_timeout`，则已等到内核退出信号）。
    Terminated,
    /// 目标进程在终止前已确认退出。
    AlreadyGone,
    /// 目标 PID 的创建时间与 `expected_created` 不匹配（PID 已复用，未执行终止）。
    Mismatched,
    /// 无法打开仍匹配的目标进程、无法读取创建时间、终止失败或等待退出超时。
    Failed,
}

/// 在持有进程句柄期间核验创建时间（防 PID 复用）并终止指定 Windows 进程。
///
/// - 当 `options.wait_timeout` 为 `Some(timeout)` 时：Windows `TerminateProcess` 是异步的，
///   且对已在退出中的进程可能返回 `ACCESS_DENIED`；经 `WaitForSingleObject` 等待内核完成退出
///   并释放可执行文件句柄，避免升级 EBUSY 或后续 `alive()` 误报 409。
/// - 当 `options.wait_timeout` 为 `None` 时：直接以 `TerminateProcess` 返回值判定 `Terminated` / `Failed`。
#[cfg(windows)]
pub fn terminate_process_verified(
    process_id: u32,
    options: TerminateVerifiedOptions,
) -> TerminateVerifiedOutcome {
    let mut access = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE;
    if options.wait_timeout.is_some() {
        access |= PROCESS_SYNCHRONIZE;
    }
    let handle = match unsafe { OpenProcess(access, false, process_id) } {
        Ok(handle) if !handle.is_invalid() => handle,
        _ => {
            return match options.expected_created {
                Some(expected) => match crate::process::process_identity(process_id) {
                    Some((actual, _)) if actual == expected => TerminateVerifiedOutcome::Failed,
                    Some(_) => TerminateVerifiedOutcome::Mismatched,
                    None => TerminateVerifiedOutcome::AlreadyGone,
                },
                None => {
                    if is_process_running(process_id) {
                        TerminateVerifiedOutcome::Failed
                    } else {
                        TerminateVerifiedOutcome::AlreadyGone
                    }
                }
            };
        }
    };
    let _guard = HandleGuard(handle);
    if let Some(expected) = options.expected_created {
        let mut start = FILETIME::default();
        let mut end = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        if unsafe { GetProcessTimes(handle, &mut start, &mut end, &mut kernel, &mut user) }.is_err()
        {
            return TerminateVerifiedOutcome::Failed;
        }
        let actual = (u64::from(start.dwHighDateTime) << 32) | u64::from(start.dwLowDateTime);
        if actual != expected {
            return TerminateVerifiedOutcome::Mismatched;
        }
    }
    if options.check_exit_code_before_terminate {
        let mut code = 0u32;
        if unsafe { GetExitCodeProcess(handle, &mut code) }.is_ok() && code != STILL_ACTIVE.0 as u32
        {
            return TerminateVerifiedOutcome::AlreadyGone;
        }
    }
    match options.wait_timeout {
        Some(timeout) => {
            let _ = unsafe { TerminateProcess(handle, options.exit_code) };
            let timeout_ms = u32::try_from(timeout.as_millis()).unwrap_or(u32::MAX - 1);
            if unsafe { WaitForSingleObject(handle, timeout_ms) == WAIT_OBJECT_0 } {
                TerminateVerifiedOutcome::Terminated
            } else {
                TerminateVerifiedOutcome::Failed
            }
        }
        None => {
            if unsafe { TerminateProcess(handle, options.exit_code) }.is_ok() {
                TerminateVerifiedOutcome::Terminated
            } else {
                TerminateVerifiedOutcome::Failed
            }
        }
    }
}

#[cfg(windows)]
pub fn wait_for_process_exit(process_id: u32, timeout: Duration) -> bool {
    let Ok(handle) = (unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, process_id) }) else {
        return !enumerate_processes()
            .into_iter()
            .any(|process| process.process_id == process_id);
    };
    if handle.is_invalid() {
        return !enumerate_processes()
            .into_iter()
            .any(|process| process.process_id == process_id);
    }
    let _guard = HandleGuard(handle);
    let timeout_ms = u32::try_from(timeout.as_millis()).unwrap_or(u32::MAX - 1);
    unsafe { WaitForSingleObject(handle, timeout_ms) == WAIT_OBJECT_0 }
}

/// 经 `NtQueryInformationProcess(ProcessCommandLineInformation)` 直接读取目标进程命令行，
/// 仅需 `PROCESS_QUERY_LIMITED_INFORMATION`，不启动任何外部命令或控制台窗口；
/// 额外区分 `ERROR_ACCESS_DENIED`，供安装器识别需要提权的高权限进程。
#[cfg(windows)]
pub fn query_process_command_line_status(process_id: u32) -> ProcessCommandLineStatus {
    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *mut u16,
    }

    #[link(name = "ntdll")]
    unsafe extern "system" {
        fn NtQueryInformationProcess(
            process_handle: HANDLE,
            process_information_class: u32,
            process_information: *mut core::ffi::c_void,
            process_information_length: u32,
            return_length: *mut u32,
        ) -> i32;
    }

    const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;
    const STATUS_BUFFER_OVERFLOW: i32 = -2_147_483_643; // 0x80000005
    const STATUS_INFO_LENGTH_MISMATCH: i32 = -1_073_741_820; // 0xC0000004
    const STATUS_BUFFER_TOO_SMALL: i32 = -1_073_741_789; // 0xC0000023
    const MAX_BUFFER_BYTES: usize = 1024 * 1024;

    let handle = match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process_id) }
    {
        Ok(handle) if !handle.is_invalid() => handle,
        Err(error) if is_win32_error(&error, ERROR_ACCESS_DENIED) => {
            return ProcessCommandLineStatus::AccessDenied;
        }
        _ => return ProcessCommandLineStatus::Unavailable,
    };
    let _guard = HandleGuard(handle);

    let mut byte_capacity: usize = 1024;
    for _ in 0..3 {
        let word_len = byte_capacity.div_ceil(std::mem::size_of::<u64>());
        let mut storage = vec![0u64; word_len];
        let buf_bytes = word_len * std::mem::size_of::<u64>();
        let Ok(buf_bytes_u32) = u32::try_from(buf_bytes) else {
            return ProcessCommandLineStatus::Unavailable;
        };
        let mut return_length: u32 = 0;
        let status = unsafe {
            NtQueryInformationProcess(
                handle,
                PROCESS_COMMAND_LINE_INFORMATION,
                storage.as_mut_ptr().cast(),
                buf_bytes_u32,
                &mut return_length,
            )
        };
        if status >= 0 {
            if buf_bytes < std::mem::size_of::<UnicodeString>() {
                return ProcessCommandLineStatus::Unavailable;
            }
            let header = unsafe { &*storage.as_ptr().cast::<UnicodeString>() };
            let length_bytes = header.length as usize;
            if length_bytes == 0 {
                return ProcessCommandLineStatus::Ok(String::new());
            }
            if length_bytes % 2 != 0 || header.buffer.is_null() {
                return ProcessCommandLineStatus::Unavailable;
            }
            let buf_start = storage.as_ptr() as usize;
            let Some(buf_end) = buf_start.checked_add(buf_bytes) else {
                return ProcessCommandLineStatus::Unavailable;
            };
            let ptr = header.buffer as usize;
            if ptr < buf_start
                || ptr % std::mem::align_of::<u16>() != 0
                || ptr
                    .checked_add(length_bytes)
                    .is_none_or(|end| end > buf_end)
            {
                return ProcessCommandLineStatus::Unavailable;
            }
            let units = unsafe { std::slice::from_raw_parts(header.buffer, length_bytes / 2) };
            return ProcessCommandLineStatus::Ok(String::from_utf16_lossy(units));
        }
        if matches!(
            status,
            STATUS_INFO_LENGTH_MISMATCH | STATUS_BUFFER_TOO_SMALL | STATUS_BUFFER_OVERFLOW
        ) {
            let needed = (return_length as usize).max(byte_capacity.saturating_mul(2));
            if needed > MAX_BUFFER_BYTES {
                return ProcessCommandLineStatus::Unavailable;
            }
            byte_capacity = needed;
            continue;
        }
        return ProcessCommandLineStatus::Unavailable;
    }
    ProcessCommandLineStatus::Unavailable
}

#[cfg(windows)]
pub fn query_process_command_line(process_id: u32) -> Option<String> {
    match query_process_command_line_status(process_id) {
        ProcessCommandLineStatus::Ok(command_line) => Some(command_line),
        ProcessCommandLineStatus::AccessDenied | ProcessCommandLineStatus::Unavailable => None,
    }
}

#[cfg(windows)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallerCloseTokenRecord {
    nonce: u32,
    created_at_ms: u64,
    expires_at_ms: u64,
}

#[cfg(windows)]
fn is_reparse_or_symlink(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| crate::is_link_metadata(&meta))
}

#[cfg(windows)]
fn write_installer_close_token(path: &Path, avoid_nonce: Option<u32>) -> anyhow::Result<u32> {
    anyhow::ensure!(
        !is_reparse_or_symlink(path),
        "安装关闭令牌路径不能是符号链接"
    );
    let uuid_bytes = *uuid::Uuid::new_v4().as_bytes();
    let raw_nonce =
        u32::from_le_bytes([uuid_bytes[0], uuid_bytes[1], uuid_bytes[2], uuid_bytes[3]])
            & 0x7FFF_FFFF;
    let mut nonce = if raw_nonce == 0 { 1 } else { raw_nonce };
    if avoid_nonce == Some(nonce) {
        nonce = if nonce == 0x7FFF_FFFF { 1 } else { nonce + 1 };
    }
    let created_at_ms = crate::now_ms();
    let record = InstallerCloseTokenRecord {
        nonce,
        created_at_ms,
        expires_at_ms: created_at_ms.saturating_add(INSTALLER_CLOSE_TOKEN_TTL_MS),
    };
    let bytes = serde_json::to_vec(&record)?;
    crate::settings::atomic_write(path, &bytes)
        .with_context(|| format!("写入安装关闭令牌失败：{}", path.display()))?;
    Ok(nonce)
}

/// 安装器关闭客户端期间在用户状态目录维护的短期随机令牌（有效 10 秒，离开作用域自动删除）。
/// 结合窗口消息魔数与状态目录私有权限，防止其他本地进程仅凭公开常量与魔数触发客户端解绑退出。
#[cfg(windows)]
pub struct InstallerCloseTokenGuard {
    path: PathBuf,
    nonce: u32,
    created_at: Instant,
}

#[cfg(windows)]
impl InstallerCloseTokenGuard {
    pub fn create_default() -> anyhow::Result<Self> {
        Self::create_in(&crate::paths::default_app_state_dir())
    }

    pub fn create_in(state_dir: &Path) -> anyhow::Result<Self> {
        std::fs::create_dir_all(state_dir)
            .with_context(|| format!("无法创建安装关闭令牌目录：{}", state_dir.display()))?;
        let path = state_dir.join(INSTALLER_CLOSE_TOKEN_FILE);
        let nonce = write_installer_close_token(&path, None)?;
        Ok(Self {
            path,
            nonce,
            created_at: Instant::now(),
        })
    }

    /// 当距离 10 秒过期剩余时间不超过 `min_remaining` 时返回 `true`，提示调用方刷新令牌，
    /// 避免依次关闭多个客户端时后序客户端遇到临近或已过期的令牌。
    pub fn needs_refresh(&self, min_remaining: Duration) -> bool {
        let ttl = Duration::from_millis(INSTALLER_CLOSE_TOKEN_TTL_MS);
        let max_age = ttl.saturating_sub(min_remaining);
        self.created_at.elapsed() >= max_age
    }

    /// 原子刷新令牌文件与随机 `nonce`，重新获得完整 10 秒有效期。
    pub fn refresh(&mut self) -> anyhow::Result<u32> {
        let nonce = write_installer_close_token(&self.path, Some(self.nonce))?;
        self.nonce = nonce;
        self.created_at = Instant::now();
        Ok(nonce)
    }

    pub fn nonce(&self) -> u32 {
        self.nonce
    }
}

#[cfg(windows)]
impl Drop for InstallerCloseTokenGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

#[cfg(windows)]
fn verify_installer_close_record(
    record: &InstallerCloseTokenRecord,
    lparam: isize,
    now_ms: u64,
) -> bool {
    let Ok(nonce) = u32::try_from(lparam) else {
        return false;
    };
    if nonce == 0 || record.nonce != nonce {
        return false;
    }
    if record.expires_at_ms < record.created_at_ms
        || record.expires_at_ms - record.created_at_ms > INSTALLER_CLOSE_TOKEN_TTL_MS
    {
        return false;
    }
    now_ms <= record.expires_at_ms
        && now_ms.saturating_add(INSTALLER_CLOSE_TOKEN_CLOCK_SKEW_MS) >= record.created_at_ms
}

/// 核验安装器关闭客户端消息携带的 `lparam` 随机令牌是否与状态目录中有效令牌匹配。
#[cfg(windows)]
pub fn verify_installer_close_token_in(state_dir: &Path, lparam: isize) -> bool {
    let path = state_dir.join(INSTALLER_CLOSE_TOKEN_FILE);
    let Ok(meta) = std::fs::symlink_metadata(&path) else {
        return false;
    };
    if !meta.is_file()
        || is_reparse_or_symlink(&path)
        || meta.len() > INSTALLER_CLOSE_TOKEN_MAX_BYTES
    {
        return false;
    }
    let Ok(bytes) = std::fs::read(&path) else {
        return false;
    };
    let Ok(record) = serde_json::from_slice::<InstallerCloseTokenRecord>(&bytes) else {
        return false;
    };
    verify_installer_close_record(&record, lparam, crate::now_ms())
}

#[cfg(windows)]
pub fn verify_installer_close_token(lparam: isize) -> bool {
    verify_installer_close_token_in(&crate::paths::default_app_state_dir(), lparam)
}

#[cfg(windows)]
pub fn installer_close_client_message_id() -> Option<u32> {
    let name = wide_null(INSTALLER_CLOSE_CLIENT_MESSAGE);
    let id = unsafe { RegisterWindowMessageW(PCWSTR(name.as_ptr())) };
    (id != 0).then_some(id)
}

#[cfg(windows)]
pub fn enumerate_process_top_level_windows(process_id: u32) -> Vec<isize> {
    let mut state = ProcessWindowsState {
        process_id,
        visible_only: false,
        windows: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(
            Some(collect_process_windows_proc),
            LPARAM((&mut state as *mut ProcessWindowsState) as isize),
        );
    }
    state.windows
}

/// 向目标进程顶层窗口发送带短期随机令牌的安装关闭消息：
/// 使用总时间预算（`Instant` deadline）而非按窗口串行满额等待，并对已超时的同一 UI 线程提前跳过；
/// 遇到 UIPI 跨权限拒绝（`ERROR_ACCESS_DENIED`）时明确返回 `AccessDenied`。
#[cfg(windows)]
pub fn request_installer_client_close_with_token(
    process_id: u32,
    token_nonce: u32,
    total_timeout_ms: u32,
) -> InstallerCloseRequestStatus {
    let Some(message) = installer_close_client_message_id() else {
        return InstallerCloseRequestStatus::NotHandled;
    };
    let deadline = Instant::now() + Duration::from_millis(u64::from(total_timeout_ms));
    let mut timed_out_threads = HashSet::<u32>::new();
    let mut saw_access_denied = false;

    for raw_hwnd in enumerate_process_top_level_windows(process_id) {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            break;
        };
        if remaining.is_zero() {
            break;
        }
        let hwnd = HWND(raw_hwnd as *mut core::ffi::c_void);
        let thread_id = unsafe { GetWindowThreadProcessId(hwnd, None) };
        if thread_id != 0 && timed_out_threads.contains(&thread_id) {
            continue;
        }
        let timeout_ms = u32::try_from(remaining.as_millis())
            .unwrap_or(u32::MAX)
            .max(1);
        let mut reply: usize = 0;
        let ok = unsafe {
            SendMessageTimeoutW(
                hwnd,
                message,
                WPARAM(INSTALLER_CLOSE_CLIENT_MAGIC),
                LPARAM(token_nonce as isize),
                SMTO_ABORTIFHUNG | SMTO_BLOCK,
                timeout_ms,
                Some(&mut reply),
            )
        };
        if ok.0 != 0 && reply == INSTALLER_CLOSE_CLIENT_ACK as usize {
            return InstallerCloseRequestStatus::Acknowledged;
        }
        if ok.0 == 0 {
            let last_error = unsafe { GetLastError() };
            if last_error == ERROR_ACCESS_DENIED {
                saw_access_denied = true;
                break;
            }
            if last_error == ERROR_TIMEOUT && thread_id != 0 {
                timed_out_threads.insert(thread_id);
            }
        }
    }
    if saw_access_denied {
        InstallerCloseRequestStatus::AccessDenied
    } else {
        InstallerCloseRequestStatus::NotHandled
    }
}

#[cfg(windows)]
pub fn request_installer_client_close(process_id: u32, timeout_ms: u32) -> bool {
    request_installer_client_close_with_token(process_id, 0, timeout_ms)
        == InstallerCloseRequestStatus::Acknowledged
}

#[cfg(windows)]
pub fn post_close_to_visible_process_windows_status(process_id: u32) -> (usize, bool) {
    let mut state = ProcessWindowsState {
        process_id,
        visible_only: true,
        windows: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(
            Some(collect_process_windows_proc),
            LPARAM((&mut state as *mut ProcessWindowsState) as isize),
        );
    }
    let mut posted = 0usize;
    let mut access_denied = false;
    for raw_hwnd in state.windows {
        let hwnd = HWND(raw_hwnd as *mut core::ffi::c_void);
        match unsafe { PostMessageW(hwnd, WM_CLOSE, WPARAM(0), LPARAM(0)) } {
            Ok(()) => posted += 1,
            Err(error) if is_win32_error(&error, ERROR_ACCESS_DENIED) => {
                access_denied = true;
            }
            Err(_) => {}
        }
    }
    (posted, access_denied)
}

#[cfg(windows)]
pub fn post_close_to_visible_process_windows(process_id: u32) -> usize {
    post_close_to_visible_process_windows_status(process_id).0
}

#[cfg(windows)]
fn select_remaining_elves_pids(
    current_process_id: u32,
    current_session: Option<u32>,
    processes: impl IntoIterator<Item = (u32, String, u32, Option<u32>)>,
) -> (Vec<u32>, Vec<u32>) {
    let mut targets = Vec::new();
    let mut skipped_other_session = Vec::new();
    for (pid, exe_file, thread_count, session_id) in processes {
        if pid == current_process_id || thread_count == 0 {
            continue;
        }
        let lower = exe_file.to_ascii_lowercase();
        if lower != "elves.exe" && lower != "elves-manager.exe" {
            continue;
        }
        if let (Some(current), Some(other)) = (current_session, session_id)
            && current != other
        {
            skipped_other_session.push(pid);
            continue;
        }
        targets.push(pid);
    }
    (targets, skipped_other_session)
}

/// 仅在当前 Windows 会话内精确终止残余的 `elves.exe` / `elves-manager.exe` 进程并等待退出释放句柄，
/// 避免无条件跨会话 `taskkill /IM` 误杀其他登录用户会话，同时绝不触碰其他无关程序。
#[cfg(windows)]
pub fn terminate_remaining_elves_in_current_session(
    wait_timeout: Duration,
) -> RemainingElvesCleanupReport {
    let current_pid = std::process::id();
    let snapshot = enumerate_processes();
    let session_map = enumerate_process_sessions();
    let current_session = resolve_process_session_id(current_pid, &session_map);
    let processes = snapshot.into_iter().map(|process| {
        let session = if process.process_id != current_pid && process.thread_count > 0 {
            resolve_process_session_id(process.process_id, &session_map)
        } else {
            None
        };
        (
            process.process_id,
            process.exe_file,
            process.thread_count,
            session,
        )
    });
    let (targets, skipped_other_session_pids) =
        select_remaining_elves_pids(current_pid, current_session, processes);

    let mut report = RemainingElvesCleanupReport {
        skipped_other_session_pids,
        ..RemainingElvesCleanupReport::default()
    };
    let mut waiting = Vec::new();
    for pid in targets {
        match terminate_process_status(pid) {
            ProcessAccessStatus::Accessible => waiting.push(pid),
            ProcessAccessStatus::AccessDenied => {
                report.access_denied_pids.push(pid);
                report.still_running_pids.push(pid);
            }
            ProcessAccessStatus::Exited => {
                if !enumerate_processes()
                    .into_iter()
                    .any(|process| process.process_id == pid)
                {
                    report.terminated_pids.push(pid);
                } else {
                    waiting.push(pid);
                }
            }
        }
    }

    let deadline = Instant::now() + wait_timeout;
    for pid in waiting {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .unwrap_or_default();
        if wait_for_process_exit(pid, remaining) {
            report.terminated_pids.push(pid);
        } else {
            report.still_running_pids.push(pid);
        }
    }
    report
}

/// 经由当前交互桌面 Shell（`explorer.exe`）令牌安全降权启动 `elves.exe`，
/// 供提权后的 NSIS 完成页拉起普通用户权限客户端；
/// 显式按目标用户令牌重建环境块，避免异账户 UAC 导致新客户端继承管理员环境变量。
#[cfg(windows)]
pub fn launch_unelevated(target: &Path) -> anyhow::Result<()> {
    #[link(name = "userenv")]
    unsafe extern "system" {
        fn CreateEnvironmentBlock(
            lp_environment: *mut *mut core::ffi::c_void,
            h_token: HANDLE,
            b_inherit: BOOL,
        ) -> BOOL;
        fn DestroyEnvironmentBlock(lp_environment: *mut core::ffi::c_void) -> BOOL;
    }

    struct EnvBlockGuard(*mut core::ffi::c_void);
    impl Drop for EnvBlockGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = DestroyEnvironmentBlock(self.0);
                }
            }
        }
    }

    anyhow::ensure!(target.is_absolute(), "降权启动目标必须是绝对路径");
    anyhow::ensure!(
        !is_reparse_or_symlink(target) && target.is_file(),
        "降权启动目标不是普通可执行文件：{}",
        target.display()
    );
    let file_name = target
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    anyhow::ensure!(
        file_name.eq_ignore_ascii_case("elves.exe"),
        "仅允许降权启动 Elves 客户端可执行文件"
    );

    let shell_hwnd = unsafe { GetShellWindow() };
    anyhow::ensure!(!shell_hwnd.0.is_null(), "未找到当前交互桌面 Shell 窗口");
    let mut shell_pid = 0u32;
    unsafe {
        GetWindowThreadProcessId(shell_hwnd, Some(&mut shell_pid));
    }
    anyhow::ensure!(shell_pid != 0, "无法解析交互桌面 Shell 进程号");

    let shell_process = unsafe { OpenProcess(PROCESS_QUERY_INFORMATION, false, shell_pid) }
        .or_else(|_| unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, shell_pid) })
        .context("无法打开交互桌面 Shell 进程")?;
    let _shell_process_guard = HandleGuard(shell_process);

    let mut shell_token = HANDLE::default();
    unsafe { OpenProcessToken(shell_process, TOKEN_DUPLICATE, &mut shell_token) }
        .context("无法打开交互桌面 Shell 令牌")?;
    let _shell_token_guard = HandleGuard(shell_token);

    let mut primary_token = HANDLE::default();
    unsafe {
        DuplicateTokenEx(
            shell_token,
            TOKEN_ASSIGN_PRIMARY
                | TOKEN_DUPLICATE
                | TOKEN_QUERY
                | TOKEN_ADJUST_DEFAULT
                | TOKEN_ADJUST_SESSIONID,
            None,
            SecurityImpersonation,
            TokenPrimary,
            &mut primary_token,
        )
    }
    .context("无法复制交互桌面主令牌")?;
    let _primary_token_guard = HandleGuard(primary_token);

    let mut env_ptr: *mut core::ffi::c_void = std::ptr::null_mut();
    if !unsafe { CreateEnvironmentBlock(&mut env_ptr, primary_token, BOOL(0)) }.as_bool()
        || env_ptr.is_null()
    {
        let os_error = std::io::Error::last_os_error();
        return Err(anyhow::anyhow!(
            "为交互桌面用户令牌重建环境块失败，拒绝继承提权进程环境块：{os_error}"
        ));
    }
    let env_guard = EnvBlockGuard(env_ptr);

    let app_wide = wide_null(target.as_os_str());
    let working_dir_wide = target.parent().map(|dir| wide_null(dir.as_os_str()));
    let working_dir_ptr = working_dir_wide
        .as_ref()
        .map_or(PCWSTR::null(), |buf| PCWSTR(buf.as_ptr()));
    let creation_flags = CREATE_UNICODE_ENVIRONMENT;
    let env_opt = Some(env_guard.0.cast_const());

    let launch_with = |logon_flags: CREATE_PROCESS_LOGON_FLAGS| -> windows::core::Result<u32> {
        let mut cmdline = wide_null(format!("\"{}\"", target.display()));
        let startup = STARTUPINFOW {
            cb: std::mem::size_of::<STARTUPINFOW>() as u32,
            ..Default::default()
        };
        let mut info = PROCESS_INFORMATION::default();
        unsafe {
            CreateProcessWithTokenW(
                primary_token,
                logon_flags,
                PCWSTR(app_wide.as_ptr()),
                PWSTR(cmdline.as_mut_ptr()),
                creation_flags,
                env_opt,
                working_dir_ptr,
                &startup,
                &mut info,
            )?;
        }
        let pid = info.dwProcessId;
        if !info.hThread.is_invalid() {
            let _ = HandleGuard(info.hThread);
        }
        if !info.hProcess.is_invalid() {
            let _ = HandleGuard(info.hProcess);
        }
        Ok(pid)
    };

    let launched_pid = launch_with(LOGON_WITH_PROFILE)
        .or_else(|_| launch_with(CREATE_PROCESS_LOGON_FLAGS(0)))
        .context("经桌面用户令牌降权启动 Elves 失败")?;
    let _ = unsafe { AllowSetForegroundWindow(launched_pid) };
    Ok(())
}

#[cfg(windows)]
pub fn hide_visible_process_windows(process_id: u32) -> usize {
    let mut state = ProcessWindowsState {
        process_id,
        visible_only: true,
        windows: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(
            Some(collect_process_windows_proc),
            LPARAM((&mut state as *mut ProcessWindowsState) as isize),
        );
    }
    let mut hidden = 0usize;
    for raw_hwnd in state.windows {
        let hwnd = HWND(raw_hwnd as *mut core::ffi::c_void);
        unsafe {
            let _ = ShowWindow(hwnd, SW_HIDE);
        }
        hidden += 1;
    }
    hidden
}

#[cfg(windows)]
pub fn activate_process_window(process_id: u32) -> bool {
    let mut state = ActivateWindowState {
        process_id,
        hwnd: HWND::default(),
    };
    unsafe {
        let _ = EnumWindows(
            Some(find_process_window_proc),
            LPARAM((&mut state as *mut ActivateWindowState) as isize),
        );
    }
    if state.hwnd.is_invalid() {
        return false;
    }
    unsafe {
        if IsIconic(state.hwnd).as_bool() {
            let _ = ShowWindow(state.hwnd, SW_RESTORE);
        }
        SetForegroundWindow(state.hwnd).as_bool()
    }
}

/// O(1) 检查单个 PID 当前是否仍存活，避免仅查单个进程时调用全系统 `enumerate_processes()`。
#[cfg(windows)]
pub fn is_process_running(process_id: u32) -> bool {
    if process_id == 0 {
        return false;
    }
    let Ok(handle) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process_id) })
    else {
        return unsafe { GetLastError() } == ERROR_ACCESS_DENIED;
    };
    if handle.is_invalid() {
        return false;
    }
    let _guard = HandleGuard(handle);
    let mut exit_code = 0u32;
    if unsafe { GetExitCodeProcess(handle, &mut exit_code) }.is_err() {
        return true;
    }
    exit_code == STILL_ACTIVE.0 as u32
}

#[cfg(windows)]
pub fn query_process_image_path(process_id: u32) -> Option<PathBuf> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process_id).ok()? };
    if handle.is_invalid() {
        return None;
    }
    let _guard = HandleGuard(handle);
    let mut buffer = vec![0u16; MAX_PATH as usize * 4];
    let mut len = buffer.len() as u32;
    unsafe {
        QueryFullProcessImageNameW(
            handle,
            Default::default(),
            PWSTR(buffer.as_mut_ptr()),
            &mut len,
        )
        .ok()?;
    }
    Some(PathBuf::from(OsString::from_wide(&buffer[..len as usize])))
}

#[cfg(windows)]
struct ProcessWindowsState {
    process_id: u32,
    visible_only: bool,
    windows: Vec<isize>,
}

#[cfg(windows)]
unsafe extern "system" fn collect_process_windows_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let state = unsafe { &mut *(lparam.0 as *mut ProcessWindowsState) };
    if state.visible_only && !unsafe { IsWindowVisible(hwnd) }.as_bool() {
        return BOOL(1);
    }
    let mut window_process_id = 0;
    unsafe {
        GetWindowThreadProcessId(hwnd, Some(&mut window_process_id));
    }
    if window_process_id == state.process_id {
        state.windows.push(hwnd.0 as isize);
    }
    BOOL(1)
}

#[cfg(windows)]
struct ActivateWindowState {
    process_id: u32,
    hwnd: HWND,
}

#[cfg(windows)]
unsafe extern "system" fn find_process_window_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let state = unsafe { &mut *(lparam.0 as *mut ActivateWindowState) };
    if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
        return BOOL(1);
    }
    let mut window_process_id = 0;
    unsafe {
        GetWindowThreadProcessId(hwnd, Some(&mut window_process_id));
    }
    if window_process_id == state.process_id {
        state.hwnd = hwnd;
        return BOOL(0);
    }
    BOOL(1)
}

#[cfg(windows)]
fn with_created_current_user_key<T>(
    subkey: &str,
    f: impl FnOnce(HKEY) -> anyhow::Result<T>,
) -> anyhow::Result<T> {
    let mut key = HKEY::default();
    unsafe {
        RegCreateKeyW(
            HKEY_CURRENT_USER,
            PCWSTR(wide_null(subkey).as_ptr()),
            &mut key,
        )
    }
    .ok()
    .with_context(|| format!("打开注册表键 HKCU\\{subkey} 失败"))?;
    let _guard = RegistryKeyGuard(key);
    f(key)
}

#[cfg(windows)]
fn slice_as_u8(value: &[u16]) -> &[u8] {
    unsafe { std::slice::from_raw_parts(value.as_ptr().cast::<u8>(), std::mem::size_of_val(value)) }
}

/// 将操作系统字符串按 Windows UTF-16 编码并附加末尾空终止符（`0u16`）。
///
/// 适用于向 Win32 `PCWSTR` / `PWSTR` 接口传参；输入中已有的内嵌 NUL 码元会原样保留，
/// 并在整个切片末尾再追加一个 `0u16` 终止符。
#[cfg(windows)]
pub fn wide_null(value: impl AsRef<OsStr>) -> Vec<u16> {
    value.as_ref().encode_wide().chain(once(0)).collect()
}

#[cfg(windows)]
fn nul_terminated_wide_to_string(value: &[u16]) -> String {
    let len = value.iter().position(|ch| *ch == 0).unwrap_or(value.len());
    OsString::from_wide(&value[..len])
        .to_string_lossy()
        .to_string()
}

#[cfg(windows)]
struct HandleGuard(HANDLE);

#[cfg(windows)]
impl Drop for HandleGuard {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

#[cfg(windows)]
struct RegistryKeyGuard(HKEY);

#[cfg(windows)]
impl Drop for RegistryKeyGuard {
    fn drop(&mut self) {
        let _ = unsafe { RegCloseKey(self.0) };
    }
}

/// Windows 子进程树作业对象（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）。
///
/// 绑定到子进程后，在 `terminate()` 或 `Drop` 时回收整棵子进程树（含包装器及孙进程）：
/// - `terminate_on_drop = false`：`Drop` 仅 `CloseHandle`，依赖 `KILL_ON_JOB_CLOSE` 语义回收，
///   保留 AGY WSL 等场景在 Linux 侧优雅收敛前不额外主动强杀的约束（AGY-012）；
/// - `terminate_on_drop = true`：`Drop` 先调用 `TerminateJobObject(handle, 0)` 再 `CloseHandle`，
///   保留 Codex stdio 兜底释放时同步终结后代进程树、避免持锁残留的行为。
#[cfg(windows)]
pub struct ProcessJob {
    handle: HANDLE,
    terminate_on_drop: bool,
}

// SAFETY: Windows Job Object 内核句柄无线程亲和性，由 ProcessJob 独占所有权并在 Drop 中统一关闭。
#[cfg(windows)]
unsafe impl Send for ProcessJob {}

// SAFETY: 句柄只通过 `&self` 调用 `TerminateJobObject`（内核保证可被多个线程并发调用）；
// 创建只发生在 `attach`，关闭只发生在 `Drop`；跨线程共享（如 `Arc<AcpClient>`）安全。
#[cfg(windows)]
unsafe impl Sync for ProcessJob {}

#[cfg(windows)]
impl ProcessJob {
    /// 创建带 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 的作业对象并绑定到给定进程句柄。
    pub fn attach(
        raw_handle: std::os::windows::io::RawHandle,
        terminate_on_drop: bool,
    ) -> anyhow::Result<Self> {
        attach_process_job(raw_handle, terminate_on_drop)
    }

    /// 显式终止作业对象内的全部进程。
    pub fn terminate(&self) {
        // SAFETY: 句柄由当前实例有效持有，直至 Drop 才关闭。
        unsafe {
            let _ = TerminateJobObject(self.handle, 0);
        }
    }
}

#[cfg(windows)]
fn attach_process_job(
    raw_handle: std::os::windows::io::RawHandle,
    terminate_on_drop: bool,
) -> anyhow::Result<ProcessJob> {
    // SAFETY: 仅操作本函数创建的作业句柄与调用方传入的存活进程句柄；若配置或绑定失败，
    // `job` 提前返回时会 Drop 并关闭作业句柄（此时 terminate_on_drop 为 false，避免误发终止调用）。
    unsafe {
        let mut job = ProcessJob {
            handle: CreateJobObjectW(None, None)?,
            terminate_on_drop: false,
        };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(
            job.handle,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )?;
        AssignProcessToJobObject(job.handle, HANDLE(raw_handle))?;
        job.terminate_on_drop = terminate_on_drop;
        Ok(job)
    }
}

#[cfg(windows)]
impl Drop for ProcessJob {
    fn drop(&mut self) {
        // SAFETY: 句柄由当前实例独占所有权，仅在 Drop 时终结（若启用）并关闭。
        unsafe {
            if self.terminate_on_drop {
                let _ = TerminateJobObject(self.handle, 0);
            }
            let _ = CloseHandle(self.handle);
        }
    }
}

/// 非 Windows 平台上的零大小空壳占位类型，供跨平台结构（如 `RunningService`）直接持有。
#[cfg(not(windows))]
pub struct ProcessJob;

#[cfg(not(windows))]
impl ProcessJob {
    pub fn terminate(&self) {}
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::process::Stdio;

    #[test]
    fn hidden_background_processes_keep_descendants_hidden_and_preserve_stdio() {
        const STAGE: &str = "ELVES_HIDDEN_PROCESS_TEST_STAGE";
        const TEST: &str = "windows_integration::tests::hidden_background_processes_keep_descendants_hidden_and_preserve_stdio";

        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetConsoleWindow() -> HWND;
        }

        let stage = std::env::var(STAGE).unwrap_or_default();
        if stage == "leaf" {
            let mut input = String::new();
            std::io::stdin().read_to_string(&mut input).unwrap();
            assert!(unsafe { GetConsoleWindow() }.is_invalid());
            println!("hidden-stdout:{input}");
            eprintln!("hidden-stderr");
            std::process::exit(23);
        }

        let executable = std::env::current_exe().unwrap();
        let mut command = if stage == "relay" {
            crate::process::inherit_console_command_for_test(executable)
        } else {
            crate::process::hidden_command(executable)
        };
        command
            .args(["--exact", TEST, "--nocapture"])
            .env(STAGE, if stage == "relay" { "leaf" } else { "relay" })
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // The CLI wrapper's child uses the default creation flags. It must
        // inherit the parent's windowless console rather than allocate one.
        let mut child = command.spawn().unwrap();
        let mut input = String::from("hidden-stdin");
        if stage == "relay" {
            input.clear();
            std::io::stdin().read_to_string(&mut input).unwrap();
        }
        child
            .stdin
            .take()
            .unwrap()
            .write_all(input.as_bytes())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        if stage == "relay" {
            std::io::stdout().write_all(&output.stdout).unwrap();
            std::io::stderr().write_all(&output.stderr).unwrap();
            std::process::exit(output.status.code().unwrap_or(1));
        }
        assert_eq!(output.status.code(), Some(23));
        assert!(String::from_utf8_lossy(&output.stdout).contains("hidden-stdout:hidden-stdin"));
        assert!(String::from_utf8_lossy(&output.stderr).contains("hidden-stderr"));
    }

    #[tokio::test]
    async fn hidden_tokio_command_and_breakaway_keep_child_without_console() {
        use tokio::io::AsyncWriteExt;

        const STAGE: &str = "ELVES_HIDDEN_TOKIO_TEST_STAGE";
        const TEST: &str = "windows_integration::tests::hidden_tokio_command_and_breakaway_keep_child_without_console";

        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetConsoleWindow() -> HWND;
        }

        if std::env::var(STAGE).as_deref() == Ok("leaf") {
            let mut input = String::new();
            std::io::stdin().read_to_string(&mut input).unwrap();
            assert!(unsafe { GetConsoleWindow() }.is_invalid());
            println!("hidden-tokio-stdout:{input}");
            eprintln!("hidden-tokio-stderr");
            std::process::exit(29);
        }

        let executable = std::env::current_exe().unwrap();
        // 1) 普通 hidden_tokio_command 无控制台窗口。
        let mut plain_cmd = crate::process::hidden_tokio_command(&executable);
        plain_cmd
            .args(["--exact", TEST, "--nocapture"])
            .env(STAGE, "leaf")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut plain_child = plain_cmd.spawn().expect("spawn hidden tokio child failed");
        plain_child
            .stdin
            .take()
            .unwrap()
            .write_all(b"async-stdin")
            .await
            .unwrap();
        let plain_output = plain_child.wait_with_output().await.unwrap();
        assert_eq!(plain_output.status.code(), Some(29));
        assert!(
            String::from_utf8_lossy(&plain_output.stdout)
                .contains("hidden-tokio-stdout:async-stdin")
        );
        assert!(String::from_utf8_lossy(&plain_output.stderr).contains("hidden-tokio-stderr"));

        // 2) 脱离作业 HANDLE_LIST 受控启动器同样强制无控制台窗口，且支持 Piped stdin/stdout/stderr。
        for breakaway in [false, true] {
            let mut command = crate::process::hidden_tokio_command(&executable);
            command
                .args(["--exact", TEST, "--nocapture"])
                .env(STAGE, "leaf");
            let mut child = crate::process::spawn_hidden_detached_from_tokio(
                &command,
                crate::process::DetachedSpawnOptions {
                    stdin: crate::process::IsolatedStdio::Piped,
                    stdout: crate::process::IsolatedStdio::Piped,
                    stderr: crate::process::IsolatedStdio::Piped,
                    breakaway,
                    kill_on_drop: true,
                },
            )
            .expect("spawn hidden detached child failed");
            let mut stdin = child.stdin.take().unwrap();
            stdin.write_all(b"async-stdin").unwrap();
            drop(stdin);
            let output = tokio::task::spawn_blocking(move || child.wait_with_output())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(output.status.code(), Some(29));
            assert!(
                String::from_utf8_lossy(&output.stdout).contains("hidden-tokio-stdout:async-stdin")
            );
            assert!(String::from_utf8_lossy(&output.stderr).contains("hidden-tokio-stderr"));
        }
    }

    #[test]
    fn activating_existing_process_restores_its_minimized_window() {
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, GetForegroundWindow, WS_EX_TOOLWINDOW,
            WS_OVERLAPPEDWINDOW,
        };
        use windows::core::w;

        struct TestWindow(HWND, HWND);
        impl Drop for TestWindow {
            fn drop(&mut self) {
                unsafe {
                    let _ = DestroyWindow(self.0);
                    if !self.1.is_invalid() {
                        let _ = SetForegroundWindow(self.1);
                    }
                }
            }
        }

        let previous = unsafe { GetForegroundWindow() };
        let window = TestWindow(
            unsafe {
                CreateWindowExW(
                    WS_EX_TOOLWINDOW,
                    w!("STATIC"),
                    w!("Elves window activation test"),
                    WS_OVERLAPPEDWINDOW,
                    -32000,
                    -32000,
                    10,
                    10,
                    None,
                    None,
                    None,
                    None,
                )
            }
            .unwrap(),
            previous,
        );
        unsafe {
            let _ = ShowWindow(window.0, SW_SHOWMINNOACTIVE);
        }
        assert!(unsafe { IsIconic(window.0) }.as_bool());
        let activated = activate_process_window(std::process::id());
        assert!(!unsafe { IsIconic(window.0) }.as_bool());
        if activated {
            assert_eq!(unsafe { GetForegroundWindow() }, window.0);
        }
    }

    #[test]
    fn tcp_listener_owners_include_ipv4_loopback_and_wildcard_listeners() {
        let loopback = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let wildcard = TcpListener::bind(("0.0.0.0", 0)).unwrap();
        let listeners = loopback_tcp_listeners().unwrap();
        for listener in [loopback, wildcard] {
            assert!(listeners.contains(&WindowsTcpListener {
                port: listener.local_addr().unwrap().port(),
                process_id: std::process::id(),
            }));
        }
    }

    #[test]
    fn tcp_listener_owners_include_ipv6_loopback_listeners() {
        let listener = TcpListener::bind(("::1", 0)).unwrap();
        assert!(
            loopback_tcp_listeners()
                .unwrap()
                .contains(&WindowsTcpListener {
                    port: listener.local_addr().unwrap().port(),
                    process_id: std::process::id(),
                })
        );
    }

    #[test]
    fn query_process_command_line_reads_current_process_without_spawning_shell() {
        let command_line = query_process_command_line(std::process::id()).unwrap();
        assert!(!command_line.trim().is_empty());
        let exe_name = std::env::current_exe()
            .unwrap()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .to_ascii_lowercase();
        assert!(
            command_line.to_ascii_lowercase().contains(&exe_name),
            "当前进程命令行应包含测试程序名：{command_line}"
        );
    }

    #[test]
    fn installer_close_client_message_id_is_stable_and_registered() {
        let first = installer_close_client_message_id().unwrap();
        let second = installer_close_client_message_id().unwrap();
        assert_eq!(first, second);
        assert!(first >= 0xC000);
    }

    #[test]
    fn installer_close_token_guard_validates_nonce_ttl_and_cleans_up_on_drop() {
        let temp = tempfile::tempdir().unwrap();
        let token_path = temp.path().join(INSTALLER_CLOSE_TOKEN_FILE);

        assert!(!verify_installer_close_token_in(temp.path(), 0));
        assert!(!verify_installer_close_token_in(temp.path(), 12345));

        let nonce = {
            let guard = InstallerCloseTokenGuard::create_in(temp.path()).unwrap();
            let nonce = guard.nonce();
            assert!(nonce > 0);
            assert!(token_path.is_file());
            assert!(verify_installer_close_token_in(temp.path(), nonce as isize));
            assert!(!verify_installer_close_token_in(temp.path(), 0));
            assert!(!verify_installer_close_token_in(
                temp.path(),
                nonce.wrapping_add(1) as isize
            ));
            nonce
        };

        assert!(
            !token_path.exists(),
            "InstallerCloseTokenGuard 释放后必须立即清理短期令牌文件"
        );
        assert!(!verify_installer_close_token_in(
            temp.path(),
            nonce as isize
        ));
    }

    #[test]
    fn installer_close_token_record_rejects_expired_and_forged_ttl() {
        let base = 1_700_000_000_000u64;
        let valid = InstallerCloseTokenRecord {
            nonce: 42,
            created_at_ms: base,
            expires_at_ms: base + INSTALLER_CLOSE_TOKEN_TTL_MS,
        };
        assert!(verify_installer_close_record(&valid, 42, base));
        assert!(verify_installer_close_record(
            &valid,
            42,
            base + INSTALLER_CLOSE_TOKEN_TTL_MS
        ));
        assert!(!verify_installer_close_record(
            &valid,
            42,
            base + INSTALLER_CLOSE_TOKEN_TTL_MS + 1
        ));
        assert!(!verify_installer_close_record(&valid, 0, base));
        assert!(!verify_installer_close_record(&valid, -1, base));
        assert!(!verify_installer_close_record(&valid, 43, base));

        // 拒绝篡改超长 TTL 的令牌记录。
        let forged_ttl = InstallerCloseTokenRecord {
            nonce: 42,
            created_at_ms: base,
            expires_at_ms: base + INSTALLER_CLOSE_TOKEN_TTL_MS + 1,
        };
        assert!(!verify_installer_close_record(&forged_ttl, 42, base));
    }

    #[test]
    fn select_remaining_elves_pids_filters_by_current_session_and_ignores_unrelated_apps() {
        let (targets, skipped_other_session) = select_remaining_elves_pids(
            100,
            Some(2),
            [
                (100, "elves.exe".into(), 4, Some(2)),
                (101, "elves.exe".into(), 0, Some(2)),
                (102, "other-app.exe".into(), 8, Some(2)),
                (103, "elves.exe".into(), 10, Some(2)),
                (104, "ELVES-MANAGER.EXE".into(), 6, Some(2)),
                (105, "elves.exe".into(), 10, Some(3)),
                (106, "elves-manager.exe".into(), 6, Some(1)),
                (107, "elves.exe".into(), 5, None),
            ],
        );
        assert_eq!(targets, vec![103, 104, 107]);
        assert_eq!(skipped_other_session, vec![105, 106]);
    }

    #[test]
    fn launch_unelevated_rejects_relative_or_non_elves_targets() {
        let temp = tempfile::tempdir().unwrap();
        let other_exe = temp.path().join("cmd.exe");
        std::fs::write(&other_exe, b"dummy").unwrap();
        assert!(launch_unelevated(Path::new("elves.exe")).is_err());
        assert!(launch_unelevated(&other_exe).is_err());
        assert!(launch_unelevated(&temp.path().join("elves.exe")).is_err());
    }

    #[test]
    fn enumerate_process_sessions_matches_current_process_session_id() {
        let current_pid = std::process::id();
        let expected_session = process_session_id_via_kernel32(current_pid)
            .expect("ProcessIdToSessionId 应返回当前进程会话 ID");
        let sessions = enumerate_process_sessions();
        assert!(
            !sessions.is_empty(),
            "NtQuerySystemInformation(SystemProcessInformation) 应返回非空进程会话映射"
        );
        assert_eq!(
            sessions.get(&current_pid).copied(),
            Some(expected_session),
            "NtQuerySystemInformation 查出的当前进程 SessionId 应与 ProcessIdToSessionId 一致"
        );
        assert_eq!(
            resolve_process_session_id(current_pid, &sessions),
            Some(expected_session)
        );
        if let Some(&system_session) = sessions.get(&4) {
            assert_eq!(system_session, 0, "Windows System (PID 4) 应位于 Session 0");
        }

        // 模拟跨用户进程：即使 ProcessIdToSessionId 无法打开目标进程，映射表仍能稳定返回真实 SessionId。
        let synthetic_other_session_pid = u32::MAX - 1;
        let synthetic_map = HashMap::from([(synthetic_other_session_pid, 9u32)]);
        assert_eq!(
            resolve_process_session_id(synthetic_other_session_pid, &synthetic_map),
            Some(9)
        );
    }

    #[test]
    fn parse_system_process_sessions_handles_linked_entries_and_bounds() {
        #[repr(C)]
        #[derive(Clone, Copy)]
        struct FakeEntry {
            next_entry_offset: u32,
            pid: u32,
            session_id: u32,
        }

        let entry_size = std::mem::size_of::<FakeEntry>();
        let entries = [
            FakeEntry {
                next_entry_offset: entry_size as u32,
                pid: 100,
                session_id: 1,
            },
            FakeEntry {
                next_entry_offset: entry_size as u32,
                pid: 200,
                session_id: 2,
            },
            FakeEntry {
                next_entry_offset: 0,
                pid: 300,
                session_id: 0,
            },
        ];
        let bytes = unsafe {
            std::slice::from_raw_parts(
                entries.as_ptr().cast::<u8>(),
                std::mem::size_of_val(&entries),
            )
        };
        let parsed = parse_system_process_sessions(bytes, entry_size, |ptr| unsafe {
            let entry = std::ptr::read_unaligned(ptr.cast::<FakeEntry>());
            (
                entry.next_entry_offset,
                entry.pid as usize,
                entry.session_id,
            )
        });
        assert_eq!(parsed.get(&100), Some(&1));
        assert_eq!(parsed.get(&200), Some(&2));
        assert_eq!(parsed.get(&300), Some(&0));
        assert_eq!(parsed.len(), 3);

        // 截断或非法偏移时安全终止，不发生越界。
        let bad = [FakeEntry {
            next_entry_offset: u32::MAX,
            pid: 400,
            session_id: 3,
        }];
        let bad_bytes = unsafe {
            std::slice::from_raw_parts(bad.as_ptr().cast::<u8>(), std::mem::size_of_val(&bad))
        };
        let parsed_bad = parse_system_process_sessions(bad_bytes, entry_size, |ptr| unsafe {
            let entry = std::ptr::read_unaligned(ptr.cast::<FakeEntry>());
            (
                entry.next_entry_offset,
                entry.pid as usize,
                entry.session_id,
            )
        });
        assert_eq!(parsed_bad, HashMap::from([(400, 3)]));
    }

    #[test]
    fn installer_close_token_guard_refresh_rotates_nonce_and_updates_file() {
        let temp = tempfile::tempdir().unwrap();
        let mut guard = InstallerCloseTokenGuard::create_in(temp.path()).unwrap();
        let initial_nonce = guard.nonce();
        assert!(verify_installer_close_token_in(
            temp.path(),
            initial_nonce as isize
        ));
        assert!(
            !guard.needs_refresh(Duration::from_secs(5)),
            "刚创建的 10 秒令牌距离过期超过 5 秒，不应立刻刷新"
        );
        assert!(
            guard.needs_refresh(Duration::from_millis(INSTALLER_CLOSE_TOKEN_TTL_MS)),
            "当剩余时间阈值等于总 TTL 时应立即判定需要刷新"
        );

        let refreshed_nonce = guard.refresh().unwrap();
        assert_ne!(refreshed_nonce, initial_nonce);
        assert_eq!(guard.nonce(), refreshed_nonce);
        assert!(verify_installer_close_token_in(
            temp.path(),
            refreshed_nonce as isize
        ));
        assert!(!verify_installer_close_token_in(
            temp.path(),
            initial_nonce as isize
        ));
    }

    #[test]
    fn process_job_attach_terminate_and_drop_table() {
        use std::os::windows::io::AsRawHandle;

        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<ProcessJob>();

        struct Case {
            name: &'static str,
            terminate_on_drop: bool,
            explicit_terminate: bool,
        }

        let cases = [
            Case {
                name: "close_only_drop_recycles_via_kill_on_job_close",
                terminate_on_drop: false,
                explicit_terminate: false,
            },
            Case {
                name: "close_only_explicit_terminate_stops_child",
                terminate_on_drop: false,
                explicit_terminate: true,
            },
            Case {
                name: "terminate_on_drop_stops_child_on_drop",
                terminate_on_drop: true,
                explicit_terminate: false,
            },
        ];

        for case in cases {
            assert!(
                ProcessJob::attach(std::ptr::null_mut(), case.terminate_on_drop).is_err(),
                "{}: 空进程句柄应返回 Err",
                case.name
            );

            let mut child = crate::process::hidden_command("ping")
                .args(["-n", "30", "127.0.0.1"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("启动测试子进程失败");
            let job = ProcessJob::attach(child.as_raw_handle(), case.terminate_on_drop)
                .expect("绑定 ProcessJob 应成功");
            assert_eq!(job.terminate_on_drop, case.terminate_on_drop);

            if case.explicit_terminate {
                job.terminate();
            }
            drop(job);

            let deadline = Instant::now() + Duration::from_secs(5);
            let mut exited = false;
            while Instant::now() < deadline {
                if child.try_wait().expect("查询子进程状态失败").is_some() {
                    exited = true;
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            if !exited {
                let _ = child.kill();
                let _ = child.wait();
            }
            assert!(exited, "{}: 子进程应在作业终结或释放后退出", case.name);
        }
    }

    #[test]
    fn terminate_process_verified_table() {
        enum Mode {
            SpawnMatch {
                use_expected: bool,
                exit_code: u32,
                wait_timeout: Option<Duration>,
                check_exit_code: bool,
            },
            SpawnMismatch,
            SpawnAlreadyExitedCheckCode,
            NonexistentPid {
                with_expected: bool,
            },
        }

        struct Case {
            name: &'static str,
            mode: Mode,
            expected_outcome: TerminateVerifiedOutcome,
        }

        let cases = [
            Case {
                name: "frp_recovery_match_exit0_no_wait",
                mode: Mode::SpawnMatch {
                    use_expected: true,
                    exit_code: 0,
                    wait_timeout: None,
                    check_exit_code: false,
                },
                expected_outcome: TerminateVerifiedOutcome::Terminated,
            },
            Case {
                name: "local_host_no_expected_exit1_no_wait",
                mode: Mode::SpawnMatch {
                    use_expected: false,
                    exit_code: 1,
                    wait_timeout: None,
                    check_exit_code: false,
                },
                expected_outcome: TerminateVerifiedOutcome::Terminated,
            },
            Case {
                name: "codex_server_match_exit0_wait_and_check",
                mode: Mode::SpawnMatch {
                    use_expected: true,
                    exit_code: 0,
                    wait_timeout: Some(Duration::from_secs(5)),
                    check_exit_code: true,
                },
                expected_outcome: TerminateVerifiedOutcome::Terminated,
            },
            Case {
                name: "mismatched_creation_time_keeps_child_alive",
                mode: Mode::SpawnMismatch,
                expected_outcome: TerminateVerifiedOutcome::Mismatched,
            },
            Case {
                name: "already_exited_handle_returns_already_gone",
                mode: Mode::SpawnAlreadyExitedCheckCode,
                expected_outcome: TerminateVerifiedOutcome::AlreadyGone,
            },
            Case {
                name: "nonexistent_pid_with_expected_returns_already_gone",
                mode: Mode::NonexistentPid {
                    with_expected: true,
                },
                expected_outcome: TerminateVerifiedOutcome::AlreadyGone,
            },
            Case {
                name: "nonexistent_pid_without_expected_returns_already_gone",
                mode: Mode::NonexistentPid {
                    with_expected: false,
                },
                expected_outcome: TerminateVerifiedOutcome::AlreadyGone,
            },
        ];

        for case in cases {
            match case.mode {
                Mode::SpawnMatch {
                    use_expected,
                    exit_code,
                    wait_timeout,
                    check_exit_code,
                } => {
                    let mut child = crate::process::hidden_command("ping")
                        .args(["-n", "30", "127.0.0.1"])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .spawn()
                        .expect("启动测试子进程失败");
                    let pid = child.id();
                    let created = crate::process::process_identity(pid)
                        .expect("应能读取测试子进程创建时间")
                        .0;
                    let outcome = terminate_process_verified(
                        pid,
                        TerminateVerifiedOptions {
                            expected_created: use_expected.then_some(created),
                            exit_code,
                            wait_timeout,
                            check_exit_code_before_terminate: check_exit_code,
                        },
                    );
                    assert_eq!(outcome, case.expected_outcome, "{}", case.name);
                    let status = child.wait().expect("回收测试子进程失败");
                    assert_eq!(status.code(), Some(exit_code as i32), "{}", case.name);
                }
                Mode::SpawnMismatch => {
                    let mut child = crate::process::hidden_command("ping")
                        .args(["-n", "30", "127.0.0.1"])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .spawn()
                        .expect("启动测试子进程失败");
                    let pid = child.id();
                    let created = crate::process::process_identity(pid)
                        .expect("应能读取测试子进程创建时间")
                        .0;
                    let outcome = terminate_process_verified(
                        pid,
                        TerminateVerifiedOptions {
                            expected_created: Some(created.wrapping_add(1)),
                            exit_code: 0,
                            wait_timeout: Some(Duration::from_secs(1)),
                            check_exit_code_before_terminate: true,
                        },
                    );
                    assert_eq!(outcome, case.expected_outcome, "{}", case.name);
                    assert!(
                        child.try_wait().expect("查询子进程状态失败").is_none(),
                        "{}: 创建时间不匹配时不得终止进程",
                        case.name
                    );
                    let _ = child.kill();
                    let _ = child.wait();
                }
                Mode::SpawnAlreadyExitedCheckCode => {
                    let mut child = crate::process::hidden_command("cmd")
                        .args(["/C", "exit", "0"])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .spawn()
                        .expect("启动短命子进程失败");
                    let pid = child.id();
                    let deadline = Instant::now() + Duration::from_secs(5);
                    while Instant::now() < deadline {
                        if let Ok(Some(_)) = child.try_wait() {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    // child 尚未 drop，进程内核对象仍在但退出码非 STILL_ACTIVE，触发检查分支。
                    let handle =
                        unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) };
                    let expected_created = handle.ok().and_then(|h| {
                        let _g = HandleGuard(h);
                        let mut s = FILETIME::default();
                        let mut e = FILETIME::default();
                        let mut k = FILETIME::default();
                        let mut u = FILETIME::default();
                        unsafe { GetProcessTimes(h, &mut s, &mut e, &mut k, &mut u) }
                            .ok()
                            .map(|_| {
                                (u64::from(s.dwHighDateTime) << 32) | u64::from(s.dwLowDateTime)
                            })
                    });
                    let outcome = terminate_process_verified(
                        pid,
                        TerminateVerifiedOptions {
                            expected_created,
                            exit_code: 0,
                            wait_timeout: Some(Duration::from_secs(1)),
                            check_exit_code_before_terminate: true,
                        },
                    );
                    assert_eq!(outcome, case.expected_outcome, "{}", case.name);
                    drop(child);
                }
                Mode::NonexistentPid { with_expected } => {
                    let outcome = terminate_process_verified(
                        u32::MAX - 3,
                        TerminateVerifiedOptions {
                            expected_created: with_expected.then_some(12345),
                            exit_code: 0,
                            wait_timeout: None,
                            check_exit_code_before_terminate: false,
                        },
                    );
                    assert_eq!(outcome, case.expected_outcome, "{}", case.name);
                }
            }
        }
    }
}
