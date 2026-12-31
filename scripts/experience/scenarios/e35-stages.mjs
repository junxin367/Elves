// E35 两阶段模拟执行器（供 scripts/experience/scenarios/e35.mjs 静态导入，保持各文件与单函数均 < 300 行）。

import { waitForPageCondition } from "../../harness-browser-cdp.mjs";
import { sleep } from "../probe.mjs";
import { clickElement } from "../replay.mjs";
import {
  STEER_ALPHA_CID,
  STEER_ALPHA_TEXT,
  STEER_BETA_CID,
  STEER_BETA_TEXT,
  TARGET_THREAD_ID,
  TURN1_FINAL_TEXT,
  TURN1_INIT_TEXT,
  buildPartialTurn1Snapshot,
  findSunkSteersBelowAnchor,
  inspectTranscriptRows,
  syncMockQueue,
  waitTwoFrames,
} from "./e35-helpers.mjs";

function setMockThreadRunningState(mock, threadId, isRunning) {
  const snapshot = mock.getState();
  const prevThread = snapshot.threads[threadId];
  if (!prevThread) return;
  const nextStatus = isRunning ? { type: "active", activeFlags: [] } : { type: "idle" };
  const nextPriority = { ...prevThread.priority, active: isRunning, attentionState: isRunning ? "active" : "idle" };
  mock.setState({ threads: { ...snapshot.threads, [threadId]: { ...prevThread, status: nextStatus, priority: nextPriority } } });
}

async function emitCodexItem(mock, threadId, turnId, item) {
  mock.pushEvent({ method: "item/started", params: { threadId, turnId, item: { ...item, status: "inProgress" } } });
  mock.pushEvent({ method: "item/completed", params: { threadId, turnId, item: { ...item, status: "completed" } } });
}

async function playSimpleCodexTurn({ mock, cdp, threadId, turn, onHistoryReady }) {
  const [userItem, answerItem] = turn.items;
  setMockThreadRunningState(mock, threadId, true);
  mock.pushEvent({ method: "thread/status/changed", params: { threadId, status: { type: "active", activeFlags: [] } } });
  mock.pushEvent({
    method: "turn/started",
    params: { threadId, turnId: turn.id, turn: { id: turn.id, turnSeq: turn.turnSeq, status: "inProgress", items: [] } },
  });
  await emitCodexItem(mock, threadId, turn.id, userItem);
  mock.pushEvent({
    method: "item/started",
    params: { threadId, turnId: turn.id, item: { id: answerItem.id, type: "agentMessage", phase: "final_answer", text: "" } },
  });
  mock.pushEvent({ method: "item/agentMessage/delta", params: { threadId, turnId: turn.id, itemId: answerItem.id, delta: answerItem.text, textOffset: 0 } });
  mock.pushEvent({ method: "item/completed", params: { threadId, turnId: turn.id, item: answerItem } });
  onHistoryReady();
  setMockThreadRunningState(mock, threadId, false);
  mock.pushEvent({
    method: "turn/completed",
    params: { threadId, turnId: turn.id, turn: { id: turn.id, turnSeq: turn.turnSeq, status: "completed", itemsView: "summary", items: [answerItem] } },
  });
  mock.pushEvent({ method: "thread/status/changed", params: { threadId, status: { type: "idle" } } });
  await waitTwoFrames(cdp);
}

