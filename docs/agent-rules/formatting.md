# 代码格式化与提交前检查约束

本文件约束 Elves 仓库内前端 JS/TS、Node 脚本与 Rust 代码的统一格式化、提交前拦截和门禁要求（来源：`ARCH-R18`）。

## 适用范围与工具

| 范围 | 工具 | 配置与检查方式 |
| --- | --- | --- |
| `assets/harness/**/*.js`（排除 `vendor/`、`management/`、`app/`）、`scripts/**/*.{js,mjs}`、`packages/**/*.{ts,tsx}`、`apps/elves-workspace/src/**/*.{ts,tsx}` | Biome（仅格式化，关闭 lint 与 assist） | 根目录 `biome.json`（行宽 160、`expand: "auto"`、2 空格、双引号、分号、LF、尾逗号 `all`、箭头函数单参 `asNeeded`） |
| 全部 Workspace Rust crate | `rustfmt`（`cargo fmt`） | Rust 默认规则（edition 2024） |
| 提交前拦截 | Lefthook | 根目录 `lefthook.yml` |
| 编辑器基础约定 | EditorConfig | 根目录 `.editorconfig` |
| 暂不纳入 Biome | CSS、HTML、JSON、Markdown、Python、PowerShell、Android Java、`apps/elves-management/src` | 保持各自既有规范与检查 |

## 日常命令

- **格式化本次改动文件（推荐，改完代码后执行）**：`npm --prefix apps/elves-management run format:changed`（自动处理已跟踪与未跟踪的改动 JS/MJS、TS/TSX 与 Rust 文件）。
- **检查全部前端 JS/TS 与脚本格式**：`npm --prefix apps/elves-management run format:check`（退出码 0 表示通过）。
- **检查全部 Rust 格式**：`cargo fmt --all -- --check`。
- **全量写入前端 JS/TS 与脚本格式**：`npm --prefix apps/elves-management run format`。
- **架构与格式总门禁**：`node scripts/check-arch-ratchets.mjs`（含 `rustfmt` 与 `frontendFormat` 两项，基线均为 0，随 CI 自动生效）。

## 提交前检查与跨工具约束

- 本仓库不绑定单一 AI 工具机的编辑后自动改写钩子，统一通过 Git `pre-commit`（Lefthook）与架构门禁暴露并拦截未格式化代码：
  - 新克隆或缺少本地钩子时，在仓库根目录运行 `npx --prefix apps/elves-management lefthook install`（或进入 `apps/elves-management` 执行 `npx lefthook install`）。
  - `pre-commit` **只检查、不自动修改也不自动重新暂存**（多个会话共用同一工作区时，自动重暂存会把其他会话未暂存改动带进本次提交）。
  - 提交时若暂存区包含未格式化的 JS/MJS、TS/TSX 或 `.rs` 文件，`git commit` 直接失败并打印修复命令 `npm --prefix apps/elves-management run format:changed`，由当前开发者或 AI 代理修复并重新暂存后再提交。
- 在 WSL 下执行 `npm` / `node` / `cargo` / `git` 仍须遵守 `AGENTS.md` 的 Windows 宿主机工具与无窗口启动约束。

## 禁止事项

- 禁止通过把多条语句压成一行或把多变量声明合并为一行来绕过行数门禁；禁止添加 `biome-ignore`、`prettier-ignore`、`#[rustfmt::skip]` 或私自扩充忽略列表。
- 禁止自写格式化脚本、文件筛选脚本或替代工具自带命令。
- 禁止修改 JS/MJS 文件的 LF 行尾；若 Rust 某段长表达式触发 `rustfmt` 放弃排版，拆分为具名局部变量或辅助函数后重新运行 `cargo fmt`。
- 查看历史归因时，可按需启用根 `.git-blame-ignore-revs`：`git config blame.ignoreRevsFile .git-blame-ignore-revs`。
