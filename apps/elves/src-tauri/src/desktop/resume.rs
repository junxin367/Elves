use super::*;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    PBT_APMRESUMEAUTOMATIC, PBT_APMRESUMESUSPEND, WM_POWERBROADCAST,
};

pub(super) fn is_resume(message: u32, event: usize) -> bool {
    message == WM_POWERBROADCAST
        && (event == PBT_APMRESUMEAUTOMATIC as usize || event == PBT_APMRESUMESUSPEND as usize)
}

pub(super) fn notify(app: &tauri::AppHandle) {
    // 主窗口只转发唤醒事实，不能在 Win32 消息回调里等待 WebView、探活或导航。
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<ClientState>();
        if state.lifecycle.is_exiting() {
            return;
        }
        let mut labels = vec![WINDOW_LABEL.to_owned()];
        {
            let windows = state.session_windows.lock().unwrap();
            for (label, window) in windows.iter() {
                if window.kind == IndependentWindowKind::Session {
                    labels.push(label.clone());
                }
            }
        }
        for label in labels {
            let Some(view) = app.get_webview(&content_label(&label)) else {
                continue;
            };
            if !state.lifecycle.is_exiting()
                && trusted_service_page(&view, &state).is_ok_and(|url| {
                    url.scheme() == "http"
                        && url.host_str() == Some("127.0.0.1")
                        && url.path() == "/"
                })
            {
                let _ = view.eval("window.dispatchEvent(new Event('elves:system-resume'));");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_power_resume_notifications() {
        assert!(is_resume(
            WM_POWERBROADCAST,
            PBT_APMRESUMEAUTOMATIC as usize
        ));
        assert!(is_resume(WM_POWERBROADCAST, PBT_APMRESUMESUSPEND as usize));
        assert!(!is_resume(WM_POWERBROADCAST, 4));
        assert!(!is_resume(0, PBT_APMRESUMEAUTOMATIC as usize));
    }
}
