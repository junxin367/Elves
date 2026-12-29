---
name: opt037-execution-prompt-20261227
description: OPT-037 执行提示词（交给 agy 的 Gemini 4 Neon XHigh，按组并行）的位置、阶段先后、我替用户定的事，以及写提示词时查代码、实测得到的关键结论；用户报告某阶段做完或要求复核时先看
metadata:
  node_type: memory
  type: project
  originSessionId: c8181e6b-48f5-4ba6-bbd4-716067e9d65c
  modified: 2026-12-26T19:41:36.744Z
---

2026-12-27（用户本地日期）写好，用户还没说开始。主文件 `docs/待跟进/2026-12-27-OPT-037-开发执行提示词.md`，其余在 `docs/待跟进/attachments/OPT-037/执行/`（接口契约、阶段 1～5、并行、复核、`脚本/cargo-slot.mjs` 和 `worktree.mjs`）。实测结论和旧进展分别拆到同目录的 `实测事实.md`、`跟进记录.md`。都不进 Git。

**启动语**：“请完整阅读 docs/待跟进/2026-12-27-OPT-037-开发执行提示词.md，执行阶段 1”。复核时说“复核阶段 N”。

**先后**（和 [[session-ux-plan-20261226]] 错开）：阶段 1 后端基础随时可做，6 个组并行；阶段 2 三类实例切换等会话体验 0.6 提交；阶段 3 界面等会话体验 3.7（12-29 新增文件/变更重负载推栏 60FPS 阶段）提交，且不能和它的阶段 4 同时做；阶段 4 周边；阶段 5 最后验收并删开关。真实模型消息上限 15、15、80 条，只在阶段 3～5 用。体验检查项 E25 归会话体验阶段 1，OPT-037 界面体验检查编号按合入时最新未占用号顺延。

**效果稿**（`multi-cli-switch-ui-preview.html`，用户的 agy 会话 48643613 画的，已看过、已并入方案 2.6）。稿子没定的几处我按用户目标定了，用户还没逐条认可：首次提醒只到第一次切换成功；去掉两个弹窗；交接胶囊往上翻时贴在输入区上沿，不自动滚动；Codex 普通发送结果未知也自动核对；回复底栏的实例图标只在切换过的聊天显示；只有 1 个实例时不显示实例栏；实例名用 `label()` 的写法。

**写的时候查实的：**
- Claude 运行中也能挂历史工具：`mcp_set_servers` `{"servers":{"elves_history":{"type":"sdk","name":"elves_history"}}}`，0.05 秒生效，后台命令不受影响；仍会来问一次 `can_use_tool`。脚本 `claude_live_mount.py`。Codex、AGY 运行中挂不上。
- `claude/history/updated` 的 `turnIds` 是单个 Claude 会话的完整清单，只换 ID 不补其他段，页面会把别的实例的轮次删掉。
- 页面有两处保护会挡住新成员的数据：`permissionRevision` 只升不降（会一直显示旧实例的“完全访问”）；作废过的 `queueEpoch` 不再接受（A→B→A 后排队消息不显示）。
- “切换过”= 有两段以上。没切换过的聊天必须逐字节不变，只有契约第 1 节列的 5 处例外。

**How to apply:** 执行方汇报后，按 `执行/复核.md` 复核，先看没切换过的聊天有没有变、三类实例是不是都测了；改契约要看它写明的“原来、改成、原因”。背景和用户决定见 [[opt037-cross-instance-review-20261223]]，编译耗时见 [[elves-harness-compile-timing]]。
