import { deferred, noop } from "./fixtures.mjs";
import { TestElement } from "./element.mjs";

export class ReceiptElement extends TestElement {
  constructor(tag, className, text, ownerDoc = null) {
    super(tag, className, text);
    Object.assign(this, { ownerDocument: ownerDoc, id: "", title: "", type: "", value: "", hidden: false, disabled: false, scrollTop: 0 });
  }
  dispatchEvent(event) {
    const evt = event && typeof event === "object" ? event : { type: String(event) };
    evt.target ??= this;
    evt.currentTarget = this;
    evt.preventDefault ??= () => {
      evt.defaultPrevented = true;
    };
    evt.stopPropagation ??= noop;
    evt.stopImmediatePropagation ??= noop;
    for (const fn of [...(this.listeners.get(evt.type) || [])]) fn.call(this, evt);
    if (evt.type === "click" && typeof this.onclick === "function") this.onclick(evt);
    return !evt.defaultPrevented;
  }
  click() {
    this.dispatchEvent({ type: "click", button: 0 });
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
  }
  scrollIntoView() {}
}

function receiptControls(doc) {
  const pendingArea = doc.createElement("div");
  pendingArea.id = "pending-area";
  const queuedArea = doc.createElement("div");
  queuedArea.id = "queued-area";
  const scheduledArea = doc.createElement("div");
  const goalArea = doc.createElement("div");
  const approvalArea = doc.createElement("div");
  const metricsNode = doc.createElement("div");
  const prompt = doc.createElement("textarea");
  prompt.id = "prompt";
  doc.body.append(pendingArea, queuedArea, scheduledArea, goalArea, approvalArea, metricsNode, prompt);
  return {
    aux: { prompt, queuedArea, scheduledArea, goalArea, pendingArea, approvalArea, metricsNode },
    send: {
      prompt,
      optimizeBtn: doc.createElement("button"),
      fastBtn: doc.createElement("button"),
      ownershipRetryBtn: doc.createElement("button"),
      ownershipReleaseBtn: doc.createElement("button"),
      permissionsBtn: doc.createElement("button"),
      projectSelect: null,
    },
  };
}

// 各分片保留自己的 DOM 和存储语义。主会话与侧会话必须分别创建队列、草稿和未决请求。
export function createReceiptFixture({ doc, createWindow, side, refresh, sessionStorage, localStorage }) {
  const controls = receiptControls(doc);
  const { queuedArea, pendingArea } = controls.aux;
  const window = createWindow(doc);
  window.location = new URL("http://127.0.0.1:45222/");
  const requests = [];
  const refreshes = [];
  const clearedDrafts = [];
  const timers = new Map();
  let sequence = 0;
  const draft = {
    text: "操作期间保留的普通草稿",
    skills: [{ name: "skill-a", path: "/skill-a" }],
    attachments: [{ kind: "inline", dataUrl: "data:image/png;base64,AQID" }],
  };
  const mainState = {
    creating: false,
    selectedId: side || "main",
    selectionVersion: 1,
    selectionToken: "selected-a",
    thread: { id: side || "main", queuedMessages: [{ id: "queued-a", text: "原队列正文" }] },
    turns: new Map(),
    queueVersion: 0,
    goalVersion: 0,
    followMessages: true,
    historyScrollTop: 0,
    messageVersion: 0,
  };
  const mainPane = {
    id: "main",
    primaryMain: true,
    visible: true,
    disposed: false,
    capabilities: { allowCreating: true, queuedEdit: true, allowEdit: true, fullGoalControls: true },
    get bindingEpoch() {
      return mainState.selectionVersion;
    },
    streamKeyPrefix: "",
    refs: { queuedArea, pendingArea },
    state: mainState,
    reloadThread() {
      refreshes.push("thread");
      return refresh();
    },
    reloadQueue() {
      refreshes.push("queue");
      return refresh();
    },
    scheduleMessages: noop,
    renderMessages: noop,
  };
  return {
    mainState,
    mainPane,
    controls,
    requests,
    refreshes,
    timers,
    draft,
    clearedDrafts,
    // 请求与定时器沿用同一个序列，便于重现回执和超时交错到达的场景。
    randomId: () => `queue-receipt-${++sequence}`,
    request(path, payload, requestId) {
      const response = deferred();
      requests.push({ path, payload, requestId, ...response });
      return response.promise;
    },
    clearSubmittedDraft(...args) {
      clearedDrafts.push(args);
      draft.text = "";
    },
    globals: {
      document: doc,
      window,
      location: window.location,
      sessionStorage,
      localStorage,
      setTimeout(callback, delay) {
        const id = ++sequence;
        timers.set(id, { callback, delay });
        return id;
      },
      clearTimeout: id => timers.delete(id),
    },
  };
}

