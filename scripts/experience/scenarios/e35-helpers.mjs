// E35 共享夹具、DOM 检视与模拟读写接口辅助（供 e35.mjs 与 e35-stages.mjs 静态导入，保持各文件与单函数均 < 300 行）。

export const TARGET_THREAD_ID = "th-conv-rich";
export const EVICT_THREAD_IDS = ["th-tools", "th-queued", "th-approvals", "th-beta-1"];
export const DEFAULT_ROW_SELECTOR = '[data-role="virtual-transcript-list"] > [data-index]';

export const STEER_ALPHA_CID = "e35-cid-steer-alpha";
export const STEER_BETA_CID = "e35-cid-steer-beta";
export const STEER_ALPHA_TEXT = "【引导甲】补充检查单轮分页边界";
export const STEER_BETA_TEXT = "【引导乙】补充检查跨轮滑出窗口";
export const TURN1_INIT_TEXT = "【首问】请执行 40 余步诊断并给出首轮终答";
export const TURN1_FINAL_TEXT = "【首轮终答】第一轮 42 步诊断全部完成。";
export const TURN4_FINAL_TEXT = "【第四轮终答】第四轮复核全部完成。";

export const buildTurn0Archived = () => ({
  id: "e35-turn-0",
  turnSeq: 0,
  status: "completed",
  itemsComplete: true,
  items: [
    { id: "e35-u-0", type: "userMessage", content: [{ type: "text", text: "【更早历史】第 0 轮前置归档提问" }] },
    { id: "e35-a-0", type: "agentMessage", status: "completed", phase: "final_answer", text: "【更早历史回复】第 0 轮归档结论。" },
  ],
});

export const buildSimpleTurn = (seq, promptText, answerText) => ({
  id: `e35-turn-${seq}`,
  turnSeq: seq,
  status: "completed",
  itemsComplete: true,
  items: [
    { id: `e35-u-${seq}`, type: "userMessage", content: [{ type: "text", text: promptText }] },
    { id: `e35-a-${seq}`, type: "agentMessage", status: "completed", phase: "final_answer", text: answerText },
  ],
});

export const buildPartialTurn1Snapshot = fullTurn1Items => ({
  id: "e35-turn-1",
  turnSeq: 1,
  status: "completed",
  itemsPageComplete: true,
  itemsComplete: false,
  itemsNextCursor: "e35-cur-turn1-mid",
  items: [{ ...structuredClone(fullTurn1Items[0]), remoteHistoryContext: true }, ...structuredClone(fullTurn1Items.slice(-40))],
});

export function buildTurnIndexPayload(maxSeq) {
  const all = [
    { turnId: "e35-turn-0", turnSeq: 0, userPreview: "【更早历史】第 0 轮前置归档提问", replyPreview: "【更早历史回复】第 0 轮归档结论。" },
    { turnId: "e35-turn-1", turnSeq: 1, userPreview: TURN1_INIT_TEXT, replyPreview: TURN1_FINAL_TEXT },
    { turnId: "e35-turn-2", turnSeq: 2, userPreview: "【第二轮】确认历史分页状态", replyPreview: "【第二轮终答】第二轮已完成。" },
    { turnId: "e35-turn-3", turnSeq: 3, userPreview: "【第三轮】确认窗口滚动状态", replyPreview: "【第三轮终答】第三轮已完成。" },
    { turnId: "e35-turn-4", turnSeq: 4, userPreview: "【第四轮】确认跨轮滑出状态", replyPreview: TURN4_FINAL_TEXT },
  ];
  return { ok: true, turns: all.filter(entry => entry.turnSeq <= maxSeq) };
}

export const waitTwoFrames = cdp => cdp.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");

export async function inspectTranscriptRows(cdp, { rowSelector, scrollTo = "bottom" }) {
  return cdp.eval(`(async () => {
    const pane = document.querySelector('.conversation-pane[data-pane-kind="main"][data-thread-id=${JSON.stringify(TARGET_THREAD_ID)}]');
    const scroller = pane?.querySelector('[role="log"]');
    if (!pane || !scroller) return { ok: false, rows: [], totalRows: 0 };
    if (${JSON.stringify(scrollTo)} === "bottom") scroller.scrollTop = scroller.scrollHeight;
    else if (${JSON.stringify(scrollTo)} === "top") scroller.scrollTop = 0;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const rows = [...pane.querySelectorAll(${JSON.stringify(rowSelector)})]
      .map(el => {
        const rect = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        const shown = rect.height > 0 && st.display !== "none" && st.visibility !== "hidden" && Number(st.opacity) > 0.05;
        const userEl = el.querySelector(".user-bubble") || (el.getAttribute("data-message-role") === "user" ? el : null);
        const rawIndex = Number(el.getAttribute("data-index"));
        const text = (userEl ? userEl.innerText : el.innerText || "").replace(/\\s+/g, " ").trim();
        return {
          shown,
          index: Number.isFinite(rawIndex) ? rawIndex : -1,
          turnId: el.getAttribute("data-turn-id") || el.querySelector("[data-turn-id]")?.getAttribute("data-turn-id") || "",
          rowId: el.getAttribute("data-row-id") || el.getAttribute("data-item-id") || "",
          isUser: Boolean(userEl),
          text: text.slice(0, 120),
        };
      })
      .filter(r => r.shown)
      .sort((a, b) => a.index - b.index);
    return { ok: true, rows, totalRows: rows.length };
  })()`);
}

