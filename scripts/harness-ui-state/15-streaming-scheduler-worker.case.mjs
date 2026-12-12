import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { WORKSPACE_READ_ENDPOINT_BY_PATH as REAL_WORKSPACE_READ_ENDPOINT_BY_PATH } from "../../assets/harness/channels.js";
import { withHarnessMocks } from "../harness-esm-loader.mjs";

const noop = () => {};
const asyncNoop = async () => {};

// 复用型原生 ESM 夹具：真实加载 features/api.js，仅 Mock 边界通道与状态依赖，彻底替代 node:vm。
function withMockedApi({
  scheduler,
  session = { device: { id: "dev-1", createdAtMs: 100 } },
  currentChannelMeasurements = () => [],
  markMessageChannelUnavailable = noop,
  requireAuthentication = noop,
  requestReadOverWs = async () => null,
  requestRemote = async () => ({ ok: true }),
  raceRemoteRead = async () => ({ ok: true }),
  WORKSPACE_READ_ENDPOINT_BY_PATH = REAL_WORKSPACE_READ_ENDPOINT_BY_PATH,
} = {}, fn) {
  return withHarnessMocks(
    {
      "channels.js": {
        WORKSPACE_READ_ENDPOINT_BY_PATH,
        activateRemoteChannels: noop,
        raceRemoteRead,
        requestReadOverWs,
        requestRemote,
        validateRemoteReceipt: v => v,
      },
      "diagnostics.js": { receiveDiagnosticRequest: noop },
      "pwa.js": { beginPwaForegroundWork: () => noop },
      "core/actions.js": { requireAuthentication },
      "core/request-scheduler.js": scheduler,
      "core/state.js": { session },
      "features/session/capabilities.js": { threadActionReadOnly: () => false },
      "features/session/connection-state.js": { currentChannelMeasurements, markMessageChannelUnavailable },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
    },
    async loader => fn(await loader.importModule("features/api.js")),
    { globals: { location: { origin: "http://127.0.0.1:45223", pathname: "/" } } }
  );
}

test("流式输出优化（阶段 2 · 3A）：展开态思考与命令输出原位增量更新，不销毁 .tool-body 且保护滚动条与分页", async () => {
  const makeNode = (tag, className = "", text = "") => {
    const node = {
      tagName: tag.toUpperCase(),
      className,
      _text: text,
      children: [],
      parentNode: null,
      open: false,
      hidden: false,
      isConnected: true,
      scrollTop: 0,
      _scrollHeight: null,
      get scrollHeight() { return this._scrollHeight ?? (100 + this.textContent.length); },
      set scrollHeight(val) { this._scrollHeight = val; },
      clientHeight: 100,
      attrs: new Map(),
      classList: {
        add(...names) {
          const set = new Set(String(node.className || "").split(/\s+/).filter(Boolean));
          for (const name of names) set.add(name);
          node.className = [...set].join(" ");
        },
        contains(name) { return String(node.className || "").split(/\s+/).includes(name); }
      },
      get firstChild() { return this.children[0] || null; },
      get textContent() { return this._text || this.children.map(c => c.textContent).join(""); },
      set textContent(val) { this._text = String(val ?? ""); this.children = []; this._scrollHeight = null; },
      append(...items) {
        for (const item of items) {
          if (!item) continue;
          item.parentNode = this;
          this.children.push(item);
        }
      },
      insertBefore(newNode, refNode) {
        newNode.parentNode = this;
        const idx = refNode ? this.children.indexOf(refNode) : -1;
        if (idx >= 0) this.children.splice(idx, 0, newNode);
        else this.children.push(newNode);
      },
      replaceWith(next) {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) { next.parentNode = this.parentNode; this.parentNode.children[idx] = next; }
        this.parentNode = null;
      },
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      },
      replaceChildren(...items) { this.children = []; this.append(...items); },
      querySelector(sel) {
        const direct = sel.startsWith(":scope > ");
        const token = (direct ? sel.slice(9) : sel).trim();
        const match = el => token.startsWith(".") ? el.classList.contains(token.slice(1)) : el.tagName === token.toUpperCase();
        for (const child of this.children) {
          if (match(child)) return child;
          if (!direct && typeof child.querySelector === "function") {
            const nested = child.querySelector(sel);
            if (nested) return nested;
          }
        }
        return null;
      },
      setAttribute(k, v) { this.attrs.set(k, String(v)); },
      getAttribute(k) { return this.attrs.get(k) ?? null; },
      removeAttribute(k) { this.attrs.delete(k); }
    };
    return node;
  };

  const markdownCalls = [];
  const syncCalls = [];
  const droppedKeys = [];
  await withHarnessMocks(
    {
      "ui/dom.js": {
        element: (tag, cls = "", txt = "") => makeNode(tag, cls, txt),
        button: (txt, title, onclick, cls = "") => Object.assign(makeNode("button", cls, txt), { title, onclick }),
      },
      "ui/button.js": {
        createButton: ({ label, onClick }) => Object.assign(makeNode("button", "text-button", label), { onclick: onClick }),
      },
      "ui/icons.js": { icon: name => makeNode("span", "ui-icon", name) },
      "ui/clipboard.js": { copyText: noop },
      "features/messages/tool-info.js": {
        commandText: item => item.command || "cmd",
        toolResultParts: () => [],
      },
      "features/conversation/stream-pacer.js": {
        dropStreamPacerKey: key => droppedKeys.push(key),
        syncStreamText: (key, text, opts) => {
          syncCalls.push({ key, text, ...opts });
          return { text, streaming: opts?.running };
        },
      },
      "features/messages/media.js": {
        messageImage: () => null,
        setMarkdown: (node, text, _imgs, opts) => {
          node.textContent = text;
          markdownCalls.push({ node, text, streaming: opts?.streaming });
        },
      },
    },
    async loader => {
      const [{ renderToolOutput }, { syncTrackedUserScroll }] = await Promise.all([
        loader.importModule("features/messages/tool-output.js"),
        loader.importModule("ui/scroll-follow.js"),
      ]);

      // 1) 思考过程展开态原位复用：首次展开 seedIfNew=true 不重播已累计思考，贴底跟随，上滑保持 scrollTop，收起时释放游标
      const reasonDetails = makeNode("details", "tool-item reasoning-item running");
      reasonDetails.open = true;
      renderToolOutput(reasonDetails, { id: "r1", type: "reasoning", content: ["第一段思考"] }, { streaming: true, streamKey: "t1:r1" });
      const firstBody = reasonDetails.querySelector(":scope > .tool-body");
      const firstOutput = firstBody.querySelector(".reasoning-output");
      assert.ok(firstBody && firstOutput);
      assert.equal(syncCalls[0].seedIfNew, true, "首次展开运行中思考应直出已累计文本（seedIfNew=true）");
      assert.equal(firstOutput.scrollTop, firstOutput.scrollHeight, "首次展开运行中思考应贴底");

      // 模拟用户上滑阅读旧思考内容（经真实 ui/scroll-follow.js 同步脱附状态）
      firstOutput.scrollHeight = 260;
      firstOutput.scrollTop = 12;
      syncTrackedUserScroll(firstOutput, -148, 12, 160);
      renderToolOutput(reasonDetails, { id: "r1", type: "reasoning", content: ["第一段思考\n\n第二段增量思考"] }, { streaming: true, streamKey: "t1:r1" });
      assert.equal(syncCalls[1].seedIfNew, false, "原位复用期间的新增量才启用平滑匀吐（seedIfNew=false）");
      assert.strictEqual(reasonDetails.querySelector(":scope > .tool-body"), firstBody, "流式增量不得销毁重建 .tool-body");
      assert.strictEqual(firstBody.querySelector(".reasoning-output"), firstOutput, "流式增量不得销毁重建 .reasoning-output");
      assert.equal(firstOutput.scrollTop, 12, "用户上滑阅读时不得把滚动条弹回顶部或拉到底部");

      // 收起详情后应释放对应的 StreamTextPacer key，防止残留游标导致再次展开重播
      reasonDetails.open = false;
      renderToolOutput(reasonDetails, { id: "r1", type: "reasoning", content: ["第一段思考\n\n第二段增量思考"] }, { streaming: true, streamKey: "t1:r1" });
      assert.deepEqual(droppedKeys, ["t1:r1"]);

      // 2) 命令输出展开态原位复用：保留用户点击「显示更多」后的 shown 阈值，并在完成态尾部追加输出时保持贴底
      const cmdDetails = makeNode("details", "tool-item command-item running");
      cmdDetails.open = true;
      const longOut = "a".repeat(25_000);
      renderToolOutput(cmdDetails, { id: "c1", type: "commandExecution", command: "cargo test", aggregatedOutput: longOut }, { streaming: true });
      const cmdBody = cmdDetails.querySelector(":scope > .tool-body");
      const cmdPre = cmdBody.querySelector(".command-output");
      const cmdMore = cmdBody.children.find(el => el.tagName === "BUTTON" && el.textContent === "显示更多输出");
      assert.equal(cmdMore.hidden, false);
      cmdMore.onclick(); // 展开至 40,000 字符
      assert.equal(cmdMore.hidden, true);
      renderToolOutput(cmdDetails, { id: "c1", type: "commandExecution", command: "cargo test", aggregatedOutput: longOut + "\nmore line" }, { streaming: true });
      assert.strictEqual(cmdDetails.querySelector(":scope > .tool-body"), cmdBody, "命令流式增量不得销毁 .command-shell");
      assert.equal(cmdMore.hidden, true, "流式增量不得把用户已展开的 shown 阈值重置回 20,000");
      // 完成态（streaming=false）且原位置贴底时收到收尾输出，仍应滚至最新底部
      cmdPre.scrollTop = cmdPre.scrollHeight - cmdPre.clientHeight;
      renderToolOutput(cmdDetails, { id: "c1", type: "commandExecution", command: "cargo test", aggregatedOutput: longOut + "\nmore line\nfinal background output" }, { streaming: false });
      assert.equal(cmdPre.scrollTop, cmdPre.scrollHeight, "贴底状态下完成态收尾输出应继续贴底");
      // backgroundOutputTruncated 切换为 true 时原位更新标题与复制说明，不销毁 .command-shell 或重置 shown 分页
      renderToolOutput(cmdDetails, {
        id: "c1", type: "commandExecution", command: "cargo test",
        backgroundOutput: longOut + "\nmore line\ntruncated tail", backgroundOutputTruncated: true
      }, { streaming: false });
      assert.strictEqual(cmdDetails.querySelector(":scope > .tool-body"), cmdBody, "截断态切换不得销毁重建 .command-shell");
      assert.equal(cmdMore.hidden, true, "截断态切换不得重置已展开的 shown 阈值");
      assert.equal(cmdBody.querySelector(".command-shell-title").firstChild.textContent, "Shell · 输出已截取");
      assert.equal(cmdBody.querySelector(".command-shell-copy").getAttribute("aria-label"), "复制已显示的命令输出");
    }
  );
});


