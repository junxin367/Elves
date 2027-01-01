//! 统一子进程构造工具与数据写入前的只读进程检查，不启动、关闭或注入 Codex App。
//!
//! 用户要求把命令行/子进程调用统一封装为工具，避免业务或测试代码单独调用 `Command::new`
//! 或手写 `creation_flags` 绕过无窗口规范。除本模块内经受控暴露的入口外，全仓禁止直接调用
//! `std::process::Command::new`、`tokio::process::Command::new` 与 `.creation_flags(...)`
//! （由根目录 `clippy.toml` 与 `crates/elves-core/tests/command_policy.rs` 双重门禁校验）。

use std::ffi::OsStr;
use std::path::{Path, PathBuf};

/// 解析 Windows 真实 WSL 可执行文件路径（去垫片，OPT-046）：
/// 优先使用 `%ProgramW6432%\WSL\wsl.exe`（回退 `C:\Program Files\WSL\wsl.exe`），
/// 规避 `System32\wsl.exe` 274 KiB 垫片造成的 5 倍 Windows 桥接进程放大与 `Child` 句柄指向垫片的清理断链；
/// 缺失时回退 `%SystemRoot%\System32\wsl.exe`（回退 `C:\Windows\System32\wsl.exe`）。
/// 生产路径仅读取受信任系统目录环境变量（`ProgramW6432` / `SystemRoot`），不读取未授信覆盖变量。
pub fn resolve_wsl_executable_with<F>(
    program_w6432: Option<&OsStr>,
    system_root: Option<&OsStr>,
    exists: F,
) -> PathBuf
where
    F: Fn(&Path) -> bool,
{
    let program_files = program_w6432
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"));
    let direct_wsl = program_files.join("WSL").join("wsl.exe");
    if exists(&direct_wsl) {
        return direct_wsl;
    }
    let windows_root = system_root
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    windows_root.join("System32").join("wsl.exe")
}

/// 返回当前宿主机使用的 WSL 可执行文件路径（Windows 优先去垫片直连 `Program Files\WSL\wsl.exe`）。
pub fn resolve_wsl_executable() -> PathBuf {
    #[cfg(windows)]
    {
        resolve_wsl_executable_with(
            std::env::var_os("ProgramW6432").as_deref(),
            std::env::var_os("SystemRoot").as_deref(),
            |path| path.is_file(),
        )
    }
    #[cfg(not(windows))]
    {
        PathBuf::from("wsl.exe")
    }
}

/// 受管无窗口 WSL Tokio 命令构造器（OPT-046）：
/// - 经 [`resolve_wsl_executable`] 去垫片直连真实 `wsl.exe`；
/// - 复用 [`hidden_tokio_command`] 保留 Windows `CREATE_NO_WINDOW` 零闪窗保证；
/// - 显式设置 `kill_on_drop(false)` 且绝不绑定即时强杀 `ProcessJob(true)`，
///   将退出收口交由 `wsl_gateway::SupervisedWslChild` 4 阶段有界优雅关闭，杜绝 `DEAD_PARENT` `wslhost.exe` 孤儿。
pub fn hidden_tokio_wsl_supervised_command() -> tokio::process::Command {
    let mut command = hidden_tokio_command(resolve_wsl_executable());
    command.kill_on_drop(false);
    command
}

/// 默认后台同步命令构造器：Windows 下在进程创建时配置 `CREATE_NO_WINDOW`，
/// 确保非交互探测、后台服务、包装进程及普通子进程不弹出或闪现控制台窗口。
#[allow(clippy::disallowed_methods)]
pub fn hidden_command(program: impl AsRef<OsStr>) -> std::process::Command {
    #[allow(unused_mut)]
    let mut command = std::process::Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(crate::windows_create_hidden_process());
    }
    command
}

/// 默认后台异步命令构造器（Tokio）：复用 [`hidden_command`]，
/// 确保异步子进程在创建时同样携带 Windows 无窗口标志。
pub fn hidden_tokio_command(program: impl AsRef<OsStr>) -> tokio::process::Command {
    tokio::process::Command::from(hidden_command(program))
}

/// 将整数退出码包装为标准库 [`std::process::ExitStatus`]，供常驻守护 Worker（如 `WslPythonWorker`）
/// 无损复用现有的 `ExitStatus` 调用契约。
pub fn exit_status_from_code(code: i32) -> std::process::ExitStatus {
    #[cfg(windows)]
    {
        use std::os::windows::process::ExitStatusExt;
        std::process::ExitStatus::from_raw(code as u32)
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        let clamped = (code & 0xff) << 8;
        std::process::ExitStatus::from_raw(clamped)
    }
}

/// 为已有 Tokio 命令显式补齐/重设 Windows 无窗口启动标志，
/// 供接收通用 `tokio::process::Command` 参数的执行辅助函数做纵深防御。
#[allow(clippy::disallowed_methods)]
pub fn apply_hidden_tokio_flags(command: &mut tokio::process::Command) {
    #[cfg(windows)]
    command.creation_flags(crate::windows_create_hidden_process());
    #[cfg(not(windows))]
    let _ = command;
}

/// 受控隔离句柄白名单子进程的单个标准流配置。
pub enum IsolatedStdio {
    /// 重定向至空设备（Windows: `NUL`，非 Windows: `/dev/null`）。
    Null,
    /// 创建匿名管道：对 `stdin` 父进程获得写端，对 `stdout`/`stderr` 父进程获得读端。
    Piped,
    /// 将已有打开的本地文件作为子进程对应标准流；Windows 下经 `DuplicateHandle` 生成临时可继承副本写入 `HANDLE_LIST`。
    File(std::fs::File),
}

/// 脱离作业/隔离句柄白名单后台子进程启动配置。
///
/// 用户要求（AGY-018）：Windows 下硬编码强制 `CREATE_NO_WINDOW` 并通过 `STARTUPINFOEXW` +
/// `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` 仅向子进程透传显式声明的标准流句柄，绝不继承父进程内任何其他
/// 并发管道写端句柄，且不对外暴露裸 creation flags 参数。
pub struct DetachedSpawnOptions {
    pub stdin: IsolatedStdio,
    pub stdout: IsolatedStdio,
    pub stderr: IsolatedStdio,
    /// 是否启用脱离当前作业对象（Windows `CREATE_BREAKAWAY_FROM_JOB`）；
    /// 遇 `ERROR_ACCESS_DENIED (5)` 时自动去掉 breakaway 并保留 `CREATE_NO_WINDOW` 与 `HANDLE_LIST` 重试一次。
    pub breakaway: bool,
    /// `DetachedChild` 释放时是否终止子进程；持久化后台服务应传 `false`。
    pub kill_on_drop: bool,
}

/// 经 [`spawn_hidden_detached`] / [`spawn_hidden_detached_from_tokio`] 启动的受控后台子进程句柄。
pub struct DetachedChild {
    pid: u32,
    #[cfg(windows)]
    process_handle: std::os::windows::io::OwnedHandle,
    #[cfg(not(windows))]
    inner: std::process::Child,
    exited: Option<std::process::ExitStatus>,
    kill_on_drop: bool,
    breakaway_fallback_error: Option<String>,
    pub stdin: Option<std::io::PipeWriter>,
    pub stdout: Option<std::io::PipeReader>,
    pub stderr: Option<std::io::PipeReader>,
}

impl DetachedChild {
    pub fn id(&self) -> u32 {
        self.pid
    }

    /// 若 `breakaway = true` 首次因 `ERROR_ACCESS_DENIED` 回退为非 breakaway 启动成功，返回首次拒绝原因。
    pub fn breakaway_fallback_error(&self) -> Option<&str> {
        self.breakaway_fallback_error.as_deref()
    }

