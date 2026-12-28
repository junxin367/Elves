---
name: user-level-instruction-files
description: 通用规则与项目 AGENTS.md 的职责边界，以及 Claude / Antigravity(agy) / Codex 五份用户级指令文件的同步拓扑
metadata:
  node_type: memory
  type: reference
---

### 规则归属边界

- **模型通用通病写进用户级文件**：如完成判定、先改现有测试、临时文件清理等跨项目通用行为约束，用精简通用措辞写入各工具的用户级指令文件，不堆进项目 `AGENTS.md`。项目 `AGENTS.md` 只放本仓专属约束（门禁脚本、端与实例规范、`DESIGN.md` 等，控制在 22,000 字节内）。
- **单工具专属规则先确认范围**：「上下文压缩与恢复」按用户 2026-12-16 决定**仅加给 `agy`（`GEMINI.md`）**，不写入 Claude 和 Codex 的用户级文件。后续新增针对特定工具的规则时，先向用户确认同步范围。

### 五份用户级指令文件同步拓扑（UTF-8、无 BOM、LF）

| 工具 | 路径（泛化） | 同步关系与禁动区域 |
| --- | --- | --- |
| Antigravity / `agy`（Windows） | `%USERPROFILE%\.gemini\GEMINI.md` | 含「需求验收与完成判定」及 `agy` 专属「上下文压缩与恢复」主本 |
| Antigravity / `agy`（WSL） | `~/.gemini/GEMINI.md` | 由用户自行从 Windows `GEMINI.md` 复制同步，Agent 不要主动修改 |
| Claude Code（WSL） | `~/.claude/CLAUDE.md` | 与 Windows `GEMINI.md` 去掉「上下文压缩与恢复」一节后的通用部分保持一致 |
| Codex（Windows） | `%USERPROFILE%\.codex\AGENTS.md` | 含通用验收规则及 Windows Shell/rg 等章节；末尾 `<!-- fastsh:start -->` 托管块切勿改动 |
| Claude Code（Windows） | `%USERPROFILE%\.claude\CLAUDE.md` | 含通用验收规则；末尾 `CodeGraph` 托管块切勿改动 |

- Gemini 侧实际运行的是 `agy` CLI（Windows `%LOCALAPPDATA%\agy\bin\agy.exe`、WSL `~/.local/bin/agy`），未安装 `gemini` CLI；`agy` 额外加载 `~/.gemini/config/rules/*.md`（如 Windows 侧 `fastsh.md`）与仓库 `.agents/rules/*.md`。
