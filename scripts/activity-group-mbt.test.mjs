// 阶段 3.1 原型验证：三端收尾临界点故障轨迹（① Claude tempo/status 扑动与滞后快照、② final_answer 后同波次续跑工具、③ turn/completed 与 passiveActiveTurnId/滞后快照竞态）
// + Model-Based Testing（MBT 乱序事件状态机性质测试：验证 LTL 单调性 G(settled -> G settled)、无点击禁止 open: true->false->true，以及 UI-020 续跑活性）。

import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadFlightRecordSession, synthesizeStreamFromCodexRolloutJsonl } from "./experience/derive.mjs";
import { importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const structureModelMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadStructureModel.ts");

const viewProjectors = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
const waveLifecycle = await importWorkspaceModule("apps/elves-workspace/src/workspace/waveLifecycleModel.ts");
const msgEditMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/messages/message-edit.ts");
const storesMod = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
const eventsBridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
const convCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");

/**
 * 模拟真实 React 组件树对 projectedItems 中每个 ActivityGroup 实例的观测：
 * - 同一 groupId 保活时不重置组件 state；
 * - 同时按 firstStepId 追踪波次物理身份，防止通过改 groupId 卸载重建来掩盖 open: true -> false -> true 布局跳变。
 */
function createActivityLtlMonitor() {
  const byGroupId = new Map();
  const byFirstStepKey = new Map();
  const violations = [];

  function step(label, projectedItems) {
    const acts = projectedItems.filter(it => it.role === "activity" && it.activityShowSummary !== false);
    for (const act of acts) {
      const gid = act.activityGroupId || act.id;
      const firstStepId =
        act.activityEntries?.[0]?.kind === "step" ? act.activityEntries[0].step?.id : act.activityEntries?.[0]?.id || act.activitySteps?.[0]?.id || "";
      const stepIdentity = firstStepId ? `${act.turnId}::step:${firstStepId}` : null;

      const effectiveCollapsible = Boolean(act.activityCollapsible) && Boolean(act.activityShowSummary);
      const running = Boolean(act.activityRunning);
      // 若未来状态机显式输出 autoCollapsed / disclosure 状态则优先消费，否则按当前 ActivityGroup.tsx 逻辑计算
      const prevGroup = byGroupId.get(gid);
      // 对齐 ActivityGroup.tsx::useMonotonicActivityDisclosure 的单向锁存行为：同一 groupId 一旦自动收起即保持 autoFolded=true
      const autoFolded = Boolean(prevGroup?.autoFolded) || effectiveCollapsible;
      const open = typeof act.activityAutoCollapsed === "boolean" ? !act.activityAutoCollapsed : !autoFolded;
      const title = act.activitySummaryLabel || (running ? "已处理 10秒" : "用时 10秒");
      const settled = !running && title.startsWith("用时");
      const entryCount = act.activityEntries?.length ?? act.activitySteps?.length ?? 0;

      for (const [map, key, kind] of [[byGroupId, gid, "groupId"], ...(stepIdentity ? [[byFirstStepKey, stepIdentity, "firstStep"]] : [])]) {
        const prev = map.get(key) ?? {
          everSettled: false,
          everOpen: false,
          everClosedAfterOpen: false,
          history: [],
        };
        if (prev.everSettled && (!settled || running)) {
          violations.push({
            rule: "G(settled -> G settled)",
            kind,
            key,
            at: label,
            detail: `已进入 settled（用时），在 [${label}] 回退为 running=${running}, title="${title}", open=${open}`,
            history: [...prev.history, { label, running, settled, open, title, entryCount }],
          });
        }
        if (prev.everClosedAfterOpen && open) {
          violations.push({
            rule: "no_unclicked_reopen(open: true -> false -> true)",
            kind,
            key,
            at: label,
            detail: `无用户点击情况下，在 [${label}] 从 open=false 弹回 open=true（entries=${entryCount}）`,
            history: [...prev.history, { label, running, settled, open, title, entryCount }],
          });
        }
        const nextEverOpen = prev.everOpen || open;
        const nextEverClosedAfterOpen = prev.everClosedAfterOpen || (nextEverOpen && !open);
        map.set(key, {
          everSettled: prev.everSettled || settled,
          everOpen: nextEverOpen,
          everClosedAfterOpen: nextEverClosedAfterOpen,
          autoFolded,
          history: [...prev.history, { label, running, settled, open, title, entryCount }],
        });
      }
    }
    return acts;
  }

  return { step, violations };
}

async function createHarnessTestEnv(threadId, backend, callJsonOverride = null) {
  let nowMs = 100_000;
  let serverThread = {
    id: threadId,
    backend,
    instanceId: `${backend}:local`,
    cwd: "/repo",
    status: { type: "active" },
    passiveActiveTurnId: null,
    passiveStartedAtMs: null,
  };
  let serverHistory = [];
  let pendingHistoryResolvers = [];

  const sessionStore = storesMod.useSessionStore;
  const sidebarStore = storesMod.createSidebarStore();
  const threadLiveStore = storesMod.createThreadLiveStore();
  const receiptStore = storesMod.createReceiptStore();
  const streamPacerStore = storesMod.createStreamPacerExternalStore();

  sessionStore.getState().syncFromCoreState({ selectedThreadId: threadId });
  threadLiveStore.getState().ingestThreadMeta(threadId, { ...serverThread, syncState: "live", updatedAt: nowMs });
  threadLiveStore.getState().ingestStatus(threadId, { status: serverThread.status, syncState: "live", updatedAt: nowMs });

  let delayedMode = false;
  const callJson = async (url, _body) => {
    if (typeof callJsonOverride === "function") {
      const overridden = await callJsonOverride(url, _body);
      if (overridden !== undefined) return overridden;
    }
    const snapThread = structuredClone(serverThread);
    const snapHistory = { threadId, data: structuredClone(serverHistory).reverse(), nextCursor: null };
    const payload = url === "/api/read/thread" ? { ok: true, thread: snapThread } : snapHistory;
    if (!delayedMode) return payload;
    return new Promise(resolve => {
      pendingHistoryResolvers.push(() => resolve(payload));
    });
  };

  const controller = convCtrlMod.createConversationController({
    paneKind: "main",
    transport: {
      now: () => nowMs,
      requestJson: callJson,
      getAuthEpoch: () => 1,
      getScope: () => "local",
      getDeviceId: () => "dev-1",
    },
    sessionStore,
    sidebarStore,
    threadLiveStore,
    receiptStore,
  });
  await controller.selectAndLoadThread(threadId, { backend, instanceId: `${backend}:local` });

  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    now: () => nowMs,
    getSelectedThreadId: () => threadId,
    sessionStore,
    sidebarStore,
    threadLiveStore,
    receiptStore,
    streamPacerStore,
    onMainPaneEvent: (tid, ev) => {
      if (tid === threadId) void controller.handlePaneEvent(ev);
    },
  });

  function project(label, monitor) {
    const slice = threadLiveStore.getState().byThreadId[threadId];
    const isRunning = storesMod.isThreadSliceActive(slice);
    const projected = viewProjectors.projectTurnsToTranscript(slice?.turns ?? [], {
      backend,
      threadId,
      cwd: "/repo",
      threadRunning: isRunning,
      passiveActiveTurnId: slice?.thread?.passiveActiveTurnId ?? null,
      passiveStartedAtMs: slice?.thread?.passiveStartedAtMs ?? null,
      sessionPlan: slice?.sessionPlan,
      nowMs,
    });
    const acts = monitor.step(label, projected);
    return { projected, acts, isRunning, slice };
  }

  return {
    advance: ms => {
      nowMs += ms;
    },
    getNow: () => nowMs,
    setServerSnapshot: (threadPatch, turns) => {
      serverThread = { ...serverThread, ...threadPatch };
      if (turns) serverHistory = structuredClone(turns);
    },
    setDelayedHttp: v => {
      delayedMode = v;
    },
    flushDelayedHttp: async () => {
      const list = pendingHistoryResolvers.splice(0);
      for (const fn of list) fn();
      await new Promise(r => setTimeout(r, 10));
    },
    bridge,
    controller,
    threadLiveStore,
    project,
  };
}

