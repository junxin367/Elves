import assert from "node:assert/strict";
import test from "node:test";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { mockModules } from "./harness-ui-state/modules.mjs";

const noop = () => {};
const asyncNoop = async () => {};
const recoveryStorageMessage = error => String(error?.message || error || "");

function makeElement(tag, className = "", text = "") {
  const el = {
    tag,
    tagName: String(tag || "").toUpperCase(),
    ownerDocument: { createElement: makeElement },
    className,
    text,
    hidden: false,
    disabled: false,
    scrollTop: 0,
    attrs: {},
    dataset: {},
    children: [],
    classList: {
      add(...names) {
        const set = new Set(
          String(el.className || "")
            .split(/\s+/)
            .filter(Boolean),
        );
        for (const name of names) if (name) set.add(name);
        el.className = [...set].join(" ");
      },
      remove(...names) {
        const set = new Set(
          String(el.className || "")
            .split(/\s+/)
            .filter(Boolean),
        );
        for (const name of names) set.delete(name);
        el.className = [...set].join(" ");
      },
      toggle(name, force) {
        const set = new Set(
          String(el.className || "")
            .split(/\s+/)
            .filter(Boolean),
        );
        const shouldAdd = force === undefined ? !set.has(name) : Boolean(force);
        if (shouldAdd) set.add(name);
        else set.delete(name);
        el.className = [...set].join(" ");
        return shouldAdd;
      },
      contains(name) {
        return String(el.className || "")
          .split(/\s+/)
          .includes(name);
      },
    },
    setAttribute(key, value) {
      this.attrs[key] = value;
    },
    getAttribute(key) {
      return Object.prototype.hasOwnProperty.call(this.attrs, key) ? this.attrs[key] : null;
    },
    removeAttribute(key) {
      delete this.attrs[key];
    },
    append(...items) {
      for (const item of items) {
        if (item && typeof item === "object") item.parentElement = el;
        this.children.push(item);
      }
    },
    insertBefore(item, ref) {
      if (item && typeof item === "object") {
        const oldIdx = this.children.indexOf(item);
        if (oldIdx >= 0) this.children.splice(oldIdx, 1);
        item.parentElement = el;
      }
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, item);
      else this.children.push(item);
      return item;
    },
    removeChild(item) {
      const idx = this.children.indexOf(item);
      if (idx >= 0) this.children.splice(idx, 1);
      if (item && typeof item === "object") item.parentElement = null;
      return item;
    },
    remove() {
      this.parentElement?.removeChild?.(el);
    },
    replaceChildren(...items) {
      this.text = "";
      this.children = [];
      this.append(...items);
    },
    get textContent() {
      return this.text + this.children.map(child => (typeof child === "string" ? child : child?.textContent || "")).join("");
    },
    set textContent(value) {
      this.text = String(value ?? "");
      this.children = [];
    },
    querySelectorAll(selector) {
      const result = [];
      const wanted = String(selector || "")
        .split(",")
        .map(s => s.trim())
        .filter(Boolean);
      const visit = node => {
        if (!node || typeof node !== "object") return;
        if (wanted.includes(node.tag)) result.push(node);
        for (const child of node.children || []) visit(child);
      };
      visit(this);
      return result;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
  };
  return el;
}

function makeButton(opts) {
  const btn = makeElement("button", opts.className || "", opts.label || "");
  btn.label = opts.label || "";
  btn.accessibleLabel = opts.accessibleLabel || "";
  btn.disabled = Boolean(opts.disabled);
  btn.onClick = opts.onClick || null;
  btn.click = () => btn.onClick?.();
  return btn;
}

function createBrowserGlobals({ includeDomLocation = true, createElement = makeElement } = {}) {
  const document = {
    hidden: false,
    documentElement: { style: {} },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: noop,
    removeEventListener: noop,
    ...(includeDomLocation
      ? {
          head: makeElement("head"),
          getElementById: () => null,
          createElement,
        }
      : {}),
  };
  return {
    document,
    window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: () => true },
    ...(includeDomLocation
      ? {
          location: { href: "http://127.0.0.1/", origin: "http://127.0.0.1", pathname: "/", search: "", hash: "" },
          history: { state: {}, pushState: noop, replaceState: noop },
        }
      : {}),
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    navigator: { onLine: true, userAgent: "" },
  };
}

async function initConnectedSession(loader) {
  const actionsMod = await loader.importModule("core/actions.js");
  actionsMod.registerActions({
    ...Object.fromEntries(actionsMod.ACTION_NAMES.map(name => [name, asyncNoop])),
    renderItem: () => makeElement("article", "msg"),
  });
  const stateMod = await loader.importModule("core/state.js");
  stateMod.setConnected(true);
  stateMod.setSession({ device: { id: "dev-1", createdAtMs: 1 }, capabilities: {} });
  return { actionsMod, stateMod };
}

function createDraftPayload(overrides = {}) {
  return {
    text: "",
    skills: [],
    fileMentions: [],
    inlineQuotes: [],
    attachments: [],
    quotes: [],
    goalMode: null,
    scheduledAtMs: null,
    ...overrides,
  };
}

