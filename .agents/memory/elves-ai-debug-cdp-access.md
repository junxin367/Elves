---
name: elves-ai-debug-cdp-access
description: 连接 Elves 正式版/Debug 版 AI 调试（CDP）接口、宿主窗口防白屏自杀禁令、内嵌资源修订号核对及 elves-manager 隔离验证做法
metadata:
  node_type: memory
  type: reference
---

### 开启与连接 Elves AI 调试（CDP）

- **开启方式**：“帮助 → 开启 AI 远程调试”，或命令行 `--remote-debugging-port=auto`（已运行时执行可零重启热开启）。就绪后写入 `<状态目录>\devtools-endpoint.json`（正式版 `~/.elves`，Debug 版 `~/.elves-debug`，端口记忆在 `devtools-port.json`）。
- **连接约束**：`apps/elves/src-tauri/src/devtools_debug.rs` 拒收带 `Origin` 头（含空值）或非回环 `Host` 的请求。Node 22 原生 `WebSocket`/`fetch` 及仓库 `scripts/harness-browser-cdp.mjs` 的 `CdpClient` 可直连。
- **WSL NAT 限制**：WSL `networkingMode=nat` 下无法访问 Windows `127.0.0.1`（45223/46223），CDP 与回环 HTTP 探针须用宿主机 Windows `node.exe` 或 PowerShell 运行。
- **内嵌资源核对**：`GET http://127.0.0.1:<45223|46223>/app-resources.json` 取 `revision`，对照 `assets/harness/resource-revision.txt`。
- **正式版与 Debug 版差异**：WebView2 数据目录隔离在 `<状态目录>\desktop\webview`（`localStorage` 不互通）；“自动”主题依赖原生注入 `__ELVES_NATIVE_SYSTEM_THEME__`，CDP 模拟 `prefers-color-scheme` 无法切换；远程网页（45222 / 46222）同域不同端口会互覆 `elves_device` Cookie，须分浏览器上下文登录；访问密钥连续输错 **4 次**（`MAX_LOGIN_FAILURES = 4`）会触发新设备登录锁定。

### 宿主窗口防自杀禁令（操控本机正在使用的 Elves 时必守）

- 若执行代理自身运行在宿主 Elves 窗口内（进程链 `agy/claude/codex` → `elves.exe --harness-service` → `elves.exe`），**严禁**对该窗口调用 `Page.navigate`、`Page.reload`、`navigateAndWaitLoad`（改 `#hash` 会先跳 `about:blank` 致白屏）、视口断点覆盖或导航回代理自身所在的超长会话；场景还原点一律切回“新建会话页”。

### 启停 Debug 版与隔离验证代理管理器

- **Elves Debug 启停与录制**：启动用 `cmd.exe /c start "" target\release-fast\elves-debug.exe --remote-debugging-port=auto`（或 `launchElvesDebugProcess` 带 `--replay-url=http://127.0.0.1:<端口>/#thread=...`）；关闭须先 `--prepare-shutdown` 再退窗口进程（本机脚本 `docs/待跟进/attachments/会话体验/实测脚本/close-debug.ps1`，录制脚本 `record-debug.mjs`；查进程用 `Get-CimInstance Win32_Process` 防 `tasklist` 漏报）。删除会话接口：Codex 仅收 `{threadId}`，Claude/AGY 须传 `{threadId, permanent: true}`。

### 主动使用 Elves Debug 拟人五场景巡检（用户 2026-12-29 要求）

验收、规划勘探或会话交互改动后，不得只依赖无头 `--disable-gpu` 静态夹具回放等用户报 Bug，须主动驱动 `Elves Debug` 真窗基于三端真实飞行记录与历史会话模拟人类使用场景提前发现潜在问题：

1. **完整等待流式收尾落稳**：播放多波次真实复杂会话直至 `turn/completed` 后静置 ≥ 1.5s，观测 `PerformanceObserver("layout-shift")`、计时文案跳变、代码块丢色与冷开终态一致性。
2. **流式输出时同步查看数据**：底部流式推进期间，用真实滚轮上翻脱离跟随、点开历史 `ActivityGroup` / 工具输出阅读、开关右侧文件/变更面板，核对阅读锚点零漂移后再点“回到底部”核对一次贴底。
3. **滚动真实富内容长会话**：在含代码块、表格、折叠组、计划卡的多轮真实会话中上下快慢滚动与微滚悬停，检查虚拟列表挂载跳动与横向溢出。
4. **跨多会话跳转与保活驱逐回切**：会话 `A` 流式输出中依次跳转 `B（上翻留阅读位）→ C → D → E`（覆盖 K=4 保活热恢复与第 5 会话驱逐），在后台继续输出或收尾完成后切回 `A` 与 `B`，核对贴底、折叠终态与阅读位置保留。注意同一 `.conversation-pane` 内并存最多 4 个保活槽，查询激活槽 DOM 必须限定 `[data-engine="virtual-transcript"][data-keepalive-active="true"]` 或 `[role="log"]`。
5. **切后台等待后再切回前台等待**：用 Win32 `EnumWindows` 按进程 PID 对顶层窗口执行 `ShowWindow(SW_MINIMIZE)`（使 `document.visibilityState === "hidden"` 真实挂起 `rAF` 与 `ResizeObserver`，切勿在最小化期间用 `rAF` 轮询免死锁；`Get-Process.MainWindowHandle` 最小化后会变 `0`，恢复须走 `EnumWindows` `SW_RESTORE`），覆盖“后台流式数秒后回前台继续等完成”与“后台期间收尾静置数秒后回前台”两类路径，检查贴底恢复与回底圆钮假闪现。
- **`elves-manager` 隔离实机验证**：`cargo build -p elves-manager` 后，用 PowerShell 设置 `ELVES_STATE_DIR` 与 `WEBVIEW2_USER_DATA_FOLDER` 指向仓库 `temp/` 下临时目录再启动 `target/debug/elves-manager.exe`（不影响安装版 `manager-window.lock`），用 `MainWindowHandle` + `IsIconic` 核验单实例唤回，收尾只关闭自启进程对象。

相关：[[test-project-write-boundary]]、[[comparison-report-annotatable]]
