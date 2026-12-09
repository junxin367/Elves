// Harness UI 状态与回归测试兼容总入口（兼容既有 `node --test scripts/harness-ui-state.test.mjs` 串行命令）。
// 全部测试已按功能域拆分至 `scripts/harness-ui-state/*.test.mjs`：
// 推荐并行全量运行：`node --test "scripts/harness-ui-state/*.test.mjs"`（CI 已切换至此模式，避免与本总入口同传导致双跑）。
import "./harness-ui-state/01-navigation-settings.test.mjs";
import "./harness-ui-state/02-attachments-fast-usage.test.mjs";
import "./harness-ui-state/03-files-subagents-filters.test.mjs";
import "./harness-ui-state/04-permissions-composer-theme.test.mjs";
import "./harness-ui-state/05-goal-queue-compaction.test.mjs";
import "./harness-ui-state/06-sidebar-prompt-queue-receipts.test.mjs";
import "./harness-ui-state/07-ownership-deletion-send-recovery.test.mjs";
import "./harness-ui-state/08-reconnect-side-drafts.test.mjs";
import "./harness-ui-state/09-claude-codex-history-models.test.mjs";
import "./harness-ui-state/10-workspace-metrics-prosemirror.test.mjs";
import "./harness-ui-state/11-compaction-fork-scheduled.test.mjs";
import "./harness-ui-state/12-instances-ui-components.test.mjs";
import "./harness-ui-state/13-context-menu-live-store.test.mjs";
import "./harness-ui-state/14-skeleton-scheduled-redesign.test.mjs";
import "./harness-ui-state/15-streaming-scheduler-worker.test.mjs";
import "./harness-ui-state/16-ws-binary-media-collapsed.test.mjs";
import "./harness-ui-state/17-history-edit-handoff.test.mjs";
import "./harness-ui-state/18-skills-effort-approval-deck.test.mjs";
import "./harness-ui-state/19-scroll-install-focus-catalog.test.mjs";
import "./harness-ui-state/20-theme-session-isolation-mobile.test.mjs";