    #[cfg(windows)]
    pub fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        self.wait_timeout(std::time::Duration::ZERO)
    }

    #[cfg(not(windows))]
    pub fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        if let Some(status) = self.exited {
            return Ok(Some(status));
        }
        if let Some(status) = self.inner.try_wait()? {
            self.exited = Some(status);
            return Ok(Some(status));
        }
        Ok(None)
    }

    #[cfg(windows)]
    fn wait_object_for_status(
        &mut self,
        timeout_ms: u32,
    ) -> std::io::Result<Option<std::process::ExitStatus>> {
        use std::os::windows::io::AsRawHandle;
        use std::os::windows::process::ExitStatusExt;
        use windows::Win32::Foundation::{HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
        use windows::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};

        if let Some(status) = self.exited {
            return Ok(Some(status));
        }
        let handle = HANDLE(self.process_handle.as_raw_handle());
        let wait = unsafe { WaitForSingleObject(handle, timeout_ms) };
        if wait == WAIT_TIMEOUT {
            return Ok(None);
        }
        if wait != WAIT_OBJECT_0 {
            return Err(std::io::Error::last_os_error());
        }
        let mut code = 0u32;
        unsafe { GetExitCodeProcess(handle, &mut code) }.map_err(win32_err_to_io)?;
        let status = std::process::ExitStatus::from_raw(code);
        self.exited = Some(status);
        Ok(Some(status))
    }

    #[cfg(windows)]
    pub fn wait_timeout(
        &mut self,
        timeout: std::time::Duration,
    ) -> std::io::Result<Option<std::process::ExitStatus>> {
        let millis = u32::try_from(timeout.as_millis()).unwrap_or(u32::MAX - 1);
        self.wait_object_for_status(millis)
    }

    #[cfg(not(windows))]
    pub fn wait_timeout(
        &mut self,
        timeout: std::time::Duration,
    ) -> std::io::Result<Option<std::process::ExitStatus>> {
        if let Some(status) = self.try_wait()? {
            return Ok(Some(status));
        }
        let deadline = std::time::Instant::now() + timeout;
        while std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
            if let Some(status) = self.try_wait()? {
                return Ok(Some(status));
            }
        }
        Ok(None)
    }

    #[cfg(windows)]
    pub fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        use windows::Win32::System::Threading::INFINITE;

        drop(self.stdin.take());
        self.wait_object_for_status(INFINITE)?
            .ok_or_else(|| std::io::Error::other("无限等待子进程退出意外返回超时"))
    }

    #[cfg(not(windows))]
    pub fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        drop(self.stdin.take());
        if let Some(status) = self.exited {
            return Ok(status);
        }
        let status = self.inner.wait()?;
        self.exited = Some(status);
        Ok(status)
    }

    #[cfg(windows)]
    pub fn start_kill(&mut self) -> std::io::Result<()> {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::Threading::TerminateProcess;

        if self.exited.is_some() {
            return Ok(());
        }
        let handle = HANDLE(self.process_handle.as_raw_handle());
        if let Err(err) = unsafe { TerminateProcess(handle, 1) } {
            if self.try_wait()?.is_some() {
                return Ok(());
            }
            return Err(win32_err_to_io(err));
        }
        Ok(())
    }

    #[cfg(not(windows))]
    pub fn start_kill(&mut self) -> std::io::Result<()> {
        if self.exited.is_some() {
            return Ok(());
        }
        self.inner.kill()
    }

    /// 并发读取 `stdout` / `stderr` 并等待子进程退出（避免双管道缓冲区写满死锁）。
    pub fn wait_with_output(mut self) -> std::io::Result<std::process::Output> {
        use std::io::Read;

        fn spawn_reader(
            pipe: Option<std::io::PipeReader>,
        ) -> Option<std::thread::JoinHandle<std::io::Result<Vec<u8>>>> {
            pipe.map(|mut reader| {
                std::thread::spawn(move || {
                    let mut buf = Vec::new();
                    reader.read_to_end(&mut buf)?;
                    Ok(buf)
                })
            })
        }

        fn join_reader(
            handle: Option<std::thread::JoinHandle<std::io::Result<Vec<u8>>>>,
            label: &str,
        ) -> std::io::Result<Vec<u8>> {
            match handle {
                Some(h) => h
                    .join()
                    .map_err(|_| std::io::Error::other(format!("{label} 读取线程异常")))?,
                None => Ok(Vec::new()),
            }
        }

        drop(self.stdin.take());
        let out_thread = spawn_reader(self.stdout.take());
        let err_thread = spawn_reader(self.stderr.take());
        let status = self.wait()?;
        let stdout = join_reader(out_thread, "stdout")?;
        let stderr = join_reader(err_thread, "stderr")?;
        Ok(std::process::Output {
            status,
            stdout,
            stderr,
        })
    }
}

impl Drop for DetachedChild {
    fn drop(&mut self) {
        if self.kill_on_drop && self.exited.is_none() {
            let _ = self.start_kill();
            #[cfg(not(windows))]
            let _ = self.inner.try_wait();
        }
    }
}

/// 启动受控隔离句柄白名单的无窗口后台子进程（接收 `&std::process::Command` 的程序、参数、环境与工作目录）。
///
/// 用户要求（AGY-018）：Windows 下通过 `STARTUPINFOEXW` + `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` +
/// `CreateProcessW` 强制携带 `CREATE_NO_WINDOW`，仅透传 `options` 显式指定的 `stdin`/`stdout`/`stderr`
/// 句柄，确保父进程内任何其他并发可继承管道句柄 0 继承。
pub fn spawn_hidden_detached(
    command: &std::process::Command,
    options: DetachedSpawnOptions,
) -> std::io::Result<DetachedChild> {
    #[cfg(windows)]
    {
        spawn_windows_detached(command, options)
    }
    #[cfg(not(windows))]
    {
        spawn_unix_detached(command, options)
    }
}

/// [`spawn_hidden_detached`] 的 Tokio 命令便捷包装：直接读取 `command.as_std()` 的程序、参数、环境与工作目录。
pub fn spawn_hidden_detached_from_tokio(
    command: &tokio::process::Command,
    options: DetachedSpawnOptions,
) -> std::io::Result<DetachedChild> {
    spawn_hidden_detached(command.as_std(), options)
}

#[cfg(windows)]
fn win32_err_to_io(err: windows::core::Error) -> std::io::Error {
    match windows::Win32::Foundation::WIN32_ERROR::from_error(&err) {
        Some(win32) => std::io::Error::from_raw_os_error(win32.0 as i32),
        None => std::io::Error::other(err),
    }
}

#[cfg(windows)]
fn append_windows_arg(cmd_line: &mut Vec<u16>, arg: &OsStr) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    let wide: Vec<u16> = arg.encode_wide().collect();
    if wide.contains(&0) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "子进程命令行参数不得包含 NUL 字符",
        ));
    }
    let needs_quotes = wide.is_empty()
        || wide
            .iter()
            .any(|&ch| ch == b' ' as u16 || ch == b'\t' as u16 || ch == b'"' as u16);
    if !needs_quotes {
        cmd_line.extend_from_slice(&wide);
        return Ok(());
    }
    cmd_line.push(b'"' as u16);
    let mut backslashes = 0usize;
    for ch in wide {
        if ch == b'\\' as u16 {
            backslashes += 1;
        } else if ch == b'"' as u16 {
            cmd_line.resize(cmd_line.len() + backslashes * 2 + 1, b'\\' as u16);
            cmd_line.push(b'"' as u16);
            backslashes = 0;
        } else {
            if backslashes > 0 {
                cmd_line.resize(cmd_line.len() + backslashes, b'\\' as u16);
                backslashes = 0;
            }
            cmd_line.push(ch);
        }
    }
    if backslashes > 0 {
        cmd_line.resize(cmd_line.len() + backslashes * 2, b'\\' as u16);
    }
    cmd_line.push(b'"' as u16);
    Ok(())
}

#[cfg(windows)]
fn build_windows_command_line(command: &std::process::Command) -> std::io::Result<Vec<u16>> {
    use std::os::windows::ffi::OsStrExt;

    const MAX_CREATE_PROCESS_CMD_UTF16: usize = 32_767;
    let program_wide: Vec<u16> = command.get_program().encode_wide().collect();
    if program_wide.is_empty() || program_wide.contains(&0) || program_wide.contains(&(b'"' as u16))
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "子进程可执行路径为空或包含非法字符",
        ));
    }
    let mut cmd_line = Vec::with_capacity(program_wide.len() + 64);
    cmd_line.push(b'"' as u16);
    cmd_line.extend_from_slice(&program_wide);
    cmd_line.push(b'"' as u16);
    for arg in command.get_args() {
        cmd_line.push(b' ' as u16);
        append_windows_arg(&mut cmd_line, arg)?;
    }
    cmd_line.push(0);
    if cmd_line.len() > MAX_CREATE_PROCESS_CMD_UTF16 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!(
                "Windows CreateProcessW 命令行超过 32767 UTF-16 字符上限（实际 {}）",
                cmd_line.len()
            ),
        ));
    }
    Ok(cmd_line)
}

#[cfg(windows)]
fn build_windows_env_block(command: &std::process::Command) -> std::io::Result<Option<Vec<u16>>> {
    use std::collections::BTreeMap;
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStrExt;

    let overrides: Vec<(&OsStr, Option<&OsStr>)> = command.get_envs().collect();
    if overrides.is_empty() {
        return Ok(None);
    }
    let upper_key = |raw: &OsStr| -> Vec<u16> {
        raw.to_string_lossy()
            .to_uppercase()
            .encode_utf16()
            .collect()
    };
    let mut merged: BTreeMap<Vec<u16>, (OsString, OsString)> = BTreeMap::new();
    for (k, v) in std::env::vars_os() {
        merged.insert(upper_key(&k), (k, v));
    }
    for (k, v) in overrides {
        let k_wide: Vec<u16> = k.encode_wide().collect();
        if k_wide.is_empty() || k_wide.contains(&0) || k_wide.contains(&(b'=' as u16)) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "子进程环境变量名无效",
            ));
        }
        let key_norm = upper_key(k);
        match v {
            Some(val) => {
                if val.encode_wide().any(|ch| ch == 0) {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        "子进程环境变量值不得包含 NUL 字符",
                    ));
                }
                merged.insert(key_norm, (k.to_os_string(), val.to_os_string()));
            }
            None => {
                merged.remove(&key_norm);
            }
        }
    }
    let mut block = Vec::with_capacity(4096);
    for (_, (k, v)) in merged {
        block.extend(k.encode_wide());
        block.push(b'=' as u16);
        block.extend(v.encode_wide());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    Ok(Some(block))
}

