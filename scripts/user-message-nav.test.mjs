// 右侧消息定位导航栏纯协议与算法单元测试（原样恢复自 6072e9be6，仅调整 TS 模块路径与加载器）。
// 覆盖：buildMergedNavigationEntries、createTurnIndexCache、createBookmarkStore、computeProximityLevels
// 与 channels.js::isNetworkFailure（废弃孤岛 user-message-nav-status.ts 已随生产模式清理移除）。
// 注：原基线中依赖已删除旧 Vanilla DOM 控制器 createUserMessageNav 与旧 features.css 的视图用例已记录于 temp/protocol-migration-report.md。

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import "./harness-test-safety.mjs";
import {
  collectTopLevelConstStrings,
  findCalls,
  findJsxOpenings,
  getJsxAttr,
  getJsxClassTokens,
  getJsxStaticAttrText,
  getMemberPath,
  getObjProp,
  getStaticStringValue,
  hasAstNode,
  isFunctionLikeNode,
  parseTsxFile,
  unwrapTsExpr,
  walkAst,
} from "./harness-ast.mjs";
import { ensureWorkspaceTsHooks, importWorkspaceModule, REPO_ROOT } from "./workspace-ts-test-loader.mjs";
import * as channelsMod from "../assets/harness/channels.js";

ensureWorkspaceTsHooks();

const mod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/user-message-nav.ts");

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, val) => {
      map.set(key, String(val));
    },
    removeItem: key => {
      map.delete(key);
    },
    _dump: () => Object.fromEntries(map.entries()),
  };
}

function makeTurn(
  index,
  { id = `turn-${index}`, turnSeq = index, userText = `第 ${index} 条提问`, replyText = `第 ${index} 条回复`, extraItems = [], turnProps = {} } = {},
) {
  const items = [];
  if (userText !== null) {
    items.push({ id: `u-${index}`, type: "userMessage", content: [{ type: "text", text: userText }] });
  }
  items.push(...extraItems);
  if (replyText !== null) {
    items.push({ id: `a-${index}`, type: "agentMessage", text: replyText });
  }
  return { id, turnSeq, status: "completed", items, ...turnProps };
}

// ---------------------------------------------------------------------------
// 1. 纯算法：排除未确认草稿、同轮多条、预览与产出提取、双源合并去重
// ---------------------------------------------------------------------------

test("user-message-nav: 排除排队/发送中/未确认乐观项，支持同一轮多条已确认用户消息与分段回复/产出提取", () => {
  const turns = [
    // 未确认准入轮次 -> 全部排除
    makeTurn(0, { turnProps: { pendingUserMessageAdmission: true } }),
    // 正常轮次，包含多条已确认用户消息与多种未确认乐观占位
    {
      id: "turn-multi",
      turnSeq: 1,
      status: "completed",
      items: [
        { id: "u-queued", type: "userMessage", queued: true, content: [{ type: "text", text: "排队中草稿" }] },
        { id: "u-sending", type: "userMessage", sending: true, content: [{ type: "text", text: "发送中草稿" }] },
        { id: "u-pending", type: "userMessage", status: "pending", content: [{ type: "text", text: "pending 草稿" }] },
        { id: "u-opt", type: "userMessage", optimistic: true, content: [{ type: "text", text: "乐观占位" }] },
        { id: "u-steer", type: "userMessage", pendingSteering: true, content: [{ type: "text", text: "待生效引导" }] },
        { id: "u-rp", type: "userMessage", remotePendingInput: true, content: [{ type: "text", text: "未回执投影" }] },
        {
          id: "u-1",
          type: "userMessage",
          content: [{ type: "text", text: "第一条已确认提问".repeat(35) }], // 280 字符，超 240 上限应截断加省略号
        },
        { id: "a-1a", type: "agentMessage", phase: "commentary", text: "先分析一下..." },
        { id: "fc-1", type: "fileChange", changes: [{ path: "src/a.js" }, { path: "src/b.js" }, { path: "src/c.js" }] },
        { id: "cmd-1", type: "commandExecution", command: "npm test" },
        { id: "a-1b", type: "agentMessage", text: "第一段最终回复结论<!-- GOAL_COMPLETE -->" },
        {
          id: "u-2",
          type: "userMessage",
          remotePendingInput: true,
          remoteConfirmedInput: true, // 已回执确认的展示投影应保留
          content: [{ type: "text", text: "同一轮第二条追问" }],
        },
        { id: "web-1", type: "webSearch", query: "Elves docs" },
        { id: "a-2", type: "agentMessage", text: "第二段独立回复" },
      ],
    },
    // 无 AI 回复的轮次 -> replyState: "empty"
    makeTurn(2, { id: "turn-no-reply", turnSeq: 2, userText: "仅有提问尚未回复", replyText: null }),
  ];

  const entries = mod.buildMergedNavigationEntries({ turns, turnIndexEntries: [] });
  assert.equal(entries.length, 3);

  // 同轮多条使用稳定键 turnId:itemId 且互不冲突
  assert.equal(entries[0].entryKey, "turn-multi:u-1");
  assert.equal(entries[1].entryKey, "turn-multi:u-2");
  assert.equal(entries[2].entryKey, "turn-no-reply");

  // 顶部用户摘录单行截断 <= 240 字符
  assert.ok(entries[0].userPreview.length <= 240);
  assert.ok(entries[0].userPreview.endsWith("…"));

  // 分段回复隔离且剥离目标哨兵
  assert.equal(entries[0].replyState, "ready");
  assert.equal(entries[0].replyPreview, "第一段最终回复结论");
  assert.equal(entries[1].replyState, "ready");
  assert.equal(entries[1].replyPreview, "第二段独立回复");
  assert.equal(entries[2].replyState, "empty");
  assert.equal(entries[2].replyPreview, "");

  // 产出摘要：最多列 2 项，其余 +N；无产出不留白（长度 0）
  assert.equal(entries[0].artifacts.length, 2);
  assert.equal(entries[0].totalArtifacts, 4);
  assert.equal(entries[0].overflowArtifacts, 2);
  assert.equal(entries[1].artifacts.length, 1);
  assert.equal(entries[1].artifacts[0].kind, "web");
  assert.equal(entries[1].overflowArtifacts, 0);
  assert.equal(entries[2].artifacts.length, 0);
});

test("user-message-nav: 双源合并去重（已加载优先完整内容、未加载用 TurnIndexEntry、远端空数组无缝降级）", () => {
  const remoteIndex = [
    { turnSeq: 0, turnId: "t-0", role: "user", userPreview: "远端第 0 轮提问", status: "completed" },
    { turnSeq: 1, turnId: "t-1", role: "assistant", userPreview: "", status: "completed" }, // 非用户无预览轮次应跳过
    { turnSeq: 2, turnId: "t-2", role: "user", userPreview: "远端截断预览", status: "completed" },
    { turnSeq: 3, turnId: "t-3", role: "user", userPreview: "远端第 3 轮", status: "completed" },
  ];
  const localTurns = [
    makeTurn(2, { id: "t-2", turnSeq: 2, userText: "本地完整正文第 2 轮", replyText: "本地完整 AI 回复" }),
    makeTurn(4, { id: "t-4", turnSeq: 4, userText: "本地新增尚未入索引第 4 轮", replyText: "新回复" }),
  ];

  const merged = mod.buildMergedNavigationEntries({ turns: localTurns, turnIndexEntries: remoteIndex });
  assert.deepEqual(
    merged.map(e => e.turnId),
    ["t-0", "t-2", "t-3", "t-4"],
  );
  assert.equal(merged[0].loaded, false);
  assert.equal(merged[0].replyState, "remote");
  assert.equal(merged[1].loaded, true);
  assert.equal(merged[1].userPreview, "本地完整正文第 2 轮");
  assert.equal(merged[1].replyPreview, "本地完整 AI 回复");
  assert.equal(merged[2].loaded, false);
  assert.equal(merged[3].loaded, true);

  // 远端返回空数组时无缝降级为仅本地轮次
  const localOnly = mod.buildMergedNavigationEntries({ turns: localTurns, turnIndexEntries: [] });
  assert.deepEqual(
    localOnly.map(e => e.turnId),
    ["t-2", "t-4"],
  );
});

test("user-message-nav: TurnIndexCache 按 scope+threadId 隔离、30s TTL 与 32 会话 LRU 淘汰", () => {
  let clock = 1000;
  const cache = mod.createTurnIndexCache({ ttlMs: 30_000, maxThreads: 32, now: () => clock });

  cache.set("scope-a", "t-1", [{ turnSeq: 0, turnId: "x0", userPreview: "A" }]);
  cache.set("scope-b", "t-1", [{ turnSeq: 0, turnId: "y0", userPreview: "B" }]);
  assert.equal(cache.get("scope-a", "t-1")[0].userPreview, "A");
  assert.equal(cache.get("scope-b", "t-1")[0].userPreview, "B");

  // 30s 内新鲜，超过 30s 过期
  clock += 29_999;
  assert.ok(cache.get("scope-a", "t-1") !== null);
  clock += 2;
  assert.equal(cache.get("scope-a", "t-1"), null);

  // LRU 32 会话上限验证
  const lru = mod.createTurnIndexCache({ ttlMs: 60_000, maxThreads: 32, now: () => clock });
  for (let i = 0; i < 32; i++) lru.set("s", `thread-${i}`, [{ turnSeq: 0, turnId: `t-${i}` }]);
  assert.equal(lru.size(), 32);
  // 访问 thread-0 使其刷新为最近使用
  assert.ok(lru.get("s", "thread-0") !== null);
  // 再写入第 33 个会话 -> 应淘汰最久未用的 thread-1，保留 thread-0
  lru.set("s", "thread-32", [{ turnSeq: 0, turnId: "t-32" }]);
  assert.equal(lru.size(), 32);
  assert.ok(lru.get("s", "thread-0") !== null);
  assert.equal(lru.get("s", "thread-1"), null);
});

test("user-message-nav: BookmarkStore 容量上限裁剪与损坏 JSON 容错", () => {
  const brokenStorage = createMemoryStorage({ [mod.USER_MSG_NAV_BOOKMARK_STORAGE_KEY]: "{bad-json" });
  let clock = 100;
  const store = mod.createBookmarkStore({
    storage: brokenStorage,
    maxBuckets: 2,
    maxPerThread: 3,
    now: () => ++clock,
  });
  assert.deepEqual(store.list("s", "t1"), []);
  store.toggle("s", "t1", "k1");
  store.toggle("s", "t1", "k2");
  store.toggle("s", "t1", "k3");
  store.toggle("s", "t1", "k4");
  assert.deepEqual(store.list("s", "t1"), ["k2", "k3", "k4"], "超单会话上限应淘汰最早收藏");

  store.toggle("s", "t2", "a1");
  store.toggle("s", "t3", "b1");
  // 重新加载验证仅保留最近 2 个会话桶（t2、t3），最早的 t1 被淘汰
  store.reload();
  assert.deepEqual(store.list("s", "t1"), []);
  assert.deepEqual(store.list("s", "t2"), ["a1"]);
  assert.deepEqual(store.list("s", "t3"), ["b1"]);
});

test("ARCH-R22: channels.js::isNetworkFailure 准确区分网络异常与普通/中止错误，user-message-nav 不再导出废弃格式化器", () => {
  assert.equal("formatNavJumpFailureMessage" in mod, false, "user-message-nav.ts 不得再重新导出 formatNavJumpFailureMessage");
  assert.equal(typeof channelsMod.isNetworkFailure, "function", "channels.js 必须导出 isNetworkFailure");
  assert.equal(channelsMod.isNetworkFailure(new TypeError("Failed to fetch")), true);
  assert.equal(channelsMod.isNetworkFailure(new Error("普通错误")), false);
  assert.equal(channelsMod.isNetworkFailure(new DOMException("The operation was aborted", "AbortError")), false);
  assert.equal(channelsMod.isNetworkFailure(null), false);
  assert.equal(channelsMod.isNetworkFailure({}), false);
});

// ---------------------------------------------------------------------------
// LPK-pane-scroll-01 行为恢复回归测试（LP-0586 / LP-0588 / LP-0589 / LP-0523 / LP-0559 / LP-0581 / LP-0592）
// ---------------------------------------------------------------------------

let sharedViteServer = null;
let sharedViteCacheDir = null;
async function getPaneScrollSsrServer() {
  if (!sharedViteServer) {
    const os = await import("node:os");
    const { createServer } = await import("vite");
    sharedViteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), `elves-vite-nav-${process.pid}-`));
    sharedViteServer = await createServer({
      configFile: path.join(REPO_ROOT, "apps/elves-workspace/vite.config.ts"),
      root: path.join(REPO_ROOT, "apps/elves-workspace"),
      cacheDir: sharedViteCacheDir,
      server: { middlewareMode: true, ws: false },
      appType: "custom",
      logLevel: "error",
      optimizeDeps: { noDiscovery: true },
    });
  }
  return sharedViteServer;
}

test.after(async () => {
  if (sharedViteServer) {
    await sharedViteServer.close();
    sharedViteServer = null;
  }
  if (sharedViteCacheDir) {
    try {
      fs.rmSync(sharedViteCacheDir, { recursive: true, force: true });
    } catch {}
    sharedViteCacheDir = null;
  }
});

