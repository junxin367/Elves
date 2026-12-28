---
name: ratchets-gate-split-parallel
description: check:ratchets 串行跑 5 个 jscpd 范围超 170 秒，按作用域拆多进程并行可压至约 65 秒
metadata:
  node_type: memory
  type: reference
  originSessionId: e641923b-70e3-4e76-b26c-f5cca5e31fa2
  modified: 2026-12-22T04:33:14.407Z
---

`npm run check:ratchets` 串行跑 5 个 jscpd 范围，170 秒内跑不完；从 WSL 用 `timeout` 终止只会断开 WSL 一侧，Windows 上的 node 进程会继续跑完。

并行做法（实测约 65 秒）：`scripts/arch-ratchets-r23.mjs` 导出 `DUPLICATION_SCOPES`、`parseJscpdScriptArgs`、`resolveJscpdEntry`，每个范围各起一个进程，把 `--output` 换成自己的临时目录（默认 `temp/jscpd/` 与其他会话共用）；同时用 `runCli([], { duplicationRunner })` 跑其余指标，`duplicationRunner` 等报告齐了再读取，得到的就是完整判定。

相关：[[harness-rust-tests-parallel-blockers]]