function emitClaudeHistory(env, threadId, threadStatusType, turn) {
  env.bridge.receive({
    method: "claude/history/updated",
    params: {
      threadId,
      thread: { id: threadId, backend: "claude", status: { type: threadStatusType } },
      turns: [turn],
      turnIds: [turn.id],
      metadataOnly: false,
    },
  });
}

test("诱因 ①（Claude）：tempo active->idle->active 瞬态扑动及收尾后在途 inProgress 历史快照乱序回写，不得发生 settled->live 或 open 折叠再弹开", async () => {
  // 1A: Claude tempo active -> idle(turn=unknown, 末条流式回复未封口) -> active 续跑
  {
    const env = await createHarnessTestEnv("claude-flapping-1", "claude");
    const mon = createActivityLtlMonitor();
    const baseItems = [
      { id: "u1", type: "userMessage", content: [{ type: "text", text: "排查问题" }], sentAtMs: 100_000 },
      { id: "cmd1", type: "commandExecution", command: "rg -n foo src", status: "completed", toolCallAtMs: 101_000, toolResultAtMs: 103_000 },
    ];
    emitClaudeHistory(env, "claude-flapping-1", "active", {
      id: "t1",
      _nativeUserId: "nu-1",
      status: "inProgress",
      turnStartedAtMs: 100_000,
      items: baseItems,
    });
    env.advance(2000);
    env.bridge.receive({
      method: "item/updated",
      params: {
        threadId: "claude-flapping-1",
        turnId: "t1",
        item: { id: "msg-0", type: "agentMessage", text: "先看第一处调用链", status: "inProgress" },
      },
    });
    env.project("T1: Claude 流式输出中 (live)", mon);

    // CLI session_state_changed 瞬态切 idle（JSONL 尚未写入 end_turn，finalize_turns 将未完项刷成 unknown 且无 phase/waveCompleted）
    env.advance(120);
    emitClaudeHistory(env, "claude-flapping-1", "idle", {
      id: "t1",
      _nativeUserId: "nu-1",
      status: "unknown",
      turnStartedAtMs: 100_000,
      items: [...baseItems, { id: "msg-0", type: "agentMessage", text: "先看第一处调用链", status: "unknown" }],
    });
    env.project("T2: Claude 瞬态 tempo=idle / turn=unknown 未决快照", mon);

    // 80ms 后下一工具步 / Stop Hook 启动，tempo 恢复 active
    env.advance(80);
    emitClaudeHistory(env, "claude-flapping-1", "active", {
      id: "t1",
      _nativeUserId: "nu-1",
      status: "inProgress",
      turnStartedAtMs: 100_000,
      items: [
        ...baseItems,
        { id: "msg-0", type: "agentMessage", text: "先看第一处调用链", status: "completed", phase: "commentary" },
        { id: "cmd2", type: "commandExecution", command: "cargo check", status: "inProgress", toolCallAtMs: 102_200 },
      ],
    });
    env.project("T3: Claude 恢复 tempo=active 执行下一步工具", mon);
    assert.equal(mon.violations.length, 0, `Claude 1A 扑动违例：\n${JSON.stringify(mon.violations, null, 2)}`);
  }

  // 1B: Claude 已收到权威 end_turn (waveCompleted=true, thr=idle, turn=unknown)，随后在途旧 /api/read/history 返回 turn=inProgress
  {
    const env = await createHarnessTestEnv("claude-flapping-1b", "claude");
    const mon = createActivityLtlMonitor();
    const baseUserAndCmd = [
      { id: "u1", type: "userMessage", content: [{ type: "text", text: "总结" }], sentAtMs: 100_000 },
      { id: "cmd1", type: "commandExecution", command: "ls", status: "completed" },
    ];
    const runningTurn = {
      id: "t1",
      _nativeUserId: "nu-1",
      itemsComplete: true,
      status: "inProgress",
      turnStartedAtMs: 100_000,
      items: [...baseUserAndCmd, { id: "msg-0", type: "agentMessage", text: "正在总结", status: "inProgress" }],
    };
    env.setServerSnapshot({ status: { type: "active" } }, [runningTurn]);
    emitClaudeHistory(env, "claude-flapping-1b", "active", runningTurn);
    env.project("T1: 运行中", mon);

    // 实时 SSE 先到达终态（注意 reloadThread 在这之后因某原因发起但命中稍早缓存快照，或在收尾前 5ms 已发出但排队返回）
    env.setDelayedHttp(true);
    const reloadPromise = env.controller.reloadThread("claude-flapping-1b");
    env.advance(50);
    emitClaudeHistory(env, "claude-flapping-1b", "idle", {
      id: "t1",
      _nativeUserId: "nu-1",
      itemsComplete: true,
      status: "unknown",
      turnStartedAtMs: 100_000,
      items: [
        ...baseUserAndCmd,
        {
          id: "msg-0",
          type: "agentMessage",
          text: "正在总结，全部完成。",
          status: "completed",
          phase: "final_answer",
          waveCompleted: true,
          sentAtMs: 105_000,
        },
      ],
    });
    env.project("T2: 实时流已收尾 settled", mon);

    // 滞后的 HTTP 读取（在 T2 之前或几乎同时命中旧快照）现在返回
    await env.flushDelayedHttp();
    await reloadPromise;
    env.project("T3: 滞后 HTTP inProgress 快照返回后", mon);
    assert.equal(mon.violations.length, 0, `Claude 1B 滞后历史回写扑动违例：\n${JSON.stringify(mon.violations, null, 2)}`);
  }
});

test("诱因 ②（Codex/三端）：final_answer 封口后同一轮次继续调用工具（尚未产出次波文字），不得把已折叠首波弹回 live，且新波次须保持 UI-020 实时计时", async () => {
  const env = await createHarnessTestEnv("codex-flapping-2", "codex");
  const mon = createActivityLtlMonitor();

  env.bridge.receive({
    method: "turn/started",
    params: { threadId: "codex-flapping-2", turnId: "t1", startedAtMs: 100_000, turn: { id: "t1", status: "inProgress", items: [] } },
  });
  env.bridge.receive({
    method: "item/completed",
    params: { threadId: "codex-flapping-2", turnId: "t1", item: { id: "u1", type: "userMessage", content: [{ type: "text", text: "执行并验证" }] } },
  });
  env.bridge.receive({
    method: "item/completed",
    params: { threadId: "codex-flapping-2", turnId: "t1", item: { id: "c1", type: "commandExecution", command: "npm test", status: "completed" } },
  });
  env.advance(3000);
  env.project("T1: 首波命令执行中", mon);

  // Codex 输出首波 final_answer 并完成该 item
  env.bridge.receive({
    method: "item/started",
    params: { threadId: "codex-flapping-2", turnId: "t1", item: { id: "m1", type: "agentMessage", phase: "final_answer", text: "测试已跑完。" } },
  });
  env.bridge.receive({
    method: "item/completed",
    params: {
      threadId: "codex-flapping-2",
      turnId: "t1",
      completedAtMs: 104_000,
      item: { id: "m1", type: "agentMessage", phase: "final_answer", status: "completed", text: "测试已跑完。" },
    },
  });
  env.advance(1000);
  const afterM1 = env.project("T2: 首波 final_answer 已完成（首波已折叠 settled）", mon);
  assert.equal(afterM1.acts[0]?.activityCollapsible, true);
  assert.equal(afterM1.acts[0]?.activityRunning, false);

  // 同一轮内模型（或 hook/续跑）紧接着发起了新工具 c2（此时还没有第二段回复文字！）
  env.advance(500);
  env.bridge.receive({
    method: "item/started",
    params: {
      threadId: "codex-flapping-2",
      turnId: "t1",
      startedAtMs: 104_500,
      item: { id: "c2", type: "commandExecution", command: "git status", status: "inProgress" },
    },
  });
  const duringC2 = env.project("T3: 同轮后续新工具 c2 运行中（尚无第二段文字）", mon);

  assert.equal(mon.violations.length, 0, `Codex 诱因 ② 扑动违例：\n${JSON.stringify(mon.violations, null, 2)}`);
  // UI-020 断言：首波保持 settled，新工具 c2 必须在独立的新波次中处于 running=true 实时计时！
  assert.equal(duringC2.acts.length, 2, "后续工具必须开启独立新波次，而非并回已折叠的首波");
  assert.equal(duringC2.acts[0]?.activityRunning, false);
  assert.equal(duringC2.acts[1]?.activityRunning, true, "UI-020：新波次必须保持实时跳秒计时");
});

