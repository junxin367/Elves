// E8：依次打开 4 个会话，其中一个翻到中间：后台 3 个会话无参与排版的元素，切回后阅读位置不变。
// E23（switch）：复用 E8 打开与切回会话的逐帧记录（每次从点击起 900ms）。
// E23（new-delete）：接在 E8 后面执行“点新建会话 → 点回原会话 → 删除当前会话”，校验不闪回、稳定与彻底移除。

import { makeCheckResult, round1, sleep } from "../probe.mjs";
import {
  DEFAULT_FIXTURES_DIR,
  buildHistory,
  clickElement,
  loadRecording,
  openWorkspaceApp,
  playPreparedRecording,
  prepareRecording,
  readActiveThreadId,
  resolveFixturePath,
} from "../replay.mjs";
import { finishE27AfterFinishedSwitch } from "./e27.mjs";

const THREAD_IDS = ["th-conv-rich", "th-tools", "th-queued", "th-approvals"];
const E27_EXTRA_THREADS = ["th-error", "th-stream-code"];
const OBSERVE_MS = 900;

function medianAbsRowMove(prevRows, curRows) {
  if (!Array.isArray(prevRows) || !Array.isArray(curRows) || !prevRows.length || !curRows.length) return 0;
  const prevMap = new Map(prevRows.map(r => [r[0], r]));
  const moves = [];
  for (const r of curRows) {
    const old = prevMap.get(r[0]);
    if (old && Math.abs(old[2] - r[2]) < 0.6) {
      moves.push(Math.abs(r[1] - old[1]));
    }
  }
  if (!moves.length) return 0;
  moves.sort((a, b) => a - b);
  return moves[Math.floor(moves.length / 2)];
}

function splitObserveFrames(frames, clickedAt) {
  const preFrames = frames.filter(f => (f.now ?? f.t) <= clickedAt && f.view);
  const segFrames = frames.filter(f => {
    const t = f.now ?? f.t;
    return t >= clickedAt && t <= clickedAt + OBSERVE_MS && f.view;
  });
  return { preFrames, segFrames };
}

function collectRowIds(frames, predicate) {
  const ids = new Set();
  for (const f of frames) {
    if (!predicate(f.view)) continue;
    for (const r of f.view?.rows || []) {
      if (typeof r?.[0] === "string" && r[0]) ids.add(r[0]);
    }
  }
  return ids;
}

function collectHistoryRowSpec(turns) {
  const rowIds = new Set();
  const turnPrefixes = [];
  for (const turn of turns || []) {
    if (typeof turn?.id === "string" && turn.id) {
      rowIds.add(turn.id);
      turnPrefixes.push(`${turn.id}-`);
    }
    for (const item of turn?.items || []) {
      if (typeof item?.id === "string" && item.id) rowIds.add(item.id);
    }
  }
  return { rowIds, turnPrefixes };
}

function hasOverlapRowIds(rows, oldRowIds, oldTurnPrefixes = []) {
  if ((!oldRowIds.size && !oldTurnPrefixes.length) || !Array.isArray(rows)) return false;
  return rows.some(r => {
    const id = r?.[0];
    if (typeof id !== "string" || !id) return false;
    return oldRowIds.has(id) || oldTurnPrefixes.some(prefix => id.startsWith(prefix));
  });
}

