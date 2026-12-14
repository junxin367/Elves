import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import "./harness-test-safety.mjs";
import { fileURLToPath } from "node:url";
import { loadHarnessCss } from "./harness-css-helper.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag || "div").toUpperCase();
    this.children = [];
    this.attributes = new Map();
    this.dataset = {};
    this.style = {};
    this._className = "";
    this.textContent = "";
    this.innerHTML = "";
    this.parentElement = null;
    this.isConnected = true;
    this.classList = {
      add: (...names) => {
        const set = new Set(this._className.split(/\s+/).filter(Boolean));
        for (const n of names) if (n) set.add(n);
        this._className = [...set].join(" ");
      },
      contains: name => this._className.split(/\s+/).includes(name),
      toggle: (name, force) => {
        const set = new Set(this._className.split(/\s+/).filter(Boolean));
        const has = set.has(name);
        const on = force === undefined ? !has : Boolean(force);
        if (on) set.add(name);
        else set.delete(name);
        this._className = [...set].join(" ");
        return on;
      },
    };
  }
  get className() {
    return this._className;
  }
  set className(value) {
    this._className = String(value || "");
  }
  get firstElementChild() {
    return this.children.find(child => child && typeof child === "object") || null;
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === "class") this._className = String(value);
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  hasAttribute(name) {
    return this.attributes.has(name);
  }
  removeAttribute(name) {
    this.attributes.delete(name);
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n && typeof n === "object") n.parentElement = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }
  querySelector(selector) {
    const cls = selector.startsWith(".") ? selector.slice(1) : null;
    const tag = !cls ? selector.toUpperCase() : null;
    for (const child of this.children) {
      if (!child || typeof child !== "object") continue;
      if (cls && child.classList?.contains?.(cls)) return child;
      if (tag && child.tagName === tag) return child;
      const found = child.querySelector?.(selector);
      if (found) return found;
    }
    return null;
  }
  closest(selector) {
    const selectors = selector
      .split(",")
      .map(s => s.trim())
      .filter(Boolean);
    let cur = this;
    while (cur) {
      for (const s of selectors) {
        if (s.startsWith(".") && cur.classList?.contains?.(s.slice(1))) return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }
  addEventListener() {}
}

globalThis.document = {
  documentElement: new FakeElement("html"),
  body: new FakeElement("body"),
  head: new FakeElement("head"),
  createElement: tag => new FakeElement(tag),
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {},
};
globalThis.window = {
  innerWidth: 1280,
  innerHeight: 800,
  location: { origin: "http://127.0.0.1:45223", href: "http://127.0.0.1:45223/", pathname: "/", search: "", hash: "" },
  addEventListener() {},
  dispatchEvent() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
};
globalThis.location = globalThis.window.location;
globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };

const { stripGoalSentinelForDisplay, stabilizeStreamingMarkdown } = await import("../assets/harness/markdown.js");
const { finalMessageIndex } = await import("../assets/harness/features/messages/activity-state.js");
const { renderTranscriptEvent, renderTranscriptEventLine } = await import("../assets/harness/features/messages/item-presentation.js");
const { messageCopyText } = await import("../assets/harness/features/messages/user-content.js");
const { mergeItemProjection, storedTranscriptEventTypes, transcriptEventTypes } = await import("../assets/harness/features/conversation/transcript-events.js");
const { isFingerprintItemCompleted } = await import("../assets/harness/features/conversation/live-store.js");
const { hasThreadUnfinishedGoal } = await import("../assets/harness/core/action-guards.js");
const {
  clearAllGoalEditState,
  formatGoalDuration,
  goalDurationSeconds,
  goalSupportsLiveTimer,
  setGoalEditPendingFor,
  setGoalEditPollTimerFor,
  stopGoalLiveTimer,
  stopGoalLiveTimerFor,
  syncGoalLiveTimer,
} = await import("../assets/harness/features/goal/state.js");
const { createGoalStatusController } = await import("../assets/harness/features/goal/status.js");
const { registerActions } = await import("../assets/harness/core/actions.js");
const { notifyAllPanesWorkspaceVisibility } = await import("../assets/harness/core/pane-registry.js");
const { setConnected, setPageLeaving, setSession, setTransportConnected } = await import("../assets/harness/core/state.js");
const { flushPendingStreamItemsFor, flushStreamingTickFor, scheduleStreamItemUpdateFor } = await import(
  "../assets/harness/features/conversation/history-view.js"
);
const { createWindowedTranscriptController } = await import("../assets/harness/features/conversation/windowed-transcript.js");
const { clearStreamPacer, syncStreamText } = await import("../assets/harness/features/conversation/stream-pacer.js");
const { installComposerTooltips, setComposerTooltips } = await import("../assets/harness/ui/tooltip.js");

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

