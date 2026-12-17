use webview2_com::{
    AcceleratorKeyPressedEventHandler,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2AcceleratorKeyPressedEventArgs2, ICoreWebView2Controller,
    },
};
use windows::core::Interface;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetKeyState, VK_0, VK_ADD, VK_BROWSER_BACK, VK_BROWSER_FORWARD, VK_BROWSER_REFRESH, VK_C,
    VK_CONTROL, VK_F, VK_F3, VK_F5, VK_F7, VK_F12, VK_G, VK_I, VK_J, VK_LEFT, VK_LWIN, VK_MENU,
    VK_NUMPAD0, VK_OEM_MINUS, VK_OEM_PLUS, VK_P, VK_R, VK_RIGHT, VK_RWIN, VK_SHIFT, VK_SUBTRACT,
};

#[derive(Clone, Copy)]
struct Shortcut {
    key: u16,
    ctrl: bool,
    shift: bool,
    alt: bool,
    win: bool,
}

impl Shortcut {
    // 用户要求本机只允许纯 Ctrl+F5 强刷和页面查找，新增的浏览器动作默认不放行。
    fn allow_browser(self) -> bool {
        !self.alt
            && !self.win
            && match self.key {
                VK_F5 | VK_F => self.ctrl && !self.shift,
                VK_G => self.ctrl,
                VK_F3 => !self.ctrl,
                _ => false,
            }
    }

    // 不支持逐键开关的旧 Runtime 只能吞掉整个事件。只处理已知浏览器命令，
    // 避免吞掉 Esc、Ctrl+C、Ctrl+Alt+S、AltGr 输入以及其他工作区按键。
    fn consume_on_legacy_runtime(self) -> bool {
        match self.key {
            VK_F5 => !self.allow_browser(),
            VK_F7 | VK_F12 | VK_BROWSER_BACK | VK_BROWSER_FORWARD | VK_BROWSER_REFRESH => true,
            VK_LEFT | VK_RIGHT => self.alt && !self.ctrl && !self.win,
            VK_P | VK_R | VK_J | VK_0 | VK_NUMPAD0 | VK_OEM_PLUS | VK_OEM_MINUS | VK_ADD
            | VK_SUBTRACT => self.ctrl && !self.alt && !self.win,
            VK_C | VK_I => self.ctrl && self.shift && !self.alt && !self.win,
            _ => false,
        }
    }
}

pub(super) unsafe fn register(controller: &ICoreWebView2Controller) -> windows::core::Result<()> {
    unsafe {
        let mut token = 0;
        controller.add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut virtual_key = 0;
                args.VirtualKey(&mut virtual_key)?;
                let pressed = |vk: u16| GetKeyState(i32::from(vk)) < 0;
                let shortcut = Shortcut {
                    key: virtual_key as u16,
                    ctrl: pressed(VK_CONTROL),
                    shift: pressed(VK_SHIFT),
                    alt: pressed(VK_MENU),
                    win: pressed(VK_LWIN) || pressed(VK_RWIN),
                };
                // 仅关闭浏览器默认动作，不能用 Handled 吞掉页面的编辑和业务快捷键。
                // 按下、系统组合键和释放均逐次设置，首屏也不依赖下次导航才生效的全局设置。
                match args.cast::<ICoreWebView2AcceleratorKeyPressedEventArgs2>() {
                    Ok(event) => event.SetIsBrowserAcceleratorKeyEnabled(shortcut.allow_browser()),
                    Err(_) if shortcut.consume_on_legacy_runtime() => args.SetHandled(true),
                    Err(_) => Ok(()),
                }
            })),
            &mut token,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        VK_A, VK_END, VK_ESCAPE, VK_HOME, VK_NEXT, VK_PRIOR, VK_RETURN, VK_S, VK_TAB, VK_V, VK_X,
        VK_Y, VK_Z,
    };

    #[test]
    fn browser_accelerators_allow_only_force_reload_and_find() {
        let mut allowed = Vec::new();
        for key in 0..=255 {
            for modifiers in 0..16 {
                let shortcut = Shortcut {
                    key,
                    ctrl: modifiers & 1 != 0,
                    shift: modifiers & 2 != 0,
                    alt: modifiers & 4 != 0,
                    win: modifiers & 8 != 0,
                };
                if shortcut.allow_browser() {
                    assert!(!shortcut.consume_on_legacy_runtime());
                    allowed.push((key, modifiers));
                } else if key == VK_F5 {
                    assert!(shortcut.consume_on_legacy_runtime());
                }
            }
        }
        assert_eq!(
            allowed,
            [
                (VK_F, 1),
                (VK_G, 1),
                (VK_G, 3),
                (VK_F3, 0),
                (VK_F3, 2),
                (VK_F5, 1)
            ]
        );
    }

    #[test]
    fn legacy_runtime_blocks_browser_actions_but_preserves_application_keys() {
        let plain = Shortcut {
            key: 0,
            ctrl: false,
            shift: false,
            alt: false,
            win: false,
        };
        let ctrl = Shortcut {
            ctrl: true,
            ..plain
        };
        let ctrl_shift = Shortcut {
            shift: true,
            ..ctrl
        };
        for key in [
            VK_P,
            VK_R,
            VK_J,
            VK_OEM_PLUS,
            VK_OEM_MINUS,
            VK_0,
            VK_ADD,
            VK_SUBTRACT,
            VK_NUMPAD0,
        ] {
            for modifiers in [ctrl, ctrl_shift] {
                let shortcut = Shortcut { key, ..modifiers };
                assert!(!shortcut.allow_browser());
                assert!(shortcut.consume_on_legacy_runtime());
            }
        }
        for key in [VK_C, VK_I, VK_J] {
            assert!(Shortcut { key, ..ctrl_shift }.consume_on_legacy_runtime());
        }
        for key in [
            VK_F7,
            VK_F12,
            VK_BROWSER_BACK,
            VK_BROWSER_FORWARD,
            VK_BROWSER_REFRESH,
        ] {
            assert!(Shortcut { key, ..plain }.consume_on_legacy_runtime());
        }
        for key in [VK_LEFT, VK_RIGHT] {
            assert!(
                Shortcut {
                    key,
                    alt: true,
                    ..plain
                }
                .consume_on_legacy_runtime()
            );
        }
        for key in [
            VK_ESCAPE, VK_TAB, VK_RETURN, VK_HOME, VK_END, VK_PRIOR, VK_NEXT, VK_LEFT, VK_RIGHT,
            VK_C, VK_X, VK_V, VK_Z, VK_Y, VK_A,
        ] {
            assert!(!Shortcut { key, ..plain }.consume_on_legacy_runtime());
            assert!(!Shortcut { key, ..ctrl }.consume_on_legacy_runtime());
        }
        for key in [VK_Z, VK_V] {
            assert!(!Shortcut { key, ..ctrl_shift }.consume_on_legacy_runtime());
        }
        for key in [VK_S, VK_P, VK_R, VK_J] {
            assert!(
                !Shortcut {
                    key,
                    alt: true,
                    ..ctrl
                }
                .consume_on_legacy_runtime()
            );
        }
    }
}