/** 分析一次会话切换（fromId → toId）从点击起 900ms 内的逐帧表现。 */
export function analyzeSwitchSegment({ label, fromId, toId, isColdOpen, clickedAt, frames, activeThread, knownOldRowIds = null, knownOldTurnPrefixes = null }) {
  const { preFrames, segFrames } = splitObserveFrames(frames, clickedAt);
  const startVisible = preFrames.some(f => f.view.thread === fromId && f.view.hasContent);
  // G4/H1/R3 用户要求：从实际页面采样的点击前旧会话行核对 DOM 行编号存在性（防 data-row-id 丢失静默失效），
  // 同时并入旧会话全量历史行编号与轮次前缀，覆盖上翻到中间时切会话闪出旧会话首/尾行的场景。
  const measuredPreRowIds = collectRowIds(preFrames, v => Boolean(v && v.paneVisible && v.hasContent && v.thread === fromId));
  const oldRowIds = new Set(measuredPreRowIds);
  if (knownOldRowIds) {
    for (const id of knownOldRowIds) {
      if (typeof id === "string" && id) oldRowIds.add(id);
    }
  }
  const oldTurnPrefixes = Array.isArray(knownOldTurnPrefixes) ? knownOldTurnPrefixes.filter(Boolean) : [];
  const classify = v => {
    if (!v || !v.paneVisible || !v.hasContent) return "blank";
    if (v.thread === toId) {
      if (hasOverlapRowIds(v.rows, oldRowIds, oldTurnPrefixes)) return "stale-old";
      return "new";
    }
    if (v.thread === fromId) return "old";
    return "other";
  };
  const states = segFrames.map(f => classify(f.view));
  const firstNewIdx = states.indexOf("new");
  const lastSampleT = segFrames.at(-1) ? (segFrames.at(-1).now ?? segFrames.at(-1).t) : 0;
  const endVisible = segFrames.some((f, idx) => (f.now ?? f.t) >= lastSampleT - 150 && states[idx] === "new");
  const measuredEndRowIds = collectRowIds(
    segFrames.filter((f, idx) => (f.now ?? f.t) >= lastSampleT - 150 && states[idx] === "new"),
    v => Boolean(v && v.paneVisible && v.hasContent),
  );

  let blankBeforeNewFrames = 0;
  let postNewBlankFrames = 0;
  let flashbackCount = 0;
  let leftOld = false;
  let sawNew = false;
  let firstBlankBeforeNewT = null;
  let maxMoveAfterNewPx = 0;
  let maxDimFadeChars = 0;
  let prevNewRows = null;

  for (let i = 0; i < segFrames.length; i += 1) {
    const st = states[i];
    const t = segFrames[i].now ?? segFrames[i].t;
    if (st !== "old") leftOld = true;
    if (st === "new") {
      const dimFade = Number(segFrames[i].view?.dimFadeChars ?? 0);
      if (dimFade > maxDimFadeChars) maxDimFadeChars = dimFade;
      if (prevNewRows) {
        const mv = medianAbsRowMove(prevNewRows, segFrames[i].view.rows);
        if (mv > maxMoveAfterNewPx) maxMoveAfterNewPx = mv;
      }
      prevNewRows = segFrames[i].view.rows;
      sawNew = true;
    } else {
      prevNewRows = null;
      if (st === "blank") {
        if (!sawNew) {
          blankBeforeNewFrames += 1;
          if (firstBlankBeforeNewT === null) firstBlankBeforeNewT = t;
        } else {
          postNewBlankFrames += 1;
        }
      } else if (st === "old" && leftOld) {
        flashbackCount += 1;
      } else if (st === "stale-old") {
        // G4：顶栏会话编号已换为目标会话，但正文行与点击前旧会话行重合，判定为旧内容残留/闪回
        flashbackCount += 1;
      } else if (st === "other") {
        // P6 ② 修复：切换途中无论目标是否已出现，闪出任何第三者无关会话均计为闪回
        flashbackCount += 1;
      }
    }
  }

  let coldBlankMs = 0;
  if (isColdOpen && blankBeforeNewFrames > 0 && firstNewIdx >= 0 && firstBlankBeforeNewT !== null) {
    const firstNewT = segFrames[firstNewIdx].now ?? segFrames[firstNewIdx].t;
    coldBlankMs = Math.max(17, Math.round(firstNewT - firstBlankBeforeNewT));
  }

  return {
    label,
    fromId,
    toId,
    isColdOpen,
    frameCount: segFrames.length,
    startVisible,
    endVisible,
    hasPreRowIds: measuredPreRowIds.size > 0,
    hasEndRowIds: measuredEndRowIds.size > 0,
    activeThread,
    activeOk: activeThread === toId,
    blankTotalFrames: blankBeforeNewFrames + postNewBlankFrames,
    blankBeforeNewFrames,
    postNewBlankFrames,
    coldBlankMs,
    flashbackCount,
    maxDimFadeChars,
    maxMoveAfterNewPx: round1(maxMoveAfterNewPx),
  };
}

