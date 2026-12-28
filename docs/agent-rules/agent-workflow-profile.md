# Agent 工作流适配（Elves）

适用范围：在本仓库使用项目技能 [`prototype-driven-planning`](../../.agents/skills/prototype-driven-planning/SKILL.md)（方案规划）及用户级技能 `execution-prompt-authoring`（指导提示词）、`adversarial-acceptance`（对抗验收）时，技能开工前的 Project Context Pre-flight 以本文件为本仓取值。通用方法以技能正文为准，常驻要求见[实证思考规则](../../.agents/rules/empirical-thinking.md)；本文件只写 Elves 专属的对象、路径、命令和约束，与技能冲突时以本文件和 `AGENTS.md` 为准。

## 1. 仓库、基线与临时目录

- 单仓库，基线记录当前 `HEAD`。工作区常混有其他会话未提交的改动，度量与原型一律在 `git archive` 导出的干净副本上做。
- 临时目录为 `temp/`（已被 `.gitignore` 忽略），完成后删除本次产生的副本和探针。
- Git 与构建命令按 `AGENTS.md`「WSL 中的工具调用」使用 Windows 宿主机工具；`git.exe` 带 `--no-pager` 并重定向 `< /dev/null`。

## 2. 方案规划取值

- **四层链路**：① CLI 原生转录与日志（Codex `rollout-*.jsonl`、Claude 会话 JSONL、Antigravity `brain/<id>` 转录）→ ② Harness 后端状态机与实时推送 → ③ 读取接口返回的快照 → ④ 前端逐帧 DOM 与画面。
- **使用占比**：按三实例（Codex、Claude、Antigravity）×端（Windows 客户端、PC 网页、手机网页与 Android）×会话类型（主会话、侧边会话、子智能体会话）核对真实记录与现有测试覆盖。
- **额外的 Heavy 触发**：帧率与掉帧、流式渲染节奏、滚动锚定与跳动、会话保活与切换。
- **阶段 0 的标尺**：会话体验相关改动用回放检查（`npm run experience:check`）；修跳动、闪烁、掉帧必须先加一条修复前会失败的回放（`AGENTS.md`「会话体验防退化约定」）；改后端推送的事件种类、字段或间隔后，重新录制回放数据（`npm run experience:record`）。
- **构建与定向测试**：按[日常开发验证规则](../../.agents/rules/dev-verification.md)选择命令；跨多个 Rust crate 或范围不明时，先把定向测试清单交用户确认。
- **探针政策**：允许红绿探针与故障注入，不需要另外征求同意；新增测试的长期或临时去留按用户全局规则判断。

## 3. 指导提示词取值

- **落盘位置**：`docs/待跟进/YYYY-MM-DD-<主题>-执行提示词.md`。该目录只保留在本地，不纳入 Git；写完后在对应待跟进台账登记链接。
- **执行方与读取上限**：Antigravity `agy`（Windows 与 WSL）单次读取 46 KB，Codex（Windows）项目说明读取 32 KiB，Claude Code（WSL）；单文件按 30 KB 以内拆分。
- **定向测试授权声明**：`agy` 常驻规则禁止私自扩大测试，跨多个 Rust crate 时要求先确认。提示词中直接列出要执行的 Rust 定向测试命令，并写明“用户发出本提示词即视为已确认该测试清单”；本仓以用户发出提示词作为确认，不需要在写提示词前另外征得同意。
- **子代理模型**：用显示名指定（`TypeName: "self"`），并写明这是用户的要求。
- **并行工作树**：写代码的子代理在 Windows `git.exe` 创建的 `.worktrees/` 内工作，禁止 `git commit`，由协调者核对后集成提交。禁止执行 `git worktree prune`，以免误删工作区外挂载的其他工作树；删除工作树前先删 `node_modules`，因为目录联接会被跟随删除（见记忆 `git-worktree-remove-follows-junctions`）。
- **工具互斥**：`slopo` 共用索引库与本地向量服务，禁止并发调用。
- **文件占用**：提示词涉及 `AGENTS.md`「临时约定」列出的会话体验修复文件时，先停下告诉用户。
- **CDP 运行时验收**：规定共用的工具目录，每个验收单元使用独立的探针文件且只做局部编辑，由运行器机械控制总时限与单元重试上限。全局停机条件直接检查后端日志、设置和会话目录是否发生真实违规写入；页面返回 403 属于保护正常生效，不触发停机。
- **测试写入边界**：真实写操作只针对用户专用的 `test` 项目目录；Claude 实机测试使用 `wsl-elves-us`，不读写用户日常的私有 WSL 实例（见记忆 `test-project-write-boundary`）。

## 4. 对抗验收取值

- **差异审计 1 的规范路径**：`AGENTS.md DESIGN.md docs/ .agents/`。
- **差异审计 3 的需求注释标记**：`用户(明确)?要求|用户指定`（对应 `AGENTS.md`「用户特定要求的代码注释」）。
- **差异审计 4**：新增文件与录制回放数据须零本机邮箱、零密钥、零私有绝对路径。
- **门禁**：`node scripts/check-arch-ratchets.mjs`、`node scripts/check-harness-assets.mjs`；改动会话相关路径时加跑 `npm run experience:check`。
- **相邻面探测（Reviewer B 优先项）**：手机视口加 4 倍 CPU 降速，并按 `Script` / `Style` / `Layout` 拆分帧耗时；切走 1 个与 N 个会话（触发保活淘汰）后在流式输出中途切回；窗口前后台可见性切换；1 MB 高频输出洪泛；全部用户滚动与输入方式，对照程序布局钳制；远程网页入口与 Elves 本机客户端分别验收。
- **性能测量前**：先确认本机没有构建或测试进程在跑；不与其他会话同时测帧率。
- **审查模型**：双审查按用户偏好分配，Reviewer A（只读代码审查）用 `Gemini Carbon (High)`，Reviewer B（动手实测）用 `Gemini Neon (XHigh)`。
- **收尾**：清理探针在 `test` 项目中创建的会话和临时数据。
