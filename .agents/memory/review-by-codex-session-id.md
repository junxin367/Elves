---
name: review-by-codex-session-id
description: 用户只给一个 UUID 让“审核这个需求的代码”时，它是 Codex 会话 ID；去哪找记录、怎么分清本需求与并行会话的改动
metadata:
  node_type: memory
  type: reference
  originSessionId: 302faafe-5df0-4f02-914b-465d828f8a85
  modified: 2026-12-04T09:38:24.092Z
---

用户会只发一个 UUID（如 `01a23fe7-b52e-70c0-…`，第三段以 7 开头的 UUIDv7）加“审核这个需求的代码”。这是 Elves 发起的 Codex 会话 ID（`originator: elves-harness-probe`），记录在 Windows 侧：
`<Windows用户目录>/.codex/sessions/YYYY/MM/DD/rollout-<时间>-<ID>.jsonl`（`find … -name "*<ID>*"` 即可定位；另有 `archived_sessions/`）。

- 用 `python3 -I` 解析 JSONL：`response_item` 的 `message`（role user/assistant，跳过 developer 与 AGENTS 上下文）看需求和结论；`custom_tool_call` 的 `input` 里 `*** Update File:` 行就是该会话 apply_patch 改过的文件。
- 一个会话常含多个需求（排查、加日志、改安装逻辑……），按用户消息分段，逐个说明审查范围。
- 工作区里的未提交改动不全属于该会话，见 [[parallel-sessions-shared-worktree]]：只审 apply_patch 列表里的文件，其余文件（如别的会话改的 `quota_tui.rs`）在报告里注明排除。
- 会话末尾的“N 项测试通过”要自己复跑核实，方法见 [[wsl-windows-toolchain-paths]] 与 [[harness-rust-tests-parallel-blockers]]。
