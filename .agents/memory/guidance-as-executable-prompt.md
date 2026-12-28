---
name: guidance-as-executable-prompt
description: 给其他 AI 执行的指导提示词本仓专属规范：agy 定向测试授权声明、运行中禁改正式提示词、等整轮跑完再纠偏、工作树与 CDP 探针防呆
metadata:
  node_type: memory
  type: feedback
---

通用防取巧自检、双模型正反对抗验收（`Gemini Carbon (High)` 只读代码 + `Gemini Neon (XHigh)` 动手实测）、单文件 `<30 KB` 拆分、首行压缩重读锚点及命令目标环境实测，已正式收编入 `.agents/rules/empirical-thinking.md`、`.agents/skills/adversarial-acceptance/SKILL.md` 与 `.agents/skills/prototype-driven-planning/SKILL.md`。在本仓库编写或监督执行提示词时，额外遵守以下项目专属约束：

- **落盘位置与技能前置**：提示词放 `docs/待跟进/YYYY-MM-DD-<主题>-执行提示词.md`（本地目录，不入 Git），动笔前先读 `enforcing-prompt-writing-rules` 技能，并在对应待跟进台账登记链接。
- **衔接 `dev-verification.md` 授权声明**：`agy` 常驻规则禁止私自扩大测试且要求跨多 Rust crate 先请用户确认定向单测。提示词中必须直接列出需执行的 Rust 定向测试命令，并明文注明“用户发出本提示词即视为已确认该测试清单”；指定子代理模型用显示名（`TypeName: "self"`）并写明系用户要求。
- **运行中禁改正式提示词 & 等整轮跑完再纠偏**：执行方在上下文压缩重读时会立即读到磁盘上的提示词变更并抢跑生效。执行期间若有调整，必须先写独立草稿文件待用户确认，不得直接改正式提示词；除非即将发生丢数据等不可逆操作，不在运行中途插入暂停/改向指令，一律等本轮结束、确认无在途子代理后，先盘点终态再一次性对照基线提交纠偏。
- **并行工作树与工具互斥**：写代码的子代理在 Windows `git.exe` 创建的 `.worktrees/` 内工作且**禁止 `git commit`**，由协调者核对后集成提交；`slopo` 共用索引库与本地向量服务，严禁并发调用；严禁执行 `git worktree prune`（避免误伤工作区外挂载的其他工作树），删除工作树前按 [[git-worktree-remove-follows-junctions]] 先删 `node_modules`。
- **CDP 运行时验收与停机判据**：规定共用工具目录、单单元独立探针文件且只做局部编辑，由运行器机械控制总时限与单单元重试上限；全局停机条件必须直接检查“后端日志/设置/会话目录是否发生真实违规写入”，不得把已被页面 403 正常拦截的保护触发当成全局停机。

相关：[[git-worktree-remove-follows-junctions]]、[[elves-ai-debug-cdp-access]]、[[spend-tokens-on-key-work]]
