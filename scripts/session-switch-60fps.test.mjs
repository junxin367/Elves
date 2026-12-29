import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { findCalls, findJsxOpenings, getJsxAttr, getMemberPath, hasAstNode, parseTsxFile, unwrapTsExpr } from "./harness-ast.mjs";
import { loadUiStylesheet } from "./harness-css-helper.mjs";
import { REPO_ROOT } from "./workspace-ts-test-loader.mjs";

// Node 22 原生 strip-types 不支持直接加载 .tsx；复用与 session-active-sync.test.mjs 一致的 Vite SSR 按需转译。
const { createServer } = await import("vite");
const workspaceSsrServer = await createServer({
  root: path.join(REPO_ROOT, "apps/elves-workspace"),
  configFile: path.join(REPO_ROOT, "apps/elves-workspace/vite.config.ts"),
  logLevel: "silent",
  server: { middlewareMode: true, hmr: false, watch: null },
  appType: "custom",
});
test.after(async () => {
  await workspaceSsrServer.close();
});
const coordinatorMod = await workspaceSsrServer.ssrLoadModule("/src/workspace/sessionSwitchCoordinator.ts");
const projectionCacheMod = await workspaceSsrServer.ssrLoadModule("/src/workspace/transcriptProjectionCache.ts");
const viewProjectorsMod = await workspaceSsrServer.ssrLoadModule("/src/workspace/workspaceViewProjectors.ts");
const composerModelMod = await workspaceSsrServer.ssrLoadModule("/src/workspace/conversation/composerModel.ts");
const scrollHelpersMod = await workspaceSsrServer.ssrLoadModule("/src/workspace/conversation/ConversationPaneScrollHelpers.ts");
const keepAlivePoolMod = await workspaceSsrServer.ssrLoadModule("/src/workspace/conversation/MainTranscriptKeepAlivePool.tsx");
const panePartsMod = await workspaceSsrServer.ssrLoadModule("/src/workspace/conversation/ConversationPaneParts.tsx");
const rootAppMod = await workspaceSsrServer.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");

test("Main-First Reveal Gate: 热会话与新建页 0ms 放行，冷会话挂起并在主会话就绪或 200ms 超时后自动解锁", () => {
  const scheduled = [];
  const cleared = new Set();
  const gate = coordinatorMod.createMainSessionRevealGate({
    timeoutMs: 200,
    setTimer: (fn, ms) => {
      const entry = { id: scheduled.length + 1, fn, ms };
      scheduled.push(entry);
      return entry.id;
    },
    clearTimer: id => {
      cleared.add(id);
    },
  });

  // 1. 热切已有轮次会话：0ms 立即放行，不启动定时器
  gate.beginSwitch("thread-warm", { alreadyWarm: true });
  assert.equal(gate.isDeferringSecondaryFor("thread-warm"), false);
  assert.equal(gate.isDeferringSecondaryFor(undefined), false);
  assert.equal(scheduled.length, 0);

  // 2. 冷切无内存轮次会话：立即挂起从属次级请求，主会话就绪后精确解锁
  gate.beginSwitch("thread-cold-a", { alreadyWarm: false });
  assert.equal(gate.isDeferringSecondaryFor("thread-cold-a"), true);
  assert.equal(gate.isDeferringSecondaryFor("thread-other"), false);
  assert.equal(gate.isDeferringSecondaryFor(undefined), true);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 200);

  // 过期会话结算不得误解锁当前冷会话
  gate.markMainThreadSettled("thread-stale");
  assert.equal(gate.isDeferringSecondaryFor("thread-cold-a"), true);

  // 当前主会话结算立即解锁并清理定时器
  gate.markMainThreadSettled("thread-cold-a");
  assert.equal(gate.isDeferringSecondaryFor("thread-cold-a"), false);
  assert.equal(cleared.has(scheduled[0].id), true);

  // 3. 200ms 防死锁超时兜底：慢网或报错未结算时自动放行侧边会话
  gate.beginSwitch("thread-cold-b", { alreadyWarm: false });
  assert.equal(gate.isDeferringSecondaryFor("thread-cold-b"), true);
  assert.equal(scheduled.length, 2);
  scheduled[1].fn();
  assert.equal(gate.isDeferringSecondaryFor("thread-cold-b"), false);
});

test("peekDraftSync 与 runGuardedSessionSwitch: 内存写穿透同步命中时同 Tick 直达 selectAndLoadThread（零微任务停顿）", async () => {
  const storage = new Map();
  storage.set(
    "elves.draft.v1:draft:scope-1:thread-b",
    JSON.stringify({
      key: "thread-b",
      scope: "scope-1",
      text: "磁盘已有草稿 B",
      skills: [],
      fileMentions: [],
      inlineQuotes: [],
      quotes: [],
      attachments: [],
      goalMode: false,
      scheduledAtMs: null,
      updatedAtMs: 1,
    }),
  );
  const adapter = composerModelMod.createDraftPersistenceAdapter(
    {
      get: async key => storage.get(key) ?? null,
      peekSync: key => ({ hit: true, value: storage.get(key) ?? null }),
      set: async (key, raw) => {
        storage.set(key, raw);
      },
      remove: async key => {
        storage.delete(key);
      },
    },
    "elves.draft.v1",
  );

  // 尚未经过异步 loadDraft 时即可通过 peekSync 0ms 同步读取
  const coldSync = adapter.peekDraftSync("scope-1", "thread-b");
  assert.equal(coldSync.hit, true);
  assert.equal(coldSync.record?.text, "磁盘已有草稿 B");

  // 内存写穿透缓存命中（lastPersistedByStorageKey）
  await adapter.saveDraft("scope-1", "thread-a", {
    text: "已写入内存穿透缓存的最新输入 A",
    attachments: [],
    quotes: [],
    inlineQuotes: [],
    skills: [],
    fileMentions: [],
    goalMode: false,
    scheduledAtMs: null,
  });
  const warmSync = adapter.peekDraftSync("scope-1", "thread-a");
  assert.equal(warmSync.hit, true);
  assert.equal(warmSync.record?.text, "已写入内存穿透缓存的最新输入 A");

  // 验证 runGuardedSessionSwitch 在同步草稿命中（loadDraft: null + 同步 afterDraftFocus）下同 Tick 调用 selectAndLoadThread
  const order = [];
  let microtaskFiredBeforeSelect = false;
  queueMicrotask(() => {
    order.push("microtask");
  });

  const promise = rootAppMod.runGuardedSessionSwitch({
    getEpoch: () => 7,
    switchEpoch: 7,
    loadDraft: null,
    afterDraftFocus: () => {
      order.push("afterDraftFocusSync");
    },
    selectAndLoadThread: async () => {
      microtaskFiredBeforeSelect = order.includes("microtask");
      order.push("selectAndLoadThreadSyncEntry");
    },
  });

  assert.equal(order[0], "afterDraftFocusSync");
  assert.equal(order[1], "selectAndLoadThreadSyncEntry", "selectAndLoadThread 必须在点击当帧同步入口立即启动，不跨微任务拆成两次根渲染");
  assert.equal(microtaskFiredBeforeSelect, false);
  await promise;
});

