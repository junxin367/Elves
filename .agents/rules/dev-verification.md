---
description: 日常需求开发与修复中的验证及 Cargo 测试边界：非必要不运行 cargo test
trigger: always_on
---

# 日常开发验证与 Cargo 测试边界（强制）

适用范围：本仓库全部日常需求开发、问题修复、重构与代码审查后的验证阶段，约束所有 `cargo` 检查、测试与打包命令。

**唯一核心原则：`cargo test` 非必要不运行。日常迭代默认只做最小耗时验证，避免无故触发分钟级 Rust 链接。**

## 按改动范围选择验证动作

| 场景 / 改动范围 | 必须执行的验证 | 禁止擅自执行 |
|---|---|---|
| 仅改文档 / 规则（`docs/`、`*.md`、`.agents/`） | 免跑构建与测试；仅核对内容与路径 | 任何 `cargo`、`node` 测试或构建脚本 |
| 仅改前端 / 脚本（`assets/harness/`、`scripts/`） | 运行 `npm --prefix apps/elves-management run format:changed`、`node scripts/check-harness-assets.mjs` 与受影响的轻量 `node --test` | 任何 `cargo` 命令或客户端/安装包编译 |
| 改 Rust（`crates/`、`apps/*/src-tauri/`），日常开发或修复 | 运行 `npm --prefix apps/elves-management run format:changed` 与 `cargo check -p <crate>`（只校验语法与类型）；若用户说明“暂不编译 / 先改着 / 后续还有需求”，跳过 `cargo check` | `cargo test`（含 `--no-run` / `--workspace` / `--all-targets`）、`cargo clippy --tests` / `--all-targets`、`build-windows-*.ps1` |
| **确有必要**运行 Rust 单测（仅限：① 用户明确要求跑单测或验收；② 正在排查具体单测失败；③ 核心逻辑无法通过读码 + `cargo check` / 轻量脚本验证且遗漏风险不可接受） | 仅运行最小受影响范围的定向 `cargo test -p <crate> --lib <filter>`（或单个 `--test <name> <filter>`）；范围不明或涉及多包时先向用户确认 | 全量 `cargo test`、`cargo test --workspace`、未请求的客户端或安装包编译 |
| 用户明确要求编译客户端 / 安装包 / Android | 仅执行 `AGENTS.md` 指定的对应专用脚本 | 未请求的平台构建、Android 构建或发布标签操作 |

## 禁止捷径与反合理化约束

- **禁止以“稳妥起见 / 顺手回归 / 跑完才算交付 / 补了单测所以跑一下”为由私自执行 `cargo test`**：`elves-harness` 内嵌大量资源，Windows MSVC 链接测试二进制常耗时 1～5 分钟，会打断连续迭代。
- **禁止通过 `cargo test --no-run`、`cargo test --all-targets` 或 `cargo clippy --all-targets` 变相触发测试目标编译链接**：日常改 Rust 只允许 `cargo check -p <crate>`。
- **禁止模糊汇报“正在编译”**：执行 `cargo check` 必须明确写「Rust 语法/类型检查」；执行 `cargo test` 必须明确写「Rust 定向单元测试」；不得误导用户以为在编译正式程序或安装包。
- **禁止虚报完成度**：跳过 `cargo check` 或 `cargo test` 时，不得宣称“已完整测试/验证通过”。

## 汇报与完成标准

每次代码改动交付的最终回复必须分别列明以下两项（缺一不可）：

1. **已执行验证**：列出实际运行的命令与结果（未运行则明确写「无」）。
2. **未执行的 Rust 项**：明确列出跳过项（例如「未运行 `cargo test`」「未编译客户端/安装包」）。
