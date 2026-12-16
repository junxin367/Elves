# Elves macOS 独立原生壳架构与验收方案

## 1. 设计目标与边界

Elves macOS 客户端沿用与 Windows 客户端完全一致的「轻量原生壳 + 独立本机 Harness + 现代声明式前端」架构：

- **独立本机运行**：`apps/elves/src-tauri/src/macos.rs` 通过 Tauri 2 + WKWebView 启动并直连本机 Harness（默认 `127.0.0.1:45223`），不展示远程地址或配对页，不读取历史远程地址，不自动修改远程会话开关；仅初始化失败时向启动页返回 `{ version, starting: false, error }` 展示真实版本、原因与重试。
- **本机授权与 Cookie 注入**：通过 Tauri 2 内置 `WebviewWindow::set_cookie` 将 `elves_desktop` 以 `HttpOnly`、`SameSite=Strict`、`Path=/`、`Domain=127.0.0.1` 写入 `WKHTTPCookieStore`（遵循 `wry 0.55.1` 约束：保持 `secure` 未设置，避免写入 `NSHTTPCookieSecure="FALSE"` 导致 `http://127.0.0.1` 拒发 Cookie）；同源 `client_recover_authentication` 仅原地刷新 Cookie、不整页重载以保留草稿。
- **独立本地代理与后台生命周期**：按用户配置开关在后台随需拉起 `--proxy-service`（默认回环端口 `45221`），不依赖远程会话或独立代理管理器窗口；`crates/elves-harness/src/service.rs` 非 Windows 侧通过 `AtomicU32` 记录拉起/接管的 `--harness-service` PID 并复用 `elves_core::process::process_id_is_running` 实时探活，确保客户端退出时优雅停服不留孤儿进程。
- **严格零桌面桥接与命令门禁**：不调用、不注入、不复用 Codex App 任何进程、端口或对象；所有外部子进程（含 `/usr/bin/open`、`ps`、`kill`）统一经 `elves_core::process::hidden_command` 启动并附带 `Stdio::null()`，100% 通过 `crates/elves-core/tests/command_policy.rs` 全仓门禁。
- **原生体验与 ACL 对齐**：
  - 主窗口标签统一为 `elves-content`，独立会话/预览窗使用自增 `elves-content-session-{seq}` 标签与业务键映射表，100% 匹配 `capabilities/*.json` 白名单并在命令入口逐次复核调用来源；
  - 主窗与独立窗注入完整桌面桥接脚本（`theme-bridge.js`、`local-inputs-bridge.js`、`diagnostics-bridge.js` 及主窗独占 `unread-bridge.js`），同步初始 macOS 系统主题与 `WindowEvent::ThemeChanged` 事件，主窗通过 `set_badge_count` 同步真实 Dock 未读角标；
  - `TitleBarStyle::Overlay` + `hidden_title(true)` 融合 macOS 交通灯，向页面注入 `data-platform="macos"`，与 `@elves/ui` 的 `--macos-titlebar-inset-left: 76px`、`MainNavigation` 与 `ContextMenu`（`⌘` 快捷键提示）自动适配；
  - 主窗与独立窗均启用 `disable_drag_drop_handler()` 保留 HTML 拖放，并经 `on_navigation` / `on_new_window` 将非本机外链交 `elves_core::desktop_launch::open_browser_url` 处理；
  - 为 Elves 主客户端与独立代理管理器（`apps/elves-manager`）均注册标准 macOS 应用 / 编辑（`⌘C/V/X/Z/A`）/ 窗口原生菜单栏及 `RunEvent::Reopen` Dock 唤回；
  - 先以 `.visible(false)` 建窗并经 `MacWindowAdapter` + `elves_core::window_state` 恢复历史几何后再显示；拖动/缩放期间仅更新内存态几何，仅在 `CloseRequested` / `ExitRequested` 原子落盘，消除 60/120Hz `fsync` 掉帧。

## 2. 跨平台支撑实现清单