test("设置页全部行容器统一使用非交互 div，点击标题与说明不通过 <label> 误触右侧开关或控件", async () => {
  const settingsFiles = [
    "../../assets/harness/features/settings/instance-settings.js",
    "../../assets/harness/features/settings/conversation-naming.js",
    "../../assets/harness/features/settings/remote-settings.js",
    "../../assets/harness/permissions.js",
    "../../assets/harness/features/session/instance-catalog.js",
    "../../assets/harness/features/appearance/dialog.js",
    "../../assets/harness/features/appearance/apply.js",
  ];
  for (const rel of settingsFiles) {
    const src = await readFile(new URL(rel, import.meta.url), "utf8");
    assert.doesNotMatch(
      src,
      /<label\b[^>]*class="[^"]*(?:appearance-field|appearance-notification-row)/,
      `${rel} 不得使用 <label> 包裹设置行（点击标题会误触右侧开关/控件）`
    );
    assert.doesNotMatch(
      src,
      /element\(\s*["']label["']\s*,\s*["'][^"']*(?:appearance-field|appearance-notification-row|conversation-naming-threshold-item)/,
      `${rel} 不得使用 element("label", ...) 创建设置行容器`
    );
  }
  const namingSrc = await readFile(new URL("../../assets/harness/features/settings/conversation-naming.js", import.meta.url), "utf8");
  assert.match(namingSrc, /tag\s*=\s*"div"/, "会话命名行辅助函数默认容器必须为 div");
  assert.doesNotMatch(namingSrc, /row\([^)]*,\s*["']label["']/, "会话命名行不得显式传入 label 容器");
});


test("AGY 分页窗口准入与连续后缀不变量：未加载旧轮次更新不尾插空壳，旧缓存自动自愈，已翻页轮次照常原位更新", async () => {
  const agyId = "antigravity-5ca964f6-d965-4c83-ac71-e85ca7beac89";
  const allIds = Array.from({ length: 10 }, (_, i) => `agy-turn-${i}`);
  const makeTurn = (idx, extraItems = []) => ({
    id: `agy-turn-${idx}`,
    status: "completed",
    turnStartedAtMs: 1_700_000_000_000 + idx * 10_000,
    turnCompletedAtMs: 1_700_000_005_000 + idx * 10_000,
    items: [
      { id: `u-${idx}`, type: "userMessage", content: [{ type: "text", text: `第 ${idx} 轮提问` }] },
      ...extraItems,
      { id: `a-${idx}`, type: "agentMessage", text: `第 ${idx} 轮答复`, status: "completed" },
    ],
  });
  const subCard = (id, name, childId, status = "inProgress", displayStatus = "active") => ({
    id,
    type: "collabAgentToolCall",
    source: "antigravity",
    tool: "spawn_agent",
    displayName: name,
    status,
    displayStatus,
    ...(childId ? { agentThreadId: childId } : {}),
  });

  // 1) 前台 events.js + history-state.js + 单源主面板：首屏仅加载最后 4 轮 [6..9]，收到旧轮 [2]/[4] 各类事件均不得尾插建壳
  const fgTurns = new Map([6, 7, 8, 9].map(i => [
    `agy-turn-${i}`,
    makeTurn(i, i === 8 ? [subCard("card-8", "Recent Reviewer", null)] : []),
  ]));
  const fgTranscriptEvents = new Map();
  let paneStateRef = null;

  await withHarnessMocks(
    {
      "channels.js": { handleRemoteChannelEvent: () => false },
      "diagnostics.js": { receiveDiagnosticRequest: noop, recordDiagnostic: noop },
      "markdown.js": { isMarkdownRendererReady: () => true, waitForMarkdownRenderer: asyncNoop },
      "background-tasks.js": { preserveBackgroundTaskSnapshot: v => v },
      "ui/dom.js": { $: () => null, button: () => ({}), element: () => ({}) },
      "ui/button.js": { createButton: () => ({}) },
      "ui/icons.js": { icon: () => ({}) },
      "ui/notice.js": { notice: noop },
      "ui/scroll-follow.js": {
        initTrackedScroll: noop, isElementLayoutVisible: () => true, markTrackedScrollHidden: noop,
        restoreTrackedScrollPosition: noop, setTrackedScrollFollow: noop, setTrackedScrollRestoring: noop,
      },
      "core/actions.js": {
        loadSidebar: asyncNoop, receiveSharedSettings: noop, renderApprovals: noop,
        renderMessages: noop, renderSidebar: noop, requireAuthentication: noop,
        resolvePending: asyncNoop, scheduleMessages: noop, selectThread: asyncNoop, updateComposer: noop,
      },
      "core/stores.js": {
        readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop },
        transcriptCache: { get: () => null, put: noop, remove: noop, takeView: () => null },
      },
      "core/util.js": { randomId: () => "rnd" },
      "features/api.js": { api: async () => ({ ok: true }) },
      "features/appearance/theme.js": {
        appearance: { liveThreadCacheLimit: 8 },
        liveThreadCacheDefault: 4, liveThreadCacheMin: 1, liveThreadCacheMax: 20,
      },
      "features/approval-requests.js": {
        applyBlockingRequestsSnapshot: noop, invalidateBlockingRequests: noop,
        mergeBlockingRequestsRead: noop, syncAsyncQuestionsInBlockingState: noop,
      },
      "features/approval-state.js": {
        blockingRequestState: () => ({ generation: 0 }),
        replaceAsyncQuestions: noop, replaceBlockingRequests: noop,
      },
      "features/composer/draft-restore.js": { recoverFailedInput: asyncNoop },
      "features/composer/metrics.js": { updateContextUsage: noop },
      "features/composer/model-catalog.js": { reconcileRemoteFastPreference: v => v, rememberRemoteFastPreference: noop },
      "features/composer/options-state.js": { rememberPermissionSelection: noop },
      "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop, retireScheduledMessageRead: noop },
      "features/composer/send-state.js": { sending: false },
      "features/composer/skills.js": { refreshSkillCatalog: asyncNoop },
      "features/conversation/compaction.js": {
        checkPendingCompactionReceipt: asyncNoop, compactionVersion: 0,
        currentCompaction: () => null, normalizeCompaction: v => v,
        receiveCompactionLifecycle: noop, reconcileCompaction: noop,
      },
      "features/conversation/event-sync.js": {
        pendingOpenReadVersion: null, pendingPassiveReadThreadId: null,
        scheduleReload: noop, scheduleSidebarRefresh: noop,
        setPendingOpenReadVersion: noop, setPendingPassiveReadThreadId: noop,
      },
      "features/conversation/pending-state.js": { acceptedSendItem: () => null },
      "features/conversation/receipt-context.js": { receiptActivityForThread: () => null },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/conversation/selection-state.js": { syncThreadHash: noop },
      "features/conversation/stream-pacer.js": { clearStreamPacer: noop, flushStreamPacer: noop, seedStreamPacerFromTurns: noop },
      "features/conversation/transcript.js": { cancelPendingTranscriptPersist: noop, rememberTranscript: noop, resetMessages: noop },
      "features/conversation/transcript-events.js": {
        enrichTurnTranscriptEvents: v => v,
        mergeItemProjection: (prev, incoming) => ({ ...prev, ...incoming }),
        mergeRemoteImageProjection: (_p, _s, item) => item,
        mergeTranscriptEventEntry: (targetMap, entry) => {
          if (!targetMap || typeof entry?.turnId !== "string" || typeof entry?.item?.id !== "string") return false;
          if (!["contextCompaction", "modelChanged", "modelRerouted"].includes(entry.item.type)) return false;
          targetMap.set(`${entry.turnId}:${entry.item.id}`, { turnId: entry.turnId, item: entry.item, beforeItemId: entry.beforeItemId ?? null });
          return true;
        },
        mergeTranscriptEvents: list => {
          for (const e of list || []) if (e?.turnId && e?.item?.id) fgTranscriptEvents.set(`${e.turnId}:${e.item.id}`, e);
        },
        refreshTranscriptEvents: noop,
        replaceTranscriptEvents: noop,
      },
      "features/messages/media-state.js": { messageImageReadSequence: 0, setMessageImageReadSequence: v => v },
      "features/messages/message-edit.js": {
        abortIdleMessageEdit: noop, applyAcceptedMessageEdit: () => ({ applied: false }),
        applyMessageEditProgress: () => ({ applied: false }), clearCompletedLocalEditReverts: noop,
        consumeLocalEditRevertEcho: () => false, editingMessage: null, isLocalMessageEditInFlight: () => false,
        markMessageEditApplied: noop, noteLocalEditReverted: noop,
        prepareHistoryPageEditHandoff: () => ({ applied: false }), setEditingMessage: noop,
        settleLocalEditRevertAfterApply: noop,
      },
      "features/messages/subagents.js": { isSubagentItem: item => item?.type === "collabAgentToolCall" },
      "features/messages/user-content.js": { markVisibleThreadRead: asyncNoop },
      "features/queue/queue.js": { reconcileQueuedEditRecovery: noop },
      "features/queue/sent-display.js": {
        clearSentMessageDisplays: noop, confirmedSendDisplayFor: () => null,
        reconcileConfirmedInputOrder: () => false, reconcileSentMessageDisplays: () => false,
        retiredSendPayloads: new WeakSet(),
      },
      "features/queue/state.js": {
        pendingSteer: null, queueSnapshotRemovedMessage: () => false,
        setPendingSteer: noop, syncEditableMessageMetadata: noop,
      },
      "features/session/capabilities.js": {
        antigravityThreadId: id => String(id || "").startsWith("antigravity-"),
        backendAvailable: () => true, backendConnected: () => true,
        claudeThreadId: id => String(id || "").startsWith("claude-"),
        isActiveThread: () => false, normalizeRelatedView: v => v,
        panePollingEnabled: () => false, privateInputScope: () => "scope-1",
      },
      "features/session/connection-state.js": {
        foregroundReadGeneration: 0, recoveryErrorSilenceDepth: 0, refreshTimer: null,
        setRefreshTimer: noop, stream: null, withRecoveryErrorSilence: fn => fn(),
      },
      "features/session/connection.js": { refreshConnectedSession: asyncNoop, setConnection: noop },
      "features/session/instances.js": { threadLocation: () => "" },
      "features/session/related-state.js": {
        relatedMenuTimer: null, relatedSessionView: null, relatedThreadViews: new Map(),
        setRelatedMenuTimer: noop, setRelatedSessionView: noop,
      },
      "features/session/related.js": {
        applyRelatedThreadMetadata: noop, clearMissingThreadSelection: asyncNoop,
        isMissingThreadError: () => false, retireNativeSideThreads: noop, sideThreadExpired: () => false,
      },
      "features/session/thread-cache.js": {
        currentThreadDisplay: () => paneStateRef?.thread ?? null,
        discardPersistentThreadDisplay: noop, readScope: null,
        threadDisplayKey: id => id, threadDisplays: new Map(), threadEphemeralState: () => false,
      },
      "features/session/thread-display.js": { rememberBackgroundThreadDisplay: noop, rememberThreadDisplay: noop },
      "features/shell-state.js": { sessionMenu: { invalidate: () => null }, sessionTools: null },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
      "features/sidebar/list-state.js": {
        applySidebarThreadOutcome: () => false, applySidebarThreadQueue: () => false,
        applySidebarThreadReadState: () => false, applySidebarThreadStarted: () => false,
        applySidebarThreadStatus: () => false, applySidebarThreadTitle: () => false,
        sidebarDeferredReadRefreshIds: new Set(),
        sidebarPriorityRefreshSuppressions: new Set(),
        sidebarReadRefreshSuppressions: new Set(),
      },
      "features/sidebar/thread-deletion.js": { applyThreadDeletion: noop },
    },
    async loader => {
      const [
        stateMod, paneRegistry, sessionModel, historyStateMod,
        historyMod, sessionReaderMod, eventsMod, windowedTranscriptMod,
      ] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("core/pane-registry.js"),
        loader.importModule("features/conversation/session-model.js"),
        loader.importModule("features/conversation/history-state.js"),
        loader.importModule("features/conversation/history.js"),
        loader.importModule("features/conversation/session-reader.js"),
        loader.importModule("features/conversation/events.js"),
        loader.importModule("features/conversation/windowed-transcript.js"),
      ]);
      const windowController = windowedTranscriptMod.createWindowedTranscriptController();
      windowController.setOlderCursor("6");

      stateMod.setSession({ device: { id: "dev-1" } });
      stateMod.setConnected(true);
      stateMod.setPageLeaving(false);

      const lifecycle = {
        ...sessionModel.createSessionLifecycleState(),
        historyFetch: { ...sessionModel.createSessionLifecycleState().historyFetch, initialized: true },
        freshness: "fresh",
      };
      const paneState = {
        threadId: agyId,
        bindingEpoch: 1,
        bindingToken: "main-sel-1",
        creating: false,
        thread: { id: agyId, backend: "antigravity", status: { type: "idle" } },
        get turns() { return fgTurns; },
        set turns(next) {
          if (next instanceof Map && next !== fgTurns) {
            fgTurns.clear();
            for (const [k, v] of next.entries()) fgTurns.set(k, v);
          }
        },
        get transcriptEvents() { return fgTranscriptEvents; },
        set transcriptEvents(next) {
          if (next instanceof Map && next !== fgTranscriptEvents) {
            fgTranscriptEvents.clear();
            for (const [k, v] of next.entries()) fgTranscriptEvents.set(k, v);
          }
        },
        turnVersions: new Map(),
        itemVersions: new Map(),
        turnFieldVersions: new Map(),
        partialItems: new Set(),
        sessionPlan: null,
        claudeOrder: null,
        claudeOrderVersion: 0,
        lifecycle,
        get historyInitialized() { return this.lifecycle.historyFetch.initialized; },
        get historyError() { return this.lifecycle.historyFetch.error; },
        get transcriptChecking() { return this.lifecycle.freshness === "stale"; },
        historyLoading: false,
        historyLoadingOlder: false,
        historyLoadingTurnId: null,
        historyLoadingVersion: -1,
        historyAutoFailed: false,
        latestHistoryReadFailed: false,
        followMessages: true,
        historyScrollTop: 0,
        messageVersion: 0,
        threadReadVersion: 0,
        threadReadFailed: false,
        statusVersion: 0,
        tokenUsageVersion: 0,
        goalVersion: 0,
        queueVersion: 0,
        questionVersion: 0,
        fastModeVersion: 0,
        readMarkVersion: 0,
        passiveReadPending: false,
        knownTurnCount: null,
        sideHistoryVersion: null,
        notifiedStatus: null,
        notifiedPassiveTurnId: null,
        notifiedPassiveStartedAtMs: null,
        notifiedTokenUsage: null,
        notifiedGoal: null,
        notifiedQueue: null,
        notifiedQueueEdits: null,
        notifiedQueueRevision: null,
        queueSnapshotVersion: null,
        retiredQueueEpochs: new Set(),
        notifiedQuestions: null,
        notifiedFastMode: null,
      };
      paneStateRef = paneState;

      let dataController = null;
      const callbacks = historyMod.createMainSessionPanelCallbacks();
      const fgPane = {
        id: "main-single-source-test",
        mode: "main",
        disposed: false,
        streamKeyPrefix: "pane:main-single-source-test:",
        state: paneState,
        get threadId() { return paneState.threadId; },
        get bindingEpoch() { return paneState.bindingEpoch; },
        get bindingToken() { return paneState.bindingToken; },
        isVisible: () => true,
        setTurns(next) {
          if (next instanceof Map && next !== fgTurns) {
            fgTurns.clear();
            for (const [k, v] of next.entries()) fgTurns.set(k, v);
          }
          return fgTurns;
        },
        setClaudeOrder(ids) { paneState.claudeOrder = Array.isArray(ids) ? [...ids] : null; },
        setSessionPlan(v) { paneState.sessionPlan = v ?? null; },
        setFollowMessages(v) { paneState.followMessages = v !== false; },
        setHistoryScrollTop(v) { paneState.historyScrollTop = Number.isFinite(v) ? v : 0; },
        bumpMessageVersion(v = null) {
          paneState.messageVersion = Number.isFinite(v) ? v : paneState.messageVersion + 1;
          return paneState.messageVersion;
        },
        setThread(next) { paneState.thread = next ?? null; return paneState.thread; },
        syncLiveStore: opts => dataController.syncLiveStore(opts),
        handleBusEvent(packet) {
          if (!packet || typeof packet !== "object") return;
          if (packet.kind === "event") {
            dataController.handleEvent(packet.event, packet.params, {
              nativeError: packet.nativeError ?? null,
              ingestResult: packet.ingestResult ?? null,
              editHandoff: packet.editHandoff ?? null,
            });
          } else if (packet.kind === "queueChanged") {
            dataController.handleQueueChanged(packet.params);
          }
        },
        windowController,
        dispose() { dataController.dispose(); },
      };

      dataController = sessionReaderMod.createSessionDataController({
        paneId: fgPane.id,
        windowController,
        paneMode: "main",
        fixedThreadId: null,
        getThreadId: () => paneState.threadId,
        getBindingEpoch: () => paneState.bindingEpoch,
        ownerScope: "scope-1",
        getOwnerScope: () => "scope-1",
        allowPoll: false,
        recordDiagnostics: false,
        streamKeyPrefix: fgPane.streamKeyPrefix,
        state: paneState,
        getMessagesEl: () => null,
        isDisposed: () => fgPane.disposed,
        isVisible: () => true,
        isScopeValid: () => true,
        isActiveThread: () => false,
        onRenderMessages: noop,
        onScheduleMessages: noop,
        onStreamItemUpdate: noop,
        onSyncHistoryButtons: noop,
        onSyncTabState: noop,
        onSyncPresence: noop,
        onSyncSubagentMetaBar: noop,
        onThreadLoaded: noop,
        onUpdateComposer: noop,
        onUpdateContextUsage: noop,
        onRenderGoalStatus: noop,
        onRenderQueueArea: noop,
        onRequestsChanged: noop,
        onAsyncQuestionsChanged: noop,
        ...callbacks,
        onEventApplied: callbacks.onEventApplied
          ? (event, params, detail) => callbacks.onEventApplied(event, params, detail, fgPane)
          : null,
      });
      paneRegistry.registerMainConversationPane(fgPane);

      // 冷启动竞态：尚未写入 claudeHistoryOrder 时，纯修补事件 item/updated、turn/plan/updated、turn/diff/updated 也不得凭空建壳
      eventsMod.receive({
        method: "item/updated",
        params: { threadId: agyId, turnId: "agy-turn-2", item: subCard("card-2", "Old Reviewer", "antigravity-agent-parent__child2", "completed", "completed") },
      });
      eventsMod.receive({
        method: "turn/plan/updated",
        params: { threadId: agyId, turnId: "agy-turn-4", plan: [{ step: "旧计划", status: "completed" }] },
      });
      eventsMod.receive({
        method: "turn/diff/updated",
        params: { threadId: agyId, turnId: "agy-turn-4", diff: "old diff" },
      });
      assert.deepEqual([...fgTurns.keys()], ["agy-turn-6", "agy-turn-7", "agy-turn-8", "agy-turn-9"],
        "冷启动尚未收到 turnIds 时，未加载轮次的修补更新事件不得尾插空壳轮次");

      // 写入权威全量 turnIds 后，即便收到旧轮次的 item/completed 或带 transcriptEvent 的更新也不得尾插建壳
      historyStateMod.orderClaudeHistoryTurns(allIds, 1);
      fgPane.windowController.reconcileLiveTail(allIds, fgTurns, { enforceContiguousTail: true });
      assert.equal(historyStateMod.isKnownUnloadedHistoryTurn("agy-turn-2"), true);
      assert.equal(historyStateMod.isKnownUnloadedHistoryTurn("agy-turn-8"), false);
      eventsMod.receive({
        method: "item/completed",
        params: { threadId: agyId, turnId: "agy-turn-2", item: subCard("card-2", "Old Reviewer", "antigravity-agent-parent__child2", "completed", "completed") },
      });
      eventsMod.receive({
        method: "item/updated",
        params: { threadId: agyId, turnId: "agy-turn-4", item: { id: "cmp-4", type: "contextCompaction", completed: true } },
      });
      assert.deepEqual([...fgTurns.keys()], ["agy-turn-6", "agy-turn-7", "agy-turn-8", "agy-turn-9"],
        "已知未加载历史轮次收到任何实时事件均不得追加到会话末尾");
      assert.equal(fgTranscriptEvents.has("agy-turn-4:cmp-4"), false, "被忽略的未加载旧轮次不得污染 transcriptEvents");

      // 已加载在首屏的 turn[8] 收到 item/updated 时照常原位更新 agentThreadId 与 completed 终态
      eventsMod.receive({
        method: "item/updated",
        params: {
          threadId: agyId,
          turnId: "agy-turn-8",
          item: subCard("card-8", "Recent Reviewer", "antigravity-agent-parent__child8", "completed", "completed"),
        },
      });
      const updatedCard8 = fgTurns.get("agy-turn-8").items.find(it => it.id === "card-8");
      assert.equal(updatedCard8.agentThreadId, "antigravity-agent-parent__child8");
      assert.equal(updatedCard8.displayStatus, "completed");

      // 用户上翻加载旧页（将 turn[2..5] 补入连续窗口）后，turn[2] 收到 item/updated 应立即原位更新
      for (let i = 2; i <= 5; i++) {
        fgTurns.set(`agy-turn-${i}`, makeTurn(i, i === 2 ? [subCard("card-2", "Old Reviewer", null)] : []));
      }
      historyStateMod.orderClaudeHistoryTurns(allIds, 2);
      fgPane.windowController.reconcileLiveTail(allIds, fgTurns, { enforceContiguousTail: false });
      fgPane.syncLiveStore();
      assert.deepEqual([...fgTurns.keys()], allIds.slice(2));
      assert.equal(historyStateMod.isKnownUnloadedHistoryTurn("agy-turn-2"), false);
      eventsMod.receive({
        method: "item/updated",
        params: {
          threadId: agyId,
          turnId: "agy-turn-2",
          item: subCard("card-2", "Old Reviewer", "antigravity-agent-parent__child2", "completed", "completed"),
        },
      });
      const updatedCard2 = fgTurns.get("agy-turn-2").items.find(it => it.id === "card-2");
      assert.equal(updatedCard2.agentThreadId, "antigravity-agent-parent__child2");
      assert.equal(updatedCard2.displayStatus, "completed");

      // 新发起的实时轮次（turn/started -> item/updated 确认用户消息）仍正常追加在末尾并生效
      eventsMod.receive({ method: "turn/started", params: { threadId: agyId, turn: { id: "agy-turn-live", status: "inProgress", items: [] } } });
      eventsMod.receive({
        method: "item/updated",
        params: { threadId: agyId, turnId: "agy-turn-live", item: { id: "u-live", type: "userMessage", content: [{ type: "text", text: "新提问" }] } },
      });
      assert.equal(fgTurns.get("agy-turn-live").items[0].id, "u-live");

      // 2) 连续后缀裁剪自愈：模拟旧缓存沾染底部空壳 [agy-turn-1, agy-turn-3] 且同时存在尚未入库的本地新轮 agy-turn-live
      fgTurns.clear();
      for (const idx of [6, 7, 8, 9]) fgTurns.set(`agy-turn-${idx}`, makeTurn(idx));
      fgTurns.set("agy-turn-1", { id: "agy-turn-1", status: "inProgress", items: [subCard("c1", "Ghost 1", "antigravity-agent-parent__c1", "completed", "completed")] });
      fgTurns.set("agy-turn-3", { id: "agy-turn-3", status: "inProgress", items: [subCard("c3", "Ghost 3", "antigravity-agent-parent__c3", "completed", "completed")] });
      fgTurns.set("agy-turn-live", { id: "agy-turn-live", status: "inProgress", items: [{ id: "u-live", type: "userMessage" }] });
      const ordered = historyStateMod.orderClaudeHistoryTurns(allIds, 3);
      fgPane.windowController.reconcileLiveTail(ordered, fgTurns, { enforceContiguousTail: true });
      assert.deepEqual([...fgTurns.keys()], ["agy-turn-6", "agy-turn-7", "agy-turn-8", "agy-turn-9", "agy-turn-live"],
        "LIVE_TAIL 连续尾窗口收敛必须自动清掉空洞之前的孤立旧轮次，同时保留尚未进入权威列表的新实时轮次");
      assert.equal(historyStateMod.claudeHistoryCursor(ordered), "6");
      assert.equal(fgPane.windowController.olderCursor, "6");

      fgPane.dispose();
    },
    { globals: { document: { hidden: false } } }
  );

  // 3) 后台实时状态池（live-store + live-ingest）同构防线：未加载旧轮事件不建壳、不污染 knownTurnCount，已加载轮次正常原位更新
  await withHarnessMocks(
    {
      "features/appearance/theme.js": {
        appearance: { liveThreadCacheLimit: 4 },
        liveThreadCacheDefault: 4, liveThreadCacheMin: 1, liveThreadCacheMax: 20,
      },
      "core/pane-registry.js": { isProtectedLiveThread: () => false },
      "features/approval-state.js": { blockingRequestState: () => ({ generation: 0 }) },
      "features/conversation/history-state.js": {
        completedItem: item => item?.status === "completed" || item?.displayStatus === "completed",
        normalizeDisplayedTurnItems: items => items,
        normalizeDisplayedUserMessage: item => item,
        storedTranscriptEventTypes: new Set(["contextCompaction", "modelChanged", "modelRerouted"]),
      },
      "features/conversation/transcript-events.js": {
        enrichTurnTranscriptEvents: turn => turn,
        mergeItemProjection: (prev, incoming) => ({ ...prev, ...incoming }),
        mergeTranscriptEventEntry: noop,
      },
      "features/queue/sent-display.js": { reconcileConfirmedInputOrder: () => false },
    },
    async loader => {
      const [liveStore, liveIngest] = await Promise.all([
        loader.importModule("features/conversation/live-store.js"),
        loader.importModule("features/conversation/live-ingest.js"),
      ]);
      liveStore.putLiveThreadStore("scope-bg", agyId, {
        thread: { id: agyId, backend: "antigravity", status: { type: "idle" } },
        turns: [6, 7, 8, 9].map(i => makeTurn(i, i === 8 ? [subCard("card-8", "Recent Reviewer", null)] : [])),
        olderCursor: "6",
        knownTurnCount: 10,
        claudeOrder: allIds,
        hydrated: true,
        syncState: "live",
      });
      const ignoredBg = liveIngest.ingestBackgroundThreadEvent("scope-bg", { method: "item/updated" }, {
        threadId: agyId,
        turnId: "agy-turn-2",
        item: subCard("card-2", "Old Reviewer", "antigravity-agent-parent__child2", "completed", "completed"),
      }, { selectedId: "other-thread" });
      const ignoredBgCompleted = liveIngest.ingestBackgroundThreadEvent("scope-bg", { method: "item/completed" }, {
        threadId: agyId,
        turnId: "agy-turn-4",
        item: subCard("card-4", "Old Reviewer 4", "antigravity-agent-parent__child4", "completed", "completed"),
      }, { selectedId: "other-thread" });
      const bgStore = liveStore.getLiveThreadStore("scope-bg", agyId);
      assert.equal(ignoredBg, false);
      assert.equal(ignoredBgCompleted, false);
      assert.deepEqual([...bgStore.turns.keys()], ["agy-turn-6", "agy-turn-7", "agy-turn-8", "agy-turn-9"],
        "后台状态池不得把未加载历史轮次的事件尾插为新轮次");
      assert.equal(bgStore.knownTurnCount, 10, "忽略未加载旧轮次不得误增 knownTurnCount");

      const updatedBg = liveIngest.ingestBackgroundThreadEvent("scope-bg", { method: "item/updated" }, {
        threadId: agyId,
        turnId: "agy-turn-8",
        item: subCard("card-8", "Recent Reviewer", "antigravity-agent-parent__child8", "completed", "completed"),
      }, { selectedId: "other-thread" });
      assert.equal(updatedBg?.ingested, true);
      assert.equal(bgStore.turns.get("agy-turn-8").items.find(it => it.id === "card-8").displayStatus, "completed");
      assert.equal(bgStore.knownTurnCount, 10);
    }
  );
});


