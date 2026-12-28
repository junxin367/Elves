---
name: playwright-mcp-output-in-repo
description: Playwright MCP 截图与 evaluate 输出仅限写仓库内 temp/，且清理 .playwright-mcp/ 时只删本次新增文件
metadata:
  node_type: memory
  type: reference
---

- **输出路径限制**：Playwright MCP 仅允许将截图与 `browser_evaluate` 的输出文件写入当前仓库目录内（写仓库外临时目录会被拒绝）；统一存放在已忽略的 `temp/<主题>/` 下，按 `AGENTS.md` 规定仅作本地调试验收，严禁纳入 Git 提交，任务收尾删除本次新建的临时文件。
- **`.playwright-mcp/` 增量清理**：每次导航会在仓库根 `.playwright-mcp/` 下生成 `page-*.yml` 与 `console-*.log`。因多会话可能共用工作区，使用 Playwright 前先记录 `.playwright-mcp/` 既有文件清单，收尾时**仅删除清单外且时间戳属于本次会话期间的新增文件**，不得整目录清空。

相关：[[parallel-sessions-shared-worktree]]