test("createTranscriptProjectionCache: A->B->A 切回 O(1) 引用复用、流式增量前缀复用、门控失效与 authEpoch 隔离", () => {
  const cache = projectionCacheMod.createTranscriptProjectionCache(3);
  const turnA1 = {
    id: "turn-a1",
    status: "completed",
    items: [
      { id: "msg-a1-u", type: "userMessage", content: [{ type: "text", text: "你好 A1" }] },
      { id: "msg-a1-a", type: "agentMessage", text: "回复 A1" },
    ],
  };
  const turnA2Streaming = {
    id: "turn-a2",
    status: "inProgress",
    items: [
      { id: "msg-a2-u", type: "userMessage", content: [{ type: "text", text: "继续 A2" }] },
      { id: "msg-a2-a", type: "agentMessage", text: "流式首段..." },
    ],
  };
  const turnsAInitial = [turnA1, turnA2Streaming];
  const turnsB = [
    {
      id: "turn-b1",
      status: "completed",
      items: [{ id: "msg-b1-u", type: "userMessage", content: [{ type: "text", text: "会话 B" }] }],
    },
  ];

  const baseOptsA = {
    backend: "codex",
    threadId: "thread-a",
    cwd: "E:/repo",
    threadRunning: true,
    models: [],
  };
  const projectedA1 = cache.project({
    authEpoch: 1,
    threadId: "thread-a",
    creating: false,
    turns: turnsAInitial,
    projectOptions: baseOptsA,
    inlineError: null,
  });
  const projectedB = cache.project({
    authEpoch: 1,
    threadId: "thread-b",
    creating: false,
    turns: turnsB,
    projectOptions: { ...baseOptsA, threadId: "thread-b", threadRunning: false },
    inlineError: null,
  });
  assert.notEqual(projectedA1, projectedB);

  // 切回 thread-a 且输入引用未变：必须返回严格 Object.is 同一数组引用，避免触发虚拟列表整表 diff
  const projectedAHit = cache.project({
    authEpoch: 1,
    threadId: "thread-a",
    creating: false,
    turns: turnsAInitial,
    projectOptions: { ...baseOptsA },
    inlineError: null,
  });
  assert.equal(Object.is(projectedA1, projectedAHit), true, "A -> B -> A 热切回必须 O(1) 复用完全相同的投影数组引用");

  // 流式尾轮推进（turnA1 引用不变，仅末尾 turnA2Streaming 更新）：输出与全量投影语义一致且首轮定稿条目引用复用
  const turnA2Updated = {
    ...turnA2Streaming,
    items: [turnA2Streaming.items[0], { id: "msg-a2-a", type: "agentMessage", text: "流式首段...追加第二段" }],
  };
  const turnsAStreamed = [turnA1, turnA2Updated];
  const projectedAStreamed = cache.project({
    authEpoch: 1,
    threadId: "thread-a",
    creating: false,
    turns: turnsAStreamed,
    projectOptions: baseOptsA,
    inlineError: null,
  });
  const fullExpected = viewProjectorsMod.projectTurnsToTranscript(turnsAStreamed, baseOptsA);
  assert.equal(projectedAStreamed.length, fullExpected.length);
  assert.equal(projectedAStreamed[projectedAStreamed.length - 1].text, fullExpected[fullExpected.length - 1].text);
  assert.equal(Object.is(projectedAStreamed[0], projectedA1[0]), true, "已定稿前缀轮次的投影条目引用应在流式吐字期间直接复用");

  // inlineError 变化必须产出追加错误项的新数组
  const projectedWithErr = cache.project({
    authEpoch: 1,
    threadId: "thread-a",
    creating: false,
    turns: turnsAStreamed,
    projectOptions: { ...baseOptsA, threadRunning: false },
    inlineError: { message: "连接中断" },
  });
  assert.equal(projectedWithErr[projectedWithErr.length - 1].id, "inline-error");

  // authEpoch 切换时立即清空旧账号缓存
  cache.project({
    authEpoch: 2,
    threadId: "thread-c",
    creating: false,
    turns: turnsB,
    projectOptions: { ...baseOptsA, threadId: "thread-c", threadRunning: false },
    inlineError: null,
  });
  assert.equal(cache.size(), 1);
});

