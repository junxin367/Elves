---
name: pgrep-pkill-f-matches-own-shell
description: 用 pgrep -f / pkill -f 按命令行片段找进程会连 Bash 工具自己的 shell 一起匹配；要按精确 PID 杀，pgrep 模式以 -- 开头时要先写 --
metadata:
  node_type: memory
  type: feedback
  originSessionId: 1ec94918-5d25-4218-8e6e-4c1313a5cafa
  modified: 2026-11-21T17:16:37.050Z
---

2026-11-22 想停掉后台的 `wsl.exe … mock2.log`，用 `pgrep -f "wsl.exe.*mock2.log"` 取 PID 再 kill，结果同时匹配到了正在执行这条命令的 Bash 工具 shell（它的命令行里就含这段文字），把自己的 shell 也杀了（退出码 144）。没造成别的损失，但这类写法随时会误伤。

另一个坑：`pgrep -f "--serve --session X"` 的模式以 `--` 开头会被当成选项，静默返回空，容易把“没找到”当成“进程不存在”。用 `pgrep -f -- "模式"`。

**Why:** Bash 工具把整条命令放进 shell 的命令行，任何 `-f` 模式只要出现在命令文本里就会命中自己。

**How to apply:** 先只读列出 `pgrep -af`，确认 PID 对应的就是目标，再按具体 PID kill；模式里尽量带只有目标进程才有的参数；匹配结果不能是空就当没有，先确认命令本身没被选项解析吞掉。相关：[[claude-sdk-transport-live-testing]]。