/** 分析 new-delete 的单一步骤（新建会话 / 点回原会话 / 删除当前会话）。 */
export function analyzeNewDeleteStep({
  label,
  expectedStart,
  expectedEnd,
  deletedThreadId = null,
  clickedAt,
  frames,
  activeThread,
  knownOldRowIds = null,
  knownOldTurnPrefixes = null,
}) {
  const { preFrames, segFrames } = splitObserveFrames(frames, clickedAt);

  const matchTarget = (v, target) => {
    if (!v || !v.paneVisible || !v.hasContent) return false;
    if (target.kind === "conversation") return v.thread === target.threadId;
    if (target.kind === "new-chat") return v.viewKind === "new-chat" && v.thread === "";
    if (target.kind === "not-deleted") return v.thread !== target.deletedId && (v.viewKind === "new-chat" || v.viewKind === "conversation");
    return false;
  };

  // G4/H1/R3 用户要求：起点为会话时从页面实采行编号（用于 H1 缺失校验）并并入旧会话全量行编号与轮次前缀，
  // 目标会话编号对上后若行编号与旧会话重合，按旧内容计闪回。
  const measuredPreRowIds = expectedStart.kind === "conversation" ? collectRowIds(preFrames, v => matchTarget(v, expectedStart)) : new Set();
  const oldRowIds = new Set(measuredPreRowIds);
  if (expectedStart.kind === "conversation" && knownOldRowIds) {
    for (const id of knownOldRowIds) {
      if (typeof id === "string" && id) oldRowIds.add(id);
    }
  }
  const oldTurnPrefixes = expectedStart.kind === "conversation" && Array.isArray(knownOldTurnPrefixes) ? knownOldTurnPrefixes.filter(Boolean) : [];

  // P6 ③ 修复：删除步骤锁定首个出现的非被删目标视图身份，防止删后在多个剩余会话/新建页间乱跳被全归为 "new"
  let lockedEndKey = null;
  const classify = v => {
    if (!v || !v.paneVisible) return "blank";
    if (deletedThreadId && v.thread === deletedThreadId && v.hasContent) return "old";
    if (matchTarget(v, expectedEnd)) {
      if (v.viewKind === "conversation" && hasOverlapRowIds(v.rows, oldRowIds, oldTurnPrefixes)) {
        return "stale-old";
      }
      if (expectedEnd.kind === "not-deleted") {
        const key = `${v.viewKind}:${v.thread}`;
        if (lockedEndKey === null) lockedEndKey = key;
        else if (key !== lockedEndKey) return "other";
      }
      return "new";
    }
    if (matchTarget(v, expectedStart)) return "old";
    if (!v.hasContent) return "blank";
    return "other";
  };

  const startVisible = preFrames.some(f => matchTarget(f.view, expectedStart));
  const states = segFrames.map(f => classify(f.view));
  const lastSampleT = segFrames.at(-1) ? (segFrames.at(-1).now ?? segFrames.at(-1).t) : 0;
  const endTailNewFrames = segFrames.filter((f, idx) => (f.now ?? f.t) >= lastSampleT - 150 && states[idx] === "new");
  const endVisible = endTailNewFrames.length > 0;
  const endHasConversation = endTailNewFrames.some(f => f.view?.viewKind === "conversation");
  const measuredEndRowIds = collectRowIds(endTailNewFrames, v => Boolean(v && v.paneVisible && v.hasContent && v.viewKind === "conversation"));

  let leftOld = false;
  let sawNew = false;
  let flashbackCount = 0;
  let blankBeforeNewFrames = 0;
  let postNewBlankFrames = 0;
  let maxMoveAfterNewPx = 0;
  let prevNewView = null;
  const timeline = [];

  for (let i = 0; i < segFrames.length; i += 1) {
    const f = segFrames[i];
    const v = f.view;
    const st = states[i];
    const relMs = Math.round((f.now ?? f.t) - clickedAt);
    let movePx = 0;
    if (st !== "old") leftOld = true;
    if (st === "new") {
      if (prevNewView) {
        if (v.viewKind === "conversation" && prevNewView.viewKind === "conversation") {
          movePx = medianAbsRowMove(prevNewView.rows, v.rows);
        } else if (typeof v.anchorTop === "number" && typeof prevNewView.anchorTop === "number") {
          movePx = Math.abs(v.anchorTop - prevNewView.anchorTop);
        }
        if (movePx > maxMoveAfterNewPx) maxMoveAfterNewPx = movePx;
      }
      prevNewView = v;
      sawNew = true;
    } else {
      prevNewView = null;
      if (st === "old" && leftOld) {
        flashbackCount += 1;
      } else if (st === "stale-old") {
        flashbackCount += 1;
      } else if (st === "blank") {
        if (!sawNew) blankBeforeNewFrames += 1;
        else postNewBlankFrames += 1;
      } else if (st === "other") {
        // P6 ②③ 修复：出现无关会话或删除后跳到另一不同视图，一律计为闪回
        flashbackCount += 1;
      }
    }
    timeline.push({
      ms: relMs,
      state: st,
      paneVisible: v.paneVisible,
      thread: v.thread,
      viewKind: v.viewKind,
      hasContent: v.hasContent,
      visibleRows: v.visibleRows,
      anchorTop: v.anchorTop,
      movePx: round1(movePx),
    });
  }

  const activeOk =
    expectedEnd.kind === "conversation"
      ? activeThread === expectedEnd.threadId
      : expectedEnd.kind === "new-chat"
        ? !activeThread
        : activeThread !== expectedEnd.deletedId;

  return {
    label,
    frameCount: segFrames.length,
    startVisible,
    endVisible,
    expectsStartRowIds: expectedStart.kind === "conversation",
    expectsEndRowIds: expectedEnd.kind === "conversation" || endHasConversation,
    hasPreRowIds: measuredPreRowIds.size > 0,
    hasEndRowIds: measuredEndRowIds.size > 0,
    activeThread: activeThread ?? "",
    activeOk,
    flashbackCount,
    blankBeforeNewFrames,
    postNewBlankFrames,
    maxMoveAfterNewPx: round1(maxMoveAfterNewPx),
    timeline,
  };
}

