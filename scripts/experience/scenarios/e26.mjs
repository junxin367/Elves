// E26（阶段 1-C）：Codex 命令 1 秒内输出 1 MB（每条约 850 字、1 毫秒一条）。
// 必须满足：从开始推到推完后 1 秒，没有超过 50 毫秒的帧，掉帧（>20ms）≤ 5%。
// 只提供分析函数、场景运行函数与单独运行入口，由协调者接入 check.mjs。

import { pathToFileURL } from "node:url";
import { frameStats, makeCheckResult, round1, sleep } from "../probe.mjs";
import { buildHistory, openCodexRemoteApp, runSingleCheckScenarioCli, syncMockTurn } from "../replay.mjs";

const THREAD_ID = "th-conv-rich";
const DEFAULT_KB = 1000;
const CHUNK_CHARS = 850;
const POST_WAIT_MS = 1000;

export const DEFAULT_E26_LIMITS = Object.freeze({
  "E26.over50MsFrames": 0,
  "E26.slowFramePct": 5,
  "E26.missingLastLine": 0,
});

export function analyzeE26Frames({ frames, commitCount, commandVisible, lastLineReached, sentChunks, sentChars, sentDurationMs }) {
  const stats = frameStats(frames);
  return {
    totalFrames: stats.frames,
    over50MsFrames: stats.over50MsCount,
    slowFramePct: stats.slowFramePct,
    maxFrameMs: stats.maxMs,
    p95FrameMs: stats.p95Ms,
    avgFps: stats.avgFps,
    commitCount,
    commandVisible,
    lastLineReached: Boolean(lastLineReached),
    missingLastLine: lastLineReached ? 0 : 1,
    sentChunks,
    sentChars,
    sentDurationMs: round1(sentDurationMs),
  };
}

export function evaluateE26(metrics, limits = {}) {
  const mergedLimits = { ...DEFAULT_E26_LIMITS, ...(limits || {}) };
  const limOver50 = mergedLimits["E26.over50MsFrames"];
  const limSlowPct = mergedLimits["E26.slowFramePct"];
  const limMissingLast = mergedLimits["E26.missingLastLine"] ?? 0;

  const reasons = [];
  if (!metrics.commandVisible) {
    reasons.push("命令执行条目未在页面上出现");
  }
  if (metrics.totalFrames < 40) {
    reasons.push(`仅采到 ${metrics.totalFrames} 帧（要求 ≥ 40 帧）`);
  }
  if (metrics.commitCount < 10) {
    reasons.push(`高频输出期间仅观测到 ${metrics.commitCount} 次提交（要求 ≥ 10 次，可能未处理推送）`);
  }

  const passed = reasons.length === 0 && metrics.over50MsFrames <= limOver50 && metrics.slowFramePct <= limSlowPct && metrics.missingLastLine <= limMissingLast;
  return {
    passed,
    unmeasuredReasons: reasons,
    preconditions: {
      commandVisible: metrics.commandVisible,
      lastLineReached: metrics.lastLineReached,
      totalFrames: metrics.totalFrames,
      commitCount: metrics.commitCount,
      sentChunks: metrics.sentChunks,
      sentChars: metrics.sentChars,
    },
    value: {
      over50MsFrames: metrics.over50MsFrames,
      slowFramePct: metrics.slowFramePct,
      maxFrameMs: metrics.maxFrameMs,
      missingLastLine: metrics.missingLastLine,
    },
    limit: {
      over50MsFrames: limOver50,
      slowFramePct: limSlowPct,
      missingLastLine: limMissingLast,
    },
    summary: `>50ms 帧 ${metrics.over50MsFrames} 次（上限 ${limOver50}），掉帧 ${metrics.slowFramePct}%（上限 ${limSlowPct}%），最长帧 ${metrics.maxFrameMs}ms，最后一行到达=${metrics.lastLineReached ? "是" : "否"}（共 ${metrics.totalFrames} 帧，推完 ${metrics.sentDurationMs}ms）`,
  };
}

