---
name: elves-harness-compile-timing
description: elves-harness 在工作树里的编译耗时实测，哪些省时办法有用、哪些试过没用（拷 target 没用）；安排并行子代理或估算 Rust 任务时间时看
metadata:
  node_type: memory
  type: reference
  originSessionId: c8181e6b-48f5-4ba6-bbd4-716067e9d65c
  modified: 2026-12-26T19:41:42.294Z
---

2026-12-26 实测（20 逻辑处理器、64 GB，8 线程、低优先级，另有会话在编译）：

| 做什么 | 新工作树第一次 | 改一处以后 |
| --- | --- | --- |
| 编译 `elves-harness` 测试程序 | 9～12 分钟 | 86 秒；不带调试信息 60 秒 |
| `cargo check -p elves-harness` | 2～3 分钟 | 约 10 秒 |
| `test -p elves-protocol-types` | 约 10 秒 | 约 3 秒 |

- **把 `target` 拷到另一棵工作树没用**，连增量缓存一起拷也会从头编，别再试。
- 有用的：`CARGO_PROFILE_DEV_DEBUG=0`、`CARGO_PROFILE_TEST_DEBUG=0`；`check` 单独用一个目录（`CARGO_TARGET_DIR=target/check`），就不会和编译互相等锁；纯函数放进 `elves-protocol-types`，几秒就能测。
- 编一个测试程序，单个 rustc 最多占 7.4 GB，所以同时最多编 2 个。排队脚本是 `docs/待跟进/attachments/OPT-037/执行/脚本/cargo-slot.mjs`，编译和检查各 2 个名额，空闲内存不到 12 GB 时自动等。
- 不要手动 `touch` 不存在的 `build.rs`：会凭空建出空的构建脚本，测出来的时间也作废。

相关：[[shared-target-dir-worktree-breaks-assets]]、[[wsl-windows-toolchain-paths]]、[[harness-rust-tests-parallel-blockers]]。