export async function runStage1WithTwoSteers({ app, rowSelector, state }) {
  const { mock, cdp } = app;
  const turnId = "e35-turn-1";
  const initUser = { id: "e35-u-1", type: "userMessage", content: [{ type: "text", text: TURN1_INIT_TEXT }] };
  const preCmd = { id: "e35-cmd-pre-1", type: "commandExecution", command: "echo pre-check-1", aggregatedOutput: "pre-check-1\n", exitCode: 0, durationMs: 40 };
  const steerAlphaNative = { id: "e35-u-s1", type: "userMessage", clientId: STEER_ALPHA_CID, content: [{ type: "text", text: STEER_ALPHA_TEXT }] };
  const midCmd = { id: "e35-cmd-mid-1", type: "commandExecution", command: "echo mid-check-1", aggregatedOutput: "mid-check-1\n", exitCode: 0, durationMs: 40 };
  const steerBetaNative = { id: "e35-u-s2", type: "userMessage", clientId: STEER_BETA_CID, content: [{ type: "text", text: STEER_BETA_TEXT }] };
  const liveItems = [];
  const syncLiveTurn1 = () => {
    state.liveTurn1 = { id: turnId, turnSeq: 1, status: "inProgress", items: structuredClone(liveItems) };
  };
  const queuedAlpha = {
    id: "e35-q-s1",
    clientUserMessageId: STEER_ALPHA_CID,
    prompt: STEER_ALPHA_TEXT,
    text: STEER_ALPHA_TEXT,
    createdAtMs: 1797400001000,
    submission: { status: "queued" },
  };
  const queuedBeta = {
    id: "e35-q-s2",
    clientUserMessageId: STEER_BETA_CID,
    prompt: STEER_BETA_TEXT,
    text: STEER_BETA_TEXT,
    createdAtMs: 1797400002000,
    submission: { status: "queued" },
  };

  state.stage = "turn1_running";
  setMockThreadRunningState(mock, TARGET_THREAD_ID, true);
  mock.pushEvent({ method: "thread/status/changed", params: { threadId: TARGET_THREAD_ID, status: { type: "active", activeFlags: [] } } });
  mock.pushEvent({ method: "turn/started", params: { threadId: TARGET_THREAD_ID, turnId, turn: { id: turnId, turnSeq: 1, status: "inProgress", items: [] } } });
  liveItems.push(initUser, { ...preCmd, status: "completed" });
  syncLiveTurn1();
  await emitCodexItem(mock, TARGET_THREAD_ID, turnId, initUser);
  await emitCodexItem(mock, TARGET_THREAD_ID, turnId, preCmd);
  syncMockQueue(mock, TARGET_THREAD_ID, [queuedAlpha, queuedBeta], 1);
  mock.pushEvent({
    method: "thread/queue/changed",
    params: { threadId: TARGET_THREAD_ID, queuedMessages: [queuedAlpha, queuedBeta], queueEpoch: "parity-q-1", queueRevision: 1 },
  });

  await waitForPageCondition(cdp, `document.querySelectorAll('[data-role="queued-steer-btn"]').length >= 2`, { timeoutMs: 8000, intervalMs: 40 });
  await clickElement(cdp, ['[data-role="queued-steer-btn"]']);
  await waitForPageCondition(
    cdp,
    `(() => { const p = document.querySelector('.conversation-pane[data-pane-kind="main"][data-thread-id=${JSON.stringify(TARGET_THREAD_ID)}]'); return [...(p?.querySelectorAll(${JSON.stringify(rowSelector)}) ?? [])].some(el => (el.innerText || "").includes("【引导甲】")); })()`,
    { timeoutMs: 4000, intervalMs: 40 },
  ).catch(() => {});
  liveItems.push(steerAlphaNative, { ...midCmd, status: "completed" });
  syncLiveTurn1();
  await emitCodexItem(mock, TARGET_THREAD_ID, turnId, steerAlphaNative);
  await emitCodexItem(mock, TARGET_THREAD_ID, turnId, midCmd);
  await waitTwoFrames(cdp);

  await waitForPageCondition(cdp, `document.querySelectorAll('[data-role="queued-steer-btn"]').length >= 1`, { timeoutMs: 8000, intervalMs: 40 });
  await clickElement(cdp, ['[data-role="queued-steer-btn"]']);
  await waitForPageCondition(
    cdp,
    `(() => { const p = document.querySelector('.conversation-pane[data-pane-kind="main"][data-thread-id=${JSON.stringify(TARGET_THREAD_ID)}]'); return [...(p?.querySelectorAll(${JSON.stringify(rowSelector)}) ?? [])].some(el => (el.innerText || "").includes("【引导乙】")); })()`,
    { timeoutMs: 4000, intervalMs: 40 },
  ).catch(() => {});
  liveItems.push(steerBetaNative);
  syncLiveTurn1();
  await emitCodexItem(mock, TARGET_THREAD_ID, turnId, steerBetaNative);
  await waitTwoFrames(cdp);

  const midCheck = await inspectTranscriptRows(cdp, { rowSelector, scrollTo: "bottom" });
  const sawAlphaRunning = midCheck.rows.some(r => r.isUser && r.text.includes("【引导甲】"));
  const sawBetaRunning = midCheck.rows.some(r => r.isUser && r.text.includes("【引导乙】"));

  for (let step = 1; step <= 42; step += 1) {
    const cmd = {
      id: `e35-cmd-tail-${String(step).padStart(2, "0")}`,
      type: "commandExecution",
      command: `echo diag-step-${step}`,
      aggregatedOutput: `step-${step}\n`,
      exitCode: 0,
      durationMs: 25,
    };
    liveItems.push({ ...cmd, status: "completed" });
    await emitCodexItem(mock, TARGET_THREAD_ID, turnId, cmd);
  }
  const final1 = { id: "e35-a-1", type: "agentMessage", status: "completed", phase: "final_answer", text: TURN1_FINAL_TEXT };
  liveItems.push(final1);
  mock.pushEvent({
    method: "item/started",
    params: { threadId: TARGET_THREAD_ID, turnId, item: { id: final1.id, type: "agentMessage", phase: "final_answer", text: "" } },
  });
  mock.pushEvent({
    method: "item/agentMessage/delta",
    params: { threadId: TARGET_THREAD_ID, turnId, itemId: final1.id, delta: TURN1_FINAL_TEXT, textOffset: 0 },
  });
  mock.pushEvent({ method: "item/completed", params: { threadId: TARGET_THREAD_ID, turnId, item: final1 } });

  state.partialTurn1 = buildPartialTurn1Snapshot(liveItems);
  state.stage = "turn1_done";
  state.maxTurnSeq = 1;
  setMockThreadRunningState(mock, TARGET_THREAD_ID, false);
  mock.pushEvent({
    method: "turn/completed",
    params: { threadId: TARGET_THREAD_ID, turnId, turn: { id: turnId, turnSeq: 1, status: "completed", itemsView: "summary", items: [final1] } },
  });
  mock.pushEvent({ method: "thread/status/changed", params: { threadId: TARGET_THREAD_ID, status: { type: "idle" } } });

  const deadline = performance.now() + 6000;
  while (performance.now() < deadline && state.partialHistoryReads < 1) await sleep(50);
  await sleep(300);
  await waitTwoFrames(cdp);
  return { sawAlphaRunning, sawBetaRunning };
}