test("诱因 ③（AGY）：turn/completed 收尾后与滞后快照 mergeItemProjection 丢失 waveCompleted 及 passiveActiveTurnId 抢先到达竞态", async () => {
  const env = await createHarnessTestEnv("agy-flapping-3", "antigravity");
  const mon = createActivityLtlMonitor();

  env.bridge.receive({
    method: "turn/started",
    params: { threadId: "agy-flapping-3", turnId: "t1", startedAtMs: 100_000, turn: { id: "t1", status: "inProgress", items: [] } },
  });
  env.bridge.receive({
    method: "item/updated",
    params: { threadId: "agy-flapping-3", turnId: "t1", item: { id: "u1", type: "userMessage", content: [{ type: "text", text: "启动后台子代理" }] } },
  });
  env.bridge.receive({
    method: "item/updated",
    params: { threadId: "agy-flapping-3", turnId: "t1", item: { id: "c1", type: "mcpToolCall", tool: "run", status: "completed" } },
  });
  env.bridge.receive({
    method: "item/updated",
    params: { threadId: "agy-flapping-3", turnId: "t1", item: { id: "m1", type: "agentMessage", status: "inProgress", text: "已派发子代理，等待回报。" } },
  });
  env.advance(4000);
  env.project("T1: AGY 主轮流式输出中", mon);

  // 模拟收尾前在途历史读取返回的是尚未打 waveCompleted/phase 的旧快照，或被动唤醒首帧仅到达 thread/status/changed(passiveActiveTurnId)
  env.setServerSnapshot({ status: { type: "idle" }, passiveActiveTurnId: null }, [
    {
      id: "t1",
      status: "completed",
      turnStartedAtMs: 100_000,
      turnCompletedAtMs: 105_000,
      durationMs: 5000,
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "启动后台子代理" }] },
        { id: "c1", type: "mcpToolCall", tool: "run", status: "completed" },
        // 模拟 mergeItemProjection 或旧落盘轮次未带 waveCompleted 的情况
        { id: "m1", type: "agentMessage", status: "completed", text: "已派发子代理，等待回报。" },
      ],
    },
  ]);

  // 3A: turn/completed 携带空/摘要 items（如 Codex/部分收尾帧）或迟到 item/updated 经 mergeItemProjection 抹掉 waveCompleted，随后 passiveActiveTurnId 首帧到达
  env.advance(1000);
  env.bridge.receive({
    method: "turn/completed",
    params: {
      threadId: "agy-flapping-3",
      turnId: "t1",
      completedAtMs: 105_000,
      turn: {
        id: "t1",
        status: "completed",
        durationMs: 5000,
        items: [],
      },
    },
  });
  env.project("T2: AGY turn/completed 已折叠 settled", mon);

  // 紧接着后台子代理回报唤醒：第 1 个 SSE 事件 thread/status/changed(passiveActiveTurnId="t1") 先到达，新步骤 item/updated 下一帧才到
  env.advance(2000);
  env.bridge.receive({
    method: "thread/status/changed",
    params: {
      threadId: "agy-flapping-3",
      status: { type: "active" },
      passiveActiveTurnId: "t1",
      passiveStartedAtMs: 107_000,
    },
  });
  env.project("T3: AGY 被动唤醒首帧 thread/status/changed 抢先到达（新 item 尚未到达）", mon);

  env.advance(50);
  env.bridge.receive({
    method: "item/updated",
    params: {
      threadId: "agy-flapping-3",
      turnId: "t1",
      item: { id: "r2", type: "reasoning", status: "inProgress", content: ["正在汇总子代理结果"] },
    },
  });
  const duringPassive = env.project("T4: AGY 被动唤醒新思考步骤到达", mon);

  assert.equal(mon.violations.length, 0, `AGY 诱因 ③ 扑动违例：\n${JSON.stringify(mon.violations, null, 2)}`);
  assert.equal(duringPassive.acts[0]?.activityRunning, false, "前序已封口主波次不得回退为 running");
  assert.equal(duringPassive.acts[1]?.activityRunning, true, "UI-020：被动唤醒新波次必须处于实时计时态");
});