test("切会话响应优化回归：流式 delta 走局部快路径、0ms 立即高亮且核心读抢先发、隐藏侧边停轮询与旧菜单取消", async () => {
  // 1) StreamTextPacer feedStreamText + scheduleStreamItemUpdateFor：已挂载流式正文走局部更新，不触发全量重绘；折叠态思考不触发重绘。
  const pacer = await import("../../assets/harness/features/conversation/stream-pacer.js");
  pacer.clearStreamPacer();
  const seeded = pacer.syncStreamText("turn-1:msg-1", "你好", { running: true });
  assert.equal(seeded.streaming, true);
  let scheduleFullCount = 0;
  const pendingQueued = new Map();
  const renderedItems = new Map();
  const msgNode = { isConnected: true, tagName: "ARTICLE" };
  const foldReasonNode = { isConnected: true, tagName: "DETAILS", open: false, _toolOutputItem: null };
  renderedItems.set("turn-1:msg-1", { item: { id: "msg-1", type: "agentMessage", text: "你好" }, node: msgNode });
  renderedItems.set("turn-1:reason-1", { item: { id: "reason-1", type: "reasoning", content: ["初始"] }, node: foldReasonNode });
  const pane = {
    disposed: false,
    visible: true,
    renderedItems,
    streamKeyPrefix: "",
    scheduleMessages() { pendingQueued.clear(); scheduleFullCount++; },
    schedulePendingStreamItem(key, item) { pendingQueued.set(key, item); },
  };
  await withHarnessMocks(
    {
      "markdown.js": { clearScrollShrinkBuffer: noop, noteScrollShrinkBaseline: noop, settleScrollAfterContentChange: noop, stripGoalSentinelForDisplay: v => v },
      "features/messages/message-actions.js": { renderMessageActions: noop },
      "background-tasks.js": { visibleTaskTurn: () => false },
      "ui/clipboard.js": { copyText: asyncNoop },
      "ui/dom.js": { $: () => null, element: () => ({}) },
      "ui/icons.js": { icon: () => ({}) },
      "ui/notice.js": { notice: noop },
      "ui/scroll-follow.js": { restoreTrackedScrollersIn: noop },
      "ui/state-block.js": { syncExclusiveEmptyStage: noop },
      "core/actions.js": { renderItem: () => ({}), selectThread: asyncNoop },
      "core/pane-registry.js": { getMainConversationPane: () => null, readMainSessionState: () => ({}) },
      "core/state.js": { getBusy: () => false, getConnected: () => true, session: null, getStopping: () => false },
      "core/stores.js": { readCache: { get: async () => null }, transcriptCache: { get: () => null } },
      "features/approval-state.js": { blockingRequestState: () => ({ generation: 0 }), replaceBlockingRequests: noop },
      "features/composer/options-state.js": { setSelectedEffort: noop, setSelectedModel: noop },
      "features/composer/prompt-editor.js": { resizeEditorInput: noop },
      "features/composer/skill-catalog.js": { skillRenderVersion: 0 },
      "features/composer/send-timing.js": { observeSendTimingMessages: noop },
      "features/conversation/fork.js": { forkAvailable: () => false, forkThread: asyncNoop },
      "features/conversation/history-state.js": {
        historyLoadButton: () => ({}), legacySentDisplayTurn: () => false, renderTurnPlan: () => ({}),
        setRecentHistoryPage: noop, threadInlineError: () => null, visibleMessageAnchor: () => null,
      },
      "features/conversation/live-store.js": {
        cloneTurnsMap: m => new Map(m), getLiveThreadStore: () => null, removeLiveThreadStore: noop, takeLiveThreadView: () => null,
      },
      "features/conversation/stream-pacer.js": pacer,
      "features/conversation/pending-state.js": { pending: null },
      "features/conversation/selection-state.js": { relatedReturnTranscript: null, setRelatedReturnTranscript: noop, welcomeNode: () => ({}) },
      "features/conversation/transcript-events.js": { compactionAfterTurn: () => [], replaceTranscriptEvents: noop, transcriptEventTypes: new Set() },
      "features/conversation/turn-error.js": {
        computeRetryChainState: () => ({}), nativeTurnErrorTexts: () => [],
        renderTurnErrorNotice: () => ({}), turnErrorSignature: () => "",
      },
      "features/messages/activity-state.js": {
        activityPresentation: () => ({}), claudeTurnAwaitingStart: () => false, finalMessageIndex: () => -1, syncActivityTimer: noop,
      },
      "features/messages/activity.js": { renderActivity: () => ({}) },
      "features/messages/edited-files.js": { renderEditedFiles: () => null },
      "features/messages/item-presentation.js": { reasoningPreviewText: () => "", reconcileChildren: noop },
      "features/messages/media-state.js": { itemMediaReadVersion: () => 0, markdownRenderVersion: 0, scheduleMermaidBlocks: noop },
      "features/messages/media.js": { resolvePendingFileReferencesInRoot: noop },
      "features/messages/message-edit.js": {
        abortIdleMessageEdit: noop, beginMessageEdit: noop, editingMessage: null,
        isLocalMessageEditInFlight: () => false, updateMessageEditor: noop,
      },
      "features/messages/question-reply.js": { claudeQuestionReplies: () => [] },
      "features/messages/subagents.js": { isSubagentItem: () => false, subagentTool: () => null },
      "features/messages/user-content.js": {
        loadMessageSkillChoices: asyncNoop, messageCopyText: () => "", textContent: item => item.text || "", userMessageHasSkills: () => false,
      },
      "features/queue/state.js": { editingQueuedMessage: null },
      "features/session/action-capabilities.js": { threadSentMessageEditAllowed: () => false },
      "features/session/capabilities.js": {
        claudeThreadId: () => false, normalizeRelatedView: v => v, privateInputScope: () => "scope",
        subagentsEnabled: () => false, threadForkAllowed: () => false, threadForkHistoryAllowed: () => false,
      },
      "features/session/related-state.js": { relatedSessionView: null, relatedThreadViews: new Map(), setRelatedSessionView: noop },
      "features/session/related.js": { syncRelatedSessionLayout: noop },
      "features/session/thread-cache.js": { currentThreadDisplay: () => null, readScope: null },
      "features/shell-state.js": { messagesWidthAnchor: null },
    },
    async loader => {
      const { scheduleStreamItemUpdateFor } = await loader.importModule("features/conversation/history-view.js");
      const nextMsg = { id: "msg-1", type: "agentMessage", text: "你好世界，流式增量更新" };
      scheduleStreamItemUpdateFor(pane, "turn-1", nextMsg);
      assert.equal(scheduleFullCount, 0, "流式正文 delta 命中 feedStreamText 时绝不得触发全量重绘击穿局部快路径");
      assert.strictEqual(renderedItems.get("turn-1:msg-1").item, nextMsg, "缓存项引用须同步更新为最新原文对象");

      const nextReason = { id: "reason-1", type: "reasoning", content: ["初始", "更多思考"] };
      scheduleStreamItemUpdateFor(pane, "turn-1", nextReason);
      assert.equal(scheduleFullCount, 0, "折叠态思考收到 delta 不得触发全量重绘");
      assert.strictEqual(foldReasonNode._toolOutputItem, nextReason, "折叠态须同步 _toolOutputItem 以便用户点开即看最新全文");
      // 回退路径保护：当 feedStreamText 返回 false（如 prefers-reduced-motion）或展开态命令被同帧 scheduleMessages() 抢占时，
      // 绝不能提前改写 cached.item，否则 renderMessages() 会误判未变化而吞掉增量。
      const oldCmd = { id: "cmd-1", type: "commandExecution", aggregatedOutput: "line1\n" };
      const openCmdNode = { isConnected: true, tagName: "DETAILS", open: true, _toolOutputItem: oldCmd };
      renderedItems.set("turn-1:cmd-1", { item: oldCmd, node: openCmdNode });
      const nextCmd = { id: "cmd-1", type: "commandExecution", aggregatedOutput: "line1\nline2\n" };
      scheduleStreamItemUpdateFor(pane, "turn-1", nextCmd);
      assert.equal(pendingQueued.get("turn-1:cmd-1"), nextCmd, "展开态命令应进入合帧队列");
      assert.strictEqual(renderedItems.get("turn-1:cmd-1").item, oldCmd, "展开态命令在 RAF 实际渲染前不得提前覆盖 cached.item");
      pane.scheduleMessages();
      assert.strictEqual(renderedItems.get("turn-1:cmd-1").item, oldCmd, "同帧被 scheduleMessages() 抢占取消后 cached.item 仍须保留旧引用以便全量重绘");
      const unseededMsg = { id: "msg-2", type: "agentMessage", text: "旧文本" };
      renderedItems.set("turn-1:msg-2", { item: unseededMsg, node: { isConnected: true, tagName: "ARTICLE" } });
      const updatedUnseeded = { id: "msg-2", type: "agentMessage", text: "新文本" };
      scheduleStreamItemUpdateFor(pane, "turn-1", updatedUnseeded);
      assert.strictEqual(renderedItems.get("turn-1:msg-2").item, unseededMsg, "feedStreamText 未接管回退全量渲染时不得提前覆写 cached.item");
    }
  );
  pacer.clearStreamPacer();

  // 2) selectThread：点击未缓存会话时在 50ms 磁盘读解决前就同步高亮侧栏，且先于 updateComposer 发起核心 thread/history。
  const timeline = [];
  let releaseDiskRead;
  const diskPromise = new Promise(resolve => { releaseDiskRead = resolve; });
  const nodes = new Map([
    ["#project-select-slot", { hidden: false }],
    ["#messages", { replaceChildren: noop }],
    ["#thread-title", { textContent: "" }],
    ["#thread-path", { textContent: "" }],
    ["#model-settings", { hidden: true }],
  ]);
  await withHarnessMocks(
    {
      "markdown.js": { warmMarkdownRenderer: asyncNoop },
      "ui/dom.js": { $: selector => nodes.get(selector) || null },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": { closePopup: noop },
      "ui/select.js": { setSelectValue: noop },
      "core/actions.js": {
        loadSidebar: asyncNoop, reloadThread: asyncNoop, renderApprovals: noop, renderMessages: noop,
        renderSidebar: () => { timeline.push("renderSidebar"); },
        updateComposer: () => { timeline.push("updateComposer"); },
      },
      "core/state.js": {
        getConnected: () => true,
        getPageLeaving: () => false,
        session: { device: { id: "dev-1" }, capabilities: {} },
        getSidebar: () => ({ recent: [{ id: "t-target", title: "目标会话", cwd: "/repo", backend: "codex", instanceId: "codex:local" }], pinnedThreads: [], projects: [] }),
      },
      "core/stores.js": {
        readCache: { get: () => diskPromise },
        transcriptCache: { put: noop },
      },
      "features/composer/creation-state.js": {
        assignCreationBackend: noop, creationInstanceId: null, setCreationInstanceId: noop, setCreationProject: noop,
      },
      "features/composer/draft-restore.js": { restoreDraft: noop, restoreQueuedMessageEdit: noop },
      "features/composer/drafts.js": { draftKey: () => "t-old", rememberDraft: noop },
      "features/composer/model-catalog.js": { modelContextKey: () => "", reconcileRemoteFastPreference: v => v },
      "features/composer/new-chat.js": { resetComposerOptions: noop },
      "features/composer/options-state.js": {
        modelCatalogByKey: new Map(), modelsLoadedAt: 0, modelsPromise: null, modelsScope: null,
        setModelLoadError: noop, setModelsPromise: noop, setModelsRetryAt: noop,
      },
      "features/composer/prompt-editor.js": { focusPromptEnd: noop, requestPromptEndFocus: noop, syncRequestedPromptEndFocus: noop },
      "features/composer/selected-skills.js": { renderSelectedSkills: noop },
      "features/composer/skill-catalog.js": { setSelectedSkills: noop },
      "features/composer/scheduled-state.js": { setSelectedScheduledAt: noop },
      "features/composer/scheduled-message.js": { reloadScheduledMessages: () => { timeline.push("scheduledMessages"); } },
      "features/quotes/render.js": { closeQuotePreviewPopover: noop },
      "features/quotes/toolbar.js": { dismissQuoteSelectionOverlays: noop },
      "features/conversation/compaction.js": { reconcileCompaction: noop },
      "features/conversation/event-sync.js": { setPendingOpenReadVersion: noop },
      "features/conversation/history-state.js": { clearThreadInlineError: noop, setRecentHistoryPage: noop },
      "features/conversation/history-view.js": { restoreTranscript: () => null, syncMessagesEmptyState: noop },
      "features/conversation/history.js": { historyPlaceholder: () => ({}) },
      "features/conversation/live-store.js": { removeLiveThreadStore: noop },
      "features/conversation/receipt-registry.js": { syncReceiptSelection: noop },
      "features/conversation/selection-state.js": {
        relatedReturnTranscript: null, relatedSelectionVersion: 1, selectedThreadProjectId: () => null,
        selectionController: null, setRelatedReturnTranscript: noop,
        setRelatedSelectionVersion: v => v, setSuppressAutomaticNewChat: noop,
        syncNewChatHash: noop, syncThreadHash: noop, welcomeNode: () => ({}),
      },
      "features/conversation/transcript.js": {
        rememberTranscript: opts => { timeline.push(["rememberTranscript", opts?.deferPersist]); },
        resetMessages: noop,
      },
      "features/goal/state.js": { setSelectedGoal: noop, stopGoalLiveTimer: noop, stopGoalLiveTimerFor: noop },
      "features/messages/message-edit.js": { cancelMessageEdit: noop },
      "features/messages/user-content.js": { markVisibleThreadRead: asyncNoop },
      "features/queue/queue.js": { applyQueueRead: noop },
      "features/queue/sent-display.js": { settleSentMessageDisplays: noop },
      "features/queue/state.js": { setEditingQueuedMessage: noop, setPendingSteer: noop },
      "features/session/capabilities.js": {
        antigravityThreadId: () => false, anyBackendConnected: () => true, backendAvailable: () => true,
        claudeThreadId: () => false, isActiveThread: () => false, normalizeRelatedView: () => null,
        privateInputScope: () => "scope-1", validRelatedThreadId: () => true,
      },
      "features/session/connection-state.js": { stream: { readyState: 1 }, streamBackoff: 0, streamRetry: null },
      "features/session/connection.js": { setConnection: noop, syncConnectionForActiveBackend: noop },
      "features/session/instances.js": { creationLocationText: () => "", newChatBackendOptions: () => [], threadLocation: item => item?.cwd || "" },
      "features/session/related-state.js": {
        relatedMenuTimer: null, relatedNavigationOwner: "nav", relatedSessionView: null,
        setRelatedBackPending: noop, setRelatedMenuTimer: noop, setRelatedSessionView: noop,
        sideCreationHistoryKey: "k", sideCreationView: null,
      },
      "features/session/related.js": {
        animateRelatedSessionExit: asyncNoop, dismissSideCreation: noop, finishRelatedSessionExit: noop,
        prepareRelatedSessionExit: () => null, relatedViewForThread: () => null,
        sideThreadExpired: () => false, syncRelatedSessionLayout: noop,
      },
      "features/session/side-panel.js": { requestSideComposerFocus: noop, syncRequestedSideInput: noop },
      "features/session/thread-cache.js": {
        cachedReadingPosition: () => ({}), currentThreadDisplay: () => null,
        discardPersistentThreadDisplay: noop, optionalCachedRead: task => task,
        persistentThreadDisplayAllowed: () => true, readScope: "scope-1",
        rememberReadingPosition: noop, threadEphemeralState: () => false,
      },
      "features/session/thread-display.js": { rememberThreadDisplay: noop },
      "features/shell-state.js": {
        closeMobileSidebar: noop, messagesWidthAnchor: null,
        sessionMenu: { close: noop, isSuspended: () => false, resume: noop },
        sessionTools: { updateContext: noop },
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
      "features/sidebar/thread-deletion.js": { applyThreadDeletion: noop },
      "features/approval-requests.js": { mergeBlockingRequestsRead: noop },
      "features/approval-state.js": { blockingRequestState: () => ({ generation: 1 }) },
    },
    async loader => {
      const [paneRegistry, selectionMod] = await Promise.all([
        loader.importModule("core/pane-registry.js"),
        loader.importModule("features/conversation/selection.js"),
      ]);
      const paneState = {
        threadId: "t-old",
        creating: false,
        thread: { id: "t-old", title: "旧会话" },
        turns: new Map(),
        bindingEpoch: 1,
        bindingToken: "tok-0",
        historyInitialized: false,
        historyLoading: false,
        tokenUsageVersion: 1,
        fastModeVersion: 1,
        goalVersion: 1,
        queueVersion: 1,
        notifiedTokenUsage: null,
        notifiedGoal: null,
        notifiedQueue: null,
        queueSnapshotVersion: null,
      };
      const mainPane = {
        id: "main",
        mode: "main",
        disposed: false,
        state: paneState,
        refs: { projectSelectSlot: nodes.get("#project-select-slot") },
        get threadId() { return paneState.threadId; },
        get bindingEpoch() { return paneState.bindingEpoch; },
        rebind({ threadId, creating, initialThread }) {
          paneState.threadId = threadId;
          paneState.creating = creating === true;
          paneState.thread = initialThread || null;
          paneState.bindingEpoch += 1;
          paneState.bindingToken = `tok-${paneState.bindingEpoch}`;
          return { bindingEpoch: paneState.bindingEpoch, bindingToken: paneState.bindingToken, threadId };
        },
        resetNotifiedSnapshots: noop,
        abortReads: noop,
        reloadThread() {
          timeline.push("history");
          timeline.push("/api/read/thread");
          return Promise.resolve({ ok: true, thread: { id: "t-target", title: "目标会话", cwd: "/repo" } });
        },
      };
      paneRegistry.registerMainConversationPane(mainPane);

      const switching = selectionMod.selectThread("t-target");
      // 此时 50ms IDB 尚未完成，但侧栏高亮、标题与核心读取必须已经同步发出！
      assert.equal(nodes.get("#thread-title").textContent, "目标会话", "未等 50ms IDB 就应立即展示摘要标题");
      assert.ok(timeline.includes("renderSidebar"), "未等 50ms IDB 就应立即高亮目标侧栏行");
      assert.ok(timeline.indexOf("history") < timeline.indexOf("updateComposer"), "核心 history 须抢先于 updateComposer 辅助请求发出");
      assert.ok(timeline.indexOf("/api/read/thread") < timeline.indexOf("updateComposer"), "核心 thread 须抢先于 updateComposer 辅助请求发出");
      assert.deepEqual(timeline[0], ["rememberTranscript", true], "切会话须以 deferPersist: true 延后旧会话重型落盘");
      releaseDiskRead(null);
      await switching;
    },
    { globals: { document: { hidden: false }, EventSource: { OPEN: 1, CONNECTING: 0 } } }
  );

  // 3) 页面离页/隐藏态保护：loadSidebar 在 pageLeaving 时短路，startConnectionPoll 在 document.hidden 时不发轮询。
  let sidebarApiCalls = 0, sessionPollCalls = 0;
  await withHarnessMocks(
    {
      "ui/dom.js": { $: () => null, button: () => ({}), element: () => ({}) },
      "ui/clipboard.js": { copyText: asyncNoop },
      "ui/icons.js": { icon: () => ({}) },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": { activePopup: null, closePopup: noop, fitPopup: noop, openPopup: noop, renderPopup: noop, togglePopup: noop },
      "ui/select.js": { setSelectOptions: noop },
      "core/actions.js": { mutate: asyncNoop, reloadThread: asyncNoop, selectThread: asyncNoop },
      "core/pane-registry.js": { getMainConversationPane: () => null, getMainPaneRef: () => null, readMainSessionState: () => ({}) },
      "core/state.js": { getConnected: () => true, getPageLeaving: () => true, session: { device: { id: "dev-1" } }, setSidebar: noop, getSidebar: () => null },
      "core/util.js": { randomId: () => "id-1" },
      "features/api.js": { api: () => { sidebarApiCalls++; return Promise.resolve({}); }, promoteReadPriority: noop },
      "features/appearance/theme.js": { appearance: { projectThreadLimit: 5 } },
      "features/composer/creation-state.js": { newChatProjectOptions: () => [] },
      "features/composer/drafts.js": { threadHasUnsentDraft: () => false },
      "features/composer/new-chat.js": { changeCreationProject: noop },
      "features/conversation/selection-state.js": { selectionController: null },
      "features/conversation/selection.js": { startNewChat: noop },
      "features/messages/user-content.js": { markVisibleThreadRead: asyncNoop },
      "features/session/capabilities.js": {
        antigravityThreadId: () => false, anyBackendConnected: () => true,
        claudeThreadId: () => false, isActiveThread: () => false, privateInputScope: () => "scope",
      },
      "features/session/connection-state.js": { foregroundReadGeneration: 0, initialAuthenticationRequired: false, recordRuntimeDiagnostic: noop },
      "features/session/instances.js": { enabledInstanceIds: () => [] },
      "features/session/open-in.js": { applicationIcon: () => ({}), projectOpenInExplorer: () => null, threadOpenInMenu: () => [] },
      "features/session/related-state.js": { relatedSessionView: null, syncSideThreadUnread: noop },
      "features/session/thread-cache.js": { cacheDisplayData: noop, sidebarSnapshot: v => v },
      "features/sidebar/actions.js": {
        bindSidebarRowMenu: noop, changeSidebar: asyncNoop, filterSideThreadSidebar: noop,
        hasPendingRecentPrioritySort: () => false, independentThreadWindowAvailable: () => false,
        openIndependentThreadWindow: noop, renameSidebarThread: asyncNoop, restoreSidebarPreferences: noop,
        rowMenu: () => ({}), setLazyRowMenuOptions: noop, setRecentPrioritySort: asyncNoop,
        sidebarBusy: false, sidebarFilters: {}, toggleRecentPinnedVisible: asyncNoop,
      },
      "features/settings/shared-state.js": { sharedSettingsState: { ready: false, settings: { sidebar: {} } } },
      "features/sidebar/deletion-state.js": {
        filterDeletedSidebar: noop, threadDeletionChecks: new Set(),
        threadDeletionKey: id => id, threadDeletions: new Map(),
      },
      "features/sidebar/filters.js": { projectTypeVisible: () => true, renderSessionFilter: noop, sessionTypeVisible: () => true },
      "features/sidebar/list-state.js": {
        cancelSidebarClearableRetry: noop, clientUnreadBadgeRequest: null, clientUnreadBadgeTimer: null,
        clientUnreadThreadCount: () => 0, collapsed: new Set(), collapsedSidebarSections: new Set(),
        markSidebarThreadReadLocally: noop, mergeIncompleteSidebar: (_p, c) => c,
        projectVisibleThreadCounts: new Map(), recentLimit: 20, search: "",
        setClientUnreadBadgeRequest: noop, setClientUnreadBadgeTimer: noop, setRecentLimit: noop,
        setSidebarFilterDeviceId: noop, setSidebarRequest: noop, setSidebarVersion: noop,
        sidebarAttentionState: () => "idle", sidebarClearableRetryState: { attempts: 0, timer: null },
        sidebarDeferredReadRefreshIds: new Set(), sidebarFilterDeviceId: null,
        sidebarPriorityRefreshSuppressions: new Set(), sidebarReadRefreshSuppressions: new Set(),
        sidebarRecentDateGroups: () => [], sidebarRequest: null, sidebarSideActiveQueues: new Map(),
        sidebarTimestamp: () => 0, sidebarUpdatedAt: () => 0, sidebarVersion: 0,
      },
      "features/sidebar/selected-thread-reconcile.js": { createSelectedThreadReconciler: () => noop },
      "features/sidebar/thread-deletion.js": { checkThreadDeletion: asyncNoop, deleteSidebarThread: asyncNoop, threadDeletionConflict: () => false },
      "session-id-copy.js": { copySessionId: asyncNoop, formatSessionIdForCopy: id => id },
      "session-status.js": { sessionStatusPresentation: () => ({ state: "idle", label: "" }) },
    },
    async loader => {
      const { loadSidebar } = await loader.importModule("features/sidebar/list.js");
      await loadSidebar();
      assert.equal(sidebarApiCalls, 0, "页面离开时 loadSidebar 必须直接短路");
    },
    { globals: { document: { hidden: false } } }
  );

  const pollIntervals = [];
  let pollVer = 1;
  let pollPending = null;
  await withHarnessMocks(
    {
      "attachments.js": { closeActiveMediaPreviews: noop },
      "channels.js": { clearRemoteChannels: noop },
      "events-client.js": { createRemoteEventStream: () => ({}), sharedEventsAvailable: () => false },
      "markdown.js": { warmMarkdownRenderer: asyncNoop },
      "platform.js": { postPlatformMessage: noop },
      "recovery-store.js": { recoveryStorageMessage: e => String(e) },
      "ui/dom.js": { $: () => null },
      "ui/notice.js": { notice: noop },
      "core/actions.js": {
        loadModels: asyncNoop, loadSidebar: asyncNoop, receive: noop, renderApprovals: noop,
        renderSidebar: noop, resolvePending: asyncNoop, shell: noop, showWelcome: noop,
        syncSharedSettings: asyncNoop, updateComposer: noop,
      },
      "core/pane-registry.js": {
        abortAllPaneReads: noop, disposeAllConversationPanes: noop, getMainConversationPane: () => null,
        getMainPaneRef: () => null, notifySidePanesConnectionChanged: noop,
        notifySidePanesVisibilityChanged: noop, readMainSessionState: () => ({}),
      },
      "core/state.js": {
        getConnected: () => true, getNativeConnectionVersion: () => 1, getPageLeaving: () => false,
        session: { device: { id: "dev-1" } }, setConnected: noop, setPageLeaving: noop,
        setSession: noop, setSidebar: noop, setTransportConnected: noop, getSidebar: () => null,
      },
      "core/stores.js": { recoveryStore: {} },
      "features/approval-deck.js": { cancelAllQuestionAutoAdvance: noop },
      "features/approval-requests.js": { recoverQuestionReceipts: asyncNoop },
      "features/approval-state.js": { disconnectApprovalResizeObserver: noop },
      "features/composer/claude-usage.js": { resetClaudeUsage: noop },
      "features/composer/draft-restore.js": { clearPrivateInputs: noop, restorePrivateInputs: asyncNoop },
      "features/composer/drafts.js": { recoveryGeneration: 0, rememberDraft: noop, restoreSmallInputRecoveries: asyncNoop },
      "features/composer/metrics.js": { closeContextUsageTip: noop, resetComposerMetrics: noop },
      "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop, retireScheduledMessageRead: noop },
      "features/composer/send-state.js": { clearPendingFeedbackTimer: noop },
      "features/composer/skill-catalog.js": { stopCatalogRefresh: noop },
      "features/composer/skills.js": { refreshCachedCatalogs: asyncNoop, refreshSkillCatalog: asyncNoop },
      "features/conversation/history-state.js": { clearAllThreadInlineErrors: noop, syncHistoryButtons: noop },
      "features/conversation/live-store.js": { markLiveThreadStale: noop },
      "features/conversation/receipt-registry.js": { allReceipts: () => [], stopReceiptChecks: noop },
      "features/conversation/selection-state.js": { selectionController: null, setSelectionController: noop, suppressAutomaticNewChat: false },
      "features/conversation/selection.js": { selectedThreadReadIncomplete: () => false },
      "features/conversation/transcript.js": { flushPendingTranscriptPersists: asyncNoop, rememberTranscript: noop, resetMessages: noop },
      "features/goal/composer.js": { restoreGoalComposerDrafts: asyncNoop },
      "features/goal/state.js": { stopGoalLiveTimer: noop },
      "features/messages/activity-state.js": { stopActivityTimer: noop },
      "features/messages/media-state.js": { abortMessageImageRefreshes: noop },
      "features/notifications.js": { drainPendingNotificationOpen: asyncNoop, setPendingNotificationOpen: noop },
      "features/queue/queue.js": { finishQueueDrag: noop },
      "features/session/capabilities.js": { backendAvailable: () => true, privateInputScope: () => "scope" },
      "features/session/connection-state.js": {
        cancelConnectionProbe: noop, cancelPendingNetworkProbeTimer: noop, clearNetworkAuthority: noop,
        connecting: null, connectionCycleVersion: 1, connectionErrorMessage: () => "",
        connectionFastProbeStep: 0, connectionFastProbeTimer: null, connectionOfflinePending: false,
        get connectionPollPending() { return pollPending; },
        get connectionPollVersion() { return pollVer; },
        connectionReconnecting: false, connectionRecoveryRequest: null,
        foregroundReadGeneration: 0, foregroundReadsRetired: false, initialAuthenticationRequired: false,
        isNetworkOnline: () => true, networkAuthority: { generation: 0 }, noteHttpNetworkReachable: noop,
        recordRuntimeDiagnostic: noop, refreshAll: asyncNoop, refreshTimer: null,
        renderConnectionIndicator: noop, sessionRecoveryReads: new Set(), sessionRequest: null,
        setAuthenticationRequired: noop, setConnecting: noop, setConnectionFastProbeStep: noop,
        setConnectionFastProbeTimer: noop,
        setConnectionPollPending: v => (pollPending = v),
        setConnectionPollVersion: v => (pollVer = v),
        setConnectionRecoveryRequest: noop, setConnectionWasReconnectingBeforeHide: noop,
        setForegroundReadGeneration: noop, setForegroundReadsRetired: noop,
        setRefreshRequest: noop, setRefreshTimer: noop, setSidebarTimer: noop,
        setStream: noop, setStreamBackoff: noop, setStreamRetry: noop,
        sidebarTimer: null, stream: { readyState: 1 }, streamBackoff: 0, streamRetry: null,
        withRecoveryErrorSilence: fn => fn(),
      },
      "features/session/connection.js": {
        beginConnectionGrace: () => false, clearConnectionGrace: noop,
        CONNECTION_FLUCTUATION_GRACE_MS: 6000, CONNECTION_OFFLINE_GRACE_MS: 6000,
        readConnectionSession: () => { sessionPollCalls++; return Promise.resolve({}); },
        setConnection: noop, syncConnectionState: noop,
      },
      "features/session/instance-catalog.js": { loadSessionInstances: asyncNoop },
      "features/session/instances.js": { availableSessionInstances: () => [], sessionInstanceEnabled: () => true },
      "features/session/related-state.js": { stopRelatedSessionTimers: noop },
      "features/session/related.js": { resetRelatedSessions: noop },
      "features/session/side-panel.js": { applyWorkspaceWindowMode: noop, installSessionWindowTitleSync: noop, syncSideThreadPresence: noop },
      "features/session/thread-cache.js": { rememberReadingPosition: noop, warmCachedModelCatalogs: asyncNoop },
      "features/session/thread-display.js": { prefetchReadViews: asyncNoop, restoreReadViews: asyncNoop },
      "features/shell-state.js": { sessionMenu: null, sessionTools: null, setSessionTools: noop },
      "features/local-files.js": { cancelPendingFileContextMenu: noop, invalidateFileMenuCapabilities: noop },
      "features/sidebar/actions.js": { setSidebarPreferenceScope: noop },
      "features/sidebar/list-state.js": {
        cancelSidebarClearableRetry: noop, setSidebarRequest: noop, setSidebarVersion: noop,
        sidebarDeferredReadRefreshIds: new Set(), sidebarReadRefreshSuppressions: new Set(),
        sidebarRequest: null, sidebarVersion: 0,
      },
      "features/sidebar/list.js": { stopClientUnreadBadgePolling: noop },
    },
    async loader => {
      const { startConnectionPoll, stopConnectionPoll } = await loader.importModule("features/session/lifecycle.js");
      startConnectionPoll("dev-1");
      assert.equal(pollIntervals.length, 1);
      await pollIntervals[0]();
      assert.equal(sessionPollCalls, 0, "页面后台时不得发起 15s /api/session 轮询");
      stopConnectionPoll();
    },
    {
      globals: {
        document: { hidden: true, documentElement: { dataset: {} } },
        EventSource: { OPEN: 1, CONNECTING: 0, CLOSED: 2 },
        setInterval: fn => { pollIntervals.push(fn); return pollIntervals.length; },
        clearInterval: noop,
      },
    }
  );

  // 4) session-menu.js：切换主会话时立即 abort 旧主会话挂起的 loadRelatedThreads 请求。
  let activeThread = "main-a";
  const receivedSignals = [];
  const makeMiniEl = (tag = "div") => ({
    tagName: tag.toUpperCase(), className: "", hidden: false, disabled: false, isConnected: true,
    dataset: {}, style: {}, children: [],
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    setAttribute: noop, getAttribute: () => null, removeAttribute: noop,
    addEventListener: noop, removeEventListener: noop,
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = [...items]; },
    contains: () => false, closest: () => null, remove: noop,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 30, width: 100, height: 30 }),
  });
  await withHarnessMocks(
    {
      "platform.js": { isAndroidContainer: () => false },
      "ui/position.js": { menuHorizontalLeft: () => 0 },
      "ui/icons.js": { icon: () => makeMiniEl("span") },
      "format.js": { formatDurationMs: () => "1s" },
      "session-status.js": { normalizeSessionStatus: () => null, sessionStatusPresentation: () => ({ state: "idle", label: "" }) },
      "background-tasks.js": { backgroundTaskCount: () => null, normalizeBackgroundTasks: () => [], updateSessionMenuAria: noop },
    },
    async loader => {
      const { mountSessionMenu } = await loader.importModule("session-menu.js");
      const menuApi = mountSessionMenu({
        trigger: makeMiniEl("button"),
        getContext: () => ({
          deviceId: "dev", cacheScope: "scope", threadId: activeThread, connected: true,
          subagentsEnabled: true, sideThreadsEnabled: true, relatedScope: "dev:1"
        }),
        load: (tid, signal) => new Promise(() => { receivedSignals.push({ tid, signal }); }),
        openChanges: noop, openFiles: noop, openBrowser: noop,
      });
      menuApi.updateContext();
      await Promise.resolve();
      assert.equal(receivedSignals.length, 1);
      assert.equal(receivedSignals[0].tid, "main-a");
      assert.equal(receivedSignals[0].signal.aborted, false);
      activeThread = "main-b";
      menuApi.updateContext();
      await Promise.resolve();
      assert.equal(receivedSignals[0].signal.aborted, true, "切换到 main-b 时必须中止 main-a 挂起的 relatedThreads 请求");
      assert.equal(receivedSignals[1].tid, "main-b");
      activeThread = "main-a";
      menuApi.updateContext();
      await Promise.resolve();
      assert.equal(receivedSignals[1].signal.aborted, true, "切回 main-a 时必须中止 main-b 挂起的请求");
      assert.equal(receivedSignals.length, 3, "被中止的 main-a 必须恢复 dirty，切回后立即重拉");
      assert.equal(receivedSignals[2].tid, "main-a");
      menuApi.dispose();
      assert.equal(receivedSignals[2].signal.aborted, true, "dispose 时必须中止剩余在途 relatedThreads 请求");
    },
    {
      globals: {
        window: { addEventListener: noop, removeEventListener: noop, innerWidth: 1200, innerHeight: 800 },
        document: {
          body: makeMiniEl("body"), hidden: false, activeElement: null,
          createElement: tag => makeMiniEl(tag), addEventListener: noop, removeEventListener: noop,
          querySelector: () => null, querySelectorAll: () => [],
        },
        matchMedia: () => ({ matches: false }),
        setInterval: () => 1, clearInterval: noop, setTimeout: () => 1, clearTimeout: noop,
      },
    }
  );
});