test("[P0-2 & P1-5] 异步问答同版本读取不复活已答问题，快照消失自动清理回执且 404/unknown 支持查回执与人工确认解锁", async () => {
  const threadId = "codex-async-1";
  const q1 = {
    id: "q-1",
    method: "remote/requestUserInputAsync",
    params: { threadId, questions: [{ id: "f1", question: "是否继续？", options: [{ label: "是" }] }] },
  };
  const q2 = {
    id: "q-2",
    method: "remote/requestUserInputAsync",
    params: { threadId, questions: [{ id: "f2", question: "选择分支", options: [{ label: "main" }] }] },
  };
  const key1 = JSON.stringify(["dev-1", threadId, "q-1"]);
  const key2 = JSON.stringify(["dev-1", threadId, "q-2"]);
  const blockingStates = new Map();
  const getState = id => {
    let st = blockingStates.get(id);
    if (!st) {
      st = {
        epoch: "",
        revision: 0,
        generation: 0,
        sourceVersion: 0,
        requests: null,
        includesAsyncQuestions: false,
        retiredEpochs: new Set(),
        completed: new Set(),
      };
      blockingStates.set(id, st);
    }
    return st;
  };
  const questionReplyReceipts = new Map([
    [key1, { id: "rec-q1", deviceId: "dev-1", threadId, requestId: "q-1", state: "pending" }],
    [key2, { id: "rec-q2", deviceId: "dev-1", threadId, requestId: "q-2", state: "pending" }],
  ]);
  const questionDrafts = new Map([
    [key1, new Map([["f1", "是"]])],
    [key2, new Map([["f2", "main"]])],
  ]);
  const mainApprovalArea = makeElement("div", "approval-area");
  let reloaded = 0,
    renderedApprovals = 0,
    mainDeckRenders = 0,
    renderedSidebar = 0,
    notifiedSide = 0;

  await withHarnessMocks(
    mockModules(["receiptContext", "composerMenus", "media", "displayLabels", "dialog", "notice"], {
      coreState: {
        session: { device: { id: "dev-1" } },
        getSidebar: () => ({ recent: [], pinnedThreads: [], projects: [] }),
      },
      coreActions: {
        mutate: async fn => fn(),
        reloadThread: async () => {
          reloaded += 1;
        },
        renderApprovals: () => {
          renderedApprovals += 1;
        },
        renderSidebar: () => {
          renderedSidebar += 1;
        },
      },
      paneRegistry: {
        getMainPaneRef: name => (name === "approvalArea" ? mainApprovalArea : null),
        notifySidePanesApprovalChanged: () => {
          notifiedSide += 1;
        },
        readMainSessionState: () => ({ selectedId: threadId, thread: { id: threadId, requests: [q2] } }),
      },
      api: {
        api: async reqPath => {
          if (reqPath === "/api/receipts/rec-q2") {
            const err = new Error("not found");
            err.code = 404;
            throw err;
          }
          throw new Error(`unexpected api: ${reqPath}`);
        },
        operationErrorState: () => "unknown",
        receiptResultState: () => "unknown",
      },
      approvalState: {
        approvalReplyKey: (tid, req) => JSON.stringify(["dev-1", tid, req?.id]),
        blockingApprovalDraftKey: (tid, req) => JSON.stringify(["dev-1", tid, req?.id]),
        blockingApprovalIdentity: (tid, req) => JSON.stringify([tid, req?.method, req?.id]),
        blockingRequestState: getState,
        questionDrafts,
        questionReplyReceipts,
        replaceBlockingRequests: (target, requests) => {
          const asyncItems = (target.requests || []).filter(r => r?.method === "remote/requestUserInputAsync");
          const blocking = (requests || []).filter(r => r?.method !== "remote/requestUserInputAsync");
          target.requests = [...blocking, ...asyncItems];
        },
        replaceAsyncQuestions: (target, requests) => {
          const blocking = (target.requests || []).filter(r => r?.method !== "remote/requestUserInputAsync");
          const asyncItems = (requests || []).filter(r => r?.method === "remote/requestUserInputAsync");
          target.requests = [...blocking, ...asyncItems];
        },
        requestsSnapshotIsVersioned: snap =>
          typeof snap?.requestsEpoch === "string" && snap.requestsEpoch.length > 0 && Number.isInteger(snap?.requestsRevision),
        setApprovalSignature: (sig, root = mainApprovalArea) => {
          if (root) root._paneApprovalSignature = sig;
        },
        setQuestionReceipt: (key, val) => {
          if (val) questionReplyReceipts.set(key, val);
          else questionReplyReceipts.delete(key);
        },
      },
      approvalDeck: {
        applyCompactApprovalDeck: (root, cards) => {
          if (root === mainApprovalArea) mainDeckRenders += 1;
          root.replaceChildren(...cards);
        },
      },
      capabilities: {
        privateInputScope: () => "scope-1",
      },
      sendState: { pendingFeedbackReady: () => true },
      claudeNotices: { claudePlanOptionLabel: () => "", claudeRewindDialogText: () => [] },
      dom: { element: makeElement },
      button: { createButton: makeButton },
      input: {
        createTextarea: ({ value = "", disabled = false } = {}) => {
          const ta = makeElement("textarea", "", "");
          ta.value = value;
          ta.disabled = disabled;
          return ta;
        },
        createActionInput: () => ({}),
        createTextInput: () => makeElement("input"),
      },
      icons: { icon: () => makeElement("span") },
    }),
    async loader => {
      const approvalRequests = await loader.importModule("features/approval-requests.js");
      const approvals = await loader.importModule("features/approvals.js");

      // 1) 初始权威快照带回 q-1 与 q-2（requestsRevision = 10）
      approvalRequests.applyBlockingRequestsSnapshot(
        threadId,
        [q1, q2],
        { requestsEpoch: "ep-1", requestsRevision: 10, requestsKnown: true },
        { render: false },
      );
      assert.equal(getState(threadId).requests.length, 2);
      const readGen = getState(threadId).generation;

      // 2) 其他端回答了 q-1，后端同一 requestsRevision=10 返回仅剩 [q2]：mergeBlockingRequestsRead 绝不复活 q-1，且自动清理 key1 回执与草稿
      const latest = { id: threadId, requests: [q2], requestsEpoch: "ep-1", requestsRevision: 10, requestsKnown: true };
      approvalRequests.mergeBlockingRequestsRead(threadId, latest, readGen);
      assert.deepEqual(
        latest.requests.map(r => r.id),
        ["q-2"],
        "同 revision 读取不得从陈旧缓存复活已答异步问题 q-1",
      );
      assert.equal(questionReplyReceipts.has(key1), false, "消失的异步问题应自动清理本地回执锁");
      assert.equal(questionDrafts.has(key1), false, "消失的异步问题应自动清理本地草稿");
      assert.equal(questionReplyReceipts.has(key2), true, "仍在待答列表中的问题 q-2 回执保持完整");

      // 3) recoverQuestionReceipts 遇到 404 应将 q-2 标记为 unknown + receiptMissing，并刷新审批区
      await approvalRequests.recoverQuestionReceipts();
      const updatedRec = questionReplyReceipts.get(key2);
      assert.equal(updatedRec.state, "unknown");
      assert.equal(updatedRec.receiptMissing, true);
      assert.ok(renderedApprovals >= 1 && notifiedSide >= 1);

      // 4) 经真实 approvals.renderApprovals 渲染侧边异步问答卡，验证 unknown 态“查回执”与“已人工确认”及主/侧联动刷新与重读
      const sideRoot = makeElement("div", "side-approval-area");
      let sideRefreshed = 0,
        sideReloaded = 0;
      const prevMainDeckRenders = mainDeckRenders;
      approvals.renderApprovals({
        root: sideRoot,
        thread: { id: threadId, requests: [q2] },
        onRefresh: () => {
          sideRefreshed += 1;
        },
        onReload: async () => {
          sideReloaded += 1;
        },
        onFit: noop,
      });
      const labels = sideRoot.querySelectorAll("button").map(b => b.label);
      assert.ok(labels.includes("查回执"), "unknown 异步问答卡须提供查回执按钮");
      assert.ok(labels.includes("已人工确认"), "unknown 异步问答卡须提供已人工确认解锁按钮");
      const manualBtn = sideRoot.querySelectorAll("button").find(b => b.label === "已人工确认");
      await manualBtn.click();
      assert.equal(questionReplyReceipts.has(key2), false, "人工确认后须清除异步问答锁定回执");
      assert.equal(sideRefreshed, 1, "侧边面板解锁须刷新自身");
      assert.ok(mainDeckRenders > prevMainDeckRenders, "侧边面板解锁必须同步刷新主面板审批区");
      assert.equal(sideReloaded, 1, "侧边面板解锁须重读侧边会话");
      assert.equal(reloaded, 1, "同会话主面板在线时须同步重读主会话");
      assert.ok(renderedSidebar >= 1);
    },
    {
      globals: {
        document: { hidden: false },
        navigator: { onLine: true },
      },
    },
  );
});

