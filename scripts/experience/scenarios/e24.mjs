// E24：发送、排队、引导、停止整条链路回放检查（阶段 0.6 第 4.2 节）。
// 录制来自真实 CLI 的完整过程（点击时刻、每次回执、全部推送、结束后历史）；
// 回放时在真实工作区页面里输入、点发送、点引导、点停止，模拟后端按录制顺序与 ID 映射返回回执并推送事件，最后刷新页面比对。

import fs from "node:fs";
import path from "node:path";
import { waitForPageCondition } from "../../harness-browser-cdp.mjs";
import { compressGapMs } from "../derive.mjs";
import { makeCheckResult, sleep } from "../probe.mjs";
import { CLAUDE_HISTORY_EVENT, DEFAULT_FIXTURES_DIR, backendOf, loadRecording, openWorkspaceApp } from "../replay.mjs";

export const CHAIN_NAMES = ["首", "甲", "乙", "丙", "停", "丁"];
export const nameOfChainText = text => CHAIN_NAMES.find(k => String(text || "").includes(`【${k}】`)) ?? null;

const CHAIN_CMDS = (n, tag) => Array.from({ length: n }, (_, i) => `${i + 1}. sleep 3; echo ${tag}-0${i + 1}`).join("\n");
export const CHAIN_PROMPTS = {
  首: `【首】逐条运行下面 6 个命令，一次只运行一个，不要合并，也不要放到后台。全部跑完后用三句话总结。\n${CHAIN_CMDS(6, "step")}`,
  甲: "【甲】补充：总结的第一行写“甲收到”。",
  乙: "【乙】补充：总结的最后一行写“乙收到”。",
  丙: "【丙】先运行 1 个命令：echo bing-01。跑完后只回复：丙收到。",
  停: `【停】逐条运行下面 5 个命令，一次只运行一个，不要合并，也不要放到后台。\n${CHAIN_CMDS(5, "stop")}`,
  丁: "【丁】补充：最后写“丁收到”。",
};

const SHORT_ALIAS = {
  "agy-chain": "agy",
  "claude-chain": "claude",
  "codex-chain": "codex",
};

export function resolveChainFixturePath(fixturesDir, fixtureName) {
  const dir = fixturesDir || DEFAULT_FIXTURES_DIR;
  const base = fixtureName.replace(/\.json(\.gz)?$/, "");
  const short = SHORT_ALIAS[base] || base.replace(/-chain$/, "");
  const candidates = [
    path.join(dir, `${base}.json.gz`),
    path.join(dir, `${base}.json`),
    path.join(dir, `chain-${short}.json.gz`),
    path.join(dir, `chain-${short}.json`),
  ];
  for (const file of candidates) {
    if (fs.existsSync(file)) return file;
  }
  return null;
}

