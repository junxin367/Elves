import test from "node:test";
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadHarnessCss } from "./harness-css-helper.mjs";

if (typeof globalThis.document === "undefined") {
  globalThis.document = {
    hidden: false,
    documentElement: { dataset: {}, style: {} },
    head: { append() {} },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    createElement: () => ({ style: {}, setAttribute() {}, append() {}, remove() {} }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
  };
}
if (typeof globalThis.window === "undefined") {
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    location: { href: "http://127.0.0.1:45223/", origin: "http://127.0.0.1:45223", pathname: "/", search: "", hash: "" },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
  };
  globalThis.location = globalThis.window.location;
  globalThis.matchMedia = globalThis.window.matchMedia;
}

const {
  clearPaneDispatchErrors,
  closeAllSidePaneMenus,
  conversationPaneFromNode,
  dispatchToSubscribedPanes,
  getConversationPanesForThread,
  getFocusedConversationPane,
  getPaneDispatchErrors,
  getProtectedLiveThreadIds,
  getSideConversationPanes,
  getSubscribedConversationPanes,
  isProtectedLiveThread,
  notifySidePanesApprovalChanged,
  notifySidePanesCompactionChanged,
  notifySidePanesMarkdownRefresh,
  notifySidePanesModelsUpdated,
  notifySidePanesReceiptChanged,
  notifySidePanesSkillsUpdated,
  notifySidePanesThemeOrLayoutChanged,
  refitAllSidePaneMenus,
  registerConversationPane,
  registerMainConversationPane,
  setFocusedConversationPane,
  syncAllSidePanePresences,
  unregisterConversationPane,
  unregisterMainConversationPane,
} = await import("../assets/harness/core/pane-registry.js");
const {
  setDiagnosticSink,
} = await import("../assets/harness/diagnostics.js");
const {
  clearLiveThreadStores,
  getLiveThreadStore,
  pruneLiveThreadStores,
  putLiveThreadStore,
} = await import("../assets/harness/features/conversation/live-store.js");
const {
  clearStreamPacer,
  feedStreamText,
  flushMainStreamPacer,
  flushStreamPacer,
  installStreamPacer,
  pruneStreamPacer,
  registerStreamPacerListener,
  seedStreamPacerFromTurns,
  syncStreamText,
  unregisterStreamPacerListener,
} = await import("../assets/harness/features/conversation/stream-pacer.js");
const {
  registerActivityMap,
  unregisterActivityMap,
} = await import("../assets/harness/features/messages/activity-state.js");

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeFakePane(id, threadId, mode = "side") {
  const calls = [];
  const childNodes = new Set();
  const root = {
    isConnected: true,
    contains: target => target === root || childNodes.has(target),
  };
  const pane = {
    id,
    threadId,
    mode,
    root,
    childNodes,
    visible: true,
    disposed: false,
    calls,
    closeMenus: opts => calls.push(["closeMenus", opts]),
    refitMenus: () => calls.push(["refitMenus"]),
    handleMarkdownRefresh: () => calls.push(["markdown"]),
    handleModelsUpdated: () => calls.push(["models"]),
    handleSkillsUpdated: () => calls.push(["skills"]),
    handleReceiptChanged: () => calls.push(["receipt"]),
    handleApprovalChanged: () => calls.push(["approval"]),
    handleCompactionChanged: () => calls.push(["compaction"]),
    handleLayoutChanged: () => calls.push(["theme"]),
    syncPresence: leaving => calls.push(["presence", leaving]),
    handleEvent: (ev) => calls.push(["event", ev]),
  };
  return pane;
}

test("pane-registry：注册/索引/派发隔离、焦点跟踪、互斥菜单与卸载清理", () => {
  const p1 = makeFakePane("pane-1", "side-a", "side");
  const p2 = makeFakePane("pane-2", "agent-a", "subagent");
  const p3 = makeFakePane("pane-3", "side-a", "side");

  registerConversationPane(p1);
  registerConversationPane(p2);
  registerConversationPane(p3);
  try {
    assert.equal(getSideConversationPanes().length, 3);
    assert.deepEqual(getConversationPanesForThread("side-a").map(p => p.id), ["pane-1", "pane-3"]);
    assert.deepEqual(getConversationPanesForThread("agent-a").map(p => p.id), ["pane-2"]);
    assert.equal(isProtectedLiveThread("side-a"), true);
    assert.equal(isProtectedLiveThread("agent-a"), true);
    assert.equal(isProtectedLiveThread("unrelated"), false);
    assert.deepEqual([...getProtectedLiveThreadIds()].sort(), ["agent-a", "side-a"]);

    // 单个面板回调抛错不得阻断兄弟面板接收广播，且异常必须写入诊断记录（不得静默吞错）
    clearPaneDispatchErrors();
    const diagEvents = [];
    setDiagnosticSink(entry => diagEvents.push(entry));
    let siblingReached = false;
    try {
      const result = dispatchToSubscribedPanes("side-a", pane => {
        if (pane.id === "pane-1") throw new Error("mock error");
        siblingReached = pane.id === "pane-3";
      }, { eventName: "test.broadcast" });
      assert.equal(siblingReached, true);
      assert.equal(result.errors.length, 1);
      assert.equal(getPaneDispatchErrors().length, 1);
      assert.equal(getPaneDispatchErrors()[0].event, "test.broadcast");
      assert.equal(getPaneDispatchErrors()[0].paneId, "pane-1");
      assert.ok(diagEvents.some(e => e.name === "pane.handler.error" && e.fields.threadId === "side-a"),
        "处理器异常必须同步写入 recordDiagnostic 诊断记录");
    } finally {
      setDiagnosticSink(null);
      clearPaneDispatchErrors();
    }

    // 焦点追踪与节点归属解析（含元素节点与文本节点 parentElement 回溯）
    setFocusedConversationPane(p1);
    assert.equal(getFocusedConversationPane(), p1);
    const childNode = { nodeType: 1 };
    p1.childNodes.add(childNode);
    assert.equal(conversationPaneFromNode(childNode), p1);
    assert.equal(conversationPaneFromNode({ nodeType: 3, parentElement: childNode }), p1);
    assert.equal(conversationPaneFromNode({ nodeType: 1 }), null);

    // 互斥关闭菜单（保留 exceptPane）
    closeAllSidePaneMenus({ exceptPane: p1 });
    assert.equal(p1.calls.length, 0);
    assert.equal(p2.calls.length, 1);
    assert.equal(p3.calls.length, 1);

    // 全局广播钩子准确触达对应面板
    refitAllSidePaneMenus();
    notifySidePanesMarkdownRefresh();
    notifySidePanesModelsUpdated();
    notifySidePanesSkillsUpdated();
    notifySidePanesReceiptChanged();
    notifySidePanesApprovalChanged("side-a");
    notifySidePanesCompactionChanged("agent-a");
    notifySidePanesThemeOrLayoutChanged();
    syncAllSidePanePresences(true);

    assert.ok(p1.calls.some(([type]) => type === "refitMenus"));
    assert.ok(p1.calls.some(([type]) => type === "markdown"));
    assert.ok(p1.calls.some(([type]) => type === "models"));
    assert.ok(p1.calls.some(([type]) => type === "skills"));
    assert.ok(p1.calls.some(([type]) => type === "receipt"));
    assert.ok(p1.calls.some(([type]) => type === "approval"));
    assert.ok(!p2.calls.some(([type]) => type === "approval"), "按 threadId 隔离审批通知");
    assert.ok(p2.calls.some(([type]) => type === "compaction"));
    assert.ok(!p1.calls.some(([type]) => type === "compaction"), "按 threadId 隔离压缩通知");
    assert.ok(p1.calls.some(([type]) => type === "theme"));
    assert.deepEqual(p1.calls.find(([type]) => type === "presence"), ["presence", true]);

    // 卸载后自动清空焦点和索引
    unregisterConversationPane(p1);
    assert.equal(getFocusedConversationPane(), null);
    assert.deepEqual(getConversationPanesForThread("side-a").map(p => p.id), ["pane-3"]);
    assert.equal(isProtectedLiveThread("side-a"), true, "同线程仍有其他面板时继续受保护");

    unregisterConversationPane(p3);
    assert.equal(isProtectedLiveThread("side-a"), false);
  } finally {
    unregisterConversationPane(p1);
    unregisterConversationPane(p2);
    unregisterConversationPane(p3);
  }
});

test("live-store：多线程 LRU 淘汰自动保护主会话及所有已挂载侧边与子智能体面板", () => {
  clearLiveThreadStores();
  const scope = "test-scope-live";
  const sidePane = makeFakePane("live-pane-1", "side-protected", "side");
  const agentPane = makeFakePane("live-pane-2", "agent-protected", "subagent");
  registerConversationPane(sidePane);
  registerConversationPane(agentPane);
  try {
    const baseTime = 10_000;
    // 先写入受保护线程（最旧时间戳），再灌入 12 个无关后台线程触发上限 8 条淘汰
    putLiveThreadStore(scope, "main-protected", { updatedAt: baseTime + 1 }, { protectedThreadId: "main-protected" });
    putLiveThreadStore(scope, "side-protected", { updatedAt: baseTime + 2 }, { protectedThreadId: "main-protected" });
    putLiveThreadStore(scope, "agent-protected", { updatedAt: baseTime + 3 }, { protectedThreadId: "main-protected" });
    for (let i = 0; i < 12; i++) {
      putLiveThreadStore(scope, `bg-${i}`, { updatedAt: baseTime + 100 + i }, { protectedThreadId: "main-protected" });
    }
    pruneLiveThreadStores("main-protected");

    assert.ok(getLiveThreadStore(scope, "main-protected"), "主会话缓存不得被淘汰");
    assert.ok(getLiveThreadStore(scope, "side-protected"), "已挂载侧边面板线程不得被淘汰");
    assert.ok(getLiveThreadStore(scope, "agent-protected"), "已挂载子智能体线程不得被淘汰");
    assert.equal(getLiveThreadStore(scope, "bg-0"), null, "最早的未受保护后台线程应被淘汰");
  } finally {
    unregisterConversationPane(sidePane);
    unregisterConversationPane(agentPane);
    clearLiveThreadStores();
  }
});