test("Model-Based Testing：300 条跨三端随机乱序/抖动事件轨迹下 G(settled -> G settled) 与无点击 open 单调性 0 违例", () => {
  // 确定性 Xorshift32 PRNG
  function createPrng(seed) {
    let x = seed >>> 0 || 1;
    return () => {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      return (x >>> 0) / 4294967296;
    };
  }

  const backends = ["antigravity", "claude", "codex"];
  const allFailures = [];

  for (let seed = 1; seed <= 300; seed += 1) {
    const rand = createPrng(seed);
    const backend = backends[seed % 3];
    const mon = createActivityLtlMonitor();
    let nowMs = 200_000;
    let turnStatus = "inProgress";
    let threadRunning = true;
    let passiveActiveTurnId = null;
    let passiveStartedAtMs = null;
    const items = [{ id: "u-0", type: "userMessage", sentAtMs: nowMs, content: [{ type: "text", text: "请求" }] }];
    let stepSeq = 0;
    let msgSeq = 0;

    const actions = [
      "add_tool_running",
      "complete_last_tool",
      "add_or_stream_reply",
      "mark_reply_final_answer",
      "mark_reply_wave_completed",
      "transient_idle_glitch",
      "stale_strip_wave_meta",
      "turn_completed",
      "passive_wakeup_start",
      "same_turn_steer_user",
    ];

    for (let stepIdx = 0; stepIdx < 18; stepIdx += 1) {
      nowMs += 200 + Math.floor(rand() * 1500);
      const act = actions[Math.floor(rand() * actions.length)];
      if (act === "add_tool_running" && (threadRunning || passiveActiveTurnId)) {
        stepSeq += 1;
        items.push({ id: `tool-${stepSeq}`, type: "commandExecution", command: `cmd-${stepSeq}`, status: "inProgress", startedAtMs: nowMs });
      } else if (act === "complete_last_tool") {
        const lastTool = [...items].reverse().find(x => x.type === "commandExecution" && x.status === "inProgress");
        if (lastTool) {
          lastTool.status = "completed";
          lastTool.completedAtMs = nowMs;
        }
      } else if (act === "add_or_stream_reply" && (threadRunning || passiveActiveTurnId)) {
        const last = items.at(-1);
        if (last && last.type === "agentMessage" && last.status === "inProgress") {
          last.text += "更多内容。";
        } else {
          // 前面若有未完成工具先完成
          for (const it of items) if (it.type === "commandExecution") it.status = "completed";
          msgSeq += 1;
          items.push({
            id: `msg-${msgSeq}`,
            type: "agentMessage",
            status: "inProgress",
            ...(backend === "codex" ? { phase: "final_answer" } : {}),
            text: `第 ${msgSeq} 段回复。`,
            startedAtMs: nowMs,
          });
        }
      } else if (act === "mark_reply_final_answer") {
        const lastMsg = [...items].reverse().find(x => x.type === "agentMessage");
        if (lastMsg) {
          lastMsg.status = "completed";
          lastMsg.phase = "final_answer";
          lastMsg.completedAtMs = nowMs;
        }
      } else if (act === "mark_reply_wave_completed") {
        const lastMsg = [...items].reverse().find(x => x.type === "agentMessage");
        if (lastMsg) {
          lastMsg.status = "completed";
          lastMsg.phase = "final_answer";
          lastMsg.waveCompleted = true;
          lastMsg.completedAtMs = nowMs;
        }
      } else if (act === "transient_idle_glitch") {
        // 模拟 Claude tempo 瞬态抖成 idle/unknown 又在下一步恢复，或状态短暂失步
        if (backend === "claude" && turnStatus === "inProgress") {
          const savedTurnStatus = turnStatus;
          const savedThreadRunning = threadRunning;
          turnStatus = "unknown";
          threadRunning = false;
          const glitchItems = items.map(it => (it.status === "inProgress" ? { ...it, status: "unknown" } : { ...it }));
          const projectedGlitch = viewProjectors.projectTurnsToTranscript(
            [{ id: "t-mbt", _nativeUserId: "nu-mbt", status: turnStatus, turnStartedAtMs: 200_000, items: glitchItems }],
            { backend, threadId: `th-${seed}`, threadRunning, passiveActiveTurnId, passiveStartedAtMs, nowMs },
          );
          mon.step(`seed=${seed}#${stepIdx}:claude_glitch_idle`, projectedGlitch);
          turnStatus = savedTurnStatus;
          threadRunning = savedThreadRunning;
        }
      } else if (act === "stale_strip_wave_meta") {
        // 模拟迟到快照在未经 merge 保护时少带了 waveCompleted（验证投影层自身的 SealedWaveRegistry 是否单调吸收）
        const copyItems = items.map(it => {
          if (it.type === "agentMessage" && it.waveCompleted) {
            const { waveCompleted, phase, ...rest } = it;
            return rest;
          }
          return { ...it };
        });
        const projectedStale = viewProjectors.projectTurnsToTranscript(
          [{ id: "t-mbt", _nativeUserId: "nu-mbt", status: turnStatus, turnStartedAtMs: 200_000, items: copyItems }],
          { backend, threadId: `th-${seed}`, threadRunning, passiveActiveTurnId, passiveStartedAtMs, nowMs },
        );
        mon.step(`seed=${seed}#${stepIdx}:stale_strip_meta`, projectedStale);
      } else if (act === "turn_completed") {
        for (const it of items) if (it.status === "inProgress") it.status = "completed";
        const lastMsg = [...items].reverse().find(x => x.type === "agentMessage");
        if (lastMsg && lastMsg.phase !== "commentary") {
          lastMsg.phase = "final_answer";
          lastMsg.waveCompleted = true;
        }
        turnStatus = backend === "claude" ? "unknown" : "completed";
        threadRunning = false;
        passiveActiveTurnId = null;
      } else if (act === "passive_wakeup_start" && backend === "antigravity" && !threadRunning) {
        threadRunning = true;
        passiveActiveTurnId = "t-mbt";
        passiveStartedAtMs = nowMs;
      } else if (act === "same_turn_steer_user" && (threadRunning || passiveActiveTurnId)) {
        for (const it of items) if (it.status === "inProgress") it.status = "completed";
        stepSeq += 1;
        items.push({ id: `u-${stepSeq}`, type: "userMessage", sentAtMs: nowMs, content: [{ type: "text", text: "追问" }] });
      }

      const projected = viewProjectors.projectTurnsToTranscript(
        [
          {
            id: "t-mbt",
            _nativeUserId: "nu-mbt",
            status: turnStatus,
            turnStartedAtMs: 200_000,
            ...(threadRunning ? {} : { turnCompletedAtMs: nowMs }),
            items: structuredClone(items),
          },
        ],
        { backend, threadId: `th-${seed}`, threadRunning, passiveActiveTurnId, passiveStartedAtMs, nowMs },
      );
      mon.step(`seed=${seed}#${stepIdx}:${act}`, projected);
      if (mon.violations.length > 0) {
        allFailures.push({ seed, backend, firstViolation: mon.violations[0] });
        break;
      }
    }
  }

  assert.equal(
    allFailures.length,
    0,
    `MBT 在 300 条轨迹中检出 ${allFailures.length} 条违反 LTL 单调性的轨迹！前 3 条：\n${JSON.stringify(allFailures.slice(0, 3), null, 2)}`,
  );
});

test("边界契约：流式 inProgress final_answer 短暂失活不误锁 replyCompleted、次波计时不串回首波起点、消息编辑原地复用 turnId 清理水位", () => {
  viewProjectors.clearObservedLiveTurnsForTest();
  const threadId = "codex:th-edge";
  const turnId = "turn-reuse-1";

  const basePrefixItems = [
    { id: "u1", type: "userMessage", sentAtMs: 100_000, content: [{ type: "text", text: "请求" }] },
    { id: "cmd1", type: "commandExecution", command: "ls", status: "completed", startedAtMs: 100_100, completedAtMs: 100_500 },
  ];
  const projectCodexTurn = (extraItems, threadRunning, nowMs) =>
    viewProjectors.projectTurnsToTranscript([{ id: turnId, status: "inProgress", turnStartedAtMs: 100_000, items: [...basePrefixItems, ...extraItems] }], {
      backend: "codex",
      threadId,
      threadRunning,
      nowMs,
    });

  // 1) Codex 首字流式 inProgress + final_answer 期间若 threadRunning 短暂为 false，不得误锁 replyCompleted=true 破坏后续 streaming
  projectCodexTurn([{ id: "ans1", type: "agentMessage", status: "inProgress", phase: "final_answer", text: "正在写前半句" }], false, 101_000);
  const sealedDuringStream = waveLifecycle.readTurnWaveWatermarks(threadId, turnId)?.get("ans1");
  assert.equal(Boolean(sealedDuringStream?.replyCompleted), false, "流式 inProgress 期间短暂失活不得将 replyCompleted 锁死为 true");

  const resumedStream = projectCodexTurn(
    [{ id: "ans1", type: "agentMessage", status: "inProgress", phase: "final_answer", text: "正在写前半句，继续输出" }],
    true,
    101_200,
  );
  const ansRow = resumedStream.find(x => x.id === "ans1");
  assert.equal(ansRow?.streaming, true, "流式回复必须保持 streaming=true，不得被提前篡改为 completed");

  // 2) 首波完成后开启无条目级时间戳的次波工具：次波计时起点不得串回首波 turnStartedAtMs(100_000)
  const wave2Proj = projectCodexTurn(
    [
      { id: "ans1", type: "agentMessage", status: "completed", phase: "final_answer", waveCompleted: true, text: "首波完毕。" },
      { id: "cmd2-no-ts", type: "commandExecution", command: "echo wave2", status: "inProgress" },
    ],
    true,
    250_000,
  );
  const wave2Acts = wave2Proj.filter(x => x.role === "activity");
  assert.equal(wave2Acts.length, 2);
  assert.equal(wave2Acts[1].activityRunning, true);
  assert.notEqual(wave2Acts[1].activityStartedAtMs, 100_000, "次波无时间戳工具不得串用首波 turnStartedAtMs");

  // 3) 消息编辑原地复用同一 turnId（replacementTurnId === turnId）：旧封口水位必须被清除
  assert.equal(waveLifecycle.readTurnWaveWatermarks(threadId, turnId)?.get("ans1")?.replyCompleted, true);
  msgEditMod.recordEvictedEditTurns(threadId, [turnId], turnId);
  assert.equal(waveLifecycle.readTurnWaveWatermarks(threadId, turnId), null, "recordEvictedEditTurns 原地复用 turnId 时必须清空旧波次封口水位");

  // 4) E24 耗时一致性：流式首字暂存耗时（13s）收到权威完成后必须升级为后端真实耗时（14s），且后续迟到 inProgress 不得篡改
  const durTurnId = "turn-dur-upgrade";
  waveLifecycle.sealWaveBoundaryWatermark(threadId, durTurnId, {
    boundaryItemId: "ans-dur",
    isReplyBoundary: true,
    replyCompleted: false,
    collapsible: true,
    durationMs: 13_000,
    durationAuthoritative: false,
  });
  const upgraded = waveLifecycle.sealWaveBoundaryWatermark(threadId, durTurnId, {
    boundaryItemId: "ans-dur",
    isReplyBoundary: true,
    replyCompleted: true,
    collapsible: true,
    durationMs: 14_000,
    durationAuthoritative: true,
  });
  assert.equal(upgraded.durationMs, 14_000, "流式首字暂存耗时必须在收到权威完成态后升级为真实终态耗时");
  const afterStale = waveLifecycle.sealWaveBoundaryWatermark(threadId, durTurnId, {
    boundaryItemId: "ans-dur",
    isReplyBoundary: true,
    replyCompleted: false,
    collapsible: true,
    durationMs: 9_000,
    durationAuthoritative: false,
  });
  assert.equal(afterStale.durationMs, 14_000, "已锁定的权威终态耗时不得被后续迟到非权威快照回退或篡改");
});

