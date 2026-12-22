//! macOS GUI 应用登录 Shell `PATH` 一次性补齐、CLI 候选目录与菜单栏单色模板图标单一事实源。
//!
//! 从 Finder / Dock / Spotlight 启动 `Elves.app` 或 `Elves Proxy Manager.app` 时，
//! `launchd` 仅注入精简默认 `PATH`（`/usr/bin:/bin:/usr/sbin:/sbin`），不包含用户在
//! `~/.zprofile` / `~/.zshrc` 中配置的 Homebrew（`/opt/homebrew/bin`、`/usr/local/bin`）、
//! Node 版本管理器（nvm / fnm / volta / mise / asdf）、Cargo、Bun 及 Antigravity CLI 目录。
//! 若不在单线程进程入口提前补齐 `PATH`：
//! 1. `codex` / `claude` / `agy` 自动探测全部失灵；
//! 2. `#!/usr/bin/env node` 脚本因找不到 `node` 启动即报错 `env: node: No such file or directory`；
//! 3. `rg`（macOS 未随包内置 `rg`）、`git` 以及 MCP 子进程（`npx` / `uvx` / `python3`）均无法定位。

use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

const PATH_START_MARKER: &str = "__ELVES_PATH_START__";
const PATH_END_MARKER: &str = "__ELVES_PATH_END__";
#[cfg(target_os = "macos")]
/// 登录 Shell `PATH` 探测超时上限（1500ms）：防止异常交互式 `.zshrc` 插件阻塞桌面启动，超时自动回退常见静态目录。
const LOGIN_SHELL_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(1500);
const DEFAULT_MACOS_LOGIN_SHELL: &str = "/bin/zsh";

/// macOS 菜单栏状态图标（22pt @2x Retina = 44×44 像素）标准边长。
pub const MACOS_TRAY_TEMPLATE_SIZE: u32 = 44;

/// 解析并校验 Unix 用户登录 Shell 路径：
/// 仅接受绝对路径且实际存在的可执行文件，防止畸形 `SHELL` 环境变量误触发相对路径检索；非法时回退 `/bin/zsh`（不存在则 `/bin/sh`）。
pub fn resolve_unix_login_shell(raw_shell: Option<&OsStr>) -> PathBuf {
    if let Some(candidate) = raw_shell.filter(|value| !value.is_empty()) {
        let path = PathBuf::from(candidate);
        if path.is_absolute() && path.is_file() {
            return path;
        }
    }
    let zsh = PathBuf::from(DEFAULT_MACOS_LOGIN_SHELL);
    if zsh.is_file() {
        return zsh;
    }
    PathBuf::from("/bin/sh")
}

/// 从可能夹带欢迎语/MOTD/插件输出的标准输出中提取哨兵包裹的真实 `PATH` 字符串。
pub fn extract_marked_shell_path(stdout: &str) -> Option<String> {
    let start_idx = stdout.rfind(PATH_START_MARKER)? + PATH_START_MARKER.len();
    let rest = &stdout[start_idx..];
    let end_idx = rest.find(PATH_END_MARKER)?;
    let extracted = rest[..end_idx].trim();
    if extracted.is_empty() {
        return None;
    }
    Some(extracted.to_owned())
}

fn posix_join(base: &Path, relative: &str) -> PathBuf {
    let base_text = base.to_string_lossy();
    let trimmed = base_text.trim_end_matches('/');
    PathBuf::from(format!("{trimmed}/{relative}"))
}

/// 返回 macOS 下高频开发者工具与 CLI（Homebrew / Node 管理器 / Cargo / Bun / Antigravity）的确定性兜底目录顺序。
pub fn macos_cli_fallback_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::with_capacity(19);
    if let Some(home_dir) = home.filter(|p| !p.as_os_str().is_empty()) {
        dirs.push(posix_join(home_dir, ".local/bin"));
        dirs.push(posix_join(home_dir, ".antigravity/antigravity/bin"));
        dirs.push(posix_join(home_dir, ".volta/bin"));
        dirs.push(posix_join(home_dir, ".bun/bin"));
        dirs.push(posix_join(home_dir, ".cargo/bin"));
        dirs.push(posix_join(home_dir, ".local/share/mise/shims"));
        dirs.push(posix_join(home_dir, ".asdf/shims"));
        dirs.push(posix_join(home_dir, ".fnm/current/bin"));
        dirs.push(posix_join(home_dir, ".nvm/current/bin"));
        dirs.push(posix_join(home_dir, ".npm-global/bin"));
    }
    dirs.push(PathBuf::from("/opt/homebrew/bin"));
    dirs.push(PathBuf::from("/opt/homebrew/sbin"));
    dirs.push(PathBuf::from("/usr/local/bin"));
    dirs.push(PathBuf::from("/usr/local/sbin"));
    dirs.push(PathBuf::from(
        "/Applications/Antigravity.app/Contents/Resources/app/bin",
    ));
    dirs.push(PathBuf::from("/usr/bin"));
    dirs.push(PathBuf::from("/bin"));
    dirs.push(PathBuf::from("/usr/sbin"));
    dirs.push(PathBuf::from("/sbin"));
    dirs
}

