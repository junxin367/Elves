//! Windows 原生应用顶栏；不创建 WebView，不向远程页面开放窗口操作。
use std::mem::size_of;
use std::ptr::{null, null_mut};
use std::sync::OnceLock;

use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::*;
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
use windows_sys::Win32::UI::Controls::{
    DRAWITEMSTRUCT, ODS_FOCUS, ODS_NOFOCUSRECT, ODS_SELECTED, ODT_BUTTON, WM_MOUSELEAVE,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    ReleaseCapture, TME_LEAVE, TRACKMOUSEEVENT, TrackMouseEvent,
};
use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

use crate::appearance::{AppBarAppearance, ThemeSnapshot, TitlebarTheme};

// 用户要求此处作为放置程序标题及后续程序菜单的原生应用顶栏，固定 36 个逻辑像素。
// desktop.rs 的网页起点共用此高度；文件、帮助菜单放在同一行，不增设第二条菜单栏。
pub const HEIGHT: f64 = 36.0;
const BAR_ID: i32 = 0x4345;
const MINIMIZE: i32 = 0x4346;
const MAXIMIZE: i32 = 0x4347;
const CLOSE: i32 = 0x4348;
pub const FILE_MENU: i32 = 0x4349;
pub const HELP_MENU: i32 = 0x434a;
const BUTTONS: [i32; 5] = [MINIMIZE, MAXIMIZE, CLOSE, FILE_MENU, HELP_MENU];
const CLASS: windows_sys::core::PCWSTR = windows_sys::core::w!("ElvesAppBar");

/// 顶栏右侧拖动空白区的语义状态色调（与用户确认的方案 2「无底框圆点 + 文字」一致）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BarStatusTone {
    Warning,
    Error,
    Success,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BarStatus {
    pub tone: BarStatusTone,
    pub text: String,
}

struct Bar {
    window: tauri::Window,
    parent: HWND,
    title: Vec<u16>,
    status: Option<(BarStatusTone, Vec<u16>)>,
    appearance: AppBarAppearance,
    font: HFONT,
    scale: f64,
    hover: i32,
    open_menu: i32,
    active: bool,
    buttons: [HWND; 5],
}

impl Drop for Bar {
    fn drop(&mut self) {
        unsafe {
            if !self.font.is_null() {
                DeleteObject(self.font);
            }
        }
    }
}

fn native_error(message: &str) -> tauri::Error {
    tauri::Error::Anyhow(anyhow::anyhow!(
        "{message}：{}",
        std::io::Error::last_os_error()
    ))
}

fn px(logical: f64, scale: f64) -> i32 {
    (logical * scale).round().max(1.0) as i32
}

fn color(rgb: [u8; 3]) -> u32 {
    u32::from(rgb[0]) | u32::from(rgb[1]) << 8 | u32::from(rgb[2]) << 16
}

fn blend(background: [u8; 3], foreground: [u8; 3], amount: f64) -> [u8; 3] {
    std::array::from_fn(|i| {
        (f64::from(background[i]) * (1.0 - amount) + f64::from(foreground[i]) * amount).round()
            as u8
    })
}

unsafe fn state(hwnd: HWND) -> *mut Bar {
    unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut Bar }
}

unsafe fn redraw(hwnd: HWND) {
    unsafe {
        RedrawWindow(hwnd, null(), null_mut(), RDW_INVALIDATE | RDW_ALLCHILDREN);
    }
}

// 用户反馈打开独立窗口后整个客户端无响应：顶栏及按钮必须由父窗口所属的界面线程创建和调整。
// 在 tokio 等其他线程创建会让子窗口归属不处理消息的线程，主线程调整尺寸时跨线程 SendMessage 永久阻塞。
// 调用线程不对时直接报错，不能退回跨线程创建；与 desktop::client_open_session_window 的主线程调度同步核对。
fn ensure_ui_thread(parent: HWND) -> tauri::Result<()> {
    let owner = unsafe { GetWindowThreadProcessId(parent, null_mut()) };
    if owner == 0 || owner != unsafe { GetCurrentThreadId() } {
        return Err(tauri::Error::Anyhow(anyhow::anyhow!(
            "原生应用顶栏只能在窗口所属的界面线程中创建或调整"
        )));
    }
    Ok(())
}