/** 汇总判定 E23 new-delete 三步指标（同时校验切前空白帧、新内容后再空白帧、闪回、位移与残留）。 */
export function evaluateNewDeleteSteps({ steps, stepDelete, deletedThreadId, deletedStillInSidebar, limits }) {
  const totalFlashback = steps.reduce((sum, s) => sum + s.flashbackCount, 0);
  const totalBeforeBlank = steps.reduce((sum, s) => sum + s.blankBeforeNewFrames, 0);
  const totalPostBlank = steps.reduce((sum, s) => sum + s.postNewBlankFrames, 0);
  const maxMove = round1(Math.max(0, ...steps.map(s => s.maxMoveAfterNewPx)));
  const deletedReappeared = Boolean(
    deletedStillInSidebar || (stepDelete && stepDelete.activeThread === deletedThreadId) || (stepDelete && stepDelete.flashbackCount > 0),
  );
  const limNdFlashback = limits["E23.newDeleteFlashback"];
  const limNdPostBlank = limits["E23.newDeletePostBlankFrames"];
  const limNdMove = limits["E23.newDeleteMovePx"];
  // P6 ① 修复：同时约束切前空白帧与切后空白帧为 0，拦截新建/返回/删除过渡白屏
  const passed =
    totalFlashback <= limNdFlashback && totalBeforeBlank <= limNdPostBlank && totalPostBlank <= limNdPostBlank && maxMove <= limNdMove && !deletedReappeared;
  return {
    passed,
    totalFlashback,
    totalBeforeBlank,
    totalPostBlank,
    maxMove,
    deletedReappeared,
    limNdFlashback,
    limNdPostBlank,
    limNdMove,
  };
}

