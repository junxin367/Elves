// 目标完成事件与 AGY 计时协议纯逻辑单元测试（原样恢复自 6072e9be6，仅调整 TS 模块路径与加载器）。
// 注：原基线中依赖已删除旧 Vanilla DOM 视图与旧 CSS（item-presentation.js / user-content.js / goal/status.js / history-view.js / ui/tooltip.js / 旧 style.css）的视图用例已记录于 temp/protocol-migration-report.md。

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import "./harness-test-safety.mjs";
import { addDualMock, ensureProtocolTsHook } from "./fixtures/logic-parity-test-helpers.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { ensureWorkspaceTsHooks, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";
import { hasThreadUnfinishedGoal } from "../assets/harness/core/action-guards.js";

ensureWorkspaceTsHooks();

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const PROTOCOL_ROOT = path.join(REPO_ROOT, "apps/elves-workspace/src/protocol");

const { stripGoalSentinelForDisplay, stabilizeStreamingMarkdown } = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/markdown.ts");
const { finalMessageIndex } = await importWorkspaceModule("apps/elves-workspace/src/protocol/messages/activity-state.ts");
const { mergeItemProjection, storedTranscriptEventTypes, transcriptEventTypes } = await importWorkspaceModule(
  "apps/elves-workspace/src/protocol/conversation/transcript-events.ts",
);
const { isFingerprintItemCompleted } = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/live-store.ts");
const { formatGoalDuration, goalDurationSeconds, goalSupportsLiveTimer } = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/state.ts");

test("stripGoalSentinelForDisplay 仅剥离非代码块正文中的完成与取消哨兵，流式期暂隐半截尾部", () => {
  assert.equal(stripGoalSentinelForDisplay("修复完成并通过验证。\n\n<!-- GOAL_COMPLETE -->"), "修复完成并通过验证。");
  assert.equal(stripGoalSentinelForDisplay("已按指令停止。\n<!-- GOAL_CANCELLED -->"), "已按指令停止。");
  const codeSample = "示例中写 ``<!-- GOAL_COMPLETE -->`` 或：\n```html\n<!-- GOAL_COMPLETE -->\n```\n\n<!-- GOAL_COMPLETE -->";
  assert.equal(stripGoalSentinelForDisplay(codeSample), "示例中写 ``<!-- GOAL_COMPLETE -->`` 或：\n```html\n<!-- GOAL_COMPLETE -->\n```");
  assert.equal(stabilizeStreamingMarkdown("已完成所有回归验证。\n\n<!-- GOAL_COMP"), "已完成所有回归验证。");
  assert.equal(stabilizeStreamingMarkdown("已完成所有回归验证。\n\n<!-- GOAL_CANCEL"), "已完成所有回归验证。");
  assert.equal(stabilizeStreamingMarkdown("已完成。\n<!--GOAL_COMP"), "已完成。");
  // 含普通 HTML 注释（非目标哨兵）时不得破坏原有尾部换行
  const plainHtmlComment = "正文说明\n<!-- normal comment -->\n\n";
  assert.equal(stripGoalSentinelForDisplay(plainHtmlComment), plainHtmlComment);
  // 4 空格缩进代码块内不得误删
  const indented = "示例：\n\n    <!-- GOAL_COMPLETE -->\n";
  assert.equal(stripGoalSentinelForDisplay(indented), indented);
});

test("finalMessageIndex 跳过 goalCompleted 与纯哨兵消息，且 resolveMessageCopyText 剥离哨兵", async () => {
  const { resolveMessageCopyText } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const turn = {
    status: "completed",
    items: [
      { id: "u1", type: "userMessage", content: [{ type: "text", text: "/goal 修 bug" }] },
      { id: "m1", type: "agentMessage", text: "已经修复完成。" },
      { id: "m2", type: "agentMessage", text: "<!-- GOAL_COMPLETE -->" },
      { id: "g1", type: "goalCompleted", backend: "antigravity", outcome: "completed" },
    ],
  };
  assert.equal(finalMessageIndex(turn), 1);
  assert.equal(resolveMessageCopyText({ type: "agentMessage", text: "修复完成。\n\n<!-- GOAL_COMPLETE -->" }), "修复完成。");
  assert.ok(transcriptEventTypes.has("goalCompleted"));
});

test("mergeItemProjection 按 native > observed > calculated 保留更优目标耗时证据", () => {
  const observed = {
    id: "agy-goal-1",
    type: "goalCompleted",
    backend: "antigravity",
    outcome: "completed",
    objective: "修 bug",
    durationMs: 1030000,
    durationSource: "observed",
  };
  const calculated = {
    id: "agy-goal-1",
    type: "goalCompleted",
    backend: "antigravity",
    outcome: "completed",
    durationMs: 1020000,
    durationSource: "calculated",
  };
  const merged = mergeItemProjection(observed, calculated);
  assert.equal(merged.durationMs, 1030000);
  assert.equal(merged.durationSource, "observed");
  assert.equal(merged.objective, "修 bug");

  const native = {
    id: "agy-goal-1",
    type: "goalCompleted",
    backend: "claude",
    outcome: "completed",
    durationMs: 28290,
    durationSource: "native",
    iterations: 2,
    tokensUsed: 500,
  };
  const upgraded = mergeItemProjection(observed, native);
  assert.equal(upgraded.durationMs, 28290);
  assert.equal(upgraded.durationSource, "native");
  assert.equal(upgraded.iterations, 2);
});

test("hasThreadUnfinishedGoal 同时识别 Codex complete 与 Claude completed，并支持 onlyPersistentSide 参数", () => {
  assert.equal(hasThreadUnfinishedGoal({ ephemeral: false, goal: { objective: "A", status: "active" } }, { onlyPersistentSide: true }), true);
  assert.equal(hasThreadUnfinishedGoal({ ephemeral: false, goal: { objective: "A", status: "complete" } }, { onlyPersistentSide: true }), false);
  assert.equal(hasThreadUnfinishedGoal({ ephemeral: false, goal: { objective: "A", status: "completed" } }, { onlyPersistentSide: true }), false);
  assert.equal(hasThreadUnfinishedGoal({ ephemeral: true, goal: { objective: "A", status: "active" } }, { onlyPersistentSide: true }), false);
  assert.equal(hasThreadUnfinishedGoal({ goal: { objective: "A", status: "active" } }, { onlyPersistentSide: true }), false);
  assert.equal(hasThreadUnfinishedGoal({ ephemeral: true, goal: { objective: "A", status: "active" } }), true);
  assert.equal(hasThreadUnfinishedGoal({ goal: { objective: "A", status: "active" } }), true);
});

test("AGY 运行态目标支持精确动态计时（兼容 startedAtMs 与旧版秒/毫秒字段，不干扰 Claude）", () => {
  const startMs = 1_765_296_000_850;
  const agyGoal = {
    source: "antigravity",
    status: "active",
    objective: "修好测试",
    createdAt: Math.floor(startMs / 1000),
    updatedAt: Math.floor(startMs / 1000),
    startedAtMs: startMs,
    timeUsedSeconds: 0,
  };
  assert.equal(goalSupportsLiveTimer(agyGoal), true);
  // 刚过 300ms 时不应因整秒截断跳成 1s
  assert.equal(formatGoalDuration(goalDurationSeconds(agyGoal, startMs + 300)), "0s");
  assert.equal(formatGoalDuration(goalDurationSeconds(agyGoal, startMs + 65_200)), "1m5s");

  // 兼容旧版缺少 timeUsedSeconds 且 updatedAt 为毫秒的 AGY 目标快照
  const legacyAgyGoal = {
    source: "antigravity",
    status: "active",
    objective: "旧快照",
    updatedAt: startMs,
  };
  assert.equal(goalSupportsLiveTimer(legacyAgyGoal), true);
  assert.equal(formatGoalDuration(goalDurationSeconds(legacyAgyGoal, startMs + 12_500)), "12s");

  // Claude 仍不启用前端自动秒表
  assert.equal(
    goalSupportsLiveTimer({
      source: "claude",
      status: "active",
      timeUsedSeconds: 10,
      updatedAt: Math.floor(startMs / 1000),
    }),
    false,
  );
});

test("live-store 复用 history-state.ts 导出的 storedTranscriptEventTypes 过滤转录事件（保留 goalCompleted、过滤 claudeTaskNotification）", async () => {
  ensureProtocolTsHook();
  assert.equal(storedTranscriptEventTypes.has("goalCompleted"), true);
  assert.equal(storedTranscriptEventTypes.has("claudeTaskNotification"), false);
  assert.equal(isFingerprintItemCompleted({ id: "codex-goal-1", type: "goalCompleted", backend: "codex" }, false), true);

  await withHarnessMocks(
    {},
    async loader => {
      const liveStoreMod = await loader.importModule("conversation/live-store.ts");
      const store = liveStoreMod.putLiveThreadStore("scope-a", "thread-goal", {
        turns: [{ id: "t1", status: "completed", items: [] }],
        transcriptEvents: [
          { turnId: "t1", item: { id: "ev-goal", type: "goalCompleted", outcome: "completed" } },
          { turnId: "t1", item: { id: "ev-task", type: "claudeTaskNotification", text: "ignored" } },
        ],
      });
      assert.equal(store.transcriptEvents.has("t1:ev-goal"), true, "live-store 应保留 storedTranscriptEventTypes 内的 goalCompleted");
      assert.equal(store.transcriptEvents.has("t1:ev-task"), false, "live-store 应过滤不在 storedTranscriptEventTypes 内的事件");
    },
    { assetRoot: PROTOCOL_ROOT },
  );

  const customMocks = {};
  addDualMock(customMocks, "conversation/history-state", {
    completedItem: () => true,
    storedTranscriptEventTypes: new Set(["customStoredEvent"]),
  });
  await withHarnessMocks(
    customMocks,
    async loader => {
      const liveStoreMod = await loader.importModule("conversation/live-store.ts");
      const store = liveStoreMod.putLiveThreadStore("scope-b", "thread-goal", {
        turns: [{ id: "t1", status: "completed", items: [] }],
        transcriptEvents: [
          { turnId: "t1", item: { id: "ev-custom", type: "customStoredEvent" } },
          { turnId: "t1", item: { id: "ev-goal", type: "goalCompleted" } },
        ],
      });
      assert.equal(store.transcriptEvents.has("t1:ev-custom"), true, "live-store 应实际读取 history-state.js 的 storedTranscriptEventTypes");
      assert.equal(store.transcriptEvents.has("t1:ev-goal"), false);
    },
    { assetRoot: PROTOCOL_ROOT },
  );
});

function createGoalMetricsDom() {
  const rows = new Map(
    ["tokens-used", "token-budget", "tokens-remaining", "iterations", "duration"].map(key => [
      key,
      {
        hidden: false,
        output: { textContent: "", title: "" },
        querySelector() {
          return this.output;
        },
      },
    ]),
  );
  const metrics = { hidden: false };
  const durationNode = { hidden: false, textContent: "" };
  const root = {
    querySelector(selector) {
      if (selector === ".goal-metrics") return metrics;
      if (selector === ".goal-duration") return durationNode;
      return rows.get(selector.replace(".goal-metric-", "")) || null;
    },
  };
  return { rows, metrics, durationNode, root };
}