test("stream-pacer：多面板按 pane: 前缀彻底隔离，清理与剪枝互不干扰且支持多监听器广播", () => {
  const prevMatchMedia = globalThis.matchMedia;
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  let rafCallback = null;
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  globalThis.document = { hidden: false, addEventListener() {} };
  globalThis.requestAnimationFrame = fn => { rafCallback = fn; return 1; };
  globalThis.cancelAnimationFrame = () => { rafCallback = null; };

  const mainDirty = [];
  const pane1Dirty = [];
  const pane2Dirty = [];
  try {
    clearStreamPacer();
    installStreamPacer({ onTick: keys => mainDirty.push(...keys) });
    registerStreamPacerListener("p1", keys => pane1Dirty.push(...keys));
    registerStreamPacerListener("p2", keys => pane2Dirty.push(...keys));

    // 主会话与两个面板分别打底同一 turnId/itemId（不同前缀）
    seedStreamPacerFromTurns([{ id: "t1", status: "inProgress", items: [{ id: "m1", type: "agentMessage", status: "inProgress", text: "主正文" }] }]);
    seedStreamPacerFromTurns([{ id: "t1", status: "inProgress", items: [{ id: "m1", type: "agentMessage", status: "inProgress", text: "侧边一" }] }], "pane:p1:");
    seedStreamPacerFromTurns([{ id: "t1", status: "inProgress", items: [{ id: "m1", type: "agentMessage", status: "inProgress", text: "侧边二" }] }], "pane:p2:");

    assert.equal(syncStreamText("t1:m1", "主正文", { running: true }).text, "主正文");
    assert.equal(syncStreamText("pane:p1:t1:m1", "侧边一", { running: true }).text, "侧边一");
    assert.equal(syncStreamText("pane:p2:t1:m1", "侧边二", { running: true }).text, "侧边二");

    // 增量喂入仅推给各自键，并触达全部已注册监听器
    assert.equal(feedStreamText("pane:p1:t1:m1", "侧边一新增内容"), true);
    if (rafCallback) rafCallback(performance.now() + 50);
    assert.ok(pane1Dirty.includes("pane:p1:t1:m1"));

    // 仅清理 pane:p1: 前缀，不影响主会话与 pane:p2:
    clearStreamPacer("pane:p1:");
    assert.equal(syncStreamText("t1:m1", "主正文", { running: true }).text, "主正文");
    assert.equal(syncStreamText("pane:p2:t1:m1", "侧边二", { running: true }).text, "侧边二");

    // 仅剪枝 pane:p2: 前缀，不影响主会话
    pruneStreamPacer(new Set(), "pane:p2:");
    assert.equal(syncStreamText("t1:m1", "主正文", { running: true }).text, "主正文");
  } finally {
    unregisterStreamPacerListener("p1");
    unregisterStreamPacerListener("p2");
    clearStreamPacer();
    globalThis.matchMedia = prevMatchMedia;
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});

test("activity-state：支持动态注册与注销侧边面板活动映射表", () => {
  const paneMap = new Map();
  registerActivityMap(paneMap);
  assert.doesNotThrow(() => unregisterActivityMap(paneMap));
  assert.doesNotThrow(() => registerActivityMap(null));
  assert.doesNotThrow(() => unregisterActivityMap(null));
});

test("架构不变量：全端零 iframe / postMessage / /side-thread 遗留，后端强制 DENY 与 frame-ancestors 'none'", async () => {
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    const out = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...await walk(full));
      else out.push(full);
    }
    return out;
  }

  const harnessFiles = (await walk(path.join(repoRoot, "assets/harness")))
    .filter(file => !file.endsWith(".esm.js") && /\.(?:js|mjs|css|html)$/i.test(file));

  const forbiddenFrontend = /workspaceSidePanel|mountWorkspaceSideThread|requestWorkspaceMediaPreview|installSidePanelAppearanceSync|syncWorkspaceSidePanelState|elves-side-panel|elves-workspace-open-file|elves-create-side-thread|elves-workspace-media-preview|elves-side-thread-read|\/side-thread|workspace-side-thread/;
  for (const file of harnessFiles) {
    const text = await readFile(file, "utf8");
    assert.doesNotMatch(text, forbiddenFrontend, `${path.relative(repoRoot, file)} 不得残留旧 iframe/postMessage/side-thread 逻辑`);
  }

  const [
    paneSrc, composerSrc, composerDomSrc, rulesSrc, menuCtrlSrc, sendCtrlSrc, auxCtrlSrc,
    approvalFocusSrc, quotesMentionsSrc, viewModelSrc, editorBindingsSrc,
    libRs, httpApiRs, elvesAssetsRs, desktopRs,
  ] = await Promise.all([
    readFile(path.join(repoRoot, "assets/harness/features/conversation/conversation-pane.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/composer/session-composer.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/composer/composer-dom.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/composer/composer-rules.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/composer/session-menu-controller.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/composer/session-send-controller.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/composer/session-aux-controller.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/composer/composer-approval-focus.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/composer/composer-quotes-mentions.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/composer/composer-view-model.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/composer/composer-editor-bindings.js"), "utf8"),
    readFile(path.join(repoRoot, "crates/elves-harness/src/lib.rs"), "utf8"),
    readFile(path.join(repoRoot, "crates/elves-harness/src/http_api.rs"), "utf8"),
    readFile(path.join(repoRoot, "crates/elves-assets/src/lib.rs"), "utf8"),
    readFile(path.join(repoRoot, "apps/elves/src-tauri/src/desktop.rs"), "utf8"),
  ]);

  // 已归零移除旧版平行副本 pane-composer.js
  await assert.rejects(
    readFile(path.join(repoRoot, "assets/harness/features/conversation/pane-composer.js"), "utf8"),
    "旧版平行副本 pane-composer.js 必须彻底归零移除"
  );

  // ConversationPane 必须硬绑定 fixedThreadId，不篡改全局 hash 或触发欢迎页/主会话切换，且冷加载仅用骨架屏
  const stripComments = src => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(stripComments(paneSrc), /location\.hash/, "ConversationPane 不得读写全局 location.hash");
  assert.doesNotMatch(stripComments(paneSrc), /\bshowWelcome\s*\(/, "ConversationPane 不得切换主会话欢迎页");
  assert.match(paneSrc, /conversation-pane-skeleton/, "冷加载必须使用纯结构骨架屏而非启动提示");
  assert.match(paneSrc, /conversation-pane-meta/, "只读子智能体必须保留 36px 单行元信息条");

  // M2 单实现不变量：session-composer 彻底删除 hostMode / hostComposerDom 分支，
  // 静态 HTML 语义 ID 仅在 if (semanticIds) 块内设置供样式表/aria 语义引用，侧边与子控制器零主会话 #id 注入。
  const nonHostComposerSrc = [
    rulesSrc, menuCtrlSrc, sendCtrlSrc, auxCtrlSrc,
    approvalFocusSrc, quotesMentionsSrc, viewModelSrc, editorBindingsSrc,
  ].join("\n");
  assert.doesNotMatch(nonHostComposerSrc, /\.id\s*=\s*"(?:prompt|composer|model-button|model-settings|skill-menu|send|session-metrics|context-info|approval-area|queued-area|scheduled-area|goal-area|pending-area)"/,
    "SessionComposer 子控制器禁止写主会话全局 #id，避免多面板冲突");
  const strippedComposerSrc = stripComments(composerSrc);
  const strippedComposerDomSrc = stripComments(composerDomSrc);
  assert.doesNotMatch(strippedComposerSrc, /\bhostMode\b|\bhostComposerDom\b/,
    "session-composer.js 必须彻底删除 hostMode / hostComposerDom 双轨分支");
  assert.doesNotMatch(strippedComposerDomSrc, /\bhostMode\b|\bhostComposerDom\b/,
    "composer-dom.js 必须彻底删除 hostMode / hostComposerDom 双轨分支");
  const semanticIdBlockMatch = strippedComposerDomSrc.match(/if\s*\(\s*semanticIds\s*\)\s*\{[\s\S]*?form\.id\s*=\s*"composer"[\s\S]*?\n  \}/);
  assert.ok(semanticIdBlockMatch, "composer-dom.js 必须在 if (semanticIds) 守卫内分配唯一主面板静态语义 ID");
  const composerDomWithoutSemanticIdBlock = strippedComposerDomSrc.replace(semanticIdBlockMatch[0], "");
  assert.doesNotMatch(composerDomWithoutSemanticIdBlock, /\.id\s*=\s*"(?:prompt|composer|model-button|model-settings|skill-menu|send|session-metrics|context-info|approval-area|queued-area|scheduled-area|goal-area|pending-area)"/,
    "composer-dom.js 在非 semanticIds 路径中禁止写主会话全局 #id，避免侧边面板冲突");
  assert.doesNotMatch(strippedComposerSrc, /\.id\s*=\s*"(?:prompt|composer|model-button|model-settings|skill-menu|send|session-metrics|context-info|approval-area|queued-area|scheduled-area|goal-area|pending-area)"/,
    "session-composer.js 在非 semanticIds 路径中禁止写主会话全局 #id，避免侧边面板冲突");
  assert.match(rulesSrc, /export function isPersistentSideThread/, "composer-rules.js 必须统一区分持久侧边与临时侧边的目标模式权限");

  // pane-registry 广播的所有钩子方法必须在 conversation-pane.js 的返回接口中一一实现
  const registrySrc = await readFile(path.join(repoRoot, "assets/harness/core/pane-registry.js"), "utf8");
  for (const match of registrySrc.matchAll(/pane\.([A-Za-z0-9_]+)\?\.\(/g)) {
    const method = match[1];
    assert.match(paneSrc, new RegExp(`\\b${method}\\b`),
      `pane-registry 调用的 pane.${method}() 必须在 conversation-pane.js 接口中存在`);
  }
  assert.match(paneSrc, /\bisVisible:/, "conversation-pane.js 必须暴露 isVisible() 供 receipt-context.js 校验可见性");

  // Rust 后端与桌面端彻底移除 /side-thread 路由与同源嵌入例外（HTTP 路由位于 http_api.rs，安全响应头单源位于 elves-assets/src/lib.rs）
  assert.doesNotMatch(libRs, /\.route\("\/side-thread"/, "Rust 后端 lib.rs 不得再注册 /side-thread 路由");
  assert.doesNotMatch(libRs, /side_thread_panel/, "Rust 后端 lib.rs 不得再保留 /side-thread SAMEORIGIN 嵌入例外");
  assert.doesNotMatch(httpApiRs, /\.route\("\/side-thread"/, "Rust 后端 http_api.rs 不得再注册 /side-thread 路由");
  assert.doesNotMatch(httpApiRs, /side_thread_panel/, "Rust 后端 http_api.rs 不得再保留 /side-thread SAMEORIGIN 嵌入例外");
  assert.match(httpApiRs, /for &\(name,\s*value\) in elves_assets::DEFAULT_SECURITY_HEADERS/);
  assert.match(elvesAssetsRs, /\("x-frame-options",\s*"DENY"\)/);
  assert.match(elvesAssetsRs, /frame-ancestors 'none'; form-action 'self'/);
  assert.doesNotMatch(desktopRs, /"\/side-thread"/, "Windows 客户端白名单不得残留 /side-thread");
});

test("stream-pacer：无参 flushStreamPacer 传递侧边键组防崩溃，flushMainStreamPacer 仅冲刷主会话不打断侧边", () => {
  const prevMatchMedia = globalThis.matchMedia;
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  try {
    globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    globalThis.document = { hidden: false, addEventListener() {} };
    globalThis.requestAnimationFrame = () => 1;
    globalThis.cancelAnimationFrame = () => {};

    // 1) 无参 flushStreamPacer 必须把侧边键数组传给侧边监听器，不混入主会话键
    clearStreamPacer();
    clearStreamPacer("pane:r6:");
    const received = [];
    registerStreamPacerListener("r6", dirtyKeys => {
      assert.ok(Array.isArray(dirtyKeys), "无参 flushStreamPacer 必须向侧边监听器传递数组而非 undefined");
      received.push(...dirtyKeys);
    });
    syncStreamText("main:r6", "主会话首段文本。", { running: true });
    syncStreamText("main:r6", "主会话首段文本。" + "追加流式正文。".repeat(8), { running: true });
    syncStreamText("pane:r6:t1:m1", "侧边首段文本。", { running: true });
    syncStreamText("pane:r6:t1:m1", "侧边首段文本。" + "侧边追加正文。".repeat(8), { running: true });

    assert.equal(flushStreamPacer(), true);
    assert.ok(received.includes("pane:r6:t1:m1"), "无参 flushStreamPacer 必须将刷新的侧边键广播给侧边监听器");
    assert.ok(!received.includes("main:r6"), "主会话键不得混入侧边监听器数组");
    unregisterStreamPacerListener("r6");

    // 2) flushMainStreamPacer 绝不能冲刷正在独立吐字的侧边面板
    clearStreamPacer();
    clearStreamPacer("pane:r7:");
    const sideReceived = [];
    registerStreamPacerListener("r7", dirtyKeys => { sideReceived.push(...(dirtyKeys || [])); });
    const mainFull = "主会话首段。" + "主会话流式新增内容。".repeat(8);
    const sideFull = "侧边首段。" + "侧边流式新增内容。".repeat(8);
    syncStreamText("main:r7", "主会话首段。", { running: true });
    syncStreamText("main:r7", mainFull, { running: true });
    syncStreamText("pane:r7:t1:m1", "侧边首段。", { running: true });
    syncStreamText("pane:r7:t1:m1", sideFull, { running: true });

    assert.equal(flushMainStreamPacer(), true);
    assert.equal(sideReceived.length, 0, "flushMainStreamPacer 不得广播到侧边监听器");
    assert.equal(syncStreamText("main:r7", mainFull, { running: true }).text, mainFull, "主会话条目应被冲刷到位");
    assert.ok(syncStreamText("pane:r7:t1:m1", sideFull, { running: true }).text.length < sideFull.length,
      "侧边面板流式推进不得被主会话 flushMainStreamPacer 打断");
  } finally {
    unregisterStreamPacerListener("r6");
    unregisterStreamPacerListener("r7");
    clearStreamPacer();
    clearStreamPacer("pane:r6:");
    clearStreamPacer("pane:r7:");
    globalThis.matchMedia = prevMatchMedia;
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});

test("跨模块架构边界契约：SessionModel / SessionReader / OverlayCoordinator / 宿主桥接不变量", async () => {
  const [
    paneSrc,
    readerSrc,
    modelSrc,
    overlaySrc,
    globalInputSrc,
    liveIngestSrc,
    historySrc,
    historyViewSrc,
    eventsSrc,
    approvalReqSrc,
    approvalsSrc,
    approvalStateSrc,
    compactionSrc,
    pendingSrc,
    draftRestoreSrc,
    sentDisplaySrc,
    skillsSrc,
    userContentSrc,
    capSrc,
    attachmentsSrc,
    mediaStateSrc,
    sessionToolsSrc,
    readerLayoutSrc,
    readerTabsSrc,
    deletionSrc,
    loginSrc,
    pageLifecycleSrc,
    lifecycleSrc,
    sendCtrlSrc,
  ] = await Promise.all([
    readFile(path.join(repoRoot, "assets/harness/features/conversation/conversation-pane.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/conversation/session-reader.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/conversation/session-model.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/core/overlay-coordinator.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/global-input.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/conversation/live-ingest.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/conversation/history.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/conversation/history-view.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/conversation/events.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/approval-requests.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/approvals.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/approval-state.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/conversation/compaction.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/conversation/pending.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/composer/draft-restore.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/queue/sent-display.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/composer/skills.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/messages/user-content.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/session/capabilities.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/attachments.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/messages/media-state.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/session-tools.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/session-tools/reader-layout.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/session-tools/reader-tabs.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/sidebar/thread-deletion.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/session/login.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/session/page-lifecycle.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/session/lifecycle.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/composer/session-send-controller.js"), "utf8"),
  ]);

  // 1) OverlayCoordinator 统一浮层与 Esc/pointerdown 边界（阶段 B4 彻底收口为单一路径）
  assert.match(overlaySrc, /WORKSPACE_READER_SELECTOR = "\.workspace-reader"/);
  assert.match(globalInputSrc, /dismissOverlaysOutside\(event,\s*\{\s*kinds:\s*\["popup",\s*"datetime",\s*"tooltip",\s*"model-menu",\s*"skill-menu",\s*"file-mention-menu"\]\s*\}\)/);
  assert.match(globalInputSrc, /if \(\(focusedPane && focusedPane\.mode !== "main"\) \|\| pathMatchesSelector\(path,\s*WORKSPACE_READER_SELECTOR,\s*event\.target\)\) return;/);

  // 2) SessionModel + SessionReader 权威生命周期、租约、同线程广播与同步落盘顺序
  assert.match(modelSrc, /export function reduceSessionLifecycle\(/);
  assert.match(modelSrc, /export function applySideIdleReleasedToThread\(/);
  assert.match(modelSrc, /export function subscribeSessionStore\(/);
  assert.match(modelSrc, /export function publishSessionStoreUpdate\(/);
  assert.match(liveIngestSrc, /applySideIdleReleasedToThread\(/, "live-ingest 必须复用 session-model 单源判定持久/临时侧边回收");
  assert.match(readerSrc, /publishSessionStoreUpdate\(/, "主/侧会话读取完成后必须经 SessionReader 统一通知共享 SessionModel 订阅者");
  assert.match(readerSrc, /subscribeSessionStore\(/, "SessionReader 必须订阅同会话多面板更新广播");
  assert.match(readerSrc, /mergeBlockingRequestsRead\(threadId,\s*latest,\s*requestsReadVersion\)/, "SessionReader 必须经 mergeBlockingRequestsRead 合并审批版本");
  assert.match(readerSrc, /compactionVersion/, "SessionReader 必须基于全局 compactionVersion 防护旧快照覆写压缩状态");
  assert.match(readerSrc, /reconcileThreadReadSnapshot\(/, "SessionReader 必须通过 session-model 统一合并线程快照与保护字段");
  assert.match(readerSrc, /threadDeleted\(threadId\)/, "SessionReader 落盘 liveStore 必须守卫 threadDeleted");
  assert.doesNotMatch(readerSrc, /mainSelectedId|mainThread|mainTurns|mainSessionPlan|mainTranscriptEvents/,
    "SessionReader 必须统一读取共享 liveStore，不得随主会话选中切换数据源");

  // 3) ConversationPane 销毁顺序、可见性顺序、连接去重与租约释放（含主面板动态绑定与单向全局同步）
  const disposeIdx = paneSrc.search(/dispose\([^)]*\)\s*\{/);
  assert.ok(disposeIdx > 0);
  const disposeBody = paneSrc.slice(disposeIdx, disposeIdx + 650).replace(/^\s*\/\/.*$/gm, "");
  assert.ok(disposeBody.indexOf("dataController.syncLiveStore()") > 0
    && disposeBody.indexOf("dataController.syncLiveStore()") < disposeBody.indexOf("disposed = true"),
    "dispose() 必须在 disposed = true 之前落盘 liveStore（且登出时支持 { sync: false } 跳过落盘）");
  assert.match(paneSrc, /acquireOwnedLease\(nextScope,\s*nextThreadId\)/);
  assert.match(paneSrc, /const released = releaseOwnedLease\(\)/);
  assert.match(paneSrc, /acquireOwnedLease\(scope,\s*id\)/);
  assert.match(paneSrc, /releaseOwnedLease\(\{\s*prune:\s*true\s*\}\)/);
  assert.match(paneSrc, /acquireSessionLease\(scope,\s*targetId,\s*paneId\)/);
  assert.match(paneSrc, /releaseSessionLease\(lease\.scope,\s*lease\.threadId,\s*paneId\)/);
  assert.match(paneSrc, /let lastConnectionAvailable = isPaneConnectionAvailable\(\);[\s\S]*if \(disposed \|\| next === lastConnectionAvailable\) return;/);
  assert.match(paneSrc, /\bsetConnection:\s*handleConnectionChange/);
  assert.match(paneSrc, /resolveSessionBodyPlaceholder\(state\.lifecycle,\s*false\)/);
  assert.match(paneSrc, /isSessionReadOnlyByLifecycle\(state\.lifecycle,\s*paneMode\)/);

  // 4) 宿主桥接不变量（session-tools / events / approvals / compaction / pending / deletion / lifecycle）
  const hideNotifyIdx = readerLayoutSrc.indexOf("record.renderer.setVisible?.(false)");
  const enterDockShowIdx = readerLayoutSrc.indexOf("dock.hidden = false;");
  const enterShowNotifyIdx = readerLayoutSrc.indexOf("if (selected) record.renderer.setVisible?.(true)");
  const dockHideIdx = readerLayoutSrc.indexOf("dock.hidden = !visible;");
  const showNotifyIdx = readerLayoutSrc.indexOf("if (visible && selected) record.renderer.setVisible?.(true)");
  assert.ok(hideNotifyIdx > 0 && hideNotifyIdx < enterDockShowIdx && enterDockShowIdx < enterShowNotifyIdx,
    "reader-layout 动画入场分支必须先 setVisible(false)，解除 dock.hidden 后再 setVisible(true)");
  assert.ok(hideNotifyIdx > 0 && hideNotifyIdx < dockHideIdx && dockHideIdx < showNotifyIdx,
    "session-tools 必须先 setVisible(false) 再隐藏 DOM，解除 hidden 后再 setVisible(true)");
  const clearStart = readerTabsSrc.indexOf("function clearContexts(");
  const clearEnd = readerTabsSrc.indexOf("function openTab(", clearStart);
  assert.ok(clearStart > 0 && clearEnd > clearStart, "reader-tabs.js 必须存在 clearContexts 函数体");
  const clearBlock = readerTabsSrc.slice(clearStart, clearEnd);
  assert.doesNotMatch(clearBlock, /\bcloseTab\(/, "clearContexts 不得逐个调用 closeTab 引发瞬时拉取");
  assert.match(readerTabsSrc, /options\.handleOverlayEscape\(event,\s*\{\s*preferredOwnerPaneId:\s*activeRecord\?\.renderer\?\.id \|\| null\s*\}\)/);
  assert.doesNotMatch(sessionToolsSrc, /renderer\?\.handleEscape/);
  assert.doesNotMatch(readerTabsSrc, /renderer\?\.handleEscape/);
  assert.match(sessionToolsSrc, /removeThreadContext\(threadId\)/);
  assert.match(deletionSrc, /sessionTools\?\.removeThreadContext\?\.\(id\)/);

  const recoverBlock = loginSrc.slice(loginSrc.indexOf("function recoverNativeAuthentication()"), loginSrc.indexOf("export function requireAuthentication()"));
  assert.match(recoverBlock, /sessionTools\?\.dispose\(\{\s*sync:\s*false\s*\}\)/);
  assert.match(recoverBlock, /setSession\(null\)/);
  const resumeStart = pageLifecycleSrc.indexOf("function resumePage(");
  const resumeEnd = pageLifecycleSrc.indexOf("export function retryConnectionRecovery", resumeStart);
  assert.ok(resumeStart >= 0 && resumeEnd > resumeStart, "page-lifecycle.js 必须存在 resumePage 函数体");
  const resumeBlock = pageLifecycleSrc.slice(resumeStart, resumeEnd);
  assert.match(resumeBlock, /notifySidePanesVisibilityChanged\(true\)/);
  const suspendBlock = lifecycleSrc.slice(lifecycleSrc.indexOf("export function suspendPage()"), lifecycleSrc.indexOf("export function rememberPageInputs()"));
  assert.match(suspendBlock, /notifySidePanesVisibilityChanged\(false\)/);

  assert.match(eventsSrc, /if \(pane\?\.streamKeyPrefix\) flushStreamPacer\(pane\.streamKeyPrefix\);/);
  assert.match(paneSrc, /if \(packet\.nativeError\?\.terminal\) flushStreamPacer\(streamKeyPrefix\);/);
  assert.match(eventsSrc, /syncAsyncQuestionsInBlockingState\(params\.threadId,\s*params\.requests\)/);
  assert.match(eventsSrc, /const streamOpen = stream\?\.readyState === EventSource\.OPEN;[\s\S]*const effectiveConnected = backendAvailable\(\) && streamOpen;[\s\S]*setConnection\(effectiveConnected,\s*\{\s*transport:\s*streamOpen\s*\}\);[\s\S]*dispatchBusEvent\(null,\s*\{\s*kind:\s*"connection",\s*event,\s*connected:\s*effectiveConnected\s*\},\s*dispatched\)/);
  assert.match(paneSrc, /case "connection":[\s\S]*handleConnectionChange\(packet\.connected\)/);
  assert.match(sendCtrlSrc, /flushStreamPacer\(pane\.streamKeyPrefix\)/);
  assert.match(historyViewSrc, /streamKeyPrefix \? new Set\(\[\.\.\.itemKeys\]\.map\(key => `\$\{streamKeyPrefix\}\$\{key\}`\)\) : itemKeys/);
  assert.match(sentDisplaySrc, /export function reconcileConfirmedInputOrder\(turn,\s*orderedItems,\s*threadId = readMainSessionState\(\)\.selectedId\)/);
  assert.match(historySrc, /reconcileConfirmedInputOrder\(merged,\s*snapshot\.items,\s*state\?\.threadId \|\| stateThread\?\.id \|\| mainState\?\.selectedId\)/);

  assert.match(approvalReqSrc, /export function syncAsyncQuestionsInBlockingState/);
  assert.match(approvalReqSrc, /targetPane\.applyRequestsSnapshot\?\.\(/);
  assert.match(paneSrc, /state\.threadMissing \|\| state\.threadMissingChecking/);
  assert.match(approvalStateSrc, /root\._approvalCommandResizeObserver/);
  assert.match(approvalsSrc, /custom \? \{ onReload: target\.onReload, threadId: requestThreadId, thread: activeThread \} : \{ threadId: requestThreadId, thread: activeThread \}/);
  assert.match(compactionSrc, /export async function compactContextForThread/);
  assert.match(compactionSrc, /export async function manuallyUnlockCompaction/);
  assert.match(pendingSrc, /confirmPendingSend\(current\)[\s\S]*dispatchReceiptEvent\(current\.payload\?\.threadId,\s*\{[\s\S]*kind:\s*"send_404_confirmed"/);
  assert.match(paneSrc, /case "send_404_confirmed":[\s\S]*confirmSendDisplay\(/);
  assert.match(draftRestoreSrc, /pane\.clearSubmittedInput\?\.\(payload\)/);
  assert.match(draftRestoreSrc, /pane\.restoreDraftFromRecovery\?\.\(record\.payload\)/);
  assert.match(skillsSrc, /export async function loadPaneSkillChoices/);
  assert.match(userContentSrc, /skillScopeKey\(scope\)/);
  assert.match(capSrc, /pane\?\.state\?\.threadMissing === true/);
  assert.match(attachmentsSrc, /export function setVideoPreviewObserver/);
  assert.match(mediaStateSrc, /conversationPaneFromNode\([\s\S]*\)\?\.noteOpenedMediaPreview\?\.\(dialog\)/);

  // 5) 关键样式与队列单源不变量
  const auxSrc = await readFile(path.join(repoRoot, "assets/harness/features/composer/session-aux-controller.js"), "utf8");
  const css = loadHarnessCss();
  assert.match(auxSrc, /renderFullQueueArea\(queuedArea,\s*pane\)/, "侧边会话排队区必须直接复用主会话 renderQueueArea(queuedArea, pane)");
  assert.doesNotMatch(auxSrc, /"queued-header"|"queued-title|runSessionQueueAction|queued-delete|立即发送/, "侧边会话排队区不得保留旧简化渲染器或顶部计数提示栏");
  assert.equal(
    css.findRules(/\.conversation-pane--side\s+\.(?:queued-header|queued-message-body|queued-message-actions|queued-delete)\b/).length,
    0,
    "侧边会话排队区不得残留旧简化排队样式选择器"
  );
  const skeletonLineDecls = css.getDeclarations(".conversation-pane-skeleton-line", { media: null });
  assert.equal(skeletonLineDecls.get("display"), "block");
  assert.equal(skeletonLineDecls.get("height"), "13px");
  assert.equal(skeletonLineDecls.get("border-radius"), "6px");
  assert.equal(
    css.hasAnyDeclaration(".conversation-pane--side .approval-area", "padding"),
    false,
    "侧边会话审批区不得单独覆盖 padding"
  );
});

test("[B1] 生产入口与主会话单向写边界：shell.js 挂载主面板且 features/ 零直调 core/state.js 写接口", async () => {
  async function walkJs(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    const out = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...await walkJs(full));
      else if (entry.name.endsWith(".js")) out.push(full);
    }
    return out;
  }

  const shellSrc = await readFile(path.join(repoRoot, "assets/harness/features/shell.js"), "utf8");
  assert.match(shellSrc, /createSessionPanel\(\{[\s\S]*mode:\s*"main"[\s\S]*registerAsMain:\s*true/,
    "shell.js 必须在生产入口挂载 mode: 'main' 且 registerAsMain: true 的主面板实例");
  // M3/M4 单轨退出门禁：全仓库 assets/harness/ 零过渡桥接、双轨回执、模块状态副本、回退分支与绕过只读视图写入残留
  const allHarnessFiles = await walkJs(path.join(repoRoot, "assets/harness"));
  const legacyMarkerRe = /\b(isMainHost|hostMode|hostComposerDom|syncHostMirrors|syncMainSessionGlobals|syncMainGlobals|main-session-bridge|mainHandler|hasMainState|hasPaneState)\b/;
  const legacyExportRe = /\bexport\s+(?:let|const|function)\s+(?:[^;=\n]*,\s*)?(?:queueVersion|notifiedQueue|notifiedQueueEdits|queueSnapshotVersion|retiredQueueEpochs|goalVersion|notifiedGoal|questionVersion|notifiedQuestions|fastModeVersion|tokenUsageVersion|notifiedTokenUsage|statusVersion|notifiedStatus|notifiedPassiveTurnId|notifiedPassiveStartedAtMs|approvalSignature|approvalResizeObserver|selectedModel|selectedEffort|modelChoiceVersion|selectedGoal|selectedScheduledAt|selectedSkills|setQueueVersion|setNotifiedQueue|setNotifiedQueueEdits|setQueueSnapshotVersion|setGoalVersion|setNotifiedGoal|setQuestionVersion|setNotifiedQuestions|setFastModeVersion|setTokenUsageVersion|setNotifiedTokenUsage|setStatusVersion|setNotifiedStatus|setNotifiedPassiveState)\b/;
  const readMainWriteRe = /readMainSessionState\(\)\s*\.[A-Za-z_.]+\s*(?:=[^=]|\+\+|--)/;
  for (const file of allHarnessFiles) {
    const src = await readFile(file, "utf8");
    const rel = path.relative(repoRoot, file);
    assert.doesNotMatch(src, legacyMarkerRe, `${rel} 不得残留旧双轨、回执 mainHandler 或回退标记`);
    assert.doesNotMatch(src, legacyExportRe, `${rel} 不得保留模块级排队/目标/问答/Fast/用量副本或镜像 setter`);
    assert.doesNotMatch(src, readMainWriteRe, `${rel} 不得经 readMainSessionState() 原地写入属性`);
  }
  await assert.rejects(
    readFile(path.join(repoRoot, "assets/harness/core/main-session-bridge.js"), "utf8"),
    "M3 必须彻底删除 core/main-session-bridge.js"
  );
  const stateImport = shellSrc.match(/import\s*\{([^}]+)\}\s*from\s*"\.\.\/core\/state\.js";/);
  assert.ok(stateImport, "shell.js 应保留应用级全局导入（app/connected/session/sidebar）");
  assert.doesNotMatch(stateImport[1], /\b(selectedId|thread|turns|creating|selectionVersion|selectionToken|setSelectedId|setThread|setTurns|setCreating|setSelectionVersion|setSelectionToken)\b/,
    "shell.js 不得直接导入主会话全局状态或写接口");

  const featureFiles = await walkJs(path.join(repoRoot, "assets/harness/features"));
  const directSetterImport = /import\s*\{[^}]*\b(setSelectedId|setThread|setTurns|setSelectionVersion|setSelectionToken|setCreating)\b[^}]*\}\s*from\s*["'][^"']*core\/state\.js["']/;
  for (const file of featureFiles) {
    const src = await readFile(file, "utf8");
    assert.doesNotMatch(src, directSetterImport,
      `${path.relative(repoRoot, file)} 不得直接导入 core/state.js 主会话写接口，须经主面板实例单源持有`);
  }

  const readerSrc = await readFile(path.join(repoRoot, "assets/harness/features/conversation/session-reader.js"), "utf8");
  assert.doesNotMatch(readerSrc, /\b(mainSelectedId|mainThread|mainTurns|mainSessionPlan|mainTranscriptEvents)\b/,
    "session-reader.js 必须彻底移除主全局兜底拷贝，全端统一以 liveStore 为单一数据源");
});

test("[B1] 主面板动态重绑、固定面板拒绑与选中线程 liveStore 实时摄入（零 main-session-bridge 残留）", async () => {
  const registry = await import("../assets/harness/core/pane-registry.js");
  const stateMod = await import("../assets/harness/core/state.js");
  const { ingestBackgroundThreadEvent } = await import("../assets/harness/features/conversation/live-ingest.js");
  const { reduceSessionLifecycle, createSessionLifecycleState } = await import("../assets/harness/features/conversation/session-model.js");

  clearLiveThreadStores();
  const rebindCalls = [];
  const fakeMainPane = {
    id: "main-b1-test",
    mode: "main",
    disposed: false,
    threadId: "",
    bindingEpoch: 10,
    bindingToken: "tok-init",
    creating: false,
    state: {
      threadId: "",
      bindingEpoch: 10,
      bindingToken: "tok-init",
      creating: false,
      thread: null,
      turns: new Map()
    },
    rebind({ threadId = null, creating = false, initialThread = null } = {}) {
      rebindCalls.push({ threadId, creating });
      this.bindingEpoch += 1;
      this.bindingToken = `tok-${this.bindingEpoch}`;
      this.threadId = threadId || "";
      this.creating = creating === true;
      this.state.threadId = this.threadId;
      this.state.bindingEpoch = this.bindingEpoch;
      this.state.bindingToken = this.bindingToken;
      this.state.creating = this.creating;
      this.state.thread = initialThread;
      this.state.turns = new Map();
      return { bindingEpoch: this.bindingEpoch, bindingToken: this.bindingToken, threadId: this.threadId };
    },
    setThread(next) {
      this.state.thread = next;
      return next;
    },
    setTurns(next) {
      this.state.turns = next;
      return next;
    },
    bumpBinding({ resetToken = true } = {}) {
      this.bindingEpoch += 1;
      this.state.bindingEpoch = this.bindingEpoch;
      if (resetToken) {
        this.bindingToken = `tok-${this.bindingEpoch}`;
        this.state.bindingToken = this.bindingToken;
      }
      return { bindingEpoch: this.bindingEpoch, bindingToken: this.bindingToken };
    },
    clearBinding() {
      return this.rebind({ threadId: null, creating: false });
    }
  };

  registry.registerMainConversationPane(fakeMainPane);
  try {
    assert.equal("selectedId" in stateMod, false, "M1 后 core/state.js 不得再导出 selectedId 全局变量");
    assert.equal("setSelectedId" in stateMod, false, "M1 后 core/state.js 不得再导出 setSelectedId 写接口");
    assert.equal(registry.getMainConversationPane(), fakeMainPane);
    const b1 = registry.getMainConversationPane().rebind({ threadId: "side-shared-1", creating: false, initialThread: { id: "side-shared-1", title: "共享侧边" } });
    assert.equal(b1.bindingEpoch, 11);
    assert.equal(registry.readMainSessionState().selectedId, "side-shared-1", "主面板 rebind 后只读视图必须直接反映 selectedId");
    assert.equal(registry.readMainSessionState().selectionVersion, 11, "主面板 rebind 后只读视图必须直接反映 selectionVersion=bindingEpoch");
    assert.equal(registry.readMainSessionState().thread?.title, "共享侧边");
    assert.equal(registry.isProtectedLiveThread("side-shared-1"), true, "主面板绑定线程必须自动进入 liveStore 保护集");
    assert.equal(registry.getSideConversationPanes().includes(fakeMainPane), false, "主面板独立占位，不与侧边集合混淆");
    assert.deepEqual(getSubscribedConversationPanes("side-shared-1").map(p => p.id), ["main-b1-test"],
      "B2 统一订阅查询应自动包含绑定该线程的主面板");

    const b2 = registry.getMainConversationPane().bumpBinding();
    assert.equal(b2.bindingEpoch, 12);
    assert.equal(registry.readMainSessionState().selectionVersion, 12);

    // 验证 session-model REBIND 动作重置正交生命周期并记录轨迹
    let lc = createSessionLifecycleState();
    lc = reduceSessionLifecycle(lc, { type: "THREAD_MISSING", message: "404" }).state;
    assert.equal(lc.availability, "missing");
    lc = reduceSessionLifecycle(lc, { type: "REBIND", threadId: "side-shared-1" }).state;
    assert.equal(lc.availability, "unknown");
    assert.equal(lc.trace.at(-1)?.type, "REBIND");

    // 验证 allowSelected: true 可将主会话当前选中线程的实时事件写入 liveStore，彻底消除切换交接窗口
    const scope = "b1-scope";
    putLiveThreadStore(scope, "side-shared-1", {
      thread: { id: "side-shared-1", title: "共享侧边", status: { type: "active" } },
      turns: new Map([["turn-1", { id: "turn-1", status: "inProgress", items: [{ id: "m1", type: "agentMessage", status: "inProgress", text: "旧" }] }]]),
      syncState: "live",
      hydrated: true
    }, { protectedThreadId: "side-shared-1" });
    assert.equal(
      ingestBackgroundThreadEvent(scope, { method: "item/agentMessage/delta" }, {
        threadId: "side-shared-1", turnId: "turn-1", itemId: "m1", delta: "新片段"
      }, { selectedId: "side-shared-1" }),
      false,
      "默认保持兼容：未传 allowSelected 时忽略 selectedId"
    );
    assert.equal(
      Boolean(ingestBackgroundThreadEvent(scope, { method: "item/agentMessage/delta" }, {
        threadId: "side-shared-1", turnId: "turn-1", itemId: "m1", delta: "新片段"
      }, { selectedId: "side-shared-1", allowSelected: true })),
      true,
      "传 allowSelected: true 时必须同步写入主会话选中线程的 liveStore"
    );
    const updatedStore = getLiveThreadStore(scope, "side-shared-1");
    assert.equal(updatedStore.turns.get("turn-1").items[0].text, "旧新片段");

    registry.getMainConversationPane().clearBinding();
    assert.equal(registry.readMainSessionState().selectedId, null);
    assert.equal(rebindCalls.length, 2);
  } finally {
    registry.unregisterMainConversationPane(fakeMainPane);
    clearLiveThreadStores();
  }
});

test("[B2] 行为契约：主面板与侧边面板平等订阅同线程事件/回执、单次去重防重入且订阅者异常写入诊断记录", async () => {
  const {
    clearSessionSubscriberErrors,
    getSessionSubscriberErrors,
    publishSessionStoreUpdate,
    subscribeSessionStore,
  } = await import("../assets/harness/features/conversation/session-model.js");

  const mainEvents = [];
  const sideEvents = [];
  const otherEvents = [];
  const fakeMain = {
    id: "main-b2-1",
    mode: "main",
    threadId: "thread-shared",
    disposed: false,
    handleBusEvent: packet => mainEvents.push(packet),
  };
  const fakeSide = {
    id: "side-b2-1",
    mode: "side",
    threadId: "thread-shared",
    disposed: false,
    handleBusEvent: packet => sideEvents.push(packet),
  };
  const fakeOther = {
    id: "side-b2-other",
    mode: "side",
    threadId: "thread-other",
    disposed: false,
    handleBusEvent: packet => otherEvents.push(packet),
  };

  registerMainConversationPane(fakeMain);
  registerConversationPane(fakeSide);
  registerConversationPane(fakeOther);
  clearPaneDispatchErrors();
  clearSessionSubscriberErrors();
  const diagEntries = [];
  setDiagnosticSink(entry => diagEntries.push(entry));
  try {
    // 1) 同线程单次分发：主面板与侧边面板各自收到且仅收到一次，非目标线程不串扰
    const dispatched = new Set();
    const first = dispatchToSubscribedPanes("thread-shared", pane => pane.handleBusEvent({ method: "remote/sidebarChanged" }), {
      eventName: "remote/sidebarChanged",
      dispatched,
    });
    const second = dispatchToSubscribedPanes("thread-shared", pane => pane.handleBusEvent({ method: "remote/sidebarChanged" }), {
      eventName: "remote/sidebarChanged",
      dispatched,
    });
    assert.equal(first.mainDelivered, true);
    assert.deepEqual(first.deliveredPanes.map(p => p.id), ["main-b2-1", "side-b2-1"]);
    assert.equal(second.deliveredPanes.length, 0, "共享同一 dispatched 集合时同一事件对同一面板不得重复分发");
    assert.equal(mainEvents.length, 1);
    assert.equal(sideEvents.length, 1);
    assert.equal(otherEvents.length, 0);

    // 2) session-model 订阅者抛错不得静默吞掉，且不阻断其他订阅者
    let healthyNotified = 0;
    const unsubBad = subscribeSessionStore("scope-b2", "thread-shared", "bad-owner", () => {
      throw new TypeError("subscriber boom");
    });
    const unsubGood = subscribeSessionStore("scope-b2", "thread-shared", "good-owner", () => {
      healthyNotified += 1;
    });
    try {
      publishSessionStoreUpdate("scope-b2", "thread-shared", "source-owner", "sync");
      assert.equal(healthyNotified, 1, "异常订阅者不得阻断正常订阅者");
      const subErrors = getSessionSubscriberErrors();
      assert.equal(subErrors.length, 1);
      assert.equal(subErrors[0].ownerId, "bad-owner");
      assert.equal(subErrors[0].errorType, "TypeError");
      assert.ok(diagEntries.some(e => e.name === "session_model.subscriber.error" && e.fields.threadId === "thread-shared"),
        "session-model 订阅者异常必须写入 recordDiagnostic");
    } finally {
      unsubBad();
      unsubGood();
    }
  } finally {
    setDiagnosticSink(null);
    clearPaneDispatchErrors();
    clearSessionSubscriberErrors();
    unregisterMainConversationPane(fakeMain);
    unregisterConversationPane(fakeSide);
    unregisterConversationPane(fakeOther);
  }
});

test("[B3] 行为契约（AGENTS.md 远程会话发送与显示约束）：发送中/仅入队不插正文，成功直发展示且原生到达去重不消失", async () => {
  const sentDisplay = await import(new URL("../assets/harness/features/queue/sent-display.js", import.meta.url).href);
  const stateMod = await import(new URL("../assets/harness/core/state.js", import.meta.url).href);
  const prevSession = stateMod.session;
  stateMod.setSession({ device: { id: "b3-dev", createdAtMs: 1 } });
  sentDisplay.sentMessageDisplays.clear();
  try {
    const threadId = "thread-b3-send";
    const turns = new Map([["turn-0", { id: "turn-0", status: "completed", items: [{ id: "u-0", type: "userMessage", content: [{ type: "text", text: "历史提问" }] }] }]]);

    // 约束 2：发送中（仅 rememberSendDisplay，尚未收到成功回执）不得提前插入会话正文
    const payloadA = { threadId, clientUserMessageId: "client-b3-1", prompt: "第一条直发" };
    sentDisplay.rememberSendDisplay(payloadA, turns);
    const whileSending = sentDisplay.withSentMessageDisplays([...turns.values()], threadId);
    assert.equal(whileSending.flatMap(t => t.items).some(i => i.clientId === "client-b3-1"), false,
      "发送中未获成功回执的消息不得提前插入会话正文");

    // 约束 2：服务端返回仅确认入队（queued: true / deliveryState: 'queued' / queuedMessages）不得插入正文
    const queuedConfirmed = sentDisplay.confirmSendDisplay(payloadA, {
      ok: true, threadId, clientUserMessageId: "client-b3-1", deliveryState: "queued", queued: true, queuedMessages: [{ id: "q-1" }]
    }, { paneTurns: turns });
    assert.equal(queuedConfirmed, false, "仅确认入队的消息不得调用 confirmSendDisplay 插入正文");
    const afterQueued = sentDisplay.withSentMessageDisplays([...turns.values()], threadId);
    assert.equal(afterQueued.flatMap(t => t.items).some(i => i.clientId === "client-b3-1"), false);

    // 约束 2：结果未知（outcomeUnknown: true）不得展示假成功
    assert.equal(sentDisplay.confirmSendDisplay(payloadA, { ok: false, outcomeUnknown: true, threadId }, { paneTurns: turns }), false);

    // 约束 2 & 3：明确成功直发回执（deliveryState: 'accepted'）后进入正文，且空快照/历史未同步时不消失
    assert.equal(sentDisplay.confirmSendDisplay(payloadA, {
      ok: true, threadId, turnId: "turn-1", clientUserMessageId: "client-b3-1", deliveryState: "accepted"
    }, { paneTurns: turns }), true);
    const afterAccepted = sentDisplay.withSentMessageDisplays([...turns.values()], threadId);
    assert.equal(afterAccepted.flatMap(t => t.items).filter(i => i.clientId === "client-b3-1").length, 1,
      "成功直发回执确认后必须在正文中展示 1 次");
    const withStaleEmptySnapshot = sentDisplay.withSentMessageDisplays([], threadId);
    assert.equal(withStaleEmptySnapshot.flatMap(t => t.items).filter(i => i.clientId === "client-b3-1").length, 1,
      "已确认展示的消息不得因空队列或迟到空快照而消失");

    // 约束 3：原生 userMessage 到达后按稳定身份接替并去重（仅显示 1 次）
    const nativeTurns = [
      ...turns.values(),
      { id: "turn-1", status: "inProgress", items: [{ id: "native-u-1", type: "userMessage", clientUserMessageId: "client-b3-1", content: [{ type: "text", text: "第一条直发" }] }] }
    ];
    const afterNative = sentDisplay.withSentMessageDisplays(nativeTurns, threadId);
    const matchingNative = afterNative.flatMap(t => t.items).filter(i => i.type === "userMessage" && (i.clientId === "client-b3-1" || i.clientUserMessageId === "client-b3-1"));
    assert.equal(matchingNative.length, 1, "原生消息到达后必须按稳定身份接替并去重，只保留 1 条");
    assert.equal(matchingNative[0].id, "native-u-1");
  } finally {
    sentDisplay.sentMessageDisplays.clear();
    stateMod.setSession(prevSession);
  }
});

test("[B3b] AGY-010：原生轮次只是退出历史窗口时，已被原生接替的发送副本不得把旧提问单独补回（没有对应 AI 回复）", async () => {
  const sentDisplay = await import(new URL("../assets/harness/features/queue/sent-display.js", import.meta.url).href);
  const stateMod = await import(new URL("../assets/harness/core/state.js", import.meta.url).href);
  const prevSession = stateMod.session;
  stateMod.setSession({ device: { id: "b3b-dev", createdAtMs: 1 } });
  sentDisplay.sentMessageDisplays.clear();
  try {
    const threadId = "thread-agy010";
    // 本视图内连续发送 6 条消息；每轮都有原生提问与 AI 回复。
    const turnOf = index => ({
      id: `t${index}`, status: "completed",
      items: [
        { id: `u${index}`, type: "userMessage", clientUserMessageId: `c${index}`, content: [{ type: "text", text: `提问 ${index}` }] },
        { id: `a${index}`, type: "agentMessage", content: [{ type: "text", text: `回复 ${index}` }] }
      ]
    });
    const all = [1, 2, 3, 4, 5, 6].map(turnOf);
    const order = all.map(turn => turn.id);
    for (const turn of all) {
      const payload = { threadId, clientUserMessageId: `c${turn.id.slice(1)}`, prompt: `提问 ${turn.id.slice(1)}` };
      sentDisplay.confirmSendDisplay(payload, { ok: true, threadId, turnId: turn.id, clientUserMessageId: payload.clientUserMessageId, deliveryState: "accepted" });
    }
    // 原生正文到达，记录被原生消息接替，但此前视图尚未切换，记录不会被 settle。
    sentDisplay.withSentMessageDisplays(all, threadId, { knownTurnIds: order });
    const shape = turns => turns.map(turn => `${turn.id}:${turn.items.map(item => item.type[0]).join("")}`).join(" ");

    // 历史窗口只保留连续的 t3..t6（t1、t2 退出窗口，权威顺序仍然包含它们）。
    const windowed = all.slice(2);
    const displayed = sentDisplay.withSentMessageDisplays(windowed, threadId, { knownTurnIds: order });
    assert.equal(shape(displayed), "t3:ua t4:ua t5:ua t6:ua",
      "已退出窗口的完整轮次不得只剩提问被补回，更不能显示在回复之前或正文末尾");

    // 反事实 1：不知道权威顺序时保持原行为，继续桥接，守住“空快照/历史未同步不消失”。
    const unknownOrder = sentDisplay.withSentMessageDisplays(windowed, threadId);
    assert.ok(unknownOrder.some(turn => turn.id === "t1"), "没有权威顺序时不能凭空丢弃已确认消息");
    // 反事实 2：窗口为空（迟到空快照）时同样保持桥接。
    const emptyWindow = sentDisplay.withSentMessageDisplays([], threadId, { knownTurnIds: order });
    assert.ok(emptyWindow.flatMap(turn => turn.items).some(item => item.clientId === "c1" || item.clientUserMessageId === "c1"),
      "迟到空快照不得让已确认消息消失");
    // 反事实 3：原生正文尚未到达的新发送，所属轮次虽已出现在权威顺序，仍须桥接显示。
    const fresh = { threadId, clientUserMessageId: "c7", prompt: "提问 7" };
    sentDisplay.confirmSendDisplay(fresh, { ok: true, threadId, turnId: "t7", clientUserMessageId: "c7", deliveryState: "accepted" });
    const withFresh = sentDisplay.withSentMessageDisplays(windowed, threadId, { knownTurnIds: [...order, "t7"] });
    assert.ok(withFresh.flatMap(turn => turn.items).some(item => item.clientId === "c7"), "原生未同步的新发送必须继续显示");
    // 反事实 4：用户上翻把 t1 重新加载进窗口后，提问与回复一起出现，且只出现一次。
    const reloaded = sentDisplay.withSentMessageDisplays([all[0], all[1], ...windowed], threadId, { knownTurnIds: order });
    assert.equal(shape(reloaded.slice(0, 2)), "t1:ua t2:ua");
    assert.equal(reloaded.flatMap(turn => turn.items).filter(item => item.type === "userMessage"
      && (item.clientUserMessageId === "c1" || item.clientId === "c1")).length, 1);
  } finally {
    sentDisplay.sentMessageDisplays.clear();
    stateMod.setSession(prevSession);
  }
});

test("[B3c] AGY-010：最新页按连续后缀裁掉空洞前的旧轮次后，经 claudeOrder 传给发送副本，不再留下只有提问的旧轮次", async () => {
  const sentDisplay = await import(new URL("../assets/harness/features/queue/sent-display.js", import.meta.url).href);
  const history = await import(new URL("../assets/harness/features/conversation/history.js", import.meta.url).href);
  const stateMod = await import(new URL("../assets/harness/core/state.js", import.meta.url).href);
  const prevSession = stateMod.session;
  stateMod.setSession({ device: { id: "b3c-dev", createdAtMs: 1 } });
  sentDisplay.sentMessageDisplays.clear();
  try {
    const threadId = "antigravity-agy010-chain";
    const turnOf = index => ({
      id: `t${index}`, status: "completed",
      items: [
        { id: `u${index}`, type: "userMessage", clientUserMessageId: `c${index}`, content: [{ type: "text", text: `提问 ${index}` }] },
        { id: `a${index}`, type: "agentMessage", content: [{ type: "text", text: `回复 ${index}` }] }
      ]
    });
    const state = {
      threadId, thread: { id: threadId, backend: "antigravity" }, turns: new Map(), turnVersions: new Map(),
      turnFieldVersions: new Map(), itemVersions: new Map(), partialItems: new Map(), transcriptEvents: new Map(),
      historyInitialized: true, messageVersion: 1, historyCursor: null, claudeOrder: null
    };
    // 本视图里已经读过并发送确认过第 1 轮；之后服务端又增加到 6 轮，期间的 t2 没有读到（空洞）。
    state.turns.set("t1", turnOf(1));
    const payload = { threadId, clientUserMessageId: "c1", prompt: "提问 1" };
    sentDisplay.confirmSendDisplay(payload, { ok: true, threadId, turnId: "t1", clientUserMessageId: "c1", deliveryState: "accepted" });
    sentDisplay.withSentMessageDisplays([...state.turns.values()], threadId, { knownTurnIds: ["t1"] });
    const shape = turns => turns.map(turn => `${turn.id}:${turn.items.map(item => item.type[0]).join("")}`).join(" ");

    // 最新页（上限 4 轮）返回 t3..t6 与权威全量顺序；真实合并函数按连续后缀把空洞前的 t1 移出窗口。
    const order = [1, 2, 3, 4, 5, 6].map(index => `t${index}`);
    history.applyHistoryPageToState({
      data: [6, 5, 4, 3].map(turnOf), turnIds: order, nextCursor: "2", backend: "antigravity"
    }, { threadId, older: false, latestPage: true, readVersion: 1, initialIds: new Set(["t1"]), state });
    assert.deepEqual([...state.turns.keys()], ["t3", "t4", "t5", "t6"], "最新页合并应按连续后缀移出 t1");
    assert.deepEqual(state.claudeOrder, order, "权威顺序必须保存到 pane state，供发送副本判断“只是退出窗口”");

    // 与 conversation-pane.js 的 getSortedTurns 同一调用：传入 state.claudeOrder 后只显示完整轮次。
    assert.equal(shape(sentDisplay.withSentMessageDisplays([...state.turns.values()], threadId, { knownTurnIds: state.claudeOrder })),
      "t3:ua t4:ua t5:ua t6:ua");
    // 修复前的调用方式（不传权威顺序）会补回只有提问的 t1，证明上面的断言确实依赖这条链。
    assert.equal(shape(sentDisplay.withSentMessageDisplays([...state.turns.values()], threadId)).startsWith("t1:u t3:ua"), true);
  } finally {
    sentDisplay.sentMessageDisplays.clear();
    stateMod.setSession(prevSession);
  }
});

test("[B4] 静态与行为契约：global-input 仅保留单一 overlay-coordinator 路径，统一 Esc 优先级、同级焦点面板优先与失焦收起", async () => {
  const [globalInputSrc, overlaySrc] = await Promise.all([
    readFile(path.join(repoRoot, "assets/harness/features/global-input.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/core/overlay-coordinator.js"), "utf8"),
  ]);

  // 1) global-input.js 不再保留独立的主会话菜单/提示关闭逻辑与两套 Esc 顺序
  assert.doesNotMatch(globalInputSrc, /closeModelMenu|closeSkillMenu|closeContextUsageTip|closeClaudeUsageTip|closeComposerMenus|closeAllSidePaneMenus/,
    "global-input.js 不得再保留独立的主/侧菜单关闭分支，必须统一走 overlay-coordinator");
  assert.match(globalInputSrc, /handleOverlayEscape\(event,\s*\{\s*kinds:\s*\["popup"\],\s*capture:\s*true\s*\}\)/,
    "capture 阶段 Esc 必须经 overlay-coordinator 仲裁 popup");
  assert.match(globalInputSrc, /handleOverlayEscape\(event,\s*\{\s*preferredOwnerPaneId:\s*focusedPane\?\.id \|\| null\s*\}\)/,
    "bubble 阶段 Esc 必须经 overlay-coordinator 唯一路径仲裁");
  assert.match(globalInputSrc, /dismissUnfocusedOverlays\(\{\s*kinds:\s*\["model-menu"\]\s*\}\)/,
    "模型菜单失焦检查必须经 overlay-coordinator 统一处理");
  assert.match(overlaySrc, /export function dismissUnfocusedOverlays\(/);

  // 2) overlay-coordinator 行为验证：严格按优先级 10 -> 40 (preferredOwner 优先) -> 45 消费，且 dismissUnfocusedOverlays 精准收起失焦菜单
  const oc = await import(new URL("../assets/harness/core/overlay-coordinator.js", import.meta.url).href);
  const closed = [];
  let tipOpen = true, mainModelOpen = true, sideModelOpen = true, skillOpen = true;
  const unregs = [
    oc.registerOverlay({
      id: "b4-test-tip", ownerPaneId: "main-b4", kind: "tooltip", escPriority: 10,
      isOpen: () => tipOpen, containsPath: () => false,
      close: reason => { tipOpen = false; closed.push(`tip:${reason}`); return true; }
    }),
    oc.registerOverlay({
      id: "b4-test-main-model", ownerPaneId: "main-b4", kind: "model-menu", escPriority: 40,
      isOpen: () => mainModelOpen, isFocused: () => false, containsPath: () => false,
      close: reason => { mainModelOpen = false; closed.push(`main-model:${reason}`); return true; }
    }),
    oc.registerOverlay({
      id: "b4-test-side-model", ownerPaneId: "side-b4", kind: "model-menu", escPriority: 40,
      isOpen: () => sideModelOpen, isFocused: () => true, containsPath: () => false,
      close: reason => { sideModelOpen = false; closed.push(`side-model:${reason}`); return true; }
    }),
    oc.registerOverlay({
      id: "b4-test-skill", ownerPaneId: "main-b4", kind: "skill-menu", escPriority: 45,
      isOpen: () => skillOpen, containsPath: () => false,
      close: reason => { skillOpen = false; closed.push(`skill:${reason}`); return true; }
    })
  ];
  try {
    assert.equal(oc.handleOverlayEscape({}, { preferredOwnerPaneId: "side-b4" }), true);
    assert.deepEqual(closed, ["tip:escape"], "优先级 10 的 tooltip 必须最先消费 Esc");

    assert.equal(oc.handleOverlayEscape({}, { preferredOwnerPaneId: "side-b4" }), true);
    assert.deepEqual(closed, ["tip:escape", "side-model:escape"], "同为优先级 40 时必须优先关闭当前焦点面板的模型菜单");

    // 失焦收起：main-model 未聚焦应关闭，skill 不在 model-menu 类别中保持开启
    oc.dismissUnfocusedOverlays({ kinds: ["model-menu"], hasDocumentFocus: () => true, activeElement: () => ({}) });
    assert.equal(mainModelOpen, false, "未聚焦的模型菜单必须由 dismissUnfocusedOverlays 收起");
    assert.equal(skillOpen, true, "非 model-menu 浮层不受 dismissUnfocusedOverlays(model-menu) 影响");

    assert.equal(oc.handleOverlayEscape({}), true);
    assert.deepEqual(closed, ["tip:escape", "side-model:escape", "main-model:blur", "skill:escape"]);
    assert.equal(oc.handleOverlayEscape({}), false, "无打开浮层时返回 false");
  } finally {
    for (const u of unregs) u();
  }
});

test("[B5] 行为契约：session-reader 真实执行 reduceSessionLifecycle effects，会话租约真实保护 live-store 并驱动零租约 LRU 回收", async () => {
  const [stateMod, modelMod, liveStoreMod, readerMod, themeMod] = await Promise.all([
    import(new URL("../assets/harness/core/state.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/session-model.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/live-store.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/session-reader.js", import.meta.url).href),
    import(new URL("../assets/harness/features/appearance/theme.js", import.meta.url).href),
  ]);

  const prevSession = stateMod.session;
  const prevLimit = themeMod.appearance.liveThreadCacheLimit;
  const scope = "b5-scope-live";
  const threadId = "b5-side-thread-1";
  const calls = [];
  try {
    stateMod.setSession({ device: { id: scope }, capabilities: { sideThreads: true } });
    // 1) 验证 session-reader.dispatchLifecycle 真实执行 reducer 返回的所有关键副作用
    const paneState = {
      threadId,
      bindingEpoch: 1,
      thread: { id: threadId, ephemeral: true, status: { type: "active" }, hasUnreadTurn: true, requests: [{ id: "r1" }] },
      turns: new Map([["t1", { id: "t1", status: "completed", items: [] }]]),
      transcriptEvents: new Map([["t1:e1", { turnId: "t1", item: { id: "e1", type: "contextCompaction" } }]]),
      turnVersions: new Map(),
      itemVersions: new Map(),
      turnFieldVersions: new Map(),
      partialItems: new Set(),
      sessionPlan: null,
      claudeOrder: null,
      historyCursor: "cur-1",
      lifecycle: modelMod.createSessionLifecycleState({ ephemeral: true }),
      get historyInitialized() { return this.lifecycle.historyFetch.initialized; },
      get historyError() { return this.lifecycle.historyFetch.error; },
      get transcriptChecking() { return this.lifecycle.freshness === "stale"; },
      get threadMissing() { return modelMod.isSessionMissing(this.lifecycle); },
      get threadMissingChecking() { return modelMod.isSessionMissingChecking(this.lifecycle); },
      historyLoading: false,
      historyLoadingOlder: false,
      historyLoadingTurnId: null,
      historyLoadingVersion: -1,
      historyAutoFailed: false,
      latestHistoryReadFailed: false,
      followMessages: true,
      historyScrollTop: 0,
      messageVersion: 1,
      threadReadVersion: 1,
      statusVersion: 0,
      tokenUsageVersion: 0,
      goalVersion: 0,
      queueVersion: 0,
      questionVersion: 0,
      fastModeVersion: 0,
      knownTurnCount: 1,
      sideHistoryVersion: 1,
      pendingRenderDirty: false
    };
    liveStoreMod.putLiveThreadStore(scope, threadId, {
      thread: paneState.thread,
      turns: paneState.turns,
      historyCursor: "cur-1",
      sideHistoryVersion: 1
    });
    assert.ok(liveStoreMod.getLiveThreadStore(scope, threadId), "前置：liveStore 已有缓存");

    const controller = readerMod.createSessionDataController({
      paneId: "side-b5-test",
      paneMode: "side",
      fixedThreadId: threadId,
      ownerScope: scope,
      allowPoll: false,
      recordDiagnostics: false,
      state: paneState,
      getMessagesEl: () => null,
      isDisposed: () => false,
      isVisible: () => true,
      isScopeValid: () => true,
      isActiveThread: () => false,
      onSyncState: () => calls.push("syncState"),
      onRenderMessages: () => calls.push("renderMessages"),
      onScheduleMessages: () => calls.push("scheduleMessages"),
      onStreamItemUpdate: () => {},
      onSyncHistoryButtons: () => {},
      onSyncTabState: () => calls.push("syncTabState"),
      onSyncPresence: () => calls.push("syncPresence"),
      onReleasePresence: () => calls.push("releasePresence"),
      onSyncSubagentMetaBar: () => {},
      onThreadLoaded: () => {},
      onUpdateComposer: () => calls.push("updateComposer"),
      onUpdateContextUsage: () => {},
      onRenderGoalStatus: () => {},
      onRenderQueueArea: () => {},
      onRequestsChanged: () => {},
      onAsyncQuestionsChanged: () => {},
      onScheduledMessagesChanged: () => {},
      onMarkVisibleRead: () => {}
    });

    try {
      // 1a) THREAD_MISSING 经由 effects 自动清空 turns/transcriptEvents/historyCursor/liveStore、剥离运行态并释放 presence
      const missingRes = controller.dispatchLifecycle({ type: "THREAD_MISSING", message: "not found" }, { threadId });
      assert.ok(missingRes.effects.includes("clearTranscript") && missingRes.effects.includes("removeLiveStore"));
      assert.equal(paneState.turns.size, 0, "clearTranscript effect 必须清空 turns");
      assert.equal(paneState.transcriptEvents.size, 0, "clearTranscript effect 必须清空 transcriptEvents");
      assert.equal(paneState.historyCursor, null, "clearTranscript effect 必须清空 historyCursor");
      assert.equal(liveStoreMod.getLiveThreadStore(scope, threadId), null, "removeLiveStore effect 必须删除失效 liveStore");
      assert.deepEqual(paneState.thread.status, { type: "idle" }, "stripLiveFields effect 必须剥离活跃状态");
      assert.deepEqual(paneState.thread.requests, [], "stripLiveFields effect 必须清空审批请求");
      assert.ok(calls.includes("releasePresence"), "releasePresence effect 必须释放侧边在线租约");
      assert.ok(calls.includes("updateComposer") && calls.includes("renderMessages") && calls.includes("syncTabState"));
      assert.deepEqual(controller.getLastExecutedEffects(), missingRes.effects);

      // 1b) 持久侧边遇到 SIDE_IDLE_RELEASED（ephemeral=false）经由 effects 标记 notLoaded 且不锁死输入框
      calls.length = 0;
      paneState.lifecycle = modelMod.createSessionLifecycleState({ ephemeral: false });
      paneState.thread = { id: threadId, ephemeral: false, status: { type: "idle" } };
      const persistRes = controller.dispatchLifecycle(
        { type: "SIDE_IDLE_RELEASED", mode: "side", threadEphemeral: false, paramEphemeral: false },
        { threadId, params: { ephemeral: false } }
      );
      assert.ok(persistRes.effects.includes("markThreadNotLoaded"));
      assert.deepEqual(paneState.thread.status, { type: "notLoaded" }, "markThreadNotLoaded effect 必须置为 notLoaded");
      assert.equal(paneState.thread.sideThreadExpired, undefined, "持久侧边绝不得被标记过期");
      assert.ok(calls.includes("syncTabState"));

      // 1c) 临时侧边遇到 SIDE_EXPIRED 经由 effects 标记 sideThreadExpired 并释放 presence
      calls.length = 0;
      paneState.lifecycle = modelMod.createSessionLifecycleState({ ephemeral: true });
      paneState.thread = { id: threadId, ephemeral: true, status: { type: "active" }, hasUnreadTurn: true };
      const expRes = controller.dispatchLifecycle(
        { type: "SIDE_EXPIRED", mode: "side", threadEphemeral: true },
        { threadId }
      );
      assert.ok(expRes.effects.includes("markThreadExpired") && expRes.effects.includes("releasePresence"));
      assert.equal(paneState.thread.sideThreadExpired, true);
      assert.equal(paneState.thread.hasUnreadTurn, false);
      assert.ok(calls.includes("releasePresence") && calls.includes("updateComposer") && calls.includes("renderMessages"));
    } finally {
      controller.dispose();
    }

    // 2) 验证 sessionLeases 真实介入 live-store.js LRU 保护与零租约即时淘汰
    liveStoreMod.clearLiveThreadStores(scope);
    themeMod.appearance.liveThreadCacheLimit = 1;
    const sharedId = "b5-shared-lease-thread";
    const otherId = "b5-other-idle-thread";
    liveStoreMod.putLiveThreadStore(scope, sharedId, {
      thread: { id: sharedId, status: { type: "idle" } },
      turns: new Map(),
      active: false
    });
    assert.equal(modelMod.acquireSessionLease(scope, sharedId, "main-owner"), 1);
    assert.equal(modelMod.acquireSessionLease(scope, sharedId, "side-owner"), 2);

    // 即使 cacheLimit=1 且写入第二个空闲会话，双面板租约中的 sharedId 必须被 live-store 保护不淘汰
    liveStoreMod.putLiveThreadStore(scope, otherId, {
      thread: { id: otherId, status: { type: "idle" } },
      turns: new Map(),
      active: false
    }, { protectedThreadId: otherId });
    assert.ok(liveStoreMod.getLiveThreadStore(scope, sharedId), "持有 2 份活跃租约的会话不得被 LRU 淘汰");
    assert.ok(liveStoreMod.getLiveThreadStore(scope, otherId));

    // 释放 1 份租约后仍余 1 份，继续保护
    assert.equal(modelMod.releaseSessionLease(scope, sharedId, "side-owner"), 1);
    liveStoreMod.pruneLiveThreadStores(scope, otherId);
    assert.ok(liveStoreMod.getLiveThreadStore(scope, sharedId), "仍余 1 份租约时不得提前淘汰共享 liveStore");

    // 释放最后 1 份租约（归零）后，LRU 剪枝立即生效回收超额空闲缓存
    assert.equal(modelMod.releaseSessionLease(scope, sharedId, "main-owner"), 0);
    liveStoreMod.pruneLiveThreadStores(scope, otherId);
    assert.equal(liveStoreMod.getLiveThreadStore(scope, sharedId), null, "最后一份租约释放后应允许 LRU 正常回收");
    assert.ok(liveStoreMod.getLiveThreadStore(scope, otherId));
  } finally {
    liveStoreMod.clearLiveThreadStores(scope);
    themeMod.appearance.liveThreadCacheLimit = prevLimit;
    stateMod.setSession(prevSession);
  }
});

test("[QA-R1] 回归测试：修复主面板镜像回滚、expired 历史可读、登出租约泄漏、liveStore 增量同步、队列版本防覆写与 transcriptEvents 替换", async () => {
  const [stateMod, regMod, modelMod, histStateMod, liveStoreMod, readerMod, teMod] = await Promise.all([
    import(new URL("../assets/harness/core/state.js", import.meta.url).href),
    import(new URL("../assets/harness/core/pane-registry.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/session-model.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/history-state.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/live-store.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/session-reader.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/transcript-events.js", import.meta.url).href),
  ]);

  const prevSession = stateMod.session;
  const prevMain = regMod.getMainConversationPane();
  const scope = "qa-r1-scope";
  try {
    stateMod.setSession({ device: { id: scope }, capabilities: { sideThreads: true } });

    // BUG-1 (M1 单源演进): core/state.js 与 history-state.js 已删除全部主会话镜像 setter，状态唯一存于 mainPane.state 并经只读访问器实时读取，绝无回滚
    for (const removedSetter of ["setSelectedId", "setThread", "setTurns", "setCreating", "setSelectionVersion", "setSelectionToken"]) {
      assert.equal(removedSetter in stateMod, false, `core/state.js 不得再保留已删镜像写接口 ${removedSetter}`);
    }
    for (const removedSetter of ["setMessageVersion", "setSessionPlan", "setHistoryCursor", "setFollowMessages", "setHistoryScrollTop", "restoreClaudeHistoryOrder"]) {
      assert.equal(removedSetter in histStateMod, false, `history-state.js 不得再保留已删镜像写接口 ${removedSetter}`);
    }
    const fakeMainState = {
      threadId: "t-r1-1",
      messageVersion: 10,
      sessionPlan: [{ step: "验证不回滚", status: "inProgress" }],
      historyCursor: null,
      followMessages: true,
      historyScrollTop: 350,
      claudeOrder: ["old-1", "new-2"],
      claudeOrderVersion: 1
    };
    const fakeMainPane = { id: "main-r1", mode: "main", threadId: "t-r1-1", disposed: false, state: fakeMainState };
    regMod.registerMainConversationPane(fakeMainPane);
    const snapshot = regMod.readMainSessionState();
    assert.equal(snapshot.selectedId, "t-r1-1");
    assert.equal(snapshot.messageVersion, 10);
    assert.deepEqual(snapshot.sessionPlan, [{ step: "验证不回滚", status: "inProgress" }]);
    assert.equal(snapshot.historyCursor, null);
    assert.equal(snapshot.followMessages, true);
    assert.equal(snapshot.historyScrollTop, 350);
    assert.deepEqual(snapshot.claudeHistoryOrder, ["old-1", "new-2"]);

    // BUG-2: expired / idle_released 仍允许只读历史读取与 HISTORY_LOADED，同时保持不可收事件、只读与已结束
    for (const availability of ["expired", "idle_released"]) {
      const lc = { ...modelMod.createSessionLifecycleState({ ephemeral: true }), availability };
      assert.equal(modelMod.canSessionReadHistory(lc), true, `${availability} 必须允许只读历史分页`);
      assert.equal(modelMod.canSessionAcceptEvents(lc), false, `${availability} 必须禁止实时事件写入`);
      assert.equal(modelMod.isSessionReadOnlyByLifecycle(lc, "side"), true);
      const loaded = modelMod.reduceSessionLifecycle(lc, { type: "HISTORY_LOADED", latestPage: true }).state;
      assert.equal(loaded.historyFetch.initialized, true, `${availability} 收到 HISTORY_LOADED 必须推进 initialized`);
      assert.equal(loaded.availability, availability, "读取历史不得把终态复活回 active");
    }

    // BUG-4: pullStateFromLiveStore 同步 partialItems、清空 null historyCursor、不重刷旧 touched*、兄弟进入终态自动释 presence
    const sid = "t-r1-side";
    const store = liveStoreMod.putLiveThreadStore(scope, sid, {
      thread: { id: sid, ephemeral: true, status: { type: "idle" } },
      turns: new Map([["turn-1", { id: "turn-1", status: "completed", items: [{ id: "i-1", type: "agentMessage", text: "后半段" }] }]]),
      partialItems: new Set(["turn-1:i-1"]),
      historyCursor: null,
      sideHistoryVersion: 1
    });
    store.touchedItems.add("turn-1:i-1");

    const paneState = {
      threadId: sid,
      bindingEpoch: 1,
      thread: { id: sid, ephemeral: true, status: { type: "idle" } },
      turns: new Map(),
      transcriptEvents: new Map(),
      turnVersions: new Map(),
      itemVersions: new Map(),
      turnFieldVersions: new Map(),
      partialItems: new Set(),
      sessionPlan: null,
      claudeOrder: null,
      historyCursor: "cur-stale",
      lifecycle: modelMod.createSessionLifecycleState({ ephemeral: true }),
      get historyInitialized() { return this.lifecycle.historyFetch.initialized; },
      get historyError() { return this.lifecycle.historyFetch.error; },
      get transcriptChecking() { return this.lifecycle.freshness === "stale"; },
      get threadMissing() { return modelMod.isSessionMissing(this.lifecycle); },
      get threadMissingChecking() { return modelMod.isSessionMissingChecking(this.lifecycle); },
      historyLoading: false,
      historyLoadingOlder: false,
      historyLoadingTurnId: null,
      historyLoadingVersion: -1,
      historyAutoFailed: false,
      latestHistoryReadFailed: false,
      followMessages: true,
      historyScrollTop: 0,
      messageVersion: 1,
      threadReadVersion: 1,
      statusVersion: 0,
      tokenUsageVersion: 0,
      goalVersion: 0,
      queueVersion: 0,
      questionVersion: 0,
      fastModeVersion: 0,
      knownTurnCount: 1,
      sideHistoryVersion: 1,
      pendingRenderDirty: false
    };
    let presenceReleased = 0;
    const ctrl = readerMod.createSessionDataController({
      paneId: "side-r1-sibling",
      paneMode: "side",
      fixedThreadId: sid,
      ownerScope: scope,
      allowPoll: false,
      recordDiagnostics: false,
      state: paneState,
      getMessagesEl: () => null,
      isDisposed: () => false,
      isVisible: () => true,
      isScopeValid: () => true,
      isActiveThread: () => false,
      onSyncState: () => {},
      onRenderMessages: () => {},
      onScheduleMessages: () => {},
      onStreamItemUpdate: () => {},
      onSyncHistoryButtons: () => {},
      onSyncTabState: () => {},
      onSyncPresence: () => {},
      onReleasePresence: () => { presenceReleased += 1; },
      onSyncSubagentMetaBar: () => {},
      onThreadLoaded: () => {},
      onUpdateComposer: () => {},
      onUpdateContextUsage: () => {},
      onRenderGoalStatus: () => {},
      onRenderQueueArea: () => {},
      onRequestsChanged: () => {},
      onAsyncQuestionsChanged: () => {},
      onScheduledMessagesChanged: () => {},
      onMarkVisibleRead: () => {}
    });
    try {
      assert.equal(ctrl.pullStateFromLiveStore(), true);
      assert.equal(paneState.partialItems.has("turn-1:i-1"), true, "pullStateFromLiveStore 必须同步 partialItems");
      assert.equal(paneState.historyCursor, null, "liveStore.historyCursor=null 时必须清除旧非空游标");
      const verAfterFirstPull = paneState.itemVersions.get("turn-1:i-1");
      assert.ok(verAfterFirstPull > 1);
      // 无新 touch 时再次拉取（例如收到 tokenUsage 事件），不得把旧 touchedItems 再度抬高版本号
      const readVer = paneState.messageVersion;
      assert.equal(ctrl.pullStateFromLiveStore(), true);
      assert.equal(paneState.messageVersion, readVer, "无新增 touch 时不得无条件递增 messageVersion");
      assert.equal(paneState.itemVersions.get("turn-1:i-1"), verAfterFirstPull, "旧 touchedItems 不得超过在途 readVersion");

      // 兄弟面板写入 sideThreadExpired 并广播后，本面板进入 expired 且必须立即释放 sidePresence
      store.thread = { ...store.thread, sideThreadExpired: true };
      modelMod.publishSessionStoreUpdate(scope, sid, "other-pane", "expired");
      assert.equal(paneState.lifecycle.availability, "expired");
      assert.equal(presenceReleased, 1, "兄弟广播进入硬终态后必须立即释放 sidePresence");
    } finally {
      ctrl.dispose();
    }

    // BUG-5: reconcileThreadReadSnapshot 在服务端 queueRevision 更新时不得被旧 notifiedQueue 覆盖
    const newerServerThread = { id: "t-q", queueRevision: 3, queuedMessages: [{ id: "M1" }, { id: "M2" }] };
    modelMod.reconcileThreadReadSnapshot(newerServerThread, null, {
      queueChanged: true,
      notifiedQueue: [{ id: "M1" }],
      notifiedQueueRevision: 2
    });
    assert.deepEqual(newerServerThread.queuedMessages.map(m => m.id), ["M1", "M2"],
      "服务端 queueRevision(3) > notifiedQueueRevision(2) 时不得覆盖丢消息");

    // BUG-6: 参数化 replaceTranscriptEvents 清理服务端已移除旧事件并保留新实时事件
    const localEvents = new Map([
      ["turn-old:c-old", { turnId: "turn-old", item: { id: "c-old", type: "contextCompaction", completed: true }, beforeItemId: null }],
      ["turn-new:c-live", { turnId: "turn-new", item: { id: "c-live", type: "contextCompaction", completed: false }, beforeItemId: null }]
    ]);
    const localItemVersions = new Map([["turn-old:c-old", 1], ["turn-new:c-live", 5]]);
    teMod.replaceTranscriptEvents([], 2, { targetMap: localEvents, versionsMap: localItemVersions });
    assert.equal(localEvents.has("turn-old:c-old"), false, "服务端已回退移除的旧 transcriptEvent 必须清除");
    assert.equal(localEvents.has("turn-new:c-live"), true, "晚于 readVersion 的实时事件必须保留");
  } finally {
    liveStoreMod.clearLiveThreadStores(scope);
    if (prevMain) regMod.registerMainConversationPane(prevMain);
    else regMod.unregisterMainConversationPane(regMod.getMainConversationPane());
    stateMod.setSession(prevSession);
  }
});

test("[QA-R2] 回归测试：修复空 threadId 崩溃、delta 双写、null 请求崩溃、侧边排队口径、异步回执诊断、侧边 steer/revert、换授权/挂起清理与前台未读污染", async () => {
  const [stateMod, regMod, liveStoreMod, liveIngestMod, approvalStateMod, readerMod, queueMod, eventsSrc, pendingSrc, sendCtrlSrc, paneSrc, lifecycleSrc, draftRestoreSrc] = await Promise.all([
    import(new URL("../assets/harness/core/state.js", import.meta.url).href),
    import(new URL("../assets/harness/core/pane-registry.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/live-store.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/live-ingest.js", import.meta.url).href),
    import(new URL("../assets/harness/features/approval-state.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/session-reader.js", import.meta.url).href),
    import(new URL("../assets/harness/features/queue/queue.js", import.meta.url).href),
    readFile(path.join(repoRoot, "assets/harness/features/conversation/events.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/conversation/pending.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/composer/session-send-controller.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/conversation/conversation-pane.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/session/lifecycle.js"), "utf8"),
    readFile(path.join(repoRoot, "assets/harness/features/composer/draft-restore.js"), "utf8"),
  ]);

  const prevSession = stateMod.session;
  const scope = "qa-r2-scope";
  try {
    stateMod.setSession({ device: { id: scope }, capabilities: { sideThreads: true } });

    // BUG-01: events.js 必须对 editingMessage 与 params.threadId 做非空字符串保护，防止无 threadId 事件崩溃
    assert.match(eventsSrc, /typeof editingMessage !== "undefined" && editingMessage && typeof params\.threadId === "string"/);

    // BUG-02 & BUG-10: live-ingest 与 events 写时复制隔离 turn/items，不因引用共享导致 delta 翻倍；且前景未读=false 时不得覆写为 unread
    const sharedId = "t-r2-shared";
    const mainTurn = { id: "turn-1", status: "inProgress", items: [{ id: "m-1", type: "agentMessage", status: "inProgress", text: "Hello" }] };
    const mainTurns = new Map([["turn-1", mainTurn]]);
    const store = liveStoreMod.putLiveThreadStore(scope, sharedId, {
      thread: { id: sharedId, status: { type: "active" }, priority: { active: true, attentionState: "active" } },
      turns: mainTurns,
      active: true
    });
    // live-ingest 先于主处理运行并写时复制 turn/items；随后主会话原地更新 mainTurn.items[0] 绝不污染 liveStore，彻底消除 delta 双写
    liveIngestMod.ingestBackgroundThreadEvent(scope, { method: "item/agentMessage/delta" }, {
      threadId: sharedId, turnId: "turn-1", itemId: "m-1", delta: " World"
    }, { selectedId: sharedId, allowSelected: true });
    assert.notEqual(store.turns.get("turn-1"), mainTurn, "live-ingest 写时复制必须产出独立 turn 避免污染主会话引用");
    assert.equal(mainTurn.items[0].text, "Hello", "live-ingest 写入不得就地篡改主会话原 turn.items");
    mainTurn.items[0] = { ...mainTurn.items[0], text: mainTurn.items[0].text + " World" };
    assert.equal(mainTurn.items[0].text, "Hello World");
    assert.equal(store.turns.get("turn-1").items[0].text, "Hello World", "liveStore 正文不得双倍追加为 Hello World World");
    // 确认 events.js 统一经 ingestForThread 先摄入 liveStore 再 dispatchBusEvent 分发给所有订阅面板，且彻底删除 mainHandler 双轨分支
    assert.doesNotMatch(eventsSrc, /\bmainHandler\b/, "M1 后 events.js 不得保留 mainHandler 主会话特殊分支");
    assert.ok(eventsSrc.indexOf("ingestForThread(") > 0
      && eventsSrc.indexOf("ingestForThread(") < eventsSrc.indexOf("dispatchBusEvent(targetThreadId,"));

    // 前台可见且贴底（unread: false）收到 turn/completed 时，liveStore 不得误标 unread
    liveIngestMod.ingestBackgroundThreadEvent(scope, { method: "turn/completed" }, {
      threadId: sharedId, turn: { id: "turn-1", status: "completed", items: [{ id: "m-1", type: "agentMessage", status: "completed", text: "Hello World" }] }
    }, { selectedId: sharedId, allowSelected: true, unread: false });
    assert.equal(store.thread.priority.attentionState, "idle", "前台已读主会话写入 liveStore 不得误标 unread");

    // BUG-03: blockingRequestState.requests === null 且 generation > 0 时 syncAuthoritativeRequests 不得空指针崩溃
    const reqThreadId = "t-r2-req-null";
    const reqState = approvalStateMod.blockingRequestState(reqThreadId);
    reqState.requests = null;
    reqState.generation = 2;
    reqState.completed.add(JSON.stringify("req-done"));
    liveStoreMod.putLiveThreadStore(scope, reqThreadId, {
      thread: { id: reqThreadId, status: { type: "idle" }, requests: [{ id: "req-done" }, { id: "req-keep" }] },
      turns: new Map(),
      sideHistoryVersion: 1
    });
    const reqPaneState = {
      threadId: reqThreadId,
      bindingEpoch: 1,
      thread: { id: reqThreadId, status: { type: "idle" }, requests: [{ id: "req-done" }, { id: "req-keep" }] },
      turns: new Map(),
      transcriptEvents: new Map(),
      turnVersions: new Map(),
      itemVersions: new Map(),
      turnFieldVersions: new Map(),
      partialItems: new Set(),
      sessionPlan: null,
      claudeOrder: null,
      historyCursor: null,
      lifecycle: { availability: "active", ephemeral: false, missingReason: "", threadFetch: { status: "idle", requestId: 0, error: "" }, historyFetch: { status: "idle", initialized: true, error: "" }, freshness: "fresh", trace: [] },
      get historyInitialized() { return this.lifecycle.historyFetch.initialized; },
      get historyError() { return this.lifecycle.historyFetch.error; },
      get transcriptChecking() { return this.lifecycle.freshness === "stale"; },
      get threadMissing() { return false; },
      get threadMissingChecking() { return false; },
      historyLoading: false, historyLoadingOlder: false, historyLoadingTurnId: null, historyLoadingVersion: -1,
      historyAutoFailed: false, latestHistoryReadFailed: false, followMessages: true, historyScrollTop: 0,
      messageVersion: 1, threadReadVersion: 1, statusVersion: 0, tokenUsageVersion: 0, goalVersion: 0,
      queueVersion: 0, questionVersion: 0, fastModeVersion: 0, knownTurnCount: 0, sideHistoryVersion: 1, pendingRenderDirty: false
    };
    const reqCtrl = readerMod.createSessionDataController({
      paneId: "side-r2-req", paneMode: "side", fixedThreadId: reqThreadId, ownerScope: scope,
      allowPoll: false, recordDiagnostics: false, state: reqPaneState,
      getMessagesEl: () => null, isDisposed: () => false, isVisible: () => true, isScopeValid: () => true, isActiveThread: () => false,
      onSyncState: () => {}, onRenderMessages: () => {}, onScheduleMessages: () => {}, onStreamItemUpdate: () => {},
      onSyncHistoryButtons: () => {}, onSyncTabState: () => {}, onSyncPresence: () => {}, onSyncSubagentMetaBar: () => {},
      onThreadLoaded: () => {}, onUpdateComposer: () => {}, onUpdateContextUsage: () => {}, onRenderGoalStatus: () => {},
      onRenderQueueArea: () => {}, onRequestsChanged: () => {}, onAsyncQuestionsChanged: () => {}, onScheduledMessagesChanged: () => {}, onMarkVisibleRead: () => {}
    });
    try {
      assert.doesNotThrow(() => reqCtrl.pullStateFromLiveStore(), "requests===null 时 syncAuthoritativeRequests 绝不得抛 TypeError");
      assert.deepEqual(reqPaneState.thread.requests.map(r => r.id), ["req-keep"], "requests===null 但存在 resolvedRequestIds 时应仅过滤已解决项");
    } finally {
      reqCtrl.dispose();
    }

    // BUG-04: Claude accepted + queuedMessages: [] 走统一 isQueuedSendResult 口径判为直发而非排队，且 finally 调用 finishSendDisplay
    assert.equal(queueMod.isQueuedSendResult({ ok: true, deliveryState: "accepted", queuedMessages: [] }), false);
    assert.equal(queueMod.isQueuedSendResult({ ok: true, queueSyncPending: true }), true);
    assert.match(sendCtrlSrc, /queued = !wasCreating && action === "send" && isQueuedSendResult\(result\);/);
    assert.match(sendCtrlSrc, /if \(sendDisplay && !sendDisplaySettled\) finishSendDisplay\(sendDisplay,\s*false\);/);

    // BUG-05/06/07/08/09/11 关键结构与行为不变量
    assert.match(pendingSrc, /Promise\.resolve\(result\)\.catch\(error => \{[\s\S]*reportPaneHandlerError\(eventName,\s*pane,\s*error/);
    assert.match(eventsSrc, /dispatchBusEvent\(targetThreadId,\s*\{[\s\S]*kind:\s*"event"/);
    assert.match(paneSrc, /function handleReverted\(packet = null\) \{[\s\S]*state\.turns\.clear\(\);[\s\S]*MARK_STALE/);
    assert.match(paneSrc, /handlePageVisibilityChange:[\s\S]*dataController\.abortReads\("页面进入后台"\)/);
    assert.match(lifecycleSrc, /reconnectChangedAuthorization\(\) \{[\s\S]*sessionTools\?\.dispose\?\.\([\s\S]*retireForegroundReads\("授权已变更"\)[\s\S]*disposeAllConversationPanes\(\{\s*sync:\s*false\s*\}\)/);
    assert.match(lifecycleSrc, /abortAllPaneReads\?\.\(reason\)|abortAllPaneReads\(reason\)/);
    assert.match(draftRestoreSrc, /pane\.restoreDraftFromRecovery\?\.\(record\.payload,\s*\{\s*dryRun:\s*true\s*\}\) === false/);
  } finally {
    liveStoreMod.clearLiveThreadStores(scope);
    regMod.clearPaneDispatchErrors();
    stateMod.setSession(prevSession);
  }
});

test("[侧边排队统一] 侧边会话完全复用主会话排队效果、按钮、⋯菜单、拖拽排序与按面板隔离排队编辑", async () => {
  const [paneMod, queueStateMod, queueMod, stateMod, prevDoc] = [
    await import("../assets/harness/features/conversation/conversation-pane.js"),
    await import("../assets/harness/features/queue/state.js"),
    await import("../assets/harness/features/queue/queue.js"),
    await import("../assets/harness/core/state.js"),
    globalThis.document
  ];

  // 1) 能力配置：side 启用 queuedEdit，只读 subagent 保持关闭
  assert.equal(paneMod.SESSION_PANEL_PROFILES.main.queuedEdit, true);
  assert.equal(paneMod.SESSION_PANEL_PROFILES.side.queuedEdit, true);
  assert.equal(paneMod.SESSION_PANEL_PROFILES.subagent.queuedEdit, false);

  // 2) 按面板隔离排队编辑状态：主面板与侧边面板互不覆盖，已销毁侧边自动清理
  const prevMainEdit = queueStateMod.editingQueuedMessage;
  const sidePaneA = { id: "side-pane-a", primaryMain: false, disposed: false };
  const sidePaneB = { id: "side-pane-b", primaryMain: false, disposed: false };
  const mainEdit = { threadId: "t-main", editId: "e-main", state: "editing", message: { id: "qm-1" } };
  const sideEditA = { threadId: "t-side-a", editId: "e-side-a", state: "editing", message: { id: "qs-1" } };
  const sideEditB = { threadId: "t-side-b", editId: "e-side-b", state: "editing", message: { id: "qs-2" } };
  try {
    queueStateMod.setEditingQueuedMessage(mainEdit);
    queueStateMod.setPaneEditingQueuedMessage(sidePaneA, sideEditA);
    queueStateMod.setPaneEditingQueuedMessage(sidePaneB, sideEditB);

    assert.equal(queueStateMod.getPaneEditingQueuedMessage(null), mainEdit);
    assert.equal(queueStateMod.getPaneEditingQueuedMessage(sidePaneA), sideEditA);
    assert.equal(queueStateMod.getPaneEditingQueuedMessage(sidePaneB), sideEditB);
    assert.deepEqual(queueStateMod.editingQueuedPanesForEdit(sideEditA), [sidePaneA]);

    queueStateMod.setPaneEditingQueuedMessage(sidePaneA, null);
    assert.equal(queueStateMod.getPaneEditingQueuedMessage(sidePaneA), null);
    assert.equal(queueStateMod.getPaneEditingQueuedMessage(null), mainEdit, "清理侧边编辑不得覆盖主会话编辑态");
    assert.equal(queueStateMod.getPaneEditingQueuedMessage(sidePaneB), sideEditB, "清理侧边 A 不得影响侧边 B");

    sidePaneB.disposed = true;
    assert.deepEqual(queueStateMod.editingQueuedPanesForEdit(sideEditB), [], "已销毁侧边面板应自动摘除");
  } finally {
    queueStateMod.clearPaneEditingQueuedMessages();
    queueStateMod.setEditingQueuedMessage(prevMainEdit);
  }

  // 3) 真实渲染校验：renderQueueArea(root, sidePane) 输出主会话一致结构（无计数头、左侧拖拽手柄、引导/恢复按钮、⋯ 菜单与独立菜单 ID）
  class MiniEl {
    constructor(tag, text = "") {
      this.tagName = String(tag || "div").toUpperCase();
      this.nodeType = 1;
      this.className = "";
      this.dataset = {};
      this.attributes = new Map();
      this.children = [];
      this.hidden = false;
      this.disabled = false;
      this.type = "";
      this.id = "";
      this.title = "";
      this.tabIndex = -1;
      this._text = text;
      this.listeners = new Map();
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) if (n) set.add(n);
          this.className = [...set].join(" ");
        },
        remove: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) set.delete(n);
          this.className = [...set].join(" ");
        },
        toggle: (n, force) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          const has = set.has(n);
          const next = force === undefined ? !has : Boolean(force);
          if (next) set.add(n);
          else set.delete(n);
          this.className = [...set].join(" ");
          return next;
        },
        contains: n => this.className.split(/\s+/).includes(n)
      };
    }
    get textContent() {
      if (this.children.length) return this.children.map(c => c.textContent).join("");
      return this._text;
    }
    set textContent(v) {
      this._text = String(v ?? "");
      this.children = [];
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    removeAttribute(k) { this.attributes.delete(k); }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null || n === false) continue;
        if (typeof n === "string") {
          this.children.push({ nodeType: 3, textContent: n, children: [] });
        } else {
          this.children.push(n);
        }
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this._text = "";
      this.append(...nodes);
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    querySelectorAll(sel) {
      if (sel.startsWith(".")) {
        const cls = sel.slice(1);
        return this.findAll(el => el !== this && el.classList?.contains(cls));
      }
      return [];
    }
    findAll(pred, out = []) {
      if (pred(this)) out.push(this);
      for (const child of this.children) {
        if (child && typeof child.findAll === "function") child.findAll(pred, out);
      }
      return out;
    }
  }

  const prevSession = stateMod.session;
  const prevConnected = stateMod.connected;
  globalThis.document = {
    createElement: tag => new MiniEl(tag),
    createElementNS: (_ns, tag) => new MiniEl(tag),
    createDocumentFragment: () => new MiniEl("#fragment"),
    getElementById: () => null,
    querySelector: () => null
  };
  try {
    stateMod.setSession({
      readOnly: false,
      device: { id: "dev-test" },
      capabilities: { queueEdit: true, queueEditRecovery: true, queuedDraftEditing: true, remoteQueue: true }
    });
    stateMod.setConnected(true);

    const queuedArea = new MiniEl("div");
    const sidePane = {
      id: "side-queue-1",
      primaryMain: false,
      disposed: false,
      threadId: "thread-side-q",
      state: {
        thread: {
          id: "thread-side-q",
          backend: "codex",
          status: { type: "active" },
          capabilities: { remoteQueue: true, queueEdit: true },
          queuedMessages: [
            { id: "q-1", text: "第一条侧边排队", clientUserMessageId: "c-1", createdAt: 100 },
            { id: "q-2", text: "第二条已暂停", clientUserMessageId: "c-2", createdAt: 200, manualPaused: true, paused: true }
          ],
          queuedEdits: []
        },
        queueVersion: 1
      },
      isActiveThread: () => true,
      composer: {
        refs: { queuedArea },
        state: { sending: false, stopping: false },
        updateComposer: () => {}
      }
    };

    queueMod.renderQueueArea(queuedArea, sidePane);
    assert.equal(queuedArea.hidden, false);
    assert.equal(queuedArea.findAll(el => el.classList?.contains("queued-header")).length, 0, "侧边排队区不得出现计数头");
    const rows = queuedArea.findAll(el => el.classList?.contains("queued-message"));
    assert.equal(rows.length, 2, "应渲染全部 2 条排队消息");
    const dragHandle0 = rows[0].findAll(el => el.classList?.contains("queued-drag-handle"))[0];
    assert.ok(dragHandle0, "每条侧边排队消息应带左侧拖拽手柄");
    assert.equal(dragHandle0.disabled, false, "2 条可排序排队消息时拖拽手柄应处于可用状态");
    assert.equal(dragHandle0.getAttribute("aria-keyshortcuts"), "ArrowUp ArrowDown");
    assert.equal(rows[0].dataset.reorderable, "true");

    const steerBtn0 = rows[0].findAll(el => el.classList?.contains("queued-steer-button"))[0];
    const steerBtn1 = rows[1].findAll(el => el.classList?.contains("queued-steer-button"))[0];
    assert.equal(steerBtn0?.textContent, "引导", "运行中未暂停项应显示与主会话一致的「引导」按钮");
    assert.equal(steerBtn1?.textContent, "重试", "手动暂停项应与主会话一致显示「重试」按钮（点击走 resumeQueued）");

    const menuBtn0 = rows[0].findAll(el => el.classList?.contains("queued-menu-button"))[0];
    const menuBtn1 = rows[1].findAll(el => el.classList?.contains("queued-menu-button"))[0];
    assert.ok(menuBtn0, "应渲染主会话一致的 ⋯ 更多操作按钮");
    assert.equal(menuBtn0.id, "queued-menu-side-queue-1-q-1", "侧边面板菜单 ID 应带面板前缀防止与主面板撞 ID");
    assert.deepEqual(menuBtn0.menuOptions.map(o => o.label), ["编辑消息", "暂停消息", "删除消息"]);
    assert.equal(menuBtn0.menuOptions[1].disabled, false, "未暂停项菜单中「暂停消息」应可用");
    assert.equal(menuBtn1.menuOptions[1].disabled, true, "已暂停项菜单中「暂停消息」应禁用");
    assert.equal(rows[0].findAll(el => el.classList?.contains("queued-delete")).length, 0, "不再渲染旧侧边独立 X 删除按钮");
    assert.equal(typeof rows[0].oncontextmenu, "function", "侧边排队行应支持右键打开统一操作菜单");

    // 正在侧边面板编辑 q-1 时，侧边排队区隐藏 q-1，保留 q-2
    queueStateMod.setPaneEditingQueuedMessage(sidePane, {
      threadId: "thread-side-q", editId: "edit-side-1", state: "editing", message: { id: "q-1" }
    });
    queueMod.renderQueueArea(queuedArea, sidePane);
    const rowsDuringEdit = queuedArea.findAll(el => el.classList?.contains("queued-message"));
    assert.deepEqual(rowsDuringEdit.map(r => r.dataset.messageId), ["q-2"], "侧边取回编辑中的排队消息应从列表隐藏");
  } finally {
    queueStateMod.clearPaneEditingQueuedMessages();
    stateMod.setSession(prevSession);
    stateMod.setConnected(prevConnected);
    globalThis.document = prevDoc;
  }
});

test("[P2-3] 非主面板仅对明确终态/空闲状态触发轻量重读，且历史指纹一致时跳过 /api/read/history", async () => {
  const [stateMod, modelMod, liveStoreMod, readerMod] = await Promise.all([
    import(new URL("../assets/harness/core/state.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/session-model.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/live-store.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/session-reader.js", import.meta.url).href),
  ]);

  const prevSession = stateMod.session;
  const prevConnected = stateMod.connected;
  const prevDoc = globalThis.document;
  const prevLocation = globalThis.location;
  const prevFetch = globalThis.fetch;
  const prevSessionStorage = globalThis.sessionStorage;
  const prevLocalStorage = globalThis.localStorage;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const makeMemoryStorage = () => {
    const map = new Map();
    return {
      getItem: key => (map.has(String(key)) ? map.get(String(key)) : null),
      setItem: (key, val) => { map.set(String(key), String(val)); },
      removeItem: key => { map.delete(String(key)); },
      clear: () => { map.clear(); },
    };
  };
  globalThis.sessionStorage = makeMemoryStorage();
  globalThis.localStorage = makeMemoryStorage();
  const scope = JSON.stringify(["p2-3-dev", 1]);
  const threadId = "side-p2-3-fp";
  const apiCalls = [];
  let serverFingerprint = {
    latestTurnId: "t1",
    turnCount: 1,
    latestTurnStatus: "completed",
    latestItemCount: 1,
    incompleteItemCount: 0,
    latestItemId: "a1",
  };
  let serverTurns = [{
    id: "t1",
    status: "completed",
    items: [{ id: "a1", type: "agentMessage", status: "completed", text: "首轮回复" }],
  }];

  globalThis.document = { ...(prevDoc || {}), hidden: false };
  globalThis.location = { ...(prevLocation || {}), origin: "http://127.0.0.1:45222", href: "http://127.0.0.1:45222/" };
  globalThis.fetch = async (input) => {
    const pathname = new URL(String(input), "http://127.0.0.1:45222").pathname;
    apiCalls.push(pathname);
    if (pathname === "/api/read/thread") {
      return new Response(JSON.stringify({
        thread: {
          id: threadId,
          backend: "codex",
          viewKind: "side",
          ephemeral: false,
          status: { type: "idle" },
          historyFingerprint: serverFingerprint,
        }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (pathname === "/api/read/history") {
      return new Response(JSON.stringify({
        data: [...serverTurns].reverse(),
        nextCursor: null,
        sideHistoryVersion: 1,
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };

  try {
    stateMod.setSession({ device: { id: "p2-3-dev", createdAtMs: 1 }, capabilities: { serviceSideThreads: true } });
    stateMod.setConnected(true);
    const lc = modelMod.reduceSessionLifecycle(
      modelMod.reduceSessionLifecycle(
        modelMod.createSessionLifecycleState({ ephemeral: false }),
        { type: "THREAD_LOADED", thread: { id: threadId, status: { type: "idle" } }, requestId: 1 }
      ).state,
      { type: "HISTORY_LOADED", latestPage: true }
    ).state;
    const initialTurns = new Map([["t1", structuredClone(serverTurns[0])]]);
    const paneState = {
      threadId,
      thread: { id: threadId, backend: "codex", viewKind: "side", ephemeral: false, status: { type: "idle" } },
      turns: initialTurns,
      transcriptEvents: new Map(),
      turnVersions: new Map(),
      itemVersions: new Map(),
      turnFieldVersions: new Map(),
      partialItems: new Set(),
      sessionPlan: null,
      claudeOrder: null,
      historyCursor: null,
      lifecycle: lc,
      get historyInitialized() { return this.lifecycle.historyFetch.initialized; },
      get historyError() { return this.lifecycle.historyFetch.error; },
      get transcriptChecking() { return this.lifecycle.freshness === "stale"; },
      get threadMissing() { return modelMod.isSessionMissing(this.lifecycle); },
      get threadMissingChecking() { return modelMod.isSessionMissingChecking(this.lifecycle); },
      historyLoading: false,
      historyLoadingOlder: false,
      historyLoadingTurnId: null,
      historyLoadingVersion: -1,
      historyAutoFailed: false,
      latestHistoryReadFailed: false,
      followMessages: true,
      historyScrollTop: 0,
      messageVersion: 1,
      threadReadVersion: 1,
      statusVersion: 0,
      tokenUsageVersion: 0,
      goalVersion: 0,
      queueVersion: 0,
      questionVersion: 0,
      fastModeVersion: 0,
      knownTurnCount: 1,
      sideHistoryVersion: 1,
      pendingRenderDirty: false,
    };
    liveStoreMod.putLiveThreadStore(scope, threadId, {
      thread: paneState.thread,
      turns: initialTurns,
      historyCursor: null,
      knownTurnCount: 1,
      hydrated: true,
      syncState: "live",
      sideHistoryVersion: 1,
    });
    const store = liveStoreMod.getLiveThreadStore(scope, threadId);
    store.hydrated = true;
    store.syncState = "live";
    store.knownTurnCount = 1;

    const loadedThreads = [];
    const readErrors = [];
    const controller = readerMod.createSessionDataController({
      paneId: "side-p2-3",
      paneMode: "side",
      fixedThreadId: threadId,
      ownerScope: scope,
      allowPoll: false,
      recordDiagnostics: false,
      state: paneState,
      getMessagesEl: () => null,
      isDisposed: () => false,
      isVisible: () => true,
      isScopeValid: () => true,
      isActiveThread: () => false,
      onSyncState: () => {},
      onRenderMessages: () => {},
      onScheduleMessages: () => {},
      onStreamItemUpdate: () => {},
      onSyncHistoryButtons: () => {},
      onSyncTabState: () => {},
      onSyncPresence: () => {},
      onReleasePresence: () => {},
      onSyncSubagentMetaBar: () => {},
      onThreadLoaded: thread => loadedThreads.push(thread),
      onThreadReadError: (_tid, err) => { readErrors.push(err); return false; },
      onUpdateComposer: () => {},
      onUpdateContextUsage: () => {},
      onRenderGoalStatus: () => {},
      onRenderQueueArea: () => {},
      onRequestsChanged: () => {},
      onAsyncQuestionsChanged: () => {},
      onScheduledMessagesChanged: () => {},
      onMarkVisibleRead: () => {},
    });

    try {
      // 1) waiting / notLoaded / active / 缺失 status 不得触发任何重读
      controller.handleEvent({ method: "thread/status/changed", params: { threadId, status: { type: "waiting" } } });
      controller.handleEvent({ method: "thread/status/changed", params: { threadId, status: { type: "notLoaded" } } });
      controller.handleEvent({ method: "thread/status/changed", params: { threadId, status: { type: "active" } } });
      controller.handleEvent({ method: "thread/status/changed", params: { threadId } });
      await new Promise(resolve => prevSetTimeout(resolve, 260));
      assert.deepEqual(apiCalls, [], `waiting/notLoaded/active/缺失状态不得触发重读，实得：${JSON.stringify(apiCalls)}`);

      // 2) idle 状态与 turn/completed 在 historyFingerprint 与本地一致时，只发 /api/read/thread，跳过 /api/read/history
      controller.handleEvent({ method: "thread/status/changed", params: { threadId, status: { type: "idle" } } });
      await new Promise(resolve => prevSetTimeout(resolve, 260));
      assert.deepEqual(readErrors.map(e => String(e)), [], `步骤 2 不应发生读取错误：${readErrors.map(e => e?.stack || String(e)).join("\n")}`);
      assert.equal(loadedThreads.length, 1, "步骤 2 应实际完成 /api/read/thread 并触发 onThreadLoaded");
      assert.deepEqual(apiCalls, ["/api/read/thread"], `指纹新鲜时应只查 /api/read/thread 而跳过 /api/read/history，实得：${JSON.stringify(apiCalls)}`);

      apiCalls.length = 0;
      controller.handleEvent({ method: "turn/completed", params: { threadId, turn: { id: "t1", status: "completed" } } });
      await new Promise(resolve => prevSetTimeout(resolve, 260));
      assert.equal(loadedThreads.length, 2, "turn/completed 在指纹一致时也应完成 /api/read/thread");
      assert.deepEqual(apiCalls, ["/api/read/thread"], `turn/completed 指纹新鲜时应跳过 /api/read/history，实得：${JSON.stringify(apiCalls)}`);

      // 3) 当服务端 historyFingerprint 发生变化（新轮次未同步）时，须自动补读 /api/read/history
      apiCalls.length = 0;
      serverTurns = [
        serverTurns[0],
        { id: "t2", status: "completed", items: [{ id: "a2", type: "agentMessage", status: "completed", text: "补拉回复" }] },
      ];
      serverFingerprint = {
        latestTurnId: "t2",
        turnCount: 2,
        latestTurnStatus: "completed",
        latestItemCount: 1,
        incompleteItemCount: 0,
        latestItemId: "a2",
      };
      controller.handleEvent({ method: "thread/status/changed", params: { threadId, status: { type: "completed" } } });
      await new Promise(resolve => prevSetTimeout(resolve, 260));
      assert.deepEqual(readErrors.map(e => String(e)), [], `步骤 3 不应发生读取错误：${readErrors.map(e => e?.stack || String(e)).join("\n")}`);
      assert.equal(loadedThreads.length, 3, "步骤 3 应完成 /api/read/thread 并触发 onThreadLoaded");
      assert.deepEqual(apiCalls, ["/api/read/thread", "/api/read/history"],
        `指纹失配时必须先查 /api/read/thread 再补读 /api/read/history，实得：${JSON.stringify(apiCalls)}`);
      assert.ok(paneState.turns.has("t2"), "补读 /api/read/history 后应将新轮次 t2 合并入面板状态");
    } finally {
      controller.dispose();
    }
  } finally {
    liveStoreMod.clearLiveThreadStores(scope);
    stateMod.setSession(prevSession);
    stateMod.setConnected(prevConnected);
    globalThis.document = prevDoc;
    globalThis.location = prevLocation;
    globalThis.fetch = prevFetch;
    globalThis.sessionStorage = prevSessionStorage;
    globalThis.localStorage = prevLocalStorage;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
  }
});


