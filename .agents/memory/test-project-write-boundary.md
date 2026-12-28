---
name: test-project-write-boundary
description: 实机与 Debug 测试写操作边界：真实写动作仅限用户专用 test 项目目录，严禁读写用户日常私有 WSL 实例（按 distribution 识别哈希 ID）
metadata:
  node_type: memory
  type: feedback
---

用户在 2026-12-19 明确划定的实机 / Elves Debug 运行时测试安全边界：

- **写操作仅限专用 `test` 测试项目目录**：实机或 Debug 验收时，读取其他项目的会话列表、历史或文件允许只读访问；但凡**真实到达后端**的 `/api/action/*`（新建会话、发送、引导、编辑、删除等）、修改项目文件或真实 CLI 执行，**只能**针对用户指定的专用 `test` 项目目录执行（探针必须在前端/代理层默认拦截一切未模拟的写请求，防止漏到侧栏首个真实业务项目）。
- **严禁读写用户日常私有 WSL 会话实例**：Claude 实机测试一律使用 `AGENTS.md` 规定的 `wsl-elves-us`（用户 `elves-test`）或模拟虚拟实例，**用户日常工作所用的私有 WSL 实例既不允许写也不允许读**。
- **WSL 实例哈希 ID 识别与屏蔽方法**：Elves 的 WSL 实例 ID 格式为 `{backend}:wsl:<sha256(发行版小写, 用户)前 24 位>`（见 `crates/elves-harness/src/instances.rs`），ID 本身不含发行版明文，必须按实例对象的 `distribution` / `environmentId` 字段识别。在 Debug 共享设置中屏蔽非测试实例时，须先读出完整 `sessionInstances` 表、仅将目标私有实例改为 `false` 后整表写回（切勿局部覆盖导致 `codex:local` 等被一并关闭），且侧栏读取请求需显式带 `enabledInstanceIds` 过滤。

相关：[[elves-ai-debug-cdp-access]]、[Agent 工作流适配](../../docs/agent-rules/agent-workflow-profile.md)
