---
name: claude-sdk-transport-live-testing
description: Claude SDK 传输（claude_sdk/）真实 WSL 联调手册：wsl-elves-us 隔离 CLAUDE_CONFIG_DIR、开启持有者核对、无 Rust stream-json 探针、三种外部持有者构造与假宿主 EOF 模拟
metadata:
  node_type: memory
  type: reference
---

Claude 会话采用 SDK `stream-json` 控制协议 + WSL 内 `host.py` 宿主 + `claude_shared.py` 读取器（`crates/elves-harness/src/claude_sdk/`），实机测试统一使用 `AGENTS.md` 规定的 WSL 发行版 `wsl-elves-us`（用户 `elves-test`，模型 `gpt 6.1 sol`；现行本地代理 `crates/elves-core/src/gateway/anthropic.rs` 已支持 `/v1/messages`）。

### 1. 隔离 `CLAUDE_CONFIG_DIR` 真实联调（不碰实例自身 `~/.claude`）

- **配置派生**：在 `wsl-elves-us` 内创建临时目录（如 `/tmp/elves-real/config`），从实例 `settings.json` 派生配置（若自定义供应商 `ANTHROPIC_BASE_URL` 末尾误带 `/v1` 须在副本中去掉，防 CLI 拼出 `/v1/v1/messages` 报 404；`permissions.defaultMode` 设 `default` 便于触发审批，绝不打印密钥），并在 `.claude.json` 预置 `hasCompletedOnboarding` 与项目 trust。
- **关键开关与限制**：
  - Windows 测试进程设 `CLAUDE_CONFIG_DIR` 并加入 `WSLENV=CLAUDE_CONFIG_DIR`；临时 `#[ignore]` 实机测试验证通过后删除、不入库。
  - **必须 `test_skip_holders.store(false)`**：`cfg(test)` 下持有者核对默认关闭，不显式开启会让占用类断言假通过；判断占用应直接调 `external_holders()`（`detail()` 会吞核对错误）。
  - `cargo test` 所在 Windows 作业对象禁止 `CREATE_BREAKAWAY_FROM_JOB`，带该标志的 `wsl.exe` 会报 `os error 5`。
  - 模拟长耗时审批须用需授权的前台命令（如 `python3 -c "import time; time.sleep(100)"`，只读 `sleep` 会免审自动后台化），且需覆盖审批等待 `>60s` 场景（防 `host.py` 误设读超时断连）。

### 2. 免编译 Python `stream-json` 探针与斜杠命令记录形态

- **免 Rust 探针**：通过 `wsl.exe -d wsl-elves-us -u elves-test --exec /usr/bin/python3 -I -u - < 脚本` 启动 `~/.local/bin/claude --print --input-format stream-json --output-format stream-json --verbose --include-partial-messages --session-id <uuid>`（`--exec` 无登录 `PATH`，须写 `claude` 绝对路径），向 stdin 发 `{"type":"user","uuid":...}`，读到 `result` 帧后解析 `<CLAUDE_CONFIG_DIR>/projects/*/<sid>.jsonl`。
- **JSONL 识别规律**：网页发起的提示带 `promptSource`、`turnOrigin`、`permissionMode` 三项，CLI 内部写的记录无此三项；本地斜杠命令输出为无 `promptId` 的 `system/local_command`（`/compact` 的 `Compacted` 为 `user` 行），`command_lifecycle` 的 `command_uuid` 等于发送帧 `uuid`。

### 3. 构造外部持有者、停止时序与收尾清理

- **三种真实持有者**：先 `--output-format json` 建原生会话，再用① SDK `--resume <sid>` 保持 stdin 打开（`kind=interactive, entrypoint=sdk-cli`）、② 旧版 `--bg --resume <sid>`（`kind=bg`，须先 `claude stop <jobId>` 否则守护进程 15 秒内重拉）、③ `pty.openpty()` 交互式 `--resume <sid>`（注意对 PTY 输出按 `sk-[^\s|]*` 脱敏防泄露自定义密钥后缀）。
- **假宿主 EOF 契约**：真实连接端在写端关闭时立即断开（即便 CLI 仍在收尾 0.4～1.0 秒），`peer.rs` 假宿主必须同样“写端 EOF 即断”并用独立 `stop_delay` 模拟 CLI 退出延迟，否则“编辑须等 CLI 真正退出”用例会假通过。
- **收尾必清**：`pgrep -af` 查遗留测试 `claude-sdk-host.py` / `claude --print` 按精确 PID `kill -TERM`（切勿批量误杀正式 Elves 的 `claude-shared.py --discover`），并 `rm -rf` `/tmp/elves-real` 等含密钥副本的临时目录。

相关：[[wsl-exe-shell-variable-expansion]]、[[pgrep-pkill-f-matches-own-shell]]、[[claude-cli-parses-last-content-block]]