test("统一请求调度器与 WS 只读快车道：P0 抢占让路、在途去重隔离取消、Read-Over-WS 复用与断连自动降级 HTTP", async () => {
  const scheduler = await import("../../assets/harness/core/request-scheduler.js");
  scheduler.resetRequestSchedulerForTests();

  // 1) 同参只读在途去重：A/B 共享一次底层执行，A 取消不误杀 B，全员取消才中止底层。
  let execCount = 0;
  let underlyingAborted = false;
  let releaseExec;
  const runDeduped = (signal) => scheduler.runScheduledRequest({
    priority: scheduler.REQUEST_PRIORITY.P1,
    dedupeKey: "dev:/api/read/models:{}",
    signal,
    run: (sharedSignal) => {
      execCount++;
      sharedSignal?.addEventListener("abort", () => { underlyingAborted = true; });
      return new Promise(resolve => { releaseExec = () => resolve({ ok: true, models: ["a"] }); });
    }
  });
  const acA = new AbortController();
  const acB = new AbortController();
  const pA = runDeduped(acA.signal);
  const pB = runDeduped(acB.signal);
  assert.equal(execCount, 1, "同参数只读请求在途必须去重合并为 1 次执行");
  acA.abort();
  await assert.rejects(pA, err => err?.name === "AbortError");
  assert.equal(underlyingAborted, false, "仅单个调用方取消不得误杀其他共享调用方");
  releaseExec();
  assert.deepEqual(await pB, { ok: true, models: ["a"] });

  // 全员取消应中止底层请求。
  let allAborted = false;
  const acC = new AbortController();
  const pC = scheduler.runScheduledRequest({
    priority: scheduler.REQUEST_PRIORITY.P2,
    dedupeKey: "dev:/api/read/skills:{}",
    signal: acC.signal,
    run: (sharedSignal) => new Promise((_resolve, reject) => {
      sharedSignal?.addEventListener("abort", () => { allAborted = true; reject(Object.assign(new Error("aborted"), { name: "AbortError" })); });
    })
  });
  acC.abort();
  await assert.rejects(pC, err => err?.name === "AbortError");
  assert.equal(allAborted, true, "全部订阅者取消后必须中止底层共享请求");

  // 2) HTTP 并发预算：辅助请求并发上限 <= 2（侧边 iframe <= 1），P0 在途时 P2 让路。
  const started = [];
  const gates = [];
  const startHttp = (label, priority, isSidePanel = false) => scheduler.runScheduledRequest({
    priority,
    isSidePanel,
    run: async (_sig, acquireSlot) => {
      const release = await acquireSlot();
      started.push(label);
      try {
        await new Promise(resolve => gates.push(resolve));
      } finally {
        release();
      }
    }
  });
  const p0 = startHttp("p0", scheduler.REQUEST_PRIORITY.P0);
  const p2a = startHttp("p2a", scheduler.REQUEST_PRIORITY.P2);
  const p1a = startHttp("p1a", scheduler.REQUEST_PRIORITY.P1);
  const p1b = startHttp("p1b", scheduler.REQUEST_PRIORITY.P1);
  const p1c = startHttp("p1c", scheduler.REQUEST_PRIORITY.P1);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(started.includes("p0"), true, "P0 必须立即直通放行");
  assert.equal(started.includes("p2a"), false, "P0 在途让路窗口内 P2 不得抢占槽位");
  assert.equal(started.filter(x => x.startsWith("p1")).length, 2, "辅助 HTTP 并发上限必须严格 <= 2");
  while (gates.length) gates.shift()();
  await Promise.resolve(); await Promise.resolve();
  while (gates.length) gates.shift()();
  await Promise.all([p0, p2a, p1a, p1b, p1c]);
  assert.equal(started.includes("p2a"), true, "P0 释放后 P2 必须正常恢复执行");
  scheduler.resetRequestSchedulerForTests();

  // 3) channels.js Read-Over-WS：复用活跃 socket 发 rpc 帧、收到 rpcResult 精准返回且不污染事件流、取消发 rpcCancel、断连带 wsTransportUnavailable。
  const sentFrames = [];
  const deliveredEvents = [];
  let createdSocket = null;
  class FakeWebSocket {
    constructor(url) {
      this.url = String(url);
      this.readyState = 0;
      createdSocket = this;
    }
    send(data) { sentFrames.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
    addEventListener() {}
  }
  const origWs = globalThis.WebSocket;
  const origLoc = globalThis.location;
  globalThis.WebSocket = FakeWebSocket;
  globalThis.location = { origin: "http://127.0.0.1:45223", pathname: "/" };
  try {
    const channels = await import("../../assets/harness/channels.js");
    const stream = channels.createChannelEventStream();
    stream.onmessage = e => deliveredEvents.push(JSON.parse(e.data));
    await Promise.resolve();
    assert.ok(createdSocket, "应建立 /api/events/ws 连接");
    createdSocket.readyState = 1;
    createdSocket.onopen();

    // 正常并发读经 WS 返回，且不进入事件流。
    const rpcPromise = channels.requestReadOverWs("thread", { threadId: "t-1" });
    assert.equal(sentFrames.length, 1);
    assert.equal(sentFrames[0].type, "rpc");
    assert.equal(sentFrames[0].action, "thread");
    const reqId = sentFrames[0].id;
    createdSocket.onmessage({
      data: JSON.stringify({ method: "remote/rpcResult", id: reqId, status: 200, body: { ok: true, thread: { id: "t-1" } } })
    });
    const res = await rpcPromise;
    assert.equal(res.status, 200);
    assert.equal(res.body.thread.id, "t-1");
    assert.equal(deliveredEvents.length, 0, "remote/rpcResult 不得进入业务事件流");

    // 取消时发送 rpcCancel 帧。
    const cancelAc = new AbortController();
    const canceledRpc = channels.requestReadOverWs("history", { threadId: "t-1" }, cancelAc.signal);
    const cancelId = sentFrames[1].id;
    cancelAc.abort();
    await assert.rejects(canceledRpc, err => err?.name === "AbortError");
    assert.deepEqual(sentFrames[2], { type: "rpcCancel", id: cancelId });

    // 断连时在途 RPC 返回 wsTransportUnavailable，便于上层无感降级 HTTP。
    const dropRpc = channels.requestReadOverWs("sidebar", {});
    createdSocket.onclose({ code: 1006, wasClean: false });
    await assert.rejects(dropRpc, err => err?.wsTransportUnavailable === true);
    assert.equal(await channels.requestReadOverWs("sidebar", {}), null, "断连后应直接返回 null 触发 HTTP 降级");
    stream.close();
  } finally {
    globalThis.WebSocket = origWs;
    globalThis.location = origLoc;
  }
});


test("首轮加固：调度器优先级提升、多订阅方深拷贝隔离、SharedWorker WS 桥接与 api 413/次通道降级", async () => {
  const scheduler = await import("../../assets/harness/core/request-scheduler.js");
  scheduler.resetRequestSchedulerForTests();

  // 1) 在途去重优先级提升：P3 正在排队等待槽位，随后 P0 命中同一 dedupeKey 立即升格放行。
  const blockers = [];
  const holdAux = () => scheduler.runScheduledRequest({
    priority: scheduler.REQUEST_PRIORITY.P1,
    run: async (_sig, acquireSlot) => {
      const release = await acquireSlot();
      try { await new Promise(resolve => blockers.push(resolve)); }
      finally { release(); }
    }
  });
  const h1 = holdAux();
  const h2 = holdAux();
  await Promise.resolve(); await Promise.resolve();
  let promotedStarted = false;
  let releasePromoted;
  const pSlow = scheduler.runScheduledRequest({
    priority: scheduler.REQUEST_PRIORITY.P3,
    dedupeKey: "dev:/api/read/models:{}",
    run: async (_sig, acquireSlot) => {
      const release = await acquireSlot();
      promotedStarted = true;
      try {
        return await new Promise(resolve => { releasePromoted = () => resolve({ ok: true, items: [{ id: "m1" }] }); });
      } finally {
        release();
      }
    }
  });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(promotedStarted, false, "2 个辅助槽位占满时 P3 必须处于排队状态");
  const pFast = scheduler.runScheduledRequest({
    priority: scheduler.REQUEST_PRIORITY.P0,
    dedupeKey: "dev:/api/read/models:{}",
    run: () => { throw new Error("命中去重不应重复执行 run"); }
  });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(promotedStarted, true, "更高优先级 P0 命中去重后必须立即将排队中的请求升格放行");

  // 2) 多订阅方可变响应隔离：一方原地改写数组/对象，不得污染同批其他订阅方。
  releasePromoted();
  const [resSlow, resFast] = await Promise.all([pSlow, pFast]);
  resSlow.items.push({ id: "mutated-by-caller-1" });
  assert.deepEqual(resFast.items, [{ id: "m1" }], "同批在途去重订阅方必须获得隔离副本");
  while (blockers.length) blockers.shift()();
  await Promise.all([h1, h2]);
  scheduler.resetRequestSchedulerForTests();

  // 3) SharedWorker Read-Over-WS 桥接注册与撤销。
  const channels = await import("../../assets/harness/channels.js");
  const bridgedCalls = [];
  const unregister = channels.setReadOverWsBridge(async (action, payload) => {
    bridgedCalls.push({ action, payload });
    return { method: "remote/rpcResult", id: "w1", status: 200, body: { ok: true, via: "bridge" }, secondaryChannel: false };
  });
  const bridgedRes = await channels.requestReadOverWs("models", { backend: "codex" });
  assert.equal(bridgedRes.body.via, "bridge");
  assert.equal(bridgedCalls.length, 1);
  unregister();
  assert.equal(await channels.requestReadOverWs("models", {}), null, "撤销桥接后应回落 HTTP");

  // 4) api.js 集成：413 wsPayloadTooLarge、次通道 401 降级、harnessDiagnostics 走 HTTP 与写操作 mutationEpoch 隔离。
  const httpCalls = [];
  const wsCalls = [];
  const unavailableOrigins = [];
  let authRequiredCount = 0;
  let nextWsReply = null;
  await withMockedApi(
    {
      scheduler,
      session: { device: { id: "dev-1", createdAtMs: 100 } },
      currentChannelMeasurements: () => [
        { origin: "http://127.0.0.1:45223", status: "ready", milliseconds: 20 },
        { origin: "https://alt.shares.zrok.io", status: "ready", milliseconds: 5 },
      ],
      markMessageChannelUnavailable: origin => unavailableOrigins.push(origin),
      requireAuthentication: () => { authRequiredCount += 1; },
      requestReadOverWs: async (action, payload) => {
        wsCalls.push({ action, payload });
        return typeof nextWsReply === "function" ? nextWsReply(action, payload) : nextWsReply;
      },
      requestRemote: async (path, options, consume, measurementsArg) => {
        httpCalls.push({ path, body: options.body, measurements: measurementsArg });
        return consume({
          ok: true,
          status: 200,
          headers: new Headers({ "Content-Type": "application/json" }),
          json: async () => path.startsWith("/api/receipts/")
            ? { requestId: path.slice("/api/receipts/".length), state: "completed", result: { ok: true } }
            : { ok: true, via: "http", path }
        });
      },
    },
    async ({ api }) => {
      // 4a) 413 wsPayloadTooLarge 静默降级 HTTP，不抛错。
      nextWsReply = { status: 413, body: { ok: false, wsPayloadTooLarge: true }, origin: "http://127.0.0.1:45223", secondaryChannel: false };
      const largeRes = await api("/api/read/history", { threadId: "t-big" });
      assert.equal(largeRes.via, "http", "413 wsPayloadTooLarge 必须无感回落 gzip HTTP");
      assert.equal(unavailableOrigins.length, 0, "413 大包降级不得误判通道故障");

      // 4b) 第二通道 WS 401 须标记该源不可用并带着标脏后的 measurements 回落 HTTP，绝不能误登出。
      nextWsReply = { status: 401, body: { ok: false, message: "secondary expired" }, origin: "https://alt.shares.zrok.io", secondaryChannel: true };
      const secRes = await api("/api/read/thread", { threadId: "t-sec" });
      assert.equal(secRes.via, "http");
      assert.deepEqual(unavailableOrigins, ["https://alt.shares.zrok.io"]);
      assert.equal(authRequiredCount, 0, "第二通道 401 不得触发主页面登出");
      const fallbackMeasurements = httpCalls.at(-1).measurements;
      assert.equal(
        fallbackMeasurements.find(m => m.origin === "https://alt.shares.zrok.io")?.status,
        "unavailable",
        "回落 HTTP 时须传入已显式标脏次通道的新测量快照，防止再选到刚 401 的次通道"
      );

      // 4b-2) 下游模型 CLI 未登录（424 / backendAuthRequired）绝不能触发 Elves 设备退出或标脏次通道。
      unavailableOrigins.length = 0;
      httpCalls.length = 0;
      nextWsReply = {
        status: 424,
        body: { ok: false, message: "Authentication required", backendAuthRequired: true, notSent: true },
        origin: "http://127.0.0.1:45223",
        secondaryChannel: false
      };
      await assert.rejects(
        () => api("/api/read/skills", { backend: "antigravity", instanceId: "antigravity:wsl:test" }),
        err => err?.code === 424 && err?.backendAuthRequired === true
      );
      assert.equal(authRequiredCount, 0, "424 下游 CLI 未登录不得触发主页面登出");
      assert.equal(unavailableOrigins.length, 0, "424 下游 CLI 未登录不得标脏通道");

      nextWsReply = {
        status: 401,
        body: { ok: false, message: "Authentication required", backendAuthRequired: true, notSent: true },
        origin: "http://127.0.0.1:45223",
        secondaryChannel: false
      };
      await assert.rejects(
        () => api("/api/read/models", { backend: "antigravity", instanceId: "antigravity:wsl:test" }),
        err => err?.code === 401 && err?.backendAuthRequired === true
      );
      assert.equal(authRequiredCount, 0, "带 backendAuthRequired 标记的 401 纵深防线不得触发主页面登出");

      nextWsReply = {
        status: 401,
        body: { ok: false, message: "设备授权已撤销或过期" },
        origin: "http://127.0.0.1:45223",
        secondaryChannel: false
      };
      await assert.rejects(
        () => api("/api/read/models", { backend: "codex" }),
        err => err?.code === 401 && !err?.backendAuthRequired
      );
      assert.equal(authRequiredCount, 1, "真正的 Elves 设备授权 401 仍必须触发主页面重新登录");

      // 4c) harnessDiagnostics 不走 WS 直走 HTTP；只读 /api/settings/permissions 不推进 epoch，回执完成推进 epoch。
      wsCalls.length = 0;
      httpCalls.length = 0;
      nextWsReply = { status: 200, body: { ok: true, via: "ws" } };
      const diagRes = await api("/api/read/harnessDiagnostics", {});
      assert.equal(diagRes.via, "http");
      assert.equal(wsCalls.length, 0, "harnessDiagnostics 必须绕过 WS 直走 HTTP");
      const epochBeforeSettings = scheduler.getReadMutationEpoch();
      await api("/api/settings/permissions", { instanceId: "codex:local" });
      assert.equal(scheduler.getReadMutationEpoch(), epochBeforeSettings, "只读 settings 查询不应无谓推进 mutationEpoch");
      await api("/api/receipts/req-done-1");
      assert.ok(scheduler.getReadMutationEpoch() > epochBeforeSettings, "异步回执进入终态后必须推进 mutationEpoch");

      // 4d) 写操作推进 mutationEpoch：写前在途读不得被写后新读复用。
      let releaseFirstRead;
      let readExecs = 0;
      nextWsReply = () => new Promise(resolve => {
        readExecs += 1;
        const seq = readExecs;
        if (seq === 1) releaseFirstRead = () => resolve({ status: 200, body: { ok: true, version: 1 } });
        else resolve({ status: 200, body: { ok: true, version: 2 } });
      });
      const staleRead = api("/api/read/sidebar", { limit: 10 });
      await Promise.resolve();
      await api("/api/action/rename", { threadId: "t-1", title: "new" }, "req-rename-1");
      const freshRead = api("/api/read/sidebar", { limit: 10 });
      releaseFirstRead();
      assert.equal((await staleRead).version, 1);
      assert.equal((await freshRead).version, 2, "写操作后新发起的同参读不得复用到写前在途旧读");
    }
  );
  scheduler.resetRequestSchedulerForTests();
});


test("三轮深审回归：单通道 WS 应用层 504 不标脏主通道、只读 POST 异常不推 epoch、promoteReadPriority 联调升格与通道测速重置", async () => {
  const scheduler = await import("../../assets/harness/core/request-scheduler.js");
  const channels = await import("../../assets/harness/channels.js");
  scheduler.resetRequestSchedulerForTests();

  // 1) api.js 单通道 WS 返回应用层 504（body.ok === false）时直接抛错且绝不标脏唯一主通道。
  const unavailableOrigins = [];
  const httpCalls = [];
  let nextWsReply = null;
  let nextHttpReject = null;
  await withMockedApi(
    {
      scheduler,
      session: { device: { id: "dev-3", createdAtMs: 300 } },
      currentChannelMeasurements: () => [{ origin: "http://127.0.0.1:45223", status: "ready", milliseconds: 8 }],
      markMessageChannelUnavailable: origin => unavailableOrigins.push(origin),
      requestReadOverWs: async () => nextWsReply,
      requestRemote: async (path, _options, consume) => {
        httpCalls.push(path);
        if (nextHttpReject) {
          const err = nextHttpReject;
          nextHttpReject = null;
          throw err;
        }
        return consume({
          ok: true,
          status: 200,
          headers: new Headers({ "Content-Type": "application/json" }),
          json: async () => ({ ok: true, path })
        });
      },
    },
    async ({ api, promoteReadPriority }) => {
      nextWsReply = {
        status: 504,
        body: { ok: false, message: "Antigravity ACP 请求超时", notSent: true },
        origin: "http://127.0.0.1:45223",
        secondaryChannel: false
      };
      await assert.rejects(
        api("/api/read/thread", { threadId: "agy-1" }),
        err => err?.code === 504 && /Antigravity ACP 请求超时/.test(err.message)
      );
      assert.deepEqual(unavailableOrigins, [], "单通道应用层 504 严禁标记唯一主通道为 unavailable");
      assert.equal(httpCalls.length, 0, "应用层 504 不得回落 HTTP 重放");

      // 2) 只读 POST（含 instance-api read、forceReload 与被 abort 的 workspace/context）均不得误推 mutationEpoch。
      nextWsReply = null;
      const epoch0 = scheduler.getReadMutationEpoch();
      await api("/api/settings/instance-api", { instanceId: "codex:local", operation: "read" });
      await api("/api/settings/instance", { instanceId: "codex:local", section: "extra", forceReload: true });
      nextHttpReject = Object.assign(new Error("aborted"), { name: "AbortError" });
      await assert.rejects(api("/api/workspace/context", { projectId: "p1" }), err => err?.name === "AbortError");
      assert.equal(scheduler.getReadMutationEpoch(), epoch0, "只读 POST 成功或中止均不得误推进 mutationEpoch");

      // 3) promoteReadPriority 必须同步提升调度器排队中的 P3 请求至 P2，使其领先同批其他 P3 优先获得槽位。
      const blockers = [];
      const holdAux = () => scheduler.runScheduledRequest({
        priority: scheduler.REQUEST_PRIORITY.P1,
        run: async (_sig, acquireSlot) => {
          const release = await acquireSlot();
          try { await new Promise(resolve => blockers.push(resolve)); }
          finally { release(); }
        }
      });
      const b1 = holdAux();
      const b2 = holdAux();
      await Promise.resolve(); await Promise.resolve();
      const order = [];
      const p3First = scheduler.runScheduledRequest({
        priority: scheduler.REQUEST_PRIORITY.P3,
        run: async (_sig, acquireSlot) => {
          const release = await acquireSlot();
          order.push("p3-first");
          release();
        }
      });
      const promotedReq = {
        resourcePriority: "background",
        apiStarted: true,
        controller: new AbortController(),
        releasePriority: null,
      };
      const p3Promoted = scheduler.runScheduledRequest({
        priority: scheduler.REQUEST_PRIORITY.P3,
        callerSignal: promotedReq.controller.signal,
        run: async (_sig, acquireSlot) => {
          const release = await acquireSlot();
          order.push("p3-promoted-to-p2");
          release();
        }
      });
      await Promise.resolve(); await Promise.resolve();
      promoteReadPriority(promotedReq, "foreground");
      blockers.shift()();
      await Promise.resolve(); await Promise.resolve();
      blockers.shift()();
      await Promise.all([b1, b2, p3First, p3Promoted]);
      assert.deepEqual(order, ["p3-promoted-to-p2", "p3-first"], "promoteReadPriority 必须将排队中的 P3 升格至 P2 抢先执行");
    }
  );

  // 4) channels.js：observeChannelConfiguration 区分冷启动 null 与显式 clearRemoteChannels；
  //    applyChannelConfiguration 仅对新端口占位 unknown 保护已有 ready，允许已测速端口清除过期 unavailable。
  const origLoc = globalThis.location;
  globalThis.location = { origin: "http://127.0.0.1:45223", pathname: "/" };
  try {
    channels.clearRemoteChannels();
    const observed = [];
    const stopObs = channels.observeChannelConfiguration((cfg, meta) => {
      observed.push({ hasCfg: Boolean(cfg), explicitClear: Boolean(meta?.explicitClear) });
    });
    assert.deepEqual(observed[0], { hasCfg: false, explicitClear: false }, "冷启动初始注册 null 不得标为 explicitClear");
    channels.clearRemoteChannels();
    assert.deepEqual(observed.at(-1), { hasCfg: false, explicitClear: true }, "即便冷启动尚未发现配置，显式 clearRemoteChannels 也必须发出 explicitClear");
    stopObs();

    const cfgBase = {
      serverId: "11111111-1111-1111-1111-111111111111",
      revision: 1,
      token: "a".repeat(64),
      secondaryEnabled: true,
      expiresAtMs: Date.now() + 60000,
      origins: ["http://127.0.0.1:45223", "https://alt.shares.zrok.io"],
    };
    let latestMeasurements = [];
    const stopObs2 = channels.observeChannelConfiguration(cfg => {
      latestMeasurements = cfg?.measurements || [];
    });
    channels.applyChannelConfiguration({
      ...cfgBase,
      measurements: [
        { origin: "http://127.0.0.1:45223", status: "ready", milliseconds: 15 },
        { origin: "https://alt.shares.zrok.io", status: "ready", milliseconds: 5 },
      ]
    });
    // 新端口冷启动占位 unknown，带 preserveReadyMeasurements: true 时保留既有 ready。
    channels.applyChannelConfiguration({
      ...cfgBase,
      measurements: [
        { origin: "http://127.0.0.1:45223", status: "unknown" },
        { origin: "https://alt.shares.zrok.io", status: "unknown" },
      ]
    }, { preserveReadyMeasurements: true });
    assert.equal(latestMeasurements.find(m => m.origin === "https://alt.shares.zrok.io")?.status, "ready");
    // 线路故障后标为 unavailable，随后主动重置（preserveReadyMeasurements: false）必须立即清回 unknown。
    channels.applyChannelConfiguration({
      ...cfgBase,
      measurements: [
        { origin: "http://127.0.0.1:45223", status: "unavailable" },
        { origin: "https://alt.shares.zrok.io", status: "unavailable" },
      ]
    });
    channels.applyChannelConfiguration({
      ...cfgBase,
      measurements: [
        { origin: "http://127.0.0.1:45223", status: "unknown" },
        { origin: "https://alt.shares.zrok.io", status: "unknown" },
      ]
    }, { preserveReadyMeasurements: false });
    assert.equal(latestMeasurements.find(m => m.origin === "http://127.0.0.1:45223")?.status, "unknown", "主动重置必须清除过期 unavailable");
    stopObs2();
    channels.clearRemoteChannels();
  } finally {
    globalThis.location = origLoc;
    scheduler.resetRequestSchedulerForTests();
  }
});


test("四轮深审回归：trackRelease 幂等防双重扣减、共享 signal 多 promoter 隔离、WS 断连刷新测量快照与桌面状态只读判定", async () => {
  const scheduler = await import("../../assets/harness/core/request-scheduler.js");
  scheduler.resetRequestSchedulerForTests();

  // 1) L3：同一 AbortSignal 并发挂载两个请求，R1 完成后不得误删 R2 的 promoter。
  const sharedAc = new AbortController();
  const blockers = [];
  const hold = () => scheduler.runScheduledRequest({
    priority: scheduler.REQUEST_PRIORITY.P1,
    run: async (_sig, acquireSlot) => {
      const release = await acquireSlot();
      try { await new Promise(resolve => blockers.push(resolve)); }
      finally { release(); }
    }
  });
  const b1 = hold();
  const b2 = hold();
  await Promise.resolve(); await Promise.resolve();
  const order = [];
  const r1 = scheduler.runScheduledRequest({
    priority: scheduler.REQUEST_PRIORITY.P0,
    callerSignal: sharedAc.signal,
    run: async () => "r1-done"
  });
  await r1;
  const rOtherP3 = scheduler.runScheduledRequest({
    priority: scheduler.REQUEST_PRIORITY.P3,
    run: async (_sig, acquireSlot) => {
      const release = await acquireSlot();
      order.push("other-p3");
      release();
    }
  });
  const r2 = scheduler.runScheduledRequest({
    priority: scheduler.REQUEST_PRIORITY.P3,
    callerSignal: sharedAc.signal,
    run: async (_sig, acquireSlot) => {
      const release = await acquireSlot();
      order.push("r2-promoted");
      release();
    }
  });
  await Promise.resolve(); await Promise.resolve();
  // 注意：若另有一个同信号并发请求 r3 在 r2 排队期间先结束，也不得删除 r2 的 promoter。
  const r3 = scheduler.runScheduledRequest({
    priority: scheduler.REQUEST_PRIORITY.P0,
    callerSignal: sharedAc.signal,
    run: async () => "r3-done"
  });
  await r3;
  scheduler.promoteScheduledSignal(sharedAc.signal, scheduler.REQUEST_PRIORITY.P2);
  blockers.shift()();
  await Promise.resolve(); await Promise.resolve();
  blockers.shift()();
  await Promise.all([b1, b2, rOtherP3, r2]);
  assert.deepEqual(order, ["r2-promoted", "other-p3"], "同信号其他并发请求完成后不得误删仍在途请求的 promoter");
  scheduler.resetRequestSchedulerForTests();

  // 2) M4 & L4：次通道 wsTransportUnavailable 标脏故障源；主通道断连刷新最新测量快照；桌面 status/credentials 不推进 epoch。
  let dynamicMeasurements = [
    { origin: "http://127.0.0.1:45223", status: "ready", milliseconds: 20 },
    { origin: "https://alt.shares.zrok.io", status: "ready", milliseconds: 5 },
  ];
  const httpFallbackMeasurements = [];
  let wsBehavior = null;
  await withMockedApi(
    {
      scheduler,
      session: { device: { id: "dev-4", createdAtMs: 400 } },
      currentChannelMeasurements: () => dynamicMeasurements,
      requestReadOverWs: async () => wsBehavior(),
      requestRemote: async (path, _options, consume, measurementsArg) => {
        httpFallbackMeasurements.push({ path, measurements: measurementsArg });
        return consume({
          ok: true,
          status: 200,
          headers: new Headers({ "Content-Type": "application/json" }),
          json: async () => ({ ok: true, path })
        });
      },
    },
    async ({ api }) => {
      // 2a) 次通道 WS 断连（wsTransportUnavailable + secondaryChannel + origin）须在回落 HTTP 时把该次通道标为 unavailable。
      wsBehavior = async () => {
        throw Object.assign(new Error("WS 读通道已断开"), {
          wsTransportUnavailable: true,
          origin: "https://alt.shares.zrok.io",
          secondaryChannel: true,
        });
      };
      await api("/api/read/thread", { threadId: "t-drop-sec" });
      const secFallback = httpFallbackMeasurements.at(-1).measurements;
      assert.equal(secFallback.find(m => m.origin === "https://alt.shares.zrok.io")?.status, "unavailable");

      // 2b) 主/未标源 WS 断连时，若期间连接状态已清空为 unknown，回落 HTTP 须读取最新快照而非调用前旧 5ms RTT。
      wsBehavior = async () => {
        dynamicMeasurements = [
          { origin: "http://127.0.0.1:45223", status: "unknown" },
          { origin: "https://alt.shares.zrok.io", status: "unknown" },
        ];
        throw Object.assign(new Error("WS 读通道已断开"), { wsTransportUnavailable: true });
      };
      await api("/api/read/history", { threadId: "t-drop-refresh" });
      const refreshedFallback = httpFallbackMeasurements.at(-1).measurements;
      assert.equal(refreshedFallback.find(m => m.origin === "https://alt.shares.zrok.io")?.status, "unknown");

      // 2c) L4：本机桌面只读 status / credentials POST 不推进 mutationEpoch。
      wsBehavior = async () => null;
      const epochBeforeDesktopPoll = scheduler.getReadMutationEpoch();
      await api("/api/desktop/remote-access/status", {});
      await api("/api/desktop/remote-access/credentials", {});
      assert.equal(scheduler.getReadMutationEpoch(), epochBeforeDesktopPoll);
    }
  );
  scheduler.resetRequestSchedulerForTests();
});


test("五轮深审回归：requestRemote remainingRoutes 尊重调用方 unavailable 标脏，且卸载窗口拒收新槽位不污染 window.top", async () => {
  const channels = await import("../../assets/harness/channels.js");
  const origLoc = globalThis.location;
  const origFetch = globalThis.fetch;
  globalThis.location = { origin: "http://127.0.0.1:45223", pathname: "/" };
  const fetchedUrls = [];
  globalThis.fetch = async url => {
    fetchedUrls.push(String(url));
    throw new Error("primary network error");
  };
  try {
    channels.clearRemoteChannels();
    channels.applyChannelConfiguration({
      serverId: "22222222-2222-2222-2222-222222222222",
      revision: 1,
      token: "b".repeat(64),
      secondaryEnabled: true,
      requestRoutingVersion: 2,
      expiresAtMs: Date.now() + 60000,
      origins: ["http://127.0.0.1:45223", "https://alt.shares.zrok.io"],
      measurements: [
        { origin: "http://127.0.0.1:45223", status: "unknown" },
        { origin: "https://alt.shares.zrok.io", status: "unknown" },
      ]
    });
    // 调用方显式标脏次通道为 unavailable 时，即便主通道失败，remainingRoutes 也不得复活已标脏次通道。
    await assert.rejects(
      channels.requestRemote(
        "/api/read/thread",
        { method: "POST", body: JSON.stringify({ threadId: "t1" }), headers: { "Content-Type": "application/json" } },
        res => res.json(),
        [
          { origin: "http://127.0.0.1:45223", status: "unknown" },
          { origin: "https://alt.shares.zrok.io", status: "unavailable" },
        ]
      ),
      /primary network error/
    );
    assert.deepEqual(
      fetchedUrls,
      ["http://127.0.0.1:45223/api/read/thread"],
      "remainingRoutes 必须尊重调用方标脏的 unavailable，严禁再次打向刚故障次通道"
    );
    channels.clearRemoteChannels();
  } finally {
    globalThis.fetch = origFetch;
    globalThis.location = origLoc;
  }

  // 2) 模拟独立 iframe 模块上下文：验证 trackRelease 幂等与 pagehide 后卸载守卫不泄漏 window.top 槽位。
  const listeners = new Map();
  const topWin = {
    location: { origin: "http://127.0.0.1:45223" },
    setTimeout,
    clearTimeout,
  };
  const iframeWin = {
    top: topWin,
    closed: false,
    location: { origin: "http://127.0.0.1:45223", pathname: "/side-thread" },
    addEventListener: (name, fn) => {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
    },
  };
  const origWin = globalThis.window;
  const origDoc = globalThis.document;
  const origLocIframe = globalThis.location;
  const docListeners = new Map();
  const fakeDoc = {
    hidden: false,
    addEventListener: (name, fn) => {
      if (!docListeners.has(name)) docListeners.set(name, []);
      docListeners.get(name).push(fn);
    },
  };
  globalThis.window = iframeWin;
  globalThis.document = fakeDoc;
  globalThis.location = iframeWin.location;
  try {
    const freshScheduler = await import(`../../assets/harness/core/request-scheduler.js?round5=${Date.now()}`);
    let releaseSlotFn = null;
    await freshScheduler.runScheduledRequest({
      priority: freshScheduler.REQUEST_PRIORITY.P2,
      isSidePanel: true,
      run: async (_sig, acquireSlot) => {
        releaseSlotFn = await acquireSlot();
      }
    });
    assert.equal(topWin.__elvesHttpScheduler.auxActive, 1);
    assert.equal(topWin.__elvesHttpScheduler.sideAuxActive, 1);
    // 触发 pagehide：释放一次槽位并将本窗口置为 unloading。
    for (const fn of listeners.get("pagehide") || []) fn();
    assert.equal(topWin.__elvesHttpScheduler.auxActive, 0);
    assert.equal(topWin.__elvesHttpScheduler.sideAuxActive, 0);
    // 主窗口模拟新占 1 个槽位，此时旧 iframe 的 finally 再调 releaseSlotFn() 不得误扣主窗口计数！
    topWin.__elvesHttpScheduler.auxActive = 1;
    topWin.__elvesHttpScheduler.sideAuxActive = 1;
    releaseSlotFn();
    assert.equal(topWin.__elvesHttpScheduler.auxActive, 1, "trackRelease 幂等守卫必须阻止双重扣减");
    assert.equal(topWin.__elvesHttpScheduler.sideAuxActive, 1);
    // 离开期间的微任务试图申请新槽位必须直接拒收，绝不污染 window.top。
    await assert.rejects(
      freshScheduler.runScheduledRequest({
        priority: freshScheduler.REQUEST_PRIORITY.P3,
        isSidePanel: true,
        run: async (_sig, acquireSlot) => { await acquireSlot(); }
      }),
      err => err?.name === "AbortError"
    );
    // 模拟移动浏览器 pagehide → visibilitychange(hidden=false) 回前台恢复（无 pageshow）：必须能重新正常申请槽位。
    topWin.__elvesHttpScheduler.auxActive = 0;
    topWin.__elvesHttpScheduler.sideAuxActive = 0;
    fakeDoc.hidden = false;
    for (const fn of docListeners.get("visibilitychange") || []) fn();
    let resumedOk = false;
    await freshScheduler.runScheduledRequest({
      priority: freshScheduler.REQUEST_PRIORITY.P0,
      run: async (_sig, acquireSlot) => {
        const rel = await acquireSlot();
        resumedOk = true;
        rel();
      }
    });
    assert.equal(resumedOk, true, "pagehide → visibilitychange(visible) 回前台后必须恢复 HTTP 调度");
    // 真正触发 unload 后，即便再收到 visibilitychange 也不得恢复申请槽位。
    for (const fn of listeners.get("unload") || []) fn();
    for (const fn of docListeners.get("visibilitychange") || []) fn();
    await assert.rejects(
      freshScheduler.runScheduledRequest({
        priority: freshScheduler.REQUEST_PRIORITY.P0,
        run: async (_sig, acquireSlot) => { await acquireSlot(); }
      }),
      err => err?.name === "AbortError"
    );
    freshScheduler.resetRequestSchedulerForTests();
  } finally {
    globalThis.window = origWin;
    globalThis.document = origDoc;
    globalThis.location = origLocIframe;
  }

  // 3) 真实串联 events-worker.js + channels.js：次通道 WS 断连时，rpcResult（携带 origin & secondaryChannel）必须早于 error 抵达客户端。
  const workerMsgs = [];
  let workerSocket = null;
  class WorkerFakeWebSocket {
    constructor(url) {
      this.url = String(url);
      this.readyState = 0;
      workerSocket = this;
    }
    send() {}
    close() { this.readyState = 3; }
    addEventListener() {}
  }
  const origWs = globalThis.WebSocket;
  const origSelf = globalThis.self;
  const origLoc2 = globalThis.location;
  globalThis.WebSocket = WorkerFakeWebSocket;
  globalThis.location = { origin: "http://127.0.0.1:45223", pathname: "/" };
  globalThis.self = {};
  let port = null;
  try {
    await import(`../../assets/harness/events-worker.js?round5=${Date.now()}`);
    port = {
      onmessage: null,
      onmessageerror: null,
      start() {},
      close() {},
      postMessage(msg) { workerMsgs.push(msg); },
    };
    globalThis.self.onconnect({ ports: [port] });
    port.onmessage({
      data: {
        type: "channels",
        channels: {
          serverId: "33333333-3333-3333-3333-333333333333",
          revision: 1,
          token: "c".repeat(64),
          secondaryEnabled: true,
          requestRoutingVersion: 2,
          expiresAtMs: Date.now() + 60000,
          origins: ["http://127.0.0.1:45223", "https://alt.shares.zrok.io"],
          measurements: [
            { origin: "http://127.0.0.1:45223", status: "ready", milliseconds: 50 },
            { origin: "https://alt.shares.zrok.io", status: "ready", milliseconds: 5 },
          ],
        }
      }
    });
    port.onmessage({ data: { type: "subscribe", online: true } });
    await Promise.resolve();
    assert.ok(workerSocket && workerSocket.url.startsWith("wss://alt.shares.zrok.io"), "Worker 应选中更快的次通道建连 WS");
    workerSocket.readyState = 1;
    workerSocket.onopen();
    workerSocket.onmessage({
      data: JSON.stringify({
        method: "remote/streamReady",
        channelEpoch: "33333333-3333-3333-3333-333333333333",
        cursor: 1,
        events: []
      })
    });
    workerMsgs.length = 0;
    port.onmessage({ data: { type: "rpc", id: "w-sec-1", action: "thread", payload: { threadId: "t1" } } });
    workerSocket.onclose({ code: 1006, wasClean: false });
    await new Promise(resolve => setTimeout(resolve, 10));
    const rpcIdx = workerMsgs.findIndex(m => m.type === "rpcResult" && m.id === "w-sec-1");
    const errIdx = workerMsgs.findIndex(m => m.type === "error");
    assert.ok(rpcIdx >= 0, "断连后必须下发 rpcResult");
    assert.equal(workerMsgs[rpcIdx].secondaryChannel, true);
    assert.equal(workerMsgs[rpcIdx].origin, "https://alt.shares.zrok.io");
    assert.ok(errIdx > rpcIdx, `rpcResult(${rpcIdx}) 必须严格先于 error(${errIdx}) 抵达客户端`);

    // 4) 健康 route-change：主通道测速反超健康次通道触发切线时，在途次通道 WS RPC 必须保持 secondaryChannel=false / origin=null，不得误标脏次通道。
    workerMsgs.length = 0;
    port.onmessage({
      data: {
        type: "channels",
        channels: {
          serverId: "33333333-3333-3333-3333-333333333333",
          revision: 2,
          token: "c".repeat(64),
          secondaryEnabled: true,
          requestRoutingVersion: 2,
          expiresAtMs: Date.now() + 60000,
          origins: ["http://127.0.0.1:45223", "https://alt2.shares.zrok.io"],
          measurements: [
            { origin: "http://127.0.0.1:45223", status: "ready", milliseconds: 500 },
            { origin: "https://alt2.shares.zrok.io", status: "ready", milliseconds: 50 },
          ],
        }
      }
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(workerSocket && workerSocket.url.startsWith("wss://alt2.shares.zrok.io"), "新健康次通道应成为 WS 选线");
    workerSocket.readyState = 1;
    workerSocket.onopen();
    workerSocket.onmessage({
      data: JSON.stringify({
        method: "remote/streamReady",
        channelEpoch: "33333333-3333-3333-3333-333333333333",
        cursor: 2,
        events: []
      })
    });
    workerMsgs.length = 0;
    port.onmessage({ data: { type: "rpc", id: "w-sec-healthy-switch", action: "thread", payload: { threadId: "t2" } } });
    // 主通道延迟明显反超（10ms vs 250ms），触发健康 route-change（两侧均为 ready）
    port.onmessage({
      data: {
        type: "channels",
        channels: {
          serverId: "33333333-3333-3333-3333-333333333333",
          revision: 3,
          token: "c".repeat(64),
          secondaryEnabled: true,
          requestRoutingVersion: 2,
          expiresAtMs: Date.now() + 60000,
          origins: ["http://127.0.0.1:45223", "https://alt2.shares.zrok.io"],
          measurements: [
            { origin: "http://127.0.0.1:45223", status: "ready", milliseconds: 10 },
            { origin: "https://alt2.shares.zrok.io", status: "ready", milliseconds: 250 },
          ],
        }
      }
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    const healthySwitchMsg = workerMsgs.find(m => m.type === "rpcResult" && m.id === "w-sec-healthy-switch");
    assert.ok(healthySwitchMsg, "健康切线必须立即中止旧通道在途 RPC 以回落 HTTP");
    assert.equal(healthySwitchMsg.unavailable, true);
    assert.equal(healthySwitchMsg.secondaryChannel, false, "健康切线不得将健康次通道误标为 secondaryChannel 故障");
    assert.equal(healthySwitchMsg.origin, null, "健康切线不得传递故障 origin");
  } finally {
    try { port?.onmessage?.({ data: { type: "unsubscribe" } }); } catch {}
    globalThis.WebSocket = origWs;
    globalThis.self = origSelf;
    globalThis.location = origLoc2;
  }
});


test("七轮终审回归：SharedWorker 升级 v3 与 ready.rpc 能力协商防旧 worker 卡死，且切回前台首包先 resume 防误杀 WS", async () => {
  // 1) SharedWorker 名称升级为 elves-events-v3；旧 worker（ready 不含 rpc:true）立即回落 HTTP，
  //    新版 worker（ready.rpc=true）在切回前台瞬间早于业务监听器发出的首个同步 RPC 前必须先发 resume。
  const docListeners = new Map();
  const winListeners = new Map();
  const fakeDoc = {
    hidden: false,
    addEventListener(name, fn) {
      if (!docListeners.has(name)) docListeners.set(name, []);
      docListeners.get(name).push(fn);
    },
    removeEventListener(name, fn) {
      const list = docListeners.get(name);
      if (list) docListeners.set(name, list.filter(item => item !== fn));
    }
  };
  const fakeWin = {
    addEventListener(name, fn) {
      if (!winListeners.has(name)) winListeners.set(name, []);
      winListeners.get(name).push(fn);
    },
    removeEventListener(name, fn) {
      const list = winListeners.get(name);
      if (list) winListeners.set(name, list.filter(item => item !== fn));
    }
  };
  const workerCreations = [];
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origNav = globalThis.navigator;
  const origSw = globalThis.SharedWorker;
  const origLoc = globalThis.location;
  const origWs = globalThis.WebSocket;
  const origDateNow = Date.now;
  globalThis.document = fakeDoc;
  globalThis.window = fakeWin;
  Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
  globalThis.location = { origin: "http://127.0.0.1:45223", pathname: "/" };
  globalThis.SharedWorker = class {
    constructor(url, opts) {
      this.url = url;
      this.opts = opts;
      this.sent = [];
      this.port = {
        onmessage: null,
        onmessageerror: null,
        start() {},
        close() {},
        postMessage: msg => this.sent.push(msg),
      };
      workerCreations.push(this);
    }
  };
  try {
    // 静态导入 events-client.js（同时静态导入 channels.js），此时模块顶层 visibilitychange 监听先于业务监听注册
    const eventsClientMod = await import(`../../assets/harness/events-client.js?round7=${Date.now()}`);
    const channelsMod = await import(`../../assets/harness/channels.js`);

    // 1a) 旧版 SharedWorker（ready 不携带 rpc: true）必须安全返回 null 回落 HTTP，绝不发 { type: "rpc" } 卡死
    const oldStream = eventsClientMod.createRemoteEventStream();
    assert.equal(workerCreations.length, 1);
    assert.equal(workerCreations[0].opts?.name, "elves-events-v4", "SharedWorker 名称必须升级到 elves-events-v4 隔离旧版");
    workerCreations[0].port.onmessage({ data: { type: "ready" } });
    workerCreations[0].port.onmessage({ data: { type: "open" } });
    const legacyRes = await channelsMod.requestReadOverWs("thread", { threadId: "t1" });
    assert.equal(legacyRes, null, "旧 worker 未宣告 rpc:true 时必须立即回落 HTTP");
    assert.equal(workerCreations[0].sent.some(m => m.type === "rpc"), false, "不得向无 rpc 能力的旧 worker 投递 rpc 帧");
    oldStream.close();

    // 1b) 模拟业务监听器先注册（早于 createRemoteEventStream 内的 visibility 监听），切回前台瞬间同步发 RPC
    let earlyRpcPromise = null;
    fakeDoc.addEventListener("visibilitychange", () => {
      if (!fakeDoc.hidden) {
        earlyRpcPromise = channelsMod.requestReadOverWs("sessionMetrics", {});
      }
    });
    const newStream = eventsClientMod.createRemoteEventStream();
    const w2 = workerCreations[1];
    w2.port.onmessage({ data: { type: "ready", rpc: true } });
    w2.port.onmessage({ data: { type: "open" } });
    w2.sent.length = 0;

    // 模拟切后台再切回前台，触发所有 visibilitychange 监听（顶层先执行 → 业务监听同步发 RPC → stream 自身 visibility 后执行）
    fakeDoc.hidden = true;
    for (const fn of [...(docListeners.get("visibilitychange") || [])]) fn();
    fakeDoc.hidden = false;
    for (const fn of [...(docListeners.get("visibilitychange") || [])]) fn();

    const resumeIdx = w2.sent.findIndex(m => m.type === "resume");
    const rpcIdx = w2.sent.findIndex(m => m.type === "rpc");
    assert.ok(resumeIdx >= 0 && rpcIdx >= 0, "回前台同步读必须投递 resume 与 rpc");
    assert.ok(resumeIdx < rpcIdx, `SharedWorker MessagePort FIFO 中 resume(${resumeIdx}) 必须严格早于 rpc(${rpcIdx})`);
    const rpcMsg = w2.sent[rpcIdx];
    w2.port.onmessage({ data: { type: "rpcResult", id: rpcMsg.id, result: { ok: true, status: 200, data: { metrics: 1 } } } });
    const rpcResult = await earlyRpcPromise;
    assert.equal(rpcResult?.data?.metrics, 1);
    newStream.close();

    // 2) 直连模式（新导入独立 channels 模块）：切后台冻结 22s（距上次心跳 36s > 35s），回前台瞬间同步发起 RPC 绝不误杀健康 WS
    let fakeNow = 100000;
    Date.now = () => fakeNow;
    let directSocket = null;
    const directDocListeners = new Map();
    const directDoc = {
      hidden: false,
      addEventListener(name, fn) {
        if (!directDocListeners.has(name)) directDocListeners.set(name, []);
        directDocListeners.get(name).push(fn);
      },
      removeEventListener(name, fn) {
        const list = directDocListeners.get(name);
        if (list) directDocListeners.set(name, list.filter(item => item !== fn));
      }
    };
    globalThis.document = directDoc;
    globalThis.WebSocket = class {
      constructor(url) {
        this.url = String(url);
        this.readyState = 0;
        this.sent = [];
        this.closed = false;
        directSocket = this;
      }
      send(frame) { this.sent.push(JSON.parse(frame)); }
      close() { this.closed = true; this.readyState = 3; }
      addEventListener() {}
    };
    const directChannels = await import(`../../assets/harness/channels.js?round7-direct=${Date.now()}`);
    // 模拟业务监听器先注册（早于 createChannelEventStream 的 resume），回前台瞬间同步发 RPC
    let directEarlyRpc = null;
    directDoc.addEventListener("visibilitychange", () => {
      if (!directDoc.hidden) {
        directEarlyRpc = directChannels.requestReadOverWs("sessionMetrics", {});
      }
    });
    const directStream = directChannels.createChannelEventStream();
    await Promise.resolve();
    assert.ok(directSocket);
    directSocket.readyState = 1;
    directSocket.onopen();
    // 模拟 t=100s 收到心跳，t=114s 切后台（lastWatch 约 114s），t=136s 切回前台（距心跳 36s > 35s，距冻结 22s <= 30s）
    fakeNow = 114000;
    directDoc.hidden = true;
    for (const fn of [...(directDocListeners.get("visibilitychange") || [])]) fn();
    fakeNow = 136000;
    directDoc.hidden = false;
    for (const fn of [...(directDocListeners.get("visibilitychange") || [])]) fn();
    assert.equal(directSocket.closed, false, "后台 22s 回前台首包绝不能因监听顺序倒置误杀健康 WS");
    assert.equal(directSocket.sent.length, 1, "健康 WS 应正常发送首个同步 RPC 帧");
    directSocket.onmessage({
      data: JSON.stringify({
        method: "remote/rpcResult",
        id: directSocket.sent[0].id,
        ok: true,
        status: 200,
        data: { ok: true }
      })
    });
    const directResp = await directEarlyRpc;
    assert.equal(directResp?.ok, true);
    directStream.close();

    // 3) 八轮终审回归：
    //    3a) 整机短暂休眠 22s（无 visibilitychange），即使 5s watch 定时器抢先触发，也不得擦除休眠跳跃证据误杀健康 WS；
    //    3b) NTP 时钟回拨时，有心跳到达的慢读不得被 22s armSilenceWatch 误杀，且宽限期不得失明 Δ+20s。
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const fakeIntervals = new Map();
    const fakeTimeouts = new Map();
    let timerIdSeq = 1;
    globalThis.setInterval = (fn, ms) => {
      const id = timerIdSeq++;
      fakeIntervals.set(id, { fn, ms });
      return id;
    };
    globalThis.clearInterval = id => { fakeIntervals.delete(id); };
    globalThis.setTimeout = (fn, ms) => {
      const id = timerIdSeq++;
      fakeTimeouts.set(id, { fn, ms });
      return id;
    };
    globalThis.clearTimeout = id => { fakeTimeouts.delete(id); };
    try {
      fakeNow = 200000;
      directDoc.hidden = false;
      const sleepChannels = await import(`../../assets/harness/channels.js?round8-clock=${Date.now()}`);
      const sleepStream = sleepChannels.createChannelEventStream();
      await Promise.resolve();
      directSocket.readyState = 1;
      directSocket.onopen();
      // t=214s watch 正常运行一次（lastWatch=214000），随后整机休眠 22s（无 visibilitychange）到 t=236s
      fakeNow = 214000;
      for (const item of [...fakeIntervals.values()]) if (item.ms === 5000) item.fn();
      fakeNow = 236000;
      // 模拟 5s watch 抢在首个 RPC 前先触发：必须对齐 15s 阈值补发 20s 宽限（256000）
      for (const item of [...fakeIntervals.values()]) if (item.ms === 5000) item.fn();
      fakeNow = 236100;
      const postSleepRpc = sleepChannels.requestReadOverWs("thread", { threadId: "t-sleep" });
      assert.equal(directSocket.closed, false, "22s 整机休眠后 watch 先跑仍须保留 20s 宽限，不得误杀健康 WS");
      assert.equal(directSocket.sent.length, 1);
      directSocket.onmessage({
        data: JSON.stringify({
          method: "remote/rpcResult",
          id: directSocket.sent[0].id,
          ok: true,
          status: 200,
          data: { ok: true }
        })
      });
      await postSleepRpc;

      // 3b-1) NTP 回拨 20s，期间收到服务端心跳帧：22s armSilenceWatch 靠单调 activitySeq 续期，不得误杀健康慢读
      fakeNow = 300000;
      directSocket.onmessage({ data: JSON.stringify({ method: "remote/heartbeat" }) });
      fakeNow = 301000;
      const slowRpc = sleepChannels.requestReadOverWs("history", { threadId: "t-slow" });
      const silenceWatchEntry = [...fakeTimeouts.entries()].find(([, t]) => t.ms === 22000);
      assert.ok(silenceWatchEntry, "应注册 22s armSilenceWatch");
      // NTP 回拨 20s，但真实收到 1 帧心跳
      fakeNow = 295000;
      directSocket.onmessage({ data: JSON.stringify({ method: "remote/heartbeat" }) });
      fakeTimeouts.delete(silenceWatchEntry[0]);
      silenceWatchEntry[1].fn();
      assert.equal(directSocket.closed, false, "NTP 回拨后只要期间收到心跳帧，armSilenceWatch 必须续期而非误杀");
      const slowRpcId = directSocket.sent[directSocket.sent.length - 1].id;
      directSocket.onmessage({
        data: JSON.stringify({ method: "remote/rpcResult", id: slowRpcId, ok: true, status: 200, data: { ok: true } })
      });
      await slowRpc;

      // 3b-2) 九轮回归：休眠 120s 唤醒获得 20s 宽限后 1s 遇小幅 NTP 回拨（-2s），宽限钳位保留不误杀健康 WS
      fakeNow = 400000;
      directSocket.onmessage({ data: JSON.stringify({ method: "remote/heartbeat" }) });
      fakeNow = 520000;
      sleepStream.noteResume(); // entry.graceUntil = 540000
      fakeNow = 519000; // 回拨 2s（仍距旧心跳 119s > 35s）
      const smallSkewRpc = sleepChannels.requestReadOverWs("thread", { threadId: "t-skew" });
      assert.equal(directSocket.closed, false, "唤醒宽限期内小幅 NTP 回拨应钳位保留 20s 宽限，不得误杀健康 WS");
      const smallSkewId = directSocket.sent[directSocket.sent.length - 1].id;
      directSocket.onmessage({
        data: JSON.stringify({ method: "remote/rpcResult", id: smallSkewId, ok: true, status: 200, data: { ok: true } })
      });
      await smallSkewRpc;

      // 3b-3) 九轮回归：休眠前收到过一帧心跳，休眠后进入真实半开静默；
      //       宽限期续期时必须推进 silenceBaselineSeq，随后 22s 准时判死（绝不拿陈旧帧再续 22s 撞穿 60s）
      fakeNow = 600000;
      directSocket.onmessage({ data: JSON.stringify({ method: "remote/heartbeat" }) });
      const staleSeqRpc = sleepChannels.requestReadOverWs("history", { threadId: "t-stale-seq" });
      let staleWatch = [...fakeTimeouts.entries()].find(([, t]) => t.ms === 22000);
      assert.ok(staleWatch);
      // t=601s 收到一帧心跳（activitySeq++），随后休眠 21s 并进入真半开（再无任何下行帧）
      fakeNow = 601000;
      directSocket.onmessage({ data: JSON.stringify({ method: "remote/heartbeat" }) });
      fakeNow = 622000;
      // 首次 22s 到期：检测到休眠补发宽限到 642s，续期且同步推进 silenceBaselineSeq
      fakeTimeouts.delete(staleWatch[0]);
      staleWatch[1].fn();
      assert.equal(directSocket.closed, false, "刚唤醒宽限期内不应误杀");
      staleWatch = [...fakeTimeouts.entries()].find(([, t]) => t.ms === 22000);
      assert.ok(staleWatch);
      // 再过 22s 到 t=644s（真实前台每 5s watch 正常运行，已过 642s 宽限且零新帧）：必须准时判死，不得被 601s 老帧再次续期
      for (const t of [627000, 632000, 637000, 642000]) {
        fakeNow = t;
        for (const item of [...fakeIntervals.values()]) if (item.ms === 5000) item.fn();
      }
      fakeNow = 644000;
      fakeTimeouts.delete(staleWatch[0]);
      staleWatch[1].fn();
      assert.equal(directSocket.closed, true, "休眠前陈旧帧不得在宽限期结束后再次续期，必须在 22s 准时判死");
      await assert.rejects(staleSeqRpc, err => err?.wsTransportUnavailable === true);
      sleepStream.close();

      // 3b-4) 获得 20s 宽限后 NTP 回拨 5 分钟且真实半开零下行帧：宽限钳位为 now+20s，22s 后准时判死不失明 Δ+20s
      fakeNow = 700000;
      const ntpStream = sleepChannels.createChannelEventStream();
      await Promise.resolve();
      directSocket.readyState = 1;
      directSocket.onopen();
      fakeNow = 800000;
      ntpStream.noteResume(); // entry.graceUntil = 820000
      fakeNow = 500000; // 回拨 5 分钟 → 钳位为 520000
      const deadRpc = sleepChannels.requestReadOverWs("thread", { threadId: "t-dead" });
      const deadWatch = [...fakeTimeouts.entries()].find(([, t]) => t.ms === 22000);
      assert.ok(deadWatch);
      for (const t of [505000, 510000, 515000, 520000]) {
        fakeNow = t;
        for (const item of [...fakeIntervals.values()]) if (item.ms === 5000) item.fn();
      }
      fakeNow = 522000; // 真实过去 22s（>= 520000 钳位上限）且零下行帧
      fakeTimeouts.delete(deadWatch[0]);
      deadWatch[1].fn();
      assert.equal(directSocket.closed, true, "NTP 回拨 5 分钟后宽限封顶 20s，22s 真实静默必须准时判死，不得失明 Δ+20s");
      await assert.rejects(deadRpc, err => err?.wsTransportUnavailable === true);
      ntpStream.close();
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  } finally {
    Date.now = origDateNow;
    globalThis.document = origDoc;
    globalThis.window = origWin;
    Object.defineProperty(globalThis, "navigator", { value: origNav, configurable: true });
    globalThis.SharedWorker = origSw;
    globalThis.location = origLoc;
    globalThis.WebSocket = origWs;
  }
});


test("Antigravity 被动异步唤醒时末轮 completed 轮次可联动运行态流光、finalMessageIndex 与流式打底", async () => {
  const historyViewSrc = await readFile(
    new URL("../../assets/harness/features/conversation/history-view.js", import.meta.url),
    "utf8"
  );
  assert.match(
    historyViewSrc,
    /const passiveAgyRunning = turn === lastRealTurn[\s\S]*currentBackend === "antigravity"[\s\S]*activeThread\.viewKind !== "subagent"[\s\S]*activeThread\.passiveActiveTurnId === turn\.id[\s\S]*isThreadRunning\(\)[\s\S]*turn\.status !== "inProgress"[\s\S]*!isCompactionLocked\(\)/,
    "history-view.js 必须通过权威 passiveActiveTurnId 精准命中非子代理末轮，避免并发读或子代理视图误把旧末轮复活"
  );
  assert.match(
    historyViewSrc,
    /const finalIndex = finalMessageIndex\(turn,\s*\{\s*ignoreItem:\s*isDuplicateAgyErrorMessage,\s*running:\s*turnRunning\s*\}\)/,
    "history-view.js 必须将 turnRunning 传入 finalMessageIndex"
  );
  assert.match(
    historyViewSrc,
    /if \(turn\.status === "interrupted" && !turnRunning/,
    "被唤醒续跑中的 interrupted 末轮不得同时展示“已停止”"
  );

  // 1) finalMessageIndex 与 activityPresentation 行为验证（原生 ESM 加载真实 activity-state.js）
  await withHarnessMocks(
    {
      "core/state.js": { getPageLeaving: () => false, session: null },
      "format.js": { formatDurationMs: ms => `${Math.max(1, Math.round(ms / 1000))}秒` },
      "markdown.js": { stripGoalSentinelForDisplay: v => v },
      "features/messages/item-presentation.js": { genericToolPresentation: () => ({}), reasoningPreviewText: () => "" },
      "features/messages/tool-info.js": { skillReadInfo: () => null },
      "features/messages/user-content.js": { textContent: item => String(item?.text || "") },
      "features/session/thread-cache.js": { currentThreadDisplay: () => null },
    },
    async loader => {
      const { finalMessageIndex, activityPresentation } = await loader.importModule("features/messages/activity-state.js");
      const passiveTurn = {
        id: "agy-turn-passive",
        status: "completed",
        turnStartedAtMs: 1_000,
        turnCompletedAtMs: 13_000,
        items: [
          { id: "m1", type: "agentMessage", status: "completed", phase: "final_answer", text: "中间汇报" },
          { id: "c1", type: "commandExecution", status: "completed", command: "cargo test" }
        ]
      };
      assert.equal(finalMessageIndex(passiveTurn, { running: true }), -1);
      assert.equal(finalMessageIndex(passiveTurn, { running: false }), 0);

      // 被动唤醒复用旧终态末轮时，仅按 passiveStartedAtMs 计时，绝不沿用数小时前的 turnStartedAtMs
      const passiveOldTurn = {
        id: "agy-turn-old",
        status: "completed",
        turnStartedAtMs: 1_000,
        turnCompletedAtMs: 13_000,
        items: [{ id: "m1", type: "agentMessage", status: "completed", text: "旧输出" }]
      };
      const now = 7_200_000; // 2 小时后
      const withStart = activityPresentation(passiveOldTurn, true, now, { passiveStartedAtMs: now - 5_000 });
      assert.equal(withStart.text, "已处理 5秒");
      assert.equal(withStart.ticking, true);
      assert.equal(withStart.live, true);
      const withoutStart = activityPresentation(passiveOldTurn, true, now, { passiveStartedAtMs: null });
      assert.equal(withoutStart.text, "活动");
      assert.equal(withoutStart.ticking, false);
      assert.equal(withoutStart.live, true);
      const settledPres = activityPresentation(passiveOldTurn, false, now);
      assert.equal(settledPres.text, "用时 12秒");
      assert.equal(settledPres.live, false);
    }
  );

  // 2) seedStreamPacerFromTurns 对 completed 末轮内的 inProgress 流式消息同样打底，切回不从第 0 字重播。
  const {
    clearStreamPacer,
    seedStreamPacerFromTurns,
    syncStreamText
  } = await import("../../assets/harness/features/conversation/stream-pacer.js");
  const prevMatchMedia = globalThis.matchMedia;
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  globalThis.document = { hidden: false, addEventListener() {} };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  try {
    clearStreamPacer();
    const seededTurn = {
      id: "agy-turn-passive-seed",
      status: "completed",
      items: [
        { id: "agy-msg-99", type: "agentMessage", status: "inProgress", text: "后端 88 项单测通过" }
      ]
    };
    seedStreamPacerFromTurns([seededTurn]);
    const res = syncStreamText("agy-turn-passive-seed:agy-msg-99", "后端 88 项单测通过", { running: true });
    assert.equal(res.text, "后端 88 项单测通过");
    clearStreamPacer();
  } finally {
    globalThis.matchMedia = prevMatchMedia;
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }

  // 3) 协议联动与防未读闪点、防历史回退、侧栏即时刷新核验
  const eventsSrc = await readFile(
    new URL("../../assets/harness/features/conversation/events.js", import.meta.url),
    "utf8"
  );
  assert.match(
    eventsSrc,
    /applySidebarThreadStatus\(eventThreadId,\s*params\.status,\s*\{\s*unread\s*\}\)/,
    "events.js 收到 thread/status/changed 必须即时更新侧栏状态，不等待 1200ms 防抖"
  );
  const historySrc = await readFile(
    new URL("../../assets/harness/features/conversation/history.js", import.meta.url),
    "utf8"
  );
  assert.match(
    historySrc,
    /params\?\.passiveSettled === true && becomingIdle[\s\S]*markVisibleThreadRead\(\)/,
    "被动唤醒退出回 idle 时必须对当前可见会话立即调用 markVisibleThreadRead 防止蓝点闪现与切走残留"
  );
  assert.match(
    historySrc,
    /const passiveStreaming = stateThread\?\.viewKind !== "subagent"[\s\S]*!!stateThread\?\.passiveActiveTurnId && stateThread\.passiveActiveTurnId === snapshot\.id/,
    "mergeHistoryTurn 必须仅为非子代理视图的被动唤醒末轮启用流式防回退保护"
  );
  assert.match(
    historySrc,
    /mainPane\?\.state\?\.passiveReadPending === true[\s\S]*st\.passiveReadPending === true/,
    "history.js 必须在历史页与 reloadThread 落位后补发挂起的 passiveReadPending 已读"
  );
  const liveIngestSrc = await readFile(
    new URL("../../assets/harness/features/conversation/live-ingest.js", import.meta.url),
    "utf8"
  );
  assert.match(
    liveIngestSrc,
    /Object\.hasOwn\(params,\s*"passiveActiveTurnId"\)/,
    "live-ingest.js 必须在后台会话同步维护 passiveActiveTurnId 与 passiveStartedAtMs"
  );
  const sidebarListSrc = await readFile(
    new URL("../../assets/harness/features/sidebar/list.js", import.meta.url),
    "utf8"
  );
  assert.match(
    sidebarListSrc,
    /\.\.\.\(getSidebar\(\)\.projects \|\| \[\]\)\.flatMap\(project => project\.threads \|\| \[\]\)/,
    "sidebar/list.js 自动已读检查必须同时覆盖项目分组内的会话"
  );

  // 4) Round-2 行为验证：applySidebarThreadStatus 绝不破坏 Codex activeFlags 等待态，
  //    且被动唤醒进入 active 隐藏列表红三角、回 idle 按 lastTurnOutcome 恢复；标题区状态图标已按 UI-001 去除。
  const { sessionStatusPresentation } = await import("../../assets/harness/session-status.js");
  const mockRows = [
    {
      id: "codex-1",
      status: { type: "idle" },
      hasUnreadTurn: false,
      priority: { status: { type: "idle" }, active: false, attentionState: "idle" },
      requests: []
    },
    {
      id: "agy-1",
      status: { type: "idle" },
      hasUnreadTurn: false,
      lastTurnOutcome: { status: "failed", kind: "failed" },
      priority: { status: { type: "idle" }, active: false, attentionState: "error" },
      requests: []
    }
  ];
  await withHarnessMocks(
    {
      "core/state.js": { getSidebar: () => ({ recent: mockRows, pinnedThreads: [], projects: [] }) },
      "features/session/capabilities.js": { antigravityThreadId: () => false, claudeThreadId: () => false },
    },
    async loader => {
      const { applySidebarThreadStatus } = await loader.importModule("features/sidebar/list-state.js");
      assert.equal(
        applySidebarThreadStatus("codex-1", { type: "active", activeFlags: ["waitingOnApproval"] }),
        true
      );
      assert.equal(
        sessionStatusPresentation(mockRows[0]).state,
        "approval",
        "Codex activeFlags=waitingOnApproval 必须保持 approval 图标，绝不能被硬写成 active"
      );
      assert.equal(
        applySidebarThreadStatus("codex-1", { type: "active", activeFlags: ["waitingOnUserInput"] }),
        true
      );
      assert.equal(sessionStatusPresentation(mockRows[0]).state, "reply");
      assert.equal(applySidebarThreadStatus("agy-1", { type: "active" }), true);
      assert.equal(sessionStatusPresentation(mockRows[1]).state, "active");
      assert.equal(applySidebarThreadStatus("agy-1", { type: "idle" }, { unread: true }), true);
      assert.equal(sessionStatusPresentation(mockRows[1]).state, "error");
    }
  );

  const [threadDisplaySrc, shellSrc] = await Promise.all([
    readFile(new URL("../../assets/harness/features/session/thread-display.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/shell.js", import.meta.url), "utf8")
  ]);
  assert.doesNotMatch(threadDisplaySrc, /renderOutcomeMarker/, "按 UI-001 去除标题区状态图标渲染函数");
  assert.doesNotMatch(shellSrc, /id="thread-state"|thread-state-header/, "主会话标题区不得再渲染状态图标");

  // 5) Round-3 行为验证：history.js 保留结算前快照的 _passiveReadPending，并在重连/刷新时采纳冷却期追加的更长正文
  assert.match(
    historySrc,
    /mainPane\.state\.passiveReadPending === true[\s\S]*!\(next\.hasUnreadTurn === true \|\| snap\.runtimeChanged\)/,
    "被动结算与 /api/read/thread 并发时，旧快照（runtimeChanged）不得过早清掉 passiveReadPending"
  );
  const currentCooldownTurn = {
    id: "t1",
    status: "completed",
    items: [
      { id: "agy-thought-1", type: "reasoning", status: "completed", content: ["前段思考"] },
      { id: "agy-msg-1", type: "agentMessage", status: "completed", text: "残余" }
    ]
  };
  await withHarnessMocks(
    {
      "background-tasks.js": { preserveBackgroundTaskSnapshot: v => v },
      "ui/button.js": { createButton: () => ({}) },
      "ui/dom.js": { $: () => null, element: () => ({}) },
      "ui/icons.js": { icon: () => ({}) },
      "ui/notice.js": { notice: noop },
      "core/actions.js": {
        renderApprovals: noop, renderMessages: noop, renderSidebar: noop,
        resolvePending: asyncNoop, scheduleMessages: noop, selectThread: asyncNoop, updateComposer: noop,
      },
      "core/pane-registry.js": { getMainConversationPane: () => null, readMainSessionState: () => ({}) },
      "core/state.js": { getPageLeaving: () => false, session: null, getSidebar: () => null },
      "core/stores.js": { transcriptCache: { remove: noop } },
      "core/util.js": { randomId: () => "id" },
      "features/composer/draft-restore.js": { recoverFailedInput: asyncNoop },
      "features/composer/metrics.js": { updateContextUsage: noop },
      "features/composer/model-catalog.js": { reconcileRemoteFastPreference: v => v },
      "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop },
      "features/composer/send-state.js": { sending: false },
      "features/conversation/event-sync.js": {
        pendingOpenReadVersion: null, pendingPassiveReadThreadId: null, scheduleReload: noop,
        setPendingOpenReadVersion: noop, setPendingPassiveReadThreadId: noop,
      },
      "features/conversation/history-state.js": {
        claudeHistoryCursor: () => null,
        completedItem: item => item?.status === "completed" || item?.status === "failed" || item?.status === "interrupted",
        mergeLiveText: (snap, live) => (String(live || "").length >= String(snap || "").length ? live : snap),
        normalizeDisplayedTurnItems: items => items,
        orderClaudeHistoryTurns: ids => ids,
        setRecentHistoryPage: noop,
      },
      "features/conversation/selection-state.js": { syncThreadHash: noop },
      "features/conversation/live-store.js": { preserveUnchangedHistoryItems: (_prev, items) => items, removeLiveThreadStore: noop },
      "features/conversation/transcript-events.js": {
        enrichTurnTranscriptEvents: turn => turn,
        mergeItemProjection: (prev, next) => ({ ...prev, ...next }),
        mergeRemoteImageProjection: (_prev, _snap, item) => item,
        mergeTranscriptEvents: noop,
        refreshTranscriptEvents: noop,
      },
      "features/conversation/transcript.js": { cancelPendingTranscriptPersist: noop, rememberTranscript: noop, resetMessages: noop },
      "features/conversation/pending-state.js": { acceptedSendItem: () => null },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/messages/message-edit.js": {
        abortIdleMessageEdit: noop, applyAcceptedMessageEdit: () => ({ applied: false }),
        editingMessage: null, isLocalMessageEditInFlight: () => false, noteLocalEditReverted: noop,
        prepareHistoryPageEditHandoff: () => ({ applied: false }), setEditingMessage: noop,
      },
      "features/messages/user-content.js": { markVisibleThreadRead: asyncNoop },
      "features/queue/queue.js": { reconcileQueuedEditRecovery: noop },
      "features/queue/sent-display.js": { reconcileConfirmedInputOrder: noop, reconcileSentMessageDisplays: noop },
      "features/queue/state.js": { pendingSteer: null, setPendingSteer: noop, syncEditableMessageMetadata: noop },
      "features/session/capabilities.js": { claudeThreadId: () => false, isActiveThread: () => false, normalizeRelatedView: v => v, privateInputScope: () => "scope" },
      "features/session/connection-state.js": { recoveryErrorSilenceDepth: 0, refreshTimer: null, setRefreshTimer: noop },
      "features/session/instances.js": { threadLocation: () => "" },
      "features/session/related-state.js": { relatedSessionView: null, relatedThreadViews: new Map(), setRelatedSessionView: noop },
      "features/session/related.js": {
        applyRelatedThreadMetadata: noop, clearMissingThreadSelection: asyncNoop,
        isMissingThreadError: () => false, sideThreadExpired: () => false,
      },
      "features/session/thread-cache.js": {
        currentThreadDisplay: () => null, discardPersistentThreadDisplay: noop,
        threadDisplayKey: id => id, threadDisplays: new Map(), threadEphemeralState: () => false,
      },
      "features/session/thread-display.js": { rememberThreadDisplay: noop },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
      "features/shell-state.js": { sessionMenu: null, sessionTools: null },
    },
    async loader => {
      const { mergeHistoryTurn } = await loader.importModule("features/conversation/history.js");
      const mergeState = {
        thread: { id: "agy-r3", backend: "antigravity", viewKind: "thread", passiveActiveTurnId: null },
        turns: new Map([["t1", currentCooldownTurn]]),
        itemVersions: new Map([["t1:agy-msg-1", 5], ["t1:agy-thought-1", 5]]),
        turnVersions: new Map(),
        turnFieldVersions: new Map(),
        partialItems: new Set(),
        transcriptEvents: new Map(),
      };
      const serverCooldownSnapshot = {
        id: "t1",
        status: "completed",
        items: [
          { id: "agy-thought-1", type: "reasoning", status: "completed", content: ["前段思考+完整补全"] },
          { id: "agy-msg-1", type: "agentMessage", status: "completed", text: "残余分片合并" }
        ]
      };
      // readVersion=6 > itemVersion=5 (!newer)：服务端快照严格更长时必须采纳更完整正文与思考
      const mergedGrew = mergeHistoryTurn(serverCooldownSnapshot, 6, { cached: false, state: mergeState });
      assert.equal(mergedGrew.items[0].content[0], "前段思考+完整补全", "重连快照更长时必须补全冷却期追加的 reasoning");
      assert.equal(mergedGrew.items[1].text, "残余分片合并", "重连快照更长时必须补全冷却期追加的 agentMessage");
      // readVersion=4 < itemVersion=5 (newer)：实时 SSE 领先于本次读取时仍必须保留本地更新
      const mergedNewer = mergeHistoryTurn(serverCooldownSnapshot, 4, { cached: false, state: mergeState });
      assert.equal(mergedNewer.items[1].text, "残余", "本地在本次读取后有更新（newer）时不得被旧快照覆盖");
      // 服务端快照更短时（旧快照）不得截断本地已收到正文
      const staleShorter = {
        id: "t1",
        status: "completed",
        items: [
          { id: "agy-thought-1", type: "reasoning", status: "completed", content: ["前"] },
          { id: "agy-msg-1", type: "agentMessage", status: "completed", text: "残" }
        ]
      };
      const mergedStale = mergeHistoryTurn(staleShorter, 6, { cached: false, state: mergeState });
      assert.equal(mergedStale.items[1].text, "残余", "服务端快照更短时不得截断本地已完成正文");
    }
  );

  // 6) Round-4 契约验证：passiveSettled=true 清除 5s 已读抑制窗防蓝点闪灭；进入被动唤醒撤下旧编辑入口
  assert.match(
    eventsSrc,
    /event\.method === "thread\/status\/changed"[\s\S]*params\.passiveSettled === true[\s\S]*sidebarReadRefreshSuppressions\.delete\(eventThreadId\)/,
    "passiveSettled=true 必须清除 sidebarReadRefreshSuppressions，防止未读蓝点 1.2s 后闪灭"
  );
  assert.match(
    historySrc,
    /if \(passiveTurnId\) \{[\s\S]*syncEditableMessageMetadata/,
    "主面板进入被动唤醒时必须同步撤下旧编辑态防止队列暂停后编辑按钮误闪现"
  );
  assert.match(
    liveIngestSrc,
    /if \(next\.passiveActiveTurnId\) \{[\s\S]*next\.messageEditReady = false;[\s\S]*next\.editableMessage = null;/,
    "主/侧统一经 live-ingest 进入被动唤醒时必须撤下旧 messageEditReady / editableMessage"
  );

  // 7) Round-5 契约验证：单源 session-model 在途 /api/read/thread 不得复活编辑入口；冷切在途进入被动唤醒或跳过实时更新必须触发补拉
  const selectionSrc = await readFile(
    new URL("../../assets/harness/features/conversation/selection.js", import.meta.url),
    "utf8"
  );
  const sessionModelSrc = await readFile(
    new URL("../../assets/harness/features/conversation/session-model.js", import.meta.url),
    "utf8"
  );
  assert.match(
    sessionModelSrc,
    /runtimeChanged && notifiedStatus[\s\S]*latest\.messageEditReady = false;[\s\S]*latest\.editableMessage = null;/,
    "单源 reconcileThreadReadSnapshot 在途旧快照撞上新活跃/被动唤醒状态时不得复活 messageEditReady"
  );
  assert.match(
    historySrc,
    /if \(!pane\.state\.historyInitialized \|\| !pane\.state\.turns\.has\(passiveTurnId\)\)[\s\S]*scheduleReload\(\)/,
    "冷切在途进入被动唤醒时必须调度补拉避免末轮首段实时内容永久缺失"
  );
  assert.match(
    historySrc,
    /if \(turnId && !pane\.state\.turns\.has\(turnId\) && !ingestResult\?\.ingested[\s\S]*!pane\.state\.historyInitialized && !pane\.state\.historyAutoFailed\)[\s\S]*scheduleReload\(\)/,
    "冷切未初始化阶段跳过实时 item/updated 时须触发补拉，同时尊重 historyAutoFailed 熔断避免 450ms 循环闪烁"
  );

  // 8) Round-6 契约验证：模块级 pendingPassiveReadThreadId / pendingOpenReadVersion 防冷切漏交 markRead；后台 passiveSettled 标 stale
  const eventSyncSrc = await readFile(
    new URL("../../assets/harness/features/conversation/event-sync.js", import.meta.url),
    "utf8"
  );
  assert.match(
    eventSyncSrc,
    /export let pendingPassiveReadThreadId = null, pendingOpenReadVersion = null;[\s\S]*pendingPassiveReadThreadId = null;[\s\S]*pendingOpenReadVersion = null;/,
    "event-sync.js 必须维护并在 resetNotifiedPassiveState 中清理模块级 pendingPassiveReadThreadId / pendingOpenReadVersion"
  );
  assert.match(
    historySrc,
    /!curThread \|\| !pane\.state\.historyInitialized \|\| pane\.state\.historyError \|\| pane\.state\.transcriptChecking[\s\S]*setPendingPassiveReadThreadId\(id\)/,
    "passiveSettled 在 thread===null / !historyInitialized / historyError / transcriptChecking 时必须登记模块级 pendingPassiveReadThreadId"
  );
  assert.match(
    selectionSrc,
    /!initialSide && typeof setPendingOpenReadVersion === "function"[\s\S]*setPendingOpenReadVersion\(version\)/,
    "selectThread 冷切发起读取前必须登记 pendingOpenReadVersion"
  );
  assert.match(
    historySrc,
    /pendingOpenReadVersion === epoch[\s\S]*markVisibleThreadRead\(threadId,\s*\{\s*opened:\s*true\s*\}\)/,
    "主面板接管冷切后必须按原契约补交 opened: true 已读，防止空闲会话永久残留未读蓝点"
  );
  assert.match(
    liveIngestSrc,
    /if \(becomingIdle && params\.passiveSettled === true\) \{[\s\S]*store\.syncState = "stale";/,
    "后台 live-store 收到 passiveSettled=true 必须标为 stale，确保切回静默补拉后台命令终态回执"
  );

  // 9) Round-7 契约验证：onAfterThreadAndHistory 仅在当前读次有效、可见且历史成功落位时才消费挂起被动已读
  assert.match(
    historySrc,
    /onAfterThreadAndHistory\(latest,\s*\{\s*threadId,\s*isCurrent\s*\}\)[\s\S]*isCurrent\(\) && !document\.hidden && st\.historyInitialized && !st\.historyError[\s\S]*!st\.transcriptChecking && !st\.latestHistoryReadFailed[\s\S]*pendingPassiveReadThreadId === threadId/,
    "单源主面板回调不得在历史失败或短暂切后台中止时提前销毁 pendingPassiveReadThreadId / _passiveReadPending"
  );
});