| 模块 | 路径 | 职责 |
| --- | --- | --- |
| macOS 桌面入口 | `apps/elves/src-tauri/src/macos.rs` | Tauri 2 主窗口与独立会话/预览窗、WKHTTPCookieStore 授权、完整桌面桥接脚本、Dock 角标、托盘、原生菜单栏、单实例与全部 16 条命令桥 |
| 独立代理管理器 macOS 适配 | `apps/elves-manager/src-tauri/{src/lib.rs,tauri.macos.conf.json}` | macOS App/Edit/Window 原生菜单栏、`RunEvent::Reopen` 唤回与 `.app/.dmg` Bundle 配置 |
| 平台分发与构建配置 | `apps/elves/src-tauri/{Cargo.toml,build.rs,src/lib.rs,src/entrypoint.rs}` | `#[cfg(target_os = "macos")]` 依赖、构建清单与无警告入口路由 |
| Bundle 与权限声明 | `apps/elves/src-tauri/{tauri.macos.conf.json,Info.plist,Entitlements.plist}` | 最低 macOS 13.0、精简 Hardened Runtime 权限（仅保留 `com.apple.security.automation.apple-events`） |
| 进程身份、探活与后代清理 | `crates/elves-core/src/process.rs` | Unix/macOS `LC_ALL=C` 下 `ps -p <pid> -o lstart=,comm=` 与 `ps -eo pid=,ppid=` 解析，PID 0 防护与静默 `kill -0` |
| macOS 可见唤醒原语 | `crates/elves-core/src/desktop_launch/mod.rs` | `open_browser_url`、`open_directory`、`open_with_default_app` 与 `start_visible_app`（经 `/usr/bin/open` + 绝对路径防注入校验） |
| Harness 跨平台与后台归属 | `crates/elves-harness/src/{codex_service.rs,codex/runtime.rs,service.rs,http_api.rs,open_in.rs,open_in/macos.rs}` | `process_job` 的 `#[cfg(windows)]` 门控、非 Windows `OWNED_SERVICE_PID` 归属回收、`workspaceOpenIn` 跨平台开放、Finder/IDE/iTerm/Terminal 受控打开 |
| 跨平台 CI | `.github/workflows/macos-build.yml` | `macos-latest` 上编译前端、执行 `--locked` 核心与 Harness 定向单测并经 `tauri build` 输出 `.app`（配置签名时含 `.dmg`） |

## 3. 真实 macOS 硬件待验收项（需在 Apple Silicon / Intel 实机或 CI Runner 确认）

以下项目无法在 Windows 宿主机本地验证，交付前须在真实 macOS 环境逐项核对：

1. 在 `macos-latest` 或本机 Mac 执行 `cargo check --locked -p elves -p elves-manager` 与 `tauri build --config apps/elves/src-tauri/tauri.macos.conf.json --bundles app`，确认 `Elves.app` 与 `Elves Proxy Manager.app` 正常出包；
2. 实机冷启动 `Elves.app`：确认本机 Harness `127.0.0.1:45223` 自动拉起、`WKHTTPCookieStore` 授权免密直达工作区（`client_recover_authentication` 刷新 Cookie 不重载草稿），且退出应用后无残留 `--harness-service` 孤儿进程；
3. 验证 WKWebView 内 `⌘C/V/X/Z/A/R/Q/W` 快捷键、系统深浅色切换（`ThemeChanged`）、Dock 未读角标、独立会话/文件预览窗口与外链默认浏览器跳转全部生效；
4. 验证 `TitleBarStyle::Overlay` 下红黄绿交通灯与左侧 `52px` 主导航无重叠、首次打开无几何跳位且拖动缩放顺滑无掉帧；
5. 验证关闭主窗口后隐藏保留托盘，点击 Dock 图标与菜单栏图标均可恢复原窗口及上次窗口位置/尺寸；
6. 验证右键菜单「在 Finder / VS Code / iTerm / Terminal 打开」可正常切到前台；
7. 若正式公开发布，补充 Apple Developer ID Application 证书签名与 `notarytool` 公证验证，并补齐 macOS 原生文件选择对话框（`client_choose_inputs`）。
