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
const COMPLEX_TABLE_TARGET = "agy-complex-table";
const DEFAULT_FIXTURES = ["agy-plain", "claude-plain", "codex-plain"];
const DEFAULT_DEVICES = ["电脑", "手机"];

export const E21_DEFAULT_LIMITS = Object.freeze({
  "E21.rawPipeFrames": 0,
  "E21.rawBacktickFrames": 0,
  "E21.emptyTableRowFrames": 0,
  "E21.tableTopMovePx": 1,
  "E21.tableShrinkPx": 1,
  "E21.tableDisappearedFrames": 0,
  "E21.rawEmphasisFrames": 0,
  "E21.inlineCodeLinkFlips": 0,
  "E21.tableNodeSwitches": 0,
  "E21.activeRowColReversals": 0,
});

// UI-043 复杂多列折行验收表（对齐真实 4 列多行折行验收表形态）：
// 1. 第 1 行即撑满 100% 容器宽度建立合理列宽基准，第 2～8 行第 2 列写入比首行更长的多行折行标题（35～50 字）、
//    第 3 列写入超长折行说明（110～150 字），无列宽锁时每行吐第 2 列期间右侧空 <td> 会把第 2 列大幅撑宽、
//    吐第 3 列时又将其狠狠挤回，稳定复现多次列宽反向拉锯；
// 2. 多列包含 24+ 处单元格行首定界符（| **...** / | ~~...~~ / | ***...***），确保去掉前置裁剪时稳定检出多帧裸强调；
// 3. 包含常见短路径（task/preset-draft.json）与多字符合法前缀窗口路径（.html-...md / .config-...json / .tsx-...json / .cpp-...json），
//    确保去掉未闭合反引号挂起时在 agy-plain 真实节奏下稳定检出多次 <a> -> <code> 路径乒乓。
const COMPLEX_TABLE_TEXT = [
  "## 三、流式表格多列折行与行内路径验收对照",
  "",
  "以下汇总本次多模块改造的逐项核对结果，涵盖长文本折行、单元格行首强调与行内代码文件路径：",
  "",
  "| 编号 | 核心验收项 `docs/spec.html-index-ref.md` | 详细现象说明、长文本折行验证与工作区文件路径引用 | 结论与备注 |",
  "| --- | --- | --- | --- |",
  "| **L1** | **表头首字直出与分隔行零换壳校验** | **核心校验**：在前序段落与标题之后紧接四列满宽管道表时，逐项核对（**表头扩展** / ~~旧换壳~~ / **分隔行换行** / ~~卸载重建~~）瞬间是否复用同一表格容器，详见 `task/preset-draft.json` 与 `config/layout.html-draft-notes.md` 以及 `apps/elves-workspace/src/engines/markdown/tablePrefix.ts` 的增量检查点逻辑。 | **通过** |",
  "| ~~L2~~ | **单元格行首粗体与删除线前缀防闪及长标题折行拉伸对比验证条目** | ~~旧版管道符后裸定界符未裁剪分支~~：当流式吐字连续经过（**粗体起头** / ~~删除起头~~ / **加粗要点** / ~~旧路径~~ / **前置裁剪**）时，确保代码外零裸星号与波浪号，同时校验 `docs/specs/render.config-override-v2.json`、`src/core/parser.tsx-migration-plan.json` 与 `apps/elves-workspace/src/engines/markdown/markdown.ts` 的前置裁剪顺序。 | **通过** |",
  "| **L3** | **未闭合反引号路径防乒乓翻转与多段扩展名长标题折行校验条目** | **多段扩展名过渡区检查**：针对（**长文件名** / ~~图标闪烁~~ / **未闭合反引号** / ~~回退普通代码~~ / **定态升级**）等场景，核对 `config/workspace.html-preset-draft.json`、`src/native/bridge.cpp-header-check.hpp` 与 `apps/elves-workspace/src/engines/markdown/MarkdownView.tsx` 在未收到真实闭合反引号前保持普通行内代码样式。 | **通过** |",
  "| **L4** | **已提交行列宽锁定与零拉锯验证：第二列超长折行标题反向挤压对照项** | **半行空单元格防拉锯核心场景**：首行提交后依次验证（**列宽锁定** / ~~空列拉锯~~ / **固定表头宽** / ~~行高回缩~~ / **同步重测**），右列尚未写入前保持已完成行列宽基准锁定，防止第二列与第三列来回挤压拉伸引发已完成行高度抖动，涉及 `docs/audit.config-strict-runtime.yaml` 与 `apps/elves-workspace/src/engines/markdown/tableColumnLock.ts` 的布局测量。 | **通过** |",
  "| **L5** | ~~废弃的异步测量兜底方案与宽标题回弹对比测试条目~~ | **换行空窗护锁与冷重载同构校验**：验证换行后（**空窗护锁** / ~~短暂拆锁~~ / **归还自动布局** / ~~终态偏移~~ / **冷重载对齐**）全链路行为，流式结束时移除临时列宽锁并归还原生自动布局，确保终态几何与整页冷重载逐像素对齐，参见 `scripts/verify.tsx-smoke-matrix.log` 与 `docs/notes.html-final-snapshot.md`。 | **通过** |",
  "| **L6** | **多列混合强调与行内路径并发折行稳定性回归验证长标题条目** | **长单元格折行与前序已闭合链接保护**：依次输出（**加粗重点一** / ~~废弃逻辑一~~ / **加粗重点二** / ~~废弃逻辑二~~ / **已闭合链接保护**）与 `config/schema.cpp-strict-rules.json`、`task/plan.config-rollout-draft.txt`，确认同行已闭合路径正常升链而尾部未闭合反引号保持普通代码。 | **通过** |",
  "| ~~L7~~ | **连续多行吐字期表头列宽零反向摆动及零高度回缩专项复核项** | **高频刷新与已提交行稳定性校验**：持续向第三列写入（**连续吐字** / ~~反向摆动~~ / **零高度回缩** / ~~列宽抖动~~ / **稳态收口**）说明并夹杂 `src/render/table.tsx-column-lock-spec.md`、`docs/guide.html-table-layout-notes.txt` 两处工作区路径引用，确认整表顶边位置、行高与列宽均不发生反向摆动。 | **通过** |",
  "| **L8** | **综合稳定性收口、表后段落衔接平滑冻结与冷重载一致验收项** | **收尾行检查**：最后一行继续包含（**多处加粗重点** / ~~废弃临时逻辑~~ / **平滑冻结** / ~~尾帧跳变~~ / **逐像素一致**）与 `packages/ui/theme.config-token-map.json`、`packages/elves-ui/src/primitives/Button.tsx` 路径，确认表后衔接普通段落时表格平滑冻结且无高度回缩。 | **通过** |",
  "",
  "### 中等宽度首行表格全区间单调锁宽校验",
  "",
  "| 模块 | 字段名 | 简短说明 | 状态 |",
  "| --- | --- | --- | --- |",
  "| **M1** | `scrollAnchorState` | 首行总宽稳定落在容器约七成五至八成区间，用于校验中间宽度区间即时锁宽 | **就绪** |",
  "| **M2** | **第二行加长字段名折行扩展校验条目与稳定锚点标识说明** | **全区间单调扩宽验证**：当第二行第二列与第三列连续写入远长于首行的多行折行说明时，已锁定列宽只能随容器剩余余量单调增长，任意已锁定列绝不得在活跃行输出期间发生暴缩或左右反向挤压拉锯，同时参考 `docs/spec/table-lock-monotonic-plan.md` 与 `apps/elves-workspace/src/engines/markdown/tableColumnLock.ts`。 | **通过** |",
  "| **M3** | **第三行持续长标题折行与多列并行稳定性核对条目** | **持续折行稳态检查**：第三行继续在第二列与第三列输出较长中文说明并穿插 `config/table.config-width-budget.json`，确认表头列宽维持单调稳定且不触发布局回缩。 | **通过** |",
  "",
  "全部复杂表格验收条目已输出完毕，请结合终态与冷重载结果核对。",
].join("\n");