function parseJsonSafe(raw) {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function extractUserText(item) {
  if (!item || typeof item !== "object") return "";
  if (typeof item.text === "string" && item.text) return item.text;
  if (Array.isArray(item.content)) {
    const part = item.content.find(c => c?.type === "text" && typeof c.text === "string");
    if (part) return part.text;
  }
  if (typeof item.prompt === "string" && item.prompt) return item.prompt;
  return "";
}

/** 从录制事件、回执与历史中提取每条消息（首/甲/乙/丙/停/丁）对应的原始 clientId 及所属初始 turnId。 */
function inspectRecordedIdentities(raw) {
  const byName = new Map();
  const byClientId = new Map();
  const bind = (name, cid) => {
    if (!name || typeof cid !== "string" || !cid) return;
    if (!byName.has(name)) byName.set(name, cid);
    if (!byClientId.has(cid)) byClientId.set(cid, name);
  };
  const scanItem = item => {
    if (!item || typeof item !== "object") return;
    const text = extractUserText(item);
    const name = nameOfChainText(text);
    if (!name) return;
    bind(name, item.clientId || item.clientUserMessageId || item.id);
  };
  const scanQueue = list => {
    if (!Array.isArray(list)) return;
    for (const q of list) {
      if (!q || typeof q !== "object") continue;
      const text = q.prompt || q.text || extractUserText(q);
      const name = nameOfChainText(text);
      if (!name) continue;
      bind(name, q.clientUserMessageId || q.clientId || q.id);
    }
  };

  for (const [, rawEv] of raw.events || []) {
    const ev = parseJsonSafe(rawEv);
    const p = ev?.params || {};
    if (p.item) scanItem(p.item);
    if (Array.isArray(p.turn?.items)) p.turn.items.forEach(scanItem);
    if (Array.isArray(p.turns)) {
      for (const t of p.turns) {
        if (Array.isArray(t?.items)) t.items.forEach(scanItem);
      }
    }
    scanQueue(p.queuedMessages);
  }
  for (const entry of raw.net || []) {
    const body = parseJsonSafe(entry?.[3]);
    const res = body?.result || body || {};
    scanQueue(res.queuedMessages);
  }
  const histData = Array.isArray(raw.history) ? raw.history : (raw.history?.data ?? []);
  for (const t of histData) {
    if (Array.isArray(t?.items)) t.items.forEach(scanItem);
  }
  return { byName, byClientId };
}

function classifyNetSteps(raw, identities) {
  const net = (raw.net || []).map(([from, to, action, bodyRaw]) => ({
    from: Number(from) || 0,
    to: Number(to) || 0,
    action: String(action || ""),
    body: parseJsonSafe(bodyRaw),
  }));
  const sendOrder = ["甲", "乙", "丙", "停", "丁"];
  const steerOrder = ["甲", "乙", "丁"];
  let sendIdx = 0;
  let steerIdx = 0;
  const steps = [];
  for (const item of net) {
    const res = item.body?.result || item.body || {};
    const cid = res.clientUserMessageId || res.clientId || res.queuedMessages?.at?.(-1)?.clientUserMessageId || null;
    if (item.action === "createThread") {
      steps.push({ ...item, kind: "send", name: "首", recordedClientId: cid || identities.byName.get("首") || null });
      continue;
    }
    if (item.action === "send") {
      const fromQueue = nameOfChainText(res.queuedMessages?.at?.(-1)?.prompt || res.queuedMessages?.at?.(-1)?.text);
      const fromCid = cid ? identities.byClientId.get(cid) : null;
      const name = fromQueue || fromCid || sendOrder[sendIdx] || "丁";
      if (name !== "首") sendIdx += 1;
      steps.push({ ...item, kind: "send", name, recordedClientId: cid || identities.byName.get(name) || null });
      continue;
    }
    if (item.action === "steerQueued") {
      const fromCid = cid ? identities.byClientId.get(cid) : null;
      const name = fromCid || steerOrder[steerIdx] || "丁";
      steerIdx += 1;
      steps.push({ ...item, kind: "steer", name, recordedClientId: cid || identities.byName.get(name) || null });
      continue;
    }
    if (/^stop|interrupt/.test(item.action)) {
      steps.push({ ...item, kind: "stop", name: "停", recordedClientId: null });
    }
  }
  return steps;
}

/** 维护回放过程中模拟后端的会话状态与历史轮次，仅忠实应用录制推送与回执，不补造后端未给出的字段。 */
function createMockChainLedger({ mock, threadId, backend, getRecordedFinalHistory }) {
  const turns = [];
  let active = false;
  let overrideHistoryOnce = null;

  const upsertTurn = turn => {
    if (!turn?.id) return null;
    const idx = turns.findIndex(t => t.id === turn.id);
    if (idx < 0) {
      const copy = structuredClone(turn);
      if (!Array.isArray(copy.items)) copy.items = [];
      turns.push(copy);
      return copy;
    }
    const prev = turns[idx];
    const itemsView = turn.itemsView;
    let nextItems = prev.items || [];
    if (Array.isArray(turn.items)) {
      if (itemsView === "summary" || itemsView === "notLoaded") {
        nextItems = [...nextItems];
        for (const inc of turn.items) {
          if (!inc?.id) continue;
          const pos = nextItems.findIndex(x => x.id === inc.id);
          if (pos >= 0) nextItems[pos] = { ...nextItems[pos], ...structuredClone(inc) };
          else nextItems.push(structuredClone(inc));
        }
      } else if (turn.items.length > 0 || prev.items.length === 0) {
        nextItems = structuredClone(turn.items);
      }
    }
    turns[idx] = { ...prev, ...structuredClone(turn), items: nextItems };
    return turns[idx];
  };

  const upsertItem = (turnId, item) => {
    if (!item?.id) return;
    let target = turnId ? turns.find(t => t.id === turnId) : turns.at(-1);
    if (!target) {
      target = { id: turnId || `turn-${turns.length + 1}`, status: "inProgress", items: [] };
      turns.push(target);
    }
    const idx = target.items.findIndex(x => x.id === item.id);
    if (idx < 0) {
      if (item.pendingSteering === true) {
        target.items.push(structuredClone(item));
      } else {
        let insertAt = target.items.length;
        while (insertAt > 0 && target.items[insertAt - 1]?.pendingSteering === true) insertAt -= 1;
        target.items.splice(insertAt, 0, structuredClone(item));
      }
    } else {
      const prev = target.items[idx];
      const merged = { ...prev, ...structuredClone(item) };
      if (item.type === "userMessage" && item.pendingSteering !== true) {
        delete merged.pendingSteering;
      }
      if (prev?.pendingSteering === true && merged.pendingSteering !== true) {
        target.items.splice(idx, 1);
        let insertAt = target.items.length;
        while (insertAt > 0 && target.items[insertAt - 1]?.pendingSteering === true) insertAt -= 1;
        target.items.splice(insertAt, 0, merged);
      } else {
        target.items[idx] = merged;
      }
    }
  };

  const syncMock = () => {
    const s = mock.getState();
    const cur = s.threads[threadId];
    if (!cur) return;
    const historyTurns = overrideHistoryOnce ?? turns;
    mock.setState({
      threads: {
        ...s.threads,
        [threadId]: {
          ...cur,
          status: active ? { type: "active", activeFlags: [] } : { type: "idle" },
          priority: { ...(cur.priority ?? {}), active, attentionState: active ? "active" : "idle" },
        },
      },
      historyByThread: {
        ...s.historyByThread,
        [threadId]: structuredClone(historyTurns),
      },
    });
  };

  const syncQueue = payload => {
    if (!payload || !Array.isArray(payload.queuedMessages)) return;
    const s = mock.getState();
    mock.setState({
      queuesByThread: {
        ...s.queuesByThread,
        [threadId]: {
          queuedMessages: structuredClone(payload.queuedMessages),
          queuedEdits: Array.isArray(payload.queuedEdits) ? structuredClone(payload.queuedEdits) : [],
          queueEpoch: payload.queueEpoch || "parity-q-1",
          queueRevision: Number.isFinite(Number(payload.queueRevision)) ? Number(payload.queueRevision) : payload.queuedMessages.length,
          ...(payload.queuePaused === true ? { queuePaused: true } : {}),
        },
      },
    });
  };

  const applyEvent = ev => {
    const method = ev?.method || "";
    const p = ev?.params || {};
    overrideHistoryOnce = null;
    if (method === "thread/queue/changed" || method === "remote/queueChanged") {
      syncQueue(p);
      return;
    }
    if (method === "thread/status/changed") {
      const st = p.status?.type || p.status;
      if (st === "active") active = true;
      else if (st === "idle") active = false;
      syncMock();
      return;
    }
    if (method === CLAUDE_HISTORY_EVENT) {
      if (Array.isArray(p.turns)) {
        const order = Array.isArray(p.turnIds) && p.turnIds.length > 0 ? p.turnIds : null;
        for (const t of p.turns) upsertTurn(t);
        if (order) {
          const orderIdx = new Map(order.map((id, i) => [id, i]));
          turns.sort((a, b) => (orderIdx.get(a.id) ?? 9999) - (orderIdx.get(b.id) ?? 9999));
          for (let i = turns.length - 1; i >= 0; i -= 1) {
            if (!orderIdx.has(turns[i].id)) turns.splice(i, 1);
          }
        }
      }
      const st = p.thread?.status?.type;
      if (st === "active") active = true;
      else if (st === "idle") active = false;
      syncMock();
      return;
    }
    if (method === "turn/started") {
      active = true;
      const turn = p.turn ? { ...p.turn, id: p.turn.id || p.turnId, status: "inProgress" } : { id: p.turnId, status: "inProgress", items: [] };
      upsertTurn(turn);
      syncMock();
      return;
    }
    if (method === "turn/completed") {
      const tid = p.turn?.id || p.turnId || "";
      if (Array.isArray(p.splitTurns) && p.splitTurns.length > 1) {
        const splitIds = new Set(p.splitTurns.map(t => t?.id).filter(Boolean));
        const basePos = turns.findIndex(t => t.id === tid || splitIds.has(t.id));
        for (let i = turns.length - 1; i >= 0; i -= 1) {
          if (turns[i].id === tid || splitIds.has(turns[i].id)) turns.splice(i, 1);
        }
        if (basePos >= 0) {
          turns.splice(basePos, 0, ...structuredClone(p.splitTurns));
        } else {
          turns.push(...structuredClone(p.splitTurns));
        }
        active = turns.some(t => t.status === "inProgress");
        syncMock();
        return;
      }
      const splitIdx = tid.indexOf("-steer-turn-");
      if (splitIdx > 0 && !turns.some(t => t.id === tid) && typeof getRecordedFinalHistory === "function") {
        // AGY 轮次结算时按原生输入边界拆分为多轮：用录制结束历史里对应同前缀的已结算轮次替换原活跃轮（不重复插入）。
        const baseTurnId = tid.slice(0, splitIdx);
        const finalHist = getRecordedFinalHistory();
        const splitTurns = finalHist.filter(t => t?.id === baseTurnId || String(t?.id || "").startsWith(`${baseTurnId}-steer-turn-`));
        const splitIds = new Set(splitTurns.map(t => t?.id).filter(Boolean));
        const basePos = turns.findIndex(t => t.id === baseTurnId || splitIds.has(t.id));
        if (splitTurns.length > 0 && basePos >= 0) {
          for (let i = turns.length - 1; i >= 0; i -= 1) {
            if (turns[i].id === baseTurnId || splitIds.has(turns[i].id)) turns.splice(i, 1);
          }
          turns.splice(basePos, 0, ...structuredClone(splitTurns));
          active = turns.some(t => t.status === "inProgress");
          syncMock();
          return;
        }
      }
      const turnObj = p.turn ? { ...p.turn, id: tid } : { id: tid, status: "completed" };
      if (p.itemsView) turnObj.itemsView = p.itemsView;
      upsertTurn(turnObj);
      if (backend === "codex" || !turns.some(t => t.status === "inProgress")) {
        active = false;
      }
      syncMock();
      return;
    }
    if (p.item && method.startsWith("item/")) {
      upsertItem(p.turnId, p.item);
      syncMock();
      return;
    }
    if (method === "item/agentMessage/delta") {
      const t = (p.turnId ? turns.find(x => x.id === p.turnId) : turns.at(-1)) ?? null;
      const target = t?.items?.find(x => x.id === p.itemId);
      if (target) target.text = (target.text ?? "") + (p.delta ?? "");
      syncMock();
    }
  };

  return {
    applyEvent,
    syncQueue,
    getCurrentTurns() {
      return structuredClone(turns);
    },
    setSteerReadSnapshot(historyChronological) {
      if (!Array.isArray(historyChronological)) return;
      overrideHistoryOnce = structuredClone(historyChronological);
      syncMock();
    },
    setFinalState({ historyChronological, queueSnapshot }) {
      overrideHistoryOnce = null;
      turns.length = 0;
      for (const t of historyChronological) turns.push(structuredClone(t));
      active = false;
      syncMock();
      if (queueSnapshot) syncQueue(queueSnapshot);
    },
  };
}

/** E24 页面内逐帧采集脚本（与 steer-chain.mjs 同口径，并补齐每条消息前序位置及无时间态采样）。 */
const E24_RECORDER_SCRIPT = threadId => `(() => {
  const C = window.__e24 = { t0: performance.now(), id: ${JSON.stringify(threadId)}, views: [], frames: 0, active: true };
  const now = () => Math.round(performance.now() - C.t0);
  C.rows = () => {
    const pane = document.querySelector('.conversation-pane[data-thread-id="' + C.id + '"]');
    return [...(pane?.querySelectorAll('[data-role="virtual-transcript-list"] > [data-index]') ?? [])]
      .filter(e => {
        const r = e.getBoundingClientRect();
        if (r.height <= 0 || !e.innerText.trim()) return false;
        const st = getComputedStyle(e);
        return st.display !== "none" && st.visibility !== "hidden" && Number(st.opacity) > 0.05;
      })
      .map(e => {
        const u = e.querySelector(".user-bubble");
        const all = e.innerText.replace(/\\s+/g, " ").trim();
        const rowId = e.getAttribute("data-row-id") || "";
        return u
          ? { u: 1, id: rowId, text: u.innerText.replace(/\\s+/g, " ").trim().slice(0, 20), time: (all.match(/\\d{1,2}:\\d{2}$/) || [""])[0] }
          : { id: rowId, text: all.slice(0, 80), ...(/甲收到.*乙收到/.test(all) ? { sum: 1 } : {}) };
      });
  };
  C.queue = () => [...new Set(
    [...document.querySelectorAll('[data-role="queued-steer-btn"], [data-role="queued-more-btn"]')]
      .filter(b => b.getBoundingClientRect().width > 0)
      .map(b => b.closest("li, [data-queue-id], [role=listitem]") || b.parentElement?.parentElement)
      .filter(Boolean)
  )].map(e => e.innerText.replace(/\\s+/g, " ").trim().slice(0, 60));
  C.stopShown = () => [...document.querySelectorAll("button")].some(b => {
    const r = b.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && /停止/.test((b.getAttribute("aria-label") || "") + (b.title || ""));
  });
  let last = "";
  const tick = () => {
    if (window.__e24 !== C || !C.active) return;
    C.frames += 1;
    const rows = C.rows();
    const queue = C.queue();
    const key = JSON.stringify([rows.map(r => (r.u ? r.text + "|" + r.time : r.text.replace(/\\d+/g, "#").slice(0, 20))), queue]);
    if (key !== last) {
      last = key;
      C.views.push([now(), rows, queue]);
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
})()`;

export const ERROR_NOTICE_SELECTOR = ".turn-error-notice, .activity-error-row, .activity-error-details";

const SNAPSHOT_ROWS_SCRIPT = threadId => `(() => {
  const pane = document.querySelector('.conversation-pane[data-thread-id=${JSON.stringify(threadId)}]');
  const errSel = ${JSON.stringify(ERROR_NOTICE_SELECTOR)};
  const rows = [...(pane?.querySelectorAll('[data-role="virtual-transcript-list"] > [data-index]') ?? [])]
    .filter(e => {
      const r = e.getBoundingClientRect();
      if (r.height <= 0 || !e.innerText.trim()) return false;
      const st = getComputedStyle(e);
      return st.display !== "none" && st.visibility !== "hidden" && Number(st.opacity) > 0.05;
    })
    .map(e => {
      const u = e.querySelector(".user-bubble");
      const all = e.innerText.replace(/\\s+/g, " ").trim();
      const rowId = e.getAttribute("data-row-id") || "";
      const hasErr = Boolean(e.querySelector(errSel));
      return u
        ? { u: 1, id: rowId, text: u.innerText.replace(/\\s+/g, " ").trim().slice(0, 20), time: (all.match(/\\d{1,2}:\\d{2}$/) || [""])[0] }
        : { id: rowId, text: all.slice(0, 80), ...(/甲收到.*乙收到/.test(all) ? { sum: 1 } : {}), ...(hasErr ? { err: 1 } : {}) };
    });
  const errorNotices = [...(pane?.querySelectorAll(errSel) ?? [])]
    .filter(e => {
      const r = e.getBoundingClientRect();
      if (r.height <= 0 || !e.innerText.trim()) return false;
      const st = getComputedStyle(e);
      return st.display !== "none" && st.visibility !== "hidden" && Number(st.opacity) > 0.05;
    })
    .map(e => e.innerText.replace(/\\s+/g, " ").trim().slice(0, 120));
  const queue = [...new Set(
    [...document.querySelectorAll('[data-role="queued-steer-btn"], [data-role="queued-more-btn"]')]
      .filter(b => b.getBoundingClientRect().width > 0)
      .map(b => b.closest("li, [data-queue-id], [role=listitem]") || b.parentElement?.parentElement)
      .filter(Boolean)
  )].map(e => e.innerText.replace(/\\s+/g, " ").trim().slice(0, 60));
  const stopShown = [...document.querySelectorAll("button")].some(b => {
    const r = b.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && /停止/.test((b.getAttribute("aria-label") || "") + (b.title || ""));
  });
  return { rows, queue, stopShown, errorNotices };
})()`;

/**
 * E24 纯判断函数（照搬 steer-chain.mjs 的 judge，并严格落实阶段 0.6 第 4.2 节的 3 条前置条件与 7 条规则）。
 * 供 runE24 与 e24.test.mjs 直接复用。
 */
export function judgeChainReplay(r, limits = {}) {
  const durationToleranceSec = Number.isFinite(Number(limits["E24.durationDiffSec"])) ? Number(limits["E24.durationDiffSec"]) : 2;
  const minSpanMs = 34; // 不到 2 帧的不算
  const views = Array.isArray(r?.views) ? r.views : [];
  const live = Array.isArray(r?.live) ? r.live : [];
  const reloaded = Array.isArray(r?.reloaded) ? r.reloaded : [];
  const liveTop = Array.isArray(r?.liveTop) && r.liveTop.length > 0 ? r.liveTop : live;
  const reloadedTop = Array.isArray(r?.reloadedTop) && r.reloadedTop.length > 0 ? r.reloadedTop : reloaded;
  const queueLive = Array.isArray(r?.queueLive) ? r.queueLive : [];
  const queueReloaded = Array.isArray(r?.queueReloaded) ? r.queueReloaded : [];
  const clicks = Array.isArray(r?.clicks) ? r.clicks : [];
  const recordedClicks = Array.isArray(r?.recordedClicks) ? r.recordedClicks : clicks;
  const reads = Array.isArray(r?.reads) ? r.reads : [];

  const users = rows =>
    rows
      .filter(x => x?.u)
      .map(x => nameOfChainText(x.text))
      .filter(Boolean);

  // ---- 前置条件校验（不成立报“没测到”，不受名单影响） ----
  const seenUsers = new Set();
  for (const [, rows] of views) for (const name of users(rows)) seenUsers.add(name);
  for (const name of users(live)) seenUsers.add(name);
  const firstSteerAt = clicks.find(c => c?.[1] === "引导 甲")?.[0] ?? null;
  const processBeforeFirstSteer =
    typeof r?.processBeforeFirstSteer === "boolean"
      ? r.processBeforeFirstSteer
      : views.some(([t, rows]) => (firstSteerAt == null || t <= firstSteerAt + 20) && rows.some(x => !x.u));
  const receivedSteerReceipts = Number(r?.receivedSteerReceipts ?? 0);
  const frameCount = Number(r?.frameCount ?? views.length);
  const sawQueueItem = views.some(([, , queue]) => Array.isArray(queue) && queue.length > 0) || queueLive.length > 0 || queueReloaded.length > 0;

  const unmeasuredReasons = [];
  if (seenUsers.size < 4) unmeasuredReasons.push(`出现过的用户消息不足 4 条（实际 ${seenUsers.size} 条：${[...seenUsers].join("、") || "无"}）`);
  if (receivedSteerReceipts < 2) unmeasuredReasons.push(`收到的引导回执不足 2 次（实际 ${receivedSteerReceipts} 次）`);
  if (!processBeforeFirstSteer) unmeasuredReasons.push("第一条引导之前没有画出过程行");
  if (!sawQueueItem) unmeasuredReasons.push("排队区量具未采到任何排队条目");
  if (reloaded.length === 0) unmeasuredReasons.push("重新打开页面后未渲染出任何正文行");
  if (frameCount < 10 || views.length < 3) unmeasuredReasons.push(`逐帧采样不足（frames=${frameCount}, views=${views.length}）`);
  if (!r?.stoppedTurn) unmeasuredReasons.push("未提取到 停 这一轮的历史记录（stoppedTurn 为空）");

  if (unmeasuredReasons.length > 0) {
    return {
      unmeasuredReasons,
      problems: [],
      preconditions: {
        seenUsers: [...seenUsers],
        receivedSteerReceipts,
        processBeforeFirstSteer,
        sawQueueItem,
        reloadedRows: reloaded.length,
        frameCount,
        hasStoppedTurn: Boolean(r?.stoppedTurn),
      },
    };
  }

  const sec = ms => (ms / 1000).toFixed(1);
  const end = (views.at(-1)?.[0] ?? 0) + 50;
  const problems = [];
  const spans = test => {
    const out = [];
    views.forEach(([t, rows, queue], i) => {
      const hit = test(rows, queue, t);
      const until = views[i + 1]?.[0] ?? end;
      if (!hit) return;
      const l = out.at(-1);
      if (l && l.to === t && l.what === hit) l.to = until;
      else out.push({ from: t, to: until, what: hit });
    });
    return out;
  };
  const add = (rule, list, thresholdMs = minSpanMs) => {
    for (const s of list) {
      if (s.to - s.from >= thresholdMs) {
        problems.push(`${rule}：${s.what}，第 ${sec(s.from)} 秒起，持续 ${s.to - s.from < 1000 ? `${s.to - s.from} 毫秒` : `${sec(s.to - s.from)} 秒`}`);
      }
    }
  };

  // 规则 1：用户消息的上下次序始终等于发送次序
  add(
    "次序",
    spans(rows => {
      const u = users(rows);
      const bad = u.findIndex((k, i) => i > 0 && CHAIN_NAMES.indexOf(k) < CHAIN_NAMES.indexOf(u[i - 1]));
      return bad > 0 && `${u[bad - 1]} 画在 ${u[bad]} 上面`;
    }),
  );

  // 规则 2：每条消息只出现一次，不同时出现在正文和排队区
  add(
    "重复",
    spans((rows, queue) => {
      const u = users(rows);
      const twice = u.find((k, i) => u.indexOf(k) !== i);
      const both = queue.map(nameOfChainText).find(k => k && u.includes(k));
      return (twice && `${twice} 在正文里出现两次`) || (both && `${both} 同时在正文和排队区`);
    }),
  );

  // 规则 3：回答位置（总结始终在乙下面）与不消失（rAF 真实绘制帧采到整段消失/错位即报，防止本机快回读掩盖 Codex P3）
  const marked = views.some(v => v[1].some(x => x.sum));
  add(
    "回答位置",
    spans(rows => {
      const a = rows.findIndex(x => !x.u && (marked ? x.sum : x.text.includes("甲收到")));
      const b = rows.findIndex(x => x.u && nameOfChainText(x.text) === "乙");
      return a >= 0 && b > a && "总结画在 乙 上面";
    }),
    0,
  );
  const between = (rows, a, b) => {
    const i = rows.findIndex(x => x.u && nameOfChainText(x.text) === a);
    const j = rows.findIndex(x => x.u && nameOfChainText(x.text) === b);
    return i < 0 || j < i ? null : j - i - 1;
  };
  for (const [a, b] of [
    ["首", "甲"],
    ["甲", "乙"],
    ["乙", "丙"],
    ["停", "丁"],
  ]) {
    let seen = false;
    add(
      "过程消失",
      spans(rows => {
        const n = between(rows, a, b);
        if (n > 0) seen = true;
        return seen && n === 0 && `${a} 和 ${b} 之间的过程不见了`;
      }),
      0,
    );
  }
  const shownOnce = new Set();
  add(
    "消息消失",
    spans((rows, queue) => {
      const u = users(rows);
      for (const k of u) shownOnce.add(k);
      const gone = CHAIN_NAMES.find(
        k => shownOnce.has(k) && !u.includes(k) && !queue.some(q => nameOfChainText(q) === k) && u.some(x => CHAIN_NAMES.indexOf(x) < CHAIN_NAMES.indexOf(k)),
      );
      return gone && `${gone} 从正文里不见了`;
    }),
    0,
  );
  let bingRan = false;
  add(
    "过程消失",
    spans(rows => {
      const i = rows.findIndex(x => x.u && nameOfChainText(x.text) === "丙");
      if (i < 0) return false;
      const own = rows.slice(i + 1).filter(x => !x.u);
      const has = own.some(x => /^(已处理|用时)/.test(x.text));
      const answered = own.some(x => x.text.startsWith("丙收到"));
      if (has && answered) bingRan = true;
      return bingRan && !has && "丙 的过程不见了（这一轮没有引导）";
    }),
    0,
  );

  // 规则 4：一条消息从出现到结束，除了上面的内容变长把它往下推，自己不换位置（覆盖用户间相对顺序与用户-非用户稳定内容行相对位置）
  const firstRelMap = new Map();
  const firstUserContentRelMap = new Map();
  const contentAnchorKey = row => {
    if (!row || row.u) return null;
    const text = String(row.text || "").trim();
    if (!text || /^(?:用时|已处理|正在思考|正在运行)/.test(text)) return null;
    const sig = text.replace(/\s+/g, " ").slice(0, 24);
    return sig.length >= 4 ? sig : null;
  };
  add(
    "位置跳换",
    spans(rows => {
      const u = users(rows);
      for (let i = 0; i < u.length; i += 1) {
        for (let j = i + 1; j < u.length; j += 1) {
          const a = u[i];
          const b = u[j];
          const pairKey = a < b ? `${a}|${b}` : `${b}|${a}`;
          const rel = a < b ? 1 : -1;
          if (!firstRelMap.has(pairKey)) {
            firstRelMap.set(pairKey, rel);
          } else if (firstRelMap.get(pairKey) !== rel) {
            return `${a} 与 ${b} 的上下相对位置发生跳换`;
          }
        }
      }
      // 追踪稳定非用户行（过程步骤/回答块）与用户消息的相对上下位置：同帧去重后只采唯一锚点，防止同名行歧义
      const anchorCount = new Map();
      for (const row of rows) {
        const key = contentAnchorKey(row);
        if (key) anchorCount.set(key, (anchorCount.get(key) ?? 0) + 1);
      }
      const userPos = new Map();
      rows.forEach((row, idx) => {
        if (!row?.u) return;
        const name = nameOfChainText(row.text);
        if (name && !userPos.has(name)) userPos.set(name, idx);
      });
      for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
        const key = contentAnchorKey(rows[rIdx]);
        if (!key || anchorCount.get(key) !== 1) continue;
        for (const [uName, uIdx] of userPos.entries()) {
          const relKey = `${uName}::${key}`;
          const rel = uIdx < rIdx ? 1 : -1;
          if (!firstUserContentRelMap.has(relKey)) {
            firstUserContentRelMap.set(relKey, rel);
          } else if (firstUserContentRelMap.get(relKey) !== rel) {
            return `${uName} 与“${key}”的上下相对位置发生跳换`;
          }
        }
      }
      return false;
    }),
  );

  // 读历史（P7）：引导被接收后读历史接口里必须包含它
  for (const [k, ok] of reads) {
    if (!ok) problems.push(`读历史：${k} 被接收后，读历史接口里没有它`);
  }

  // 规则 5：结束时和重新打开后次序、时间、用时相同；用时和录制里的实际时长相差 <= 2 秒
  const brief = rows =>
    rows.map(x =>
      x.u ? `【${nameOfChainText(x.text) ?? x.text}】${x.time || ""}` : (x.text.match(/^(已处理|用时) ?[\d分秒 ]+/)?.[0]?.trim() ?? x.text.slice(0, 12)),
    );
  const before = brief(live);
  const after = brief(reloaded);
  const common = after.find(x => x.startsWith("【") && before.includes(x)) ?? before.find(x => x.startsWith("【"));
  const cut = list => list.slice(Math.max(0, list.indexOf(common))).join(" → ");
  if (cut(before) !== cut(after)) {
    problems.push(`刷新前后不一致：前[${cut(before)}] vs 后[${cut(after)}]`);
  }
  const qNorm = list => list.map(q => `${nameOfChainText(q) ?? q}:${/暂停/.test(q) ? "暂停" : "排队"}`).join(",");
  if (qNorm(queueLive) !== qNorm(queueReloaded)) {
    problems.push(`刷新前后排队区不一致：前[${qNorm(queueLive)}] vs 后[${qNorm(queueReloaded)}]`);
  }

  // 用时校验（阶段 0.6 第 4.2 节第 5 条：用时和录制里的实际时长相差 <= 2 秒）
  // 优先采用录制中后端交付时间戳差（甲.sentAtMs - 首.sentAtMs），消除新建会话冷启动进程耗时干扰；
  // 录制缺失真实时间戳时回退到点击时刻差。
  const recFirst = recordedClicks.find(c => c?.[1] === "发送 首")?.[0];
  const recSteerA = recordedClicks.find(c => c?.[1] === "引导 甲")?.[0];
  const actualSec =
    typeof r?.recordedFirstSegmentSec === "number" && Number.isFinite(r.recordedFirstSegmentSec) && r.recordedFirstSegmentSec > 0
      ? r.recordedFirstSegmentSec
      : Number.isFinite(recFirst) && Number.isFinite(recSteerA) && recSteerA > recFirst
        ? (recSteerA - recFirst) / 1000
        : null;
  if (actualSec != null) {
    // 严格仅从结束态（live 与 reloaded）读取【首】→【甲】区段结算后的“用时 XX秒”（严禁拿流式“已处理”冒充，缺失必报错）
    const extractFirstSegmentDurationSec = rows => {
      const firstIdx = rows.findIndex(x => x?.u && nameOfChainText(x.text) === "首");
      if (firstIdx < 0) return null;
      const nextUserOffset = rows.slice(firstIdx + 1).findIndex(x => x?.u);
      const segRows = nextUserOffset >= 0 ? rows.slice(firstIdx + 1, firstIdx + 1 + nextUserOffset) : rows.slice(firstIdx + 1);
      for (const row of segRows) {
        const m = String(row?.text || "").match(/^用时 ?(?:(\d+)分)?(\d+)秒/);
        if (m) return Number(m[1] ?? 0) * 60 + Number(m[2]);
      }
      return null;
    };
    const liveDurSec = extractFirstSegmentDurationSec(liveTop);
    const reloadedDurSec = extractFirstSegmentDurationSec(reloadedTop);
    if (liveDurSec == null) {
      problems.push("用时：结束时 首 那一段缺少用时摘要");
    }
    if (reloadedDurSec == null) {
      problems.push("用时：刷新后 首 那一段缺少用时摘要");
    }
    const checkedSec = liveDurSec ?? reloadedDurSec;
    if (checkedSec != null && Math.abs(checkedSec - actualSec) > durationToleranceSec) {
      problems.push(
        `用时：首 那一段显示 ${checkedSec} 秒，录制实际约 ${actualSec.toFixed(1)} 秒（差 ${Math.abs(checkedSec - actualSec).toFixed(1)} 秒，上限 ${durationToleranceSec} 秒）`,
      );
    } else if (liveDurSec != null && reloadedDurSec != null && Math.abs(reloadedDurSec - actualSec) > durationToleranceSec) {
      problems.push(
        `用时：刷新后 首 那一段显示 ${reloadedDurSec} 秒，录制实际约 ${actualSec.toFixed(1)} 秒（差 ${Math.abs(reloadedDurSec - actualSec).toFixed(1)} 秒，上限 ${durationToleranceSec} 秒）`,
      );
    }
  }

  // 规则 6：结束或停止后，没有停止按钮、“正在思考”；停止时没生效的那条在排队区标“已暂停”，没有接着执行
  if (r.stopShown) problems.push("停止后仍显示停止按钮");
  if (live.some(x => !x.u && /正在思考|正在运行/.test(x.text))) {
    problems.push("停止后仍显示“正在思考”或“正在运行”");
  }
  for (const [when, rows, queue] of [
    ["停止后", live, queueLive],
    ["刷新后", reloaded, queueReloaded],
  ]) {
    if (users(rows).includes("丁")) continue;
    const row = queue.find(q => nameOfChainText(q) === "丁");
    if (!row) problems.push(`丢失：${when} 丁 不在正文，也不在排队区`);
    else if (!/暂停/.test(row)) problems.push(`${when} 丁 在排队区，但没有标“已暂停”：${row}`);
  }
  const dingIdx = live.findIndex(x => x.u && nameOfChainText(x.text) === "丁");
  const extraAfterDing = dingIdx < 0 ? null : live.slice(dingIdx + 1).find(x => !x.u && !/^(已停止|用时|已处理)(\s|\d|$)/.test(x.text));
  if (extraAfterDing) {
    problems.push(`停止后又接着执行了 丁：${extraAfterDing.text.slice(0, 28)}`);
  }

  // 规则 7（阶段 0.6 返工新增）：点停止的那一轮显示“已停止”，状态不是失败，页面上没有错误文字
  const stoppedTurn = r?.stoppedTurn ?? null;
  if (stoppedTurn) {
    const errMsg =
      typeof stoppedTurn.error === "string"
        ? stoppedTurn.error
        : typeof stoppedTurn.error?.message === "string"
          ? stoppedTurn.error.message
          : stoppedTurn.error
            ? JSON.stringify(stoppedTurn.error)
            : "";
    if (stoppedTurn.status === "failed") {
      problems.push(`停止态：停 这一轮标成了失败${errMsg ? `：${errMsg.slice(0, 80)}` : ""}`);
    } else if (stoppedTurn.status !== "interrupted") {
      problems.push(`停止态：停 这一轮状态不是已停止（实际 ${String(stoppedTurn.status ?? "空")}）`);
    }
    if (errMsg) {
      problems.push(`停止态：停 这一轮携带了错误字段：${errMsg.slice(0, 80)}`);
    }
  }
  const errorNoticesLive = Array.isArray(r?.errorNoticesLive) ? r.errorNoticesLive : [];
  const errorNoticesReloaded = Array.isArray(r?.errorNoticesReloaded) ? r.errorNoticesReloaded : [];
  for (const [when, rows, notices] of [
    ["停止后", live, errorNoticesLive],
    ["刷新后", reloaded, errorNoticesReloaded],
  ]) {
    const stopIdx = rows.findIndex(x => x?.u && nameOfChainText(x.text) === "停");
    if (stopIdx >= 0) {
      const afterStop = rows.slice(stopIdx + 1);
      const nextUserOffset = afterStop.findIndex(x => x?.u);
      const stopTurnRows = nextUserOffset >= 0 ? afterStop.slice(0, nextUserOffset) : afterStop;
      const hasStoppedLabel = stopTurnRows.some(x => !x?.u && /已停止/.test(String(x?.text || "")));
      if (!hasStoppedLabel) {
        problems.push(`停止态：${when} 停 这一轮没有显示“已停止”`);
      }
    } else if (stoppedTurn) {
      problems.push(`停止态：${when} 页面中未找到 停 这一轮`);
    }
    const rowErr = rows.find(x => x?.err === 1);
    const firstErrText = notices[0] || (rowErr ? String(rowErr.text || "").slice(0, 80) : "");
    if (firstErrText) {
      problems.push(`停止态：${when} 页面上出现错误文字：${firstErrText}`);
    }
  }

  return {
    unmeasuredReasons: [],
    problems,
    preconditions: {
      seenUsers: [...seenUsers],
      receivedSteerReceipts,
      processBeforeFirstSteer,
      reloadedRows: reloaded.length,
      frameCount,
    },
  };
}