test("[P0-3 & P2-8] 定时撤回回执 404 标记 receiptMissing 并开放人工确认解锁，主会话恢复横幅同样开放忽略入口", async () => {
  // 真实执行 pending.js 的 resolvePending()：withdrawScheduledMessage 回执 404 时首次标记 receiptMissing 并保存，二次 404 不重复写盘
  const pendingSaved = [];
  let pendingObj = {
    id: "w-404",
    action: "withdrawScheduledMessage",
    deviceId: "dev-1",
    operationScope: "dev-1",
    payload: { threadId: "t-1", messageId: "sched-1" },
  };
  await withHarnessMocks(
    mockModules(["notice"], {
      api: {
        api: async () => {
          throw Object.assign(new Error("Not Found"), { code: 404 });
        },
        operationErrorState: () => null,
        receiptResultState: () => null,
        readTurnIndex: async () => ({}),
        readTurnsAround: async () => ({}),
        hydrateToolOutput: async () => ({}),
      },
      pendingStore: {
        restoreStoredPending: () => null,
        savePending: next => {
          pendingSaved.push(next);
          pendingObj = next;
        },
      },
    }),
    async loader => {
      const { stateMod } = await initConnectedSession(loader);
      const capMod = await loader.importModule("features/session/capabilities.js");
      pendingObj.operationScope = capMod.privateInputScope(stateMod.session);
      const pendingStateMod = await loader.importModule("features/conversation/pending-state.js");
      pendingStateMod.setPending(pendingObj);
      const receiptRegistryMod = await loader.importModule("features/conversation/receipt-registry.js");
      receiptRegistryMod.trackReceipt?.(pendingObj);
      const pendingMod = await loader.importModule("features/conversation/pending.js");
      await pendingMod.resolvePending(pendingObj);
      const marked = pendingSaved.at(-1);
      assert.equal(marked?.receiptMissing, true, "pending.js 遇到 withdrawScheduledMessage 404 须调用 savePending 标记 receiptMissing");
      const countAfterFirst = pendingSaved.length;
      pendingStateMod.setPending(marked);
      receiptRegistryMod.trackReceipt?.(marked);
      await pendingMod.resolvePending(marked);
      assert.equal(pendingSaved.length, countAfterFirst, "已标记 receiptMissing 后再次 404 不得重复写入");
    },
    { globals: createBrowserGlobals({ includeDomLocation: false }) },
  );

  const savedPendingCalls = [];
  const reloadedScheduled = [];
  const removedRecoveryIds = [];
  const failedInputRecoveries = new Map([
    [
      "fail-1",
      {
        id: "fail-1",
        action: "send",
        deviceId: "dev-1",
        recoveryScope: "scope-1",
        payload: { threadId: "t-1" },
        draft: { text: "失败旧稿", skills: [], attachments: [] },
      },
    ],
  ]);
  let composerUpdates = 0;
  let currentReceipt = null;

  await withHarnessMocks(
    mockModules(
      [
        "datetime",
        "notice",
        "popup",
        "tooltip",
        "api",
        "claudeNotices",
        "compaction",
        "receiptContext",
        "composerSubmission",
        "goalState",
        "messageEdit",
        "queue",
        "instances",
        "related",
        "creationState",
        "draftRestore",
        "metrics",
        "scheduledState",
      ],
      {
        coreActions: { renderQueuedEditRecoveryControls: noop },
        coreState: { session: { device: { id: "dev-1" } } },
        stores: {
          recoveryStore: {
            remove: async (_s, _k, rid) => {
              removedRecoveryIds.push(rid);
            },
          },
        },
        util: { randomId: () => "rand-aux" },
        recoveryStore: { recoveryStorageMessage },
        button: { createButton: makeButton },
        dialog: { createModalDialog: () => ({ open: false, close: noop, remove: noop }) },
        dom: { element: makeElement },
        approvals: { renderApprovals: noop },
        pendingStore: { savePending: (...args) => savedPendingCalls.push(args) },
        receiptRegistry: {
          receiptById: rid => (currentReceipt && currentReceipt.id === rid ? currentReceipt : null),
          receiptForPayload: () => currentReceipt,
        },
        status: { createGoalStatusController: () => ({ render: noop, stopTimer: noop, dispose: noop }) },
        queueState: { queuedEditActions: new Set(["beginQueuedEdit", "commitQueuedEdit", "cancelQueuedEdit", "dismissQueuedEdit"]) },
        capabilities: { privateInputScope: () => "scope-1" },
        composerRules: {
          buildSchedulePresets: () => [],
          fitFloatingApprovalArea: noop,
          isPersistentSideThread: () => true,
          maxScheduledAtMs: () => 0,
          minScheduledAtMs: () => 0,
          scheduleInputValueMs: () => 0,
        },
        drafts: {
          failedInputRecoveries,
          inputDraftEmpty: d => !d?.text,
          persistInputDraft: asyncNoop,
        },
        promptEditor: { promptSelection: () => null },
        scheduledMessage: {
          reloadScheduledMessages: async tid => {
            reloadedScheduled.push(tid);
          },
        },
        sendState: { pendingFeedbackReady: () => true },
      },
    ),
    async loader => {
      const { createSessionAuxController } = await loader.importModule("features/composer/session-aux-controller.js");
      const makeHarness = receipt => {
        currentReceipt = receipt;
        const pendingArea = makeElement("div", "pending-area");
        const controller = createSessionAuxController({
          pane: { primaryMain: true, reloadQueue: asyncNoop, reloadThread: asyncNoop },
          capabilities: { allowCreating: true, queuedEdit: true, allowEdit: true, fullScheduledControls: true, fullGoalControls: false },
          getThreadId: () => "t-1",
          isCreating: () => false,
          getOwnerScope: () => "scope-1",
          getDraftKey: () => "t-1",
          dom: {
            prompt: makeElement("div"),
            queuedArea: makeElement("div"),
            scheduledArea: makeElement("div"),
            goalArea: makeElement("div"),
            pendingArea,
            approvalArea: makeElement("div"),
            metricsNode: makeElement("div"),
          },
          state: { sending: false, stopping: false },
          attachments: { isLoading: () => false },
          isDisposed: () => false,
          isScopeValid: () => true,
          isMissing: () => false,
          isReadOnly: () => false,
          activeThread: () => ({ id: "t-1", backend: "codex" }),
          activePaneBackend: () => "codex",
          activePaneInstanceId: () => "codex:local",
          getPendingReceipt: () => currentReceipt,
          canTakeFocus: () => false,
          draftSnapshot: () => ({ text: "用户已开始写新草稿", skills: [], attachments: [] }),
          rememberDraft: noop,
          restoreDraft: noop,
          updateComposer: () => {
            composerUpdates += 1;
          },
        });
        controller.renderPendingArea();
        return { pendingArea, controller };
      };

      // 1) 普通 unknown 态 withdrawScheduledMessage：只给“查回执”，不提前开放“已人工确认”
      const normalUnknown = {
        id: "w-1",
        action: "withdrawScheduledMessage",
        payload: { threadId: "t-1" },
        deviceId: "dev-1",
        receiptState: "unknown",
      };
      const hNormal = makeHarness(normalUnknown);
      const normalBtns = hNormal.pendingArea.children[0].querySelectorAll("button").map(b => b.label);
      assert.deepEqual(normalBtns, ["查回执"]);

      // 2) 404 (receiptMissing: true) withdrawScheduledMessage：开放“已人工确认”，点击后清除回执并刷新定时消息列表
      const missing404 = {
        id: "w-2",
        action: "withdrawScheduledMessage",
        payload: { threadId: "t-1" },
        deviceId: "dev-1",
        receiptState: "unknown",
        receiptMissing: true,
      };
      const h404 = makeHarness(missing404);
      const missingBtns = h404.pendingArea.children[0].querySelectorAll("button");
      assert.deepEqual(
        missingBtns.map(b => b.label),
        ["查回执", "已人工确认"],
      );
      await missingBtns[1].click();
      assert.equal(savedPendingCalls.length, 1);
      assert.equal(savedPendingCalls[0][0], null);
      assert.deepEqual(reloadedScheduled, ["t-1"], "解除定时撤回锁定后须刷新定时消息列表");
      assert.ok(composerUpdates >= 1);

      // 3) P2-8：主会话（allowCreating: true）失败输入恢复横幅同样渲染“忽略”，点击后不需清空草稿即可丢弃并即时重绘 pendingArea
      const recoveryBanner = h404.pendingArea.children[1];
      const recoveryBtns = recoveryBanner.querySelectorAll("button");
      assert.deepEqual(
        recoveryBtns.map(b => b.label),
        ["恢复输入", "忽略"],
      );
      recoveryBtns[1].click();
      assert.equal(failedInputRecoveries.has("fail-1"), false);
      assert.deepEqual(removedRecoveryIds, ["fail-1"]);
      assert.equal(h404.pendingArea.children.length, 1, "点击忽略后 pendingArea 须立刻重绘并移除恢复横幅");
    },
  );
});

