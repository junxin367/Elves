//! 桌面客户端主窗口、独立会话/文件预览窗口与独立代理管理器窗口共享的几何状态持久化与恢复原语（OPT-019）。

use std::path::Path;

use anyhow::{Context, bail};
use serde::{Deserialize, Serialize};

const MAX_WINDOW_STATE_FILE_BYTES: usize = 32 * 1024;
const MAX_LOGICAL_WIDTH: f64 = 7680.0;
const MAX_LOGICAL_HEIGHT: f64 = 4320.0;
const CASCADE_STEP_LOGICAL_PX: f64 = 28.0;
const CASCADE_OVERLAP_THRESHOLD_LOGICAL_PX: f64 = 16.0;
const MAX_CASCADE_STEPS: usize = 16;

/// 桌面窗口逻辑尺寸、物理坐标与最大化状态。
/// `width` / `height` 使用客户区逻辑像素，`x` / `y` 使用虚拟屏幕物理像素，
/// 最大化状态与普通还原尺寸分开保留，避免将最大化边界覆写为普通窗口大小。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WindowState {
    pub width: f64,
    pub height: f64,
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub maximized: bool,
}

impl WindowState {
    pub const fn with_default_size(width: f64, height: f64) -> Self {
        Self {
            width,
            height,
            x: None,
            y: None,
            maximized: false,
        }
    }
}

impl Default for WindowState {
    fn default() -> Self {
        Self::with_default_size(
            WindowBoundsConstraints::ELVES_CLIENT.default_width,
            WindowBoundsConstraints::ELVES_CLIENT.default_height,
        )
    }
}

/// 不同桌面窗口类型的最小与默认逻辑尺寸约束。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WindowBoundsConstraints {
    pub min_width: f64,
    pub min_height: f64,
    pub default_width: f64,
    pub default_height: f64,
}

impl WindowBoundsConstraints {
    /// Elves 主窗口、独立会话窗口与独立文件预览窗口的共享尺寸约束。
    pub const ELVES_CLIENT: Self = Self {
        min_width: 520.0,
        min_height: 420.0,
        default_width: 1280.0,
        default_height: 860.0,
    };

    /// 独立代理管理器窗口尺寸约束（与 `apps/elves-manager/src-tauri/tauri.conf.json` 对齐）。
    pub const ELVES_MANAGER: Self = Self {
        min_width: 900.0,
        min_height: 640.0,
        default_width: 1180.0,
        default_height: 820.0,
    };
}

/// 单个显示器的物理像素区域与 DPI 缩放比。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MonitorRect {
    pub left: i32,
    pub top: i32,
    pub width: u32,
    pub height: u32,
    pub scale: f64,
}

impl From<(i32, i32, u32, u32, f64)> for MonitorRect {
    fn from((left, top, width, height, scale): (i32, i32, u32, u32, f64)) -> Self {
        Self {
            left,
            top,
            width,
            height,
            scale,
        }
    }
}

/// 经显示器边界与 DPI 换算后的窗口恢复物理像素几何。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RestoreGeometry {
    pub width: u32,
    pub height: u32,
    pub position: Option<(i32, i32)>,
    pub scale: f64,
}

fn find_target_monitor(monitors: &[MonitorRect], position: (i32, i32)) -> Option<&MonitorRect> {
    let (x, y) = position;
    monitors.iter().find(|monitor| {
        // 至少保留 80×40 物理像素操作区（含 36px 标题栏）；显示器移除后不再沿用旧位置。
        i64::from(x) + 80 > i64::from(monitor.left)
            && i64::from(x) < i64::from(monitor.left) + i64::from(monitor.width) - 80
            && i64::from(y) >= i64::from(monitor.top)
            && i64::from(y) < i64::from(monitor.top) + i64::from(monitor.height) - 40
    })
}

fn clamp_position_to_monitor(
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    monitor: &MonitorRect,
) -> (i32, i32) {
    let min_x = i64::from(monitor.left);
    let max_x = min_x + i64::from(monitor.width.saturating_sub(width));
    let min_y = i64::from(monitor.top);
    let max_y = min_y + i64::from(monitor.height.saturating_sub(height));
    (
        i64::from(x).clamp(min_x, max_x) as i32,
        i64::from(y).clamp(min_y, max_y) as i32,
    )
}

