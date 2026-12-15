import { noop, asyncNoop } from "./fixtures.mjs";

// 每次创建独立的数组，避免编辑、取回队列和切换会话时相互影响。
export function emptyDraft() {
  return {
    text: "",
    skills: [],
    fileMentions: [],
    inlineQuotes: [],
    attachments: [],
    quotes: [],
    goalMode: null,
    scheduledAtMs: null,
  };
}

export function queuedTextDraft(message) {
  return { text: message.text || "", skills: [], fileMentions: [], inlineQuotes: [], quotes: [] };
}

export function plainPromptParts(text) {
  return { prompt: text, skills: [], fileMentions: [], inlineQuotesWithRanges: [] };
}

export function draftHasNoExtras(draft) {
  return (
    !draft?.skills?.length &&
    !draft?.fileMentions?.length &&
    !draft?.inlineQuotes?.length &&
    !draft?.attachments?.length &&
    !draft?.quotes?.length &&
    !draft?.goalMode &&
    !draft?.scheduledAtMs
  );
}

export function createSendState() {
  return {
    selectedSkills: [],
    selectedFileMentions: [],
    selectedInlineQuotes: [],
    quotedReferences: [],
    selectedGoal: null,
    selectedScheduledAt: null,
    selectedModel: "",
    selectedEffort: "",
    modelChoiceVersion: 0,
    sending: false,
    sendingPayload: null,
    sendingSubmission: null,
    stopping: false,
    compactingSubmit: false,
  };
}

export function inputAttachmentsController(element, overrides = {}) {
  return {
    root: element("div", "attachments-area"),
    hasAttachments: () => false,
    localInputsPayload: () => [],
    imagesPayload: () => [],
    snapshot: () => [],
    isLoading: () => false,
    isConvertingStagedImages: () => false,
    stagedImageConversionNote: () => "",
    canInlineStagedImages: () => false,
    inlineStagedImages: asyncNoop,
    setDisabled: noop,
    canAddLocalInputs: () => true,
    canAddImages: () => true,
    chooseLocalInputs: asyncNoop,
    chooseImages: noop,
    clear: noop,
    restore: noop,
    dispose: noop,
    ...overrides,
  };
}

// 仅用于原本就忽略未指定方法的输入区用例；真实控制器测试仍走各自的模块加载器。
export function mockComposerController(methods) {
  return new Proxy(methods, { get: (target, key) => (key in target ? target[key] : noop) });
}

export function mockAuxController() {
  return mockComposerController({
    renderGoalStatus: noop,
    renderPendingArea: noop,
    renderQueueArea: noop,
    renderScheduledArea: noop,
    renderApprovals: noop,
    syncMetrics: noop,
    fitApprovalArea: noop,
    syncPendingFeedbackTimer: noop,
    dispose: noop,
  });
}

export function idleSendController(readText, overrides = {}) {
  return mockComposerController({
    draftSnapshot: () => ({ text: readText(), skills: [], attachments: [], quotes: [] }),
    currentPendingReceipt: () => null,
    hasPendingReceipt: () => false,
    isReceiptSending: () => false,
    goalComposerReason: () => "",
    evaluateActionGuards: () => ({}),
    isFastWriting: () => false,
    canRetryFailedTurn: () => false,
    isRetryingTurn: () => false,
    ...overrides,
  });
}

function emptyAttachments() {
  return mockComposerController({
    snapshot: () => [],
    payload: () => [],
    imagesPayload: () => [],
    localInputsPayload: () => [],
    hasAttachments: () => false,
    isLoading: () => false,
    isConvertingStagedImages: () => false,
    stagedImageConversionNote: () => "",
    canInlineStagedImages: () => false,
    count: () => 0,
    render: noop,
    clear: noop,
    restore: noop,
    addFiles: asyncNoop,
    addPasteItems: asyncNoop,
    dispose: noop,
  });
}

