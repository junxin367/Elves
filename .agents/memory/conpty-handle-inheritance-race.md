---
name: conpty-handle-inheritance-race
description: Windows CreatePseudoConsole 调用期间把管道复制为可继承句柄，同进程并发 Rust spawn 会继承，导致 PTY 读线程等不到 EOF；Rust 1.95 无稳定的句柄白名单接口
metadata:
  node_type: memory
  type: project
  originSessionId: 38478c45-d5ed-4346-ac8e-09fcfecdfdf6
  modified: 2026-12-04T08:51:34.817Z
---

已核实（2026-12-04，读 microsoft/terminal winconpty.cpp 与 rust 1.95.0 std 源码）：
- `ConptyCreatePseudoConsoleAsUser` 用 `DuplicateHandle(..., TRUE)` 把 hInput/hOutput 复制成可继承句柄，另有可继承的 ConDrv server 句柄和信号管道端，调用返回前才关闭。conhost 自身用 HANDLE_LIST 启动，不受影响。
- Rust std Windows `Command` 默认 `bInheritHandles=TRUE`、不带 HANDLE_LIST；`CREATE_PROCESS_LOCK` 只串行 Rust 自己的 spawn。`inherit_handles`、`raw_attribute`、`spawn_with_attributes` 在 1.95 仍是 unstable，且 std 内部建的 stdio 管道无法放进白名单。
- 后果：与 `openpty` 并发启动的长驻子进程（agy acp、wsl.exe、Codex/Claude 宿主等）持有输出管道写端，`reader.join()` 永久阻塞。项目里两处 ConPTY：`antigravity/rewind_tui.rs`、`antigravity/quota_tui.rs`（WSL 实例在 Windows 上同样走 ConPTY）。

**Why:** 2026-12 编辑消息卡死事故的根因，修复方案会反复用到这些事实。
**How to apply:** 改 PTY 收尾时必须有界等待读线程（Windows 可循环 `CancelSynchronousIo` 后再放弃等待）；不要提议“给所有 Command 加 HANDLE_LIST”这类在 stable Rust 上做不到的方案。
