---
name: claude-state-sharded-persistence
description: Claude 会话内存脏追踪与 SQLite 持久化契约：change 与 change_lazy 的分工、必须立即 flush 的场景及测试重载注意事项
metadata:
  node_type: memory
  type: project
---

`ARCH-R02` 已将 Claude 会话落盘存储由早期单文件 / `claude-session-turns/<id>.json` 侧文件全面迁入 SQLite `session-store.db`（经 `crates/elves-harness/src/session_store_bridge.rs` 读写，现行代码明确断言不再写旧 JSON 侧文件）。修改 `claude_store.rs` / `claude.rs` 状态与快照同步逻辑时须保持以下内存与刷盘契约：

- **脏追踪容器**：`Turns`（`DerefMut` 与可变迭代自动递增 `rev`，整体赋值用 `turns.set(vec)`）与 `Conversations`（仅 `get_mut`/`insert` 记脏，无 `DerefMut` 防漏记；`get_mut_silent` + `touch()` 仅供调用方自行判定变更，`untracked` 仅供启动归一化）。
- **`change` vs `change_lazy` 分工**：
  - `change`：用于用户主动写操作，带单会话级修改前副本 `rollback` 并等待持久化完成；已读、置顶、重命名走 `change_metadata` 不占会话执行锁。
  - `change_lazy`：用于高频原生快照同步（如 `apply_shared_snapshot`），仅改内存并 `schedule_flush`（2～30 秒自适应合并），**无回滚机制**，闭包内必须先完成所有可能失败的步骤再改内存状态。回退用量账本（`spent_requests`）变化与新登记会话必须**立即 `flush`**，不得等待延迟合并。
- **测试重载注意**：单元测试在重建 `Claude::new` 验证持久化前，凡经过 `change_lazy` 的修改必须先显式调用 `service.flush().await`（等价于正式退出的 `release()` 收尾）。

相关：[[claude-sdk-transport-live-testing]]、[[harness-rust-tests-parallel-blockers]]、[[local-date-is-utc8-not-sandbox-clock]]
