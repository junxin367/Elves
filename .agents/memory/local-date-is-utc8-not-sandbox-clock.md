---
name: local-date-is-utc8-not-sandbox-clock
description: 用户在东八区（Windows 时钟、git 提交均为 +0800），WSL 沙箱默认 PST，`date` 和系统提示里的“今天”可能比用户的日期晚一天；注释、文档名、资源修订号用用户本地日期
metadata:
  node_type: memory
  type: feedback
  originSessionId: 1ec94918-5d25-4218-8e6e-4c1313a5cafa
  modified: 2026-11-25T05:00:00.000Z
---

用户的机器在东八区：`git log` 的提交时间是 `+0800`，Windows `cmd /c echo %DATE%` 和测试发行版 `date` 都是 CST。Claude 沙箱的 Linux 时区是 PST，所以 `date` 与系统提示里的“Today's date”会比用户的日期晚一天（2026-11-25 12:35 CST = 2026-11-24 20:35 PST）。

**Why:** 2026-11-25 排查停止/编辑问题时，我把代码注释和验收文档的日期按沙箱写成 11-24，又在发现时区差异后才改回 11-25；服务端回执文件里的时间戳也是按沙箱本地时区打印的（“19:08”实际是北京时间 11:08）。

**How to apply:** 注释里的“某月某日实际发生”、`docs/validation/*-YYYYMMDD.md` 的文件名、`assets/harness/resource-revision.txt`（YYYYMMDD+两位序号）都用用户本地日期，先用 `git log -1 --format=%ad --date=iso` 或 `/mnt/c/Windows/System32/cmd.exe /c "echo %DATE%"` 核对；引用日志/回执的时间时注明时区（北京时间），或用 `datetime.fromtimestamp(x, timezone(timedelta(hours=8)))` 转换。相关：[[phone-diagnostics-log-location]]。
