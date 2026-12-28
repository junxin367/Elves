---
name: codex-real-cli-e2e-mock-responses
description: Codex 私有 app-server 套接字与重连协议边界、本地模拟 Responses SSE 联调做法，以及三后端帧顺序探针与孤儿 git 清理坑
metadata:
  node_type: memory
  type: reference
---

### 1. Codex `app-server` 协议边界（私有 WebSocket / stdio）

- **套接字父目录权限**：`codex app-server --listen unix://<path>` 走 WebSocket（16 MiB 单帧上限，`proxy` 子命令仅做字节转发）。若套接字父目录**预先以普通 ACL 存在**会报 `socket directory is not private to the current user` 拒启；应让 Codex 自行按私有权限创建父目录。
- **断线续跑与审批不补发**：客户端中途断开后当前轮次继续执行；新连接必须调 `thread/resume {threadId, excludeTurns: true}` 才能重新订阅 `item/*` 与 `turn/completed`，但**待处理的审批/用户输入请求重连后不会补发**（停在 `waitingOnApproval`）。
- **后台终端与已读状态事件序**：Windows 统一 `exec_command` 让出后轮次即 completed、`thread/read` 看不到进行中后台终端，直到进程退出才推 `item/completed`；轮次完成推送顺序为 `thread/readState/changed`（先标未读）→ `thread/status/changed` idle → `turn/completed`，无 rollout 的空新会话 `readState` 为 `null`。导出最新协议类型用 `codex app-server generate-json-schema --experimental --out <目录>`。

### 2. 真实 Codex CLI + 本地模拟 Responses SSE 探针

- **隔离配置**：`codex.exe` 位于 `%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe`。隔离 `CODEX_HOME/config.toml` 配 `model_provider = "mock"`、`base_url = "http://127.0.0.1:<port>/v1"`、`wire_api = "responses"`、重试次数设为 `0`；Python `ThreadingHTTPServer` 按序回 `response.created` → `response.output_item.done` → `response.completed` SSE（或直接 `Popen([codex.exe, "app-server"])` 测 stdio JSON-RPC）。
- **WSL 传参与全局目录锁**：`WSLENV=CODEX_HOME/w` 仅传递变量**不转换路径**，`CODEX_HOME` 必须直接填 `E:\...` Windows 路径；Rust 测试若用 `set_app_state_dir_for_tests` 会覆盖进程全局状态，必须 `--exact` 单跑。
- **孤儿 `git.exe` 清理坑**：`codex.exe` 会在隔离 `CODEX_HOME/.tmp/plugins-clone-*` 后台 `git fetch https://github.com/openai/plugins.git`，留下孤儿 `git.exe` 与只读 `.git` 文件。收尾须按命令行匹配隔离目录名精确结束孤儿进程并用 PowerShell `Remove-Item -Recurse -Force` 清理，切勿误杀父进程为 Elves 的正式 `codex.exe`。

### 3. 三后端流式帧与结束信号通道对比

- **Codex / Claude**：正文增量与 `turn/completed`（或 Claude `result`）同处单一有序流，天然保序，无需额外屏障。
- **Antigravity (`agy acp`)**：原生 `agy acp` 通知帧均先于 `session/prompt` 回执，但 Elves 本地通知泵与回执分属两个异步消费者，已由 `antigravity/order_barrier.rs` 顺序屏障对齐（手动复测 AGY 帧序时务必加 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，见 [[agy-mock-gemini-api]]；Claude 探针统一使用 `wsl-elves-us` 实例，见 [[claude-sdk-transport-live-testing]]）。

相关：[[installer-shutdown-judged-by-running-harness]]、[[agy-mock-gemini-api]]、[[claude-sdk-transport-live-testing]]