export async function runE8({ assetRoot, fixturesDir = DEFAULT_FIXTURES_DIR, limits, wantIds = null }) {
  const want = id => !wantIds || wantIds.has(id);
  const collectE23 = want("E23");
  const collectE27 = want("E27");
  const [A, B, C, D] = THREAD_IDS;
  const histories = {
    [A]: buildHistory(30),
    [B]: buildHistory(12, { prefix: "b" }),
    [C]: buildHistory(12, { prefix: "c" }),
    [D]: buildHistory(12, { prefix: "d" }),
    ...(collectE27 ? Object.fromEntries(E27_EXTRA_THREADS.map((id, idx) => [id, buildHistory(8, { prefix: `e27-${idx}` })])) : {}),
  };
  const threadRowSpecs = Object.fromEntries(Object.entries(histories).map(([id, turns]) => [id, collectHistoryRowSpec(turns)]));
  const app = await openWorkspaceApp({
    assetRoot,
    history: histories,
    startThread: A,
    width: 1440,
    height: 1000,
    // 屏蔽 th-approvals 默认挂载的待审批提问卡片（Dock 高度过渡动画会移动贴底正文），聚焦测试 4 个普通会话切换；
    // 同时把 A（及合并 E27 时的相关会话）设为 antigravity 以便切走前先播放一份刚写完的回答（阶段 1 返工 F12，拦截 F2 切回重播渐显）。
    patchState: base => {
      const threads = { ...base.threads };
      const agyIds = collectE27 ? [...THREAD_IDS, ...E27_EXTRA_THREADS] : [A];
      for (const tid of agyIds) {
        if (threads[tid]) {
          threads[tid] = { ...threads[tid], backend: "antigravity", instanceId: "antigravity:local" };
        }
      }
      return { threads, approvalMode: "none" };
    },
  });

  const activeStreams = [];
  try {
    const { cdp, mock } = app;
    if (collectE23 || collectE27) {
      const liveTurn = { id: "live-e23-finished", status: "inProgress", items: [] };
      const rec = loadRecording(resolveFixturePath(fixturesDir, "agy-plain"));
      const prepared = prepareRecording(rec, {
        threadId: A,
        turn: liveTurn,
        historyIds: histories[A].map(t => t.id),
      });
      await playPreparedRecording({
        prepared,
        mock,
        cdp,
        threadId: A,
        turn: liveTurn,
        baseHistory: histories[A],
        speed: 1,
        speedScope: "all-before-end",
      });
      await sleep(1200);
      threadRowSpecs[A].rowIds.add(liveTurn.id);
      threadRowSpecs[A].turnPrefixes.push(`${liveTurn.id}-`);
      for (const id of prepared.ids) threadRowSpecs[A].rowIds.add(id);
      for (const it of liveTurn.items || []) {
        if (typeof it?.id === "string" && it.id) threadRowSpecs[A].rowIds.add(it.id);
      }
    }
    const switchRecords = [];
    let curThread = A;

    const go = async (toId, isColdOpen) => {
      const fromId = curThread;
      if (!collectE23 && !collectE27) {
        await clickElement(cdp, [`#sidebar-content [data-thread-id="${toId}"]`, `[data-thread-id="${toId}"]`]);
        await sleep(OBSERVE_MS);
        curThread = toId;
        return;
      }
      await cdp.eval("window.__ux.start({ light: false, trackView: true }); 1");
      await sleep(80);
      const { clickedAt } = await clickElement(cdp, [`#sidebar-content [data-thread-id="${toId}"]`, `[data-thread-id="${toId}"]`]);
      await sleep(OBSERVE_MS + 40);
      const activeThread = await readActiveThreadId(cdp);
      const data = await cdp.eval("window.__ux.stop()");
      const oldSpec = threadRowSpecs[fromId];
      switchRecords.push(
        analyzeSwitchSegment({
          label: `${isColdOpen ? "首开" : "切回"}:${fromId}→${toId}`,
          fromId,
          toId,
          isColdOpen,
          clickedAt,
          frames: data.frames,
          activeThread,
          knownOldRowIds: oldSpec?.rowIds,
          knownOldTurnPrefixes: oldSpec?.turnPrefixes,
        }),
      );
      curThread = toId;
    };

    await go(B, true);
    await go(C, true);
    await go(D, true);
    await go(A, false);

    const center = await cdp.eval(
      `(() => { const r = window.__ux.scroller().getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
    );
    for (let k = 0; k < 12; k += 1) {
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: center.x, y: center.y, deltaX: 0, deltaY: -300 });
      await sleep(50);
    }
    await sleep(600);

    const scrollState = await cdp.eval(`(() => {
      const s = window.__ux.scroller();
      const b = s.getBoundingClientRect();
      const dist = Math.round(s.scrollHeight - s.clientHeight - s.scrollTop);
      let anchor = null;
      for (const e of s.querySelectorAll("p, li, h2, h3, pre, .user-bubble")) {
        if (!window.__ux.visible(e)) continue;
        const r = e.getBoundingClientRect();
        if (r.top >= b.top + 60) {
          anchor = [(e.closest("[data-row-id]")?.getAttribute("data-row-id") || "") + "|" + (e.textContent || "").slice(0, 18), +(r.top - b.top).toFixed(1)];
          break;
        }
      }
      return { dist, anchor };
    })()`);
    const beforeAnchor = scrollState.anchor;

    await go(B, false);
    const threadAtB = await readActiveThreadId(cdp);
    const hiddenLayout = await cdp.eval(`(() => {
      const slots = [...document.querySelectorAll("[data-main-keepalive-slot][hidden]")];
      let laidOut = 0;
      for (const slot of slots) {
        if (getComputedStyle(slot).display === "none") continue;
        for (const el of slot.querySelectorAll("[data-index], p, pre, .user-bubble")) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) laidOut += 1;
        }
      }
      return { hiddenSlots: slots.length, laidOut };
    })()`);

    await go(A, false);
    const threadBackA = await readActiveThreadId(cdp);
    const afterTop = beforeAnchor
      ? await cdp.eval(`(() => {
          const s = window.__ux.scroller();
          const b = s.getBoundingClientRect();
          const [row, text] = ${JSON.stringify(beforeAnchor[0])}.split("|");
          for (const e of s.querySelectorAll('[data-row-id="' + row + '"] p, [data-row-id="' + row + '"] li, [data-row-id="' + row + '"] h2, [data-row-id="' + row + '"] h3, [data-row-id="' + row + '"] pre, [data-row-id="' + row + '"] .user-bubble')) {
            if ((e.textContent || "").startsWith(text)) return +(e.getBoundingClientRect().top - b.top).toFixed(1);
          }
          return null;
        })()`)
      : null;

    const e8Errors = await cdp.eval("window.__ux.errors");
    const out = [];

    if (want("E8")) {
      const reasons = [];
      if (hiddenLayout.hiddenSlots !== 3) reasons.push(`后台会话槽仅 ${hiddenLayout.hiddenSlots} 个（要求 3 个）`);
      if (!(scrollState.dist > 100)) reasons.push(`上翻后离底 ${scrollState.dist}px ≤ 100px`);
      if (!beforeAnchor) reasons.push("上翻后未定位到阅读锚点");
      if (threadAtB !== B) reasons.push(`切到 B 后当前会话是 ${threadAtB ?? "空"}（应为 ${B}）`);
      if (threadBackA !== A) reasons.push(`切回 A 后当前会话是 ${threadBackA ?? "空"}（应为 ${A}）`);
      if (beforeAnchor && afterTop === null) reasons.push("切回 A 后未找到原阅读锚点元素");

      const driftPx = beforeAnchor && afterTop !== null ? round1(Math.abs(afterTop - beforeAnchor[1])) : 999;
      const limNodes = limits["E8.hiddenLayoutNodes"];
      const limDrift = limits["E8.readDriftPx"];
      out.push(
        makeCheckResult({
          id: "E8",
          target: "desktop",
          device: "电脑",
          passed: hiddenLayout.laidOut <= limNodes && driftPx <= limDrift,
          errors: e8Errors,
          unmeasuredReasons: reasons,
          preconditions: {
            hiddenSlots: hiddenLayout.hiddenSlots,
            distAfterScrollUpPx: scrollState.dist,
            threadAtB,
            threadBackA,
          },
          value: { hiddenLayoutNodes: hiddenLayout.laidOut, readDriftPx: driftPx },
          limit: { hiddenLayoutNodes: limNodes, readDriftPx: limDrift },
          summary: `后台 ${hiddenLayout.hiddenSlots} 槽参与排版元素 ${hiddenLayout.laidOut} 个（上限 ${limNodes}），切回偏移 ${driftPx}px（上限 ${limDrift}px）`,
          rerunCmd: "npm run experience:check -- --only E8",
        }),
      );
    }

    const runBundledE27 = async () => {
      const doneReturn = switchRecords.find(r => r.toId === A && !r.isColdOpen);
      const doneSawChars = Boolean(doneReturn?.endVisible);
      const doneMaxDim = doneSawChars ? Number(doneReturn?.maxDimFadeChars ?? 0) : 0;
      const [e1, e2] = E27_EXTRA_THREADS;
      out.push(
        await finishE27AfterFinishedSwitch({
          cdp,
          mock,
          historyMap: histories,
          activeStreams,
          doneSawChars,
          doneMaxDim,
          switch1Thread: B,
          switch5Thread: C,
          bgThread: e1,
          awayFor1: [A],
          awayFor5: [A, B, D, e1, e2],
          fixturesDir,
          limits,
        }),
      );
    };

    if (collectE23) {
      // E23 switch：汇总 3 次首次打开 + 3 次切回已打开
      const switchReasons = [];
      const switchTotalFrames = switchRecords.reduce((sum, r) => sum + r.frameCount, 0);
      if (switchTotalFrames < 20) switchReasons.push(`切换过程合计仅量到 ${switchTotalFrames} 帧（要求 ≥ 20 帧）`);
      for (const rec of switchRecords) {
        if (rec.frameCount < 10) switchReasons.push(`${rec.label} 仅量到 ${rec.frameCount} 帧（单次要求 ≥ 10 帧）`);
        if (!rec.startVisible) switchReasons.push(`${rec.label} 开始前看不到旧会话内容`);
        if (!rec.endVisible) switchReasons.push(`${rec.label} 结束时看不到目标会话内容`);
        if (!rec.hasPreRowIds) switchReasons.push(`${rec.label} 开始前采不到旧会话行编号（data-row-id 缺失）`);
        if (!rec.hasEndRowIds) switchReasons.push(`${rec.label} 结束时采不到目标会话行编号（data-row-id 缺失）`);
        if (!rec.activeOk) switchReasons.push(`${rec.label} 切换后当前会话是 ${rec.activeThread ?? "空"}（应为 ${rec.toId}）`);
      }
      const returnRecs = switchRecords.filter(r => !r.isColdOpen);
      const coldRecs = switchRecords.filter(r => r.isColdOpen);
      const returnBlankFrames = returnRecs.reduce((sum, r) => sum + r.blankTotalFrames, 0);
      const coldPostBlankFrames = coldRecs.reduce((sum, r) => sum + r.postNewBlankFrames, 0);
      const maxColdBlankMs = coldRecs.length ? Math.max(...coldRecs.map(r => r.coldBlankMs)) : 0;
      const flashbackCount = switchRecords.reduce((sum, r) => sum + r.flashbackCount, 0);
      const maxMovePx = round1(Math.max(0, ...switchRecords.map(r => r.maxMoveAfterNewPx)));
      const switchRefadeChars = returnRecs.length ? Math.max(...returnRecs.map(r => r.maxDimFadeChars ?? 0)) : 0;

      const limReturnBlank = limits["E23.switchReturnBlankFrames"];
      const limFlashback = limits["E23.switchFlashback"];
      const limMove = limits["E23.switchMovePx"];
      const limColdBlank = limits["E23.switchColdBlankMs"];
      const limRefade = limits["E23.switchRefadeChars"] ?? 0;
      if (typeof limColdBlank !== "number" || !Number.isFinite(limColdBlank)) {
        switchReasons.push("缺少有效的上限配置 E23.switchColdBlankMs");
      }
      const switchPassed =
        returnBlankFrames <= limReturnBlank &&
        coldPostBlankFrames === 0 &&
        flashbackCount <= limFlashback &&
        maxMovePx <= limMove &&
        switchRefadeChars <= limRefade &&
        typeof limColdBlank === "number" &&
        maxColdBlankMs <= limColdBlank;

      out.push(
        makeCheckResult({
          id: "E23",
          target: "switch",
          device: "电脑",
          passed: switchPassed,
          errors: e8Errors,
          unmeasuredReasons: switchReasons,
          preconditions: {
            segments: switchRecords.map(({ label, frameCount, startVisible, endVisible, activeOk }) => ({
              label,
              frameCount,
              startVisible,
              endVisible,
              activeOk,
            })),
          },
          value: {
            returnBlankFrames,
            coldPostBlankFrames,
            maxColdBlankMs,
            flashbackCount,
            switchRefadeChars,
            maxMovePx,
            segments: switchRecords,
          },
          limit: {
            returnBlankFrames: limReturnBlank,
            coldPostBlankFrames: 0,
            coldBlankMs: limColdBlank,
            flashback: limFlashback,
            switchRefadeChars: limRefade,
            movePx: limMove,
          },
          summary: `切回空白 ${returnBlankFrames} 帧（上限 ${limReturnBlank}）、首开空白 ${maxColdBlankMs}ms（上限 ${limColdBlank ?? "未定"}ms，出现后再空白 ${coldPostBlankFrames} 帧）、闪回 ${flashbackCount} 次、切回再淡 ${switchRefadeChars} 字（上限 ${limRefade}）、新内容移动 ${maxMovePx}px（上限 ${limMove}px）`,
          rerunCmd: "npm run experience:check -- --only E23",
        }),
      );

      if (collectE27) {
        await runBundledE27();
        // 切回 A，为紧随其后的 E23 new-delete 准备起点会话 A
        await clickElement(cdp, [`#sidebar-content [data-thread-id="${A}"]`, `[data-thread-id="${A}"]`]);
        await sleep(500);
      }

      // E23 new-delete：接在 E8 后面，依次执行 ① 点新建会话 ② 点回原来的会话 A ③ 删除当前会话 A
      // 步骤 1：点新建会话
      await cdp.eval("window.__ux.start({ light: false, trackView: true }); 1");
      await sleep(80);
      const { clickedAt: newClickAt } = await clickElement(cdp, ['[data-sidebar-new-session="true"]']);
      await sleep(OBSERVE_MS + 40);
      const threadAfterNew = await readActiveThreadId(cdp);
      const newData = await cdp.eval("window.__ux.stop()");
      const specA = threadRowSpecs[A];
      const stepNew = analyzeNewDeleteStep({
        label: "新建会话",
        expectedStart: { kind: "conversation", threadId: A },
        expectedEnd: { kind: "new-chat" },
        clickedAt: newClickAt,
        frames: newData.frames,
        activeThread: threadAfterNew,
        knownOldRowIds: specA?.rowIds,
        knownOldTurnPrefixes: specA?.turnPrefixes,
      });

      // 步骤 2：点回原来的会话 A
      await cdp.eval("window.__ux.start({ light: false, trackView: true }); 1");
      await sleep(80);
      const { clickedAt: backClickAt } = await clickElement(cdp, [`#sidebar-content [data-thread-id="${A}"]`, `[data-thread-id="${A}"]`]);
      await sleep(OBSERVE_MS + 40);
      const threadAfterBack = await readActiveThreadId(cdp);
      const backData = await cdp.eval("window.__ux.stop()");
      const stepBack = analyzeNewDeleteStep({
        label: "点回原会话",
        expectedStart: { kind: "new-chat" },
        expectedEnd: { kind: "conversation", threadId: A },
        clickedAt: backClickAt,
        frames: backData.frames,
        activeThread: threadAfterBack,
      });

      // 步骤 3：删除当前会话 A（右键侧栏会话项 → 点“删除会话” → 在 WorkspaceRootApp case "delete" 确认框点“删除会话”）
      let deletePreError = null;
      let stepDelete = null;
      let deletedStillInSidebar = false;
      try {
        await clickElement(
          cdp,
          [`#sidebar-content [data-row-kind="thread"][data-thread-id="${A}"] [data-sidebar-row-key]`, `#sidebar-content [data-thread-id="${A}"]`],
          "",
          false,
          "right",
        );
        await sleep(250);
        await clickElement(cdp, ['[role="menuitem"]'], "删除会话", true);
        await sleep(300);

        await cdp.eval("window.__ux.start({ light: false, trackView: true }); 1");
        await sleep(80);
        const { clickedAt: delClickAt } = await clickElement(cdp, ['[role="dialog"] button', "[data-base-ui-portal] button"], "删除会话", true);
        await sleep(OBSERVE_MS + 40);
        const threadAfterDelete = await readActiveThreadId(cdp);
        const delData = await cdp.eval("window.__ux.stop()");
        deletedStillInSidebar = await cdp.eval(`Boolean(document.querySelector('#sidebar-content [data-thread-id="${A}"]'))`);
        stepDelete = analyzeNewDeleteStep({
          label: "删除当前会话",
          expectedStart: { kind: "conversation", threadId: A },
          expectedEnd: { kind: "not-deleted", deletedId: A },
          deletedThreadId: A,
          clickedAt: delClickAt,
          frames: delData.frames,
          activeThread: threadAfterDelete,
          knownOldRowIds: specA?.rowIds,
          knownOldTurnPrefixes: specA?.turnPrefixes,
        });
      } catch (err) {
        deletePreError = String(err?.message || err);
      }

      const finalErrors = await cdp.eval("window.__ux.errors");
      const ndReasons = [];
      const steps = [stepNew, stepBack, ...(stepDelete ? [stepDelete] : [])];
      for (const st of steps) {
        if (st.frameCount < 20) ndReasons.push(`${st.label} 仅量到 ${st.frameCount} 帧（要求 ≥ 20 帧）`);
        if (!st.startVisible) ndReasons.push(`${st.label} 开始前看不到原内容`);
        if (!st.endVisible) ndReasons.push(`${st.label} 结束时看不到目标内容`);
        if (st.expectsStartRowIds && !st.hasPreRowIds) ndReasons.push(`${st.label} 开始前采不到会话行编号（data-row-id 缺失）`);
        if (st.expectsEndRowIds && !st.hasEndRowIds) ndReasons.push(`${st.label} 结束时采不到会话行编号（data-row-id 缺失）`);
        if (!st.activeOk) ndReasons.push(`${st.label} 后当前会话不正确（${st.activeThread || "空"}）`);
      }
      if (deletePreError) {
        ndReasons.push(`删除会话操作未触发确认删除：${deletePreError}`);
      }

      const evalNd = evaluateNewDeleteSteps({ steps, stepDelete, deletedThreadId: A, deletedStillInSidebar, limits });

      out.push(
        makeCheckResult({
          id: "E23",
          target: "new-delete",
          device: "电脑",
          passed: evalNd.passed,
          errors: finalErrors,
          unmeasuredReasons: ndReasons,
          preconditions: {
            steps: steps.map(({ label, frameCount, startVisible, endVisible, activeOk, activeThread }) => ({
              label,
              frameCount,
              startVisible,
              endVisible,
              activeOk,
              activeThread,
            })),
            deletedStillInSidebar,
          },
          value: {
            flashbackCount: evalNd.totalFlashback,
            blankBeforeNewFrames: evalNd.totalBeforeBlank,
            postNewBlankFrames: evalNd.totalPostBlank,
            maxMovePx: evalNd.maxMove,
            deletedStillInSidebar,
            newStep: {
              frameCount: stepNew.frameCount,
              flashbackCount: stepNew.flashbackCount,
              blankBeforeNewFrames: stepNew.blankBeforeNewFrames,
              postNewBlankFrames: stepNew.postNewBlankFrames,
              maxMoveAfterNewPx: stepNew.maxMoveAfterNewPx,
            },
            backStep: {
              frameCount: stepBack.frameCount,
              flashbackCount: stepBack.flashbackCount,
              blankBeforeNewFrames: stepBack.blankBeforeNewFrames,
              postNewBlankFrames: stepBack.postNewBlankFrames,
              maxMoveAfterNewPx: stepBack.maxMoveAfterNewPx,
            },
            deleteStep: stepDelete,
          },
          limit: {
            flashback: evalNd.limNdFlashback,
            blankBeforeNewFrames: evalNd.limNdPostBlank,
            postNewBlankFrames: evalNd.limNdPostBlank,
            movePx: evalNd.limNdMove,
            deletedReappeared: false,
          },
          summary: `新建/返回/删除 闪回 ${evalNd.totalFlashback} 次（上限 ${evalNd.limNdFlashback}）、切前空白 ${evalNd.totalBeforeBlank} 帧/出现后再空白 ${evalNd.totalPostBlank} 帧（上限 ${evalNd.limNdPostBlank}）、移动 ${evalNd.maxMove}px（上限 ${evalNd.limNdMove}px）、被删会话残留=${evalNd.deletedReappeared}`,
          rerunCmd: "npm run experience:check -- --only E23",
        }),
      );
    }

    if (collectE27 && !collectE23) {
      await runBundledE27();
    }

    return out;
  } finally {
    for (const st of activeStreams) st.stop();
    await app.close();
  }
}
