---
name: installer-shutdown-judged-by-running-harness
description: Windows 安装器自行关停 Elves 不中止的约定、WER 无线程挂起快照过滤、安装期代理中断影响及隔离测 --prepare-shutdown 做法
metadata:
  node_type: memory
  type: project
---

安装包将新 `elves.exe` 解压为 `elves-shutdown-helper.exe` 执行 `--prepare-shutdown`（端点有效时调运行中 Harness 的 `/admin/prepareShutdown`，失效时自行枚举进程）：

- **安装程序自行关停、绝不中止要求用户手退**：用户明确要求安装程序自己关闭 Elves，任何情况下不在 `PrepareShutdown` 中 `Abort`（NSIS `Elves.nsi` 仅按退出码记录说明，随后 `StopElves` 统一结束进程；托盘退出在 Harness 未确认时亦照常退出）。执行中的 Codex 留在私有 `app-server` 继续，但因安装器（`RequestExecutionLevel admin`）必须同时关停独立的 `elves.exe --proxy-service` 且不能以管理员身份重拉代理，**经本地代理访问模型的在途请求在安装替换期间会中断**。
- **过滤 WER 0 线程挂起快照**：任务管理器强制结束收进托盘的客户端时，Windows WER（事件 1002 `AppHangB1`）可能留下同名 `elves.exe` 快照（`thread_count == 0`、无命令行、退出码 259），`service.rs` 进程枚举必须过滤 `thread_count == 0` 防误判为存活客户端。
- **排障与安全验证做法**：查安装关停记录看 `~/.elves/elves.log` 的 `harness.shutdown_confirmed` / `shutdown_not_running` / `shutdown_blocked`（注意日志 `timestamp_ms` 为 UTC，按东八区换算）；验证 `--prepare-shutdown` 时**严禁直接对真实状态目录执行**（会关停用户正在用的 Elves），必须设 `ELVES_STATE_DIR` 指向 `temp/` 隔离目录并配空端口 `harness-service.json`。

相关：[[codex-real-cli-e2e-mock-responses]]、[[local-date-is-utc8-not-sandbox-clock]]