pub fn install(window: &tauri::Window, title: &str, close_to_tray: bool) -> tauri::Result<()> {
    static REGISTERED: OnceLock<bool> = OnceLock::new();
    let registered = REGISTERED.get_or_init(|| unsafe {
        let class = WNDCLASSW {
            style: CS_DBLCLKS,
            lpfnWndProc: Some(bar_proc),
            hInstance: GetModuleHandleW(null()),
            hCursor: LoadCursorW(null_mut(), IDC_ARROW),
            lpszClassName: CLASS,
            ..Default::default()
        };
        RegisterClassW(&class) != 0
    });
    if !registered {
        return Err(native_error("无法注册原生应用顶栏"));
    }
    let parent = window.hwnd()?.0 as HWND;
    ensure_ui_thread(parent)?;
    let scale = window.scale_factor()?;
    let dark = window
        .theme()
        .is_ok_and(|theme| theme == tauri::Theme::Dark);
    unsafe {
        let hwnd = CreateWindowExW(
            0,
            CLASS,
            null(),
            WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS | WS_CLIPCHILDREN,
            0,
            0,
            1,
            px(HEIGHT, scale),
            parent,
            BAR_ID as usize as HMENU,
            GetModuleHandleW(null()),
            null(),
        );
        if hwnd.is_null() {
            return Err(native_error("无法创建原生应用顶栏"));
        }
        let data = Box::into_raw(Box::new(Bar {
            window: window.clone(),
            parent,
            title: title.encode_utf16().collect(),
            status: None,
            appearance: AppBarAppearance::new(dark),
            font: null_mut(),
            scale,
            hover: 0,
            open_menu: 0,
            active: true,
            buttons: [null_mut(); 5],
        }));
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, data as isize);
        for (index, name) in [
            windows_sys::core::w!("最小化"),
            windows_sys::core::w!("最大化"),
            if close_to_tray {
                windows_sys::core::w!("关闭到托盘")
            } else {
                windows_sys::core::w!("关闭")
            },
            windows_sys::core::w!("文件"),
            windows_sys::core::w!("帮助"),
        ]
        .into_iter()
        .enumerate()
        {
            // 使用真正的 Windows 按钮，保留键盘按下、焦点及无障碍名称；仅绘制主题外观。
            let button = CreateWindowExW(
                0,
                windows_sys::core::w!("BUTTON"),
                name,
                WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW as u32,
                0,
                0,
                1,
                1,
                hwnd,
                BUTTONS[index] as usize as HMENU,
                GetModuleHandleW(null()),
                null(),
            );
            if button.is_null()
                || SetWindowSubclass(button, Some(button_proc), 1, hwnd as usize) == 0
            {
                let error = native_error("无法创建原生窗口按钮");
                DestroyWindow(hwnd);
                return Err(error);
            }
            (*data).buttons[index] = button;
        }
    }
    Ok(())
}

unsafe fn gdi_font_face_available(face_name: &str) -> bool {
    let wide: Vec<u16> = face_name.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let hdc = GetDC(null_mut());
        if hdc.is_null() {
            return false;
        }
        let font = CreateFontW(
            -13,
            0,
            0,
            0,
            FW_NORMAL as i32,
            0,
            0,
            0,
            DEFAULT_CHARSET as u32,
            0,
            0,
            CLEARTYPE_QUALITY as u32,
            0,
            wide.as_ptr(),
        );
        let mut matched = false;
        if !font.is_null() {
            let old = SelectObject(hdc, font);
            let mut actual = [0u16; LF_FACESIZE as usize];
            let actual_len = GetTextFaceW(hdc, actual.len() as i32, actual.as_mut_ptr()) as usize;
            SelectObject(hdc, old);
            DeleteObject(font);
            if actual_len > 0 {
                let slice = &actual[..actual_len.min(actual.len())];
                let trimmed = slice
                    .iter()
                    .position(|&c| c == 0)
                    .map_or(slice, |pos| &slice[..pos]);
                matched = String::from_utf16_lossy(trimmed).eq_ignore_ascii_case(face_name);
            }
        }
        ReleaseDC(null_mut(), hdc);
        matched
    }
}