test("finalMessageIndex 跳过 goalCompleted 与纯哨兵消息，且 messageCopyText 剥离哨兵", () => {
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
  assert.equal(messageCopyText({ type: "agentMessage", text: "修复完成。\n\n<!-- GOAL_COMPLETE -->" }), "修复完成。");
});

test("renderTranscriptEvent 与 renderTranscriptEventLine 统一封装目标完成/取消与压缩事件行及详情气泡", () => {
  const tips = installComposerTooltips();
  setComposerTooltips(tips);
  try {
    assert.ok(transcriptEventTypes.has("goalCompleted"));
    const completed = renderTranscriptEvent({
      id: "agy-goal-1",
      type: "goalCompleted",
      backend: "antigravity",
      outcome: "completed",
      objective: "修复光标定位问题",
      completedAtMs: Date.UTC(2026, 11, 9, 16, 15, 0),
      durationMs: 1026000,
      durationSource: "observed",
    });
    assert.ok(completed.classList.contains("transcript-event"));
    assert.ok(completed.classList.contains("goal-event"));
    assert.ok(completed.classList.contains("goal-event--completed"));
    assert.equal(completed.querySelector(".transcript-event-label")?.textContent, "目标已完成");
    const infoBtn = completed.querySelector(".transcript-event-info");
    assert.ok(infoBtn);
    assert.match(infoBtn.getAttribute("title") || "", /目标：修复光标定位问题/);
    assert.match(infoBtn.getAttribute("title") || "", /累计耗时：/);
    assert.match(infoBtn.getAttribute("title") || "", /完成时间：/);

    // 同一 ID 原位复用节点与按钮引用
    const reused = renderTranscriptEvent(
      {
        id: "agy-goal-1",
        type: "goalCompleted",
        backend: "antigravity",
        outcome: "completed",
        objective: "修复光标定位问题",
        completedAtMs: Date.UTC(2026, 11, 9, 16, 15, 0),
        durationMs: 1026000,
        durationSource: "observed",
      },
      completed,
    );
    assert.equal(reused, completed);
    assert.equal(reused.querySelector(".transcript-event-info"), infoBtn);

    // 取消态
    const cancelled = renderTranscriptEvent({
      id: "agy-goal-2",
      type: "goalCompleted",
      backend: "antigravity",
      outcome: "cancelled",
    });
    assert.ok(cancelled.classList.contains("goal-event--cancelled"));
    assert.equal(cancelled.querySelector(".transcript-event-label")?.textContent, "目标已取消");

    // 通用封装函数可直接调用渲染任意事件行
    const custom = renderTranscriptEventLine({
      id: "custom-ev",
      variantClass: "model-change",
      iconName: "model",
      label: "测试事件",
      description: "测试详情",
      reuseKey: "custom:1",
    });
    assert.ok(custom.classList.contains("transcript-event"));
    assert.equal(custom.querySelector(".transcript-event-label")?.textContent, "测试事件");
  } finally {
    tips.close();
  }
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

test("style.css 全局为全部 .transcript-event 应用双侧渐变淡出横线并定义目标完成语义色与旧版兜底", async () => {
  const css = loadHarnessCss();
  assert.ok(
    css.hasDeclaration(".transcript-event::before", "background", /^linear-gradient\(90deg,\s*transparent,/),
    ".transcript-event::before 须应用由透明起笔的渐变横线",
  );
  assert.ok(
    css.hasDeclaration(".transcript-event::after", "background", /^linear-gradient\(90deg,\s*var\(--transcript-event-line-end/),
    ".transcript-event::after 须应用由 --transcript-event-line-end 起笔的渐变横线",
  );
  assert.ok(
    css.hasDeclaration(".transcript-event.goal-event.goal-event--completed", "--transcript-event-line-end", { supports: null }),
    ".transcript-event.goal-event.goal-event--completed 须提供无 color-mix 时的旧版兜底变量",
  );
  assert.ok(
    css.hasDeclaration(".transcript-event.goal-event.goal-event--completed", "--transcript-event-line-end", undefined, {
      supports: "color: color-mix(in srgb, red, blue)",
    }),
    "@supports (color: color-mix(in srgb, red, blue)) 内须覆盖 --transcript-event-line-end 语义色",
  );
  assert.equal(css.getDeclarationValue(".composer-tooltip.transcript-event-tooltip[data-pinned=true]", "pointer-events"), "auto");
  assert.equal(storedTranscriptEventTypes.has("goalCompleted"), true);
  assert.equal(storedTranscriptEventTypes.has("claudeTaskNotification"), false);
  assert.equal(isFingerprintItemCompleted({ id: "codex-goal-1", type: "goalCompleted", backend: "codex" }, false), true);
  // 真实执行 live-store.js：确认其复用 history-state.js 导出的 storedTranscriptEventTypes 过滤转录事件（保留 goalCompleted、过滤 claudeTaskNotification）
  await withHarnessMocks({}, async loader => {
    const liveStoreMod = await loader.importModule("features/conversation/live-store.js");
    const store = liveStoreMod.putLiveThreadStore("scope-a", "thread-goal", {
      turns: [{ id: "t1", status: "completed", items: [] }],
      transcriptEvents: [
        { turnId: "t1", item: { id: "ev-goal", type: "goalCompleted", outcome: "completed" } },
        { turnId: "t1", item: { id: "ev-task", type: "claudeTaskNotification", text: "ignored" } },
      ],
    });
    assert.equal(store.transcriptEvents.has("t1:ev-goal"), true, "live-store 应保留 storedTranscriptEventTypes 内的 goalCompleted");
    assert.equal(store.transcriptEvents.has("t1:ev-task"), false, "live-store 应过滤不在 storedTranscriptEventTypes 内的事件");
  });
  await withHarnessMocks(
    {
      "features/conversation/history-state.js": {
        completedItem: () => true,
        storedTranscriptEventTypes: new Set(["customStoredEvent"]),
      },
    },
    async loader => {
      const liveStoreMod = await loader.importModule("features/conversation/live-store.js");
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
  );
});

test("createGoalStatusController 与多面板统一动态计时调度器：共享单一定时器、按 backendConnected 独立在线态且互不误杀", async () => {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const activeIntervals = new Map();
  let nextTimerId = 100;
  globalThis.setInterval = (fn, ms) => {
    const id = nextTimerId++;
    activeIntervals.set(id, { fn, ms });
    return id;
  };
  globalThis.clearInterval = id => {
    activeIntervals.delete(id);
  };
  const now = Date.now();
  const agyRoot = new FakeElement("div");
  const codexRoot = new FakeElement("div");
  let agyVisible = true;
  let codexVisible = true;
  const agyThread = {
    id: "antigravity-side-1",
    backend: "antigravity",
    ephemeral: false,
    goal: {
      source: "antigravity",
      status: "active",
      objective: "AGY 侧边目标",
      createdAt: Math.floor((now - 5_000) / 1000),
      updatedAt: Math.floor((now - 5_000) / 1000),
      startedAtMs: now - 5_000,
      timeUsedSeconds: 0,
    },
  };
  const codexThread = {
    id: "codex-side-1",
    backend: "codex",
    ephemeral: false,
    goal: {
      source: "codex",
      status: "active",
      objective: "Codex 侧边目标",
      createdAt: Math.floor((now - 10_000) / 1000),
      updatedAt: Math.floor((now - 10_000) / 1000),
      timeUsedSeconds: 10,
    },
  };

  setSession({
    device: { id: "dev-1" },
    serviceConnected: true,
    capabilities: { antigravitySessions: true, claudeSessions: true },
  });
  setConnected(true);
  setTransportConnected(true);
  setPageLeaving(false);
  globalThis.document.hidden = false;

  const agyCtrl = createGoalStatusController({
    root: agyRoot,
    pane: {
      get visible() {
        return agyVisible;
      },
      capabilities: { fullGoalControls: false },
    },
    capabilities: { fullGoalControls: false },
    getThreadId: () => agyThread.id,
    activeThread: () => agyThread,
    activeBackend: () => "antigravity",
  });
  const codexCtrl = createGoalStatusController({
    root: codexRoot,
    pane: {
      get visible() {
        return codexVisible;
      },
      capabilities: { fullGoalControls: false },
    },
    capabilities: { fullGoalControls: false },
    getThreadId: () => codexThread.id,
    activeThread: () => codexThread,
    activeBackend: () => "codex",
  });

  try {
    const agyCard = agyCtrl.render();
    const codexCard = codexCtrl.render();
    assert.ok(agyCard);
    assert.ok(codexCard);
    // 两个活跃面板只共享 1 个全局 1s interval
    assert.equal(activeIntervals.size, 1);
    assert.equal(agyRoot.querySelector("button"), null, "AGY 只读目标不渲染停止按钮");
    const stopBtn = codexRoot.querySelector("button");
    assert.ok(stopBtn, "Codex 目标渲染停止按钮");
    assert.equal(stopBtn.disabled, false);

    // 签名命中时原地复用卡片节点，不重建 DOM
    assert.equal(agyCtrl.render(), agyCard);

    // 仅 Codex 后端离线、AGY 仍在线时：Codex 停止按钮禁用，AGY 计时不受影响继续运行
    setSession({
      device: { id: "dev-1" },
      serviceConnected: false,
      capabilities: { antigravitySessions: true, claudeSessions: true },
    });
    codexCtrl.render();
    assert.equal(codexRoot.querySelector("button")?.disabled, true);
    assert.equal(activeIntervals.size, 1, "AGY 后端仍在线，单一定时器须保持运行");

    // 单个面板注销（含空 root）均不得误杀另一个活跃面板
    stopGoalLiveTimerFor(null);
    assert.equal(activeIntervals.size, 1, "stopGoalLiveTimerFor(null) 不得误杀正在运行的侧边计时器");
    codexCtrl.stopTimer();
    assert.equal(activeIntervals.size, 1, "注销 codex 面板不得误杀仍在运行的 agy 面板计时器");

    // 页面切后台停表，回前台一键恢复
    globalThis.document.hidden = true;
    stopGoalLiveTimer();
    assert.equal(activeIntervals.size, 0);
    globalThis.document.hidden = false;
    syncGoalLiveTimer();
    assert.equal(activeIntervals.size, 1);

    // 真实驱动 interval 回调并验证耗时文本刷新
    const initialDuration = agyRoot.querySelector(".goal-duration")?.textContent;
    agyThread.goal.startedAtMs = Date.now() - 12_000;
    const [onlyTimer] = activeIntervals.values();
    onlyTimer.fn();
    assert.notEqual(agyRoot.querySelector(".goal-duration")?.textContent, initialDuration);

    // 切离会话工作区页时立即停表，切回后恢复
    notifyAllPanesWorkspaceVisibility(false);
    syncGoalLiveTimer();
    assert.equal(activeIntervals.size, 0, "切离会话页时须暂停 1s 目标计时器");
    notifyAllPanesWorkspaceVisibility(true);
    syncGoalLiveTimer();
    assert.equal(activeIntervals.size, 1, "切回会话页后须自动恢复计时器");

    // 断连节点在下一轮同步时自动回收
    agyRoot.isConnected = false;
    codexCtrl.stopTimer();
    syncGoalLiveTimer();
    assert.equal(activeIntervals.size, 0, "断连节点须自动从注册表清理并停表");
    agyRoot.isConnected = true;

    // 侧边目标已消失但存在待确认回执时须保留 .goal-recovery-row 核对/解锁入口，不得隐藏锁死
    const recoveryRoot = new FakeElement("div");
    const recoveryThread = { id: "codex-side-rec", backend: "codex", ephemeral: false, goal: null };
    setGoalEditPendingFor(recoveryThread.id, {
      id: "rec-1",
      deviceId: "dev-1",
      time: Date.now() - 10_000,
      state: "unknown",
      payload: {
        threadId: recoveryThread.id,
        operation: "delete",
        objective: "旧目标",
        expectedCreatedAt: 1,
        expectedObjective: "旧目标",
        expectedStatus: "active",
      },
    });
    const recoveryCtrl = createGoalStatusController({
      root: recoveryRoot,
      pane: { visible: true, capabilities: { fullGoalControls: false } },
      capabilities: { fullGoalControls: false },
      getThreadId: () => recoveryThread.id,
      activeThread: () => recoveryThread,
      activeBackend: () => "codex",
    });
    const recoveryNode = recoveryCtrl.render();
    assert.equal(recoveryRoot.hidden, false);
    assert.ok(recoveryNode?.classList?.contains("goal-recovery-row"), "侧边目标为空且有待核对回执时须渲染恢复行");
    recoveryCtrl.dispose();
    clearAllGoalEditState();

    // pending 回执已有活跃 2s 轮询定时器时，重复 render 不得 0ms 绕过退避发起重复 /api/receipts 请求
    const realFetch = globalThis.fetch;
    let receiptFetchCount = 0;
    globalThis.fetch = async () => {
      receiptFetchCount++;
      return { ok: true, status: 200, headers: { get: () => "application/json" }, json: async () => ({ state: "pending" }) };
    };
    try {
      const pendingRoot = new FakeElement("div");
      const pendingThread = {
        id: "codex-side-poll",
        backend: "codex",
        ephemeral: false,
        goal: { source: "codex", status: "active", objective: "轮询防重", createdAt: 1, updatedAt: 1, timeUsedSeconds: 1 },
      };
      setGoalEditPendingFor(pendingThread.id, {
        id: "rec-poll",
        deviceId: "dev-1",
        time: Date.now() - 10_000,
        state: "pending",
        payload: {
          threadId: pendingThread.id,
          operation: "delete",
          objective: "轮询防重",
          expectedCreatedAt: 1,
          expectedObjective: "轮询防重",
          expectedStatus: "active",
        },
      });
      setGoalEditPollTimerFor(
        pendingThread.id,
        setTimeout(() => {}, 60_000),
      );
      const pollCtrl = createGoalStatusController({
        root: pendingRoot,
        pane: { visible: true, capabilities: { fullGoalControls: false } },
        capabilities: { fullGoalControls: false },
        getThreadId: () => pendingThread.id,
        activeThread: () => pendingThread,
        activeBackend: () => "codex",
      });
      pollCtrl.render();
      pollCtrl.render();
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(receiptFetchCount, 0, "已有活跃 2s 轮询定时器时不得 0ms 绕过退避重发查回执");

      // 旧设备授权的 pending 回执绝不能触发自动续查微任务死循环或发请求
      setGoalEditPendingFor(pendingThread.id, {
        id: "rec-old-device",
        deviceId: "old-device-id",
        time: Date.now() - 10_000,
        state: "pending",
        payload: {
          threadId: pendingThread.id,
          operation: "delete",
          objective: "轮询防重",
          expectedCreatedAt: 1,
          expectedObjective: "轮询防重",
          expectedStatus: "active",
        },
      });
      pollCtrl.render();
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(receiptFetchCount, 0, "旧设备授权的 pending 回执不得触发自动查回执或微任务死循环");
      pollCtrl.dispose();
      clearAllGoalEditState();
    } finally {
      globalThis.fetch = realFetch;
    }

    // 全部面板隐藏或销毁后自动停表
    agyVisible = false;
    codexVisible = false;
    syncGoalLiveTimer();
    assert.equal(activeIntervals.size, 0);
  } finally {
    notifyAllPanesWorkspaceVisibility(true);
    clearAllGoalEditState();
    agyCtrl.dispose();
    codexCtrl.dispose();
    stopGoalLiveTimer();
    setSession(null);
    setConnected(false);
    setTransportConnected(null);
    setPageLeaving(false);
    globalThis.document.hidden = false;
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
});

test("history-view.js 收敛流式快速路径：scheduleStreamItemUpdateFor 与 flushStreamingTickFor 共享内核并一致处理哨兵与前缀", () => {
  clearStreamPacer();
  const prefix = "pane:side-1:";
  const seeded = syncStreamText(`${prefix}turn-1:msg-1`, "你好", { running: true });
  assert.equal(seeded.streaming, true);

  let scheduleCount = 0;
  let fullRenderCount = 0;
  let renderItemCalls = [];
  let recordedScrollTop = null;
  let scrollControlCalls = 0;

  registerActions({
    renderItem(item, existingNode, inActivity, running, key, itemCtx) {
      renderItemCalls.push({ item, key, itemCtx });
      return existingNode;
    },
  });

  const root = new FakeElement("div");
  root.clientHeight = 400;
  root.scrollHeight = 900;
  root.scrollTop = 100;
  const msgNode = new FakeElement("article");
  const foldDetails = new FakeElement("details");
  foldDetails.open = false;

  const renderedItems = new Map([
    [
      "turn-1:msg-1",
      {
        item: { id: "msg-1", type: "agentMessage", text: "你好" },
        node: msgNode,
        inActivity: false,
        running: true,
        streamDisplayedLength: 0,
        streamActive: true,
      },
    ],
    [
      "turn-1:reason-1",
      {
        item: { id: "reason-1", type: "reasoning", content: ["初始"] },
        node: foldDetails,
        inActivity: true,
        running: true,
      },
    ],
  ]);

  const pane = {
    mode: "side",
    threadId: "antigravity-side-1",
    visible: true,
    disposed: false,
    root,
    windowController: createWindowedTranscriptController(),
    streamKeyPrefix: prefix,
    followMessages: true,
    renderedItems,
    hasPendingRenderFrame: () => false,
    isComposerCollapsed: () => false,
    scheduleMessages() {
      scheduleCount++;
    },
    renderMessages() {
      fullRenderCount++;
    },
    setHistoryScrollTop(top) {
      recordedScrollTop = top;
    },
    updateScrollControl() {
      scrollControlCalls++;
    },
  };

  try {
    // 1) 正常流式正文走 feedStreamText，不触发全量重绘
    const nextMsg = { id: "msg-1", type: "agentMessage", text: "你好，这是流式更新" };
    scheduleStreamItemUpdateFor(pane, "turn-1", nextMsg);
    assert.equal(scheduleCount, 0);
    assert.strictEqual(renderedItems.get("turn-1:msg-1").item, nextMsg);

    // 2) 纯目标完成哨兵文本回退全量渲染且不覆写 cached.item
    const sentinelMsg = { id: "msg-1", type: "agentMessage", text: "<!-- GOAL_COMPLETE -->" };
    scheduleStreamItemUpdateFor(pane, "turn-1", sentinelMsg);
    assert.equal(scheduleCount, 1);
    assert.strictEqual(renderedItems.get("turn-1:msg-1").item, nextMsg);

    // 3) 折叠态 details 仅更新引用与 _toolOutputItem，不重绘
    const nextReason = { id: "reason-1", type: "reasoning", content: ["初始", "更多"] };
    scheduleStreamItemUpdateFor(pane, "turn-1", nextReason);
    assert.equal(scheduleCount, 1);
    assert.strictEqual(foldDetails._toolOutputItem, nextReason);

    // 4) flushStreamingTickFor 严格过滤异前缀/无前缀脏键、对齐 paneRef/backend/thread 并原地更新滚动位
    const realPane = { id: "real-side-pane" };
    pane.paneRef = realPane;
    pane.backend = "antigravity";
    pane.thread = { id: "antigravity-side-1" };
    // 仅传入他面板或无前缀脏键时必须完全忽略，既不触发全量重绘也不滚动
    flushStreamingTickFor(pane, ["turn-1:msg-1", "pane:other-1:turn-1:msg-1"]);
    assert.equal(fullRenderCount, 0);
    assert.equal(renderItemCalls.length, 0);
    assert.equal(scrollControlCalls, 0);

    flushStreamingTickFor(pane, ["pane:other-1:turn-1:msg-1", `${prefix}turn-1:msg-1`]);
    assert.equal(fullRenderCount, 0);
    assert.equal(renderItemCalls.length, 1);
    assert.equal(renderItemCalls[0].key, "turn-1:msg-1");
    assert.equal(renderItemCalls[0].itemCtx?.streamKeyPrefix, prefix);
    assert.strictEqual(renderItemCalls[0].itemCtx?.pane, realPane);
    assert.equal(renderItemCalls[0].itemCtx?.backend, "antigravity");
    assert.equal(root.scrollTop, 900);
    assert.equal(recordedScrollTop, 900);
    assert.equal(scrollControlCalls, 1);

    // 5) flushPendingStreamItemsFor 复用共享内核并同步 streamDisplayedLength / streamActive
    flushPendingStreamItemsFor(pane, [["turn-1:msg-1", nextMsg]]);
    assert.equal(renderItemCalls.length, 2);
    assert.strictEqual(renderItemCalls[1].itemCtx?.pane, realPane);
    assert.equal(renderedItems.get("turn-1:msg-1").streamActive, true);
  } finally {
    clearStreamPacer();
  }
});

test("renderTranscriptEventLine 复用切换 pinnableTooltip 时同步 aria-expanded 并关闭残留气泡", () => {
  let closedCount = 0;
  const updatedTexts = [];
  let openTarget = null;
  setComposerTooltips({
    update: (trigger, text) => updatedTexts.push({ trigger, text }),
    isOpen: trigger => openTarget === trigger,
    close: () => {
      // 模拟真实 tooltip.js close() 对 pinned 触发器回写 aria-expanded="false" 的行为，验证调用顺序正确。
      if (openTarget) openTarget.setAttribute("aria-expanded", "false");
      openTarget = null;
      closedCount++;
    },
    toggleEventTooltip: () => {},
  });
  try {
    const row = renderTranscriptEventLine({
      id: "ev-1",
      variantClass: "goal-event",
      iconName: "goalComplete",
      label: "目标已完成",
      description: "详情 A",
      enableTooltip: true,
      reuseKey: "ev:1",
    });
    const info = row.querySelector(".transcript-event-info");
    assert.equal(info.getAttribute("aria-expanded"), "false");
    openTarget = info;

    // 原地切换为非固定事件（enableTooltip: false）时须清理 aria-expanded、关闭已开气泡并同步最新悬停文案
    renderTranscriptEventLine(
      {
        id: "ev-1",
        variantClass: "model-change",
        iconName: "model",
        label: "模型已更改",
        description: "详情 B",
        enableTooltip: false,
        reuseKey: "ev:1",
      },
      row,
    );
    assert.equal(info.getAttribute("aria-expanded"), null);
    assert.equal(closedCount, 1);
    assert.equal(updatedTexts.at(-1)?.text, "详情 B");
  } finally {
    setComposerTooltips(null);
  }
});
