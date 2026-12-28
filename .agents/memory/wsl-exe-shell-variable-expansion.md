---
name: wsl-exe-shell-variable-expansion
description: 跨 WSL 发行版调用 wsl.exe 时 bash -lc 单引号内的 $VAR 会被外层提前展开为空串；脚本必须走 --exec + stdin 且禁变量拼 rm -rf
metadata:
  node_type: memory
  type: feedback
---

跨 WSL 发行版调用 `wsl.exe -d <发行版> -u <用户> -- bash -lc '<脚本>'` 时，外层单引号无法阻止目标侧对 `$VAR` 的提前展开：`$(id -u)`、`$HOME` 等在外层有值的表达式看似正常，但脚本内自定义变量会被提前展开为空串（历史上 `rm -rf ~/.claude/$d/$S` 曾因此变成 `rm -rf ~/.claude//` 误删整个配置目录）。

**强制规范**：
- 跨发行版执行多行或含变量脚本时，一律改用 `wsl.exe -d <发行版> -u <用户> --exec /usr/bin/python3 -I - < script.py`（或 `--exec /bin/bash -s < script.sh`），经 `stdin` 传入脚本，不经过外层 shell 参数展开。
- 任何清理删除操作只写校验过的字面绝对路径或先只读打印目标确认，**严禁用 shell 变量直接拼接 `rm -rf` 路径**。

相关：[[wsl-windows-toolchain-paths]]