test("诱因 ④（codex 01a2bc3a >40 步长轮次收尾分页补读与冷启动分页）：实时完整前缀不被 40 条尾页截断，冷启动分页 commentary 不得逃逸到折叠「用时」组上方", async () => {
  viewProjectors.clearObservedLiveTurnsForTest();
  const threadId = "codex:01a2bc3a-repro";
  const turnId = "turn-58-items";

  // 构造与 01a2bc3a 同构的 58 条长轮次：1 user + 前半轮（3 段 commentary + 15 个工具/思考）+ 尾页 40 条（含 2 段 commentary + 工具 + 1 final_answer）
  const fullLiveItems = [{ id: "u-0", type: "userMessage", sentAtMs: 100_000, content: [{ type: "text", text: "安装 skill 到用户级目录" }] }];
  for (let k = 1; k <= 3; k += 1) {
    fullLiveItems.push({ id: `early-rs-${k}`, type: "reasoning", status: "completed", summary: ["思考"], content: [`前序思考 ${k}`] });
    fullLiveItems.push({ id: `early-comm-${k}`, type: "agentMessage", status: "completed", phase: "commentary", text: `前序过程说明 ${k}` });
    for (let t = 1; t <= 4; t += 1) {
      fullLiveItems.push({ id: `early-mcp-${k}-${t}`, type: "mcpToolCall", server: "fastsh", tool: "run_batch", status: "completed" });
    }
  }
  const tail40Items = [];
  for (let i = 1; i <= 37; i += 1) {
    tail40Items.push({ id: `tail-mcp-${i}`, type: "mcpToolCall", server: "fastsh", tool: "run", status: "completed" });
  }
  tail40Items.push({ id: "tail-comm-4", type: "agentMessage", status: "completed", phase: "commentary", text: "后序过程说明 4" });
  tail40Items.push({ id: "tail-comm-5", type: "agentMessage", status: "completed", phase: "commentary", text: "后序过程说明 5" });
  tail40Items.push({
    id: "final-ans",
    type: "agentMessage",
    status: "completed",
    phase: "final_answer",
    text: "已安装 skill 到用户级目录。",
    completedAtMs: 451_000,
  });
  fullLiveItems.push(...tail40Items);
  assert.equal(fullLiveItems.length > 40, true);

  // 模拟服务端 /api/read/history 返回的 40 条分页快照（即使带旧版 remoteHistoryContext commentary）
  const serverPaginatedTurn = {
    id: turnId,
    status: "completed",
    turnStartedAtMs: 100_000,
    turnCompletedAtMs: 451_000,
    itemsView: "summary",
    itemsPageComplete: true,
    itemsComplete: false,
    itemsNextCursor: "older-cursor-40",
    items: [
      { ...fullLiveItems[0], remoteHistoryContext: true, messageMetadata: { turnId, editable: true } },
      { ...fullLiveItems[2], remoteHistoryContext: true },
      { ...fullLiveItems[8], remoteHistoryContext: true },
      { ...fullLiveItems[14], remoteHistoryContext: true },
      ...tail40Items,
    ],
  };

  // A) 实时流刚跑完完整 58 条后触发 commitLiveTailHistory：必须完整保留全部 58 条且不退化为 itemsComplete=false 断层态
  const env = await createHarnessTestEnv(threadId, "codex");
  env.threadLiveStore.getState().ingestTurnsPatch(threadId, {
    mode: "replace",
    turns: [{ id: turnId, status: "completed", turnStartedAtMs: 100_000, turnCompletedAtMs: 451_000, items: structuredClone(fullLiveItems) }],
    order: [turnId],
    syncState: "stale",
  });
  env.setServerSnapshot({ status: { type: "idle" } }, [serverPaginatedTurn]);
  await env.controller.reloadThread(threadId);
  const mergedLiveTurn = env.threadLiveStore.getState().byThreadId[threadId].turns[0];
  assert.equal(mergedLiveTurn.items.length, fullLiveItems.length, "实时已完整加载的前序思考与工具不得被 40 条尾页快照反向截断丢弃");
  assert.equal(mergedLiveTurn.itemsComplete, true, "实时完整轮次合并分页快照后应保持 itemsComplete=true");
  assert.equal(mergedLiveTurn.itemsNextCursor, null, "实时完整轮次不得产生假断层游标");
  assert.equal(mergedLiveTurn.items[0].messageMetadata?.turnId, turnId, "首条 userMessage 应就地获得服务端装饰的 messageMetadata");

  const projectedAfterLiveReload = viewProjectors.projectTurnsToTranscript([mergedLiveTurn], {
    backend: "codex",
    threadId,
    threadRunning: false,
    nowMs: 452_000,
  });
  const liveActs = projectedAfterLiveReload.filter(x => x.role === "activity");
  assert.equal(liveActs.length, 1, "收尾补读后整波次只能有 1 个统一折叠的 ActivityGroup");
  assert.equal(liveActs[0].activityShowSummary, true);
  assert.equal(liveActs[0].activityCollapsible, true);

  // B) 冷启动直接打开带 remoteHistoryContext commentary + itemsNextCursor 的历史分页快照：严禁产生无标题强制展开的孤儿 ActivityGroup
  const projectedColdPaginated = viewProjectors.projectTurnsToTranscript([serverPaginatedTurn], {
    backend: "codex",
    threadId: "codex:cold-open",
    threadRunning: false,
    nowMs: 452_000,
  });
  const coldActs = projectedColdPaginated.filter(x => x.role === "activity");
  assert.equal(coldActs.length, 1, "冷启动分页波次也不得被 historyGap 劈出裸露的孤儿 activity-continuation 组");
  assert.equal(coldActs[0].activityShowSummary, true);
  assert.equal(coldActs[0].activityCollapsible, true);
  assert.equal(coldActs[0].activityHistoryLoad?.cursor, "older-cursor-40", "展开折叠组后仍保留加载更早过程记录游标");
});

