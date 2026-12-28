---
name: parallel-sessions-shared-worktree
description: 多代理并行共用同一工作区时的防串改规范：干净副本先验后落盘、局部精确编辑、分块暂存提交法
metadata:
  node_type: memory
  type: project
---

本仓库常有多个代理（Windows Codex、WSL Claude、Antigravity）并行开发同一工作区。共用工作区时须防范互相覆盖或未测完改动被兄弟会话顺手提交发版：

- **先在干净副本跑通再落盘**：跨文件或耗时编译的改动，优先用 `git archive HEAD` 导出到 `temp/<任务>/`（配独立 `--target-dir`）完成编写与定向验证，通过后再一次性同步回工作区；落盘后继续操作前先看 `git log` 确认是否已被其他会话提交。度量和引用代码行数一律在 `git archive HEAD` 干净副本上统计并注明基线提交号。
- **改前查活跃写入、只做局部 Edit**：修改共享热点文件前先看文件修改时间与近 15 分钟活跃会话（如 `<Windows用户目录>/.codex/sessions` 或 `.worktrees/`）；若发现其他会话正在高频写入同一文件，停下告知用户决定先后。编辑时只用精确局部替换，严禁整文件覆盖重写；改完按 `.agents/rules/formatting.md` 运行 `npm --prefix apps/elves-management run format:changed`。
- **共享文件混有他人改动时的分块暂存提交法**：当用户要求只提交本需求改动、但同一工作区文件已混有他人未提交块时，切勿 `git add` 整个文件——先在 `git archive HEAD` 副本上仅叠加本需求改动并验证通过，再用 Windows `git.exe hash-object -w <副本文件>` 与 `git.exe update-index --cacheinfo <模式>,<blob>,<路径>` 直接将“HEAD + 本需求块”写入暂存区后 `commit`，不触碰工作区中他人的在途代码。

相关：[[phone-diagnostics-log-location]]、[[shared-target-dir-worktree-breaks-assets]]
