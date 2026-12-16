// 目标完成事件与 AGY 计时协议纯逻辑单元测试（原样恢复自 6072e9be6，仅调整 TS 模块路径与加载器）。
// 注：原基线中依赖已删除旧 Vanilla DOM 视图与旧 CSS（item-presentation.js / user-content.js / goal/status.js / history-view.js / ui/tooltip.js / 旧 style.css）的视图用例已记录于 temp/protocol-migration-report.md。

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import "./harness-test-safety.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { ensureWorkspaceTsHooks, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";
import { hasThreadUnfinishedGoal } from "../assets/harness/core/action-guards.js";

ensureWorkspaceTsHooks();

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const PROTOCOL_ROOT = path.join(REPO_ROOT, "apps/elves-workspace/src/protocol");

let protocolTsHookReady = false;
function ensureProtocolTsHook() {
  if (protocolTsHookReady) return;
  protocolTsHookReady = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (specifier.startsWith("file:")) {
          const u = new URL(specifier);
          const cleanPath = fileURLToPath(u);
          if (!cleanPath.endsWith(".ts") && !cleanPath.endsWith(".js") && existsSync(cleanPath + ".ts")) {
            const nextUrl = pathToFileURL(cleanPath + ".ts");
            nextUrl.search = u.search;
            nextUrl.hash = u.hash;
            return nextResolve(nextUrl.href, context);
          }
        }
        throw err;
      }
    },
  });
}

function addDualMock(mocks, relNoExt, value) {
  mocks[relNoExt] = value;
  mocks[relNoExt + ".ts"] = value;
}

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

test("finalMessageIndex 跳过 goalCompleted 与纯哨兵消息", () => {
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
