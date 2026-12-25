---
description: 统一代码格式化与提交前检查约束（前端 JS/TS 与脚本用 Biome，Rust 用 cargo fmt）
trigger: always_on
---

# 代码格式化与提交前检查（强制）

1. 修改 `assets/harness/**/*.js`（不含 `vendor/`、`management/`、`app/`）、`scripts/**/*.{js,mjs}`、`packages/**/*.{ts,tsx}`、`apps/elves-workspace/src/**/*.{ts,tsx}` 或任意 `.rs` 文件后，在交付或提交前必须运行：
   `npm --prefix apps/elves-management run format:changed`
2. 禁止一行写多条语句、合并声明绕过行数门禁，禁止使用 `biome-ignore`、`prettier-ignore` 或 `#[rustfmt::skip]` 绕过格式化检查，禁止改变 JS/MJS/TS/TSX 的 LF 行尾。
3. 本仓库使用 Lefthook `pre-commit`（只检查不自动改写）与 `node scripts/check-arch-ratchets.mjs`（CI 同步生效）拦截未格式化代码；提交被拒时按提示运行 `npm --prefix apps/elves-management run format:changed` 修复并重新暂存。
4. 完整范围、命令与细则见 [formatting.md](../../docs/agent-rules/formatting.md)。