/// 根据保存的逻辑尺寸与物理位置，结合当前可用显示器与 DPI 计算安全恢复几何。
/// 同屏且原窗口完整可见时逐像素保持不变；超出屏幕时缩小并平移至可见；显示器已移除时退回居中。
pub fn restore_geometry(
    state: &WindowState,
    monitors: &[MonitorRect],
    fallback_scale: f64,
    constraints: WindowBoundsConstraints,
) -> RestoreGeometry {
    // 用户要求保持关闭前的逻辑大小和位置；仅原位置不可见或当前显示器无法完整容纳时才调整。
    let logical_width = if state.width.is_finite() {
        state.width.clamp(constraints.min_width, MAX_LOGICAL_WIDTH)
    } else {
        constraints.default_width
    };
    let logical_height = if state.height.is_finite() {
        state
            .height
            .clamp(constraints.min_height, MAX_LOGICAL_HEIGHT)
    } else {
        constraints.default_height
    };
    let saved_position = state.x.zip(state.y);
    let target = saved_position.and_then(|pos| find_target_monitor(monitors, pos));
    let scale = target
        .map(|monitor| monitor.scale)
        .filter(|scale| scale.is_finite() && *scale > 0.0)
        .unwrap_or(if fallback_scale.is_finite() && fallback_scale > 0.0 {
            fallback_scale
        } else {
            1.0
        });
    let dimension = |logical: f64, minimum: f64, monitor_limit: Option<u32>| {
        let minimum = (minimum * scale).round().max(1.0) as u32;
        let maximum = monitor_limit.unwrap_or(u32::MAX).max(minimum);
        ((logical * scale).round() as u32).clamp(minimum, maximum)
    };
    let width = dimension(
        logical_width,
        constraints.min_width,
        target.map(|monitor| monitor.width),
    );
    let height = dimension(
        logical_height,
        constraints.min_height,
        target.map(|monitor| monitor.height),
    );
    let position = target.map(|monitor| {
        let (saved_x, saved_y) = saved_position.unwrap();
        // 尺寸超出当前显示器时只平移必要的距离；同屏且原本完整可见时数值保持逐像素不变。
        clamp_position_to_monitor(saved_x, saved_y, width, height, monitor)
    });
    RestoreGeometry {
        width,
        height,
        position,
        scale,
    }
}

/// OPT-019（用户确认）：单开独立窗口逐像素恢复记忆位置；同时打开多个非最大化同类独立窗口且目标位置附近已有
/// 同类窗口（距离小于 16 逻辑像素）时，按 +28 逻辑像素步长阶梯错位并钳制到所属显示器边界内，避免完全重合遮挡。
pub fn cascade_window_position(
    mut geometry: RestoreGeometry,
    existing_positions: &[(i32, i32)],
    monitors: &[MonitorRect],
) -> RestoreGeometry {
    let Some((start_x, start_y)) = geometry.position else {
        return geometry;
    };
    if existing_positions.is_empty() {
        return geometry;
    }
    let scale = if geometry.scale.is_finite() && geometry.scale > 0.0 {
        geometry.scale
    } else {
        1.0
    };
    let threshold = (CASCADE_OVERLAP_THRESHOLD_LOGICAL_PX * scale)
        .round()
        .max(12.0) as i32;
    let step = (CASCADE_STEP_LOGICAL_PX * scale).round().max(16.0) as i32;
    let overlaps = |x: i32, y: i32| {
        existing_positions.iter().any(|&(ex, ey)| {
            i64::from(ex).abs_diff(i64::from(x)) < threshold as u64
                && i64::from(ey).abs_diff(i64::from(y)) < threshold as u64
        })
    };
    if !overlaps(start_x, start_y) {
        return geometry;
    }
    let target_monitor = find_target_monitor(monitors, (start_x, start_y)).copied();
    let mut x = start_x;
    let mut y = start_y;
    let mut wrap_round = 0i32;
    for _ in 0..MAX_CASCADE_STEPS {
        let next_raw_x = x.saturating_add(step);
        let next_raw_y = y.saturating_add(step);
        let (mut next_x, mut next_y) = if let Some(ref monitor) = target_monitor {
            clamp_position_to_monitor(
                next_raw_x,
                next_raw_y,
                geometry.width,
                geometry.height,
                monitor,
            )
        } else {
            (next_raw_x, next_raw_y)
        };
        // 触达显示器右下角被夹死时，绕回同屏左上角安全位继续尝试找空位。
        if let Some(ref monitor) = target_monitor
            && next_x == x
            && next_y == y
        {
            wrap_round = wrap_round.saturating_add(1);
            let wrapped_x = monitor.left.saturating_add(step.saturating_mul(wrap_round));
            let wrapped_y = monitor.top.saturating_add(step);
            (next_x, next_y) = clamp_position_to_monitor(
                wrapped_x,
                wrapped_y,
                geometry.width,
                geometry.height,
                monitor,
            );
        }
        x = next_x;
        y = next_y;
        if !overlaps(x, y) {
            break;
        }
    }
    geometry.position = Some((x, y));
    geometry
}

