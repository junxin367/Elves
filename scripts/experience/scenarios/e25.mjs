// E25（阶段 1-A）：Codex 回答写到 4 秒时刷新页面，读历史的结果比推送晚 300 毫秒。
// 必须满足：刷新后读历史 ≤ 3 次；看到正文后出字间隔 P95 ≤ 200ms、每次出字 P95 ≤ 40 字；写完 2 秒后画面一字不差。
// 只提供分析函数、场景运行函数与单独运行入口，由协调者接入 check.mjs。

import { pathToFileURL } from "node:url";
import { expectedVisibleMarkdownChars, expectedVisibleMarkdownText, makeCheckResult, pct, round1, sleep } from "../probe.mjs";
import {
  DEFAULT_FIXTURES_DIR,
  buildHistory,
  loadRecording,
  openCodexRemoteApp,
  resolveFixturePath,
  runSingleCheckScenarioCli,
  syncMockTurn,
} from "../replay.mjs";

const THREAD_ID = "th-conv-rich";
const REFRESH_AT_MS = 4000;
const DEFAULT_SLOW_MS = 300;
const EPOCH = "e25-epoch-1";

export const DEFAULT_E25_LIMITS = Object.freeze({
  "E25.historyReads": 3,
  "E25.gapP95Ms": 200,
  "E25.gapMaxMs": 1000,
  "E25.firstSeenMs": 2000,
  "E25.jumpP95Chars": 40,
  "E25.missingChars": 0,
});

function encodeWsTextFrame(payload) {
  const buf = Buffer.from(JSON.stringify(payload));
  const head = Buffer.alloc(buf.length < 126 ? 2 : buf.length < 65536 ? 4 : 10);
  head[0] = 0x81;
  if (head.length === 2) {
    head[1] = buf.length;
  } else if (head.length === 4) {
    head[1] = 126;
    head.writeUInt16BE(buf.length, 2);
  } else {
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(buf.length), 2);
  }
  return Buffer.concat([head, buf]);
}

function createCodexLiveEmitter(mock, threadId, baseHistory, turnId) {
  const turn = { id: turnId, status: "inProgress", items: [] };
  const journal = [];
  let seq = 1;
  const rawPush = mock.pushEvent.bind(mock);
  const push = event => {
    const stamped = { ...event, channelEpoch: EPOCH, channelSequence: (seq += 1) };
    journal.push(stamped);
    rawPush(stamped);
  };
  return {
    turn,
    journal,
    getSeq: () => seq,
    start() {
      turn.status = "inProgress";
      syncMockTurn(mock, threadId, turn, baseHistory);
      push({ method: "turn/started", params: { threadId, turn: structuredClone(turn) } });
    },
    item(kind, item) {
      const idx = turn.items.findIndex(x => x.id === item.id);
      if (idx < 0) turn.items.push(structuredClone(item));
      else turn.items[idx] = { ...turn.items[idx], ...structuredClone(item) };
      syncMockTurn(mock, threadId, turn, baseHistory);
      push({ method: `item/${kind}`, params: { threadId, turnId, item: structuredClone(idx < 0 ? turn.items.at(-1) : turn.items[idx]) } });
    },
    delta(itemId, text) {
      const target = turn.items.find(x => x.id === itemId);
      const textOffset = target ? (target.text ?? "").length : 0;
      if (target) target.text = (target.text ?? "") + text;
      syncMockTurn(mock, threadId, turn, baseHistory);
      push({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId, delta: text, textOffset } });
    },
    complete() {
      turn.status = "completed";
      syncMockTurn(mock, threadId, turn, baseHistory);
      push({ method: "turn/completed", params: { threadId, turn: structuredClone(turn) } });
    },
  };
}

