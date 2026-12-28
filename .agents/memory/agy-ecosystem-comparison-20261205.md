---
name: agy-ecosystem-comparison-20261205
description: Antigravity 官方合规使用边界（#1505）、ACP 已知上游未解限制（#1812/#1884/#1966）及与 T3 Code / Orca 的对接对照
metadata:
  node_type: memory
  type: reference
---

Elves 自身的 `agy acp` 共享进程池（`acp_pool.rs`）、空闲换代回收（`runtime_reclaim.rs`）、后台无锁静默 `agy update`（`agy_update.rs`）与 `agy usage --json` 额度查询均已落地并写入 `AGENTS.md` 与 `docs/product-standards/providers/antigravity.md`。以下保留上游官方边界、未解 Issue 与生态参考结论：

- **Google 第三方对接合规边界（`antigravity-cli` Issue `#1505` 维护者答复）**：允许以单用户、交互、有人在场方式调用本机未修改的 `agy acp` 使用个人登录（`oauth-personal`），须如实上报 `clientInfo`（附加系统提示走 `_meta.antigravity.systemPrompt.append`）；**禁止**包装 headless `agy -p`、提取/转发凭据或轮换账号；后台索引、定时无人值守批处理、自主多代理循环不得使用个人登录（须改用 API Key 或 `agent-platform`）。
- **影响功能的上游已知限制**：
  - `#1812`：`agy acp` 忽略环境变量 `AGY_CLI_AUTO_COMPACT_OVERRIDE`（Elves 保留自动压缩阈值配置项，待上游 ACP 支持后生效）。
  - `#1834` / `session/fork`：`agy 1.5.24+` ACP 虽提供 `session/fork`，但仅支持整段会话复制（无轮次截断位置参数），无法替代 `/rewind`（官方 `/rewind` 会连带回退非 shell 修改的工作区文件 `#713`/`#851`）。
  - `#1461`：后台任务完成后的被动唤醒帧无“续跑结束”显式标记，各客户端均依赖安静期收尾。
  - `#1966`：默认权限模式下 MCP 工具与子智能体内部工具调用不触发 `session/request_permission` 审批帧。
  - `#1884`（主要见于 Linux/macOS）：同数据目录下并发启动新 `agy` 进程可能对运行中会话误触发“启动崩溃恢复”（取消后台任务并写入 `stopped due to server restart`）；Linux 隔离 `HOME` 会丢失密钥环/登录态，不可照搬 Windows `USERPROFILE` 隔离法，亦严禁复制凭据文件。
- **T3 Code / Orca 对照参考**：T3 Code 采用每会话独立托管 ACP 运行时 + 独立配置目录，编辑回退靠重开新会话注入文本摘要（丢失原生工具与思考块）；Orca 采用同账号单共享 `agy acp` 进程并在方言层额外细分 `VALIDATION_REQUIRED`、思考签名损坏、空输出重试与 `agy.security.warning` 等状态。

相关：[[agy-mock-gemini-api]]