#[cfg(windows)]
fn spawn_windows_detached(
    command: &std::process::Command,
    options: DetachedSpawnOptions,
) -> std::io::Result<DetachedChild> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows::Win32::Foundation::{
        BOOL, CloseHandle, DUPLICATE_SAME_ACCESS, DuplicateHandle, ERROR_ACCESS_DENIED,
        GENERIC_READ, GENERIC_WRITE, HANDLE, HANDLE_FLAG_INHERIT, SetHandleInformation,
    };
    use windows::Win32::Security::SECURITY_ATTRIBUTES;
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows::Win32::System::Threading::{
        CREATE_BREAKAWAY_FROM_JOB, CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, CreateProcessW,
        DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetCurrentProcess,
        InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST,
        PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROCESS_CREATION_FLAGS, PROCESS_INFORMATION,
        STARTF_USESTDHANDLES, STARTUPINFOEXW, STARTUPINFOW, UpdateProcThreadAttribute,
    };
    use windows::core::{PCWSTR, PWSTR, w};

    struct OwnedWinHandle(HANDLE);
    impl Drop for OwnedWinHandle {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    struct ProcThreadAttrList {
        _storage: Vec<usize>,
        ptr: LPPROC_THREAD_ATTRIBUTE_LIST,
    }
    impl Drop for ProcThreadAttrList {
        fn drop(&mut self) {
            unsafe {
                DeleteProcThreadAttributeList(self.ptr);
            }
        }
    }

    let cmd_line_template = build_windows_command_line(command)?;
    let env_block = build_windows_env_block(command)?;
    let cwd_wide = match command.get_current_dir() {
        Some(dir) => {
            let mut wide: Vec<u16> = dir.as_os_str().encode_wide().collect();
            if wide.contains(&0) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "子进程工作目录不得包含 NUL 字符",
                ));
            }
            wide.push(0);
            Some(wide)
        }
        None => None,
    };

    let mut temp_handles: Vec<OwnedWinHandle> = Vec::with_capacity(4);
    let mut temp_pipe_readers: Vec<std::io::PipeReader> = Vec::new();
    let mut temp_pipe_writers: Vec<std::io::PipeWriter> = Vec::new();
    let mut shared_nul: Option<HANDLE> = None;

    let open_nul = |shared_nul: &mut Option<HANDLE>,
                    temp_handles: &mut Vec<OwnedWinHandle>|
     -> std::io::Result<HANDLE> {
        if let Some(h) = *shared_nul {
            return Ok(h);
        }
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: std::ptr::null_mut(),
            bInheritHandle: BOOL(1),
        };
        let handle = unsafe {
            CreateFileW(
                w!("NUL"),
                GENERIC_READ.0 | GENERIC_WRITE.0,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                Some(&sa),
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )
        }
        .map_err(win32_err_to_io)?;
        *shared_nul = Some(handle);
        temp_handles.push(OwnedWinHandle(handle));
        Ok(handle)
    };

    let duplicate_inheritable_file =
        |file: std::fs::File, temp_handles: &mut Vec<OwnedWinHandle>| -> std::io::Result<HANDLE> {
            let mut dup = HANDLE::default();
            let current = unsafe { GetCurrentProcess() };
            unsafe {
                DuplicateHandle(
                    current,
                    HANDLE(file.as_raw_handle()),
                    current,
                    &mut dup,
                    0,
                    true,
                    DUPLICATE_SAME_ACCESS,
                )
            }
            .map_err(win32_err_to_io)?;
            drop(file);
            temp_handles.push(OwnedWinHandle(dup));
            Ok(dup)
        };

    let mut parent_stdin: Option<std::io::PipeWriter> = None;
    let stdin_handle = match options.stdin {
        IsolatedStdio::Null => open_nul(&mut shared_nul, &mut temp_handles)?,
        IsolatedStdio::Piped => {
            let (reader, writer) = std::io::pipe()?;
            let h = HANDLE(reader.as_raw_handle());
            unsafe { SetHandleInformation(h, HANDLE_FLAG_INHERIT.0, HANDLE_FLAG_INHERIT) }
                .map_err(win32_err_to_io)?;
            temp_pipe_readers.push(reader);
            parent_stdin = Some(writer);
            h
        }
        IsolatedStdio::File(file) => duplicate_inheritable_file(file, &mut temp_handles)?,
    };

    let mut prepare_output =
        |stdio: IsolatedStdio| -> std::io::Result<(HANDLE, Option<std::io::PipeReader>)> {
            match stdio {
                IsolatedStdio::Null => Ok((open_nul(&mut shared_nul, &mut temp_handles)?, None)),
                IsolatedStdio::Piped => {
                    let (reader, writer) = std::io::pipe()?;
                    let h = HANDLE(writer.as_raw_handle());
                    unsafe { SetHandleInformation(h, HANDLE_FLAG_INHERIT.0, HANDLE_FLAG_INHERIT) }
                        .map_err(win32_err_to_io)?;
                    temp_pipe_writers.push(writer);
                    Ok((h, Some(reader)))
                }
                IsolatedStdio::File(file) => {
                    Ok((duplicate_inheritable_file(file, &mut temp_handles)?, None))
                }
            }
        };

    let (stdout_handle, parent_stdout) = prepare_output(options.stdout)?;
    let (stderr_handle, parent_stderr) = prepare_output(options.stderr)?;

    // 按裸句柄值去重，防止同一句柄（如共用 NUL）重复出现在 HANDLE_LIST 导致 UpdateProcThreadAttribute 报错。
    let mut unique_handles: Vec<HANDLE> = Vec::with_capacity(3);
    for handle in [stdin_handle, stdout_handle, stderr_handle] {
        if !unique_handles.iter().any(|existing| existing.0 == handle.0) {
            unique_handles.push(handle);
        }
    }

    let mut attr_size = 0usize;
    let _ = unsafe {
        InitializeProcThreadAttributeList(
            LPPROC_THREAD_ATTRIBUTE_LIST::default(),
            1,
            0,
            &mut attr_size,
        )
    };
    if attr_size == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let words = attr_size.div_ceil(std::mem::size_of::<usize>());
    let mut storage = vec![0usize; words];
    let attr_ptr = LPPROC_THREAD_ATTRIBUTE_LIST(storage.as_mut_ptr().cast::<c_void>());
    unsafe { InitializeProcThreadAttributeList(attr_ptr, 1, 0, &mut attr_size) }
        .map_err(win32_err_to_io)?;
    let attr_guard = ProcThreadAttrList {
        _storage: storage,
        ptr: attr_ptr,
    };
    unsafe {
        UpdateProcThreadAttribute(
            attr_guard.ptr,
            0,
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
            Some(unique_handles.as_ptr().cast::<c_void>()),
            unique_handles.len() * std::mem::size_of::<HANDLE>(),
            None,
            None,
        )
    }
    .map_err(win32_err_to_io)?;

    let startup = STARTUPINFOEXW {
        StartupInfo: STARTUPINFOW {
            cb: std::mem::size_of::<STARTUPINFOEXW>() as u32,
            dwFlags: STARTF_USESTDHANDLES,
            hStdInput: stdin_handle,
            hStdOutput: stdout_handle,
            hStdError: stderr_handle,
            ..Default::default()
        },
        lpAttributeList: attr_guard.ptr,
    };

    // 硬编码强制携带 CREATE_NO_WINDOW 与 EXTENDED_STARTUPINFO_PRESENT（启用 HANDLE_LIST 白名单）。
    let base_flags = CREATE_NO_WINDOW
        | EXTENDED_STARTUPINFO_PRESENT
        | if env_block.is_some() {
            CREATE_UNICODE_ENVIRONMENT
        } else {
            PROCESS_CREATION_FLAGS(0)
        };
    let env_ptr = env_block.as_ref().map(|buf| buf.as_ptr().cast::<c_void>());
    let cwd_ptr = cwd_wide
        .as_ref()
        .map_or(PCWSTR::null(), |buf| PCWSTR(buf.as_ptr()));

    let invoke_create = |flags: PROCESS_CREATION_FLAGS| -> std::io::Result<PROCESS_INFORMATION> {
        let mut cmd_buf = cmd_line_template.clone();
        let mut pi = PROCESS_INFORMATION::default();
        // 使用完整 `STARTUPINFOEXW` 对象的裸指针地址转换（而非子字段借用 `&startup.StartupInfo`），
        // 避免 Stacked/Tree Borrows 子对象 provenance 越界与 MIR SROA 裁掉 `lpAttributeList` 的 UB。
        let startup_info_ptr = std::ptr::addr_of!(startup).cast::<STARTUPINFOW>();
        unsafe {
            CreateProcessW(
                PCWSTR::null(),
                PWSTR(cmd_buf.as_mut_ptr()),
                None,
                None,
                true,
                flags,
                env_ptr,
                cwd_ptr,
                startup_info_ptr,
                &mut pi,
            )
        }
        .map_err(win32_err_to_io)?;
        Ok(pi)
    };

    let mut breakaway_fallback_error = None;
    let first_flags = if options.breakaway {
        base_flags | CREATE_BREAKAWAY_FROM_JOB
    } else {
        base_flags
    };
    let pi = match invoke_create(first_flags) {
        Ok(pi) => pi,
        Err(err)
            if options.breakaway && err.raw_os_error() == Some(ERROR_ACCESS_DENIED.0 as i32) =>
        {
            breakaway_fallback_error = Some(err.to_string());
            // 回退重试仍强制携带 CREATE_NO_WINDOW 与 PROC_THREAD_ATTRIBUTE_HANDLE_LIST。
            invoke_create(base_flags)?
        }
        Err(err) => return Err(err),
    };

    if !pi.hThread.is_invalid() {
        unsafe {
            let _ = CloseHandle(pi.hThread);
        }
    }
    let process_handle = unsafe { OwnedHandle::from_raw_handle(pi.hProcess.0) };

    // 子进程已创建，显式释放属性列表与全部父侧临时子端句柄，避免滞留管道写端或 NUL/文件副本。
    drop(attr_guard);
    drop(unique_handles);
    drop(temp_pipe_readers);
    drop(temp_pipe_writers);
    drop(temp_handles);

    Ok(DetachedChild {
        pid: pi.dwProcessId,
        process_handle,
        exited: None,
        kill_on_drop: options.kill_on_drop,
        breakaway_fallback_error,
        stdin: parent_stdin,
        stdout: parent_stdout,
        stderr: parent_stderr,
    })
}

#[cfg(not(windows))]
fn spawn_unix_detached(
    command: &std::process::Command,
    options: DetachedSpawnOptions,
) -> std::io::Result<DetachedChild> {
    let mut cmd = hidden_command(command.get_program());
    cmd.args(command.get_args());
    if let Some(dir) = command.get_current_dir() {
        cmd.current_dir(dir);
    }
    for (k, v) in command.get_envs() {
        match v {
            Some(val) => {
                cmd.env(k, val);
            }
            None => {
                cmd.env_remove(k);
            }
        }
    }

    let mut parent_stdin = None;
    match options.stdin {
        IsolatedStdio::Null => {
            cmd.stdin(std::process::Stdio::null());
        }
        IsolatedStdio::Piped => {
            let (reader, writer) = std::io::pipe()?;
            cmd.stdin(std::process::Stdio::from(reader));
            parent_stdin = Some(writer);
        }
        IsolatedStdio::File(file) => {
            cmd.stdin(std::process::Stdio::from(file));
        }
    }

    let mut parent_stdout = None;
    match options.stdout {
        IsolatedStdio::Null => {
            cmd.stdout(std::process::Stdio::null());
        }
        IsolatedStdio::Piped => {
            let (reader, writer) = std::io::pipe()?;
            cmd.stdout(std::process::Stdio::from(writer));
            parent_stdout = Some(reader);
        }
        IsolatedStdio::File(file) => {
            cmd.stdout(std::process::Stdio::from(file));
        }
    }

    let mut parent_stderr = None;
    match options.stderr {
        IsolatedStdio::Null => {
            cmd.stderr(std::process::Stdio::null());
        }
        IsolatedStdio::Piped => {
            let (reader, writer) = std::io::pipe()?;
            cmd.stderr(std::process::Stdio::from(writer));
            parent_stderr = Some(reader);
        }
        IsolatedStdio::File(file) => {
            cmd.stderr(std::process::Stdio::from(file));
        }
    }

    let child = cmd.spawn()?;
    let pid = child.id();
    Ok(DetachedChild {
        pid,
        inner: child,
        exited: None,
        kill_on_drop: options.kill_on_drop,
        breakaway_fallback_error: None,
        stdin: parent_stdin,
        stdout: parent_stdout,
        stderr: parent_stderr,
    })
}

