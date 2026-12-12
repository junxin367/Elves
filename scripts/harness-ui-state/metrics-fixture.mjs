import assert from "node:assert/strict";
import { moduleLoader } from "./modules.mjs";
import { deferred } from "./fixtures.mjs";
import { createHarnessModuleLoader } from "../harness-esm-loader.mjs";

const openModules = moduleLoader(createHarnessModuleLoader);

const RealDate = Date;
const noop = () => {};

// 底栏按窗口名称核对数值，避免布局调整后把 7d 的比例误当成 5h。
export function usageBarPercent(trigger, windowName) {
  const row = Array.from(trigger.children).find(
    node =>
      node.className.split(/\s+/).includes("claude-usage-window") &&
      Array.from(node.children).some(child => child.textContent === windowName),
  );
  assert.ok(row, `额度底栏缺少 ${windowName} 窗口`);
  const percent = Array.from(row.children).find(node => node.className.split(/\s+/).includes("claude-usage-percent"));
  assert.ok(percent, `${windowName} 窗口缺少比例`);
  return percent.textContent;
}

// 三个分片共用真实统计模块及可控的时钟、动画和请求；清理栈和异步刷新方式仍由分片决定。
export async function createMetricsFixture(
  registerCleanup,
  flushMicrotasks,
  { animate = false, reducedMotion = false } = {},
) {
  const requests = [];
  const timers = new Map();
  const properties = new Map();
  const remembered = [];
  const animations = [];
  let now = 100000;
  let timerSeq = 0;

  const element = (tag, className = "", text = "") => {
    let ownText = String(text ?? "");
    const classes = new Set(
      String(className || "")
        .split(/\s+/)
        .filter(Boolean),
    );
    const item = {
      tag,
      tagName: String(tag).toUpperCase(),
      className,
      dataset: {},
      children: [],
      attributes: {},
      parentNode: null,
      hidden: false,
      style: { setProperty: (name, value) => properties.set(name, value) },
      classList: {
        add: (...names) => names.forEach(name => classes.add(name)),
        remove: (...names) => names.forEach(name => classes.delete(name)),
        contains: name => classes.has(name),
      },
      setAttribute(name, value) {
        this.attributes[name] = String(value);
      },
      getAttribute(name) {
        return this.attributes[name] ?? null;
      },
      removeAttribute(name) {
        delete this.attributes[name];
      },
      append(...children) {
        for (const child of children) {
          if (child == null) continue;
          const next = typeof child === "string" ? { tag: "#text", textContent: child, children: [] } : child;
          next.parentNode = this;
          this.children.push(next);
        }
      },
      replaceChildren(...children) {
        this.children = [];
        ownText = "";
        this.append(...children);
      },
      remove() {
        if (!this.parentNode) return;
        this.parentNode.children = this.parentNode.children.filter(child => child !== this);
        this.parentNode = null;
      },
      get textContent() {
        return ownText + this.children.map(child => child.textContent).join("");
      },
      set textContent(value) {
        ownText = String(value ?? "");
        this.children = [];
      },
    };
    if (animate) {
      item.animate = (frames, options) => {
        let done;
        let fail;
        const finished = new Promise((resolve, reject) => {
          done = resolve;
          fail = reject;
        });
        const animation = {
          target: item,
          frames,
          options,
          finished,
          cancelled: false,
          finish() {
            done();
          },
          cancel() {
            this.cancelled = true;
            fail(new Error("动画取消"));
          },
        };
        animations.push(animation);
        return animation;
      };
    }
    return item;
  };

  const node = Object.assign(element("span", "composer-metrics"), {
    id: "session-metrics",
    hidden: true,
    isConnected: true,
    clientWidth: 260,
    scrollWidth: 160,
    closest: () => null,
  });
  const quota = { hidden: false, getBoundingClientRect: () => ({ width: 118 }) };
  let lastTooltip = "";
  let cachedDisplay = null;

  const state = {
    selectedId: "thread-a",
    creating: false,
    selectionVersion: 1,
    messageVersion: 1,
    tokenUsageVersion: 0,
    thread: { id: "thread-a", viewKind: "main" },
    turns: new Map([["turn-current", { id: "turn-current", status: "completed" }]]),
    backend: "codex",
    instance: "codex:local",
    active: true,
    connected: true,
    pageLeaving: false,
    session: { device: { id: "device-a", createdAtMs: 1 }, capabilities: { sessionMetrics: true } },
    document: { hidden: false },
    composerTooltips: {
      update: (_target, title) => {
        lastTooltip = title || "";
      },
      clearContent: () => {
        lastTooltip = "";
      },
      reposition: noop,
      setHooks: noop,
      isOpen: () => false,
    },
  };
  const composerTooltipsProxy = {
    update: (...args) => state.composerTooltips?.update?.(...args),
    clearContent: (...args) => state.composerTooltips?.clearContent?.(...args),
    reposition: (...args) => state.composerTooltips?.reposition?.(...args),
    setHooks: (...args) => state.composerTooltips?.setHooks?.(...args),
    isOpen: (...args) => state.composerTooltips?.isOpen?.(...args) ?? false,
  };

  const FakeDate = class extends RealDate {
    static now() {
      return now;
    }
  };

  const loader = openModules(
    [
      "popup",
      "scrollFollow",
      "coreActions",
      "actionGuards",
      "compaction",
      "pendingState",
      "receiptContext",
      "taskPlanScroll",
      "messageEdit",
      "queueState",
      "deletionState",
      "composerRules",
      "promptEditor",
    ],
    {
      dom: {
        $: selector => (selector === "#session-metrics" ? node : selector === "#claude-usage-button" ? quota : null),
        element,
      },
      tooltip: { composerTooltips: composerTooltipsProxy },
      paneRegistry: {
        getMainPaneRef: ref => (ref === "metricsNode" ? node : ref === "claudeUsageBtn" ? quota : null),
        readMainSessionState: () => ({
          selectedId: state.selectedId,
          creating: state.creating,
          selectionVersion: state.selectionVersion,
          messageVersion: state.messageVersion,
          tokenUsageVersion: state.tokenUsageVersion,
          thread: state.thread,
          turns: state.turns,
        }),
      },
      api: {
        api: (path, payload, _rid, signal, options) => {
          const d = deferred();
          const req = { ...d, path, payload, signal, options };
          requests.push(req);
          return d.promise;
        },
      },
      capabilities: {
        activeBackend: () => state.backend,
        conversationBackend: () => state.backend,
        isActiveThread: () => state.active,
        privateInputScope: s => JSON.stringify(s?.device || null),
      },
      instances: { activeInstanceId: () => state.instance, conversationInstanceId: () => state.instance },
      threadCache: { currentThreadDisplay: () => cachedDisplay || state.thread },
      threadDisplay: {
        rememberThreadDisplay: (value, options) => {
          remembered.push({ value, options });
          if (value?.id === state.selectedId) {
            cachedDisplay = { ...(cachedDisplay || state.thread), ...value };
          }
        },
      },
      sendState: { claudeGiveUpDelayMs: 60000 },
    },
    {
      Date: FakeDate,
      document: state.document,
      window: { matchMedia: () => ({ matches: reducedMotion }) },
      matchMedia: () => ({ matches: reducedMotion }),
      setTimeout: (callback, delay) => {
        const id = ++timerSeq;
        timers.set(id, { callback, delay });
        return id;
      },
      clearTimeout: id => timers.delete(id),
    },
  );

  const coreStateMod = await loader.importModule("core/state.js");
  coreStateMod.setConnected(state.connected);
  coreStateMod.setPageLeaving(state.pageLeaving);
  coreStateMod.setSession(state.session);
  const metricsMod = await loader.importModule("features/composer/metrics.js");
  const composerMod = await loader.importModule("features/composer/composer.js");

  registerCleanup(() => {
    try {
      metricsMod.resetComposerMetrics();
    } catch {}
    loader.dispose();
  });

  const value = (overrides = {}) => {
    const metrics = {
      source: "codex-rollout",
      turnId: "turn-current",
      inputTokens: 999_952,
      outputTokens: 48,
      cachedInputTokens: 968_000,
      turnTokens: 1_000_000,
      totalTokens: 5_000_000,
      steps: 20,
      durationMs: 18_620,
      tokensPerSecond: 48,
      firstTokenMs: 1_240,
      cacheHitRate: 0.968,
      ...overrides,
    };
    if (metrics.tokensPerSecond != null && metrics.steps > 0 && metrics.outputTokens > 0) {
      metrics.timedRequests ??= metrics.steps;
      metrics.timedOutputTokens ??= metrics.outputTokens;
      metrics.requestDurationMs ??= 1000;
      if (!Object.hasOwn(metrics, "requestTimingSource")) metrics.requestTimingSource = "client";
      if (!Object.hasOwn(metrics, "requestTimingVersion")) metrics.requestTimingVersion = 3;
    }
    return metrics;
  };

  // 通过真实 composerMetricsDetail 渲染获取生产 composerMetricsFee 的精确输出，不复制/降级生产逻辑。
  const renderFee = costUsd => {
    const root = element("div");
    metricsMod
      .composerMetricsDetail(
        {
          source: "codex-rollout",
          turnId: "turn",
          cachedInputTokens: null,
          billing: { models: [], rows: [{ kind: "input", tokens: 1, costUsd }], totalTokens: null, totalCostUsd: null },
        },
        [],
      )
      .render(root);
    const flatten = n => [n, ...n.children.flatMap(flatten)];
    const feeNode = flatten(root).find(n => n.className === "composer-metrics-detail-fee");
    return String(feeNode?.textContent || "").replace(/^\s*\/\s*/, "");
  };

  const context = {
    Date: FakeDate,
    element,
    get document() {
      return state.document;
    },
    get selectedId() {
      return state.selectedId;
    },
    set selectedId(v) {
      state.selectedId = v;
    },
    get creating() {
      return state.creating;
    },
    set creating(v) {
      state.creating = v;
    },
    get selectionVersion() {
      return state.selectionVersion;
    },
    set selectionVersion(v) {
      state.selectionVersion = v;
    },
    get messageVersion() {
      return state.messageVersion;
    },
    set messageVersion(v) {
      state.messageVersion = v;
    },
    get tokenUsageVersion() {
      return state.tokenUsageVersion;
    },
    set tokenUsageVersion(v) {
      state.tokenUsageVersion = v;
    },
    get thread() {
      return state.thread;
    },
    set thread(v) {
      state.thread = v;
      cachedDisplay = null;
    },
    get turns() {
      return state.turns;
    },
    set turns(v) {
      state.turns = v;
    },
    get backend() {
      return state.backend;
    },
    set backend(v) {
      state.backend = v;
    },
    get instance() {
      return state.instance;
    },
    set instance(v) {
      state.instance = v;
    },
    get active() {
      return state.active;
    },
    set active(v) {
      state.active = v;
    },
    get connected() {
      return state.connected;
    },
    set connected(v) {
      state.connected = v;
      coreStateMod.setConnected(v);
    },
    get pageLeaving() {
      return state.pageLeaving;
    },
    set pageLeaving(v) {
      state.pageLeaving = v;
      coreStateMod.setPageLeaving(v);
    },
    get session() {
      return state.session;
    },
    set session(v) {
      state.session = v;
      coreStateMod.setSession(v);
    },
    get composerTooltips() {
      return state.composerTooltips;
    },
    set composerTooltips(v) {
      state.composerTooltips = v;
    },
    get composerMetricsState() {
      return metricsMod.composerMetricsState;
    },
    set composerMetricsState(v) {
      metricsMod.setComposerMetricsState(v);
    },
    composerMetricsCompact: metricsMod.composerMetricsCompact,
    composerMetricsFee: renderFee,
    normalizeComposerMetrics: metricsMod.normalizeComposerMetrics,
    composerMetricsTimingSummary: metricsMod.composerMetricsTimingSummary,
    composerMetricsDetail: metricsMod.composerMetricsDetail,
    composerRequestDuration: metricsMod.composerRequestDuration,
    composerRequestDurationDetail: metricsMod.composerRequestDurationDetail,
    composerMetricsCacheCountdown: metricsMod.composerMetricsCacheCountdown,
    composerMetricNumber: metricsMod.composerMetricNumber,
    fitComposerMetrics: metricsMod.fitComposerMetrics,
    resetComposerMetrics: metricsMod.resetComposerMetrics,
    renderComposerMetrics: metricsMod.renderComposerMetrics,
    syncComposerMetrics: composerMod.syncComposerMetrics,
  };

  return {
    context,
    node,
    quota,
    requests,
    timers,
    properties,
    remembered,
    animations,
    value,
    text: () => node.children.map(c => c.textContent).join("  "),
    tooltip: () => lastTooltip,
    advance: ms => {
      now += ms;
    },
    complete(index = 0, overrides = {}) {
      const req = requests[index];
      const metrics = value(overrides);
      req.resolve({ ok: true, threadId: req.payload.threadId, backend: req.payload.backend, metrics });
    },
    flush: () => flushMicrotasks(4),
  };
}