test("验收回归：分页尾页保留尾部实时引导与工具、编辑复用重置 groupId 与多波次键稳定、飞行记录脱敏前拦截 wsl-cc-us", async () => {
  viewProjectors.clearObservedLiveTurnsForTest();

  // 1) M3 + 建议 #10：>40 步进行中轮次，本地末尾含已确认引导与进行中新工具时，迟到 40 条分页快照不得丢弃尾部实时条目
  const tidM3 = "codex:m3-live-tail";
  const turnM3 = "turn-m3-tail";
  const baseSteps = Array.from({ length: 44 }, (_, i) => ({
    id: `m3-s-${i + 1}`,
    type: "mcpToolCall",
    server: "fastsh",
    tool: "run",
    status: "completed",
  }));
  const liveItemsM3 = [
    { id: "m3-u0", type: "userMessage", sentAtMs: 100_000, content: [{ type: "text", text: "长任务" }] },
    ...baseSteps.slice(0, 4),
    { id: "m3-fa-mid", type: "agentMessage", status: "completed", phase: "final_answer", text: "阶段汇报" },
    ...baseSteps.slice(4),
    {
      id: "m3-steer-1",
      type: "userMessage",
      sentAtMs: 120_000,
      remoteConfirmedInput: true,
      pendingSteering: true,
      content: [{ type: "text", text: "顺便加测" }],
    },
    { id: "m3-tool-live", type: "commandExecution", command: "npm test", status: "inProgress" },
  ];
  const stalePage40 = {
    id: turnM3,
    status: "inProgress",
    turnStartedAtMs: 100_000,
    itemsView: "summary",
    itemsPageComplete: true,
    itemsComplete: false,
    itemsNextCursor: "cur-older-40",
    items: [{ ...liveItemsM3[0], remoteHistoryContext: true }, { ...liveItemsM3[5], remoteHistoryContext: true }, ...baseSteps.slice(4)],
  };
  const envM3 = await createHarnessTestEnv(tidM3, "codex");
  envM3.threadLiveStore.getState().ingestTurnsPatch(tidM3, {
    mode: "replace",
    turns: [
      { id: turnM3, status: "inProgress", turnStartedAtMs: 100_000, itemsComplete: false, itemsNextCursor: "cur-prev-80", items: structuredClone(liveItemsM3) },
    ],
    order: [turnM3],
    syncState: "stale",
  });
  envM3.setServerSnapshot({ status: { type: "active", activeFlags: [] } }, [stalePage40]);
  await envM3.controller.reloadThread(tidM3);
  const mergedM3 = envM3.threadLiveStore.getState().byThreadId[tidM3].turns[0];
  assert.equal(
    mergedM3.items.some(it => it.id === "m3-steer-1"),
    true,
    "迟到 40 条分页快照不得抹掉末尾已确认引导消息",
  );
  assert.equal(
    mergedM3.items.some(it => it.id === "m3-tool-live"),
    true,
    "迟到 40 条分页快照不得抹掉末尾进行中新工具",
  );
  const midReply = mergedM3.items.find(it => it.id === "m3-fa-mid");
  assert.notEqual(midReply?.remoteHistoryContext, true, "本地原本连续加载的中间回复合并后不应保留 remoteHistoryContext=true");

  // 2) M4：消息编辑原地复用同 turnId 且首帧带步骤时，groupId 必须随重置代数递增；且补回前波步骤时次波 groupId 不漂移
  const tidM4 = "codex:m4-group-id";
  const turnM4 = "turn-m4-edit";
  const stepOneTurn = [
    { id: "m4-u1", type: "userMessage", sentAtMs: 200_000, content: [{ type: "text", text: "初版" }] },
    { id: "m4-c1", type: "commandExecution", command: "ls", status: "completed" },
    { id: "m4-a1", type: "agentMessage", status: "completed", phase: "final_answer", text: "初版完成" },
  ];
  const beforeEdit = viewProjectors.projectTurnsToTranscript([{ id: turnM4, status: "completed", turnStartedAtMs: 200_000, items: stepOneTurn }], {
    backend: "codex",
    threadId: tidM4,
    threadRunning: false,
    nowMs: 202_000,
  });
  const firstGid = beforeEdit.find(x => x.role === "activity")?.activityGroupId;
  msgEditMod.recordEvictedEditTurns(tidM4, [turnM4], turnM4);
  const afterEdit = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: turnM4,
        status: "inProgress",
        turnStartedAtMs: 205_000,
        items: [
          { id: "m4-u1-edited", type: "userMessage", sentAtMs: 205_000, content: [{ type: "text", text: "改版" }] },
          { id: "m4-c1-new", type: "commandExecution", command: "pwd", status: "inProgress" },
        ],
      },
    ],
    { backend: "codex", threadId: tidM4, threadRunning: true, nowMs: 206_000 },
  );
  const editedGid = afterEdit.find(x => x.role === "activity")?.activityGroupId;
  assert.notEqual(editedGid, firstGid, "原地编辑复用同 turnId 后活动组 groupId 必须递增变更，避免 ActivityGroup 折叠态死锁");

  // 多波次：波次 0 初始无步骤只有 context 回复，波次 1 已有步骤；补回波次 0 步骤后波次 1 groupId 必须完全稳定
  const tidWave = "codex:m4-wave-stable";
  const turnWave = "turn-m4-waves";
  const wave2Tail = [
    { id: "mw-c2", type: "commandExecution", command: "echo 2", status: "completed" },
    { id: "mw-a2", type: "agentMessage", status: "completed", phase: "final_answer", text: "波2答" },
  ];
  const projectWaveTurn = items =>
    viewProjectors.projectTurnsToTranscript([{ id: turnWave, status: "completed", turnStartedAtMs: 300_000, items }], {
      backend: "codex",
      threadId: tidWave,
      threadRunning: false,
      nowMs: 305_000,
    });
  const wave2Before = projectWaveTurn([
    { id: "mw-u1", type: "userMessage", sentAtMs: 300_000, remoteHistoryContext: true, content: [{ type: "text", text: "问" }] },
    { id: "mw-a1", type: "agentMessage", status: "completed", phase: "final_answer", remoteHistoryContext: true, text: "波1答" },
    ...wave2Tail,
  ]);
  const wave2GidBefore = wave2Before.find(x => x.role === "activity")?.activityGroupId;
  const wave2After = projectWaveTurn([
    { id: "mw-u1", type: "userMessage", sentAtMs: 300_000, content: [{ type: "text", text: "问" }] },
    { id: "mw-c1", type: "commandExecution", command: "echo 1", status: "completed" },
    { id: "mw-a1", type: "agentMessage", status: "completed", phase: "final_answer", text: "波1答" },
    ...wave2Tail,
  ]);
  const waveActsAfter = wave2After.filter(x => x.role === "activity");
  assert.equal(waveActsAfter.length, 2);
  assert.equal(waveActsAfter[1].activityGroupId, wave2GidBefore, "补回前波步骤后次波 groupId 不得顺移，避免错乱展开态");

  // 3) M2：飞行记录脱敏前拦截嵌套 wslDistribution:"wsl-cc-us" 与真实 sha256 哈希 instanceId
  const uuidTid = "claude-0196a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b";
  const distroFlight = JSON.stringify({
    seq: 1,
    kind: "read",
    atMs: 1000,
    action: "thread",
    threadId: uuidTid,
    req: { threadId: uuidTid },
    res: { thread: { id: uuidTid, wslDistribution: "wsl-cc-us" } },
  });
  assert.throws(() => loadFlightRecordSession(distroFlight), /wsl-cc-us/, "嵌套 wslDistribution=wsl-cc-us 必须在脱敏前直接抛错拒绝");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "elves-wsl-block-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "wsl-environments-cache.json"), JSON.stringify([{ env: { distribution: "wsl-cc-us", user: "devuser" } }]), "utf8");
    const hash24 = crypto
      .createHash("sha256")
      .update(JSON.stringify(["wsl-cc-us", "devuser"]))
      .digest("hex")
      .slice(0, 24);
    const hashedFlight = JSON.stringify({
      seq: 1,
      kind: "event",
      atMs: 1000,
      threadId: uuidTid,
      payload: { method: "thread/status/changed", params: { threadId: uuidTid, thread: { id: uuidTid, instanceId: `claude:wsl:${hash24}` } } },
    });
    assert.throws(
      () => loadFlightRecordSession(hashedFlight, { stateDirs: [tmpDir] }),
      /wsl-cc-us/,
      "真实 sha256 哈希 instanceId 对应的 wsl-cc-us 飞行记录必须被拒绝",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("阶段 3.1 返工回归（R1/R2/R3/R4/R5①/R6）：飞行记录过滤销毁事件与 items 页隔离、loadOlderTurnItems 正确合并、AGY 跨轮 itemId 隔离、空 threadId 禁共享水位与 rollout 拦截 wsl-cc-us", async () => {
  viewProjectors.clearObservedLiveTurnsForTest();

  // R1 + R5①：末尾含 thread/deleted 且同水位混有 scope:"items" 单轮分页读，不得删空会话或覆盖 latestHistoryData
  const r1Tid = "codex:r1-r5-flight";
  const r1Lines = [
    JSON.stringify({
      seq: 1,
      kind: "event",
      atMs: 1000,
      threadId: r1Tid,
      payload: { method: "turn/started", params: { threadId: r1Tid, turn: { id: "t1", status: "inProgress", items: [] } } },
    }),
    JSON.stringify({
      seq: 2,
      kind: "read",
      reqAtMs: 1010,
      atMs: 1015,
      durMs: 5,
      action: "history",
      threadId: r1Tid,
      req: { threadId: r1Tid },
      res: { ok: true, scope: "turns", data: [{ id: "t1", status: "completed", items: [{ id: "u1", type: "userMessage", text: "hi" }] }] },
    }),
    JSON.stringify({
      seq: 3,
      kind: "read",
      reqAtMs: 1020,
      atMs: 1025,
      durMs: 5,
      action: "history",
      threadId: r1Tid,
      req: { threadId: r1Tid, turnId: "t1", itemCursor: "c1" },
      res: { ok: true, scope: "items", turnId: "t1", data: [{ id: "step-old", type: "mcpToolCall", status: "completed" }] },
    }),
    JSON.stringify({ seq: 4, kind: "event", atMs: 1030, threadId: r1Tid, payload: { method: "thread/deleted", params: { threadId: r1Tid } } }),
    JSON.stringify({ seq: 5, kind: "event", atMs: 1035, threadId: r1Tid, payload: { method: "thread/archived", params: { threadId: r1Tid } } }),
  ].join("\n");
  const r1Loaded = loadFlightRecordSession(r1Lines);
  assert.equal(
    r1Loaded.events.some(([, ev]) => ev.method === "thread/deleted" || ev.method === "thread/archived"),
    false,
    "R1: 不得保留 thread/deleted 或 thread/archived 销毁事件",
  );
  assert.equal(r1Loaded.history.data.length, 1, "R5①: latestHistoryData 必须保留主屏 Turn[] 而非被 scope:'items' 覆盖");
  assert.equal(r1Loaded.history.data[0]?.id, "t1", "R5①: latestHistoryData[0] 必须是完整 Turn 记录而非裸 Item");

  // R2：loadOlderTurnItems 消费 codex/reads.rs scope:"items" 的 ThreadTurnItem[] 响应，不抛 TypeError、不把工具插到首条 userMessage 上方、正确合并 context 与更新游标
  const r2Tid = "codex:r2-load-older";
  const r2TurnId = "turn-r2-58";
  const envR2 = await createHarnessTestEnv(r2Tid, "codex", async (url, body) => {
    if (url === "/api/read/history" && body?.turnId === r2TurnId && body?.itemCursor === "cur-page-1") {
      return {
        ok: true,
        scope: "items",
        threadId: r2Tid,
        turnId: r2TurnId,
        itemsComplete: false,
        itemsPageComplete: true,
        itemsNextCursor: "cur-page-2",
        newestSnapshotItemId: "tail-item-1",
        data: [
          { id: "u-0", type: "userMessage", text: "首条提问", content: [{ type: "text", text: "首条提问" }] },
          { id: "old-step-1", type: "mcpToolCall", server: "fastsh", tool: "run", status: "completed" },
          { id: "old-step-2", type: "agentMessage", phase: "commentary", status: "completed", text: "前序说明" },
        ],
      };
    }
    return undefined;
  });
  envR2.threadLiveStore.getState().ingestTurnsPatch(r2Tid, {
    mode: "replace",
    turns: [
      {
        id: r2TurnId,
        status: "completed",
        itemsComplete: false,
        itemsPageComplete: true,
        itemsNextCursor: "cur-page-1",
        itemsView: "summary",
        items: [
          {
            id: "u-0",
            type: "userMessage",
            remoteHistoryContext: true,
            messageMetadata: { turnId: r2TurnId, editable: true },
            content: [{ type: "text", text: "首条提问" }],
          },
          { id: "tail-item-1", type: "mcpToolCall", server: "fastsh", tool: "run", status: "completed" },
          { id: "final-ans", type: "agentMessage", phase: "final_answer", status: "completed", text: "最终答复" },
        ],
      },
    ],
    order: [r2TurnId],
    syncState: "synced",
  });
  const olderRes = await envR2.controller.loadOlderTurnItems(r2Tid, r2TurnId, "cur-page-1");
  assert.equal(olderRes?.ok, true, "R2: loadOlderTurnItems 必须成功返回 ok:true");
  const r2Turn = envR2.threadLiveStore.getState().byThreadId[r2Tid].turns[0];
  assert.deepEqual(
    r2Turn.items.map(it => it.id),
    ["u-0", "old-step-1", "old-step-2", "tail-item-1", "final-ans"],
    "R2: 加载更早步骤必须保持首条提问在最前并插入断层锚点前",
  );
  assert.notEqual(r2Turn.items[0].remoteHistoryContext, true, "R2: 已被本页真实覆盖的 u-0 必须剥离 remoteHistoryContext");
  assert.equal(r2Turn.items[0].messageMetadata?.turnId, r2TurnId, "R2: u-0 合并时必须保留原有 messageMetadata");
  assert.equal(r2Turn.itemsNextCursor, "cur-page-2", "R2: 必须更新 itemsNextCursor 为下一页游标");
  assert.equal(r2Turn.itemsComplete, false, "R2: itemsComplete 必须与响应保持一致");

  // R3：AGY 跨轮复用相同 itemId ("agy-msg-2") 时，按 turnId 精确读取各自轮次正文，禁止新轮覆盖旧轮
  const agyMultiSlice = {
    turns: [
      { id: "agy-turn-1", items: [{ id: "agy-msg-2", type: "agentMessage", text: "第一轮完整正文".repeat(30) }] },
      { id: "agy-turn-2", items: [{ id: "agy-msg-2", type: "agentMessage", text: "第二轮刚起字" }] },
    ],
  };
  assert.equal(
    structureModelMod.readLiveTurnItemDisplayText(agyMultiSlice, "agy-msg-2", "", true, "agy-turn-1"),
    "第一轮完整正文".repeat(30),
    "R3: 指定 turnId='agy-turn-1' 时不得错读到后续轮次同名 agy-msg-2 的短文本",
  );

  // R4：空 threadId 不得向全局水位表读写共享 __anon__::turn-1
  waveLifecycle.sealWaveBoundaryWatermark("", "turn-anon-1", {
    boundaryItemId: "ans-1",
    isReplyBoundary: true,
    replyCompleted: true,
    collapsible: true,
    durationMs: 5000,
    durationAuthoritative: true,
  });
  assert.equal(waveLifecycle.readTurnWaveWatermarks("", "turn-anon-1"), null, "R4: 空 threadId 严禁落入全局共享 __anon__ 水位");

  // R6：Codex rollout 含 wsl-cc-us 路径必须在脱敏前直接抛错拒绝
  const wslRollout = [
    JSON.stringify({ type: "session_meta", payload: { id: "01a2-wsl-forb", cwd: "\\\\wsl.localhost\\wsl-cc-us\\home\\u\\repo" } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] } }),
  ].join("\n");
  assert.throws(() => synthesizeStreamFromCodexRolloutJsonl(wslRollout), /wsl-cc-us/, "R6: 含 wsl-cc-us 的 Codex rollout 必须在脱敏前被拒绝");
  const escapedRollout = [
    '{"type":"session_meta","payload":{"id":"01a2-wsl-esc","cwd":"\\\\\\\\wsl.localhost\\\\\\u0077sl-cc-us\\\\home\\\\u"}}',
    '{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"hi"}]}}',
  ].join("\n");
  assert.throws(() => synthesizeStreamFromCodexRolloutJsonl(escapedRollout), /wsl-cc-us/, "R6: JSON Unicode 转义后的 wsl-cc-us rollout 也必须在解析后拦截");
});