test("createTranscriptProjectionCache: 已被原生接替的发送记录不令增量尾轮缓存失效，未接替与跨轮碰撞仍回退全量投影", () => {
  const origDateNow = Date.now;
  Date.now = () => 1700000010000;
  try {
    const cache = projectionCacheMod.createTranscriptProjectionCache(4);
    const turn1 = {
      id: "turn-1",
      turnSeq: 1,
      status: "completed",
      items: [
        { id: "u1", type: "userMessage", clientId: "cid-1", content: [{ type: "text", text: "第一轮提问" }] },
        { id: "a1", type: "agentMessage", text: "第一轮回答" },
      ],
    };
    const turn2Base = {
      id: "turn-2",
      turnSeq: 2,
      status: "inProgress",
      items: [
        { id: "u2", type: "userMessage", clientId: "cid-2", content: [{ type: "text", text: "第二轮提问" }] },
        { id: "a2", type: "agentMessage", text: "流式第1段" },
      ],
    };
    const confirmedBoth = [
      {
        clientMessageId: "cid-1",
        threadId: "thread-sent",
        turnId: "turn-1",
        messageId: "u1",
        text: "第一轮提问",
        sentAtMs: 1700000001000,
      },
      {
        clientMessageId: "cid-2",
        threadId: "thread-sent",
        turnId: "turn-2",
        messageId: "u2",
        text: "第二轮提问",
        sentAtMs: 1700000002000,
        item: {
          id: "remote-confirmed-input:cid-2",
          type: "userMessage",
          clientId: "cid-2",
          sentAtMs: 1700000002000,
          remoteImages: [{ source: "img-1", url: "/api/images/demo", name: "demo.png" }],
          fileAttachments: [{ kind: "file", name: "a.ts", path: "src/a.ts" }],
          quotedReferences: [{ kind: "message", role: "assistant", text: "前文引用", sourceMessageId: "a1" }],
          quotePromptText: "第二轮提问",
        },
      },
    ];
    const opts = {
      backend: "codex",
      threadId: "thread-sent",
      cwd: "E:/repo",
      threadRunning: true,
      models: [],
      confirmedMessages: confirmedBoth,
    };

    // 1) 前序轮与末轮均有已被原生非 pending userMessage 接替的发送记录：末轮流式推进应命中增量复用，且与全量投影深度一致
    const first = cache.project({ authEpoch: 1, threadId: "thread-sent", creating: false, turns: [turn1, turn2Base], projectOptions: opts, inlineError: null });
    const turn2Next = {
      ...turn2Base,
      items: [turn2Base.items[0], { id: "a2", type: "agentMessage", text: "流式第1段+第2段" }],
    };
    const streamed = cache.project({
      authEpoch: 1,
      threadId: "thread-sent",
      creating: false,
      turns: [turn1, turn2Next],
      projectOptions: opts,
      inlineError: null,
    });
    const expectedStreamed = viewProjectorsMod.projectTurnsToTranscript([turn1, turn2Next], opts);
    assert.deepEqual(streamed, expectedStreamed, "增量尾轮投影必须与全量投影逐字段一致（含 sentAtMs 等合并元数据）");
    assert.equal(Object.is(streamed[0], first[0]), true, "已接替发送记录存在时，前序定稿轮次条目引用必须继续复用");
    assert.equal(Object.is(streamed[1], first[1]), true, "前序轮次助手条目引用必须继续复用");

    // 2) 含已接替且滑出分页窗口的记录（settled / knownTurnIds / hasOlder+nativeTurnTerminal）：不补插孤立提问且保持增量复用
    const confirmedWithRolledOut = [
      ...confirmedBoth,
      {
        clientMessageId: "cid-old-settled",
        threadId: "thread-sent",
        turnId: "turn-0",
        messageId: "u0",
        text: "已滑出窗口的旧提问",
        nativeMatched: true,
        settled: true,
        nativeTurnTerminal: true,
        nativeTurnSeq: 0,
      },
    ];
    const optsRolledOut = { ...opts, confirmedMessages: confirmedWithRolledOut, hasOlder: true };
    const rolledFirst = cache.project({
      authEpoch: 1,
      threadId: "thread-sent",
      creating: false,
      turns: [turn1, turn2Next],
      projectOptions: optsRolledOut,
      inlineError: null,
    });
    const turn2Third = {
      ...turn2Next,
      items: [turn2Next.items[0], { id: "a2", type: "agentMessage", text: "流式第1段+第2段+第3段" }],
    };
    const rolledStreamed = cache.project({
      authEpoch: 1,
      threadId: "thread-sent",
      creating: false,
      turns: [turn1, turn2Third],
      projectOptions: optsRolledOut,
      inlineError: null,
    });
    assert.deepEqual(rolledStreamed, viewProjectorsMod.projectTurnsToTranscript([turn1, turn2Third], optsRolledOut));
    assert.equal(Object.is(rolledStreamed[0], rolledFirst[0]), true, "已接替且滑出窗口的旧发送记录不得令增量缓存失效");

    // 3) 未被原生接替的发送记录（虚拟气泡 -> 原生接替首帧 -> 次帧流式）：不丢不重，原生接替次帧起恢复增量复用
    const unpromotedConfirmed = [
      ...confirmedBoth,
      {
        clientMessageId: "cid-steer",
        threadId: "thread-sent",
        turnId: null,
        text: "等待落盘的引导",
        sentAtMs: 1700000003000,
      },
    ];
    const optsUnpromoted = { ...opts, confirmedMessages: unpromotedConfirmed };
    const turn2BeforeSteer = { ...turn2Third };
    const unpromotedProj = cache.project({
      authEpoch: 1,
      threadId: "thread-sent",
      creating: false,
      turns: [turn1, turn2BeforeSteer],
      projectOptions: optsUnpromoted,
      inlineError: null,
    });
    assert.deepEqual(unpromotedProj, viewProjectorsMod.projectTurnsToTranscript([turn1, turn2BeforeSteer], optsUnpromoted));
    // 原生引导刚落入末轮（首帧）：必须走全量消除前帧虚拟轮次，绝不出现重复用户气泡
    const turn2SteerArrived = {
      ...turn2BeforeSteer,
      items: [
        ...turn2BeforeSteer.items,
        { id: "u-steer", type: "userMessage", clientId: "cid-steer", content: [{ type: "text", text: "等待落盘的引导" }] },
        { id: "a3", type: "agentMessage", text: "收到引导" },
      ],
    };
    const arrivedProj = cache.project({
      authEpoch: 1,
      threadId: "thread-sent",
      creating: false,
      turns: [turn1, turn2SteerArrived],
      projectOptions: optsUnpromoted,
      inlineError: null,
    });
    const expectedArrived = viewProjectorsMod.projectTurnsToTranscript([turn1, turn2SteerArrived], optsUnpromoted);
    assert.deepEqual(arrivedProj, expectedArrived, "原生接替首帧必须消除旧虚拟轮次且不残留重复气泡");
    // 原生接替次帧：立即恢复增量复用
    const turn2SteerStreamed = {
      ...turn2SteerArrived,
      items: [...turn2SteerArrived.items.slice(0, -1), { id: "a3", type: "agentMessage", text: "收到引导，继续输出" }],
    };
    const afterArrivedStreamed = cache.project({
      authEpoch: 1,
      threadId: "thread-sent",
      creating: false,
      turns: [turn1, turn2SteerStreamed],
      projectOptions: optsUnpromoted,
      inlineError: null,
    });
    assert.deepEqual(afterArrivedStreamed, viewProjectorsMod.projectTurnsToTranscript([turn1, turn2SteerStreamed], optsUnpromoted));
    assert.equal(Object.is(afterArrivedStreamed[0], arrivedProj[0]), true, "原生接替后的下一帧流式更新应立即恢复增量复用");

    // 4) 前序已接替记录的 identity 意外在末轮重复出现：回退全量投影去重，不出现重复气泡
    const turn2DupPrefixId = {
      ...turn2SteerStreamed,
      items: [...turn2SteerStreamed.items, { id: "u1-dup", type: "userMessage", clientId: "cid-1", content: [{ type: "text", text: "第一轮提问" }] }],
    };
    const dupProj = cache.project({
      authEpoch: 1,
      threadId: "thread-sent",
      creating: false,
      turns: [turn1, turn2DupPrefixId],
      projectOptions: optsUnpromoted,
      inlineError: null,
    });
    assert.deepEqual(dupProj, viewProjectorsMod.projectTurnsToTranscript([turn1, turn2DupPrefixId], optsUnpromoted));
  } finally {
    Date.now = origDateNow;
  }
});

