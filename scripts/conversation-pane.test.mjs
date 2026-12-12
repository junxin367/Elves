import test from "node:test";
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateNoLegacyIframeSideThread, validateSingleSourceMainSessionBoundary } from "./check-harness-assets.mjs";
import { loadHarnessCss } from "./harness-css-helper.mjs";
import { createHarnessModuleLoader, withHarnessMocks } from "./harness-esm-loader.mjs";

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
    dispatchEvent() {
      return true;
    },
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
    dispatchEvent() {
      return true;
    },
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
const { setDiagnosticSink } = await import("../assets/harness/diagnostics.js");
const { clearLiveThreadStores, getLiveThreadStore, pruneLiveThreadStores, putLiveThreadStore } = await import(
  "../assets/harness/features/conversation/live-store.js"
);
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
const { registerActivityMap, unregisterActivityMap } = await import("../assets/harness/features/messages/activity-state.js");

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
    handleEvent: ev => calls.push(["event", ev]),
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
    assert.deepEqual(
      getConversationPanesForThread("side-a").map(p => p.id),
      ["pane-1", "pane-3"],
    );
    assert.deepEqual(
      getConversationPanesForThread("agent-a").map(p => p.id),
      ["pane-2"],
    );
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
      const result = dispatchToSubscribedPanes(
        "side-a",
        pane => {
          if (pane.id === "pane-1") throw new Error("mock error");
          siblingReached = pane.id === "pane-3";
        },
        { eventName: "test.broadcast" },
      );
      assert.equal(siblingReached, true);
      assert.equal(result.errors.length, 1);
      assert.equal(getPaneDispatchErrors().length, 1);
      assert.equal(getPaneDispatchErrors()[0].event, "test.broadcast");
      assert.equal(getPaneDispatchErrors()[0].paneId, "pane-1");
      assert.ok(
        diagEvents.some(e => e.name === "pane.handler.error" && e.fields.threadId === "side-a"),
        "处理器异常必须同步写入 recordDiagnostic 诊断记录",
      );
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
    assert.deepEqual(
      p1.calls.find(([type]) => type === "presence"),
      ["presence", true],
    );

    // 卸载后自动清空焦点和索引
    unregisterConversationPane(p1);
    assert.equal(getFocusedConversationPane(), null);
    assert.deepEqual(
      getConversationPanesForThread("side-a").map(p => p.id),
      ["pane-3"],
    );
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
  globalThis.requestAnimationFrame = fn => {
    rafCallback = fn;
    return 1;
  };
  globalThis.cancelAnimationFrame = () => {
    rafCallback = null;
  };

  const mainDirty = [];
  const pane1Dirty = [];
  const pane2Dirty = [];
  try {
    clearStreamPacer();
    installStreamPacer({ onTick: keys => mainDirty.push(...keys) });
    registerStreamPacerListener("p1", keys => pane1Dirty.push(...keys));
    registerStreamPacerListener("p2", keys => pane2Dirty.push(...keys));

    // 主会话与两个面板分别打底同一 turnId/itemId（不同前缀）
    seedStreamPacerFromTurns([
      { id: "t1", status: "inProgress", items: [{ id: "m1", type: "agentMessage", status: "inProgress", text: "主正文" }] },
    ]);
    seedStreamPacerFromTurns(
      [{ id: "t1", status: "inProgress", items: [{ id: "m1", type: "agentMessage", status: "inProgress", text: "侧边一" }] }],
      "pane:p1:",
    );
    seedStreamPacerFromTurns(
      [{ id: "t1", status: "inProgress", items: [{ id: "m1", type: "agentMessage", status: "inProgress", text: "侧边二" }] }],
      "pane:p2:",
    );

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
  // 前端全仓 assets/harness 静态扫描已统一收口至 scripts/check-harness-assets.mjs 的 validateNoLegacyIframeSideThread，
  // 此处自检规则本身对违规符号与正常源码的判定精度，不在测试运行时读取 assets/harness JS 源码。
  assert.equal(validateNoLegacyIframeSideThread(new Map([["features/demo.js", "const x = '/side-thread';"]])).length, 1);
  assert.equal(validateNoLegacyIframeSideThread(new Map([["features/demo.js", "mountWorkspaceSideThread()"]])).length, 1);
  assert.deepEqual(validateNoLegacyIframeSideThread(new Map([["features/demo.js", "export const ok = true;"]])), []);

  const [libRs, httpApiRs, elvesAssetsRs, desktopRs] = await Promise.all([
    readFile(path.join(repoRoot, "crates/elves-harness/src/lib.rs"), "utf8"),
    readFile(path.join(repoRoot, "crates/elves-harness/src/http_api.rs"), "utf8"),
    readFile(path.join(repoRoot, "crates/elves-assets/src/lib.rs"), "utf8"),
    readFile(path.join(repoRoot, "apps/elves/src-tauri/src/desktop.rs"), "utf8"),
  ]);

  // 已归零移除旧版平行副本 pane-composer.js
  await assert.rejects(
    access(path.join(repoRoot, "assets/harness/features/conversation/pane-composer.js")),
    "旧版平行副本 pane-composer.js 必须彻底归零移除",
  );

  // M2 单实现行为不变量：createComposerDom 仅在 semanticIds: true 时挂设主面板语义 #id，
  // 侧边面板（semanticIds: false）整棵 DOM 树零主会话全局 #id，防止多面板冲突。
  function makeTreeEl(tag = "div") {
    const el = {
      tagName: String(tag || "div").toUpperCase(),
      nodeType: 1,
      id: "",
      className: "",
      type: "",
      name: "",
      value: "",
      hidden: false,
      disabled: false,
      tabIndex: 0,
      textContent: "",
      innerHTML: "",
      title: "",
      dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      attributes: new Map(),
      children: [],
      parentElement: null,
      isConnected: true,
      classList: {
        add(...names) {
          const s = new Set(el.className.split(/\s+/).filter(Boolean));
          for (const n of names) if (n) s.add(n);
          el.className = [...s].join(" ");
        },
        remove(...names) {
          const s = new Set(el.className.split(/\s+/).filter(Boolean));
          for (const n of names) s.delete(n);
          el.className = [...s].join(" ");
        },
        toggle(n, force) {
          const s = new Set(el.className.split(/\s+/).filter(Boolean));
          const next = force === undefined ? !s.has(n) : Boolean(force);
          if (next) s.add(n);
          else s.delete(n);
          el.className = [...s].join(" ");
          return next;
        },
        contains(n) {
          return el.className.split(/\s+/).includes(n);
        },
      },
      setAttribute(k, v) {
        this.attributes.set(k, String(v));
        if (k === "id") this.id = String(v);
      },
      getAttribute(k) {
        return this.attributes.get(k) ?? null;
      },
      removeAttribute(k) {
        this.attributes.delete(k);
        if (k === "id") this.id = "";
      },
      addEventListener() {},
      removeEventListener() {},
      append(...nodes) {
        for (const n of nodes) {
          if (!n || typeof n !== "object") continue;
          n.parentElement = this;
          this.children.push(n);
        }
      },
      appendChild(n) {
        this.append(n);
        return n;
      },
      replaceChildren(...nodes) {
        this.children = [];
        this.append(...nodes);
      },
      remove() {},
      contains(target) {
        if (target === this) return true;
        return this.children.some(c => typeof c.contains === "function" && c.contains(target));
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      },
      querySelectorAll(sel) {
        const out = [];
        const match = node => {
          if (!node || node.nodeType !== 1) return false;
          if (sel.startsWith(".")) return node.className.split(/\s+/).includes(sel.slice(1));
          if (sel.startsWith("#")) return node.id === sel.slice(1);
          return node.tagName.toLowerCase() === sel.toLowerCase();
        };
        const walkNode = node => {
          for (const c of node.children || []) {
            if (match(c)) out.push(c);
            walkNode(c);
          }
        };
        walkNode(this);
        return out;
      },
    };
    return el;
  }
  const collectIds = root => {
    const ids = new Set();
    const visit = node => {
      if (!node || typeof node !== "object") return;
      if (node.id) ids.add(node.id);
      for (const c of node.children || []) visit(c);
    };
    visit(root);
    return ids;
  };
  const globalSemanticIds = [
    "prompt",
    "composer",
    "model-button",
    "model-settings",
    "skill-menu",
    "send",
    "session-metrics",
    "context-info",
    "approval-area",
    "queued-area",
    "scheduled-area",
    "goal-area",
    "pending-area",
  ];
  const prevDocForTree = globalThis.document;
  try {
    globalThis.document = {
      ...prevDocForTree,
      createElement: tag => makeTreeEl(tag),
      createElementNS: (_ns, tag) => makeTreeEl(tag),
      createTextNode: text => ({ nodeType: 3, textContent: String(text || ""), children: [] }),
      createDocumentFragment: () => makeTreeEl("fragment"),
    };
    const [composerDomMod, rulesMod, paneMod] = await Promise.all([
      import("../assets/harness/features/composer/composer-dom.js"),
      import("../assets/harness/features/composer/composer-rules.js"),
      import("../assets/harness/features/conversation/conversation-pane.js"),
    ]);
    const sideResult = composerDomMod.createComposerDom({
      pane: { id: "side-dom-1", root: makeTreeEl("div") },
      capabilities: { allowCreating: false, queuedEdit: true, skills: true, permissions: true },
      semanticIds: false,
    });
    const sideIds = collectIds(sideResult.refs.composerArea);
    for (const forbiddenId of globalSemanticIds) {
      assert.equal(sideIds.has(forbiddenId), false, `createComposerDom(semanticIds:false) 不得分配主会话全局 #${forbiddenId}`);
    }
    const mainResult = composerDomMod.createComposerDom({
      pane: { id: "main-dom-1", root: makeTreeEl("div") },
      capabilities: { allowCreating: true, queuedEdit: true, skills: true, permissions: true },
      semanticIds: true,
    });
    const mainIds = collectIds(mainResult.refs.composerArea);
    assert.equal(mainIds.has("composer"), true, "semanticIds:true 必须分配 #composer");
    assert.equal(mainIds.has("prompt"), true, "semanticIds:true 必须分配 #prompt");

    // composer-rules 统一区分持久侧边与临时侧边
    assert.equal(typeof rulesMod.isPersistentSideThread, "function");
    assert.equal(rulesMod.isPersistentSideThread({ id: "t-p", side: { persistent: true }, ephemeral: false }), true);
    assert.equal(rulesMod.isPersistentSideThread({ id: "t-e", ephemeral: true }), false);

    // ConversationPane 实例化行为契约：硬绑定 fixedThreadId、不改 location.hash、
    // 冷加载渲染 .conversation-pane-skeleton、只读 subagent 保留 .conversation-pane-meta，
    // 且返回实例完整实现 pane-registry 广播所需全部钩子与 isVisible()。
    const prevHash = globalThis.window.location.hash;
    const subContainer = makeTreeEl("div");
    const subPane = paneMod.createSessionPanel({
      container: subContainer,
      mode: "subagent",
      threadId: "t-sub-invariant",
      initialTitle: "子代理只读测试",
    });
    try {
      assert.equal(globalThis.window.location.hash, prevHash, "ConversationPane 不得读写全局 location.hash");
      assert.equal(subPane.threadId, "t-sub-invariant");
      assert.ok(subContainer.querySelector(".conversation-pane-meta"), "只读子智能体必须保留 36px 单行元信息条");
      const requiredRegistryHooks = [
        "closeMenus",
        "refitMenus",
        "handleMarkdownRefresh",
        "handleModelsUpdated",
        "handleSkillsUpdated",
        "handleReceiptChanged",
        "handleApprovalChanged",
        "handleCompactionChanged",
        "handleLayoutChanged",
        "syncPresence",
        "handleEvent",
        "isVisible",
        "setVisible",
        "setConnection",
        "dispose",
      ];
      for (const hook of requiredRegistryHooks) {
        assert.equal(typeof subPane[hook], "function", `createSessionPanel() 返回实例必须实现 pane.${hook}()`);
      }
      assert.ok(
        subPane.root.querySelector(".conversation-pane-skeleton") ||
          subContainer.querySelector(".conversation-pane-skeleton") ||
          typeof subPane.renderMessages === "function",
        "冷加载面板必须支持骨架屏或消息渲染",
      );
    } finally {
      subPane.dispose({ sync: false });
    }
  } finally {
    globalThis.document = prevDocForTree;
  }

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
    registerStreamPacerListener("r7", dirtyKeys => {
      sideReceived.push(...(dirtyKeys || []));
    });
    const mainFull = "主会话首段。" + "主会话流式新增内容。".repeat(8);
    const sideFull = "侧边首段。" + "侧边流式新增内容。".repeat(8);
    syncStreamText("main:r7", "主会话首段。", { running: true });
    syncStreamText("main:r7", mainFull, { running: true });
    syncStreamText("pane:r7:t1:m1", "侧边首段。", { running: true });
    syncStreamText("pane:r7:t1:m1", sideFull, { running: true });

    assert.equal(flushMainStreamPacer(), true);
    assert.equal(sideReceived.length, 0, "flushMainStreamPacer 不得广播到侧边监听器");
    assert.equal(syncStreamText("main:r7", mainFull, { running: true }).text, mainFull, "主会话条目应被冲刷到位");
    assert.ok(
      syncStreamText("pane:r7:t1:m1", sideFull, { running: true }).text.length < sideFull.length,
      "侧边面板流式推进不得被主会话 flushMainStreamPacer 打断",
    );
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
    overlayMod,
    modelMod,
    liveIngestMod,
    approvalReqMod,
    approvalStateMod,
    compactionMod,
    sentDisplayMod,
    skillsMod,
    capMod,
    attachmentsMod,
    stateMod,
    liveStoreMod,
  ] = await Promise.all([
    import("../assets/harness/core/overlay-coordinator.js"),
    import("../assets/harness/features/conversation/session-model.js"),
    import("../assets/harness/features/conversation/live-ingest.js"),
    import("../assets/harness/features/approval-requests.js"),
    import("../assets/harness/features/approval-state.js"),
    import("../assets/harness/features/conversation/compaction.js"),
    import("../assets/harness/features/queue/sent-display.js"),
    import("../assets/harness/features/composer/skills.js"),
    import("../assets/harness/features/session/capabilities.js"),
    import("../assets/harness/attachments.js"),
    import("../assets/harness/core/state.js"),
    import("../assets/harness/features/conversation/live-store.js"),
  ]);

  // 1) OverlayCoordinator 统一浮层常量与导出
  assert.equal(overlayMod.WORKSPACE_READER_SELECTOR, ".workspace-reader");
  assert.equal(typeof overlayMod.dismissOverlaysOutside, "function");
  assert.equal(typeof overlayMod.dismissUnfocusedOverlays, "function");
  assert.equal(typeof overlayMod.handleOverlayEscape, "function");

  // 2) SessionModel 权威生命周期、侧边回收与同线程订阅广播导出契约
  assert.equal(typeof modelMod.reduceSessionLifecycle, "function");
  assert.equal(typeof modelMod.applySideIdleReleasedToThread, "function");
  assert.equal(typeof modelMod.subscribeSessionStore, "function");
  assert.equal(typeof modelMod.publishSessionStoreUpdate, "function");
  assert.equal(typeof modelMod.reconcileThreadReadSnapshot, "function");
  assert.equal(typeof modelMod.resolveSessionBodyPlaceholder, "function");
  assert.equal(typeof modelMod.isSessionReadOnlyByLifecycle, "function");

  // 2.1) live-ingest 复用 session-model 单源判定持久/临时侧边回收
  const prevSession = stateMod.session;
  const scope = "contract-scope-1";
  try {
    stateMod.setSession({ device: { id: scope }, capabilities: { sideThreads: true } });
    const sideStore = liveStoreMod.putLiveThreadStore(scope, "t-side-idle", {
      thread: { id: "t-side-idle", ephemeral: true, status: { type: "active" } },
      turns: new Map(),
      active: true,
    });
    liveIngestMod.ingestBackgroundThreadEvent(
      scope,
      { method: "remote/sideIdleReleased" },
      { threadId: "t-side-idle", ephemeral: true, reason: "idle" },
      { selectedId: "other-main", allowSelected: false },
    );
    assert.equal(sideStore.active, false, "临时侧边收到 remote/sideIdleReleased 必须置 active=false");
    assert.equal(sideStore.syncState, "stale", "收到 remote/sideIdleReleased 必须标 syncState=stale");
    assert.equal(
      sideStore.thread.sideLifecycle?.expired === true || sideStore.thread.status?.type !== "active",
      true,
      "临时侧边收到 remote/sideIdleReleased 必须经 session-model 单源更新为非活动/过期态",
    );

    // 2.2) SessionModel 订阅者广播：publishSessionStoreUpdate 真实触达同线程其他订阅者并跳过源面板
    const updates = [];
    const unsub = modelMod.subscribeSessionStore(scope, "t-sub-broadcast", "pane-B", payload => updates.push(payload));
    try {
      modelMod.publishSessionStoreUpdate(scope, "t-sub-broadcast", "pane-A", "read-sync");
      assert.equal(updates.length, 1);
      assert.equal(updates[0].sourceOwnerId, "pane-A");
      assert.equal(updates[0].reason, "read-sync");
    } finally {
      unsub();
    }

    // 3) 审批、压缩、草稿、能力与媒体模块的真实行为与导出契约
    assert.equal(typeof approvalReqMod.syncAsyncQuestionsInBlockingState, "function");
    assert.equal(typeof approvalReqMod.mergeBlockingRequestsRead, "function");
    const qState = approvalStateMod.blockingRequestState("t-async-q");
    qState.requests = [
      { id: "blk-keep", method: "item/commandExecution/requestApproval" },
      { id: "q-old", method: "remote/requestUserInputAsync" },
    ];
    approvalReqMod.syncAsyncQuestionsInBlockingState("t-async-q", [{ id: "q-new", method: "remote/requestUserInputAsync" }]);
    assert.deepEqual(
      qState.requests.map(r => r.id),
      ["blk-keep", "q-new"],
      "syncAsyncQuestionsInBlockingState 必须原子替换异步提问并保留阻塞审批",
    );

    // approval-state.observeApprovalCommands 在真实容器上挂设 _approvalCommandResizeObserver
    const prevRO = globalThis.ResizeObserver;
    try {
      globalThis.ResizeObserver = class {
        observe() {}
        disconnect() {
          this.disconnected = true;
        }
      };
      const fakePreview = {
        classList: { contains: () => true },
        querySelector: sel => (sel === "code" ? { parentElement: fakePreview, scrollHeight: 80, clientHeight: 40 } : { hidden: true }),
      };
      const fakeRoot = {
        querySelectorAll: sel => (sel === ".approval-command-preview" ? [fakePreview] : []),
      };
      approvalStateMod.observeApprovalCommands(fakeRoot);
      assert.ok(fakeRoot._approvalCommandResizeObserver, "observeApprovalCommands 必须挂设 root._approvalCommandResizeObserver");
      approvalStateMod.disconnectApprovalResizeObserver(fakeRoot);
    } finally {
      globalThis.ResizeObserver = prevRO;
    }

    // compaction / skills / attachments / sent-display / capabilities 导出与行为校验
    assert.equal(typeof compactionMod.compactContextForThread, "function");
    assert.equal(typeof compactionMod.manuallyUnlockCompaction, "function");
    assert.equal(typeof skillsMod.loadPaneSkillChoices, "function");
    assert.equal(typeof attachmentsMod.setVideoPreviewObserver, "function");
    assert.equal(typeof sentDisplayMod.reconcileConfirmedInputOrder, "function");
    const changed = sentDisplayMod.reconcileConfirmedInputOrder(
      { id: "turn-1", items: [{ id: "u-1", type: "userMessage", content: [] }] },
      [{ id: "u-1", type: "userMessage", content: [] }],
      "t-explicit-id",
    );
    assert.equal(typeof changed, "boolean", "reconcileConfirmedInputOrder 必须返回 boolean 变更标志");
    const missingPane = makeFakePane("pane-missing-cap", "t-missing-cap", "side");
    missingPane.state = { threadMissing: true };
    registerConversationPane(missingPane);
    try {
      assert.equal(
        capMod.threadReadOnly("t-missing-cap"),
        true,
        "capabilities.threadReadOnly 在对应面板 state.threadMissing === true 时必须判定只读",
      );
    } finally {
      unregisterConversationPane(missingPane);
    }

    // 4) 宿主桥接隔离行为校验（thread-deletion -> sessionTools.removeThreadContext，lifecycle -> dispose / visibility / abort）
    const regModForContract = await import("../assets/harness/core/pane-registry.js");
    const actionsModForContract = await import("../assets/harness/core/actions.js");
    const noopActions = Object.fromEntries(
      Object.entries(actionsModForContract).map(([k, v]) => [k, typeof v === "function" ? () => {} : v]),
    );
    const shellStateMod = await import("../assets/harness/features/shell-state.js");
    const deletedContexts = [];
    await withHarnessMocks(
      {
        "core/state.js": {
          ...stateMod,
          session: { device: { id: scope } },
          readScope: null,
          threadDisplays: new Map(),
          threadDeletions: new Map(),
          setThreadDeletion() {},
        },
        "features/shell-state.js": {
          ...shellStateMod,
          sessionMenu: { removeThread() {} },
          sessionTools: { removeThreadContext: id => deletedContexts.push(id) },
        },
        "core/actions.js": noopActions,
        "core/pane-registry.js": {
          ...regModForContract,
          readMainSessionState: () => ({ selectedId: null }),
          getMainConversationPane: () => null,
        },
        "features/conversation/live-store.js": { ...liveStoreMod, removeLiveThreadStore() {} },
        "features/queue/sent-display.js": { ...sentDisplayMod, clearSentMessageDisplays() {} },
        "features/session/capabilities.js": { ...capMod, privateInputScope: () => scope },
        "cache.js": { transcriptCache: { remove() {} } },
        "read-cache.js": { readCache: { remove: async () => {} } },
      },
      async loader => {
        const delMod = await loader.importModule("features/sidebar/thread-deletion.js");
        delMod.applyThreadDeletion("t-del-1", scope);
        assert.deepEqual(deletedContexts, ["t-del-1"], "删除会话时必须通知 sessionTools.removeThreadContext(id)");
      },
    );

    const isolatedStateMock = Object.fromEntries(
      Object.entries(stateMod).map(([k, v]) => [k, /^set[A-Z]/.test(k) && typeof v === "function" ? () => {} : v]),
    );
    const lifecycleCalls = [];
    const apiModForContract = await import("../assets/harness/features/api.js");
    await withHarnessMocks(
      {
        "core/state.js": {
          ...isolatedStateMock,
          session: { device: { id: scope } },
          stream: { close: () => lifecycleCalls.push("stream.close") },
          setSession: v => lifecycleCalls.push(["setSession", v]),
          setSidebar: v => lifecycleCalls.push(["setSidebar", v]),
          setStream: v => lifecycleCalls.push(["setStream", v]),
          setPageLeaving: v => lifecycleCalls.push(["setPageLeaving", v]),
          getPageLeaving: () => false,
          connecting: false,
        },
        "features/shell-state.js": {
          ...shellStateMod,
          sessionMenu: { close() {} },
          sessionTools: { dispose: opts => lifecycleCalls.push(["sessionTools.dispose", opts]) },
          setSessionTools: v => lifecycleCalls.push(["setSessionTools", v]),
        },
        "core/actions.js": noopActions,
        "core/pane-registry.js": {
          ...regModForContract,
          getMainConversationPane: () => ({
            clearBinding: opts => lifecycleCalls.push(["main.clearBinding", opts]),
            syncHistoryButtons: () => {},
            abortReads: () => {},
          }),
          disposeAllConversationPanes: opts => lifecycleCalls.push(["disposeAllPanes", opts]),
          notifySidePanesVisibilityChanged: v => lifecycleCalls.push(["notifySideVisible", v]),
          abortAllPaneReads: reason => lifecycleCalls.push(["abortAllPaneReads", reason]),
        },
        "features/api.js": {
          ...apiModForContract,
          api: async () => {
            throw new Error("stop-after-cleanup");
          },
        },
      },
      async loader => {
        const lcMod = await loader.importModule("features/session/lifecycle.js");
        lcMod.suspendPage();
        assert.ok(
          lifecycleCalls.some(c => Array.isArray(c) && c[0] === "notifySideVisible" && c[1] === false),
          "suspendPage 必须调用 notifySidePanesVisibilityChanged(false)",
        );
        assert.ok(
          lifecycleCalls.some(c => Array.isArray(c) && c[0] === "abortAllPaneReads"),
          "suspendPage 必须中止在途面板读取",
        );
      },
    );
  } finally {
    liveStoreMod.clearLiveThreadStores(scope);
    stateMod.setSession(prevSession);
  }

  // 5) 关键样式与队列单源不变量
  const css = loadHarnessCss();
  assert.equal(
    css.findRules(/\.conversation-pane--side\s+\.(?:queued-header|queued-message-body|queued-message-actions|queued-delete)\b/).length,
    0,
    "侧边会话排队区不得残留旧简化排队样式选择器",
  );
  const skeletonLineDecls = css.getDeclarations(".conversation-pane-skeleton-line", { media: null });
  assert.equal(skeletonLineDecls.get("display"), "block");
  assert.equal(skeletonLineDecls.get("height"), "13px");
  assert.equal(skeletonLineDecls.get("border-radius"), "6px");
  assert.equal(css.hasAnyDeclaration(".conversation-pane--side .approval-area", "padding"), false, "侧边会话审批区不得单独覆盖 padding");
});