test("AGY 并发子代理流式等待进度：未标 phase/waveCompleted 时零误封口且与冷重载同构", async () => {
  const env = await createHarnessTestEnv("agy-wait-progress-mbt", "antigravity");
  const mon = createActivityLtlMonitor();

  env.bridge.receive({
    method: "turn/started",
    params: { threadId: "agy-wait-progress-mbt", turnId: "t-prog", startedAtMs: 100_000, turn: { id: "t-prog", status: "inProgress", items: [] } },
  });
  env.bridge.receive({
    method: "item/updated",
    params: {
      threadId: "agy-wait-progress-mbt",
      turnId: "t-prog",
      item: { id: "u1", type: "userMessage", sentAtMs: 100_000, content: [{ type: "text", text: "派发子代理" }] },
    },
  });
  env.bridge.receive({
    method: "item/updated",
    params: {
      threadId: "agy-wait-progress-mbt",
      turnId: "t-prog",
      item: { id: "sub-1", type: "collabAgentToolCall", tool: "spawn_agent", status: "inProgress", startedAtMs: 105_000 },
    },
  });
  env.advance(10_000);
  env.bridge.receive({
    method: "item/updated",
    params: {
      threadId: "agy-wait-progress-mbt",
      turnId: "t-prog",
      item: { id: "m-p1", type: "agentMessage", status: "inProgress", startedAtMs: 115_000, text: "子代理仍在执行。" },
    },
  });
  let snap = env.project("P1: 等待进度流式起字", mon);
  assert.equal(snap.acts.length, 1);
  assert.equal(snap.acts[0].activityRunning, true);
  assert.deepEqual(
    snap.projected.filter(it => it.role === "assistant").map(it => it.id),
    [],
    "P1: 子代理运行期间流式等待进度 m-p1 应折入活动组，不得弹出为外部主回复",
  );

  env.bridge.receive({
    method: "item/updated",
    params: {
      threadId: "agy-wait-progress-mbt",
      turnId: "t-prog",
      item: { id: "m-p1", type: "agentMessage", status: "completed", startedAtMs: 115_000, sentAtMs: 115_000, text: "子代理仍在执行。" },
    },
  });
  env.advance(5_000);
  env.bridge.receive({
    method: "item/updated",
    params: {
      threadId: "agy-wait-progress-mbt",
      turnId: "t-prog",
      item: { id: "m-p2", type: "agentMessage", status: "inProgress", startedAtMs: 120_000, text: "收到第一份子代理报告。" },
    },
  });
  snap = env.project("P2: 第 2 条等待进度起字", mon);
  assert.equal(snap.acts.length, 1, "连续等待进度不得拆分出多条用时活动组");
  assert.equal(snap.acts[0].activityRunning, true);
  assert.deepEqual(
    snap.projected.filter(it => it.role === "assistant").map(it => it.id),
    [],
    "P2: 连续等待进度 m-p1/m-p2 在子代理未结束前均不得弹出为主回复",
  );
  assert.equal(waveLifecycle.readTurnWaveWatermarks("agy-wait-progress-mbt", "t-prog")?.size ?? 0, 0);

  env.bridge.receive({
    method: "item/updated",
    params: {
      threadId: "agy-wait-progress-mbt",
      turnId: "t-prog",
      item: { id: "m-p2", type: "agentMessage", status: "completed", startedAtMs: 120_000, sentAtMs: 120_000, text: "收到第一份子代理报告。" },
    },
  });
  env.bridge.receive({
    method: "item/updated",
    params: {
      threadId: "agy-wait-progress-mbt",
      turnId: "t-prog",
      item: { id: "sub-1", type: "collabAgentToolCall", tool: "spawn_agent", status: "completed", startedAtMs: 105_000, completedAtMs: 130_000 },
    },
  });
  env.advance(15_000);
  env.bridge.receive({
    method: "item/updated",
    params: {
      threadId: "agy-wait-progress-mbt",
      turnId: "t-prog",
      item: {
        id: "m-final",
        type: "agentMessage",
        status: "completed",
        phase: "final_answer",
        waveCompleted: true,
        startedAtMs: 135_000,
        sentAtMs: 135_000,
        text: "全部完成。",
      },
    },
  });
  env.bridge.receive({
    method: "turn/completed",
    params: {
      threadId: "agy-wait-progress-mbt",
      turnId: "t-prog",
      completedAtMs: 136_000,
      turn: { id: "t-prog", status: "completed", durationMs: 36_000, items: [] },
    },
  });
  snap = env.project("P3: 终态收口", mon);
  assert.equal(mon.violations.length, 0, `等待进度全链路不得触发 LTL 违例：\n${JSON.stringify(mon.violations, null, 2)}`);
  assert.equal(snap.acts.length, 1, "终态收口必须仅有 1 个折叠用时组");
  assert.equal(snap.acts[0].activityCollapsible, true);
  assert.deepEqual(
    snap.projected.filter(it => it.role === "assistant").map(it => it.id),
    ["m-final"],
    "P3: 终态收口仅保留真正最终答复 m-final",
  );
});