/// 桌面窗口后端适配抽象（供 `elves` 的 `tauri::Window` 与 `elves-manager` 的 `tauri::WebviewWindow` 共用），
/// 将窗口采样、显示器枚举、多开阶梯错位与跨屏防 DPI 二次缩放的恢复顺序收口到唯一实现。
pub trait NativeWindowAdapter {
    type Error;

    fn is_minimized(&self) -> bool;
    fn is_maximized(&self) -> bool;
    fn is_fullscreen(&self) -> bool {
        false
    }
    fn physical_inner_size(&self) -> Option<(u32, u32)>;
    fn scale_factor(&self) -> Option<f64>;
    fn outer_position(&self) -> Option<(i32, i32)>;
    fn hwnd_raw(&self) -> isize;
    fn available_monitors(&self) -> Vec<MonitorRect>;
    fn current_monitor(&self) -> Option<MonitorRect>;
    fn set_physical_position(&self, x: i32, y: i32) -> Result<(), Self::Error>;
    fn set_physical_size(&self, width: u32, height: u32) -> Result<(), Self::Error>;
    fn center_window(&self) -> Result<(), Self::Error>;
    fn maximize_window(&self) -> Result<(), Self::Error>;
}

/// 从任意 `NativeWindowAdapter` 采集当前几何并按约束更新 `WindowState`。
pub fn sample_native_window<W: NativeWindowAdapter>(
    window: &W,
    target: &mut WindowState,
    constraints: WindowBoundsConstraints,
) {
    apply_window_snapshot(
        target,
        WindowSnapshot {
            minimized: window.is_minimized(),
            maximized: window.is_maximized(),
            fullscreen: window.is_fullscreen(),
            physical_size: window.physical_inner_size(),
            scale_factor: window.scale_factor(),
            outer_position: window.outer_position(),
            hwnd_raw: window.hwnd_raw(),
        },
        constraints,
    );
}

/// 将 `WindowState` 经多屏边界、DPI 换算与多开阶梯错位后应用到原生窗口：
/// 有目标坐标时先定位到目标显示器再设物理尺寸，避免从不同缩放比主屏跨屏移动时被 `WM_DPICHANGED` 二次缩放。
pub fn apply_restored_window_geometry<W: NativeWindowAdapter>(
    window: &W,
    state: &WindowState,
    existing_positions: &[(i32, i32)],
    constraints: WindowBoundsConstraints,
) -> Result<(), W::Error> {
    let monitors = window.available_monitors();
    let fallback_scale = window.scale_factor().unwrap_or(1.0);
    let mut geometry = restore_geometry(state, &monitors, fallback_scale, constraints);
    if !state.maximized && geometry.position.is_none() && !existing_positions.is_empty() {
        let anchor_monitor = window
            .current_monitor()
            .or_else(|| monitors.first().copied());
        if let Some(monitor) = anchor_monitor {
            let center_x = monitor.left + (monitor.width.saturating_sub(geometry.width) / 2) as i32;
            let center_y =
                monitor.top + (monitor.height.saturating_sub(geometry.height) / 2) as i32;
            geometry.position = Some((center_x, center_y));
        }
    }
    if !state.maximized {
        geometry = cascade_window_position(geometry, existing_positions, &monitors);
    }
    if let Some((x, y)) = geometry.position {
        window.set_physical_position(x, y)?;
        window.set_physical_size(geometry.width, geometry.height)?;
    } else {
        window.set_physical_size(geometry.width, geometry.height)?;
        window.center_window()?;
    }
    if state.maximized {
        window.maximize_window()?;
    }
    Ok(())
}

