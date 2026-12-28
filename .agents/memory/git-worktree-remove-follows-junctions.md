---
name: git-worktree-remove-follows-junctions
description: Windows 版 git worktree remove --force 会顺着 node_modules 里的目录联接删目标内容再报错；先 cmd /c rmdir /s /q node_modules 再删工作树
metadata:
  type: feedback
---

2026-12-25 实测：在 Windows 的 git 工作树里跑过 `npm ci` 后，直接 `git worktree remove --force` 会顺着 `node_modules/@elves/ui` 这个目录联接把目标 `packages/elves-ui` 清空，然后报 “Directory not empty” 退出（工作树登记已删，目录残留）。

**Why:** 联接指向工作树内部时只是删不干净；如果有人图快用 `mklink /J` 把主工作区的 `node_modules` 联接进工作树，会一路删到主工作区的依赖和 `packages/elves-ui`、`apps/elves-workspace` 源码，包括别的会话没提交的改动。

**How to apply:**
- 工作树里装依赖用 `npm ci --prefer-offline --no-audit --no-fund`（约 10 秒），不联接主工作区的 `node_modules`。
- 清理顺序：在工作树里 `cmd /c rmdir /s /q node_modules`（只删联接本身，实测目标 38 个文件不变），再回主工作区 `git worktree remove --force <路径>`。
- 删之前用 `find . -type l -printf '%p -> %l\n'` 看联接有没有指向工作树外面。
- 给其他 AI 写带工作树的提示词时，把这两条写进去。

相关：[[shared-target-dir-worktree-breaks-assets]]、[Agent 工作流适配](../../docs/agent-rules/agent-workflow-profile.md)、[[wsl-windows-toolchain-paths]]
