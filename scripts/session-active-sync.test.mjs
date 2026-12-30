// 原样恢复自 6072e9be6:scripts/session-active-sync.test.mjs（纯浏览器启动器 prefers-reduced-motion 验收用例）。
// 注：原基线用例 1–3 依赖已删除的旧 Vanilla DOM 视图（ui/icons.js、features/shell-state.js、features/session/page-lifecycle.js、旧 style.css），
// 已逐项记录于 temp/protocol-migration-report.md。

import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { CdpClient } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";
import {
  findCalls,
  findJsxOpenings,
  getJsxAttr,
  getMemberPath,
  getObjProp,
  getStaticStringValue,
  hasAstNode,
  parseTsxFile,
  unwrapTsExpr,
  walkAst,
} from "./harness-ast.mjs";
import { loadUiStylesheet } from "./harness-css-helper.mjs";
import { importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

// 用户要求（2026-12-13）：处理 GitHub Actions 上 OPT-002 菜单淡出、Suite-13 子智能体列表过渡、星轨彗星光晕 3 个真实浏览器用例必败，让 CI 与本机一致。
// 这些用例按“正常动画”编写，而 CI 浏览器按推断处于“减少动态”：用 --force-prefers-reduced-motion 模拟这种系统状态，
// 启动器（harness-browser-launcher.mjs 的 NO_REDUCED_MOTION_BLINK_ARG）必须仍把页面固定为 no-preference；
// 同时用例用 CDP Emulation.setEmulatedMedia 显式模拟 reduce 必须照常生效（OPT-002 与上方彗星用例依赖）。
// 控制组用后出现的 --blink-settings 覆盖启动器设置，确认强制手段在当前浏览器里确实使页面变为 reduce，避免主断言空转。
test("真实无头 Chromium 验收：启动器固定 prefers-reduced-motion 为 no-preference，系统强制减少动态时仍生效且不影响显式 reduce 模拟", async t => {
  const executable = await findHeadlessBrowserExecutable();
  if (!executable) {
    t.skip("本机未检测到 Chromium/Edge，跳过真实浏览器验证");
    return;
  }

  // ARCH-R35 单文件单浏览器规则例外（1277b28d2 引入）：本用例必须对照不同 Chromium 进程启动参数（覆盖/不覆盖 --blink-settings），
  // 无法复用前一个默认参数的浏览器进程，故在此保留两次按需进程启动。
  const probeMotionPreference = async (extraArgs, { emulateReduce = false } = {}) => {
    const browser = await launchHeadlessBrowserProcess({ executablePath: executable, prefix: "elves-motion-default-", extraArgs });
    const cdp = new CdpClient(browser.pageWsUrl);
    try {
      await cdp.send("Page.enable");
      await cdp.send("Runtime.enable");
      const readMotion = () =>
        cdp.eval(
          `({ reduce: matchMedia("(prefers-reduced-motion: reduce)").matches, noPreference: matchMedia("(prefers-reduced-motion: no-preference)").matches })`,
        );
      const initial = await readMotion();
      if (!emulateReduce) return { initial };
      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      return { initial, emulated: await readMotion() };
    } finally {
      await cdp.close();
      await browser.close();
    }
  };

  const forceReduce = "--force-prefers-reduced-motion";
  const control = await probeMotionPreference([forceReduce, "--blink-settings=prefersReducedMotion=true"]);
  assert.deepEqual(
    control.initial,
    { reduce: true, noPreference: false },
    "控制组：强制减少动态且覆盖启动器设置后页面必须报告 reduce，否则本用例无法证明启动器生效",
  );

  const pinned = await probeMotionPreference([forceReduce], { emulateReduce: true });
  assert.deepEqual(pinned.initial, { reduce: false, noPreference: true }, "系统被强制减少动态时，经启动器的页面必须仍报告 no-preference");
  assert.deepEqual(pinned.emulated, { reduce: true, noPreference: false }, "固定 no-preference 后，用例显式 CDP 模拟 reduce 必须照常生效");
});

/* ============================================================================
 * LPK-runtime-core-01：LP-0208 / LP-0324 / LP-0502 / LP-0503 / LP-0558 / LP-0577 / LP-0580 / LP-0679
 * ========================================================================== */

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function createSimpleEventTarget(extra = {}) {
  const listeners = new Map();
  return {
    ...extra,
    addEventListener(type, fn) {
      let bucket = listeners.get(type);
      if (!bucket) {
        bucket = new Set();
        listeners.set(type, bucket);
      }
      bucket.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const evt = typeof event === "string" ? { type: event } : event;
      for (const fn of [...(listeners.get(evt.type) || [])]) fn(evt);
      return true;
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

async function withPatchedGlobals(patches, fn) {
  const saved = [];
  for (const [key, value] of Object.entries(patches)) {
    const desc = Object.getOwnPropertyDescriptor(globalThis, key);
    saved.push([key, desc]);
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true, enumerable: true });
  }
  try {
    return await fn();
  } finally {
    for (const [key, desc] of saved.reverse()) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  }
}

// 对应旧用例：scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:3878 & :5106
test("[LP-0208] 在线但会话设置缺失时连接轮询自动补读并保留草稿；同会话再选补读不覆写草稿", async () => {
  const lifecycleHooksMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/session-lifecycle-hooks.ts");
  const composerModelMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerModel.ts");
  const coreStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const paneRegMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/pane-registry.ts");
  const connStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/connection-state.ts");
  const actionsMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/actions.ts");

  assert.equal(typeof lifecycleHooksMod.registerRuntimeMainPaneAdapter, "function", "必须导出 registerRuntimeMainPaneAdapter 将 React 主面板接入协议层");
  assert.equal(typeof lifecycleHooksMod.isWorkspaceSelectedThreadReadIncomplete, "function", "必须导出 isWorkspaceSelectedThreadReadIncomplete");
  assert.equal(typeof composerModelMod.shouldReloadDraftOnSessionSwitch, "function", "必须导出 shouldReloadDraftOnSessionSwitch");

  const rootSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  const runtimeSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  assert.match(rootSrc, /registerRuntimeMainPaneAdapter\(/, "WorkspaceRootApp 必须注册主面板适配器同步 readMainSessionState");
  assert.match(
    rootSrc,
    /shouldReloadDraftOnSessionSwitch\(/,
    "WorkspaceRootApp.switchSessionView 必须按 shouldReloadDraftOnSessionSwitch 保护同会话未落盘草稿",
  );
  assert.match(runtimeSrc, /isWorkspaceSelectedThreadReadIncomplete\(/, "useWorkspaceRuntime 必须经 isWorkspaceSelectedThreadReadIncomplete 判定补读");

  // 1) C2-0704：连接一直在线但只恢复旧消息、会话设置缺失时，selectedThreadReadIncomplete 为真且 refreshAll 自动补读并保留草稿
  const drafts = new Map([["main", "保留普通草稿"]]);
  const promptRef = {
    get value() {
      return drafts.get("main") ?? "";
    },
    set value(next) {
      drafts.set("main", String(next ?? ""));
    },
  };
  const threadReads = [];
  const historyReads = [];
  const writes = [];
  let selectedId = "main";
  let loadedThread = null;
  let historyInitialized = false;
  let transcriptChecking = true;

  const prevSession = coreStateMod.session;
  const prevConnected = coreStateMod.getConnected();
  const prevPageLeaving = coreStateMod.getPageLeaving();
  const prevHooks = lifecycleHooksMod.getSessionLifecycleHooks();
  const fakeDoc = { hidden: false, documentElement: { dataset: {} }, querySelectorAll: () => [] };
  const fakeLoc = { search: "", pathname: "/", hash: "" };

  await withPatchedGlobals({ document: fakeDoc, location: fakeLoc }, async () => {
    const unregisterPane = lifecycleHooksMod.registerRuntimeMainPaneAdapter({
      getState: () => ({
        selectedThreadId: selectedId,
        creating: false,
        thread: loadedThread,
        followMessages: true,
        bindingEpoch: 1,
        bindingToken: "tok-1",
        historyInitialized,
        transcriptChecking,
        threadReadFailed: false,
        latestHistoryReadFailed: false,
        historyError: "",
      }),
      getPromptRef: () => promptRef,
      hasInFlightRead: () => false,
    });
    try {
      coreStateMod.setPageLeaving(false);
      coreStateMod.setConnected(true);
      coreStateMod.setSession({ device: { id: "device-a", createdAtMs: 1 }, capabilities: {} });

      assert.equal(paneRegMod.readMainSessionState().selectedId, "main", "主面板适配器注册后 readMainSessionState().selectedId 必须反映当前选中会话");
      assert.equal(
        lifecycleHooksMod.isWorkspaceSelectedThreadReadIncomplete({
          selectedThreadId: "main",
          creating: false,
          slice: { thread: null, syncState: "live" },
          mainState: paneRegMod.readMainSessionState(),
        }),
        true,
        "连接成功不能掩盖当前会话设置仍未取得",
      );

      // 暴露可写草稿入口：若 refreshAll 误走 clearPrivateInputs / restorePrivateInputs / selectThread 或覆写 promptRef.value，均会真实改写 drafts
      lifecycleHooksMod.registerSessionLifecycleHooks({
        selectedThreadReadIncomplete: () =>
          lifecycleHooksMod.isWorkspaceSelectedThreadReadIncomplete({
            selectedThreadId: "main",
            creating: false,
            slice: { thread: loadedThread, syncState: "live" },
            mainState: paneRegMod.readMainSessionState(),
          }),
        clearPrivateInputs: () => {
          drafts.delete("main");
        },
        restorePrivateInputs: () => {
          drafts.set("main", "磁盘旧草稿");
        },
      });
      actionsMod.registerActions({
        loadSidebar: async () => ({ recent: [], pinnedThreads: [], projects: [] }),
        reloadThread: async () => {
          threadReads.push("main");
          historyReads.push("main");
          loadedThread = { id: "main", title: "M" };
          historyInitialized = true;
          transcriptChecking = false;
        },
        selectThread: async tid => {
          writes.push(`select:${tid}`);
          drafts.set(tid, "从磁盘重新加载的草稿");
        },
      });

      assert.equal(lifecycleHooksMod.selectedThreadReadIncomplete(), true);
      await connStateMod.refreshAll({ fresh: true });
      assert.equal(threadReads.length, 1, "连接成功不能掩盖当前会话设置仍未取得");
      assert.equal(historyReads.length, 1);
      assert.equal(loadedThread?.id, "main");
      assert.equal(paneRegMod.getMainPaneRef("prompt")?.value, "保留普通草稿");
      assert.equal(drafts.get("main"), "保留普通草稿", "同会话补读应走 reloadThread 而非覆写源草稿");
      assert.equal(writes.length, 0);
      assert.equal(lifecycleHooksMod.selectedThreadReadIncomplete(), false, "补读完成填回 thread 且历史已初始化后停止重复补读");

      // 对照组：当主面板尚未选中会话而由 hash 指定目标时，refreshAll 会走 selectThread 真实触发草稿写入口并覆写 drafts
      selectedId = null;
      fakeLoc.hash = "#thread=main";
      await connStateMod.refreshAll({ fresh: true });
      assert.deepEqual(writes, ["select:main"], "对照组：未选会话时 refreshAll 必须经 selectThread 切入目标会话");
      assert.equal(drafts.get("main"), "从磁盘重新加载的草稿", "对照组：可写草稿入口被触发时必须真实写入 drafts");
    } finally {
      unregisterPane();
      coreStateMod.setSession(prevSession);
      coreStateMod.setConnected(prevConnected);
      coreStateMod.setPageLeaving(prevPageLeaving);
      lifecycleHooksMod.resetSessionLifecycleHooks();
      lifecycleHooksMod.registerSessionLifecycleHooks(prevHooks);
    }
  });

  // 2) C2-0732：同一会话只有缓存历史但缺少设置时，再次选择会话补读但不覆写未落盘草稿（附真实磁盘草稿读/写对照）
  assert.equal(composerModelMod.shouldReloadDraftOnSessionSwitch(true), false, "同会话再选时不得从磁盘覆写当前未落盘草稿");
  assert.equal(composerModelMod.shouldReloadDraftOnSessionSwitch(false), true, "切换至不同会话或新建页时应加载目标槽位草稿");
  const diskDrafts = new Map([
    ["main", "磁盘旧草稿"],
    ["other", "其他会话草稿"],
  ]);
  const liveDrafts = new Map([["main", "未落盘最新草稿"]]);
  const applySessionSwitchDraft = (targetId, isReclickingActive) => {
    if (composerModelMod.shouldReloadDraftOnSessionSwitch(isReclickingActive)) {
      liveDrafts.set(targetId, diskDrafts.get(targetId) ?? "");
    }
  };
  applySessionSwitchDraft("main", true);
  assert.equal(liveDrafts.get("main"), "未落盘最新草稿", "同会话再选补读不得覆写当前未落盘草稿");
  applySessionSwitchDraft("other", false);
  assert.equal(liveDrafts.get("other"), "其他会话草稿", "切换至不同会话时应真实写入目标槽位草稿");
});

// 对应旧用例：scripts/harness-ui-state/20-theme-session-isolation-mobile.case.mjs:3624 (verifySlowCreateReceiptAutoSelect)
test("[LP-0324] 慢回执新建会话切走再切回原新建页自动切入，停留在其他项目新建页时不误强切", async () => {
  const composerModelMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerModel.ts");
  const lifecycleHooksMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/session-lifecycle-hooks.ts");
  const coreStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const creationStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/creation-state.ts");
  const receiptCtxMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/receipt-context.ts");

  assert.equal(typeof composerModelMod.isSameComposerSendTarget, "function", "必须导出 isSameComposerSendTarget");
  assert.equal(typeof composerModelMod.shouldAutoSelectCreatedThread, "function", "必须导出 shouldAutoSelectCreatedThread");
  assert.equal(typeof composerModelMod.syncProtocolCreationTarget, "function", "必须导出 syncProtocolCreationTarget 同步协议层新建目标");
  assert.equal(typeof lifecycleHooksMod.registerRuntimeMainPaneAdapter, "function", "必须导出 registerRuntimeMainPaneAdapter");

  const rootSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /shouldAutoSelectCreatedThread\(/, "WorkspaceRootApp.handleSubmitPrompt 必须按 shouldAutoSelectCreatedThread 判定新建切入");
  assert.match(rootSrc, /syncProtocolCreationTarget\(/, "WorkspaceRootApp 必须同步新建项目/后端/实例至协议层 creation-state");

  const originProj1 = {
    creating: true,
    threadId: null,
    projectId: "proj-1",
    backend: "codex",
    instanceId: "codex:local",
    authEpoch: 1,
    authScope: "scope-r1",
  };
  const backOnProj1 = { ...originProj1 };
  const switchedToThreadB = {
    creating: false,
    threadId: "thread-b",
    projectId: null,
    backend: "codex",
    instanceId: "codex:local",
    authEpoch: 1,
    authScope: "scope-r1",
  };
  const switchedToProj2 = { ...originProj1, projectId: "proj-2" };

  assert.equal(composerModelMod.isSameComposerSendTarget(originProj1, backOnProj1), true, "切走再切回原项目新建页应仍匹配原新建目标");
  assert.equal(composerModelMod.isSameComposerSendTarget(originProj1, switchedToProj2), false, "切去其他项目新建页时不得判定为同一新建目标");
  assert.equal(
    composerModelMod.shouldAutoSelectCreatedThread(originProj1, backOnProj1, { status: "completed", threadId: "created-thread-1" }),
    true,
    "慢回执完成后仍处原新建页应自动切入新建会话",
  );
  assert.equal(
    composerModelMod.shouldAutoSelectCreatedThread(originProj1, backOnProj1, { status: "failed", threadId: "created-on-fail-1" }),
    true,
    "新建首轮失败但已建出 threadId 且切回原新建页时仍应自动切入",
  );
  assert.equal(
    composerModelMod.shouldAutoSelectCreatedThread(originProj1, switchedToThreadB, { status: "completed", threadId: "created-thread-1" }),
    false,
    "停留在其他会话时不得强行切入新建会话",
  );
  assert.equal(
    composerModelMod.shouldAutoSelectCreatedThread(originProj1, switchedToProj2, { status: "failed", threadId: "created-on-fail-2" }),
    false,
    "切去其他项目新建页时不得误强切入原项目新建的会话",
  );

  // 协议层 receiptInView + mainPane 联动核对（复刻 verifySlowCreateReceiptAutoSelect 的切走再切回与换项目不误切）
  const prevSession = coreStateMod.session;
  const prevProj = creationStateMod.creationProject;
  const prevBackend = creationStateMod.creationBackend;
  const prevInst = creationStateMod.creationInstanceId;
  let mainState = {
    selectedThreadId: null,
    creating: true,
    thread: null,
    bindingEpoch: 1,
    bindingToken: "tok-1",
  };
  const unregisterPane = lifecycleHooksMod.registerRuntimeMainPaneAdapter({ getState: () => mainState });
  try {
    coreStateMod.setSession({ device: { id: "dev-r1", createdAtMs: 1 }, capabilities: {} });
    const scope = JSON.stringify(["dev-r1", 1]);
    composerModelMod.syncProtocolCreationTarget({ projectId: "proj-1", backend: "codex", instanceId: "codex:local" });
    const createRec = {
      id: "slow-create-1",
      action: "create",
      deviceId: "dev-r1",
      operationScope: scope,
      receiptSurface: "main",
      selectionToken: "tok-1",
      payload: { projectId: "proj-1", backend: "codex", instanceId: "codex:local", prompt: "hi" },
    };
    // 切去 thread-b（token/version 均变化）-> 不在原视图
    mainState = { selectedThreadId: "thread-b", creating: false, thread: null, bindingEpoch: 2, bindingToken: "tok-2" };
    assert.equal(receiptCtxMod.receiptInView(createRec), false);
    // 切回原新建页（token/version 均已递增，但仍处 proj-1 + codex:local）-> 回到原视图
    mainState = { selectedThreadId: null, creating: true, thread: null, bindingEpoch: 3, bindingToken: "tok-3" };
    assert.equal(receiptCtxMod.receiptInView(createRec), true, "切走再切回原新建页即便 selectionToken/Version 改变仍应识别归属原新建页");
    // 切到 proj-2 新建页 -> 不误强切
    composerModelMod.syncProtocolCreationTarget({ projectId: "proj-2", backend: "codex", instanceId: "codex:local" });
    mainState = { selectedThreadId: null, creating: true, thread: null, bindingEpoch: 4, bindingToken: "tok-4" };
    assert.equal(receiptCtxMod.receiptInView(createRec), false, "切去 proj-2 新建页后不得再匹配 proj-1 回执");
    // 显式传入 instanceId: "" 或非 Codex 后端时不得强行回退写死 "codex:local"
    composerModelMod.syncProtocolCreationTarget({ projectId: "", backend: "claude", instanceId: "" });
    assert.equal(creationStateMod.creationBackend, "claude");
    assert.equal(creationStateMod.creationInstanceId, "", 'syncProtocolCreationTarget 传入 instanceId: "" 时必须保留空串不得篡改为 codex:local');
    composerModelMod.syncProtocolCreationTarget({ projectId: "", backend: "antigravity" });
    assert.equal(creationStateMod.creationBackend, "antigravity");
    assert.equal(creationStateMod.creationInstanceId, "", "非 Codex 后端省略 instanceId 时不得篡改为 codex:local");
  } finally {
    unregisterPane();
    coreStateMod.setSession(prevSession);
    creationStateMod.setCreationProject(prevProj);
    creationStateMod.assignCreationBackend(prevBackend);
    creationStateMod.setCreationInstanceId(prevInst);
  }
});

// 对应旧实现：assets/harness/features/composer/new-chat-settings.js:88-95 (C3-0090)
test("[LP-0502] 新建会话记忆严格校验 sharedSettingsSnap.scope 与当前授权域一致，拒绝跨授权单帧旧快照", async () => {
  const composerModelMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerModel.ts");
  assert.equal(typeof composerModelMod.resolveRememberedNewChatChoice, "function", "必须导出 resolveRememberedNewChatChoice");

  const rootSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /resolveRememberedNewChatChoice\(/, "WorkspaceRootApp 必须通过 resolveRememberedNewChatChoice 校验 scope 后读取新建记忆");

  const snapSettings = {
    newChat: {
      "codex:local": { model: "gpt-5.4", reasoningEffort: "high", permissionMode: "full-access" },
    },
  };
  assert.deepEqual(
    composerModelMod.resolveRememberedNewChatChoice({ ready: false, scope: "scope-a", settings: snapSettings }, "scope-a", "codex:local"),
    {},
    "sharedSettings 未就绪时返回空对象",
  );
  assert.deepEqual(
    composerModelMod.resolveRememberedNewChatChoice({ ready: true, scope: "scope-old", settings: snapSettings }, "scope-new", "codex:local"),
    {},
    "授权切换单帧窗口内旧服务快照 scope 不匹配时严禁串读",
  );
  assert.deepEqual(
    composerModelMod.resolveRememberedNewChatChoice({ ready: true, scope: "scope-a", settings: snapSettings }, "", "codex:local"),
    {},
    "当前授权域为空时返回空对象",
  );
  assert.deepEqual(
    composerModelMod.resolveRememberedNewChatChoice({ ready: true, scope: "scope-a", settings: snapSettings }, "scope-a", "codex:local"),
    { model: "gpt-5.4", reasoningEffort: "high", permissionMode: "full-access" },
    "就绪且 scope 匹配当前授权服务时返回对应实例的新建会话记忆",
  );
});

// 对应旧实现：assets/harness/features/composer/new-chat.js:55-130 (C3-0091 / C3-0092 / C3-0093)
test("[LP-0503] 新建会话切项目关闭引用浮层并刷新文件提及；切实例无论同后端还是跨后端均清理权限/目标/定时，跨后端额外清 Skill", async () => {
  const composerModelMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerModel.ts");

  assert.equal(typeof composerModelMod.buildNewChatInstanceSwitchDraftPatch, "function", "必须导出 buildNewChatInstanceSwitchDraftPatch");
  assert.equal(typeof composerModelMod.planNewChatProjectSwitch, "function", "必须导出 planNewChatProjectSwitch");
  assert.equal(typeof composerModelMod.planNewChatInstanceSwitch, "function", "必须导出 planNewChatInstanceSwitch");

  const rootSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /planNewChatProjectSwitch\(/, "WorkspaceRootApp.onProjectChange 必须调用 planNewChatProjectSwitch");
  assert.match(rootSrc, /planNewChatInstanceSwitch\(/, "WorkspaceRootApp.onInstanceChange 必须调用 planNewChatInstanceSwitch");
  assert.match(rootSrc, /buildNewChatInstanceSwitchDraftPatch\(/, "WorkspaceRootApp.onInstanceChange 必须调用 buildNewChatInstanceSwitchDraftPatch");

  const draft = {
    text: "保留正文",
    attachments: [{ id: "att-1", kind: "staged-image", name: "shot.png" }],
    fileMentions: [{ path: "src/index.ts", projectId: "proj-1" }],
    inlineQuotes: [{ id: "iq-1", text: "摘录" }],
    quotes: [{ id: "q-1", text: "工作区引用" }],
    skills: [{ name: "deploy", path: "/skills/deploy/SKILL.md" }],
    goalMode: true,
    scheduledAtMs: 1_900_000_000_000,
  };

  // 1) 切项目（C3-0091）
  assert.equal(composerModelMod.planNewChatProjectSwitch({ creating: false, currentProjectId: "proj-1", nextProjectId: "proj-2" }).shouldSwitch, false);
  assert.equal(composerModelMod.planNewChatProjectSwitch({ creating: true, currentProjectId: "proj-1", nextProjectId: "proj-1" }).shouldSwitch, false);
  const projPlan = composerModelMod.planNewChatProjectSwitch({ creating: true, currentProjectId: "proj-1", nextProjectId: "proj-2" });
  assert.equal(projPlan.shouldSwitch, true);
  assert.equal(projPlan.dismissQuoteOverlays, true, "切项目必须关闭已打开的引用预览浮层与选区工具栏");
  assert.equal(projPlan.refreshFileMentions, true, "切项目必须刷新文件提及路径消歧显示");
  assert.equal(projPlan.preserveModelChoice, true, "同实例内切项目应保留模型选择");

  // 2) 同后端切换不同实例（本机 Codex -> WSL Codex，C3-0092）：保留 Skill，必清 goalMode/scheduledAtMs/permissionMode，重置模型深度
  const sameBackendPatch = composerModelMod.buildNewChatInstanceSwitchDraftPatch(draft, { previousBackend: "codex", nextBackend: "codex" });
  assert.equal(sameBackendPatch.goalMode, false, "同后端切换实例必须清理原实例 goalMode");
  assert.equal(sameBackendPatch.scheduledAtMs, null, "同后端切换实例必须清理原实例 scheduledAtMs");
  assert.deepEqual(sameBackendPatch.skills, draft.skills, "同后端切换不同实例应保留 Skill 交由新目录刷新核对");

  const sameBackendPlan = composerModelMod.planNewChatInstanceSwitch({
    creating: true,
    currentInstanceId: "codex:local",
    currentBackend: "codex",
    nextInstanceId: "codex:wsl:ubuntu",
    instances: [
      { id: "codex:local", backend: "codex", ready: true },
      { id: "codex:wsl:ubuntu", backend: "codex", ready: true },
    ],
  });
  assert.equal(sameBackendPlan.shouldSwitch, true);
  assert.equal(sameBackendPlan.backendChanged, false);
  assert.equal(sameBackendPlan.resetPermissionAndFast, true, "同后端切换实例必须清理原实例 permissionMode 与 fastMode");
  assert.equal(sameBackendPlan.resetModelChoice, true, "切换实例必须重置模型/思考深度选择");
  assert.equal(sameBackendPlan.closeOverlays, true, "切换实例必须关闭弹层/菜单与引用浮层");

  // 3) 跨后端切换（Codex -> Claude，C3-0092）：额外清理原 Skill
  const crossBackendPatch = composerModelMod.buildNewChatInstanceSwitchDraftPatch(draft, { previousBackend: "codex", nextBackend: "claude" });
  assert.deepEqual(crossBackendPatch.skills, [], "跨后端切换必须清空原后端 Skill");
  assert.equal(crossBackendPatch.goalMode, false);
  assert.equal(crossBackendPatch.scheduledAtMs, null);

  // 4) 目标实例未就绪或相同实例不切换
  assert.equal(
    composerModelMod.planNewChatInstanceSwitch({
      creating: true,
      currentInstanceId: "codex:local",
      currentBackend: "codex",
      nextInstanceId: "claude:local",
      instances: [{ id: "claude:local", backend: "claude", ready: false }],
    }).shouldSwitch,
    false,
    "目标实例未就绪时不得切换",
  );
});

// 对应旧用例：scripts/harness-ui-state/11-compaction-fork-scheduled.case.mjs:1975-2060 & fork.js:52-84
test("[LP-0558] 分支回执校验、切走防抢跳、侧栏刷新失败提示、成功/警告通知与回焦（保留源草稿）", async () => {
  const lifecycleHooksMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/session-lifecycle-hooks.ts");
  const pendingMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/pending.ts");

  assert.equal(typeof lifecycleHooksMod.applyForkTurnOutcome, "function", "必须导出 applyForkTurnOutcome");
  assert.equal(typeof lifecycleHooksMod.createWorkspaceForkReceiptHandler, "function", "必须导出 createWorkspaceForkReceiptHandler");

  const rootSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  const runtimeSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  assert.match(rootSrc, /applyForkTurnOutcome\(/, "WorkspaceRootApp.onForkTurn 必须通过 applyForkTurnOutcome 收口分支结果");
  assert.match(runtimeSrc, /createWorkspaceForkReceiptHandler\(/, "useWorkspaceRuntime 必须经 createWorkspaceForkReceiptHandler 登记异步分支回执处理");

  // 1) validForkResult 身份校验
  const forkResultFixture = {
    ok: true,
    status: "created",
    sourceThreadId: "main",
    threadId: "fork-new",
    conversationId: "fork-new",
  };
  assert.equal(pendingMod.validForkResult(forkResultFixture, "main"), true);
  assert.equal(pendingMod.validForkResult({ ...forkResultFixture, sourceThreadId: "other" }, "main"), false);
  assert.equal(pendingMod.validForkResult({ ...forkResultFixture, threadId: "main", conversationId: "main" }, "main"), false);
  assert.equal(pendingMod.validForkResult({ ...forkResultFixture, conversationId: "mismatch" }, "main"), false);

  // 2) 同步路径：停留在源会话且 selectionToken 一致 -> 切换新分支 + 聚焦编辑器 + 保留源草稿 + 成功提示
  const composerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const selections = [];
  const focused = [];
  const notices = [];
  let currentSelected = "main";
  let currentCreating = false;
  let currentToken = "tok-a";
  let currentScope = "scope-1";
  let draftCleared = 0;

  const draftDisk = new Map();
  const receiptStore = createReceiptStore();
  const composer = composerMod.createComposerController({
    transport: {
      requestJson: async () => ({ ok: true }),
      randomId: () => "fork-draft-req",
      getAuthScope: () => currentScope,
      getAuthEpoch: () => receiptStore.getState().authEpoch,
      isReadOnly: () => false,
    },
    receiptStore,
    draftBacking: {
      get: key => draftDisk.get(key) ?? null,
      peekSync: key => ({ hit: true, value: draftDisk.get(key) ?? null }),
      set: (key, value) => {
        draftDisk.set(key, value);
      },
      remove: key => {
        if (draftDisk.delete(key)) draftCleared += 1;
      },
    },
  });
  await composer.saveDraft("main", { text: "源会话未发送草稿" });
  const prevHooks = lifecycleHooksMod.getSessionLifecycleHooks();
  lifecycleHooksMod.registerSessionLifecycleHooks({
    clearPrivateInputs: async () => {
      await composer.deleteDraft("main");
    },
  });

  try {
    await lifecycleHooksMod.applyForkTurnOutcome({
      sourceThreadId: "main",
      originScope: "scope-1",
      originSelectionToken: "tok-a",
      outcome: { status: "created", threadId: "fork-new" },
      getCurrentState: () => ({ selectedThreadId: currentSelected, creating: currentCreating, selectionToken: currentToken, authScope: currentScope }),
      loadSidebar: async () => {},
      selectForkedThread: async id => {
        selections.push(id);
        currentSelected = id;
        await composer.loadDraft(id);
      },
      focusPromptEditor: () => {
        focused.push(currentSelected);
      },
      showNotice: (message, isError) => notices.push({ message, isError }),
    });
    assert.deepEqual(selections, ["fork-new"]);
    assert.deepEqual(focused, ["fork-new"]);
    assert.equal(draftCleared, 0, "分支切换后不得触发源草稿清理");
    assert.equal((await composer.loadDraft("main"))?.text, "源会话未发送草稿", "源会话持久草稿必须原样保留");
    assert.deepEqual(notices, [{ message: "已分支到新聊天", isError: false }]);

    // 对照组：真实调用清理草稿钩子时 draftCleared 必须立即递增并清除源草稿，证明监控真实有效
    await lifecycleHooksMod.clearPrivateInputs();
    assert.equal(draftCleared, 1, "对照组：误触清理草稿钩子时必须递增 draftCleared");
    assert.equal(await composer.loadDraft("main"), null, "对照组：清理后源草稿应确实被移除");
  } finally {
    lifecycleHooksMod.resetSessionLifecycleHooks();
    lifecycleHooksMod.registerSessionLifecycleHooks(prevHooks);
  }

  // 3) 带 permissionWarning / warning -> 以错误态提示警告；侧栏刷新失败 -> 提示“分支已创建，会话列表刷新失败：...”
  notices.length = 0;
  currentSelected = "main";
  await lifecycleHooksMod.applyForkTurnOutcome({
    sourceThreadId: "main",
    originScope: "scope-1",
    originSelectionToken: "tok-a",
    outcome: { status: "created", threadId: "fork-new", warning: "分支已创建，权限保存失败" },
    getCurrentState: () => ({ selectedThreadId: currentSelected, creating: false, selectionToken: "tok-a", authScope: "scope-1" }),
    loadSidebar: async () => {
      throw new Error("网络中断");
    },
    selectForkedThread: async id => {
      currentSelected = id;
    },
    focusPromptEditor: () => {},
    showNotice: (message, isError) => notices.push({ message, isError }),
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(notices.some(n => n.isError && n.message.includes("权限保存失败")));
  assert.ok(notices.some(n => n.isError && n.message === "分支已创建，会话列表刷新失败：网络中断"));

  // 4) 切去其他会话或 selectionToken 变更 -> 不强制跳转、不聚焦
  selections.length = 0;
  focused.length = 0;
  notices.length = 0;
  currentSelected = "another";
  currentToken = "tok-b";
  await lifecycleHooksMod.applyForkTurnOutcome({
    sourceThreadId: "main",
    originScope: "scope-1",
    originSelectionToken: "tok-a",
    outcome: { status: "created", threadId: "fork-new" },
    getCurrentState: () => ({ selectedThreadId: currentSelected, creating: false, selectionToken: currentToken, authScope: currentScope }),
    loadSidebar: async () => {},
    selectForkedThread: async id => selections.push(id),
    focusPromptEditor: () => focused.push("bad"),
    showNotice: (message, isError) => notices.push({ message, isError }),
  });
  assert.deepEqual(selections, []);
  assert.deepEqual(focused, []);

  // 5) 切换授权后 -> 既不跳转也不弹错域通知
  notices.length = 0;
  currentSelected = "main";
  currentToken = "tok-a";
  currentScope = "scope-2";
  await lifecycleHooksMod.applyForkTurnOutcome({
    sourceThreadId: "main",
    originScope: "scope-1",
    originSelectionToken: "tok-a",
    outcome: { status: "created", threadId: "fork-new" },
    getCurrentState: () => ({ selectedThreadId: currentSelected, creating: false, selectionToken: currentToken, authScope: currentScope }),
    loadSidebar: async () => {},
    selectForkedThread: async id => selections.push(id),
    focusPromptEditor: () => focused.push("bad"),
    showNotice: (message, isError) => notices.push({ message, isError }),
  });
  assert.deepEqual(selections, []);
  assert.deepEqual(notices, []);

  // 6) 异步回执通道：身份不匹配抛“分支回执身份不匹配，请核对原请求，不要重复创建”；selectionToken 不一致时不强跳；一致时切换并聚焦
  const asyncSelected = [];
  const asyncFocused = [];
  const asyncNotices = [];
  let asyncSelectedId = "main";
  let asyncToken = "tok-1";
  const asyncHandler = lifecycleHooksMod.createWorkspaceForkReceiptHandler({
    getDeviceId: () => "dev-1",
    getScope: () => "scope-1",
    getSelectedThreadId: () => asyncSelectedId,
    getSelectionToken: () => asyncToken,
    loadSidebar: async () => {},
    selectAndLoadThread: async id => {
      asyncSelected.push(id);
      asyncSelectedId = id;
    },
    focusPromptEditor: () => asyncFocused.push(asyncSelectedId),
    showNotice: (message, isError) => asyncNotices.push({ message, isError }),
  });
  await assert.rejects(
    asyncHandler({ payload: { threadId: "main" }, deviceId: "dev-1", operationScope: "scope-1", selectionToken: "tok-1" }, { ok: false }),
    /分支回执身份不匹配，请核对原请求，不要重复创建/,
  );
  asyncToken = "tok-2";
  await asyncHandler({ payload: { threadId: "main" }, deviceId: "dev-1", operationScope: "scope-1", selectionToken: "tok-1" }, forkResultFixture);
  assert.deepEqual(asyncSelected, [], "selectionToken 已变更时异步回执不得强行带走用户");
  asyncToken = "tok-1";
  await asyncHandler({ payload: { threadId: "main" }, deviceId: "dev-1", operationScope: "scope-1", selectionToken: "tok-1" }, forkResultFixture);
  assert.deepEqual(asyncSelected, ["fork-new"]);
  assert.deepEqual(asyncFocused, ["fork-new"]);
  assert.ok(asyncNotices.some(n => !n.isError && n.message === "已分支到新聊天"));

  // 7) 生产 conversationController.forkThreadAtTurn 遇到 sourceThreadId 不匹配回执时，错误文案须严格对齐 6072e9be6「分支回执身份不匹配」
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const liveMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const sessionMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const conv = convMod.createConversationController({
    transport: {
      requestJson: async (_p, _b, opts) => ({
        requestId: opts?.idempotencyKey || "fork-bad-1",
        state: "completed",
        result: { ok: true, status: "created", sourceThreadId: "wrong-source", threadId: "fork-bad", conversationId: "fork-bad" },
      }),
      getAuthScope: () => "scope-558",
      randomId: () => "fork-bad-1",
    },
    liveStore: liveMod.createThreadLiveStore(),
    receiptStore: receiptMod.createReceiptStore(),
    sessionStore: sessionMod.useSessionStore,
    paneKind: "main",
    paneId: "main-558",
  });
  try {
    const mismatchOut = await conv.forkThreadAtTurn("main-src-558", "turn-1");
    assert.equal(mismatchOut.status, "unknown");
    assert.ok(
      String(mismatchOut.error || "").includes("分支回执身份不匹配"),
      `分支回执身份不匹配错误文案必须包含「分支回执身份不匹配」，实际为：${mismatchOut.error}`,
    );
  } finally {
    conv.dispose();
  }
});

// 对应旧实现：assets/harness/features/conversation/selection.js:450-456 & history.js:943-946
test("[LP-0577] 切换至无缓存与摘要的会话时顶栏立即展示「正在打开会话」与「正在读取会话设置…」", async () => {
  const composerModelMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerModel.ts");
  assert.equal(typeof composerModelMod.resolveSelectionHeaderText, "function", "必须导出 resolveSelectionHeaderText");

  const rootSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /resolveSelectionHeaderText\(/, "WorkspaceRootApp 顶栏标题与副标题必须通过 resolveSelectionHeaderText 计算");

  // 1) 直达无缓存无摘要会话（如刷新 #thread=t-cold）
  const loadingHeader = composerModelMod.resolveSelectionHeaderText({
    creating: false,
    selectedThreadId: "t-cold",
    thread: null,
    summary: null,
    activeInstanceId: "codex:local",
    instances: [{ id: "codex:local", backend: "codex", label: "本机 Codex", connected: true, enabled: true }],
  });
  assert.equal(loadingHeader.title, "正在打开会话");
  assert.equal(loadingHeader.subtitle, "正在读取会话设置…");

  // 2) 有侧栏摘要时立即展示摘要标题和路径，不等 /api/read/thread
  const summaryHeader = composerModelMod.resolveSelectionHeaderText({
    creating: false,
    selectedThreadId: "t-sum",
    thread: null,
    summary: { id: "t-sum", title: "修复登录", cwd: "E:\\code\\demo", backend: "codex", instanceId: "codex:local" },
    activeInstanceId: "codex:local",
    instances: [{ id: "codex:local", backend: "codex", label: "本机 Codex", connected: true, enabled: true }],
  });
  assert.equal(summaryHeader.title, "修复登录");
  assert.equal(summaryHeader.subtitle, "E:\\code\\demo");

  // 3) 详情已加载完成且无路径时不滞留“正在读取会话设置…”
  const loadedNoPath = composerModelMod.resolveSelectionHeaderText({
    creating: false,
    selectedThreadId: "t-done",
    thread: { id: "t-done", title: "已完成详情" },
    summary: null,
    activeInstanceId: "codex:local",
    instances: [],
  });
  assert.equal(loadedNoPath.title, "已完成详情");
  assert.equal(loadedNoPath.subtitle, "");

  // 4) 新建会话页保持“新建会话”与动态实例创建位置
  const creatingHeader = composerModelMod.resolveSelectionHeaderText({
    creating: true,
    selectedThreadId: null,
    thread: null,
    summary: null,
    activeInstanceId: "codex:local",
    instances: [{ id: "codex:local", backend: "codex", label: "本机 Codex", connected: true, enabled: true }],
  });
  assert.equal(creatingHeader.title, "新建会话");
  assert.equal(creatingHeader.subtitle, "在本机创建会话");

  // 5) 新建会话已受理切入（P2）：纯附件无文本暂显「新会话」，有文本取首句并保留已知项目/WSL 路径，不闪「正在打开会话 / 正在读取会话设置…」
  assert.equal(composerModelMod.deriveCreatedThreadTransitionTitle(""), "新会话");
  assert.equal(composerModelMod.deriveCreatedThreadTransitionTitle("   \n\t  "), "新会话");
  assert.equal(
    composerModelMod.deriveCreatedThreadTransitionTitle("读取 src/app.ts 会话内容，了解问题。参考原型确定方向。"),
    "读取 src/app.ts 会话内容，了解问题",
  );

  const handoverWslHeader = composerModelMod.resolveSelectionHeaderText({
    creating: false,
    selectedThreadId: "t-new-1",
    thread: null,
    summary: null,
    activeInstanceId: "antigravity:wsl:wsl-elves-us",
    instances: [
      {
        id: "antigravity:wsl:wsl-elves-us",
        backend: "antigravity",
        label: "Antigravity (WSL: wsl-elves-us)",
        wslDistribution: "wsl-elves-us",
        connected: true,
        enabled: true,
      },
    ],
    createdHandover: {
      threadId: "t-new-1",
      title: composerModelMod.deriveCreatedThreadTransitionTitle("排查新建会话发送后的跳变。核查代码。"),
      cwd: "E:\\code\\junes\\github\\CodexPlusPlus",
      backend: "antigravity",
      instanceId: "antigravity:wsl:wsl-elves-us",
      wslDistribution: "wsl-elves-us",
    },
  });
  assert.equal(handoverWslHeader.title, "排查新建会话发送后的跳变");
  assert.equal(handoverWslHeader.subtitle, "wsl-elves-us · E:\\code\\junes\\github\\CodexPlusPlus");

  const handoverPureAttachmentNoProject = composerModelMod.resolveSelectionHeaderText({
    creating: false,
    selectedThreadId: "t-new-media",
    thread: { id: "t-new-media", title: "" },
    summary: null,
    activeInstanceId: "codex:local",
    instances: [{ id: "codex:local", backend: "codex", label: "本机 Codex", connected: true, enabled: true }],
    createdHandover: {
      threadId: "t-new-media",
      title: composerModelMod.deriveCreatedThreadTransitionTitle(""),
      backend: "codex",
      instanceId: "codex:local",
    },
  });
  assert.equal(handoverPureAttachmentNoProject.title, "新会话", "异步命名尚未返回空标题期间继续以过渡标题兜底，不闪「会话」");
  assert.equal(handoverPureAttachmentNoProject.subtitle, "");
});

// 对应旧实现：assets/harness/features/conversation/stream-pacer.js:149-166
test("[LP-0580] 切后台与动态开启 prefers-reduced-motion: reduce 时立即冲刷流式尾字，且生产运行时已接入安装", async () => {
  const pacerStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/streamPacerStore.ts");
  assert.equal(typeof pacerStoreMod.installWorkspaceStreamPacer, "function", "必须导出 installWorkspaceStreamPacer");

  const runtimeSource = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  assert.match(runtimeSource, /installWorkspaceStreamPacer\(/, "useWorkspaceRuntime.ts 生产启动路径必须调用 installWorkspaceStreamPacer()");

  const store = pacerStoreMod.createStreamPacerExternalStore();
  const fakeDoc = createSimpleEventTarget({ hidden: false });
  const modernQuery = createSimpleEventTarget({ matches: false });
  const key = "thread-1:item-1:text";

  const dispose = pacerStoreMod.installWorkspaceStreamPacer({
    store,
    document: fakeDoc,
    matchMedia: query => (query === "(prefers-reduced-motion: reduce)" ? modernQuery : createSimpleEventTarget({ matches: false })),
  });

  try {
    store.publishDisplayedLength(key, 6, true);
    fakeDoc.hidden = false;
    fakeDoc.dispatchEvent("visibilitychange");
    assert.equal(store.getDisplayedLengthSnapshot(key).displayedLength, 6, "页面可见时不得误冲刷流式游标");

    fakeDoc.hidden = true;
    fakeDoc.dispatchEvent("visibilitychange");
    assert.equal(store.getDisplayedLengthSnapshot(key).displayedLength, -1, "页面切到后台时必须立即落定全部流式尾字");
    assert.equal(store.getDisplayedLengthSnapshot(key).isStreaming, false);

    store.publishDisplayedLength(key, 10, true);
    modernQuery.matches = false;
    modernQuery.dispatchEvent("change");
    assert.equal(store.getDisplayedLengthSnapshot(key).displayedLength, 10, "非 reduce 变化不得误冲刷");

    modernQuery.matches = true;
    modernQuery.dispatchEvent("change");
    assert.equal(store.getDisplayedLengthSnapshot(key).displayedLength, -1, "动态开启 prefers-reduced-motion: reduce 时必须立即落定全部流式尾字");
  } finally {
    dispose();
  }

  // 卸载后不再响应旧监听
  store.publishDisplayedLength(key, 4, true);
  fakeDoc.hidden = true;
  fakeDoc.dispatchEvent("visibilitychange");
  assert.equal(store.getDisplayedLengthSnapshot(key).displayedLength, 4, "卸载后必须移除监听避免泄漏");

  // 兼容旧版 MediaQueryList.addListener
  let legacyHandler = null;
  const legacyQuery = {
    matches: false,
    addListener(fn) {
      legacyHandler = fn;
    },
    removeListener(fn) {
      if (legacyHandler === fn) legacyHandler = null;
    },
  };
  const disposeLegacy = pacerStoreMod.installWorkspaceStreamPacer({
    store,
    document: createSimpleEventTarget({ hidden: false }),
    matchMedia: () => legacyQuery,
  });
  try {
    store.publishDisplayedLength(key, 7, true);
    legacyQuery.matches = true;
    legacyHandler?.();
    assert.equal(store.getDisplayedLengthSnapshot(key).displayedLength, -1, "旧版 MediaQueryList.addListener 触发 reduce 时也必须冲刷尾字");
  } finally {
    disposeLegacy();
  }
  assert.equal(legacyHandler, null, "卸载时应调用 removeListener 清理旧版监听");

  // 2) 阶段 1-1 生产链路校验：平滑出字统一收口至显示环节（streamPacerStore.useOnDemandStreamPacedText），
  // eventsBridge 不再直接驱动 syncStreamText（仅停止/报错终态清空游标）；长流式正文进入缓释后，切后台与 reduce 立即落定全文。
  const pacerProtoMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/stream-pacer.ts");
  const eventsMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const liveMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const sidebarMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const sessionMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const pacerStore = pacerStoreMod.createStreamPacerExternalStore();
  const fakeDoc2 = createSimpleEventTarget({ hidden: false });
  const fakeMm2 = createSimpleEventTarget({ matches: false });
  const prevDoc = globalThis.document;
  const prevMm = globalThis.matchMedia;
  globalThis.document = fakeDoc2;
  globalThis.matchMedia = () => fakeMm2;
  const stopPacer = pacerStoreMod.installWorkspaceStreamPacer({ store: pacerStore, document: fakeDoc2, matchMedia: () => fakeMm2 });
  try {
    const tid = "lp-0580-tid";
    const itemId = "lp-0580-item-1";
    const pacerKey = `${tid}:${itemId}`;
    const fullText = `LP0580_HEAD_${"流式缓释测试正文片段。".repeat(200)}END_TAIL_999`;
    pacerProtoMod.clearStreamPacer("*");
    const paced = pacerProtoMod.syncStreamText(pacerKey, fullText, { running: true });
    pacerStore.publishDisplayedLength(pacerKey, paced.active ? paced.text.length : -1, Boolean(paced.active));
    const snapBefore = pacerStore.getDisplayedLengthSnapshot(pacerKey);
    assert.ok(
      snapBefore.displayedLength > 0 && snapBefore.displayedLength < fullText.length,
      "长流式正文首帧须进入流式缓释（0 < displayedLength < fullLength）",
    );
    fakeDoc2.hidden = true;
    fakeDoc2.dispatchEvent("visibilitychange");
    const snapAfter = pacerStore.getDisplayedLengthSnapshot(pacerKey);
    assert.equal(snapAfter.displayedLength, -1, "切后台 visibilitychange 后须立即冲刷落定全文");

    // 停止/报错终态由 eventsBridge 立即清空游标直出当前全文；正常 completed 不抢清，交由显示层 8 帧收尾。
    fakeDoc2.hidden = false;
    const bridge = eventsMod.createWorkspaceEventsBridge({
      threadLiveStore: liveMod.createThreadLiveStore(),
      receiptStore: receiptMod.createReceiptStore(),
      sidebarStore: sidebarMod.createSidebarStore(),
      sessionStore: sessionMod.useSessionStore,
      streamPacerStore: pacerStore,
    });
    const paced2 = pacerProtoMod.syncStreamText(pacerKey, fullText, { running: true });
    pacerStore.publishDisplayedLength(pacerKey, paced2.text.length, true);
    bridge.receive({ method: "turn/completed", params: { threadId: tid, turnId: "t-1", turn: { id: "t-1", status: "completed", items: [] } } });
    assert.ok(pacerStore.getDisplayedLengthSnapshot(pacerKey).displayedLength > 0, "正常完成时 eventsBridge 不得抢清游标，须由显示层 8 帧补完");
    bridge.receive({ method: "turn/completed", params: { threadId: tid, turnId: "t-1", turn: { id: "t-1", status: "interrupted", items: [] } } });
    assert.equal(pacerStore.getDisplayedLengthSnapshot(pacerKey).displayedLength, -1, "停止终态必须立即清空游标直出当前全部文字");
  } finally {
    stopPacer();
    pacerProtoMod.clearStreamPacer("*");
    globalThis.document = prevDoc;
    globalThis.matchMedia = prevMm;
  }
  const paneSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"), "utf8");
  assert.match(paneSrc, /useOnDemandStreamPacedText\(/, "ConversationPane 渲染流式正文必须统一接入 useOnDemandStreamPacedText");
  const bridgeSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/eventsBridge.ts"), "utf8");
  assert.doesNotMatch(bridgeSrc, /syncStreamText\(/, "eventsBridge 不得再按后端或增量单独调用 syncStreamText");
});

// 对应旧实现：assets/harness/features/session/page-lifecycle.js:521-525 & lifecycle.js:rememberPageInputs
test("[LP-0679] beforeunload 经已注册主面板立即冲刷 300ms 防抖内草稿、正文缓存与阅读位置，且不置 pageLeaving", async () => {
  const composerModelMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerModel.ts");
  const pageLifecycleMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/page-lifecycle.ts");
  const lifecycleHooksMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/session-lifecycle-hooks.ts");
  const coreStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const threadCacheMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/thread-cache.ts");
  const storesMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/stores.ts");

  assert.equal(
    typeof lifecycleHooksMod.registerRuntimeMainPaneAdapter,
    "function",
    "必须导出 registerRuntimeMainPaneAdapter 确保 getMainPaneRef('prompt') 可达",
  );

  const runtimeSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  assert.match(runtimeSrc, /setReadScope\(/, "useWorkspaceRuntime.onSessionConnected 必须同步设置协议层 readScope 使阅读位置落盘生效");
  const rootSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(
    rootSrc,
    /initialDraftRestoredKeyRef[\s\S]*composer\s*\.\s*loadDraft\(selectedThreadId\)/,
    "WorkspaceRootApp 冷加载 initialThreadId 必须主动调用 composer.loadDraft 恢复草稿（否则 beforeunload 写盘后刷新输入框仍为空）",
  );

  const fakeWin = createSimpleEventTarget({ location: { search: "", pathname: "/", hash: "#thread=t-draft" } });
  const fakeDoc = createSimpleEventTarget({
    hidden: false,
    documentElement: { dataset: {} },
    querySelector: sel => (sel === "#messages" ? { scrollTop: 320, getBoundingClientRect: () => ({ top: 0, bottom: 600 }), querySelectorAll: () => [] } : null),
    querySelectorAll: () => [],
  });
  const savedDrafts = [];
  let rememberedTranscript = 0;
  let flushedTranscripts = 0;
  const cachedReads = [];
  const prevPut = storesMod.readCache.put;
  const prevSession = coreStateMod.session;
  const prevPageLeaving = coreStateMod.getPageLeaving();
  const prevReadScope = threadCacheMod.readScope;
  const prevHooks = lifecycleHooksMod.getSessionLifecycleHooks();

  await withPatchedGlobals({ window: fakeWin, document: fakeDoc, location: fakeWin.location, EventSource: { CONNECTING: 0, OPEN: 1, CLOSED: 2 } }, async () => {
    storesMod.readCache.put = async (scope, kind, id, value) => {
      cachedReads.push({ scope, kind, id, value });
      return true;
    };
    const unregisterPane = lifecycleHooksMod.registerRuntimeMainPaneAdapter({
      getState: () => ({
        selectedThreadId: "t-draft",
        creating: false,
        thread: { id: "t-draft", title: "草稿会话" },
        followMessages: false,
        bindingEpoch: 1,
        bindingToken: "tok-1",
      }),
      getPromptRef: () => ({ value: "300ms防抖内未落盘草稿" }),
    });
    const hooks = lifecycleHooksMod.createWorkspaceSessionLifecycleHostHooks({
      rememberCurrentDraft: () => savedDrafts.push("300ms防抖内未落盘草稿"),
      rememberTranscript: () => {
        rememberedTranscript += 1;
      },
      flushPendingTranscriptPersists: () => {
        flushedTranscripts += 1;
      },
    });
    lifecycleHooksMod.registerSessionLifecycleHooks(hooks);
    pageLifecycleMod.uninstallPageLifecycle();
    const stopLifecycle = pageLifecycleMod.installPageLifecycle();
    try {
      const sess = { device: { id: "dev-unload", createdAtMs: 42 }, capabilities: {} };
      const scope = JSON.stringify(["dev-unload", 42]);
      coreStateMod.setPageLeaving(false);
      coreStateMod.setSession(sess);
      threadCacheMod.setReadScope(scope);

      fakeWin.dispatchEvent({ type: "beforeunload" });
      assert.equal(flushedTranscripts, 1, "beforeunload 必须冲刷待落盘正文");
      assert.deepEqual(savedDrafts, ["300ms防抖内未落盘草稿"], "beforeunload 必须同步冲刷 300ms 防抖内草稿");
      assert.equal(rememberedTranscript, 1, "beforeunload 必须触发 rememberTranscript");
      assert.ok(
        cachedReads.some(entry => entry.scope === scope && entry.kind === "view" && entry.id === "last" && entry.value?.threadId === "t-draft"),
        "beforeunload 必须同步落盘阅读位置",
      );
      assert.equal(coreStateMod.getPageLeaving(), false, "beforeunload 不得提前判定页面已离开（仅 pagehide 才 suspendPage）");

      // 未登录时触发 beforeunload 不应误保存草稿或阅读位置
      coreStateMod.setSession(null);
      fakeWin.dispatchEvent({ type: "beforeunload" });
      assert.equal(savedDrafts.length, 1, "未登录时 beforeunload 不得执行 rememberDraft");
    } finally {
      stopLifecycle?.();
      unregisterPane();
      storesMod.readCache.put = prevPut;
      coreStateMod.setSession(prevSession);
      coreStateMod.setPageLeaving(prevPageLeaving);
      threadCacheMod.setReadScope(prevReadScope);
      lifecycleHooksMod.resetSessionLifecycleHooks();
      lifecycleHooksMod.registerSessionLifecycleHooks(prevHooks);
    }
  });
});

/* ============================================================================
 * LPK-root-wiring-01：LP-0129 / LP-0603 / LP-0661 / LP-0671 / LP-0674 / LP-0653 / LP-0306 / LP-0769
 * ========================================================================== */

let rootWiringSsrServerPromise = null;
async function getRootWiringSsrServer() {
  if (!rootWiringSsrServerPromise) {
    rootWiringSsrServerPromise = (async () => {
      const { createServer } = await import("vite");
      return createServer({
        root: path.join(REPO_ROOT, "apps/elves-workspace"),
        configFile: path.join(REPO_ROOT, "apps/elves-workspace/vite.config.ts"),
        logLevel: "silent",
        server: { middlewareMode: true, hmr: false, watch: null },
        appType: "custom",
      });
    })();
  }
  return rootWiringSsrServerPromise;
}

test.after(async () => {
  if (rootWiringSsrServerPromise) {
    const server = await rootWiringSsrServerPromise;
    rootWiringSsrServerPromise = null;
    await server.close();
  }
});

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function settleMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
}

// 对应旧用例：scripts/harness-ui-state/20-theme-session-isolation-mobile.case.mjs:3369 (verifyGoalEditPerThreadIsolation)
test("[LP-0129] 跨会话发送：每个会话独立编辑目标与回执隔离，旧查回执解锁后新提交发出新查询", async () => {
  const goalStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/state.ts");
  const goalStatusMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/status.ts");
  const coreStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");

  assert.equal(typeof goalStatusMod.changeGoalState, "function", "protocol/goal/status.ts 必须导出 changeGoalState");
  assert.equal(typeof goalStatusMod.submitGoalEdit, "function", "protocol/goal/status.ts 必须导出 submitGoalEdit");
  assert.equal(typeof goalStatusMod.resolveGoalEditReceipt, "function", "protocol/goal/status.ts 必须导出 resolveGoalEditReceipt");
  assert.equal(typeof goalStatusMod.resumePendingGoalEditReceipts, "function", "protocol/goal/status.ts 必须导出 resumePendingGoalEditReceipts");

  const goalStorage = new Map();
  const goalSessionStorage = {
    getItem: key => (goalStorage.has(key) ? goalStorage.get(key) : null),
    setItem: (key, val) => goalStorage.set(key, String(val)),
    removeItem: key => goalStorage.delete(key),
  };
  const goalThreads = {
    "thread-a": { id: "thread-a", goal: { objective: "目标 A 原文", status: "active", createdAt: 100 } },
    "thread-b": { id: "thread-b", goal: { objective: "目标 B 原文", status: "active", createdAt: 200 } },
  };
  const goalApiCalls = [];
  const goalNotices = [];
  const updatedGoals = [];
  const sessionObj = { device: { id: "dev-1", createdAtMs: 1 }, readOnly: false, capabilities: {} };

  const prevSession = coreStateMod.session;
  const prevConnected = coreStateMod.getConnected();
  const prevPageLeaving = coreStateMod.getPageLeaving();

  await withPatchedGlobals(
    {
      sessionStorage: goalSessionStorage,
      document: { hidden: false, documentElement: { dataset: {} } },
    },
    async () => {
      goalStateMod.clearAllGoalEditState();
      coreStateMod.setSession(sessionObj);
      coreStateMod.setConnected(true);
      coreStateMod.setPageLeaving(false);

      const deps = {
        requestApi: (apiPath, payload, id) => {
          const d = createDeferred();
          goalApiCalls.push({ path: apiPath, payload, id, deferred: d });
          return d.promise;
        },
        randomId: () => `goal-req-${goalApiCalls.length + 1}`,
        getDeviceId: () => sessionObj.device.id,
        getThread: tid => goalThreads[tid] || null,
        isOnline: () => true,
        isReadOnly: () => false,
        applyGoalUpdate: (tid, updated) => {
          updatedGoals.push({ tid, updated });
          if (goalThreads[tid]) goalThreads[tid] = { ...goalThreads[tid], goal: updated };
        },
        reloadThread: async () => {},
        onNotice: (msg, isError) => goalNotices.push({ msg, isError: Boolean(isError) }),
        onChanged: () => {},
      };

      try {
        // 1) 会话 A 保留编辑草稿 -> 切到会话 B 发起暂停（在途 pending）
        goalStateMod.setGoalEditDraftFor("thread-a", {
          threadId: "thread-a",
          baseline: { objective: "目标 A 原文", status: "active", createdAt: 100 },
          objective: "目标 A 修改后",
        });

        const pausePromise = goalStatusMod.changeGoalState("pause", "thread-b", goalThreads["thread-b"].goal, deps);
        await settleMicrotasks();
        assert.equal(goalApiCalls.length, 1, "会话 A 保留未提交草稿不得阻塞会话 B 发起暂停目标");
        assert.equal(goalApiCalls[0].path, "/api/action/updateGoal");
        assert.equal(goalApiCalls[0].payload.threadId, "thread-b");
        assert.ok(goalStateMod.goalEditPendingFor("thread-b"), "会话 B 应拥有独立 goalEditPending");
        assert.equal(goalStateMod.goalEditPendingFor("thread-a"), null, "会话 B 的目标操作不得污染会话 A");

        // 2) 会话 B 存在在途 goalEditPending 时，会话 A 仍可独立提交目标编辑
        const editPromise = goalStatusMod.submitGoalEdit("thread-a", deps);
        await settleMicrotasks();
        assert.equal(goalApiCalls.length, 2, "会话 B 存在在途 goalEditPending 时，会话 A 仍应独立提交目标编辑而非静默失效");
        assert.equal(goalApiCalls[1].payload.threadId, "thread-a");
        assert.equal(goalApiCalls[1].payload.objective, "目标 A 修改后");
        assert.ok(
          goalStateMod.goalEditPendingFor("thread-a") && goalStateMod.goalEditPendingFor("thread-b"),
          "两个会话的待确认目标回执应同时持久化共存，互不覆盖",
        );
        const persistedGoalPendings = JSON.parse(goalStorage.get("elves-goal-edit-pending") || "[]");
        assert.equal(persistedGoalPendings.length, 2, "sessionStorage 应持久化两条按线程隔离的目标回执");

        // 3) 会话 A 结案不影响会话 B 的待确认回执
        goalApiCalls[1].deferred.resolve({
          requestId: goalApiCalls[1].id,
          state: "completed",
          result: { threadId: "thread-a", goal: { objective: "目标 A 修改后", status: "active", createdAt: 100 } },
        });
        await editPromise;
        await settleMicrotasks();
        assert.equal(goalStateMod.goalEditPendingFor("thread-a"), null);
        assert.equal(goalStateMod.goalEditDraftFor("thread-a"), null);
        assert.ok(goalStateMod.goalEditPendingFor("thread-b"), "会话 A 结案不得误清会话 B 的在途目标回执");

        // 4) 会话 B 结案
        goalApiCalls[0].deferred.resolve({
          requestId: goalApiCalls[0].id,
          state: "completed",
          result: { threadId: "thread-b", goal: { objective: "目标 B 原文", status: "paused", createdAt: 200 } },
        });
        await pausePromise;
        await settleMicrotasks();
        assert.equal(goalStateMod.goalEditPendingFor("thread-b"), null);
        assert.equal(goalStorage.has("elves-goal-edit-pending"), false);

        // 5) 查回执在途 -> 解锁 -> 立即新提交进入 pending：新回执查询不得被旧在途查回执短路劫持
        const rec1 = {
          id: "goal-old-1",
          deviceId: sessionObj.device.id,
          state: "unknown",
          payload: {
            threadId: "thread-a",
            operation: "pause",
            objective: "目标 A 修改后",
            expectedCreatedAt: 100,
            expectedObjective: "目标 A 修改后",
            expectedStatus: "active",
          },
        };
        goalStateMod.setGoalEditPendingFor("thread-a", rec1);
        const oldCheckPromise = goalStatusMod.resolveGoalEditReceipt("thread-a", deps);
        const oldPollIdx = goalApiCalls.length - 1;
        assert.equal(goalApiCalls[oldPollIdx].path, "/api/receipts/goal-old-1");

        goalStateMod.setGoalEditPendingFor("thread-a", null);
        assert.equal(goalStateMod.goalEditReceiptRequestFor("thread-a"), null, "清空 pending 时须同步清理作废的在途查回执请求");

        const rec2 = { ...rec1, id: "goal-new-2", state: "pending" };
        goalStateMod.setGoalEditPendingFor("thread-a", rec2);
        goalStatusMod.resumePendingGoalEditReceipts(deps);
        await settleMicrotasks();
        const newPollIdx = goalApiCalls.length - 1;
        assert.equal(goalApiCalls[newPollIdx].path, "/api/receipts/goal-new-2", "新回执必须发出自身查询而非复用已作废的旧查回执 Promise");

        goalApiCalls[oldPollIdx].deferred.resolve({ requestId: "goal-old-1", state: "completed", result: {} });
        goalApiCalls[newPollIdx].deferred.resolve({
          requestId: "goal-new-2",
          state: "completed",
          result: { threadId: "thread-a", goal: { objective: "目标 A 修改后", status: "paused", createdAt: 100 } },
        });
        await oldCheckPromise.catch(() => {});
        await settleMicrotasks();
        assert.equal(goalStateMod.goalEditPendingFor("thread-a"), null);
      } finally {
        goalStateMod.clearAllGoalEditState();
        coreStateMod.setSession(prevSession);
        coreStateMod.setConnected(prevConnected);
        coreStateMod.setPageLeaving(prevPageLeaving);
      }
    },
  );

  const runtimeSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  assert.match(
    runtimeSrc,
    /resume(?:Protocol)?PendingGoalEditReceipts\(/,
    "useWorkspaceRuntime 必须接入协议层 resumePendingGoalEditReceipts 续查持久化目标回执",
  );
});

// 对应旧实现：assets/harness/features/goal/status.js:406-498 (renderGoalEditor)
test("[LP-0603] 目标编辑弹窗接入 WorkspaceRootApp 与 GoalEditDialog 全量交互分支（UI-040 已移除核对回执与解锁确认）", async () => {
  const goalStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/state.ts");
  const goalStatusMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/status.ts");
  const rootSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  const dialogSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/GoalEditDialog.tsx"), "utf8");

  assert.match(rootSrc, /GoalEditDialog/, "WorkspaceRootApp 必须导入并挂载 GoalEditDialog");
  assert.match(rootSrc, /activeGoal\s*[,:]/, "WorkspaceRootApp 必须向 ConversationPane 传递 activeGoal");
  assert.match(rootSrc, /onEditGoal\s*:/, "WorkspaceRootApp 必须向 ConversationPane 传递 onEditGoal");
  assert.match(rootSrc, /onPauseGoal\s*:/, "WorkspaceRootApp 必须向 ConversationPane 传递 onPauseGoal");
  assert.match(rootSrc, /onResumeGoal\s*:/, "WorkspaceRootApp 必须向 ConversationPane 传递 onResumeGoal");
  assert.match(rootSrc, /onCancelGoal\s*:/, "WorkspaceRootApp 必须向 ConversationPane 传递 onCancelGoal");
  assert.match(dialogSrc, /goal-edit-button/, "关闭/取消目标编辑弹窗后须尝试回焦 .goal-edit-button");
  assert.match(dialogSrc, /goal-edit-meta-row/, "UI-040：目标编辑弹窗须将提示合并至输入框字数行左侧");

  // 行为验证：beginGoalEdit / cancelGoalEdit 清理草稿且不解除未知回执锁定
  assert.equal(typeof goalStatusMod.beginGoalEdit, "function", "protocol/goal/status.ts 必须导出 beginGoalEdit");
  assert.equal(typeof goalStatusMod.cancelGoalEdit, "function", "protocol/goal/status.ts 必须导出 cancelGoalEdit");
  goalStateMod.clearAllGoalEditState();
  const baseline = { objective: "原始目标", status: "active", createdAt: 123 };
  const unknownPending = {
    id: "rec-ctrl-1",
    deviceId: "dev-1",
    state: "unknown",
    payload: {
      threadId: "t-goal",
      operation: "pause",
      objective: "原始目标",
      expectedCreatedAt: 123,
      expectedObjective: "原始目标",
      expectedStatus: "active",
    },
  };
  const notices = [];
  const fakeStorage = new Map();
  await withPatchedGlobals(
    {
      sessionStorage: {
        getItem: k => (fakeStorage.has(k) ? fakeStorage.get(k) : null),
        setItem: (k, v) => fakeStorage.set(k, String(v)),
        removeItem: k => fakeStorage.delete(k),
      },
    },
    async () => {
      try {
        goalStateMod.setGoalEditPendingFor("t-goal", unknownPending);
        const started = goalStatusMod.beginGoalEdit("t-goal", baseline, {
          isOnline: () => true,
          isReadOnly: () => false,
          onNotice: (m, e) => notices.push({ m, e }),
          onChanged: () => {},
        });
        assert.equal(started, true, "存在待核对回执时允许创建编辑草稿");
        assert.ok(goalStateMod.goalEditDraftFor("t-goal"), "beginGoalEdit 须创建该会话编辑草稿");

        // UI-040：目标编辑弹窗移除核对回执与解锁按钮，标题恒为「编辑目标」、保留 3 按钮结构（待确认期间禁用）
        const snap = goalStatusMod.evaluateGoalEditorState({
          value: "原始目标",
          baseline,
          currentGoal: baseline,
          isClaude: false,
          online: true,
          readOnly: false,
          pendingRecord: unknownPending,
          currentDeviceId: "dev-1",
          hasReceiptRequest: false,
        });
        assert.equal(snap.title, "编辑目标");
        assert.equal(snap.revertHidden, false);
        assert.equal(snap.saveHidden, false);
        assert.equal(snap.revertDisabled, true);
        assert.equal(snap.saveDisabled, true);
        assert.equal(snap.checkHidden, true);
        assert.equal(snap.unlockHidden, true);

        // 取消弹窗只清理草稿，不解除未知回执锁定
        goalStatusMod.cancelGoalEdit("t-goal", { onChanged: () => {} });
        assert.equal(goalStateMod.goalEditDraftFor("t-goal"), null, "cancelGoalEdit 必须清理草稿");
        assert.equal(goalStateMod.goalEditPendingFor("t-goal")?.id, "rec-ctrl-1", "cancelGoalEdit 不得解除未知回执锁定");
      } finally {
        goalStateMod.clearAllGoalEditState();
      }
    },
  );
});

// 对应旧实现：assets/harness/features/remote-access.js:300,951-1006
test("[LP-0661] 远程会话页经 RuntimeTransport 走 401 本机授权恢复，credentials 非 ok 兜底文案为「凭据状态读取失败」", async () => {
  const rootSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  const stateSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/remote-access/useRemoteAccessState.ts"), "utf8");

  assert.match(stateSrc, /凭据状态读取失败/, "useRemoteAccessState.ts 中 credentials 非 ok 兜底文案必须与 6072e9be6 一致为「凭据状态读取失败」");
  assert.match(rootSrc, /remoteAccessProps=\{\{[\s\S]*?adapter\b/, "WorkspaceRootApp 必须向 RemoteAccessPage 注入经 transport 的 adapter");

  const server = await getRootWiringSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  assert.equal(typeof rootMod.createWorkspaceRemoteAccessAdapter, "function", "WorkspaceRootApp 必须导出 createWorkspaceRemoteAccessAdapter");

  const calls = [];
  let unauthorizedCount = 0;
  const fakeTransport = {
    request: async (apiPath, opts) => {
      calls.push({ apiPath, opts });
      if (apiPath.endsWith("/credentials")) {
        unauthorizedCount += 1;
        const err = new Error("未授权");
        err.status = 401;
        throw err;
      }
      if (apiPath.endsWith("/status")) {
        const err = new Error("禁止访问");
        err.status = 403;
        throw err;
      }
      return { status: "ok" };
    },
  };

  const adapter = rootMod.createWorkspaceRemoteAccessAdapter(fakeTransport, () => true);
  await assert.rejects(() => adapter.getCredentials(), /未授权/);
  assert.equal(unauthorizedCount, 1, "getCredentials 必须经由 transport.request 发送（触发统一 401 本机授权恢复管道）");
  assert.equal(calls[0].apiPath, "/api/desktop/remote-access/credentials");
  assert.equal(calls[0].opts.method, "POST");

  await assert.rejects(
    () => adapter.getStatus(),
    err => err?.name === "RemoteAccessPermissionError",
    "403 响应必须转换为 RemoteAccessPermissionError 驱动受阻态",
  );

  const nonDesktopAdapter = rootMod.createWorkspaceRemoteAccessAdapter(fakeTransport, () => false);
  await assert.rejects(
    () => nonDesktopAdapter.getCredentials(),
    err => err?.name === "RemoteAccessPermissionError",
    "非桌面本机端必须拦截并抛出 RemoteAccessPermissionError",
  );
});

// 对应旧实现：assets/harness/features/session/login.js:558-590
test("[LP-0671] 本机恢复页「重试本机连接」无冗余 title，且 onNativeRenewing 断流前调用 rememberPageInputs 冲刷草稿", async () => {
  const server = await getRootWiringSsrServer();
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const loginMod = await server.ssrLoadModule("/src/workspace/LoginScreen.tsx");

  const recoveryHtml = renderToStaticMarkup(
    React.createElement(loginMod.LoginScreen, {
      authState: {
        phase: "connection_error",
        authenticated: false,
        readOnly: false,
        deviceId: "",
        errorMessage: "本机服务暂未就绪",
        statusMessage: "",
        authEpoch: 1,
        authScope: "",
        capabilities: {},
        lockedUntilMs: 0,
      },
      isDesktopClient: true,
      onSubmitAccessKey: async () => {},
      onCheckLoginStatus: async () => {},
      onRetryNative: async () => {},
      onRetryConnection: async () => {},
    }),
  );
  const retryBtnMatch = recoveryHtml.match(/<button\b[^>]*aria-label="重试本机连接"[^>]*>/);
  assert.ok(retryBtnMatch, "NativeInitRecoveryView 的「重试本机连接」按钮须保留 aria-label");
  assert.equal(/\btitle=/.test(retryBtnMatch[0]), false, "NativeInitRecoveryView 的「重试本机连接」按钮不应附加冗余 title");

  const { program: runtimeProgram } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"));
  let orderedBeforeStop = false;
  walkAst(runtimeProgram, node => {
    if (orderedBeforeStop || node.type !== "Property") return;
    if (node.key?.name !== "onNativeRenewing" && node.key?.value !== "onNativeRenewing") return;
    const fnBody = node.method ? node.value : unwrapTsExpr(node.value);
    const rememberCalls = findCalls(fnBody, "rememberPageInputs");
    const stopCalls = findCalls(fnBody, p => Boolean(p && p.endsWith(".events.stop")));
    if (rememberCalls.length > 0 && stopCalls.length > 0) {
      orderedBeforeStop = rememberCalls[0].start < stopCalls[0].start;
    }
  });
  assert.equal(orderedBeforeStop, true, "onNativeRenewing 必须在断流（events.stop()）前先调用 rememberPageInputs() 冲刷未落盘输入草稿");
});

// 对应旧实现：assets/harness/features/session/login.js:664-758
test("[LP-0674] useWorkspaceRuntime showConnectionRecovery 切入连接恢复视图，断线退出确认文案对齐 6072e9be6", async () => {
  const { program: runtimeProgram } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"));
  const { program: loginProgram } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/LoginScreen.tsx"));

  const propCallsRecovery = propName => {
    let found = false;
    walkAst(runtimeProgram, node => {
      if (found || node.type !== "Property") return;
      if (node.key?.name !== propName && node.key?.value !== propName) return;
      const fn = node.method ? node.value : unwrapTsExpr(node.value);
      if (fn && findCalls(fn, p => Boolean(p && p.endsWith(".auth.showConnectionRecovery"))).length > 0) {
        found = true;
      }
    });
    return found;
  };
  assert.equal(
    propCallsRecovery("showConnectionRecovery"),
    true,
    "useWorkspaceRuntime 必须将 showConnectionRecovery 钩子接入 auth.showConnectionRecovery 而非仅弹 Toast",
  );
  assert.equal(
    propCallsRecovery("handleInitialConnectionError"),
    true,
    "useWorkspaceRuntime 必须将 handleInitialConnectionError 非 401 分支接入 auth.showConnectionRecovery",
  );

  const hasLogoutCopy = hasAstNode(
    loginProgram,
    node => getStaticStringValue(node) === "将清理当前设备的本地草稿并返回连接页面；再次进入需要重新输入访问密钥。",
  );
  assert.equal(hasLogoutCopy, true, "LoginScreen 连接恢复页断网退出确认文案必须与 6072e9be6 login.js:717 一致");
});

test("冷启动描述防闪跳帧策略、中性文案与遮罩退出门控（避免欢迎页闪现）", async () => {
  const server = await getRootWiringSsrServer();
  const loginMod = await server.ssrLoadModule("/src/workspace/LoginScreen.tsx");
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");

  assert.equal(loginMod.resolveInitialLoadingStatus({ status: "unsupported", message: "", retryable: false }, false), "正在加载工作区…");
  assert.equal(loginMod.resolveInitialLoadingStatus({ status: "deferred", message: "", retryable: false }, false), "正在加载工作区…");
  assert.equal(loginMod.resolveInitialLoadingStatus({ status: "ready", message: "网页资源由 Windows 客户端缓存", retryable: false }, false), "正在加载工作区…");
  assert.equal(
    loginMod.resolveInitialLoadingStatus({ status: "ready", message: "网页资源由 Windows 客户端缓存", retryable: false }, false, {
      slow: true,
      isDesktopClient: true,
    }),
    "正在加载工作区…",
    "桌面客户端 ready 态慢启动不得提示关闭网站标签页",
  );
  assert.equal(
    loginMod.resolveInitialLoadingStatus({ status: "ready", message: "", retryable: false }, false, { slow: true, isDesktopClient: false }),
    "页面资源已准备好。若仍停留在此处，请关闭此网站所有页面后重新打开。",
    "非桌面 SW 浏览器停留超过 4s 时恢复提示关闭所有页面重开",
  );
  assert.equal(loginMod.resolveInitialLoadingStatus({ status: "deferred", message: "", retryable: false }, true), "网络暂不可用，请联网后检查网页更新。");

  assert.deepEqual(
    loginMod.computeBootCaptionDecision({ currentDisplayed: "", targetText: "正在加载工作区…", shownAtMs: null, nowMs: 40, originMs: 0, immediate: false }),
    { displayed: "", delayMs: 110 },
    "150ms 内不展示描述文字，防止快启闪烁",
  );
  assert.deepEqual(
    loginMod.computeBootCaptionDecision({ currentDisplayed: "", targetText: "正在加载工作区…", shownAtMs: null, nowMs: 160, originMs: 0, immediate: false }),
    { displayed: "正在加载工作区…", delayMs: null },
  );
  assert.deepEqual(
    loginMod.computeBootCaptionDecision({
      currentDisplayed: "正在加载工作区…",
      targetText: "正在打开上次会话…",
      shownAtMs: 160,
      nowMs: 250,
      originMs: 0,
      immediate: false,
    }),
    { displayed: "正在加载工作区…", delayMs: 90 },
    "已显示文案不满 180ms 时延迟切到最新步骤，跳过短中间步骤",
  );
  assert.deepEqual(
    loginMod.computeBootCaptionDecision({
      currentDisplayed: "正在加载工作区…",
      targetText: "无法连接服务",
      shownAtMs: 160,
      nowMs: 180,
      originMs: 0,
      immediate: true,
    }),
    { displayed: "无法连接服务", delayMs: null },
    "错误/离线文案立即显示",
  );

  const baseOverlay = {
    creating: true,
    selectedThreadId: null,
    transcriptLength: 0,
    threadSliceId: null,
    threadSliceSyncState: null,
    threadSliceTranscriptChecking: false,
    loadingThreadId: null,
    threadLoadErrorThreadId: null,
    missingThreadId: null,
    historyError: null,
    isOffline: false,
  };
  assert.equal(rootMod.shouldSettleColdStartOverlay({ ...baseOverlay, bootRestoreState: { status: "checking-last", threadId: null, loading: true } }), false);
  assert.equal(
    rootMod.shouldSettleColdStartOverlay({
      ...baseOverlay,
      bootRestoreState: { status: "no-last-session", threadId: null, loading: false },
      instancesSettled: false,
    }),
    false,
    "在线无上次会话且实例目录首次探测未结束时须保持遮罩，避免欢迎标题与创建位置跳变",
  );
  assert.equal(
    rootMod.shouldSettleColdStartOverlay({
      ...baseOverlay,
      bootRestoreState: { status: "no-last-session", threadId: null, loading: false },
      instancesSettled: true,
    }),
    true,
  );
  assert.equal(
    rootMod.shouldSettleColdStartOverlay({
      ...baseOverlay,
      bootRestoreState: { status: "no-last-session", threadId: null, loading: false },
      instancesSettled: false,
      isOffline: true,
    }),
    true,
    "离线状态不得因等待实例目录探测而卡住遮罩",
  );
  assert.equal(rootMod.shouldSettleColdStartOverlay({ ...baseOverlay, bootRestoreState: { status: "no-last-session", threadId: null, loading: false } }), true);
  const rootSrcForBoot = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrcForBoot, /bootRestoreState\.status === "opening-thread"\s*\?\s*"正在加载最新消息…"\s*:\s*"正在加载工作区…"/);
  assert.match(rootSrcForBoot, /bootOverlayLeaving \? frozenBootCaptionRef\.current : rawBootOverlayCaption/);
  // 长期回归：已登录冷启动遮罩保留不透明 var(--bg) + isolate 阻隔底层欢迎页，同时镜像顶层 #remote-background 延续背景透明度
  const [React, { renderToStaticMarkup }] = await Promise.all([import("react"), import("react-dom/server")]);
  const prevDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const mockBgImage = {
    hidden: false,
    style: { opacity: "0.3", objectFit: "cover" },
    getAttribute: name => (name === "src" ? "/backgrounds/misty-peaks.svg" : null),
  };
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { getElementById: id => (id === "remote-background" ? mockBgImage : null) },
  });
  try {
    const withBgHtml = renderToStaticMarkup(
      React.createElement(loginMod.ColdStartBootOverlay, {
        caption: "正在加载最新消息…",
        leaving: false,
        slow: false,
        onSkip: () => {},
      }),
    );
    assert.match(withBgHtml, /data-slot="elves-boot-overlay"[^>]*class="[^"]*\bisolate\b[^"]*\bbg-\[var\(--bg\)\]/);
    assert.match(withBgHtml, /data-remote-background-mirror="true"/);
    assert.match(withBgHtml, /data-slot="boot-overlay-background"/);
    assert.match(withBgHtml, /src="\/backgrounds\/misty-peaks\.svg"/);
    assert.match(withBgHtml, /style="opacity:0\.3;object-fit:cover"/);

    mockBgImage.hidden = true;
    const withoutBgHtml = renderToStaticMarkup(
      React.createElement(loginMod.ColdStartBootOverlay, {
        caption: "正在加载工作区…",
        leaving: false,
        slow: false,
        onSkip: () => {},
      }),
    );
    assert.doesNotMatch(withoutBgHtml, /data-remote-background-mirror="true"/, "未启用背景图时冷启动遮罩不得渲染镜像背景图片");
  } finally {
    if (prevDocDesc) Object.defineProperty(globalThis, "document", prevDocDesc);
    else delete globalThis.document;
  }
  const motionSheet = loadUiStylesheet("app-workspace");
  const disabledNewChatRule = motionSheet.allRules.find(rule =>
    rule.selectorText?.includes('[data-sidebar-new-session="true"][data-entering="true"]:disabled'),
  );
  assert.ok(disabledNewChatRule, "motion-shell.css 须为禁用态新会话按钮淡入动画定义专属终态透明度");
  assert.equal((disabledNewChatRule.declarations ?? []).find(decl => decl.prop === "--new-chat-target-opacity")?.value, "0.45");
  const newChatKeyframes = motionSheet.getKeyframes("sidebar-new-chat-in");
  const kfEntry = Array.isArray(newChatKeyframes) ? newChatKeyframes[0] : newChatKeyframes;
  assert.ok(kfEntry, "motion-shell.css 须定义 sidebar-new-chat-in keyframes");
  assert.equal(
    kfEntry.steps.find(step => step.keys?.includes("to"))?.declarations?.find(decl => decl.prop === "opacity")?.value,
    "var(--new-chat-target-opacity, 1)",
  );
  assert.equal(
    rootMod.shouldSettleColdStartOverlay({
      ...baseOverlay,
      bootRestoreState: { status: "opening-thread", threadId: "t1", loading: true },
      creating: false,
      selectedThreadId: "t1",
      transcriptLength: 3,
    }),
    false,
    "selectAndLoadThread 尚未结束（loading: true）时不得提前淡出遮罩",
  );
  assert.equal(
    rootMod.shouldSettleColdStartOverlay({
      ...baseOverlay,
      bootRestoreState: { status: "opening-thread", threadId: "t1", loading: false },
      selectedThreadId: "t1",
      transcriptLength: 3,
    }),
    false,
    "creating 尚未切回 false 时不得提前淡出以免闪现欢迎页",
  );
  assert.equal(
    rootMod.shouldSettleColdStartOverlay({
      ...baseOverlay,
      bootRestoreState: { status: "opening-thread", threadId: "t1", loading: false },
      creating: false,
      selectedThreadId: "t1",
      transcriptLength: 3,
    }),
    true,
  );
  assert.equal(
    rootMod.shouldSettleColdStartOverlay({
      ...baseOverlay,
      bootRestoreState: { status: "opening-thread", threadId: "t1", loading: false },
      creating: false,
      selectedThreadId: "t1",
      transcriptLength: 0,
    }),
    true,
    "加载完成但为空会话（0 条消息）时同样正常淡出",
  );
  assert.equal(
    rootMod.shouldSettleColdStartOverlay({
      ...baseOverlay,
      bootRestoreState: { status: "opening-thread", threadId: "t1", loading: true },
      threadLoadErrorThreadId: "t1",
    }),
    true,
  );
  assert.equal(
    rootMod.shouldSettleColdStartOverlay({
      ...baseOverlay,
      bootRestoreState: { status: "opening-thread", threadId: "t1", loading: false },
      creating: true,
      selectedThreadId: null,
      transcriptLength: 0,
    }),
    true,
    "恢复 Promise 结束后当前选中已不再是目标会话（如 404 退回欢迎页或显式切新建）必须淡出防止遮罩卡死",
  );
  assert.equal(
    rootMod.shouldSettleColdStartOverlay({
      ...baseOverlay,
      bootRestoreState: { status: "opening-thread", threadId: "t1", loading: true },
      isOffline: true,
    }),
    true,
  );
});

// 对应旧实现：assets/harness/features/quotes/render.js:236-284
test("[LP-0653] WorkspaceRootApp 透传 onOpenChangeLink 与 onQuoteNotice，支持变更定位及变更消失降级打开文件", async () => {
  const rootSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /onOpenChangeLink\s*:/, "WorkspaceRootApp 必须向 ConversationPane 透传 onOpenChangeLink");
  assert.match(rootSrc, /onQuoteNotice\s*:/, "WorkspaceRootApp 必须向 ConversationPane 透传 onQuoteNotice");

  const server = await getRootWiringSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const quoteMod = await server.ssrLoadModule("/src/workspace/conversation/StaticUserQuotesBar.tsx");
  assert.equal(typeof rootMod.openWorkspaceQuoteChangeLink, "function", "WorkspaceRootApp 必须导出 openWorkspaceQuoteChangeLink");

  const changeCalls = [];
  const fileCalls = [];
  const notices = [];
  const fakeReader = {
    openChange: async (identity, change, opts) => {
      changeCalls.push({ identity, change, opts });
      return change.path === "src/alive.ts";
    },
  };

  // 1) 无目标时返回 false
  const noTarget = await rootMod.openWorkspaceQuoteChangeLink({
    hasReaderTarget: false,
    activeScopeKey: null,
    reader: fakeReader,
    readerIdentity: { threadId: "t-1" },
    isMobile: false,
    path: "src/alive.ts",
  });
  assert.equal(noTarget, false);

  // 2) 变更仍存在：成功打开并透传 section/repository/line/projectId
  const aliveOk = await quoteMod.locateQuoteTarget(
    { kind: "diff", sourcePath: "src/alive.ts", section: "staged", repository: "repo-a", lineStart: 42, sourceProjectId: "proj-1" },
    {
      openChange: (p, opts) =>
        rootMod.openWorkspaceQuoteChangeLink({
          hasReaderTarget: true,
          activeScopeKey: "thread:t-1",
          reader: fakeReader,
          readerIdentity: { threadId: "t-1", projectId: "proj-1" },
          isMobile: false,
          path: p,
          options: opts,
        }),
      openFile: async (p, line) => fileCalls.push({ p, line }),
      onNotice: (m, e) => notices.push({ m, e }),
    },
  );
  assert.equal(aliveOk, true);
  assert.equal(changeCalls.length, 1);
  assert.equal(changeCalls[0].change.section, "staged");
  assert.equal(changeCalls[0].change.repository, "repo-a");
  assert.equal(changeCalls[0].opts.line, 42);
  assert.equal(fileCalls.length, 0);

  // 3) 变更已提交或撤销（openChange 返回 false）：自动降级打开当前文件并给出精确提示
  const fallbackOk = await quoteMod.locateQuoteTarget(
    { kind: "diff", sourcePath: "src/gone.ts", section: "unstaged", lineStart: 10 },
    {
      openChange: (p, opts) =>
        rootMod.openWorkspaceQuoteChangeLink({
          hasReaderTarget: true,
          activeScopeKey: "thread:t-1",
          reader: fakeReader,
          readerIdentity: { threadId: "t-1" },
          isMobile: true,
          path: p,
          options: opts,
        }),
      openFile: async (p, line) => fileCalls.push({ p, line }),
      onNotice: (m, e) => notices.push({ m, e }),
    },
  );
  assert.equal(fallbackOk, true);
  assert.equal(changeCalls[1].opts.singleInstance, true, "移动端打开变更详情须传 singleInstance: true");
  assert.deepEqual(fileCalls, [{ p: "src/gone.ts", line: 10 }]);
  assert.equal(notices.at(-1)?.m, "该变更已提交或撤销，已打开当前文件");
});

// 对应旧用例：scripts/user-message-nav.test.mjs:811（补齐 WorkspaceRootApp 远端 turnIndex 透传）
test("[LP-0306] WorkspaceRootApp 透传远端 turnIndex 轻目录与跳转回调给 ConversationPane / UserMessageNavRail", async () => {
  const rootSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /navRemoteEntries\s*[,:]/, "WorkspaceRootApp 必须向 ConversationPane 透传 navRemoteEntries");
  assert.match(rootSrc, /onJumpToRemoteTurn\s*:/, "WorkspaceRootApp 必须向 ConversationPane 透传 onJumpToRemoteTurn");
  assert.match(rootSrc, /readTurnIndex\(/, "WorkspaceRootApp 必须调用 conversation.readTurnIndex 拉取远端轻目录");
  assert.match(rootSrc, /jumpToTurn\(/, "WorkspaceRootApp 必须调用 conversation.jumpToTurn 跳转远端轮次");

  const server = await getRootWiringSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  assert.equal(typeof rootMod.mapTurnIndexResponseToNavEntries, "function", "WorkspaceRootApp 必须导出 mapTurnIndexResponseToNavEntries");
  assert.equal(typeof rootMod.mapTurnJumpOutcomeToNavResult, "function", "WorkspaceRootApp 必须导出 mapTurnJumpOutcomeToNavResult");

  // 乱序 65 条远端 turnIndex 必须按 turnSeq 升序稳定映射为 NavRemoteEntry[]
  const rawTurns = Array.from({ length: 65 }, (_, idx) => ({
    turnId: `turn-${65 - idx}`,
    turnSeq: 65 - idx,
    userPreview: `远端消息 #${65 - idx}`,
  }));
  const mapped = rootMod.mapTurnIndexResponseToNavEntries({ threadId: "t-nav", turns: rawTurns });
  assert.equal(mapped.length, 65);
  assert.equal(mapped[0].turnId, "turn-1");
  assert.equal(mapped[0].ordinal, 1);
  assert.equal(mapped[0].turnSeq, 1);
  assert.equal(mapped[64].turnId, "turn-65");
  assert.equal(mapped[64].ordinal, 65);
  assert.equal(mapped[64].loaded, false);

  const okRes = rootMod.mapTurnJumpOutcomeToNavResult({ ok: true, anchorTurnId: "turn-50", turnId: "turn-50" });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.turnId, "turn-50");

  const syncRes = rootMod.mapTurnJumpOutcomeToNavResult({
    ok: false,
    reason: "session_store_syncing",
    errorCode: "session_store_syncing",
    message: "会话正在同步中",
  });
  assert.equal(syncRes.ok, false);
  assert.equal(syncRes.reason, "session_store_syncing");
  assert.equal(syncRes.errorCode, "session_store_syncing");
});

// 对应旧实现：assets/harness/session-menu.js:869（底部授权不可用与离线提示已按用户要求移除）
test("[LP-0769] WorkspaceRootApp 向 SideSessionMenu 透传 sideThreadView 且不再透传 canRead", async () => {
  const rootSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.doesNotMatch(
    rootSrc,
    /sideSessionMenu=\{\{[\s\S]*?canRead\s*[,:]/,
    "已移除底部授权不可用提示，WorkspaceRootApp 不得再向 sideSessionMenu 透传 canRead",
  );
  assert.match(rootSrc, /sideSessionMenu=\{\{[\s\S]*?sideThreadView\s*[,:]/, "WorkspaceRootApp 必须向 sideSessionMenu 透传 sideThreadView");

  const server = await getRootWiringSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  assert.equal(typeof rootMod.resolveSideSessionMenuAccess, "function", "WorkspaceRootApp 必须导出 resolveSideSessionMenuAccess");

  assert.deepEqual(
    rootMod.resolveSideSessionMenuAccess({
      creating: false,
      selectedThreadId: "t-main",
      relatedHeader: null,
      threadViewKind: null,
      relatedViewKind: null,
    }),
    { sideThreadView: false },
  );
  assert.deepEqual(
    rootMod.resolveSideSessionMenuAccess({
      creating: true,
      selectedThreadId: "t-side",
      relatedHeader: { kind: "side" },
      threadViewKind: "side",
      relatedViewKind: "side",
    }),
    { sideThreadView: false },
    "新建会话态下 sideThreadView 必须为 false",
  );
  assert.deepEqual(
    rootMod.resolveSideSessionMenuAccess({
      creating: false,
      selectedThreadId: "t-side",
      relatedHeader: { kind: "side" },
      threadViewKind: "side",
      relatedViewKind: "side",
    }),
    { sideThreadView: true },
    "侧边整页视图下 sideThreadView 必须为 true（驱动禁用「N 完成」按钮）",
  );
});

// LP-0743 尾项：旧位置 assets/harness/features/sidebar/thread-deletion.js:194-216
test("[LP-0743] WorkspaceRootApp 删除弹窗前预检 nativePermanentDeletion，旧服务拒绝 Claude/Antigravity 永久删除且不弹确认框", async () => {
  const server = await getRootWiringSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const { createSidebarStore } = await server.ssrLoadModule("/src/stores/sidebarStore.ts");

  const sbStore = createSidebarStore();
  let opened = 0;
  const notices = [];
  for (const thread of [
    { id: "claude:inst-1:t-1", title: "Claude 会话" },
    { id: "antigravity:local:t-2", title: "AGY 会话" },
  ]) {
    const ok = rootMod.beginGuardedThreadDeletionConfirm({
      authenticated: true,
      readOnly: false,
      anyBackendConnected: true,
      nativePermanentDeletionSupported: false,
      hasDeletionConflict: () => false,
      sidebarStore: sbStore,
      deviceId: "dev-del-743",
      thread,
      openConfirm: () => {
        opened += 1;
      },
      onNotice: (msg, isError) => notices.push({ msg, isError }),
    });
    assert.equal(ok, false, `旧服务不支持 nativePermanentDeletion 时删除 ${thread.id} 必须弹窗前直接拦截`);
    assert.equal(sbStore.getState().getThreadDeletion(thread.id, "dev-del-743"), null, "拦截后不得残留 confirming 锁");
  }
  assert.equal(opened, 0, "不支持永久删除时绝不能弹出二次确认框");
  assert.deepEqual(notices, [
    { msg: "当前服务尚不支持该实例的永久删除，请更新 Elves 后重试。", isError: true },
    { msg: "当前服务尚不支持该实例的永久删除，请更新 Elves 后重试。", isError: true },
  ]);

  // Codex 会话不受 nativePermanentDeletion=false 拦截；新服务支持时 Claude/AGY 正常进入 confirming 弹窗
  assert.equal(
    rootMod.beginGuardedThreadDeletionConfirm({
      authenticated: true,
      readOnly: false,
      anyBackendConnected: true,
      nativePermanentDeletionSupported: false,
      hasDeletionConflict: () => false,
      sidebarStore: sbStore,
      deviceId: "dev-del-743",
      thread: { id: "codex-thread-1", title: "Codex 会话" },
      openConfirm: () => {
        opened += 1;
      },
      onNotice: (msg, isError) => notices.push({ msg, isError }),
    }),
    true,
  );
  assert.equal(
    rootMod.beginGuardedThreadDeletionConfirm({
      authenticated: true,
      readOnly: false,
      anyBackendConnected: true,
      nativePermanentDeletionSupported: true,
      hasDeletionConflict: () => false,
      sidebarStore: sbStore,
      deviceId: "dev-del-743",
      thread: { id: "claude:inst-1:t-ok", title: "Claude 新服务会话" },
      openConfirm: () => {
        opened += 1;
      },
      onNotice: (msg, isError) => notices.push({ msg, isError }),
    }),
    true,
  );
  assert.equal(opened, 2);

  const rootSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(
    rootSrc,
    /nativePermanentDeletionSupported\s*:\s*authState\.capabilities\.nativePermanentDeletion\s*===\s*true/,
    "WorkspaceRootApp onDeleteThread 必须透传 nativePermanentDeletionSupported",
  );
  assert.match(rootSrc, /将永久删除「\$\{[^}]+\}」及其原生会话历史与草稿，不可恢复；项目文件不受影响。/);
});

// LP-0030：旧用例搬自 ref/scripts/conversation-pane-dom.test.mjs:713-730 & :1445-1493
test("[LP-0030] 右侧阅读器 Esc 不穿透中断主会话且仅收起侧边弹层；switchSessionView 切会话 loadDraft 异步竞态受世代守卫保护", async () => {
  const server = await getRootWiringSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const globalInputMod = await server.ssrLoadModule("/src/protocol/global-input.ts");

  // 1) C2-0004：焦点在右侧 .workspace-reader 非对话标签按 Esc 不触发主会话 computer-use stop；侧边弹层展开时仅关弹层且 stop=0
  let mainStops = 0;
  let sidePopupOpen = false;
  const hooks = rootMod.createWorkspaceGlobalInputHooks({
    creating: false,
    selectedThreadId: "main-thread-1",
    readOnly: false,
    connected: true,
    createSidePending: false,
    onCreateSideThread: () => {},
    turns: [{ id: "turn-cu", status: "inProgress", items: [{ id: "cu-1", type: "mcpToolCall", server: "computer_use", status: "inProgress" }] }],
    stopComputerUse: () => {
      mainStops += 1;
    },
    closeTopReactOverlay: () => {
      if (!sidePopupOpen) return false;
      sidePopupOpen = false;
      return true;
    },
  });
  const makeEscEvent = target => ({
    key: "Escape",
    isComposing: false,
    target,
    defaultPrevented: false,
    composedPath: () => [target],
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  });
  const readerTabBtn = {
    matches: sel => sel.includes(".workspace-reader"),
    closest: sel => (sel.includes(".workspace-reader") ? {} : null),
  };
  assert.equal(globalInputMod.arbitrateBubbleEscape(makeEscEvent(readerTabBtn), hooks), true);
  assert.equal(mainStops, 0, "右侧标签栏按 Esc 绝不能触发主会话 computer-use stop");

  sidePopupOpen = true;
  assert.equal(globalInputMod.arbitrateBubbleEscape(makeEscEvent(readerTabBtn), hooks), true);
  assert.equal(sidePopupOpen, false, "Esc 必须收起侧边打开的 + 弹层");
  assert.equal(mainStops, 0, "收起侧边 + 弹层时绝不能误触主会话 computer-use stop");

  // 2) C2-0011：快速连切 thread-slow-1 -> thread-parent-1，慢会话 loadDraft 迟到绝不覆盖新会话草稿或二次调用 selectAndLoadThread
  assert.equal(typeof rootMod.runGuardedSessionSwitch, "function", "WorkspaceRootApp 必须导出 runGuardedSessionSwitch 世代守卫编排函数");
  let currentEpoch = 0;
  let currentDraft = null;
  const loadThreadCalls = [];
  const focusCalls = [];
  const loadErrors = [];
  let resolveSlowDraft;
  const slowSwitch = rootMod.runGuardedSessionSwitch({
    getEpoch: () => currentEpoch,
    switchEpoch: (currentEpoch = 1),
    loadDraft: () =>
      new Promise(resolve => {
        resolveSlowDraft = resolve;
      }),
    applyDraft: d => {
      currentDraft = d;
    },
    afterDraftFocus: () => {
      focusCalls.push("thread-slow-1");
    },
    selectAndLoadThread: async () => {
      loadThreadCalls.push("thread-slow-1");
    },
    onLoadError: err => {
      loadErrors.push({ threadId: "thread-slow-1", err });
    },
  });

  // 慢会话 A 的 loadDraft 尚未返回，用户立刻切到会话 B
  await rootMod.runGuardedSessionSwitch({
    getEpoch: () => currentEpoch,
    switchEpoch: (currentEpoch = 2),
    loadDraft: async () => ({ text: "父主会话 B 草稿" }),
    applyDraft: d => {
      currentDraft = d;
    },
    afterDraftFocus: () => {
      focusCalls.push("thread-parent-1");
    },
    selectAndLoadThread: async () => {
      loadThreadCalls.push("thread-parent-1");
    },
    onLoadError: err => {
      loadErrors.push({ threadId: "thread-parent-1", err });
    },
  });

  // 此时慢会话 A 的 loadDraft 迟到返回
  resolveSlowDraft({ text: "慢会话 A 迟到草稿" });
  await slowSwitch;

  assert.deepEqual(currentDraft, { text: "父主会话 B 草稿" }, "慢会话迟到草稿必须被世代守卫丢弃，绝不得覆盖当前会话草稿");
  assert.deepEqual(focusCalls, ["thread-parent-1"], "慢会话迟到绝不得再次触发焦点抢占");
  assert.deepEqual(loadThreadCalls, ["thread-parent-1"], "慢会话迟到绝不得二次触发 selectAndLoadThread(A)");
  assert.deepEqual(loadErrors, []);

  const rootSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /globalInputHooks=\{globalInputHooks\}/, "WorkspaceRootApp 必须向 WorkspaceApp 透传 globalInputHooks");
  assert.match(rootSrc, /runGuardedSessionSwitch\(/, "switchSessionView 必须经 runGuardedSessionSwitch 执行带世代守卫的切会话流程");
});

// LP-0252：旧用例搬自 ref/scripts/harness-ui-state/05-goal-queue-compaction.case.mjs:1243-1259 & :3425-3450
test("[LP-0252] 目标控制 503(notSubmitted)/409 解除回执锁并通知原文、502/409(outcomeUnknown) 保留原待决锁；AGY 停止保留各自回执且不误报已停止", async () => {
  const server = await getRootWiringSsrServer();
  const goalStatusMod = await server.ssrLoadModule("/src/protocol/goal/status.ts");
  const goalStateMod = await server.ssrLoadModule("/src/protocol/goal/state.ts");
  const composerMod = await server.ssrLoadModule("/src/workspace/runtime/composerController.ts");
  const { createReceiptStore } = await server.ssrLoadModule("/src/stores/receiptStore.ts");

  // 1) C2-0452：4 组失败矩阵（503 notSubmitted / 409 解除锁并通知原文；502 / 409 outcomeUnknown 保留锁且不弹窗通知）
  const goalStore = new Map();
  const mockSessionStorage = {
    getItem: key => (goalStore.has(key) ? goalStore.get(key) : null),
    setItem: (key, val) => goalStore.set(key, String(val)),
    removeItem: key => goalStore.delete(key),
  };
  const goal = { objective: "完成对齐", status: "active", createdAt: 1700000000000 };
  await withPatchedGlobals({ sessionStorage: mockSessionStorage }, async () => {
    let caseIdx = 0;
    for (const [failure, locked] of [
      [{ code: 503, notSubmitted: true }, false],
      [{ code: 409 }, false],
      [{ code: 502 }, true],
      [{ code: 409, outcomeUnknown: true }, true],
    ]) {
      caseIdx += 1;
      const tid = `goal-case-${caseIdx}`;
      goalStateMod.setGoalEditPendingFor(tid, null);
      goalStateMod.setGoalEditDraftFor(tid, null);
      const notices = [];
      const calls = [];
      await goalStatusMod.changeGoalState("pause", tid, goal, {
        getDeviceId: () => "dev-goal-252",
        getThread: id => (id === tid ? { id: tid, goal } : null),
        isOnline: () => true,
        isReadOnly: () => false,
        requestApi: async (p, body) => {
          calls.push({ p, body });
          throw Object.assign(new Error("原始失败原因"), failure);
        },
        onNotice: msg => notices.push(msg),
        onChanged: () => {},
      });
      assert.equal(Boolean(goalStateMod.goalEditPendingFor(tid)), locked, JSON.stringify(failure));
      assert.deepEqual(notices, locked ? [] : ["原始失败原因"], "未知保留原恢复区，明确失败只通知原文");
      assert.equal(calls.length, 1);
      goalStateMod.setGoalEditPendingFor(tid, null);
    }
  });

  // 2) C2-0497：AGY 停止按 stopRequested / stopped / 抛错输出准确回执，绝不误报「已停止」且不提前改写活跃态
  for (const [response, expected] of [
    [{ ok: true, stopRequested: true }, "已请求停止"],
    [{ ok: true, stopped: true }, "本轮已结束"],
    [new Error("Antigravity 停止请求发送失败"), "Antigravity 停止请求发送失败"],
  ]) {
    const receiptStore = createReceiptStore();
    receiptStore.getState().setActivity("main", { busy: true });
    const notices = [];
    const controller = composerMod.createComposerController({
      transport: {
        requestJson: async () => {
          if (response instanceof Error) throw response;
          return response;
        },
        randomId: () => "req-stop-252",
        getAuthScope: () => "scope-1",
        getAuthEpoch: () => receiptStore.getState().authEpoch,
        isReadOnly: () => false,
      },
      receiptStore,
      onNotice: (msg, isError) => notices.push([msg, Boolean(isError)]),
    });
    await controller.stopGeneration("main", "agy-owned-thread", {
      backend: "antigravity",
      reloadThread: async () => {},
      onNotice: (msg, isError) => notices.push([msg, Boolean(isError)]),
    });
    assert.equal(notices[0][0], expected);
    assert.equal(
      notices.some(([text]) => text === "已停止"),
      false,
    );
    assert.equal(receiptStore.getState().owners.main?.activities.stopping, false);
    assert.equal(receiptStore.getState().owners.main?.activities.busy, true, "发送停止请求本身不能提前改写原生执行状态");
    if (response instanceof Error) assert.equal(notices[0][1], true);
  }

  const rootSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /onPauseGoal\s*:[\s\S]{0,360}changeGoalState\("pause"/);
  assert.match(rootSrc, /onResumeGoal\s*:[\s\S]{0,360}changeGoalState\("resume"/);
  assert.match(rootSrc, /onCancelGoal\s*:[\s\S]{0,360}changeGoalState\("delete"/);
});

// LP-0062 & LP-0067 尾项核对：WorkspaceRootApp 与 SideSessionView 透传 activeReceipt、confirmedMessages 与已受理队列同步
test("[LP-0062 / LP-0067] WorkspaceRootApp 向 projectQueuedMessages 透传 activeReceipt，并向 projectTurnsToTranscript 统一透传 confirmedMessages 与 cwd", () => {
  const { program: rootProgram } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"));
  const { program: sideProgram } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionView.tsx"));
  const { program: cacheProgram } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/transcriptProjectionCache.ts"));

  const rootQueueCalls = findCalls(rootProgram, "projectQueuedMessages");
  assert.equal(
    rootQueueCalls.some(call => {
      const opts = call.arguments?.[1];
      const activeProp = getObjProp(opts, "activeReceipt");
      return Boolean(activeProp && hasAstNode(activeProp.value, n => (getMemberPath(n) || "").endsWith(".pending")));
    }),
    true,
    "WorkspaceRootApp 必须向 projectQueuedMessages 透传 activeReceipt",
  );
  assert.equal(
    rootQueueCalls.some(call => {
      const opts = call.arguments?.[1];
      const confirmedProp = getObjProp(opts, "confirmedMessages");
      return Boolean(confirmedProp && (getMemberPath(confirmedProp.value) || "").endsWith(".confirmedMessages"));
    }),
    true,
    "WorkspaceRootApp 必须向 projectQueuedMessages 透传 confirmedMessages 以隐藏已受理排队行",
  );
  assert.ok(
    findCalls(rootProgram, "useSyncAcceptedQueueMessages").length > 0,
    "WorkspaceRootApp 必须调用 useSyncAcceptedQueueMessages 同步 live 队列中的已受理行",
  );

  const sideQueueCalls = findCalls(sideProgram, "projectQueuedMessages");
  assert.equal(
    sideQueueCalls.some(call => {
      const opts = call.arguments?.[1];
      const confirmedProp = getObjProp(opts, "confirmedMessages");
      return Boolean(confirmedProp && (getMemberPath(confirmedProp.value) || "").endsWith(".confirmedMessages"));
    }),
    true,
    "SideSessionView 必须向 projectQueuedMessages 透传 confirmedMessages 以隐藏侧边已受理排队行",
  );
  assert.ok(
    findCalls(sideProgram, "useSyncAcceptedQueueMessages").length > 0,
    "SideSessionView 必须调用 useSyncAcceptedQueueMessages 同步侧边 live 队列中的已受理行",
  );

  assert.equal(
    findCalls(rootProgram, p => Boolean(p && p.endsWith(".project"))).some(call => {
      const projOpts = getObjProp(call.arguments?.[0], "projectOptions")?.value;
      return Boolean(getObjProp(projOpts, "confirmedMessages") && getObjProp(projOpts, "cwd"));
    }),
    true,
    "WorkspaceRootApp 必须经 transcriptProjectionCache 统一透传 confirmedMessages 并保留 cwd",
  );
  assert.ok(findCalls(cacheProgram, "projectTurnsToTranscript").length > 0, "transcriptProjectionCache 必须复用 projectTurnsToTranscript");
});

// 长期回归：对齐基线 6072e9be6（lifecycle.js:614,644-652 & thread-display.js:169-259 & shell.js:205），
// 验证重开程序无 #thread 参数时恢复退出前会话、拦截侧边/临时子智能体/已删除/异步切会话竞态，并防止冷启动初渲染覆写 view:last。
test("重开程序恢复退出前会话（restoreWorkspaceLastSession）：主会话恢复、新建页保持、hash/竞态/侧边/临时子智能体保护与抛错清理", async () => {
  const { createServer } = await import("vite");
  const server = await createServer({
    configFile: path.join(REPO_ROOT, "apps/elves-workspace/vite.config.ts"),
    root: path.join(REPO_ROOT, "apps/elves-workspace"),
    server: { middlewareMode: true, ws: false },
    appType: "custom",
    logLevel: "error",
    optimizeDeps: { noDiscovery: true },
  });
  let runtimeMod;
  let coreStateMod;
  let threadCacheMod;
  let relatedStateMod;
  let storesMod;
  try {
    runtimeMod = await server.ssrLoadModule("/src/workspace/runtime/useWorkspaceRuntime.ts");
    coreStateMod = await server.ssrLoadModule("/src/protocol/core/state.ts");
    threadCacheMod = await server.ssrLoadModule("/src/protocol/session/thread-cache.ts");
    relatedStateMod = await server.ssrLoadModule("/src/protocol/session/related-state.ts");
    storesMod = await server.ssrLoadModule("/src/protocol/core/stores.ts");

    const prevSession = coreStateMod.session;
    const prevReadScope = threadCacheMod.readScope;
    const prevRelatedView = relatedStateMod.relatedSessionView;
    const prevRemove = storesMod.readCache.remove;
    const prevGet = storesMod.readCache.get;

    const sess = { device: { id: "dev-restore", createdAtMs: 7 }, capabilities: {} };
    const scope = JSON.stringify(["dev-restore", 7]);
    const fakeLocation = { pathname: "/", search: "", hash: "" };
    const replaced = [];
    const fakeHistory = {
      state: { keep: "ok" },
      replaceState(state, _title, url) {
        this.state = state;
        const hashIdx = String(url).indexOf("#");
        fakeLocation.hash = hashIdx >= 0 ? String(url).slice(hashIdx) : "";
        replaced.push({ state, url });
      },
    };

    await withPatchedGlobals({ location: fakeLocation, history: fakeHistory }, async () => {
      try {
        coreStateMod.setSession(sess);
        threadCacheMod.setReadScope(scope);
        relatedStateMod.setRelatedSessionView(null);
        threadCacheMod.markRestoredReadingPositionThread(null);

        // 1) 空 hash + 合法主会话：回退 IndexedDB 仅读 ("view", "last")（不阻塞于 get("thread", id)）、写入 #thread 与 relatedHistoryKey、回填快读镜像并调用 selectThread
        const selected = [];
        const removed = [];
        const threadGetCalls = [];
        let onRemoveHook = null;
        const makeMemoryStorage = () => {
          const map = new Map();
          return {
            map,
            getItem: key => (map.has(key) ? map.get(key) : null),
            setItem: (key, val) => map.set(key, String(val)),
            removeItem: key => map.delete(key),
          };
        };
        const memStorage1 = makeMemoryStorage();
        storesMod.readCache.remove = async (_s, kind, id) => {
          removed.push([kind, id]);
          onRemoveHook?.(kind, id);
        };
        storesMod.readCache.get = async () => null;
        const hostCache1 = {
          activate: async () => {},
          get: async (_s, kind, id) => {
            if (kind === "view" && id === "last") {
              return {
                threadId: "thread-main-1",
                scrollTop: 420,
                followMessages: false,
                relatedView: { scope, kind: "subagent", threadId: "thread-main-1", parentThreadId: "parent-1", ephemeral: false },
                ephemeral: false,
              };
            }
            if (kind === "thread") {
              threadGetCalls.push(id);
              // 故意挂起永不返回：方案三解耦后 restoreWorkspaceLastSession 不得阻塞在 get("thread", id) 上
              return new Promise(() => {});
            }
            return null;
          },
        };
        const restoredId = await runtimeMod.restoreWorkspaceLastSession({
          scope,
          hostReadCache: hostCache1,
          lastViewStorage: memStorage1,
          isCurrent: () => true,
          selectThread: async (id, opts) => {
            selected.push({ id, opts });
          },
        });
        assert.equal(restoredId, "thread-main-1");
        assert.equal(fakeLocation.hash, "#thread=thread-main-1");
        assert.deepEqual(selected, [{ id: "thread-main-1", opts: { replaceHistory: true } }]);
        assert.deepEqual(threadGetCalls, [], "restoreWorkspaceLastSession 不得串行等待 get('thread', id)，由 selectAndLoadThread 并发预读");
        assert.equal(
          threadCacheMod.readFastLastView(scope, { storage: memStorage1 }).view?.threadId,
          "thread-main-1",
          "首次经 IndexedDB 恢复命中后须回填 localStorage 快读镜像",
        );
        assert.equal(relatedStateMod.relatedSessionView?.parentThreadId, "parent-1", "恢复持久化子智能体主会话时必须同步恢复 relatedSessionView");
        assert.equal(replaced[0]?.state?.[relatedStateMod.relatedHistoryKey]?.parentThreadId, "parent-1", "history.replaceState 必须写入 relatedHistoryKey");
        assert.equal(threadCacheMod.consumeRestoredReadingPositionThread("thread-main-1"), true, "恢复标记须命中一次");
        assert.equal(threadCacheMod.consumeRestoredReadingPositionThread("thread-main-1"), false, "恢复标记消费后须立即清除");

        // 1b) 方案一：命中 localStorage 快读镜像时在同一同步帧（首个 await 前）即触发 hash/诊断/selectThread，完全不等待慢 IndexedDB
        fakeLocation.hash = "";
        selected.length = 0;
        const syncEvents = [];
        let slowIdbTouched = 0;
        const fastDiag = [];
        let controlledNow = 1000;
        await withPatchedGlobals({ performance: { now: () => controlledNow } }, async () => {
          const syncPromise = runtimeMod.restoreWorkspaceLastSession({
            scope,
            lastViewStorage: memStorage1,
            hostReadCache: {
              activate: async () => {
                slowIdbTouched++;
                controlledNow += 300;
                return new Promise(() => {});
              },
              get: async () => {
                slowIdbTouched++;
                controlledNow += 300;
                return new Promise(() => {});
              },
            },
            isCurrent: () => true,
            selectThread: async (id, opts) => {
              syncEvents.push(`select:${id}`);
              selected.push({ id, opts });
            },
            recordDiagnostic: (name, fields) => fastDiag.push({ name, fields }),
          });
          assert.deepEqual(syncEvents, ["select:thread-main-1"], "命中 localStorage 快读镜像必须在首个 await 前同一同步帧触发 selectThread");
          assert.equal(fakeLocation.hash, "#thread=thread-main-1", "同步快读命中时须同帧更新 location.hash");
          assert.equal(fastDiag.at(-1)?.fields?.decision, "applied", "同步快读命中时须同帧产出 session.restore 诊断事件");
          assert.equal(await syncPromise, "thread-main-1");
          assert.equal(slowIdbTouched, 0, "命中快读镜像时不得访问慢 IndexedDB");
          assert.equal(fastDiag.at(-1)?.fields?.durationMs, 0, "受控时钟下同步快读命中无异步挂起，恢复耗时应为 0ms");
        });

        // 1c) 镜像明确记录新建会话 { threadId: null } 时直接同步停在新建页，不回退到可能滞后的 IndexedDB 复活旧会话
        fakeLocation.hash = "";
        selected.length = 0;
        slowIdbTouched = 0;
        threadCacheMod.writeFastLastView(scope, { threadId: null }, { storage: memStorage1 });
        const fastEmptyRes = await runtimeMod.restoreWorkspaceLastSession({
          scope,
          lastViewStorage: memStorage1,
          hostReadCache: {
            activate: async () => {
              slowIdbTouched++;
            },
            get: async () => {
              slowIdbTouched++;
              return { threadId: "stale-idb-thread" };
            },
          },
          isCurrent: () => true,
          selectThread: async (id, opts) => {
            selected.push({ id, opts });
          },
        });
        assert.equal(fastEmptyRes, null);
        assert.equal(selected.length, 0);
        assert.equal(slowIdbTouched, 0, "快读镜像已确认停在新建会话时不得回退 IndexedDB 复活旧会话");

        // 1d) 镜像跨 scope 隔离、7 天 TTL 过期与损坏 JSON 自动清理后安全回退 IndexedDB 并回填
        fakeLocation.hash = "";
        selected.length = 0;
        let fakeClock = 10_000;
        const isoStorage = makeMemoryStorage();
        threadCacheMod.writeFastLastView(JSON.stringify(["other-device", 1]), { threadId: "foreign-thread" }, { storage: isoStorage, now: () => fakeClock });
        const crossScopeRes = await runtimeMod.restoreWorkspaceLastSession({
          scope,
          lastViewStorage: isoStorage,
          now: () => fakeClock,
          hostReadCache: {
            activate: async () => {},
            get: async (_s, kind, id) => (kind === "view" && id === "last" ? { threadId: "own-idb-thread" } : null),
          },
          isCurrent: () => true,
          selectThread: async (id, opts) => selected.push({ id, opts }),
        });
        assert.equal(crossScopeRes, "own-idb-thread", "不同 scope 的快读镜像必须忽略并回退本 scope IndexedDB");
        assert.equal(threadCacheMod.readFastLastView(scope, { storage: isoStorage, now: () => fakeClock }).view?.threadId, "own-idb-thread");

        fakeLocation.hash = "";
        selected.length = 0;
        fakeClock += threadCacheMod.FAST_LAST_VIEW_DEFAULT_MAX_AGE_MS + 1;
        const expiredRes = await runtimeMod.restoreWorkspaceLastSession({
          scope,
          lastViewStorage: isoStorage,
          now: () => fakeClock,
          hostReadCache: {
            activate: async () => {},
            get: async (_s, kind, id) => (kind === "view" && id === "last" ? { threadId: "refreshed-after-expiry" } : null),
          },
          isCurrent: () => true,
          selectThread: async (id, opts) => selected.push({ id, opts }),
        });
        assert.equal(expiredRes, "refreshed-after-expiry", "超过 7 天 TTL 的快读镜像必须失效并回退 IndexedDB");
        assert.equal(threadCacheMod.readFastLastView(scope, { storage: isoStorage, now: () => fakeClock }).view?.threadId, "refreshed-after-expiry");

        fakeLocation.hash = "";
        selected.length = 0;
        isoStorage.setItem(threadCacheMod.FAST_LAST_VIEW_STORAGE_KEY, "{broken-json");
        const corruptMirrorRes = await runtimeMod.restoreWorkspaceLastSession({
          scope,
          lastViewStorage: isoStorage,
          now: () => fakeClock,
          hostReadCache: {
            activate: async () => {},
            get: async (_s, kind, id) => (kind === "view" && id === "last" ? { threadId: "recovered-from-corrupt" } : null),
          },
          isCurrent: () => true,
          selectThread: async (id, opts) => selected.push({ id, opts }),
        });
        assert.equal(corruptMirrorRes, "recovered-from-corrupt", "损坏镜像必须自动清理并安全回退 IndexedDB");
        assert.equal(threadCacheMod.readFastLastView(scope, { storage: isoStorage, now: () => fakeClock }).view?.threadId, "recovered-from-corrupt");

        // 2) ("view", "last") 为 { threadId: null }（退出前停在新建会话）：不恢复
        fakeLocation.hash = "";
        selected.length = 0;
        const nullRes = await runtimeMod.restoreWorkspaceLastSession({
          scope,
          hostReadCache: {
            activate: async () => {},
            get: async () => ({ threadId: null }),
          },
          isCurrent: () => true,
          selectThread: async (id, opts) => {
            selected.push({ id, opts });
          },
        });
        assert.equal(nullRes, null);
        assert.equal(selected.length, 0);
        assert.equal(fakeLocation.hash, "");

        // 3) 实时 hash 已有 #thread=：不被 ("view", "last") 覆盖
        fakeLocation.hash = "#thread=explicit-id";
        const hashRes = await runtimeMod.restoreWorkspaceLastSession({
          scope,
          hostReadCache: hostCache1,
          isCurrent: () => true,
          selectThread: async (id, opts) => {
            selected.push({ id, opts });
          },
        });
        assert.equal(hashRes, null);
        assert.equal(selected.length, 0);
        assert.equal(fakeLocation.hash, "#thread=explicit-id");

        // 4) 异步读盘期间 isCurrent() 变为 false：放弃恢复不改 hash、不调用 selectThread
        fakeLocation.hash = "";
        let stillCurrent = true;
        const raceRes = await runtimeMod.restoreWorkspaceLastSession({
          scope,
          hostReadCache: {
            activate: async () => {},
            get: async (_s, kind, id) => {
              if (kind === "view" && id === "last") {
                stillCurrent = false;
                return { threadId: "thread-race" };
              }
              return { id: "thread-race", title: "竞态会话" };
            },
          },
          isCurrent: () => stillCurrent,
          selectThread: async (id, opts) => {
            selected.push({ id, opts });
          },
        });
        assert.equal(raceRes, null);
        assert.equal(selected.length, 0);
        assert.equal(fakeLocation.hash, "");

        // 5) 侧边会话与临时子智能体：被 persistentThreadDisplayAllowed 拦截并调用清理，不恢复
        relatedStateMod.setRelatedSessionView(null);
        for (const blocked of [
          {
            id: "side-1",
            view: { threadId: "side-1", relatedView: { scope, kind: "side", threadId: "side-1", parentThreadId: "p" } },
            display: { id: "side-1", viewKind: "side" },
          },
          {
            id: "tmp-sub-1",
            view: { threadId: "tmp-sub-1", relatedView: { scope, kind: "subagent", threadId: "tmp-sub-1", parentThreadId: "p" } },
            display: { id: "tmp-sub-1", viewKind: "subagent" },
          },
        ]) {
          removed.length = 0;
          let markRemovedReady = null;
          const removedReady = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`${blocked.id} 持久化展示缓存清理超时`)), 2000);
            markRemovedReady = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          onRemoveHook = () => {
            if (removed.some(([k, id]) => k === "thread" && id === blocked.id) && removed.some(([k, id]) => k === "transcript" && id === blocked.id)) {
              markRemovedReady?.();
            }
          };
          try {
            const blockedRes = await runtimeMod.restoreWorkspaceLastSession({
              scope,
              hostReadCache: {
                activate: async () => {},
                get: async (_s, kind, id) => {
                  if (kind === "view" && id === "last") return blocked.view;
                  if (kind === "thread" && id === blocked.id) return blocked.display;
                  return null;
                },
              },
              isCurrent: () => true,
              selectThread: async (id, opts) => {
                selected.push({ id, opts });
              },
            });
            assert.equal(blockedRes, null, `${blocked.id} 不得被恢复`);
            assert.equal(selected.length, 0);
            await removedReady;
            assert.ok(
              removed.some(([k, id]) => k === "thread" && id === blocked.id) && removed.some(([k, id]) => k === "transcript" && id === blocked.id),
              `${blocked.id} 被拦截后须清理持久化展示缓存`,
            );
          } finally {
            onRemoveHook = null;
          }
        }

        // 6) selectThread 抛错时清理 restoredReadingPositionThreadId，不残留跳过标记
        await assert.rejects(
          () =>
            runtimeMod.restoreWorkspaceLastSession({
              scope,
              hostReadCache: {
                activate: async () => {},
                get: async (_s, kind, id) => (kind === "view" && id === "last" ? { threadId: "thread-err" } : { id: "thread-err" }),
              },
              isCurrent: () => true,
              selectThread: async () => {
                throw new Error("boom");
              },
            }),
          /boom/,
        );
        assert.equal(threadCacheMod.consumeRestoredReadingPositionThread("thread-err"), false, "selectThread 失败时须清回恢复跳过标记");

        // 7) 慢盘读盘（超过旧 250ms 阈值的 320ms）在默认 1500ms 窗口内仍须成功恢复，且可选 thread 元数据读错不得丢弃已命中的 view/last
        // 8) 超过 cacheTimeoutMs 仍未返回时安全回退并上报 timeout 诊断（统一在受控假时钟下执行，消除真实墙钟竞态）
        const createControlledClock = () => {
          let now = 20_000;
          let seq = 0;
          const timers = new Map();
          const flush = async (rounds = 12) => {
            for (let i = 0; i < rounds; i += 1) await Promise.resolve();
          };
          return {
            setTimeout: (fn, delay = 0) => {
              const id = ++seq;
              timers.set(id, { fn, at: now + Math.max(0, Number(delay) || 0) });
              return id;
            },
            clearTimeout: id => {
              timers.delete(id);
            },
            performance: { now: () => now },
            advance: async ms => {
              const target = now + ms;
              while (true) {
                await flush();
                let nextId = null;
                let nextTimer = null;
                for (const [id, item] of timers) {
                  if (item.at <= target && (!nextTimer || item.at < nextTimer.at)) {
                    nextId = id;
                    nextTimer = item;
                  }
                }
                if (!nextTimer) break;
                now = nextTimer.at;
                timers.delete(nextId);
                nextTimer.fn();
              }
              now = target;
              await flush();
            },
          };
        };

        const controlledClock = createControlledClock();
        await withPatchedGlobals(
          {
            setTimeout: controlledClock.setTimeout,
            clearTimeout: controlledClock.clearTimeout,
            performance: controlledClock.performance,
          },
          async () => {
            fakeLocation.hash = "";
            selected.length = 0;
            const restoreDiagnostics = [];
            const slowRestoreP = runtimeMod.restoreWorkspaceLastSession({
              scope,
              hostReadCache: {
                activate: async () => {
                  await new Promise(resolve => controlledClock.setTimeout(resolve, 160));
                },
                get: async (_s, kind, id) => {
                  if (kind === "view" && id === "last") {
                    await new Promise(resolve => controlledClock.setTimeout(resolve, 160));
                    return { threadId: "thread-slow-idb" };
                  }
                  if (kind === "thread" && id === "thread-slow-idb") {
                    throw new Error("corrupt-thread-entry");
                  }
                  return null;
                },
              },
              isCurrent: () => true,
              selectThread: async (id, opts) => {
                selected.push({ id, opts });
              },
              recordDiagnostic: (name, fields) => restoreDiagnostics.push({ name, fields }),
            });
            await controlledClock.advance(160);
            await controlledClock.advance(160);
            const slowRestoredId = await slowRestoreP;
            assert.equal(slowRestoredId, "thread-slow-idb", "320ms 慢盘冷启动不得再因旧 250ms 超时丢回新建页");
            assert.deepEqual(selected, [{ id: "thread-slow-idb", opts: { replaceHistory: true } }]);
            assert.equal(restoreDiagnostics.at(-1)?.name, "session.restore");
            assert.equal(restoreDiagnostics.at(-1)?.fields?.decision, "applied");
            assert.equal(restoreDiagnostics.at(-1)?.fields?.reason, "success");
            assert.equal(restoreDiagnostics.at(-1)?.fields?.threadId, "thread-slow-idb");
            assert.equal(restoreDiagnostics.at(-1)?.fields?.durationMs, 320);

            fakeLocation.hash = "";
            selected.length = 0;
            restoreDiagnostics.length = 0;
            let releaseHungRead = null;
            const hungReadPromise = new Promise(resolve => {
              releaseHungRead = () => resolve({ threadId: "thread-too-slow" });
            });
            try {
              const timedOutP = runtimeMod.restoreWorkspaceLastSession({
                scope,
                cacheTimeoutMs: 30,
                hostReadCache: {
                  activate: async () => {},
                  get: () => hungReadPromise,
                },
                isCurrent: () => true,
                selectThread: async (id, opts) => {
                  selected.push({ id, opts });
                },
                recordDiagnostic: (name, fields) => restoreDiagnostics.push({ name, fields }),
              });
              await controlledClock.advance(30);
              const timedOutRes = await timedOutP;
              assert.equal(timedOutRes, null);
              assert.equal(selected.length, 0);
              assert.equal(restoreDiagnostics.at(-1)?.fields?.phase, "failure");
              assert.equal(restoreDiagnostics.at(-1)?.fields?.reason, "timeout");
            } finally {
              releaseHungRead?.();
            }
          },
        );
      } finally {
        threadCacheMod.markRestoredReadingPositionThread(null);
        relatedStateMod.setRelatedSessionView(prevRelatedView);
        coreStateMod.setSession(prevSession);
        threadCacheMod.setReadScope(prevReadScope);
        storesMod.readCache.remove = prevRemove;
        storesMod.readCache.get = prevGet;
      }
    });
  } finally {
    await server.close();
  }
});

test("阅读位置采集与全路径滚动持久化：readingPosition 读取 [role=log].scrollTop，恢复跳过覆写与真实滚动接线闭环", async () => {
  const threadCacheMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/thread-cache.ts");
  const lifecycleHooksMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/session-lifecycle-hooks.ts");
  const prevHooks = lifecycleHooksMod.getSessionLifecycleHooks();

  const fakeDoc = createSimpleEventTarget({
    querySelector: sel =>
      sel === "#messages"
        ? {
            scrollTop: 0,
            getBoundingClientRect: () => ({ top: 0, bottom: 600 }),
            querySelector: sub => (sub === '[role="log"]' ? { scrollTop: 512 } : null),
            querySelectorAll: () => [],
          }
        : null,
  });

  await withPatchedGlobals({ document: fakeDoc }, async () => {
    const unregister = lifecycleHooksMod.registerRuntimeMainPaneAdapter({
      getState: () => ({
        selectedThreadId: "thread-scroll-1",
        creating: false,
        thread: { id: "thread-scroll-1" },
        followMessages: false,
        bindingEpoch: 1,
        bindingToken: "tok-s1",
      }),
    });
    try {
      const pos = threadCacheMod.readingPosition();
      assert.equal(pos.threadId, "thread-scroll-1");
      assert.equal(pos.scrollTop, 512, "readingPosition 必须从 #messages [role=log] 读取真实 scrollTop");
      assert.equal(pos.followMessages, false);

      // 恢复标记在切换至其他会话时一次性消费并返回 false
      threadCacheMod.markRestoredReadingPositionThread("thread-a");
      assert.equal(threadCacheMod.consumeRestoredReadingPositionThread("thread-b"), false);
      assert.equal(threadCacheMod.consumeRestoredReadingPositionThread("thread-a"), false, "被其他会话消费后不得残留跳过标记");
    } finally {
      unregister();
      lifecycleHooksMod.resetSessionLifecycleHooks();
      lifecycleHooksMod.registerSessionLifecycleHooks(prevHooks);
    }
  });

  // 被动隐藏/退出时（selectedId === null）不得覆写清空 view:last，仅显式 allowClear: true 允许写入 { threadId: null }；
  // 同时验证 localStorage 快读镜像与 cacheDisplayData / discardPersistentThreadDisplay / clearReadViews 保持同步一致。
  const coreStateMod2 = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const prevSess2 = coreStateMod2.session;
  const prevScope2 = threadCacheMod.readScope;
  const prevBound2 = threadCacheMod.getActiveReadCache();
  const putCalls = [];
  const scope2 = JSON.stringify(["dev-rp", 9]);
  const lsBacking = new Map();
  const fakeLocalStorage = {
    getItem: key => (lsBacking.has(key) ? lsBacking.get(key) : null),
    setItem: (key, val) => lsBacking.set(key, String(val)),
    removeItem: key => lsBacking.delete(key),
  };
  await withPatchedGlobals({ document: fakeDoc, localStorage: fakeLocalStorage }, async () => {
    const unregisterEmpty = lifecycleHooksMod.registerRuntimeMainPaneAdapter({
      getState: () => ({
        selectedThreadId: null,
        creating: true,
        thread: null,
        followMessages: true,
        bindingEpoch: 1,
        bindingToken: "tok-empty",
      }),
    });
    try {
      coreStateMod2.setSession({ device: { id: "dev-rp", createdAtMs: 9 }, capabilities: {} });
      threadCacheMod.setReadScope(scope2);
      threadCacheMod.bindReadCache({
        put: async (_s, kind, id, value) => {
          putCalls.push({ kind, id, value });
          return true;
        },
        clear: async () => {},
      });
      // 先通过 cacheDisplayData 写入合法会话，确认同步镜像已写入且仅保留白名单字段（剥离敏感/大体积字段）
      threadCacheMod.cacheDisplayData("view", "last", {
        threadId: "thread-keep",
        scrollTop: 300,
        followMessages: false,
        secretLeak: "must-not-be-stored",
      });
      const initialMirror = threadCacheMod.readFastLastView(scope2);
      assert.equal(initialMirror.hit, true);
      assert.equal(initialMirror.view.threadId, "thread-keep");
      assert.equal(initialMirror.view.scrollTop, 300);
      assert.equal("secretLeak" in initialMirror.view, false, "快读镜像必须白名单裁剪，绝不持久化无关或敏感字段");

      putCalls.length = 0;
      threadCacheMod.markRestoredReadingPositionThread("thread-keep");
      threadCacheMod.rememberReadingPosition();
      assert.equal(putCalls.length, 0, "未传 allowClear 且当前无选中会话时，被动 rememberReadingPosition 不得把 view:last 覆写为 null");
      assert.equal(threadCacheMod.readFastLastView(scope2).view?.threadId, "thread-keep", "被动空态跳过保存时不得清空 localStorage 镜像");
      assert.equal(threadCacheMod.consumeRestoredReadingPositionThread("thread-keep"), true, "被动空态跳过保存时不得提前清空 restoredReadingPositionThreadId");

      threadCacheMod.rememberReadingPosition(null, { allowClear: true });
      assert.equal(putCalls.length, 1, "显式 allowClear: true 必须持久化 { threadId: null }");
      assert.equal(putCalls[0].kind, "view");
      assert.equal(putCalls[0].id, "last");
      assert.equal(putCalls[0].value.threadId, null);
      assert.equal(threadCacheMod.readFastLastView(scope2).hit, true);
      assert.equal(threadCacheMod.readFastLastView(scope2).view?.threadId, null, "显式切新建会话必须同步把快读镜像更新为 threadId: null");

      // 桌面独立会话窗口（dataset.sessionWindow === "true"）不得覆写主窗口共享的 view:last 及快读镜像
      putCalls.length = 0;
      const prevDocEl = fakeDoc.documentElement;
      fakeDoc.documentElement = { dataset: { sessionWindow: "true" } };
      try {
        threadCacheMod.rememberReadingPosition({ threadId: "thread-side-win" }, { allowClear: true });
        assert.equal(putCalls.length, 0, "独立会话窗口不得向主窗口共享的 view:last 写盘");
        assert.equal(threadCacheMod.readFastLastView(scope2).view?.threadId, null, "独立会话窗口不得覆写主窗口共享的快读镜像");
      } finally {
        fakeDoc.documentElement = prevDocEl;
      }

      // discardPersistentThreadDisplay（含 applyThreadDeletion）必须同步清空匹配的快读镜像、并行删除 transcript/thread 并在 view:last 匹配时一并清理，不误删其他会话
      const deletedKeys = [];
      let currentViewLast = { threadId: "thread-del-1" };
      let onRemoveDelete = null;
      let onGetViewLast = null;
      const createWaiter = label => {
        let resolveFn = null;
        const promise = new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`${label} 超时`)), 2000);
          resolveFn = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        return { promise, resolve: () => resolveFn?.() };
      };
      threadCacheMod.writeFastLastView(scope2, currentViewLast);
      threadCacheMod.bindReadCache({
        put: async () => true,
        get: async (_s, kind, id) => {
          if (kind === "view" && id === "last") {
            const val = currentViewLast;
            onGetViewLast?.();
            return val;
          }
          return null;
        },
        remove: async (_s, kind, id) => {
          deletedKeys.push(`${kind}:${id}`);
          if (kind === "view" && id === "last") currentViewLast = null;
          onRemoveDelete?.();
        },
        clear: async () => {},
      });
      const del1Done = createWaiter("等待 thread-del-1 删除链完成");
      onRemoveDelete = () => {
        if (deletedKeys.length >= 3) del1Done.resolve();
      };
      threadCacheMod.discardPersistentThreadDisplay("thread-del-1");
      assert.equal(threadCacheMod.readFastLastView(scope2).view?.threadId, null, "删除命中 view:last 的会话必须在同步阶段即把快读镜像清为 null，防强杀复活");
      await del1Done.promise;
      assert.deepEqual(deletedKeys, ["transcript:thread-del-1", "thread:thread-del-1", "view:last"], "删除命中 view:last 的会话须一并清理 view:last");

      deletedKeys.length = 0;
      currentViewLast = { threadId: "thread-other" };
      threadCacheMod.writeFastLastView(scope2, currentViewLast);
      const del2Removed = createWaiter("等待 thread-del-2 删除 transcript/thread 完成");
      const del2CheckedView = createWaiter("等待 thread-del-2 核对 view:last 完成");
      onRemoveDelete = () => {
        if (deletedKeys.length >= 2) del2Removed.resolve();
      };
      onGetViewLast = () => {
        del2CheckedView.resolve();
      };
      threadCacheMod.discardPersistentThreadDisplay("thread-del-2");
      assert.equal(threadCacheMod.readFastLastView(scope2).view?.threadId, "thread-other", "删除其他会话不得误清指向 thread-other 的快读镜像");
      await Promise.all([del2Removed.promise, del2CheckedView.promise]);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      assert.deepEqual(deletedKeys, ["transcript:thread-del-2", "thread:thread-del-2"], "删除非当前 view:last 会话不得误删其他会话的 view:last");

      // clearReadViews 仅清理匹配 previousScope 的快读镜像
      await threadCacheMod.clearReadViews();
      assert.equal(threadCacheMod.readFastLastView(scope2).hit, false, "clearReadViews 必须清理原授权域的快读镜像");

      const otherScope = JSON.stringify(["dev-other", 1]);
      threadCacheMod.setReadScope(scope2);
      threadCacheMod.writeFastLastView(otherScope, { threadId: "keep-other-scope" });
      await threadCacheMod.clearReadViews();
      assert.equal(threadCacheMod.readFastLastView(otherScope).view?.threadId, "keep-other-scope", "clearReadViews 不得误删其他授权域已写入的快读镜像");
    } finally {
      unregisterEmpty();
      threadCacheMod.markRestoredReadingPositionThread(null);
      threadCacheMod.bindReadCache(prevBound2);
      threadCacheMod.setReadScope(prevScope2);
      coreStateMod2.setSession(prevSess2);
      lifecycleHooksMod.resetSessionLifecycleHooks();
      lifecycleHooksMod.registerSessionLifecycleHooks(prevHooks);
    }
  });

  const { program: runtimeAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"));
  assert.ok(findCalls(runtimeAst, "restoreWorkspaceLastSession").length > 0, "onSessionConnected 必须调用 restoreWorkspaceLastSession");
  const hasWindowGuard = hasAstNode(
    runtimeAst,
    node =>
      node.type === "BinaryExpression" &&
      node.operator === "!==" &&
      getMemberPath(node.left)?.endsWith(".isSessionWindow") &&
      node.right?.type === "Literal" &&
      node.right.value === true,
  );
  assert.equal(hasWindowGuard, true, "独立会话窗口不得反抢主窗口的 restoreWorkspaceLastSession");
  let afterAuthResetValid = false;
  walkAst(runtimeAst, node => {
    if (afterAuthResetValid || node.type !== "Property") return;
    if (node.key?.name !== "onAfterAuthReset" && node.key?.value !== "onAfterAuthReset") return;
    const fn = node.method ? node.value : unwrapTsExpr(node.value);
    const clearsMark = findCalls(fn, "markRestoredReadingPositionThread").some(c => c.arguments?.[0]?.type === "Literal" && c.arguments[0].value === null);
    const resetsColdStart = hasAstNode(
      fn,
      n => n.type === "AssignmentExpression" && n.left?.type === "Identifier" && n.left.name === "coldStartResolved" && n.right?.value === false,
    );
    if (clearsMark && resetsColdStart) afterAuthResetValid = true;
  });
  assert.equal(afterAuthResetValid, true, "完整登出/换授权重置后须复位 coldStartResolved 与恢复跳过标记");

  const { program: rootAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"));
  let hashSyncGuardsRestore = false;
  let hashSyncAllowsExplicitClear = false;
  walkAst(rootAst, node => {
    if (node.type !== "FunctionDeclaration" || node.id?.name !== "useThreadHashHistorySync") return;
    hashSyncGuardsRestore = hasAstNode(
      node.body,
      n =>
        n.type === "IfStatement" &&
        hasAstNode(n.test, t => t.type === "CallExpression" && getMemberPath(t.callee) === "consumeRestoredReadingPositionThread") &&
        findCalls(n.consequent, "rememberReadingPosition").length > 0,
    );
    hashSyncAllowsExplicitClear = findCalls(node.body, "rememberReadingPosition").some(call => {
      const firstIsNull = call.arguments?.[0]?.type === "Literal" && call.arguments[0].value === null;
      const allowClearVal = unwrapTsExpr(getObjProp(call.arguments?.[1], "allowClear")?.value);
      return firstIsNull && allowClearVal?.type === "Literal" && allowClearVal.value === true;
    });
  });
  assert.equal(hashSyncGuardsRestore, true, "useThreadHashHistorySync 须保护刚恢复会话并在切换后立即写入 view:last");
  assert.equal(hashSyncAllowsExplicitClear, true, "仅同一授权域内显式切回新建会话才允许携带 allowClear: true 持久化 threadId: null");

  const { program: deletionAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/protocol/sidebar/thread-deletion.ts"));
  assert.ok(
    findCalls(deletionAst, "discardPersistentThreadDisplay").length > 0,
    "applyThreadDeletion 必须通过 discardPersistentThreadDisplay 同步清理匹配的 view:last",
  );

  const { program: pageLifecycleAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/protocol/session/page-lifecycle.ts"));
  const readPosCalls = findCalls(pageLifecycleAst, "rememberReadingPosition");
  const flushCalls = findCalls(pageLifecycleAst, "flushPendingTranscriptPersists");
  const rememberTxCalls = findCalls(pageLifecycleAst, "rememberTranscript");
  assert.equal(
    readPosCalls.some(rp => flushCalls.some(fl => rememberTxCalls.some(tx => rp.start < fl.start && fl.start < tx.start && tx.start - rp.start < 400))),
    true,
    "visibilitychange 隐藏时须先排队写入轻量 view:last 再写入大体积 transcript",
  );

  const { program: actionsAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPaneActions.tsx"));
  let userScrollGuarded = false;
  walkAst(actionsAst, node => {
    if (userScrollGuarded || node.type !== "VariableDeclarator" || node.id?.name !== "handleUserScroll") return;
    userScrollGuarded = hasAstNode(
      node.init,
      n =>
        n.type === "IfStatement" &&
        n.test?.type === "BinaryExpression" &&
        n.test.operator === "===" &&
        getMemberPath(n.test.left)?.endsWith(".paneKind") &&
        getStaticStringValue(n.test.right) === "main" &&
        findCalls(n.consequent, "scheduleReadingPosition").length > 0,
    );
  });
  assert.equal(userScrollGuarded, true, "仅主面板真实用户滚动触发 scheduleReadingPosition");

  const { program: poolAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/MainTranscriptKeepAlivePool.tsx"));
  assert.equal(
    findJsxOpenings(poolAst, "VirtualizedTranscript").some(opening => {
      const attr = getJsxAttr(opening, "onUserScroll");
      return Boolean(attr?.value?.type === "JSXExpressionContainer" && getMemberPath(attr.value.expression)?.endsWith(".onUserScroll"));
    }),
    true,
    "MainTranscriptKeepAlivePool 必须将 onUserScroll 透传给 VirtualizedTranscript",
  );

  const { program: vtAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"));
  const notifiesOnNonProgrammatic = hasAstNode(
    vtAst,
    node =>
      node.type === "IfStatement" &&
      node.test?.type === "UnaryExpression" &&
      node.test.operator === "!" &&
      getMemberPath(node.test.argument)?.endsWith(".isProgrammatic") &&
      findCalls(node.consequent, p => Boolean(p && p.endsWith("onUserScrollRef.current"))).length > 0,
  );
  assert.equal(notifiesOnNonProgrammatic, true, "VirtualizedTranscript 须在任意非程序滚动后调用 onUserScrollRef");
});
