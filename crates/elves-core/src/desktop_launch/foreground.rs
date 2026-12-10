use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{BOOL, HWND, LPARAM, RECT, WPARAM};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, BringWindowToTop, EnumWindows, FLASHW_TRAY, FLASHWINFO,
    FlashWindowEx, GW_OWNER, GWL_EXSTYLE, GetClassNameW, GetForegroundWindow, GetWindow,
    GetWindowLongW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
    IsWindowVisible, MSG, PM_NOREMOVE, PeekMessageW, SMTO_ABORTIFHUNG, SMTO_ERRORONEXIT,
    SW_RESTORE, SendMessageTimeoutW, SetForegroundWindow, ShowWindowAsync, WM_NULL,
    WS_EX_TOOLWINDOW,
};

use super::ForegroundPolicy;

/// 浏览器/单实例默认应用在无新窗口、无标题匹配且无标题变化时，等待页面加载的观察宽限期；
/// 超过该时间后才回退激活最顶层合法主窗口，避免多窗口场景下抢先选错旧窗口。
const BROWSER_FALLBACK_DELAY: Duration = Duration::from_millis(500);
const ACTIVATE_TIMEOUT: Duration = Duration::from_secs(3);

struct Window {
    handle: isize,
    z_order: usize,
    title: String,
}

struct Enumeration<'a> {
    owners: Option<&'a HashSet<u32>>,
    filter_main_windows: bool,
    explorer_file_window_only: bool,
    windows: Vec<Window>,
}

fn is_explorer_executable(path: Option<&Path>) -> bool {
    path.and_then(Path::file_name)
        .is_some_and(|name| name.eq_ignore_ascii_case("explorer.exe"))
}

fn is_allowed_window_class(class_name: &str, explorer_file_window_only: bool) -> bool {
    // explorer.exe 同时承载桌面外壳（Progman/WorkerW）与任务栏（Shell_TrayWnd）；
    // 打开目录或定位文件时只允许真正的文件资源管理器窗口类名，避免把桌面切到前台。
    if explorer_file_window_only {
        return class_name.eq_ignore_ascii_case("CabinetWClass")
            || class_name.eq_ignore_ascii_case("ExploreWClass");
    }
    ![
        "Progman",
        "WorkerW",
        "Shell_TrayWnd",
        "Shell_SecondaryTrayWnd",
        "NotifyIconOverflowWindow",
        "TaskListThumbnailWnd",
    ]
    .iter()
    .any(|excluded| class_name.eq_ignore_ascii_case(excluded))
}

fn window_class_name(hwnd: HWND) -> String {
    let mut buffer = [0u16; 256];
    let length = unsafe { GetClassNameW(hwnd, &mut buffer) }.max(0) as usize;
    String::from_utf16_lossy(&buffer[..length])
}

fn is_eligible_main_window(hwnd: HWND, explorer_file_window_only: bool) -> bool {
    // 排除附属子弹窗（有 owner 句柄）、悬浮工具窗以及桌面/任务栏外壳窗口。
    let owner = unsafe { GetWindow(hwnd, GW_OWNER) };
    if let Ok(owner) = owner
        && !owner.is_invalid()
    {
        return false;
    }
    let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
    if ex_style & WS_EX_TOOLWINDOW.0 != 0 {
        return false;
    }
    let class_name = window_class_name(hwnd);
    if !is_allowed_window_class(&class_name, explorer_file_window_only) {
        return false;
    }
    if !unsafe { IsIconic(hwnd) }.as_bool() {
        let mut rect = RECT::default();
        if unsafe { GetWindowRect(hwnd, &mut rect) }.is_err() {
            return false;
        }
        if rect.right <= rect.left || rect.bottom <= rect.top {
            return false;
        }
    }
    true
}