test("[P1-4] 空闲历史行内编辑在目标消失或外部新轮次/压缩时自动退出并保留未提交修改，提交在途中绝不误退", async () => {
  const recovered = [];
  let composerUpdates = 0,
    scheduledMsgs = 0;
  const notices = [];
  let turns = new Map();

  await withHarnessMocks(
    mockModules(
      [
        "platform",
        "clipboard",
        "api",
        "backgroundTasks",
        "draftRestore",
        "drafts",
        "metrics",
        "modelCatalog",
        "scheduledMessage",
        "composerRules",
        "fileMentions",
        "modelChoice",
        "promptEditor",
        "compaction",
        "eventSync",
        "selectionState",
        "liveStore",
        "pendingState",
        "receiptContext",
        "receiptRegistry",
        "transcriptEvents",
        "transcript",
        "render",
        "userContent",
        "queue",
        "sentDisplay",
        "goalState",
        "connectionState",
        "relatedState",
        "related",
        "threadDisplay",
        "deletionState",
        "shellState",
      ],
      {
        button: { createButton: makeButton },
        dom: { element: makeElement },
        icons: { icon: () => makeElement("span") },
        notice: { notice: (msg, isErr) => notices.push({ msg, isErr }) },
        coreActions: {
          mutate: async fn => fn(),
          scheduleMessages: () => {
            scheduledMsgs += 1;
          },
          updateComposer: () => {
            composerUpdates += 1;
          },
        },
        paneRegistry: {
          readMainSessionState: () => ({
            selectedId: "t-edit",
            turns,
            turnVersions: new Map(),
            turnFieldVersions: new Map(),
            itemVersions: new Map(),
            transcriptEvents: new Map(),
          }),
        },
        coreState: {
          session: { device: { id: "dev-1" } },
          getSidebar: () => ({ recent: [], pinnedThreads: [], projects: [] }),
        },
        stores: {
          readCache: { delete: asyncNoop },
          transcriptCache: { delete: asyncNoop },
        },
        util: { randomId: () => "rand-1" },
        sendState: { sending: false },
        sharedState: { sharedSettingsState: {} },
        historyState: {
          completedItem: () => false,
          currentClaudeHistoryOrder: () => "asc",
          mergeLiveText: (a, b) => b || a,
        },
        model: { splitQuotesByPlacement: () => ({ inline: [], cards: [] }) },
        queueState: { queuedActionBusy: () => false },
        actionCapabilities: { threadSentMessageEditAllowed: () => true },
        capabilities: {
          normalizeRelatedView: () => null,
          privateInputScope: () => "scope-1",
        },
        instances: { threadLocation: () => null },
        threadCache: {
          readScope: () => "scope-1",
          threadDisplayKey: () => "",
          threadEphemeralState: () => ({}),
        },
      },
    ),
    async loader => {
      // 同一个 loader 实例内同时导入 message-edit.js 与 history.js，共享真实模块级 editingMessage 活绑定。
      const messageEdit = await loader.importModule("features/messages/message-edit.js");
      const history = await loader.importModule("features/conversation/history.js");

      messageEdit.registerMessageEditRecovery(async record => {
        recovered.push(record);
      });

      // 1) 提交在途（submitting: true）绝不被 abortIdleMessageEdit 中断
      messageEdit.setEditingMessage({
        threadId: "t-edit",
        turnId: "turn-2",
        messageId: "m-2",
        text: "修改中",
        originalText: "原文",
        quotes: [],
        originalQuotes: [],
        submitting: true,
      });
      assert.equal(messageEdit.abortIdleMessageEdit("t-edit", { reason: "会话已开始新轮次" }), false);
      assert.ok(messageEdit.editingMessage, "提交在途的行内编辑不得被自动退出");

      // 2) 空闲态目标轮次被 pruneCachedHistory 裁剪时，自动退出并保存未提交文字与引用
      messageEdit.setEditingMessage({
        threadId: "t-edit",
        turnId: "turn-2",
        messageId: "m-2",
        text: "已修改未提交内容",
        originalText: "原文",
        quotes: [{ id: "q1", text: "引用片段" }],
        originalQuotes: [],
        submitting: false,
      });
      turns = new Map([
        ["turn-1", { id: "turn-1", items: [{ id: "m-1", type: "userMessage" }] }],
        ["turn-2", { id: "turn-2", items: [{ id: "m-2", type: "userMessage" }] }],
      ]);
      history.pruneCachedHistory([{ id: "turn-1", items: [{ id: "m-1", type: "userMessage" }] }], 1);
      assert.equal(messageEdit.editingMessage, null, "目标轮次被裁剪后空闲编辑态必须自动退出");
      assert.equal(recovered.length, 1, "未提交的编辑内容必须写入失败输入恢复横幅");
      assert.equal(recovered[0].draft.text, "已修改未提交内容");
      assert.equal(recovered[0].draft.quotes.length, 1);
      assert.ok(composerUpdates >= 1 && scheduledMsgs >= 1);
      assert.match(notices.at(-1).msg, /已保留/);
    },
  );

  // 3) 真实执行 history-view.js 与 events.js：复用缓存编辑节点刷新 updateMessageEditor，目标消失自动退出；turn/started 与 contextCompaction 触发 abortIdleMessageEdit
  let editorUpdateCalls = 0;
  const hvAborts = [];
  const cachedEditNode = makeElement("article", "msg user");
  cachedEditNode.dataset = {};
  const hvRoot = makeElement("div", "messages");
  hvRoot.querySelector = () => null;
  hvRoot.clientHeight = 600;
  hvRoot.scrollHeight = 600;
  await withHarnessMocks(
    mockModules([], {
      messageEdit: {
        editingMessage: { threadId: "t-edit", turnId: "turn-1", messageId: "m-1" },
        abortIdleMessageEdit: (tid, opts) => hvAborts.push({ tid, opts }),
        updateMessageEditor: () => {
          editorUpdateCalls += 1;
        },
        messageEditor: () => cachedEditNode,
      },
      items: {
        renderItem: () => makeElement("article", "msg"),
        renderTurnActivity: () => null,
        itemSignature: item => String(item?.id || ""),
        shouldMergeActivity: () => false,
      },
      dom: {
        element: makeElement,
        button: (text, label, onClick, cls) => makeButton({ label: text, accessibleLabel: label, onClick, className: cls }),
      },
    }),
    async loader => {
      await initConnectedSession(loader);
      const hvMod = await loader.importModule("features/conversation/history-view.js");
      const { createWindowedTranscriptController } = await loader.importModule("features/conversation/windowed-transcript.js");
      const editItem = { id: "m-1", type: "userMessage", content: [{ type: "text", text: "原文" }] };
      const turns = new Map([["turn-1", { id: "turn-1", status: "completed", items: [editItem] }]]);
      const paneCtx = {
        mode: "main",
        root: hvRoot,
        windowController: createWindowedTranscriptController(),
        threadId: "t-edit",
        backend: "codex",
        creating: false,
        historyInitialized: true,
        thread: { id: "t-edit", backend: "codex", status: { type: "idle" } },
        turns,
        transcriptEvents: new Map(),
        renderedItems: new Map(),
        renderedTurns: new Map(),
        renderedActivities: new Map(),
        followMessages: true,
        sessionPlan: null,
        historyCursor: null,
        historyError: "",
        capabilities: { allowEdit: true, allowFork: false, allowCreating: false },
        getSortedTurns: () => [...paneCtx.turns.values()],
        isReadOnly: () => false,
        isActiveThread: () => false,
        compactionLocked: () => false,
        onRendered: noop,
        afterRender: noop,
        syncEmptyState: noop,
      };
      // 首次渲染建立缓存，二次渲染命中缓存复用节点并触发 updateMessageEditor()
      hvMod.renderMessages(true, paneCtx);
      hvMod.renderMessages(true, paneCtx);
      assert.ok(editorUpdateCalls >= 1, "history-view 复用缓存编辑节点时须刷新 updateMessageEditor()");
      assert.equal(hvAborts.length, 0);

      // 目标消息从记录中消失 -> 触发 abortIdleMessageEdit
      paneCtx.turns = new Map([
        ["turn-2", { id: "turn-2", status: "completed", items: [{ id: "m-other", type: "userMessage", content: [{ type: "text", text: "其他" }] }] }],
      ]);
      paneCtx.renderedItems.clear();
      hvMod.renderMessages(true, paneCtx);
      assert.equal(hvAborts.length, 1, "history-view 渲染后编辑目标已不在当前记录时须自动触发 abortIdleMessageEdit");
      assert.equal(hvAborts[0].tid, "t-edit");
    },
    { globals: createBrowserGlobals() },
  );

  const evAborts = [];
  await withHarnessMocks(
    mockModules(["notice"], {
      messageEdit: {
        editingMessage: { threadId: "t-edit", turnId: "turn-1", messageId: "m-1" },
        abortIdleMessageEdit: (tid, opts) => evAborts.push({ tid, opts }),
      },
    }),
    async loader => {
      await initConnectedSession(loader);
      const eventsMod = await loader.importModule("features/conversation/events.js");
      eventsMod.receive({
        method: "turn/started",
        params: { threadId: "t-edit", turn: { id: "turn-new", status: "inProgress", items: [] } },
      });
      eventsMod.receive({
        method: "item/started",
        params: { threadId: "t-edit", afterItemId: "m-1", item: { id: "cmp-1", type: "contextCompaction" } },
      });
      assert.equal(evAborts.length, 2, "events.js 收到 turn/started 与 contextCompaction 时均须触发 abortIdleMessageEdit");
      assert.equal(evAborts[0].tid, "t-edit");
      assert.equal(evAborts[1].tid, "t-edit");
    },
    { globals: createBrowserGlobals() },
  );
});

