---
name: github-ci-workflows-state
description: GitHub Actions 工作流触发边界、build:manager 编译前置依赖、CI 浏览器减少动态覆盖及 WSL 查运行日志做法
metadata:
  node_type: memory
  type: reference
---

当前 `.github/workflows/` 关键行为与排障要点：

- **工作流分工**：
  - `main` 推送触发 `main-tests.yml`（含架构棘轮与格式门禁、前端 `--test-concurrency=8` LPT 测试清单、非 Harness Rust 工作区测试、`elves-harness --lib` 多线程并行测试、Ubuntu `wsl-deleter-tests` 与 Android JVM 单测）。
  - `android-apk.yml` 仅在推送 `android-v*` 标签或手动 `workflow_dispatch` 时触发（使用 `ELVES_ANDROID_*` 签名密钥），普通 `main` 推送不再触发 Android APK 打包。另有 `pr-build.yml`、`release-assets.yml` 与 `macos-build.yml`。
- **`elves-manager` 编译前置依赖**：`apps/elves-manager/` 的 `tauri::generate_context!` 编译期要求 `apps/elves-management/dist/manager` 目录已生成；全新检出或调整工作流跑 `cargo check/test --workspace` 前，必须先执行 `npm --prefix apps/elves-management run build:manager`（同步修改 `main-tests.yml` 与 `pr-build.yml`）。
- **CI 浏览器“减少动态”差异**：GitHub `windows-latest` 系统 Chrome 无头模式下可能报告 `prefers-reduced-motion: reduce`，导致依赖常规过渡/动画的浏览器用例走捷径失败。`scripts/harness-browser-launcher.mjs` 已固定注入 `--blink-settings=prefersReducedMotion=false`（`NO_REDUCED_MOTION_BLINK_ARG`）统一对齐（显式调 CDP `Emulation.setEmulatedMedia` 仍可按需覆盖测试减少动态分支）。
- **WSL 查看 CI 状态**：WSL 内无 `gh` 时直接调用宿主机 `"/mnt/c/Program Files/GitHub CLI/gh.exe" run list --repo junxin367/Elves --workflow main-tests.yml < /dev/null` 或 `run view <id> --log-failed < /dev/null`。

相关：[[harness-rust-tests-parallel-blockers]]、[[wsl-windows-toolchain-paths]]
