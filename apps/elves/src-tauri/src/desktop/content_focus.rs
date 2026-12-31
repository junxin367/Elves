use std::sync::LazyLock;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC, ICoreWebView2Controller,
};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    UI::{
        Input::KeyboardAndMouse::{GetFocus, IsWindowEnabled},
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            GetForegroundWindow, IsIconic, IsWindowVisible, PostMessageW, RegisterWindowMessageW,
            WM_NCDESTROY, WM_SETFOCUS,
        },
    },
};

static TRANSFER: LazyLock<u32> = LazyLock::new(|| unsafe {
    RegisterWindowMessageW(windows_sys::core::w!("Elves.ContentFocus"))
});

// 用户要求主窗口和独立窗口切回后可以直接输入中文。add_child 不转发父窗口焦点，
// 在 WM_SETFOCUS 内同步 MoveFocus 又会让尚未结束的 Windows 激活流程覆盖 TSF 文本焦点。
// 只投递到原窗口的消息队列，不用定时器；窗口销毁时消息与控制器一起失效。
pub(super) unsafe fn install(
    parent: HWND,
    controller: &ICoreWebView2Controller,
) -> std::io::Result<()> {
    if *TRANSFER == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let data = Box::into_raw(Box::new(controller.clone()));
    if unsafe { SetWindowSubclass(parent, Some(focus_proc), *TRANSFER as usize, data as usize) }
        == 0
    {
        let error = std::io::Error::last_os_error();
        unsafe { drop(Box::from_raw(data)) };
        return Err(error);
    }
    Ok(())
}

fn can_transfer(parent: HWND, foreground: HWND, focus: HWND) -> bool {
    !parent.is_null() && parent == foreground && parent == focus
}

unsafe extern "system" fn focus_proc(
    hwnd: HWND,
    msg: u32,
    wp: WPARAM,
    lp: LPARAM,
    id: usize,
    data: usize,
) -> LRESULT {
    let controller = data as *mut ICoreWebView2Controller;
    unsafe {
        match msg {
            WM_NCDESTROY => {
                RemoveWindowSubclass(hwnd, Some(focus_proc), id);
                drop(Box::from_raw(controller));
            }
            WM_SETFOCUS => {
                PostMessageW(hwnd, *TRANSFER, 0, 0);
            }
            _ if msg == *TRANSFER => {
                // 已切走、正在操作原生菜单或 WebView 已自行获焦时，不得重复移动焦点。
                if can_transfer(hwnd, GetForegroundWindow(), GetFocus())
                    && IsWindowVisible(hwnd) != 0
                    && IsIconic(hwnd) == 0
                    && IsWindowEnabled(hwnd) != 0
                {
                    let view = (*controller).clone();
                    if let Err(error) = view.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)
                    {
                        eprintln!("恢复会话页面键盘焦点失败：{error}");
                    }
                }
                return 0;
            }
            _ => {}
        }
        DefSubclassProc(hwnd, msg, wp, lp)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transfer_only_while_the_foreground_parent_still_has_focus() {
        let parent = 1 as HWND;
        let child = 2 as HWND;
        let other = 3 as HWND;
        assert!(can_transfer(parent, parent, parent));
        assert!(!can_transfer(parent, parent, child));
        assert!(!can_transfer(parent, other, parent));
        assert!(!can_transfer(parent, parent, std::ptr::null_mut()));
    }
}