test("MainTranscriptKeepAlivePool: K=4 LRU 几何保活、bindingEpoch 跨代稳定复用、新建页后台保留与第 5 会话淘汰", () => {
  let state = keepAlivePoolMod.createInitialMainKeepAlivePoolState();

  // 依次访问 T1, T2, T3, T4（均为池外首次冷挂载 newlyMountedSlotKey != null）
  for (const tid of ["t1", "t2", "t3", "t4"]) {
    state = keepAlivePoolMod.reconcileMainKeepAlivePool(state, {
      ownerScope: "scope-main",
      paneKind: "main",
      paneId: "main",
      threadId: tid,
      creating: false,
      deleting: false,
    });
    assert.equal(state.activeSlotKey, `main:${tid}`);
    assert.equal(state.newlyMountedSlotKey, `main:${tid}`);
  }
  assert.equal(state.slots.length, 4);
  const initialDomOrder = state.slots.map(s => s.slotKey);
  assert.deepEqual(initialDomOrder, ["main:t1", "main:t2", "main:t3", "main:t4"]);

  // 切回 t1（模拟 bindingEpoch 递增但 threadId 不变）：命中池内热槽（newlyMountedSlotKey === null），且 DOM 数组顺序不重排
  state = keepAlivePoolMod.reconcileMainKeepAlivePool(state, {
    ownerScope: "scope-main",
    paneKind: "main",
    paneId: "main",
    threadId: "t1",
    creating: false,
    deleting: false,
  });
  assert.equal(state.activeSlotKey, "main:t1");
  assert.equal(state.newlyMountedSlotKey, null, "命中 K=4 保活池时不得重新触发首帧 overscan 限流");
  assert.deepEqual(
    state.slots.map(s => s.slotKey),
    initialDomOrder,
    "保活池命中不得重排兄弟节点顺序，防止触发 Chromium DOM insertBefore 重排",
  );

  // 点击「+ 新建会话」：现有 4 个真实会话槽位全部冻结保留在后台，切回任意一个仍为 0ms 热命中
  state = keepAlivePoolMod.reconcileMainKeepAlivePool(state, {
    ownerScope: "scope-main",
    paneKind: "main",
    paneId: "main",
    threadId: null,
    creating: true,
    deleting: false,
  });
  assert.equal(state.activeSlotKey, null);
  assert.equal(state.slots.length, 4);

  // 访问第 5 个新会话 t5：t1 刚被访问过，因此最久未访问的 t2 被精准淘汰
  state = keepAlivePoolMod.reconcileMainKeepAlivePool(state, {
    ownerScope: "scope-main",
    paneKind: "main",
    paneId: "main",
    threadId: "t5",
    creating: false,
    deleting: false,
  });
  assert.equal(state.slots.length, 4);
  assert.deepEqual(state.evictedSlotKeys, ["main:t2"]);
  assert.deepEqual(
    state.slots.map(s => s.slotKey),
    ["main:t1", "main:t3", "main:t4", "main:t5"],
  );

  // 删除会话 t3：立即从保活池摘除，且同参数重复调用必须幂等返回原引用（防止渲染期 setPool 触发 React #301 无限重渲染）
  const deleteInput = {
    ownerScope: "scope-main",
    paneKind: "main",
    paneId: "main",
    threadId: "t3",
    creating: false,
    deleting: true,
  };
  state = keepAlivePoolMod.reconcileMainKeepAlivePool(state, deleteInput);
  assert.deepEqual(
    state.slots.map(s => s.slotKey),
    ["main:t1", "main:t4", "main:t5"],
  );
  assert.equal(keepAlivePoolMod.reconcileMainKeepAlivePool(state, deleteInput), state, "deleting=true 重复 reconcile 必须幂等返回原 state 引用");

  // 切换授权作用域：清空旧账号全部保活槽位
  state = keepAlivePoolMod.reconcileMainKeepAlivePool(state, {
    ownerScope: "scope-other-account",
    paneKind: "main",
    paneId: "main",
    threadId: "t9",
    creating: false,
    deleting: false,
  });
  assert.deepEqual(
    state.slots.map(s => s.slotKey),
    ["main:t9"],
  );
});

