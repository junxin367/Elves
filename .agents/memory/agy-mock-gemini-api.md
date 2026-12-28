---
name: agy-mock-gemini-api
description: 真实 agy CLI 探针手册：手动启动必禁自动更新、零额度接本地模拟 Gemini 接口、顶层 TUI USERPROFILE 隔离与提取内置更新日志
metadata:
  node_type: memory
  type: reference
---

### 1. 铁律：任何手动或探针启动 `agy` 必须禁用自动更新

- 产品代码已由 `agy_update.rs` 统一管控，但 **Agent 在 shell 或 Python 探针中手动调用 `agy`（含 `acp`、`usage`、`models`）时**，必须显式设置 `AGY_CLI_DISABLE_AUTO_UPDATE=true`（WSL 调 Windows `agy.exe` 时须同时加入 `WSLENV`）。否则会后台拉起 `agy.exe --bg-updater` 往 `%LOCALAPPDATA%\agy\bin\` 下载 `.new` 替换用户安装。
- 探针收尾固定核查两项：`Get-CimInstance Win32_Process` 确认无残留 `--bg-updater`，且 `agy\bin\` 下无半截 `.new` 文件。

### 2. 零额度接本地模拟 Gemini SSE（`agy 1.6.3+` 实测，Windows 与 WSL 通用）

- **现成脚本**：本机 `docs/待跟进/attachments/OPT-037/agy_s2.py`（`MockGemini` + `Agy`，`selftest` 约 1 分钟测完双平台取消/关闭/后台任务/内置命令展开）。
- **官方支持接法**：`<gemini-dir>/settings.json` 与 `<gemini-dir>/antigravity-cli/settings.json` 均写 `{"modelProvider":"gemini"}`；设 `GEMINI_API_KEY=mock-key`、`GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:<端口>`；ACP `initialize` 后调 `authenticate {"methodId":"gemini-api-key"}`。
- **防误扣真实账号额度**：将 `HTTPS_PROXY`/`HTTP_PROXY` 指到 `http://127.0.0.1:9`；若 `session/new` 返回模型列表含 `claude` 说明误走了账号登录，立即中止。模拟端仅需对 `POST …:streamGenerateContent?alt=sse` 回一帧 `data: {...}`（不含 `run_command` 工具声明的是自动起标题请求）；实验目录放最小 `.git` 可屏蔽上级仓库 `AGENTS.md`。
- **工具参数坑**：模拟工具调用时 `run_command` 必带 `toolSummary`，而 `schedule` 带了会直接 failed；`schedule` 支持 `@every 10s`。

### 3. 顶层 `agy.exe` TUI 隔离与 ConPTY 回退实验

- 顶层 `agy.exe`（如 `--conversation`、`/rewind`）不认 `--gemini-dir`（仅 `agy acp` 支持）。需对 Windows `agy.exe` 设 `USERPROFILE=<Windows隔离路径>`（`WSLENV=AGY_CLI_DISABLE_AUTO_UPDATE:USERPROFILE`），并仅复制真实 `~/.gemini/antigravity-cli/cache/onboarding.json`（仅含完成标记，**严禁读写 `oauth_creds.json`**）以跳过首次配色与数据收集授权向导。
- WSL `pty` 无法驱动 Windows TUI；需验证真实 `/rewind` 时，可在 `antigravity/rewind_tui.rs` 临时写 `#[ignore]` 测试（设隔离 `USERPROFILE`、`ELVES_STATE_DIR` 并指向真 `elves.exe` 处理 `--agy-statusline-sink` 回调，验证后还原源码）。注：`/rewind` 后 `transcript_full.jsonl` 不会立即改写，须通过 `session/load` 重放核对有效历史。

### 4. 提取官方内置更新日志

- 完整 Changelog 嵌在 `agy.exe` 二进制内（搜 `# Antigravity CLI Changelog`），用 Python 整文件读入按字节偏移截取仅需 1～2 秒（避免长正则 `grep` 耗时 20s+）。

相关：[[agy-ecosystem-comparison-20261205]]、[[opt037-cross-instance-review-20261223]]、[[codex-real-cli-e2e-mock-responses]]