/// 为 Tauri 2 窗口类型（`tauri::Window` / `tauri::WebviewWindow`）生成 `NativeWindowAdapter` 包装，
/// 避免各桌面端壳各自复制显示器转换、采样与恢复样板代码。
#[macro_export]
macro_rules! define_tauri_window_adapter {
    ($wrapper:ident, $inner:ty, $hwnd_fn:path) => {
        struct $wrapper<'a>(&'a $inner);

        impl $wrapper<'_> {
            fn monitor_to_rect(monitor: &tauri::Monitor) -> $crate::window_state::MonitorRect {
                let position = monitor.position();
                let size = monitor.size();
                $crate::window_state::MonitorRect {
                    left: position.x,
                    top: position.y,
                    width: size.width,
                    height: size.height,
                    scale: monitor.scale_factor(),
                }
            }
        }

        impl $crate::window_state::NativeWindowAdapter for $wrapper<'_> {
            type Error = tauri::Error;

            fn is_minimized(&self) -> bool {
                self.0.is_minimized().unwrap_or(false)
            }

            fn is_maximized(&self) -> bool {
                self.0.is_maximized().unwrap_or(false)
            }

            fn is_fullscreen(&self) -> bool {
                self.0.is_fullscreen().unwrap_or(false)
            }

            fn physical_inner_size(&self) -> Option<(u32, u32)> {
                self.0.inner_size().ok().map(|s| (s.width, s.height))
            }

            fn scale_factor(&self) -> Option<f64> {
                self.0.scale_factor().ok()
            }

            fn outer_position(&self) -> Option<(i32, i32)> {
                self.0.outer_position().ok().map(|p| (p.x, p.y))
            }

            fn hwnd_raw(&self) -> isize {
                $hwnd_fn(self.0)
            }

            fn available_monitors(&self) -> Vec<$crate::window_state::MonitorRect> {
                self.0
                    .available_monitors()
                    .unwrap_or_default()
                    .iter()
                    .map(Self::monitor_to_rect)
                    .collect()
            }

            fn current_monitor(&self) -> Option<$crate::window_state::MonitorRect> {
                self.0
                    .current_monitor()
                    .ok()
                    .flatten()
                    .as_ref()
                    .map(Self::monitor_to_rect)
            }

            fn set_physical_position(&self, x: i32, y: i32) -> Result<(), Self::Error> {
                self.0.set_position(tauri::PhysicalPosition::new(x, y))
            }

            fn set_physical_size(&self, width: u32, height: u32) -> Result<(), Self::Error> {
                self.0.set_size(tauri::PhysicalSize::new(width, height))
            }

            fn center_window(&self) -> Result<(), Self::Error> {
                self.0.center()
            }

            fn maximize_window(&self) -> Result<(), Self::Error> {
                self.0.maximize()
            }
        }
    };
}

/// 窗口运行期实时采样输入，供各桌面壳（`elves` 与 `elves-manager`）统一交由 `apply_window_snapshot` 处理。
#[derive(Clone, Copy, Debug)]
pub struct WindowSnapshot {
    pub minimized: bool,
    pub maximized: bool,
    pub fullscreen: bool,
    pub physical_size: Option<(u32, u32)>,
    pub scale_factor: Option<f64>,
    pub outer_position: Option<(i32, i32)>,
    pub hwnd_raw: isize,
}

/// 统一从实时窗口采样更新 `WindowState`（内部自动换算逻辑尺寸并在最大化缺坐标时调用 Win32 还原坐标兜底）：
/// macOS 绿灯原生 Spaces 全屏（`fullscreen = true` 且 `maximized = false`）期间跳过采样，避免全屏分辨率覆盖用户普通浮动窗口尺寸与位置。
pub fn apply_window_snapshot(
    state: &mut WindowState,
    snapshot: WindowSnapshot,
    constraints: WindowBoundsConstraints,
) {
    if snapshot.fullscreen {
        return;
    }
    let logical_size = if !snapshot.minimized && !snapshot.maximized {
        snapshot
            .physical_size
            .zip(snapshot.scale_factor)
            .filter(|&(_, scale)| scale.is_finite() && scale > 0.0)
            .map(|((w, h), scale)| (f64::from(w) / scale, f64::from(h) / scale))
    } else {
        None
    };
    let normal_fallback =
        if !snapshot.minimized && snapshot.maximized && (state.x.is_none() || state.y.is_none()) {
            capture_win32_normal_outer_position(snapshot.hwnd_raw)
        } else {
            None
        };
    apply_live_window_sample(
        state,
        snapshot.minimized,
        snapshot.maximized,
        logical_size,
        snapshot.outer_position,
        normal_fallback,
        constraints,
    );
}

