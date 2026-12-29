// E21：三份 *-plain 播放时，行内代码和表格写到一半就按写完后的样子显示（阶段 1 / 1-13）：
// 1. 代码以外不出现竖线和反引号（写完后仍在的不算）；
// 2. 表格里不出现一个字都没有的数据行；
// 3. 表格出现后，顶边到回答顶部的距离变化 ≤ 1px，高度只增不减且不消失。
//
// 本文件提供可复用的采样片段、分析函数与独立运行入口；由协调者接入 probe.mjs / turn-plain.mjs / check.mjs 复用同一次 *-plain 回放。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { flushPendingBrowserUserDataDirs } from "../../harness-browser-launcher.mjs";
import { expectedVisibleMarkdownChars, makeCheckResult, round1, sleep } from "../probe.mjs";
import {
  DEFAULT_FIXTURES_DIR,
  REPO_ROOT,
  buildHistory,
  loadRecording,
  openWorkspaceApp,
  patchThreadBackend,
  playPreparedRecording,
  prepareRecording,
  resolveFixturePath,
} from "../replay.mjs";

const THREAD_ID = "th-conv-rich";
const DEFAULT_FIXTURES = ["agy-plain", "claude-plain", "codex-plain"];
const DEFAULT_DEVICES = ["电脑", "手机"];

export const E21_DEFAULT_LIMITS = Object.freeze({
  "E21.rawPipeFrames": 0,
  "E21.rawBacktickFrames": 0,
  "E21.emptyTableRowFrames": 0,
  "E21.tableTopMovePx": 1,
  "E21.tableShrinkPx": 1,
  "E21.tableDisappearedFrames": 0,
});

/**
 * 页面内单帧采样函数源码（接收 (row, visible)，返回 { hits, table, inlineCodeCount }）。
 * 供 probe.mjs（同一次 *-plain 回放）与本脚本独立运行共同复用，避免重复定义采集逻辑。
 */
export const E21_SAMPLE_ROW_FN_SOURCE = `((row, visible) => {
  const codeSel = "code, pre, .code-block, .message-file-reference--code, button, svg";
  const root = row.querySelector(".markdown") || row;
  const hits = [];
  let scannedTextChars = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n; (n = walker.nextNode()); ) {
    const parent = n.parentElement;
    if (!parent || parent.closest(codeSel) || !visible(parent, row)) continue;
    const compactLen = (n.data || "").replace(/\\s+/g, "").length;
    if (compactLen > 0) scannedTextChars += compactLen;
    if (!/[|\`]/.test(n.data)) continue;
    const trimmed = n.data.trim();
    if (trimmed) hits.push(trimmed);
  }
  const tableEl = root.querySelector(".table-scroll");
  let table = null;
  if (tableEl && visible(tableEl, row)) {
    const box = tableEl.getBoundingClientRect();
    const rowBox = row.getBoundingClientRect();
    // 阶段 1 返工 F12：空行检查同时覆盖表头（thead）和表体（tbody）
    const allTableRows = [...tableEl.querySelectorAll("thead tr, tbody tr")];
    const emptyTableRows = allTableRows.filter(r => !r.textContent.trim()).length;
    const bodyRows = [...tableEl.querySelectorAll("tbody tr")];
    table = [+(box.top - rowBox.top).toFixed(1), +box.height.toFixed(1), emptyTableRows, bodyRows.length];
  }
  let inlineCodeCount = 0;
  for (const el of root.querySelectorAll("code, .message-file-reference--code")) {
    if (el.closest("pre")) continue;
    if (visible(el, row)) inlineCodeCount += 1;
  }
  return { hits, scannedTextChars, table, inlineCodeCount };
})`;

function normalizeSample(frame) {
  if (!frame || typeof frame !== "object") return null;
  const payload = frame.rawSymbols ?? frame.turn?.rawSymbols ?? frame.watch ?? (Array.isArray(frame.hits) ? frame : null);
  if (!payload || !Array.isArray(payload.hits)) return null;
  const t = Number.isFinite(frame.now) ? frame.now : Number.isFinite(frame.t) ? frame.t : 0;
  return {
    t,
    hits: payload.hits,
    scannedTextChars: Number.isFinite(payload.scannedTextChars) ? Number(payload.scannedTextChars) : null,
    table: Array.isArray(payload.table) ? payload.table : null,
    inlineCodeCount: Number(payload.inlineCodeCount) || 0,
  };
}