/**
 * 构造页面内单帧采样函数源码（接收 (row, visible)，返回 E21 全量采样载荷）。
 * - 兼容默认 6 项 `*-plain`（零额外门槛）与 `agy-complex-table`（支持 `tableSelector` 选择器覆盖与 UI-043 四项指标）。
 */
export function buildE21SampleRowFnSource(tableSelector = ".table-scroll") {
  return `(() => {
    const lastTableNodes = [];
    let tableNodeSwitches = 0;
    const selector = ${JSON.stringify(tableSelector)};
    return (row, visible) => {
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
      const tableEls = [...root.querySelectorAll(selector)].filter(el => visible(el, row));
      const tableEl = tableEls[0] ?? null;
      let table = null;
      let rawEmphasisHits = [];
      let colWidths = null;
      let cellCodeStates = null;
      const tables = [];
      if (tableEls.length > 0) {
        const rowBox = row.getBoundingClientRect();
        let totalEmptyRows = 0;
        cellCodeStates = [];
        for (let ti = 0; ti < tableEls.length; ti += 1) {
          const curEl = tableEls[ti];
          const allTableRows = [...curEl.querySelectorAll("thead tr, tbody tr")];
          totalEmptyRows += allTableRows.filter(r => !r.textContent.trim()).length;
          const bodyRows = [...curEl.querySelectorAll("tbody tr")];
          const rawTableNode = curEl.querySelector("table");
          if (rawTableNode) {
            if (lastTableNodes[ti] && lastTableNodes[ti] !== rawTableNode) {
              tableNodeSwitches += 1;
            }
            lastTableNodes[ti] = rawTableNode;
          }

          // 按单元格拼接非代码可见文本后再匹配裸 ** / ~~：
          // 外层 cell 已由 visible(cell, row) 确认可见，内层仅排除 display:none / visibility:hidden，
          // 避免 .stream-token-fade 淡入首帧（opacity <= 0.05）把刚渲染出的裸定界符静默过滤导致漏报。
          for (const cell of curEl.querySelectorAll("thead th, tbody td")) {
            if (!visible(cell, row)) continue;
            let cellText = "";
            const cWalker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
            for (let n; (n = cWalker.nextNode()); ) {
              const parent = n.parentElement;
              if (!parent || parent.closest(codeSel)) continue;
              const st = getComputedStyle(parent);
              if (st.display === "none" || st.visibility === "hidden") continue;
              cellText += n.data || "";
            }
            if (/\\*\\*|~~/.test(cellText)) {
              const trimmed = cellText.trim();
              if (trimmed) rawEmphasisHits.push(trimmed);
            }
          }

          const curColWidths = [...curEl.querySelectorAll("thead th")].map(th => +th.getBoundingClientRect().width.toFixed(1));
          const containerW = curEl.clientWidth || curEl.getBoundingClientRect().width || 0;
          const tableW = rawTableNode ? rawTableNode.getBoundingClientRect().width : 0;
          const activeTrNode = rawTableNode?.querySelector('tbody tr[data-table-active-row="true"]') ?? null;
          const activeTds = activeTrNode ? activeTrNode.querySelectorAll("td") : null;
          const activeRowTrailingFilled = Boolean(activeTds && activeTds.length > 0 && (activeTds[activeTds.length - 1].textContent || "").trim().length > 0);
          tables.push({
            bodyRows: bodyRows.length,
            colWidths: curColWidths,
            hasColLock: Boolean(rawTableNode?.querySelector("colgroup[data-stream-col-lock]")),
            hasActiveRow: Boolean(activeTrNode),
            activeRowTrailingFilled,
            widthRatio: containerW > 0 ? +(tableW / containerW).toFixed(3) : 0,
            tableWidth: +tableW.toFixed(2),
            containerWidth: +containerW.toFixed(2),
          });
          if (ti === 0) {
            colWidths = curColWidths;
          }

          const prefix = ti === 0 ? "" : "t" + ti + ":";
          // 验收修复（C-P8）：同步采集 thead tr th 与 tbody tr td，覆盖表头与表体全部行内代码路径回退
          const headRows = [...curEl.querySelectorAll("thead tr")];
          for (let r = 0; r < headRows.length; r += 1) {
            const cells = headRows[r].querySelectorAll("th");
            for (let c = 0; c < cells.length; c += 1) {
              const th = cells[c];
              const links = [...th.querySelectorAll("a.message-file-reference")].map(a => (a.textContent || "").trim()).filter(Boolean);
              const codes = [...th.querySelectorAll("code")].map(el => (el.textContent || "").trim()).filter(Boolean);
              if (links.length > 0 || codes.length > 0) {
                cellCodeStates.push([prefix + "h:" + r + ":" + c, links, codes]);
              }
            }
          }
          for (let r = 0; r < bodyRows.length; r += 1) {
            const cells = bodyRows[r].querySelectorAll("td");
            for (let c = 0; c < cells.length; c += 1) {
              const td = cells[c];
              const links = [...td.querySelectorAll("a.message-file-reference")].map(a => (a.textContent || "").trim()).filter(Boolean);
              const codes = [...td.querySelectorAll("code")].map(el => (el.textContent || "").trim()).filter(Boolean);
              if (links.length > 0 || codes.length > 0) {
                cellCodeStates.push([prefix + r + ":" + c, links, codes]);
              }
            }
          }
        }
        const firstBox = tableEl.getBoundingClientRect();
        table = [+(firstBox.top - rowBox.top).toFixed(1), +firstBox.height.toFixed(1), totalEmptyRows, tables[0].bodyRows];
      }
      let inlineCodeCount = 0;
      for (const el of root.querySelectorAll("code, .message-file-reference--code")) {
        if (el.closest("pre")) continue;
        if (visible(el, row)) inlineCodeCount += 1;
      }
      return { hits, scannedTextChars, table, tables, inlineCodeCount, rawEmphasisHits, tableNodeSwitches, colWidths, cellCodeStates };
    };
  })()`;
}

