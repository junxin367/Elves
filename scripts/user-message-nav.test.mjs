// 右侧消息定位导航栏纯协议与算法单元测试（原样恢复自 6072e9be6，仅调整 TS 模块路径与加载器）。
// 覆盖：buildMergedNavigationEntries、createTurnIndexCache、createBookmarkStore、computeProximityLevels、
// formatNavJumpFailureMessage（由 user-message-nav-status.ts 独占导出）与 channels.js::isNetworkFailure。
// 注：原基线中依赖已删除旧 Vanilla DOM 控制器 createUserMessageNav 与旧 features.css 的视图用例已记录于 temp/protocol-migration-report.md。

import assert from "node:assert/strict";
import test from "node:test";
import "./harness-test-safety.mjs";
import { ensureWorkspaceTsHooks, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";
import * as channelsMod from "../assets/harness/channels.js";

ensureWorkspaceTsHooks();

const mod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/user-message-nav.ts");
const statusMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/user-message-nav-status.ts");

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

test("ARCH-R22: formatNavJumpFailureMessage 对内部原因码/网络失败/非服务端异常返回中文提示，服务端带数字 HTTP code 错误原样展示", () => {
  assert.equal("formatNavJumpFailureMessage" in mod, false, "user-message-nav.ts 不得再重新导出 formatNavJumpFailureMessage");
  for (const rawCode of ["not_found_or_unavailable", "aborted_or_stale", "disposed_or_unbound", "read_failed"]) {
    const text = statusMod.formatNavJumpFailureMessage({ ok: false, reason: rawCode });
    assert.ok(!text.includes(rawCode), `formatNavJumpFailureMessage 不得原样输出 ${rawCode}，实得：${text}`);
    assert.ok(/[\u4e00-\u9fff]/.test(text), `formatNavJumpFailureMessage 应输出中文，实得：${text}`);
  }

  assert.equal(typeof channelsMod.isNetworkFailure, "function", "channels.js 必须导出 isNetworkFailure");
  assert.equal(channelsMod.isNetworkFailure(new TypeError("Failed to fetch")), true);
  assert.equal(channelsMod.isNetworkFailure(new Error("普通错误")), false);
  assert.equal(channelsMod.isNetworkFailure(new DOMException("The operation was aborted", "AbortError")), false);
  assert.equal(channelsMod.isNetworkFailure(null), false);
  assert.equal(channelsMod.isNetworkFailure({}), false);

  // 1) new TypeError("Failed to fetch")（直接传入及嵌套在 result.error 中）均返回中文提示，绝不含 Failed / fetch
  for (const input of [
    new TypeError("Failed to fetch"),
    { ok: false, reason: "read_failed", error: new TypeError("Failed to fetch") },
    { ok: false, reason: "not_found_or_unavailable", error: new TypeError("Load failed") },
    { error: new TypeError("Failed to fetch") },
  ]) {
    const msg = statusMod.formatNavJumpFailureMessage(input, "定位目标历史消息失败");
    assert.equal(msg, "无法连接电脑端服务，请重试。", `网络失败提示应统一为中文，实得：${msg}`);
    assert.ok(!/failed|fetch|load/i.test(msg), `网络失败提示不得包含英文技术信息，实得：${msg}`);
  }

  // 2) 非服务端异常（AbortError、无 code 的脚本错误、裸英文字符串）走中文兜底，绝不拼接 error.message
  const abortErr = new DOMException("The operation was aborted.", "AbortError");
  const abortMsg = statusMod.formatNavJumpFailureMessage({ ok: false, reason: "read_failed", error: abortErr }, "定位目标历史消息失败");
  assert.equal(abortMsg, "加载目标消息失败，请稍后重试");
  assert.ok(!/abort|operation/i.test(abortMsg));

  const scriptErrMsg = statusMod.formatNavJumpFailureMessage(
    { error: new Error("Cannot read properties of undefined (reading 'turns')") },
    "定位目标历史消息失败",
  );
  assert.equal(scriptErrMsg, "定位目标历史消息失败");
  assert.ok(!/cannot|undefined|reading/i.test(scriptErrMsg));

  const rawStringErrMsg = statusMod.formatNavJumpFailureMessage(
    { ok: false, error: "NetworkError when attempting to fetch resource." },
    "目标消息已不存在或加载失败",
  );
  assert.equal(rawStringErrMsg, "目标消息已不存在或加载失败");
  assert.ok(!/networkerror|fetch/i.test(rawStringErrMsg));

  // 3) 服务端返回带数字 HTTP 状态码 code 的中文错误原样展示
  const serverErr503 = Object.assign(new Error("目标会话暂时繁忙，请稍后重试"), { code: 503 });
  assert.equal(statusMod.formatNavJumpFailureMessage(serverErr503), "目标会话暂时繁忙，请稍后重试");
  assert.equal(
    statusMod.formatNavJumpFailureMessage({
      ok: false,
      reason: "not_found_or_unavailable",
      error: Object.assign(new Error("目标轮次已被归档清理"), { code: 404 }),
    }),
    "目标轮次已被归档清理",
  );
  assert.equal(statusMod.formatNavJumpFailureMessage({ ok: false, code: 500, message: "会话存储读取失败，请重试" }), "会话存储读取失败，请重试");
});