test("[B1] 生产入口与主会话单向写边界：shell.js 挂载主面板且 features/ 零直调 core/state.js 写接口", async () => {
  // 1) 运行时行为验证：直接加载真实 features/shell.js 执行 shell()，验证生产入口以 mode: "main" 与 registerAsMain: true 挂载主面板。
  const [domMod, stateMod, paneMod, openInMod, navMod] = await Promise.all([
    import("../assets/harness/ui/dom.js"),
    import("../assets/harness/core/state.js"),
    import("../assets/harness/features/conversation/conversation-pane.js"),
    import("../assets/harness/features/session/open-in.js"),
    import("../assets/harness/features/main-navigation.js"),
  ]);
  const domNodes = new Map();
  const makeShellEl = () => ({
    innerHTML: "",
    textContent: "",
    hidden: false,
    disabled: false,
    dataset: {},
    style: {},
    children: [],
    append(...items) {
      this.children.push(...items);
    },
    replaceChildren(...items) {
      this.children = [...items];
    },
    addEventListener() {},
    removeEventListener() {},
    setAttribute() {},
    getAttribute: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  });
  const fakeApp = makeShellEl();
  const CAPTURED = Symbol("captured-main-panel");
  let capturedPanelOpts = null;
  const prevCreateElementNS = globalThis.document.createElementNS;
  globalThis.document.createElementNS = () => makeShellEl();
  try {
    await withHarnessMocks(
      {
        "ui/dom.js": {
          ...domMod,
          $: sel => {
            if (!domNodes.has(sel)) domNodes.set(sel, makeShellEl());
            return domNodes.get(sel);
          },
        },
        "core/state.js": {
          ...stateMod,
          app: fakeApp,
        },
        "features/main-navigation.js": {
          ...navMod,
          disposeMainNavigation() {},
        },
        "features/session/open-in.js": {
          ...openInMod,
          mountWorkspaceOpenIn: () => ({ dispose() {}, updateContext() {} }),
        },
        "features/conversation/conversation-pane.js": {
          ...paneMod,
          createSessionPanel: opts => {
            capturedPanelOpts = opts;
            throw CAPTURED;
          },
        },
      },
      async loader => {
        const { shell } = await loader.importModule("features/shell.js");
        try {
          shell();
        } catch (err) {
          if (err !== CAPTURED) throw err;
        }
      },
    );
  } finally {
    if (prevCreateElementNS === undefined) delete globalThis.document.createElementNS;
    else globalThis.document.createElementNS = prevCreateElementNS;
  }
  assert.ok(capturedPanelOpts, "shell.js 生产入口必须调用 createSessionPanel 挂载主面板");
  assert.equal(capturedPanelOpts.mode, "main", "shell.js 挂载的主面板必须为 mode: 'main'");
  assert.equal(capturedPanelOpts.registerAsMain, true, "shell.js 挂载的主面板必须声明 registerAsMain: true");
  assert.equal(typeof capturedPanelOpts.mountComposer, "function", "shell.js 必须为 mainPane 注入统一 mountComposer");

  // 2) core/state.js 运行时导出边界：不得再导出已迁移至主面板的旧主会话写接口或状态字段。
  for (const forbiddenExport of [
    "selectedId",
    "thread",
    "turns",
    "creating",
    "selectionVersion",
    "selectionToken",
    "setSelectedId",
    "setThread",
    "setTurns",
    "setSelectionVersion",
    "setSelectionToken",
    "setCreating",
  ]) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(stateMod, forbiddenExport),
      false,
      `core/state.js 不得重新导出主会话独占状态或写接口 ${forbiddenExport}`,
    );
  }

  // 3) 静态全仓架构边界由 scripts/check-harness-assets.mjs 的 validateSingleSourceMainSessionBoundary 守护；
  //    此处自检规则对违规写入、越界导入及已删桥接文件的拦截能力。
  assert.equal(validateSingleSourceMainSessionBoundary(new Map([["features/x.js", "readMainSessionState().selectedId = 'a';"]])).length, 1);
  assert.equal(
    validateSingleSourceMainSessionBoundary(new Map([["features/x.js", 'import { setSelectedId } from "../core/state.js";']])).length,
    1,
  );
  assert.equal(
    validateSingleSourceMainSessionBoundary(new Map([["features/shell.js", 'import { thread } from "../core/state.js";']])).length,
    1,
  );
  assert.deepEqual(
    validateSingleSourceMainSessionBoundary(new Map([["features/shell.js", 'import { app, session } from "../core/state.js";']])),
    [],
  );
  await assert.rejects(
    access(path.join(repoRoot, "assets/harness/core/main-session-bridge.js")),
    "M3 必须彻底删除 core/main-session-bridge.js",
  );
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
      turns: new Map(),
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
    },
  };

  registry.registerMainConversationPane(fakeMainPane);
  try {
    assert.equal("selectedId" in stateMod, false, "M1 后 core/state.js 不得再导出 selectedId 全局变量");
    assert.equal("setSelectedId" in stateMod, false, "M1 后 core/state.js 不得再导出 setSelectedId 写接口");
    assert.equal(registry.getMainConversationPane(), fakeMainPane);
    const b1 = registry
      .getMainConversationPane()
      .rebind({ threadId: "side-shared-1", creating: false, initialThread: { id: "side-shared-1", title: "共享侧边" } });
    assert.equal(b1.bindingEpoch, 11);
    assert.equal(registry.readMainSessionState().selectedId, "side-shared-1", "主面板 rebind 后只读视图必须直接反映 selectedId");
    assert.equal(
      registry.readMainSessionState().selectionVersion,
      11,
      "主面板 rebind 后只读视图必须直接反映 selectionVersion=bindingEpoch",
    );
    assert.equal(registry.readMainSessionState().thread?.title, "共享侧边");
    assert.equal(registry.isProtectedLiveThread("side-shared-1"), true, "主面板绑定线程必须自动进入 liveStore 保护集");
    assert.equal(registry.getSideConversationPanes().includes(fakeMainPane), false, "主面板独立占位，不与侧边集合混淆");
    assert.deepEqual(
      getSubscribedConversationPanes("side-shared-1").map(p => p.id),
      ["main-b1-test"],
      "B2 统一订阅查询应自动包含绑定该线程的主面板",
    );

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
    putLiveThreadStore(
      scope,
      "side-shared-1",
      {
        thread: { id: "side-shared-1", title: "共享侧边", status: { type: "active" } },
        turns: new Map([
          ["turn-1", { id: "turn-1", status: "inProgress", items: [{ id: "m1", type: "agentMessage", status: "inProgress", text: "旧" }] }],
        ]),
        syncState: "live",
        hydrated: true,
      },
      { protectedThreadId: "side-shared-1" },
    );
    assert.equal(
      ingestBackgroundThreadEvent(
        scope,
        { method: "item/agentMessage/delta" },
        {
          threadId: "side-shared-1",
          turnId: "turn-1",
          itemId: "m1",
          delta: "新片段",
        },
        { selectedId: "side-shared-1" },
      ),
      false,
      "默认保持兼容：未传 allowSelected 时忽略 selectedId",
    );
    assert.equal(
      Boolean(
        ingestBackgroundThreadEvent(
          scope,
          { method: "item/agentMessage/delta" },
          {
            threadId: "side-shared-1",
            turnId: "turn-1",
            itemId: "m1",
            delta: "新片段",
          },
          { selectedId: "side-shared-1", allowSelected: true },
        ),
      ),
      true,
      "传 allowSelected: true 时必须同步写入主会话选中线程的 liveStore",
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
  const { clearSessionSubscriberErrors, getSessionSubscriberErrors, publishSessionStoreUpdate, subscribeSessionStore } = await import(
    "../assets/harness/features/conversation/session-model.js"
  );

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
    assert.deepEqual(
      first.deliveredPanes.map(p => p.id),
      ["main-b2-1", "side-b2-1"],
    );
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
      assert.ok(
        diagEntries.some(e => e.name === "session_model.subscriber.error" && e.fields.threadId === "thread-shared"),
        "session-model 订阅者异常必须写入 recordDiagnostic",
      );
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
    const turns = new Map([
      [
        "turn-0",
        { id: "turn-0", status: "completed", items: [{ id: "u-0", type: "userMessage", content: [{ type: "text", text: "历史提问" }] }] },
      ],
    ]);

    // 约束 2：发送中（仅 rememberSendDisplay，尚未收到成功回执）不得提前插入会话正文
    const payloadA = { threadId, clientUserMessageId: "client-b3-1", prompt: "第一条直发" };
    sentDisplay.rememberSendDisplay(payloadA, turns);
    const whileSending = sentDisplay.withSentMessageDisplays([...turns.values()], threadId);
    assert.equal(
      whileSending.flatMap(t => t.items).some(i => i.clientId === "client-b3-1"),
      false,
      "发送中未获成功回执的消息不得提前插入会话正文",
    );

    // 约束 2：服务端返回仅确认入队（queued: true / deliveryState: 'queued' / queuedMessages）不得插入正文
    const queuedConfirmed = sentDisplay.confirmSendDisplay(
      payloadA,
      {
        ok: true,
        threadId,
        clientUserMessageId: "client-b3-1",
        deliveryState: "queued",
        queued: true,
        queuedMessages: [{ id: "q-1" }],
      },
      { paneTurns: turns },
    );
    assert.equal(queuedConfirmed, false, "仅确认入队的消息不得调用 confirmSendDisplay 插入正文");
    const afterQueued = sentDisplay.withSentMessageDisplays([...turns.values()], threadId);
    assert.equal(
      afterQueued.flatMap(t => t.items).some(i => i.clientId === "client-b3-1"),
      false,
    );

    // 约束 2：结果未知（outcomeUnknown: true）不得展示假成功
    assert.equal(sentDisplay.confirmSendDisplay(payloadA, { ok: false, outcomeUnknown: true, threadId }, { paneTurns: turns }), false);

    // 约束 2 & 3：明确成功直发回执（deliveryState: 'accepted'）后进入正文，且空快照/历史未同步时不消失
    assert.equal(
      sentDisplay.confirmSendDisplay(
        payloadA,
        {
          ok: true,
          threadId,
          turnId: "turn-1",
          clientUserMessageId: "client-b3-1",
          deliveryState: "accepted",
        },
        { paneTurns: turns },
      ),
      true,
    );
    const afterAccepted = sentDisplay.withSentMessageDisplays([...turns.values()], threadId);
    assert.equal(
      afterAccepted.flatMap(t => t.items).filter(i => i.clientId === "client-b3-1").length,
      1,
      "成功直发回执确认后必须在正文中展示 1 次",
    );
    const withStaleEmptySnapshot = sentDisplay.withSentMessageDisplays([], threadId);
    assert.equal(
      withStaleEmptySnapshot.flatMap(t => t.items).filter(i => i.clientId === "client-b3-1").length,
      1,
      "已确认展示的消息不得因空队列或迟到空快照而消失",
    );

    // 约束 3：原生 userMessage 到达后按稳定身份接替并去重（仅显示 1 次）
    const nativeTurns = [
      ...turns.values(),
      {
        id: "turn-1",
        status: "inProgress",
        items: [
          { id: "native-u-1", type: "userMessage", clientUserMessageId: "client-b3-1", content: [{ type: "text", text: "第一条直发" }] },
        ],
      },
    ];
    const afterNative = sentDisplay.withSentMessageDisplays(nativeTurns, threadId);
    const matchingNative = afterNative
      .flatMap(t => t.items)
      .filter(i => i.type === "userMessage" && (i.clientId === "client-b3-1" || i.clientUserMessageId === "client-b3-1"));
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
      id: `t${index}`,
      status: "completed",
      items: [
        { id: `u${index}`, type: "userMessage", clientUserMessageId: `c${index}`, content: [{ type: "text", text: `提问 ${index}` }] },
        { id: `a${index}`, type: "agentMessage", content: [{ type: "text", text: `回复 ${index}` }] },
      ],
    });
    const all = [1, 2, 3, 4, 5, 6].map(turnOf);
    const order = all.map(turn => turn.id);
    for (const turn of all) {
      const payload = { threadId, clientUserMessageId: `c${turn.id.slice(1)}`, prompt: `提问 ${turn.id.slice(1)}` };
      sentDisplay.confirmSendDisplay(payload, {
        ok: true,
        threadId,
        turnId: turn.id,
        clientUserMessageId: payload.clientUserMessageId,
        deliveryState: "accepted",
      });
    }
    // 原生正文到达，记录被原生消息接替，但此前视图尚未切换，记录不会被 settle。
    sentDisplay.withSentMessageDisplays(all, threadId, { knownTurnIds: order });
    const shape = turns => turns.map(turn => `${turn.id}:${turn.items.map(item => item.type[0]).join("")}`).join(" ");

    // 历史窗口只保留连续的 t3..t6（t1、t2 退出窗口，权威顺序仍然包含它们）。
    const windowed = all.slice(2);
    const displayed = sentDisplay.withSentMessageDisplays(windowed, threadId, { knownTurnIds: order });
    assert.equal(shape(displayed), "t3:ua t4:ua t5:ua t6:ua", "已退出窗口的完整轮次不得只剩提问被补回，更不能显示在回复之前或正文末尾");

    // 反事实 1：不知道权威顺序时保持原行为，继续桥接，守住“空快照/历史未同步不消失”。
    const unknownOrder = sentDisplay.withSentMessageDisplays(windowed, threadId);
    assert.ok(
      unknownOrder.some(turn => turn.id === "t1"),
      "没有权威顺序时不能凭空丢弃已确认消息",
    );
    // 反事实 2：窗口为空（迟到空快照）时同样保持桥接。
    const emptyWindow = sentDisplay.withSentMessageDisplays([], threadId, { knownTurnIds: order });
    assert.ok(
      emptyWindow.flatMap(turn => turn.items).some(item => item.clientId === "c1" || item.clientUserMessageId === "c1"),
      "迟到空快照不得让已确认消息消失",
    );
    // 反事实 3：原生正文尚未到达的新发送，所属轮次虽已出现在权威顺序，仍须桥接显示。
    const fresh = { threadId, clientUserMessageId: "c7", prompt: "提问 7" };
    sentDisplay.confirmSendDisplay(fresh, { ok: true, threadId, turnId: "t7", clientUserMessageId: "c7", deliveryState: "accepted" });
    const withFresh = sentDisplay.withSentMessageDisplays(windowed, threadId, { knownTurnIds: [...order, "t7"] });
    assert.ok(
      withFresh.flatMap(turn => turn.items).some(item => item.clientId === "c7"),
      "原生未同步的新发送必须继续显示",
    );
    // 反事实 4：用户上翻把 t1 重新加载进窗口后，提问与回复一起出现，且只出现一次。
    const reloaded = sentDisplay.withSentMessageDisplays([all[0], all[1], ...windowed], threadId, { knownTurnIds: order });
    assert.equal(shape(reloaded.slice(0, 2)), "t1:ua t2:ua");
    assert.equal(
      reloaded
        .flatMap(turn => turn.items)
        .filter(item => item.type === "userMessage" && (item.clientUserMessageId === "c1" || item.clientId === "c1")).length,
      1,
    );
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
      id: `t${index}`,
      status: "completed",
      items: [
        { id: `u${index}`, type: "userMessage", clientUserMessageId: `c${index}`, content: [{ type: "text", text: `提问 ${index}` }] },
        { id: `a${index}`, type: "agentMessage", content: [{ type: "text", text: `回复 ${index}` }] },
      ],
    });
    const state = {
      threadId,
      thread: { id: threadId, backend: "antigravity" },
      turns: new Map(),
      turnVersions: new Map(),
      turnFieldVersions: new Map(),
      itemVersions: new Map(),
      partialItems: new Map(),
      transcriptEvents: new Map(),
      historyInitialized: true,
      messageVersion: 1,
      claudeOrder: null,
    };
    // 本视图里已经读过并发送确认过第 1 轮；之后服务端又增加到 6 轮，期间的 t2 没有读到（空洞）。
    state.turns.set("t1", turnOf(1));
    const payload = { threadId, clientUserMessageId: "c1", prompt: "提问 1" };
    sentDisplay.confirmSendDisplay(payload, { ok: true, threadId, turnId: "t1", clientUserMessageId: "c1", deliveryState: "accepted" });
    sentDisplay.withSentMessageDisplays([...state.turns.values()], threadId, { knownTurnIds: ["t1"] });
    const shape = turns => turns.map(turn => `${turn.id}:${turn.items.map(item => item.type[0]).join("")}`).join(" ");

    // 最新页（上限 4 轮）返回 t3..t6 与权威全量顺序；真实合并函数按连续后缀把空洞前的 t1 移出窗口。
    const order = [1, 2, 3, 4, 5, 6].map(index => `t${index}`);
    history.applyHistoryPageToState(
      {
        data: [6, 5, 4, 3].map(turnOf),
        turnIds: order,
        nextCursor: "2",
        backend: "antigravity",
      },
      { threadId, older: false, latestPage: true, readVersion: 1, initialIds: new Set(["t1"]), state },
    );
    assert.deepEqual([...state.turns.keys()], ["t3", "t4", "t5", "t6"], "最新页合并应按连续后缀移出 t1");
    assert.deepEqual(state.claudeOrder, order, "权威顺序必须保存到 pane state，供发送副本判断“只是退出窗口”");

    // 与 conversation-pane.js 的 getSortedTurns 同一调用：传入 state.claudeOrder 后只显示完整轮次。
    assert.equal(
      shape(sentDisplay.withSentMessageDisplays([...state.turns.values()], threadId, { knownTurnIds: state.claudeOrder })),
      "t3:ua t4:ua t5:ua t6:ua",
    );
    // 修复前的调用方式（不传权威顺序）会补回只有提问的 t1，证明上面的断言确实依赖这条链。
    assert.equal(shape(sentDisplay.withSentMessageDisplays([...state.turns.values()], threadId)).startsWith("t1:u t3:ua"), true);
  } finally {
    sentDisplay.sentMessageDisplays.clear();
    stateMod.setSession(prevSession);
  }
});