/* ---------- LP-0125：旧用例 05-goal-queue-compaction.case.mjs:4111 ---------- */
test("[LP-0125] Claude 目标统计只显示显式返回值，等待期间不自行累计耗时", async () => {
  const goalStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/state.ts");
  assert.equal(typeof goalStateMod.updateGoalLiveView, "function", "protocol/goal/state.ts 必须导出 updateGoalLiveView");
  const { rows, metrics, root } = createGoalMetricsDom();
  const goal = {
    source: "claude",
    status: "active",
    updatedAt: 100,
    tokensUsed: 134,
    timeUsedSeconds: 28.29,
    iterations: 1,
  };
  assert.equal(goalStateMod.goalDurationSeconds(goal, 200000), 28.29);
  goalStateMod.updateGoalLiveView(root, goal, { syncTimer: false });
  assert.equal(rows.get("tokens-used").output.textContent, "134");
  assert.equal(rows.get("iterations").output.textContent, "1");
  assert.equal(rows.get("token-budget").hidden, true);
  goalStateMod.updateGoalLiveView(root, { source: "claude", status: "active" }, { syncTimer: false });
  assert.equal(metrics.hidden, true);

  // GoalBannerCard 复用统一指标投影，标签使用「执行轮次」且支持 0 轮与全空隐藏
  const metricsView = goalStateMod.resolveGoalLiveMetrics(goal, 200000);
  assert.equal(metricsView.tokensUsed, "134");
  assert.equal(metricsView.tokenBudget, null);
  assert.equal(metricsView.iterations, "1");
  assert.equal(metricsView.hasAny, true);
  assert.equal(goalStateMod.resolveGoalLiveMetrics({ source: "claude", status: "active" }, 200000).hasAny, false);
  const bannerSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/GoalBannerCard.tsx"), "utf8");
  assert.match(bannerSrc, /resolveGoalLiveMetrics/, "GoalBannerCard 必须复用 resolveGoalLiveMetrics");
  assert.match(bannerSrc, /执行轮次/, "GoalBannerCard 迭代计数标签应为「执行轮次」");
  assert.doesNotMatch(bannerSrc, /评估次数/, "GoalBannerCard 不得保留偏差标签「评估次数」");
});

/* ---------- LP-0601：旧位置 features/goal/state.js:362-397 (updateGoalLiveView) ---------- */
test("[LP-0601] updateGoalLiveView 覆盖 Codex 无上限、剩余 Token、精确 tooltip、Claude 专属 iterations 与全空隐藏", async () => {
  const goalStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/state.ts");
  assert.equal(typeof goalStateMod.updateGoalLiveView, "function", "updateGoalLiveView 必须存在");

  // 1) Codex 缺失 tokenBudget 显示「无上限」，且不显示 iterations
  const dom1 = createGoalMetricsDom();
  goalStateMod.updateGoalLiveView(dom1.root, { source: "codex", status: "paused", tokensUsed: 1500, timeUsedSeconds: 12, iterations: 3 }, { syncTimer: false });
  assert.equal(dom1.rows.get("tokens-used").output.textContent, "1.5k");
  assert.equal(dom1.rows.get("tokens-used").output.title, "1,500 Token");
  assert.equal(dom1.rows.get("token-budget").hidden, false);
  assert.equal(dom1.rows.get("token-budget").output.textContent, "无上限");
  assert.equal(dom1.rows.get("token-budget").output.title, "");
  assert.equal(dom1.rows.get("tokens-remaining").hidden, true);
  assert.equal(dom1.rows.get("iterations").hidden, true);
  assert.equal(dom1.metrics.hidden, false);

  // 2) 有预算和已用时计算剩余 Token = max(0, budget - used) 并带精确数值 title
  const dom2 = createGoalMetricsDom();
  goalStateMod.updateGoalLiveView(
    dom2.root,
    { source: "codex", status: "paused", tokensUsed: 1200, tokenBudget: 5000, timeUsedSeconds: 65 },
    { syncTimer: false },
  );
  assert.equal(dom2.rows.get("token-budget").output.textContent, "5k");
  assert.equal(dom2.rows.get("token-budget").output.title, "5,000 Token");
  assert.equal(dom2.rows.get("tokens-remaining").hidden, false);
  assert.equal(dom2.rows.get("tokens-remaining").output.textContent, "3.8k");
  assert.equal(dom2.rows.get("tokens-remaining").output.title, "3,800 Token");

  // 超预算钳位为 0
  const domOver = createGoalMetricsDom();
  goalStateMod.updateGoalLiveView(domOver.root, { source: "codex", status: "paused", tokensUsed: 6000, tokenBudget: 5000 }, { syncTimer: false });
  assert.equal(domOver.rows.get("tokens-remaining").output.textContent, "0");
  assert.equal(domOver.rows.get("tokens-remaining").output.title, "0 Token");

  // 3) Claude iterations=0 合法显示，AGY 隐藏预算和 iterations 且全空隐藏 .goal-metrics
  const dom3 = createGoalMetricsDom();
  goalStateMod.updateGoalLiveView(dom3.root, { source: "claude", status: "active", iterations: 0 }, { syncTimer: false });
  assert.equal(dom3.rows.get("iterations").hidden, false);
  assert.equal(dom3.rows.get("iterations").output.textContent, "0");
  assert.equal(dom3.rows.get("token-budget").hidden, true);
  assert.equal(dom3.metrics.hidden, false);

  const domAgy = createGoalMetricsDom();
  goalStateMod.updateGoalLiveView(domAgy.root, { source: "antigravity", status: "active", iterations: 2 }, { syncTimer: false });
  assert.equal(domAgy.rows.get("token-budget").hidden, true);
  assert.equal(domAgy.rows.get("iterations").hidden, true);
  assert.equal(domAgy.metrics.hidden, true);
});

/* ---------- LP-0130（按 UI-040 更新）：移除目标解锁确认流程，保留 GoalEditDialog 禁遮罩关闭守卫 ---------- */
test("[LP-0130] UI-040 移除 confirmUnlockGoalEditPending 并保持 GoalEditDialog 禁遮罩关闭", async () => {
  const goalStatusMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/status.ts");
  assert.equal("confirmUnlockGoalEditPending" in goalStatusMod, false, "UI-040：protocol/goal/status.ts 必须移除 confirmUnlockGoalEditPending");
  // LP-0130：GoalEditDialog 表单弹窗须禁用遮罩关闭（closeOnBackdropClick={false}），避免点击嵌套 ConfirmDialog 取消时误关外层编辑弹窗
  const goalEditDialogSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/GoalEditDialog.tsx"), "utf8");
  assert.doesNotMatch(
    goalEditDialogSrc,
    /<ContainerDialog[\s\S]{0,300}\bcloseOnBackdropClick\s*(?:\n|>|\s*(?!=\{false\}))/,
    "LP-0130：GoalEditDialog 须禁用遮罩关闭，避免点击嵌套 ConfirmDialog 取消时误关外层编辑弹窗",
  );
});

/* ---------- LP-0604：旧位置 features/goal/status.js:494-546 & state.js:325-346 ---------- */
test("[LP-0604] GoalEditDialog 字节/字符计数、超限与快捷键、手机端 fitGoalEditor 视口锁定", async () => {
  const goalStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/state.ts");
  const goalStatusMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/status.ts");
  const dialogPath = path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/GoalEditDialog.tsx");
  assert.equal(typeof goalStateMod.fitGoalEditor, "function", "protocol/goal/state.ts 必须导出 fitGoalEditor");
  assert.equal(typeof goalStatusMod.evaluateGoalEditorState, "function", "protocol/goal/status.ts 必须导出 evaluateGoalEditorState");
  assert.equal(typeof goalStatusMod.handleGoalEditorKeyDown, "function", "protocol/goal/status.ts 必须导出 handleGoalEditorKeyDown");
  assert.equal(existsSync(dialogPath), true, "GoalEditDialog.tsx 必须存在");

  const baseline = { objective: "原始目标", status: "active", createdAt: 1700000000 };
  const currentGoal = { objective: "原始目标", status: "active", createdAt: 1700000000 };

  // 1) Codex 按 UTF-8 字节计数（上限 16,384 B），未改动时保存禁用，修改后启用，超限标红禁用
  const unchanged = goalStatusMod.evaluateGoalEditorState({
    value: "原始目标",
    baseline,
    currentGoal,
    isClaude: false,
    online: true,
    readOnly: false,
    pendingRecord: null,
    currentDeviceId: "dev-1",
    hasReceiptRequest: false,
  });
  assert.equal(unchanged.countText, "12 / 16,384 B");
  assert.equal(unchanged.tooLong, false);
  assert.equal(unchanged.saveDisabled, true);

  const edited = goalStatusMod.evaluateGoalEditorState({
    value: "更新后的目标",
    baseline,
    currentGoal,
    isClaude: false,
    online: true,
    readOnly: false,
    pendingRecord: null,
    currentDeviceId: "dev-1",
    hasReceiptRequest: false,
  });
  assert.equal(edited.countText, "18 / 16,384 B");
  assert.equal(edited.saveDisabled, false);

  const overCodex = goalStatusMod.evaluateGoalEditorState({
    value: "汉".repeat(6000),
    baseline,
    currentGoal,
    isClaude: false,
    online: true,
    readOnly: false,
    pendingRecord: null,
    currentDeviceId: "dev-1",
    hasReceiptRequest: false,
  });
  assert.equal(overCodex.tooLong, true);
  assert.equal(overCodex.saveDisabled, true);

  // 2) Claude 按字符计数（上限 4,000）
  const overClaude = goalStatusMod.evaluateGoalEditorState({
    value: "a".repeat(4001),
    baseline,
    currentGoal,
    isClaude: true,
    online: true,
    readOnly: false,
    pendingRecord: null,
    currentDeviceId: "dev-1",
    hasReceiptRequest: false,
  });
  assert.equal(overClaude.countText, "4001 / 4,000");
  assert.equal(overClaude.tooLong, true);
  assert.equal(overClaude.saveDisabled, true);

  // 3) 基线变更 / 离线 / 只读 / 待确认态禁用保存并显示状态提示
  const changedBase = goalStatusMod.evaluateGoalEditorState({
    value: "更新后的目标",
    baseline,
    currentGoal: { objective: "别处改过的目标", status: "active", createdAt: 1700000000 },
    isClaude: false,
    online: true,
    readOnly: false,
    pendingRecord: null,
    currentDeviceId: "dev-1",
    hasReceiptRequest: false,
  });
  assert.equal(changedBase.saveDisabled, true);
  assert.equal(changedBase.statusText, "原生目标已发生变化，当前草稿未丢失；请取消后重新打开编辑。");
  assert.equal(changedBase.statusIsError, true);

  // 4) Enter 正常换行不拦截，Ctrl/⌘+Enter 在保存可用时阻止默认并提交
  let submitted = 0;
  let prevented = 0;
  const plainEnter = { key: "Enter", ctrlKey: false, metaKey: false, preventDefault: () => (prevented += 1) };
  assert.equal(
    goalStatusMod.handleGoalEditorKeyDown(plainEnter, false, () => (submitted += 1)),
    false,
  );
  assert.equal(submitted, 0);
  assert.equal(prevented, 0);

  const ctrlEnter = { key: "Enter", ctrlKey: true, metaKey: false, preventDefault: () => (prevented += 1) };
  assert.equal(
    goalStatusMod.handleGoalEditorKeyDown(ctrlEnter, false, () => (submitted += 1)),
    true,
  );
  assert.equal(submitted, 1);
  assert.equal(prevented, 1);

  const metaEnterDisabled = { key: "Enter", ctrlKey: false, metaKey: true, preventDefault: () => (prevented += 1) };
  assert.equal(
    goalStatusMod.handleGoalEditorKeyDown(metaEnterDisabled, true, () => (submitted += 1)),
    false,
  );
  assert.equal(submitted, 1);

  // 5) 手机端 fitGoalEditor：<=760px 锁定键盘收起基准高度，键盘弹出不改弹窗尺寸，转屏宽度变化重算
  const props = new Map();
  const fakeDialog = {
    open: true,
    style: { setProperty: (k, v) => props.set(k, v) },
  };
  goalStateMod.fitGoalEditor({ dialog: fakeDialog, viewport: { width: 390, height: 844, offsetTop: 0 }, resetBase: true });
  assert.equal(props.get("--goal-edit-viewport-height"), "844px");
  assert.equal(fakeDialog.goalEditorViewportWidth, 390);
  // 软键盘弹出（同宽度高度缩小）不得修改弹窗基准高度
  goalStateMod.fitGoalEditor({ dialog: fakeDialog, viewport: { width: 390, height: 500, offsetTop: 40 } });
  assert.equal(props.get("--goal-edit-viewport-height"), "844px");
  // 转屏宽度变化后重新计算基准高度
  goalStateMod.fitGoalEditor({ dialog: fakeDialog, viewport: { width: 700, height: 390, offsetTop: 0 } });
  assert.equal(props.get("--goal-edit-viewport-height"), "390px");
  assert.equal(fakeDialog.goalEditorViewportWidth, 700);
  // 桌面端（>760px）清除锁定宽度并设置高度与 offsetTop
  goalStateMod.fitGoalEditor({ dialog: fakeDialog, viewport: { width: 1280, height: 900, offsetTop: 12 } });
  assert.equal(fakeDialog.goalEditorViewportWidth, undefined);
  assert.equal(props.get("--goal-edit-viewport-height"), "900px");
  assert.equal(props.get("--goal-edit-viewport-top"), "12px");

  // 确认 GoalEditDialog.tsx 包含无障碍标签「保存目标内容」与手机端 6%/48% 锁定样式
  const dialogSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/GoalEditDialog.tsx"), "utf8");
  assert.match(dialogSrc, /保存目标内容/);
  assert.match(dialogSrc, /0\.06|\*\.06/);
  assert.match(dialogSrc, /0\.48|\*\.48/);
});