test("[P1-6] 目标恢复遇 404 删会话与跨会话待确认不死锁，旧排队编辑核对 404/失败提供人工确认解锁", async () => {
  // 1) goal/composer-submission.js：/api/read/thread 返回 404 时解除锁定，且其他会话 pending 不禁用本会话核对按钮
  const goalRecoveries = new Map();
  const savedPendings = [];
  const notices = [];
  let persistedGoals = 0,
    composerUpdates = 0;
  let confirmResult = false;
  let installedPending = null;
  const recA = {
    id: "goal-rec-a",
    action: "send",
    deviceId: "dev-1",
    recoveryState: "unknown",
    payload: { threadId: "thread-a", goalMode: "g1" },
    draft: { text: "目标内容", skills: [], attachments: [], goalMode: "g1" },
  };
  const otherThreadPending = { id: "other-pending", action: "send", payload: { threadId: "thread-b" }, deviceId: "dev-1" };
  goalRecoveries.set("thread-a", recA);

  await withHarnessMocks(
    mockModules(["stores", "draftRestore", "newChatSettings", "promptEditor", "messageEdit", "queueState", "deletionState"], {
      recoveryStore: { recoveryStorageMessage },
      button: { createButton: makeButton },
      dialog: { confirmAction: async () => confirmResult },
      dom: { element: makeElement },
      notice: { notice: (msg, err) => notices.push({ msg, err }) },
      coreActions: {
        updateComposer: () => {
          composerUpdates += 1;
        },
      },
      paneRegistry: {
        readMainSessionState: () => ({ selectedId: "thread-a", creating: false }),
      },
      coreState: { session: { device: { id: "dev-1" } } },
      api: {
        api: async reqPath => {
          if (reqPath === "/api/read/thread") {
            const err = new Error("not found");
            err.code = 404;
            throw err;
          }
          throw new Error(`unexpected: ${reqPath}`);
        },
      },
      drafts: {
        draftKey: () => "thread-a",
        recoveryScope: "scope-1",
      },
      sendState: { pendingFeedbackReady: () => true },
      pendingState: { pending: otherThreadPending },
      receiptRegistry: {
        installReceipt: val => {
          installedPending = val;
        },
        receiptById: rid => (installedPending?.id === rid ? installedPending : null),
        receiptForPayload: ({ threadId }) => (threadId === "thread-b" ? otherThreadPending : installedPending || null),
      },
      receiptContext: { receiptInView: () => true },
      pendingStore: {
        savePending: (val, target) => {
          savedPendings.push([val, target]);
          installedPending = val;
        },
      },
      goalComposer: {
        dismissGoalComposerRecovery: r => goalRecoveries.delete(r.payload.threadId),
        persistGoalComposerRecoveries: () => {
          persistedGoals += 1;
        },
      },
      goalState: {
        goalComposerAction: () => true,
        goalComposerReceiptMessage: () => "目标状态未知",
        goalComposerRecoveries: goalRecoveries,
        goalRecordThreadId: r => r.payload?.threadId || null,
        unfinishedGoal: () => false,
      },
      capabilities: { privateInputScope: () => "scope-1" },
    }),
    async loader => {
      const goalSubmission = await loader.importModule("features/goal/composer-submission.js");
      const stage = makeElement("div");
      goalSubmission.renderGoalComposerRecovery(stage);
      const confirmBtn = stage.querySelectorAll("button").find(b => b.label === "已人工核对");
      assert.ok(confirmBtn, "目标恢复条应渲染已人工核对按钮");
      assert.equal(confirmBtn.disabled, false, "其他会话 thread-b 的 pending 不得禁用 thread-a 的目标核对按钮");
      // R1-Bug2 回归：确认弹窗点“取消”不得提前调用 savePending(record) 污染 elves-pending
      await confirmBtn.click();
      assert.equal(savedPendings.length, 0, "取消目标核对弹窗不得提前写入 savePending");
      assert.equal(goalRecoveries.has("thread-a"), true, "取消弹窗须保持原目标恢复记录");
      // 确认后 404 解除锁定
      confirmResult = true;
      await confirmBtn.click();
      assert.equal(goalRecoveries.has("thread-a"), false, "目标会话 404 不存在时人工核对应直接解除锁定");
      assert.equal(savedPendings.length, 0, "未写入 receipt-registry 的恢复记录在 404 解锁时不得误清其他会话 pending");
      assert.ok(persistedGoals >= 1 && composerUpdates >= 1);
      assert.match(notices.at(-1).msg, /不存在，已解除锁定/);
    },
  );

  // 2) queue/queued-edit-recovery.js：/api/read/queueEdit 返回 404 后提供“已人工确认”，且具备确认窗 TOCTOU 二次校验
  let finishedEdit = null,
    savedCleared = false,
    qeUpdates = 0;
  let queueStateRef = null;
  const qePending = { id: "p-qe", action: "editQueued", payload: { threadId: "t-q", editId: "e-old" }, deviceId: "dev-1" };
  let qeSelectedId = "t-q";
  let switchDuringConfirm = false;

  await withHarnessMocks(
    mockModules(["platform", "clipboard", "drafts", "promptEditor", "model", "queue"], {
      sha256: { sha256Hex: async () => "0" },
      button: { createButton: makeButton },
      dialog: {
        confirmAction: async () => {
          if (switchDuringConfirm) qeSelectedId = "other-thread";
          return true;
        },
      },
      dom: { element: makeElement },
      coreActions: {
        mutate: async fn => fn(),
        updateComposer: () => {
          qeUpdates += 1;
        },
      },
      paneRegistry: {
        readMainSessionState: () => ({ selectedId: qeSelectedId, queueVersion: 1 }),
      },
      coreState: { session: { device: { id: "dev-1" } } },
      api: {
        api: async () => {
          const err = new Error("会话不存在");
          err.code = 404;
          throw err;
        },
      },
      fileMentions: { MAX_FILE_MENTIONS: 32 },
      pendingState: {
        pending: { id: "other-main-pending", action: "send", payload: { threadId: "other-thread" }, deviceId: "dev-1" },
        validQueuedImageSources: () => true,
        validSkillSelection: () => true,
      },
      pendingStore: {
        savePending: (val, rec) => {
          if (val === null && rec?.id === "p-qe") savedCleared = true;
        },
      },
      receiptRegistry: {
        receiptForPayload: ({ threadId }) => (threadId === "t-q" ? qePending : null),
      },
      receiptContext: { captureReceiptOwner: () => null },
      queuedEdit: {
        completeQueuedEditAction: asyncNoop,
        finishQueuedMessageEdit: edit => {
          finishedEdit = edit;
          queueStateRef.queuedEdits.delete(edit.threadId);
        },
      },
      capabilities: { privateInputScope: () => "scope-1" },
    }),
    async loader => {
      // 使用真实 features/queue/state.js 保持 queuedEditCheckVersion 的 ESM 活绑定。
      const queueState = await loader.importModule("features/queue/state.js");
      queueStateRef = queueState;
      queueState.queuedEdits.set("t-q", { threadId: "t-q", editId: "e-old", text: "旧修改" });
      queueState.setQueuedEditCheckVersion(1);

      const qeRecovery = await loader.importModule("features/queue/queued-edit-recovery.js");
      await qeRecovery.checkQueuedMessageEdit("t-q", "e-old");
      assert.equal(queueState.queuedEditChecks.get("e-old").notFound, true);

      const qeStage = makeElement("div");
      qeRecovery.renderQueuedEditRecoveryControls(qeStage, "t-q", "e-old");
      const manualUnlock = qeStage.querySelectorAll("button").find(b => b.label === "已人工确认");
      assert.ok(manualUnlock, "queueEdit 核对 404/失败时必须提供已人工确认解锁入口");
      // R1-Bug1 回归：确认弹窗期间切换会话时 TOCTOU 校验拦截，不误清回执或编辑
      switchDuringConfirm = true;
      await manualUnlock.click();
      assert.equal(savedCleared, false, "弹窗期间切会话后不得误清回执");
      assert.equal(queueState.queuedEditChecks.has("e-old"), true);
      // 切回原会话正常确认：即使全局 pending 指向其他会话，也通过 receiptForPayload({ threadId }) 准确清理原会话回执
      qeSelectedId = "t-q";
      switchDuringConfirm = false;
      await manualUnlock.click();
      assert.equal(savedCleared, true);
      assert.equal(finishedEdit?.editId, "e-old");
      assert.equal(queueState.queuedEditChecks.has("e-old"), false);
      assert.ok(qeUpdates >= 1);
    },
  );
});