/// 顶栏与自绘菜单共用的 Win32 GDI 中英文 UI 字体解析：
/// 用户反馈实际自绘菜单中文明显偏大且与 HTML 效果稿比例不符——原因在于 Win32 GDI 使用纯英文字体
/// `Segoe UI` 绘制中文时会触发注册表 `FontLink (MSYH.TTC, Microsoft YaHei UI, 128, 96)` 缩放，
/// 在 96 DPI 下把 `-13` 汉字放大为等价 `16px` 微软雅黑（`-11` 放大为 `13px`），且在 125%/150% DPI 下同样失真。
/// 此处优先选用原生内置简中与 Segoe 风格拉丁字形的 `Microsoft YaHei UI`（字号严格线性递增、与浏览器 DirectWrite 13px/11px 一致），
/// 缺失时依次回退系统 `SPI_GETNONCLIENTMETRICS.lfMenuFont` 与 `Segoe UI`；须与 `app_menu.rs` 同步核对。
pub(crate) fn ui_font_face() -> windows_sys::core::PCWSTR {
    static FACE: OnceLock<Vec<u16>> = OnceLock::new();
    FACE.get_or_init(|| unsafe {
        if gdi_font_face_available("Microsoft YaHei UI") {
            return "Microsoft YaHei UI\0".encode_utf16().collect();
        }
        let mut ncm = NONCLIENTMETRICSW {
            cbSize: size_of::<NONCLIENTMETRICSW>() as u32,
            ..Default::default()
        };
        if SystemParametersInfoW(
            SPI_GETNONCLIENTMETRICS,
            ncm.cbSize,
            std::ptr::from_mut(&mut ncm).cast(),
            0,
        ) != 0
        {
            let len = ncm
                .lfMenuFont
                .lfFaceName
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(ncm.lfMenuFont.lfFaceName.len());
            if len > 0 {
                let mut wide = Vec::with_capacity(len + 1);
                wide.extend_from_slice(&ncm.lfMenuFont.lfFaceName[..len]);
                wide.push(0);
                return wide;
            }
        }
        "Segoe UI\0".encode_utf16().collect()
    })
    .as_ptr()
}

