---
name: wsl-windows-toolchain-paths
description: WSL 调用宿主机 Windows 工具链的排障细节：cargo 输出截断、WSLENV、非交互 git push、删除 mklink /J 联接防误删与单文件 rustc 探针
metadata:
  node_type: memory
  type: reference
---

WSL 环境无原生 Rust 工具链且默认 `PATH` 可能不含 `wsl.exe`，基础调用遵守 `AGENTS.md`（Windows `.cargo/bin/cargo.exe`、`/mnt/c/Windows/System32/wsl.exe`、附加 `< /dev/null`、改完跑 `format:changed`）。以下为实测踩坑细节：

- **`cargo.exe test` 禁接 `| head`**：`head` 提前关闭管道会截断测试执行并丢掉 `test result` 汇总；长输出先重定向到临时日志文件再 `grep`。`while read` 循环内调 Windows `.exe` 必须加 `< /dev/null`，否则会吞掉循环标准输入；Python 测试加 `-I -B` 防在仓库内生成 `__pycache__`。
- **跨边界传环境变量用 `WSLENV`**：仅 `export VAR=1` 不会传进 Win32 进程（如 `node.exe`、`cargo.exe`），必须配 `WSLENV=VAR/w`（值已是 Windows 路径时勿加 `/p`）。Node 22 ESM 加载钩子 `nextLoad` 返回的 `source` 为 `Uint8Array`，须用 `TextDecoder` 解码并在开跑前打印钩子生效证据。
- **WSL 内非交互 `git push` 与复杂 `git grep`**：WSL Linux `git` 无凭据助手，推送须调 Windows `"/mnt/c/Program Files/Git/cmd/git.exe"` 并附 `GCM_INTERACTIVE=never GIT_TERMINAL_PROMPT=0 WSLENV="GCM_INTERACTIVE:GIT_TERMINAL_PROMPT"` 与 `< /dev/null` 防弹登录窗；`git grep` 含 `':!路径'` 排除或 `|` 时直接调 `git.exe`（经 `cmd.exe /c` 会拆坏引号导致统计归零）。
- **删除 `mklink /J` 目录联接禁对联接跑 `wslpath -w`**：`wslpath -w <联接路径>` 会解析到真实目标目录，导致 `cmd.exe /c rmdir` 直接作用于主仓库真实 `node_modules`。正确做法：对联接的**父目录**执行 `wslpath -w`，手工拼接 `\联接名` 后再 `cmd.exe /c rmdir`，确认主仓目录完好后再 `rm -rf` 临时副本。
- **免跑 Cargo 秒编单文件 Rust 探针**：先 `cargo test --no-run` 生成依赖产物，再在 `temp/` 写单文件探针，用 `rustc.exe --edition 2024 --extern elves_core=target/debug/build/elves-core/<哈希>/out/libelves_core-*.rlib` 配合参数文件列出 `target/debug/build/*/*/out`（`-Ldependency=`）与 `windows_x86_64_msvc-*/lib`（`-Lnative=`），加 `-C linker=rust-lld -C linker-flavor=lld-link` 即可数秒编出（新版 Cargo 产物在 `build/<包>/<哈希>/out/` 而非 `deps/`）。

相关：[[wsl-exe-shell-variable-expansion]]、[[git-worktree-remove-follows-junctions]]