export async function runE26({ assetRoot, limits = {}, kb = DEFAULT_KB } = {}) {
  const baseHistory = buildHistory(12);
  const app = await openCodexRemoteApp({ assetRoot, threadId: THREAD_ID, baseHistory });

  try {
    const { mock, cdp } = app;
    const turnId = "live-e26";
    const turn = { id: turnId, status: "inProgress", items: [] };
    const pushItem = (kind, item) => {
      const idx = turn.items.findIndex(x => x.id === item.id);
      if (idx < 0) turn.items.push(structuredClone(item));
      else turn.items[idx] = { ...turn.items[idx], ...structuredClone(item) };
      syncMockTurn(mock, THREAD_ID, turn, baseHistory);
      mock.pushEvent({ method: `item/${kind}`, params: { threadId: THREAD_ID, turnId, item: structuredClone(idx < 0 ? turn.items.at(-1) : turn.items[idx]) } });
    };

    syncMockTurn(mock, THREAD_ID, turn, baseHistory);
    mock.pushEvent({ method: "turn/started", params: { threadId: THREAD_ID, turn: structuredClone(turn) } });
    pushItem("completed", { id: "live-u", type: "userMessage", text: "运行一条输出很多的命令" });
    await sleep(400);
    pushItem("started", { id: "live-c", type: "commandExecution", command: "npm run build", status: "inProgress", aggregatedOutput: "" });
    await sleep(1000);

    // 轻量逐帧采集：不读取 DOM 布局，只记 rAF 帧时间与提交次数，避免探针影响帧率
    await cdp.eval("window.__ux.start({ light: true }); 1");

    const totalChunks = Math.round((kb * 1000) / CHUNK_CHARS);
    const makeLine = i => `${i} ${"x".repeat(70)}\n`;
    let lineNo = 0;
    let sentChars = 0;
    const t0 = Date.now();
    for (let i = 0; i < totalChunks; i += 1) {
      let chunk = "";
      while (chunk.length < CHUNK_CHARS) chunk += makeLine(lineNo++);
      sentChars += chunk.length;
      mock.pushEvent({
        method: "item/commandExecution/outputDelta",
        params: { threadId: THREAD_ID, turnId, itemId: "live-c", delta: chunk },
      });
      if (i % 10 === 9) {
        const wait = i - (Date.now() - t0);
        if (wait > 0) await sleep(wait);
      }
    }
    const sentDurationMs = Date.now() - t0;
    await sleep(POST_WAIT_MS);

    const data = await cdp.eval("window.__ux.stop()");
    const lastLineNo = Math.max(0, lineNo - 1);
    const lastLineMarker = `${lastLineNo} ${"x".repeat(16)}`;
    const commandVisible = await cdp.eval(`(() => {
      const s = window.__ux?.scroller?.();
      if (!s) return false;
      return [...s.querySelectorAll('[data-activity-item-ids], [data-row-id], .command-group')].some(el => {
        if (!window.__ux.visible(el)) return false;
        const ids = (el.getAttribute("data-activity-item-ids") || "").split(/\\s+/);
        return el.getAttribute("data-row-id") === "live-c" || ids.includes("live-c") || (el.textContent || "").includes("npm run build");
      });
    })()`);

    // 阶段 1 返工 F12：帧率采样结束后，展开命令卡片并经“复制完整命令输出”验证最后一行输出已完整到达
    const lastLineReached = await cdp.eval(`(async () => {
      const marker = ${JSON.stringify(lastLineMarker)};
      const s = window.__ux?.scroller?.();
      if (!s) return false;
      let captured = "";
      try {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText: async text => { captured = String(text ?? ""); } },
        });
      } catch {
        if (navigator.clipboard) navigator.clipboard.writeText = async text => { captured = String(text ?? ""); };
      }
      const waitFrame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 40)));
      const findTargetGroup = () => [...s.querySelectorAll('[data-activity-item-ids], [data-row-id], .command-group')].find(el => {
        const ids = (el.getAttribute("data-activity-item-ids") || "").split(/\\s+/);
        return el.getAttribute("data-row-id") === "live-c" || ids.includes("live-c") || (el.textContent || "").includes("npm run build");
      });
      const host = findTargetGroup();
      if (!host) return false;
      const root = host.closest("[data-row-id]") || host;
      for (let round = 0; round < 3; round += 1) {
        let clickedAny = false;
        for (const d of root.querySelectorAll("details:not([open])")) {
          const sum = d.querySelector(":scope > summary");
          if (sum) {
            sum.click();
            clickedAny = true;
          }
        }
        if (!clickedAny) break;
        await waitFrame();
      }
      const copyBtn = root.querySelector("button.command-shell-copy");
      if (copyBtn) {
        copyBtn.click();
        await waitFrame();
        if (captured.includes(marker)) return true;
      }
      const preText = [...root.querySelectorAll("pre.command-output, pre.tool-output")].map(el => el.textContent || "").join("\\n");
      return preText.includes(marker);
    })()`);

    const metrics = analyzeE26Frames({
      frames: data.frames,
      commitCount: data.commits.length,
      commandVisible,
      lastLineReached,
      sentChunks: totalChunks,
      sentChars,
      sentDurationMs,
    });
    const ev = evaluateE26(metrics, limits);
    return [
      makeCheckResult({
        id: "E26",
        target: "codex-output-1mb",
        device: "电脑",
        passed: ev.passed,
        errors: data.errors,
        unmeasuredReasons: ev.unmeasuredReasons,
        preconditions: ev.preconditions,
        value: ev.value,
        limit: ev.limit,
        summary: ev.summary,
        rerunCmd: "npm run experience:check -- --only E26",
      }),
    ];
  } finally {
    await app.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runSingleCheckScenarioCli(args =>
    runE26({
      assetRoot: args.assets,
      kb: args.get("kb") ? Number(args.get("kb")) : DEFAULT_KB,
    }),
  );
}