export function initializeReceiptSession(fixture, { stateMod, actionsMod, pendingMod, pendingStoreMod }, actions) {
  stateMod.setSession({ device: { id: "device-a", createdAtMs: 1 }, capabilities: {} });
  stateMod.setConnected(true);
  stateMod.setBusy(false);
  stateMod.setStopping(false);
  actionsMod.registerActions({
    mutate: (...args) => pendingMod.mutate(...args),
    reloadThread: () => fixture.mainPane.reloadThread(),
    renderQueueArea: noop,
    renderSidebar: noop,
    updateComposer: noop,
    ...actions,
  });
  // 恢复已持久化的 pending（与生产冷启动一致）
  pendingStoreMod.restoreStoredPending();
  // 面板注册表、草稿快照和两个控制器必须读写同一份输入状态。
  return receiptComposerState(stateMod);
}

function receiptComposerState(state) {
  return {
    selectedSkills: [],
    selectedGoal: null,
    selectedScheduledAt: null,
    get sending() {
      return state.getBusy() === true;
    },
    set sending(value) {
      state.setBusy(Boolean(value));
    },
    get stopping() {
      return state.getStopping() === true;
    },
    set stopping(value) {
      state.setStopping(Boolean(value));
    },
    sendingPayload: null,
    compactingSubmit: false,
  };
}

// 两个控制器使用同一面板、输入框和会话归属；回执来源和新建会话的模型选择由场景传入。
export function mountReceiptControllers(
  fixture,
  { auxCtrlMod, sendCtrlMod, composerState, isCreating, getOwnerScope, activePaneBackend, activePaneInstanceId, getPendingReceipt },
) {
  const { mainPane, mainState, controls, draft } = fixture;
  const bindings = {
    pane: mainPane,
    capabilities: mainPane.capabilities,
    getThreadId: () => mainState.selectedId,
    getDraftKey: () => mainState.selectedId,
    isCreating,
    getOwnerScope,
    state: composerState,
    isDisposed: () => false,
    isScopeValid: () => true,
    isReadOnly: () => false,
    activeThread: () => mainState.thread,
    activePaneBackend,
    activePaneInstanceId,
    canTakeFocus: () => true,
    updateComposer: noop,
  };
  let sendController = null;
  const auxController = auxCtrlMod.createSessionAuxController({
    ...bindings,
    dom: controls.aux,
    attachments: { isLoading: () => false },
    isMissing: () => false,
    getPendingReceipt: () => getPendingReceipt(sendController),
    draftSnapshot: () => draft,
    rememberDraft: noop,
    restoreDraft: noop,
  });
  sendController = sendCtrlMod.createSessionSendController({
    ...bindings,
    dom: controls.send,
    attachments: { isLoading: () => false, snapshot: () => [] },
    effectiveModelId: () => "",
    effectiveEffort: () => "",
    renderPendingArea: () => auxController.renderPendingArea(),
    loadScheduledMessages: async () => {},
  });
  return { auxController, sendController };
}
