---
name: claude-guide-latency-diagnosis
description: Claude 引导耗时的三处时间戳分段定位法（elves.log + 会话 JSONL absorbed_mid_turn + harness.db turnEndedAt）
metadata:
  node_type: memory
  type: reference
---

用户反馈 Claude 会话“引导很慢”时，后端派发通常仅耗时 ~0.2 秒，主因多为 Claude CLI 的 `priority: next` 必须等待当前正在执行的前台工具命令结束后才会吸收引导。排查时按以下三处时间戳分段对账，切勿盲查网络：

- **前端点击、后端受理与队列移除**：查 `~/.elves/elves.log` 的 `send_timing.client`（`action=steerQueued`），读 `totalToAcceptedMs`、`totalToQueueRemovedMs`；真实点击时刻 = 日志记录时刻 − `elapsedMs`（注：`renderMs` / `queueRenderMs` 约等于页面启动至今时长，不可用于单次延迟计算）。
- **CLI 真正吸收引导时刻**：查原生会话 JSONL 中的 `queue-operation`（`operation=remove` 且 `reason=absorbed_mid_turn`，CLI 吸收后约 0.1 秒落盘；注意 `queued_command` 附件行的时间戳是入队时刻而非吸收时刻）。
- **服务端上一轮结算时刻**：查 `~/.elves/harness.db` 中 `naming_records.turnEndedAt`（引导被 CLI 吸收会触发上一轮结算）。

相关：[[phone-diagnostics-log-location]]、[[claude-sdk-transport-live-testing]]