/// 显式可见交互命令构造器：仅用于用户主动触发的可见应用、默认浏览器、资源管理器或交互终端
/// （如 Open in、打开目录、系统浏览器），严禁用于后台探测、查询、子服务或工具调用。
/// 允许调用此入口的文件列表受 `crates/elves-core/tests/command_policy.rs` 白名单门禁约束。
#[allow(clippy::disallowed_methods)]
pub fn visible_interactive_command(program: impl AsRef<OsStr>) -> std::process::Command {
    std::process::Command::new(program)
}

/// 为用户主动触发的可见交互终端配置独立可见控制台（`CREATE_NEW_CONSOLE`），
/// 仅用于 GUI 后台无父控制台时的降级启动路径（如 `open_in`）。
#[cfg(windows)]
#[allow(clippy::disallowed_methods)]
pub fn configure_visible_console(command: &mut std::process::Command) {
    use std::os::windows::process::CommandExt;
    use windows::Win32::System::Threading::CREATE_NEW_CONSOLE;
    command.creation_flags(CREATE_NEW_CONSOLE.0);
}

/// 仅限 `elves-core` 内部测试使用：模拟 CLI 包装器子进程按默认标志继承父进程无窗口控制台。
#[cfg(test)]
#[allow(clippy::disallowed_methods)]
pub(crate) fn inherit_console_command_for_test(
    program: impl AsRef<OsStr>,
) -> std::process::Command {
    std::process::Command::new(program)
}

#[cfg(windows)]
pub fn process_id_is_running(id: u32) -> bool {
    if id == 0 {
        return false;
    }
    crate::windows_integration::enumerate_processes()
        .iter()
        .any(|process| process.process_id == id)
}

#[cfg(not(windows))]
pub fn process_id_is_running(id: u32) -> bool {
    // Unix `kill -0 0` 会向整个当前进程组发信号并恒返回成功，必须显式拦截 PID 0。
    if id == 0 {
        return false;
    }
    hidden_command("kill")
        .args(["-0", &id.to_string()])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

#[cfg(windows)]
pub fn find_codex_processes() -> Vec<u32> {
    crate::windows_integration::enumerate_processes()
        .into_iter()
        .filter(|process| {
            process.exe_file.eq_ignore_ascii_case("Codex.exe")
                || process.exe_file.eq_ignore_ascii_case("ChatGPT.exe")
        })
        .map(|process| process.process_id)
        .collect()
}

#[cfg(not(windows))]
pub fn find_codex_processes() -> Vec<u32> {
    Vec::new()
}

/// 查询存活进程的身份标识（创建时间 FILETIME 64 位值与 Win32 完整可执行文件路径），
/// 用于防 PID 复用核验；进程已退出、无权限访问或非 Windows 平台返回 `None`。
#[cfg(windows)]
pub fn process_identity(process_id: u32) -> Option<(u64, PathBuf)> {
    use windows::Win32::Foundation::{CloseHandle, FILETIME};
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, GetProcessTimes, OpenProcess, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
    };
    use windows::core::PWSTR;
    const STILL_ACTIVE: u32 = 259;

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process_id).ok()?;
        let mut created = FILETIME::default();
        let mut exited = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        let mut code = 0u32;
        let mut buffer = vec![0u16; 32768];
        let mut size = buffer.len() as u32;
        let ok = GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user).is_ok()
            && GetExitCodeProcess(handle, &mut code).is_ok()
            && code == STILL_ACTIVE
            && QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(buffer.as_mut_ptr()),
                &mut size,
            )
            .is_ok();
        let _ = CloseHandle(handle);
        ok.then(|| {
            (
                (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime),
                PathBuf::from(String::from_utf16_lossy(&buffer[..size as usize])),
            )
        })
    }
}

/// 稳定 FNV-1a 64 位哈希，用于把 Unix `ps -o lstart=` 进程启动时间字符串映射为防 PID 复用指纹。
#[allow(dead_code)]
fn stable_fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

/// 解析 Unix / macOS `ps -p <pid> -o lstart=,comm=` 输出为 `(start_fingerprint, executable_path)`。
/// `lstart` 固定为 5 段英文时间戳（例如 `Tue Dec 15 09:03:27 2026`），其后剩余内容为完整可执行路径（允许包含空格）。
#[allow(dead_code)]
pub(crate) fn parse_unix_ps_identity(output: &str) -> Option<(u64, PathBuf)> {
    let line = output
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    let mut tokens = Vec::with_capacity(5);
    let mut rest_start = None;
    let mut in_token = false;
    let mut token_start = 0usize;

    for (idx, ch) in line.char_indices() {
        if ch.is_whitespace() {
            if in_token {
                tokens.push(&line[token_start..idx]);
                in_token = false;
                if tokens.len() == 5 {
                    rest_start = Some(idx);
                    break;
                }
            }
        } else if !in_token {
            token_start = idx;
            in_token = true;
        }
    }
    if tokens.len() < 5 {
        return None;
    }
    let command = line[rest_start?..].trim();
    if command.is_empty() {
        return None;
    }
    let start_key = tokens.join(" ");
    Some((
        stable_fnv1a_64(start_key.as_bytes()),
        PathBuf::from(command),
    ))
}

/// 解析 Unix / macOS `ps -eo pid=,ppid=` 输出，广度优先收集 `root` 的全部后代进程 PID（不含 `root` 自身）。
#[allow(dead_code)]
pub(crate) fn parse_unix_ps_descendants(output: &str, root: u32) -> Vec<u32> {
    let mut pairs = Vec::new();
    for line in output.lines() {
        let mut parts = line.split_whitespace();
        let (Some(pid_raw), Some(ppid_raw)) = (parts.next(), parts.next()) else {
            continue;
        };
        if let (Ok(pid), Ok(ppid)) = (pid_raw.parse::<u32>(), ppid_raw.parse::<u32>()) {
            pairs.push((pid, ppid));
        }
    }
    let mut found = Vec::new();
    let mut parents = std::collections::HashSet::from([root]);
    let mut changed = true;
    while changed {
        changed = false;
        for &(pid, ppid) in &pairs {
            if parents.contains(&ppid) && pid != root && parents.insert(pid) {
                found.push(pid);
                changed = true;
            }
        }
    }
    found
}

/// 查询存活进程的身份标识；macOS / Linux 通过 `ps -p <pid> -o lstart=,comm=` 提取启动时间指纹与可执行路径。
/// 强制设置 `LC_ALL=C`，确保中文/非英文系统 locale 下 `lstart` 仍固定输出 5 段英文时间戳。
#[cfg(not(windows))]
pub fn process_identity(process_id: u32) -> Option<(u64, PathBuf)> {
    if process_id == 0 {
        return None;
    }
    let output = hidden_command("ps")
        .env("LC_ALL", "C")
        .args(["-p", &process_id.to_string(), "-o", "lstart=,comm="])
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_unix_ps_identity(&String::from_utf8_lossy(&output.stdout))
}

/// 通过 ToolHelp 进程快照递归枚举指定根 PID 的全部后代进程 PID（不含 `root` 自身），
/// 用于清理子进程树；非 Windows 平台返回空列表。
#[cfg(windows)]
pub fn descendant_process_ids(root: u32) -> Vec<u32> {
    let processes = crate::windows_integration::enumerate_processes();
    let mut found = Vec::new();
    let mut parents = std::collections::HashSet::from([root]);
    let mut changed = true;
    while changed {
        changed = false;
        for process in &processes {
            if parents.contains(&process.parent_process_id)
                && process.process_id != root
                && parents.insert(process.process_id)
            {
                found.push(process.process_id);
                changed = true;
            }
        }
    }
    found
}

/// 枚举指定根 PID 的全部后代进程 PID；macOS / Linux 通过 `ps -eo pid=,ppid=` 构建进程树。
#[cfg(not(windows))]
pub fn descendant_process_ids(root: u32) -> Vec<u32> {
    if root == 0 {
        return Vec::new();
    }
    let Ok(output) = hidden_command("ps")
        .env("LC_ALL", "C")
        .args(["-eo", "pid=,ppid="])
        .stdin(std::process::Stdio::null())
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    parse_unix_ps_descendants(&String::from_utf8_lossy(&output.stdout), root)
}

/// 解析 POSIX `ps -o etime=` 输出（`[[dd-]hh:]mm:ss`）为已运行秒数。
/// 供非 Windows 平台按当前时间反推进程启动 Unix 毫秒时间戳，避免误把 FNV-1a 指纹当成 Windows FILETIME。
#[cfg(any(not(windows), test))]
pub fn parse_ps_etime_seconds(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (days, rest) = match trimmed.split_once('-') {
        Some((day_part, time_part)) => (day_part.trim().parse::<u64>().ok()?, time_part.trim()),
        None => (0, trimmed),
    };
    let parts: Vec<&str> = rest.split(':').collect();
    let (hours, minutes, seconds) = match parts.as_slice() {
        [mm, ss] => (0u64, mm.parse::<u64>().ok()?, ss.parse::<u64>().ok()?),
        [hh, mm, ss] => (
            hh.parse::<u64>().ok()?,
            mm.parse::<u64>().ok()?,
            ss.parse::<u64>().ok()?,
        ),
        _ => return None,
    };
    if minutes >= 60 || seconds >= 60 {
        return None;
    }
    days.checked_mul(86_400)?
        .checked_add(hours.checked_mul(3_600)?)?
        .checked_add(minutes.checked_mul(60)?)?
        .checked_add(seconds)
}

