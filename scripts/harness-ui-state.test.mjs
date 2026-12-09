// Harness UI 状态与回归测试兼容总入口（兼容 `node --test scripts/harness-ui-state.test.mjs` 与递归 `scripts/**/*.test.mjs` 默认发现）。
// 全部测试按功能域拆分至 `scripts/harness-ui-state/*.case.mjs`（故意不用 `.test.mjs` 后缀，避免递归 `*.test.mjs` 同时命中总入口与子文件导致双跑）；
// 推荐并行全量运行：`node --test "scripts/harness-ui-state/*.case.mjs"`（CI 已显式选择该模式多进程并行，不可与本总入口同传）。
import "./harness-ui-state/01-navigation-settings.case.mjs";
import "./harness-ui-state/02-attachments-fast-usage.case.mjs";
import "./harness-ui-state/03-files-subagents-filters.case.mjs";
import "./harness-ui-state/04-permissions-composer-theme.case.mjs";
import "./harness-ui-state/05-goal-queue-compaction.case.mjs";
import "./harness-ui-state/06-sidebar-prompt-queue-receipts.case.mjs";
import "./harness-ui-state/07-ownership-deletion-send-recovery.case.mjs";
import "./harness-ui-state/08-reconnect-side-drafts.case.mjs";
import "./harness-ui-state/09-claude-codex-history-models.case.mjs";
import "./harness-ui-state/10-workspace-metrics-prosemirror.case.mjs";
import "./harness-ui-state/11-compaction-fork-scheduled.case.mjs";
import "./harness-ui-state/12-instances-ui-components.case.mjs";
import "./harness-ui-state/13-context-menu-live-store.case.mjs";
import "./harness-ui-state/14-skeleton-scheduled-redesign.case.mjs";
import "./harness-ui-state/15-streaming-scheduler-worker.case.mjs";
import "./harness-ui-state/16-ws-binary-media-collapsed.case.mjs";
import "./harness-ui-state/17-history-edit-handoff.case.mjs";
import "./harness-ui-state/18-skills-effort-approval-deck.case.mjs";
import "./harness-ui-state/19-scroll-install-focus-catalog.case.mjs";
import "./harness-ui-state/20-theme-session-isolation-mobile.case.mjs";
