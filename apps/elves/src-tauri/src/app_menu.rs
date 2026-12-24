//! Windows 原生主题同步自绘应用菜单（纯 Win32 `WS_POPUP` + GDI 双缓冲，不创建 WebView）。
//!
//! 用户确认方案 1（2026-12-02）：
//! - 对齐根目录 `DESIGN.md`（第 1、13、14、42.2、54.1、58、61 条）与 `product-behavior.md#统一菜单组件`；
//! - 颜色实时跟随 `app_bar` 的 `TitlebarTheme`（浅色/深色/自定义主题无缝融合，消除深色模式下系统白菜单割裂）；
//! - 菜单容器 4px 内边距、Win11 原生 DWM 圆角与边框阴影；所有普通菜单项统一 32px 等高、8px 圆角悬停、1em 线性图标；
//! - 支持可选顶部非歧义只读状态条；「帮助」菜单开启 AI 远程调试时不再插入状态条（由 36px 顶栏右侧状态区直接展示并支持点击复制/查看原因），主列表恒定为 5 项（含「检查更新」「项目地址」）；
//! - 「文件」与「帮助」共用同一套弹出菜单，不嵌套阻塞消息循环，支持键盘方向键 / Home / End / Enter / Esc 导航。

use std::cell::Cell;
use std::mem::size_of;
use std::ptr::{null, null_mut};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use tauri::Manager;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Dwm::{
    DWMWA_BORDER_COLOR, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND, DwmSetWindowAttribute,
};
use windows_sys::Win32::Graphics::Gdi::*;
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Controls::WM_MOUSELEAVE;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    SetFocus, TME_LEAVE, TRACKMOUSEEVENT, TrackMouseEvent, VK_DOWN, VK_END, VK_ESCAPE, VK_HOME,
    VK_RETURN, VK_SPACE, VK_TAB, VK_UP,
};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

use crate::appearance::{BarStatusTone, TitlebarTheme, blend, status_palette};

const CLASS: windows_sys::core::PCWSTR = windows_sys::core::w!("ElvesAppPopupMenu");
const TOGGLE_DEBOUNCE: Duration = Duration::from_millis(300);