export function analyzeE25Samples({
  log,
  endPerf = null,
  reads,
  refreshAtEpochMs,
  feedEndedAtEpochMs,
  shownText,
  fullText,
  expectedText = "",
  expectedVisibleChars,
}) {
  const first = log.find(entry => entry[1] > 0) ?? null;
  const after = first ? log.filter(entry => entry[0] >= first[0]) : [];
  const gaps = [];
  const jumps = [];
  let lastGrowthEntry = after[0] ?? null;
  const targetChars = Math.max(fullText?.length || 0, expectedVisibleChars || 0);
  for (let i = 1; i < after.length; i += 1) {
    if (after[i][1] > after[i - 1][1]) {
      const gapMs = after[i][0] - after[i - 1][0];
      // 验收修复（Carbon #5）：保留 endPerf 之后直至字数达标前的恢复帧间隔，不因提前裁切而漏掉后半程长停顿
      if (endPerf == null || after[i - 1][0] <= endPerf) {
        gaps.push(gapMs);
        jumps.push(after[i][1] - after[i - 1][1]);
      }
      lastGrowthEntry = after[i];
    }
  }
  // 若推流结束（endPerf）时仍未显示完应有正文，且距离最后一次增长已停顿，将尾部卡死时长纳入最长间隔统计
  if (endPerf != null && lastGrowthEntry && lastGrowthEntry[0] < endPerf && lastGrowthEntry[1] < Math.ceil(targetChars * 0.95)) {
    const tailStallMs = endPerf - lastGrowthEntry[0];
    if (tailStallMs > 0) gaps.push(tailStallMs);
  }
  const historyReads = reads.filter(t => t >= refreshAtEpochMs && t <= feedEndedAtEpochMs).length;
  const gapP95Ms = gaps.length ? Math.round(pct(gaps, 0.95) ?? 0) : Infinity;
  const gapMaxMs = gaps.length ? Math.round(Math.max(...gaps)) : Infinity;
  const gapMedianMs = gaps.length ? Math.round(pct(gaps, 0.5) ?? 0) : Infinity;
  const jumpP95Chars = jumps.length ? Math.round(pct(jumps, 0.95) ?? 0) : Infinity;
  const jumpMedianChars = jumps.length ? Math.round(pct(jumps, 0.5) ?? 0) : Infinity;
  // 与录制源文本（若提供 expectedText）逐字精确比对，避免仅同 DOM 前后自比放过共同缺字或错字。
  const referenceText = typeof expectedText === "string" && expectedText.length > 0 ? expectedText : fullText;
  const textExactMatch = referenceText.length > 0 && shownText === referenceText && fullText === referenceText;
  const missingChars = textExactMatch ? 0 : Math.max(1, Math.abs(referenceText.length - shownText.length), Math.abs(referenceText.length - fullText.length));
  return {
    historyReads,
    firstSeenMs: first ? Math.round(first[0]) : null,
    growthFrames: gaps.length,
    gapMedianMs,
    gapP95Ms,
    gapMaxMs,
    jumpMedianChars,
    jumpP95Chars,
    shownChars: shownText.length,
    fullChars: fullText.length,
    expectedVisibleChars,
    textExactMatch,
    missingChars,
  };
}