pub fn resize(window: &tauri::Window, width: u32, height: u32, scale: f64) -> tauri::Result<()> {
    let parent = window.hwnd()?.0 as HWND;
    ensure_ui_thread(parent)?;
    unsafe {
        let hwnd = GetDlgItem(parent, BAR_ID);
        let data = state(hwnd);
        if data.is_null() {
            return Err(native_error("原生应用顶栏尚未就绪"));
        }
        if (*data).font.is_null() || (*data).scale != scale {
            let font = CreateFontW(
                -px(12.0, scale),
                0,
                0,
                0,
                FW_NORMAL as i32,
                0,
                0,
                0,
                DEFAULT_CHARSET as u32,
                0,
                0,
                CLEARTYPE_QUALITY as u32,
                0,
                ui_font_face(),
            );
            if font.is_null() {
                return Err(native_error("无法创建应用顶栏字体"));
            }
            let previous = std::mem::replace(&mut (*data).font, font);
            (*data).scale = scale;
            if !previous.is_null() {
                DeleteObject(previous);
            }
        }
        if MoveWindow(hwnd, 0, 0, width as i32, height as i32, 0) == 0 {
            return Err(native_error("无法调整应用顶栏尺寸"));
        }
        let buttons = (*data).buttons;
        let button_width = px(46.0, scale);
        // 沿用原窗口按钮 46px 宽度及底部 1px 分隔线，三枚按钮固定在右侧。
        for (index, button) in buttons[..3].iter().copied().enumerate() {
            MoveWindow(
                button,
                (width as i32 - button_width * (3 - index as i32)).max(0),
                0,
                button_width,
                (height as i32 - px(1.0, scale)).max(0),
                0,
            );
        }
        // 用户要求文件、帮助位于原生标题栏，保留右侧三枚窗口按钮及剩余区域拖动。
        for (index, button) in buttons[3..].iter().copied().enumerate() {
            MoveWindow(
                button,
                px(88.0 + index as f64 * 48.0, scale),
                px(3.0, scale),
                px(48.0, scale),
                (height as i32 - px(7.0, scale)).max(1),
                0,
            );
        }
        SetWindowTextW(
            buttons[1],
            if IsZoomed(parent) != 0 {
                windows_sys::core::w!("还原")
            } else {
                windows_sys::core::w!("最大化")
            },
        );
        redraw(hwnd);
    }
    Ok(())
}

pub fn update_theme(window: &tauri::Window, snapshot: ThemeSnapshot) -> tauri::Result<()> {
    let target = window.clone();
    // 颜色沿用页面实际渐变帧；只切到原生 UI 线程重绘，禁止另设 300ms 动画造成二次延迟。
    window.run_on_main_thread(move || unsafe {
        let Ok(parent) = target.hwnd() else { return };
        let hwnd = GetDlgItem(parent.0 as HWND, BAR_ID);
        let data = state(hwnd);
        if !data.is_null() && (*data).appearance.apply(snapshot) {
            redraw(hwnd);
        }
    })
}

pub fn set_active(window: &tauri::Window, active: bool) {
    if let Ok(parent) = window.hwnd() {
        unsafe {
            let hwnd = GetDlgItem(parent.0 as HWND, BAR_ID);
            let data = state(hwnd);
            if !data.is_null() {
                (*data).active = active;
                redraw(hwnd);
            }
        }
    }
}

/// 读取顶栏当前实际渲染的 `TitlebarTheme`（包含浅色、深色及自定义配色），供自绘应用菜单零延迟同步。
pub fn current_theme(window: &tauri::Window) -> Option<TitlebarTheme> {
    let parent = window.hwnd().ok()?.0 as HWND;
    unsafe {
        let hwnd = GetDlgItem(parent, BAR_ID);
        let data = state(hwnd);
        if data.is_null() {
            None
        } else {
            Some((*data).appearance.theme.clone())
        }
    }
}

/// 在自绘「文件 / 帮助」弹出菜单展开期间保持对应顶栏按钮处于按下态底色，收起后自动复原。
pub fn set_open_menu_by_parent(parent: HWND, button_id: Option<i32>) {
    if parent.is_null() {
        return;
    }
    unsafe {
        let hwnd = GetDlgItem(parent, BAR_ID);
        let data = state(hwnd);
        let next = button_id.unwrap_or(0);
        if !data.is_null() && (*data).open_menu != next {
            (*data).open_menu = next;
            redraw(hwnd);
        }
    }
}

/// 更新 36px 原生顶栏“帮助”按钮右侧拖动空白区的调试状态提示（无底框圆点 + 文字，透传鼠标拖动）。
pub fn set_status(window: &tauri::Window, status: Option<BarStatus>) -> tauri::Result<()> {
    let target = window.clone();
    let encoded = status.map(|s| (s.tone, s.text.encode_utf16().collect::<Vec<u16>>()));
    window.run_on_main_thread(move || unsafe {
        let Ok(parent) = target.hwnd() else { return };
        let hwnd = GetDlgItem(parent.0 as HWND, BAR_ID);
        let data = state(hwnd);
        if !data.is_null() && (*data).status != encoded {
            (*data).status = encoded;
            redraw(hwnd);
        }
    })
}

