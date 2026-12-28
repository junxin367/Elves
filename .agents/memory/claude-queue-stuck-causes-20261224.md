---
name: claude-queue-stuck-causes-20261224
description: Claude SDK 模式下引导合并与半途自动压缩的真实 JSONL 记录形态、零额度 14 场景复现脚本与 WSL 内部计时技巧
metadata:
  type: reference
---

Claude CLI（`2.1.337+`）在 SDK `stream-json` 模式下不写 `turn_duration`，队列续发与状态恢复需正确识别以下三种原生记录形态（`OPT-040` / `OPT-041` 已于 `98524c350`、`77e586eaf` 修复）：

1. **引导并进同一轮**：中途吸收的引导在 JSONL 写为 `attachment.type = "queued_command"`（`hostsOwnTurn: true`），最终回复的 `parentUuid` 链只回溯到引导行而非首条输入；未赶上本轮的引导则写为普通 `user` 行单独成轮。
2. **执行中途自动压缩**：`compact_boundary` 行的 `parentUuid` 固定为 `null`，压缩前最后一条记录挂在 `logicalParentUuid`（触发来源仅 `auto` / `manual`）。
3. **自动压缩未达成**：CLI 先推 `status: compacting`，随后推 `status: null` + `compact_result: failed` + `compact_error`（如 `too_few_groups` 表示无需压缩，其余为真失败），之后照常完成当前轮次（后台命令完成后的自动续跑则会单独成轮）。

**零额度复现与 WSL 计时技巧**：
- 本机脚本 `docs/待跟进/attachments/OPT-040/live.py`（真实 CLI + 模拟模型覆盖 14 场景，设 `CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000` 并令模拟模型上报 99000 token 即可稳定触发自动压缩；同机并发 CLI 勿超 6 个防停止超时）。
- 测量 WSL 宿主启动耗时必须在 **WSL 内部**计时（从 Windows 侧测会混入 `wsl.exe` 数百毫秒抖动）；对比 `host.py` 微调前后耗时时，可在已编译测试二进制内对 `include_bytes!` 内嵌脚本做等长字节替换，免去 10 分钟重编。

相关：[[claude-sdk-transport-live-testing]]、[[claude-cli-parses-last-content-block]]、[[opt037-cross-instance-review-20261223]]