unsafe extern "system" fn collect(hwnd: HWND, state: LPARAM) -> BOOL {
    if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
        return true.into();
    }
    let state = unsafe { &mut *(state.0 as *mut Enumeration<'_>) };
    let mut process_id = 0;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut process_id)) };
    if state
        .owners
        .is_some_and(|owners| !owners.contains(&process_id))
    {
        return true.into();
    }
    if state.filter_main_windows && !is_eligible_main_window(hwnd, state.explorer_file_window_only)
    {
        return true.into();
    }
    let mut title = [0u16; 1024];
    // 快照只记句柄；仅所选外部应用需要读取标题，绝不采集 Codex App 或其他无关软件的窗口内容。
    let length = if state.owners.is_some() {
        unsafe { GetWindowTextW(hwnd, &mut title) }.max(0) as usize
    } else {
        0
    };
    let z_order = state.windows.len();
    state.windows.push(Window {
        handle: hwnd.0 as isize,
        z_order,
        title: String::from_utf16_lossy(&title[..length]).to_lowercase(),
    });
    true.into()
}

fn windows(
    owners: Option<&HashSet<u32>>,
    filter_main_windows: bool,
    explorer_file_window_only: bool,
) -> Vec<Window> {
    let mut state = Enumeration {
        owners,
        filter_main_windows,
        explorer_file_window_only,
        windows: Vec::new(),
    };
    let _ = unsafe {
        EnumWindows(
            Some(collect),
            LPARAM((&mut state as *mut Enumeration<'_>) as isize),
        )
    };
    state.windows
}

fn collect_owner_pids(
    processes: &[crate::windows_integration::WindowsProcessInfo],
    expected_lower: Option<&str>,
    additional_owner_exe_names: &[String],
    tracked_descendants: &mut HashSet<u32>,
) -> HashSet<u32> {
    if !tracked_descendants.is_empty() {
        loop {
            let mut added = false;
            for process in processes {
                if tracked_descendants.contains(&process.parent_process_id)
                    && tracked_descendants.insert(process.process_id)
                {
                    added = true;
                }
            }
            if !added {
                break;
            }
        }
    }
    let mut owners: HashSet<u32> = tracked_descendants.iter().copied().collect();
    for process in processes {
        let matches_expected = expected_lower.is_some_and(|expected| {
            process
                .executable_path
                .as_ref()
                .is_some_and(|path| path.to_string_lossy().to_lowercase() == expected)
        });
        let matches_additional = additional_owner_exe_names
            .iter()
            .any(|name| process.exe_file.eq_ignore_ascii_case(name));
        if matches_expected || matches_additional {
            owners.insert(process.process_id);
        }
    }
    owners
}

fn process_ids_for_owners(
    expected_lower: Option<&str>,
    additional_owner_exe_names: &[String],
    tracked_descendants: &mut HashSet<u32>,
) -> HashSet<u32> {
    let processes = crate::windows_integration::enumerate_processes();
    collect_owner_pids(
        &processes,
        expected_lower,
        additional_owner_exe_names,
        tracked_descendants,
    )
}

/// 当调用方进程本身持有前台权限（如桌面 GUI 主进程触发外链）时，预先放行目标程序已有进程切换前台。
pub(super) fn allow_existing_owners(
    executable: Option<&Path>,
    additional_owner_exe_names: &[String],
) {
    let expected_lower = executable.map(|path| path.to_string_lossy().to_lowercase());
    if expected_lower.is_none() && additional_owner_exe_names.is_empty() {
        return;
    }
    let mut empty = HashSet::new();
    for pid in process_ids_for_owners(
        expected_lower.as_deref(),
        additional_owner_exe_names,
        &mut empty,
    ) {
        let _ = unsafe { AllowSetForegroundWindow(pid) };
    }
}

pub(super) struct Snapshot {
    handles: HashSet<isize>,
    foreground: isize,
    /// 仅在浏览器/单实例回退策略下，针对目标 exe 进程采集启动前的窗口标题，用于识别接收新标签页的旧窗口。
    initial_titles: HashMap<isize, String>,
}

impl Snapshot {
    pub(super) fn capture(
        expected_executable: Option<&Path>,
        additional_owner_exe_names: &[String],
        capture_titles: bool,
    ) -> Self {
        let handles = windows(None, false, false)
            .into_iter()
            .map(|window| window.handle)
            .collect();
        let initial_titles = if capture_titles {
            let expected_lower =
                expected_executable.map(|exe| exe.to_string_lossy().to_lowercase());
            if expected_lower.is_some() || !additional_owner_exe_names.is_empty() {
                let mut empty = HashSet::new();
                let owners = process_ids_for_owners(
                    expected_lower.as_deref(),
                    additional_owner_exe_names,
                    &mut empty,
                );
                if owners.is_empty() {
                    HashMap::new()
                } else {
                    windows(
                        Some(&owners),
                        true,
                        is_explorer_executable(expected_executable),
                    )
                    .into_iter()
                    .map(|window| (window.handle, window.title))
                    .collect()
                }
            } else {
                HashMap::new()
            }
        } else {
            HashMap::new()
        };
        Self {
            handles,
            foreground: unsafe { GetForegroundWindow() }.0 as isize,
            initial_titles,
        }
    }
}

struct InputLink(u32, u32);

impl InputLink {
    fn foreground() -> Option<Self> {
        let foreground = unsafe { GetForegroundWindow() };
        let current = unsafe { GetCurrentThreadId() };
        let owner = unsafe { GetWindowThreadProcessId(foreground, None) };
        if foreground.is_invalid() || owner == 0 || owner == current {
            return None;
        }
        // 不关联无响应的前台线程；只探测 Windows 的空消息，不能读取或调用任何应用内部对象。
        if unsafe {
            SendMessageTimeoutW(
                foreground,
                WM_NULL,
                WPARAM(0),
                LPARAM(0),
                SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT,
                100,
                None,
            )
        }
        .0 == 0
        {
            return None;
        }
        let mut message = MSG::default();
        let _ = unsafe { PeekMessageW(&mut message, None, 0, 0, PM_NOREMOVE) };
        unsafe { AttachThreadInput(current, owner, true) }
            .as_bool()
            .then_some(Self(current, owner))
    }
}

impl Drop for InputLink {
    fn drop(&mut self) {
        let _ = unsafe { AttachThreadInput(self.0, self.1, false) };
    }
}

fn raise(handle: isize) -> bool {
    let hwnd = HWND(handle as *mut _);
    unsafe {
        if GetForegroundWindow() == hwnd {
            return true;
        }
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindowAsync(hwnd, SW_RESTORE);
            // 给最小化窗口短暂时间脱离 iconic 状态，再执行前置，减少首轮 SetForegroundWindow 被忽略的概率。
            std::thread::sleep(Duration::from_millis(30));
        }
        let _ = BringWindowToTop(hwnd);
        let _ = SetForegroundWindow(hwnd);
    }
    if unsafe { GetForegroundWindow() } != hwnd {
        // 用户要求后台打开后将窗口显示前台；普通激活未生效时短暂关联可响应的前台输入队列，并立即解除。
        // 不模拟 Alt/鼠标输入，不修改系统前台锁定策略，不依赖 Codex App 或管理器的执行通道。
        let _link = InputLink::foreground();
        let _ = unsafe { BringWindowToTop(hwnd) };
        let _ = unsafe { SetForegroundWindow(hwnd) };
    }
    // 恢复最小化窗口是异步请求；只按实际前台窗口确认，不能将 API 调用成功当成已显示。
    for _ in 0..4 {
        if unsafe { GetForegroundWindow() } == hwnd {
            return true;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    false
}

fn candidate_rank(
    policy: ForegroundPolicy,
    fresh: bool,
    matching: bool,
    title_changed: bool,
    allow_fallback: bool,
) -> Option<u8> {
    match policy {
        // PowerShell/WSL 经 wt.exe 明确使用专属标题的新窗口，不能把同目录的旧终端误报为当前对话。
        ForegroundPolicy::StrictNewTitled => (fresh && matching).then_some(6),
        // 未经 wt.exe 启动的新建终端无法保证标题含目录名，只允许激活本次新出现窗口，绝不拉起同目录旧终端。
        ForegroundPolicy::FreshOnly => fresh.then_some(if matching { 6 } else { 4 }),
        // 编辑器和文件夹允许复用对应目录/文件窗口，但多个窗口共用 PID 时不能误切到别的目录窗口。
        ForegroundPolicy::FreshOrTitleMatch => {
            (fresh || matching).then_some(matching as u8 * 4 + fresh as u8 * 2)
        }
        // 浏览器及单实例默认应用在复用旧窗口打开网页时，页面 <title> 往往不含文件名：
        // 优先命中新窗口、标题匹配或启动后标题发生变化的旧窗口（接住新标签页的精确窗口）；
        // 观察宽限期后仍无变化时，按 Z-order 回退激活最顶层合法主窗口。
        ForegroundPolicy::BrowserOrSingleInstanceFallback => {
            if fresh && matching {
                Some(8)
            } else if matching && title_changed {
                Some(7)
            } else if matching {
                Some(6)
            } else if fresh {
                Some(5)
            } else if title_changed {
                Some(4)
            } else if allow_fallback {
                Some(1)
            } else {
                None
            }
        }
    }
}

fn user_switched_away(
    before_foreground: isize,
    current_foreground: isize,
    current_owner_pid: u32,
    owners: &HashSet<u32>,
) -> bool {
    // 窗口切换或关闭瞬间 GetForegroundWindow 可能短暂返回 NULL（0）；瞬态无焦点不视为用户切走。
    current_foreground != 0
        && current_owner_pid != 0
        && current_foreground != before_foreground
        && !owners.contains(&current_owner_pid)
}

pub(super) fn activate_while(
    before: &Snapshot,
    expected_executable: Option<&Path>,
    additional_owner_exe_names: &[String],
    child: Option<u32>,
    title_hint: &str,
    policy: ForegroundPolicy,
    keep_waiting: impl Fn() -> bool,
) -> bool {
    activate_while_timeout(
        before,
        expected_executable,
        additional_owner_exe_names,
        child,
        title_hint,
        policy,
        ACTIVATE_TIMEOUT,
        keep_waiting,
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn activate_while_timeout(
    before: &Snapshot,
    expected_executable: Option<&Path>,
    additional_owner_exe_names: &[String],
    child: Option<u32>,
    title_hint: &str,
    policy: ForegroundPolicy,
    timeout: Duration,
    keep_waiting: impl Fn() -> bool,
) -> bool {
    let expected = expected_executable.map(|path| path.to_string_lossy().to_lowercase());
    if expected.is_none() && additional_owner_exe_names.is_empty() && child.is_none() {
        return false;
    }
    let explorer_file_window_only = is_explorer_executable(expected_executable);
    let mut tracked_descendants = HashSet::new();
    if let Some(pid) = child {
        tracked_descendants.insert(pid);
    }
    let started = Instant::now();
    let deadline = started + timeout;
    let mut last = None;
    loop {
        if !keep_waiting() {
            return false;
        }
        // 用户要求激活新窗口和被单实例应用复用的旧窗口；仅匹配所选程序的安装路径、显式声明宿主及本次派生后代进程。
        // 不访问 Codex App 的连接、页面或内部对象，也不靠标题全局抢占其他软件的窗口。
        let owners = process_ids_for_owners(
            expected.as_deref(),
            additional_owner_exe_names,
            &mut tracked_descendants,
        );
        let foreground = unsafe { GetForegroundWindow() };
        let mut foreground_owner = 0;
        unsafe { GetWindowThreadProcessId(foreground, Some(&mut foreground_owner)) };
        // 打开期间用户主动切到其他软件时尊重新操作，不在重试中持续抢回焦点；忽略系统瞬态 NULL 前台窗口。
        if user_switched_away(
            before.foreground,
            foreground.0 as isize,
            foreground_owner,
            &owners,
        ) {
            return false;
        }
        let allow_fallback = started.elapsed() >= BROWSER_FALLBACK_DELAY;
        let mut candidates: Vec<_> = windows(Some(&owners), true, explorer_file_window_only)
            .into_iter()
            .filter_map(|window| {
                let fresh = !before.handles.contains(&window.handle);
                let matching = !title_hint.is_empty() && window.title.contains(title_hint);
                let title_changed = before
                    .initial_titles
                    .get(&window.handle)
                    .is_some_and(|previous| previous != &window.title);
                candidate_rank(policy, fresh, matching, title_changed, allow_fallback)
                    .map(|rank| (rank, window))
            })
            .collect();
        candidates.sort_by_key(|(score, window)| (std::cmp::Reverse(*score), window.z_order));
        if let Some((_, window)) = candidates.first() {
            last = Some(window.handle);
            if raise(window.handle) {
                return true;
            }
        }
        if Instant::now() >= deadline || !keep_waiting() {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    // Windows 的前台限制仍可能拒绝请求；仅提示对应窗口并如实回执，不模拟按键或修改全局焦点策略。
    if keep_waiting()
        && let Some(handle) = last
    {
        let info = FLASHWINFO {
            cbSize: std::mem::size_of::<FLASHWINFO>() as u32,
            hwnd: HWND(handle as *mut _),
            dwFlags: FLASHW_TRAY,
            uCount: 2,
            ..Default::default()
        };
        let _ = unsafe { FlashWindowEx(&info) };
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_terminals_cannot_be_replaced_by_existing_windows_in_the_same_directory() {
        assert_eq!(
            candidate_rank(ForegroundPolicy::StrictNewTitled, false, true, true, true),
            None
        );
        assert_eq!(
            candidate_rank(ForegroundPolicy::StrictNewTitled, true, true, false, false),
            Some(6)
        );
        assert_eq!(
            candidate_rank(ForegroundPolicy::StrictNewTitled, true, false, false, true),
            None
        );
        assert_eq!(
            candidate_rank(ForegroundPolicy::FreshOnly, false, true, true, true),
            None
        );
        assert_eq!(
            candidate_rank(ForegroundPolicy::FreshOnly, true, false, false, false),
            Some(4)
        );
        assert_eq!(
            candidate_rank(ForegroundPolicy::FreshOnly, true, true, false, false),
            Some(6)
        );
    }

    #[test]
    fn transient_null_foreground_window_does_not_abort_activation() {
        let owners = HashSet::from([200u32]);
        // GetForegroundWindow 返回 NULL(0) 时不视为用户切走。
        assert!(!user_switched_away(100, 0, 0, &owners));
        // 仍停留在启动前窗口或已切到目标应用时继续/确认激活。
        assert!(!user_switched_away(100, 100, 50, &owners));
        assert!(!user_switched_away(100, 300, 200, &owners));
        // 明确切到其他有效非目标窗口时尊重用户操作中止等待。
        assert!(user_switched_away(100, 400, 999, &owners));
    }

    #[test]
    fn editors_prefer_fresh_and_title_matching_without_blind_fallback() {
        assert_eq!(
            candidate_rank(
                ForegroundPolicy::FreshOrTitleMatch,
                true,
                true,
                false,
                false
            ),
            Some(6)
        );
        assert_eq!(
            candidate_rank(
                ForegroundPolicy::FreshOrTitleMatch,
                false,
                true,
                false,
                false
            ),
            Some(4)
        );
        assert_eq!(
            candidate_rank(
                ForegroundPolicy::FreshOrTitleMatch,
                true,
                false,
                false,
                false
            ),
            Some(2)
        );
        assert_eq!(
            candidate_rank(
                ForegroundPolicy::FreshOrTitleMatch,
                false,
                false,
                true,
                true
            ),
            None
        );
    }

    #[test]
    fn browser_policy_tracks_title_change_and_defers_top_window_fallback() {
        // 复用旧浏览器窗口且页面自定义标题不含文件名时，标题变化信号应立即高优命中。
        assert_eq!(
            candidate_rank(
                ForegroundPolicy::BrowserOrSingleInstanceFallback,
                false,
                false,
                true,
                false
            ),
            Some(4)
        );
        // 观察宽限期内，对既非新窗口、标题未变也未命中文件名的旧窗口不提前盲选。
        assert_eq!(
            candidate_rank(
                ForegroundPolicy::BrowserOrSingleInstanceFallback,
                false,
                false,
                false,
                false
            ),
            None
        );
        // 超过观察宽限期后，允许回退到 Z-order 最靠前的同程序合法主窗口。
        assert_eq!(
            candidate_rank(
                ForegroundPolicy::BrowserOrSingleInstanceFallback,
                false,
                false,
                false,
                true
            ),
            Some(1)
        );
        // 优先级顺序：新窗口+命中 > 命中+标题变化 > 命中 > 新窗口 > 标题变化 > 延迟回退。
        let scores = [
            candidate_rank(
                ForegroundPolicy::BrowserOrSingleInstanceFallback,
                true,
                true,
                false,
                true,
            ),
            candidate_rank(
                ForegroundPolicy::BrowserOrSingleInstanceFallback,
                false,
                true,
                true,
                true,
            ),
            candidate_rank(
                ForegroundPolicy::BrowserOrSingleInstanceFallback,
                false,
                true,
                false,
                true,
            ),
            candidate_rank(
                ForegroundPolicy::BrowserOrSingleInstanceFallback,
                true,
                false,
                false,
                true,
            ),
            candidate_rank(
                ForegroundPolicy::BrowserOrSingleInstanceFallback,
                false,
                false,
                true,
                true,
            ),
            candidate_rank(
                ForegroundPolicy::BrowserOrSingleInstanceFallback,
                false,
                false,
                false,
                true,
            ),
        ];
        assert!(
            scores.windows(2).all(|pair| pair[0] > pair[1]),
            "{scores:?}"
        );
    }

    #[test]
    fn explorer_window_class_filter_excludes_desktop_and_taskbar_shells() {
        assert!(is_allowed_window_class("CabinetWClass", true));
        assert!(is_allowed_window_class("ExploreWClass", true));
        assert!(!is_allowed_window_class("Progman", true));
        assert!(!is_allowed_window_class("WorkerW", true));
        assert!(!is_allowed_window_class("Shell_TrayWnd", true));

        assert!(is_allowed_window_class("Chrome_WidgetWin_1", false));
        assert!(!is_allowed_window_class("Progman", false));
        assert!(!is_allowed_window_class("Shell_TrayWnd", false));
    }

    #[test]
    fn owner_collection_tracks_launcher_descendants_and_declared_hosts() {
        use crate::windows_integration::WindowsProcessInfo;
        use std::path::PathBuf;

        let processes = vec![
            WindowsProcessInfo {
                process_id: 100,
                parent_process_id: 1,
                exe_file: "git-bash.exe".into(),
                executable_path: Some(PathBuf::from(r"C:\Program Files\Git\git-bash.exe")),
                thread_count: 1,
            },
            WindowsProcessInfo {
                process_id: 200,
                parent_process_id: 100,
                exe_file: "mintty.exe".into(),
                executable_path: Some(PathBuf::from(r"C:\Program Files\Git\usr\bin\mintty.exe")),
                thread_count: 1,
            },
            WindowsProcessInfo {
                process_id: 300,
                parent_process_id: 1,
                exe_file: "ConEmu64.exe".into(),
                executable_path: Some(PathBuf::from(r"C:\Tools\Cmder\vendor\conemu\ConEmu64.exe")),
                thread_count: 1,
            },
            WindowsProcessInfo {
                process_id: 999,
                parent_process_id: 1,
                exe_file: "Codex.exe".into(),
                executable_path: Some(PathBuf::from(r"C:\Apps\Codex.exe")),
                thread_count: 1,
            },
        ];
        let mut descendants = HashSet::from([100u32]);
        let owners = collect_owner_pids(
            &processes,
            Some(r"c:\program files\git\git-bash.exe"),
            &["ConEmu64.exe".into()],
            &mut descendants,
        );
        assert!(owners.contains(&100));
        assert!(owners.contains(&200));
        assert!(owners.contains(&300));
        assert!(!owners.contains(&999));
        assert!(descendants.contains(&200));
    }
}