/**
 * 页面内单帧采样函数源码（接收 (row, visible)，返回 { hits, table, inlineCodeCount, ... }）。
 * 供 probe.mjs（同一次 *-plain 回放）与本脚本独立运行共同复用，避免重复定义采集逻辑。
 */
export const E21_SAMPLE_ROW_FN_SOURCE = buildE21SampleRowFnSource(".table-scroll");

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
    tables: Array.isArray(payload.tables) ? payload.tables : null,
    inlineCodeCount: Number(payload.inlineCodeCount) || 0,
    rawEmphasisHits: Array.isArray(payload.rawEmphasisHits) ? payload.rawEmphasisHits : [],
    tableNodeSwitches: Number.isFinite(payload.tableNodeSwitches) ? Number(payload.tableNodeSwitches) : 0,
    colWidths: Array.isArray(payload.colWidths) ? payload.colWidths : null,
    cellCodeStates: Array.isArray(payload.cellCodeStates) ? payload.cellCodeStates : null,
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
      rawEmphasisFrames: 0,
      inlineCodeLinkFlips: 0,
      tableNodeSwitches: 0,
      activeRowColReversals: 0,
      activeRowFrames: 0,
      sawMidWidthTable: false,
      midWidthFirstRatio: null,
      midBandUnlockedFrames: 0,
      finalTableFileLinks: 0,
      sampleSnippets: [],
    };
  }

  const finalSample = samples[samples.length - 1];
  const finalHits = new Set(finalSample.hits);
  const finalEmphasisHits = new Set(finalSample.rawEmphasisHits);
  const showsLeak = mark => s => s.hits.some(text => !finalHits.has(text) && text.includes(mark));
  const pipe = summarizeHitRuns(samples, showsLeak("|"));
  const backtick = summarizeHitRuns(samples, showsLeak("`"));
  const emptyRow = summarizeHitRuns(samples, s => Boolean(s.table && s.table[2] > 0));
  const rawEmphasis = summarizeHitRuns(samples, s => s.rawEmphasisHits.some(text => !finalEmphasisHits.has(text)));

  const snippetSet = new Set();
  for (const s of samples) {
    for (const text of s.hits) {
      if (!finalHits.has(text) && snippetSet.size < 5) {
        const idx = text.search(/[|`]/);
        const start = idx >= 0 ? Math.max(0, idx - 20) : 0;
        snippetSet.add(text.slice(start, start + 60));
      }
    }
    for (const text of s.rawEmphasisHits) {
      if (!finalEmphasisHits.has(text) && snippetSet.size < 5) {
        snippetSet.add(text.slice(0, 60));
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
  let tableNodeSwitches = 0;
  let inlineCodeLinkFlips = 0;
  let activeRowColReversals = 0;
  let activeRowFrames = 0;

  const prevCellLinks = new Map();
  const tableTrackers = new Map();
  let sawMidWidthTable = false;
  let midWidthFirstRatio = null;
  let midBandUnlockedFrames = 0;

  let lastGrowthIdx = -1;
  let prevCharsForGrowth = -1;
  let prevTotalBodyRows = -1;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i];
    const chars = s.scannedTextChars ?? 0;
    const totalRows = s.tables ? s.tables.reduce((sum, t) => sum + (t.bodyRows || 0), 0) : (s.table?.[3] ?? 0);
    if (chars > prevCharsForGrowth || totalRows > prevTotalBodyRows) {
      lastGrowthIdx = i;
      if (chars > prevCharsForGrowth) prevCharsForGrowth = chars;
      if (totalRows > prevTotalBodyRows) prevTotalBodyRows = totalRows;
    }
  }

  const everLockedByTable = new Map();
  const trackTableCols = (
    tableIdx,
    bodyRows,
    curWidths,
    hasActiveRow,
    activeRowTrailingFilled = false,
    tableWidth = 0,
    containerWidth = 0,
    hasColLock = true,
  ) => {
    if (hasActiveRow === false) {
      tableTrackers.delete(tableIdx);
      return;
    }
    if (!(bodyRows >= 2 && Array.isArray(curWidths) && curWidths.length >= 2)) return;
    if (hasColLock === false && everLockedByTable.get(tableIdx) === true) {
      activeRowColReversals += 1;
    }
    let st = tableTrackers.get(tableIdx);
    if (!st || bodyRows !== st.trackedRowCount || st.maxColWidths.length !== curWidths.length) {
      tableTrackers.set(tableIdx, {
        trackedRowCount: bodyRows,
        minColWidths: [...curWidths],
        maxColWidths: [...curWidths],
        rebalanceBaseWidths: [...curWidths],
        dirs: curWidths.map(() => 0),
        fullRowRebalanceCount: 0,
      });
      return;
    }
    activeRowFrames += 1;
    // 阶段 3.6 补修（B2 用户选定方案 A + Carbon #2 + Neon P2）：
    // - 必须持有列宽锁（hasColLock === true）且已满宽且全列已填满时，才允许最多 1 次容器内单向终态重平衡；
    // - 全程使用极值基准 minColWidths / maxColWidths 与阈值基准 rebalanceBaseWidths（严禁逐帧滑动覆写），
    //   100% 拦住每帧 <= 1.5px 慢漂移累积涨缩、先慢涨后暴缩往返拉锯、多次缩列及活跃行非法拆锁。
    const isFullWidthInContainer = containerWidth > 0 && tableWidth >= containerWidth - 2 && tableWidth <= containerWidth + 2;
    const allowFullWidthRebalance = hasColLock === true && activeRowTrailingFilled === true && isFullWidthInContainer;
    if (!allowFullWidthRebalance) {
      for (let c = 0; c < curWidths.length; c += 1) {
        const cur = curWidths[c];
        if (cur < st.maxColWidths[c] - 1.5) {
          activeRowColReversals += 1;
          st.maxColWidths[c] = cur;
          st.rebalanceBaseWidths[c] = cur;
        }
        if (cur > st.maxColWidths[c]) st.maxColWidths[c] = cur;
        if (cur < st.minColWidths[c]) st.minColWidths[c] = cur;
        if (cur > st.minColWidths[c] + 1.5) st.dirs[c] = 1;
      }
      return;
    }

    let frameHasShrink = false;
    for (let c = 0; c < curWidths.length; c += 1) {
      const cur = curWidths[c];
      if (st.dirs[c] === 1 && cur < st.maxColWidths[c] - 1.5) {
        activeRowColReversals += 1;
        st.dirs[c] = -1;
        st.minColWidths[c] = cur;
        st.rebalanceBaseWidths[c] = cur;
      } else if (st.dirs[c] === -1 && cur > st.minColWidths[c] + 1.5) {
        activeRowColReversals += 1;
        st.dirs[c] = 1;
        st.maxColWidths[c] = cur;
      } else if (cur < st.rebalanceBaseWidths[c] - 1.5) {
        frameHasShrink = true;
        st.dirs[c] = -1;
        st.rebalanceBaseWidths[c] = cur;
      } else if (cur > st.minColWidths[c] + 1.5 && st.dirs[c] === 0) {
        st.dirs[c] = 1;
      }
      if (cur < st.minColWidths[c]) st.minColWidths[c] = cur;
      if (cur > st.maxColWidths[c]) st.maxColWidths[c] = cur;
    }
    if (frameHasShrink) {
      st.fullRowRebalanceCount += 1;
      if (st.fullRowRebalanceCount > 1) {
        activeRowColReversals += 1;
      }
    }
  };

  const firstCommittedRatioByTable = new Map();
  // 阶段 3.6 补修（B2 + Carbon #3）：跨行持续追踪锁宽期超容器峰值及溢出/回缩次数，并在循环结束后结合任意未锁帧（含首行提交前与拆锁终态）回溯判定是否为可折行表，
  // 彻底堵死“首行换行提交与第 2 行超容器撑宽落在同一采样帧”导致的漏报。
  const isWrappableTableByTable = new Map();
  const peakLockedTableWidthByTable = new Map();
  const pendingOverflowReversalsByTable = new Map();

  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i];
    if (s.scannedTextChars !== null && s.scannedTextChars > maxScannedTextChars) {
      maxScannedTextChars = s.scannedTextChars;
    }
    if (s.tableNodeSwitches > tableNodeSwitches) {
      tableNodeSwitches = s.tableNodeSwitches;
    }
    if (s.cellCodeStates) {
      for (const [cellKey, links, codes] of s.cellCodeStates) {
        const prevLinks = prevCellLinks.get(cellKey);
        if (prevLinks && prevLinks.length > 0) {
          for (const prevLink of prevLinks) {
            if (!links.includes(prevLink) && codes.some(codeText => codeText.startsWith(prevLink))) {
              inlineCodeLinkFlips += 1;
            }
          }
        }
        prevCellLinks.set(cellKey, links);
      }
    }
    if (s.table) {
      sawTable = true;
      tableFrames += 1;
      const [top, height, , bodyRows] = s.table;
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

      // UI-043 / R36-1：对每张已提交 >=1 行的流式表追踪活跃行期间列宽反转，并校验中间宽度区间（0.65～0.95）已挂列宽锁
      if (Array.isArray(s.tables) && s.tables.length > 0) {
        for (let ti = 0; ti < s.tables.length; ti += 1) {
          const t = s.tables[ti];
          if (t.hasColLock === true) everLockedByTable.set(ti, true);
          trackTableCols(ti, t.bodyRows, t.colWidths, t.hasActiveRow, t.activeRowTrailingFilled, t.tableWidth, t.containerWidth, t.hasColLock);
          // 仅在已进入第 2 行或第 1 行已挂锁（首行已提交）时采样该表的首行占比基准，避免把表头或首行半截宽误当提交宽
          const effectiveWidthRatio =
            t.widthRatio > 0 ? t.widthRatio : t.containerWidth > 0 && t.tableWidth > 0 ? +(t.tableWidth / t.containerWidth).toFixed(3) : 0;
          if ((t.bodyRows >= 2 || (t.bodyRows === 1 && t.hasColLock)) && !firstCommittedRatioByTable.has(ti) && effectiveWidthRatio > 0) {
            firstCommittedRatioByTable.set(ti, effectiveWidthRatio);
            if (effectiveWidthRatio >= 0.65 && effectiveWidthRatio <= 0.95) {
              sawMidWidthTable = true;
              if (midWidthFirstRatio === null) midWidthFirstRatio = effectiveWidthRatio;
            }
          }
          if (effectiveWidthRatio > 0 && effectiveWidthRatio <= 1.01 && (t.hasColLock === false || firstCommittedRatioByTable.get(ti) <= 1.01)) {
            isWrappableTableByTable.set(ti, true);
          }
          // B2 + Carbon #3：无条件采集锁宽期超容器溢出与跨行/拆锁峰值回缩事件，循环结束后按 isWrappableTableByTable 统一合算。
          if (t.containerWidth > 0 && t.tableWidth > 0) {
            const prevPeak = peakLockedTableWidthByTable.get(ti) ?? 0;
            if (t.hasColLock === true) {
              if (t.tableWidth > prevPeak) peakLockedTableWidthByTable.set(ti, t.tableWidth);
              if (t.tableWidth > t.containerWidth + 2) {
                pendingOverflowReversalsByTable.set(ti, (pendingOverflowReversalsByTable.get(ti) ?? 0) + 1);
              }
            }
            const curPeak = peakLockedTableWidthByTable.get(ti) ?? 0;
            if (curPeak > t.containerWidth + 2 && t.tableWidth < curPeak - 2) {
              pendingOverflowReversalsByTable.set(ti, (pendingOverflowReversalsByTable.get(ti) ?? 0) + 1);
              peakLockedTableWidthByTable.set(ti, t.tableWidth);
            }
          }
          // 仅在当前表真实存在流式活跃行（hasActiveRow === true）且已进入第 2+ 行活跃吐字时核验必须已挂载列宽锁，避免把已冻结拆锁的表误计未锁
          if (t.hasActiveRow && t.bodyRows >= 2) {
            const firstRatio = firstCommittedRatioByTable.get(ti) ?? effectiveWidthRatio;
            if (firstRatio >= 0.65 && firstRatio <= 0.95 && !t.hasColLock) {
              midBandUnlockedFrames += 1;
            }
          }
        }
      } else {
        trackTableCols(0, bodyRows, s.colWidths);
      }
    } else if (sawTable) {
      tableDisappearedFrames += 1;
      tableJumpCount += 1;
    }
  }
  for (const [ti, count] of pendingOverflowReversalsByTable.entries()) {
    if (isWrappableTableByTable.get(ti) === true) {
      activeRowColReversals += count;
    }
  }

  const finalTableFileLinks = (finalSample.cellCodeStates ?? []).reduce((sum, [, links]) => sum + links.length, 0);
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
    rawEmphasisFrames: rawEmphasis.frames,
    inlineCodeLinkFlips,
    tableNodeSwitches,
    activeRowColReversals,
    activeRowFrames,
    sawMidWidthTable,
    midWidthFirstRatio,
    midBandUnlockedFrames,
    finalTableFileLinks,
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
export function buildE21Result({
  fixtureName,
  device,
  frames,
  finalVisibleAnswerChars = null,
  expectedVisibleAnswerChars = 0,
  finalTableLockAudit = null,
  errors = [],
  limits = {},
}) {
  const analysis = analyzeE21Frames(frames);
  const limPipe = limits["E21.rawPipeFrames"] ?? E21_DEFAULT_LIMITS["E21.rawPipeFrames"];
  const limBacktick = limits["E21.rawBacktickFrames"] ?? E21_DEFAULT_LIMITS["E21.rawBacktickFrames"];
  const limEmptyRow = limits["E21.emptyTableRowFrames"] ?? E21_DEFAULT_LIMITS["E21.emptyTableRowFrames"];
  const limTopMove = limits["E21.tableTopMovePx"] ?? E21_DEFAULT_LIMITS["E21.tableTopMovePx"];
  const limShrink = limits["E21.tableShrinkPx"] ?? E21_DEFAULT_LIMITS["E21.tableShrinkPx"];
  const limDisappear = limits["E21.tableDisappearedFrames"] ?? E21_DEFAULT_LIMITS["E21.tableDisappearedFrames"];
  const limRawEmphasis = limits["E21.rawEmphasisFrames"] ?? E21_DEFAULT_LIMITS["E21.rawEmphasisFrames"];
  const limLinkFlips = limits["E21.inlineCodeLinkFlips"] ?? E21_DEFAULT_LIMITS["E21.inlineCodeLinkFlips"];
  const limTableSwitches = limits["E21.tableNodeSwitches"] ?? E21_DEFAULT_LIMITS["E21.tableNodeSwitches"];
  const limColReversals = limits["E21.activeRowColReversals"] ?? E21_DEFAULT_LIMITS["E21.activeRowColReversals"];
  const isComplexTableTarget = fixtureName === COMPLEX_TABLE_TARGET;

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
  // UI-043 / R36-1 复杂多列折行表专属前置条件（仅 agy-complex-table 生效，不误伤 6 项 *-plain）
  const remainingColLocks = finalTableLockAudit?.remainingColLocks ?? 0;
  const nonAutoLayouts = finalTableLockAudit?.nonAutoLayouts ?? 0;
  if (isComplexTableTarget) {
    if (analysis.finalTableBodyRows < 5) {
      reasons.push(`复杂表格最终数据行仅 ${analysis.finalTableBodyRows} 行（要求 ≥ 5 行）`);
    }
    if (analysis.activeRowFrames < 5) {
      reasons.push(`复杂表格首行提交后仅采到 ${analysis.activeRowFrames} 帧活跃行吐字画面（要求 ≥ 5 帧）`);
    }
    if (analysis.finalTableFileLinks < 1) {
      reasons.push(`复杂表格最终未测到行内文件链接（最终 ${analysis.finalTableFileLinks} 个）`);
    }
    if (finalTableLockAudit && finalTableLockAudit.tableCount < 2) {
      reasons.push(`复杂表格终态仅测到 ${finalTableLockAudit.tableCount} 张表（要求 ≥ 2 张，含中间宽度首行表）`);
    }
    if (!analysis.sawMidWidthTable) {
      reasons.push("复杂表格未测到首行占容器宽 65%～95% 的中间宽度表（无法检验 R36-1 全宽区间锁宽）");
    }
  }

  const passed =
    analysis.pipeFrames <= limPipe &&
    analysis.backtickFrames <= limBacktick &&
    analysis.emptyTableRowFrames <= limEmptyRow &&
    analysis.tableDisappearedFrames <= limDisappear &&
    analysis.tableTopMovePx <= limTopMove &&
    analysis.tableMaxShrinkPx <= limShrink &&
    analysis.rawEmphasisFrames <= limRawEmphasis &&
    analysis.inlineCodeLinkFlips <= limLinkFlips &&
    analysis.tableNodeSwitches <= limTableSwitches &&
    analysis.activeRowColReversals <= limColReversals &&
    (!isComplexTableTarget || (analysis.midBandUnlockedFrames === 0 && remainingColLocks === 0 && nonAutoLayouts === 0));

  const snippetNote = analysis.sampleSnippets.length > 0 ? ` [样本：${analysis.sampleSnippets.join(" | ")}]` : "";
  const hasComplexViolation =
    analysis.rawEmphasisFrames > limRawEmphasis ||
    analysis.inlineCodeLinkFlips > limLinkFlips ||
    analysis.tableNodeSwitches > limTableSwitches ||
    analysis.activeRowColReversals > limColReversals ||
    (isComplexTableTarget && (analysis.midBandUnlockedFrames > 0 || remainingColLocks > 0 || nonAutoLayouts > 0));
  const complexSummary =
    isComplexTableTarget || hasComplexViolation
      ? `；裸强调 ${analysis.rawEmphasisFrames} 帧、路径回退 ${analysis.inlineCodeLinkFlips} 次、换壳 ${analysis.tableNodeSwitches} 次、列宽反转 ${analysis.activeRowColReversals} 次` +
        (isComplexTableTarget
          ? `、中宽未锁 ${analysis.midBandUnlockedFrames} 帧（首行占比 ${analysis.midWidthFirstRatio ?? "-"}）、终态残留锁 ${remainingColLocks}/非auto布局 ${nonAutoLayouts}`
          : "") +
        `（上限 ${limRawEmphasis}/${limLinkFlips}/${limTableSwitches}/${limColReversals}）`
      : "";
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
      ...(isComplexTableTarget
        ? {
            activeRowFrames: analysis.activeRowFrames,
            finalTableFileLinks: analysis.finalTableFileLinks,
            sawMidWidthTable: analysis.sawMidWidthTable,
            midWidthFirstRatio: analysis.midWidthFirstRatio,
            finalTableCount: finalTableLockAudit?.tableCount ?? null,
          }
        : {}),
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
      rawEmphasisFrames: analysis.rawEmphasisFrames,
      inlineCodeLinkFlips: analysis.inlineCodeLinkFlips,
      tableNodeSwitches: analysis.tableNodeSwitches,
      activeRowColReversals: analysis.activeRowColReversals,
      ...(isComplexTableTarget
        ? {
            midBandUnlockedFrames: analysis.midBandUnlockedFrames,
            remainingColLocks,
            nonAutoLayouts,
          }
        : {}),
    },
    limit: {
      pipeFrames: limPipe,
      backtickFrames: limBacktick,
      emptyTableRowFrames: limEmptyRow,
      tableTopMovePx: limTopMove,
      tableShrinkPx: limShrink,
      tableDisappearedFrames: limDisappear,
      rawEmphasisFrames: limRawEmphasis,
      inlineCodeLinkFlips: limLinkFlips,
      tableNodeSwitches: limTableSwitches,
      activeRowColReversals: limColReversals,
    },
    summary:
      `竖线 ${analysis.pipeFrames} 帧(${analysis.pipeMaxMs}ms)、反引号 ${analysis.backtickFrames} 帧(${analysis.backtickMaxMs}ms)、` +
      `空表行 ${analysis.emptyTableRowFrames} 帧(${analysis.emptyTableRowMaxMs}ms)、` +
      `表顶变化 ${analysis.tableTopMovePx}px / 回缩 ${analysis.tableMaxShrinkPx}px / 消失 ${analysis.tableDisappearedFrames} 帧` +
      `（上限 ${limPipe}/${limBacktick}/${limEmptyRow}/${limTopMove}px/${limShrink}px/${limDisappear}）${complexSummary}${snippetNote}`,
    rerunCmd: "npm run experience:check -- --only E21",
  });
}

async function runE21Playback({
  fixtureName,
  device,
  assetRoot,
  baseHistory,
  turn,
  prepared,
  patchState,
  samplerSource,
  tableSelector = ".table-scroll",
  expectedAnswer,
  limits = {},
}) {
  const mobile = device === "手机";
  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_ID]: baseHistory },
    startThread: THREAD_ID,
    mobile,
    desktop: !mobile,
    width: mobile ? 390 : 1440,
    height: mobile ? 844 : 1000,
    cpu: 1,
    patchState,
  });

  try {
    const { mock, cdp } = app;
    await cdp.eval(`(() => {
      const sampleRow = ${samplerSource};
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
    const finalTableLockAudit = await cdp.eval(`(() => {
      const s = window.__ux.scroller();
      const ids = new Set(${JSON.stringify(prepared.ids)});
      const list = s?.querySelector('[data-role="virtual-transcript-list"]');
      const rows = list ? [...list.querySelectorAll(":scope > [data-index]")] : [...(s?.querySelectorAll(".message[data-item-id]") || [])];
      const row = rows.find(r => ids.has(r.getAttribute("data-row-id") || r.dataset.itemId || "") && window.__ux.visible(r));
      if (!row) return { tableCount: 0, remainingColLocks: 0, nonAutoLayouts: 0 };
      const tables = [...row.querySelectorAll(${JSON.stringify(tableSelector)} + " table")];
      const remainingColLocks = row.querySelectorAll("colgroup[data-stream-col-lock]").length;
      const nonAutoLayouts = tables.filter(t => getComputedStyle(t).tableLayout !== "auto").length;
      return { tableCount: tables.length, remainingColLocks, nonAutoLayouts };
    })()`);
    const data = await cdp.eval("window.__ux.stop()");
    const expectedVisibleAnswerChars = expectedVisibleMarkdownChars(expectedAnswer);

    return [
      buildE21Result({
        fixtureName,
        device,
        frames: data.frames,
        finalVisibleAnswerChars,
        expectedVisibleAnswerChars,
        finalTableLockAudit,
        errors: data.errors,
        limits,
      }),
    ];
  } finally {
    await app.close();
  }
}

/** 独立运行单份 *-plain 录制的 E21 回放（接入 turn-plain.mjs 前自测与单跑入口）。 */
export async function runE21({ fixtureName, device, assetRoot, fixturesDir = DEFAULT_FIXTURES_DIR, limits = {} }) {
  const raw = loadRecording(resolveFixturePath(fixturesDir, fixtureName));
  const baseHistory = buildHistory(12);
  const turn = { id: "live-e21", status: "inProgress", items: [] };
  const prepared = prepareRecording(raw, {
    threadId: THREAD_ID,
    turn,
    historyIds: baseHistory.map(t => t.id),
  });
  return runE21Playback({
    fixtureName,
    device,
    assetRoot,
    baseHistory,
    turn,
    prepared,
    patchState: patchThreadBackend(THREAD_ID, prepared.backend),
    samplerSource: E21_SAMPLE_ROW_FN_SOURCE,
    expectedAnswer: prepared.answer,
    limits,
  });
}

/**
 * 阶段 3.6（UI-043）：基于 `agy-plain` 录制节奏经 `derive.mjs::expandWithRecordedCadence` 派生复杂多列折行表回放，
 * 验证流式零换壳、零单元格裸 `**`/`~~`、零行内路径 `<a> -> <code>` 回退及已提交行吐字期零列宽反向拉锯。
 */
export async function runE21ComplexTable({ assetRoot, fixturesDir = DEFAULT_FIXTURES_DIR, limits = {}, selectorOverride } = {}) {
  const raw = loadRecording(resolveFixturePath(fixturesDir, "agy-plain"));
  const baseHistory = buildHistory(6);
  const turn = { id: "live-e21-complex-table", status: "inProgress", items: [] };
  // 经 prepareRecording({ loopText }) 直接复用 derive.mjs::expandWithRecordedCadence 按 agy-plain 真实节奏循环推完复杂表并同步重算 from/to/ids
  const prepared = prepareRecording(raw, {
    threadId: THREAD_ID,
    turn,
    historyIds: baseHistory.map(t => t.id),
    loopText: COMPLEX_TABLE_TEXT,
    includeEnd: true,
  });
  return runE21Playback({
    fixtureName: COMPLEX_TABLE_TARGET,
    device: "电脑",
    assetRoot,
    baseHistory,
    turn,
    prepared,
    // 关闭 workspacePathsExist 以还原同步隐式路径匹配场景（UI-043 复现条件），确保改前检出 .js->.jso->.json 乒乓、改后闭合反引号一次性定态升级
    patchState: base => ({
      ...patchThreadBackend(THREAD_ID, "antigravity")(base),
      extraCapabilities: { ...(base.extraCapabilities ?? {}), workspacePathsExist: false },
    }),
    samplerSource: buildE21SampleRowFnSource(selectorOverride || ".table-scroll"),
    tableSelector: selectorOverride || ".table-scroll",
    expectedAnswer: COMPLEX_TABLE_TEXT,
    limits,
  });
}

/** 供独立场景 CLI（e21 / e29）共享：解析 `--assets`、校验产物存在并读取默认 limits.json。 */
export function loadExperienceScenarioCliContext(argv) {
  const get = name => {
    const idx = argv.indexOf(`--${name}`);
    return idx >= 0 ? argv[idx + 1] : null;
  };
  const assets = get("assets") ? path.resolve(get("assets")) : path.join(REPO_ROOT, "assets", "harness");
  const entryBundle = path.join(assets, "app", "workspace-islands.js");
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
  return { get, assets, limits };
}

/** 供独立场景 CLI（e21 / e29）共享：打印结果汇总并按三态规则退出进程。 */
export function finishExperienceScenarioCli(results) {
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

async function runCli() {
  const { get, assets, limits } = loadExperienceScenarioCliContext(process.argv.slice(2));
  const fixturesDir = get("fixtures") ? path.resolve(get("fixtures")) : DEFAULT_FIXTURES_DIR;
  const rawFixtures = get("only")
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
  const includeComplex = !get("only") || rawFixtures.includes(COMPLEX_TABLE_TARGET);
  const fixtures = rawFixtures.filter(f => f !== COMPLEX_TABLE_TARGET);

  const tasks = [];
  for (const fixtureName of fixtures) {
    for (const device of devices) {
      tasks.push({ kind: "plain", fixtureName, device });
    }
  }
  if (includeComplex) {
    tasks.push({ kind: "complex", fixtureName: COMPLEX_TABLE_TARGET, device: "电脑" });
  }

  const results = [];
  const queue = [...tasks];
  const worker = async () => {
    while (queue.length > 0) {
      const item = queue.shift();
      try {
        const out =
          item.kind === "complex"
            ? await runE21ComplexTable({ assetRoot: assets, fixturesDir, limits })
            : await runE21({ fixtureName: item.fixtureName, device: item.device, assetRoot: assets, fixturesDir, limits });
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
    await Promise.all(Array.from({ length: Math.min(jobs, Math.max(1, tasks.length)) }, worker));
  } finally {
    await flushPendingBrowserUserDataDirs({ waitRetry: true });
  }

  results.sort((a, b) => `${a.target}|${a.device}`.localeCompare(`${b.target}|${b.device}`));
  finishExperienceScenarioCli(results);
}

const isDirectEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectEntry) {
  runCli().catch(err => {
    console.error(err?.stack || err);
    process.exit(2);
  });
}