// LP-0586 + OPT-035：预览卡顶栏统一「跳转定位」、书签三态文案、去 AI 回复区、轻加载态、骨架屏与预览暂不可用
test("[LP-0586] UserMessageNavPreview 统一跳转文案、书签三态、去底部回复区、轻加载与骨架屏/暂不可用态", async () => {
  const server = await getPaneScrollSsrServer();
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const previewMod = await server.ssrLoadModule("/src/workspace/conversation/UserMessageNavPreview.tsx");

  assert.equal(typeof previewMod.resolveNavPreviewBookmarkCopy, "function", "UserMessageNavPreview 必须导出 resolveNavPreviewBookmarkCopy");
  assert.equal("resolveNavPreviewReplyView" in previewMod, false, "OPT-035：必须物理删除废弃的 resolveNavPreviewReplyView");
  assert.equal(typeof previewMod.resolveNavPreviewAttachments, "function", "OPT-035：必须导出 resolveNavPreviewAttachments");
  assert.equal(typeof previewMod.deriveItemMediaThumbs, "function", "OPT-035：必须导出 deriveItemMediaThumbs");

  // 1) 无稳定标识禁用文案 + 可用态加入/取消书签文案
  assert.equal(previewMod.resolveNavPreviewBookmarkCopy(false, false), "该消息尚无稳定标识，暂不支持书签");
  assert.equal(previewMod.resolveNavPreviewBookmarkCopy(true, false), "加入书签");
  assert.equal(previewMod.resolveNavPreviewBookmarkCopy(true, true), "取消书签");

  // 2) 实际组件 SSR 渲染校验 DOM 属性与文案
  const renderCard = (entry, extra = {}) =>
    renderToStaticMarkup(
      React.createElement(previewMod.NavPreviewBubble, {
        entry,
        bookmarked: false,
        topOffsetPx: 40,
        loading: false,
        bookmarkBtnRef: { current: null },
        onToggleBookmark: () => {},
        onJump: () => {},
        onKeyDown: () => {},
        onMouseEnter: () => {},
        onMouseLeave: () => {},
        ...extra,
      }),
    );

  // 未加载常态：顶栏统一「跳转定位」、无底部回复区、无常驻「点击加载并定位该轮历史」
  const disabledHtml = renderCard({
    id: "u-no-key",
    ordinal: 1,
    messageId: "u-no-key",
    turnId: null,
    userPreview: "无稳定标识消息",
    replyPreview: "",
    loaded: false,
    artifacts: [],
    bookmarkKey: null,
  });
  assert.match(disabledHtml, /aria-disabled="true"/);
  assert.match(disabledHtml, /aria-label="该消息尚无稳定标识，暂不支持书签"/);
  assert.match(disabledHtml, /title="该消息尚无稳定标识，暂不支持书签"/);
  assert.match(disabledHtml, /#1/);
  assert.match(disabledHtml, />跳转定位</);
  assert.doesNotMatch(disabledHtml, /点击加载并定位/);
  assert.doesNotMatch(disabledHtml, /data-role="user-msg-nav-reply"/);
  assert.doesNotMatch(disabledHtml, /data-role="user-msg-nav-loading"/);

  // 点击未加载项补载中：保留用户消息不清空，底部仅渲染一行轻量加载提示
  const loadingHtml = renderCard(
    {
      id: "u-1",
      ordinal: 2,
      messageId: "u-1",
      turnId: "t-1",
      userPreview: "远端轮次提问正文",
      replyPreview: "",
      loaded: false,
      artifacts: [],
      bookmarkKey: "t-1",
    },
    { loading: true, bookmarked: true },
  );
  assert.match(loadingHtml, /aria-disabled="false"/);
  assert.match(loadingHtml, /aria-label="取消书签"/);
  assert.match(loadingHtml, /title="取消书签"/);
  assert.match(loadingHtml, /远端轮次提问正文/);
  assert.match(loadingHtml, /data-role="user-msg-nav-loading"/);
  assert.match(loadingHtml, /正在加载该轮历史…/);

  // 已加载消息常态：去除 AI 回复与「暂无回复」，无底部状态栏
  const readyHtml = renderCard({
    id: "u-2",
    ordinal: 3,
    messageId: "u-2",
    turnId: "t-2",
    userPreview: "本地轮次",
    replyPreview: "不应再展示的 AI 回复",
    loaded: true,
    artifacts: [],
    bookmarkKey: "t-2",
  });
  assert.match(readyHtml, /aria-label="加入书签"/);
  assert.match(readyHtml, />跳转定位</);
  assert.doesNotMatch(readyHtml, /不应再展示的 AI 回复/);
  assert.doesNotMatch(readyHtml, /暂无回复/);
  assert.doesNotMatch(readyHtml, /data-role="user-msg-nav-reply"/);

  // 远端摘要拉取中（骨架屏）：2 条脉冲骨架条，不叠加冗余加载文字
  const skeletonHtml = renderCard({
    id: "u-skel",
    ordinal: 4,
    messageId: "u-skel",
    turnId: "t-skel",
    userPreview: "",
    replyPreview: "",
    loaded: false,
    previewState: "loading",
    artifacts: [],
    bookmarkKey: "t-skel",
  });
  assert.match(skeletonHtml, /data-role="user-msg-nav-skeleton"/);
  assert.equal((skeletonHtml.match(/data-role="user-msg-nav-skeleton-bar"/g) || []).length, 2, "骨架屏必须渲染 2 条脉冲骨架条");
  assert.doesNotMatch(skeletonHtml, /正在加载该轮历史/);

  // 预览暂不可用：中性次要文字，无红字、无重试按钮
  const unavailableHtml = renderCard({
    id: "u-unavail",
    ordinal: 5,
    messageId: "u-unavail",
    turnId: "t-unavail",
    userPreview: "",
    replyPreview: "",
    loaded: false,
    previewState: "unavailable",
    artifacts: [],
    bookmarkKey: "t-unavail",
  });
  assert.match(unavailableHtml, /预览暂不可用/);
  assert.match(unavailableHtml, /text-muted/);
  assert.doesNotMatch(unavailableHtml, /text-danger|user-msg-nav-retry-jump/);
});

// LP-0588：旧实现 ref/assets/harness/features/conversation/user-message-nav.js:1995-2048,2248-2264
test("[LP-0588] UserMessageNavRail onLostPointerCapture 防拖扫卡死与根节点 focusout/onBlur 关闭预览", async () => {
  const server = await getPaneScrollSsrServer();
  const navMod = await server.ssrLoadModule("/src/workspace/conversation/UserMessageNavRail.tsx");

  assert.equal(typeof navMod.shouldCloseNavPreviewOnBlur, "function", "UserMessageNavRail 必须导出 shouldCloseNavPreviewOnBlur");
  assert.equal(typeof navMod.resolveTrackPointerEndAction, "function", "UserMessageNavRail 必须导出 resolveTrackPointerEndAction");

  // 1) focusout / onBlur：焦点仍在 root 内不关；移出且指针不在轨道/预览卡内立即关闭；指针仍在预览卡内不误关
  const insideNode = {};
  const outsideNode = {};
  const fakeRoot = { contains: node => node === insideNode };
  assert.equal(
    navMod.shouldCloseNavPreviewOnBlur({ relatedTarget: insideNode, rootEl: fakeRoot, pointerInsideRail: false, pointerInsidePreview: false }),
    false,
    "焦点切至导航根节点内部（如移入预览书签按钮）不得关闭预览",
  );
  assert.equal(
    navMod.shouldCloseNavPreviewOnBlur({ relatedTarget: outsideNode, rootEl: fakeRoot, pointerInsideRail: false, pointerInsidePreview: false }),
    true,
    "焦点移出导航根节点且指针不在轨道/预览卡内时必须立即关闭预览",
  );
  assert.equal(
    navMod.shouldCloseNavPreviewOnBlur({ relatedTarget: null, rootEl: fakeRoot, pointerInsideRail: false, pointerInsidePreview: false }),
    true,
    "焦点移出且 relatedTarget 为空时必须立即关闭预览",
  );
  assert.equal(
    navMod.shouldCloseNavPreviewOnBlur({ relatedTarget: outsideNode, rootEl: fakeRoot, pointerInsideRail: false, pointerInsidePreview: true }),
    false,
    "指针仍在预览卡悬停桥接内时 focusout 不得误关预览",
  );

  // 2) lostpointercapture / pointercancel 清理 scrubbing，按 didScrubMove 抑制紧随 click，不匹配 pointerId 不误清
  assert.deepEqual(navMod.resolveTrackPointerEndAction({ activePointerId: 7, eventPointerId: 9, scrubbing: true, didScrubMove: true, isCancelOrLost: true }), {
    shouldEnd: false,
    suppressNextClick: false,
  });
  assert.deepEqual(navMod.resolveTrackPointerEndAction({ activePointerId: 7, eventPointerId: 7, scrubbing: true, didScrubMove: true, isCancelOrLost: true }), {
    shouldEnd: true,
    suppressNextClick: true,
  });
  assert.deepEqual(navMod.resolveTrackPointerEndAction({ activePointerId: 7, eventPointerId: 7, scrubbing: true, didScrubMove: false, isCancelOrLost: true }), {
    shouldEnd: true,
    suppressNextClick: false,
  });

  // 3) 校验 JSX 源码确实将 onLostPointerCapture 绑定到轨道、将 onBlur 绑定到根节点 aside
  const fs = await import("node:fs");
  const railSource = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/UserMessageNavRail.tsx"), "utf8");
  assert.match(railSource, /onLostPointerCapture=/, "轨道元素必须绑定 onLostPointerCapture");
  assert.match(railSource, /<aside[\s\S]{0,400}onBlur=/, "导航根节点 aside 必须绑定 onBlur 处理 focusout");
});

// LP-0589：旧用例搬自 ref/scripts/user-message-nav.test.mjs:1284 & user-message-nav.js:2050-2106
test("[LP-0589] UserMessageNavRail 键盘漫游：Alt+Arrow 避让、ArrowRight 先开预览验禁态、ArrowLeft 回焦刻度与 Escape 阻断冒泡", async () => {
  const server = await getPaneScrollSsrServer();
  const navMod = await server.ssrLoadModule("/src/workspace/conversation/UserMessageNavRail.tsx");

  assert.equal(typeof navMod.evaluateNavRailKeyAction, "function", "UserMessageNavRail 必须导出 evaluateNavRailKeyAction");

  // 1) 刻度按 ArrowDown / ArrowUp：altKey=false 移动焦点；altKey=true 不拦截不 preventDefault（避让全局快捷跳转）
  const downNoAlt = navMod.evaluateNavRailKeyAction({
    key: "ArrowDown",
    altKey: false,
    source: "tick",
    index: 1,
    totalEntries: 5,
    previewOpen: true,
    canBookmark: true,
  });
  assert.deepEqual(downNoAlt, { kind: "focus-tick", targetIndex: 2, preventDefault: true, stopPropagation: false });

  const upNoAlt = navMod.evaluateNavRailKeyAction({
    key: "ArrowUp",
    altKey: false,
    source: "tick",
    index: 2,
    totalEntries: 5,
    previewOpen: true,
    canBookmark: true,
  });
  assert.deepEqual(upNoAlt, { kind: "focus-tick", targetIndex: 1, preventDefault: true, stopPropagation: false });

  const downWithAlt = navMod.evaluateNavRailKeyAction({
    key: "ArrowDown",
    altKey: true,
    source: "tick",
    index: 1,
    totalEntries: 5,
    previewOpen: true,
    canBookmark: true,
  });
  assert.equal(downWithAlt.kind, "noop", "聚焦刻度时按 Alt+ArrowDown 必须放行给全局快捷键");
  assert.equal(downWithAlt.preventDefault, false);

  const upWithAlt = navMod.evaluateNavRailKeyAction({
    key: "ArrowUp",
    altKey: true,
    source: "tick",
    index: 2,
    totalEntries: 5,
    previewOpen: true,
    canBookmark: true,
  });
  assert.equal(upWithAlt.kind, "noop", "聚焦刻度时按 Alt+ArrowUp 必须放行给全局快捷键");
  assert.equal(upWithAlt.preventDefault, false);

  // 2) 刻度按 ArrowRight：预览未开先开预览；书签可用聚焦书签并 preventDefault；书签禁用只开预览不聚焦禁用按钮
  const rightClosedEnabled = navMod.evaluateNavRailKeyAction({
    key: "ArrowRight",
    altKey: false,
    source: "tick",
    index: 2,
    totalEntries: 5,
    previewOpen: false,
    canBookmark: true,
  });
  assert.deepEqual(rightClosedEnabled, {
    kind: "open-and-focus-bookmark",
    openPreview: true,
    focusBookmark: true,
    preventDefault: true,
    stopPropagation: false,
  });

  const rightClosedDisabled = navMod.evaluateNavRailKeyAction({
    key: "ArrowRight",
    altKey: false,
    source: "tick",
    index: 2,
    totalEntries: 5,
    previewOpen: false,
    canBookmark: false,
  });
  assert.deepEqual(rightClosedDisabled, {
    kind: "open-and-focus-bookmark",
    openPreview: true,
    focusBookmark: false,
    preventDefault: false,
    stopPropagation: false,
  });

  // 3) 预览卡书签按钮按 ArrowLeft：preventDefault 并回焦当前预览对应刻度
  const leftFromBookmark = navMod.evaluateNavRailKeyAction({
    key: "ArrowLeft",
    altKey: false,
    source: "bookmark",
    index: 3,
    totalEntries: 5,
    previewOpen: true,
    canBookmark: true,
  });
  assert.deepEqual(leftFromBookmark, { kind: "focus-tick", targetIndex: 3, preventDefault: true, stopPropagation: false });

  // 4) Escape：仅预览开启时关闭、preventDefault + stopPropagation 并抑制 focusin 重开回焦原刻度
  const escOpen = navMod.evaluateNavRailKeyAction({
    key: "Escape",
    altKey: false,
    source: "bookmark",
    index: 2,
    totalEntries: 5,
    previewOpen: true,
    canBookmark: true,
  });
  assert.deepEqual(escOpen, { kind: "close-preview", targetIndex: 2, preventDefault: true, stopPropagation: true, suppressFocusOpen: true });

  const escClosed = navMod.evaluateNavRailKeyAction({
    key: "Escape",
    altKey: false,
    source: "tick",
    index: 2,
    totalEntries: 5,
    previewOpen: false,
    canBookmark: true,
  });
  assert.equal(escClosed.kind, "noop", "预览未开启时按 Escape 不拦截冒泡");
  assert.equal(escClosed.stopPropagation, false);

  // LP-0589：原生 DOM keydown 监听必须绑定在 UserMessageNavRail 的 aside 容器上，在事件冒泡到 #messages 前调用 stopPropagation
  const navRailSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/UserMessageNavRail.tsx"), "utf8");
  assert.match(
    navRailSrc,
    /aside\.addEventListener\(["']keydown["']/,
    "LP-0589：UserMessageNavRail 必须在原生 aside DOM 上拦截 Escape keydown 并 stopPropagation，防止冒泡到 #messages",
  );
});

// LP-0523：旧用例搬自 ref/scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:4809 & composer.js:175-308
// OPT-042 5.5/5.6：收放判断统一收口至 resolvePaneDockLayout（仅手机竖屏主会话叠层态开启，桌面/电脑浏览器拉窄/侧边/平板横屏锁定），并承接原点击聚焦与跨 760px 恢复校验。
test("[LP-0523] ConversationPane 手机竖屏主会话叠层滚动收放、全端锁定判断与单一管线自动展开", async () => {
  const server = await getPaneScrollSsrServer();
  const paneMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPane.tsx");
  const dockLayoutMod = await server.ssrLoadModule("/src/workspace/conversation/paneDockLayout.ts");
  const mobileScrollMod = await server.ssrLoadModule("/src/workspace/conversation/useMobileComposerScroll.ts");

  assert.equal(typeof paneMod.createComposerScrollController, "function", "ConversationPane 必须导出 createComposerScrollController");
  assert.equal(typeof dockLayoutMod.resolvePaneDockLayout, "function", "paneDockLayout 必须导出 resolvePaneDockLayout");
  assert.equal(
    /(^|,\s*)\[role="listbox"\]/.test(mobileScrollMod.MOBILE_COMPOSER_POPUP_SELECTOR),
    false,
    'MOBILE_COMPOSER_POPUP_SELECTOR 不得包含裸 [role="listbox"]（会误命中常驻侧栏会话列表）',
  );

  let layoutInput = {
    paneKind: "main",
    isNarrowViewport: true,
    isTouchDevice: true,
    isDesktopClient: false,
    isAndroidContainer: false,
    hasThread: true,
    creating: false,
    editingMessage: false,
    editingQueued: false,
    hasActiveDock: false,
    hasTemporaryBanner: false,
    isCardReplaced: false,
    hasAuxBars: false,
  };
  let recheckCalls = 0;
  let focusCalls = 0;
  const collapsedChanges = [];

  const canCollapse = () => dockLayoutMod.resolvePaneDockLayout(layoutInput).collapse;
  const controller = paneMod.createComposerScrollController({
    enabled: true,
    isNarrowViewport: () => canCollapse(),
    canCollapseNow: () => canCollapse(),
    getInputHeight: () => 80,
    onRecheckFollowAtBottom: () => {
      recheckCalls += 1;
    },
    onCollapsedChange: collapsed => {
      collapsedChanges.push(collapsed);
    },
  });

  // 1) 手机竖屏主会话（<=760px + 触屏 + 非桌面客户端）上滑阅读正文平滑折叠（delta < 0 -> reveal 降低），到达 0 保持边界
  assert.equal(dockLayoutMod.resolvePaneDockLayout(layoutInput).scrollCollapseAttr, "enabled");
  assert.equal(controller.getReveal(), 1);
  assert.equal(controller.isCollapsed(), false);
  const step1 = controller.scrollConversation(-80, { scrollTop: 300, scrollHeight: 1200, clientHeight: 600 });
  assert.equal(step1.expandedNow, false);
  assert.equal(controller.getReveal(), 0.5);
  assert.equal(controller.isCollapsed(), true);
  assert.equal(collapsedChanges.at(-1), true);

  controller.scrollConversation(-120, { scrollTop: 180, scrollHeight: 1200, clientHeight: 600 });
  assert.equal(controller.getReveal(), 0);
  assert.equal(controller.isCollapsed(), true);

  // 2) 下滑展开至 1，recheckFollow=true 时通知复核底部贴底跟随
  const expandStep = controller.scrollConversation(200, { scrollTop: 500, scrollHeight: 1200, clientHeight: 600 }, { recheckFollow: true });
  assert.equal(expandStep.expandedNow, true);
  assert.equal(controller.getReveal(), 1);
  assert.equal(controller.isCollapsed(), false);
  assert.equal(recheckCalls, 1, "从折叠态恢复完全展开必须通知 recheckFollowAtBottom");

  // 3) 旧用例核心断言（18-skills-effort-approval-deck.case.mjs:4843）：expand({ recheckFollow: false }) 切会话展开不得误触发 recheckFollowAtBottom；点击收起表单展开并聚焦
  controller.scrollConversation(-160, { scrollTop: 200, scrollHeight: 1200, clientHeight: 600 });
  assert.equal(controller.isCollapsed(), true);
  controller.expand({ recheckFollow: false });
  assert.equal(controller.isCollapsed(), false);
  assert.equal(recheckCalls, 1, "expand({ recheckFollow: false }) 不得误触发 recheckFollowAtBottom");

  controller.scrollConversation(-160, { scrollTop: 200, scrollHeight: 1200, clientHeight: 600 });
  if (controller.getReveal() < 1) {
    controller.expand({ animated: true });
    focusCalls += 1;
  }
  assert.equal(controller.isCollapsed(), false);
  assert.equal(focusCalls, 1, "折叠态点击表单展开后必须主动聚焦输入框");
  assert.equal(recheckCalls, 2, "折叠恢复展开必须触发 recheckFollowAtBottom");

  // 4) 跨越 760px 切回宽屏：按 reveal < 1 判定原折叠态，恢复展开并通知复核贴底跟随
  controller.scrollConversation(-160, { scrollTop: 200, scrollHeight: 1200, clientHeight: 600 });
  layoutInput = { ...layoutInput, isNarrowViewport: false };
  assert.equal(dockLayoutMod.resolvePaneDockLayout(layoutInput).scrollCollapseAttr, "locked");
  controller.handleViewportChange(false);
  assert.equal(controller.getReveal(), 1);
  assert.equal(controller.isCollapsed(), false);
  assert.equal(recheckCalls, 3, "折叠态切回宽屏必须触发 recheckFollowAtBottom");

  // 5) OPT-042 5.5/5.6 全锁定场景：桌面客户端拉窄/触摸屏桌面拉窄/电脑浏览器拉窄/横屏/侧边/编辑消息/编辑排队/审批/临时横幅/替代卡片/顶部均不得折叠
  const lockedScenarios = [
    ["宽屏 >760px", { isNarrowViewport: false }],
    ["桌面客户端拉窄 <=760px", { isNarrowViewport: true, isDesktopClient: true, isTouchDevice: false }],
    ["桌面客户端触摸屏拉窄 <=760px", { isNarrowViewport: true, isDesktopClient: true, isTouchDevice: true }],
    ["电脑浏览器拉窄 <=760px（非触屏）", { isNarrowViewport: true, isDesktopClient: false, isTouchDevice: false, isAndroidContainer: false }],
    ["侧边会话", { paneKind: "side", isNarrowViewport: true, isTouchDevice: true }],
    ["行内编辑消息", { editingMessage: true }],
    ["编辑排队消息", { editingQueued: true }],
    ["审批/问答停靠态", { hasActiveDock: true }],
    ["五种临时横幅态", { hasTemporaryBanner: true }],
    ["外部占用或过期替代态", { isCardReplaced: true }],
  ];
  for (const [label, override] of lockedScenarios) {
    layoutInput = {
      ...layoutInput,
      paneKind: "main",
      isNarrowViewport: true,
      isTouchDevice: true,
      isDesktopClient: false,
      isAndroidContainer: false,
      editingMessage: false,
      editingQueued: false,
      hasActiveDock: false,
      hasTemporaryBanner: false,
      isCardReplaced: false,
      ...override,
    };
    assert.equal(dockLayoutMod.resolvePaneDockLayout(layoutInput).scrollCollapseAttr, "locked", `${label} 必须锁定收放`);
    controller.scrollConversation(-160, { scrollTop: 200, scrollHeight: 1200, clientHeight: 600 });
    assert.equal(controller.getReveal(), 1, `${label} 不得折叠输入区`);
  }

  // 恢复手机竖屏主会话但正文已在顶部（scrollTop<=0）不得折叠
  layoutInput = { ...layoutInput, isCardReplaced: false };
  assert.equal(dockLayoutMod.resolvePaneDockLayout(layoutInput).scrollCollapseAttr, "enabled");
  controller.scrollConversation(-160, { scrollTop: 0, scrollHeight: 1200, clientHeight: 600 });
  assert.equal(controller.getReveal(), 1, "正文已在顶部 scrollTop<=0 时上滑不得折叠");

  const sideController = paneMod.createComposerScrollController({
    enabled: false,
    isNarrowViewport: () => true,
    canCollapseNow: () => true,
  });
  sideController.scrollConversation(-160, { scrollTop: 200, scrollHeight: 1200, clientHeight: 600 });
  assert.equal(sideController.isCollapsed(), false, "侧边会话（composerScroll: false）不得折叠");
});

// LP-0559：旧实现 ref/assets/harness/features/conversation/history-state.js:94-129 & history-view.js:534-560
test("[LP-0559] 顶部历史分页按钮与轮次断层加载按钮：可见 UI、无 title 仅 aria-label 与加载中…禁用态联动", async () => {
  const server = await getPaneScrollSsrServer();
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const vtMod = await server.ssrLoadModule("/src/engines/virtual/VirtualizedTranscript.tsx");
  const paneMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPane.tsx");

  assert.equal(typeof vtMod.resolveHistoryLoadButtonState, "function", "VirtualizedTranscript 必须导出 resolveHistoryLoadButtonState");

  // 1) 状态裁决矩阵（对齐 syncHistoryLoadButtons）
  const idleOlder = vtMod.resolveHistoryLoadButtonState(
    { label: "加载更早的消息", historyPage: "older", turnId: "" },
    { loading: false, loadingOlder: false, loadingTurnId: "" },
  );
  assert.deepEqual(idleOlder, { disabled: false, text: "加载更早的消息", ariaLabel: "加载更早的消息" });

  const busyOlder = vtMod.resolveHistoryLoadButtonState(
    { label: "加载更早的消息", historyPage: "older", turnId: "" },
    { loading: true, loadingOlder: true, loadingTurnId: "" },
  );
  assert.deepEqual(busyOlder, { disabled: true, text: "加载中…", ariaLabel: "加载更早的消息" });

  const busyOlderTurnBtn = vtMod.resolveHistoryLoadButtonState(
    { label: "加载更早的过程记录", historyPage: "older", turnId: "turn-2" },
    { loading: true, loadingOlder: true, loadingTurnId: "" },
  );
  assert.deepEqual(busyOlderTurnBtn, { disabled: true, text: "加载更早的过程记录", ariaLabel: "加载更早的过程记录" });

  const busyTurnMatch = vtMod.resolveHistoryLoadButtonState(
    { label: "加载更早的过程记录", historyPage: "older", turnId: "turn-2" },
    { loading: true, loadingOlder: false, loadingTurnId: "turn-2" },
  );
  assert.deepEqual(busyTurnMatch, { disabled: true, text: "加载中…", ariaLabel: "加载更早的过程记录" });

  const busyTurnOther = vtMod.resolveHistoryLoadButtonState(
    { label: "加载更早的消息", historyPage: "older", turnId: "" },
    { loading: true, loadingOlder: false, loadingTurnId: "turn-2" },
  );
  assert.deepEqual(busyTurnOther, { disabled: true, text: "加载更早的消息", ariaLabel: "加载更早的消息" });

  // 2) VirtualizedTranscript 顶部可见「加载更早的消息」与「加载中…」渲染（无冗余 title，仅留 aria-label）
  const items = [{ id: "m-1", role: "user", turnId: "turn-1", text: "你好" }];
  const idleHtml = renderToStaticMarkup(
    React.createElement(vtMod.VirtualizedTranscript, {
      items,
      hasOlderItems: true,
      isLoadingOlder: false,
      onAtTopLoadOlder: () => {},
      renderItem: it => React.createElement("div", null, it.text),
    }),
  );
  assert.match(idleHtml, /class="[^"]*history-load[^"]*"/, "hasOlderItems=true 必须渲染可见 .history-load 按钮");
  assert.match(idleHtml, /data-history-page="older"/);
  assert.match(idleHtml, /aria-label="加载更早的消息"/);
  assert.match(idleHtml, />加载更早的消息<\/button>/);
  assert.doesNotMatch(idleHtml, /history-load[^>]*title=/, "带可见文字的历史加载按钮不得设置冗余 title 属性");

  const loadingHtml = renderToStaticMarkup(
    React.createElement(vtMod.VirtualizedTranscript, {
      items,
      hasOlderItems: true,
      isLoadingOlder: true,
      onAtTopLoadOlder: () => {},
      renderItem: it => React.createElement("div", null, it.text),
    }),
  );
  assert.match(loadingHtml, /disabled=""[^>]*>加载中…<\/button>|>加载中…<\/button>/);
  assert.match(loadingHtml, /disabled=""/);

  // 3) 轮次断层按钮（HistoryLoadButton / ConversationPane）渲染「加载更早的过程记录」与加载中态
  assert.equal(typeof paneMod.HistoryLoadButton, "function", "ConversationPane 必须导出 HistoryLoadButton");
  const turnGapHtml = renderToStaticMarkup(
    React.createElement(paneMod.HistoryLoadButton, {
      label: "加载更早的过程记录",
      historyPage: "older",
      turnId: "turn-9",
      loading: true,
      loadingTurnId: "turn-9",
      onClick: () => {},
    }),
  );
  assert.match(turnGapHtml, /data-turn-id="turn-9"/);
  assert.match(turnGapHtml, /aria-label="加载更早的过程记录"/);
  assert.match(turnGapHtml, /disabled=""/);
  assert.match(turnGapHtml, />加载中…<\/button>/);
  assert.doesNotMatch(turnGapHtml, /title=/);

  // LP-0559：ActivityGroup 内部轮次断层按钮同样须设置 aria-label、无 title，并在任意历史加载期间禁用；且 ConversationPaneActions 须统一管理顶部加载态与轮次断层按钮联动禁用
  const activitySrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ActivityGroup.tsx"), "utf8");
  assert.match(
    activitySrc,
    /resolveHistoryLoadButtonState/,
    "LP-0559：ActivityGroup 轮次断层按钮必须复用 resolveHistoryLoadButtonState 同步 aria-label、disabled 与加载中…文字",
  );
  const paneActionsSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPaneActions.tsx"), "utf8");
  assert.match(paneActionsSrc, /handleAtTopLoadOlder/, "LP-0559：ConversationPaneActions 须统一包装顶部加载更早消息状态以同步禁用全部轮次断层按钮");
});

// LP-0581：旧实现 ref/assets/harness/features/conversation/task-plan-scroll.js:1-265 & docs/product-standards/sessions/conversation.md#会话任务清单恢复
test("[LP-0581] mountTaskPlanScroll 250ms 滚轮轮次隔离、边界余量无缝交接、触屏手势与惯性衰减及清理", async () => {
  const server = await getPaneScrollSsrServer();
  const scrollMod = await server.ssrLoadModule("/src/workspace/conversation/taskPlanScroll.ts");

  assert.equal(typeof scrollMod.mountTaskPlanScroll, "function", "taskPlanScroll.ts 必须导出 mountTaskPlanScroll");
  assert.equal(typeof scrollMod.taskPlanScrollHandled, "function", "taskPlanScroll.ts 必须导出 taskPlanScrollHandled");

  // 构造轻量模拟 DOM（含 messages 容器与展开的 details.turn-plan-block > ul.turn-plan）
  let nowMs = 1000;
  const origPerfNow = performance.now;
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origElement = globalThis.Element;
  const origGetComputedStyle = globalThis.getComputedStyle;
  const origRaf = globalThis.requestAnimationFrame;
  const origCaf = globalThis.cancelAnimationFrame;

  class FakeEl {
    constructor(tag, classes = []) {
      this.tagName = tag.toUpperCase();
      this.isConnected = true;
      this.parentElement = null;
      this.children = [];
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.clientHeight = 0;
      this.open = false;
      this._rect = { top: 0, bottom: 200 };
      this._classes = new Set(classes);
      this._listeners = new Map();
      this.classList = {
        add: (...c) => c.forEach(x => this._classes.add(x)),
        remove: (...c) => c.forEach(x => this._classes.delete(x)),
        contains: c => this._classes.has(c),
      };
    }
    append(child) {
      child.parentElement = this;
      this.children.push(child);
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    closest(sel) {
      if (sel === ".turn-plan-block > .turn-plan") {
        let cur = this;
        while (cur) {
          if (cur._classes.has("turn-plan") && cur.parentElement?._classes.has("turn-plan-block")) return cur;
          cur = cur.parentElement;
        }
      }
      return null;
    }
    getBoundingClientRect() {
      return this._rect;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    dispatch(type, evt) {
      for (const fn of [...(this._listeners.get(type) || [])]) fn(evt);
    }
  }

  const winListeners = new Map();
  const docListeners = new Map();
  const rafQueue = new Map();
  let rafSeq = 1;
  let scope = "thread-1";

  try {
    performance.now = () => nowMs;
    globalThis.Element = FakeEl;
    globalThis.getComputedStyle = () => ({ overflowY: "auto", lineHeight: "20px", fontSize: "14px" });
    globalThis.window = {
      addEventListener: (t, fn) => {
        if (!winListeners.has(t)) winListeners.set(t, new Set());
        winListeners.get(t).add(fn);
      },
      removeEventListener: (t, fn) => winListeners.get(t)?.delete(fn),
      getSelection: () => ({ isCollapsed: true }),
    };
    globalThis.document = {
      hidden: false,
      addEventListener: (t, fn) => {
        if (!docListeners.has(t)) docListeners.set(t, new Set());
        docListeners.get(t).add(fn);
      },
      removeEventListener: (t, fn) => docListeners.get(t)?.delete(fn),
    };
    globalThis.requestAnimationFrame = cb => {
      const id = rafSeq++;
      rafQueue.set(id, cb);
      return id;
    };
    globalThis.cancelAnimationFrame = id => rafQueue.delete(id);

    const messages = new FakeEl("div", ["messages"]);
    messages.clientHeight = 500;
    messages.scrollHeight = 2000;
    messages.scrollTop = 200;
    messages._rect = { top: 0, bottom: 500 };

    const bodyText = new FakeEl("p");
    messages.append(bodyText);

    const details = new FakeEl("details", ["turn-plan-block"]);
    details.open = true;
    const planList = new FakeEl("ul", ["turn-plan"]);
    planList.clientHeight = 120;
    planList.scrollHeight = 220; // limit = 100
    planList.scrollTop = 80; // 距离底部还剩 20px
    planList._rect = { top: 100, bottom: 220 };
    const planItem = new FakeEl("li");
    planList.append(planItem);
    details.append(planList);
    messages.append(details);

    const convScrolls = [];
    const handle = scrollMod.mountTaskPlanScroll(messages, {
      getScope: () => scope,
      onConversationScroll: (used, meta) => convScrolls.push({ used, meta }),
    });
    assert.equal(messages.classList.contains("task-plan-scroll-enabled"), true);

    // 1) 从清单开始滚动 80px，清单仅剩 20px -> 清单滚 20px 至底（100），剩余 60px 无缝交接给会话（200 -> 260）
    let prevented = false;
    const wheel1 = {
      target: planItem,
      deltaX: 0,
      deltaY: 80,
      deltaMode: 0,
      cancelable: true,
      defaultPrevented: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      preventDefault() {
        prevented = true;
        this.defaultPrevented = true;
      },
    };
    messages.dispatch("wheel", wheel1);
    assert.equal(prevented, true);
    assert.equal(scrollMod.taskPlanScrollHandled(wheel1), true);
    assert.equal(planList.scrollTop, 100, "清单应先消费剩余 20px 到达底部");
    assert.equal(messages.scrollTop, 260, "会话应无缝接手未消费的 60px 余量");
    assert.equal(convScrolls.at(-1).used, 60);

    // 2) 同一轮内（100ms <= 250ms）即使反向向上滚，因为已交接给会话不再回交清单
    nowMs += 100;
    const wheel2 = {
      ...wheel1,
      deltaY: -40,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    messages.dispatch("wheel", wheel2);
    assert.equal(planList.scrollTop, 100, "同一轮交接给会话后不得回交清单");
    assert.equal(messages.scrollTop, 220, "反向滚动继续由会话消费");

    // 3) 超过 250ms 视为下一轮：从普通正文开始滚，随后 50ms 内指针移到清单上不换层，仍滚会话
    nowMs += 300;
    const wheelBody = {
      ...wheel1,
      target: bodyText,
      deltaY: 30,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    messages.dispatch("wheel", wheelBody);
    assert.equal(scrollMod.taskPlanScrollHandled(wheelBody), false, "从普通正文开始的滚动由浏览器执行，仅记录归属");
    nowMs += 50;
    const wheelPassPlan = {
      ...wheel1,
      target: planItem,
      deltaY: -30,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    messages.dispatch("wheel", wheelPassPlan);
    assert.equal(planList.scrollTop, 100, "从正文开始的同一轮滚动经过清单时不得换层");
    assert.equal(messages.scrollTop, 190);

    // 4) 触屏单指滑动 + 越过清单边界交接 + 松手惯性（含非正向帧跳过）
    nowMs += 400;
    planList.scrollTop = 90; // 剩 10px 到底
    const startEvt = { target: planItem, touches: [{ identifier: 1, clientX: 50, clientY: 160 }] };
    messages.dispatch("touchstart", startEvt);
    // 5px 小于 8px slop 防抖不触发滚动
    nowMs += 16;
    messages.dispatch("touchmove", { target: planItem, touches: [{ identifier: 1, clientX: 50, clientY: 155 }], defaultPrevented: false });
    assert.equal(planList.scrollTop, 90, "小于 8px 触摸抖动不得触发滚动");
    // 继续滑到 y=110（总 dy=50 >= 8px，delta=50）：清单消费 10px 至 100，会话接手 40px（190 -> 230）
    nowMs += 20;
    const move2 = { target: planItem, touches: [{ identifier: 1, clientX: 50, clientY: 110 }], defaultPrevented: false };
    messages.dispatch("touchmove", move2);
    assert.equal(scrollMod.taskPlanScrollHandled(move2), true);
    assert.equal(planList.scrollTop, 100);
    assert.equal(messages.scrollTop, 230);

    // touchend 启动惯性，rAF 首帧传非正向时间戳应跳过而不终止，下一正向帧推进会话滚动
    nowMs += 10;
    messages.dispatch("touchend", { touches: [] });
    assert.equal(rafQueue.size, 1, "松手有速度应启动惯性 rAF");
    const [[firstId, firstCb]] = [...rafQueue.entries()];
    rafQueue.delete(firstId);
    firstCb(nowMs - 2); // 非正向时间戳跳过
    assert.equal(rafQueue.size, 1, "非正向帧时间戳应续订 rAF 而不是终止惯性");
    const [[secondId, secondCb]] = [...rafQueue.entries()];
    rafQueue.delete(secondId);
    secondCb(nowMs + 16);
    assert.ok(messages.scrollTop > 230, "正向惯性帧应继续推进会话 scrollTop");

    // 4.5) OPT-042 A20：任务清单滚到顶后继续向上滚交接给会话，位移由 measureUserScrollDelta 只算一次并驱动手机端 2:1 收放，电脑端锁定不动
    const writerMod = await server.ssrLoadModule("/src/engines/virtual/transcriptScrollWriter.ts");
    const mobileScrollMod = await server.ssrLoadModule("/src/workspace/conversation/useMobileComposerScroll.ts");
    assert.equal(typeof writerMod.measureUserScrollDelta, "function", "A20: transcriptScrollWriter 必须导出 measureUserScrollDelta");
    nowMs += 400;
    planList.scrollTop = 0;
    messages.scrollTop = 400;
    const prevTopForA20 = messages.scrollTop;
    const wheelUpHandoff = {
      ...wheel1,
      target: planItem,
      deltaY: -60,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    messages.dispatch("wheel", wheelUpHandoff);
    assert.equal(messages.scrollTop, 340, "A20: 清单到顶后继续上滚 -60px 应交接给会话");
    const measuredOnce = writerMod.measureUserScrollDelta(messages, {
      scrollTop: messages.scrollTop,
      scrollHeight: messages.scrollHeight,
      clientHeight: messages.clientHeight,
      lastScrollTop: prevTopForA20,
    });
    assert.equal(measuredOnce, -60, "A20: 任务清单交接位移必须按 userInitiated 计一次 -60px");
    const measuredRepeat = writerMod.measureUserScrollDelta(messages, {
      scrollTop: messages.scrollTop,
      scrollHeight: messages.scrollHeight,
      clientHeight: messages.clientHeight,
      lastScrollTop: messages.scrollTop,
    });
    assert.equal(measuredRepeat, 0, "A20: 同位置再次读取不得重复计数");
    const phoneComposer = mobileScrollMod.createComposerScrollController({
      enabled: true,
      isNarrowViewport: () => true,
      canCollapseNow: () => true,
      getInputHeight: () => 80,
    });
    const desktopComposer = mobileScrollMod.createComposerScrollController({
      enabled: false,
      isNarrowViewport: () => false,
      canCollapseNow: () => false,
      getInputHeight: () => 80,
    });
    phoneComposer.scrollConversation(measuredOnce, { scrollTop: messages.scrollTop, scrollHeight: messages.scrollHeight, clientHeight: messages.clientHeight });
    desktopComposer.scrollConversation(measuredOnce, {
      scrollTop: messages.scrollTop,
      scrollHeight: messages.scrollHeight,
      clientHeight: messages.clientHeight,
    });
    assert.equal(phoneComposer.getReveal(), 1 - 60 / 160, "A20: 手机竖屏主会话应按 2:1 比例精确收起 60/160");
    assert.equal(desktopComposer.getReveal(), 1, "A20: 电脑端锁定收放时 reveal 保持 1");

    // 5) dispose 清理监听、停止惯性并移除类名
    handle.dispose();
    assert.equal(messages.classList.contains("task-plan-scroll-enabled"), false);
    assert.equal(rafQueue.size, 0, "dispose 必须取消未执行惯性帧");
  } finally {
    performance.now = origPerfNow;
    globalThis.window = origWindow;
    globalThis.document = origDocument;
    globalThis.Element = origElement;
    globalThis.getComputedStyle = origGetComputedStyle;
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCaf;
  }
});

// LP-0592：旧实现 ref/assets/harness/features/conversation/windowed-transcript.js:387-750 & history-view.js:454-522
test("[LP-0592] VirtualizedTranscript 与 ConversationPane 钉住编辑中/流式活跃/跳转锚点轮次防止滚动离屏被虚拟卸载", async () => {
  const server = await getPaneScrollSsrServer();
  const vtMod = await server.ssrLoadModule("/src/engines/virtual/VirtualizedTranscript.tsx");
  const paneMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPane.tsx");

  assert.equal(typeof paneMod.collectConversationPinnedItemIds, "function", "ConversationPane 必须导出 collectConversationPinnedItemIds");
  assert.equal(typeof vtMod.mergePinnedTranscriptIndices, "function", "VirtualizedTranscript 必须导出 mergePinnedTranscriptIndices");

  const items = Array.from({ length: 200 }, (_, i) => ({
    id: `item-${i}`,
    role: i % 2 === 0 ? "user" : "assistant",
    turnId: `turn-${Math.floor(i / 2)}`,
    text: `消息 ${i}`,
    streaming: i === 195,
  }));

  // 1) ConversationPane 收集编辑中、流式活跃（含 passiveActiveTurnId）与跳转锚点 Pin IDs
  const pinnedIds = paneMod.collectConversationPinnedItemIds({
    items,
    editingMessageId: "item-4",
    highlightedMessageId: "item-12",
    activeTurnId: "turn-97",
    passiveActiveTurnId: "turn-98",
  });
  assert.ok(pinnedIds.includes("item-4"), "正在行内编辑的消息必须被 Pin");
  assert.ok(pinnedIds.includes("item-12"), "跳转高亮锚点消息必须被 Pin");
  assert.ok(pinnedIds.includes("item-195"), "流式活跃消息必须被 Pin");
  assert.ok(pinnedIds.includes("item-196") && pinnedIds.includes("item-197"), "passiveActiveTurnId 对应轮次消息必须被 Pin");

  // 2) VirtualizedTranscript 合并 Pin 索引：即便距当前视口（150..160）超过 120 行，编辑中与锚点行也绝不被卸载
  const merged = vtMod.mergePinnedTranscriptIndices([150, 151, 152, 153, 154, 155], {
    pinnedIndices: [4, 12, 195],
    selectionRange: { start: 148, end: 151 },
    totalCount: items.length,
  });
  assert.equal(merged.includes(4), true, "远距编辑中行（距离 > 120）必须保活不得卸载");
  assert.equal(merged.includes(12), true, "远距跳转锚点行必须保活不得卸载");
  assert.equal(merged.includes(195), true, "流式活跃行必须保活不得卸载");
  assert.equal(merged.includes(148) && merged.includes(149), true, "划词选区必须保持连续区间");
  // 严格有序且无重复，且不把 13..147 全部挂载导致性能崩溃
  assert.deepEqual(
    merged,
    [...new Set(merged)].sort((a, b) => a - b),
  );
  assert.equal(merged.includes(80), false, "非选区远距 Pin 不得把中间百余行无关轮次全量挂载");

  // 3) 清除编辑/锚点/选区 Pin 后自动回收为常规视口窗口
  const released = vtMod.mergePinnedTranscriptIndices([150, 151, 152], {
    pinnedIndices: [],
    selectionRange: null,
    totalCount: items.length,
  });
  assert.deepEqual(released, [150, 151, 152]);

  // 4) 仅 turn.status === "inProgress"（无 thread.activeTurnId）以及同轮后项 streaming 时，须整轮（含首条 userMessage）均被 Pin 保活
  const pinnedByTurnStatus = paneMod.collectConversationPinnedItemIds({
    items: [
      { id: "u-0", role: "user", turnId: "turn-0", text: "用户0", streaming: false },
      { id: "a-0", role: "assistant", turnId: "turn-0", text: "回复0", streaming: false },
      { id: "u-1", role: "user", turnId: "turn-1", text: "用户1", streaming: false },
      { id: "a-1", role: "assistant", turnId: "turn-1", text: "回复1", streaming: true },
    ],
    turns: [
      { id: "turn-0", status: "inProgress" },
      { id: "turn-1", status: "completed" },
    ],
  });
  assert.ok(pinnedByTurnStatus.includes("u-0") && pinnedByTurnStatus.includes("a-0"), "turn.status==='inProgress' 轮次全部消息必须被 Pin 保活");
  assert.ok(pinnedByTurnStatus.includes("u-1") && pinnedByTurnStatus.includes("a-1"), "同轮后项 streaming=true 时前置 userMessage 也必须整轮保活");
  const paneActionsSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPaneActions.tsx"), "utf8");
  assert.match(paneActionsSrc, /turns\s*:/, "ConversationPaneActions 必须将 liveSlice?.turns 传入 collectConversationPinnedItemIds");
});

// ---------------------------------------------------------------------------
// LPK-root-nav-03：LP-0584 / LP-0585 / LP-0587 / LP-0193 / LP-0228 / LP-0562
// ---------------------------------------------------------------------------

// LP-0584 + OPT-035：/api/read/turnIndex 503 同步中静默降级，不渲染同步警告卡、不弹报错 Toast，保留本地刻度并在后续就绪后恢复
test("[LP-0584] /api/read/turnIndex 503 sessionStoreSyncing 静默降级：无警告卡无 Toast，保留本地刻度并在就绪后自动补齐", async () => {
  const server = await getPaneScrollSsrServer();
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const remoteMod = await server.ssrLoadModule("/src/workspace/conversation/useUserMessageNavRemote.ts");
  const navMod = await server.ssrLoadModule("/src/workspace/conversation/UserMessageNavRail.tsx");
  const partsMod = await server.ssrLoadModule("/src/workspace/conversation/UserMessageNavRailParts.tsx");

  assert.equal(typeof remoteMod.createTurnIndexRemoteController, "function", "useUserMessageNavRemote 必须导出 createTurnIndexRemoteController");
  assert.equal("NavSyncErrorNotice" in partsMod, false, "OPT-035：必须物理删除 NavSyncErrorNotice 同步警告卡组件");

  const serverMsg = "会话记录正在同步中，请稍后重试";
  const notices = [];
  let fetchAttempt = 0;
  let resolveSecond = null;
  const remoteTurns = Array.from({ length: 5 }, (_, i) => ({
    turnId: `t-sync-${i}`,
    turnSeq: i,
    userPreview: `远端同步问题 #${i}`,
    replyPreview: `远端回复 #${i}`,
  }));

  const ctrl = remoteMod.createTurnIndexRemoteController({
    scheduleIdle: cb => {
      cb();
      return () => {};
    },
    readTurnIndex: async (_threadId, _signal) => {
      fetchAttempt += 1;
      if (fetchAttempt === 1) {
        throw Object.assign(new Error(serverMsg), { code: 503, errorCode: "sessionStoreSyncing" });
      }
      return await new Promise(resolve => {
        resolveSecond = () => resolve({ turns: remoteTurns });
      });
    },
    onNotice: (msg, isError) => notices.push({ msg, isError }),
  });

  ctrl.sync({ enabled: true, scope: "scope-r02", threadId: "thread-r02-index-sync" });
  await new Promise(resolve => setTimeout(resolve, 0));

  const st1 = ctrl.getState();
  assert.equal(fetchAttempt, 1);
  assert.equal(st1.syncLoading, false, "首轮失败结束后 syncLoading 应复位为 false");
  assert.equal(notices.length, 0, "OPT-035：/api/read/turnIndex 503 失败必须静默降级，不得弹出报错 Toast");

  // 静默降级期间：保留本地已加载刻度，不渲染同步警告卡与「重试加载消息目录」按钮；本地不足门槛则不渲染导轨
  const localItems = Array.from({ length: 4 }, (_, i) => ({
    id: `local-u-${i}`,
    role: "user",
    turnId: `local-t-${i}`,
    text: `本地消息 ${i}`,
  }));
  const degradedHtml = renderToStaticMarkup(
    React.createElement(navMod.UserMessageNavRail, {
      items: localItems,
      leftGutterPx: 96,
      isDesktopMain: true,
      enabled: true,
      ownerScope: "scope-r02",
      threadId: "thread-r02-index-sync",
      remoteEntries: st1.remoteEntries,
      onJumpToMessage: () => {},
    }),
  );
  assert.match(degradedHtml, /data-role="user-msg-nav-track"/, "目录同步失败时必须保留本地已加载刻度");
  assert.doesNotMatch(degradedHtml, /user-msg-nav-sync-notice|重试加载消息目录|data-sync-error/, "不得渲染轨道下方同步警告卡");

  const emptyLocalHtml = renderToStaticMarkup(
    React.createElement(navMod.UserMessageNavRail, {
      items: [],
      leftGutterPx: 96,
      isDesktopMain: true,
      enabled: true,
      ownerScope: "scope-r02",
      threadId: "thread-r02-index-sync",
      remoteEntries: st1.remoteEntries,
      onJumpToMessage: () => {},
    }),
  );
  assert.equal(emptyLocalHtml, "", "本地不足门槛且远端同步失败时静默不显示导轨");

  // 后续同步就绪 / retry 后自动补齐全部 5 条远端目录项
  ctrl.retry();
  assert.equal(fetchAttempt, 2);
  resolveSecond?.();
  await new Promise(resolve => setTimeout(resolve, 0));

  const st2 = ctrl.getState();
  assert.equal(st2.syncLoading, false);
  assert.equal(st2.remoteEntries?.length, 5, "后续同步就绪后应自动补齐全部 5 条远端目录项");
  ctrl.dispose();
});

// LP-0585：旧用例搬自 ref/scripts/user-message-nav.test.mjs:650,685,992,1330
test("[LP-0585] 双源合并保留同轮多条已确认用户消息与 turnSeq 匹配，远端轻目录 30s TTL / 32 LRU 缓存、重试不污染全局缓存与切会话中止在途请求", async () => {
  const server = await getPaneScrollSsrServer();
  const navMod = await server.ssrLoadModule("/src/workspace/conversation/UserMessageNavRail.tsx");
  const remoteMod = await server.ssrLoadModule("/src/workspace/conversation/useUserMessageNavRemote.ts");

  assert.equal(typeof navMod.mergeLocalAndRemoteNavEntries, "function", "UserMessageNavRail 必须导出 mergeLocalAndRemoteNavEntries");

  // 1) 双源合并：同轮（turn-1）含两条已确认用户消息 + turnSeq-only 远端项匹配 + 远端未加载保留 + 本地新增尾部追加
  const localEntries = [
    {
      id: "u-1a",
      ordinal: 1,
      messageId: "u-1a",
      turnId: "turn-1",
      turnSeq: null,
      userPreview: "第一轮首条提问",
      replyPreview: "首条回复",
      loaded: true,
      artifacts: [],
      bookmarkKey: "u-1a",
    },
    {
      id: "u-1b",
      ordinal: 2,
      messageId: "u-1b",
      turnId: "turn-1",
      turnSeq: null,
      userPreview: "第一轮追问引导",
      replyPreview: "追问回复",
      loaded: true,
      artifacts: [],
      bookmarkKey: "u-1b",
    },
    {
      id: "u-seq2",
      ordinal: 3,
      messageId: "u-seq2",
      turnId: "turn-local-seq2",
      turnSeq: 2,
      userPreview: "按 turnSeq 命中的本地轮次",
      replyPreview: "本地回复 2",
      loaded: true,
      artifacts: [],
      bookmarkKey: "u-seq2",
    },
    {
      id: "u-fresh",
      ordinal: 4,
      messageId: "u-fresh",
      turnId: "turn-fresh",
      turnSeq: 4,
      userPreview: "远端尚未同步的最新提问",
      replyPreview: "",
      loaded: true,
      artifacts: [],
      bookmarkKey: "u-fresh",
    },
  ];
  const remoteEntries = [
    { id: "turn-0", ordinal: 1, turnId: "turn-0", turnSeq: 0, userPreview: "远端旧提问 0", replyPreview: "", loaded: false, bookmarkKey: "turn-0" },
    { id: "turn-1", ordinal: 2, turnId: "turn-1", turnSeq: 1, userPreview: "远端摘要 1", replyPreview: "", loaded: false, bookmarkKey: "turn-1" },
    { id: "seq:2", ordinal: 3, turnId: null, turnSeq: 2, userPreview: "远端 seq2", replyPreview: "", loaded: false, bookmarkKey: "seq:2" },
    { id: "turn-3", ordinal: 4, turnId: "turn-3", turnSeq: 3, userPreview: "远端未加载 3", replyPreview: "", loaded: false, bookmarkKey: "turn-3" },
  ];

  const merged = navMod.mergeLocalAndRemoteNavEntries(localEntries, remoteEntries);
  assert.deepEqual(
    merged.map(e => ({ id: e.id, loaded: e.loaded, ordinal: e.ordinal, turnSeq: e.turnSeq })),
    [
      { id: "turn-0", loaded: false, ordinal: 1, turnSeq: 0 },
      { id: "u-1a", loaded: true, ordinal: 2, turnSeq: 1 },
      { id: "u-1b", loaded: true, ordinal: 3, turnSeq: 1 },
      { id: "u-seq2", loaded: true, ordinal: 4, turnSeq: 2 },
      { id: "turn-3", loaded: false, ordinal: 5, turnSeq: 3 },
      { id: "u-fresh", loaded: true, ordinal: 6, turnSeq: 4 },
    ],
    "双源合并必须保留同一轮全部已确认用户消息、支持 turnSeq 匹配并继承 turnSeq",
  );
  // 远端空数组无缝降级为纯本地条目
  const degraded = navMod.mergeLocalAndRemoteNavEntries(localEntries, []);
  assert.deepEqual(
    degraded.map(e => e.id),
    ["u-1a", "u-1b", "u-seq2", "u-fresh"],
  );

  // 2) 远端轻目录缓存（30s TTL / scope 隔离）+ 重试仅刷新当前会话不破坏其他会话缓存 + 切会话立即 abort 在途请求
  let nowMs = 10_000;
  const calls = [];
  const abortedSignals = [];
  let resolveHangingA = null;
  const ctrl = remoteMod.createTurnIndexRemoteController({
    now: () => nowMs,
    scheduleIdle: cb => {
      cb();
      return () => {};
    },
    readTurnIndex: async (threadId, signal) => {
      calls.push(threadId);
      signal?.addEventListener?.("abort", () => abortedSignals.push(threadId));
      if (threadId === "thread-hang") {
        return await new Promise(resolve => {
          resolveHangingA = () => resolve({ turns: [{ turnId: "stale-t", turnSeq: 0, userPreview: "旧污染" }] });
        });
      }
      return {
        turns: Array.from({ length: 4 }, (_, i) => ({ turnId: `${threadId}-t${i}`, turnSeq: i, userPreview: `${threadId} 提问 ${i}` })),
      };
    },
  });

  // 先拉取 thread-B 写入缓存
  ctrl.sync({ enabled: true, scope: "scope-A", threadId: "thread-B" });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(calls, ["thread-B"]);

  // 切到 thread-A 拉取并执行一次 retry（使重试计数器递增）
  ctrl.sync({ enabled: true, scope: "scope-A", threadId: "thread-A" });
  await new Promise(resolve => setTimeout(resolve, 0));
  ctrl.retry();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(calls, ["thread-B", "thread-A", "thread-A"]);

  // 再切回 thread-B（仍在 30s TTL 内）必须命中缓存，不再发起网络请求
  nowMs += 5_000;
  ctrl.sync({ enabled: true, scope: "scope-A", threadId: "thread-B" });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(calls, ["thread-B", "thread-A", "thread-A"], "其他会话的 retry 不得破坏 thread-B 的 30s TTL 缓存");
  assert.equal(ctrl.getState().remoteEntries?.[0]?.turnId, "thread-B-t0");

  // 切换授权域 scope-B，不得复用到 scope-A 的缓存
  ctrl.sync({ enabled: true, scope: "scope-B", threadId: "thread-B" });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(calls.length, 4, "变更授权域后必须隔离缓存重新拉取");

  // 发起在途请求后立即切走会话，原请求必须被 abort 且迟到响应绝不污染新会话
  ctrl.sync({ enabled: true, scope: "scope-B", threadId: "thread-hang" });
  ctrl.sync({ enabled: true, scope: "scope-B", threadId: "thread-C" });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(abortedSignals.includes("thread-hang"), "切换会话必须立即 abort 原会话在途 turnIndex 请求");
  resolveHangingA?.();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(ctrl.getState().remoteEntries?.[0]?.turnId, "thread-C-t0", "旧会话迟到响应绝不得污染当前会话");
  ctrl.dispose();
});

// LP-0587 + OPT-035：远端跳转失败/不支持/目标已删完全静默中止（不弹 Toast、不渲染红字与重试按钮、绝不误跳相邻消息），保留 Alt+Arrow 跨远端与无障碍标签
test("[LP-0587] 远端跳转失败/不支持/目标已删完全静默中止、全局 Alt+ArrowUp/Down 跨远端步进与无障碍 aria-label 完整对齐", async () => {
  const server = await getPaneScrollSsrServer();
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const navMod = await server.ssrLoadModule("/src/workspace/conversation/UserMessageNavRail.tsx");
  const previewMod = await server.ssrLoadModule("/src/workspace/conversation/UserMessageNavPreview.tsx");

  assert.equal(typeof navMod.runRemoteNavEntryJump, "function", "UserMessageNavRail 必须导出 runRemoteNavEntryJump");
  assert.equal(typeof navMod.resolveGlobalNavShortcutTarget, "function", "UserMessageNavRail 必须导出 resolveGlobalNavShortcutTarget");

  const remoteEntry = {
    id: "turn-remote-0",
    ordinal: 1,
    messageId: "turn-remote-0",
    turnId: "turn-remote-0",
    turnSeq: 0,
    userPreview: "远端问题 #0",
    replyPreview: "",
    loaded: false,
    artifacts: [],
    bookmarkKey: "turn-remote-0",
  };

  // 1) 未提供 onJumpToRemoteTurn / not_found / 目标已删 / 503 / 抛异常 → 均完全静默中止（ok:false、绝不弹报错 Toast、绝不误跳相邻消息）
  const notices = [];
  const silentCases = [
    undefined,
    async () => ({ ok: false, reason: "not_found_or_unavailable" }),
    async () => ({ ok: true, found: false, turnId: null, messageId: null }),
    async () => ({ ok: false, reason: "session_store_syncing", errorCode: "sessionStoreSyncing", message: "会话记录正在同步中，请稍后重试" }),
    async () => {
      throw new Error("boom");
    },
  ];
  for (const onJumpToRemoteTurn of silentCases) {
    const res = await navMod.runRemoteNavEntryJump({
      entry: remoteEntry,
      signal: new AbortController().signal,
      onJumpToRemoteTurn,
      onNotice: (msg, isError) => notices.push({ msg, isError }),
    });
    assert.equal(res.ok, false, "失败或目标缺失必须返回 ok:false，绝不误跳相邻消息");
    assert.notEqual(res.aborted, true);
  }
  assert.equal(notices.length, 0, "OPT-035：点击补载失败/目标已删/不支持远端必须完全静默中止，不得调用 onNotice 弹报错 Toast");

  // 再次点击可重新触发并恢复成功
  const recovered = await navMod.runRemoteNavEntryJump({
    entry: remoteEntry,
    signal: new AbortController().signal,
    onJumpToRemoteTurn: async () => ({ ok: true, turnId: "turn-remote-0", messageId: "u-remote-0" }),
    onNotice: (msg, isError) => notices.push({ msg, isError }),
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.messageId, "u-remote-0");
  assert.equal(recovered.turnId, "turn-remote-0");

  // LP-0587 & LP-0159：AST 校验 ConversationPaneScrollHelpers 跳转在 reduced-motion 下降级非 smooth 且目标缺失返回 false，ConversationPaneParts 透传返回值
  const { program: scrollHelperAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPaneScrollHelpers.ts"));
  let jumpHasReducedMotion = false;
  let jumpReturnsFalse = false;
  walkAst(scrollHelperAst, node => {
    if (node.type !== "VariableDeclarator" || node.id?.name !== "executeJumpToMessage") return;
    jumpHasReducedMotion = hasAstNode(node.init, n => {
      const s = getStaticStringValue(n);
      return Boolean(s && s.includes("prefers-reduced-motion"));
    });
    jumpReturnsFalse = hasAstNode(node.init, n => n.type === "ReturnStatement" && n.argument?.type === "Literal" && n.argument.value === false);
  });
  assert.equal(jumpHasReducedMotion, true, "LP-0159：executeJumpToMessage 在 prefers-reduced-motion 下必须降级为 auto 非 smooth 滚动");
  assert.equal(jumpReturnsFalse, true, "LP-0587：executeJumpToMessage 在目标缺失时必须返回 false");

  const { program: panePartsAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPaneParts.tsx"));
  let lockForwardsBool = false;
  walkAst(panePartsAst, node => {
    if (node.type !== "VariableDeclarator" || node.id?.name !== "handleJumpToMessageWithLock") return;
    lockForwardsBool = hasAstNode(
      node.init,
      n => n.type === "ReturnStatement" && n.argument?.type === "CallExpression" && Boolean(getMemberPath(n.argument.callee)?.endsWith(".handleJumpToMessage")),
    );
  });
  assert.equal(lockForwardsBool, true, "LP-0587：handleJumpToMessageWithLock 必须透传 handleJumpToMessage 的布尔返回值");

  // abort 时同样静默取消
  const abortCtrl = new AbortController();
  abortCtrl.abort();
  const aborted = await navMod.runRemoteNavEntryJump({
    entry: remoteEntry,
    signal: abortCtrl.signal,
    onJumpToRemoteTurn: async () => ({ ok: false, reason: "aborted" }),
    onNotice: (msg, isError) => notices.push({ msg, isError }),
  });
  assert.equal(aborted.aborted, true);
  assert.equal(notices.length, 0, "被取消或失败的远端跳转均不得弹错误通知");

  // 2) 全局 Alt+ArrowUp / Alt+ArrowDown 支持跨到远端未加载条目
  const allEntries = [
    remoteEntry,
    { ...remoteEntry, id: "turn-remote-1", ordinal: 2, messageId: "turn-remote-1", turnId: "turn-remote-1", turnSeq: 1 },
    { ...remoteEntry, id: "u-local-2", ordinal: 3, messageId: "u-local-2", turnId: "turn-2", turnSeq: 2, loaded: true },
    { ...remoteEntry, id: "u-local-3", ordinal: 4, messageId: "u-local-3", turnId: "turn-3", turnSeq: 3, loaded: true },
  ];
  const stepToRemote = navMod.resolveGlobalNavShortcutTarget({
    entries: allEntries,
    activeMessageId: "u-local-2",
    fallbackEntryId: null,
    key: "ArrowUp",
  });
  assert.equal(stepToRemote?.id, "turn-remote-1", "Alt+ArrowUp 应能从本地首条跨入远端未加载轮次");
  assert.equal(stepToRemote?.loaded, false);
  const stepFurtherRemote = navMod.resolveGlobalNavShortcutTarget({
    entries: allEntries,
    activeMessageId: null,
    fallbackEntryId: "turn-remote-1",
    key: "ArrowUp",
  });
  assert.equal(stepFurtherRemote?.id, "turn-remote-0", "连续按 Alt+ArrowUp 应沿最近导航锚点继续跨到更早远端轮次");

  // 3) 无障碍语义标签（aria-label 与 role）严格对齐且不再渲染错误重试按钮
  const railHtml = renderToStaticMarkup(
    React.createElement(navMod.UserMessageNavRail, {
      items: Array.from({ length: 4 }, (_, i) => ({ id: `u-${i}`, role: "user", turnId: `t-${i}`, text: `消息 ${i}` })),
      leftGutterPx: 96,
      isDesktopMain: true,
      enabled: true,
      ownerScope: "scope-aria",
      threadId: "t-aria",
      onJumpToMessage: () => {},
    }),
  );
  assert.match(railHtml, /aria-label="用户消息导航"/, "导航容器 aria-label 必须为「用户消息导航」");
  assert.match(railHtml, /aria-label="用户消息刻度列表"/, "刻度列表 aria-label 必须为「用户消息刻度列表」");

  const previewHtml = renderToStaticMarkup(
    React.createElement(previewMod.NavPreviewBubble, {
      entry: remoteEntry,
      bookmarked: false,
      topOffsetPx: 40,
      loading: false,
      bookmarkBtnRef: { current: null },
      onToggleBookmark: () => {},
      onJump: () => {},
      onKeyDown: () => {},
      onMouseEnter: () => {},
      onMouseLeave: () => {},
    }),
  );
  assert.match(previewHtml, /role="region"/, "预览卡必须声明 role=region");
  assert.match(previewHtml, /aria-label="用户消息预览"/, "预览卡 aria-label 必须为「用户消息预览」");
  assert.doesNotMatch(previewHtml, /user-msg-nav-retry-jump|text-danger/, "OPT-035：预览卡不得再渲染红色报错或重试按钮");
});

// LP-0193：旧用例搬自 ref/scripts/windowed-transcript.test.mjs:4317（全部 25 条能力透传断言）
test("[LP-0193] ConversationPane 真实透传完整能力上下文给 describeMessageObject，杜绝旧大布尔架空（覆盖三后端/只读/审批/忙碌/停止/编辑互斥/侧边）", async () => {
  const server = await getPaneScrollSsrServer();
  const paneMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPane.tsx");
  const rowMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationMessageRow.tsx");
  const capObjMod = await import("../assets/harness/core/object-capabilities.js");

  assert.equal(typeof paneMod.resolvePaneMessageActions, "function", "ConversationPane 必须导出 resolvePaneMessageActions 统一透传完整能力上下文");

  const mainPane = {
    paneId: "main-pane",
    paneKind: "main",
    threadId: "codex-r1-arch005",
    backend: "codex",
    bindingEpoch: 1,
    capabilities: { readOnly: false, canApprove: true, canSend: true, canQuote: true, canEditMessages: true, canFork: true },
  };
  const userItem = {
    id: "u-arch005-1",
    role: "user",
    turnId: "turn-arch005-1",
    text: "你好",
    createdAtMs: 1700000000000,
    canForkTurn: true,
  };
  const agentItem = {
    id: "a-arch005-1",
    role: "assistant",
    turnId: "turn-arch005-1",
    text: "收到",
    createdAtMs: 1700000001000,
    canForkTurn: true,
  };
  const threadCapabilities = { messageEdit: true, fork: true, forkHistory: true };

  const capture = (item, overrides = {}) => {
    let observedEnv = null;
    const caps = paneMod.resolvePaneMessageActions({
      item,
      pane: mainPane,
      connected: true,
      isRunning: false,
      busy: false,
      stopping: false,
      pending: false,
      compacting: false,
      hasPendingRequests: false,
      editingMessage: false,
      editingQueuedMessage: false,
      isLastUserMessage: item.role === "user",
      isLastVisibleTurn: true,
      threadCapabilities,
      forkHistorySupported: true,
      hasEditHandler: true,
      hasForkHandler: true,
      describeMessage: (msg, env) => {
        observedEnv = env;
        return capObjMod.describeMessageObject(msg, env);
      },
      ...overrides,
    });
    return { env: observedEnv, caps };
  };

  // 1) 正向：空闲健康主会话，透传完整上下文且 canEdit / canFork 均开放
  const userOk = capture(userItem);
  const agentOk = capture(agentItem);
  assert.ok(userOk.env && agentOk.env);
  assert.equal(userOk.env.backend, "codex");
  assert.equal(userOk.env.capabilities?.fork, true);
  assert.equal(userOk.env.connected, true);
  assert.equal(userOk.env.isSideThread, false);
  assert.equal(userOk.env.isSubagent, false);
  assert.equal(userOk.env.hasPendingRequests, false);
  assert.equal(userOk.env.compacting, false);
  assert.equal(userOk.env.busy, false);
  assert.equal(userOk.env.stopping, false);
  assert.equal(userOk.env.pending, false);
  assert.equal(userOk.env.editingMessage, false);
  assert.equal(userOk.env.editingQueuedMessage, false);
  assert.equal(userOk.caps.canEdit, true, "健康主会话末条用户消息应允许编辑");
  assert.equal(agentOk.caps.canFork, true, "健康主会话已结束回复应允许分支");
  assert.equal(agentOk.caps.forkDisabled, false);

  // 2) 负向：存在待处理审批请求（hasPendingRequests: true）——即使 editSupported=true，也由 describeMessageObject 拦下 canEdit
  const userWithReq = capture(userItem, { hasPendingRequests: true });
  assert.equal(userWithReq.env.hasPendingRequests, true);
  assert.equal(userWithReq.env.editSupported, true, "editSupported 仅表达面板级支持，不得掩盖运行态明细");
  assert.equal(userWithReq.caps.canEdit, false, "describeMessageObject 须依据真实透传的 hasPendingRequests 禁用编辑");
  assert.ok(userWithReq.caps.disabledReasons.edit?.includes("审批"));

  // 3) 负向：busy=true / stopping=true / pending=true / editingMessage=true / editingQueuedMessage=true 时禁用编辑与分支
  const userBusy = capture(userItem, { busy: true });
  const agentBusy = capture(agentItem, { busy: true });
  assert.equal(userBusy.env.busy, true);
  assert.equal(userBusy.caps.canEdit, false, "busy=true 时 describeMessageObject 须禁用编辑");
  assert.equal(agentBusy.caps.forkDisabled, true, "busy=true 时 forkDisabled 须为 true");

  const userStopping = capture(userItem, { stopping: true });
  assert.equal(userStopping.env.stopping, true);
  assert.equal(userStopping.caps.canEdit, false, "stopping=true 时须禁用编辑");

  const userEditingOther = capture(userItem, { editingMessage: true });
  const agentEditingQueued = capture(agentItem, { editingQueuedMessage: true });
  assert.equal(userEditingOther.caps.canEdit, false, "面板存在编辑态时互斥禁用编辑");
  assert.equal(agentEditingQueued.caps.forkDisabled, true, "编辑排队消息时禁用分支");

  // 4) Codex 运行中（isRunning=true）：用户消息禁编辑，但已结束历史回复仍允许分支；Antigravity 运行中分支禁用
  const codexRunningUser = capture(userItem, { isRunning: true });
  const codexRunningAgent = capture(agentItem, { isRunning: true });
  assert.equal(codexRunningUser.env.turnInProgress, true, "Codex 运行中必须真实透传 turnInProgress=true");
  assert.equal(codexRunningUser.caps.canEdit, false, "Codex 运行中禁止编辑用户消息");
  assert.equal(codexRunningAgent.caps.canFork, true, "Codex 运行中允许从已结束历史回复分支");

  const agyRunningAgent = capture(agentItem, {
    pane: { ...mainPane, backend: "antigravity" },
    isRunning: true,
  });
  assert.equal(agyRunningAgent.caps.forkDisabled, true, "Antigravity 运行中须禁用分支");

  // 5) 负向：侧边会话 paneKind="side" 时由真实透传的 isSideThread=true 拦截编辑与分支
  const sidePane = { ...mainPane, paneKind: "side" };
  const userSide = capture(userItem, { pane: sidePane });
  const agentSide = capture(agentItem, { pane: sidePane });
  assert.equal(userSide.env.isSideThread, true);
  assert.equal(userSide.caps.canEdit, false, "侧边会话须由 describeMessageObject 禁用编辑");
  assert.equal(agentSide.caps.canFork, false, "侧边会话须由 describeMessageObject 隐藏分支");

  // 6) 负向：断线 / 只读 / 空用户消息
  const offlineUser = capture(userItem, { connected: false });
  assert.equal(offlineUser.caps.canEdit, false, "断线时须禁用编辑");
  const readOnlyAgent = capture(agentItem, { pane: { ...mainPane, capabilities: { ...mainPane.capabilities, readOnly: true } } });
  assert.equal(readOnlyAgent.caps.forkDisabled, true, "只读时须禁用分支");

  // 7) buildMessageRowProps 真实透传运行态字段（busy/stopping/pending/editingQueuedMessage/hasAnyEditingMessage/threadCapabilities）
  const built = rowMod.buildMessageRowProps({
    props: {
      pane: mainPane,
      items: [userItem, agentItem],
      busy: true,
      stopping: true,
      hasPendingReceipt: true,
      editingMessageId: "u-other",
      editingQueued: true,
      threadCapabilities,
      forkHistorySupported: true,
    },
    item: userItem,
    isLastItem: false,
    isLastUserMessage: true,
    isLastVisibleTurn: true,
    isRunning: false,
    hasActiveDock: true,
    collapsedRetryCount: 0,
    interactions: {
      highlightedMessageId: null,
      handleJumpToQuoteSource: () => {},
      handleOpenMediaImage: () => {},
      handleOpenMediaVideo: () => {},
      handlePreviewMarkdownMedia: () => {},
      handlePreviewVideo: () => {},
    },
    onToggleActivity: () => {},
  });
  assert.equal(built.busy, true);
  assert.equal(built.stopping, true);
  assert.equal(built.pending, true);
  assert.equal(built.hasAnyEditingMessage, true);
  assert.equal(built.editingQueuedMessage, true);
  assert.equal(built.isLastUserMessage, true);
  assert.equal(built.isLastVisibleTurn, true);
  assert.deepEqual(built.threadCapabilities, threadCapabilities);
});

// LP-0228：旧用例搬自 ref/scripts/conversation-pane.test.mjs:674,1333,1396（跨模块架构边界契约 + threadReadOnly/approvalsAllowed 主链路 + AGY-010 B3b/B3c）
test("[LP-0228] 跨模块架构边界契约、WorkspaceRootApp 接入 threadReadOnly/approvalsAllowed 与 AGY-010 B3b/B3c 多轮连续后缀裁切", async () => {
  const server = await getPaneScrollSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const overlayMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/overlay-coordinator.ts");
  const modelMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/session-model.ts");
  const approvalReqMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/approval-requests.ts");
  const approvalStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/approval-state.ts");
  const capMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/capabilities.ts");
  const paneRegMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/pane-registry.ts");
  const sentDisplayMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/sent-display.ts");
  const historyMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/history.ts");
  const stateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");

  // 1) WorkspaceRootApp 接入 capabilities.threadReadOnly 与 approvalsAllowed 裁决
  assert.equal(typeof rootMod.resolveMainPaneReadOnly, "function", "WorkspaceRootApp 必须导出 resolveMainPaneReadOnly");
  assert.equal(typeof rootMod.canSubmitMainPaneApproval, "function", "WorkspaceRootApp 必须导出 canSubmitMainPaneApproval");

  assert.equal(
    rootMod.resolveMainPaneReadOnly({
      authReadOnly: false,
      creating: false,
      selectedThreadId: "t-missing",
      thread: null,
      externalWriter: false,
      missingThread: true,
      isProtocolThreadReadOnly: () => false,
    }),
    true,
    "缺失会话态必须判定主面板只读",
  );
  assert.equal(
    rootMod.resolveMainPaneReadOnly({
      authReadOnly: false,
      creating: false,
      selectedThreadId: "t-proto-ro",
      thread: { id: "t-proto-ro" },
      externalWriter: false,
      missingThread: false,
      isProtocolThreadReadOnly: id => id === "t-proto-ro",
    }),
    true,
    "protocol/session/capabilities.threadReadOnly 返回 true 时主面板必须判定只读",
  );
  assert.equal(
    rootMod.canSubmitMainPaneApproval({
      target: { id: "t-proto-ro", backend: "codex" },
      sessionSnapshot: { allowApprovals: true, claudeAllowApprovals: false, antigravityAllowApprovals: false },
      readOnly: true,
    }),
    false,
    "只读会话绝不得允许提交审批",
  );
  assert.equal(
    rootMod.canSubmitMainPaneApproval({
      target: { id: "claude-1", backend: "claude" },
      sessionSnapshot: { allowApprovals: true, claudeAllowApprovals: false, antigravityAllowApprovals: true },
      readOnly: false,
    }),
    false,
    "跨后端审批权限必须独立裁决，不得串用 Codex allowApprovals",
  );
  assert.equal(
    rootMod.canSubmitMainPaneApproval({
      target: { id: "claude-1", backend: "claude" },
      sessionSnapshot: { allowApprovals: false, claudeAllowApprovals: true, antigravityAllowApprovals: false },
      readOnly: false,
    }),
    true,
  );

  // 2) 跨模块架构边界契约（搬自 ref/scripts/conversation-pane.test.mjs:674）
  assert.equal(overlayMod.WORKSPACE_READER_SELECTOR, ".workspace-reader");
  assert.equal(typeof overlayMod.dismissOverlaysOutside, "function");
  assert.equal(typeof overlayMod.dismissUnfocusedOverlays, "function");
  assert.equal(typeof overlayMod.handleOverlayEscape, "function");
  assert.equal(typeof modelMod.reduceSessionLifecycle, "function");
  assert.equal(typeof modelMod.applySideIdleReleasedToThread, "function");
  assert.equal(typeof modelMod.subscribeSessionStore, "function");
  assert.equal(typeof modelMod.publishSessionStoreUpdate, "function");
  assert.equal(typeof modelMod.reconcileThreadReadSnapshot, "function");
  assert.equal(typeof modelMod.resolveSessionBodyPlaceholder, "function");
  assert.equal(typeof modelMod.isSessionReadOnlyByLifecycle, "function");

  // approval-requests 原子替换异步提问且保留阻塞审批
  const qState = approvalStateMod.blockingRequestState("t-async-q-lp0228");
  qState.requests = [
    { id: "blk-keep", method: "item/commandExecution/requestApproval" },
    { id: "q-old", method: "remote/requestUserInputAsync" },
  ];
  approvalReqMod.syncAsyncQuestionsInBlockingState("t-async-q-lp0228", [{ id: "q-new", method: "remote/requestUserInputAsync" }]);
  assert.deepEqual(
    qState.requests.map(r => r.id),
    ["blk-keep", "q-new"],
    "syncAsyncQuestionsInBlockingState 必须原子替换异步提问并保留阻塞审批",
  );

  // capabilities.threadReadOnly 在面板 state.threadMissing === true 时必须判定只读
  const missingPane = { paneId: "pane-missing-lp0228", threadId: "t-missing-lp0228", kind: "side", state: { threadMissing: true } };
  paneRegMod.registerConversationPane(missingPane);
  try {
    assert.equal(capMod.threadReadOnly("t-missing-lp0228"), true, "capabilities.threadReadOnly 在 state.threadMissing === true 时必须判只读");
  } finally {
    paneRegMod.unregisterConversationPane(missingPane);
  }

  // SessionModel 同线程订阅广播跳过源面板
  const updates = [];
  const unsub = modelMod.subscribeSessionStore("contract-scope-lp0228", "t-sub-lp0228", "pane-B", payload => updates.push(payload));
  try {
    modelMod.publishSessionStoreUpdate("contract-scope-lp0228", "t-sub-lp0228", "pane-A", "read-sync");
    assert.equal(updates.length, 1);
    assert.equal(updates[0].sourceOwnerId, "pane-A");
    assert.equal(updates[0].reason, "read-sync");
  } finally {
    unsub();
  }

  // 3) [B3b] & [B3c] AGY-010 完整多轮连续后缀裁切与 knownTurnIds/claudeOrder 对账（搬自 ref/scripts/conversation-pane.test.mjs:1333,1396）
  const prevSession = stateMod.session;
  const makeCompletedQaTurn = n => ({
    id: `t${n}`,
    status: "completed",
    items: [
      { id: `u${n}`, type: "userMessage", clientUserMessageId: `c${n}`, content: [{ type: "text", text: `提问 ${n}` }] },
      { id: `a${n}`, type: "agentMessage", status: "completed", text: `回复 ${n}` },
    ],
  });
  const shape = turns => turns.map(turn => `${turn.id}:${turn.items.map(item => item.type[0]).join("")}`).join(" ");
  stateMod.setSession({ device: { id: "lp0228-dev", createdAtMs: 1 } });
  sentDisplayMod.sentMessageDisplays.clear();
  try {
    // [B3b]
    const threadId = "thread-agy010-lp0228";
    const all = [1, 2, 3, 4, 5, 6].map(makeCompletedQaTurn);
    const order = all.map(t => t.id);
    for (const turn of all) {
      const payload = { threadId, clientUserMessageId: `c${turn.id.slice(1)}`, prompt: `提问 ${turn.id.slice(1)}` };
      sentDisplayMod.confirmSendDisplay(payload, {
        ok: true,
        threadId,
        turnId: turn.id,
        clientUserMessageId: payload.clientUserMessageId,
        deliveryState: "accepted",
      });
    }
    sentDisplayMod.withSentMessageDisplays(all, threadId, { knownTurnIds: order });
    const windowed = all.slice(2);
    const displayed = sentDisplayMod.withSentMessageDisplays(windowed, threadId, { knownTurnIds: order });
    assert.equal(shape(displayed), "t3:ua t4:ua t5:ua t6:ua", "已退出窗口的完整轮次不得只剩提问被补回");
    const unknownOrder = sentDisplayMod.withSentMessageDisplays(windowed, threadId);
    assert.ok(
      unknownOrder.some(turn => turn.id === "t1"),
      "没有权威顺序时不能凭空丢弃已确认消息",
    );
    const emptyWindow = sentDisplayMod.withSentMessageDisplays([], threadId, { knownTurnIds: order });
    assert.ok(
      emptyWindow.flatMap(turn => turn.items).some(item => item.clientId === "c1" || item.clientUserMessageId === "c1"),
      "迟到空快照不得让已确认消息消失",
    );
    const fresh = { threadId, clientUserMessageId: "c7", prompt: "提问 7" };
    sentDisplayMod.confirmSendDisplay(fresh, { ok: true, threadId, turnId: "t7", clientUserMessageId: "c7", deliveryState: "accepted" });
    const withFresh = sentDisplayMod.withSentMessageDisplays(windowed, threadId, { knownTurnIds: [...order, "t7"] });
    assert.ok(
      withFresh.flatMap(turn => turn.items).some(item => item.clientId === "c7"),
      "原生未同步的新发送必须继续显示",
    );
    const reloaded = sentDisplayMod.withSentMessageDisplays([all[0], all[1], ...windowed], threadId, { knownTurnIds: order });
    assert.equal(shape(reloaded.slice(0, 2)), "t1:ua t2:ua");
    assert.equal(
      reloaded.flatMap(turn => turn.items).filter(item => item.type === "userMessage" && (item.clientUserMessageId === "c1" || item.clientId === "c1")).length,
      1,
    );

    // [B3c]
    sentDisplayMod.sentMessageDisplays.clear();
    const chainId = "antigravity-agy010-chain-lp0228";
    const chainState = {
      threadId: chainId,
      thread: { id: chainId, backend: "antigravity" },
      turns: new Map([["t1", makeCompletedQaTurn(1)]]),
      turnVersions: new Map(),
      turnFieldVersions: new Map(),
      itemVersions: new Map(),
      partialItems: new Map(),
      transcriptEvents: new Map(),
      historyInitialized: true,
      messageVersion: 1,
      claudeOrder: null,
    };
    sentDisplayMod.confirmSendDisplay(
      { threadId: chainId, clientUserMessageId: "c1", prompt: "提问 1" },
      { ok: true, threadId: chainId, turnId: "t1", clientUserMessageId: "c1", deliveryState: "accepted" },
    );
    sentDisplayMod.withSentMessageDisplays([...chainState.turns.values()], chainId, { knownTurnIds: ["t1"] });
    historyMod.applyHistoryPageToState(
      { data: [6, 5, 4, 3].map(makeCompletedQaTurn), turnIds: order, nextCursor: "2", backend: "antigravity" },
      { threadId: chainId, older: false, latestPage: true, readVersion: 1, initialIds: new Set(["t1"]), state: chainState },
    );
    assert.deepEqual([...chainState.turns.keys()], ["t3", "t4", "t5", "t6"], "最新页按连续后缀裁掉空洞前的 t1");
    assert.deepEqual(chainState.claudeOrder, order);
    const chainDisplayed = sentDisplayMod.withSentMessageDisplays([...chainState.turns.values()], chainId, { knownTurnIds: chainState.claudeOrder });
    assert.equal(shape(chainDisplayed), "t3:ua t4:ua t5:ua t6:ua", "经 claudeOrder 传给发送副本后不再留下孤立旧提问");
  } finally {
    sentDisplayMod.sentMessageDisplays.clear();
    stateMod.setSession(prevSession);
  }
});

// LP-0562（含 LP-0640/LP-0116 & LP-0317 主壳微尾项）：旧实现 ref/assets/harness/features/conversation/history-view.js:736-740
test("[LP-0562] 空文本消息复制提示「这条消息没有可复制的文字」、handleCopyFullText 复用 resolveMessageCopyText 与 window.focus 不无条件抢焦", async () => {
  const server = await getPaneScrollSsrServer();
  const paneMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPane.tsx");
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");

  assert.equal(typeof paneMod.resolveTranscriptItemCopyText, "function", "ConversationPane 必须导出 resolveTranscriptItemCopyText");
  assert.equal(typeof paneMod.executeCopyTranscriptItem, "function", "ConversationPane 必须导出 executeCopyTranscriptItem");
  assert.equal(typeof rootMod.dispatchMessageCopyText, "function", "WorkspaceRootApp 必须导出 dispatchMessageCopyText");

  // 1) 复用 resolveMessageCopyText：剥离助手回复内部标记、展开用户问答气泡、拼接带引用用户消息、回退错误消息正文
  const assistantText = paneMod.resolveTranscriptItemCopyText({
    id: "a-1",
    role: "assistant",
    text: "你好 \uE200filecite\uE201世界",
  });
  assert.equal(assistantText, "你好 世界", "助手回复复制必须经 resolveMessageCopyText 剥离内部标记");

  const qaText = paneMod.resolveTranscriptItemCopyText({
    id: "u-qa",
    role: "user",
    text: "",
    questionReplies: [{ question: "语言？", answer: "简体中文" }],
  });
  assert.equal(qaText, "语言？\n简体中文", "问答气泡复制必须复用 resolveMessageCopyText 拼接问答文本");

  // 服务端只随引用下发 120 字预览和行号：复制出来仍须与发送时逐字一致，长引用、换行、文件路径、代码语言和 Diff 分区都不能丢
  const projectorsMod = await server.ssrLoadModule("/src/workspace/workspaceViewProjectors.ts");
  const longLine = "很长的引用内容".repeat(30);
  const quoteBlocks = `> [AI] ${longLine}\n> 第二行\n\n\`src/a.rs:L3-L4\`\n\`\`\`rust\nlet a = 1;\nlet b = 2;\n\`\`\`\n\n\`src/b.ts:L5 (Diff · unstaged)\`\n\`\`\`diff\n+const a = 1;\n\`\`\``;
  const quotedUserItem = quotePromptText =>
    projectorsMod.projectTurnsToTranscript([
      {
        id: "t-quote",
        status: "completed",
        items: [
          {
            id: "u-quote",
            type: "userMessage",
            content: [{ type: "text", text: `${quoteBlocks}\n\n${quotePromptText}` }],
            quotePromptText,
            quotedReferences: [
              { id: "q-1", kind: "message", role: "assistant", preview: longLine.slice(0, 120), lineRange: [0, 2] },
              { id: "q-2", kind: "file", path: "src/a.rs", lineStart: 3, lineEnd: 4, language: "rust", preview: "let a = 1; let b = 2;", lineRange: [3, 8] },
              { id: "q-3", kind: "diff", path: "src/b.ts", lineStart: 5, lineEnd: 5, section: "unstaged", preview: "+const a = 1;", lineRange: [9, 13] },
              { id: "q-4", kind: "message", placement: "inline", preview: "短引", promptRange: [2, 6], lineRange: [0, 0] },
            ],
          },
        ],
      },
    ])[0];
  assert.equal(
    paneMod.resolveTranscriptItemCopyText(quotedUserItem("解释「短引」这段代码")),
    `${quoteBlocks}\n\n解释「短引」这段代码`,
    "复制带引用的消息必须所发即所拷",
  );
  const { resolveTranscriptItemRichCopyHtml } = await server.ssrLoadModule("/src/workspace/conversation/conversationPaneModel.ts");
  const richHtml = resolveTranscriptItemRichCopyHtml(quotedUserItem("解释「短引」这段代码"));
  assert.ok(richHtml.startsWith(quoteBlocks.replaceAll(">", "&gt;").replaceAll("\n", "<br>")), "带行内标签的富文本复制同样保留完整引用块");

  // 2) 纯图片/无文本消息点击复制 → 明确提示「这条消息没有可复制的文字」
  const emptyUserItem = { id: "u-img-only", role: "user", text: "", media: [{ id: "img-1", kind: "image", src: "/img.png" }] };
  assert.equal(paneMod.resolveTranscriptItemCopyText(emptyUserItem), "");

  const rootNotices = [];
  const copied = [];
  const emptyHandled = rootMod.dispatchMessageCopyText("", {
    copyText: value => copied.push(value),
    showNotice: (msg, isError) => rootNotices.push({ msg, isError }),
  });
  assert.equal(emptyHandled, false);
  assert.equal(copied.length, 0);
  assert.deepEqual(rootNotices, [{ msg: "这条消息没有可复制的文字", isError: undefined }]);

  const nonEmptyHandled = rootMod.dispatchMessageCopyText("可复制正文", {
    copyText: value => copied.push(value),
    showNotice: (msg, isError) => rootNotices.push({ msg, isError }),
  });
  assert.equal(nonEmptyHandled, true);
  assert.deepEqual(copied, ["可复制正文"]);

  // 3) ConversationPane 独立模式（未传 onCopyMessageText）空文本复制同样通过 onNotice 提示
  const paneNotices = [];
  paneMod.executeCopyTranscriptItem(emptyUserItem, {
    onNotice: (msg, isError) => paneNotices.push({ msg, isError }),
  });
  assert.deepEqual(paneNotices, [{ msg: "这条消息没有可复制的文字", isError: false }]);

  // 4) 主壳接入模式：ConversationPane 将空文本交给 onCopyMessageText -> WorkspaceRootApp 触发中文提示
  const bridgedNotices = [];
  paneMod.executeCopyTranscriptItem(emptyUserItem, {
    onCopyMessageText: text =>
      rootMod.dispatchMessageCopyText(text, {
        copyText: () => {},
        showNotice: msg => bridgedNotices.push(msg),
      }),
  });
  assert.deepEqual(bridgedNotices, ["这条消息没有可复制的文字"]);

  // 5) LP-0317 尾项收口：createWorkspaceGlobalInputHooks 不传 onPassiveRestoreFocus 时不注册无条件抢焦回调
  const hooksWithoutUnconditionalFocus = rootMod.createWorkspaceGlobalInputHooks({
    creating: false,
    selectedThreadId: "t-1",
    readOnly: false,
    connected: true,
    createSidePending: false,
    onCreateSideThread: () => {},
    stopComputerUse: () => {},
    isQueueDragging: () => false,
    finishQueueDrag: () => {},
    isRelatedSessionOpen: () => false,
    returnToParentSession: () => {},
    isSideCreationOpen: () => false,
    requestSideCreationBack: () => {},
    dismissQuoteSelectionToolbar: () => false,
    onSyncMobileSubagentPopstate: () => {},
    closeTopReactOverlay: () => false,
    onError: () => {},
  });
  assert.equal(
    hooksWithoutUnconditionalFocus.onPassiveRestoreFocus,
    undefined,
    "主壳不传 onPassiveRestoreFocus 时应交由 PromptComposer 11 条件焦点快照控制器处理",
  );

  // 6) AST 守卫断言：WorkspaceRootApp 组件顶层在登录态早退 LoginScreen 之后严禁出现任何 React Hook 调用（防止切入 connected 态触发 React error #310）
  const { program: rootProgram } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"));
  const hookNames = new Set(["useMemo", "useEffect", "useLayoutEffect", "useCallback", "useState", "useRef", "useReducer", "useContext"]);
  let earlyReturnBody = null;
  let earlyReturnIdx = -1;
  walkAst(rootProgram, node => {
    if (earlyReturnBody || !node?.body || node.body.type !== "BlockStatement") return;
    if (!isFunctionLikeNode(node)) return;
    const stmts = node.body.body || [];
    for (let i = 0; i < stmts.length; i += 1) {
      const stmt = stmts[i];
      if (stmt?.type !== "IfStatement") continue;
      const condHasAuth =
        hasAstNode(stmt.test, n => getMemberPath(n) === "authState.authenticated") &&
        hasAstNode(stmt.test, n => getMemberPath(n) === "authState.phase") &&
        hasAstNode(stmt.test, n => getStaticStringValue(n) === "connected");
      if (condHasAuth && hasAstNode(stmt.consequent, n => n.type === "ReturnStatement")) {
        earlyReturnBody = stmts;
        earlyReturnIdx = i;
        return;
      }
    }
  });
  assert.ok(earlyReturnBody && earlyReturnIdx >= 0, "WorkspaceRootApp.tsx 应包含未连接态早退 LoginScreen 分支");
  let illegalHook = null;
  for (let i = earlyReturnIdx + 1; i < earlyReturnBody.length && !illegalHook; i += 1) {
    walkAst(earlyReturnBody[i], node => {
      if (illegalHook) return false;
      // 忽略内部嵌套子组件/回调函数定义，避免误报子组件自身的合法 Hook
      if (isFunctionLikeNode(node)) return false;
      if (node.type === "CallExpression" && node.callee?.type === "Identifier" && hookNames.has(node.callee.name)) {
        illegalHook = node.callee.name;
        return false;
      }
    });
  }
  assert.equal(illegalHook, null, `未连接态早退分支后不得调用 React Hook，发现：${illegalHook ?? ""}`);
});

test("[LP-0077] 审批/问答卡 questionLeadText 过滤、fitFloatingApprovalArea 避让队列、主导航切页与切会话停靠态重置及主壳透传", async () => {
  // 对应旧用例：scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:3526,3528
  const fs = await import("node:fs");
  const server = await getPaneScrollSsrServer();
  const coreModel = await server.ssrLoadModule("/src/workspace/conversation/conversationCoreModel.ts");
  const questionDeckMod = await server.ssrLoadModule("/src/workspace/conversation/QuestionDeckCard.tsx");
  const dockStageMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationDockStage.tsx");

  // 1) QuestionDeckCard 经 questionLeadText 过滤 AGY 英文占位句与 RPC 方法名，保留自然语言说明
  assert.equal(typeof questionDeckMod.resolveQuestionCardLeadText, "function", "QuestionDeckCard 必须导出 resolveQuestionCardLeadText");
  assert.equal(questionDeckMod.resolveQuestionCardLeadText({ intro: "The agent has a question.", method: "item/tool/requestUserInput" }), "");
  assert.equal(questionDeckMod.resolveQuestionCardLeadText({ intro: "The agent has 2 questions.", method: "item/tool/requestUserInput" }), "");
  assert.equal(questionDeckMod.resolveQuestionCardLeadText({ intro: "The agent has questions.", method: "item/tool/requestUserInput" }), "");
  assert.equal(questionDeckMod.resolveQuestionCardLeadText({ intro: "item/tool/requestUserInput", method: "item/tool/requestUserInput" }), "");
  assert.equal(questionDeckMod.resolveQuestionCardLeadText({ intro: "custom/method", method: "custom/method" }), "");
  assert.equal(questionDeckMod.resolveQuestionCardLeadText({ intro: "请选择发布策略", method: "item/tool/requestUserInput" }), "请选择发布策略");

  // 2) 主导航切离会话页复位 composer-focus 为 card，但不破坏 manual-collapse；切会话/新建彻底复位为 card
  assert.equal(typeof coreModel.resolveDockModeOnNavLeave, "function", "conversationCoreModel 必须导出 resolveDockModeOnNavLeave");
  assert.equal(typeof coreModel.resolveDockModeOnSessionChange, "function", "conversationCoreModel 必须导出 resolveDockModeOnSessionChange");
  assert.equal(coreModel.resolveDockModeOnNavLeave("composer-focus"), "card", "切离会话页必须将 composer-focus 复位为 card");
  assert.equal(coreModel.resolveDockModeOnNavLeave("manual-collapse"), "manual-collapse", "切离会话页不得破坏 manual-collapse");
  assert.equal(coreModel.resolveDockModeOnNavLeave("card"), "card");
  assert.equal(coreModel.resolveDockModeOnSessionChange(), "card", "切会话/销毁必须重置 dockMode 为 card");

  // 3) fitFloatingApprovalArea 经 syncApprovalAreaViewportFit 自动读取宿主容器 top，审核避让队列、问答释放扣减、空态清理变量
  const prevWin = globalThis.window;
  try {
    globalThis.window = { innerHeight: 800, visualViewport: { height: 800, offsetTop: 0 } };
    const styleMap = new Map();
    const queueContext = { hidden: false, getBoundingClientRect: () => ({ height: 120 }) };
    const anchorEl = { getBoundingClientRect: () => ({ height: 84 }) };
    const paneEl = { getBoundingClientRect: () => ({ top: 48 }) };
    const composerArea = { querySelector: sel => (sel === ".composer-anchor" ? anchorEl : null) };
    const stageClasses = new Set(["composer-dock-stage"]);
    const stageEl = {
      classList: { contains: c => stageClasses.has(c) },
      closest: sel => (sel === ".composer-area" ? composerArea : sel.includes(".conversation-pane") ? paneEl : null),
      querySelector: sel => (sel === ".composer-context" ? queueContext : null),
    };
    const rootEl = {
      isConnected: true,
      childElementCount: 1,
      parentElement: stageEl,
      closest: sel => (sel.includes(".conversation-pane") ? paneEl : null),
      style: {
        setProperty: (k, v) => styleMap.set(k, v),
        removeProperty: k => styleMap.delete(k),
      },
    };
    // 普通审核：visibleHeight = 800 - 48 = 752, minReserve = Math.min(180, round(752*0.34))=180, available = 752 - 84 - 120 - 180 - 40 = 328
    dockStageMod.syncApprovalAreaViewportFit(rootEl);
    assert.equal(styleMap.get("--approval-available-height"), "328px", "未显式传 containerTop 时应自动读取宿主容器 top 并扣减队列高度");
    assert.equal(styleMap.get("--approval-lift"), "0px");
    // 问答叠压（is-qa-overlap）：释放队列高度扣减 -> 328 + 120 = 448px
    stageClasses.add("is-qa-overlap");
    dockStageMod.syncApprovalAreaViewportFit(rootEl);
    assert.equal(styleMap.get("--approval-available-height"), "448px", "问答叠压态应释放队列高度扣减");
    // 空态清理 CSS 变量
    rootEl.childElementCount = 0;
    dockStageMod.syncApprovalAreaViewportFit(rootEl, { clearWhenEmpty: true });
    assert.equal(styleMap.has("--approval-available-height"), false);
    assert.equal(styleMap.has("--approval-lift"), false);
  } finally {
    globalThis.window = prevWin;
  }

  // 4) 主壳接线核对（AST）：WorkspaceRootApp 导航离页/切会话复位停靠态 + LP-0138/LP-0171 透传收口
  const { program: rootAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"));
  const { program: dockAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationDockStage.tsx"));
  assert.ok(findCalls(rootAst, "resolveDockModeOnNavLeave").length > 0, "WorkspaceRootApp 必须在主导航离页时接入 resolveDockModeOnNavLeave");
  assert.ok(findCalls(rootAst, "resolveDockModeOnSessionChange").length > 0, "WorkspaceRootApp 必须在切会话/新建态接入 resolveDockModeOnSessionChange");
  assert.ok(
    findCalls(rootAst, "projectClaudeGoalNoticeBanner").length > 0,
    "LP-0138 尾项：WorkspaceRootApp 必须经 projectClaudeGoalNoticeBanner 投射 threadRec?.goalNotice",
  );
  assert.ok(findJsxOpenings(dockAst, "ClaudeGoalNoticeBanner").length > 0, "LP-0138 尾项：ConversationDockStage 必须渲染 ClaudeGoalNoticeBanner");
  for (const field of ["permissionPendingReason", "permissionCatalogError", "onPermissionOpenIntent"]) {
    const hasForwardedProp = hasAstNode(rootAst, node => {
      if (node.type !== "Property") return false;
      const prop = node.key?.name ?? node.key?.value;
      return prop === field && getMemberPath(node.value) === `aux.${field}`;
    });
    assert.equal(hasForwardedProp, true, `LP-0171 尾项：WorkspaceRootApp 必须透传 aux.${field}`);
  }
  assert.equal(
    findJsxOpenings(dockAst, "PromptComposer").some(opening => {
      const attr = getJsxAttr(opening, "onPermissionOpenIntent");
      return Boolean(attr?.value?.type === "JSXExpressionContainer" && getMemberPath(attr.value.expression) === "props.onPermissionOpenIntent");
    }),
    true,
    "LP-0171 尾项：ConversationDockStage 必须向 PromptComposer 透传 onPermissionOpenIntent",
  );
});

test("[LP-0181] 后台任务编辑框提示前缀全场景覆盖与 Antigravity/Claude/Codex 子智能体能力门控", async () => {
  // 对应旧用例：scripts/harness-ui-state/12-instances-ui-components.case.mjs:2326,3157
  const fs = await import("node:fs");
  const server = await getPaneScrollSsrServer();
  const coreModel = await server.ssrLoadModule("/src/workspace/conversation/conversationCoreModel.ts");
  const lifecycleMod = await server.ssrLoadModule("/src/workspace/conversation/usePromptComposerLifecycle.tsx");

  const baseCaps = {
    readOnly: false,
    canSend: true,
    canApprove: true,
    canManageAttachments: true,
    canQuote: true,
    canEditMessages: true,
    canSwitchPermissionMode: true,
  };
  // 1) 编辑区全场景占位文字（含只读、压缩、目标、三后端空闲/执行中）在有后台任务时统一加「后台任务执行中，」前缀
  const placeholderCases = [
    ["Codex 空闲", { backend: "codex", capabilities: baseCaps }, "给 Codex 发送消息，输入 / 选择命令…"],
    ["Codex 执行中排队", { backend: "codex", capabilities: baseCaps, confirmedRunning: true, sendMode: "queue" }, "正在回复，输入消息将加入待发队列…"],
    ["Codex 执行中引导", { backend: "codex", capabilities: baseCaps, confirmedRunning: true, canSteerOnSend: true }, "正在回复，输入消息可立即引导…"],
    ["Claude 空闲", { backend: "claude", capabilities: baseCaps }, "给 Claude 发送消息，输入 / 选择命令…"],
    ["Antigravity 空闲", { backend: "antigravity", capabilities: baseCaps }, "给 Antigravity 发送消息，输入 / 选择命令…"],
    ["目标模式", { backend: "codex", capabilities: baseCaps, goalMode: true }, "输入要持续推进的目标…"],
    ["压缩中", { backend: "codex", capabilities: baseCaps, compacting: true }, "正在压缩上下文，输入新消息将加入待发队列…"],
    ["只读模式", { backend: "codex", capabilities: { ...baseCaps, readOnly: true } }, "当前会话仅支持只读查看"],
    ["删除锁定", { backend: "codex", capabilities: baseCaps, deleting: true }, "正在删除当前会话…"],
  ];
  for (const [label, patch, baseText] of placeholderCases) {
    assert.equal(
      lifecycleMod.resolveComposerPlaceholder({ text: "", onTextChange: () => {}, ...patch, hasBackgroundTasks: false }),
      baseText,
      `${label} 无后台任务保持原提示`,
    );
    assert.equal(
      lifecycleMod.resolveComposerPlaceholder({ text: "", onTextChange: () => {}, ...patch, hasBackgroundTasks: true }),
      `后台任务执行中，${baseText}`,
      `${label} 有后台任务必须加统一前缀`,
    );
  }
  // 防重复前缀 + 断线/新建还原
  assert.equal(
    lifecycleMod.resolveComposerPlaceholder({
      text: "",
      onTextChange: () => {},
      backend: "codex",
      capabilities: baseCaps,
      placeholder: "后台任务执行中，已是前缀",
      hasBackgroundTasks: true,
    }),
    "后台任务执行中，已是前缀",
  );
  assert.equal(
    lifecycleMod.resolveComposerPlaceholder({
      text: "",
      onTextChange: () => {},
      backend: "codex",
      capabilities: baseCaps,
      connected: false,
      hasBackgroundTasks: true,
    }),
    "连接已中断，可继续编辑草稿，恢复连接后发送…",
    "断线时不得加后台任务前缀",
  );
  assert.equal(
    lifecycleMod.resolveComposerPlaceholder({
      text: "",
      onTextChange: () => {},
      backend: "codex",
      capabilities: baseCaps,
      creating: true,
      hasBackgroundTasks: true,
    }),
    "给 Codex 发送消息，输入 / 选择命令…",
    "新建会话不得加后台任务前缀",
  );

  // 2) resolveComposerHasBackgroundTasks：仅在线匹配会话且未禁用 backgroundTasksIndicator 时为 true
  assert.equal(typeof coreModel.resolveComposerHasBackgroundTasks, "function", "conversationCoreModel 必须导出 resolveComposerHasBackgroundTasks");
  assert.equal(
    coreModel.resolveComposerHasBackgroundTasks({
      creating: false,
      connected: true,
      selectedThreadId: "t-1",
      thread: { id: "t-1", backgroundTaskItems: [{ id: "bg-1" }] },
      sessionCapabilities: { backgroundTasksIndicator: true },
    }),
    true,
  );
  assert.equal(
    coreModel.resolveComposerHasBackgroundTasks({
      creating: false,
      connected: true,
      selectedThreadId: "t-2",
      thread: { id: "t-1", backgroundTaskItems: [{ id: "bg-1" }] },
      sessionCapabilities: { backgroundTasksIndicator: true },
    }),
    false,
    "切换会话尚未加载完时不得沿用旧会话后台任务",
  );
  assert.equal(
    coreModel.resolveComposerHasBackgroundTasks({
      creating: false,
      connected: false,
      selectedThreadId: "t-1",
      thread: { id: "t-1", backgroundTaskItems: [{ id: "bg-1" }] },
      sessionCapabilities: { backgroundTasksIndicator: true },
    }),
    false,
    "断线时必须熄灭后台任务描边",
  );
  assert.equal(
    coreModel.resolveComposerHasBackgroundTasks({
      creating: false,
      connected: true,
      selectedThreadId: "t-1",
      thread: { id: "t-1", backgroundTaskItems: [{ id: "bg-1" }] },
      sessionCapabilities: { backgroundTasksIndicator: false },
    }),
    false,
    "backgroundTasksIndicator=false 时必须熄灭",
  );

  // 3) Antigravity / Claude / Codex 子智能体与侧边会话能力门控（旧用例 12-instances-ui-components:3157）
  assert.equal(typeof coreModel.resolveMainSubagentsEnabled, "function", "conversationCoreModel 必须导出 resolveMainSubagentsEnabled");
  assert.equal(typeof coreModel.resolveMainSideThreadsEnabled, "function", "conversationCoreModel 必须导出 resolveMainSideThreadsEnabled");
  const agyParentId = "antigravity-027a2c7f-9939-46e3-a555-607bfd5db7c7";
  const allCaps = { serviceSubagents: true, serviceSideThreads: true, antigravitySessions: true };
  // 旧 AGY 后台未声明 subagents: true -> 不借 Codex serviceSubagents
  assert.equal(
    coreModel.resolveMainSubagentsEnabled({
      creating: false,
      selectedThreadId: agyParentId,
      backend: "antigravity",
      thread: { id: agyParentId, backend: "antigravity", capabilities: { subagents: false, sideThreads: false } },
      sessionCapabilities: allCaps,
    }),
    false,
    "未声明 subagents 的旧 AGY 后台必须禁用子智能体（不借 Codex 能力）",
  );
  assert.equal(
    coreModel.resolveMainSideThreadsEnabled({
      creating: false,
      selectedThreadId: agyParentId,
      backend: "antigravity",
      thread: { id: agyParentId, backend: "antigravity", capabilities: { subagents: true, sideThreads: false } },
      sessionCapabilities: allCaps,
    }),
    false,
    "AGY 仅声明 subagents: true 时侧边会话仍保持禁用",
  );
  assert.equal(
    coreModel.resolveMainSubagentsEnabled({
      creating: false,
      selectedThreadId: agyParentId,
      backend: "antigravity",
      thread: { id: agyParentId, backend: "antigravity", capabilities: { subagents: true, sideThreads: false } },
      sessionCapabilities: { serviceSubagents: false, serviceSideThreads: false },
    }),
    true,
    "新 AGY 后台声明 capabilities.subagents === true 时应开放只读子智能体",
  );
  // Codex 严格遵循 serviceSubagents / serviceSideThreads
  assert.equal(
    coreModel.resolveMainSubagentsEnabled({
      creating: false,
      selectedThreadId: "codex-1",
      backend: "codex",
      thread: { id: "codex-1", backend: "codex" },
      sessionCapabilities: { serviceSubagents: false },
    }),
    false,
    "旧 Codex 后台未声明 serviceSubagents 时必须禁用",
  );
  assert.equal(
    coreModel.resolveMainSubagentsEnabled({
      creating: false,
      selectedThreadId: "codex-1",
      backend: "codex",
      thread: { id: "codex-1", backend: "codex" },
      sessionCapabilities: { serviceSubagents: true },
    }),
    true,
  );
  assert.equal(
    coreModel.resolveMainSideThreadsEnabled({
      creating: false,
      selectedThreadId: "claude-1",
      backend: "claude",
      thread: { id: "claude-1", backend: "claude", capabilities: { sideThreads: true } },
      sessionCapabilities: allCaps,
    }),
    false,
    "Claude 永远禁用侧边会话",
  );

  // 4) WorkspaceRootApp 接线检查：不再写死 !creating && Boolean(selectedThreadId)
  const rootSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /resolveMainSubagentsEnabled/, "WorkspaceRootApp 必须使用 resolveMainSubagentsEnabled 门控子智能体");
  assert.match(rootSrc, /resolveComposerHasBackgroundTasks/, "WorkspaceRootApp 必须使用 resolveComposerHasBackgroundTasks 并透传 hasBackgroundTasks");
  assert.match(rootSrc, /hasBackgroundTasks:\s*mainHasBackgroundTasks/, "WorkspaceRootApp 必须向 ConversationPane 透传 hasBackgroundTasks");
});

test("[LP-0189] evaluateComposerBusinessReadOnly 表驱动 12 边界与 resolvePaneMessageActions 单源裁决", async () => {
  // 对应旧用例：scripts/object-capabilities.test.mjs:1286,2012
  const server = await getPaneScrollSsrServer();
  const coreModel = await server.ssrLoadModule("/src/workspace/conversation/conversationCoreModel.ts");
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const paneMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPane.tsx");

  // 1) evaluateComposerBusinessReadOnly 表驱动 12 边界
  assert.equal(typeof coreModel.evaluateComposerBusinessReadOnly, "function", "conversationCoreModel 必须导出 evaluateComposerBusinessReadOnly");
  let readThreadIdCalls = 0;
  assert.equal(
    coreModel.evaluateComposerBusinessReadOnly({
      isCreating: () => true,
      getSession: () => ({ readOnly: false }),
      getThreadId: () => {
        readThreadIdCalls += 1;
        return "should-not-read";
      },
      getActiveThread: () => null,
      isMissing: () => true,
      isThreadReadOnly: () => false,
    }),
    false,
    "新建可写短路必须直接返回 false 且不得读取线程 ID",
  );
  assert.equal(readThreadIdCalls, 0, "新建可写短路不应调用 getThreadId");

  const tableCases = [
    ["新建无 session", { isCreating: () => true, getSession: () => null }, true],
    ["新建 session 只读", { isCreating: () => true, getSession: () => ({ readOnly: true }) }, true],
    ["新建空串线程只读", { isCreating: () => true, getSession: () => ({ readOnly: false }), isThreadReadOnly: id => id === "" }, true],
    ["空线程无 session", { isCreating: () => false, getSession: () => null, getThreadId: () => null }, true],
    ["空线程可写", { isCreating: () => false, getSession: () => ({ readOnly: false }), getThreadId: () => "" }, false],
    ["fixedThread 未加载（默认包含）", { fixedThread: true, getActiveThread: () => null }, true],
    ["fixedThread 未加载（排除开关 false）", { fixedThread: true, includeUnloadedFixedThread: false, getActiveThread: () => null }, false],
    ["线程缺失", { isMissing: () => true }, true],
    ["侧边关闭", { getActiveThread: () => ({ id: "t-1", sideThreadClosed: true }) }, true],
    ["临时侧边过期", { getActiveThread: () => ({ id: "t-1", ephemeral: true, sideExpired: true }) }, true],
    ["非临时持久侧边不过期只读", { getActiveThread: () => ({ id: "t-1", ephemeral: false, sideExpired: true }) }, false],
    ["外部占用", { getActiveThread: () => ({ id: "t-1", externalWriter: true }) }, true],
    ["线程只读", { isThreadReadOnly: id => id === "t-1" }, true],
    ["正常可写线程（不含断线）", { getActiveThread: () => ({ id: "t-1" }) }, false],
  ];
  for (const [label, patch, expected] of tableCases) {
    const actual = coreModel.evaluateComposerBusinessReadOnly({
      isCreating: () => false,
      getSession: () => ({ readOnly: false }),
      getThreadId: () => "t-1",
      getActiveThread: () => ({ id: "t-1" }),
      isMissing: () => false,
      fixedThread: false,
      includeUnloadedFixedThread: true,
      isThreadReadOnly: () => false,
      ...patch,
    });
    assert.equal(actual, expected, `evaluateComposerBusinessReadOnly(${label})`);
  }

  // 2) WorkspaceRootApp.resolveMainPaneReadOnly 委托同一真源（含侧边关闭与临时过期边界）
  assert.equal(
    rootMod.resolveMainPaneReadOnly({
      authReadOnly: false,
      creating: false,
      selectedThreadId: "t-closed",
      thread: { id: "t-closed", sideThreadClosed: true },
      externalWriter: false,
      missingThread: false,
    }),
    true,
    "已关闭侧边会话必须判业务只读",
  );
  assert.equal(
    rootMod.resolveMainPaneReadOnly({
      authReadOnly: false,
      creating: false,
      selectedThreadId: "t-exp",
      thread: { id: "t-exp", ephemeral: true, sideExpired: true },
      externalWriter: false,
      missingThread: false,
    }),
    true,
    "临时过期侧边会话必须判业务只读",
  );
  assert.equal(
    rootMod.resolveMainPaneReadOnly({
      authReadOnly: false,
      creating: false,
      selectedThreadId: "t-persist",
      thread: { id: "t-persist", ephemeral: false, sideExpired: true },
      externalWriter: false,
      missingThread: false,
    }),
    false,
    "非临时持久侧边不应按临时过期判只读",
  );

  // 3) resolvePaneMessageActions 历史用户消息不误判 isLastUserMessage，且空文本/待审批单源裁决
  const codexPane = coreModel.createConversationPaneIdentity({
    paneId: "main-pane",
    paneKind: "main",
    threadId: "t-1",
    backend: "codex",
  });
  const nonLastUserCaps = paneMod.resolvePaneMessageActions({
    item: { id: "u-old", role: "user", text: "历史消息", turnId: "turn-1" },
    pane: codexPane,
    isLastUserMessage: false,
    hasEditHandler: true,
  });
  assert.equal(nonLastUserCaps.canEdit, false, "历史非末尾用户消息且不支持历史编辑时不得误判可编辑");
  const emptyUserCaps = paneMod.resolvePaneMessageActions({
    item: { id: "u-empty", role: "user", text: "", turnId: "turn-2" },
    pane: codexPane,
    isLastUserMessage: true,
    hasEditHandler: true,
  });
  assert.equal(emptyUserCaps.canCopy, false, "空文本用户消息不得误判为可复制");
  const pendingReqCaps = paneMod.resolvePaneMessageActions({
    item: { id: "u-last", role: "user", text: "最后一条", turnId: "turn-2" },
    pane: codexPane,
    isLastUserMessage: true,
    hasPendingRequests: true,
    hasEditHandler: true,
  });
  assert.equal(pendingReqCaps.canEdit, false, "存在待处理审批/问答请求时必须禁用消息编辑");
});

// ---------------------------------------------------------------------------
// LPK-root-pane-p0-05 行为恢复回归测试（LP-0031 / LP-0127 / LP-0168 / LP-0530 / LP-0627）
// 注：原 [LP-0487] 已按 OPT-042 5.8/第九章随废弃的独立手势挂件删除，其中有效行为（点击聚焦、跨 760px 恢复、popup 选择器校验）已并入 [LP-0523] 与 opt042-dock-layout.test.mjs。
// ---------------------------------------------------------------------------

// LP-0031：旧用例搬自 ref/scripts/conversation-pane-parity-lifecycle.test.mjs:584-745（Suite9）
test("[LP-0031] 侧栏切会话自动聚焦（M2-P0-5/区分移动触屏）、Ctrl+Alt+S 侧边聚焦与加载期取消、$new 草稿键隔离与跨面板选区保护", async () => {
  const server = await getPaneScrollSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const composerModelMod = await server.ssrLoadModule("/src/workspace/conversation/composerModel.ts");
  const paneRegistryMod = await server.ssrLoadModule("/src/protocol/core/pane-registry.ts");

  // 1) PC 侧栏真实点击切换至另一会话自动聚焦（不拦截侧栏 .thread-row 按钮），同会话重点击与手机/粗指针不强切焦点
  assert.equal(typeof rootMod.shouldAutoFocusComposerOnSessionSwitch, "function", "WorkspaceRootApp 必须导出 shouldAutoFocusComposerOnSessionSwitch");
  assert.equal(
    rootMod.shouldAutoFocusComposerOnSessionSwitch({
      isReclickingActiveThread: false,
      replaceHistory: false,
      isMobileLayout: false,
      isAndroidContainer: false,
      coarsePointer: false,
      documentHidden: false,
      hasOpenDialog: false,
      activeElementTag: "BUTTON",
      activeElementEditable: false,
      activeElementInsideMainPane: false,
      promptDisabled: false,
      promptInertOrHidden: false,
    }),
    true,
    "[M2-P0-5] PC 点击侧栏按钮切换至另一会话应自动聚焦主输入框",
  );
  assert.equal(
    rootMod.shouldAutoFocusComposerOnSessionSwitch({
      isReclickingActiveThread: true,
      replaceHistory: false,
      isMobileLayout: false,
      isAndroidContainer: false,
      coarsePointer: false,
      documentHidden: false,
      hasOpenDialog: false,
      activeElementTag: "BUTTON",
      activeElementEditable: false,
      activeElementInsideMainPane: false,
      promptDisabled: false,
      promptInertOrHidden: false,
    }),
    false,
    "再次点击当前已选同会话不得强切焦点",
  );
  for (const mobileEnv of [
    { isMobileLayout: true, isAndroidContainer: false, coarsePointer: false },
    { isMobileLayout: false, isAndroidContainer: true, coarsePointer: false },
    { isMobileLayout: false, isAndroidContainer: false, coarsePointer: true },
  ]) {
    assert.equal(
      rootMod.shouldAutoFocusComposerOnSessionSwitch({
        isReclickingActiveThread: false,
        replaceHistory: false,
        ...mobileEnv,
        documentHidden: false,
        hasOpenDialog: false,
        activeElementTag: "BUTTON",
        activeElementEditable: false,
        activeElementInsideMainPane: false,
        promptDisabled: false,
        promptInertOrHidden: false,
      }),
      false,
      "手机/Android/粗指针切换会话不得自动强弹系统软键盘",
    );
  }
  assert.equal(
    rootMod.shouldAutoFocusComposerOnSessionSwitch({
      isReclickingActiveThread: false,
      replaceHistory: false,
      isMobileLayout: false,
      isAndroidContainer: false,
      coarsePointer: false,
      documentHidden: false,
      hasOpenDialog: false,
      activeElementTag: "INPUT",
      activeElementEditable: true,
      activeElementInsideMainPane: false,
      promptDisabled: false,
      promptInertOrHidden: false,
    }),
    false,
    "焦点位于主面板外部可编辑控件（如搜索输入框）时不得抢焦",
  );
  assert.equal(
    rootMod.shouldAutoFocusComposerOnSessionSwitch({
      isReclickingActiveThread: false,
      replaceHistory: true,
      isMobileLayout: false,
      isAndroidContainer: false,
      coarsePointer: false,
      documentHidden: false,
      hasOpenDialog: false,
      activeElementTag: "BODY",
      activeElementEditable: false,
      activeElementInsideMainPane: false,
      promptDisabled: false,
      promptInertOrHidden: false,
    }),
    false,
    "被动 replaceHistory 路由同步不应强抢焦点",
  );

  // 2) Ctrl+Alt+S 创建侧边会话延迟聚焦与加载期间切回主区取消，防止迟到抢焦
  assert.equal(typeof rootMod.createPendingSideFocusController, "function", "WorkspaceRootApp 必须导出 createPendingSideFocusController");
  const sideFocusCtrl = rootMod.createPendingSideFocusController();
  let focusedSideIds = [];
  sideFocusCtrl.arm("req-side-1");
  assert.equal(
    sideFocusCtrl.consume("req-side-1", () => focusedSideIds.push("side-1")),
    true,
    "未取消的新建侧边请求完成后应触发侧边输入框聚焦",
  );
  assert.deepEqual(focusedSideIds, ["side-1"]);
  assert.equal(
    sideFocusCtrl.consume("req-side-1", () => focusedSideIds.push("side-1-dup")),
    false,
    "已消费的聚焦令牌不得重复触发",
  );
  sideFocusCtrl.arm("req-side-2");
  sideFocusCtrl.cancel();
  assert.equal(
    sideFocusCtrl.consume("req-side-2", () => focusedSideIds.push("side-2")),
    false,
    "加载期用户点回主区取消后，新建完成不得迟到抢焦",
  );
  assert.deepEqual(focusedSideIds, ["side-1"]);

  // 3) Ctrl+Alt+S 全局快捷键入口在 createWorkspaceGlobalInputHooks 中已接通
  let createdCount = 0;
  const hooks = rootMod.createWorkspaceGlobalInputHooks({
    creating: false,
    selectedThreadId: "parent-1",
    readOnly: false,
    connected: true,
    createSidePending: false,
    onCreateSideThread: () => {
      createdCount += 1;
    },
    isQueueDragging: () => false,
    finishQueueDrag: () => {},
    isRelatedSessionOpen: () => false,
    returnToParentSession: () => {},
    isSideCreationOpen: () => false,
    requestSideCreationBack: () => {},
    dismissQuoteSelectionToolbar: () => false,
    onSyncMobileSubagentPopstate: () => {},
    closeTopReactOverlay: () => false,
    onError: () => {},
  });
  assert.equal(hooks.canCreateSideThread?.(), true, "有效会话且在线可写时 Ctrl+Alt+S 必须允许新建侧边");
  hooks.onCreateSideThread?.();
  assert.equal(createdCount, 1);

  // 4) 新建会话跨实例统一共用单一草稿键 $new（Suite9 9D）
  const adapter = composerModelMod.createDraftPersistenceAdapter({
    get: () => null,
    set: () => {},
    remove: () => {},
  });
  assert.equal(adapter.resolveDraftKey(null), "$new", "[M2-P0-2] Codex 新建草稿键应统一为单一 $new");
  assert.equal(adapter.resolveDraftKey("$new:claude:local"), "$new", "[M2-P0-2] 切换 Claude 实例后新建草稿键保持单一 $new");

  // 5) 跨面板选区/焦点保护：非聚焦面板不得从聚焦的另一面板抢焦（Suite9 9C）
  assert.equal(typeof paneRegistryMod.canPaneTakeFocus, "function");
  const mainPrompt = { isConnected: true, disabled: false, tagName: "DIV", isContentEditable: true, closest: () => null };
  const sidePrompt = { isConnected: true, disabled: false, tagName: "DIV", isContentEditable: true, closest: () => null };
  const mainPane = { id: "main", disposed: false, visible: true, refs: { prompt: mainPrompt }, root: { contains: n => n === mainPrompt } };
  const sidePane = { id: "side-1", disposed: false, visible: true, refs: { prompt: sidePrompt }, root: { contains: n => n === sidePrompt } };
  paneRegistryMod.setFocusedConversationPane(sidePane);
  assert.equal(paneRegistryMod.canPaneTakeFocus(mainPane, mainPrompt), false, "[M2-P1-13] 侧边聚焦时主面板不得越权抢占焦点/选区");
  paneRegistryMod.setFocusedConversationPane(mainPane);
  assert.equal(paneRegistryMod.canPaneTakeFocus(sidePane, sidePrompt), false, "[M2-P1-13] 主面板聚焦时侧边面板不得越权抢占焦点/选区");
  paneRegistryMod.setFocusedConversationPane(null);
});

// LP-0127：旧用例搬自 ref/scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:5339-5364
test("[LP-0127] 普通输入及Skill位置、附件和目标模式的实际改动继续持久化，未改动离开不重写且挂起同步冲刷", async () => {
  const server = await getPaneScrollSsrServer();
  const composerModelMod = await server.ssrLoadModule("/src/workspace/conversation/composerModel.ts");
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");

  const disk = new Map();
  const writes = [];
  const adapter = composerModelMod.createDraftPersistenceAdapter({
    get: key => (disk.has(key) ? disk.get(key) : null),
    set: (key, value) => {
      disk.set(key, value);
      writes.push({ kind: "set", key, value: JSON.parse(value) });
    },
    remove: key => {
      disk.delete(key);
      writes.push({ kind: "remove", key });
    },
  });
  const readDiskMain = () => {
    const raw = disk.get("elves:drafts:v2:draft:scope-a:main");
    return raw ? JSON.parse(raw) : null;
  };

  const baseDraft = {
    text: "",
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [],
    goalMode: false,
    scheduledAtMs: null,
  };

  // 1) 普通文本输入持久化
  await adapter.saveDraft("scope-a", "main", { ...baseDraft, text: "普通输入" });
  assert.equal(readDiskMain().text, "普通输入");

  // 2) Skill 位置 _offset 变更持久化（0 -> 2）
  const skillAt0 = { name: "chosen", path: "/test/SKILL.md", _offset: 0 };
  await adapter.saveDraft("scope-a", "main", { ...baseDraft, text: "普通输入", skills: [skillAt0] });
  const skillAt2 = { ...skillAt0, _offset: 2 };
  await adapter.saveDraft("scope-a", "main", { ...baseDraft, text: "普通输入", skills: [skillAt2] });
  assert.equal(readDiskMain().skills[0]._offset, 2);

  // 3) 内联图片附件变更持久化
  const inlineImg = {
    id: "att-1",
    kind: "image",
    name: "draft.png",
    mime: "image/png",
    dataUrl: "data:image/png;base64,ZHJhZnQ=",
    size: 5,
  };
  await adapter.saveDraft("scope-a", "main", { ...baseDraft, text: "普通输入", skills: [skillAt2], attachments: [inlineImg] });
  assert.equal(readDiskMain().attachments[0].dataUrl, inlineImg.dataUrl);

  // 4) 目标模式（支持旧版字符串草稿标识 "goal-draft"）变更持久化
  const fullDraft = { ...baseDraft, text: "普通输入", skills: [skillAt2], attachments: [inlineImg], goalMode: "goal-draft" };
  await adapter.saveDraft("scope-a", "main", fullDraft);
  assert.equal(readDiskMain().goalMode, "goal-draft");

  // 5) 未改动再次 saveDraft 不得触发任何磁盘写入
  const countBeforeNoop = writes.length;
  await adapter.saveDraft("scope-a", "main", {
    ...fullDraft,
    skills: [{ ...skillAt2 }],
    attachments: [{ ...inlineImg }],
  });
  assert.equal(writes.length, countBeforeNoop, "草稿内容未发生实际改动时 saveDraft 不得重写磁盘");

  // 6) WorkspaceRootApp 挂起/离开同步冲刷控制器：未改动零写入，有改动在 pagehide / visibilitychange(hidden) 立即同步冲刷
  assert.equal(typeof rootMod.createDraftFlushController, "function", "WorkspaceRootApp 必须导出 createDraftFlushController");
  let currentDraft = { ...fullDraft };
  let flushedCalls = 0;
  const flushCtrl = rootMod.createDraftFlushController({
    isAuthenticated: () => true,
    getTargetThreadId: () => "main",
    getCurrentDraft: () => currentDraft,
    saveDraft: (tid, d) => {
      flushedCalls += 1;
      void adapter.saveDraft("scope-a", tid, d);
    },
  });

  // 相同快照同步不得标脏，挂起页面零写入
  assert.equal(flushCtrl.markIfChanged(currentDraft, { ...fullDraft, skills: [{ ...skillAt2 }], attachments: [{ ...inlineImg }] }), false);
  flushCtrl.flushIfDirty();
  assert.equal(flushedCalls, 0, "未改动离开或挂起页面不得触发重写");
  assert.equal(writes.length, countBeforeNoop);

  // 有实际改动时，在 300ms 防抖到期前遇到 pagehide / visibilitychange(hidden) 必须立即冲刷
  const winListeners = new Map();
  const docListeners = new Map();
  let docHidden = false;
  const fakeWin = {
    addEventListener: (t, fn) => winListeners.set(t, fn),
    removeEventListener: t => winListeners.delete(t),
  };
  const fakeDoc = {
    get hidden() {
      return docHidden;
    },
    addEventListener: (t, fn) => docListeners.set(t, fn),
    removeEventListener: t => docListeners.delete(t),
  };
  const unbind = flushCtrl.bindLifecycleFlush(fakeWin, fakeDoc);
  const editedDraft = { ...fullDraft, text: "切后台前未满300ms草稿" };
  assert.equal(flushCtrl.markIfChanged(currentDraft, editedDraft), true);
  currentDraft = editedDraft;
  docHidden = true;
  docListeners.get("visibilitychange")?.();
  assert.equal(flushedCalls, 1, "visibilitychange(hidden) 必须立即同步冲刷脏草稿");
  assert.equal(readDiskMain().text, "切后台前未满300ms草稿");

  // 再次 pagehide（已冲刷、未改动）不再重复写入
  winListeners.get("pagehide")?.();
  assert.equal(flushedCalls, 1, "已冲刷且未改动时 pagehide 不得重复写入");
  unbind();
});

// LP-0168：旧用例搬自 ref/scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:1486-1567
test("[LP-0168] 手机端关联整页覆盖原会话菜单：保持挂载并透传 covered=true、隐藏顶栏触发器、暂停补读且授权变化仍清理", async () => {
  const fs = await import("node:fs");
  const server = await getPaneScrollSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const appMod = await server.ssrLoadModule("/src/workspace/WorkspaceApp.tsx");

  assert.equal(typeof rootMod.resolveSideSessionMenuCovered, "function", "WorkspaceRootApp 必须导出 resolveSideSessionMenuCovered");
  assert.equal(typeof appMod.resolveWorkspaceSideMenuRenderState, "function", "WorkspaceApp 必须导出 resolveWorkspaceSideMenuRenderState");

  // 1) 关联整页覆盖或移动端全屏阅读器/侧边创建覆盖均应推导 covered=true
  assert.equal(
    rootMod.resolveSideSessionMenuCovered({
      relatedHeader: { kind: "side", title: "侧边 1" },
      hasRelatedSessionView: true,
      isMobileLayout: true,
      isAndroidContainer: false,
      readerOpen: false,
      mobileSideCreationOpen: false,
    }),
    true,
    "关联会话整页覆盖原菜单时 covered 必须为 true",
  );
  assert.equal(
    rootMod.resolveSideSessionMenuCovered({
      relatedHeader: null,
      hasRelatedSessionView: false,
      isMobileLayout: true,
      isAndroidContainer: false,
      readerOpen: true,
      mobileSideCreationOpen: false,
    }),
    true,
    "手机端打开全屏工具阅读器覆盖原菜单时 covered 必须为 true",
  );
  assert.equal(
    rootMod.resolveSideSessionMenuCovered({
      relatedHeader: null,
      hasRelatedSessionView: false,
      isMobileLayout: false,
      isAndroidContainer: false,
      readerOpen: true,
      mobileSideCreationOpen: false,
    }),
    false,
    "PC 桌面三列分栏打开右侧标签页不是整页覆盖，covered 必须为 false",
  );

  // 2) WorkspaceApp 在 relatedHeader 覆盖期间必须保持 SideSessionMenu 挂载（不卸载），并传递 covered=true + 隐藏按钮
  const coveredState = appMod.resolveWorkspaceSideMenuRenderState({
    hasSideSessionMenu: true,
    relatedHeader: { kind: "side", title: "侧边 1" },
    sideMenuCovered: true,
    isMobileMenuMode: true,
    readerOpen: false,
  });
  assert.equal(coveredState.mountSideSessionMenu, true, "关联整页覆盖时不得卸载 SideSessionMenu，必须保留原菜单节点与滚动位置");
  assert.equal(coveredState.covered, true, "关联整页覆盖时必须向 SideSessionMenu 透传 covered=true");
  assert.equal(coveredState.hideTriggerButton, true, "关联整页顶栏应隐藏 #open-session-tools 触发器按钮");

  const uncoveredState = appMod.resolveWorkspaceSideMenuRenderState({
    hasSideSessionMenu: true,
    relatedHeader: null,
    sideMenuCovered: false,
    isMobileMenuMode: true,
    readerOpen: false,
  });
  assert.equal(uncoveredState.mountSideSessionMenu, true);
  assert.equal(uncoveredState.covered, false);
  assert.equal(uncoveredState.hideTriggerButton, false);

  // 3) AST 接线守卫：WorkspaceRootApp 必须向 sideSessionMenu 传递 covered，WorkspaceApp 不得以 !relatedHeader 卸载 SideSessionMenu
  const { program: appAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceApp.tsx"));
  const unmountsOnRelated = hasAstNode(
    appAst,
    node =>
      node.type === "LogicalExpression" &&
      node.operator === "&&" &&
      hasAstNode(node.left, n => n.type === "Identifier" && n.name === "sideSessionMenu") &&
      hasAstNode(
        node.right,
        n => n.type === "UnaryExpression" && n.operator === "!" && n.argument?.type === "Identifier" && n.argument.name === "relatedHeader",
      ),
  );
  assert.equal(unmountsOnRelated, false, "WorkspaceApp 不得用 !relatedHeader 条件卸载 SideSessionMenu");
  assert.equal(
    findJsxOpenings(appAst, "RemoteBackgroundMirrorLayer").some(opening => getJsxStaticAttrText(opening, "dataSlot") === "related-session-background"),
    true,
    "关联会话整页必须挂载 RemoteBackgroundMirrorLayer 镜像背景层防止盖掉底图",
  );
  const { program: rootAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"));
  const passesCovered = hasAstNode(
    rootAst,
    node => node.type === "Property" && (node.key?.name === "covered" || node.key?.value === "covered") && getMemberPath(node.value) === "sideMenuCovered",
  );
  assert.equal(passesCovered, true, "WorkspaceRootApp 必须向 sideSessionMenu 传递 covered 属性");

  // 4) 层级覆盖守卫：常驻会话菜单须落在 --layer-session-menu（18 层），关联整页 .conversation 须在更高层级并保留实底遮挡下层菜单
  const { program: sideMenuAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionMenu.tsx"));
  const sideMenuConsts = collectTopLevelConstStrings(sideMenuAst);
  const hasSessionMenuLayer = findJsxOpenings(sideMenuAst).some(opening => {
    const posClass = getJsxStaticAttrText(opening, "positionerClassName") ?? "";
    if (posClass.includes("z-[var(--layer-session-menu,18)]")) return true;
    return getJsxClassTokens(opening, sideMenuConsts).has("z-[var(--layer-session-menu,18)]");
  });
  assert.equal(hasSessionMenuLayer, true, "SideSessionMenu PopoverContent 必须固定在 --layer-session-menu（18 层），不得停留在 200 层盖住关联会话整页");
  const { loadUiStylesheet } = await import("./harness-css-helper.mjs");
  const appSheet = loadUiStylesheet("app-workspace");
  assert.equal(
    appSheet.hasDeclaration(".workspace.related-session-view > .conversation", "z-index", "calc(var(--layer-sidebar, 20) + 5)"),
    true,
    "关联会话整页 .conversation 必须声明高于会话菜单（18 层）且低于普通菜单（200 层）的 z-index",
  );
  assert.equal(
    appSheet.hasDeclaration(".workspace.related-session-view > .conversation", "isolation", "isolate"),
    true,
    "关联会话整页 .conversation 必须声明 isolation: isolate 以隔离内部背景镜像层",
  );
  assert.equal(
    appSheet.hasDeclaration(".workspace.related-session-view > .conversation", "background", "var(--bg)"),
    true,
    "关联会话整页 .conversation 必须保留不透明 var(--bg) 实底遮挡下层会话菜单",
  );
  assert.equal(
    appSheet.hasDeclaration(".related-session-exit-layer", "z-index", "299"),
    true,
    "关联会话退出快照层 .related-session-exit-layer 必须保留 299 层覆盖退场",
  );
});

test("[UI-007] 手机端进入侧边会话再返回父会话：会话菜单全程绑定父会话归属、拒收子会话空快照且零帧闪烁保留侧边列表", async () => {
  const fs = await import("node:fs");
  const server = await getPaneScrollSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const changesMod = await server.ssrLoadModule("/src/workspace/reader/changesModels.ts");

  assert.equal(typeof rootMod.resolveSideSessionMenuOwnerThreadId, "function");
  assert.equal(typeof changesMod.resolveOwnerScopedMenuSnapshots, "function");

  // 1) 进入手机整页侧边会话或异步草稿加载过渡态时，会话菜单归属 ID 始终固定为父主会话
  assert.equal(
    rootMod.resolveSideSessionMenuOwnerThreadId({
      creating: false,
      selectedThreadId: "side-1",
      thread: { id: "side-1", viewKind: "side", parentThreadId: "main-parent" },
      relatedView: { kind: "side", threadId: "side-1", openedFromThreadId: "main-parent", parentThreadId: "main-parent" },
    }),
    "main-parent",
  );
  assert.equal(
    rootMod.resolveSideSessionMenuOwnerThreadId({
      creating: false,
      selectedThreadId: "side-1",
      thread: { id: "side-1", viewKind: "side", parentThreadId: "main-parent" },
      relatedView: null,
    }),
    "main-parent",
    "即使 relatedView 提前置空但仍停在侧边 threadRec 时，菜单归属仍须锁定父主会话",
  );
  assert.equal(
    rootMod.resolveSideSessionMenuOwnerThreadId({
      creating: false,
      selectedThreadId: "main-parent",
      thread: { id: "main-parent" },
      relatedView: null,
    }),
    "main-parent",
  );

  // 2) 子会话空快照不得污染父会话菜单，返回解冻或同会话重连重验瞬态保持原侧边会话列表不消失
  const parentSnap = {
    threadId: "main-parent",
    subagents: [],
    completedSubagents: [],
    completedSubagentCount: 0,
    sideThreads: [{ threadId: "side-1", title: "侧边 1" }],
    loadedAtMs: 1000,
  };
  const childEmptySnap = {
    threadId: "side-1",
    subagents: [],
    completedSubagents: [],
    completedSubagentCount: 0,
    sideThreads: [],
    loadedAtMs: 2000,
  };
  const rejectedChild = changesMod.resolveOwnerScopedMenuSnapshots({
    ownerThreadId: "main-parent",
    snapshot: childEmptySnap,
    previousSnapshot: childEmptySnap,
    frozenSnapshot: parentSnap,
  });
  assert.equal(rejectedChild.snapshot, null, "必须拒收属于子会话的空快照");
  assert.equal(rejectedChild.previousSnapshot, parentSnap, "返回首帧或重连重验期间须以同归属 frozenSnapshot 无缝保活原侧边列表");

  const switchedOtherMain = changesMod.resolveOwnerScopedMenuSnapshots({
    ownerThreadId: "main-other",
    snapshot: null,
    previousSnapshot: null,
    frozenSnapshot: parentSnap,
  });
  assert.equal(switchedOtherMain.previousSnapshot, null, "切换到不同主会话时严禁串显旧主会话的冻结侧边列表");

  const rootSource = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.ok(rootSource.includes("ownerThreadId: sideMenuOwnerThreadId"), "WorkspaceRootApp 必须向 sideSessionMenu 透传 ownerThreadId");
});

// LP-0530：对应旧源码 ref/assets/harness/features/composer/session-menu-controller.js:1415-1763
test("[LP-0530] @ 工作区文件补全：变更 aria-label/无 hover title、离线与能力降级错误态、本地空查询兜底、80/100ms 防抖与 AbortController 竞态保护", async () => {
  const server = await getPaneScrollSsrServer();
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const menuMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerAutocompleteMenu.tsx");
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");

  // 1) 无障碍标签含目录尾斜杠与“（变更 <status>）”后缀；不设 hover title（C3-0118）
  assert.equal(typeof menuMod.resolveFileMentionOptionAccessibleLabel, "function");
  assert.equal(
    menuMod.resolveFileMentionOptionAccessibleLabel({ path: "src/app.ts", isDir: false, changed: true, changeStatus: "M" }),
    "文件 src/app.ts（变更 M）",
  );
  assert.equal(menuMod.resolveFileMentionOptionAccessibleLabel({ path: "src/components", isDir: true }), "目录 src/components/");

  const itemsHtml = renderToStaticMarkup(
    React.createElement(menuMod.ComposerAutocompleteMenu, {
      menuId: "at-menu-test",
      activeQuery: { trigger: "@", query: "", raw: "", start: 0, end: 1 },
      workspaceFiles: [
        { path: "src/app.ts", isDir: false, modified: true, changeStatus: "M" },
        { path: "src/dir", isDir: true },
      ],
      activeIndex: 0,
      onActiveIndexChange: () => {},
      onSelectSlashItem: () => {},
      onSelectFileMention: () => {},
      hasProject: true,
    }),
  );
  assert.ok(itemsHtml.includes('aria-label="文件 src/app.ts（变更 M）"'), "文件项 aria-label 必须包含（变更 M）后缀");
  assert.ok(itemsHtml.includes('aria-label="目录 src/dir/"'), "目录项 aria-label 必须包含尾斜杠 /");
  assert.equal(/\stitle="/.test(itemsHtml), false, "@ 文件候选弹窗不得设置原生 hover title（C3-0118）");
  assert.ok(itemsHtml.includes('aria-hidden="true"'), "Git 变更徽章必须设 aria-hidden=true");

  // 2) 错误态与 Context 透传（经 ComposerFileMentionStateContext 穿透 PromptComposer）
  assert.ok(menuMod.ComposerFileMentionStateContext, "必须导出 ComposerFileMentionStateContext");
  const errHtml = renderToStaticMarkup(
    React.createElement(
      menuMod.ComposerFileMentionStateContext.Provider,
      { value: { phase: "error", errorMessage: "连接已中断，暂时无法搜索工作区文件" } },
      React.createElement(menuMod.ComposerAutocompleteMenu, {
        menuId: "at-menu-err",
        activeQuery: { trigger: "@", query: "foo", raw: "foo", start: 0, end: 4 },
        workspaceFiles: [],
        activeIndex: 0,
        onActiveIndexChange: () => {},
        onSelectSlashItem: () => {},
        onSelectFileMention: () => {},
        hasProject: true,
      }),
    ),
  );
  assert.ok(errHtml.includes("连接已中断，暂时无法搜索工作区文件"), "错误态必须展示明确中文错误文案");
  assert.ok(errHtml.includes('data-state="error"'), "错误态菜单容器必须标记 data-state=error");
  assert.equal(errHtml.includes("没有匹配的工作区文件或目录"), false, "错误态不得退化为无匹配空态");

  // 3) 本地空查询兜底 + 80ms/100ms 防抖 + AbortController 竞态 + 离线/能力降级错误文案
  assert.equal(typeof rootMod.createWorkspaceFileMentionSearchController, "function");
  const timers = [];
  let nextTimerId = 1;
  const snapshots = [];
  let online = false;
  let supportsMentionSearch = true;
  let localOpenPaths = [];
  let localChanges = [];
  const calls = [];

  const ctrl = rootMod.createWorkspaceFileMentionSearchController({
    setTimer: (fn, delay) => {
      const id = nextTimerId++;
      timers.push({ id, fn, delay, cleared: false });
      return id;
    },
    clearTimer: id => {
      const t = timers.find(item => item.id === id);
      if (t) t.cleared = true;
    },
    isOnline: () => online,
    getSupportsMentionSearch: () => supportsMentionSearch,
    getScopeKey: () => "scope-1",
    readLocalOpenFilePaths: () => localOpenPaths,
    readLocalCachedChanges: () => localChanges,
    searchRemote: (target, query, opts) => {
      const record = { target, query, opts, aborted: false, resolve: null, reject: null };
      opts.signal?.addEventListener("abort", () => {
        record.aborted = true;
      });
      calls.push(record);
      return new Promise((resolve, reject) => {
        record.resolve = resolve;
        record.reject = reject;
      });
    },
    onStateChange: state => snapshots.push(state),
  });

  // 3a) 离线且无本地条目 -> 错误态「连接已中断，暂时无法搜索工作区文件」
  ctrl.search({ threadId: "t-1" }, "");
  assert.equal(snapshots.at(-1).phase, "error");
  assert.equal(snapshots.at(-1).errorMessage, "连接已中断，暂时无法搜索工作区文件");
  assert.equal(calls.length, 0);

  // 3b) 离线但空查询有本地打开文件与缓存变更 -> 直接零延迟展示本地列表
  localOpenPaths = ["src/open.ts"];
  localChanges = [
    { path: "src/open.ts", status: "M" },
    { path: "src/dirty.ts", status: "A" },
  ];
  ctrl.search({ threadId: "t-1" }, "");
  assert.equal(snapshots.at(-1).phase, "ready");
  assert.deepEqual(
    snapshots.at(-1).list.map(x => `${x.path}:${x.changeStatus || ""}`),
    ["src/open.ts:M", "src/dirty.ts:A"],
  );

  // 3c) 在线空查询有本地列表：先零延迟展示，经 80ms 防抖请求远端；远端失败时静默保留本地列表
  online = true;
  ctrl.search({ threadId: "t-1" }, "");
  assert.equal(snapshots.at(-1).phase, "ready");
  assert.equal(timers.at(-1).delay, 80, "空查询应使用 80ms 防抖");
  timers.at(-1).fn();
  assert.equal(calls.length, 1);
  calls[0].reject(new Error("boom"));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(snapshots.at(-1).phase, "ready", "空查询有本地列表时后台补全失败应静默保留本地列表");

  // 3d) 非空查询：100ms 防抖；发起新查询中止旧 AbortController；旧服务端无 workspaceMentionSearch 时展示降级错误文案
  supportsMentionSearch = false;
  ctrl.search({ threadId: "t-1" }, "alpha");
  assert.equal(snapshots.at(-1).phase, "loading");
  assert.equal(timers.at(-1).delay, 100, "非空查询应使用 100ms 防抖");
  timers.at(-1).fn();
  const firstReq = calls.at(-1);
  assert.equal(firstReq.opts.supportsMentionSearch, false);

  ctrl.search({ threadId: "t-1" }, "beta");
  assert.equal(firstReq.aborted, true, "新查询必须中止前一个在途 AbortController");
  timers.at(-1).fn();
  const secondReq = calls.at(-1);
  secondReq.reject({});
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(snapshots.at(-1).phase, "error");
  assert.equal(snapshots.at(-1).errorMessage, "当前服务暂不支持工作区 @ 文件检索，请更新服务");

  // 3e) 支持 workspaceMentionSearch 时空错误回退「读取工作区文件失败」
  supportsMentionSearch = true;
  ctrl.search({ threadId: "t-1" }, "gamma");
  timers.at(-1).fn();
  calls.at(-1).reject({});
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(snapshots.at(-1).phase, "error");
  assert.equal(snapshots.at(-1).errorMessage, "读取工作区文件失败");

  // 3f) fix4 G1-A：supportsMentionSearch=false 遇纯 HTTP 500 兜底文案时仍展示能力降级提示
  supportsMentionSearch = false;
  ctrl.search({ threadId: "t-1" }, "http500");
  timers.at(-1).fn();
  calls.at(-1).reject(new Error("HTTP 500"));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(snapshots.at(-1).phase, "error");
  assert.equal(snapshots.at(-1).errorMessage, "当前服务暂不支持工作区 @ 文件检索，请更新服务");

  // 4) fix4 G1-A：composerCatalogController.searchFileMentions 必须保留 changed/changeStatus，且输入 @ 不得因不稳定回调依赖触发 React #185
  const catalogMod = await server.ssrLoadModule("/src/workspace/runtime/composerCatalogController.ts");
  const mentionCatalog = catalogMod.createComposerCatalogController({
    transport: {
      requestJson: async () => ({
        items: [{ path: "src/app.ts", name: "app.ts", kind: "file", changed: true, changeStatus: "M" }],
      }),
    },
  });
  const mentionRows = await mentionCatalog.searchFileMentions({ threadId: "t-1" }, "", { supportsMentionSearch: true });
  assert.equal(mentionRows[0]?.changed, true, "normalizeMentionRow 必须保留 changed 字段");
  assert.equal(mentionRows[0]?.changeStatus, "M", "normalizeMentionRow 必须保留 changeStatus 字段");
  mentionCatalog.dispose();

  const isEffectHook = name =>
    name === "useEffect" || name === "useLayoutEffect" || Boolean(name?.endsWith(".useEffect")) || Boolean(name?.endsWith(".useLayoutEffect"));
  const { program: keyHandlersAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/usePromptComposerKeyHandlers.ts"));
  let matchedAtHooks = 0;
  for (const call of findCalls(keyHandlersAst, isEffectHook)) {
    const body = call.arguments?.[0];
    const deps = unwrapTsExpr(call.arguments?.[1]);
    if (deps?.type !== "ArrayExpression") continue;
    const touchesAtSearch = hasAstNode(body, n => n.type === "Identifier" && (n.name === "activeAtQuerySegment" || n.name === "activeAtQueryValue"));
    if (!touchesAtSearch) continue;
    matchedAtHooks += 1;
    const hasUnstableDep = (deps.elements || []).some(el => {
      const p = getMemberPath(el);
      return p === "params.onSearchWorkspaceFiles" || p === "onSearchWorkspaceFiles";
    });
    assert.equal(hasUnstableDep, false, "usePromptComposerKeyHandlers 不得将 onSearchWorkspaceFiles 放入 @ 搜索 Hook 依赖数组（防 React #185）");
  }
  assert.ok(matchedAtHooks >= 1, "usePromptComposerKeyHandlers 必须命中至少 1 处 @ 搜索 Effect Hook");
  const { program: vtAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"));
  let matchedVtHooks = 0;
  for (const call of findCalls(vtAst, isEffectHook)) {
    const deps = unwrapTsExpr(call.arguments?.[1]);
    if (deps?.type !== "ArrayExpression") continue;
    const depPaths = (deps.elements || []).map(el => getMemberPath(el));
    if (depPaths.includes("controller")) matchedVtHooks += 1;
    assert.equal(
      depPaths.includes("controller") && depPaths.includes("onAutoFollowChange"),
      false,
      "VirtualizedTranscript 订阅 Hook 不得同时依赖 controller 与 onAutoFollowChange（防 React #185）",
    );
  }
  assert.ok(matchedVtHooks >= 1, "VirtualizedTranscript 必须命中至少 1 处依赖 controller 的 Effect Hook");
  const { program: promptComposerAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/PromptComposer.tsx"));
  assert.equal(
    findCalls(promptComposerAst, "usePromptComposerHandlers").some(call => Boolean(getObjProp(call.arguments?.[0], "isPromptDisabled"))),
    true,
    "PromptComposer 须将 isPromptDisabled 透传给 usePromptComposerHandlers，保证硬离线时仍可触发 @ 显示离线错误态",
  );
});

// LP-0627：旧用例搬自 ref/scripts/harness-ui-state/02-attachments-fast-usage.case.mjs:871,1048 & features/messages/message-edit.js:749-960
test("[LP-0627] updateMessageEditor：locked/unavailable/submitting 精准分离、messageEditModelSettings、/goal+引用、纯附件分流与 AGY 首次引导", async () => {
  const server = await getPaneScrollSsrServer();
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const editProtoMod = await server.ssrLoadModule("/src/protocol/messages/message-edit.ts");
  const editInlineMod = await server.ssrLoadModule("/src/workspace/conversation/MessageEditInline.tsx");

  // 1) WorkspaceRootApp 精准分离 submitting / locked / unavailable（断线/只读/运行中归 unavailable，不锁死取消按钮）
  assert.equal(typeof rootMod.resolveInlineMessageEditLocks, "function", "WorkspaceRootApp 必须导出 resolveInlineMessageEditLocks");
  const disconnectedLocks = rootMod.resolveInlineMessageEditLocks({
    editBusy: false,
    editThreadId: "t-1",
    pendingAction: null,
    pendingThreadId: null,
    hasAnyPending: false,
    busy: false,
    connected: false,
    threadReadOnly: false,
    sentMessageEditAllowed: true,
    stopping: false,
    compactionLocked: false,
    isActiveThread: false,
    stale: false,
  });
  assert.equal(disconnectedLocks.submitting, false);
  assert.equal(disconnectedLocks.locked, false, "断线属于 unavailable 而非 locked，必须允许用户点击取消退出编辑");
  assert.equal(disconnectedLocks.unavailable, true, "断线时编辑框必须进入 unavailable 态并提示会话状态已变化");

  const runningLocks = rootMod.resolveInlineMessageEditLocks({
    editBusy: false,
    editThreadId: "t-1",
    pendingAction: null,
    pendingThreadId: null,
    hasAnyPending: false,
    busy: false,
    connected: true,
    threadReadOnly: false,
    sentMessageEditAllowed: true,
    stopping: false,
    compactionLocked: false,
    isActiveThread: true,
    stale: false,
  });
  assert.equal(runningLocks.locked, false, "运行中不得锁死取消按钮");
  assert.equal(runningLocks.unavailable, true);

  const pendingResumeLocks = rootMod.resolveInlineMessageEditLocks({
    editBusy: false,
    editThreadId: "t-1",
    pendingAction: "editMessage",
    pendingThreadId: "t-1",
    hasAnyPending: true,
    busy: false,
    connected: true,
    threadReadOnly: false,
    sentMessageEditAllowed: true,
    stopping: false,
    compactionLocked: false,
    isActiveThread: false,
    stale: false,
  });
  assert.equal(pendingResumeLocks.submitting, true, "恢复中的 editMessage pending 回执必须进入 submitting 加载态");
  assert.equal(pendingResumeLocks.locked, true);

  // 2) evaluateMessageEditState：unavailable 状态提示、messageEditModelSettings、/goal+引用、纯附件按后端分流、busyLabel
  const unavailEval = editProtoMod.evaluateMessageEditState({
    text: "已修改",
    originalText: "原文",
    submitting: false,
    locked: disconnectedLocks.locked,
    unavailable: disconnectedLocks.unavailable,
  });
  assert.equal(unavailEval.inputReadOnly, true);
  assert.equal(unavailEval.cancelDisabled, false);
  assert.equal(unavailEval.sendDisabled, true);
  assert.equal(unavailEval.formAriaBusy, false);
  assert.equal(unavailEval.statusText, "会话状态已变化，暂不能重新发送。可取消后重新编辑。");

  const modelUnsupported = editProtoMod.evaluateMessageEditState({
    text: "改模型",
    originalText: "原文",
    selectedModel: "gpt-5.4-mini",
    threadModel: "gpt-5.4",
    supportsMessageEditModelSettings: false,
  });
  assert.equal(modelUnsupported.unsupportedModelSettings, true);
  assert.equal(modelUnsupported.sendDisabled, true);
  assert.equal(modelUnsupported.statusText, "当前服务版本不支持编辑消息时切换模型或思考深度，请更新程序后再发送。");

  const goalQuote = editProtoMod.evaluateMessageEditState({
    text: "/goal 完成任务",
    originalText: "原任务",
    quotes: [{ id: "q-1", label: "a.ts", text: "code" }],
  });
  assert.equal(goalQuote.goalQuoteConflict, true);
  assert.equal(goalQuote.sendDisabled, true);
  assert.equal(goalQuote.statusText, "目标模式暂不支持附带引用，请先移除引用或取消目标前缀。");

  // 3) 纯图片/附件按 Claude vs AGY/Codex 分流（C3-0178）
  const claudeImageOnly = editProtoMod.evaluateMessageEditState({
    text: "",
    originalText: "",
    backend: "claude",
    media: [{ id: "m-1", kind: "image", src: "data:image/png;base64,AA==" }],
  });
  assert.equal(claudeImageOnly.hasPreservedAttachments, false, "Claude 纯图片无文件附件不得放行空重发");
  assert.equal(claudeImageOnly.sendDisabled, true);

  const agyImageOnly = editProtoMod.evaluateMessageEditState({
    text: "",
    originalText: "",
    backend: "antigravity",
    media: [{ id: "m-1", kind: "image", src: "data:image/png;base64,AA==" }],
  });
  assert.equal(agyImageOnly.hasPreservedAttachments, true, "Antigravity 纯图片允许直接重发");
  assert.equal(agyImageOnly.sendDisabled, false);

  // 4) MessageEditInline SSR 渲染：submitting 锁宽星轨彗星与 busyLabel + AGY 引导区（本机 vs 远程）
  const submittingHtml = renderToStaticMarkup(
    React.createElement(editInlineMod.MessageEditInline, {
      item: { id: "u-1", role: "user", text: "修改内容", turnId: "turn-1" },
      backend: "antigravity",
      submitting: true,
      locked: true,
      progressStage: "rewinding",
      onSave: () => {},
      onCancel: () => {},
    }),
  );
  assert.ok(submittingHtml.includes('aria-busy="true"'));
  assert.ok(submittingHtml.includes('aria-label="正在提交修改后的消息"'));
  assert.ok(submittingHtml.includes('data-icon="sessionActive"'));
  assert.ok(submittingHtml.includes("正在回退本轮，请勿重复发送。"));

  const desktopOnboardHtml = renderToStaticMarkup(
    React.createElement(editInlineMod.MessageEditInline, {
      item: { id: "u-2", role: "user", text: "修改内容", turnId: "turn-1" },
      backend: "antigravity",
      isDesktopClient: true,
      supportsAgyOnboardingTerminal: true,
      onboarding: { command: "agy", instanceLabel: "本机", message: "" },
      onSave: () => {},
      onCancel: () => {},
    }),
  );
  assert.ok(desktopOnboardHtml.includes("打开终端完成引导"));
  assert.ok(desktopOnboardHtml.includes("复制命令"));

  const remoteOnboardHtml = renderToStaticMarkup(
    React.createElement(editInlineMod.MessageEditInline, {
      item: { id: "u-3", role: "user", text: "修改内容", turnId: "turn-1" },
      backend: "antigravity",
      isDesktopClient: false,
      supportsAgyOnboardingTerminal: false,
      onboarding: { command: "agy", instanceLabel: "本机", message: "" },
      onSave: () => {},
      onCancel: () => {},
    }),
  );
  assert.equal(remoteOnboardHtml.includes("打开终端完成引导"), false, "远程/手机/Android 必须屏蔽本机终端引导入口");
  assert.ok(remoteOnboardHtml.includes("复制命令"));
  assert.ok(remoteOnboardHtml.includes(">agy<"));
});

// LP-0280 尾项：旧用例搬自 ref/scripts/user-message-nav.test.mjs:1330-1388 & :1502-1556
test("[LP-0280] WorkspaceRootApp 绑定 onNavGutterEligibleChange 至 useUserMessageNavRemote.enabled，留白<48px/切会话/换授权立即 abort 在途 turnIndex", async () => {
  const server = await getPaneScrollSsrServer();
  const remoteNavMod = await server.ssrLoadModule("/src/workspace/conversation/useUserMessageNavRemote.ts");

  const pendingCalls = [];
  const ctrl = remoteNavMod.createTurnIndexRemoteController({
    scheduleIdle: cb => {
      cb();
      return () => {};
    },
    readTurnIndex: (id, signal) =>
      new Promise(resolve => {
        pendingCalls.push({ id, signal, resolve });
      }),
  });

  // 1) 切会话 thread-A -> thread-B 立即 abort thread-A，旧晚到结果不污染 thread-B
  ctrl.sync({ enabled: true, scope: "scope-1", threadId: "thread-A" });
  assert.equal(pendingCalls.length, 1);
  assert.equal(pendingCalls[0].id, "thread-A");
  assert.equal(pendingCalls[0].signal.aborted, false);

  ctrl.sync({ enabled: true, scope: "scope-1", threadId: "thread-B" });
  assert.equal(pendingCalls[0].signal.aborted, true, "切会话必须立即 abort 旧会话 turnIndex 请求");
  assert.equal(pendingCalls.length, 2);
  assert.equal(pendingCalls[1].id, "thread-B");

  pendingCalls[0].resolve({
    ok: true,
    entries: Array.from({ length: 5 }, (_, i) => ({ turnSeq: i, turnId: `stale-${i}`, role: "user", userPreview: `旧会话 ${i}` })),
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(ctrl.getState().remoteEntries, undefined, "旧会话晚到结果绝不得污染新会话");

  pendingCalls[1].resolve({
    ok: true,
    entries: Array.from({ length: 4 }, (_, i) => ({ turnSeq: i, turnId: `fresh-${i}`, role: "user", userPreview: `新会话 ${i}` })),
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(
    ctrl.getState().remoteEntries?.map(e => e.turnId),
    ["fresh-0", "fresh-1", "fresh-2", "fresh-3"],
  );

  // 2) 变更授权 scope-2 清空重拉不复用 scope-1 缓存
  ctrl.sync({ enabled: true, scope: "scope-2", threadId: "thread-B" });
  assert.equal(pendingCalls.length, 3);
  assert.equal(ctrl.getState().remoteEntries, undefined);

  // 3) 留白缩窄 <48px 使 enabled 切 false 时立即 abort 在途请求
  assert.equal(pendingCalls[2].signal.aborted, false);
  ctrl.sync({ enabled: false, scope: "scope-2", threadId: "thread-B" });
  assert.equal(pendingCalls[2].signal.aborted, true, "导航栏因留白不足隐藏时必须立即 abort 在途索引请求");
  ctrl.dispose();

  // 4) WorkspaceRootApp.tsx 必须将 onNavGutterEligibleChange 绑定至 useUserMessageNavRemote.enabled
  const rootSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /onNavGutterEligibleChange\s*:/, "WorkspaceRootApp 必须向 ConversationPane 透传 onNavGutterEligibleChange");
  assert.match(
    rootSrc,
    /useUserMessageNavRemote\s*\(\{[\s\S]{0,420}navGutterEligible/,
    "WorkspaceRootApp 必须将 navGutterEligible 合入 useUserMessageNavRemote.enabled",
  );
});

test("[LP-0587] findTranscriptMessageNode 排除右侧导览轨刻度按钮，避免远端缺失消息误命中刻度", async () => {
  const server = await getPaneScrollSsrServer();
  const { findTranscriptMessageNode } = await server.ssrLoadModule("/src/workspace/conversation/ConversationPaneScrollHelpers.ts");
  const prevHtmlEl = globalThis.HTMLElement;
  globalThis.HTMLElement = Object;
  try {
    const navTick = { closest: sel => (sel === '[data-role="user-message-nav-rail"]' ? {} : null) };
    const realMsg = { closest: () => null };
    const logOnlyTick = { querySelector: () => null, querySelectorAll: () => [navTick] };
    const logWithBoth = { querySelector: () => null, querySelectorAll: () => [navTick, realMsg] };
    assert.equal(findTranscriptMessageNode(logOnlyTick, "msg-deleted"), null, "仅导览轨存在该 messageId 时必须返回 null 触发缺失态");
    assert.equal(findTranscriptMessageNode(logWithBoth, "msg-alive"), realMsg, "正文存在该 messageId 时必须返回正文消息节点");
  } finally {
    if (prevHtmlEl === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = prevHtmlEl;
  }
});

// ---------------------------------------------------------------------------
// OPT-035 回归测试：缩略图单行合并配额、书签全阶梯保色、虚拟滚动屏外定位与轨道点击分流
// ---------------------------------------------------------------------------

test("[OPT-035] 已加载媒体 20x20 缩略图与 20px 文件芯片单行配额、去重及未加载/不可用回退", async () => {
  const server = await getPaneScrollSsrServer();
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const previewMod = await server.ssrLoadModule("/src/workspace/conversation/UserMessageNavPreview.tsx");

  const thumbs = previewMod.deriveItemMediaThumbs({
    id: "m-media",
    role: "user",
    text: "",
    media: [
      { id: "img-1", kind: "image", url: "/api/images/1", alt: "截图 1" },
      { id: "img-bad", kind: "image", url: "/api/images/bad", unavailable: true },
      { id: "vid-1", kind: "video", url: "/api/v/1", posterUrl: "/api/v/1-poster", alt: "录屏" },
      { id: "vid-no-poster", kind: "video", url: "/api/v/2" },
    ],
    fileMentions: [{ path: "src/App.tsx", label: "App.tsx" }],
  });
  assert.deepEqual(
    thumbs.map(t => ({ kind: t.kind, url: t.url })),
    [
      { kind: "image", url: "/api/images/1" },
      { kind: "video", url: "/api/v/1-poster" },
    ],
    "应提取可用图片 url 与有 posterUrl 的视频，过滤 unavailable 及无封面视频",
  );
  const fileOnlyChips = previewMod.deriveItemArtifacts({
    id: "m-media",
    role: "user",
    text: "",
    media: [{ id: "img-1", kind: "image", url: "/api/images/1" }],
    fileMentions: [{ path: "src/App.tsx", label: "App.tsx" }],
  });
  assert.deepEqual(fileOnlyChips, [{ label: "App.tsx", kind: "file" }], "deriveItemArtifacts 严禁再生成「N 个媒体」芯片");

  // 已加载上传文件/文件夹（含 pasted-text-N.txt 与 Windows 路径）须进入文件芯片，跳过图片/视频附件，并按 path+label 去重
  const uploadedChips = previewMod.deriveItemArtifacts({
    id: "m-files",
    role: "user",
    text: "",
    media: [{ id: "img-1", kind: "image", url: "/api/images/1" }],
    fileMentions: [
      { path: "E:\\repo\\src\\App.tsx", isDir: false },
      { path: "a/index.ts", isDir: false },
    ],
    attachments: [
      { id: "a1", kind: "file", name: "pasted-text-1.txt" },
      { id: "a2", kind: "folder", name: "components", path: "E:\\repo\\src\\components" },
      { id: "a3", kind: "file", path: "E:\\repo\\src\\App.tsx", name: "App.tsx" },
      { id: "a4", kind: "file", path: "b/index.ts", name: "index.ts" },
      { id: "a5", kind: "file", path: "E:\\repo\\logs\\raw.log" },
      { id: "a6", kind: "image", name: "shot.png" },
      { id: "a7", kind: "staged-image", name: "staged.png" },
      { id: "a8", kind: "video", name: "demo.mp4" },
    ],
  });
  assert.deepEqual(
    uploadedChips,
    [
      { label: "App.tsx", kind: "file" },
      { label: "index.ts", kind: "file" },
      { label: "pasted-text-1.txt", kind: "file" },
      { label: "components", kind: "file" },
      { label: "index.ts", kind: "file" },
      { label: "raw.log", kind: "file" },
    ],
    "deriveItemArtifacts 应提取 file/folder 上传附件（兼容反斜杠路径）、跳过媒体附件，并对同路径文件去重而保留异目录同名文件",
  );

  // extractUserMessageNavEntries：无正文纯上传文件 / 纯 @file 应回退 [文件附件]，真正空消息仍回退（空消息）
  const featuresMod = await server.ssrLoadModule("/src/workspace/conversation/transcriptFeaturesModel.ts");
  const fallbackEntries = featuresMod.extractUserMessageNavEntries([
    {
      id: "u-upload",
      turnId: "t-upload",
      role: "user",
      text: "",
      sendStatus: "confirmed",
      attachments: [{ id: "att-1", kind: "file", name: "pasted-text-1.txt" }],
    },
    {
      id: "u-folder",
      turnId: "t-folder",
      role: "user",
      text: "",
      sendStatus: "confirmed",
      attachments: [{ id: "att-2", kind: "folder", name: "docs" }],
    },
    {
      id: "u-mention",
      turnId: "t-mention",
      role: "user",
      text: "",
      sendStatus: "confirmed",
      fileMentions: [{ path: "src/App.tsx" }],
    },
    {
      id: "u-empty",
      turnId: "t-empty",
      role: "user",
      text: "",
      sendStatus: "confirmed",
    },
  ]);
  assert.deepEqual(
    fallbackEntries.map(e => ({ id: e.messageId, preview: e.userPreview, fallback: e.isFallbackPreview })),
    [
      { id: "u-upload", preview: "[文件附件]", fallback: true },
      { id: "u-folder", preview: "[文件附件]", fallback: true },
      { id: "u-mention", preview: "[文件附件]", fallback: true },
      { id: "u-empty", preview: "（空消息）", fallback: true },
    ],
  );

  const mkThumb = (idx, kind = "image") => ({ id: `t-${idx}`, kind, url: `/img/${idx}.png`, alt: `图 ${idx}` });
  const mkFile = name => ({ label: name, kind: "file" });

  // 1) 纯媒体 5 张 -> 3 张 + +2
  const pureMedia = previewMod.resolveNavPreviewAttachments([mkThumb(1), mkThumb(2), mkThumb(3), mkThumb(4), mkThumb(5)], []);
  assert.equal(pureMedia.visibleThumbs.length, 3);
  assert.equal(pureMedia.visibleChips.length, 0);
  assert.equal(pureMedia.overflowCount, 2);

  // 2) 纯文件 3 个 -> 2 个 + +1（双芯片 max-w-[106px]）；单文件 max-w-[156px]
  const pureFiles = previewMod.resolveNavPreviewAttachments([], [mkFile("a.ts"), mkFile("b.ts"), mkFile("c.ts")]);
  assert.equal(pureFiles.visibleChips.length, 2);
  assert.equal(pureFiles.overflowCount, 1);
  assert.equal(pureFiles.chipMaxWidthClass, "max-w-[106px]");
  assert.equal(previewMod.resolveNavPreviewAttachments([], [mkFile("only.ts")]).chipMaxWidthClass, "max-w-[156px]");

  // 3) 图文文件混排：3 图 + 3 文件 -> 2 图 + 1 文件 + 合并剩余 +3
  const mixed = previewMod.resolveNavPreviewAttachments([mkThumb(1), mkThumb(2, "video"), mkThumb(3)], [mkFile("a.tsx"), mkFile("b.tsx"), mkFile("c.css")]);
  assert.equal(mixed.visibleThumbs.length, 2);
  assert.equal(mixed.visibleChips.length, 1);
  assert.equal(mixed.overflowCount, 3);
  assert.equal(mixed.chipMaxWidthClass, "max-w-[156px]");

  const renderPreview = entry =>
    renderToStaticMarkup(
      React.createElement(previewMod.NavPreviewBubble, {
        entry,
        bookmarked: false,
        topOffsetPx: 32,
        loading: false,
        bookmarkBtnRef: { current: null },
        onToggleBookmark: () => {},
        onJump: () => {},
        onKeyDown: () => {},
        onMouseEnter: () => {},
        onMouseLeave: () => {},
      }),
    );

  // 纯图无正文：不渲染 [图片附件] 文字节点、附件栏顶距 mt-[2px]、flex-nowrap
  const pureImgHtml = renderPreview({
    id: "m-pure",
    ordinal: 1,
    messageId: "m-pure",
    turnId: "t-1",
    userPreview: "[图片附件]",
    isFallbackPreview: true,
    replyPreview: "",
    loaded: true,
    mediaThumbs: [mkThumb(1), mkThumb(2, "video")],
    artifacts: [],
    bookmarkKey: "t-1",
  });
  assert.doesNotMatch(pureImgHtml, /\[图片附件\]/, "有可用缩略图且无正文时不得再显示 [图片附件] 占位字");
  assert.match(pureImgHtml, /flex-nowrap/);
  assert.match(pureImgHtml, /mt-\[2px\]/);
  assert.match(pureImgHtml, /data-role="user-msg-nav-video-badge"/, "视频缩略图右下角必须渲染播放角标");

  // 混排有正文：单行同行显示 2 图 + 1 文件 + +3，顶距 mt-1.5
  const mixedHtml = renderPreview({
    id: "m-mixed",
    ordinal: 2,
    messageId: "m-mixed",
    turnId: "t-2",
    userPreview: "检查样式与组件",
    replyPreview: "",
    loaded: true,
    mediaThumbs: [mkThumb(1), mkThumb(2, "video"), mkThumb(3)],
    artifacts: [mkFile("UserMessageNavPreview.tsx"), mkFile("WorkspaceRootApp.tsx"), mkFile("workspace.css")],
    bookmarkKey: "t-2",
  });
  assert.match(mixedHtml, /检查样式与组件/);
  assert.match(mixedHtml, /mt-1\.5/);
  assert.equal((mixedHtml.match(/data-role="user-msg-nav-thumb"/g) || []).length, 2);
  assert.equal((mixedHtml.match(/user-msg-nav-artifact-chip/g) || []).length, 1);
  assert.match(mixedHtml, /\+3/);

  // 未加载或媒体不可用：优雅回退中性 text-muted [图片附件]，不渲染破损 img 与「1 个媒体」芯片
  const fallbackHtml = renderPreview({
    id: "m-remote-img",
    ordinal: 3,
    messageId: "m-remote-img",
    turnId: "t-3",
    userPreview: "[图片附件]",
    isFallbackPreview: true,
    replyPreview: "",
    loaded: false,
    mediaThumbs: [],
    artifacts: [],
    bookmarkKey: "t-3",
  });
  assert.match(fallbackHtml, /\[图片附件\]/);
  assert.match(fallbackHtml, /text-muted/);
  assert.doesNotMatch(fallbackHtml, /<img|1 个媒体/);

  // 纯文件无正文：隐藏 [文件附件] / （空消息）占位字，直接展示单行 20px 文件芯片（mt-[2px]）
  const pureFileHtml = renderPreview({
    id: "m-pure-file",
    ordinal: 4,
    messageId: "m-pure-file",
    turnId: "t-4",
    userPreview: "[文件附件]",
    isFallbackPreview: true,
    replyPreview: "",
    loaded: true,
    mediaThumbs: [],
    artifacts: [mkFile("pasted-text-1.txt")],
    bookmarkKey: "t-4",
  });
  assert.doesNotMatch(pureFileHtml, /\[文件附件\]/, "有可用文件芯片且无正文时不得再显示 [文件附件] 占位字");
  assert.match(pureFileHtml, /pasted-text-1\.txt/);
  assert.match(pureFileHtml, /max-w-\[156px\]/);
  assert.match(pureFileHtml, /flex-nowrap/);
  assert.match(pureFileHtml, /mt-\[2px\]/);

  const pureEmptyLabelWithChipHtml = renderPreview({
    id: "m-empty-with-chip",
    ordinal: 5,
    messageId: "m-empty-with-chip",
    turnId: "t-5",
    userPreview: "（空消息）",
    isFallbackPreview: true,
    replyPreview: "",
    loaded: true,
    mediaThumbs: [],
    artifacts: [mkFile("a.txt"), mkFile("b.txt"), mkFile("c.txt")],
    bookmarkKey: "t-5",
  });
  assert.doesNotMatch(pureEmptyLabelWithChipHtml, /（空消息）/, "有可用文件芯片且无正文时不得再显示（空消息）");
  assert.equal((pureEmptyLabelWithChipHtml.match(/user-msg-nav-artifact-chip/g) || []).length, 2);
  assert.match(pureEmptyLabelWithChipHtml, /max-w-\[106px\]/);
  assert.match(pureEmptyLabelWithChipHtml, /\+1/);

  // 边界：有文件芯片但图片无缩略图或存在引用占位字时，不得误隐藏 [图片附件] / [引用内容]
  const imgFallbackWithFileHtml = renderPreview({
    id: "m-img-missing-plus-file",
    ordinal: 6,
    messageId: "m-img-missing-plus-file",
    turnId: "t-6",
    userPreview: "[图片附件]",
    isFallbackPreview: true,
    replyPreview: "",
    loaded: true,
    mediaThumbs: [],
    artifacts: [mkFile("pasted-text-1.txt")],
    bookmarkKey: "t-6",
  });
  assert.match(imgFallbackWithFileHtml, /\[图片附件\]/, "无可用缩略图时必须保留 [图片附件] 提示");
  assert.match(imgFallbackWithFileHtml, /pasted-text-1\.txt/);
  assert.match(imgFallbackWithFileHtml, /mt-1\.5/);

  const quoteFallbackWithFileHtml = renderPreview({
    id: "m-quote-plus-file",
    ordinal: 7,
    messageId: "m-quote-plus-file",
    turnId: "t-7",
    userPreview: "[引用内容]",
    isFallbackPreview: true,
    replyPreview: "",
    loaded: true,
    mediaThumbs: [],
    artifacts: [mkFile("pasted-text-1.txt")],
    bookmarkKey: "t-7",
  });
  assert.match(quoteFallbackWithFileHtml, /\[引用内容\]/, "存在引用回退字时不得因文件芯片误隐藏");
  assert.match(quoteFallbackWithFileHtml, /pasted-text-1\.txt/);

  // 远端未加载纯文件（无芯片）：保留中性 text-muted [文件附件]
  const remoteFileFallbackHtml = renderPreview({
    id: "m-remote-file",
    ordinal: 8,
    messageId: "m-remote-file",
    turnId: "t-8",
    userPreview: "[文件附件]",
    isFallbackPreview: true,
    replyPreview: "",
    loaded: false,
    mediaThumbs: [],
    artifacts: [],
    bookmarkKey: "t-8",
  });
  assert.match(remoteFileFallbackHtml, /\[文件附件\]/);
  assert.match(remoteFileFallbackHtml, /text-muted/);
});

test("[OPT-035] 缺陷 2 修复：已加书签刻度在静止与 proximity 0/1/2/3 全状态保持 bg-accent-solid 且最小宽 16px", async () => {
  const server = await getPaneScrollSsrServer();
  const partsMod = await server.ssrLoadModule("/src/workspace/conversation/UserMessageNavRailParts.tsx");
  assert.equal(typeof partsMod.resolveNavTickBarClassName, "function", "UserMessageNavRailParts 必须导出 resolveNavTickBarClassName");

  const expectedBookmarked = [
    [undefined, "w-[16px]", "bg-accent-solid"],
    [3, "w-[16px]", "bg-accent-solid"],
    [2, "w-[16px]", "bg-accent-solid"],
    [1, "w-[20px]", "bg-accent-solid"],
    [0, "w-[26px]", "bg-accent-solid"],
  ];
  for (const [proximity, widthCls, colorCls] of expectedBookmarked) {
    const cls = partsMod.resolveNavTickBarClassName({ isBookmarked: true, isCurrent: false, proximity });
    assert.ok(cls.includes(colorCls), `书签刻度 proximity=${String(proximity)} 必须保持 ${colorCls}，实得：${cls}`);
    assert.ok(cls.includes(widthCls), `书签刻度 proximity=${String(proximity)} 宽度必须为 ${widthCls}，实得：${cls}`);
    assert.ok(!cls.includes("bg-fg") && !cls.includes("bg-muted"), `书签刻度不得被悬停非书签色覆盖，实得：${cls}`);
  }

  // 未加书签刻度保持既有阶梯
  assert.match(partsMod.resolveNavTickBarClassName({ isBookmarked: false, isCurrent: false, proximity: 0 }), /w-\[26px\][\s\S]*bg-fg/);
  assert.match(partsMod.resolveNavTickBarClassName({ isBookmarked: false, isCurrent: false, proximity: 1 }), /w-\[20px\][\s\S]*bg-fg\/80/);
  assert.match(partsMod.resolveNavTickBarClassName({ isBookmarked: false, isCurrent: false, proximity: 2 }), /w-\[14px\][\s\S]*bg-muted\/75/);
  assert.match(partsMod.resolveNavTickBarClassName({ isBookmarked: false, isCurrent: false, proximity: 3 }), /w-\[10px\][\s\S]*bg-muted\/60/);
  assert.match(partsMod.resolveNavTickBarClassName({ isBookmarked: false, isCurrent: true, proximity: undefined }), /w-3\.5[\s\S]*bg-fg/);
});

test("[OPT-035] 缺陷 1 修复：VirtualizedTranscript.scrollToItem 兼容 id 与 turnId（优先用户消息），轨道点按不吞点击并统一走 executeEntryJump", async () => {
  const server = await getPaneScrollSsrServer();
  const vtMod = await server.ssrLoadModule("/src/engines/virtual/VirtualizedTranscript.tsx");
  const scrollHelperMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPaneScrollHelpers.ts");

  assert.equal(typeof vtMod.findTranscriptRowIndexForScroll, "function", "VirtualizedTranscript 必须导出 findTranscriptRowIndexForScroll");
  assert.equal(typeof scrollHelperMod.tryScrollVirtualTarget, "function", "ConversationPaneScrollHelpers 必须导出 tryScrollVirtualTarget");

  const rows = [
    { id: "sys-1", turnId: "turn-1", role: "system" },
    { id: "u-1", turnId: "turn-1", role: "user" },
    { id: "a-1", turnId: "turn-1", role: "assistant" },
    { id: "a-2", turnId: "turn-2", role: "assistant" },
  ];
  assert.equal(vtMod.findTranscriptRowIndexForScroll(rows, "a-1"), 2, "优先精确匹配 entry.id");
  assert.equal(vtMod.findTranscriptRowIndexForScroll(rows, "turn-1"), 1, "按 turnId 匹配时优先落在该轮首条用户消息");
  assert.equal(vtMod.findTranscriptRowIndexForScroll(rows, "turn-2"), 3, "该轮无用户消息时回退该轮首条条目");
  assert.equal(vtMod.findTranscriptRowIndexForScroll(rows, "missing-id"), -1, "目标不存在返回 -1");

  const tried = [];
  assert.equal(
    scrollHelperMod.tryScrollVirtualTarget(
      id => {
        tried.push(id);
        return id === "turn-9";
      },
      "msg-9",
      "turn-9",
    ),
    true,
    "messageId 未命中时应自动回退尝试 turnId",
  );
  assert.deepEqual(tried, ["msg-9", "turn-9"]);
  assert.equal(
    scrollHelperMod.tryScrollVirtualTarget(() => false, "missing", "missing-turn"),
    false,
    "目标不在 visibleItems 中必须返回 false",
  );

  // AST 约束：handleTrackPointerDown 不在按下瞬间 setPointerCapture，且点按统一走 onExecuteEntryJump；
  // 远端补载返回后不得再依赖固定 setTimeout(32) 盲等 React commit 或 tryFinishMount 重试，改由 pendingRemoteJump + ResizeObserver 收敛居中与高亮。
  const { program: partsAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/UserMessageNavRailParts.tsx"));
  let pointerDownNode = null;
  walkAst(partsAst, node => {
    if (node.type === "VariableDeclarator" && node.id?.name === "handleTrackPointerDown") {
      pointerDownNode = node.init;
    }
  });
  assert.ok(pointerDownNode, "UserMessageNavRailParts 必须定义 handleTrackPointerDown");
  assert.equal(
    findCalls(pointerDownNode, p => Boolean(p && p.endsWith(".setPointerCapture"))).length,
    0,
    "handleTrackPointerDown 严禁立即 setPointerCapture 吞掉子按钮原生 click",
  );
  assert.ok(findCalls(partsAst, "onExecuteEntryJump").length > 0, "轨道点按必须统一收敛至 executeEntryJump（覆盖已加载与未加载项）");
  assert.equal(
    findCalls(partsAst, "setTimeout").some(c => c.arguments?.[1]?.type === "Literal" && c.arguments[1].value === 32),
    false,
    "executeEntryJump 不得依赖固定 32ms 盲等 React commit",
  );

  const { program: scrollHelpersAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPaneScrollHelpers.ts"));
  assert.equal(
    hasAstNode(scrollHelpersAst, n => n.type === "Identifier" && n.name === "pendingRemoteJumpRef"),
    true,
    "远端补载当帧未 commit 时须登记待定位意图等待新 visibleItems 提交",
  );
  assert.equal(
    hasAstNode(scrollHelpersAst, n => n.type === "Identifier" && n.name === "tryFinishMount"),
    false,
    "不得再用仅重试 2 次的 setTimeout 盲等屏外节点挂载",
  );
  const autoScrollViaVirtual = hasAstNode(
    scrollHelpersAst,
    n =>
      n.type === "IfStatement" &&
      hasAstNode(
        n.test,
        t => t.type === "BinaryExpression" && t.operator === "===" && getMemberPath(t.left) === "behavior" && getStaticStringValue(t.right) === "auto",
      ) &&
      hasAstNode(n.test, t => t.type === "CallExpression" && getMemberPath(t.callee) === "tryScrollVirtualTarget"),
  );
  assert.equal(autoScrollViaVirtual, true, "即时定位已挂载目标须统一经 scrollToItem 锁定目标行锚点");

  const { program: vtAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"));
  for (const name of ["onVirtualScrollTargetMounted", "clearReadingAnchor", "cancelScroll"]) {
    assert.equal(
      hasAstNode(vtAst, n => (n.type === "Identifier" && n.name === name) || (n.type === "MemberExpression" && n.property?.name === name)),
      true,
      `VirtualizedTranscript 必须保留 ${name} 定位收敛机制`,
    );
  }
});

test("[Milestone-3] createTurnIndexRemoteController 按 revisionKey 失效 30s 缓存并在轮次回退缩减时立即清空陈旧远端刻度", async () => {
  const remoteMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/useUserMessageNavRemote.ts");
  const editMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/messages/message-edit.ts");

  let fetchCalls = 0;
  let serverTurns = [
    { turnId: "t-1", turnSeq: 1, messages: [{ id: "m-1", preview: "第一问" }] },
    { turnId: "t-2", turnSeq: 2, messages: [{ id: "m-2", preview: "旧分支第二问" }] },
  ];
  const stateSnapshots = [];
  const ctrl = remoteMod.createTurnIndexRemoteController({
    readTurnIndex: async () => {
      fetchCalls += 1;
      return { turns: serverTurns };
    },
    scheduleIdle: cb => {
      cb();
      return () => {};
    },
    onStateChange: st => {
      stateSnapshots.push(st);
    },
  });

  try {
    ctrl.sync({
      scope: "dev-1",
      threadId: "nav-edit-t1",
      enabled: true,
      revisionKey: "2:t-1:t-2:0",
      turnCount: 2,
    });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(fetchCalls, 1);
    assert.equal(ctrl.getState().remoteEntries?.length, 2);

    // 同一 revisionKey 重复 sync（例如 60fps 流式 delta 期间）命中 30s 缓存，0 额外请求
    ctrl.sync({
      scope: "dev-1",
      threadId: "nav-edit-t1",
      enabled: true,
      revisionKey: "2:t-1:t-2:0",
      turnCount: 2,
    });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(fetchCalls, 1, "流式输出期间 revisionKey 未变不得重复请求 turnIndex");

    // 编辑回退导致轮次数缩减（2 -> 1）且 revisionKey 变化：立即清空旧 remoteEntries 并失效 30s 缓存重新拉取
    stateSnapshots.length = 0;
    serverTurns = [{ turnId: "t-1", turnSeq: 1, messages: [{ id: "m-1", preview: "第一问" }] }];
    ctrl.sync({
      scope: "dev-1",
      threadId: "nav-edit-t1",
      enabled: true,
      revisionKey: "1:t-1:t-1:1",
      turnCount: 1,
    });
    assert.equal(
      stateSnapshots.some(st => st.remoteEntries === undefined),
      true,
      "轮次缩减瞬间须同步清空陈旧远端刻度防止闪现幽灵项",
    );
    await new Promise(r => setTimeout(r, 10));
    assert.equal(fetchCalls, 2, "revisionKey 变化必须立即失效 30s 缓存重拉最新 turnIndex");
    assert.deepEqual(
      ctrl.getState().remoteEntries?.map(e => e.turnId),
      ["t-1"],
    );

    // 已登记编辑淘汰的 turnId 必须在帧 0 被 isTurnIdEvictedByEdit 识别拦截
    editMod.resetMessageEditProtocolState();
    editMod.recordEvictedEditTurns("nav-edit-t1", [{ id: "t-dead-branch", items: [] }]);
    assert.equal(editMod.isTurnIdEvictedByEdit("nav-edit-t1", "t-dead-branch"), true);
    assert.equal(editMod.isTurnIdEvictedByEdit("nav-edit-t1", "t-1"), false);
  } finally {
    ctrl.dispose();
    editMod.resetMessageEditProtocolState();
  }
});

test("用户消息导航定位蓝光仅覆盖消息框本身尺寸（.user-bubble 内嵌描边与内发光），不超出到整行 <article> 或底部操作栏", async () => {
  const server = await getPaneScrollSsrServer();
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const coreModel = await server.ssrLoadModule("/src/workspace/conversation/conversationCoreModel.ts");
  const paneMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPane.tsx");

  const pane = coreModel.createConversationPaneIdentity({
    paneId: "main-pane",
    paneKind: "main",
    threadId: "t-highlight-box",
    backend: "codex",
  });

  // 1) 常规带正文用户消息：.user-msg-nav-flash 仅落在 [data-role="user-bubble"] 上，外层 <article> 不挂蓝框背景与外环
  const textHtml = renderToStaticMarkup(
    React.createElement(paneMod.MessageRow, {
      item: { id: "u-text-1", turnId: "turn-1", role: "user", text: "只覆盖消息框大小，而不超出" },
      isLastItem: false,
      pane,
      isRunning: false,
      pausedForApproval: false,
      isDesktopClient: true,
      isAndroidContainer: false,
      isHighlighted: true,
      isEditing: false,
      editingSubmitting: false,
      onToggleActivity: () => {},
    }),
  );
  const articleOpenTag = textHtml.match(/<article[^>]*>/)?.[0] ?? "";
  assert.match(articleOpenTag, /data-highlighted="true"/, "外层 <article> 保留 data-highlighted 语义标记");
  assert.doesNotMatch(articleOpenTag, /user-msg-nav-flash|ring-accent-solid|bg-accent-solid/, "外层 <article> 严禁挂载跨整行的蓝色发光或描边");
  const bubbleOpenTag = textHtml.match(/<div[^>]*data-role="user-bubble"[^>]*>/)?.[0] ?? "";
  assert.match(bubbleOpenTag, /\buser-bubble\b[\s\S]*\buser-msg-nav-flash\b/, "蓝色发光类 .user-msg-nav-flash 必须精确挂在 .user-bubble 消息框上");

  // 2) 纯图片/纯文件无文本气泡的用户消息：回退包裹紧凑 w-fit 附件框，仍不撑满整行 <article>
  const attachmentOnlyHtml = renderToStaticMarkup(
    React.createElement(paneMod.MessageRow, {
      item: {
        id: "u-att-1",
        turnId: "turn-2",
        role: "user",
        text: "",
        attachments: [{ id: "att-1", kind: "file", name: "spec.md" }],
      },
      isLastItem: false,
      pane,
      isRunning: false,
      pausedForApproval: false,
      isDesktopClient: true,
      isAndroidContainer: false,
      isHighlighted: true,
      isEditing: false,
      editingSubmitting: false,
      onToggleActivity: () => {},
    }),
  );
  const attArticleOpenTag = attachmentOnlyHtml.match(/<article[^>]*>/)?.[0] ?? "";
  assert.doesNotMatch(attArticleOpenTag, /user-msg-nav-flash/, "纯附件无气泡消息的外层 <article> 同样不得横跨整行发光");
  assert.match(
    attachmentOnlyHtml,
    /data-role="user-attachment-highlight-box"[^>]*class="[^"]*\buser-msg-nav-flash\b[^"]*\bw-fit\b/,
    "纯附件无气泡消息应由紧凑 w-fit 附件容器承接跳转发光",
  );

  // 3) CSS 关键帧守卫：经 harness-css-helper 解析编译产物，校验 user-msg-nav-flash-pulse 全程采用 inset 内嵌描边与内发光（0px 外扩）
  const { loadUiStylesheet } = await import("./harness-css-helper.mjs");
  const appSheet = loadUiStylesheet("app-workspace");
  const pulseKeyframes = appSheet.getKeyframes("user-msg-nav-flash-pulse");
  assert.ok(pulseKeyframes.length > 0, "编译后样式表须包含 user-msg-nav-flash-pulse 关键帧");
  const peakStep = pulseKeyframes.at(-1).steps.find(step => step.keys.includes("18%"));
  const peakShadow = peakStep?.declarations.find(decl => decl.prop === "box-shadow")?.value ?? "";
  assert.match(peakShadow, /\binset\b[\s\S]*1\.5px/, `18% 峰值发光须使用 inset 内嵌描边防止超出气泡边界，实得：${peakShadow}`);
});

test("移动端会话滑动编辑区像素级线性轨道、滚动事件驱动、工具栏独立间距变量、零 0px 塌缩与反向手势接管回归", async () => {
  const server = await getPaneScrollSsrServer();
  const mobileScrollMod = await server.ssrLoadModule("/src/workspace/conversation/useMobileComposerScroll.ts");
  const paneMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPane.tsx");
  const scrollAnchorMod = await server.ssrLoadModule("/src/engines/virtual/scrollAnchor.ts");
  const writerMod = await server.ssrLoadModule("/src/engines/virtual/transcriptScrollWriter.ts");
  const pmBridgeMod = await server.ssrLoadModule("/src/workspace/conversation/prosemirrorPromptBridge.ts");
  const pmBridgeHelpersMod = await server.ssrLoadModule("/src/workspace/conversation/prosemirrorPromptBridgeHelpers.ts");

  assert.equal(typeof writerMod.measureUserScrollDelta, "function", "滚动事件驱动收放依赖 transcriptScrollWriter.measureUserScrollDelta");

  const makeAnimatedDomMock = (naturalHeight = 80, childMap = null) => {
    const styleMap = new Map();
    const attrs = new Map();
    const listeners = new Map();
    let liveRectHeight = naturalHeight;
    return {
      get liveRectHeight() {
        return liveRectHeight;
      },
      set liveRectHeight(v) {
        liveRectHeight = v;
      },
      styleMap,
      attrs,
      offsetHeight: naturalHeight,
      style: {
        pointerEvents: "",
        setProperty(k, v) {
          styleMap.set(k, v);
        },
        removeProperty(k) {
          styleMap.delete(k);
        },
        getPropertyValue(k) {
          return styleMap.get(k) ?? "";
        },
      },
      querySelector(sel) {
        if (childMap && sel in childMap) return childMap[sel];
        return { offsetHeight: naturalHeight, scrollHeight: naturalHeight, style: { height: `${naturalHeight}px` } };
      },
      getBoundingClientRect() {
        return { height: liveRectHeight };
      },
      setAttribute(k, v) {
        attrs.set(k, v);
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      getAttribute(k) {
        return attrs.get(k) ?? null;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      emitTransitionEnd(propertyName = "grid-template-rows") {
        for (const fn of [...(listeners.get("transitionend") ?? [])]) {
          fn({ target: this, propertyName });
        }
      },
    };
  };

  const inputMock = makeAnimatedDomMock(80);
  const toolbarMock = makeAnimatedDomMock(32);
  const formMock = makeAnimatedDomMock(136, { ".composer-toolbar": toolbarMock });
  const scrollerMock = { scrollTop: 400, scrollHeight: 1200, clientHeight: 600 };

  const ctrl = paneMod.createComposerScrollController({
    enabled: true,
    isNarrowViewport: () => true,
    canCollapseNow: () => true,
    getInputHeight: () => mobileScrollMod.resolveComposerInputNaturalHeight(inputMock) || 80,
    getLiveReveal: () => mobileScrollMod.readLiveMobileComposerReveal(inputMock),
    onApplyRevealStyle: (reveal, opts) => mobileScrollMod.applyMobileComposerRevealStyle(inputMock, formMock, reveal, opts),
  });

  // 1) 滚动事件驱动：先验证程序改写（userInitiated=false）不触发收放，再验证用户上滑 -100px 走像素级线性轨道并将工具栏间距写到 .composer-toolbar
  writerMod.writeTranscriptScrollTop(scrollerMock, 320, { source: "virtualizer" });
  const progDelta = writerMod.measureUserScrollDelta(scrollerMock, {
    scrollTop: scrollerMock.scrollTop,
    scrollHeight: scrollerMock.scrollHeight,
    clientHeight: scrollerMock.clientHeight,
    lastScrollTop: 400,
  });
  assert.equal(progDelta, 0, "程序列表改写不得产生收放位移");

  const prevScrollTop = scrollerMock.scrollTop;
  scrollerMock.scrollTop = prevScrollTop - 100;
  const userDelta1 = writerMod.measureUserScrollDelta(scrollerMock, {
    scrollTop: scrollerMock.scrollTop,
    scrollHeight: scrollerMock.scrollHeight,
    clientHeight: scrollerMock.clientHeight,
    lastScrollTop: prevScrollTop,
  });
  assert.equal(userDelta1, -100);
  ctrl.scrollConversation(userDelta1, scrollerMock);
  assert.equal(ctrl.getReveal(), 0.375);
  assert.equal(inputMock.styleMap.get("--composer-rows"), "30px", "折叠期须写入真实像素轨道消除 Blink 0.5fr 二次方裁切畸变");
  assert.equal(inputMock.styleMap.get("--composer-reveal"), "0.375");
  assert.equal(toolbarMock.styleMap.get("--composer-toolbar-gap"), "2.25px", "--composer-toolbar-gap 必须写在 .composer-toolbar 上");
  assert.equal(formMock.styleMap.has("--composer-toolbar-gap"), false, "--composer-toolbar-gap 不得写在 form.composer 上");
  assert.equal(inputMock.style.pointerEvents, "", "收放期间严禁写内联 pointer-events");
  assert.equal(inputMock.getAttribute("data-composer-animating"), null, "手势跟手期间严禁启用 CSS transition");
  inputMock.liveRectHeight = 30;

  // 2) 半展开态（30px）松手触底触发 animated 补完展开：必须锁存 30px 起点过渡至 80px（严禁归零到 0px），工具栏间距写到 .composer-toolbar
  ctrl.expand({ recheckFollow: false, animated: true });
  assert.equal(inputMock.getAttribute("data-composer-animating"), "true", "自动补完展开须开启 data-composer-animating");
  assert.equal(inputMock.styleMap.get("--composer-rows"), "80px", "过渡目标须为同单位 80px 确保从 30px 线性插值到 80px");
  assert.equal(toolbarMock.styleMap.get("--composer-toolbar-gap"), "6px", "动画展开期间工具栏间距应写在 .composer-toolbar 上");
  assert.equal(formMock.styleMap.has("--composer-toolbar-gap"), false);

  // 3) 过渡中途（例如插值到 56px，对应 reveal=0.7）用户再次滚动 -16px（-0.1）：须从实时 0.7 无缝接管到 0.6（48px）并立即关闭动画
  inputMock.liveRectHeight = 56;
  const beforeInterruptTop = scrollerMock.scrollTop;
  scrollerMock.scrollTop = beforeInterruptTop - 16;
  const interruptDelta = writerMod.measureUserScrollDelta(scrollerMock, {
    scrollTop: scrollerMock.scrollTop,
    scrollHeight: scrollerMock.scrollHeight,
    clientHeight: scrollerMock.clientHeight,
    lastScrollTop: beforeInterruptTop,
  });
  assert.equal(interruptDelta, -16);
  ctrl.scrollConversation(interruptDelta, scrollerMock);
  assert.equal(inputMock.getAttribute("data-composer-animating"), null, "手指中途接管必须立即关闭 CSS transition");
  assert.ok(Math.abs(ctrl.getReveal() - 0.6) < 1e-6, `反向打断须从实时插值 0.7 无缝衔接至 0.6，实得：${ctrl.getReveal()}`);
  assert.equal(inputMock.styleMap.get("--composer-rows"), "48px");
  assert.equal(toolbarMock.styleMap.get("--composer-toolbar-gap"), "3.6px");
  assert.equal(formMock.styleMap.has("--composer-toolbar-gap"), false);

  // 4) 再次触发 animated 展开并在 transitionend 正常结算后移除全部 3 个变量交回样式默认值
  inputMock.liveRectHeight = 48;
  ctrl.expand({ recheckFollow: false, animated: true });
  assert.equal(inputMock.getAttribute("data-composer-animating"), "true");
  inputMock.emitTransitionEnd("grid-template-rows");
  assert.equal(inputMock.getAttribute("data-composer-animating"), null, "transitionend 后须移除动画标记");
  assert.equal(inputMock.styleMap.has("--composer-rows"), false, "动画结算后须移除 --composer-rows 交回 1fr 自适应多行输入");
  assert.equal(inputMock.styleMap.has("--composer-reveal"), false, "完全展开后须移除 --composer-reveal");
  assert.equal(toolbarMock.styleMap.has("--composer-toolbar-gap"), false, "完全展开后须移除 .composer-toolbar 上的 --composer-toolbar-gap");

  // 5) scrollAnchor.reengageAtBottomIfUnblocked：松手触底补完展开后原子恢复 autoFollow（零内联 pointer-events）
  let reengaged = 0;
  const anchor = scrollAnchorMod.createScrollAnchorController({
    initialAutoFollow: false,
    isBlockedFromReengage: () => ctrl.isCollapsed(),
    onReengage: () => {
      reengaged += 1;
    },
  });
  ctrl.scrollConversation(-160, { scrollTop: 580, scrollHeight: 1200, clientHeight: 600 });
  assert.equal(ctrl.getReveal(), 0);
  assert.equal(inputMock.style.pointerEvents, "", "完全收起时仍严禁写入内联 pointer-events");
  anchor.reengageAtBottomIfUnblocked({ scrollTop: 590, scrollHeight: 1200, clientHeight: 600, nowMs: 100 });
  assert.equal(anchor.getState().autoFollow, false, "输入区仍处于折叠 blocked 态时不得重附着");
  ctrl.expand({ recheckFollow: false, animated: true });
  inputMock.emitTransitionEnd("grid-template-rows");
  anchor.reengageAtBottomIfUnblocked({ scrollTop: 590, scrollHeight: 1200, clientHeight: 600, nowMs: 120 });
  assert.equal(anchor.getState().autoFollow, true, "底部松手补完展开解除 blocked 后须原子恢复贴底自动跟随");
  assert.equal(reengaged, 1);

  // 6) ProseMirror 同栈测高元数据标记：peekPromptInputMeta 不提前销毁记录，markPromptInputMetaHeightSynced 准确写入已同步文本
  const hostKey = {};
  pmBridgeHelpersMod.lastInputMetaByElement.set(hostKey, {
    inputType: "insertParagraph",
    isHistoryStep: false,
    syncSource: "user",
    caretAtEnd: true,
  });
  const peeked = pmBridgeMod.peekPromptInputMeta(hostKey);
  assert.equal(peeked?.inputType, "insertParagraph");
  pmBridgeMod.markPromptInputMetaHeightSynced(hostKey, "line1\nline2");
  const consumed = pmBridgeMod.consumePromptInputMeta(hostKey);
  assert.equal(consumed?.heightSyncedText, "line1\nline2", "须记录已在同步输入栈完成首帧测高的文本快照");
  assert.equal(pmBridgeMod.consumePromptInputMeta(hostKey), null, "consume 后须清理单次输入元数据");
});