/// 通过 `LC_ALL=C ps -p <pid> -o etime=` 估算非 Windows 存活进程的启动时间（Unix 毫秒）。
#[cfg(not(windows))]
pub fn process_start_unix_ms(process_id: u32) -> Option<u64> {
    if process_id <= 1 {
        return None;
    }
    let output = hidden_command("ps")
        .env("LC_ALL", "C")
        .args(["-p", &process_id.to_string(), "-o", "etime="])
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let elapsed_secs = parse_ps_etime_seconds(&String::from_utf8_lossy(&output.stdout))?;
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis();
    let now_ms = u64::try_from(now_ms).unwrap_or(u64::MAX);
    Some(now_ms.saturating_sub(elapsed_secs.saturating_mul(1_000)))
}

/// 经受控 `hidden_command("kill")` 向指定 POSIX 进程投递信号；
/// 严格拦截 PID `0` / `1` 及当前进程自身，防止误向进程组、init 或自身发信号。
#[cfg(not(windows))]
pub fn send_unix_signal(process_id: u32, signal: &str) -> bool {
    if process_id <= 1 || process_id == std::process::id() {
        return false;
    }
    if !matches!(signal, "TERM" | "KILL" | "INT" | "HUP") {
        return false;
    }
    hidden_command("kill")
        .args([&format!("-{signal}"), &process_id.to_string()])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

/// POSIX 优雅终止进程的状态机结果。
#[cfg(any(not(windows), test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnixTerminateOutcome {
    /// 目标 PID 非法（<= 1 或为当前进程自身），已拒绝发信号。
    Rejected,
    /// 目标在发信号前已退出。
    AlreadyExited,
    /// 进程启动指纹不匹配，判定为 PID 已被复用，拒绝误杀无关进程。
    IdentityMismatch,
    /// `SIGTERM` 后在宽限期内优雅退出。
    TerminatedGracefully,
    /// `SIGTERM` 超时后经 `SIGKILL` 兜底强制结束。
    KilledAfterTimeout,
    /// 发信号或等待结束后目标仍存活。
    StillRunning,
}

/// 跨平台可单测的 POSIX 优雅终止状态机：`SIGTERM` -> 轮询等待 -> 身份复验 -> `SIGKILL` 兜底。
#[cfg(any(not(windows), test))]
pub fn terminate_unix_process_with<FIdent, FAlive, FSignal, FSleep>(
    process_id: u32,
    self_pid: u32,
    expected_identity: Option<u64>,
    graceful_timeout: std::time::Duration,
    poll_interval: std::time::Duration,
    mut query_identity: FIdent,
    mut is_alive: FAlive,
    mut send_signal: FSignal,
    mut sleep_step: FSleep,
) -> UnixTerminateOutcome
where
    FIdent: FnMut(u32) -> Option<u64>,
    FAlive: FnMut(u32) -> bool,
    FSignal: FnMut(u32, &'static str) -> bool,
    FSleep: FnMut(std::time::Duration),
{
    if process_id <= 1 || process_id == self_pid {
        return UnixTerminateOutcome::Rejected;
    }
    if let Some(expected) = expected_identity {
        match query_identity(process_id) {
            Some(actual) if actual == expected => {}
            Some(_) => return UnixTerminateOutcome::IdentityMismatch,
            None => {
                if !is_alive(process_id) {
                    return UnixTerminateOutcome::AlreadyExited;
                }
                return UnixTerminateOutcome::IdentityMismatch;
            }
        }
    } else if !is_alive(process_id) {
        return UnixTerminateOutcome::AlreadyExited;
    }

    let _ = send_signal(process_id, "TERM");
    let step = if poll_interval.is_zero() {
        std::time::Duration::from_millis(25)
    } else {
        poll_interval
    };
    let max_polls =
        ((graceful_timeout.as_millis() + step.as_millis() - 1) / step.as_millis()).max(1) as usize;
    for _ in 0..max_polls {
        let still_same = match expected_identity {
            Some(expected) => query_identity(process_id) == Some(expected),
            None => is_alive(process_id),
        };
        if !still_same {
            return UnixTerminateOutcome::TerminatedGracefully;
        }
        sleep_step(step);
    }

    // 超时后在 SIGKILL 之前必须再次校验身份，避免在宽限期内 PID 被系统复用后误杀新进程。
    let still_same = match expected_identity {
        Some(expected) => match query_identity(process_id) {
            Some(actual) if actual == expected => true,
            Some(_) => return UnixTerminateOutcome::IdentityMismatch,
            None => return UnixTerminateOutcome::TerminatedGracefully,
        },
        None => is_alive(process_id),
    };
    if !still_same {
        return UnixTerminateOutcome::TerminatedGracefully;
    }

    let _ = send_signal(process_id, "KILL");
    for _ in 0..20 {
        let alive_now = match expected_identity {
            Some(expected) => query_identity(process_id) == Some(expected),
            None => is_alive(process_id),
        };
        if !alive_now {
            return UnixTerminateOutcome::KilledAfterTimeout;
        }
        sleep_step(step);
    }
    UnixTerminateOutcome::StillRunning
}

/// 非 Windows 优雅停止单个进程：校验身份防 PID 复用 -> `SIGTERM` -> 宽限期等待 -> 复验身份 -> `SIGKILL` 兜底。
#[cfg(not(windows))]
pub fn terminate_unix_process_gracefully(
    process_id: u32,
    expected_identity: Option<u64>,
    graceful_timeout: std::time::Duration,
) -> UnixTerminateOutcome {
    terminate_unix_process_with(
        process_id,
        std::process::id(),
        expected_identity,
        graceful_timeout,
        std::time::Duration::from_millis(50),
        |pid| process_identity(pid).map(|(fp, _)| fp),
        process_id_is_running,
        send_unix_signal,
        std::thread::sleep,
    )
}

/// 非 Windows 递归优雅终止进程树：
/// 先校验根进程身份，再抓取后代快照，统一先 `SIGTERM` 等待宽限期，再对仍存活且身份未变的目标 `SIGKILL` 兜底。
#[cfg(not(windows))]
pub fn terminate_unix_process_tree(
    root_pid: u32,
    expected_identity: Option<u64>,
    graceful_timeout: std::time::Duration,
) -> UnixTerminateOutcome {
    let self_pid = std::process::id();
    if root_pid <= 1 || root_pid == self_pid {
        return UnixTerminateOutcome::Rejected;
    }
    let root_identity = match expected_identity {
        Some(expected) => match process_identity(root_pid) {
            Some((actual, _)) if actual == expected => Some(expected),
            Some(_) => return UnixTerminateOutcome::IdentityMismatch,
            None => {
                return if process_id_is_running(root_pid) {
                    UnixTerminateOutcome::IdentityMismatch
                } else {
                    UnixTerminateOutcome::AlreadyExited
                };
            }
        },
        None => {
            if !process_id_is_running(root_pid) {
                return UnixTerminateOutcome::AlreadyExited;
            }
            process_identity(root_pid).map(|(fp, _)| fp)
        }
    };

    // 先快照后代进程及其启动指纹（子到父逆序，便于先优雅停子进程再停根进程）。
    let mut descendants: Vec<(u32, Option<u64>)> = descendant_process_ids(root_pid)
        .into_iter()
        .rev()
        .filter(|&pid| pid > 1 && pid != self_pid)
        .map(|pid| (pid, process_identity(pid).map(|(fp, _)| fp)))
        .collect();

    for &(pid, _) in &descendants {
        let _ = send_unix_signal(pid, "TERM");
    }
    let _ = send_unix_signal(root_pid, "TERM");

    let step = std::time::Duration::from_millis(50);
    let deadline = std::time::Instant::now() + graceful_timeout;
    let is_target_alive = |pid: u32, expected: Option<u64>| match expected {
        Some(fp) => process_identity(pid).is_some_and(|(actual, _)| actual == fp),
        None => process_id_is_running(pid),
    };
    while std::time::Instant::now() < deadline {
        descendants.retain(|&(pid, fp)| is_target_alive(pid, fp));
        if !is_target_alive(root_pid, root_identity) && descendants.is_empty() {
            return UnixTerminateOutcome::TerminatedGracefully;
        }
        std::thread::sleep(step);
    }

    descendants.retain(|&(pid, fp)| is_target_alive(pid, fp));
    let root_still_alive = is_target_alive(root_pid, root_identity);
    if !root_still_alive && descendants.is_empty() {
        return UnixTerminateOutcome::TerminatedGracefully;
    }

    for &(pid, _) in &descendants {
        let _ = send_unix_signal(pid, "KILL");
    }
    if root_still_alive {
        let _ = send_unix_signal(root_pid, "KILL");
    }

    let kill_deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
    while std::time::Instant::now() < kill_deadline {
        descendants.retain(|&(pid, fp)| is_target_alive(pid, fp));
        if !is_target_alive(root_pid, root_identity) && descendants.is_empty() {
            return UnixTerminateOutcome::KilledAfterTimeout;
        }
        std::thread::sleep(step);
    }
    if !is_target_alive(root_pid, root_identity) && descendants.is_empty() {
        UnixTerminateOutcome::KilledAfterTimeout
    } else {
        UnixTerminateOutcome::StillRunning
    }
}

/// 同步轮询等待 `std::process::Child` 退出的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChildWaitOutcome {
    /// 子进程在超时前退出并已回收。
    Exited(std::process::ExitStatus),
    /// 等待超时，已执行 `on_timeout` 清理回调并强制终止、回收子进程。
    TimedOut,
    /// `try_wait()` 返回错误（按 `kill_on_try_wait_error` 决定是否先执行清理并强杀回收）。
    WaitError,
}