/// 根据实时窗口事件采样更新内存中的 `WindowState`：
/// - 最小化时跳过覆盖（防止 Windows 最小化 `-32000` 坐标与 `0×0` 尺寸污染保存状态）；
/// - 非最大化时同步记录合法客户区逻辑宽高与物理外框坐标；
/// - 最大化时仅更新 `maximized = true`，保留既有普通还原宽高；若尚未记录过还原坐标，用 Win32 还原坐标兜底。
pub fn apply_live_window_sample(
    state: &mut WindowState,
    minimized: bool,
    maximized: bool,
    logical_size: Option<(f64, f64)>,
    outer_position: Option<(i32, i32)>,
    normal_position_fallback: Option<(i32, i32)>,
    constraints: WindowBoundsConstraints,
) {
    if minimized {
        return;
    }
    state.maximized = maximized;
    if !maximized {
        if let Some((width, height)) = logical_size
            && width.is_finite()
            && height.is_finite()
            && width >= constraints.min_width
            && height >= constraints.min_height
        {
            state.width = width;
            state.height = height;
        }
        if let Some((x, y)) = outer_position {
            state.x = Some(x);
            state.y = Some(y);
        }
    } else if (state.x.is_none() || state.y.is_none())
        && let Some((x, y)) = normal_position_fallback
    {
        state.x = Some(x);
        state.y = Some(y);
    }
}

/// 将 Win32 `WINDOWPLACEMENT.rcNormalPosition`（工作区坐标）换算为虚拟屏幕物理坐标。
/// 当任务栏停靠在屏幕左侧或顶部时，`rcWork` 相对 `rcMonitor` 存在正偏移，须补回差值。
pub fn normal_position_from_workspace_rect(
    normal_left: i32,
    normal_top: i32,
    monitor_left: i32,
    monitor_top: i32,
    work_left: i32,
    work_top: i32,
) -> (i32, i32) {
    let offset_x = work_left.saturating_sub(monitor_left);
    let offset_y = work_top.saturating_sub(monitor_top);
    (
        normal_left.saturating_add(offset_x),
        normal_top.saturating_add(offset_y),
    )
}

/// 在 Windows 上读取窗口最大化前的物理还原位置（外框左上角），用于初始最大化或贴边最大化且尚未采样普通坐标时的兜底。
#[cfg(windows)]
pub fn capture_win32_normal_outer_position(hwnd_raw: isize) -> Option<(i32, i32)> {
    use core::ffi::c_void;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromWindow,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetWindowPlacement, WINDOWPLACEMENT};

    if hwnd_raw == 0 {
        return None;
    }
    let hwnd = HWND(hwnd_raw as *mut c_void);
    let mut placement = WINDOWPLACEMENT {
        length: std::mem::size_of::<WINDOWPLACEMENT>() as u32,
        ..Default::default()
    };
    unsafe { GetWindowPlacement(hwnd, &mut placement).ok()? };
    let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    let (monitor_left, monitor_top, work_left, work_top) =
        if !monitor.is_invalid() && unsafe { GetMonitorInfoW(monitor, &mut info).as_bool() } {
            (
                info.rcMonitor.left,
                info.rcMonitor.top,
                info.rcWork.left,
                info.rcWork.top,
            )
        } else {
            (0, 0, 0, 0)
        };
    Some(normal_position_from_workspace_rect(
        placement.rcNormalPosition.left,
        placement.rcNormalPosition.top,
        monitor_left,
        monitor_top,
        work_left,
        work_top,
    ))
}

#[cfg(not(windows))]
pub fn capture_win32_normal_outer_position(_hwnd_raw: isize) -> Option<(i32, i32)> {
    None
}

