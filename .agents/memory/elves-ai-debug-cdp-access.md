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

- **Elves Debug 启停与录制**：启动用 `cmd.exe /c start "" target\release-fast\elves-debug.exe --remote-debugging-port=auto`；关闭须先 `--prepare-shutdown` 再退窗口进程（本机脚本 `docs/待跟进/attachments/会话体验/实测脚本/close-debug.ps1`，录制脚本 `record-debug.mjs`；查进程用 `Get-CimInstance Win32_Process` 防 `tasklist` 漏报）。删除会话接口：Codex 仅收 `{threadId}`，Claude/AGY 须传 `{threadId, permanent: true}`。
- **`elves-manager` 隔离实机验证**：`cargo build -p elves-manager` 后，用 PowerShell 设置 `ELVES_STATE_DIR` 与 `WEBVIEW2_USER_DATA_FOLDER` 指向仓库 `temp/` 下临时目录再启动 `target/debug/elves-manager.exe`（不影响安装版 `manager-window.lock`），用 `MainWindowHandle` + `IsIconic` 核验单实例唤回，收尾只关闭自启进程对象。

相关：[[test-project-write-boundary]]、[[comparison-report-annotatable]]