test("[B4] 行为契约：global-input 经单一 overlay-coordinator 仲裁 Esc/pointerdown/失焦收起，且同级焦点面板优先", async () => {
  // 1) global-input 真实挂接后，pointerdown / capture Esc / bubble Esc / 失焦统一委托给 overlay-coordinator
  const ocCalls = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const fakeDoc = {
    hidden: false,
    documentElement: { dataset: {}, style: {} },
    activeElement: null,
    hasFocus: () => true,
    addEventListener(type, fn, opts) {
      const cap = Boolean(typeof opts === "boolean" ? opts : opts?.capture);
      const key = `${type}:${cap ? "cap" : "bub"}`;
      if (!docListeners.has(key)) docListeners.set(key, []);
      docListeners.get(key).push(fn);
    },
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
  };
  const fakeWin = {
    innerWidth: 1280,
    innerHeight: 800,
    location: { href: "http://127.0.0.1:45223/", hash: "" },
    addEventListener(type, fn, opts) {
      const cap = Boolean(typeof opts === "boolean" ? opts : opts?.capture);
      const key = `${type}:${cap ? "cap" : "bub"}`;
      if (!winListeners.has(key)) winListeners.set(key, []);
      winListeners.get(key).push(fn);
    },
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  await withHarnessMocks(
    {
      "core/overlay-coordinator.js": {
        WORKSPACE_READER_SELECTOR: ".workspace-reader",
        dismissOverlaysOutside: (ev, opts) => {
          ocCalls.push(["outside", opts]);
          return false;
        },
        dismissUnfocusedOverlays: opts => {
          ocCalls.push(["unfocused", opts]);
          return 0;
        },
        handleOverlayEscape: (ev, opts) => {
          ocCalls.push(["escape", opts]);
          return true;
        },
        eventPathNodes: ev => (ev?.target ? [ev.target] : []),
        pathMatchesSelector: () => false,
        resolvePaneFromEvent: () => null,
      },
      "core/pane-registry.js": {
        conversationPaneFromNode: () => null,
        getFocusedConversationPane: () => ({ id: "side-b4-focus", mode: "side" }),
        getMainConversationPane: () => null,
        setFocusedConversationPane: () => {},
        readMainSessionState: () => ({ selectedId: null, creating: false }),
      },
      "core/state.js": { session: null, app: null },
      "features/queue/queue.js": { finishQueueDrag: () => {} },
      "features/queue/state.js": { queueDrag: null },
      "features/session/related-state.js": {
        relatedNavigationOwner: null,
        relatedSessionView: null,
        relatedThreadOperations: new Map(),
        sideCreationHistoryKey: "",
        sideCreationView: null,
      },
      "features/session/related.js": {
        dismissSideCreation: () => {},
        handleSideThreadShortcut: () => false,
        handleTransientHistoryPop: () => false,
        ownsRelatedOperation: () => false,
        requestSideCreationBack: () => false,
        returnToParentSession: () => {},
        showSideCreation: () => {},
        updateSideCreationStatus: () => {},
      },
      "features/session/capabilities.js": { isComputerUseActive: () => false },
      "features/shell-state.js": { closeMobileSidebar: () => {} },
    },
    async loader => {
      const gi = await loader.importModule("features/global-input.js");
      gi.installGlobalInputHandlers();
      const pdEvent = { target: { closest: () => null }, composedPath: () => [] };
      for (const fn of docListeners.get("pointerdown:bub") || []) fn(pdEvent);
      assert.ok(
        ocCalls.some(
          ([kind, opts]) =>
            kind === "outside" && Array.isArray(opts?.kinds) && opts.kinds.includes("model-menu") && opts.kinds.includes("skill-menu"),
        ),
        "pointerdown 必须经 overlay-coordinator.dismissOverlaysOutside 统一收起全部浮层",
      );
      const escEvent = { key: "Escape", target: {}, preventDefault() {}, stopPropagation() {} };
      for (const fn of docListeners.get("keydown:cap") || []) fn(escEvent);
      assert.ok(
        ocCalls.some(([kind, opts]) => kind === "escape" && opts?.capture === true && opts?.kinds?.includes("popup")),
        "capture 阶段 Esc 必须经 overlay-coordinator 仲裁 popup",
      );
      for (const fn of docListeners.get("keydown:bub") || []) fn(escEvent);
      assert.ok(
        ocCalls.some(([kind, opts]) => kind === "escape" && opts?.preferredOwnerPaneId === "side-b4-focus"),
        "bubble 阶段 Esc 必须经 overlay-coordinator 按当前焦点面板仲裁",
      );
      for (const fn of docListeners.get("focusin:bub") || []) fn({ target: {} });
      for (const fn of docListeners.get("focusout:bub") || []) fn({ target: {} });
      for (const fn of winListeners.get("blur:bub") || []) fn({});
      await Promise.resolve();
      await Promise.resolve();
      assert.ok(
        ocCalls.some(([kind, opts]) => kind === "unfocused" && opts?.kinds?.includes("model-menu")),
        "失焦检查必须经 overlay-coordinator.dismissUnfocusedOverlays 统一收起模型菜单",
      );
    },
    { globals: { document: fakeDoc, window: fakeWin } },
  );

  // 2) overlay-coordinator 行为验证：严格按优先级 10 -> 40 (preferredOwner 优先) -> 45 消费，且 dismissUnfocusedOverlays 精准收起失焦菜单
  const oc = await import(new URL("../assets/harness/core/overlay-coordinator.js", import.meta.url).href);
  const closed = [];
  let tipOpen = true,
    mainModelOpen = true,
    sideModelOpen = true,
    skillOpen = true;
  const unregs = [
    oc.registerOverlay({
      id: "b4-test-tip",
      ownerPaneId: "main-b4",
      kind: "tooltip",
      escPriority: 10,
      isOpen: () => tipOpen,
      containsPath: () => false,
      close: reason => {
        tipOpen = false;
        closed.push(`tip:${reason}`);
        return true;
      },
    }),
    oc.registerOverlay({
      id: "b4-test-main-model",
      ownerPaneId: "main-b4",
      kind: "model-menu",
      escPriority: 40,
      isOpen: () => mainModelOpen,
      isFocused: () => false,
      containsPath: () => false,
      close: reason => {
        mainModelOpen = false;
        closed.push(`main-model:${reason}`);
        return true;
      },
    }),
    oc.registerOverlay({
      id: "b4-test-side-model",
      ownerPaneId: "side-b4",
      kind: "model-menu",
      escPriority: 40,
      isOpen: () => sideModelOpen,
      isFocused: () => true,
      containsPath: () => false,
      close: reason => {
        sideModelOpen = false;
        closed.push(`side-model:${reason}`);
        return true;
      },
    }),
    oc.registerOverlay({
      id: "b4-test-skill",
      ownerPaneId: "main-b4",
      kind: "skill-menu",
      escPriority: 45,
      isOpen: () => skillOpen,
      containsPath: () => false,
      close: reason => {
        skillOpen = false;
        closed.push(`skill:${reason}`);
        return true;
      },
    }),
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
  const [stateMod, modelMod, liveStoreMod, readerMod, themeMod, winMod] = await Promise.all([
    import(new URL("../assets/harness/core/state.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/session-model.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/live-store.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/session-reader.js", import.meta.url).href),
    import(new URL("../assets/harness/features/appearance/theme.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/windowed-transcript.js", import.meta.url).href),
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
      lifecycle: modelMod.createSessionLifecycleState({ ephemeral: true }),
      get historyInitialized() {
        return this.lifecycle.historyFetch.initialized;
      },
      get historyError() {
        return this.lifecycle.historyFetch.error;
      },
      get transcriptChecking() {
        return this.lifecycle.freshness === "stale";
      },
      get threadMissing() {
        return modelMod.isSessionMissing(this.lifecycle);
      },
      get threadMissingChecking() {
        return modelMod.isSessionMissingChecking(this.lifecycle);
      },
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
    const winCtrl = winMod.createWindowedTranscriptController();
    winCtrl.setOlderCursor("cur-1");
    liveStoreMod.putLiveThreadStore(scope, threadId, {
      thread: paneState.thread,
      turns: paneState.turns,
      olderCursor: "cur-1",
      sideHistoryVersion: 1,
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
      windowController: winCtrl,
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
      onMarkVisibleRead: () => {},
    });

    try {
      // 1a) THREAD_MISSING 经由 effects 自动清空 turns/transcriptEvents/olderCursor/liveStore、剥离运行态并释放 presence
      const missingRes = controller.dispatchLifecycle({ type: "THREAD_MISSING", message: "not found" }, { threadId });
      assert.ok(missingRes.effects.includes("clearTranscript") && missingRes.effects.includes("removeLiveStore"));
      assert.equal(paneState.turns.size, 0, "clearTranscript effect 必须清空 turns");
      assert.equal(paneState.transcriptEvents.size, 0, "clearTranscript effect 必须清空 transcriptEvents");
      assert.equal(winCtrl.olderCursor, null, "clearTranscript effect 必须清空 olderCursor");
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
        { threadId, params: { ephemeral: false } },
      );
      assert.ok(persistRes.effects.includes("markThreadNotLoaded"));
      assert.deepEqual(paneState.thread.status, { type: "notLoaded" }, "markThreadNotLoaded effect 必须置为 notLoaded");
      assert.equal(paneState.thread.sideThreadExpired, undefined, "持久侧边绝不得被标记过期");
      assert.ok(calls.includes("syncTabState"));

      // 1c) 临时侧边遇到 SIDE_EXPIRED 经由 effects 标记 sideThreadExpired 并释放 presence
      calls.length = 0;
      paneState.lifecycle = modelMod.createSessionLifecycleState({ ephemeral: true });
      paneState.thread = { id: threadId, ephemeral: true, status: { type: "active" }, hasUnreadTurn: true };
      const expRes = controller.dispatchLifecycle({ type: "SIDE_EXPIRED", mode: "side", threadEphemeral: true }, { threadId });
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
      active: false,
    });
    assert.equal(modelMod.acquireSessionLease(scope, sharedId, "main-owner"), 1);
    assert.equal(modelMod.acquireSessionLease(scope, sharedId, "side-owner"), 2);

    // 即使 cacheLimit=1 且写入第二个空闲会话，双面板租约中的 sharedId 必须被 live-store 保护不淘汰
    liveStoreMod.putLiveThreadStore(
      scope,
      otherId,
      {
        thread: { id: otherId, status: { type: "idle" } },
        turns: new Map(),
        active: false,
      },
      { protectedThreadId: otherId },
    );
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
  const [stateMod, regMod, modelMod, histStateMod, liveStoreMod, readerMod, teMod, winMod] = await Promise.all([
    import(new URL("../assets/harness/core/state.js", import.meta.url).href),
    import(new URL("../assets/harness/core/pane-registry.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/session-model.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/history-state.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/live-store.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/session-reader.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/transcript-events.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/windowed-transcript.js", import.meta.url).href),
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
    for (const removedSetter of [
      "setMessageVersion",
      "setSessionPlan",
      "setHistoryCursor",
      "setFollowMessages",
      "setHistoryScrollTop",
      "restoreClaudeHistoryOrder",
    ]) {
      assert.equal(removedSetter in histStateMod, false, `history-state.js 不得再保留已删镜像写接口 ${removedSetter}`);
    }
    const fakeMainState = {
      threadId: "t-r1-1",
      messageVersion: 10,
      sessionPlan: [{ step: "验证不回滚", status: "inProgress" }],
      followMessages: true,
      historyScrollTop: 350,
      claudeOrder: ["old-1", "new-2"],
      claudeOrderVersion: 1,
    };
    const fakeMainWinCtrl = winMod.createWindowedTranscriptController();
    const fakeMainPane = {
      id: "main-r1",
      mode: "main",
      threadId: "t-r1-1",
      disposed: false,
      state: fakeMainState,
      windowController: fakeMainWinCtrl,
    };
    regMod.registerMainConversationPane(fakeMainPane);
    const snapshot = regMod.readMainSessionState();
    assert.equal(snapshot.selectedId, "t-r1-1");
    assert.equal(snapshot.messageVersion, 10);
    assert.deepEqual(snapshot.sessionPlan, [{ step: "验证不回滚", status: "inProgress" }]);
    assert.equal(snapshot.olderCursor, null);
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

    // BUG-4: pullStateFromLiveStore 同步 partialItems、清空 null olderCursor、不重刷旧 touched*、兄弟进入终态自动释 presence
    const sid = "t-r1-side";
    const store = liveStoreMod.putLiveThreadStore(scope, sid, {
      thread: { id: sid, ephemeral: true, status: { type: "idle" } },
      turns: new Map([["turn-1", { id: "turn-1", status: "completed", items: [{ id: "i-1", type: "agentMessage", text: "后半段" }] }]]),
      partialItems: new Set(["turn-1:i-1"]),
      olderCursor: null,
      sideHistoryVersion: 1,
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
      lifecycle: modelMod.createSessionLifecycleState({ ephemeral: true }),
      get historyInitialized() {
        return this.lifecycle.historyFetch.initialized;
      },
      get historyError() {
        return this.lifecycle.historyFetch.error;
      },
      get transcriptChecking() {
        return this.lifecycle.freshness === "stale";
      },
      get threadMissing() {
        return modelMod.isSessionMissing(this.lifecycle);
      },
      get threadMissingChecking() {
        return modelMod.isSessionMissingChecking(this.lifecycle);
      },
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
    let presenceReleased = 0;
    const siblingWinCtrl = winMod.createWindowedTranscriptController();
    siblingWinCtrl.setOlderCursor("cur-stale");
    const ctrl = readerMod.createSessionDataController({
      paneId: "side-r1-sibling",
      paneMode: "side",
      fixedThreadId: sid,
      ownerScope: scope,
      allowPoll: false,
      recordDiagnostics: false,
      state: paneState,
      windowController: siblingWinCtrl,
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
      onReleasePresence: () => {
        presenceReleased += 1;
      },
      onSyncSubagentMetaBar: () => {},
      onThreadLoaded: () => {},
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
      assert.equal(ctrl.pullStateFromLiveStore(), true);
      assert.equal(paneState.partialItems.has("turn-1:i-1"), true, "pullStateFromLiveStore 必须同步 partialItems");
      assert.equal(siblingWinCtrl.olderCursor, null, "liveStore.olderCursor=null 时必须清除旧非空游标");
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
      notifiedQueueRevision: 2,
    });
    assert.deepEqual(
      newerServerThread.queuedMessages.map(m => m.id),
      ["M1", "M2"],
      "服务端 queueRevision(3) > notifiedQueueRevision(2) 时不得覆盖丢消息",
    );

    // BUG-6: 参数化 replaceTranscriptEvents 清理服务端已移除旧事件并保留新实时事件
    const localEvents = new Map([
      ["turn-old:c-old", { turnId: "turn-old", item: { id: "c-old", type: "contextCompaction", completed: true }, beforeItemId: null }],
      ["turn-new:c-live", { turnId: "turn-new", item: { id: "c-live", type: "contextCompaction", completed: false }, beforeItemId: null }],
    ]);
    const localItemVersions = new Map([
      ["turn-old:c-old", 1],
      ["turn-new:c-live", 5],
    ]);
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
  const [stateMod, regMod, liveStoreMod, liveIngestMod, approvalStateMod, readerMod, queueMod] = await Promise.all([
    import(new URL("../assets/harness/core/state.js", import.meta.url).href),
    import(new URL("../assets/harness/core/pane-registry.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/live-store.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/live-ingest.js", import.meta.url).href),
    import(new URL("../assets/harness/features/approval-state.js", import.meta.url).href),
    import(new URL("../assets/harness/features/conversation/session-reader.js", import.meta.url).href),
    import(new URL("../assets/harness/features/queue/queue.js", import.meta.url).href),
  ]);

  const prevSession = stateMod.session;
  const scope = "qa-r2-scope";
  try {
    stateMod.setSession({ device: { id: scope }, capabilities: { sideThreads: true } });

    // BUG-01: 无 threadId 事件进入 events.receive() 时不得崩溃（在隔离 mock 环境下不泄漏全局定时器）
    const actionsMod = await import("../assets/harness/core/actions.js");
    await withHarnessMocks(
      {
        "core/state.js": { ...stateMod, session: { device: { id: scope } } },
        "core/actions.js": { ...actionsMod, loadSidebar: async () => {}, refreshSidebar: async () => {} },
        "features/sidebar/sidebar.js": { scheduleSidebarRefresh: () => {}, markSidebarThreadActive: () => {} },
      },
      async loader => {
        const evMod = await loader.importModule("features/conversation/events.js");
        assert.doesNotThrow(
          () => evMod.receive({ method: "turn/started", params: { turn: { id: "turn-orphan" } } }),
          "events.receive 收到缺失 threadId 的事件不得抛异常",
        );
      },
    );

    // BUG-02 & BUG-10: live-ingest 与 events 写时复制隔离 turn/items，不因引用共享导致 delta 翻倍；且前景未读=false 时不得覆写为 unread
    const sharedId = "t-r2-shared";
    const mainTurn = {
      id: "turn-1",
      status: "inProgress",
      items: [{ id: "m-1", type: "agentMessage", status: "inProgress", text: "Hello" }],
    };
    const mainTurns = new Map([["turn-1", mainTurn]]);
    const store = liveStoreMod.putLiveThreadStore(scope, sharedId, {
      thread: { id: sharedId, status: { type: "active" }, priority: { active: true, attentionState: "active" } },
      turns: mainTurns,
      active: true,
    });
    // live-ingest 先于主处理运行并写时复制 turn/items；随后主会话原地更新 mainTurn.items[0] 绝不污染 liveStore，彻底消除 delta 双写
    liveIngestMod.ingestBackgroundThreadEvent(
      scope,
      { method: "item/agentMessage/delta" },
      {
        threadId: sharedId,
        turnId: "turn-1",
        itemId: "m-1",
        delta: " World",
      },
      { selectedId: sharedId, allowSelected: true },
    );
    assert.notEqual(store.turns.get("turn-1"), mainTurn, "live-ingest 写时复制必须产出独立 turn 避免污染主会话引用");
    assert.equal(mainTurn.items[0].text, "Hello", "live-ingest 写入不得就地篡改主会话原 turn.items");
    mainTurn.items[0] = { ...mainTurn.items[0], text: mainTurn.items[0].text + " World" };
    assert.equal(mainTurn.items[0].text, "Hello World");
    assert.equal(store.turns.get("turn-1").items[0].text, "Hello World", "liveStore 正文不得双倍追加为 Hello World World");

    // 前台可见且贴底（unread: false）收到 turn/completed 时，liveStore 不得误标 unread
    liveIngestMod.ingestBackgroundThreadEvent(
      scope,
      { method: "turn/completed" },
      {
        threadId: sharedId,
        turn: { id: "turn-1", status: "completed", items: [{ id: "m-1", type: "agentMessage", status: "completed", text: "Hello World" }] },
      },
      { selectedId: sharedId, allowSelected: true, unread: false },
    );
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
      sideHistoryVersion: 1,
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
      lifecycle: {
        availability: "active",
        ephemeral: false,
        missingReason: "",
        threadFetch: { status: "idle", requestId: 0, error: "" },
        historyFetch: { status: "idle", initialized: true, error: "" },
        freshness: "fresh",
        trace: [],
      },
      get historyInitialized() {
        return this.lifecycle.historyFetch.initialized;
      },
      get historyError() {
        return this.lifecycle.historyFetch.error;
      },
      get transcriptChecking() {
        return this.lifecycle.freshness === "stale";
      },
      get threadMissing() {
        return false;
      },
      get threadMissingChecking() {
        return false;
      },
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
      knownTurnCount: 0,
      sideHistoryVersion: 1,
      pendingRenderDirty: false,
    };
    const reqCtrl = readerMod.createSessionDataController({
      paneId: "side-r2-req",
      paneMode: "side",
      fixedThreadId: reqThreadId,
      ownerScope: scope,
      allowPoll: false,
      recordDiagnostics: false,
      state: reqPaneState,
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
      onSyncSubagentMetaBar: () => {},
      onThreadLoaded: () => {},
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
      assert.doesNotThrow(() => reqCtrl.pullStateFromLiveStore(), "requests===null 时 syncAuthoritativeRequests 绝不得抛 TypeError");
      assert.deepEqual(
        reqPaneState.thread.requests.map(r => r.id),
        ["req-keep"],
        "requests===null 但存在 resolvedRequestIds 时应仅过滤已解决项",
      );
    } finally {
      reqCtrl.dispose();
    }

    // BUG-04: Claude accepted + queuedMessages: [] 走统一 isQueuedSendResult 口径判为直发而非排队
    assert.equal(queueMod.isQueuedSendResult({ ok: true, deliveryState: "accepted", queuedMessages: [] }), false);
    assert.equal(queueMod.isQueuedSendResult({ ok: true, queueSyncPending: true }), true);

    // BUG-05: pending.js 派发异步回执给面板时，handleReceiptResult 异步抛错必须经 reportPaneHandlerError 记录而非 unhandledRejection
    const asyncReceiptErrors = [];
    const pendingAsyncPane = {
      id: "pane-r2-async-err",
      threadId: "t-r2-async",
      mode: "side",
      disposed: false,
      handleReceiptResult: async () => {
        throw new Error("async pane failure");
      },
    };
    const storesMod = await import("../assets/harness/core/stores.js");
    const pendingStoreMod = await import("../assets/harness/features/conversation/pending-store.js");
    const currentRec = {
      id: "rcpt-async-1",
      action: "removeQueued",
      payload: { threadId: "t-r2-async", messageId: "m-1" },
      state: "pending",
      deviceId: scope,
    };
    const receiptRegMod = await import("../assets/harness/features/conversation/receipt-registry.js");
    await withHarnessMocks(
      {
        "core/pane-registry.js": {
          ...regMod,
          dispatchToSubscribedPanes: (_tid, fn, opts) => {
            fn(pendingAsyncPane, opts);
            return { delivered: 1, errors: [] };
          },
          getSubscribedConversationPanes: () => [pendingAsyncPane],
          reportPaneHandlerError: (eventName, pane, error, meta) => {
            asyncReceiptErrors.push({ eventName, paneId: pane.id, message: error?.message, async: meta?.async });
          },
          readMainSessionState: () => ({ selectedId: null, selectionVersion: 0, queueVersion: 0 }),
        },
        "core/state.js": { ...stateMod, session: { device: { id: scope } } },
        "core/actions.js": {
          ...actionsMod,
          applyQueuedSendResult: () => {},
          reloadThread: async () => {},
          scheduleMessages: () => {},
          selectThread: async () => {},
          updateComposer: () => {},
        },
        "core/stores.js": { ...storesMod, recoveryStore: { save: async () => {}, remove: async () => {} } },
        "features/api.js": {
          api: async () => ({
            state: "completed",
            result: { ok: true, threadId: "t-r2-async", messageId: "m-1", queuedMessages: [] },
          }),
          operationErrorState: () => "failed",
          receiptResultState: () => "completed",
        },
        "features/conversation/receipt-registry.js": {
          ...receiptRegMod,
          receiptById: id => (id === currentRec.id ? currentRec : null),
          reserveReceipt: () => {},
          retryReceipt: () => {},
        },
        "features/conversation/pending-store.js": {
          ...pendingStoreMod,
          savePending: () => {},
        },
      },
      async loader => {
        const pendingMod = await loader.importModule("features/conversation/pending.js");
        await pendingMod.resolvePending(currentRec);
        assert.ok(
          asyncReceiptErrors.some(e => e.paneId === "pane-r2-async-err" && e.async === true),
          "pending.js 异步 handleReceiptResult 抛错必须经 reportPaneHandlerError({ async: true }) 记录",
        );
      },
    );

    // BUG-09: reconnectChangedAuthorization 完整卸载工作区、取消在途读并销毁全部面板（sync: false）
    const reconCalls = [];
    const shellStateR2 = await import("../assets/harness/features/shell-state.js");
    const apiModR2 = await import("../assets/harness/features/api.js");
    const isolatedStateR2 = Object.fromEntries(
      Object.entries(stateMod).map(([k, v]) => [k, /^set[A-Z]/.test(k) && typeof v === "function" ? () => {} : v]),
    );
    const noopActionsR2 = Object.fromEntries(Object.entries(actionsMod).map(([k, v]) => [k, typeof v === "function" ? () => {} : v]));
    await withHarnessMocks(
      {
        "core/state.js": {
          ...isolatedStateR2,
          session: { device: { id: scope } },
          stream: null,
          setSession: v => reconCalls.push(["setSession", v]),
          setSidebar: v => reconCalls.push(["setSidebar", v]),
          getPageLeaving: () => false,
          connecting: false,
        },
        "features/shell-state.js": {
          ...shellStateR2,
          sessionMenu: { close() {}, dispose() {} },
          sessionTools: { dispose: opts => reconCalls.push(["sessionTools.dispose", opts]) },
          setSessionTools: v => reconCalls.push(["setSessionTools", v]),
        },
        "core/actions.js": noopActionsR2,
        "core/pane-registry.js": {
          ...regMod,
          getMainConversationPane: () =>
            new Proxy(
              {
                clearBinding: opts => reconCalls.push(["main.clearBinding", opts]),
              },
              { get: (target, prop) => (prop in target ? target[prop] : () => {}) },
            ),
          disposeAllConversationPanes: opts => reconCalls.push(["disposeAllPanes", opts]),
          notifySidePanesVisibilityChanged: () => {},
          abortAllPaneReads: reason => reconCalls.push(["abortAllPaneReads", reason]),
        },
        "features/api.js": {
          ...apiModR2,
          api: async () => {
            throw new Error("stop-after-cleanup");
          },
        },
      },
      async loader => {
        const lcMod = await loader.importModule("features/session/lifecycle.js");
        await lcMod.reconnectChangedAuthorization().catch(err => {
          if (err?.message !== "stop-after-cleanup") throw err;
        });
        assert.ok(
          reconCalls.some(c => c[0] === "sessionTools.dispose" && c[1]?.sync === false),
          "换授权必须 dispose({ sync: false })",
        );
        assert.ok(
          reconCalls.some(c => c[0] === "disposeAllPanes" && c[1]?.sync === false),
          "换授权必须 disposeAllConversationPanes({ sync: false })",
        );
        assert.ok(
          reconCalls.some(c => c[0] === "abortAllPaneReads"),
          "换授权必须中止所有在途面板读取",
        );
      },
      { globals: { cancelAnimationFrame: () => {}, requestAnimationFrame: () => 0 } },
    );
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
    globalThis.document,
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
        contains: n => this.className.split(/\s+/).includes(n),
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
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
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
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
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
  const prevConnected = stateMod.getConnected();
  globalThis.document = {
    createElement: tag => new MiniEl(tag),
    createElementNS: (_ns, tag) => new MiniEl(tag),
    createDocumentFragment: () => new MiniEl("#fragment"),
    getElementById: () => null,
    querySelector: () => null,
  };
  try {
    stateMod.setSession({
      readOnly: false,
      device: { id: "dev-test" },
      capabilities: { queueEdit: true, queueEditRecovery: true, queuedDraftEditing: true, remoteQueue: true },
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
            { id: "q-2", text: "第二条已暂停", clientUserMessageId: "c-2", createdAt: 200, manualPaused: true, paused: true },
          ],
          queuedEdits: [],
        },
        queueVersion: 1,
      },
      isActiveThread: () => true,
      composer: {
        refs: { queuedArea },
        state: { sending: false, stopping: false },
        updateComposer: () => {},
      },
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
    assert.deepEqual(
      menuBtn0.menuOptions.map(o => o.label),
      ["编辑消息", "暂停消息", "删除消息"],
    );
    assert.equal(menuBtn0.menuOptions[1].disabled, false, "未暂停项菜单中「暂停消息」应可用");
    assert.equal(menuBtn1.menuOptions[1].disabled, true, "已暂停项菜单中「暂停消息」应禁用");
    assert.equal(rows[0].findAll(el => el.classList?.contains("queued-delete")).length, 0, "不再渲染旧侧边独立 X 删除按钮");
    assert.equal(typeof rows[0].oncontextmenu, "function", "侧边排队行应支持右键打开统一操作菜单");

    // 正在侧边面板编辑 q-1 时，侧边排队区隐藏 q-1，保留 q-2
    queueStateMod.setPaneEditingQueuedMessage(sidePane, {
      threadId: "thread-side-q",
      editId: "edit-side-1",
      state: "editing",
      message: { id: "q-1" },
    });
    queueMod.renderQueueArea(queuedArea, sidePane);
    const rowsDuringEdit = queuedArea.findAll(el => el.classList?.contains("queued-message"));
    assert.deepEqual(
      rowsDuringEdit.map(r => r.dataset.messageId),
      ["q-2"],
      "侧边取回编辑中的排队消息应从列表隐藏",
    );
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
  const prevConnected = stateMod.getConnected();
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
      setItem: (key, val) => {
        map.set(String(key), String(val));
      },
      removeItem: key => {
        map.delete(String(key));
      },
      clear: () => {
        map.clear();
      },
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
  let serverTurns = [
    {
      id: "t1",
      status: "completed",
      items: [{ id: "a1", type: "agentMessage", status: "completed", text: "首轮回复" }],
    },
  ];

  globalThis.document = { ...(prevDoc || {}), hidden: false };
  globalThis.location = { ...(prevLocation || {}), origin: "http://127.0.0.1:45222", href: "http://127.0.0.1:45222/" };
  globalThis.fetch = async input => {
    const pathname = new URL(String(input), "http://127.0.0.1:45222").pathname;
    apiCalls.push(pathname);
    if (pathname === "/api/read/thread") {
      return new Response(
        JSON.stringify({
          thread: {
            id: threadId,
            backend: "codex",
            viewKind: "side",
            ephemeral: false,
            status: { type: "idle" },
            historyFingerprint: serverFingerprint,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (pathname === "/api/read/history") {
      return new Response(
        JSON.stringify({
          data: [...serverTurns].reverse(),
          nextCursor: null,
          sideHistoryVersion: 1,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };

  try {
    stateMod.setSession({ device: { id: "p2-3-dev", createdAtMs: 1 }, capabilities: { serviceSideThreads: true } });
    stateMod.setConnected(true);
    const lc = modelMod.reduceSessionLifecycle(
      modelMod.reduceSessionLifecycle(modelMod.createSessionLifecycleState({ ephemeral: false }), {
        type: "THREAD_LOADED",
        thread: { id: threadId, status: { type: "idle" } },
        requestId: 1,
      }).state,
      { type: "HISTORY_LOADED", latestPage: true },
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
      lifecycle: lc,
      get historyInitialized() {
        return this.lifecycle.historyFetch.initialized;
      },
      get historyError() {
        return this.lifecycle.historyFetch.error;
      },
      get transcriptChecking() {
        return this.lifecycle.freshness === "stale";
      },
      get threadMissing() {
        return modelMod.isSessionMissing(this.lifecycle);
      },
      get threadMissingChecking() {
        return modelMod.isSessionMissingChecking(this.lifecycle);
      },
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
      olderCursor: null,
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
      onThreadReadError: (_tid, err) => {
        readErrors.push(err);
        return false;
      },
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
      assert.deepEqual(
        readErrors.map(e => String(e)),
        [],
        `步骤 2 不应发生读取错误：${readErrors.map(e => e?.stack || String(e)).join("\n")}`,
      );
      assert.equal(loadedThreads.length, 1, "步骤 2 应实际完成 /api/read/thread 并触发 onThreadLoaded");
      assert.deepEqual(
        apiCalls,
        ["/api/read/thread"],
        `指纹新鲜时应只查 /api/read/thread 而跳过 /api/read/history，实得：${JSON.stringify(apiCalls)}`,
      );

      apiCalls.length = 0;
      controller.handleEvent({ method: "turn/completed", params: { threadId, turn: { id: "t1", status: "completed" } } });
      await new Promise(resolve => prevSetTimeout(resolve, 260));
      assert.equal(loadedThreads.length, 2, "turn/completed 在指纹一致时也应完成 /api/read/thread");
      assert.deepEqual(
        apiCalls,
        ["/api/read/thread"],
        `turn/completed 指纹新鲜时应跳过 /api/read/history，实得：${JSON.stringify(apiCalls)}`,
      );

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
      assert.deepEqual(
        readErrors.map(e => String(e)),
        [],
        `步骤 3 不应发生读取错误：${readErrors.map(e => e?.stack || String(e)).join("\n")}`,
      );
      assert.equal(loadedThreads.length, 3, "步骤 3 应完成 /api/read/thread 并触发 onThreadLoaded");
      assert.deepEqual(
        apiCalls,
        ["/api/read/thread", "/api/read/history"],
        `指纹失配时必须先查 /api/read/thread 再补读 /api/read/history，实得：${JSON.stringify(apiCalls)}`,
      );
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

test("ARCH-R02: /api/read/history、/api/read/turnsAround、/api/read/hydrateOutput 返回 503 sessionStoreSyncing 时均展示服务端中文消息并可重试恢复", async () => {
  const [apiMod, readerMod, modelMod, stateMod, liveStoreMod, toolOutputMod, historyViewMod, stateBlockMod, actionsMod] = await Promise.all(
    [
      import("../assets/harness/features/api.js"),
      import("../assets/harness/features/conversation/session-reader.js"),
      import("../assets/harness/features/conversation/session-model.js"),
      import("../assets/harness/core/state.js"),
      import("../assets/harness/features/conversation/live-store.js"),
      import("../assets/harness/features/messages/tool-output.js"),
      import("../assets/harness/features/conversation/history-view.js"),
      import("../assets/harness/ui/state-block.js"),
      import("../assets/harness/core/actions.js"),
    ],
  );

  const prevDoc = globalThis.document;
  const prevLocation = globalThis.location;
  const prevHistory = globalThis.history;
  const prevFetch = globalThis.fetch;
  const prevSessionStorage = globalThis.sessionStorage;
  const prevLocalStorage = globalThis.localStorage;
  const prevSession = stateMod.session;
  const prevConnected = stateMod.getConnected();

  class SyncMiniEl {
    constructor(tag, text = "") {
      this.tagName = String(tag || "div").toUpperCase();
      this.nodeType = 1;
      this.className = "";
      this.dataset = {};
      this.style = {};
      this.ownerDocument = globalThis.document;
      this.attributes = new Map();
      this.children = [];
      this.hidden = false;
      this.disabled = false;
      this.open = false;
      this.type = "";
      this.title = "";
      this.scrollTop = 0;
      this.scrollHeight = 400;
      this.clientHeight = 400;
      this._text = text;
      this.listeners = new Map();
      this.parentElement = null;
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
          const next = force === undefined ? !set.has(n) : Boolean(force);
          if (next) set.add(n);
          else set.delete(n);
          this.className = [...set].join(" ");
          return next;
        },
        contains: n => this.className.split(/\s+/).includes(n),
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
    get firstChild() {
      return this.children[0] || null;
    }
    get lastChild() {
      return this.children[this.children.length - 1] || null;
    }
    get nextSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx >= 0 ? this.parentElement.children[idx + 1] || null : null;
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchEvent(evt) {
      const e = { type: evt?.type || "", target: this, preventDefault() {}, stopPropagation() {}, ...evt };
      if (e.type === "click" && typeof this.onclick === "function") this.onclick(e);
      for (const fn of this.listeners.get(e.type) || []) fn(e);
      return true;
    }
    click() {
      this.dispatchEvent({ type: "click" });
    }
    insertBefore(node, ref) {
      if (!node) return node;
      if (node.parentElement) node.remove();
      node.parentElement = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, node);
      else this.children.push(node);
      return node;
    }
    removeChild(node) {
      const idx = this.children.indexOf(node);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        node.parentElement = null;
      }
      return node;
    }
    contains(node) {
      if (node === this) return true;
      return this.children.some(c => c === node || (typeof c?.contains === "function" && c.contains(node)));
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null || n === false) continue;
        if (typeof n === "string") this.children.push({ nodeType: 3, textContent: n, children: [] });
        else {
          n.parentElement = this;
          this.children.push(n);
        }
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this._text = "";
      this.append(...nodes);
    }
    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
      }
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    querySelectorAll(sel) {
      const clean = String(sel || "").replace(/^:scope\s*>\s*/, "");
      if (clean.startsWith(".")) {
        const cls = clean.slice(1).split("[")[0];
        return this.findAll(el => el !== this && el.classList?.contains(cls));
      }
      if (clean === "button") return this.findAll(el => el !== this && el.tagName === "BUTTON");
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

  const makeStorage = () => {
    const map = new Map();
    return {
      getItem: k => (map.has(String(k)) ? map.get(String(k)) : null),
      setItem: (k, v) => map.set(String(k), String(v)),
      removeItem: k => map.delete(String(k)),
      clear: () => map.clear(),
    };
  };
  globalThis.sessionStorage = makeStorage();
  globalThis.localStorage = makeStorage();
  globalThis.document = {
    hidden: false,
    createElement: tag => new SyncMiniEl(tag),
    createElementNS: (_ns, tag) => new SyncMiniEl(tag),
    createTextNode: text => ({ nodeType: 3, textContent: String(text ?? ""), children: [] }),
    createDocumentFragment: () => new SyncMiniEl("#fragment"),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  globalThis.location = { ...(prevLocation || {}), origin: "http://127.0.0.1:45222", href: "http://127.0.0.1:45222/" };
  globalThis.history = { state: null, replaceState() {}, pushState() {} };

  const serverMsg = "会话记录正在同步中，请稍后重试";
  const scope = JSON.stringify(["r02-sync-dev", 1]);
  const threadId = "claude-r02-sync-test";
  let historyFailCount = 1;
  let aroundFailCount = 1;
  let hydrateFailCount = 1;
  let historyCalls = 0;
  let aroundCalls = 0;
  let hydrateCalls = 0;

  const syncingResponse = () =>
    new Response(
      JSON.stringify({
        ok: false,
        errorCode: "sessionStoreSyncing",
        message: serverMsg,
      }),
      { status: 503, headers: { "content-type": "application/json" } },
    );

  globalThis.fetch = async input => {
    const pathname = new URL(String(input), "http://127.0.0.1:45222").pathname;
    if (pathname === "/api/read/history") {
      historyCalls++;
      if (historyFailCount > 0) {
        historyFailCount--;
        return syncingResponse();
      }
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "t-hist-1",
              status: "completed",
              items: [{ id: "a-1", type: "agentMessage", status: "completed", text: "同步后恢复的正文" }],
            },
          ],
          nextCursor: null,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (pathname === "/api/read/turnsAround") {
      aroundCalls++;
      if (aroundFailCount > 0) {
        aroundFailCount--;
        return syncingResponse();
      }
      return new Response(
        JSON.stringify({
          ok: true,
          threadId,
          anchorTurnSeq: 2,
          totalTurns: 5,
          hasOlder: true,
          hasNewer: true,
          turns: [
            {
              id: "t-around-2",
              turnSeq: 2,
              status: "completed",
              items: [{ id: "u-2", type: "userMessage", content: [{ type: "text", text: "锚点消息" }] }],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (pathname === "/api/read/hydrateOutput") {
      hydrateCalls++;
      if (hydrateFailCount > 0) {
        hydrateFailCount--;
        return syncingResponse();
      }
      return new Response(
        JSON.stringify({
          ok: true,
          threadId,
          blobId: "blob-sync-1",
          content: "完整工具输出正文（重试补水成功）",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };

  try {
    stateMod.setSession({ device: { id: "r02-sync-dev", createdAtMs: 1 }, capabilities: {} });
    stateMod.setConnected(true);
    actionsMod.registerActions({ renderItem: () => new SyncMiniEl("div", "item") });
    const lc = modelMod.reduceSessionLifecycle(modelMod.createSessionLifecycleState({ ephemeral: false }), {
      type: "THREAD_LOADED",
      thread: { id: threadId, status: { type: "idle" } },
      requestId: 1,
    }).state;
    const paneState = {
      threadId,
      thread: { id: threadId, backend: "claude", status: { type: "idle" } },
      turns: new Map(),
      transcriptEvents: new Map(),
      turnVersions: new Map(),
      itemVersions: new Map(),
      turnFieldVersions: new Map(),
      partialItems: new Set(),
      sessionPlan: null,
      claudeOrder: null,
      lifecycle: lc,
      get historyInitialized() {
        return this.lifecycle.historyFetch.initialized;
      },
      get historyError() {
        return this.lifecycle.historyFetch.error;
      },
      get transcriptChecking() {
        return this.lifecycle.freshness === "stale";
      },
      get threadMissing() {
        return modelMod.isSessionMissing(this.lifecycle);
      },
      get threadMissingChecking() {
        return modelMod.isSessionMissingChecking(this.lifecycle);
      },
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
      knownTurnCount: 0,
      sideHistoryVersion: 0,
      pendingRenderDirty: false,
    };

    const controller = readerMod.createSessionDataController({
      paneId: "main-r02-sync",
      paneMode: "main",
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
      onThreadLoaded: () => {},
      onThreadReadError: () => false,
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
      // 1) /api/read/history 首次加载遇 503 sessionStoreSyncing → 保留服务端中文文案 + 提供空态重试按钮，点击重试后恢复
      const firstHistory = await controller.loadHistory(false);
      assert.equal(firstHistory.ok, false);
      assert.equal(historyCalls, 1);
      assert.equal(paneState.historyError, serverMsg, "/api/read/history 503 必须直接使用服务端中文消息");
      assert.equal(paneState.lifecycle.historyFetch.errorCode, apiMod.SESSION_STORE_SYNCING_ERROR_CODE);

      const errorBlock = stateBlockMod.createStateBlock({
        kind: "error",
        density: "default",
        title:
          paneState.lifecycle.historyFetch.errorCode === apiMod.SESSION_STORE_SYNCING_ERROR_CODE ? "会话记录同步中" : "最新消息加载失败",
        description: paneState.historyError,
        actions: [{ label: "重试", variant: "secondary", onClick: () => void controller.loadHistory(false) }],
      }).root;
      assert.ok(errorBlock.textContent.includes(serverMsg));
      const retryHistoryBtn = errorBlock.querySelector("button");
      assert.ok(retryHistoryBtn && retryHistoryBtn.textContent.includes("重试"));
      retryHistoryBtn.click();
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(historyCalls, 2, "点击空态重试按钮必须重新请求 /api/read/history");
      assert.equal(paneState.historyError, "");
      assert.ok(paneState.turns.has("t-hist-1"), "重试后应加载并恢复历史轮次");

      // 1b) 已有消息时刷新 /api/read/history 遇 503 → 渲染带服务端中文消息的重试按钮，点击后恢复
      historyFailCount = 1;
      await controller.loadHistory(false);
      assert.equal(paneState.historyError, serverMsg);
      const messagesRoot = new SyncMiniEl("div");
      const mockPane = {
        mode: "main",
        primaryMain: true,
        visible: true,
        root: messagesRoot,
        threadId,
        thread: paneState.thread,
        turns: paneState.turns,
        renderedItems: new Map(),
        renderedTurns: new Map(),
        renderedActivities: new Map(),
        turnPlanNodes: new Map(),
        followMessages: true,
        olderCursor: null,
        historyError: paneState.historyError,
        historyErrorCode: paneState.lifecycle.historyFetch.errorCode,
        historyInitialized: true,
        sessionPlan: null,
        backend: "claude",
        windowController: null,
        isActiveThread: () => false,
        isReadOnly: () => false,
        compactionLocked: () => false,
        getSortedTurns: () => [...paneState.turns.values()],
        loadHistory: older => controller.loadHistory(older),
      };
      historyViewMod.renderMessages(true, mockPane);
      const loadedRetryBtn = messagesRoot.querySelector(".history-load");
      assert.ok(loadedRetryBtn, "已有消息遇 503 时必须保留重试按钮");
      assert.ok(loadedRetryBtn.textContent.includes(serverMsg), `重试按钮应含服务端中文消息，实得：${loadedRetryBtn.textContent}`);
      loadedRetryBtn.click();
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(historyCalls, 4, "点击消息顶部重试按钮必须重发 /api/read/history");
      assert.equal(paneState.historyError, "");

      // 2) /api/read/turnsAround 遇 503 sessionStoreSyncing → 返回结构化同步中结果，重试后成功
      const jumpFail = await controller.jumpToTurn({ turnSeq: 2, scroll: false });
      assert.equal(aroundCalls, 1);
      assert.equal(jumpFail.ok, false);
      assert.equal(jumpFail.reason, "session_store_syncing");
      assert.equal(jumpFail.errorCode, "sessionStoreSyncing");
      assert.equal(jumpFail.message, serverMsg);
      assert.equal(jumpFail.retryable, true);

      const jumpOk = await controller.jumpToTurn({ turnSeq: 2, scroll: false });
      assert.equal(aroundCalls, 2);
      assert.equal(jumpOk.ok, true);
      assert.equal(jumpOk.turnId, "t-around-2");

      // 3) /api/read/hydrateOutput 遇 503 sessionStoreSyncing → tool-output 展示服务端中文文案并提供重试按钮，点击重试后成功补水
      const details = new SyncMiniEl("details");
      details.open = true;
      const deferredItem = {
        id: "cmd-sync-1",
        type: "commandExecution",
        status: "completed",
        command: "cargo test",
        aggregatedOutput: {
          deferred: true,
          blobId: "blob-sync-1",
          byteLen: 128000,
          preview: "预览片段...",
        },
      };
      let hydratedText = "";
      toolOutputMod.renderToolOutput(details, deferredItem, {
        turnId: "t-hist-1",
        onHydrate: async ({ blobId }) => {
          const res = await apiMod.hydrateToolOutput(threadId, blobId);
          hydratedText = res.content;
          return res;
        },
      });
      const hydrateBtn = details.querySelectorAll("button").find(btn => btn.textContent.includes("完整输出"));
      assert.ok(hydrateBtn, "截断工具输出应渲染补水按钮");
      hydrateBtn.click();
      await new Promise(resolve => setTimeout(resolve, 25));

      assert.equal(hydrateCalls, 1);
      const errNode = details.querySelector(".tool-hydrate-error");
      assert.ok(errNode, "503 补水失败应渲染错误提示元素");
      assert.equal(errNode.textContent, serverMsg, "hydrateOutput 503 应原样展示服务端中文消息");
      assert.equal(hydrateBtn.disabled, false, "503 后补水按钮必须可点击重试");
      assert.equal(hydrateBtn.textContent, "重试加载完整输出");

      hydrateBtn.click();
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(hydrateCalls, 2, "点击重试按钮必须再次请求 /api/read/hydrateOutput");
      assert.equal(hydratedText, "完整工具输出正文（重试补水成功）");
      assert.equal(details.querySelector(".tool-hydrate-error"), null, "重试成功后应清除错误提示");
    } finally {
      controller.dispose();
    }
  } finally {
    liveStoreMod.clearLiveThreadStores(scope);
    stateMod.setSession(prevSession);
    stateMod.setConnected(prevConnected);
    globalThis.document = prevDoc;
    globalThis.location = prevLocation;
    globalThis.history = prevHistory;
    globalThis.fetch = prevFetch;
    globalThis.sessionStorage = prevSessionStorage;
    globalThis.localStorage = prevLocalStorage;
  }
});

test("ARCH-R17: conversation-pane 消息导航复用 loadDeferredModule（5 秒冷却 + 重试上限单次提示不再加载）", async () => {
  const notices = [];
  const observedRetries = [];
  let nowMs = 100_000;
  const origDateNow = Date.now;
  Date.now = () => nowMs;

  const realLazyLoader = createHarnessModuleLoader({
    mocks: {
      "ui/button.js": { createButton: () => ({}) },
      "ui/dom.js": { element: () => ({ setAttribute() {}, append() {}, replaceChildren() {} }) },
      "ui/notice.js": { notice: () => {} },
    },
  });
  let loader = null;
  try {
    const { loadDeferredModule: realLoadDeferred } = await realLazyLoader.importModule("core/lazy-page.js");
    const makeNavEl = tag => {
      const el = {
        tagName: String(tag || "div").toUpperCase(),
        className: "",
        hidden: false,
        dataset: {},
        style: {},
        children: [],
        isConnected: true,
        scrollTop: 0,
        scrollHeight: 600,
        clientHeight: 600,
        attrs: new Map(),
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        setAttribute(k, v) {
          this.attrs.set(k, String(v));
        },
        getAttribute(k) {
          return this.attrs.get(k) ?? null;
        },
        removeAttribute(k) {
          this.attrs.delete(k);
        },
        append(...nodes) {
          this.children.push(...nodes);
        },
        replaceChildren(...nodes) {
          this.children = [...nodes];
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
        remove() {},
        getBoundingClientRect: () => ({ top: 0, left: 0, width: 1200, height: 600, bottom: 600, right: 1200 }),
      };
      return el;
    };

    loader = createHarnessModuleLoader({
      mocks: {
        "ui/notice.js": { notice: (msg, err) => notices.push({ msg, err }), syncNoticeOwner() {}, clearNotice() {} },
        "core/lazy-page.js": {
          loadDeferredModule: (key, _loadFn) =>
            realLoadDeferred(key, async retry => {
              observedRetries.push(retry);
              throw new Error(`nav fail ${retry}`);
            }),
        },
      },
      globals: {
        requestAnimationFrame: () => 1,
        cancelAnimationFrame() {},
        matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
        document: {
          hidden: false,
          documentElement: { dataset: {}, style: {} },
          head: makeNavEl("head"),
          body: makeNavEl("body"),
          createElement: tag => makeNavEl(tag),
          getElementById: () => null,
          querySelector: () => null,
          querySelectorAll: () => [],
          addEventListener() {},
          removeEventListener() {},
          getSelection: () => null,
        },
        window: {
          innerWidth: 1440,
          matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent() {
            return true;
          },
        },
      },
    });
    const { createSessionPanel } = await loader.importModule("features/conversation/conversation-pane.js");
    const root = makeNavEl("section");
    const messages = makeNavEl("div");
    const pane = createSessionPanel({
      mode: "main",
      threadId: "t-r17-nav",
      attachElements: { root, messages },
      registerAsMain: false,
    });
    pane.setTurns(new Map([["turn-1", { id: "turn-1", items: [] }]]));

    // 第 1 次失败（retry=0）：首次可见触发加载（并发渲染回调与 setVisible 共用同一次 loadDeferredModule 请求，只提示一次）
    pane.setVisible(true);
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.deepEqual(observedRetries, [0]);
    assert.deepEqual(
      notices.map(n => n.msg),
      ["消息导航加载失败，请稍后重试。"],
    );

    // 失败后 5 秒内再次渲染（force=false）：不得再次加载或重复提示
    nowMs += 2000;
    pane.renderMessages(true);
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.deepEqual(observedRetries, [0], "失败后 5 秒内再次渲染不得触发加载");
    assert.equal(notices.length, 1, "失败后 5 秒内再次渲染不得重复提示");

    // 超过 5 秒后第 2、3 次失败（retry=1, 2）
    nowMs += 4000;
    pane.renderMessages(true);
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.deepEqual(observedRetries, [0, 1]);
    assert.equal(notices.length, 2);

    nowMs += 6000;
    pane.renderMessages(true);
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.deepEqual(observedRetries, [0, 1, 2]);
    assert.equal(notices.length, 3);
    assert.equal(notices[2].msg, "消息导航加载失败，请稍后重试。");

    // 第 4 次触发：命中 loadDeferredModule 上限（3 次），提示刷新文案一次
    nowMs += 6000;
    pane.renderMessages(true);
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(notices.length, 4);
    assert.equal(notices[3].msg, "页面模块多次加载失败，请刷新页面后重试。");

    // 第 5 次（包括强制触发布局变更与切换会话后）：每个面板只提示一次，之后不再自动加载
    nowMs += 6000;
    pane.handleLayoutChanged();
    pane.rebind({ threadId: "t-r17-nav-2" });
    pane.setTurns(new Map([["turn-2", { id: "turn-2", items: [] }]]));
    pane.handleLayoutChanged();
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(notices.length, 4, "达重试上限后不得重复提示");
    assert.deepEqual(observedRetries, [0, 1, 2], "达重试上限后不得再触发加载");

    pane.dispose();
  } finally {
    Date.now = origDateNow;
    loader?.dispose?.();
    realLazyLoader.dispose();
  }
});
