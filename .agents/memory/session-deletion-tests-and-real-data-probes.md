---
name: session-deletion-tests-and-real-data-probes
description: 永久删除与 AGY 会话发现测试（Python 进 CI、Rust 需大栈、双端共享夹具），以及对真实 WSL 和 WAL 数据库只读复测的做法
metadata:
  node_type: memory
  type: reference
---

会话永久删除与 Antigravity 会话发现的测试布局及真实数据只读取证规范：

- **Python 测试（Linux / WSL）**：`python3 -I -B scripts/session-deletion.test.py`（依赖 `fcntl` 与 `/proc`）与 `python3 -I -B scripts/agy-discovery.test.py`，CI 在 `main-tests.yml` / `pr-build.yml` 的 `wsl-deleter-tests`（`ubuntu-latest`）任务中执行。
- **Rust 与 Python 共享夹具双向同步**：删除计划夹具位于 `scripts/fixtures/session-deletion/{agy,claude}-prepare-cases.json`（覆盖 `prepare`），AGY 发现夹具位于 `scripts/fixtures/agy-discovery/cases.json`（本机 `local_store::discover_local_sessions` 与 WSL `antigravity/wsl_discover.py` 共读）。修改任一侧规则时必须同步另一侧与共享夹具。
- **Rust 删除测试需加大线程栈**：运行深度生命周期与删除测试（如 `service_side_lifecycle`）时须设 `RUST_MIN_STACK=33554432`（WSL 调 `cargo.exe` 同步加 `WSLENV=RUST_MIN_STACK`），避免默认 2 MiB 调试栈溢出。
- **真实 WSL 只读复测 `prepare / discover`**：将请求 JSON 注入 `sys.stdin = io.StringIO(...)` 拼在脚本前，经 `stdin` 传给 `/mnt/c/Windows/System32/wsl.exe -d <发行版> -u <用户> --cd "~" --exec python3 -I -B -`（禁放命令行参数防超 32K 上限）；仅允许跑只读 `prepare`/`discover`，严禁对真实会话执行 `delete`。
- **只读检查 WAL SQLite 库**：从 WSL 直接跨盘打开 Windows 侧 WAL 模式数据库（如 `~/.elves/harness.db` 或 AGY `conversation_summaries.db`）会报 `disk I/O error`。须将 `.db`、`.db-wal`、`.db-shm` 三个文件一并复制到仓库 `temp/` 下以 `mode=ro` 打开，分析完毕立即删除（内含会话内容）。

相关：[[wsl-exe-shell-variable-expansion]]、[[harness-rust-tests-parallel-blockers]]