export async function runStage2SlideAndJump({ mock, cdp, rowSelector, state, turns }) {
  for (const [seq, turn, stage] of [
    [2, turns.turn2, "turn2_done"],
    [3, turns.turn3, "turn3_done"],
  ]) {
    await playSimpleCodexTurn({
      mock,
      cdp,
      threadId: TARGET_THREAD_ID,
      turn,
      onHistoryReady: () => {
        state.stage = stage;
        state.maxTurnSeq = seq;
      },
    });
    await sleep(220);
  }
  state.blockOlderCursorLoad = true;
  await playSimpleCodexTurn({
    mock,
    cdp,
    threadId: TARGET_THREAD_ID,
    turn: turns.turn4,
    onHistoryReady: () => {
      state.stage = "turn4_done";
      state.maxTurnSeq = 4;
    },
  });
  const slideDeadline = performance.now() + 6000;
  while (performance.now() < slideDeadline && state.slideHistoryReads < 1) await sleep(50);
  await sleep(350);
  await waitTwoFrames(cdp);

  const stage2aBottomSnap = await inspectTranscriptRows(cdp, { rowSelector, scrollTo: "bottom" });
  const stage2aSunk = findSunkSteersBelowAnchor(stage2aBottomSnap.rows, "【第四轮终答】");
  const stage2aTopSnap = await inspectTranscriptRows(cdp, { rowSelector, scrollTo: "top" });
  const hasLoadedTurn1AtTop = stage2aTopSnap.rows.some(
    r =>
      r.turnId === "e35-turn-1" && (r.text.includes("【首问】") || r.text.includes("【首轮终答】") || r.text.includes("diag-step") || r.text.includes("用时")),
  );
  state.blockOlderCursorLoad = false;

  await waitForPageCondition(cdp, `document.querySelectorAll('[data-role="user-msg-nav-tick"]').length >= 5`, { timeoutMs: 8000, intervalMs: 60 }).catch(
    () => {},
  );
  const navReady = await cdp.eval(`(() => {
    const ticks = [...document.querySelectorAll('[data-role="user-msg-nav-tick"]')];
    return { count: ticks.length, firstLoaded: ticks[0]?.getAttribute("data-loaded") ?? null };
  })()`);
  let stage2bSnap = { ok: false, rows: [], totalRows: 0 };
  let stage2bSunk = { anchorFound: false, sunk: [] };
  if (navReady.count >= 5 && navReady.firstLoaded === "false") {
    await cdp.eval(`(() => { document.querySelectorAll('[data-role="user-msg-nav-tick"]')[0]?.click(); return 1; })()`);
    await waitForPageCondition(
      cdp,
      `(() => { const t = [...document.querySelectorAll('[data-role="user-msg-nav-tick"]')]; return t.length >= 5 && t.at(-1)?.getAttribute("data-loaded") === "false"; })()`,
      { timeoutMs: 6000, intervalMs: 50 },
    ).catch(() => {});
    await sleep(180);
    await cdp.eval(`(() => { const t = [...document.querySelectorAll('[data-role="user-msg-nav-tick"]')]; t.at(-1)?.click(); return 1; })()`);
    await waitForPageCondition(
      cdp,
      `(() => { const p = document.querySelector('.conversation-pane[data-pane-kind="main"][data-thread-id=${JSON.stringify(TARGET_THREAD_ID)}]'); return [...(p?.querySelectorAll(${JSON.stringify(rowSelector)}) ?? [])].some(el => (el.innerText || "").includes("【第四轮终答】")); })()`,
      { timeoutMs: 6000, intervalMs: 50 },
    ).catch(() => {});
    await sleep(300);
    await waitTwoFrames(cdp);
    stage2bSnap = await inspectTranscriptRows(cdp, { rowSelector, scrollTo: "bottom" });
    stage2bSunk = findSunkSteersBelowAnchor(stage2bSnap.rows, "【第四轮终答】");
  }
  return { stage2aBottomSnap, stage2aTopSnap, stage2aSunk, hasLoadedTurn1AtTop, navReady, stage2bSnap, stage2bSunk };
}