test("AGY 链式多波次被动唤醒不击穿已封口水位，且 waveLifecycleModel 拒绝封口 agyTaskProgress 尾项", () => {
  // 1) waveLifecycleModel.resolveWaveLifecycleDecision：末项为 agyTaskProgress 时严禁写入封口水位（覆盖故障 F）
  waveLifecycle.clearAllWaveWatermarksForTest();
  const decision = waveLifecycle.resolveWaveLifecycleDecision({
    threadId: "agy-wm-guard-thread",
    turn: { id: "t-wm-guard", status: "interrupted", turnCompletedAtMs: 50_000, items: [] },
    turnStatus: "interrupted",
    wasTurnObservedLive: true,
    isLastWave: true,
    waveRunning: false,
    waveStatus: "interrupted",
    waveEntriesRaw: [{ id: "m-prog-only", type: "agentMessage", status: "completed", phase: "commentary", agyTaskProgress: true, text: "等待任务" }],
    finalItem: null,
    finalPhase: undefined,
    candidateDurationMs: 12_000,
  });
  assert.equal(decision.sealedBoundary, null, "agyTaskProgress 尾项不得生成封口边界");
  assert.equal(waveLifecycle.readTurnWaveWatermarks("agy-wm-guard-thread", "t-wm-guard")?.size ?? 0, 0, "agyTaskProgress 尾项不得写入 turnWaveWatermarks");

  // 2) 链式被动唤醒：Wave 0 结束 -> Wave 1 派发 sub-2 并输出 w1-m 后自然收尾封口 -> Wave 2 唤醒首帧不得回弹 Wave 1
  waveLifecycle.clearAllWaveWatermarksForTest();
  viewProjectors.clearObservedLiveTurnsForTest();
  const mon = createActivityLtlMonitor();
  const tid = "agy-chained-passive-mbt";
  const chainedTurn = {
    id: "t-chain",
    status: "completed",
    turnStartedAtMs: 10_000,
    turnCompletedAtMs: 20_000,
    items: [
      { id: "u1", type: "userMessage", sentAtMs: 10_000, content: [{ type: "text", text: "任务" }] },
      {
        id: "w0-m",
        type: "agentMessage",
        status: "completed",
        phase: "final_answer",
        waveCompleted: true,
        waveDurationMs: 10_000,
        sentAtMs: 19_000,
        text: "W0终答",
      },
      { id: "sub-2", type: "collabAgentToolCall", tool: "spawn_agent", status: "inProgress", startedAtMs: 35_000 },
      {
        id: "w1-m",
        type: "agentMessage",
        status: "completed",
        phase: "final_answer",
        waveCompleted: true,
        waveDurationMs: 10_000,
        sentAtMs: 40_000,
        text: "W1阶段报告",
      },
    ],
  };
  const settledProj = viewProjectors.projectTurnsToTranscript([chainedTurn], {
    backend: "antigravity",
    threadId: tid,
    threadRunning: false,
    nowMs: 41_000,
  });
  const settledActs = mon.step("W1 settled", settledProj);
  assert.equal(settledActs.at(-1)?.activityRunning, false);
  assert.equal(settledActs.at(-1)?.activityCollapsible, true);
  assert.deepEqual(
    settledProj.filter(it => it.role === "assistant").map(it => it.id),
    ["w0-m", "w1-m"],
  );

  const wakeProj = viewProjectors.projectTurnsToTranscript([chainedTurn], {
    backend: "antigravity",
    threadId: tid,
    threadRunning: true,
    passiveActiveTurnId: "t-chain",
    passiveStartedAtMs: 80_000,
    nowMs: 81_000,
  });
  mon.step("W2 wake", wakeProj);
  assert.equal(mon.violations.length, 0, `链式被动唤醒严禁击穿 G(settled -> G settled)：\n${JSON.stringify(mon.violations, null, 2)}`);
  assert.deepEqual(
    wakeProj.filter(it => it.role === "assistant").map(it => it.id),
    ["w0-m", "w1-m"],
    "Wave 2 唤醒首帧必须完整保留已封口的 w0-m 与 w1-m",
  );
});