/* ---------- LP-0355：旧用例 20-theme-session-isolation-mobile.case.mjs:4090 & 4126 ---------- */
test("[LP-0355] 侧栏控制器：主面板 Codex 离线时仍可操作在线 AGY 会话，传输层断开时严格拦截所有写操作", async () => {
  const { createSidebarController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");

  const actions = [];
  let transportOnline = true;
  let codexOnline = false;
  let agyOnline = true;
  const sidebarStore = createSidebarStore();
  sidebarStore.getState().setScope("dev-lp0355");
  const ctrl = createSidebarController({
    sidebarStore,
    sessionStore: useSessionStore,
    isBackendConnected: target => {
      if (!transportOnline) return false;
      const id = typeof target === "string" ? target : (target?.id ?? "");
      if (/^antigravity-/i.test(id)) return agyOnline;
      if (/^codex-|^thread-/i.test(id)) return codexOnline;
      return codexOnline || agyOnline;
    },
    transport: {
      getDeviceId: () => "dev-lp0355",
      getScope: () => "dev-lp0355",
      getConnected: () => transportOnline,
      getReadOnly: () => false,
      request: async path => (path === "/api/read/sidebar" ? { recent: [], pinnedThreads: [], projects: [{ id: "p1", name: "P1", threads: [] }] } : {}),
      action: async (name, payload) => {
        actions.push({ action: name, payload });
        return { ok: true, projectId: payload?.projectId, removed: true };
      },
      readReceipt: async () => ({ state: "completed", result: { ok: true } }),
    },
  });

  // 1) 主面板 Codex 离线但传输在线且 AGY 在线：置顶 AGY 会话正常执行
  const agyPinned = await ctrl.togglePinThread("antigravity-side-9", true);
  assert.equal(agyPinned, true);
  assert.equal(actions.length, 1, "主面板 Codex 离线但 AGY 在线时，侧栏置顶操作必须正常执行");
  assert.equal(actions[0].action, "pinThread");

  // 2) 目标 Codex 后端离线时，Codex 会话写操作被拦截
  const codexPinned = await ctrl.togglePinThread("codex-thread-1", true);
  assert.equal(codexPinned, false, "Codex 离线时不得对 Codex 会话发起写操作");
  assert.equal(actions.length, 1);

  // 3) 传输层离线后，AGY 置顶/项目置顶/未读切换/重命名全部被拦截且不发起写请求
  transportOnline = false;
  assert.equal(await ctrl.togglePinThread("antigravity-side-9", false), false);
  assert.equal(await ctrl.togglePinProject("p1", true), false);
  assert.equal(await ctrl.toggleThreadUnread("antigravity-side-9", true), false);
  assert.equal(await ctrl.renameThread("antigravity-side-9", "新标题"), false);
  assert.equal(actions.length, 1, "传输层离线时侧栏写操作必须全部被拦截");

  // 4) 未提供自定义 isBackendConnected 时，也必须仅靠 transport.getConnected()===false 严格拦截
  const actions2 = [];
  const store2 = createSidebarStore();
  store2.getState().setScope("dev-lp0355-b");
  const ctrl2 = createSidebarController({
    sidebarStore: store2,
    sessionStore: useSessionStore,
    transport: {
      getDeviceId: () => "dev-lp0355-b",
      getScope: () => "dev-lp0355-b",
      getConnected: () => false,
      getReadOnly: () => false,
      request: async () => ({ recent: [], pinnedThreads: [], projects: [] }),
      action: async (name, payload) => {
        actions2.push({ action: name, payload });
        return { ok: true };
      },
      readReceipt: async () => ({ state: "completed", result: { ok: true } }),
    },
  });
  assert.equal(await ctrl2.togglePinThread("antigravity-side-9", true), false);
  assert.equal(await ctrl2.togglePinProject("p1", true), false);
  assert.equal(actions2.length, 0, "默认路径 transport.getConnected()===false 时必须拦截写请求");

  ctrl.dispose();
  store2.getState().dispose();
  ctrl2.dispose();
  sidebarStore.getState().dispose();
});

/* ---------- LP-0728：旧位置 features/shell.js:537-560, 678-685 ---------- */
test("[LP-0728] 侧栏搜索栏 Esc 无条件关闭（含清除按钮焦点）与实例筛选 ArrowDown/ArrowUp 聚焦首/末项", async () => {
  const sidebarCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  assert.equal(typeof sidebarCtrlMod.resolveSidebarSearchKeyAction, "function", "sidebarController.ts 必须导出 resolveSidebarSearchKeyAction");
  assert.equal(typeof sidebarCtrlMod.resolveInstanceFilterTriggerKeyAction, "function", "sidebarController.ts 必须导出 resolveInstanceFilterTriggerKeyAction");

  // 1) 搜索容器 Escape：无论有内容还是空内容都关闭（输入法组字中忽略）
  assert.equal(sidebarCtrlMod.resolveSidebarSearchKeyAction({ key: "Escape", isComposing: false, query: "codex" }), "close");
  assert.equal(sidebarCtrlMod.resolveSidebarSearchKeyAction({ key: "Escape", isComposing: false, query: "" }), "close");
  assert.equal(sidebarCtrlMod.resolveSidebarSearchKeyAction({ key: "Escape", isComposing: true, query: "codex" }), "none");
  assert.equal(sidebarCtrlMod.resolveSidebarSearchKeyAction({ key: "Enter", isComposing: false, query: "codex" }), "none");

  // 2) 实例筛选按钮 ArrowDown 打开聚焦首项、ArrowUp 打开聚焦末项
  assert.equal(sidebarCtrlMod.resolveInstanceFilterTriggerKeyAction({ key: "ArrowDown" }), "first");
  assert.equal(sidebarCtrlMod.resolveInstanceFilterTriggerKeyAction({ key: "ArrowUp" }), "last");
  assert.equal(sidebarCtrlMod.resolveInstanceFilterTriggerKeyAction({ key: "Enter" }), null);

  // 3) 校验源码：SearchInput 显式 clearOnEscape={false}，Escape 监听在 searchControl 外层容器，且保留 C3-0250 需求注释
  const src = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  const searchBlock = src.slice(src.indexOf('data-sidebar-search-control="true"'), src.indexOf('data-sidebar-new-session="true"'));
  assert.match(searchBlock, /clearOnEscape=\{false\}/, "侧栏 SearchInput 必须设 clearOnEscape={false}");
  assert.doesNotMatch(searchBlock, /query\.length === 0/, "Esc 关闭侧栏搜索不得限制为仅空内容");
  assert.match(src, /用户要求会话搜索有内容时始终显示右侧清除按钮/, "必须保留 C3-0250 需求注释");
  assert.match(src, /resolveInstanceFilterTriggerKeyAction/, "实例筛选触发按钮必须绑定 ArrowDown/ArrowUp 键盘处理");
  assert.equal(typeof sidebarCtrlMod.INSTANCE_FILTER_MENU_ITEM_SELECTOR, "string", "LP-0728：sidebarController 须导出 INSTANCE_FILTER_MENU_ITEM_SELECTOR");
  assert.match(sidebarCtrlMod.INSTANCE_FILTER_MENU_ITEM_SELECTOR, /menuitemcheckbox/, "LP-0728：实例筛选弹窗聚焦选择器必须匹配 role=menuitemcheckbox 菜单项");
});

/* ---------- LP-0206（侧栏视图共享设置分支）：旧用例 06-sidebar-prompt-queue-receipts.case.mjs:782-826 ---------- */
test("[LP-0206] 侧栏视图通过共享设置保存、只读拦截、快速切换取最后一次，保存失败回滚并明确提示", async () => {
  const { createSidebarController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");

  const makeClient = ({ readOnly = false, sharedSaveError = null, serverSettings = { sidebar: { mode: "list" } } } = {}) => {
    const notices = [];
    let bridgeCalls = 0;
    const savedPatches = [];
    let revision = 1;
    const store = createSidebarStore();
    store.getState().setScope("device-a");
    const ctrl = createSidebarController({
      sidebarStore: store,
      sessionStore: useSessionStore,
      onNotice: (msg, isErr) => notices.push({ msg, isErr }),
      transport: {
        getDeviceId: () => "device-a",
        getScope: () => "device-a",
        getConnected: () => true,
        getReadOnly: () => readOnly,
        request: async (reqPath, opts) => {
          if (reqPath !== "/api/settings/shared") {
            bridgeCalls += 1;
            return {};
          }
          if (opts?.method === "POST") {
            if (sharedSaveError) throw new Error(sharedSaveError);
            const patch = opts?.body?.patch?.sidebar || {};
            savedPatches.push(patch);
            serverSettings.sidebar = { ...serverSettings.sidebar, ...patch };
            revision += 1;
          }
          return { ok: true, snapshot: { epoch: "ep-1", revision, settings: structuredClone(serverSettings) } };
        },
        action: async () => {
          bridgeCalls += 1;
          return { ok: true };
        },
        readReceipt: async () => ({ state: "completed", result: { ok: true } }),
      },
    });
    return { ctrl, store, notices, savedPatches, getBridgeCalls: () => bridgeCalls, serverSettings };
  };

  // 1) 切换为 project 保存并刷新恢复，不调用会话引擎
  const sharedServer = { sidebar: { mode: "list" } };
  const c1 = makeClient({ serverSettings: sharedServer });
  await c1.ctrl.syncSharedPreferences();
  assert.equal(c1.store.getState().viewMode, "recent");
  await c1.ctrl.setViewMode("projects");
  assert.equal(c1.store.getState().viewMode, "projects");
  assert.equal(c1.getBridgeCalls(), 0);
  const c1Reopen = makeClient({ serverSettings: sharedServer });
  await c1Reopen.ctrl.syncSharedPreferences();
  assert.equal(c1Reopen.store.getState().viewMode, "projects");
  assert.equal(c1Reopen.getBridgeCalls(), 0);

  // 2) 只读授权不能改写侧栏视图且明确提示
  const c2 = makeClient({ readOnly: true, serverSettings: { sidebar: { mode: "list" } } });
  await c2.ctrl.syncSharedPreferences();
  await c2.ctrl.setViewMode("projects");
  await c2.ctrl.setViewMode("recent");
  assert.equal(c2.store.getState().viewMode, "recent", "只读模式下不得改写侧栏视图");
  assert.equal(c2.getBridgeCalls(), 0);
  assert.equal(c2.notices.length, 2, "只读切换每次均应给出明确提示");

  // 3) 快速切换以最后一次共享选择为准
  const c3Server = { sidebar: { mode: "list" } };
  const c3 = makeClient({ serverSettings: c3Server });
  await c3.ctrl.syncSharedPreferences();
  await Promise.all([c3.ctrl.setViewMode("projects"), c3.ctrl.setViewMode("recent"), c3.ctrl.setViewMode("projects")]);
  assert.equal(c3.store.getState().viewMode, "projects");
  assert.equal(c3Server.sidebar.mode, "project");
  assert.equal(c3.getBridgeCalls(), 0);

  // 4) 共享设置保存失败：保留先前已确认值并弹出含「共享设置保存失败」的提示
  const c4 = makeClient({ sharedSaveError: "网络异常", serverSettings: { sidebar: { mode: "list" } } });
  await c4.ctrl.syncSharedPreferences();
  assert.equal(c4.store.getState().viewMode, "recent");
  await c4.ctrl.setViewMode("projects");
  assert.equal(c4.store.getState().viewMode, "recent", "保存失败必须回滚并保留先前已确认视图");
  assert.equal(c4.notices.length, 1);
  assert.match(c4.notices[0].msg, /共享设置保存失败/);
  assert.equal(c4.getBridgeCalls(), 0);

  for (const c of [c1, c1Reopen, c2, c3, c4]) {
    c.ctrl.dispose();
    c.store.getState().dispose();
  }
});

/* ---------- LP-0426：旧位置 features/api.js:120-296 ---------- */
test("[LP-0426] runtimeTransport 支持并发只读 dedupeKey 去重、双通道竞速/故障切换、PWA 在途保活、诊断采样与 P0 长会话读快车道", async () => {
  const rtMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/runtimeTransport.ts");
  const { classifyApiPriority, REQUEST_PRIORITY } = await importWorkspaceModule("assets/harness/core/request-scheduler.js");

  // 1) 长会话读接口均判 P0 交互读优先级并优先走 WS 读通道
  assert.equal(classifyApiPriority("/api/read/turnIndex"), REQUEST_PRIORITY.P0);
  assert.equal(classifyApiPriority("/api/read/turnsAround"), REQUEST_PRIORITY.P0);
  assert.equal(classifyApiPriority("/api/read/hydrateOutput"), REQUEST_PRIORITY.P0);

  const wsActions = [];
  const scheduledCalls = [];
  let fetchCalls = 0;
  const pendingResolvers = [];
  let pwaActive = 0;
  let pwaBegins = 0;
  const diagPayloads = [];
  const remoteRaceCalls = [];
  const remoteRequestCalls = [];

  const transport = rtMod.createFetchRuntimeTransport({
    getDeviceId: () => "dev-lp0426",
    readOverWs: async ({ action }) => {
      wsActions.push(action);
      if (action === "turnIndex") return { handled: true, value: { turns: [] } };
      return { handled: false };
    },
    // 故意模拟生产 app.js:83 不透传 dedupeKey 的调度包装，验证 runtimeTransport 自身仍合并并发只读请求
    scheduleRequest: async params => {
      scheduledCalls.push({ path: params.path, dedupeKey: params.dedupeKey });
      return params.run(params.signal);
    },
    beginPwaForegroundWork: () => {
      pwaBegins += 1;
      pwaActive += 1;
      return () => {
        pwaActive -= 1;
      };
    },
    receiveDiagnosticRequest: req => {
      diagPayloads.push(req);
    },
    fetchImpl: async url => {
      fetchCalls += 1;
      if (String(url).includes("/api/read/turnsAround")) {
        await new Promise(resolve => {
          pendingResolvers.push(resolve);
        });
        return new Response(JSON.stringify({ turns: [{ id: "t-1" }] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (String(url).includes("/api/session")) {
        return new Response(JSON.stringify({ device: { id: "dev-lp0426" }, diagnosticsRequest: { requestId: "diag-1" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });

  // 1a) turnIndex 命中 WS 快车道
  const indexRes = await transport.request("/api/read/turnIndex", { method: "POST", body: { threadId: "th-1" }, timeoutMs: 2000 });
  assert.deepEqual(indexRes, { turns: [] });
  assert.deepEqual(wsActions, ["turnIndex"]);

  // 2) 并发相同 turnsAround 只读请求必须按 dedupeKey 合并为 1 次底层请求，且传入非空 dedupeKey
  const p1 = transport.request("/api/read/turnsAround", { method: "POST", body: { threadId: "th-1", anchorTurnId: "t-1" }, timeoutMs: 2000 });
  const p2 = transport.request("/api/read/turnsAround", { method: "POST", body: { threadId: "th-1", anchorTurnId: "t-1" }, timeoutMs: 2000 });
  try {
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(fetchCalls, 1, "并发相同只读请求必须按 dedupeKey 去重合并，只发起 1 次底层请求");
    assert.ok(scheduledCalls.some(c => c.path === "/api/read/turnsAround" && typeof c.dedupeKey === "string" && c.dedupeKey.length > 0));
  } finally {
    while (pendingResolvers.length > 0) pendingResolvers.shift()();
  }
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1, { turns: [{ id: "t-1" }] });
  assert.deepEqual(r2, { turns: [{ id: "t-1" }] });

  // 3) 写操作挂 PWA 保活，结束后释放；且 /api/session 返回 diagnosticsRequest 触发上报
  await transport.action("markRead", { threadId: "th-1" });
  assert.ok(pwaBegins >= 1, "写/前台请求必须挂载 beginPwaForegroundWork");
  assert.equal(pwaActive, 0, "请求完成后必须释放 PWA 前台保活");

  await transport.request("/api/session", { method: "GET" });
  assert.deepEqual(diagPayloads, [{ requestId: "diag-1" }], "/api/session 携带 diagnosticsRequest 时必须触发 receiveDiagnosticRequest");

  // 4) 双通道竞速与故障切换：未注入自定义 fetchImpl 时走 raceRemoteRead / requestRemote
  const dualTransport = rtMod.createFetchRuntimeTransport({
    getDeviceId: () => "dev-lp0426",
    remoteRaceReadFn: async (reqPath, _opts, consume) => {
      remoteRaceCalls.push(reqPath);
      return consume(new Response(JSON.stringify({ ok: true, via: "race" }), { status: 200, headers: { "Content-Type": "application/json" } }));
    },
    remoteRequestFn: async (reqPath, _opts, consume) => {
      remoteRequestCalls.push(reqPath);
      return consume(new Response(JSON.stringify({ ok: true, via: "requestRemote" }), { status: 200, headers: { "Content-Type": "application/json" } }));
    },
  });
  const readViaRace = await dualTransport.request("/api/read/hydrateOutput", { method: "POST", body: { threadId: "th-1", blobId: "b1" } });
  assert.deepEqual(readViaRace, { ok: true, via: "race" });
  assert.deepEqual(remoteRaceCalls, ["/api/read/hydrateOutput"]);
  const writeViaRemote = await dualTransport.action("pinThread", { threadId: "th-1", pinned: true });
  assert.deepEqual(writeViaRemote, { ok: true, via: "requestRemote" });
  assert.deepEqual(remoteRequestCalls, ["/api/action/pinThread"]);
});

/* ---------- LP-0426 / C2-0533：搬自 scripts/harness-ui-state/06-sidebar-prompt-queue-receipts.case.mjs:642 ---------- */
test("[LP-0426 / C2-0533] 动作HTTP错误保留明确未提交证据和原文，网关错误不能被当作明确拒绝（搬自 06-sidebar-prompt-queue-receipts.case.mjs:642）", async () => {
  const rtMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/runtimeTransport.ts");
  for (const result of [
    { ok: false, message: "  额度限制原文\n时间和换行保留  ", notSent: true },
    { ok: false, message: "  额度限制原文\n时间和换行保留  ", notSent: true, outcomeUnknown: true },
    { ok: false, message: "  额度限制原文\n时间和换行保留  " },
  ]) {
    const calls = [];
    const transport = rtMod.createFetchRuntimeTransport({
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify(result), { status: 503, headers: { "Content-Type": "application/json" } });
      },
    });
    await assert.rejects(
      transport.request("/api/action/send", { method: "POST", body: { threadId: "owned", prompt: "测试" }, idempotencyKey: "once" }),
      error => error.message === result.message && (error.notSubmitted === true) === (result.notSent === true && result.outcomeUnknown !== true),
    );
    assert.equal(calls.length, 1);
  }
});

/* ---------- LPK-conv-goal-ctrl-p0-01 行为恢复测试（LP-0174 / LP-0607） ---------- */

let sharedGoalSsrServer = null;
async function getGoalSsrServer() {
  if (!sharedGoalSsrServer) {
    const { createServer } = await import("vite");
    sharedGoalSsrServer = await createServer({
      configFile: path.join(REPO_ROOT, "apps/elves-workspace/vite.config.ts"),
      root: path.join(REPO_ROOT, "apps/elves-workspace"),
      server: { middlewareMode: true, ws: false },
      appType: "custom",
      logLevel: "error",
      optimizeDeps: { noDiscovery: true },
    });
  }
  return sharedGoalSsrServer;
}

test.after(async () => {
  if (sharedGoalSsrServer) {
    await sharedGoalSsrServer.close();
    sharedGoalSsrServer = null;
  }
});

// LP-0174：旧用例搬自 temp/logic-parity/ref/scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:6945,6966,7142
test("[LP-0174] Claude 目标回执受理不提前改写/读失败不恢复锁、pause/resume/delete 保留计数预算消息且 GoalBannerCard 读取全量目标能力（搬自 04-permissions-composer-theme:6945,6966,7142）", async () => {
  const { submitGoalUpdate } = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/status.ts");
  const { clearAllGoalEditState, goalEditPendingFor } = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/state.ts");
  const { createGoalComposerSubmissionController } = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/composer-submission.ts");
  const server = await getGoalSsrServer();
  const goalCardMod = await server.ssrLoadModule("/src/workspace/conversation/GoalBannerCard.tsx");

  const prevSessionStorage = globalThis.sessionStorage;
  const memMap = new Map();
  globalThis.sessionStorage = {
    getItem: k => (memMap.has(String(k)) ? memMap.get(String(k)) : null),
    setItem: (k, v) => memMap.set(String(k), String(v)),
    removeItem: k => memMap.delete(String(k)),
    clear: () => memMap.clear(),
  };
  clearAllGoalEditState();
  try {
    // 1) C2-0446：Claude 目标回执只确认原生命令受理，不提前改写目标或正文
    const claudeThread = {
      id: "main",
      backend: "claude",
      goal: { source: "claude", status: "active", objective: "原 Claude 目标", createdAt: 100, tokensUsed: 500, tokenBudget: 4000 },
      messages: ["原正文"],
    };
    const beforeClaude = JSON.stringify(claudeThread);
    const claudeCalls = [];
    const claudeNotices = [];
    await submitGoalUpdate(
      {
        threadId: "main",
        operation: "delete",
        expectedCreatedAt: 100,
        expectedObjective: "原 Claude 目标",
        expectedStatus: "active",
      },
      {
        getDeviceId: () => "dev-1",
        randomId: () => "receipt-claude-clear",
        getThread: () => claudeThread,
        isOnline: () => true,
        isReadOnly: () => false,
        applyGoalUpdate: (_tid, updated) => {
          claudeThread.goal = updated;
        },
        reloadThread: async () => {},
        onNotice: msg => claudeNotices.push(msg),
        requestApi: async (reqPath, payload, receiptId) => {
          claudeCalls.push({ path: reqPath, payload, receiptId });
          return {
            requestId: receiptId,
            state: "completed",
            result: {
              ok: true,
              backend: "claude",
              threadId: "main",
              nativeCommand: { id: "native-clear", name: "goal", state: "pending" },
              goal: null,
            },
          };
        },
      },
    );
    assert.equal(JSON.stringify(claudeThread), beforeClaude, "受理不能冒充已经清除原生目标");
    assert.equal(goalEditPendingFor("main"), null);
    assert.equal(claudeCalls.length, 1);
    assert.deepEqual(claudeNotices, [], "已受理不另发回执通知");

    // 2) C2-0447：Claude 新目标已受理后读取失败不恢复发送锁，也不提前展示目标正文
    const notices = [];
    const cleared = [];
    let pendingRecord = { id: "receipt" };
    const claudeFixtureThread = { id: "claude-fixture", goal: null };
    const goalSubCtrl = createGoalComposerSubmissionController({
      getDeviceId: () => "device",
      getScope: () => "device",
      getSelectedThreadId: () => "claude-fixture",
      isCreating: () => false,
      isBusy: () => false,
      isConnected: () => true,
      persistGoalComposerRecoveries: () => {},
      savePending: value => {
        pendingRecord = value;
      },
      installReceipt: () => {},
      receiptById: id => (pendingRecord?.id === id ? pendingRecord : null),
      receiptInView: record => record.selectionToken === "selection",
      draftKey: () => "claude-fixture",
      clearSubmittedDraft: (payload, clearVisible) => cleared.push({ payload, clearVisible }),
      isThreadDeleted: () => false,
      selectThread: async () => {},
      selectCreatedThread: async () => {},
      reloadThread: async () => {
        throw new Error("暂时离线");
      },
      loadSidebar: async () => {},
      updateComposer: () => {},
      readThread: async () => ({ thread: claudeFixtureThread }),
      confirmAction: async () => false,
      onNotice: msg => notices.push(msg),
    });
    const outcome = await goalSubCtrl.applyGoalComposerReceipt(
      {
        id: "receipt",
        deviceId: "device",
        action: "setGoal",
        selectionToken: "selection",
        payload: { threadId: "claude-fixture", goalMode: true },
      },
      {
        state: "completed",
        result: {
          ok: true,
          backend: "claude",
          threadId: "claude-fixture",
          nativeCommand: { id: "native-goal", name: "goal", state: "pending" },
        },
      },
    );
    assert.equal(outcome, "succeeded");
    assert.equal(pendingRecord, null);
    assert.equal(claudeFixtureThread.goal, null);
    assert.equal(cleared.length, 1);
    assert.equal(cleared[0].clearVisible, true);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /状态读取失败：暂时离线/);

    // 生产总装 useWorkspaceRuntime 必须向 clearSubmittedDraft 透传 clearVisible 第二参数
    const runtimeSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
    assert.match(
      runtimeSrc,
      /clearSubmittedDraft:\s*\(payload,\s*clearVisible\)\s*=>\s*pendingHooks\.clearSubmittedDraft\(payload,\s*clearVisible\)/,
      "useWorkspaceRuntime.ts 必须将 clearVisible 透传给 pendingHooks.clearSubmittedDraft",
    );

    // 3) C2-0449：目标暂停、开始、删除提交准确目标，保留计数、预算和会话消息
    const codexThread = {
      id: "main",
      backend: "codex",
      goal: {
        source: "codex",
        status: "active",
        objective: "保持计数预算",
        createdAt: 100,
        tokensUsed: 1200,
        tokenBudget: 8000,
      },
      messages: ["保留原会话消息"],
    };
    const updateCalls = [];
    for (const [operation, nextStatus] of [
      ["pause", "paused"],
      ["resume", "active"],
    ]) {
      await submitGoalUpdate(
        {
          threadId: "main",
          operation,
          objective: codexThread.goal.objective,
          expectedCreatedAt: codexThread.goal.createdAt,
          expectedObjective: codexThread.goal.objective,
          expectedStatus: codexThread.goal.status,
        },
        {
          getDeviceId: () => "dev-1",
          randomId: () => `rcpt-${operation}`,
          getThread: () => codexThread,
          isOnline: () => true,
          isReadOnly: () => false,
          applyGoalUpdate: (_tid, updated) => {
            codexThread.goal = updated;
          },
          reloadThread: async () => {},
          onNotice: () => {},
          requestApi: async (reqPath, payload, receiptId) => {
            updateCalls.push({ path: reqPath, payload, receiptId });
            return {
              requestId: receiptId,
              state: "completed",
              result: {
                ok: true,
                threadId: "main",
                goal: { ...codexThread.goal, status: nextStatus },
              },
            };
          },
        },
      );
      assert.equal(codexThread.goal.status, nextStatus);
      assert.equal(codexThread.goal.tokensUsed, 1200);
      assert.equal(codexThread.goal.tokenBudget, 8000);
      assert.equal(codexThread.goal.createdAt, 100);
    }
    await submitGoalUpdate(
      {
        threadId: "main",
        operation: "delete",
        objective: codexThread.goal.objective,
        expectedCreatedAt: codexThread.goal.createdAt,
        expectedObjective: codexThread.goal.objective,
        expectedStatus: codexThread.goal.status,
      },
      {
        getDeviceId: () => "dev-1",
        randomId: () => "rcpt-delete",
        getThread: () => codexThread,
        isOnline: () => true,
        isReadOnly: () => false,
        applyGoalUpdate: (_tid, updated) => {
          codexThread.goal = updated;
        },
        reloadThread: async () => {},
        onNotice: () => {},
        requestApi: async (reqPath, payload, receiptId) => {
          updateCalls.push({ path: reqPath, payload, receiptId });
          return {
            requestId: receiptId,
            state: "completed",
            result: { ok: true, threadId: "main", goal: null },
          };
        },
      },
    );
    assert.equal(codexThread.goal, null);
    assert.deepEqual(codexThread.messages, ["保留原会话消息"]);
    assert.deepEqual(
      updateCalls.map(call => call.payload.operation),
      ["pause", "resume", "delete"],
    );
    assert.ok(updateCalls.every(call => call.path === "/api/action/updateGoal" && call.payload.threadId === "main" && call.payload.expectedCreatedAt === 100));

    // 4) 附录 B.3：GoalBannerCard 控制状态读取 goalEdit / goalPause / goalResume / goalClear 能力开关并隐藏 Claude 暂停/开始入口
    const claudeCtrl = goalCardMod.resolveGoalBannerControlState({
      goal: { source: "claude", status: "active", objective: "Claude 目标" },
      threadCapabilities: { goalEdit: true, goalPause: true, goalResume: true, goalClear: true },
      online: true,
      readOnly: false,
    });
    assert.equal(claudeCtrl.canEdit, true);
    assert.equal(claudeCtrl.canToggle, false, "Claude 目标不开放暂停/开始切换入口");
    assert.equal(claudeCtrl.canDelete, true);

    const noEditNoToggle = goalCardMod.resolveGoalBannerControlState({
      goal: { source: "codex", status: "active", objective: "能力关闭" },
      threadCapabilities: { goalEdit: false, goalPause: false, goalResume: false, goalClear: false },
      online: true,
      readOnly: false,
    });
    assert.equal(noEditNoToggle.canEdit, false, "goalEdit=false 必须隐藏编辑入口");
    assert.equal(noEditNoToggle.canToggle, false, "goalPause/goalResume 均关闭时必须隐藏切换入口");
    assert.equal(noEditNoToggle.canDelete, false, "goalClear=false 必须隐藏删除入口");
    assert.equal(noEditNoToggle.showControls, false);

    const noPauseOnly = goalCardMod.resolveGoalBannerControlState({
      goal: { source: "codex", status: "active", objective: "仅禁暂停" },
      threadCapabilities: { goalPause: false, goalResume: true },
      online: true,
      readOnly: false,
    });
    assert.equal(noPauseOnly.canToggle, true);
    assert.equal(noPauseOnly.toggleDisabled, true, "运行中且 goalPause=false 必须禁用暂停");
  } finally {
    clearAllGoalEditState();
    if (prevSessionStorage === undefined) delete globalThis.sessionStorage;
    else globalThis.sessionStorage = prevSessionStorage;
  }
});

// LP-0607：源自 temp/logic-parity/ref/assets/harness/features/goal/status.js:940-980
test("[LP-0607] GoalBannerCard 主目标卡完整对齐编辑/暂停开始/删除按钮禁用态、精确提示文案与预算/用量受限态", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getGoalSsrServer();
  const goalCardMod = await server.ssrLoadModule("/src/workspace/conversation/GoalBannerCard.tsx");
  const { GoalBannerCard, resolveGoalBannerControlState } = goalCardMod;

  // 1) 编辑按钮全状态矩阵（UI-040 移除核对回执后：待确认锁定编辑 / 编辑中 / 已完成 / 只读 / 离线 / 未就绪 / 正常）
  const pendingCtrl = resolveGoalBannerControlState({
    goal: { status: "active", objective: "目标" },
    ready: true,
    pendingRecord: { id: "r1", deviceId: "d1", payload: { threadId: "t1", objective: "目标" }, state: "pending" },
    online: false,
    readOnly: false,
  });
  assert.equal(pendingCtrl.editDisabled, true, "UI-040：存在 pendingRecord 时编辑按钮锁定，不再引导核对回执");
  assert.equal(pendingCtrl.editLabel, "编辑目标");
  assert.equal(pendingCtrl.editTitle, "正在确认目标操作结果");
  assert.equal(pendingCtrl.toggleDisabled, true);
  assert.equal(pendingCtrl.deleteDisabled, true);

  const editingCtrl = resolveGoalBannerControlState({
    goal: { status: "active", objective: "目标" },
    ready: true,
    editing: true,
    online: true,
  });
  assert.equal(editingCtrl.editLabel, "继续编辑目标");
  assert.equal(editingCtrl.editTitle, "继续编辑目标");
  assert.equal(editingCtrl.toggleDisabled, true, "编辑态锁定暂停/开始按钮");
  assert.equal(editingCtrl.deleteDisabled, true, "编辑态锁定删除按钮");

  const completeCtrl = resolveGoalBannerControlState({
    goal: { status: "complete", objective: "已完成目标" },
    ready: true,
    online: true,
  });
  assert.equal(completeCtrl.editDisabled, true);
  assert.equal(completeCtrl.editTitle, "已完成目标不能编辑");
  assert.equal(completeCtrl.toggleAction, "resume");
  assert.equal(completeCtrl.toggleLabel, "开始目标");
  assert.equal(completeCtrl.toggleDisabled, true);
  assert.equal(completeCtrl.deleteDisabled, true);

  const roCtrl = resolveGoalBannerControlState({
    goal: { status: "active", objective: "只读目标" },
    ready: true,
    readOnly: true,
    online: true,
  });
  assert.equal(roCtrl.editDisabled, true);
  assert.equal(roCtrl.editTitle, "当前为只读访问");

  const offlineCtrl = resolveGoalBannerControlState({
    goal: { status: "active", objective: "离线目标" },
    ready: true,
    online: false,
  });
  assert.equal(offlineCtrl.editDisabled, true);
  assert.equal(offlineCtrl.editTitle, "本机连接中断");

  const notReadyCtrl = resolveGoalBannerControlState({
    goal: { status: "active", objective: "未就绪目标" },
    ready: false,
    pendingRecord: { id: "r1", deviceId: "d1", payload: { threadId: "t1", objective: "目标" }, state: "pending" },
    online: true,
  });
  assert.equal(notReadyCtrl.editDisabled, true, "ready=false 时即使有 pendingRecord 亦必须禁用编辑");
  assert.equal(notReadyCtrl.toggleDisabled, true);
  assert.equal(notReadyCtrl.deleteDisabled, true);

  // 2) budgetLimited / usageLimited 渲染为禁用的「开始目标」而非「暂停目标」，且附精确 title
  const budgetHtml = renderToStaticMarkup(
    React.createElement(GoalBannerCard, {
      paneId: "main-lp0607-budget",
      backend: "codex",
      online: true,
      goal: { status: "budgetLimited", objective: "预算耗尽目标", source: "codex" },
      onEdit: () => {},
      onPause: () => {},
      onResume: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(budgetHtml, /aria-label="开始目标"/, "budgetLimited 必须渲染为「开始目标」而非「暂停目标」");
  assert.doesNotMatch(budgetHtml, /aria-label="暂停目标"/, "budgetLimited 不得错误渲染「暂停目标」");
  assert.match(budgetHtml, /title="目标预算已用尽"/);
  assert.match(budgetHtml, /aria-label="删除目标"/);
  assert.match(budgetHtml, /goal-edit-button/);
  assert.match(budgetHtml, /goal-delete-button/);
  assert.match(budgetHtml, />预算受限的目标</, "UI-040：主目标卡标题必须使用 statusInfo.title");
  assert.match(budgetHtml, /#b7791f/, "UI-040：budgetLimited 靶心图标必须使用 #b7791f 着色");

  const usageHtml = renderToStaticMarkup(
    React.createElement(GoalBannerCard, {
      paneId: "main-lp0607-usage",
      backend: "codex",
      online: true,
      goal: { status: "usageLimited", objective: "用量受限目标", source: "codex" },
      onEdit: () => {},
      onPause: () => {},
      onResume: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(usageHtml, /aria-label="开始目标"/, "usageLimited 必须渲染为「开始目标」");
  assert.doesNotMatch(usageHtml, /aria-label="暂停目标"/, "usageLimited 不得错误渲染「暂停目标」");
  assert.match(usageHtml, /title="当前用量受限"/);
  assert.match(usageHtml, />用量受限的目标</, "UI-040：usageLimited 标题必须使用 statusInfo.title");

  const completeHtml = renderToStaticMarkup(
    React.createElement(GoalBannerCard, {
      paneId: "main-lp0607-complete",
      backend: "codex",
      online: true,
      goal: { status: "complete", objective: "已完成", source: "codex" },
      onEdit: () => {},
      onPause: () => {},
      onResume: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(completeHtml, /title="已完成目标不能编辑"/);
  assert.match(completeHtml, />已完成的目标</);

  const offlineHtml = renderToStaticMarkup(
    React.createElement(GoalBannerCard, {
      paneId: "main-lp0607-offline",
      backend: "codex",
      online: false,
      goal: { status: "active", objective: "断线目标", source: "codex" },
      onEdit: () => {},
      onPause: () => {},
      onResume: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(offlineHtml, /title="本机连接中断"/);
  assert.match(offlineHtml, />进行中的目标</);
});

test("回归（UI-040）：GoalEditDialog 移除回执核对与解锁并合入同行 .goal-edit-meta-row，ConfirmDialog 支持手机 2 等分 40px 按钮且不误撑关闭钮", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getGoalSsrServer();
  const [dialogMod, rootMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/conversation/GoalEditDialog.tsx"),
    server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx"),
  ]);

  const stripComments = src => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const dialogCode = stripComments(readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/GoalEditDialog.tsx"), "utf8"));
  assert.doesNotMatch(dialogCode, /goal-edit-receipt-actions/, "UI-040：GoalEditDialog 必须移除 .goal-edit-receipt-actions");
  assert.doesNotMatch(dialogCode, /confirmUnlockGoalEditPending/, "UI-040：GoalEditDialog 必须移除解除锁定确认流程");
  assert.doesNotMatch(dialogCode, /已在桌面核对|查回执/, "UI-040：GoalEditDialog 不得残留核对回执或解锁按钮文案");
  assert.match(dialogCode, /goal-edit-meta-row/, "UI-040：.goal-edit-status 必须并入字数行左侧组成 .goal-edit-meta-row");
  assert.match(dialogCode, /grid-cols-\[repeat\(3,76px\)\]/, "UI-040：PC 端底部 3 按钮必须为 3×76px");
  assert.match(dialogCode, /max-\[760px\]:min-h-\[52px\]/, "UI-040：手机 375px 编辑框头须为 min-height: 52px");
  assert.match(dialogCode, /max-\[760px\]:p-3/, "UI-040：手机 375px 编辑框内容内边距须为 12px");

  // ConfirmDialog 支持 mobileEqualActions（手机宽 calc(100%-16px) + 底栏 2 等分 40px 按钮，禁 [&_button] 误撑右上 h-7 关闭钮）
  const uiDialogCode = stripComments(readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Dialog.tsx"), "utf8"));
  assert.match(uiDialogCode, /mobileEqualActions/, "UI-040：ConfirmDialog 必须支持 mobileEqualActions prop");
  assert.match(uiDialogCode, /max-\[760px\]:w-\[calc\(100%-16px\)\]/, "UI-040：ConfirmDialog 手机端宽度须支持 calc(100% - 16px)");
  assert.match(uiDialogCode, /max-\[760px\]:grid-cols-2/, "UI-040：ConfirmDialog 手机端底栏须支持 2 等分网格");
  assert.match(uiDialogCode, /max-\[760px\]:h-10 max-\[760px\]:w-full/, "UI-040：ConfirmDialog 手机端操作按钮须为 40px 等宽");
  assert.doesNotMatch(uiDialogCode, /\[&_button\]/, "UI-040：禁止使用 [&_button] 选择器误撑右上角 h-7 关闭按钮");

  // WorkspaceRootApp 删除目标确认弹窗启用 mobileEqualActions 且移除 onManualUnlockGoal
  const rootCode = stripComments(readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8"));
  assert.doesNotMatch(rootCode, /onManualUnlockGoal\s*:/, "UI-040：WorkspaceRootApp 必须移除目标解锁确认流程 onManualUnlockGoal");
  const goalConfirm = rootMod.resolveRootConfirmDialogContent({
    kind: "protocol",
    title: "删除目标",
    body: "删除当前目标？会话消息会保留。",
    confirmLabel: "删除目标",
    danger: true,
    className: "goal",
  });
  assert.equal(goalConfirm.mobileEqualActions, true, "UI-040：删除目标确认弹窗必须启用 mobileEqualActions");
  assert.equal(typeof dialogMod.GoalEditDialog, "function");
  assert.equal(typeof renderToStaticMarkup, "function");
});

// 搬运并补全旧用例：scripts/goal-completed-event.test.mjs:179,393,661,788
test("[LP-0122] 目标计时调度器响应 visibilitychange 与工作区显隐、独立在线态与空目标恢复行，且纯哨兵不生成空 commentary 气泡", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getGoalSsrServer();
  const { GoalBannerCard, TranscriptEventLine, createGoalLiveTimerScheduler } = await server.ssrLoadModule("/src/workspace/conversation/GoalBannerCard.tsx");
  const { projectTurnsToTranscript } = await server.ssrLoadModule("/src/workspace/workspaceViewProjectors.ts");
  const { notifyAllPanesWorkspaceVisibility } = await server.ssrLoadModule("/src/protocol/core/pane-registry.ts");

  // 1) 纯目标完成/取消哨兵（含流式半截哨兵）在 commentary 路径不得生成空文本条目
  const projectedSentinelOnly = projectTurnsToTranscript([
    {
      id: "turn-sentinel-only",
      status: "completed",
      items: [
        { id: "u-s1", type: "userMessage", content: [{ type: "text", text: "/goal 修复" }] },
        { id: "m-s1", type: "agentMessage", text: "<!-- GOAL_COMPLETE -->" },
        { id: "m-s2", type: "agentMessage", text: "   <!-- GOAL_CANCELLED -->  " },
        { id: "g-s1", type: "goalCompleted", backend: "antigravity", outcome: "completed" },
      ],
    },
  ]);
  const emptyCommentaries = projectedSentinelOnly
    .flatMap(item => item.activityEntries ?? [])
    .filter(entry => entry.kind === "commentary" && !String(entry.text ?? "").trim());
  assert.equal(emptyCommentaries.length, 0, "纯哨兵消息剥离后为空时不得生成空 commentary 气泡");

  const projectedStreamingPartial = projectTurnsToTranscript(
    [
      {
        id: "turn-sentinel-stream",
        status: "inProgress",
        items: [
          { id: "u-s2", type: "userMessage", content: [{ type: "text", text: "/goal 流式" }] },
          { id: "m-s3", type: "agentMessage", status: "inProgress", text: "<!-- GOAL_COM" },
        ],
      },
    ],
    { threadRunning: true },
  );
  const streamingEmptyCommentaries = projectedStreamingPartial
    .flatMap(item => item.activityEntries ?? [])
    .filter(entry => entry.kind === "commentary" && !String(entry.text ?? "").trim());
  assert.equal(streamingEmptyCommentaries.length, 0, "流式半截纯哨兵消息不得生成空 commentary 气泡");

  // 2) 多面板共享单一定时器：visibilitychange 停表/自动续表、工作区显隐、独立在线态与断连自动回收
  const activeIntervals = new Map();
  let nextTimerId = 1;
  let nowMs = 1_760_000_020_000;
  const visibilityListeners = new Set();
  const fakeDoc = {
    hidden: false,
    addEventListener(type, fn) {
      if (type === "visibilitychange") visibilityListeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "visibilitychange") visibilityListeners.delete(fn);
    },
    emitVisibilityChange() {
      for (const fn of [...visibilityListeners]) fn();
    },
  };
  const scheduler = createGoalLiveTimerScheduler({
    setIntervalFn: fn => {
      const id = nextTimerId++;
      activeIntervals.set(id, fn);
      return id;
    },
    clearIntervalFn: id => {
      activeIntervals.delete(id);
    },
    nowFn: () => nowMs,
    targetDocument: fakeDoc,
  });

  let codexOnline = true;
  let agyConnected = true;
  const agyTicks = [];
  const codexTicks = [];
  scheduler.register("agy-side", {
    getGoal: () => ({ source: "antigravity", status: "active", startedAtMs: nowMs - 5_000, timeUsedSeconds: 0 }),
    getBackend: () => "antigravity",
    isOnline: () => true,
    isConnected: () => agyConnected,
    onTick: (_now, formatted) => agyTicks.push(formatted),
  });
  scheduler.register("codex-side", {
    getGoal: () => ({ source: "codex", status: "active", updatedAt: Math.floor((nowMs - 10_000) / 1000), timeUsedSeconds: 10 }),
    getBackend: () => "codex",
    isOnline: () => codexOnline,
    onTick: (_now, formatted) => codexTicks.push(formatted),
  });
  assert.equal(activeIntervals.size, 1, "AGY 与 Codex 双开必须共享 1 个 1s 定时器");
  assert.equal(visibilityListeners.size, 1, "存在活跃绑定时必须挂载 1 个 visibilitychange 监听");

  // 仅 Codex 离线不影响 AGY 计时；unregister(null) 与单面板注销互不误杀
  codexOnline = false;
  scheduler.sync();
  assert.equal(activeIntervals.size, 1);
  scheduler.unregister(null);
  scheduler.unregister("codex-side");
  assert.equal(activeIntervals.size, 1);

  // 页面切后台（visibilitychange hidden=true）立即停表，回前台（hidden=false）自动恢复计时
  fakeDoc.hidden = true;
  fakeDoc.emitVisibilityChange();
  assert.equal(activeIntervals.size, 0, "页面切后台 visibilitychange 必须立即停表");
  nowMs += 7_000;
  const ticksBeforeResume = agyTicks.length;
  fakeDoc.hidden = false;
  fakeDoc.emitVisibilityChange();
  assert.equal(activeIntervals.size, 1, "页面回前台 visibilitychange 必须自动恢复 1s 定时器");
  assert.ok(agyTicks.length > ticksBeforeResume, "回前台恢复时必须立即刷新耗时");

  // 切离会话工作区页停表，切回后恢复
  try {
    notifyAllPanesWorkspaceVisibility(false);
    scheduler.sync();
    assert.equal(activeIntervals.size, 0, "切离会话页时必须暂停目标计时器");
    notifyAllPanesWorkspaceVisibility(true);
    scheduler.sync();
    assert.equal(activeIntervals.size, 1, "切回会话页后必须恢复目标计时器");
  } finally {
    notifyAllPanesWorkspaceVisibility(true);
  }

  // 断连节点自动回收并解绑 visibilitychange
  agyConnected = false;
  scheduler.sync();
  assert.equal(activeIntervals.size, 0);
  assert.equal(scheduler.getBindingCount(), 0);
  assert.equal(visibilityListeners.size, 0, "全部绑定清空后必须移除 visibilitychange 监听防止泄漏");

  // 3) AGY 只读无 .goal-controls；空目标待核对回执保留 .goal-recovery-row；目标完成/取消事件行详情字段齐全
  const agyHtml = renderToStaticMarkup(
    React.createElement(GoalBannerCard, {
      paneId: "side-agy",
      backend: "antigravity",
      compact: true,
      online: true,
      goal: { source: "antigravity", status: "active", objective: "AGY 侧边目标", startedAtMs: nowMs - 5_000 },
      onCancel: () => {},
    }),
  );
  assert.doesNotMatch(agyHtml, /<button/, "AGY 只读目标不得渲染操作按钮");
  // LP-0122：SideSessionView 必须向 SideConversationPane 透传 activeGoal 与 threadCapabilities，支持侧边 AGY 只读目标卡渲染
  const sideViewSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionView.tsx"), "utf8");
  assert.match(sideViewSrc, /activeGoal=/, "LP-0122：SideSessionView 必须向 SideConversationPane 透传 activeGoal");
  assert.match(sideViewSrc, /threadCapabilities=/, "LP-0122：SideSessionView 必须向 SideConversationPane 透传 threadCapabilities");

  const emptyGoalRecoveryHtml = renderToStaticMarkup(
    React.createElement(GoalBannerCard, {
      paneId: "main-recovery",
      backend: "codex",
      online: true,
      goal: null,
      recovery: { text: "目标删除结果待核对", canCheckReceipt: true, canReload: true, canUnlock: true },
      onCheckReceipt: () => {},
      onReload: () => {},
      onManualUnlock: () => {},
    }),
  );
  assert.match(emptyGoalRecoveryHtml, /goal-recovery-row/, "空目标且存在待核对回执时必须保留 .goal-recovery-row");
  assert.match(emptyGoalRecoveryHtml, /查回执/);
  assert.match(emptyGoalRecoveryHtml, /重新读取/);
  assert.match(emptyGoalRecoveryHtml, /已人工确认/);

  const completedLineHtml = renderToStaticMarkup(
    React.createElement(TranscriptEventLine, {
      event: {
        id: "agy-goal-1",
        type: "goalCompleted",
        backend: "antigravity",
        outcome: "completed",
        objective: "修复光标定位问题",
        completedAtMs: Date.UTC(2026, 11, 9, 16, 15, 0),
        durationMs: 1_026_000,
        durationSource: "observed",
      },
      enableTooltip: true,
    }),
  );
  assert.match(completedLineHtml, /goal-event--completed/);
  assert.match(completedLineHtml, /目标已完成/);
  assert.match(completedLineHtml, /目标：修复光标定位问题/);
  assert.match(completedLineHtml, /累计耗时：/);
  assert.match(completedLineHtml, /完成时间：/);

  const cancelledLineHtml = renderToStaticMarkup(
    React.createElement(TranscriptEventLine, {
      event: { id: "agy-goal-2", type: "goalCompleted", outcome: "cancelled", reason: "用户手动取消" },
      enableTooltip: false,
    }),
  );
  assert.match(cancelledLineHtml, /goal-event--cancelled/);
  assert.match(cancelledLineHtml, /目标已取消/);
  assert.doesNotMatch(cancelledLineHtml, /aria-expanded=/, "enableTooltip=false 时不得渲染 aria-expanded");
});

// 搬运并补全旧用例：scripts/user-message-nav.test.mjs:888,1150,1284,1428,2242,2294
test("[LP-0111] 用户消息导览远端 ok:true 缺失目标禁误跳并报错、预览卡远端状态流转与 503 重试/产出芯片", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getGoalSsrServer();
  const navRailMod = await server.ssrLoadModule("/src/workspace/conversation/UserMessageNavRail.tsx");
  const { NavPreviewBubble } = await server.ssrLoadModule("/src/workspace/conversation/UserMessageNavPreview.tsx");

  const remoteEntry = {
    id: "remote-3",
    ordinal: 4,
    messageId: "remote-3",
    turnId: "remote-3",
    turnSeq: 3,
    userPreview: "远端轮次 3",
    replyPreview: "",
    loaded: false,
    artifacts: [],
    bookmarkKey: "remote-3",
  };
  const notices = [];

  // 1) 模拟接口返回 { ok: true } 但未携带目标定位信息或 DOM/目标校验缺失 -> 仍判失败、完全静默中止、绝不误跳相邻消息且不弹报错 Toast
  const bareOk = await navRailMod.runRemoteNavEntryJump({
    entry: remoteEntry,
    signal: new AbortController().signal,
    onJumpToRemoteTurn: async () => ({ ok: true }),
    onNotice: (msg, isError) => notices.push({ msg, isError }),
  });
  assert.equal(bareOk.ok, false, "接口仅返回 { ok: true } 无目标定位证据时必须判失败，绝不误跳");

  const domMissing = await navRailMod.runRemoteNavEntryJump({
    entry: remoteEntry,
    signal: new AbortController().signal,
    onJumpToRemoteTurn: async () => ({ ok: true, turnId: "remote-3", messageId: "u-3" }),
    verifyTarget: () => false,
    onNotice: (msg, isError) => notices.push({ msg, isError }),
  });
  assert.equal(domMissing.ok, false, "ok:true 但 DOM 缺失目标节点时必须判失败，绝不误跳相邻消息");

  // 2) 404 / not_found_or_unavailable 与 503 sessionStoreSyncing 均完全静默中止，不弹报错 Toast
  const notFound = await navRailMod.runRemoteNavEntryJump({
    entry: remoteEntry,
    signal: new AbortController().signal,
    onJumpToRemoteTurn: async () => ({ ok: false, reason: "not_found_or_unavailable" }),
    onNotice: (msg, isError) => notices.push({ msg, isError }),
  });
  assert.equal(notFound.ok, false);

  const syncingMsg = "会话记录正在同步中，请稍后重试";
  const syncing = await navRailMod.runRemoteNavEntryJump({
    entry: remoteEntry,
    signal: new AbortController().signal,
    onJumpToRemoteTurn: async () => ({ ok: false, code: 503, errorCode: "sessionStoreSyncing", message: syncingMsg }),
    onNotice: (msg, isError) => notices.push({ msg, isError }),
  });
  assert.equal(syncing.ok, false);
  assert.equal(notices.length, 0, "OPT-035：远端跳转失败/目标缺失必须完全静默中止，不得调用 onNotice 弹报错 Toast");

  // 3) 预览卡远端未加载(is-remote) → 加载中(is-loading) → 已加载(is-ready) 状态流转，打开期间必须同步最新 entries 而不是停留在陈旧快照
  assert.equal(typeof navRailMod.resolveLiveNavPreviewEntry, "function", "必须导出 resolveLiveNavPreviewEntry 以实时同步打开中的预览卡条目");
  const loadedEntries = [
    {
      ...remoteEntry,
      loaded: true,
      replyPreview: "已成功加载远端回复",
      artifacts: [
        { label: "a.js", kind: "file" },
        { label: "b.js", kind: "file" },
        { label: "c.js", kind: "file" },
        { label: "node --test", kind: "tool" },
      ],
    },
  ];
  const liveAfterLoad = navRailMod.resolveLiveNavPreviewEntry(loadedEntries, remoteEntry);
  assert.equal(liveAfterLoad.loaded, true, "远端补载完成后打开中的预览卡条目必须同步为 loaded=true");
  assert.equal(liveAfterLoad.replyPreview, "已成功加载远端回复");

  const renderPreview = (entry, opts = {}) =>
    renderToStaticMarkup(
      React.createElement(NavPreviewBubble, {
        entry,
        bookmarked: false,
        canBookmark: true,
        topOffsetPx: 40,
        loading: opts.loading === true,
        bookmarkBtnRef: { current: null },
        onToggleBookmark: () => {},
        onJump: () => {},
        onKeyDown: () => {},
        onMouseEnter: () => {},
        onMouseLeave: () => {},
      }),
    );

  const remoteHtml = renderPreview(remoteEntry);
  assert.match(remoteHtml, />跳转定位</, "未加载历史顶栏文案必须统一为「跳转定位」");
  assert.doesNotMatch(remoteHtml, /data-role="user-msg-nav-reply"|点击加载并定位/, "OPT-035：移除底部回复区与常驻引导");
  assert.doesNotMatch(remoteHtml, /data-role="user-msg-nav-artifacts"/, "无产出时必须隐藏产出芯片容器");

  const loadingHtml = renderPreview(remoteEntry, { loading: true });
  assert.match(loadingHtml, /data-role="user-msg-nav-loading"/);
  assert.match(loadingHtml, /正在加载该轮历史…/);

  const readyHtml = renderPreview(liveAfterLoad);
  assert.doesNotMatch(readyHtml, /data-role="user-msg-nav-reply"|已成功加载远端回复/, "OPT-035：已加载预览卡不展示底部 AI 回复");
  assert.match(readyHtml, /data-role="user-msg-nav-artifacts"/);
  assert.match(readyHtml, /\+2/, "4 项产出必须最多显示 2 枚芯片并折叠为 +2");

  // 4) 真实注入 readTurnIndex 失败分支：目录驱动静默降级收敛为空条目、不抛异常、不渲染错误重试卡
  const navModelMod = await server.ssrLoadModule("/src/workspace/conversation/userMessageNavRailModel.ts");
  const driverStates = [];
  let readAttempts = 0;
  const driver = navModelMod.createNavRailTurnIndexDriver({
    scheduleIdle: cb => {
      cb();
      return () => {};
    },
    readTurnIndex: async threadId => {
      readAttempts += 1;
      assert.equal(threadId, "thread-sync");
      throw new Error("503 turnIndex unavailable");
    },
    onStateChange: next => {
      driverStates.push(next);
    },
  });
  driver.sync({
    isDesktopMain: true,
    enabled: true,
    leftGutterPx: 64,
    ownerScope: "scope-nav-fail",
    threadId: "thread-sync",
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(readAttempts, 1, "必须真实触发 readTurnIndex 远端请求");
  const settledState = driverStates.at(-1);
  assert.equal(settledState?.loading, false, "readTurnIndex 失败后必须结束 loading 状态");
  assert.deepEqual(settledState?.entries, [], "readTurnIndex 失败后必须降级为空远端条目而非报错卡死");
  driver.dispose();

  const syncRailHtml = renderToStaticMarkup(
    React.createElement(navRailMod.UserMessageNavRail, {
      items: settledState.entries,
      leftGutterPx: 64,
      isDesktopMain: true,
      enabled: true,
      threadId: "thread-sync",
      onJumpToMessage: () => {},
    }),
  );
  assert.equal(syncRailHtml, "", "失败降级且无本地消息时导航轨应静默不渲染任何告警/重试节点");
});

// 补齐 LP-0794 两处薄透传：workspaceViewProjectors.ts::onLoadSubagents 与 ReaderTabContentDispatcher.tsx::case "subagents"
test("[LP-0794] onLoadSubagents 严格校验响应与无会话报错，ReaderTabContentDispatcher 透传连接/能力/可见状态", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getGoalSsrServer();
  const { createWorkspaceReaderLoaders } = await server.ssrLoadModule("/src/workspace/workspaceViewProjectors.ts");
  const { createReaderController } = await server.ssrLoadModule("/src/workspace/runtime/readerController.ts");
  const { createReaderStore } = await server.ssrLoadModule("/src/workspace/reader/readerStore.ts");
  const { ReaderTabContentDispatcher } = await server.ssrLoadModule("/src/workspace/reader/ReaderTabContentDispatcher.tsx");

  const store = createReaderStore({ storage: null });
  let mockResponse = { ok: true, threadId: "t-1", subagents: [] };
  const reader = createReaderController({
    readerStore: store,
    transport: {
      request: async () => mockResponse,
    },
  });
  const loaders = createWorkspaceReaderLoaders(reader);
  const dummyTab = { id: "tab-sub", kind: "subagents", title: "子智能体", scopeKey: "new:proj-1", loadState: "idle" };

  // 1) 无有效 threadId 必须抛出「当前会话无法读取子智能体」而非静默返回空列表
  await assert.rejects(
    () => loaders.onLoadSubagents({ scopeKey: "new:proj-1", tab: dummyTab, signal: new AbortController().signal }),
    /当前会话无法读取子智能体/,
    "无会话时 onLoadSubagents 必须抛出「当前会话无法读取子智能体」",
  );

  // 2) 畸形响应（ok!==true / threadId 不匹配）必须经 readSubagentsSnapshot 抛出「子智能体列表响应身份或内容无效」
  mockResponse = { ok: false, threadId: "t-1", subagents: [] };
  await assert.rejects(
    () => loaders.onLoadSubagents({ scopeKey: "thread:t-1", sourceThreadId: "t-1", tab: dummyTab, signal: new AbortController().signal }),
    /子智能体列表响应身份或内容无效/,
  );
  mockResponse = { ok: true, threadId: "other-thread", subagents: [] };
  await assert.rejects(
    () => loaders.onLoadSubagents({ scopeKey: "thread:t-1", sourceThreadId: "t-1", tab: dummyTab, signal: new AbortController().signal }),
    /子智能体列表响应身份或内容无效/,
  );

  // 3) 合法响应必须保留 subagentsStale / subagentsLoading / subagentsError 等完整字段
  mockResponse = {
    ok: true,
    threadId: "t-1",
    subagents: [{ id: "sa-1", name: "Worker" }],
    completedSubagents: [],
    completedSubagentCount: 0,
    subagentsComplete: false,
    subagentsLoading: true,
    subagentsStale: true,
    subagentsError: "同步滞后",
  };
  const loaded = await loaders.onLoadSubagents({ scopeKey: "thread:t-1", sourceThreadId: "t-1", tab: dummyTab, signal: new AbortController().signal });
  assert.equal(loaded.subagentsLoading, true);
  assert.equal(loaded.subagentsStale, true);
  assert.equal(loaded.subagentsError, "同步滞后");

  // 4) ReaderTabContentDispatcher 必须向 SubagentsListView 透传 connected / subagentsEnabled / subagentsCapabilityUnknown / visible / threadId
  const subTab = {
    id: "tab-sub-1",
    kind: "subagents",
    title: "子智能体",
    scopeKey: "thread:t-1",
    loadState: "ready",
    subagentsData: { threadId: "t-1", subagents: [], completedSubagents: [], completedSubagentCount: 0, loadedAtMs: 1_000 },
  };
  const renderDispatcher = (overrides = {}) =>
    renderToStaticMarkup(
      React.createElement(ReaderTabContentDispatcher, {
        store,
        scopeKey: "thread:t-1",
        tab: subTab,
        allowHtmlPreview: false,
        hasFilesLoader: false,
        hasChangesLoader: false,
        hasFileLoader: false,
        hasDiffLoader: false,
        hasSubagentsLoader: true,
        hasTaskRecordsLoader: false,
        hasTaskDetailLoader: false,
        onReloadTab: () => {},
        onOpenFile: () => {},
        onOpenHtmlPreview: () => {},
        onOpenDiff: () => {},
        onOpenSubagent: () => {},
        onOpenTask: () => {},
        onLauncherAction: () => {},
        onToggleDir: () => {},
        onItemContextMenu: () => {},
        onItemHoverPrefetch: () => {},
        onItemHoverCancel: () => {},
        ...overrides,
      }),
    );

  const offlineSubHtml = renderDispatcher({ connected: false });
  assert.match(offlineSubHtml, /连接已断开，子智能体状态待核对/, "connected=false 必须透传给 SubagentsListView");

  const unsupportedSubHtml = renderDispatcher({ connected: true, launcherCapabilities: { subagentsEnabled: false } });
  assert.match(unsupportedSubHtml, /当前会话不支持子智能体/, "launcherCapabilities.subagentsEnabled=false 必须透传给 SubagentsListView");

  const unknownCapSubHtml = renderDispatcher({ connected: true, launcherCapabilities: { subagentsCapabilityUnknown: true } });
  assert.match(unknownCapSubHtml, /会话读取失败，子智能体能力待核对/, "launcherCapabilities.subagentsCapabilityUnknown=true 必须透传给 SubagentsListView");
});

// 覆盖 LP-0840：ReadReportSuppressionOptions.autoFollow 与 GoalBannerCard/UserMessageNavRail 全部 7 条 C1b 接线
test("[LP-0840] shouldSuppressReadReport 遵守 autoFollow=false 抑制自动已读上报，ConversationPane 接入 autoFollow 与 Goal/Nav 回调", async () => {
  const server = await getGoalSsrServer();
  const coreModel = await server.ssrLoadModule("/src/workspace/conversation/conversationCoreModel.ts");
  const paneMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPane.tsx");

  assert.equal(
    coreModel.shouldSuppressReadReport({ windowMode: "live_tail", isReadOnly: false, pageHidden: false, manuallyMarkedUnread: false, autoFollow: false }),
    true,
    "滚离底部（autoFollow=false）时必须抑制自动已读上报",
  );
  assert.equal(
    coreModel.shouldSuppressReadReport({ windowMode: "live_tail", isReadOnly: false, pageHidden: false, manuallyMarkedUnread: false, autoFollow: true }),
    false,
    "吸底（autoFollow=true）且非只读/非隐藏/非手动未读时允许自动已读上报",
  );
  assert.equal(
    typeof paneMod.shouldSuppressPaneAutoRead,
    "function",
    "ConversationPane 必须导出 shouldSuppressPaneAutoRead 并将 autoFollow 传入 shouldSuppressReadReport",
  );
  assert.equal(paneMod.shouldSuppressPaneAutoRead({ windowMode: "live_tail", isReadOnly: false, autoFollow: false }), true);
  assert.equal(paneMod.shouldSuppressPaneAutoRead({ windowMode: "live_tail", isReadOnly: false, autoFollow: true }), false);

  // 核对 ConversationPane 真实透传 UserMessageNavRail / autoFollow 有效接线（UI-040 已移除核对回执 onCheckReceipt 与手工解除锁定 onManualUnlock）
  const paneSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"), "utf8");
  assert.doesNotMatch(paneSrc, /onCheckReceipt=/, "UI-040：ConversationPane 不得残留已移除的 onCheckReceipt");
  assert.doesNotMatch(paneSrc, /onManualUnlock=/, "UI-040：ConversationPane 不得残留已移除的 onManualUnlock");
  assert.match(paneSrc, /onJumpToRemoteTurn=\{props\.onJumpToRemoteTurn\}/, "ConversationPane 必须透传 UserMessageNavRailProps.onJumpToRemoteTurn");
  assert.match(paneSrc, /onScrollToVirtualTurn=\{handleScrollToVirtualTurn\}/, "ConversationPane 必须透传 UserMessageNavRailProps.onScrollToVirtualTurn");
  assert.match(paneSrc, /autoFollow/, "ConversationPane 必须透传 autoFollow 给已读抑制判定");
});