fn status_palette(tone: BarStatusTone, dark: bool) -> ([u8; 3], [u8; 3]) {
    match (tone, dark) {
        // 与审查通过的对比稿（方案 2）及 appearance.rs 浅/深顶栏底色保持一致，满足 WCAG >= 4.5:1 对比度。
        (BarStatusTone::Warning, false) => ([217, 119, 6], [146, 64, 14]),
        (BarStatusTone::Error, false) => ([220, 38, 38], [153, 27, 27]),
        (BarStatusTone::Success, false) => ([22, 163, 74], [22, 101, 52]),
        (BarStatusTone::Warning, true) => ([251, 191, 36], [253, 230, 138]),
        (BarStatusTone::Error, true) => ([248, 113, 113], [254, 202, 202]),
        (BarStatusTone::Success, true) => ([74, 222, 128], [187, 247, 208]),
    }
}

unsafe fn fill(hdc: HDC, rect: &RECT, rgb: [u8; 3]) {
    unsafe {
        let brush = CreateSolidBrush(color(rgb));
        if !brush.is_null() {
            FillRect(hdc, rect, brush);
            DeleteObject(brush);
        }
    }
}

unsafe fn paint(hwnd: HWND) {
    unsafe {
        let data = state(hwnd);
        let mut ps = PAINTSTRUCT::default();
        let output = BeginPaint(hwnd, &mut ps);
        if !data.is_null() && !output.is_null() {
            let (theme, scale, font, parent, active, title, status) = (
                (*data).appearance.theme.clone(),
                (*data).scale,
                (*data).font,
                (*data).parent,
                (*data).active,
                (*data).title.clone(),
                (*data).status.clone(),
            );
            let mut rect = RECT::default();
            GetClientRect(hwnd, &mut rect);
            let memory = CreateCompatibleDC(output);
            let bitmap = CreateCompatibleBitmap(output, rect.right.max(1), rect.bottom.max(1));
            if !memory.is_null() && !bitmap.is_null() {
                let previous = SelectObject(memory, bitmap);
                fill(memory, &rect, theme.background);
                let line = RECT {
                    top: (rect.bottom - px(1.0, scale)).max(0),
                    ..rect
                };
                fill(memory, &line, theme.border);
                let icon_size = px(16.0, scale);
                let mut icon = SendMessageW(parent, WM_GETICON, ICON_SMALL2 as usize, 0) as HICON;
                if icon.is_null() {
                    icon = GetClassLongPtrW(parent, GCLP_HICONSM) as HICON;
                }
                if !icon.is_null() {
                    DrawIconEx(
                        memory,
                        px(10.0, scale),
                        (rect.bottom - icon_size) / 2,
                        icon,
                        icon_size,
                        icon_size,
                        0,
                        null_mut(),
                        DI_NORMAL,
                    );
                }
                let mut label = RECT {
                    left: px(10.0 + 16.0 + 7.0, scale),
                    top: 0,
                    right: px(80.0, scale)
                        .min((rect.right - px(46.0, scale) * 3 - px(8.0, scale)).max(0)),
                    bottom: line.top,
                };
                let old_font = if !font.is_null() {
                    SelectObject(memory, font)
                } else {
                    null_mut()
                };
                SetBkMode(memory, TRANSPARENT as i32);
                SetTextColor(
                    memory,
                    color(if active {
                        theme.foreground
                    } else {
                        blend(theme.background, theme.foreground, 0.6)
                    }),
                );
                DrawTextW(
                    memory,
                    title.as_ptr(),
                    title.len() as i32,
                    &mut label,
                    DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX,
                );
                // 用户确认方案 2（2026-12-02）：左侧固定保留“Elves”（33..80px）及“文件/帮助”（88..184px），
                // 开启 AI 远程调试时在“帮助”右侧拖动空白区（x = 196px .. width - 150px）绘制无底框圆点 + 文字；
                // 直接画在顶栏缓冲区内不建子控件以完整透传窗口拖动与双击最大化，窄窗自动省略，不挤压右侧 138px 窗口按钮。
                // 同步核对：desktop.rs DevtoolsDebugState 与 docs/product-standards/core/product-behavior.md。
                if let Some((tone, status_text)) = status.as_ref() {
                    let status_left = px(196.0, scale);
                    let status_right =
                        (rect.right - px(46.0, scale) * 3 - px(12.0, scale)).max(0);
                    if status_right - status_left >= px(40.0, scale) {
                        let (raw_dot, raw_fg) = status_palette(*tone, theme.dark);
                        let dot_rgb = if active {
                            raw_dot
                        } else {
                            blend(theme.background, raw_dot, 0.62)
                        };
                        let fg_rgb = if active {
                            raw_fg
                        } else {
                            blend(theme.background, raw_fg, 0.62)
                        };
                        let dot_size = px(6.0, scale);
                        let dot_top = (line.top - dot_size) / 2;
                        let dot_brush = CreateSolidBrush(color(dot_rgb));
                        let dot_pen = CreatePen(PS_SOLID, 1, color(dot_rgb));
                        if !dot_brush.is_null() && !dot_pen.is_null() {
                            let old_brush = SelectObject(memory, dot_brush);
                            let old_pen = SelectObject(memory, dot_pen);
                            Ellipse(
                                memory,
                                status_left,
                                dot_top,
                                status_left + dot_size,
                                dot_top + dot_size,
                            );
                            SelectObject(memory, old_pen);
                            SelectObject(memory, old_brush);
                        }
                        if !dot_pen.is_null() {
                            DeleteObject(dot_pen);
                        }
                        if !dot_brush.is_null() {
                            DeleteObject(dot_brush);
                        }
                        let mut status_rect = RECT {
                            left: status_left + dot_size + px(6.0, scale),
                            top: 0,
                            right: status_right,
                            bottom: line.top,
                        };
                        if status_rect.right > status_rect.left {
                            SetTextColor(memory, color(fg_rgb));
                            DrawTextW(
                                memory,
                                status_text.as_ptr(),
                                status_text.len() as i32,
                                &mut status_rect,
                                DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX,
                            );
                        }
                    }
                }
                if !old_font.is_null() {
                    SelectObject(memory, old_font);
                }
                BitBlt(output, 0, 0, rect.right, rect.bottom, memory, 0, 0, SRCCOPY);
                SelectObject(memory, previous);
            }
            if !bitmap.is_null() {
                DeleteObject(bitmap);
            }
            if !memory.is_null() {
                DeleteDC(memory);
            }
        }
        EndPaint(hwnd, &ps);
    }
}