export function findSunkSteersBelowAnchor(rows, anchorNeedle) {
  const anchorIdx = rows.findIndex(r => !r.isUser && r.text.includes(anchorNeedle));
  if (anchorIdx < 0) return { anchorFound: false, sunk: [] };
  const sunk = rows.slice(anchorIdx + 1).filter(r => r.isUser && (r.text.includes("【引导甲】") || r.text.includes("【引导乙】")));
  return { anchorFound: true, sunk };
}

export function syncMockQueue(mock, threadId, queuedMessages, queueRevision) {
  const s = mock.getState();
  mock.setState({
    queuesByThread: {
      ...s.queuesByThread,
      [threadId]: { queuedMessages: structuredClone(queuedMessages), queuedEdits: [], queueEpoch: "parity-q-1", queueRevision },
    },
  });
}

export function installSteerActionHandler(mock, state) {
  mock.setActionHandler(async (pathname, body, { receiptId }) => {
    if (pathname !== "/api/action/steerQueued") return null;
    const msgId = String(body?.messageId || "");
    const isAlpha = msgId === "e35-q-s1";
    const cid = isAlpha ? STEER_ALPHA_CID : STEER_BETA_CID;
    const remaining = isAlpha
      ? [
          {
            id: "e35-q-s2",
            clientUserMessageId: STEER_BETA_CID,
            prompt: STEER_BETA_TEXT,
            text: STEER_BETA_TEXT,
            createdAtMs: 1797400002000,
            submission: { status: "queued" },
          },
        ]
      : [];
    state.steerReceipts += 1;
    const rev = isAlpha ? 2 : 3;
    syncMockQueue(mock, TARGET_THREAD_ID, remaining, rev);
    mock.pushEvent({
      method: "thread/queue/changed",
      params: { threadId: TARGET_THREAD_ID, queuedMessages: remaining, queueEpoch: "parity-q-1", queueRevision: rev },
    });
    return {
      status: 200,
      data: {
        requestId: receiptId,
        state: "completed",
        result: {
          ok: true,
          threadId: TARGET_THREAD_ID,
          turnId: "e35-turn-1",
          messageId: msgId,
          clientUserMessageId: cid,
          deliveryState: "accepted",
          pendingSteering: true,
          queueEpoch: "parity-q-1",
          queueRevision: rev,
          queuedMessages: remaining,
        },
      },
    };
  });
}

export function createE35ReadOverrideHandler(state, { turn0, turn2, turn3, turn4 }) {
  return async (action, body) => {
    const tid = String(body?.threadId || "");
    if (tid !== TARGET_THREAD_ID) return null;
    if (action === "history") {
      const cursor = typeof body?.cursor === "string" && body.cursor ? body.cursor : null;
      if (state.stage === "init") return { status: 200, data: { threadId: tid, data: [], nextCursor: null, totalTurns: 0 } };
      if (state.stage === "turn1_running" && state.liveTurn1) {
        return { status: 200, data: { threadId: tid, data: [structuredClone(state.liveTurn1)], nextCursor: null, totalTurns: 1 } };
      }
      if ((state.stage === "turn1_done" || state.stage === "turn1_evicted_cold") && state.partialTurn1) {
        state.partialHistoryReads += 1;
        return { status: 200, data: { threadId: tid, data: [structuredClone(state.partialTurn1)], nextCursor: "e35-cur-before-t1", totalTurns: 2 } };
      }
      if (state.stage === "turn2_done" && state.partialTurn1) {
        return { status: 200, data: { threadId: tid, data: [turn2, structuredClone(state.partialTurn1)], nextCursor: "e35-cur-before-t1", totalTurns: 3 } };
      }
      if (state.stage === "turn3_done" && state.partialTurn1) {
        return {
          status: 200,
          data: { threadId: tid, data: [turn3, turn2, structuredClone(state.partialTurn1)], nextCursor: "e35-cur-before-t1", totalTurns: 4 },
        };
      }
      if (state.stage === "turn4_done") {
        if (cursor) {
          if (state.blockOlderCursorLoad) return { status: 200, data: { threadId: tid, data: [], nextCursor: null, totalTurns: 5 } };
          return { status: 200, data: { threadId: tid, data: [structuredClone(state.partialTurn1), turn0], nextCursor: null, totalTurns: 5 } };
        }
        state.slideHistoryReads += 1;
        return { status: 200, data: { threadId: tid, data: [turn4, turn3, turn2], nextCursor: "e35-cur-before-t2", totalTurns: 5 } };
      }
      return null;
    }
    if (action === "turnIndex") return { status: 200, data: buildTurnIndexPayload(state.maxTurnSeq) };
    if (action === "turnsAround") {
      const reqTurnId = String(body?.turnId || "");
      const reqSeq = typeof body?.turnSeq === "number" ? body.turnSeq : null;
      if (reqTurnId === "e35-turn-0" || reqSeq === 0) {
        state.turnsAroundToTurn0 += 1;
        return {
          status: 200,
          data: { ok: true, turns: [turn0], anchorTurnId: "e35-turn-0", anchorTurnSeq: 0, olderCursor: null, hasOlder: false, hasNewer: true, totalTurns: 5 },
        };
      }
      if (reqTurnId === "e35-turn-4" || reqSeq === 4) {
        state.turnsAroundToTurn4 += 1;
        return {
          status: 200,
          data: {
            ok: true,
            turns: [turn2, turn3, turn4],
            anchorTurnId: "e35-turn-4",
            anchorTurnSeq: 4,
            olderCursor: "e35-cur-before-t2",
            hasOlder: true,
            hasNewer: false,
            totalTurns: 5,
          },
        };
      }
      return null;
    }
    return null;
  };
}
