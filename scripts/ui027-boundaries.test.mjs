import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { transformTsxFileClassic } from "./fixtures/logic-parity-test-helpers.mjs";
import {
  findCalls,
  findJsxOpenings,
  getJsxAttr,
  getMemberPath,
  getPropertyKeyName,
  hasAstNode,
  parseTsxFile,
  stripModuleSyntaxWithAst,
  unwrapTsExpr,
} from "./harness-ast.mjs";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const schedMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/scheduledMessageController.ts");
const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
const projMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
const composerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
const composerVmMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerViewModel.ts");
const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
const liveMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
const promptModelMod = await loadTsxPureExports(
  "apps/elves-workspace/src/workspace/conversation/promptComposerModel.ts",
  {
    showToast: () => {},
    isOpenableSkillPath: () => false,
    normalizeSkillFilePath: p => p,
    blurPromptForApproval: () => {},
    isUserInitiatedCompactFocus: () => false,
    normalizeFileMentionPath: p => p,
    getMountedProseMirrorRuntime: () => null,
  },
  ["buildPromptComposerAddMenuGuardSnapshot"],
);

function loadTsxPureExports(relPath, extraEnv, exportNames) {
  const fullPath = path.join(REPO_ROOT, relPath);
  return transformTsxFileClassic(REPO_ROOT, relPath).then(transformed => {
    const { code: body, exported } = stripModuleSyntaxWithAst(transformed.code, fullPath);
    for (const name of exportNames) {
      if (!exported.has(name)) {
        throw new Error(`模块 ${relPath} 缺少预期导出符号：${name}`);
      }
    }
    const keys = Object.keys(extraEnv);
    const expr = `{ ${exportNames.map(name => `${name}: ${exported.get(name)}`).join(", ")} }`;
    return new Function(...keys, `${body}\nreturn ${expr};`)(...keys.map(k => extraEnv[k]));
  });
}

function makeScheduledController(calls, options = {}) {
  const notices = [];
  const state = {
    selectedThreadId: options.selectedThreadId ?? "main-t1",
    scopeKey: options.scopeKey ?? "thread:main-t1",
    authKey: options.authKey ?? "auth-a",
  };
  const ctrl = schedMod.createScheduledMessageController({
    callJson: async (endpoint, body, opts) => {
      calls.push({ endpoint, body, opts });
      if (options.handler) return options.handler(endpoint, body, opts);
      return { messages: [], revision: 1 };
    },
    randomId: () => "wd-test-1",
    isConnected: () => true,
    isHidden: () => false,
    isPageLeaving: () => false,
    isSupported: () => true,
    isWithdrawalSupported: () => true,
    isReadOnly: () => false,
    getSelectedThreadId: () => state.selectedThreadId,
    getScopeKey: () => state.scopeKey,
    getAuthConnectionKey: () => state.authKey,
    isSideThreadActive: tid => tid.startsWith("side-"),
    onNotice: (msg, isErr) => notices.push({ msg, isErr }),
  });
  return { ctrl, notices, state };
}