unsafe fn draw_button(hwnd: HWND, item: &DRAWITEMSTRUCT) {
    unsafe {
        let data = state(hwnd);
        if data.is_null() {
            return;
        }
        let Bar {
            parent,
            scale,
            hover,
            open_menu,
            ..
        } = *data;
        let TitlebarTheme {
            background,
            foreground,
            dark,
            ..
        } = (*data).appearance.theme;
        let pressed = item.itemState & ODS_SELECTED != 0 || open_menu == item.CtlID as i32;
        let menu = matches!(item.CtlID as i32, FILE_MENU | HELP_MENU);
        // 用户要求文件、帮助菜单点击后不显示焦点边框；键盘焦点改用悬停底色提示，保留原生焦点和操作。
        let keyboard_focus =
            item.itemState & ODS_FOCUS != 0 && item.itemState & ODS_NOFOCUSRECT == 0;
        let hot = hover == item.CtlID as i32 || menu && keyboard_focus;
        let (background, foreground) = if item.CtlID as i32 == CLOSE && (hot || pressed) {
            ([196, 43, 28], [255; 3])
        } else {
            (
                if hot || pressed {
                    blend(
                        background,
                        if dark { [255; 3] } else { [0; 3] },
                        if pressed { 0.13 } else { 0.07 },
                    )
                } else {
                    background
                },
                foreground,
            )
        };
        fill(item.hDC, &item.rcItem, background);
        if menu {
            let previous = if (*data).font.is_null() {
                null_mut()
            } else {
                SelectObject(item.hDC, (*data).font)
            };
            SetBkMode(item.hDC, TRANSPARENT as i32);
            SetTextColor(item.hDC, color(foreground));
            let text: Vec<u16> = if item.CtlID as i32 == FILE_MENU {
                "文件"
            } else {
                "帮助"
            }
            .encode_utf16()
            .collect();
            let mut rect = item.rcItem;
            DrawTextW(
                item.hDC,
                text.as_ptr(),
                text.len() as i32,
                &mut rect,
                DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
            );
            if !previous.is_null() {
                SelectObject(item.hDC, previous);
            }
            return;
        }
        let pen = CreatePen(PS_SOLID, px(1.0, scale), color(foreground));
        if pen.is_null() {
            return;
        }
        let previous_pen = SelectObject(item.hDC, pen);
        let previous_brush = SelectObject(item.hDC, GetStockObject(HOLLOW_BRUSH));
        let width = px(10.0, scale);
        let left = (item.rcItem.right + item.rcItem.left - width) / 2;
        let top = (item.rcItem.bottom + item.rcItem.top - width) / 2;
        match item.CtlID as i32 {
            MINIMIZE => {
                MoveToEx(item.hDC, left, top + width / 2, null_mut());
                LineTo(item.hDC, left + width, top + width / 2);
            }
            MAXIMIZE if IsZoomed(parent) != 0 => {
                let offset = px(2.0, scale);
                Rectangle(
                    item.hDC,
                    left + offset,
                    top,
                    left + width,
                    top + width - offset,
                );
                fill(
                    item.hDC,
                    &RECT {
                        left,
                        top: top + offset,
                        right: left + width - offset,
                        bottom: top + width,
                    },
                    background,
                );
                Rectangle(
                    item.hDC,
                    left,
                    top + offset,
                    left + width - offset,
                    top + width,
                );
            }
            MAXIMIZE => {
                Rectangle(item.hDC, left, top, left + width, top + width);
            }
            CLOSE => {
                MoveToEx(item.hDC, left, top, null_mut());
                LineTo(item.hDC, left + width, top + width);
                MoveToEx(item.hDC, left + width, top, null_mut());
                LineTo(item.hDC, left, top + width);
            }
            _ => {}
        }
        SelectObject(item.hDC, previous_brush);
        SelectObject(item.hDC, previous_pen);
        DeleteObject(pen);
        if item.itemState & ODS_FOCUS != 0 && item.itemState & ODS_NOFOCUSRECT == 0 {
            let mut focus = item.rcItem;
            InflateRect(&mut focus, -px(2.0, scale), -px(2.0, scale));
            DrawFocusRect(item.hDC, &focus);
        }
    }
}