async function submitInPage(cdp, text) {
  await cdp.eval(`(() => {
    const el = document.querySelector('.ProseMirror');
    if (!el) throw new Error('找不到输入框');
    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
  })()`);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace" });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace" });
  await cdp.send("Input.insertText", { text });
  await waitForPageCondition(cdp, `(() => { const b = document.querySelector('[data-role="composer-send-button"]'); return Boolean(b && !b.disabled); })()`, {
    timeoutMs: 8000,
  });
  await cdp.eval(`(() => {
    const b = document.querySelector('[data-role="composer-send-button"]');
    if (!b || b.disabled) throw new Error('发送按钮不可点击');
    b.click();
  })()`);
}

async function clickSteerInPage(cdp) {
  await waitForPageCondition(
    cdp,
    `(() => { const b = document.querySelector('[data-role="queued-steer-btn"]:not([disabled])'); return Boolean(b && b.getBoundingClientRect().width > 0); })()`,
    { timeoutMs: 10000 },
  );
  await cdp.eval(`(() => {
    const b = document.querySelector('[data-role="queued-steer-btn"]:not([disabled])');
    if (!b) throw new Error('找不到引导按钮');
    b.scrollIntoView({ block: 'nearest' });
    b.click();
  })()`);
}

async function clickStopInPage(cdp) {
  await waitForPageCondition(
    cdp,
    `(() => [...document.querySelectorAll("button")].some(b => b.getBoundingClientRect().width > 0 && /停止/.test((b.getAttribute("aria-label") || "") + (b.title || ""))))()`,
    { timeoutMs: 10000 },
  );
  await cdp.eval(`(() => {
    const b = [...document.querySelectorAll("button")].find(x => x.getBoundingClientRect().width > 0 && /停止/.test((x.getAttribute("aria-label") || "") + (x.title || "")));
    if (!b) throw new Error('找不到停止按钮');
    b.click();
  })()`);
}

