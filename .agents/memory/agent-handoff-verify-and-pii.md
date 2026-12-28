---
name: agent-handoff-verify-and-pii
description: Antigravity 桌面版与 agy CLI（Windows/WSL）会话转录位置差异，以及排查 agy 执行耗时的时间戳计算方法
metadata:
  node_type: memory
  type: reference
---

接手其他代理改动时的四项 Git 反作弊审计（查规范删改、门禁收紧掩盖删测试、需求注释流失、PII 残留）及压缩后重读原文规则，已正式收编入 `.agents/rules/empirical-thinking.md` 第 5 节、用户级 `adversarial-acceptance` 技能（本仓取值见 `docs/agent-rules/agent-workflow-profile.md`）及 `GEMINI.md`；验证范围遵守 `.agents/rules/dev-verification.md`（不私自扩大为全量 `cargo test`）。核查 Antigravity 会话原始记录与耗时分布时按以下路径定位：

### 1. Antigravity 桌面版与 `agy` CLI 会话记录位置

- **Windows Antigravity 桌面版**：`%USERPROFILE%\.gemini\antigravity\brain\<id>\.system_generated\logs\transcript.jsonl`，后台任务日志在同级 `tasks/`。
- **Windows `agy` CLI 版**：`%USERPROFILE%\.gemini\antigravity-cli\brain\<id>\.system_generated\logs\`。
- **WSL `agy` CLI 版**（用户指定 `<WSL发行版> antigravity <id>` 时）：位于对应 WSL 发行版内的 `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/`，不在 Windows 侧。
- **读取要点**：`transcript.jsonl` 会将长回复截断为 `<truncated N bytes>`，核对完整方案、模型字段（`model`）或修改路径（`tool_calls[].args.Path`）时读同目录 `transcript_full.jsonl`；产出的构件文档在 `brain/<id>/*.md`；派发的子代理清单在 `.system_generated/subagents/<subId>.json`（含 `conversationId`、`role`、`spawnStepIndex`），子代理自身日志在 `brain/<conversationId>/.system_generated/logs/`。

### 2. 统计 `agy` 执行耗时的时间戳陷阱

- `PLANNER_RESPONSE` 行的 `created_at` 是模型**开始生成**的时刻而非生成结束时刻；直接用相邻两行 `created_at` 相减会把模型写代码的时间误算进工具耗时。
- 工具返回正文内自带 `Created At` 与 `Completed At`：`Completed At - Created At` 才是实际命令耗时，`Created At` 减去上一条 `PLANNER_RESPONSE.created_at` 才是模型推理生成耗时。
- 后台任务总耗时见系统通知 `Task id ".../task-N" finished ... Duration: XmYs` 及 `tasks/task-N.log`；`fastsh` `run_batch` 单次硬上限为 3 分钟（超时报 `context deadline exceeded`）。

相关：[[parallel-sessions-shared-worktree]]、[[review-by-codex-session-id]]