unsafe fn resize_edge(parent: HWND, scale: f64, location: LPARAM) -> bool {
    unsafe {
        if IsZoomed(parent) != 0 {
            return false;
        }
        let mut rect = RECT::default();
        if GetWindowRect(parent, &mut rect) == 0 {
            return false;
        }
        let x = location as i16 as i32;
        let y = (location >> 16) as i16 as i32;
        let edge = px(6.0, scale);
        x < rect.left + edge || x >= rect.right - edge || y < rect.top + edge
    }
}

unsafe extern "system" fn bar_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    unsafe {
        match message {
            WM_PAINT => {
                paint(hwnd);
                return 0;
            }
            WM_ERASEBKGND | WM_CONTEXTMENU => return 1,
            WM_DRAWITEM if lparam != 0 => {
                let item = &*(lparam as *const DRAWITEMSTRUCT);
                if item.CtlType == ODT_BUTTON && BUTTONS.contains(&(item.CtlID as i32)) {
                    draw_button(hwnd, item);
                    return 1;
                }
            }
            WM_NCDESTROY => {
                let data = SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0) as *mut Bar;
                if !data.is_null() {
                    drop(Box::from_raw(data));
                }
            }
            _ => {}
        }
        let data = state(hwnd);
        if !data.is_null() {
            let parent = (*data).parent;
            match message {
                WM_COMMAND if (wparam >> 16) == BN_CLICKED as usize => {
                    let id = wparam as u16 as i32;
                    if matches!(id, FILE_MENU | HELP_MENU) {
                        let mut rect = RECT::default();
                        GetWindowRect(GetDlgItem(hwnd, id), &mut rect);
                        let window = (*data).window.clone();
                        if let Err(error) = crate::desktop::popup_app_menu(
                            &window,
                            id,
                            rect.left,
                            rect.bottom,
                            rect.top,
                        ) {
                            crate::desktop::report_native_error(
                                &window,
                                &format!("无法打开菜单：{error}"),
                            );
                        }
                        return 0;
                    }
                    let command = match wparam as u16 as i32 {
                        MINIMIZE => SC_MINIMIZE,
                        MAXIMIZE if IsZoomed(parent) != 0 => SC_RESTORE,
                        MAXIMIZE => SC_MAXIMIZE,
                        CLOSE => SC_CLOSE,
                        _ => return DefWindowProcW(hwnd, message, wparam, lparam),
                    };
                    // SC_CLOSE 保留 Tauri CloseRequested：主窗口收进托盘，独立会话窗口只关闭自身。
                    PostMessageW(parent, WM_SYSCOMMAND, command as usize, 0);
                    return 0;
                }
                WM_LBUTTONDOWN => {
                    ReleaseCapture();
                    SendMessageW(
                        parent,
                        WM_NCLBUTTONDOWN,
                        HTCAPTION as usize,
                        GetMessagePos() as isize,
                    );
                    return 0;
                }
                WM_LBUTTONDBLCLK => {
                    PostMessageW(
                        parent,
                        WM_SYSCOMMAND,
                        if IsZoomed(parent) != 0 {
                            SC_RESTORE
                        } else {
                            SC_MAXIMIZE
                        } as usize,
                        0,
                    );
                    return 0;
                }
                WM_NCHITTEST if resize_edge(parent, (*data).scale, lparam) => {
                    return HTTRANSPARENT as isize;
                }
                _ => {}
            }
        }
        DefWindowProcW(hwnd, message, wparam, lparam)
    }
}