test("DOM 契约隔离: findTranscriptMessageNode 在多槽并存 agy-local-msg-1 时严格命中当前激活槽，且 Mermaid/VirtualizedTranscript 具备同步保活守卫", () => {
  const prevHtmlElementDesc = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement");
  class FakeHTMLElement {
    constructor(props = {}) {
      Object.assign(this, props);
    }
  }
  if (typeof globalThis.HTMLElement !== "function") {
    Object.defineProperty(globalThis, "HTMLElement", {
      value: FakeHTMLElement,
      configurable: true,
      writable: true,
    });
  }
  try {
    const BaseEl = globalThis.HTMLElement;
    const makeEl = props => Object.assign(Object.create(BaseEl.prototype), props);
    const inactiveNode = makeEl({
      id: "inactive-msg",
      dataset: { slot: "inactive" },
      getAttribute: () => "agy-local-msg-1",
      closest: () => null,
    });
    const navRailNode = makeEl({
      id: "nav-rail-tick",
      dataset: { slot: "nav-rail" },
      getAttribute: () => "agy-local-msg-1",
      closest: selector => (selector === '[data-role="user-message-nav-rail"]' ? { role: "nav-rail" } : null),
    });
    const activeNode = makeEl({
      id: "active-msg",
      dataset: { slot: "active" },
      getAttribute: () => "agy-local-msg-1",
      closest: () => null,
    });
    const activeLog = {
      querySelectorAll: selector => {
        if (selector.includes("agy-local-msg-1")) return [navRailNode, activeNode];
        if (selector.includes("turn-active-1")) return [navRailNode, activeNode];
        return [];
      },
    };
    const fakeHost = {
      querySelector: selector => {
        if (selector === '[data-keepalive-active="true"] [role="log"]' || selector === '[role="log"]') {
          return activeLog;
        }
        return null;
      },
      querySelectorAll: () => [inactiveNode, navRailNode, activeNode],
    };

    assert.equal(
      scrollHelpersMod.findTranscriptMessageNode(fakeHost, "agy-local-msg-1"),
      activeNode,
      "多槽并存同名消息 ID 且同宿主含 nav-rail 刻度按钮时，必须严格命中当前激活槽内的真实消息节点",
    );
    assert.equal(
      scrollHelpersMod.findTranscriptMessageNode(fakeHost, "missing-id", "turn-active-1"),
      activeNode,
      "messageId 未命中时须按 turnId 回落命中当前激活槽内的真实消息节点（跳过刻度按钮）",
    );
    assert.equal(
      scrollHelpersMod.findTranscriptMessageNode(
        {
          querySelector: () => ({ querySelectorAll: () => [navRailNode] }),
        },
        "agy-local-msg-1",
      ),
      null,
      "仅命中 UserMessageNavRail 刻度按钮时必须返回 null，不得吞掉缺失提示",
    );
  } finally {
    if (prevHtmlElementDesc) {
      Object.defineProperty(globalThis, "HTMLElement", prevHtmlElementDesc);
    } else {
      delete globalThis.HTMLElement;
    }
  }

  // AST 核验保活槽契约与 Mermaid 尺寸快照缓存，避免排版或换行重构误报
  const vtAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"));
  const hasRoleToggle = findJsxOpenings(vtAst.program).some(opening => {
    const roleAttr = getJsxAttr(opening, "role");
    const expr = roleAttr?.value?.type === "JSXExpressionContainer" ? unwrapTsExpr(roleAttr.value.expression) : null;
    return (
      expr?.type === "ConditionalExpression" &&
      getMemberPath(expr.test) === "active" &&
      unwrapTsExpr(expr.consequent)?.type === "Literal" &&
      unwrapTsExpr(expr.consequent)?.value === "log" &&
      unwrapTsExpr(expr.alternate)?.type === "Literal" &&
      unwrapTsExpr(expr.alternate)?.value === "presentation"
    );
  });
  assert.equal(hasRoleToggle, true, "后台保活槽必须降级为 presentation 保证全局唯一 role=log");
  assert.ok(findCalls(vtAst.program, "useProgressiveOverscan").length >= 1, "虚拟列表必须接入池外首帧渐进 overscan 限流器");
  assert.ok(findCalls(vtAst.program, "useKeepAliveSlotActivationEffects").length >= 1, "虚拟列表必须接入保活槽激活/失活同步移交器");

  const isNegatedActiveRef = node => {
    const expr = unwrapTsExpr(node);
    if (!expr) return false;
    if (expr.type === "UnaryExpression" && expr.operator === "!" && getMemberPath(expr.argument) === "activeRef.current") return true;
    return expr.type === "LogicalExpression" && expr.operator === "||" && isNegatedActiveRef(expr.left);
  };
  const hasEarlyReturnGuard = (root, checkStmt) =>
    hasAstNode(root, node => {
      if (node.type !== "BlockStatement" || !Array.isArray(node.body)) return false;
      const guardIdx = node.body.findIndex(
        stmt => stmt.type === "IfStatement" && isNegatedActiveRef(stmt.test) && hasAstNode(stmt.consequent, inner => inner.type === "ReturnStatement"),
      );
      if (guardIdx < 0) return false;
      return node.body.slice(guardIdx + 1).some(stmt => checkStmt(stmt));
    });
  assert.equal(
    hasEarlyReturnGuard(vtAst.program, stmt => findCalls(stmt, "triggerTopLoadOlderIfEligible").length > 0),
    true,
    "后台保活槽必须拦截滚动触顶自动加载更早历史请求",
  );
  assert.equal(
    hasEarlyReturnGuard(vtAst.program, stmt => hasAstNode(stmt, inner => inner.type === "Identifier" && inner.name === "onAtTopLoadOlder")),
    true,
    "后台保活槽必须拦截手动点击加载更早历史请求",
  );

  const poolAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/MainTranscriptKeepAlivePool.tsx"));
  const stripsLoadOlderWhenInactive = findJsxOpenings(poolAst.program).some(opening => {
    const attr = getJsxAttr(opening, "onAtTopLoadOlder");
    const expr = attr?.value?.type === "JSXExpressionContainer" ? unwrapTsExpr(attr.value.expression) : null;
    return expr?.type === "LogicalExpression" && expr.operator === "&&" && getMemberPath(expr.left) === "isActive";
  });
  assert.equal(
    stripsLoadOlderWhenInactive,
    false,
    "后台保活槽不得剥离 onAtTopLoadOlder，避免卸载顶部 46px history-load-older 按钮造成前后台切换高度跳变与重排",
  );

  const mdAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/markdown/markdownRenderer.ts"));
  const hasSettledDiagrams = hasAstNode(
    mdAst.program,
    node => node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.id.name === "settledDiagrams",
  );
  assert.equal(hasSettledDiagrams, true, "Mermaid 渲染器必须维护已解码尺寸快照缓存，消除池外重挂载二次异步排版抖动");
});

