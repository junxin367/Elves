---
description: 日常需求开发与修复中的验证、定向测试与 Cargo 测试边界
trigger: always_on
---

# 日常开发验证与定向测试边界（强制）

适用范围：本仓库全部日常需求开发、问题修复、重构与代码审查后的验证阶段，约束所有 `cargo` / `node` 检查、测试与打包命令。

**核心原则：开发完源码后必须运行最小受影响范围的定向测试；严禁私自扩大为全量测试或擅自构建客户端/安装包。**

## 按改动范围选择验证动作

| 场景 / 改动范围 | 必须执行的验证 | 禁止擅自执行 |
| --- | --- | --- |
| 仅改文档 / 规则（`docs/`、`*.md`、`.agents/`） | 免跑构建与测试；仅核对内容与路径 | 任何 `cargo`、`node` 测试或构建脚本 |
| 仅改前端 / 脚本（`assets/harness/`、`apps/elves-workspace/`、`packages/elves-ui/`、`scripts/`） | 运行 `npm --prefix apps/elves-management run format:changed`、`node scripts/check-harness-assets.mjs` 与最小受影响范围的定向 `node --test <file>`；改 `apps/elves-workspace/` 或 `packages/elves-ui/` 时另运行 `npm run workspace:check` | 任何 `cargo` 命令或客户端/安装包编译 |
| 改 Rust（`crates/`、`apps/*/src-tauri/`），日常开发或修复 | 运行 `npm --prefix apps/elves-management run format:changed`、`cargo check -p <crate>` 与最小受影响范围的定向单测 `cargo test -p <crate> --lib -- <filter>`（或单个 `--test <name> -- <filter>`）；仅当用户明确要求跳过时可跳过 | 全量 `cargo test`、`cargo test --workspace`、`cargo test --all-targets`、`cargo clippy --all-targets`、`build-windows-*.ps1` |
| 改动跨多个 Rust crate 或受影响单测范围不明 | 先列出拟执行的最小定向单测清单向用户确认，再执行 | 未确认直接全量跑测 |
| 用户明确要求编译客户端 / 安装包 / Android | 仅执行 `AGENTS.md` 指定的对应专用脚本 | 未请求的平台构建、Android 构建或发布标签操作 |

## 会话体验自动检查与回放录制约束

- 改到会话相关路径（`apps/elves-workspace/src/**` 且排除 `apps/elves-workspace/src/pages/**`、`apps/elves-workspace/vite.config.ts`、`apps/elves-workspace/scripts/build-workspace.mjs`、`packages/elves-ui/src/**`、`assets/harness/**/*.{js,css}` 与 `assets/harness/*.html` 且排除 `assets/harness/app/**` / `assets/harness/management/**` / `assets/harness/vendor/**`、`scripts/experience/**`、`scripts/parity/mock-harness-server.mjs`、`package-lock.json`）时，必须跑 `npm run experience:check`，不算私自扩大测试。
- 先跑 `npm run experience:check` 通过再提交，内容没变时提交前钩子会直接放行；提交命令的超时至少给 5 分钟。
- 改了后端推送（`crates/elves-harness/src/{claude,antigravity,codex}*`、`crates/elves-harness/src/{claude,antigravity,codex}*/**`）的事件种类、字段或间隔，必须重新录制回放数据（`npm run experience:record`）。

## 禁止捷径与反合理化约束

- **禁止改完源码后私自跳过定向测试**：仅运行 `cargo check` 不能验证运行时行为与边界回归，除用户明确说明“跳过测试 / 先改着”外不得省略定向测试。
- **禁止以“稳妥起见 / 顺手全量回归”私自扩大为全量 `cargo test` 或 `--all-targets`**：`elves-harness` 内嵌大量资源，全量测试与多目标链接耗时长，会打断连续迭代。
- **禁止模糊汇报“正在编译”**：执行 `cargo check` 写「Rust 语法/类型检查」；执行定向 `cargo test` 写「Rust 定向单元测试」；不得误导为正在编译正式客户端或安装包。
- **禁止虚报完成度**：未运行全量测试或未在安装包实机复核时，不得宣称“已全量测试/实机验收通过”。

## 台账状态与汇报输出契约

- **台账状态口径**：本仓库 `docs/待跟进/` 三份台账（问题索引、优化列表、代码维护索引）不使用「待验证」状态；源码开发完成且受影响定向测试通过后，统一记为 **`已实现`**（待后续实机确认或随发版核销后标为 `已关闭`）。
- 每次代码改动交付的最终回复**必须**分别列明以下两项（缺一不可）：
  1. **已执行验证**：列出实际运行的命令、命中用例数及通过/失败结果（未运行写「无」）。
  2. **未执行项**：明确列出跳过项（例如「未运行全量 `cargo test`」「未编译客户端/安装包」）。