unsafe extern "system" fn button_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _id: usize,
    reference: usize,
) -> LRESULT {
    unsafe {
        let bar = reference as HWND;
        let data = state(bar);
        if message == WM_ERASEBKGND {
            return 1;
        }
        if message == WM_NCDESTROY {
            RemoveWindowSubclass(hwnd, Some(button_proc), 1);
        } else if !data.is_null() {
            let id = GetDlgCtrlID(hwnd);
            match message {
                WM_MOUSEMOVE => {
                    if (*data).hover != id {
                        (*data).hover = id;
                        redraw(bar);
                    }
                    TrackMouseEvent(&mut TRACKMOUSEEVENT {
                        cbSize: size_of::<TRACKMOUSEEVENT>() as u32,
                        dwFlags: TME_LEAVE,
                        hwndTrack: hwnd,
                        dwHoverTime: 0,
                    });
                }
                WM_MOUSELEAVE => {
                    if (*data).hover == id {
                        (*data).hover = 0;
                        redraw(bar);
                    }
                }
                WM_NCHITTEST if resize_edge((*data).parent, (*data).scale, lparam) => {
                    return HTTRANSPARENT as isize;
                }
                _ => {}
            }
        }
        DefSubclassProc(hwnd, message, wparam, lparam)
    }
}