/// 读取独立窗口状态 JSON 文件；文件不存在时返回 `default_state`，损坏或超限时报错而不静默覆盖。
pub fn load_window_state_file(
    path: &Path,
    default_state: WindowState,
) -> anyhow::Result<WindowState> {
    match std::fs::read(path) {
        Ok(bytes) => {
            if bytes.len() > MAX_WINDOW_STATE_FILE_BYTES {
                bail!("窗口状态文件过大。");
            }
            serde_json::from_slice(&bytes).context("窗口状态文件损坏。")
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(default_state),
        Err(error) => Err(error).context("无法读取窗口状态文件。"),
    }
}

/// 原子保存独立窗口状态 JSON 文件（复用 `crate::settings::atomic_write`）。
pub fn save_window_state_file(path: &Path, state: &WindowState) -> anyhow::Result<()> {
    let mut bytes = serde_json::to_vec_pretty(state)?;
    bytes.push(b'\n');
    crate::settings::atomic_write(path, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restore_geometry_enforces_client_and_manager_constraints() {
        let monitor = MonitorRect::from((0, 0, 1920, 1080, 1.0));
        let tiny = WindowState {
            width: 300.0,
            height: 200.0,
            x: Some(120),
            y: Some(80),
            maximized: false,
        };
        let client = restore_geometry(
            &tiny,
            &[monitor],
            1.0,
            WindowBoundsConstraints::ELVES_CLIENT,
        );
        assert_eq!((client.width, client.height), (520, 420));
        assert_eq!(client.position, Some((120, 80)));

        let manager = restore_geometry(
            &tiny,
            &[monitor],
            1.0,
            WindowBoundsConstraints::ELVES_MANAGER,
        );
        assert_eq!((manager.width, manager.height), (900, 640));
        assert_eq!(manager.position, Some((120, 80)));
    }

    #[test]
    fn restore_geometry_handles_dpi_change_and_removed_monitor() {
        let state = WindowState {
            width: 1000.0,
            height: 800.0,
            x: Some(2000),
            y: Some(100),
            maximized: false,
        };
        let secondary = MonitorRect::from((1920, 0, 2560, 1440, 1.5));
        let on_secondary = restore_geometry(
            &state,
            &[secondary],
            1.0,
            WindowBoundsConstraints::ELVES_CLIENT,
        );
        assert_eq!(
            on_secondary,
            RestoreGeometry {
                width: 1500,
                height: 1200,
                position: Some((2000, 100)),
                scale: 1.5,
            }
        );

        let primary_only = MonitorRect::from((0, 0, 1920, 1080, 1.0));
        let detached = restore_geometry(
            &state,
            &[primary_only],
            1.25,
            WindowBoundsConstraints::ELVES_CLIENT,
        );
        assert_eq!(detached.position, None);
        assert_eq!((detached.width, detached.height), (1250, 1000));
    }

    #[test]
    fn cascade_window_position_preserves_single_open_and_offsets_overlapping_windows() {
        let monitor = MonitorRect::from((0, 0, 1920, 1080, 1.0));
        let base = RestoreGeometry {
            width: 1000,
            height: 700,
            position: Some((100, 80)),
            scale: 1.0,
        };
        // 单开或已有窗口不在同一位置附近时逐像素不变。
        assert_eq!(
            cascade_window_position(base, &[], &[monitor]).position,
            Some((100, 80))
        );
        assert_eq!(
            cascade_window_position(base, &[(400, 300)], &[monitor]).position,
            Some((100, 80))
        );

        // 存在同位置窗口时按 +28px 阶梯错位，连续多开递增错位。
        let second = cascade_window_position(base, &[(100, 80)], &[monitor]);
        assert_eq!(second.position, Some((128, 108)));
        let third = cascade_window_position(base, &[(100, 80), (128, 108)], &[monitor]);
        assert_eq!(third.position, Some((156, 136)));

        // 高 DPI（1.5x）按 28 * 1.5 = 42 物理像素步进。
        let hidpi_monitor = MonitorRect::from((0, 0, 2880, 1620, 1.5));
        let hidpi_base = RestoreGeometry {
            width: 1500,
            height: 1050,
            position: Some((100, 80)),
            scale: 1.5,
        };
        let hidpi_second = cascade_window_position(hidpi_base, &[(100, 80)], &[hidpi_monitor]);
        assert_eq!(hidpi_second.position, Some((142, 122)));

        // 位于右下角边界时绕回屏内安全区且不越界。
        let corner = RestoreGeometry {
            width: 1000,
            height: 700,
            position: Some((920, 380)),
            scale: 1.0,
        };
        let wrapped = cascade_window_position(corner, &[(920, 380)], &[monitor]);
        let (wx, wy) = wrapped.position.unwrap();
        assert!(wx >= 0 && wx + 1000 <= 1920 && wy >= 0 && wy + 700 <= 1080);
        assert_ne!((wx, wy), (920, 380));
    }

    #[test]
    fn apply_live_window_sample_protects_normal_bounds_across_maximize_and_minimize() {
        let mut state = WindowState::with_default_size(1180.0, 820.0);
        // 最小化不污染状态。
        apply_live_window_sample(
            &mut state,
            true,
            false,
            Some((0.0, 0.0)),
            Some((-32000, -32000)),
            None,
            WindowBoundsConstraints::ELVES_MANAGER,
        );
        assert_eq!(state, WindowState::with_default_size(1180.0, 820.0));

        // 首次直接最大化时，用 Win32 normal position 兜底记录坐标但不覆盖普通逻辑宽高。
        apply_live_window_sample(
            &mut state,
            false,
            true,
            Some((1920.0, 1080.0)),
            Some((-8, -8)),
            Some((240, 120)),
            WindowBoundsConstraints::ELVES_MANAGER,
        );
        assert!(state.maximized);
        assert_eq!((state.width, state.height), (1180.0, 820.0));
        assert_eq!((state.x, state.y), (Some(240), Some(120)));

        // 还原为普通大小后正常记录新尺寸与位置；随后再次最大化不覆写已保存的普通尺寸与位置。
        apply_live_window_sample(
            &mut state,
            false,
            false,
            Some((1040.0, 720.0)),
            Some((310, 160)),
            None,
            WindowBoundsConstraints::ELVES_MANAGER,
        );
        assert!(!state.maximized);
        assert_eq!((state.width, state.height), (1040.0, 720.0));
        assert_eq!((state.x, state.y), (Some(310), Some(160)));

        apply_live_window_sample(
            &mut state,
            false,
            true,
            Some((1920.0, 1080.0)),
            Some((0, 0)),
            Some((999, 999)),
            WindowBoundsConstraints::ELVES_MANAGER,
        );
        assert!(state.maximized);
        assert_eq!((state.width, state.height), (1040.0, 720.0));
        assert_eq!((state.x, state.y), (Some(310), Some(160)));

        // macOS 原生全屏（fullscreen=true, maximized=false）不覆写既有普通尺寸、位置与最大化标记。
        let mut mac_state = WindowState {
            width: 1120.0,
            height: 780.0,
            x: Some(180),
            y: Some(90),
            maximized: false,
        };
        apply_window_snapshot(
            &mut mac_state,
            WindowSnapshot {
                minimized: false,
                maximized: false,
                fullscreen: true,
                physical_size: Some((3024, 1964)),
                scale_factor: Some(2.0),
                outer_position: Some((0, 0)),
                hwnd_raw: 0,
            },
            WindowBoundsConstraints::ELVES_CLIENT,
        );
        assert_eq!((mac_state.width, mac_state.height), (1120.0, 780.0));
        assert_eq!((mac_state.x, mac_state.y), (Some(180), Some(90)));
        assert!(!mac_state.maximized);
    }

    #[test]
    fn normal_position_from_workspace_rect_accounts_for_left_and_top_taskbar() {
        assert_eq!(
            normal_position_from_workspace_rect(100, 60, 0, 0, 0, 0),
            (100, 60)
        );
        // 左侧 64px 任务栏 + 顶部 40px 停靠栏。
        assert_eq!(
            normal_position_from_workspace_rect(100, 60, 1920, 0, 1984, 40),
            (164, 100)
        );
    }

    #[test]
    fn window_state_file_round_trips_atomically_and_rejects_corrupt_json() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("manager-window.json");
        let default_state = WindowState::with_default_size(1180.0, 820.0);
        assert_eq!(
            load_window_state_file(&path, default_state.clone()).unwrap(),
            default_state
        );
        let saved = WindowState {
            width: 1024.0,
            height: 768.0,
            x: Some(-1600),
            y: Some(140),
            maximized: true,
        };
        save_window_state_file(&path, &saved).unwrap();
        assert_eq!(
            load_window_state_file(&path, default_state.clone()).unwrap(),
            saved
        );

        std::fs::write(&path, b"{broken").unwrap();
        assert!(load_window_state_file(&path, default_state).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"{broken");
    }
}
