---
name: spend-tokens-on-key-work
description: 额度与跨工具模型调度偏好：Claude Code 内派隔离上下文的 sonnet/haiku（禁用 fork），阶段独立复核优先提供启动语交由 Gemini 执行
metadata:
  type: feedback
---

“跨模块通读超过 300 行源码优先派不继承主会话历史的只读子代理并做反证核实”已收编入 `.agents/rules/empirical-thinking.md` 第 4 节。跨工具与模型调度的具体偏好保留如下：

- **Claude Code 内模型与隔离约束**：用户每 5 小时 Claude 额度有限（约 36 美元 / 70M token），主会话聚焦定位入口、关键取舍与写方案/提示词；大批量只读勘探与测量派发全新上下文子代理并显式指定 `model: sonnet` 或 `haiku`，**严禁使用 `fork`**（避免复制长主会话上下文）。
- **跨工具委托与独立复核**：独立阶段验收或重度实现任务，优先写成自包含执行提示词或一句简短启动语（如“复核阶段 3”），由用户转交 Antigravity（`Gemini Carbon (High)` / `Gemini Neon (XHigh)`）执行。

相关：[Agent 工作流适配](../../docs/agent-rules/agent-workflow-profile.md)、[[session-ux-plan-20261226]]
