---
name: harness-rust-tests-parallel-blockers
description: elves-harness 单元测试并行注意事项、2 MiB 调试栈上限、授权夹具清空陷阱、模块过滤语法与 jscpd 度量口径
metadata:
  node_type: memory
  type: reference
---

`ARCH-R28`（`b60a43cce`）已在锁外执行 PBKDF2 校验，`service::tests::*` 亦已改为动态端口隔离，`cargo test -p elves-harness --lib` 现默认支持多线程并行（日常改动遵守 `.agents/rules/dev-verification.md` 只跑最小定向单测，不私自跑全量）。排查测试异常或做干净副本度量时注意以下事项：

- **调试线程 2 MiB 栈上限**：Windows 调试构建测试线程默认栈仅 2 MiB。大型启动/分发类 `async` future 变大可能触发 `STATUS_STACK_OVERFLOW` 带崩整个测试进程（如深度嵌套的会话生命周期测试需 `Box::pin` 或设 `RUST_MIN_STACK=33554432`）。
- **本机授权夹具会清空远程设备授权**：`crates/elves-harness/src/tests/helpers.rs` 的 `desktop_authorization()` 会执行 `auth.devices.clear()`，使此前通过 `service_dispatch_fixture()` 创建的远程授权立即失效（401）。同一用例混测远程与本机授权时，必须先用完远程授权再创建本机授权。
- **过滤与跳过匹配陷阱**：测试过滤参数按 Rust 模块路径匹配而非目录名（例如应写 `claude::sdk::peer`、`claude::remote_queue`，写 `claude_sdk::` 会匹配 0 项却返回退出码 0）；`--skip tests::` 是子串匹配，会连 `xxx::tests::*` 一并误跳。
- **并行偶发失败判定**：`cargo-nextest` 每用例独立进程会掩盖进程内全局状态（如 `set_app_state_dir_for_tests`）的竞争，不能用来证明进程内并行安全。多线程下偶发失败时，先核查被测逻辑是否依赖生产墙钟超时预算（如 `workspace/mention_index.rs` 的 1.2s `git status` 超时），再用 `--exact` 单独重跑对比干净基线。
- **jscpd 大文件度量口径**：`--min-tokens 50 --min-lines 5 --max-lines 200000 --max-size 20mb --reporters json`（默认上限会跳过大文件导致漏算；并行跑 5 范围做法见 [[ratchets-gate-split-parallel]]）。

相关：[[shared-target-dir-worktree-breaks-assets]]、[[wsl-windows-toolchain-paths]]、[[ratchets-gate-split-parallel]]