/// 返回指定命令在 macOS 下的额外绝对候选可执行文件路径（供 `preferences` / `cli_wrapper` 在静态探测中复用）。
pub fn macos_executable_candidates(command: &str, home: Option<&Path>) -> Vec<PathBuf> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    macos_cli_fallback_dirs(home)
        .into_iter()
        .map(|dir| posix_join(&dir, trimmed))
        .collect()
}

fn is_posix_absolute_path(segment: &str) -> bool {
    segment.starts_with('/') && !segment.contains('\0')
}

/// 按“登录 Shell 顺序优先 -> 当前进程已有 `PATH` -> macOS 常见工具兜底目录”合并并去重 POSIX `PATH`（以 `:` 分隔）。
/// 忽略相对路径与空片段，杜绝 `.` 等不安全目录混入 `PATH`；显式按 POSIX `/` 前缀校验以保持跨平台单测语义一致。
pub fn merge_macos_gui_path(
    shell_path: Option<&str>,
    current_path: Option<&OsStr>,
    home: Option<&Path>,
) -> OsString {
    let mut seen = HashSet::<PathBuf>::new();
    let mut ordered = Vec::<PathBuf>::new();
    let mut push_unique = |candidate: PathBuf| {
        let raw = candidate.to_string_lossy();
        if raw.is_empty() || !is_posix_absolute_path(&raw) {
            return;
        }
        if seen.insert(candidate.clone()) {
            ordered.push(candidate);
        }
    };

    if let Some(raw_shell_path) = shell_path {
        for segment in raw_shell_path.split(':') {
            let trimmed = segment.trim();
            if !trimmed.is_empty() {
                push_unique(PathBuf::from(trimmed));
            }
        }
    }
    if let Some(raw_current) = current_path {
        for segment in raw_current.to_string_lossy().split(':') {
            let trimmed = segment.trim();
            if !trimmed.is_empty() {
                push_unique(PathBuf::from(trimmed));
            }
        }
    }
    for fallback in macos_cli_fallback_dirs(home) {
        push_unique(fallback);
    }

    let mut joined = OsString::new();
    for (index, entry) in ordered.iter().enumerate() {
        if index > 0 {
            joined.push(":");
        }
        joined.push(entry.as_os_str());
    }
    joined
}

/// 通过受控无窗口子进程探测用户登录 Shell 的 `PATH`（依次尝试 `-ilc` 覆盖 `.zshrc` 与 `-lc` 覆盖 `.zprofile`）。
#[cfg(target_os = "macos")]
fn probe_login_shell_path(shell: &Path) -> Option<String> {
    let script = format!("printf '{PATH_START_MARKER}%s{PATH_END_MARKER}' \"$PATH\"");
    for flag in ["-ilc", "-lc"] {
        if let Some(found) = run_shell_path_probe(shell, flag, &script) {
            return Some(found);
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn run_shell_path_probe(shell: &Path, mode_flag: &str, script: &str) -> Option<String> {
    use std::io::Read;
    use std::process::Stdio;
    use std::time::Duration;

    let mut command = crate::process::hidden_command(shell);
    command
        .args([mode_flag, script])
        .env("TERM", "dumb")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = command.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stdout.read_to_end(&mut bytes);
        bytes
    });
    let outcome = crate::process::wait_child_with_timeout(
        &mut child,
        LOGIN_SHELL_PROBE_TIMEOUT,
        Duration::from_millis(20),
        true,
        |_| {},
    );
    if !matches!(outcome, crate::process::ChildWaitOutcome::Exited(_)) {
        return None;
    }
    let bytes = reader.join().ok()?;
    extract_marked_shell_path(&String::from_utf8_lossy(&bytes))
}

/// 在 macOS 单线程进程入口一次性补齐当前进程 `PATH`（必须在启动 Tokio / Tauri 多线程运行时前调用）。
/// 非 macOS 平台为零开销空操作。
pub fn hydrate_gui_path_once() {
    #[cfg(target_os = "macos")]
    {
        use std::sync::OnceLock;

        static HYDRATED: OnceLock<()> = OnceLock::new();
        HYDRATED.get_or_init(|| {
            let home = directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf());
            let shell = resolve_unix_login_shell(std::env::var_os("SHELL").as_deref());
            let probed = probe_login_shell_path(&shell);
            let current = std::env::var_os("PATH");
            let merged =
                merge_macos_gui_path(probed.as_deref(), current.as_deref(), home.as_deref());
            if !merged.is_empty() && current.as_deref() != Some(merged.as_os_str()) {
                // SAFETY: 仅在进程 main/entrypoint 单线程初始化阶段（Tokio 与 Tauri 线程创建前）由 OnceLock 执行一次，不存在并发环境变量读写。
                unsafe {
                    std::env::set_var("PATH", &merged);
                }
            }
        });
    }
}