export function evaluateE25(metrics, limits = {}) {
  const mergedLimits = { ...DEFAULT_E25_LIMITS, ...(limits || {}) };
  const limReads = mergedLimits["E25.historyReads"];
  const limGapP95 = mergedLimits["E25.gapP95Ms"];
  const limGapMax = mergedLimits["E25.gapMaxMs"];
  const limFirstSeen = mergedLimits["E25.firstSeenMs"];
  const limJumpP95 = mergedLimits["E25.jumpP95Chars"];
  const limMissing = mergedLimits["E25.missingChars"];

  const reasons = [];
  if (metrics.firstSeenMs === null) {
    reasons.push("刷新后一直到写完都没有看到正文");
  }
  if (metrics.historyReads < 1) {
    reasons.push("刷新后未观测到历史读取请求（延迟模拟未命中）");
  }
  if (metrics.growthFrames < 10) {
    reasons.push(`刷新看到正文后仅观测到 ${metrics.growthFrames} 次出字增长（要求 ≥ 10 次）`);
  }
  const minFullChars = Math.ceil((metrics.expectedVisibleChars || 0) * 0.95);
  if (minFullChars <= 0 || metrics.fullChars < minFullChars) {
    reasons.push(`最终画出的正文字数 ${metrics.fullChars} < 应有字数的 95%（${minFullChars}）`);
  }

  const passed =
    reasons.length === 0 &&
    metrics.historyReads <= limReads &&
    metrics.gapP95Ms <= limGapP95 &&
    metrics.gapMaxMs <= limGapMax &&
    metrics.firstSeenMs <= limFirstSeen &&
    metrics.jumpP95Chars <= limJumpP95 &&
    metrics.missingChars <= limMissing;

  return {
    passed,
    unmeasuredReasons: reasons,
    preconditions: {
      firstSeenMs: metrics.firstSeenMs,
      historyReads: metrics.historyReads,
      growthFrames: metrics.growthFrames,
      fullChars: metrics.fullChars,
      expectedVisibleChars: metrics.expectedVisibleChars,
    },
    value: {
      historyReads: metrics.historyReads,
      firstSeenMs: metrics.firstSeenMs,
      gapP95Ms: Number.isFinite(metrics.gapP95Ms) ? metrics.gapP95Ms : null,
      gapMaxMs: Number.isFinite(metrics.gapMaxMs) ? metrics.gapMaxMs : null,
      jumpP95Chars: Number.isFinite(metrics.jumpP95Chars) ? metrics.jumpP95Chars : null,
      missingChars: metrics.missingChars,
    },
    limit: {
      historyReads: limReads,
      firstSeenMs: limFirstSeen,
      gapP95Ms: limGapP95,
      gapMaxMs: limGapMax,
      jumpP95Chars: limJumpP95,
      missingChars: limMissing,
    },
    summary: `读历史 ${metrics.historyReads} 次（上限 ${limReads}），首见正文 ${metrics.firstSeenMs ?? "未见"}ms（上限 ${limFirstSeen}ms），出字间隔 P95 ${round1(metrics.gapP95Ms)}ms / 最长 ${round1(metrics.gapMaxMs)}ms（上限 ${limGapP95}/${limGapMax}ms），每次出字 P95 ${metrics.jumpP95Chars} 字（上限 ${limJumpP95}），写完 2 秒差 ${metrics.missingChars} 字（上限 ${limMissing}）`,
  };
}

