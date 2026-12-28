---
name: phone-diagnostics-log-location
description: Elves 状态目录（~/.elves）排查证据位置：手机上传诊断报告、elves.log、harness.db 操作回执、价格缓存与原生 rollout
metadata:
  node_type: memory
  type: reference
---

排查实机、手机端或本地代理问题时的核心本地证据路径（状态目录正式版为 `~/.elves`，Debug 版为 `~/.elves-debug`）：

- **手机“上传了日志”**：指手机端“设置 → 诊断日志 → 发送到电脑”写入的 `~/.elves/remote-client-diagnostics/<sha256(deviceId)>.json`（不在对话附件目录；按修改时间取最新，用 `capturedAtMs` 与 `receivedAtMs` 校准手机与电脑时钟差）。
- **服务端与代理诊断日志**：`~/.elves/elves.log`（含 `remote_access.execution`、`execution_summary` 等；注意 WebSocket 握手在本地被拒绝时不会写入 `proxy-requests.jsonl`，须查 `elves.log` 的 `helper.responses_websocket_*` 事件）。
- **操作回执与会话元数据**：`~/.elves/harness.db`（回执存于 `operation_receipts` 表；WSL 读取 WAL 库须连同 `-wal`/`-shm` 拷至仓库 `temp/` 只读打开，完事即删）。
- **公开模型价格表缓存**：`~/.elves/claude-public-model-prices.json`（核对计价匹配规则时使用）。
- **Codex 原生会话记录**：`<Windows用户目录>/.codex/sessions/<年>/<月>/<日>/rollout-*-<threadId>.jsonl`（用户消息 `client_id` 对应前端 `clientUserMessageId`）。
- **运行中程序内嵌网页资源版本**：通过宿主机请求 `http://127.0.0.1:45223/app-resources.json`（网页端 `45222`）核对 `revision`，见 [[elves-ai-debug-cdp-access]]。

相关：[[elves-ai-debug-cdp-access]]、[[local-date-is-utc8-not-sandbox-clock]]
