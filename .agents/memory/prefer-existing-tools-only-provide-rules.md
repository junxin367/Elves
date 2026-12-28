---
name: prefer-existing-tools-only-provide-rules
description: 工程基础设施（如格式化）优先引入成熟工具或插件，仓库只放规则配置，不自写同类功能
metadata:
  node_type: memory
  type: feedback
  originSessionId: 1ea7be1e-224c-4bbd-93a3-edb4961baf12
  modified: 2026-12-12T14:29:33.331Z
---

用户在 2026-12-12 讨论格式化建设时问：“格式化工程有没有引入一些插件来进行格式化，避免都是我们自己去写，最多是我们提供规则而已”。我随后把方案改为：JS 用 Biome，Rust 用 rustfmt，提交前检查用 Lefthook，再加一个 Claude Code 钩子。仓库只放 `biome.json`、`lefthook.yml` 和 npm 脚本；自写代码只剩钩子转交路径的脚本和一个门禁指标。

**Why:** 自写的格式化、筛选、钩子管理代码需要长期维护，行为也可能和工具不一致；用户希望把精力放在规则上。

**How to apply:** 设计格式化、lint、提交钩子、检查流水线这类基础设施时，先查成熟工具自带的能力（检查模式、只处理暂存或改动文件、Git 集成），再写配置。确实需要自写时，在方案里单列“自写代码”并说明原因；工具做不到的需求，先告诉用户缺口，不要直接补写。相关：[Agent 工作流适配](../../docs/agent-rules/agent-workflow-profile.md)