function summarizeHitRuns(samples, predicate) {
  const runs = [];
  for (let i = 0; i < samples.length; i += 1) {
    if (!predicate(samples[i])) continue;
    if (runs.length > 0 && runs[runs.length - 1].end === i - 1) {
      runs[runs.length - 1].end = i;
    } else {
      runs.push({ start: i, end: i });
    }
  }
  let frameCount = 0;
  let maxMs = 0;
  for (const run of runs) {
    frameCount += run.end - run.start + 1;
    const endSample = samples[run.end + 1] ?? samples[run.end];
    const dur = Math.max(0, endSample.t - samples[run.start].t);
    if (dur > maxMs) maxMs = dur;
  }
  return { frames: frameCount, runs: runs.length, maxMs: Math.round(maxMs) };
}

/**
 * 分析逐帧采样数据，返回 E21 三条核心指标与前置条件实测值。
 * 兼容直接采样帧数组 { t, hits, table, inlineCodeCount } 以及 probe.mjs 帧数组（含 f.turn.rawSymbols 或 f.watch）。
 */
export function analyzeE21Frames(frames) {
  const samples = [];
  for (const frame of Array.isArray(frames) ? frames : []) {
    const s = normalizeSample(frame);
    if (s) samples.push(s);
  }
  if (samples.length === 0) {
    return {
      frameCount: 0,
      pipeFrames: 0,
      pipeRuns: 0,
      pipeMaxMs: 0,
      backtickFrames: 0,
      backtickRuns: 0,
      backtickMaxMs: 0,
      emptyTableRowFrames: 0,
      emptyTableRowRuns: 0,
      emptyTableRowMaxMs: 0,
      sawTable: false,
      tableFrames: 0,
      tableDisappearedFrames: 0,
      tableTopMovePx: 0,
      tableMaxShrinkPx: 0,
      tableJumpCount: 0,
      finalTableBodyRows: 0,
      finalInlineCodeCount: 0,
      maxScannedTextChars: 0,
      sampleSnippets: [],
    };
  }

  const finalSample = samples[samples.length - 1];
  const finalHits = new Set(finalSample.hits);
  const showsLeak = mark => s => s.hits.some(text => !finalHits.has(text) && text.includes(mark));
  const pipe = summarizeHitRuns(samples, showsLeak("|"));
  const backtick = summarizeHitRuns(samples, showsLeak("`"));
  const emptyRow = summarizeHitRuns(samples, s => Boolean(s.table && s.table[2] > 0));

  const snippetSet = new Set();
  for (const s of samples) {
    for (const text of s.hits) {
      if (!finalHits.has(text) && snippetSet.size < 5) {
        const idx = text.search(/[|`]/);
        const start = idx >= 0 ? Math.max(0, idx - 20) : 0;
        snippetSet.add(text.slice(start, start + 60));
      }
    }
  }

  let sawTable = false;
  let tableFrames = 0;
  let tableDisappearedFrames = 0;
  let minTop = Infinity;
  let maxTop = -Infinity;
  let peakHeight = 0;
  let maxShrink = 0;
  let prevTable = null;
  let tableJumpCount = 0;
  let maxScannedTextChars = 0;

  for (const s of samples) {
    if (s.scannedTextChars !== null && s.scannedTextChars > maxScannedTextChars) {
      maxScannedTextChars = s.scannedTextChars;
    }
    if (s.table) {
      sawTable = true;
      tableFrames += 1;
      const [top, height] = s.table;
      if (top < minTop) minTop = top;
      if (top > maxTop) maxTop = top;
      if (height > peakHeight) {
        peakHeight = height;
      } else {
        const shrink = peakHeight - height;
        if (shrink > maxShrink) maxShrink = shrink;
      }
      if (prevTable && (Math.abs(top - prevTable[0]) > 1 || height < prevTable[1] - 1)) {
        tableJumpCount += 1;
      }
      prevTable = s.table;
    } else if (sawTable) {
      tableDisappearedFrames += 1;
      tableJumpCount += 1;
    }
  }

  const tableTopMovePx = sawTable ? round1(maxTop - minTop) : 0;
  const tableMaxShrinkPx = round1(maxShrink);

  return {
    frameCount: samples.length,
    pipeFrames: pipe.frames,
    pipeRuns: pipe.runs,
    pipeMaxMs: pipe.maxMs,
    backtickFrames: backtick.frames,
    backtickRuns: backtick.runs,
    backtickMaxMs: backtick.maxMs,
    emptyTableRowFrames: emptyRow.frames,
    emptyTableRowRuns: emptyRow.runs,
    emptyTableRowMaxMs: emptyRow.maxMs,
    sawTable,
    tableFrames,
    tableDisappearedFrames,
    tableTopMovePx,
    tableMaxShrinkPx,
    tableJumpCount,
    finalTableBodyRows: finalSample.table?.[3] ?? 0,
    finalInlineCodeCount: finalSample.inlineCodeCount,
    maxScannedTextChars,
    sampleSnippets: [...snippetSet],
  };
}

/** 构造 E21 标准检查结果（供 turn-plain.mjs 复用与独立运行共用）。 */
export function buildE21Result({ fixtureName, device, frames, finalVisibleAnswerChars = null, expectedVisibleAnswerChars = 0, errors = [], limits = {} }) {
  const analysis = analyzeE21Frames(frames);
  const limPipe = limits["E21.rawPipeFrames"] ?? E21_DEFAULT_LIMITS["E21.rawPipeFrames"];
  const limBacktick = limits["E21.rawBacktickFrames"] ?? E21_DEFAULT_LIMITS["E21.rawBacktickFrames"];
  const limEmptyRow = limits["E21.emptyTableRowFrames"] ?? E21_DEFAULT_LIMITS["E21.emptyTableRowFrames"];
  const limTopMove = limits["E21.tableTopMovePx"] ?? E21_DEFAULT_LIMITS["E21.tableTopMovePx"];
  const limShrink = limits["E21.tableShrinkPx"] ?? E21_DEFAULT_LIMITS["E21.tableShrinkPx"];
  const limDisappear = limits["E21.tableDisappearedFrames"] ?? E21_DEFAULT_LIMITS["E21.tableDisappearedFrames"];

  const reasons = [];
  if (analysis.frameCount < 20) {
    reasons.push(`仅量到 ${analysis.frameCount} 帧正文画面（要求 ≥ 20 帧）`);
  }
  if (expectedVisibleAnswerChars > 0) {
    const minChars = Math.ceil(expectedVisibleAnswerChars * 0.95);
    if ((finalVisibleAnswerChars ?? 0) < minChars) {
      reasons.push(`最后画出来的正文字数 ${finalVisibleAnswerChars ?? 0} < 应有字数的 95%（${minChars}）`);
    }
  }
  if (!analysis.sawTable || analysis.finalTableBodyRows < 1) {
    reasons.push(`正文中未测到含数据行的表格（出现 ${analysis.tableFrames} 帧，最终数据行 ${analysis.finalTableBodyRows}）`);
  }
  if (analysis.finalInlineCodeCount < 1) {
    reasons.push(`正文中未测到行内代码节点（最终 ${analysis.finalInlineCodeCount} 个）`);
  }
  // 验收修复（Neon P3）：校验 E21 文本扫描器实际扫到了正文非代码字符，防止 TreeWalker 或 codeSel 失效扫描 0 字仍假通过
  const minScannedChars = expectedVisibleAnswerChars > 0 ? Math.min(100, Math.ceil(expectedVisibleAnswerChars * 0.25)) : 1;
  if (analysis.maxScannedTextChars < minScannedChars) {
    reasons.push(`E21 文本扫描器仅扫到 ${analysis.maxScannedTextChars} 个非代码字符（要求 ≥ ${minScannedChars}，扫描器可能失灵）`);
  }

  const passed =
    analysis.pipeFrames <= limPipe &&
    analysis.backtickFrames <= limBacktick &&
    analysis.emptyTableRowFrames <= limEmptyRow &&
    analysis.tableDisappearedFrames <= limDisappear &&
    analysis.tableTopMovePx <= limTopMove &&
    analysis.tableMaxShrinkPx <= limShrink;

  const snippetNote = analysis.sampleSnippets.length > 0 ? ` [样本：${analysis.sampleSnippets.join(" | ")}]` : "";
  return makeCheckResult({
    id: "E21",
    target: fixtureName,
    device,
    passed,
    errors,
    unmeasuredReasons: reasons,
    preconditions: {
      frameCount: analysis.frameCount,
      sawTable: analysis.sawTable,
      tableFrames: analysis.tableFrames,
      finalTableBodyRows: analysis.finalTableBodyRows,
      finalInlineCodeCount: analysis.finalInlineCodeCount,
      finalVisibleAnswerChars,
      expectedVisibleAnswerChars,
    },
    value: {
      pipeFrames: analysis.pipeFrames,
      pipeMaxMs: analysis.pipeMaxMs,
      backtickFrames: analysis.backtickFrames,
      backtickMaxMs: analysis.backtickMaxMs,
      emptyTableRowFrames: analysis.emptyTableRowFrames,
      emptyTableRowMaxMs: analysis.emptyTableRowMaxMs,
      tableTopMovePx: analysis.tableTopMovePx,
      tableMaxShrinkPx: analysis.tableMaxShrinkPx,
      tableDisappearedFrames: analysis.tableDisappearedFrames,
    },
    limit: {
      pipeFrames: limPipe,
      backtickFrames: limBacktick,
      emptyTableRowFrames: limEmptyRow,
      tableTopMovePx: limTopMove,
      tableShrinkPx: limShrink,
      tableDisappearedFrames: limDisappear,
    },
    summary:
      `竖线 ${analysis.pipeFrames} 帧(${analysis.pipeMaxMs}ms)、反引号 ${analysis.backtickFrames} 帧(${analysis.backtickMaxMs}ms)、` +
      `空表行 ${analysis.emptyTableRowFrames} 帧(${analysis.emptyTableRowMaxMs}ms)、` +
      `表顶变化 ${analysis.tableTopMovePx}px / 回缩 ${analysis.tableMaxShrinkPx}px / 消失 ${analysis.tableDisappearedFrames} 帧` +
      `（上限 ${limPipe}/${limBacktick}/${limEmptyRow}/${limTopMove}px/${limShrink}px/${limDisappear}）${snippetNote}`,
    rerunCmd: "npm run experience:check -- --only E21",
  });
}

/** 独立运行单份 *-plain 录制的 E21 回放（接入 turn-plain.mjs 前自测与单跑入口）。 */
export async function runE21({ fixtureName, device, assetRoot, fixturesDir = DEFAULT_FIXTURES_DIR, limits = {} }) {
  const mobile = device === "手机";
  const raw = loadRecording(resolveFixturePath(fixturesDir, fixtureName));
  const baseHistory = buildHistory(12);
  const turn = { id: "live-e21", status: "inProgress", items: [] };
  const prepared = prepareRecording(raw, {
    threadId: THREAD_ID,
    turn,
    historyIds: baseHistory.map(t => t.id),
  });

  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_ID]: baseHistory },
    startThread: THREAD_ID,
    mobile,
    desktop: !mobile,
    width: mobile ? 390 : 1440,
    height: mobile ? 844 : 1000,
    cpu: 1,
    patchState: patchThreadBackend(THREAD_ID, prepared.backend),
  });

  try {
    const { mock, cdp } = app;
    await cdp.eval(`(() => {
      const sampleRow = ${E21_SAMPLE_ROW_FN_SOURCE};
      const ids = new Set(${JSON.stringify(prepared.ids)});
      window.__ux.watch = () => {
        const s = window.__ux.scroller();
        if (!s) return null;
        const list = s.querySelector('[data-role="virtual-transcript-list"]');
        const rows = list ? list.querySelectorAll(":scope > [data-index]") : s.querySelectorAll(".message[data-item-id]");
        for (const row of rows) {
          const id = row.getAttribute("data-row-id") || row.dataset.itemId || "";
          if (!ids.has(id) || !window.__ux.visible(row)) continue;
          return sampleRow(row, window.__ux.visible);
        }
        return null;
      };
      window.__ux.start({ light: false, answerIds: ${JSON.stringify(prepared.ids)} });
      return 1;
    })()`);

    await sleep(200);
    await playPreparedRecording({
      prepared,
      mock,
      cdp,
      threadId: THREAD_ID,
      turn,
      baseHistory,
      speed: 1,
      speedScope: "all-before-end",
      skipPageOffset: true,
    });
    await sleep(1600);

    const finalVisibleAnswerChars = await cdp.eval(`window.__ux.finalVisibleAnswerChars(${JSON.stringify(prepared.ids)})`);
    const data = await cdp.eval("window.__ux.stop()");
    const expectedVisibleAnswerChars = expectedVisibleMarkdownChars(prepared.answer);

    return [
      buildE21Result({
        fixtureName,
        device,
        frames: data.frames,
        finalVisibleAnswerChars,
        expectedVisibleAnswerChars,
        errors: data.errors,
        limits,
      }),
    ];
  } finally {
    await app.close();
  }
}

function parseCliArgs(argv) {
  const get = name => {
    const idx = argv.indexOf(`--${name}`);
    return idx >= 0 ? argv[idx + 1] : null;
  };
  const assets = get("assets") ? path.resolve(get("assets")) : path.join(REPO_ROOT, "assets", "harness");
  const fixturesDir = get("fixtures") ? path.resolve(get("fixtures")) : DEFAULT_FIXTURES_DIR;
  const fixtures = get("only")
    ? get("only")
        .split(",")
        .map(s => s.trim())
        .filter(Boolean)
    : DEFAULT_FIXTURES;
  const devices = get("device")
    ? get("device")
        .split(",")
        .map(s => s.trim())
        .filter(Boolean)
    : DEFAULT_DEVICES;
  const jobs = Math.max(1, Number(get("jobs") || 3) || 3);
  return { assets, fixturesDir, fixtures, devices, jobs };
}

async function runCli() {
  const args = parseCliArgs(process.argv.slice(2));
  const entryBundle = path.join(args.assets, "app", "workspace-islands.js");
  if (!fs.existsSync(entryBundle)) {
    console.error(`[环境错误] 找不到工作区构建产物：${entryBundle}`);
    process.exit(2);
  }
  const limitsPath = path.join(REPO_ROOT, "scripts", "experience", "limits.json");
  let limits = {};
  if (fs.existsSync(limitsPath)) {
    try {
      limits = JSON.parse(fs.readFileSync(limitsPath, "utf8")).limits || {};
    } catch {
      limits = {};
    }
  }

  const tasks = [];
  for (const fixtureName of args.fixtures) {
    for (const device of args.devices) {
      tasks.push({ fixtureName, device });
    }
  }

  const results = [];
  const queue = [...tasks];
  const worker = async () => {
    while (queue.length > 0) {
      const item = queue.shift();
      try {
        const out = await runE21({
          fixtureName: item.fixtureName,
          device: item.device,
          assetRoot: args.assets,
          fixturesDir: args.fixturesDir,
          limits,
        });
        results.push(...out);
      } catch (err) {
        results.push(
          makeCheckResult({
            id: "E21",
            target: item.fixtureName,
            device: item.device,
            unmeasuredReasons: [`执行异常：${String(err?.message || err).slice(0, 200)}`],
            rerunCmd: "npm run experience:check -- --only E21",
          }),
        );
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(args.jobs, Math.max(1, tasks.length)) }, worker));
  } finally {
    await flushPendingBrowserUserDataDirs({ waitRetry: true });
  }

  results.sort((a, b) => `${a.target}|${a.device}`.localeCompare(`${b.target}|${b.device}`));
  let failed = 0;
  let unmeasured = 0;
  for (const r of results) {
    const label = r.status === "passed" ? "通过" : r.status === "unmeasured" ? "没测到" : "不通过";
    if (r.status === "failed") failed += 1;
    if (r.status === "unmeasured") unmeasured += 1;
    console.log(`${r.id.padEnd(6)} ${r.target.padEnd(24)} ${r.device.padEnd(4)} ${label}  ${r.summary}`);
  }
  console.log(`\n共检查 ${results.length} 项：通过 ${results.length - failed - unmeasured}，不通过 ${failed}，没测到 ${unmeasured}。`);
  process.exit(failed > 0 ? 1 : unmeasured > 0 ? 2 : 0);
}

const isDirectEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectEntry) {
  runCli().catch(err => {
    console.error(err?.stack || err);
    process.exit(2);
  });
}
