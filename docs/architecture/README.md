# Elves 项目架构图存档

本目录存档当前 Elves 与 Harness 的正式架构图，每套图纸均同步提供高清位图（`.drawio.png`）、内嵌 draw.io 元数据的矢量图（`.drawio.svg`）以及可二次编辑的源文件（`.drawio`）。架构演进直接原地更新，版本历史由 Git 追踪。

- **对应架构说明**：[Elves 与 Harness 架构](../harness-architecture.md)
- **更新日期与代码基线**：`2026-12-03` · `22df66ebb`（含 `6c4e8c3db` 并发改造与 `9b14b2141` 阶段 1 传输升级）

## 1. 总体分层架构图

展示客户端与入口、服务与传输、业务模块、存储与并发访问、数据与资源五层职责边界，以及右侧独立运行且与 CLI 配置解耦的协议代理域。

2026-12-15 校正代理管理器后端的依赖标注：Tauri 命令通过 `elves-core` 提供代理能力。其余图示仍对应上方基线。

- 源文件：[elves-system-architecture.drawio](elves-system-architecture.drawio) · 矢量图：[elves-system-architecture.drawio.svg](elves-system-architecture.drawio.svg) · 高清图：[elves-system-architecture.drawio.png](elves-system-architecture.drawio.png)

![Elves 总体分层架构](elves-system-architecture.drawio.png)

## 2. 双平面传输与并发架构图

展示前端 `RequestScheduler` / `SharedWorker (elves-events-v4)`、Read-Over-WS（6 字节头 + 4 KiB 阈值 gzip + 32 并发 + `rpcCancel`）、HTTP/2 + HTTP/1.1（写操作 / 回落 / 4 MiB 开放式 Range 媒体流）、后端 `AccessBoundary` / 细粒度锁 / `Notify` 微秒直推 / SWR 环境缓存以及 `SQLite WAL + 4 读连接池` 的完整数据流。

- 源文件：[elves-transport-concurrency.drawio](elves-transport-concurrency.drawio) · 矢量图：[elves-transport-concurrency.drawio.svg](elves-transport-concurrency.drawio.svg) · 高清图：[elves-transport-concurrency.drawio.png](elves-transport-concurrency.drawio.png)

![Elves 双平面传输与并发架构](elves-transport-concurrency.drawio.png)

## 3. 加速执行器（`harness-exec`）定稿架构与新旧对比图

2026-12-23 方案 A+ 定稿归档：展示 `harness-exec`（加速执行器）与外部 `fastsh` / Agent 的硬隔离边界、「调用方向 × 适用端」三块正交职责（`fast_exec.rs` 子进程快原语、`wsl_worker.rs` WSL 常驻脚本池、`crates/elves-callback` + `resolve_callback_executable` 无窗口轻量回调器）、独立拆出的 `crates/elves-core/src/fs_lock.rs` 文件 I/O 锁容错轨道，以及重构前后并排对比与冷启动实测剖析。

- 交互式架构图存档：[harness-exec-architecture.html](harness-exec-architecture.html)（可直接用浏览器打开，支持深浅色切换与 4 视图页签）