/// 同步轮询等待 `std::process::Child` 在指定时限内退出；超时后先调用 `on_timeout(pid)` 清理回调
/// （例如终止后代进程树），再调用 `kill()` 与 `wait()` 回收子进程。
pub fn wait_child_with_timeout<F>(
    child: &mut std::process::Child,
    timeout: std::time::Duration,
    poll_interval: std::time::Duration,
    kill_on_try_wait_error: bool,
    mut on_timeout: F,
) -> ChildWaitOutcome
where
    F: FnMut(u32),
{
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return ChildWaitOutcome::Exited(status),
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(poll_interval);
            }
            Ok(None) => {
                on_timeout(child.id());
                let _ = child.kill();
                let _ = child.wait();
                return ChildWaitOutcome::TimedOut;
            }
            Err(_) => {
                if kill_on_try_wait_error {
                    on_timeout(child.id());
                    let _ = child.kill();
                    let _ = child.wait();
                }
                return ChildWaitOutcome::WaitError;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Stdio;
    use std::time::Duration;

    #[test]
    fn resolve_wsl_executable_prefers_program_files_and_falls_back_to_system32() {
        let direct = resolve_wsl_executable_with(
            Some(OsStr::new(r"D:\Program Files")),
            Some(OsStr::new(r"C:\Windows")),
            |p| p == Path::new(r"D:\Program Files\WSL\wsl.exe"),
        );
        assert_eq!(direct, PathBuf::from(r"D:\Program Files\WSL\wsl.exe"));

        let default_direct = resolve_wsl_executable_with(None, None, |p| {
            p == Path::new(r"C:\Program Files\WSL\wsl.exe")
        });
        assert_eq!(
            default_direct,
            PathBuf::from(r"C:\Program Files\WSL\wsl.exe")
        );

        let fallback = resolve_wsl_executable_with(
            Some(OsStr::new(r"C:\Program Files")),
            Some(OsStr::new(r"E:\WinRoot")),
            |_| false,
        );
        assert_eq!(fallback, PathBuf::from(r"E:\WinRoot\System32\wsl.exe"));

        let default_fallback = resolve_wsl_executable_with(None, None, |_| false);
        assert_eq!(
            default_fallback,
            PathBuf::from(r"C:\Windows\System32\wsl.exe")
        );

        let cmd = hidden_tokio_wsl_supervised_command();
        let prog = cmd
            .as_std()
            .get_program()
            .to_string_lossy()
            .to_ascii_lowercase();
        assert!(
            prog.ends_with("wsl.exe"),
            "受管 WSL 命令必须指向 wsl.exe，实得 {prog}"
        );
    }

    #[test]
    fn process_id_is_running_rejects_zero_and_detects_current_process() {
        assert!(!process_id_is_running(0), "PID 0 不得被判定为存活业务进程");
        assert!(
            process_id_is_running(std::process::id()),
            "当前测试进程应被识别为存活"
        );
    }

    #[test]
    fn unix_ps_identity_and_descendants_parsing() {
        let mac_line = "\n  Tue Dec 15 09:03:27 2026 /Applications/Visual Studio Code.app/Contents/MacOS/Electron\n";
        let (fp1, path1) = parse_unix_ps_identity(mac_line).expect("应解析 macOS ps 身份行");
        assert_eq!(
            path1,
            PathBuf::from("/Applications/Visual Studio Code.app/Contents/MacOS/Electron")
        );
        // 同时间戳（多空格/单空格）应得到一致指纹
        let (fp1_same, _) =
            parse_unix_ps_identity("Tue   Dec  15 09:03:27  2026  /usr/local/bin/codex")
                .expect("应忽略多空白归一化时间戳");
        assert_eq!(fp1, fp1_same);
        let (fp2, path2) = parse_unix_ps_identity("Tue Dec 15 09:03:28 2026 /Users/测试/Elves")
            .expect("不同启动时间与中文路径应正确解析");
        assert_ne!(fp1, fp2);
        assert_eq!(path2, PathBuf::from("/Users/测试/Elves"));
        assert!(parse_unix_ps_identity("   ").is_none());
        assert!(parse_unix_ps_identity("Tue Dec 15 09:03:27").is_none());
        assert!(
            parse_unix_ps_identity("Tue Dec 15 09:03:27 2026   ").is_none(),
            "缺少可执行路径时应返回 None"
        );

        let ps_tree = "\
  PID  PPID
  100    1
  100  100
  200  100
  201  100
  300  200
  400  300
  500  999
  999  500
  bad  line
";
        let mut descendants = parse_unix_ps_descendants(ps_tree, 100);
        descendants.sort_unstable();
        assert_eq!(descendants, vec![200, 201, 300, 400]);
        assert!(parse_unix_ps_descendants(ps_tree, 888).is_empty());
        // 环形父子关系不能导致死循环，且不包含 root 自身
        assert_eq!(parse_unix_ps_descendants(ps_tree, 500), vec![999]);
    }

    #[test]
    fn parse_ps_etime_seconds_handles_all_posix_formats_and_rejects_invalid() {
        assert_eq!(parse_ps_etime_seconds("  00:45 \n"), Some(45));
        assert_eq!(parse_ps_etime_seconds("12:34"), Some(12 * 60 + 34));
        assert_eq!(
            parse_ps_etime_seconds("02:15:09"),
            Some(2 * 3600 + 15 * 60 + 9)
        );
        assert_eq!(
            parse_ps_etime_seconds("3-04:05:06"),
            Some(3 * 86400 + 4 * 3600 + 5 * 60 + 6)
        );
        assert_eq!(parse_ps_etime_seconds(""), None);
        assert_eq!(parse_ps_etime_seconds("12:60"), None);
        assert_eq!(parse_ps_etime_seconds("bad-time"), None);
    }

    #[test]
    fn terminate_unix_process_with_enforces_graceful_sigterm_sigkill_and_pid_guards() {
        // 1. PID 0 / 1 / 自身必须被拒绝且不发送任何信号。
        for bad_pid in [0u32, 1, 777] {
            let mut sent = Vec::new();
            let outcome = terminate_unix_process_with(
                bad_pid,
                777,
                None,
                Duration::from_millis(100),
                Duration::from_millis(25),
                |_| Some(1),
                |_| true,
                |pid, sig| {
                    sent.push((pid, sig));
                    true
                },
                |_| {},
            );
            assert_eq!(outcome, UnixTerminateOutcome::Rejected);
            assert!(sent.is_empty());
        }

        // 2. 身份指纹不匹配（PID 复用）必须拒绝发信号。
        let mut sent = Vec::new();
        let outcome = terminate_unix_process_with(
            4200,
            777,
            Some(111),
            Duration::from_millis(100),
            Duration::from_millis(25),
            |_| Some(222),
            |_| true,
            |pid, sig| {
                sent.push((pid, sig));
                true
            },
            |_| {},
        );
        assert_eq!(outcome, UnixTerminateOutcome::IdentityMismatch);
        assert!(sent.is_empty());

        // 3. SIGTERM 后在宽限期内退出，不触发 SIGKILL。
        let polls = std::cell::Cell::new(0usize);
        let mut signals = Vec::new();
        let outcome = terminate_unix_process_with(
            4201,
            777,
            Some(999),
            Duration::from_millis(100),
            Duration::from_millis(25),
            |_| {
                let next = polls.get() + 1;
                polls.set(next);
                if next <= 2 { Some(999) } else { None }
            },
            |_| polls.get() <= 2,
            |pid, sig| {
                signals.push((pid, sig));
                true
            },
            |_| {},
        );
        assert_eq!(outcome, UnixTerminateOutcome::TerminatedGracefully);
        assert_eq!(signals, vec![(4201, "TERM")]);

        // 4. SIGTERM 超时且身份仍一致时升级 SIGKILL 兜底并确认退出。
        let killed = std::cell::Cell::new(false);
        let mut signals = Vec::new();
        let outcome = terminate_unix_process_with(
            4202,
            777,
            Some(555),
            Duration::from_millis(75),
            Duration::from_millis(25),
            |_| if killed.get() { None } else { Some(555) },
            |_| !killed.get(),
            |pid, sig| {
                signals.push((pid, sig));
                if sig == "KILL" {
                    killed.set(true);
                }
                true
            },
            |_| {},
        );
        assert_eq!(outcome, UnixTerminateOutcome::KilledAfterTimeout);
        assert_eq!(signals, vec![(4202, "TERM"), (4202, "KILL")]);

        // 5. 宽限期内进程退出并被新 PID 复用（指纹变化），不升级 SIGKILL。
        let mut checks = 0usize;
        let mut signals = Vec::new();
        let outcome = terminate_unix_process_with(
            4203,
            777,
            Some(888),
            Duration::from_millis(50),
            Duration::from_millis(25),
            |_| {
                checks += 1;
                if checks == 1 { Some(888) } else { Some(889) }
            },
            |_| true,
            |pid, sig| {
                signals.push((pid, sig));
                true
            },
            |_| {},
        );
        assert_eq!(outcome, UnixTerminateOutcome::TerminatedGracefully);
        assert_eq!(signals, vec![(4203, "TERM")]);
    }

    #[cfg(windows)]
    #[test]
    fn wait_child_with_timeout_table() {
        struct Case {
            name: &'static str,
            program: &'static str,
            args: &'static [&'static str],
            timeout: Duration,
            poll_interval: Duration,
            kill_on_try_wait_error: bool,
            expect_timed_out: bool,
            expect_exit_code: Option<i32>,
        }

        let cases = [
            Case {
                name: "quick_exit_success_20ms_poll",
                program: "cmd",
                args: &["/C", "exit", "0"],
                timeout: Duration::from_secs(5),
                poll_interval: Duration::from_millis(20),
                kill_on_try_wait_error: true,
                expect_timed_out: false,
                expect_exit_code: Some(0),
            },
            Case {
                name: "quick_exit_nonzero_50ms_poll",
                program: "cmd",
                args: &["/C", "exit", "7"],
                timeout: Duration::from_secs(5),
                poll_interval: Duration::from_millis(50),
                kill_on_try_wait_error: false,
                expect_timed_out: false,
                expect_exit_code: Some(7),
            },
            Case {
                name: "timeout_triggers_callback_and_kills_20ms",
                program: "ping",
                args: &["-n", "30", "127.0.0.1"],
                timeout: Duration::from_millis(80),
                poll_interval: Duration::from_millis(20),
                kill_on_try_wait_error: true,
                expect_timed_out: true,
                expect_exit_code: None,
            },
            Case {
                name: "timeout_triggers_callback_and_kills_50ms",
                program: "ping",
                args: &["-n", "30", "127.0.0.1"],
                timeout: Duration::from_millis(80),
                poll_interval: Duration::from_millis(50),
                kill_on_try_wait_error: false,
                expect_timed_out: true,
                expect_exit_code: None,
            },
        ];

        for case in cases {
            let mut child = hidden_command(case.program)
                .args(case.args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("启动测试子进程失败");
            let expected_pid = child.id();
            let mut callback_pids = Vec::new();
            let outcome = wait_child_with_timeout(
                &mut child,
                case.timeout,
                case.poll_interval,
                case.kill_on_try_wait_error,
                |pid| callback_pids.push(pid),
            );
            if case.expect_timed_out {
                assert_eq!(outcome, ChildWaitOutcome::TimedOut, "{}", case.name);
                assert_eq!(callback_pids, vec![expected_pid], "{}", case.name);
                assert!(
                    child.try_wait().expect("回收后应已退出").is_some(),
                    "{}: 超时后子进程必须已终止并回收",
                    case.name
                );
            } else {
                match outcome {
                    ChildWaitOutcome::Exited(status) => {
                        assert_eq!(status.code(), case.expect_exit_code, "{}", case.name);
                    }
                    other => panic!("{}: 预期 Exited，实际 {:?}", case.name, other),
                }
                assert!(callback_pids.is_empty(), "{}", case.name);
            }
        }
    }

    #[cfg(windows)]
    fn make_inheritable_pipe() -> (std::io::PipeReader, std::io::PipeWriter) {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::{HANDLE, HANDLE_FLAG_INHERIT, SetHandleInformation};

        let (rx, tx) = std::io::pipe().expect("创建匿名管道失败");
        unsafe {
            SetHandleInformation(
                HANDLE(tx.as_raw_handle()),
                HANDLE_FLAG_INHERIT.0,
                HANDLE_FLAG_INHERIT,
            )
            .expect("设置管道写端可继承失败");
        }
        (rx, tx)
    }

    #[cfg(windows)]
    fn read_pipe_eof_within(
        mut pipe_rx: std::io::PipeReader,
        timeout: Duration,
        on_timeout: impl FnOnce(),
    ) -> Result<std::io::Result<usize>, std::sync::mpsc::RecvTimeoutError> {
        use std::io::Read;

        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let (result_tx, result_rx) = std::sync::mpsc::channel();
        let reader_thread = std::thread::spawn(move || {
            let _ = ready_tx.send(());
            let mut buf = [0u8; 16];
            let _ = result_tx.send(pipe_rx.read(&mut buf));
        });

        // 等待读线程真正开始调度运行后再开始计时，避免线程创建/调度抖动挤占超时窗口。
        ready_rx.recv().expect("管道读取线程未发出就绪信号");
        let received = result_rx.recv_timeout(timeout);
        if received.is_err() {
            // 超时时先触发清理（如终止并回收子进程关闭其可能误继承的写端），解除 read 阻塞后回收线程，避免泄漏。
            on_timeout();
            let can_join = matches!(
                result_rx.recv_timeout(Duration::from_secs(2)),
                Ok(_) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected)
            );
            if can_join {
                let _ = reader_thread.join();
            }
        } else {
            let _ = reader_thread.join();
        }
        received
    }

    #[cfg(windows)]
    #[test]
    fn detached_breakaway_process_does_not_inherit_unrelated_pipe_writer() {
        const STAGE_VAR: &str = "ELVES_TEST_DETACHED_PIPE_ISOLATION_STAGE";
        const TEST_NAME: &str =
            "process::tests::detached_breakaway_process_does_not_inherit_unrelated_pipe_writer";
        const SENTINEL: &str = "isolated-detached-pipe-check-ok";

        // 必须在独占子测试进程内把 pipe_tx 设为可继承句柄，避免在并行 cargo test 进程内被其他
        // 使用 Stdio::piped 的并发测试子进程误继承而导致父侧 drop(pipe_tx) 后迟迟收不到 EOF。
        if std::env::var(STAGE_VAR).ok().as_deref() != Some("isolated_child") {
            let output = hidden_command(std::env::current_exe().unwrap())
                .args(["--exact", TEST_NAME, "--nocapture"])
                .env(STAGE_VAR, "isolated_child")
                .stdin(Stdio::null())
                .output()
                .expect("启动句柄隔离验证子测试进程失败");
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(
                output.status.success() && stdout.contains(SENTINEL),
                "脱离作业句柄隔离验证失败: status={:?}\nstdout={}\nstderr={}",
                output.status,
                stdout,
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }

        for breakaway in [true, false] {
            // 模拟外层 `cargo test | Tee-Object` 或并发 `wsl.exe` 管道：在隔离进程内将写端标记为可继承。
            let (pipe_rx, pipe_tx) = make_inheritable_pipe();

            let dir = tempfile::tempdir().expect("创建临时目录失败");
            let stderr_file = std::fs::File::create(dir.path().join("child.stderr.log"))
                .expect("创建 stderr 日志文件失败");

            let mut cmd = hidden_command("ping");
            cmd.args(["-n", "30", "127.0.0.1"]);
            let mut child = spawn_hidden_detached(
                &cmd,
                DetachedSpawnOptions {
                    stdin: IsolatedStdio::Null,
                    stdout: IsolatedStdio::Null,
                    stderr: IsolatedStdio::File(stderr_file),
                    breakaway,
                    kill_on_drop: false,
                },
            )
            .expect("启动受控脱离作业测试子进程失败");

            // 父侧立即关闭管道写端；子进程因 HANDLE_LIST 白名单隔离未继承无关管道，
            // 读端必须在 < 500ms 内立即收到 EOF（0 字节）。
            drop(pipe_tx);

            let received = read_pipe_eof_within(pipe_rx, Duration::from_millis(500), || {
                let _ = child.start_kill();
                let _ = child.wait();
            });
            // 无论断言成功与否，均确保干净终止并回收测试子进程防残留。
            let _ = child.start_kill();
            let _ = child.wait();

            let bytes = received
                .unwrap_or_else(|_| {
                    panic!(
                        "breakaway={breakaway}: 脱离作业子进程错误继承了无关可继承管道写端，父侧 drop(pipe_tx) 后 500ms 内未收到 EOF"
                    )
                })
                .expect("读取匿名管道失败");
            assert_eq!(
                bytes, 0,
                "breakaway={breakaway}: 父侧关闭写端后读端应立即收到 EOF (0 字节)"
            );
        }
        println!("{SENTINEL}");
    }

    #[cfg(windows)]
    #[test]
    fn windows_command_line_quoting_and_env_block_preserve_special_chars_and_overrides() {
        let mut cmd = hidden_command(r"C:\Program Files\Elves Test\demo.exe");
        cmd.args([
            "plain",
            "",
            "with space",
            r#"quote "inside""#,
            r"trailing\",
            r#"slash\"quote"#,
        ]);
        let wide = build_windows_command_line(&cmd).expect("应构造合法 Windows 命令行");
        let text = String::from_utf16_lossy(&wide[..wide.len() - 1]);
        assert_eq!(
            text,
            r#""C:\Program Files\Elves Test\demo.exe" plain "" "with space" "quote \"inside\"" trailing\ "slash\\\"quote""#
        );

        let dir = tempfile::tempdir().expect("创建临时目录失败");
        // 选择父进程真实已存在的非关键环境变量（Windows 下恒存在 `COMPUTERNAME`），以小写形态调用 `env_remove`，
        // 验证 Windows 大小写不敏感移除真正生效，而非对本就不存在的键产生假绿断言。
        let existing_var_name = ["COMPUTERNAME", "USERNAME", "USERDOMAIN"]
            .into_iter()
            .find(|name| std::env::var_os(name).is_some())
            .expect("Windows 测试环境应至少存在一个非关键系统环境变量");
        let remove_key_lower = existing_var_name.to_ascii_lowercase();
        let mut env_cmd = hidden_command("node");
        env_cmd
            .args([
                "-e",
                "const key = process.argv[1]; console.log(JSON.stringify({cwd:process.cwd(),keep:process.env.ELVES_TEST_DETACHED_KEEP||null,dropped:Object.prototype.hasOwnProperty.call(process.env, key)?process.env[key]:null,args:process.argv.slice(2)}));",
                existing_var_name,
                "plain",
                "with space",
                r#"quote "inside""#,
                r"trailing\",
                r#"slash\"quote"#,
            ])
            .current_dir(dir.path())
            .env("ELVES_TEST_DETACHED_KEEP", "ok-value")
            .env_remove(&remove_key_lower);
        let output = spawn_hidden_detached(
            &env_cmd,
            DetachedSpawnOptions {
                stdin: IsolatedStdio::Null,
                stdout: IsolatedStdio::Piped,
                stderr: IsolatedStdio::Piped,
                breakaway: false,
                kill_on_drop: true,
            },
        )
        .expect("启动 node 测试子进程失败")
        .wait_with_output()
        .expect("等待 node 输出失败");
        assert!(
            output.status.success(),
            "status={:?}, stderr={}",
            output.status,
            String::from_utf8_lossy(&output.stderr)
        );
        let parsed: serde_json::Value =
            serde_json::from_slice(&output.stdout).expect("解析子进程 JSON 输出失败");
        assert_eq!(parsed["keep"], "ok-value");
        assert!(
            parsed["dropped"].is_null(),
            "父进程已存在的环境变量 {existing_var_name} 经小写 env_remove({remove_key_lower}) 后不得传入子进程: {parsed:?}"
        );
        assert_eq!(
            parsed["args"],
            serde_json::json!([
                "plain",
                "with space",
                r#"quote "inside""#,
                r"trailing\",
                r#"slash\"quote"#,
            ])
        );
        let expected_dir = crate::normalized_fs_path_key(
            &std::fs::canonicalize(dir.path()).unwrap_or_else(|_| dir.path().to_path_buf()),
        );
        let actual_raw = PathBuf::from(parsed["cwd"].as_str().unwrap_or(""));
        let actual_dir = crate::normalized_fs_path_key(
            &std::fs::canonicalize(&actual_raw).unwrap_or(actual_raw),
        );
        assert_eq!(actual_dir, expected_dir, "子进程 current_dir 应精确匹配");
    }

    #[cfg(windows)]
    #[test]
    fn differential_command_vs_detached_launcher_matches_argv_env_io_and_exit_code() {
        use std::fs::OpenOptions;
        use std::io::Write;

        let dir = tempfile::tempdir().expect("创建临时目录失败");
        let work_dir = dir.path().join("中文 目录").join("子项");
        std::fs::create_dir_all(&work_dir).expect("创建中文工作目录失败");
        let existing_var_name = ["COMPUTERNAME", "USERNAME", "USERDOMAIN"]
            .into_iter()
            .find(|name| std::env::var_os(name).is_some())
            .expect("应存在非关键系统环境变量");
        let remove_key_lower = existing_var_name.to_ascii_lowercase();
        let node_script = concat!(
            "const code=Number(process.argv[1]); const key=process.argv[2]; let inp='';",
            "process.stdin.setEncoding('utf8'); process.stdin.on('data',c=>inp+=c);",
            "process.stdin.on('end',()=>{",
            "process.stderr.write('stderr:中文错误:'+code+'\\n');",
            "console.log(JSON.stringify({cwd:process.cwd(),stdin:inp,keep:process.env.ELVES_DIFF_KEEP||null,cn:process.env.ELVES_DIFF_CN||null,dropped:Object.prototype.hasOwnProperty.call(process.env,key)?process.env[key]:null,args:process.argv.slice(3)}));",
            "process.exit(code); });",
        );
        let test_args = [
            "plain",
            "",
            "with space",
            r#"quote "inside""#,
            r"trailing\",
            r#"slash\"quote"#,
            "中文参数 含空格",
        ];
        let stdin_payload = "你好 stdin \"quoted\" \\ 端到端\n第二行";

        for exit_code in [0i32, 23] {
            let std_err_path = work_dir.join(format!("中文 日志-std-{exit_code}.log"));
            let det_err_path = work_dir.join(format!("中文 日志-det-{exit_code}.log"));

            let build_cmd = || {
                let mut c = hidden_command("node");
                c.arg("-e")
                    .arg(node_script)
                    .arg(exit_code.to_string())
                    .arg(existing_var_name)
                    .args(test_args)
                    .current_dir(&work_dir)
                    .env("ELVES_DIFF_KEEP", "value-1")
                    .env("ELVES_DIFF_CN", "中文环境变量值")
                    .env_remove(&remove_key_lower);
                c
            };

            // 1) 标准库 Command 基准执行
            let std_err_file = OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(&std_err_path)
                .unwrap();
            let mut std_cmd = build_cmd();
            let mut std_child = std_cmd
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::from(std_err_file))
                .spawn()
                .expect("标准库 Command 启动失败");
            std_child
                .stdin
                .take()
                .unwrap()
                .write_all(stdin_payload.as_bytes())
                .unwrap();
            let std_out = std_child.wait_with_output().unwrap();
            let std_json: serde_json::Value = serde_json::from_slice(&std_out.stdout).unwrap();
            let std_stderr_bytes = std::fs::read(&std_err_path).unwrap();

            // 2) 新 CreateProcessW + HANDLE_LIST 启动器执行
            let det_err_file = OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(&det_err_path)
                .unwrap();
            let det_cmd = build_cmd();
            let mut det_child = spawn_hidden_detached(
                &det_cmd,
                DetachedSpawnOptions {
                    stdin: IsolatedStdio::Piped,
                    stdout: IsolatedStdio::Piped,
                    stderr: IsolatedStdio::File(det_err_file),
                    breakaway: true,
                    kill_on_drop: true,
                },
            )
            .expect("spawn_hidden_detached 启动失败");
            let mut det_stdin = det_child.stdin.take().unwrap();
            det_stdin.write_all(stdin_payload.as_bytes()).unwrap();
            drop(det_stdin);
            let det_out = det_child.wait_with_output().unwrap();
            let det_json: serde_json::Value = serde_json::from_slice(&det_out.stdout).unwrap();
            let det_stderr_bytes = std::fs::read(&det_err_path).unwrap();

            assert_eq!(
                det_out.status.code(),
                std_out.status.code(),
                "exit_code={exit_code} 退出码必须与标准库完全一致"
            );
            assert_eq!(
                det_json, std_json,
                "exit_code={exit_code} 命令行参数、中文 cwd、stdin、环境变量增删必须与标准库完全等价"
            );
            assert_eq!(
                det_stderr_bytes, std_stderr_bytes,
                "exit_code={exit_code} 中文路径 stderr 文件重定向内容必须与标准库逐字节等价"
            );
            assert_eq!(det_json["cn"], "中文环境变量值");
            assert!(det_json["dropped"].is_null());
            assert_eq!(det_json["stdin"], stdin_payload);
        }
    }

    #[cfg(windows)]
    #[test]
    fn detached_breakaway_error_access_denied_falls_back_preserving_no_window_and_handle_list() {
        use windows::Win32::Foundation::{CloseHandle, HWND};
        use windows::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW};
        use windows::Win32::System::Threading::GetCurrentProcess;

        const STAGE_VAR: &str = "ELVES_TEST_BREAKAWAY_DENIED_STAGE";
        const TEST_NAME: &str = "process::tests::detached_breakaway_error_access_denied_falls_back_preserving_no_window_and_handle_list";

        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetConsoleWindow() -> HWND;
        }

        let stage = std::env::var(STAGE_VAR).unwrap_or_default();
        if stage == "leaf" {
            assert!(
                unsafe { GetConsoleWindow() }.is_invalid(),
                "ERROR_ACCESS_DENIED 回退重试后子进程仍必须无控制台窗口"
            );
            println!("fallback-leaf-no-console-ok");
            std::process::exit(0);
        }

        if stage == "restricted_child" {
            // 默认 Job Object 不启用 JOB_OBJECT_LIMIT_BREAKAWAY_OK：
            // 将本进程纳入该受限嵌套 Job 后，CreateProcessW(..., CREATE_BREAKAWAY_FROM_JOB) 必返 OS ERROR_ACCESS_DENIED (5)。
            let job = unsafe { CreateJobObjectW(None, None) }.expect("CreateJobObjectW 失败");
            unsafe { AssignProcessToJobObject(job, GetCurrentProcess()) }
                .expect("AssignProcessToJobObject 失败");

            let (pipe_rx, pipe_tx) = make_inheritable_pipe();

            let mut sleeper_cmd = hidden_command("ping");
            sleeper_cmd.args(["-n", "30", "127.0.0.1"]);
            let mut sleeper = spawn_hidden_detached(
                &sleeper_cmd,
                DetachedSpawnOptions {
                    stdin: IsolatedStdio::Null,
                    stdout: IsolatedStdio::Null,
                    stderr: IsolatedStdio::Null,
                    breakaway: true,
                    kill_on_drop: true,
                },
            )
            .expect("受限 Job 内 breakaway 回退重试应成功启动子进程");
            assert!(
                sleeper.breakaway_fallback_error().is_some(),
                "受限 Job 内必须真实触发 ERROR_ACCESS_DENIED (5) 并记录 breakaway_fallback_error"
            );
            drop(pipe_tx);

            let received = read_pipe_eof_within(pipe_rx, Duration::from_millis(500), || {
                let _ = sleeper.start_kill();
                let _ = sleeper.wait();
            });
            let _ = sleeper.start_kill();
            let _ = sleeper.wait();
            let n = received
                .expect("ERROR_ACCESS_DENIED 回退重试仍必须执行 HANDLE_LIST，500ms 内收到 EOF")
                .expect("读取管道失败");
            assert_eq!(n, 0);

            let mut leaf_cmd = hidden_command(std::env::current_exe().unwrap());
            leaf_cmd
                .args(["--exact", TEST_NAME, "--nocapture"])
                .env(STAGE_VAR, "leaf");
            let leaf = spawn_hidden_detached(
                &leaf_cmd,
                DetachedSpawnOptions {
                    stdin: IsolatedStdio::Null,
                    stdout: IsolatedStdio::Piped,
                    stderr: IsolatedStdio::Piped,
                    breakaway: true,
                    kill_on_drop: true,
                },
            )
            .expect("受限 Job 内启动 leaf 子进程失败");
            assert!(
                leaf.breakaway_fallback_error().is_some(),
                "leaf 启动同样应走 ERROR_ACCESS_DENIED 回退分支"
            );
            let leaf_out = leaf.wait_with_output().expect("等待 leaf 输出失败");
            assert!(
                leaf_out.status.success(),
                "leaf 退出异常: status={:?}, stderr={}",
                leaf_out.status,
                String::from_utf8_lossy(&leaf_out.stderr)
            );
            assert!(
                String::from_utf8_lossy(&leaf_out.stdout).contains("fallback-leaf-no-console-ok")
            );
            unsafe {
                let _ = CloseHandle(job);
            }
            std::process::exit(0);
        }

        let output = hidden_command(std::env::current_exe().unwrap())
            .args(["--exact", TEST_NAME, "--nocapture"])
            .env(STAGE_VAR, "restricted_child")
            .stdin(Stdio::null())
            .output()
            .expect("启动受限 Job 子测试进程失败");
        assert!(
            output.status.success(),
            "受限 Job ERROR_ACCESS_DENIED 回退验证失败: status={:?}\nstdout={}\nstderr={}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
}