fn point_in_polygon(px: f32, py: f32, poly: &[(f32, f32)]) -> bool {
    let mut inside = false;
    let mut j = poly.len().saturating_sub(1);
    for i in 0..poly.len() {
        let (xi, yi) = poly[i];
        let (xj, yj) = poly[j];
        let intersects = ((yi > py) != (yj > py))
            && (px < (xj - xi) * (py - yi) / ((yj - yi) + f32::EPSILON) + xi);
        if intersects {
            inside = !inside;
        }
        j = i;
    }
    inside
}

/// 生成 macOS 菜单栏 `44×44`（22pt @2x）单色模板 RGBA 像素（纯黑 `#000000` + 分层 Alpha）：
/// 与 `assets/harness/icons/elves-logo.svg` 三片蝶翼（`mark-lower` 0.68 透明叠翼 + `mark-mid` / `mark-upper` 实心）同源，
/// 供 `Elves` 与 `Elves Proxy Manager` 的 `TrayIconBuilder::icon_as_template(true)` 共用，零外部二进制文件耦合。
pub fn macos_tray_template_rgba_44() -> Vec<u8> {
    // 1024×1024 品牌坐标经 0.86 居中缩放（offset = 71.68）后的三片蝶翼折线轮廓点。
    const LOWER_WING: &[(f32, f32)] = &[
        (234.0, 754.0),
        (450.0, 754.0),
        (548.0, 704.0),
        (802.0, 450.0),
        (884.0, 456.0),
        (934.0, 512.0),
        (926.0, 574.0),
        (646.0, 850.0),
        (520.0, 936.0),
        (334.0, 946.0),
        (140.0, 932.0),
        (110.0, 906.0),
        (138.0, 828.0),
        (182.0, 766.0),
    ];
    const MID_WING: &[(f32, f32)] = &[
        (208.0, 432.0),
        (486.0, 432.0),
        (566.0, 448.0),
        (642.0, 512.0),
        (566.0, 576.0),
        (486.0, 592.0),
        (208.0, 592.0),
        (148.0, 566.0),
        (128.0, 512.0),
        (148.0, 458.0),
    ];
    const UPPER_WING: &[(f32, f32)] = &[
        (140.0, 92.0),
        (334.0, 78.0),
        (520.0, 88.0),
        (646.0, 174.0),
        (926.0, 450.0),
        (934.0, 512.0),
        (884.0, 568.0),
        (802.0, 574.0),
        (548.0, 320.0),
        (450.0, 270.0),
        (234.0, 270.0),
        (182.0, 258.0),
        (138.0, 196.0),
        (110.0, 118.0),
    ];

    let size = MACOS_TRAY_TEMPLATE_SIZE as usize;
    let mut rgba = vec![0u8; size * size * 4];
    let scale = 0.86_f32;
    let offset = 512.0_f32 * (1.0 - scale);

    for y in 0..size {
        for x in 0..size {
            let mut alpha_acc = 0.0_f32;
            // 4×4 超采样抗锯齿，保证 22pt Retina 菜单栏边缘平滑锐利。
            for sy in 0..4 {
                for sx in 0..4 {
                    let norm_x = ((x as f32 + (sx as f32 + 0.5) * 0.25) / size as f32) * 1024.0;
                    let norm_y = ((y as f32 + (sy as f32 + 0.5) * 0.25) / size as f32) * 1024.0;
                    let vx = (norm_x - offset) / scale;
                    let vy = (norm_y - offset) / scale;
                    let mut sample_a = 0.0_f32;
                    if point_in_polygon(vx, vy, LOWER_WING) {
                        sample_a = 0.68;
                    }
                    if point_in_polygon(vx, vy, MID_WING) || point_in_polygon(vx, vy, UPPER_WING) {
                        sample_a = 1.0;
                    }
                    alpha_acc += sample_a;
                }
            }
            let alpha = ((alpha_acc / 16.0) * 255.0).round().clamp(0.0, 255.0) as u8;
            let idx = (y * size + x) * 4;
            // RGB 保持纯黑 (0, 0, 0)，由 Alpha 通道承载叠翼层次，符合 AppKit NSImage template 规范。
            rgba[idx + 3] = alpha;
        }
    }
    rgba
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_marked_shell_path_ignores_noisy_shell_banners() {
        let noisy = "Welcome to zsh!\n[oh-my-zsh] loaded\n__ELVES_PATH_START__/Users/alice/.nvm/versions/node/v22.0.0/bin:/opt/homebrew/bin:/usr/bin__ELVES_PATH_END__\nbye\n";
        assert_eq!(
            extract_marked_shell_path(noisy).as_deref(),
            Some("/Users/alice/.nvm/versions/node/v22.0.0/bin:/opt/homebrew/bin:/usr/bin")
        );
        assert_eq!(
            extract_marked_shell_path("__ELVES_PATH_START__   __ELVES_PATH_END__"),
            None
        );
        assert_eq!(extract_marked_shell_path("no markers here"), None);
    }

    #[test]
    fn merge_macos_gui_path_prioritizes_shell_dedupes_and_filters_relative_entries() {
        let home = Path::new("/Users/alice");
        let merged = merge_macos_gui_path(
            Some("/Users/alice/.nvm/versions/node/v22.12.0/bin:.:relative/bin:/opt/homebrew/bin"),
            Some(OsStr::new("/usr/bin:/bin:/opt/homebrew/bin")),
            Some(home),
        );
        let text = merged.to_string_lossy();
        let entries: Vec<&str> = text.split(':').collect();
        assert_eq!(entries[0], "/Users/alice/.nvm/versions/node/v22.12.0/bin");
        assert_eq!(entries[1], "/opt/homebrew/bin");
        assert!(entries.contains(&"/Users/alice/.local/bin"));
        assert!(entries.contains(&"/Users/alice/.antigravity/antigravity/bin"));
        assert!(entries.contains(&"/Applications/Antigravity.app/Contents/Resources/app/bin"));
        assert!(entries.contains(&"/usr/local/bin"));
        assert!(!entries.contains(&"."));
        assert!(!entries.contains(&"relative/bin"));
        assert_eq!(
            entries
                .iter()
                .filter(|&&item| item == "/opt/homebrew/bin")
                .count(),
            1
        );
    }

    #[test]
    fn macos_executable_candidates_include_homebrew_and_antigravity_bins() {
        let candidates = macos_executable_candidates("agy", Some(Path::new("/Users/bob")));
        assert!(candidates.contains(&PathBuf::from(
            "/Users/bob/.antigravity/antigravity/bin/agy"
        )));
        assert!(candidates.contains(&PathBuf::from(
            "/Applications/Antigravity.app/Contents/Resources/app/bin/agy"
        )));
        assert!(candidates.contains(&PathBuf::from("/opt/homebrew/bin/agy")));
        assert!(candidates.contains(&PathBuf::from("/usr/local/bin/agy")));
    }

    #[test]
    fn macos_tray_template_rgba_44_has_transparent_corners_and_layered_wing_alpha() {
        let rgba = macos_tray_template_rgba_44();
        assert_eq!(
            rgba.len(),
            (MACOS_TRAY_TEMPLATE_SIZE * MACOS_TRAY_TEMPLATE_SIZE * 4) as usize
        );
        // 四角保持全透明，确保不会被识别为实心方块。
        assert_eq!(rgba[3], 0);
        // 中心羽刃（22, 22）应为纯黑不透明前景（R=0, G=0, B=0, A=255）。
        let center = (22 * 44 + 22) * 4;
        assert_eq!(&rgba[center..center + 4], &[0, 0, 0, 255]);
        // 下翼区域（14, 34）应具有约 0.68（~173）半透明叠层层次。
        let lower = (34 * 44 + 14) * 4;
        assert!(rgba[lower + 3] >= 150 && rgba[lower + 3] <= 190);
    }
}