/** 运行单项 E24 完整链路回放场景。 */
export async function runE24({ fixtureName, device, assetRoot, fixturesDir, limits }) {
  const rerunCmd = "npm run experience:check -- --only E24";
  const file = resolveChainFixturePath(fixturesDir, fixtureName);
  if (!file) {
    return [
      makeCheckResult({
        id: "E24",
        target: fixtureName,
        device,
        unmeasuredReasons: [`缺少链路录制文件（${fixtureName}.json.gz）`],
        rerunCmd,
      }),
    ];
  }

  const raw = loadRecording(file);
  const rawThreadId = raw.threadId || raw.id || "";
  const backend = raw.backend || backendOf(rawThreadId);
  const rawInstance = (raw.events || []).map(([, ev]) => parseJsonSafe(ev)?.params?.thread?.instanceId).find(Boolean);
  const threadId = `th-chain-${backend}`;
  const mobile = device === "手机";

  const identities = inspectRecordedIdentities(raw);
  const steps = classifyNetSteps(raw, identities);
  const allEvents = (raw.events || [])
    .map(([t, ev]) => [Number(t) || 0, parseJsonSafe(ev)])
    .filter(([, ev]) => ev && typeof ev === "object")
    .map(([t, ev]) => {
      const { channelEpoch, channelSequence, ...rest } = ev;
      return [t, rest];
    });
  const recordedHistDesc = Array.isArray(raw.history) ? raw.history : (raw.history?.data ?? []);
  const recordedFirstTurnId =
    allEvents.find(([, ev]) => ev.method === "turn/started")?.at(1)?.params?.turn?.id ||
    allEvents.find(([, ev]) => ev.method === CLAUDE_HISTORY_EVENT && ev.params?.turns?.length > 0)?.at(1)?.params?.turns?.[0]?.id ||
    `turn-chain-${backend}-1`;

  // 动态 ID 映射：录制里的原始 clientId -> 页面真实发送时生成的 clientUserMessageId
  const clientIdMap = new Map();
  const remap = value => {
    let text = JSON.stringify(value);
    if (rawThreadId) text = text.replaceAll(rawThreadId, threadId);
    if (rawInstance) text = text.replaceAll(rawInstance, `${backend}:local`);
    for (const [recCid, actualCid] of clientIdMap.entries()) {
      if (recCid && actualCid && recCid !== actualCid) {
        text = text.replaceAll(recCid, actualCid);
      }
    }
    return JSON.parse(text);
  };

  const app = await openWorkspaceApp({
    assetRoot,
    history: { [threadId]: [] },
    startThread: threadId,
    allowEmptyHistory: true,
    mobile,
    desktop: !mobile,
    width: mobile ? 390 : 1440,
    height: mobile ? 844 : 1000,
    cpu: 1,
    patchState: base => ({
      threads: {
        ...base.threads,
        [threadId]: {
          ...(base.threads["th-empty"] || base.threads["th-conv-rich"]),
          id: threadId,
          title: `E24 ${backend}`,
          backend,
          instanceId: `${backend}:local`,
          status: { type: "idle" },
          priority: { active: false, attentionState: "idle" },
          capabilities: {
            ...(base.threads["th-conv-rich"]?.capabilities || {}),
            supportsSteering: true,
            canQueue: true,
            canStop: true,
          },
        },
      },
      historyByThread: { ...base.historyByThread, [threadId]: [] },
      queuesByThread: {
        ...base.queuesByThread,
        [threadId]: { queuedMessages: [], queuedEdits: [], queueEpoch: "parity-q-1", queueRevision: 0 },
      },
    }),
  });

  try {
    const { mock, cdp } = app;
    const ledger = createMockChainLedger({
      mock,
      threadId,
      backend,
      getRecordedFinalHistory: () => remap([...recordedHistDesc].reverse()),
    });
    const recordedSteerReads = new Map();
    const recordedSteerReadMissing = new Set();
    for (const entry of raw.reads || []) {
      if (Array.isArray(entry) && typeof entry[0] === "string") {
        if (entry.length > 2 && entry[2]) {
          const histList = Array.isArray(entry[2]) ? entry[2] : (entry[2]?.data ?? null);
          if (Array.isArray(histList)) recordedSteerReads.set(entry[0], histList);
        } else if (entry[1] === false) {
          recordedSteerReadMissing.add(entry[0]);
        }
      }
    }
    const firstUserSentAtMs =
      allEvents
        .map(([, ev]) => ev?.params?.item)
        .find(it => it?.type === "userMessage" && nameOfChainText(extractUserText(it)) === "首" && typeof it.sentAtMs === "number")?.sentAtMs ?? null;
    await cdp.eval(`${E24_RECORDER_SCRIPT(threadId)}; 1`);

    let eventIdx = 0;
    let lastPushedMethod = "";
    const pushEventsUntil = async limitMs => {
      let prevT = eventIdx > 0 ? allEvents[eventIdx - 1][0] : 0;
      while (eventIdx < allEvents.length && allEvents[eventIdx][0] <= limitMs) {
        const [t, rawEv] = allEvents[eventIdx];
        const rawGap = eventIdx > 0 ? Math.max(0, t - prevT) : 0;
        let delay = compressGapMs(rawGap, { maxGapMs: 220, speed: 1 });
        // 当正文待生效消息与队列清空分成两次独立事件推送（同毫秒写入但分帧到达）时，保留 40ms 分包间隔，
        // 避免同一次 Node 循环把两条事件合包而掩盖 P12（正文与排队区双现 2～3 帧）。
        if (delay === 0 && lastPushedMethod.startsWith("item/") && rawEv.method === "thread/queue/changed") {
          delay = 40;
        }
        if (delay > 0) await sleep(delay);
        const ev = remap(rawEv);
        ledger.applyEvent(ev);
        mock.pushEvent(ev);
        lastPushedMethod = rawEv.method || "";
        prevT = t;
        eventIdx += 1;
      }
    };

    let activeActionStep = null;
    let actionDoneResolve = null;
    let receivedSteerReceipts = 0;
    const pageClicks = [];
    const reads = [];

    const waitActionDone = () =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`等待动作回执超时：${activeActionStep?.kind || "send"} ${activeActionStep?.name || ""}`)), 15000);
        actionDoneResolve = () => {
          clearTimeout(timer);
          resolve();
        };
      });

    mock.setActionHandler(async (pathname, body, { receiptId }) => {
      const action = pathname.slice("/api/action/".length);
      // 发送首条（无对应 net 记录时合成回执；严禁用 Date.now() 伪造 sentAtMs 破坏录制时间轴）
      if (action === "send" && activeActionStep?.syntheticFirst) {
        const actualCid = body.clientUserMessageId || body.clientId || "";
        const recCid = identities.byName.get("首");
        if (recCid && actualCid) clientIdMap.set(recCid, actualCid);
        const result = {
          ok: true,
          confirmed: true,
          threadId,
          turnId: recordedFirstTurnId,
          deliveryState: "accepted",
          clientUserMessageId: actualCid,
          clientId: actualCid,
          ...(firstUserSentAtMs ? { sentAtMs: firstUserSentAtMs } : {}),
        };
        const done = actionDoneResolve;
        actionDoneResolve = null;
        if (done) done();
        return { status: 200, data: { requestId: receiptId, state: "completed", result } };
      }

      const step = activeActionStep;
      if (!step) return null;

      if (action === "send" && step.kind === "send") {
        const actualCid = body.clientUserMessageId || body.clientId || "";
        if (step.recordedClientId && actualCid) clientIdMap.set(step.recordedClientId, actualCid);
        await pushEventsUntil(step.to);
        const responseObj = remap(step.body || { requestId: receiptId, state: "completed", result: { ok: true } });
        responseObj.requestId = receiptId;
        if (responseObj.result?.queuedMessages) ledger.syncQueue(responseObj.result);
        const done = actionDoneResolve;
        actionDoneResolve = null;
        if (done) done();
        return { status: 200, data: responseObj };
      }

      if (action === "steerQueued" && step.kind === "steer") {
        await pushEventsUntil(step.to);
        const steerHistDesc = recordedSteerReads.get(step.name);
        if (steerHistDesc) {
          // 按录制时刻真实后端 /api/read/history 快照同步（如 Codex 未落盘运行中工具），确保前端 reloadThread 与真实一致。
          ledger.setSteerReadSnapshot(remap([...steerHistDesc].reverse()));
        } else if (recordedSteerReadMissing.has(step.name)) {
          // 兼容旧格式录制（reads 仅含 [name, false] 无完整快照）：从当前历史读回中移除未落盘的该引导项，确保 P7 不漏报。
          const filtered = ledger
            .getCurrentTurns()
            .map(turn => ({
              ...turn,
              items: Array.isArray(turn?.items)
                ? turn.items.filter(it => !(it?.type === "userMessage" && nameOfChainText(extractUserText(it)) === step.name))
                : turn?.items,
            }))
            .filter(turn => !Array.isArray(turn?.items) || turn.items.length > 0);
          ledger.setSteerReadSnapshot(filtered);
        }
        const responseObj = remap(step.body || { requestId: receiptId, state: "completed", result: { ok: true } });
        responseObj.requestId = receiptId;
        if (responseObj.result?.queuedMessages) ledger.syncQueue(responseObj.result);
        receivedSteerReceipts += 1;
        const done = actionDoneResolve;
        actionDoneResolve = null;
        if (done) done();
        return { status: 200, data: responseObj };
      }

      if (/^stop|interrupt/.test(action) && step.kind === "stop") {
        await pushEventsUntil(step.to);
        const responseObj = remap(step.body || { requestId: receiptId, state: "completed", result: { ok: true } });
        responseObj.requestId = receiptId;
        const done = actionDoneResolve;
        actionDoneResolve = null;
        if (done) done();
        return { status: 200, data: responseObj };
      }

      return null;
    });

    const recordClick = async label => {
      const t = await cdp.eval("Math.round(performance.now() - window.__e24.t0)");
      pageClicks.push([t, label]);
    };

    // 1. 发送【首】
    const hasExplicitFirst = steps[0]?.kind === "send" && steps[0]?.name === "首";
    if (!hasExplicitFirst) {
      activeActionStep = { syntheticFirst: true, kind: "send", name: "首" };
      const done = waitActionDone();
      await recordClick("发送 首");
      await submitInPage(cdp, CHAIN_PROMPTS.首);
      await done;
      activeActionStep = null;
    }

    // 2. 按录制时间轴逐段推送事件并执行页面真实交互
    for (const step of steps) {
      await pushEventsUntil(Math.max(0, step.from - 1));
      activeActionStep = step;
      const done = waitActionDone();
      if (step.kind === "send") {
        const label = step.name === "首" || step.name === "停" ? `发送 ${step.name}` : `排队 ${step.name}`;
        await recordClick(label);
        await submitInPage(cdp, CHAIN_PROMPTS[step.name] || `【${step.name}】`);
        await done;
      } else if (step.kind === "steer") {
        await recordClick(`引导 ${step.name}`);
        await clickSteerInPage(cdp);
        await done;
        await sleep(60);
        // 立刻通过 /api/read/history 核对引导被接收后读历史接口里是否可见（P7）
        const histResp = await cdp.eval(
          `fetch("/api/read/history", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ threadId: ${JSON.stringify(threadId)} }) }).then(r => r.json()).catch(() => null)`,
        );
        const visibleInHistory = JSON.stringify(histResp?.data ?? histResp ?? {}).includes(`【${step.name}】`);
        reads.push([step.name, visibleInHistory]);
      } else if (step.kind === "stop") {
        await recordClick("停止");
        await clickStopInPage(cdp);
        await done;
      }
      activeActionStep = null;
    }

    // 3. 推完剩余全部事件并稳定采样（若【首】段滚出虚拟列表顶部，滚到顶补充采样供用时核对）
    await pushEventsUntil(Number.MAX_SAFE_INTEGER);
    await sleep(700);
    const liveSnap = await cdp.eval(SNAPSHOT_ROWS_SCRIPT(threadId));
    const recorderData = await cdp.eval(
      `(() => { window.__e24.active = false; return { views: window.__e24.views, frames: window.__e24.frames, errors: window.__ux?.errors || [] }; })()`,
    );
    const topCaptureUnmeasuredReasons = [];
    const captureTopIfNeeded = async (snapRows, stageLabel) => {
      if (snapRows.some(x => x?.u && nameOfChainText(x.text) === "首")) return snapRows;
      // 先像用户那样往上翻一下，退出跟随，再滚到顶。页面规则是“只有用户操作才取消跟随”，脚本直接改 scrollTop 会被拉回底部
      const at = await cdp.eval(
        `(() => { const r = window.__ux.scroller().getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`,
      );
      if (mobile) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at.x, y: at.y - 60 }] });
        for (let k = 1; k <= 6; k += 1) {
          await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: at.x, y: at.y - 60 + k * 20 }] });
          await sleep(12);
        }
        await sleep(40);
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else {
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: at.x, y: at.y, deltaX: 0, deltaY: -240 });
      }
      await sleep(120);
      // 阶段 1 返工第 0 节（D7）& 验收修复（Neon P5）：做完手势后还在跟随底部或缺少 data-auto-follow 属性，均报“没测到”，不能报通过。
      const followAttr = await cdp.eval(`(() => {
        const pane = document.querySelector('.conversation-pane[data-thread-id=${JSON.stringify(threadId)}]');
        // 阶段 3.6（3.6-9② / OPT-049 P-4a）：多保活槽并存时限定激活保活槽（或 [role="log"]），防回退命中第 0 号隐藏槽。
        const activeHost = pane?.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"]') || null;
        const scroller =
          activeHost?.querySelector('[role="log"], [data-role="transcript-scroll-container"], .transcript-scroll') ||
          pane?.querySelector('[role="log"]') ||
          activeHost?.querySelector('[data-role="virtual-transcript-list"]')?.closest?.('[role="log"]') ||
          activeHost?.querySelector('[data-role="virtual-transcript-list"]')?.parentElement;
        const host =
          activeHost || scroller?.closest?.('[data-engine="virtual-transcript"][data-keepalive-active="true"]') || scroller?.closest?.('[data-engine="virtual-transcript"]') || null;
        return host?.getAttribute('data-auto-follow') ?? null;
      })()`);
      if (followAttr !== "false") {
        topCaptureUnmeasuredReasons.push(
          followAttr === "true"
            ? `${stageLabel}顶部补采做完用户上翻手势后仍在跟随底部`
            : `${stageLabel}顶部补采未读到有效的 data-auto-follow 状态（实际=${String(followAttr)}）`,
        );
        return snapRows;
      }
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await cdp.eval(`(() => {
          const pane = document.querySelector('.conversation-pane[data-thread-id=${JSON.stringify(threadId)}]');
          const activeHost = pane?.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"]') || null;
          const scroller =
            activeHost?.querySelector('[role="log"], [data-role="transcript-scroll-container"], .transcript-scroll') ||
            pane?.querySelector('[role="log"]') ||
            activeHost?.querySelector('[data-role="virtual-transcript-list"]')?.closest?.('[role="log"]') ||
            activeHost?.querySelector('[data-role="virtual-transcript-list"]')?.parentElement;
          if (scroller) scroller.scrollTop = 0;
        })()`);
        await sleep(160);
        const topSnap = await cdp.eval(SNAPSHOT_ROWS_SCRIPT(threadId));
        if (topSnap.rows.some(x => x?.u && nameOfChainText(x.text) === "首")) return topSnap.rows;
      }
      const fallbackSnap = await cdp.eval(SNAPSHOT_ROWS_SCRIPT(threadId));
      return fallbackSnap.rows;
    };
    const liveTopRows = await captureTopIfNeeded(liveSnap.rows, "实时画面");

    // 4. 模拟重新打开（真实 Page.reload），模拟后端返回录制里的完整历史与最终队列
    const finalHistoryChronological = remap([...recordedHistDesc].reverse());
    const finalQueue = raw.queueEnd ? remap(raw.queueEnd) : null;
    ledger.setFinalState({ historyChronological: finalHistoryChronological, queueSnapshot: finalQueue });
    mock.setActionHandler(null);

    await cdp.eval(`window.__e24ReloadToken = "before"; 1`);
    await cdp.send("Page.reload");
    await waitForPageCondition(
      cdp,
      `(() => {
        if (window.__e24ReloadToken === "before") return false;
        const p = document.querySelector('.conversation-pane[data-thread-id=${JSON.stringify(threadId)}]');
        if (!p) return false;
        return [...p.querySelectorAll('[data-role="virtual-transcript-list"] > [data-index]')].some(e => e.getBoundingClientRect().height > 0 && e.innerText.trim());
      })()`,
      { timeoutMs: 20000 },
    );
    await sleep(700);
    const reloadSnap = await cdp.eval(SNAPSHOT_ROWS_SCRIPT(threadId));
    const reloadTopRows = await captureTopIfNeeded(reloadSnap.rows, "刷新后");
    const reloadErrors = await cdp.eval("window.__ux?.errors || []");

    const allErrors = [...(recorderData.errors || []), ...(reloadErrors || [])];
    const findRecordedUserSentAtMs = name => {
      for (const turn of [...recordedHistDesc].reverse()) {
        for (const it of turn?.items || []) {
          if (it?.type === "userMessage" && nameOfChainText(extractUserText(it)) === name && typeof it.sentAtMs === "number") {
            return it.sentAtMs;
          }
        }
      }
      for (const [, ev] of allEvents) {
        const it = ev?.params?.item;
        if (it?.type === "userMessage" && nameOfChainText(extractUserText(it)) === name && typeof it.sentAtMs === "number") {
          return it.sentAtMs;
        }
      }
      return null;
    };
    const recFirstSentMs = findRecordedUserSentAtMs("首");
    const recSteerASentMs = findRecordedUserSentAtMs("甲");
    const recordedFirstSegmentSec =
      recFirstSentMs != null && recSteerASentMs != null && recSteerASentMs > recFirstSentMs ? (recSteerASentMs - recFirstSentMs) / 1000 : null;
    const stoppedTurn =
      finalHistoryChronological.find(t => (t?.items || []).some(it => it?.type === "userMessage" && nameOfChainText(extractUserText(it)) === "停")) ?? null;
    const judged = judgeChainReplay(
      {
        views: recorderData.views,
        live: liveSnap.rows,
        liveTop: liveTopRows,
        queueLive: liveSnap.queue,
        errorNoticesLive: liveSnap.errorNotices || [],
        stopShown: liveSnap.stopShown,
        reloaded: reloadSnap.rows,
        reloadedTop: reloadTopRows,
        queueReloaded: reloadSnap.queue,
        errorNoticesReloaded: reloadSnap.errorNotices || [],
        stoppedTurn: stoppedTurn ? { id: stoppedTurn.id, status: stoppedTurn.status, error: stoppedTurn.error ?? null } : null,
        clicks: pageClicks,
        recordedClicks: raw.clicks || pageClicks,
        recordedFirstSegmentSec,
        reads,
        receivedSteerReceipts,
        frameCount: recorderData.frames,
      },
      limits,
    );

    const allUnmeasuredReasons = [...topCaptureUnmeasuredReasons, ...judged.unmeasuredReasons];
    const problemLimit = Number.isFinite(Number(limits?.["E24.problems"])) ? Number(limits["E24.problems"]) : 0;
    const passed = allUnmeasuredReasons.length === 0 && judged.problems.length <= problemLimit;
    return [
      makeCheckResult({
        id: "E24",
        target: fixtureName,
        device,
        passed,
        errors: allErrors,
        unmeasuredReasons: allUnmeasuredReasons,
        preconditions: judged.preconditions,
        value: judged.problems.length,
        limit: problemLimit,
        summary: passed
          ? `7 项链路规则全部符合（采样 ${recorderData.views.length} 次状态变化，引导回执 ${receivedSteerReceipts} 次）`
          : `发现 ${judged.problems.length} 处问题（上限 ${problemLimit}）：${judged.problems[0]}`,
        details: judged.problems,
        rerunCmd,
      }),
    ];
  } finally {
    await app.close();
  }
}