function composerControls(element) {
  const tooltips = () => ({ update: noop, clearContent: noop, reposition: noop });
  function button(text, label, onClick, className) {
    const node = element("button", className, text);
    if (label) node.setAttribute("aria-label", label);
    node.onclick = onClick || null;
    return node;
  }
  return {
    sessionFiles: { createWorkspaceBranch: () => element("span") },
    button: { createButton: ({ label = "", className = "", onClick } = {}) => button(label, null, onClick, className) },
    dom: { element: (tag, cls, text) => element(tag, cls, text), button },
    select: { selectControl: () => element("div") },
    tooltip: { composerTooltips: tooltips(), installComposerTooltips: tooltips },
  };
}

export function lightweightComposerMocks(element, pane, { aux, send } = {}) {
  return {
    ...composerControls(element),
    attachments: { createComposerAttachmentsController: emptyAttachments },
    channels: {
      WORKSPACE_READ_ENDPOINT_BY_PATH: {},
      prepareRemoteTunnelAccess: asyncNoop,
      requestReadOverWs: asyncNoop,
    },
    coreActions: { loadModels: asyncNoop },
    util: { randomId: () => "rid-1" },
    messageEdit: { queuedEditSubmittingAction: () => null },
    queuedEdit: { undoQueuedMessageEdit: asyncNoop },
    threadCache: { currentThreadDisplay: () => pane.state.thread },
    claudeUsage: { mountClaudeUsage: () => ({ sync: noop, dispose: noop }) },
    composerComposer: { mountComposerScroll: () => ({ expand: noop, collapse: noop, dispose: noop }) },
    sharedState: { sharedSettingsState: { sendShortcut: "enter", sessionSendMode: "queue" } },
    creationState: { creationInstanceId: "" },
    drafts: { newDraftKey: () => "new" },
    fileMentions: { parseFileMentionPath: v => ({ path: v }) },
    metrics: { mountContextUsageFor: () => noop },
    newChat: { changeCreationBackend: asyncNoop, changeCreationProject: asyncNoop },
    sessionAuxController: {
      createSessionAuxController: () => mockComposerController({ getScheduleDialog: () => null, loadScheduledMessages: asyncNoop, ...aux }),
    },
    sessionMenuController: {
      createSessionMenuController: () =>
        mockComposerController({
          finishComposedSlashSelection: () => false,
          finishComposedAtSelection: () => false,
          handleSlashKeydown: () => false,
          handleAtKeydown: () => false,
        }),
    },
    sessionSendController: {
      createSessionSendController: () =>
        mockComposerController({
          rememberDraft: noop,
          restoreDraft: noop,
          draftSnapshot: () => ({ text: "", skills: [], attachments: [], goalMode: null }),
          currentPendingReceipt: () => null,
          hasPendingReceipt: () => false,
          goalComposerReason: () => "",
          triggerCompaction: asyncNoop,
          activateOptimization: asyncNoop,
          ...send,
          sendMessage: asyncNoop,
          stopGeneration: asyncNoop,
          dispose: noop,
        }),
    },
  };
}

export function createSlashMenuElements(element) {
  return {
    form: element("form"),
    menu: Object.assign(element("div"), { hidden: true }),
    modelMenu: Object.assign(element("div"), { hidden: true }),
    modelBtn: element("button"),
    addBtn: element("button"),
    optimize: Object.assign(element("button"), { disabled: false }),
  };
}

export function createSlashPrompt(node) {
  return Object.assign(node, {
    value: "/",
    selectionStart: 1,
    selectionEnd: 1,
    setRangeText(text, start, end) {
      this.value = this.value.slice(0, start) + text + this.value.slice(end);
      this.selectionStart = this.selectionEnd = start + text.length;
    },
  });
}

export function slashPromptReaders() {
  return {
    promptPlainText: node => node?.value || "",
    promptSelection: node => ({
      start: node?.selectionStart ?? 0,
      end: node?.selectionEnd ?? 0,
      startTokens: new Set(),
      endTokens: new Set(),
    }),
    promptSlashSnapshot: node =>
      node
        ? {
            value: String(node.value ?? ""),
            selectionStart: node.selectionStart,
            selectionEnd: node.selectionEnd,
            minStart: Number.isFinite(node._minStart) ? node._minStart : 0,
          }
        : null,
  };
}
