---
description: 日常需求迭代中的验证与 Rust 编译边界（避免每步触发耗时 cargo test 链接）
---

# 日常开发验证与 Rust 编译边界

本规则适用于本仓库的日常需求开发与问题修复阶段。核心原则：**日常迭代默认采用最小耗时验证，避免在未获要求时触发分钟级 Rust 链接编译。**

## 按改动范围选择默认验证

| 改动范围 | 默认执行 | 禁止擅自执行 |
|---|---|---|
| 仅前端 / 脚本（`assets/harness/`、`scripts/`） | 运行 `node scripts/check-harness-assets.mjs` 及受影响的轻量 `node --test` | 任何 `cargo` 检查、测试或客户端/安装包编译 |
| 涉及 Rust（`crates/`、`apps/*/src-tauri/`）的日常连续开发 | 仅运行 `cargo check -p <crate>`（只做语法与类型检查，不链接测试 exe）；若用户说明“暂不编译 / 后续还有需求”，则跳过 `cargo check` | 未经明确要求擅自运行 `cargo test` 触发分钟级链接，或运行 `build-windows-*.ps1` |
| 用户明确要求“跑测试 / 验收”或排查单测失败 | 仅运行最小受影响范围的定向 `cargo test -p <crate> --lib <filter>` | 无故运行全量 `cargo test` 或附带编译正式程序/安装包 |
| 用户明确要求“编译客户端 / 编译安装包” | 仅执行 `AGENTS.md` 指定的对应专用脚本 | 未要求时附带构建 Android 或创建/推送发布标签 |

## 禁止捷径与汇报要求

1. **禁止以“稳妥起见”为由在连续开发间隙私自执行 `cargo test`**：`elves-harness` 依赖内嵌资源，Windows MSVC 链接测试二进制常需 1～5 分钟，会打断用户连续提需求。
2. **禁止模糊汇报“正在编译”**：运行 `cargo check` 时明确写「Rust 语法/类型检查」，运行 `cargo test` 时明确写「Rust 单元测试编译与运行」，避免让用户误以为在编译正式程序或安装包。
3. **如实报告未验证项**：跳过 `cargo check` 或 `cargo test` 时，最终回复必须明确区分「已执行检查」与「暂未运行的 Rust 编译/单测」，不得声称已完整验证通过。