export async function runE25({ assetRoot, fixturesDir = DEFAULT_FIXTURES_DIR, limits = {}, slowMs = DEFAULT_SLOW_MS } = {}) {
  const raw = loadRecording(resolveFixturePath(fixturesDir, "codex-plain"));
  const deltas = raw.events.filter(([, m]) => m?.method === "item/agentMessage/delta").map(([t, m]) => [t, m.params.delta]);
  const t00 = deltas[0]?.[0] ?? 0;
  const fullSourceText = deltas.map(([, d]) => d).join("");
  const expectedText = expectedVisibleMarkdownText(fullSourceText);
  const expectedVisibleChars = expectedVisibleMarkdownChars(fullSourceText);
  const baseHistory = buildHistory(12);

  const app = await openCodexRemoteApp({ assetRoot, threadId: THREAD_ID, baseHistory });

  try {
    const { mock, cdp } = app;
    const live = createCodexLiveEmitter(mock, THREAD_ID, baseHistory, "live-e25");
    const reads = [];

    mock.server.prependListener("upgrade", (req, socket) => {
      const origWrite = socket.write.bind(socket);
      const q = new URL(req.url, "http://localhost").searchParams;
      const after = Number(q.get("after"));
      const known = q.get("epoch") === EPOCH;
      socket.write = (buf, ...args) => {
        if (Buffer.isBuffer(buf) && buf.includes('"remote/streamReady"')) {
          return origWrite(
            encodeWsTextFrame({
              method: "remote/streamReady",
              channelEpoch: EPOCH,
              cursor: known ? after : live.getSeq(),
              reset: !known,
              events: known ? live.journal.filter(e => e.channelSequence > after) : [],
              latest: live.getSeq(),
              pingSupported: true,
            }),
            ...args,
          );
        }
        if (Buffer.isBuffer(buf) && buf.includes('"remote/rpcResult"') && (buf.includes('"totalTurns"') || buf.includes('"queueEpoch"'))) {
          if (buf.includes('"totalTurns"')) reads.push(Date.now());
          setTimeout(() => {
            if (!socket.destroyed) origWrite(buf, ...args);
          }, slowMs);
          return true;
        }
        return origWrite(buf, ...args);
      };
    });

    const reloadProbe = `(() => {
      const R = (window.__e25 = { log: [] });
      let last = -1;
      const tick = () => {
        const s = window.__ux?.scroller?.();
        const row = s?.querySelector('[data-row-id="live-a"]');
        const md = row?.querySelector(".markdown") || row;
        const n = row && window.__ux?.visible?.(row) ? window.__ux.visibleTextNoWs(md, row) : 0;
        if (n !== last) {
          last = n;
          R.log.push([Math.round(performance.now()), n]);
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    })()`;
    const readTextExpr = `(() => {
      const s = window.__ux?.scroller?.();
      const row = s?.querySelector('[data-row-id="live-a"]');
      if (!row || !window.__ux?.visible?.(row)) return "";
      const md = row.querySelector(".markdown") || row;
      return window.__ux.visibleTextString(md, row);
    })()`;

    live.start();
    live.item("completed", { id: "live-u", type: "userMessage", text: "继续" });
    live.item("started", { id: "live-a", type: "agentMessage", status: "inProgress", text: "" });

    const startWall = Date.now();
    let feedEndedAtEpochMs = 0;
    const feedPromise = (async () => {
      for (const [t, d] of deltas) {
        const wait = t - t00 - (Date.now() - startWall);
        if (wait > 0) await sleep(wait);
        live.delta("live-a", d);
      }
      feedEndedAtEpochMs = Date.now();
    })();

    await sleep(REFRESH_AT_MS);
    await cdp.send("Page.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: reloadProbe });
    const refreshAtEpochMs = Date.now();
    await cdp.send("Page.reload");

    await feedPromise;
    const endPerf = await cdp.eval("performance.now()");
    await sleep(2000);
    const shownText = await cdp.eval(readTextExpr);

    live.item("completed", {
      id: "live-a",
      type: "agentMessage",
      status: "completed",
      phase: "final_answer",
      text: live.turn.items.at(-1)?.text ?? "",
    });
    live.complete();
    await sleep(2000 + slowMs * 2);

    const fullText = await cdp.eval(readTextExpr);
    const rawLog = await cdp.eval("window.__e25?.log ?? []");
    const errors = await cdp.eval("window.__ux?.errors ?? []");

    // 验收修复（Carbon #5）：传入完整 rawLog 与 endPerf，使后半程停顿至等待期才补齐的恢复间隔一并计入 gapMaxMs
    const metrics = analyzeE25Samples({
      log: rawLog,
      endPerf,
      reads,
      refreshAtEpochMs,
      feedEndedAtEpochMs,
      shownText,
      fullText,
      expectedText,
      expectedVisibleChars,
    });
    const ev = evaluateE25(metrics, limits);
    return [
      makeCheckResult({
        id: "E25",
        target: "codex-plain",
        device: "电脑",
        passed: ev.passed,
        errors,
        unmeasuredReasons: ev.unmeasuredReasons,
        preconditions: ev.preconditions,
        value: ev.value,
        limit: ev.limit,
        summary: ev.summary,
        rerunCmd: "npm run experience:check -- --only E25",
      }),
    ];
  } finally {
    await app.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runSingleCheckScenarioCli(args =>
    runE25({
      assetRoot: args.assets,
      fixturesDir: args.fixtures,
      slowMs: args.get("slow") ? Number(args.get("slow")) : DEFAULT_SLOW_MS,
    }),
  );
}