// 与 assets/harness/style.css .ui-menu 保持一致的逻辑像素尺寸基线。
const MENU_PADDING: f64 = 4.0;
const ITEM_HEIGHT: f64 = 32.0;
const ITEM_RADIUS: f64 = 8.0;
const ITEM_PAD_X: f64 = 10.0;
const ICON_SIZE: f64 = 13.0;
const ICON_GAP: f64 = 8.0;
const SEP_HEIGHT: f64 = 9.0;
const SEP_INSET_X: f64 = 6.0;
const STRIP_INSET_X: f64 = 2.0;
const STRIP_TOP_MARGIN: f64 = 2.0;
const STRIP_BOTTOM_GAP: f64 = 4.0;
const STRIP_HEIGHT: f64 = 30.0;
const STRIP_RADIUS: f64 = 8.0;
const STRIP_BTN_HEIGHT: f64 = 22.0;
const STRIP_BTN_RADIUS: f64 = 6.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MenuIcon {
    Folder,
    DevTools,
    AiDebug,
    Power,
    Update,
    ExternalLink,
    Info,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StripActionSpec {
    pub id: String,
    pub label: String,
}

/// 仅在 AI 远程调试开启态展示的顶部非歧义状态条：左侧状态文字只读不可点，仅右侧独立按钮可触发操作（DESIGN.md 第 61 条）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StatusStripSpec {
    pub tone: BarStatusTone,
    pub label: String,
    pub monospace: bool,
    pub action: Option<StripActionSpec>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MenuEntry {
    Item {
        id: String,
        icon: MenuIcon,
        label: String,
        tail: Option<String>,
        tail_monospace: bool,
        enabled: bool,
    },
    Separator,
}

#[derive(Debug, Clone)]
pub struct PopupMenuSpec {
    pub width_logical: f64,
    pub status_strip: Option<StatusStripSpec>,
    pub entries: Vec<MenuEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HitTarget {
    StripAction,
    Item(usize),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct MenuPalette {
    bg: [u8; 3],
    surface_subtle: [u8; 3],
    fg: [u8; 3],
    muted: [u8; 3],
    disabled_fg: [u8; 3],
    border: [u8; 3],
    hover: [u8; 3],
    pressed: [u8; 3],
    focus_ring: [u8; 3],
    dark: bool,
}

struct PaletteSpec {
    bg_amount: f64,
    surface_target: Option<[u8; 3]>,
    surface_amount: f64,
    muted_amount: f64,
    disabled_fg_amount: f64,
    border_target: Option<[u8; 3]>,
    border_amount: f64,
    interaction_target: [u8; 3],
    hover_amount: f64,
    pressed_amount: f64,
}

const DARK_PALETTE_SPEC: PaletteSpec = PaletteSpec {
    bg_amount: 0.035,
    surface_target: Some([255, 255, 255]),
    surface_amount: 0.055,
    muted_amount: 0.56,
    disabled_fg_amount: 0.38,
    border_target: Some([255, 255, 255]),
    border_amount: 0.13,
    interaction_target: [255, 255, 255],
    hover_amount: 0.08,
    pressed_amount: 0.13,
};

const LIGHT_PALETTE_SPEC: PaletteSpec = PaletteSpec {
    bg_amount: 0.85,
    surface_target: None,
    surface_amount: 0.035,
    muted_amount: 0.54,
    disabled_fg_amount: 0.36,
    border_target: None,
    border_amount: 0.13,
    interaction_target: [0, 0, 0],
    hover_amount: 0.065,
    pressed_amount: 0.11,
};

impl MenuPalette {
    fn build(theme: &TitlebarTheme, spec: &PaletteSpec) -> Self {
        let bg = blend(theme.background, [255, 255, 255], spec.bg_amount);
        let fg = theme.foreground;
        Self {
            bg,
            surface_subtle: blend(bg, spec.surface_target.unwrap_or(fg), spec.surface_amount),
            fg,
            muted: blend(bg, fg, spec.muted_amount),
            disabled_fg: blend(bg, fg, spec.disabled_fg_amount),
            border: blend(bg, spec.border_target.unwrap_or(fg), spec.border_amount),
            hover: blend(bg, spec.interaction_target, spec.hover_amount),
            pressed: blend(bg, spec.interaction_target, spec.pressed_amount),
            focus_ring: fg,
            dark: theme.dark,
        }
    }

    fn from_titlebar(theme: &TitlebarTheme) -> Self {
        Self::build(
            theme,
            if theme.dark {
                &DARK_PALETTE_SPEC
            } else {
                &LIGHT_PALETTE_SPEC
            },
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LayoutBox {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

impl LayoutBox {
    fn contains(&self, x: i32, y: i32) -> bool {
        x >= self.left && x < self.right && y >= self.top && y < self.bottom
    }

    fn to_rect(&self) -> RECT {
        RECT {
            left: self.left,
            top: self.top,
            right: self.right,
            bottom: self.bottom,
        }
    }
}

#[derive(Debug, Clone)]
struct MenuLayout {
    width: i32,
    height: i32,
    strip_rect: Option<LayoutBox>,
    strip_btn_rect: Option<LayoutBox>,
    entry_rects: Vec<LayoutBox>,
}

fn px(logical: f64, scale: f64) -> i32 {
    (logical * scale).round().max(1.0) as i32
}

fn color(rgb: [u8; 3]) -> u32 {
    u32::from(rgb[0]) | (u32::from(rgb[1]) << 8) | (u32::from(rgb[2]) << 16)
}

fn compute_layout(spec: &PopupMenuSpec, scale: f64, strip_btn_text_width: i32) -> MenuLayout {
    let width = px(spec.width_logical, scale);
    let pad = px(MENU_PADDING, scale);
    let mut y = pad;

    let (strip_rect, strip_btn_rect) = if let Some(strip) = spec.status_strip.as_ref() {
        y += px(STRIP_TOP_MARGIN, scale);
        let inset = px(STRIP_INSET_X, scale);
        let s_left = pad + inset;
        let s_right = (width - pad - inset).max(s_left + 1);
        let s_height = px(STRIP_HEIGHT, scale);
        let s_rect = LayoutBox {
            left: s_left,
            top: y,
            right: s_right,
            bottom: y + s_height,
        };
        let btn_rect = strip.action.as_ref().map(|_| {
            let btn_h = px(STRIP_BTN_HEIGHT, scale);
            let btn_pad_x = px(8.0, scale);
            let btn_w = (strip_btn_text_width + btn_pad_x * 2)
                .max(px(40.0, scale))
                .min(((s_right - s_left) / 2).max(px(40.0, scale)));
            let btn_right = s_right - px(4.0, scale);
            let btn_left = (btn_right - btn_w).max(s_left + px(4.0, scale));
            let btn_top = s_rect.top + (s_height - btn_h) / 2;
            LayoutBox {
                left: btn_left,
                top: btn_top,
                right: btn_right,
                bottom: btn_top + btn_h,
            }
        });
        y += s_height + px(STRIP_BOTTOM_GAP, scale);
        (Some(s_rect), btn_rect)
    } else {
        (None, None)
    };

    let mut entry_rects = Vec::with_capacity(spec.entries.len());
    for entry in &spec.entries {
        let h = match entry {
            MenuEntry::Item { .. } => px(ITEM_HEIGHT, scale),
            MenuEntry::Separator => px(SEP_HEIGHT, scale),
        };
        entry_rects.push(LayoutBox {
            left: pad,
            top: y,
            right: (width - pad).max(pad + 1),
            bottom: y + h,
        });
        y += h;
    }

    let height = y + pad;
    MenuLayout {
        width,
        height,
        strip_rect,
        strip_btn_rect,
        entry_rects,
    }
}

fn hit_test(spec: &PopupMenuSpec, layout: &MenuLayout, x: i32, y: i32) -> Option<HitTarget> {
    if let Some(btn) = layout.strip_btn_rect.as_ref()
        && btn.contains(x, y)
    {
        return Some(HitTarget::StripAction);
    }
    for (idx, (entry, rect)) in spec.entries.iter().zip(&layout.entry_rects).enumerate() {
        if let MenuEntry::Item { enabled: true, .. } = entry
            && rect.contains(x, y)
        {
            return Some(HitTarget::Item(idx));
        }
    }
    None
}

fn interactive_targets(spec: &PopupMenuSpec) -> Vec<HitTarget> {
    let mut targets = Vec::new();
    if spec
        .status_strip
        .as_ref()
        .is_some_and(|s| s.action.is_some())
    {
        targets.push(HitTarget::StripAction);
    }
    for (idx, entry) in spec.entries.iter().enumerate() {
        if matches!(entry, MenuEntry::Item { enabled: true, .. }) {
            targets.push(HitTarget::Item(idx));
        }
    }
    targets
}

fn next_target(
    targets: &[HitTarget],
    current: Option<HitTarget>,
    forward: bool,
) -> Option<HitTarget> {
    if targets.is_empty() {
        return None;
    }
    let Some(curr) = current else {
        return Some(if forward {
            targets[0]
        } else {
            targets[targets.len() - 1]
        });
    };
    let pos = targets.iter().position(|t| *t == curr);
    match pos {
        Some(idx) if forward => Some(targets[(idx + 1) % targets.len()]),
        Some(idx) => Some(targets[(idx + targets.len() - 1) % targets.len()]),
        None => Some(targets[0]),
    }
}

fn clamp_popup_origin(
    anchor_x: i32,
    anchor_bottom_y: i32,
    anchor_top_y: i32,
    width: i32,
    height: i32,
    work_area: LayoutBox,
) -> (i32, i32) {
    let max_x = (work_area.right - width).max(work_area.left);
    let x = anchor_x.clamp(work_area.left, max_x);
    let y = if anchor_bottom_y + height <= work_area.bottom {
        anchor_bottom_y
    } else if anchor_top_y - height >= work_area.top {
        anchor_top_y - height
    } else {
        (work_area.bottom - height).max(work_area.top)
    };
    (x, y)
}

struct PopupState {
    app: tauri::AppHandle,
    parent: HWND,
    trigger_key: usize,
    spec: PopupMenuSpec,
    palette: MenuPalette,
    layout: MenuLayout,
    scale: f64,
    font_regular: HFONT,
    font_small: HFONT,
    font_mono: HFONT,
    draw_fallback_border: bool,
    hover: Option<HitTarget>,
    pressed: Option<HitTarget>,
    keyboard_focus: Option<HitTarget>,
    dismissed_by_action: bool,
}

impl Drop for PopupState {
    fn drop(&mut self) {
        unsafe {
            if !self.font_regular.is_null() {
                DeleteObject(self.font_regular);
            }
            if !self.font_small.is_null() {
                DeleteObject(self.font_small);
            }
            if !self.font_mono.is_null() {
                DeleteObject(self.font_mono);
            }
        }
    }
}

thread_local! {
    static ACTIVE_MENU: Cell<HWND> = const { Cell::new(null_mut()) };
    static ACTIVE_TRIGGER_KEY: Cell<usize> = const { Cell::new(0) };
    static LAST_CLOSED_TRIGGER: Cell<Option<(usize, Instant)>> = const { Cell::new(None) };
}

/// 关闭当前处于打开状态的顶栏弹出菜单（供退出、重启、切菜单等路径调用）。
pub fn close_active() {
    let hwnd = ACTIVE_MENU.with(|slot| slot.get());
    if !hwnd.is_null() {
        unsafe {
            if IsWindow(hwnd) != 0 {
                DestroyWindow(hwnd);
            }
        }
    }
}

fn create_font(logical_px: f64, scale: f64, face: windows_sys::core::PCWSTR) -> HFONT {
    unsafe {
        CreateFontW(
            -px(logical_px, scale),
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
            face,
        )
    }
}

unsafe fn measure_text_width(font: HFONT, text: &str) -> i32 {
    if text.is_empty() || font.is_null() {
        return 0;
    }
    unsafe {
        let hdc = GetDC(null_mut());
        if hdc.is_null() {
            return 0;
        }
        let old = SelectObject(hdc, font);
        let wide: Vec<u16> = text.encode_utf16().collect();
        let mut size = windows_sys::Win32::Foundation::SIZE::default();
        let ok = GetTextExtentPoint32W(hdc, wide.as_ptr(), wide.len() as i32, &mut size);
        SelectObject(hdc, old);
        ReleaseDC(null_mut(), hdc);
        if ok != 0 { size.cx } else { 0 }
    }
}

/// 在指定顶栏触发按钮下方显示 Elves 主题同步自绘弹出菜单（必须在主窗口 UI 线程调用）。
pub fn show_popup(
    window: &tauri::Window,
    trigger_button_id: i32,
    anchor_screen_left: i32,
    anchor_screen_bottom: i32,
    anchor_screen_top: i32,
    theme: TitlebarTheme,
    spec: PopupMenuSpec,
) -> tauri::Result<()> {
    static REGISTERED: OnceLock<bool> = OnceLock::new();
    let registered = REGISTERED.get_or_init(|| unsafe {
        let class = WNDCLASSW {
            style: CS_DROPSHADOW,
            lpfnWndProc: Some(menu_proc),
            hInstance: GetModuleHandleW(null()),
            hCursor: LoadCursorW(null_mut(), IDC_ARROW),
            lpszClassName: CLASS,
            ..Default::default()
        };
        RegisterClassW(&class) != 0
    });
    if !registered {
        return Err(tauri::Error::Anyhow(anyhow::anyhow!(
            "无法注册 Elves 应用菜单窗口类：{}",
            std::io::Error::last_os_error()
        )));
    }

    let parent = window.hwnd()?.0 as HWND;
    let trigger_key = ((parent as usize) << 16) ^ (trigger_button_id as usize & 0xFFFF);

    // 若同一按钮的菜单正打开，再次点击即平滑收起；若刚刚因点击该按钮失焦关闭（<300ms），阻止二次弹回。
    let active_hwnd = ACTIVE_MENU.with(|slot| slot.get());
    let active_key = ACTIVE_TRIGGER_KEY.with(|slot| slot.get());
    if !active_hwnd.is_null() && unsafe { IsWindow(active_hwnd) != 0 } {
        unsafe {
            DestroyWindow(active_hwnd);
        }
        if active_key == trigger_key {
            LAST_CLOSED_TRIGGER.with(|slot| slot.set(None));
            return Ok(());
        }
    } else if let Some((last_key, closed_at)) = LAST_CLOSED_TRIGGER.with(|slot| slot.take())
        && last_key == trigger_key
        && closed_at.elapsed() < TOGGLE_DEBOUNCE
    {
        return Ok(());
    }

    let scale = window.scale_factor()?;
    let palette = MenuPalette::from_titlebar(&theme);
    // 复用 app_bar::ui_font_face()（优先 Microsoft YaHei UI，回退系统 lfMenuFont / Segoe UI），
    // 避免 Win32 GDI 使用 Segoe UI 绘制中文时因 FontLink (128, 96) 把 13px 汉字放大成 16px、11px 放大成 13px。
    let ui_face = crate::app_bar::ui_font_face();
    let font_regular = create_font(13.0, scale, ui_face);
    let font_small = create_font(11.0, scale, ui_face);
    let font_mono = create_font(11.5, scale, windows_sys::core::w!("Consolas"));

    let strip_btn_text_w = spec
        .status_strip
        .as_ref()
        .and_then(|s| s.action.as_ref())
        .map_or(0, |act| unsafe {
            measure_text_width(font_small, &act.label)
        });
    let layout = compute_layout(&spec, scale, strip_btn_text_w);

    let work_area = unsafe {
        let pt = POINT {
            x: anchor_screen_left,
            y: anchor_screen_bottom,
        };
        let monitor = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
        let mut info = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !monitor.is_null() && GetMonitorInfoW(monitor, &mut info) != 0 {
            LayoutBox {
                left: info.rcWork.left,
                top: info.rcWork.top,
                right: info.rcWork.right,
                bottom: info.rcWork.bottom,
            }
        } else {
            LayoutBox {
                left: 0,
                top: 0,
                right: GetSystemMetrics(SM_CXSCREEN),
                bottom: GetSystemMetrics(SM_CYSCREEN),
            }
        }
    };

    let (x, y) = clamp_popup_origin(
        anchor_screen_left,
        anchor_screen_bottom + px(2.0, scale),
        anchor_screen_top - px(2.0, scale),
        layout.width,
        layout.height,
        work_area,
    );

    let hwnd = unsafe {
        CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_TOPMOST,
            CLASS,
            null(),
            WS_POPUP | WS_CLIPSIBLINGS | WS_CLIPCHILDREN,
            x,
            y,
            layout.width,
            layout.height,
            parent,
            null_mut(),
            GetModuleHandleW(null()),
            null(),
        )
    };
    if hwnd.is_null() {
        unsafe {
            if !font_regular.is_null() {
                DeleteObject(font_regular);
            }
            if !font_small.is_null() {
                DeleteObject(font_small);
            }
            if !font_mono.is_null() {
                DeleteObject(font_mono);
            }
        }
        return Err(tauri::Error::Anyhow(anyhow::anyhow!(
            "无法创建 Elves 应用菜单窗口：{}",
            std::io::Error::last_os_error()
        )));
    }

    let draw_fallback_border = unsafe {
        let corner_pref: i32 = DWMWCP_ROUND;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE as u32,
            std::ptr::from_ref(&corner_pref).cast(),
            size_of::<i32>() as u32,
        );
        let border_col = color(palette.border);
        let hr = DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR as u32,
            std::ptr::from_ref(&border_col).cast(),
            size_of::<u32>() as u32,
        );
        hr != 0
    };

    let state = Box::into_raw(Box::new(PopupState {
        app: window.app_handle().clone(),
        parent,
        trigger_key,
        spec,
        palette,
        layout,
        scale,
        font_regular,
        font_small,
        font_mono,
        draw_fallback_border,
        hover: None,
        pressed: None,
        keyboard_focus: None,
        dismissed_by_action: false,
    }));

    unsafe {
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, state as isize);
        ACTIVE_MENU.with(|slot| slot.set(hwnd));
        ACTIVE_TRIGGER_KEY.with(|slot| slot.set(trigger_key));
        crate::app_bar::set_open_menu_by_parent(parent, Some(trigger_button_id));
        ShowWindow(hwnd, SW_SHOWNORMAL);
        SetForegroundWindow(hwnd);
        SetFocus(hwnd);
        InvalidateRect(hwnd, null(), 0);
        UpdateWindow(hwnd);
    }
    Ok(())
}

unsafe fn popup_state(hwnd: HWND) -> *mut PopupState {
    unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut PopupState }
}

unsafe fn draw_round_rect(
    hdc: HDC,
    rect: &LayoutBox,
    radius: i32,
    fill_rgb: Option<[u8; 3]>,
    border_rgb: Option<[u8; 3]>,
) {
    unsafe {
        let owned_brush = fill_rgb.map(|rgb| CreateSolidBrush(color(rgb)));
        let brush = owned_brush.unwrap_or_else(|| GetStockObject(HOLLOW_BRUSH));
        let pen = match border_rgb {
            Some(rgb) => CreatePen(PS_SOLID, 1, color(rgb)),
            None => CreatePen(PS_NULL, 0, 0),
        };
        if !brush.is_null() && !pen.is_null() {
            let old_brush = SelectObject(hdc, brush);
            let old_pen = SelectObject(hdc, pen);
            let d = (radius * 2).max(2);
            RoundRect(hdc, rect.left, rect.top, rect.right, rect.bottom, d, d);
            SelectObject(hdc, old_pen);
            SelectObject(hdc, old_brush);
        }
        if !pen.is_null() {
            DeleteObject(pen);
        }
        if let Some(brush) = owned_brush
            && !brush.is_null()
        {
            DeleteObject(brush);
        }
    }
}

/// 在 1em（13px × scale）图标盒内绘制简洁统一的线性图标，图标尺寸与布局间距解耦（DESIGN.md 第 12.1 条）。
unsafe fn draw_icon(
    hdc: HDC,
    icon: MenuIcon,
    left: i32,
    top: i32,
    size: i32,
    rgb: [u8; 3],
    scale: f64,
) {
    let pt = |fx: f64, fy: f64| -> (i32, i32) {
        (
            left + (fx * f64::from(size)).round() as i32,
            top + (fy * f64::from(size)).round() as i32,
        )
    };
    unsafe {
        let stroke = (1.25 * scale).round().max(1.0) as i32;
        let pen = CreatePen(PS_SOLID, stroke, color(rgb));
        if pen.is_null() {
            return;
        }
        let old_pen = SelectObject(hdc, pen);
        let old_brush = SelectObject(hdc, GetStockObject(HOLLOW_BRUSH));
        let line = |x1: f64, y1: f64, x2: f64, y2: f64| {
            let (ax, ay) = pt(x1, y1);
            let (bx, by) = pt(x2, y2);
            MoveToEx(hdc, ax, ay, null_mut());
            LineTo(hdc, bx, by);
        };
        match icon {
            MenuIcon::Folder => {
                // 简洁文件夹轮廓
                let pts = [
                    pt(0.08, 0.22),
                    pt(0.42, 0.22),
                    pt(0.52, 0.34),
                    pt(0.92, 0.34),
                    pt(0.92, 0.84),
                    pt(0.08, 0.84),
                    pt(0.08, 0.22),
                ];
                MoveToEx(hdc, pts[0].0, pts[0].1, null_mut());
                for &(x, y) in &pts[1..] {
                    LineTo(hdc, x, y);
                }
            }
            MenuIcon::DevTools => {
                // 简洁 </> 符号
                line(0.32, 0.28, 0.10, 0.50);
                line(0.10, 0.50, 0.32, 0.72);
                line(0.68, 0.28, 0.90, 0.50);
                line(0.90, 0.50, 0.68, 0.72);
                line(0.57, 0.20, 0.43, 0.80);
            }
            MenuIcon::AiDebug => {
                // 远程信号中心圆点 + 左右同心弧
                let (cx, cy) = pt(0.50, 0.50);
                let dot_r = px(1.5, scale).max(2);
                let dot_brush = CreateSolidBrush(color(rgb));
                if !dot_brush.is_null() {
                    let prev_b = SelectObject(hdc, dot_brush);
                    Ellipse(hdc, cx - dot_r, cy - dot_r, cx + dot_r, cy + dot_r);
                    SelectObject(hdc, prev_b);
                    DeleteObject(dot_brush);
                }
                for frac in [0.28, 0.46] {
                    let r = (frac * f64::from(size)).round() as i32;
                    // 左弧
                    Arc(
                        hdc,
                        cx - r,
                        cy - r,
                        cx + r,
                        cy + r,
                        cx - (r * 7 / 10),
                        cy - (r * 7 / 10),
                        cx - (r * 7 / 10),
                        cy + (r * 7 / 10),
                    );
                    // 右弧
                    Arc(
                        hdc,
                        cx - r,
                        cy - r,
                        cx + r,
                        cy + r,
                        cx + (r * 7 / 10),
                        cy + (r * 7 / 10),
                        cx + (r * 7 / 10),
                        cy - (r * 7 / 10),
                    );
                }
            }
            MenuIcon::Power => {
                // 顶部竖线 + 开口电源圆弧
                let (cx, cy) = pt(0.50, 0.54);
                let r = (0.38 * f64::from(size)).round() as i32;
                line(0.50, 0.12, 0.50, 0.48);
                Arc(
                    hdc,
                    cx - r,
                    cy - r,
                    cx + r,
                    cy + r,
                    cx - (r * 6 / 10),
                    cy - (r * 8 / 10),
                    cx + (r * 6 / 10),
                    cy - (r * 8 / 10),
                );
            }
            MenuIcon::Update => {
                // 外圆 + 居中向下箭头，与左侧主导航自动更新按钮图标语义保持统一（DESIGN.md 第 12 条）。
                let (l, t) = pt(0.08, 0.08);
                let (r, b) = pt(0.92, 0.92);
                Ellipse(hdc, l, t, r, b);
                line(0.50, 0.27, 0.50, 0.72);
                line(0.30, 0.53, 0.50, 0.73);
                line(0.70, 0.53, 0.50, 0.73);
            }
            MenuIcon::ExternalLink => {
                // 缺口方框 + 右上外链箭头，表示通过默认浏览器打开外部项目地址。
                let box_pts = [
                    pt(0.44, 0.26),
                    pt(0.12, 0.26),
                    pt(0.12, 0.88),
                    pt(0.74, 0.88),
                    pt(0.74, 0.56),
                ];
                MoveToEx(hdc, box_pts[0].0, box_pts[0].1, null_mut());
                for &(x, y) in &box_pts[1..] {
                    LineTo(hdc, x, y);
                }
                line(0.42, 0.58, 0.88, 0.12);
                let head_pts = [pt(0.58, 0.12), pt(0.88, 0.12), pt(0.88, 0.42)];
                MoveToEx(hdc, head_pts[0].0, head_pts[0].1, null_mut());
                for &(x, y) in &head_pts[1..] {
                    LineTo(hdc, x, y);
                }
            }
            MenuIcon::Info => {
                // 外圆 + 顶部圆点 + 下方竖干
                let (l, t) = pt(0.08, 0.08);
                let (r, b) = pt(0.92, 0.92);
                Ellipse(hdc, l, t, r, b);
                let (dx, dy) = pt(0.50, 0.31);
                let dr = px(1.0, scale).max(1);
                let dot_brush = CreateSolidBrush(color(rgb));
                if !dot_brush.is_null() {
                    let prev_b = SelectObject(hdc, dot_brush);
                    Ellipse(hdc, dx - dr, dy - dr, dx + dr + 1, dy + dr + 1);
                    SelectObject(hdc, prev_b);
                    DeleteObject(dot_brush);
                }
                line(0.50, 0.48, 0.50, 0.74);
            }
        }
        SelectObject(hdc, old_brush);
        SelectObject(hdc, old_pen);
        DeleteObject(pen);
    }
}

unsafe fn paint(hwnd: HWND) {
    unsafe {
        let data = popup_state(hwnd);
        let mut ps = PAINTSTRUCT::default();
        let output = BeginPaint(hwnd, &mut ps);
        if data.is_null() || output.is_null() {
            EndPaint(hwnd, &ps);
            return;
        }
        let s = &*data;
        let mut client = RECT::default();
        GetClientRect(hwnd, &mut client);
        let memory = CreateCompatibleDC(output);
        let bitmap = CreateCompatibleBitmap(output, client.right.max(1), client.bottom.max(1));
        if !memory.is_null() && !bitmap.is_null() {
            let old_bitmap = SelectObject(memory, bitmap);
            let bg_brush = CreateSolidBrush(color(s.palette.bg));
            if !bg_brush.is_null() {
                FillRect(memory, &client, bg_brush);
                DeleteObject(bg_brush);
            }
            SetBkMode(memory, TRANSPARENT as i32);

            // 1. 顶部按需状态条（仅开启 AI 远程调试时出现）
            if let (Some(strip), Some(strip_box)) =
                (s.spec.status_strip.as_ref(), s.layout.strip_rect.as_ref())
            {
                let strip_r = px(STRIP_RADIUS, s.scale);
                draw_round_rect(
                    memory,
                    strip_box,
                    strip_r,
                    Some(s.palette.surface_subtle),
                    Some(s.palette.border),
                );
                let (dot_rgb, fg_rgb) = status_palette(strip.tone, s.palette.dark);
                let dot_size = px(6.0, s.scale);
                let dot_left = strip_box.left + px(9.0, s.scale);
                let dot_top = strip_box.top + (strip_box.bottom - strip_box.top - dot_size) / 2;
                let dot_brush = CreateSolidBrush(color(dot_rgb));
                let dot_pen = CreatePen(PS_SOLID, 1, color(dot_rgb));
                if !dot_brush.is_null() && !dot_pen.is_null() {
                    let ob = SelectObject(memory, dot_brush);
                    let op = SelectObject(memory, dot_pen);
                    Ellipse(
                        memory,
                        dot_left,
                        dot_top,
                        dot_left + dot_size,
                        dot_top + dot_size,
                    );
                    SelectObject(memory, op);
                    SelectObject(memory, ob);
                }
                if !dot_pen.is_null() {
                    DeleteObject(dot_pen);
                }
                if !dot_brush.is_null() {
                    DeleteObject(dot_brush);
                }

                let label_right = s
                    .layout
                    .strip_btn_rect
                    .as_ref()
                    .map_or(strip_box.right - px(8.0, s.scale), |b| {
                        b.left - px(6.0, s.scale)
                    });
                let mut label_rect = RECT {
                    left: dot_left + dot_size + px(6.0, s.scale),
                    top: strip_box.top,
                    right: label_right,
                    bottom: strip_box.bottom,
                };
                if label_rect.right > label_rect.left {
                    let font = if strip.monospace && !s.font_mono.is_null() {
                        s.font_mono
                    } else {
                        s.font_small
                    };
                    let old_font = SelectObject(memory, font);
                    SetTextColor(memory, color(fg_rgb));
                    let wide: Vec<u16> = strip.label.encode_utf16().collect();
                    DrawTextW(
                        memory,
                        wide.as_ptr(),
                        wide.len() as i32,
                        &mut label_rect,
                        DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX,
                    );
                    SelectObject(memory, old_font);
                }

                // 状态条右侧独立操作按钮（复制 / 查看原因）
                if let (Some(action), Some(btn_box)) =
                    (strip.action.as_ref(), s.layout.strip_btn_rect.as_ref())
                {
                    let is_pressed = s.pressed == Some(HitTarget::StripAction);
                    let is_hot = s.hover == Some(HitTarget::StripAction);
                    let is_focused = s.keyboard_focus == Some(HitTarget::StripAction);
                    let btn_bg = if is_pressed {
                        s.palette.pressed
                    } else if is_hot {
                        s.palette.hover
                    } else {
                        s.palette.bg
                    };
                    let btn_border = if strip.tone == BarStatusTone::Error {
                        blend(s.palette.bg, fg_rgb, 0.45)
                    } else {
                        s.palette.border
                    };
                    let btn_r = px(STRIP_BTN_RADIUS, s.scale);
                    draw_round_rect(memory, btn_box, btn_r, Some(btn_bg), Some(btn_border));
                    if is_focused {
                        draw_round_rect(memory, btn_box, btn_r, None, Some(s.palette.focus_ring));
                    }
                    let old_font = SelectObject(memory, s.font_small);
                    SetTextColor(
                        memory,
                        color(if strip.tone == BarStatusTone::Error {
                            fg_rgb
                        } else {
                            s.palette.fg
                        }),
                    );
                    let wide: Vec<u16> = action.label.encode_utf16().collect();
                    let mut text_rect = btn_box.to_rect();
                    DrawTextW(
                        memory,
                        wide.as_ptr(),
                        wide.len() as i32,
                        &mut text_rect,
                        DT_SINGLELINE | DT_CENTER | DT_VCENTER | DT_NOPREFIX,
                    );
                    SelectObject(memory, old_font);
                }
            }

            // 2. 菜单项与分隔线（同组严格 32px 等高）
            let item_r = px(ITEM_RADIUS, s.scale);
            let icon_px = px(ICON_SIZE, s.scale);
            let pad_x = px(ITEM_PAD_X, s.scale);
            let icon_gap = px(ICON_GAP, s.scale);

            for (idx, (entry, box_rect)) in
                s.spec.entries.iter().zip(&s.layout.entry_rects).enumerate()
            {
                match entry {
                    MenuEntry::Separator => {
                        let sep_inset = px(SEP_INSET_X, s.scale);
                        let mid_y = (box_rect.top + box_rect.bottom) / 2;
                        let line_rect = RECT {
                            left: box_rect.left + sep_inset,
                            top: mid_y,
                            right: box_rect.right - sep_inset,
                            bottom: mid_y + 1,
                        };
                        let sep_brush = CreateSolidBrush(color(s.palette.border));
                        if !sep_brush.is_null() {
                            FillRect(memory, &line_rect, sep_brush);
                            DeleteObject(sep_brush);
                        }
                    }
                    MenuEntry::Item {
                        icon,
                        label,
                        tail,
                        tail_monospace,
                        enabled,
                        ..
                    } => {
                        let target = HitTarget::Item(idx);
                        let is_pressed = *enabled && s.pressed == Some(target);
                        let is_hot = *enabled && s.hover == Some(target);
                        let is_focused = *enabled && s.keyboard_focus == Some(target);

                        if is_pressed || is_hot {
                            draw_round_rect(
                                memory,
                                box_rect,
                                item_r,
                                Some(if is_pressed {
                                    s.palette.pressed
                                } else {
                                    s.palette.hover
                                }),
                                None,
                            );
                        }
                        if is_focused {
                            draw_round_rect(
                                memory,
                                box_rect,
                                item_r,
                                None,
                                Some(s.palette.focus_ring),
                            );
                        }

                        let icon_rgb = if !*enabled {
                            s.palette.disabled_fg
                        } else if is_hot || is_pressed {
                            s.palette.fg
                        } else {
                            s.palette.muted
                        };
                        let icon_left = box_rect.left + pad_x;
                        let icon_top =
                            box_rect.top + (box_rect.bottom - box_rect.top - icon_px) / 2;
                        draw_icon(
                            memory, *icon, icon_left, icon_top, icon_px, icon_rgb, s.scale,
                        );

                        let mut label_right = box_rect.right - pad_x;
                        if let Some(tail_text) = tail.as_deref()
                            && !tail_text.is_empty()
                        {
                            let tail_font = if *tail_monospace && !s.font_mono.is_null() {
                                s.font_mono
                            } else {
                                s.font_small
                            };
                            let old_font = SelectObject(memory, tail_font);
                            let tail_wide: Vec<u16> = tail_text.encode_utf16().collect();
                            let mut sz = windows_sys::Win32::Foundation::SIZE::default();
                            let tail_w = if GetTextExtentPoint32W(
                                memory,
                                tail_wide.as_ptr(),
                                tail_wide.len() as i32,
                                &mut sz,
                            ) != 0
                            {
                                sz.cx
                            } else {
                                0
                            };
                            let mut tail_rect = RECT {
                                left: (label_right - tail_w).max(icon_left + icon_px + icon_gap),
                                top: box_rect.top,
                                right: label_right,
                                bottom: box_rect.bottom,
                            };
                            SetTextColor(
                                memory,
                                color(if *enabled {
                                    s.palette.muted
                                } else {
                                    s.palette.disabled_fg
                                }),
                            );
                            DrawTextW(
                                memory,
                                tail_wide.as_ptr(),
                                tail_wide.len() as i32,
                                &mut tail_rect,
                                DT_SINGLELINE | DT_RIGHT | DT_VCENTER | DT_NOPREFIX,
                            );
                            SelectObject(memory, old_font);
                            label_right = tail_rect.left - px(8.0, s.scale);
                        }

                        let mut label_rect = RECT {
                            left: icon_left + icon_px + icon_gap,
                            top: box_rect.top,
                            right: label_right,
                            bottom: box_rect.bottom,
                        };
                        if label_rect.right > label_rect.left {
                            let old_font = SelectObject(memory, s.font_regular);
                            SetTextColor(
                                memory,
                                color(if *enabled {
                                    s.palette.fg
                                } else {
                                    s.palette.disabled_fg
                                }),
                            );
                            let wide: Vec<u16> = label.encode_utf16().collect();
                            DrawTextW(
                                memory,
                                wide.as_ptr(),
                                wide.len() as i32,
                                &mut label_rect,
                                DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX,
                            );
                            SelectObject(memory, old_font);
                        }
                    }
                }
            }

            // Windows 10 等不支持 DWMWA_BORDER_COLOR 的系统回退绘制 1px 内边框。
            if s.draw_fallback_border {
                let border_pen = CreatePen(PS_SOLID, 1, color(s.palette.border));
                if !border_pen.is_null() {
                    let old_pen = SelectObject(memory, border_pen);
                    let old_brush = SelectObject(memory, GetStockObject(HOLLOW_BRUSH));
                    Rectangle(memory, 0, 0, client.right, client.bottom);
                    SelectObject(memory, old_brush);
                    SelectObject(memory, old_pen);
                    DeleteObject(border_pen);
                }
            }

            BitBlt(
                output,
                0,
                0,
                client.right,
                client.bottom,
                memory,
                0,
                0,
                SRCCOPY,
            );
            SelectObject(memory, old_bitmap);
        }
        if !bitmap.is_null() {
            DeleteObject(bitmap);
        }
        if !memory.is_null() {
            DeleteDC(memory);
        }
        EndPaint(hwnd, &ps);
    }
}

unsafe fn activate_target(hwnd: HWND, target: HitTarget) {
    unsafe {
        let data = popup_state(hwnd);
        if data.is_null() {
            return;
        }
        let (app, action_id) = {
            let state = &mut *data;
            let action_id = match target {
                HitTarget::StripAction => state
                    .spec
                    .status_strip
                    .as_ref()
                    .and_then(|s| s.action.as_ref())
                    .map(|a| a.id.clone()),
                HitTarget::Item(idx) => match state.spec.entries.get(idx) {
                    Some(MenuEntry::Item {
                        id, enabled: true, ..
                    }) => Some(id.clone()),
                    _ => None,
                },
            };
            let Some(action_id) = action_id else {
                return;
            };
            state.dismissed_by_action = true;
            (state.app.clone(), action_id)
        };
        DestroyWindow(hwnd);
        crate::desktop::dispatch_app_menu_action(&app, &action_id);
    }
}

unsafe extern "system" fn menu_proc(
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
            WM_ERASEBKGND => return 1,
            WM_ACTIVATE => {
                if (wparam & 0xFFFF) as u32 == WA_INACTIVE {
                    DestroyWindow(hwnd);
                }
                return 0;
            }
            WM_CANCELMODE => {
                DestroyWindow(hwnd);
                return 0;
            }
            WM_NCDESTROY => {
                let data = SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0) as *mut PopupState;
                if ACTIVE_MENU.with(|slot| slot.get()) == hwnd {
                    ACTIVE_MENU.with(|slot| slot.set(null_mut()));
                    ACTIVE_TRIGGER_KEY.with(|slot| slot.set(0));
                }
                if !data.is_null() {
                    let state = Box::from_raw(data);
                    if !state.dismissed_by_action {
                        LAST_CLOSED_TRIGGER
                            .with(|slot| slot.set(Some((state.trigger_key, Instant::now()))));
                    }
                    crate::app_bar::set_open_menu_by_parent(state.parent, None);
                    drop(state);
                }
                return 0;
            }
            _ => {}
        }

        let data = popup_state(hwnd);
        if !data.is_null() {
            match message {
                WM_SETCURSOR => {
                    let mut pt = POINT::default();
                    let hit = if GetCursorPos(&mut pt) != 0 && ScreenToClient(hwnd, &mut pt) != 0 {
                        hit_test(&(*data).spec, &(*data).layout, pt.x, pt.y)
                    } else {
                        None
                    };
                    let cursor =
                        LoadCursorW(null_mut(), if hit.is_some() { IDC_HAND } else { IDC_ARROW });
                    SetCursor(cursor);
                    return 1;
                }
                WM_MOUSEMOVE => {
                    let x = lparam as i16 as i32;
                    let y = (lparam >> 16) as i16 as i32;
                    let hit = hit_test(&(*data).spec, &(*data).layout, x, y);
                    if (*data).hover != hit || (*data).keyboard_focus.is_some() {
                        (*data).hover = hit;
                        (*data).keyboard_focus = None;
                        InvalidateRect(hwnd, null(), 0);
                    }
                    TrackMouseEvent(&mut TRACKMOUSEEVENT {
                        cbSize: size_of::<TRACKMOUSEEVENT>() as u32,
                        dwFlags: TME_LEAVE,
                        hwndTrack: hwnd,
                        dwHoverTime: 0,
                    });
                    return 0;
                }
                WM_MOUSELEAVE => {
                    if (*data).hover.is_some() || (*data).pressed.is_some() {
                        (*data).hover = None;
                        (*data).pressed = None;
                        InvalidateRect(hwnd, null(), 0);
                    }
                    return 0;
                }
                WM_LBUTTONDOWN => {
                    let x = lparam as i16 as i32;
                    let y = (lparam >> 16) as i16 as i32;
                    let hit = hit_test(&(*data).spec, &(*data).layout, x, y);
                    if (*data).pressed != hit {
                        (*data).pressed = hit;
                        InvalidateRect(hwnd, null(), 0);
                    }
                    return 0;
                }
                WM_LBUTTONUP => {
                    let x = lparam as i16 as i32;
                    let y = (lparam >> 16) as i16 as i32;
                    let hit = hit_test(&(*data).spec, &(*data).layout, x, y);
                    let pressed = (*data).pressed.take();
                    InvalidateRect(hwnd, null(), 0);
                    if let Some(target) = hit
                        && pressed == Some(target)
                    {
                        activate_target(hwnd, target);
                    }
                    return 0;
                }
                WM_KEYDOWN => {
                    let vk = wparam as u16;
                    let targets = interactive_targets(&(*data).spec);
                    let current = (*data).keyboard_focus.or((*data).hover);
                    match vk {
                        VK_ESCAPE | VK_TAB => {
                            let parent = (*data).parent;
                            (*data).dismissed_by_action = true;
                            DestroyWindow(hwnd);
                            SetForegroundWindow(parent);
                            return 0;
                        }
                        VK_DOWN => {
                            let next = next_target(&targets, current, true);
                            (*data).keyboard_focus = next;
                            (*data).hover = next;
                            InvalidateRect(hwnd, null(), 0);
                            return 0;
                        }
                        VK_UP => {
                            let next = next_target(&targets, current, false);
                            (*data).keyboard_focus = next;
                            (*data).hover = next;
                            InvalidateRect(hwnd, null(), 0);
                            return 0;
                        }
                        VK_HOME => {
                            let next = targets.first().copied();
                            (*data).keyboard_focus = next;
                            (*data).hover = next;
                            InvalidateRect(hwnd, null(), 0);
                            return 0;
                        }
                        VK_END => {
                            let next = targets.last().copied();
                            (*data).keyboard_focus = next;
                            (*data).hover = next;
                            InvalidateRect(hwnd, null(), 0);
                            return 0;
                        }
                        VK_RETURN | VK_SPACE => {
                            if let Some(target) = current {
                                activate_target(hwnd, target);
                            }
                            return 0;
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
        }
        DefWindowProcW(hwnd, message, wparam, lparam)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_help_spec(with_strip: bool, strip_has_action: bool) -> PopupMenuSpec {
        PopupMenuSpec {
            width_logical: 248.0,
            status_strip: with_strip.then(|| StatusStripSpec {
                tone: BarStatusTone::Warning,
                label: "127.0.0.1:54321".into(),
                monospace: true,
                action: strip_has_action.then(|| StripActionSpec {
                    id: "help_copy_ai_devtools_url".into(),
                    label: "复制".into(),
                }),
            }),
            entries: vec![
                MenuEntry::Item {
                    id: "help_devtools".into(),
                    icon: MenuIcon::DevTools,
                    label: "打开 DevTools".into(),
                    tail: None,
                    tail_monospace: false,
                    enabled: true,
                },
                MenuEntry::Item {
                    id: "help_disable_ai_devtools".into(),
                    icon: MenuIcon::Power,
                    label: "关闭 AI 远程调试".into(),
                    tail: None,
                    tail_monospace: false,
                    enabled: true,
                },
                MenuEntry::Separator,
                MenuEntry::Item {
                    id: "help_about".into(),
                    icon: MenuIcon::Info,
                    label: "关于 Elves".into(),
                    tail: Some("v1.0.0".into()),
                    tail_monospace: true,
                    enabled: true,
                },
            ],
        }
    }

    #[test]
    fn menu_items_maintain_uniform_32px_height_and_non_ambiguous_strip_hit_test() {
        let spec = sample_help_spec(true, true);
        let layout = compute_layout(&spec, 1.0, 28);
        assert_eq!(layout.width, 248);
        // 所有普通菜单项严格 32px 等高（DESIGN.md 54.1），分隔线 9px。
        assert_eq!(layout.entry_rects[0].bottom - layout.entry_rects[0].top, 32);
        assert_eq!(layout.entry_rects[1].bottom - layout.entry_rects[1].top, 32);
        assert_eq!(layout.entry_rects[2].bottom - layout.entry_rects[2].top, 9);
        assert_eq!(layout.entry_rects[3].bottom - layout.entry_rects[3].top, 32);

        // 状态条左侧文字区点击不触发操作，仅右侧独立按钮命中 StripAction（DESIGN.md 61）。
        let strip = layout.strip_rect.as_ref().unwrap();
        let btn = layout.strip_btn_rect.as_ref().unwrap();
        assert_eq!(
            hit_test(
                &spec,
                &layout,
                strip.left + 12,
                (strip.top + strip.bottom) / 2
            ),
            None
        );
        assert_eq!(
            hit_test(
                &spec,
                &layout,
                (btn.left + btn.right) / 2,
                (btn.top + btn.bottom) / 2
            ),
            Some(HitTarget::StripAction)
        );
        // 分隔线不命中，普通项命中各自索引。
        assert_eq!(
            hit_test(
                &spec,
                &layout,
                40,
                (layout.entry_rects[2].top + layout.entry_rects[2].bottom) / 2
            ),
            None
        );
        assert_eq!(
            hit_test(
                &spec,
                &layout,
                40,
                (layout.entry_rects[3].top + layout.entry_rects[3].bottom) / 2
            ),
            Some(HitTarget::Item(3))
        );
    }

    #[test]
    fn keyboard_navigation_cycles_enabled_targets_and_skips_separators_and_disabled() {
        let mut spec = sample_help_spec(true, true);
        if let MenuEntry::Item { enabled, .. } = &mut spec.entries[1] {
            *enabled = false;
        }
        let targets = interactive_targets(&spec);
        assert_eq!(
            targets,
            vec![
                HitTarget::StripAction,
                HitTarget::Item(0),
                HitTarget::Item(3)
            ]
        );
        assert_eq!(
            next_target(&targets, None, true),
            Some(HitTarget::StripAction)
        );
        assert_eq!(next_target(&targets, None, false), Some(HitTarget::Item(3)));
        assert_eq!(
            next_target(&targets, Some(HitTarget::Item(3)), true),
            Some(HitTarget::StripAction)
        );
        assert_eq!(
            next_target(&targets, Some(HitTarget::StripAction), false),
            Some(HitTarget::Item(3))
        );
    }

    #[test]
    fn popup_origin_clamps_horizontally_and_flips_upward_near_bottom_edge() {
        let work = LayoutBox {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1040,
        };
        assert_eq!(
            clamp_popup_origin(136, 38, 0, 248, 160, work.clone()),
            (136, 38)
        );
        // 靠右越界时向左贴合工作区右缘
        assert_eq!(
            clamp_popup_origin(1800, 38, 0, 248, 160, work.clone()),
            (1672, 38)
        );
        // 靠底越界时向上翻转至锚点上方
        assert_eq!(
            clamp_popup_origin(136, 980, 944, 248, 160, work),
            (136, 784)
        );
    }

    #[test]
    fn palette_adapts_cleanly_to_light_and_dark_titlebar_themes() {
        let light =
            MenuPalette::from_titlebar(&crate::appearance::AppBarAppearance::new(false).theme);
        let dark =
            MenuPalette::from_titlebar(&crate::appearance::AppBarAppearance::new(true).theme);
        assert!(!light.dark);
        assert!(dark.dark);
        assert!(light.bg[0] > 240 && light.fg[0] < 40);
        assert!(dark.bg[0] < 60 && dark.fg[0] > 220);
    }

    #[test]
    fn ui_font_avoids_gdi_fontlink_cjk_inflation_at_menu_sizes() {
        let ui_face = crate::app_bar::ui_font_face();
        assert!(!ui_face.is_null());
        let font_11 = create_font(11.0, 1.0, ui_face);
        let font_12 = create_font(12.0, 1.0, ui_face);
        let font_13 = create_font(13.0, 1.0, ui_face);
        assert!(!font_11.is_null() && !font_12.is_null() && !font_13.is_null());
        unsafe {
            let w11 = measure_text_width(font_11, "打开");
            let w12 = measure_text_width(font_12, "打开");
            let w13 = measure_text_width(font_13, "打开");
            let tail11 = measure_text_width(font_11, "仅本次");
            let tail13 = measure_text_width(font_13, "仅本次");
            DeleteObject(font_11);
            DeleteObject(font_12);
            DeleteObject(font_13);

            assert!(
                w11 > 0 && w11 < w12 && w12 < w13,
                "11/12/13px 中文字体宽度应严格单调递增，实际 w11={w11}, w12={w12}, w13={w13}"
            );
            assert!(
                w13 <= 28,
                "13px 菜单主文字 2 个汉字宽应接近 26px（13px/字），不得触发 Segoe UI FontLink 放大至 32px（16px/字），实际 w13={w13}"
            );
            assert!(
                tail11 < tail13,
                "11px 尾部提示文字应明显小于 13px 主菜单文字，实际 tail11={tail11}, tail13={tail13}"
            );
        }
    }

    #[test]
    fn draw_round_rect_renders_filled_bordered_and_hollow_modes() {
        let base_rgb = [10, 20, 30];
        let fill_rgb = [40, 120, 200];
        let border_rgb = [220, 50, 60];
        let rect = LayoutBox {
            left: 2,
            top: 2,
            right: 14,
            bottom: 14,
        };
        let cases = [
            ("fill_only", Some(fill_rgb), None, fill_rgb, fill_rgb),
            (
                "fill_and_border",
                Some(fill_rgb),
                Some(border_rgb),
                fill_rgb,
                border_rgb,
            ),
            (
                "hollow_border",
                None,
                Some(border_rgb),
                base_rgb,
                border_rgb,
            ),
        ];
        unsafe {
            let screen = GetDC(null_mut());
            assert!(!screen.is_null());
            let memory = CreateCompatibleDC(screen);
            assert!(!memory.is_null());
            let mut bmi: BITMAPINFO = std::mem::zeroed();
            bmi.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
            bmi.bmiHeader.biWidth = 16;
            bmi.bmiHeader.biHeight = -16;
            bmi.bmiHeader.biPlanes = 1;
            bmi.bmiHeader.biBitCount = 32;
            bmi.bmiHeader.biCompression = BI_RGB;
            let mut bits = null_mut();
            let bitmap = CreateDIBSection(screen, &bmi, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
            assert!(!bitmap.is_null() && !bits.is_null());
            let old_bmp = SelectObject(memory, bitmap);
            let bg_brush = CreateSolidBrush(color(base_rgb));
            let full = RECT {
                left: 0,
                top: 0,
                right: 16,
                bottom: 16,
            };
            let pixel = |x: usize, y: usize| -> [u8; 3] {
                let ptr = (bits as *const u8).add((y * 16 + x) * 4);
                [*ptr.add(2), *ptr.add(1), *ptr]
            };
            for (name, fill, border, expected_center, expected_edge) in cases {
                FillRect(memory, &full, bg_brush);
                let before_brush = GetCurrentObject(memory, OBJ_BRUSH as u32);
                let before_pen = GetCurrentObject(memory, OBJ_PEN as u32);
                draw_round_rect(memory, &rect, 2, fill, border);
                assert_eq!(
                    GetCurrentObject(memory, OBJ_BRUSH as u32),
                    before_brush,
                    "{name}"
                );
                assert_eq!(
                    GetCurrentObject(memory, OBJ_PEN as u32),
                    before_pen,
                    "{name}"
                );
                assert_eq!(pixel(8, 8), expected_center, "{name} center");
                assert_eq!(pixel(8, 2), expected_edge, "{name} edge");
            }
            DeleteObject(bg_brush);
            SelectObject(memory, old_bmp);
            DeleteObject(bitmap);
            DeleteDC(memory);
            ReleaseDC(null_mut(), screen);
        }
    }
}