test("resolveCompactionRowSpacing: 方案二全场景压缩行留白统一且不影响非压缩轮次与内容", () => {
  const resolve = keepAlivePoolMod.resolveCompactionRowSpacing;
  assert.equal(typeof resolve, "function", "MainTranscriptKeepAlivePool 必须导出 resolveCompactionRowSpacing");

  // 1) Antigravity 独立压缩轮（上接助手回复，位于会话末尾）：跳过双倍 pb-6，上侧走 action-bar 抵消底栏留白，下侧 none 交由滚动区 pb 承接
  const asst = { id: "a1", role: "assistant", turnId: "t1", text: "回复完成" };
  const compact = { id: "c1", role: "compaction", turnId: "agy-compact-turn-1", text: "" };
  assert.deepEqual(resolve({ prevItem: undefined, item: asst, nextItem: compact }), {
    isTurnBoundary: false,
    compactionAdjacentEdge: "below",
    compactionPadTop: null,
    compactionPadBottom: null,
  });
  assert.deepEqual(resolve({ prevItem: asst, item: compact, nextItem: undefined }), {
    isTurnBoundary: false,
    compactionAdjacentEdge: null,
    compactionPadTop: "action-bar",
    compactionPadBottom: "none",
  });

  // 2) 同轮压缩后接新用户消息：与独立压缩轮上侧一致，下侧 regular 且用户行仅归零顶边
  const userNext = { id: "u2", role: "user", turnId: "t2", text: "继续" };
  assert.deepEqual(resolve({ prevItem: asst, item: compact, nextItem: userNext }), {
    isTurnBoundary: false,
    compactionAdjacentEdge: null,
    compactionPadTop: "action-bar",
    compactionPadBottom: "regular",
  });
  assert.deepEqual(resolve({ prevItem: compact, item: userNext, nextItem: undefined }), {
    isTurnBoundary: true,
    compactionAdjacentEdge: "above",
    compactionPadTop: null,
    compactionPadBottom: null,
  });

  // 3) 报错提示 TurnErrorNotice（上下放宽至 error 档）vs ReconnectingStatusNotice（regular 档）vs 已停止 turnEndNote（regular 档）
  const turnError = { id: "e1", role: "error", turnId: "t1", errorMessage: "HTTP 500 上游错误", text: "HTTP 500 上游错误" };
  const reconnect = { id: "r1", role: "error", turnId: "t1", text: "Reconnecting 1/5" };
  const turnEnd = { id: "s-end", role: "system", turnId: "t1", text: "已停止", turnEndNote: { text: "已停止" } };
  assert.equal(resolve({ prevItem: turnError, item: compact, nextItem: turnError }).compactionPadTop, "error");
  assert.equal(resolve({ prevItem: turnError, item: compact, nextItem: turnError }).compactionPadBottom, "error");
  assert.equal(resolve({ prevItem: reconnect, item: compact, nextItem: userNext }).compactionPadTop, "regular");
  assert.equal(resolve({ prevItem: turnEnd, item: compact, nextItem: userNext }).compactionPadTop, "regular");

  // 4) ActivityGroup 收起与展开均统一走 regular(16px)，展开态末项由 CSS 归零；行内编辑态、内联 editedFiles 及无底栏消息走 regular
  const actWithSummary = { id: "g1", role: "activity", turnId: "t1", text: "", activityShowSummary: true };
  const actCont = { id: "g2", role: "activity", turnId: "t1", text: "", activityShowSummary: false };
  const qReply = { id: "u-q", role: "user", turnId: "t1", text: "回答", questionReplySource: "claude" };
  const commentary = { id: "a-c", role: "assistant", turnId: "t1", text: "过程说明", isCommentary: true };
  const userWithEdited = { id: "a-ed", role: "assistant", turnId: "t1", text: "完成", editedFiles: [{ path: "a.ts", displayPath: "a.ts", kind: "update" }] };
  assert.equal(resolve({ prevItem: actWithSummary, item: compact, nextItem: userNext }).compactionPadTop, "regular");
  assert.equal(resolve({ prevItem: actCont, item: compact, nextItem: userNext }).compactionPadTop, "regular");
  assert.equal(resolve({ prevItem: qReply, item: compact, nextItem: userNext }).compactionPadTop, "regular");
  assert.equal(resolve({ prevItem: commentary, item: compact, nextItem: userNext }).compactionPadTop, "regular");
  assert.equal(resolve({ prevItem: userWithEdited, item: compact, nextItem: userNext }).compactionPadTop, "regular");
  assert.equal(resolve({ prevItem: userNext, item: compact, nextItem: undefined, prevIsEditing: true }).compactionPadTop, "regular");

  // 5) 连续事件行（modelChanged / 另一条 compaction）与无顶部按钮的首项：归零为 none；有顶部加载按钮时补 load-button(8px)
  const modelChanged = { id: "m1", role: "system", turnId: "t1", text: "模型切换" };
  const compact2 = { id: "c2", role: "compaction", turnId: "t1", text: "" };
  assert.deepEqual(resolve({ prevItem: modelChanged, item: compact, nextItem: compact2 }), {
    isTurnBoundary: false,
    compactionAdjacentEdge: null,
    compactionPadTop: "none",
    compactionPadBottom: "none",
  });
  assert.equal(resolve({ prevItem: undefined, item: compact, nextItem: userNext }).compactionPadTop, "none");
  assert.equal(resolve({ prevItem: undefined, item: compact, nextItem: userNext, hasTopLoadButton: true }).compactionPadTop, "load-button");

  // 6) 双侧夹心（both）与断层加载按钮保护（showTurnGapButton / nextShowTurnGapButton）
  assert.equal(resolve({ prevItem: compact, item: turnError, nextItem: compact2 }).compactionAdjacentEdge, "both");
  assert.equal(resolve({ prevItem: compact, item: userNext, nextItem: undefined, showTurnGapButton: true }).compactionAdjacentEdge, null);
  assert.deepEqual(resolve({ prevItem: undefined, item: asst, nextItem: compact, nextShowTurnGapButton: true }), {
    isTurnBoundary: true,
    compactionAdjacentEdge: null,
    compactionPadTop: null,
    compactionPadBottom: null,
  });
  assert.equal(resolve({ prevItem: asst, item: compact, nextItem: userNext, showTurnGapButton: true }).compactionPadTop, "load-button");
  assert.equal(resolve({ prevItem: asst, item: compact, nextItem: userNext, nextShowTurnGapButton: true }).compactionPadBottom, "load-button");

  // 7) 非压缩普通跨轮边界：零副作用，保持 pb-6
  assert.deepEqual(resolve({ prevItem: undefined, item: asst, nextItem: userNext }), {
    isTurnBoundary: true,
    compactionAdjacentEdge: null,
    compactionPadTop: null,
    compactionPadBottom: null,
  });

  // 8) 样式约束核对（经 PostCSS helper 解析真实声明）：零 !important、无 :has()、兼容旧版 Android WebView、同步 32px 触摸断点
  const sheet = loadUiStylesheet("app-workspace");
  const compactionRules = sheet.findRules(sel => sel.includes("compaction-row") || sel.includes("data-compaction-edge"));
  assert.ok(compactionRules.length >= 12, "workspace-app.css 须包含完整的 compaction-row 与 data-compaction-edge 规则");
  for (const rule of compactionRules) {
    assert.doesNotMatch(rule.selectorText, /:has\(/, "压缩行邻接留白规则不得依赖 :has() 以兼容旧版 Android WebView");
    assert.ok(
      rule.declarations.every(decl => !decl.important),
      "压缩行邻接留白规则严禁使用 !important",
    );
  }
  assert.equal(sheet.getDeclarationValue('[data-role="compaction-row"]', "padding-top"), "16px");
  assert.equal(sheet.getDeclarationValue('[data-role="compaction-row"]', "padding-bottom"), "16px");
  assert.equal(sheet.getDeclarationValue('[data-role="compaction-row"] > .transcript-event', "margin-block"), "0");
  assert.equal(sheet.getDeclarationValue('[data-role="compaction-row"][data-compaction-pad-top="none"]', "padding-top"), "0");
  assert.equal(sheet.getDeclarationValue('[data-role="compaction-row"][data-compaction-pad-top="action-bar"]', "padding-top", { media: null }), "10px");
  assert.equal(
    sheet.getDeclarationValue('[data-role="compaction-row"][data-compaction-pad-top="action-bar"]', "padding-top", {
      media: "(hover: none), (pointer: coarse), (max-width: 760px)",
    }),
    "8px",
  );
  assert.equal(sheet.getDeclarationValue('[data-role="compaction-row"][data-compaction-pad-top="load-button"]', "padding-top"), "8px");
  assert.equal(sheet.getDeclarationValue('[data-role="compaction-row"][data-compaction-pad-bottom="load-button"]', "padding-bottom"), "8px");
  assert.equal(sheet.getDeclarationValue('[data-role="compaction-row"][data-compaction-pad-top="error"]', "padding-top"), "20px");
  assert.equal(sheet.getDeclarationValue('[data-role="compaction-row"][data-compaction-pad-bottom="none"]', "padding-bottom"), "0");
  assert.equal(sheet.getDeclarationValue('[data-role="compaction-row"][data-compaction-pad-bottom="error"]', "padding-bottom"), "20px");
  assert.ok(
    sheet.findRules(sel => sel.includes("details.activity-group[open] > .activity-body:empty")).length >= 1,
    "展开态空 .activity-body 紧邻压缩行时须归零 pt-2",
  );
  assert.ok(
    sheet.findRules(sel => sel.includes("details.turn-plan-block:not([open]) > .turn-plan-title")).length >= 1,
    "任务清单仅收起态归零标题底边距，展开态须保留标题与列表间距",
  );
  assert.ok(
    sheet.findRules(sel => sel.includes("article > div:last-child > .edited-files-card")).length >= 1,
    "紧邻压缩行的内联 editedFiles 卡片须同步归零底边距",
  );
  assert.ok(
    sheet.findRules(sel => sel.includes(".command-group-panel > .history-load:last-child")).length >= 1 &&
      sheet.findRules(sel => sel.includes(".command-group-panel > div:last-child")).length >= 1,
    "展开态命令组面板末尾的断层按钮与空态文本紧邻压缩行时须归零 4px 底留白",
  );

  // 9) 防闪烁契约：TranscriptTurnRowWrapper 在 isTurnBoundary 与 compactionAdjacentEdge 任意切换下均须返回稳定 div 外壳，禁止 Fragment <-> div 重挂
  const wrapperFn = panePartsMod.TranscriptTurnRowWrapper;
  const wrapperStates = [
    { isTurnBoundary: false, compactionAdjacentEdge: null },
    { isTurnBoundary: false, compactionAdjacentEdge: "below" },
    { isTurnBoundary: false, compactionAdjacentEdge: "above" },
    { isTurnBoundary: false, compactionAdjacentEdge: "both" },
    { isTurnBoundary: true, compactionAdjacentEdge: null },
    { isTurnBoundary: true, compactionAdjacentEdge: "above" },
  ];
  for (const st of wrapperStates) {
    const el = wrapperFn({
      showTurnGapButton: false,
      turnId: "t1",
      anyHistoryLoading: false,
      isLoadingOlder: false,
      loadingTurnId: "",
      onLoadTurnOlderItems: () => {},
      isTurnBoundary: st.isTurnBoundary,
      compactionAdjacentEdge: st.compactionAdjacentEdge,
      children: "row-body",
    });
    assert.equal(el?.type, "div", `TranscriptTurnRowWrapper 在 ${JSON.stringify(st)} 下必须返回稳定 div 根元素`);
    assert.equal(el?.props?.["data-compaction-edge"], st.compactionAdjacentEdge ?? undefined);
    assert.equal(Boolean(el?.props?.className?.includes("pb-6")), st.isTurnBoundary);
  }
});

test("验收修复（Carbon C2）：独立待生效引导末轮变更时必须回退全量投影，保持 pendingSteering 与底部 pending-thinking", () => {
  const cache = projectionCacheMod.createTranscriptProjectionCache(4);
  const turn0 = {
    id: "cl-real-1",
    turnSeq: 1,
    status: "inProgress",
    items: [
      { id: "u0", type: "userMessage", content: [{ type: "text", text: "首轮问题" }] },
      { id: "c0", type: "commandExecution", status: "inProgress", command: "sleep 10" },
    ],
  };
  const turn1Base = {
    id: "cl-steer-pending-1",
    turnSeq: 2,
    status: "unknown",
    items: [{ id: "u-steer-1", type: "userMessage", pendingSteering: true, content: [{ type: "text", text: "第一版待生效引导" }] }],
  };
  const turn1Next = {
    ...turn1Base,
    items: [{ id: "u-steer-1", type: "userMessage", pendingSteering: true, content: [{ type: "text", text: "更新后待生效引导" }] }],
  };
  const opts = {
    backend: "claude",
    threadId: "th-claude-steer",
    models: [],
  };

  cache.project({ authEpoch: 1, threadId: "th-claude-steer", creating: false, turns: [turn0, turn1Base], projectOptions: opts, inlineError: null });
  const projected = cache.project({
    authEpoch: 1,
    threadId: "th-claude-steer",
    creating: false,
    turns: [turn0, turn1Next],
    projectOptions: opts,
    inlineError: null,
  });
  const expected = viewProjectorsMod.projectTurnsToTranscript([turn0, turn1Next], opts);

  assert.deepEqual(projected, expected, "独立待生效引导末轮变更时缓存输出必须与全量投影完全一致");
  const steerBubble = projected.find(it => it.id === "u-steer-1");
  assert.equal(steerBubble?.pendingSteering, true, "独立待生效引导末轮不得退化为普通用户气泡");
  const tailThinking = projected.at(-1);
  assert.equal(tailThinking?.id, "cl-steer-pending-1:pending-thinking", "独立待生效引导末轮底部必须承接 pending-thinking");
});

test("冷打开优化：两阶段 overscan 在 itemsCount=0 不提前 settle 并用 startTransition 扩回，主会话具备偏大取向 O(1) estimateSize", async () => {
  const slotMod = await workspaceSsrServer.ssrLoadModule("/src/engines/virtual/useTranscriptKeepAliveSlot.ts");
  const estMod = await workspaceSsrServer.ssrLoadModule("/src/workspace/conversation/transcriptItemHeightEstimate.ts");

  // 1) itemsCount === 0 挂槽瞬间不得提前 settle；0 -> 90 到达时首帧严格限流为 1；0 -> 4 短会话才触发短会话结算
  const waitDecision = slotMod.resolveProgressiveOverscanDecision({
    overscan: 6,
    initialOverscan: 1,
    active: true,
    itemsCount: 0,
    sessionKey: "main:th-cold",
    settledKey: null,
  });
  assert.equal(waitDecision.awaitingItems, true);
  assert.equal(waitDecision.shouldSettleShortSession, false);
  assert.equal(waitDecision.effectiveOverscan, 1);

  const arrivedLong = slotMod.resolveProgressiveOverscanDecision({
    overscan: 6,
    initialOverscan: 1,
    active: true,
    itemsCount: 90,
    sessionKey: "main:th-cold",
    settledKey: null,
  });
  assert.equal(arrivedLong.clamped, true);
  assert.equal(arrivedLong.effectiveOverscan, 1, "历史到达后首帧必须严格按 initialOverscan=1 渲染");

  const settledLong = slotMod.resolveProgressiveOverscanDecision({
    overscan: 6,
    initialOverscan: 1,
    active: true,
    itemsCount: 90,
    sessionKey: "main:th-cold",
    settledKey: "main:th-cold",
  });
  assert.equal(settledLong.clamped, false);
  assert.equal(settledLong.effectiveOverscan, 6, "结算后须恢复完整 overscan=6");

  const shortSession = slotMod.resolveProgressiveOverscanDecision({
    overscan: 6,
    initialOverscan: 1,
    active: true,
    itemsCount: 4,
    sessionKey: "main:th-short",
    settledKey: null,
  });
  assert.equal(shortSession.shouldSettleShortSession, true, "确认短会话后须立即结算，避免后续涨到 9 条时反向收窄");
  assert.equal(shortSession.effectiveOverscan, 6);

  const slotSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/virtual/useTranscriptKeepAliveSlot.ts"), "utf8");
  assert.match(slotSrc, /startTransition\(\(\) => \{\s*setSettledKey\(decision\.targetKey\);/, "扩回 overscan=6 必须放入 startTransition");

  // 2) 主会话偏大取向 O(1) 行高估算
  const est = estMod.estimateMainTranscriptItemHeight;
  assert.equal(est(0, { id: "a1", role: "activity", text: "" }), 64);
  assert.ok(est(1, { id: "a2", role: "activity", text: "", activityRunning: true, activitySteps: [{}, {}, {}] }) >= 160);
  assert.equal(est(2, { id: "c1", role: "compaction", text: "" }), 56);
  const shortAsst = est(3, { id: "m1", role: "assistant", text: "普通回复内容".repeat(40) });
  const longAsst = est(4, { id: "m2", role: "assistant", text: "超长回复正文内容".repeat(400) });
  assert.ok(shortAsst >= 300 && shortAsst <= 500, `普通 240 字回复应估算偏大以防多挂屏外行，实际 ${shortAsst}`);
  assert.equal(longAsst, 1200, "超长回复必须有合理安全上限防止单条虚高导致顶部露白");
  assert.equal(est(5, { id: "m3", role: "assistant", text: "", estimatedHeight: 275 }), 275);

  const poolSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/MainTranscriptKeepAlivePool.tsx"), "utf8");
  assert.match(poolSrc, /estimateSize=\{estimateMainTranscriptItemHeight\}/, "主会话保活池必须向 VirtualizedTranscript 传入主会话 O(1) 行高估算器");
});
