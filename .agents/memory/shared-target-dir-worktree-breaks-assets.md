---
name: shared-target-dir-worktree-breaks-assets
description: 干净基线副本严禁与主工作区共用 target：同名测试产物会静默覆盖主仓二进制，且 elves-assets build.rs 会固化副本绝对路径
metadata:
  node_type: memory
  type: feedback
---

工作区 crate（`elves-harness`、`elves-core`、`elves-session-store`、`elves-assets` 等）的编译产物哈希与检出路径无关。若 `temp/` 下的干净基线副本使用 `--target-dir target` 与主工作区共用编译目录，会引发两类故障：

1. **主工作区静默运行旧基线二进制**：Cargo 仅按相对路径比对源文件 `mtime`；若副本编译晚于主仓最后一次修改，主仓再跑 `cargo test` 会直接显示 `Finished` 而不重编，实际执行的是基线旧代码（可通过 `--list` 用例总数或 panic 行号识别）。
2. **`elves-assets` 绝对路径残留致构建报错**：`crates/elves-assets/build.rs` 会将 `canonicalize()` 后的资源绝对路径写入 `target/debug/build/elves-assets-*/out/web_assets.rs` 的 `include_bytes!`，删除临时副本后主仓构建会报找不到副本内文件。

**应对规范**：基线副本一律使用独立 `--target-dir`（不拷主仓 `target`，见 [[elves-harness-compile-timing]]）；若误共用过 `target/`，切回主仓前必须执行 `cargo clean -p elves-harness -p elves-core -p elves-session-store -p elves-assets --profile dev` 并确认 `target/debug/build` 内无副本路径残留。

相关：[[elves-harness-compile-timing]]、[[harness-rust-tests-parallel-blockers]]、[[parallel-sessions-shared-worktree]]