test("UI-027 1A：定时撤回编辑前校验失败时绝不调用撤回接口，校验通过后无损合并非空草稿", async () => {
  const originalSendAt = Date.now() + 600_000;
  const withdrawCalls = [];
  const sampleDraft = {
    threadId: "main-t1",
    prompt: "定时内容",
    fileMentions: [{ path: "src/b.ts", name: "b.ts", _offset: 0, start: 0, end: 2 }],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    images: [],
    files: [],
  };
  const { ctrl, notices } = makeScheduledController(withdrawCalls, {
    handler: async (endpoint, body) => {
      if (endpoint === "/api/read/scheduledMessage") {
        return { ok: true, threadId: body.threadId, messageId: body.messageId, sendAtMs: originalSendAt, draft: sampleDraft };
      }
      if (endpoint === "/api/action/withdrawScheduledMessage") {
        return { state: "completed", result: { ok: true, threadId: body.threadId, messageId: body.messageId, sendAtMs: originalSendAt, draft: sampleDraft } };
      }
      return { messages: [], revision: 1 };
    },
  });

  const item = {
    id: "sm-1",
    threadId: "main-t1",
    status: "pending",
    sendAtMs: originalSendAt,
    updatedAtMs: 100,
    canEdit: true,
  };

  // 1) 目标模式开启时阻断且不触发 /api/action/withdrawScheduledMessage
  let applied = null;
  const blockedGoal = await auxMod.executeScheduledMessageWithdrawToDraft({
    item,
    scheduledMsgCtrl: ctrl,
    getCurrentDraft: () => ({ ...projMod.EMPTY_COMPOSER_DRAFT, text: "已有目标", goalMode: true }),
    isDraftEmpty: composerMod.isComposerDraftEmpty,
    onApplyDraft: d => {
      applied = d;
    },
  });
  assert.equal(blockedGoal.ok, false);
  assert.equal(applied, null);
  assert.match(notices.at(-1)?.msg ?? "", /目标模式/);
  assert.equal(
    withdrawCalls.some(c => c.endpoint === "/api/action/withdrawScheduledMessage"),
    false,
    "目标模式冲突时绝不能撤回原定时消息",
  );

  // 2) 图片数量超限时同样前置阻断且不触发撤回
  const tooManyImages = Array.from({ length: 10 }, (_, idx) => ({ id: `img-${idx}`, kind: "image", name: `i-${idx}.png` }));
  const blockedLimit = await auxMod.executeScheduledMessageWithdrawToDraft({
    item,
    scheduledMsgCtrl: ctrl,
    getCurrentDraft: () => ({ ...projMod.EMPTY_COMPOSER_DRAFT, text: "草稿", attachments: tooManyImages }),
    isDraftEmpty: composerMod.isComposerDraftEmpty,
    onApplyDraft: d => {
      applied = d;
    },
  });
  assert.equal(blockedLimit.ok, false);
  assert.match(notices.at(-1)?.msg ?? "", /上限|最多/);
  assert.equal(
    withdrawCalls.some(c => c.endpoint === "/api/action/withdrawScheduledMessage"),
    false,
    "合并超限时绝不能撤回原定时消息",
  );

  // 3) 校验通过后撤回并与非空草稿换行拼接、重算芯片偏移并携带 scheduledAtMs
  const okRes = await auxMod.executeScheduledMessageWithdrawToDraft({
    item,
    scheduledMsgCtrl: ctrl,
    getCurrentDraft: () => ({ ...projMod.EMPTY_COMPOSER_DRAFT, text: "现有草稿" }),
    isDraftEmpty: composerMod.isComposerDraftEmpty,
    onApplyDraft: d => {
      applied = d;
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(
    withdrawCalls.some(c => c.endpoint === "/api/action/withdrawScheduledMessage"),
    true,
  );
  assert.equal(applied.text, "现有草稿\n 定时内容");
  assert.equal(applied.scheduledAtMs, originalSendAt);
  assert.equal(applied.goalMode, false);
  assert.equal(applied.fileMentions[0]?._offset, "现有草稿\n ".length);
});

test("UI-027 2 & 5（决策 3）：阅读器来源作用域透传与独立预览窗口跨窗打开新标签页去重", async () => {
  const base = { scopeKey: "thread:main-t1", threadId: "main-t1", projectId: "proj-main" };
  const fromProject = projMod.resolveReaderTargetIdentity(base, { sourceProjectId: "proj-b" });
  assert.equal(fromProject.projectId, "proj-b");
  assert.equal(fromProject.threadId, null);

  const fromThread = projMod.resolveReaderTargetIdentity(base, { sourceThreadId: "side-7", sourceProjectId: "proj-b" });
  assert.equal(fromThread.threadId, "side-7");
  assert.equal(fromThread.projectId, null);

  const winTarget = projMod.buildPreviewWindowTarget(
    { kind: "file", path: "docs/a.md", line: 42, sourceProjectId: "proj-b" },
    { creating: true, selectedThreadId: null, selectedProjectId: "proj-main" },
  );
  assert.deepEqual(winTarget, { kind: "file", path: "docs/a.md", projectId: "proj-b", line: 42 });

  // 独立预览窗口跨窗 BroadcastChannel + localStorage 双通道投递与 nonce 去重
  const channels = new Map();
  const prevBc = globalThis.BroadcastChannel;
  const prevWindow = globalThis.window;
  const storageListeners = [];
  const storageData = new Map();

  class FakeBC {
    constructor(name) {
      this.name = name;
      this.onmessage = null;
      if (!channels.has(name)) channels.set(name, new Set());
      channels.get(name).add(this);
    }
    postMessage(data) {
      for (const peer of channels.get(this.name) ?? []) {
        if (peer !== this) peer.onmessage?.({ data });
      }
    }
    close() {
      channels.get(this.name)?.delete(this);
    }
  }
  globalThis.BroadcastChannel = FakeBC;
  globalThis.window = {
    localStorage: {
      setItem: (k, v) => {
        storageData.set(k, v);
        for (const fn of storageListeners) fn({ key: k, newValue: v });
      },
    },
    addEventListener: (ev, fn) => {
      if (ev === "storage") storageListeners.push(fn);
    },
    removeEventListener: (ev, fn) => {
      if (ev === "storage") {
        const idx = storageListeners.indexOf(fn);
        if (idx >= 0) storageListeners.splice(idx, 1);
      }
    },
  };
  try {
    const standalone = await loadTsxPureExports(
      "apps/elves-workspace/src/workspace/FilePreviewStandaloneApp.tsx",
      {
        __h: (t, p, ...c) => ({ t, p, c }),
        __Frag: Symbol("Frag"),
        Button: () => null,
        GlobalTextContextMenu: () => null,
        StateBlock: () => null,
        StateStage: () => null,
        cn: (...xs) => xs.filter(Boolean).join(" "),
        copyClipboardText: async () => true,
        showToast: () => {},
        useCallback: fn => fn,
        useEffect: () => {},
        useMemo: fn => fn(),
        useRef: v => ({ current: v }),
        useState: v => [v, () => {}],
      },
      ["dispatchStandalonePreviewOpenTab", "subscribeStandalonePreviewOpenTab"],
    );
    const received = [];
    const unsubscribe = standalone.subscribeStandalonePreviewOpenTab(msg => received.push(msg));
    const ok = standalone.dispatchStandalonePreviewOpenTab({
      path: "docs/arch.md",
      line: 18,
      sourceThreadId: "thread-src",
      sourceProjectId: "proj-src",
    });
    assert.equal(ok, true);
    assert.equal(received.length, 1, "BroadcastChannel 与 storage 双通道同 nonce 必须去重为 1 次");
    assert.equal(received[0].path, "docs/arch.md");
    assert.equal(received[0].line, 18);
    assert.equal(received[0].sourceThreadId, "thread-src");
    assert.equal(received[0].sourceProjectId, "proj-src");
    unsubscribe();
  } finally {
    globalThis.BroadcastChannel = prevBc;
    globalThis.window = prevWindow;
  }
});

test("UI-027 7 & 8：Android 跨项目文件回退活跃会话与侧边/子智能体文件菜单接线", async () => {
  const objectCapabilities = await import("../assets/harness/core/object-capabilities.js");
  const fileRef = await import("../assets/harness/file-reference.js");
  const openInModel = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/openInModel.ts");
  const markdownMod = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/markdown.ts");
  const settledCacheMod = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/settledSnapshotCache.ts");
  const openedAndroid = [];
  const notices = [];
  const localMod = await loadTsxPureExports(
    "apps/elves-workspace/src/workspace/localFileMenuController.tsx",
    {
      __h: (t, p, ...c) => ({ t, p, c }),
      __Frag: Symbol("Frag"),
      useCallback: fn => fn,
      useEffect: () => {},
      useRef: v => ({ current: v }),
      buildWorkspaceTargetMenuDescriptors: objectCapabilities.buildWorkspaceTargetMenuDescriptors,
      describeWorkspaceTarget: objectCapabilities.describeWorkspaceTarget,
      getRelatedSessionView: () => null,
      isLocalFileRefLink: fileRef.isLocalFileRefLink,
      normalizeWorkspaceTargetPath: openInModel.normalizeWorkspaceTargetPath,
      openAndroidBrowser: async (url, meta) => openedAndroid.push({ url, meta }),
      stripMarkdownFileLinkLocation: markdownMod.stripMarkdownFileLinkLocation,
      bumpPathsEpoch: settledCacheMod.bumpPathsEpoch,
    },
    ["openLocalFileInBrowser"],
  );
  await localMod.openLocalFileInBrowser({
    path: "E:/proj-b/notes.md",
    isAndroidContainer: true,
    selectedThreadId: "t-main",
    projectId: "proj-b",
    baseHref: "http://127.0.0.1:45222/#thread=t-main",
    request: async () => ({}),
    onNotice: (msg, isErr) => notices.push({ msg, isErr }),
  });
  assert.equal(notices.length, 0, "不得误报当前会话无可用工作区文件");
  assert.equal(openedAndroid.length, 1);
  assert.equal(new URL(openedAndroid[0].url).pathname, "/api/workspace/view/t-main/E%3A/proj-b/notes.md");
  assert.deepEqual(openedAndroid[0].meta, { threadId: "t-main" });

  // AST 核验侧边会话接线引用与独立窗口、子智能体页接入只读右键菜单与隐式路径探活（抗注释与排版变化）
  const sideAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionView.tsx"));
  const sideBindingsAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/useSideSessionBindings.ts"));
  const subAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SubagentSessionView.tsx"));
  assert.equal(
    hasAstNode(sideBindingsAst.program, node => node.type === "Property" && getPropertyKeyName(node.key, node.computed, true) === "onQuoteFileMention"),
    true,
    "useSideSessionBindings 须透传 onQuoteFileMention",
  );
  assert.equal(
    findJsxOpenings(sideAst.program).some(opening => {
      const attr = getJsxAttr(opening, "supportsScheduled");
      const expr = attr?.value?.type === "JSXExpressionContainer" ? unwrapTsExpr(attr.value.expression) : null;
      return expr && getMemberPath(expr) === "sideSupportsScheduled";
    }),
    true,
    "SideSessionView 须透传 supportsScheduled={sideSupportsScheduled}",
  );
  assert.ok(findCalls(subAst.program, "useLocalFileContextMenu").length >= 1, "SubagentSessionView 须接入 useLocalFileContextMenu");
  assert.equal(
    findJsxOpenings(subAst.program).some(opening => {
      const verifyAttr = getJsxAttr(opening, "verifyImplicitFileRefs");
      const cacheKeyAttr = getJsxAttr(opening, "implicitFileRefCacheKey");
      const verifyExpr = verifyAttr?.value?.type === "JSXExpressionContainer" ? unwrapTsExpr(verifyAttr.value.expression) : null;
      const cacheKeyExpr = cacheKeyAttr?.value?.type === "JSXExpressionContainer" ? unwrapTsExpr(cacheKeyAttr.value.expression) : null;
      return getMemberPath(verifyExpr) === "verifyImplicitFileRefs" && getMemberPath(cacheKeyExpr) === "subagentFileMenu.pathsOwnerKey";
    }),
    true,
    "SubagentSessionView 须向视图透传 verifyImplicitFileRefs 与 implicitFileRefCacheKey",
  );
});

test("UI-027 9（2A）：持久侧边会话独立管理定时消息列表，临时侧边会话保持禁用", async () => {
  const calls = [];
  const { ctrl } = makeScheduledController(calls, {
    handler: async (endpoint, body) => {
      if (endpoint === "/api/read/scheduledMessages") {
        const msgId = body.threadId === "side-1" ? "sm-side" : "sm-main";
        return {
          revision: 2,
          messages: [
            {
              id: msgId,
              threadId: body.threadId,
              text: `hello-${body.threadId}`,
              status: "pending",
              sendAtMs: Date.now() + 60_000,
              updatedAtMs: 5,
              canEdit: true,
            },
          ],
        };
      }
      if (endpoint === "/api/action/cancelScheduledMessage") {
        return { state: "completed", result: { ok: true } };
      }
      return { messages: [], revision: 1 };
    },
  });

  await ctrl.reloadScheduledMessages("main-t1");
  await ctrl.reloadScheduledMessages("side-1", { allowNonSelectedThread: true });
  assert.deepEqual(
    ctrl.getItemsForThread("main-t1").map(m => m.id),
    ["sm-main"],
  );
  assert.deepEqual(
    ctrl.getItemsForThread("side-1").map(m => m.id),
    ["sm-side"],
  );
  const cancelRes = await ctrl.cancelScheduledMessage({ id: "sm-side", threadId: "side-1" });
  assert.equal(cancelRes.ok, true);
  assert.ok(calls.some(c => c.endpoint === "/api/action/cancelScheduledMessage" && c.body.threadId === "side-1"));

  // 持久侧边开放定时发送，临时侧边（canUseGoalAndSchedule === false）禁用
  const persistentSnap = promptModelMod.buildPromptComposerAddMenuGuardSnapshot(
    {
      backend: "codex",
      isSidePane: true,
      supportsScheduled: true,
      capabilities: { canUseGoalAndSchedule: true, readOnly: false },
      onSetScheduledAt: () => {},
    },
    { selectedThreadId: "side-1", goalSupported: true, sending: false, queuedEditState: "", permissionsSaving: false, fastSaving: false },
  );
  const tempSnap = promptModelMod.buildPromptComposerAddMenuGuardSnapshot(
    {
      backend: "codex",
      isSidePane: true,
      supportsScheduled: false,
      capabilities: { canUseGoalAndSchedule: false, readOnly: false },
      onSetScheduledAt: () => {},
    },
    { selectedThreadId: "side-tmp", goalSupported: false, sending: false, queuedEditState: "", permissionsSaving: false, fastSaving: false },
  );
  assert.equal(persistentSnap.supportsScheduled, true);
  assert.equal(tempSnap.supportsScheduled, false);
});

test("UI-027 10（4A）& 15（5A）：Claude 目标模式禁附件与目标模式仅跨项目提及携带 composerDraft", async () => {
  // 4A：切换/拖入拦截函数
  const notices = [];
  const notify = (msg, isErr) => notices.push({ msg, isErr });
  assert.equal(auxMod.shouldBlockClaudeGoalToggleWithAttachments("claude", false, [{ id: "a1" }], notify), true);
  assert.equal(auxMod.shouldBlockClaudeGoalToggleWithAttachments("codex", false, [{ id: "a1" }], notify), false);
  assert.equal(auxMod.shouldBlockClaudeGoalAddingAttachments("claude", true, [{ id: "a2" }], notify), true);
  assert.equal(auxMod.shouldBlockClaudeGoalAddingAttachments("claude", false, [{ id: "a2" }], notify), false);
  assert.equal(notices.length, 2);

  // 4A：编辑区置灰与禁用原因
  const runtimeView = composerVmMod.buildPromptComposerRuntimeView(
    {
      backend: "claude",
      goalMode: true,
      capabilities: { canUseGoalAndSchedule: true, readOnly: false },
      draft: { text: "目标", attachments: [], quotes: [], fileMentions: [], skills: [], inlineQuotes: [] },
    },
    { selectedThreadId: "c1", localInputsSupported: true, sessionCaps: { localFileInput: true, imageInput: true } },
  );
  assert.equal(runtimeView.localFilesDisabled, true);
  assert.equal(runtimeView.imagesDisabled, true);

  const snap = composerVmMod.deriveComposerSnapshot({
    backend: "claude",
    goalMode: true,
    prompt: "目标",
    inputImages: [{ id: "i1" }],
    connected: true,
    hasThread: true,
  });
  assert.match(snap.quoteConflictReason, /Claude 原生目标暂不支持附件/);

  // 4A & 5A：createComposerController 发送前拦截与 composerDraft 仅跨项目提及附带
  const requests = [];
  const memStorage = (() => {
    const map = new Map();
    return {
      getItem: k => map.get(k) ?? null,
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: k => map.delete(k),
    };
  })();
  let sessionState = { deviceId: "dev-ui027", authScope: "scope-ui027", selectedThreadId: "codex-1", connected: true, transportConnected: true };
  const sessionStore = {
    getState: () => sessionState,
    setState: patch => {
      sessionState = { ...sessionState, ...(typeof patch === "function" ? patch(sessionState) : patch) };
    },
    subscribe: () => () => {},
  };
  const composer = composerMod.createComposerController({
    transport: {
      requestJson: async (endpoint, body, opts) => {
        requests.push({ endpoint, body, opts });
        return { state: "completed", result: { ok: true, threadId: body?.threadId ?? "t-1" } };
      },
      getAuthScope: () => "scope-ui027",
      randomId: () => "req-1",
    },
    receiptStore: receiptMod.createReceiptStore({ storage: memStorage }),
    liveStore: liveMod.createThreadLiveStore(),
    sessionStore,
    onNotice: () => {},
  });
  const blockedSend = await composer.submitMessage({
    threadId: "claude-1",
    backend: "claude",
    creating: false,
    capabilities: { localFileInput: true, imageInput: true, queuedDraftEditing: true },
    draft: {
      ...projMod.EMPTY_COMPOSER_DRAFT,
      text: "目标带文件",
      goalMode: true,
      attachments: [{ id: "f1", kind: "file", name: "a.txt", size: 1, path: "C:/a.txt" }],
    },
  });
  assert.equal(blockedSend.status, "cancelled");
  assert.equal(requests.length, 0, "Claude 目标模式带附件必须在发送前阻断且不发出请求");

  await composer.submitMessage({
    threadId: "codex-1",
    backend: "codex",
    creating: false,
    capabilities: { queuedDraftEditing: true },
    draft: {
      ...projMod.EMPTY_COMPOSER_DRAFT,
      text: "查看 @src/a.ts",
      goalMode: true,
      fileMentions: [{ path: "src/a.ts", name: "a.ts", isDirectory: false, start: 3, end: 11 }],
    },
  });
  const sameProjReq = requests.find(r => r.endpoint === "/api/action/setGoal");
  assert.ok(sameProjReq, "应提交 setGoal");
  assert.equal("composerDraft" in (sameProjReq.body ?? {}), false, "无跨项目 @file 时不得附带 composerDraft");

  requests.length = 0;
  await composer.submitMessage({
    threadId: "codex-1",
    backend: "codex",
    creating: false,
    capabilities: { queuedDraftEditing: true },
    draft: {
      ...projMod.EMPTY_COMPOSER_DRAFT,
      text: "查看 @src/a.ts",
      goalMode: true,
      fileMentions: [{ path: "src/a.ts", name: "a.ts", isDirectory: false, start: 3, end: 11, projectId: "proj-a" }],
    },
  });
  const crossProjReq = requests.find(r => r.endpoint === "/api/action/setGoal");
  assert.ok(crossProjReq?.body?.composerDraft, "含跨项目 @file 时目标模式必须附带 composerDraft");
  assert.equal(crossProjReq.body.composerDraft.fileMentions[0]?.projectId, "proj-a");
});