test("[P1-7 & P2-8] 清空可见草稿自动清除 scheduledMessageDrafts，threadHasUnsentDraft 忽略旧 queuedEdits，定时撤回同步侧边面板", async () => {
  let promptValue = " 定时正文";
  let scheduledAt = Date.now() + 60_000;

  await withHarnessMocks(
    mockModules(["skillPath", "dom", "notice", "coreState", "stores", "creationState", "optionsState", "goalState", "model", "deletionState"], {
      permissions: { permissionModeKnown: () => false },
      recoveryStore: { recoveryStorageMessage },
      paneRegistry: {
        getMainPaneAttachments: () => ({ snapshot: () => [] }),
        getMainPaneRef: () => ({ value: promptValue }),
        readMainComposerState: () => ({
          selectedSkills: [],
          selectedFileMentions: [],
          selectedInlineQuotes: [],
          quotedReferences: [],
          selectedGoal: null,
          selectedScheduledAt: scheduledAt,
          selectedModel: "old-model",
          selectedEffort: "high",
        }),
        readMainSessionState: () => ({ selectedId: "t-sched", creating: false }),
      },
      util: { randomId: () => "rand-draft" },
      fileMentions: { MAX_FILE_MENTIONS: 32 },
      promptEditor: { serializeComposerPromptParts: () => promptValue },
      pendingState: { validSkillSelection: () => true },
      queueState: { queuedEdits: new Map([["t-legacy-edit", { editId: "old" }]]) },
      capabilities: { privateInputScope: () => "scope-1" },
      threadCache: { threadEphemeralState: () => ({}) },
    }),
    async loader => {
      const draftsMod = await loader.importModule("features/composer/drafts.js");
      const { scheduledMessageDrafts } = draftsMod;

      // 1) 非空定时撤回草稿保留 scheduledMessage 元数据
      draftsMod.storeDraft(
        "t-sched",
        createDraftPayload({
          text: " 定时正文",
          scheduledAtMs: scheduledAt,
          scheduledMessage: { withdrawalId: "w-1", model: "old-model", reasoningEffort: "high", permissionMode: "bypassPermissions" },
        }),
      );
      assert.equal(scheduledMessageDrafts.has("t-sched"), true);
      assert.equal(draftsMod.threadHasUnsentDraft("t-sched"), true);

      // 2) 删除时间标签但保留正文：仍保留 scheduledMessage
      scheduledAt = null;
      draftsMod.storeDraft(
        "t-sched",
        createDraftPayload({
          text: "改成立即发送",
          scheduledMessage: { withdrawalId: "w-1", model: "old-model", reasoningEffort: "high", permissionMode: "bypassPermissions" },
        }),
      );
      assert.equal(scheduledMessageDrafts.has("t-sched"), true);

      // 3) 清空全部可见内容：snapshotDraft 不再附着 scheduledMessage，storeDraft 清除 scheduledMessageDrafts，inputDraftEmpty 与 threadHasUnsentDraft 均为一致空态
      promptValue = "";
      const snapEmpty = draftsMod.snapshotDraft();
      assert.equal(snapEmpty.scheduledMessage, undefined, "可见内容已空时 snapshotDraft 不得再携带陈旧 scheduledMessage");
      assert.equal(draftsMod.inputDraftEmpty(snapEmpty), true);
      draftsMod.storeDraft(
        "t-sched",
        createDraftPayload({
          scheduledMessage: { withdrawalId: "w-1", model: "old-model" },
        }),
      );
      assert.equal(scheduledMessageDrafts.has("t-sched"), false, "清空可见内容后 storeDraft 必须同步清理 scheduledMessageDrafts");
      assert.equal(draftsMod.threadHasUnsentDraft("t-sched"), false);
      assert.equal(
        draftsMod.inputDraftEmpty({ text: "", scheduledMessage: { withdrawalId: "w-1" } }),
        false,
        "inputDraftEmpty 对非空 scheduledMessage 判定一致",
      );

      // 4) P2-8：threadHasUnsentDraft 不再因旧 queuedEdits Map 残余键误报未发送草稿
      assert.equal(draftsMod.threadHasUnsentDraft("t-legacy-edit"), false);
    },
  );

  // 5) P1-7：真实执行 scheduled-message.js applyScheduledMessageWithdrawal：撤回后同步同会话已打开侧边面板
  const sideRestores = [];
  let sideSchedChanged = 0;
  let sideReceiptChanged = 0;
  let sideComposerUpdated = 0;
  const mockSidePane = {
    id: "side-1",
    primaryMain: false,
    disposed: false,
    threadId: "t-sched",
    state: { selectedId: "t-sched" },
    composer: {
      restoreDraft: key => sideRestores.push(key),
      onScheduledMessagesChanged: () => {
        sideSchedChanged += 1;
      },
      onReceiptChanged: () => {
        sideReceiptChanged += 1;
      },
      updateComposer: () => {
        sideComposerUpdated += 1;
      },
    },
  };
  await withHarnessMocks(
    mockModules(["notice"], {
      stores: {
        recoveryStore: {
          put: asyncNoop,
          remove: asyncNoop,
          list: async () => [],
          listMany: async () => [],
          clear: asyncNoop,
        },
        readCache: {
          get: async () => null,
          put: asyncNoop,
          remove: asyncNoop,
          clear: asyncNoop,
        },
        transcriptCache: {
          get: () => null,
          put: () => undefined,
          takeView: () => null,
          remove: noop,
          clear: noop,
        },
      },
    }),
    async loader => {
      const { stateMod } = await initConnectedSession(loader);
      const capMod = await loader.importModule("features/session/capabilities.js");
      const paneRegistryMod = await loader.importModule("core/pane-registry.js");
      paneRegistryMod.registerConversationPane(mockSidePane);
      const schedMod = await loader.importModule("features/composer/scheduled-message.js");
      const record = {
        id: "w-side-sync",
        deviceId: "dev-1",
        operationScope: capMod.privateInputScope(stateMod.session),
        selectionToken: "tok-1",
        payload: { threadId: "t-sched", messageId: "sm-1" },
      };
      const result = {
        ok: true,
        messageId: "sm-1",
        threadId: "t-sched",
        sendAtMs: Date.now() + 60_000,
        draft: { threadId: "t-sched", prompt: "撤回回到草稿", images: [], files: [], model: "gpt-5", reasoningEffort: "medium" },
      };
      await schedMod.applyScheduledMessageWithdrawal(record, result, { interactive: true });
      assert.deepEqual(sideRestores, ["t-sched"], "撤回完成后须调用同会话侧边面板 composer.restoreDraft(key)");
      assert.equal(sideSchedChanged, 1, "撤回完成后须通知同会话侧边面板刷新定时消息状态");
      assert.equal(sideReceiptChanged, 1);
      assert.equal(sideComposerUpdated, 1);
    },
    { globals: createBrowserGlobals({ createElement: () => ({ style: {}, setAttribute: noop }) }) },
  );
});
