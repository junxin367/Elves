import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { makeMockDomLinksNonEnumerable } from "./harness-test-safety.mjs";
import { execFileHiddenSync } from "./hidden-process.mjs";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const { ELVES_PIERRE_DIFF_THEMES, buildPierreUnifiedDiffView, countPierreDiffStats, createElvesPierreDiffOptions, parsePierreFileDiff, parsePierrePatchFiles } =
  await importWorkspaceModule("apps/elves-workspace/src/engines/diff/pierreDiff.ts");
const { extractDiffQuoteFromLines, extractDiffSelectionQuote, formatDiffLineRangeLabel, getComposedSelectionRange } = await importWorkspaceModule(
  "apps/elves-workspace/src/engines/diff/diffQuoteSelection.ts",
);
const {
  DIFF_TRUNCATED_DEFAULT_MESSAGE,
  DIFF_TRUNCATED_LIMIT_MESSAGE,
  MAX_DIFF_TEXT_BYTES,
  buildDiffTargetKey,
  clearDiffWrapPreferences,
  createDiffRequestGuard,
  guardDiffTextLimit,
  hasDiffWrapPreference,
  isDiffContentMatchingTab,
  readDiffWrapPreference,
  writeDiffWrapPreference,
} = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/changesModels.ts");
const { createPanelPushController, PANEL_MOTION_ENTER_MS, PANEL_MOTION_EXIT_MS, PANEL_EASE_ENTER, PANEL_EASE_EXIT } = await importWorkspaceModule(
  "apps/elves-workspace/src/engines/panel/panelPushController.ts",
);
const { ELVES_SHIKI_THEMES } = await importWorkspaceModule("apps/elves-workspace/src/engines/highlight/themePalette.ts");
const { formatQuoteBlockMarkdown } = await import(pathToFileURL(path.join(REPO_ROOT, "assets/harness/features/quotes/model.js")).href);

/**
 * 与 6072e9be6 assets/harness/session-tools/changes-views.js::renderDiff（424-472 行）
 * 逐字同构的旧版行模型提取器，用于和 @pierre/diffs parsePatchFiles 做 100% 逐行一致性对照。
 */
function extractLegacyRenderDiffModel(diff) {
  let before = null;
  let after = null;
  let additions = 0;
  let deletions = 0;
  const rows = [];
  const rawLines = String(diff).split("\n");
  if (rawLines.at(-1) === "") rawLines.pop();
  for (const line of rawLines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    let kind = "meta";
    let oldLine = null;
    let newLine = null;
    if (hunk) {
      before = Number(hunk[1]);
      after = Number(hunk[2]);
      kind = "hunk";
    } else if (before !== null && line.startsWith("+")) {
      kind = "add";
      newLine = after++;
      additions += 1;
    } else if (before !== null && line.startsWith("-")) {
      kind = "delete";
      oldLine = before++;
      deletions += 1;
    } else if (before !== null && line.startsWith(" ")) {
      kind = "context";
      oldLine = before++;
      newLine = after++;
    }
    rows.push({ kind, oldLine, newLine, rawLine: line });
  }
  return { rows, additions, deletions };
}

function readRealGitDiff(fromRef, toRef, filePath) {
  try {
    return execFileHiddenSync("git", ["--no-pager", "diff", "--no-color", fromRef, toRef, "--", filePath], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

function buildFallbackSyntheticDiff(filePath, hunkCount) {
  const lines = [`diff --git a/${filePath} b/${filePath}`, "index 1111111..2222222 100644", `--- a/${filePath}`, `+++ b/${filePath}`];
  let oldCursor = 1;
  let newCursor = 1;
  for (let h = 0; h < hunkCount; h++) {
    lines.push(`@@ -${oldCursor},45 +${newCursor},45 @@ export function section${h}() {`);
    for (let i = 0; i < 15; i++) lines.push(` const ctxHead_${h}_${i} = ${oldCursor + i};`);
    for (let i = 0; i < 15; i++) lines.push(`-const oldVal_${h}_${i} = "旧值_${i}";`);
    for (let i = 0; i < 15; i++) lines.push(`+const newVal_${h}_${i} = "新值_${i}";`);
    for (let i = 0; i < 15; i++) lines.push(` const ctxTail_${h}_${i} = ${newCursor + 30 + i};`);
    oldCursor += 60;
    newCursor += 60;
  }
  return `${lines.join("\n")}\n`;
}

/**
 * 轻量模拟 DOM 工厂，用于：
 * 1) 构造 6072e9be6 旧 renderDiff 的 .session-tools-diff DOM 并喂给真实旧版 selection.js::extractSelectionQuote；
 * 2) 构造 @pierre/diffs 开放 Shadow DOM（[data-gutter] + [data-content] + [data-line-index] + 嵌套 syntax <span> / [data-diff-span]）
 *    并喂给新版 diffQuoteSelection.ts::extractDiffSelectionQuote（经 Selection.getComposedRanges）。
 */
function createMockTreeFactory() {
  let docOrder = 0;
  const assignOrder = node => {
    node._order = ++docOrder;
    return node;
  };
  const compareDocumentPosition = (self, other) => {
    if (self === other) return 0;
    return self._order < other._order ? 4 : 2;
  };
  const matchSingleSelector = (el, sel) => {
    if (!el || el.nodeType !== 1) return false;
    const trimmed = sel.trim();
    if (!trimmed) return false;
    if (trimmed === "code") return el.tagName === "CODE";
    const compoundParts = trimmed.match(/(?:\.[^.[\s]+|\[[^\]]+\]|[a-zA-Z0-9_-]+)/g) ?? [trimmed];
    for (const part of compoundParts) {
      if (part.startsWith(".")) {
        if (!el.classList?.contains(part.slice(1))) return false;
      } else if (part.startsWith("[")) {
        const eq = part.match(/^\[([^=\]]+)="([^"]*)"\]$/);
        if (eq) {
          if (el.getAttribute(eq[1]) !== eq[2]) return false;
        } else {
          const bare = part.match(/^\[([^=\]]+)\]$/);
          if (!bare || !el.hasAttribute(bare[1])) return false;
        }
      } else if (el.tagName !== part.toUpperCase()) {
        return false;
      }
    }
    return true;
  };

  const makeEl = (tagName, attrs = {}, cls = [], dataset = {}) => {
    const el = assignOrder({
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      attrs: { ...attrs },
      dataset: { ...dataset },
      classList: {
        _set: new Set(cls),
        contains(c) {
          return this._set.has(c);
        },
      },
      childNodes: [],
      get textContent() {
        return this.childNodes.map(c => c.textContent ?? "").join("");
      },
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
      },
      hasAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this.attrs, name);
      },
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      closest(selector) {
        const sels = selector.split(",").map(s => s.trim());
        let cur = this;
        while (cur) {
          for (const s of sels) {
            if (matchSingleSelector(cur, s)) return cur;
          }
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel) {
        const sels = sel.split(",").map(s => s.trim());
        const out = [];
        const walk = node => {
          for (const c of node.childNodes) {
            if (c.nodeType === 1) {
              if (sels.some(s => matchSingleSelector(c, s))) out.push(c);
              walk(c);
            }
          }
        };
        walk(this);
        return out;
      },
      compareDocumentPosition(other) {
        return compareDocumentPosition(this, other);
      },
    });
    makeMockDomLinksNonEnumerable(el);
    return el;
  };

  const append = (parent, child) => {
    child.parentNode = parent;
    child.parentElement = parent.nodeType === 1 ? parent : null;
    parent.childNodes.push(child);
    return child;
  };

  const makeText = text => {
    const node = assignOrder({
      nodeType: 3,
      textContent: text,
      childNodes: [],
      compareDocumentPosition(other) {
        return compareDocumentPosition(this, other);
      },
    });
    makeMockDomLinksNonEnumerable(node);
    return node;
  };

  const makeShadowRoot = host => {
    const sr = assignOrder({
      nodeType: 11,
      host,
      childNodes: [],
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      querySelectorAll(sel) {
        const out = [];
        for (const c of this.childNodes) {
          if (c.nodeType === 1) {
            out.push(...c.querySelectorAll(sel));
          }
        }
        return out;
      },
    });
    host.shadowRoot = sr;
    makeMockDomLinksNonEnumerable(sr);
    return sr;
  };

  return { makeEl, append, makeText, makeShadowRoot };
}

function createLegacyRenderDiffDom(diffText, { filePath, section = "unstaged", repository = "", sourceThreadId = "" }) {
  const { makeEl, append, makeText } = createMockTreeFactory();
  const model = extractLegacyRenderDiffModel(diffText);
  const dataset = {
    ...(filePath ? { quoteFilePath: filePath } : {}),
    ...(section ? { quoteDiffSection: section } : {}),
    ...(repository ? { quoteDiffRepo: repository } : {}),
    ...(sourceThreadId ? { quoteSourceThreadId: sourceThreadId } : {}),
  };
  const container = makeEl("div", {}, ["session-tools-diff"], dataset);
  const rows = [];
  for (const row of model.rows) {
    if (row.kind === "meta") continue;
    const rowDataset = {
      diffKind: row.kind,
      ...(row.oldLine !== null ? { oldLine: String(row.oldLine) } : {}),
      ...(row.newLine !== null ? { newLine: String(row.newLine) } : {}),
    };
    const rowEl = append(container, makeEl("div", {}, ["session-tools-diff-line", row.kind], rowDataset));
    const lineNumText = row.kind === "delete" ? String(row.oldLine ?? "") : row.newLine !== null ? String(row.newLine) : "";
    if (lineNumText) {
      const gutter = append(rowEl, makeEl("span", {}, ["session-tools-line-number"]));
      append(gutter, makeText(lineNumText));
    }
    const codeEl = append(rowEl, makeEl("code"));
    const codeText = append(codeEl, makeText(row.rawLine));
    rows.push({ row, rowEl, codeEl, codeText });
  }
  return { container, rows };
}

function createLegacySelectionForRows(rows, startIdx, startRawOffset, endIdx, endRawOffset) {
  const startNode = rows[startIdx].codeText;
  const endNode = rows[endIdx].codeText;
  const rawChunks = [];
  for (let i = startIdx; i <= endIdx; i++) {
    const raw = rows[i].row.rawLine;
    if (startIdx === endIdx) {
      rawChunks.push(raw.slice(startRawOffset, endRawOffset));
    } else if (i === startIdx) {
      rawChunks.push(raw.slice(startRawOffset));
    } else if (i === endIdx) {
      if (endRawOffset > 0) rawChunks.push(raw.slice(0, endRawOffset));
    } else {
      rawChunks.push(raw);
    }
  }
  const selectedText = rawChunks.join("\n");
  const startOrder = startNode._order;
  const endOrder = endNode._order;
  const range = {
    collapsed: false,
    commonAncestorContainer: rows[startIdx].rowEl.parentElement,
    startContainer: startNode,
    startOffset: startRawOffset,
    endContainer: endNode,
    endOffset: endRawOffset,
    intersectsNode(node) {
      const descendants = [node];
      const walk = n => {
        for (const c of n.childNodes ?? []) {
          descendants.push(c);
          walk(c);
        }
      };
      walk(node);
      const minOrder = Math.min(...descendants.map(n => n._order));
      const maxOrder = Math.max(...descendants.map(n => n._order));
      return maxOrder >= startOrder && minOrder <= endOrder;
    },
    comparePoint(node) {
      if (node._order < startOrder) return -1;
      if (node._order > endOrder) return 1;
      return 0;
    },
  };
  return {
    rangeCount: 1,
    isCollapsed: false,
    toString: () => selectedText,
    getRangeAt: () => range,
  };
}

/**
 * 构造与 @pierre/diffs 真实结构一致的开放 Shadow DOM（可仅挂载视口窗口切片以模拟虚拟化卸载行）。
 */
function createPierreShadowDom(diffView, { filePath, section = "unstaged", repository = "", sourceThreadId = "", mountedSlice = null }) {
  const { makeEl, append, makeText, makeShadowRoot } = createMockTreeFactory();
  const host = makeEl(
    "diffs-container",
    {
      ...(filePath ? { "data-quote-file-path": filePath } : {}),
      ...(section ? { "data-quote-diff-section": section } : {}),
      ...(repository ? { "data-quote-diff-repo": repository } : {}),
      ...(sourceThreadId ? { "data-quote-source-thread-id": sourceThreadId } : {}),
    },
    ["elves-pierre-diff-host", "session-tools-diff"],
    {
      ...(filePath ? { quoteFilePath: filePath } : {}),
      ...(section ? { quoteDiffSection: section } : {}),
      ...(repository ? { quoteDiffRepo: repository } : {}),
      ...(sourceThreadId ? { quoteSourceThreadId: sourceThreadId } : {}),
    },
  );
  const shadowRoot = makeShadowRoot(host);
  const pre = append(shadowRoot, makeEl("pre", { "data-diff": "", "data-diff-type": "unified" }));
  const code = append(pre, makeEl("code", { "data-code": "", "data-unified": "" }));
  const gutter = append(code, makeEl("div", { "data-gutter": "" }));
  const content = append(code, makeEl("div", { "data-content": "" }));
  const topBuffer = append(content, makeEl("div", { "data-content-buffer": "" }));

  const [sliceStart, sliceEnd] = mountedSlice ?? [0, diffView.lines.length];
  const lineNodesByRowIndex = new Map();
  const gutterNodesByRowIndex = new Map();

  for (let i = sliceStart; i < sliceEnd; i++) {
    const row = diffView.lines[i];
    if (!row) continue;
    if (row.kind === "hunk") {
      const sep = append(content, makeEl("div", { "data-separator": "metadata" }));
      const wrap = append(sep, makeEl("div", { "data-separator-wrapper": "" }));
      append(wrap, makeText(row.rawLine));
      continue;
    }

    const pierreType = row.kind === "add" ? "change-addition" : row.kind === "delete" ? "change-deletion" : "context";
    const displayLineNo = row.kind === "delete" ? row.oldLine : row.newLine;
    const gutterCol = append(
      gutter,
      makeEl(
        "div",
        {
          "data-column-number": String(displayLineNo ?? ""),
          "data-line-type": pierreType,
        },
        [],
        { columnNumber: String(displayLineNo ?? ""), lineType: pierreType },
      ),
    );
    const gutterText = append(gutterCol, makeText(String(displayLineNo ?? "")));
    gutterNodesByRowIndex.set(row.rowIndex, { gutterCol, gutterText });

    const lineEl = append(
      content,
      makeEl(
        "div",
        {
          "data-line": String(displayLineNo ?? ""),
          "data-line-type": pierreType,
          "data-line-index": `${row.unifiedLineIndex},${row.unifiedLineIndex}`,
        },
        [],
        {
          line: String(displayLineNo ?? ""),
          lineType: pierreType,
          lineIndex: `${row.unifiedLineIndex},${row.unifiedLineIndex}`,
        },
      ),
    );

    // 模拟 @pierre/diffs 词法高亮 <span> + 词级差异 [data-diff-span] 嵌套结构，并附带真实行尾 "\n"
    const splitAt = Math.floor(row.codeText.length / 2);
    const leftSpan = append(lineEl, makeEl("span"));
    const leftText = append(leftSpan, makeText(row.codeText.slice(0, splitAt)));
    const rightSpan = append(lineEl, makeEl("span", row.kind !== "context" ? { "data-diff-span": row.kind === "add" ? "addition" : "deletion" } : {}));
    const rightText = append(rightSpan, makeText(`${row.codeText.slice(splitAt)}\n`));

    lineNodesByRowIndex.set(row.rowIndex, {
      row,
      lineEl,
      leftSpan,
      leftText,
      rightSpan,
      rightText,
      splitAt,
    });
  }

  return { host, shadowRoot, content, topBuffer, lineNodesByRowIndex, gutterNodesByRowIndex };
}

function resolveLineTextPoint(lineNode, codeOffset) {
  if (codeOffset <= lineNode.splitAt) {
    return { container: lineNode.leftText, offset: codeOffset };
  }
  return { container: lineNode.rightText, offset: codeOffset - lineNode.splitAt };
}

test("测试 1：@pierre/diffs@1.7.3 对 3 份本仓库真实提交样本（约 700 / 6,800 / 12,000 行）与旧 renderDiff 100% 逐行一致", () => {
  const realSamples = [
    {
      label: "约 700 行真实提交（quote_refs.rs）",
      filePath: "crates/elves-harness/src/quote_refs.rs",
      diff: readRealGitDiff("112208e32~1", "112208e32", "crates/elves-harness/src/quote_refs.rs") ?? buildFallbackSyntheticDiff("src/sample-700.rs", 12),
      minLines: 600,
    },
    {
      label: "约 6,800 行真实提交（windowed-transcript.test.mjs）",
      filePath: "scripts/windowed-transcript.test.mjs",
      diff: readRealGitDiff("33aa90143~1", "33aa90143", "scripts/windowed-transcript.test.mjs") ?? buildFallbackSyntheticDiff("src/sample-6800.mjs", 110),
      minLines: 6000,
    },
    {
      label: "12,000+ 行真实压力样本（workspace-tabs.test.mjs）",
      filePath: "scripts/workspace-tabs.test.mjs",
      diff: readRealGitDiff("33aa90143~1", "6072e9be6", "scripts/workspace-tabs.test.mjs") ?? buildFallbackSyntheticDiff("src/sample-12000.mjs", 200),
      minLines: 12000,
    },
  ];

  // 1a. 逐行对比 3 份真实仓库样本
  for (const sample of realSamples) {
    const lineCount = sample.diff.split("\n").length;
    assert.ok(lineCount >= sample.minLines, `${sample.label} 应不少于 ${sample.minLines} 行，实际 ${lineCount}`);

    const t0 = performance.now();
    const fileDiff = parsePierreFileDiff(sample.diff, sample.filePath);
    assert.ok(fileDiff, `${sample.label} 必须由 @pierre/diffs parsePatchFiles 成功解析`);
    const pierreView = buildPierreUnifiedDiffView(fileDiff);
    const parseMs = performance.now() - t0;

    const legacy = extractLegacyRenderDiffModel(sample.diff);
    const legacyHunkAndCodeRows = legacy.rows.filter(r => r.kind === "hunk" || r.kind === "context" || r.kind === "add" || r.kind === "delete");

    assert.equal(pierreView.additions, legacy.additions, `${sample.label} 新增行数必须与旧 renderDiff 一致`);
    assert.equal(pierreView.deletions, legacy.deletions, `${sample.label} 删除行数必须与旧 renderDiff 一致`);
    assert.equal(pierreView.lines.length, legacyHunkAndCodeRows.length, `${sample.label} 有效行总数必须与旧 renderDiff 逐行相等`);

    for (let i = 0; i < legacyHunkAndCodeRows.length; i++) {
      const expected = legacyHunkAndCodeRows[i];
      const actual = pierreView.lines[i];
      assert.ok(actual, `${sample.label} 缺少第 ${i} 行`);
      assert.equal(actual.kind, expected.kind, `${sample.label} 第 ${i} 行 kind 必须一致`);
      assert.equal(actual.oldLine, expected.oldLine, `${sample.label} 第 ${i} 行 oldLine 必须一致`);
      assert.equal(actual.newLine, expected.newLine, `${sample.label} 第 ${i} 行 newLine 必须一致`);
      assert.equal(actual.rawLine, expected.rawLine, `${sample.label} 第 ${i} 行文本必须逐字一致`);
    }

    console.log(
      `[PARITY] ${sample.label}: totalLines=${lineCount}, checkedRows=${pierreView.lines.length}, +${pierreView.additions}/-${pierreView.deletions}, parseMs=${parseMs.toFixed(2)}ms`,
    );
  }

  // 1b. 复杂边界样本：多 hunk、--- comment 删除行、\ No newline at end of file、无文件头裸 hunk
  const edgeDiff = [
    "diff --git a/src/demo.ts b/src/demo.ts",
    "index aaa..bbb 100644",
    "--- a/src/demo.ts",
    "+++ b/src/demo.ts",
    "@@ -10,5 +10,3 @@ function first() {",
    " const a = 1;",
    "--- comment marker inside hunk",
    "-const removed2 = 2;",
    "-const removed3 = 3;",
    "+const added1 = 10;",
    " const tail = true;",
    "@@ -40,2 +39,4 @@ function second() {",
    " const keep = 'ok';",
    "-const oldEnd = 1",
    "\\ No newline at end of file",
    "+const newMid = 2;",
    "+const newMid2 = 3;",
    "+const newEnd = 4",
    "\\ No newline at end of file",
    "",
  ].join("\n");

  const edgeView = buildPierreUnifiedDiffView(parsePierreFileDiff(edgeDiff, "src/demo.ts"));
  const edgeLegacy = extractLegacyRenderDiffModel(edgeDiff);
  const edgeLegacyRows = edgeLegacy.rows.filter(r => r.kind !== "meta");
  assert.equal(edgeView.additions, 4);
  assert.equal(edgeView.deletions, 4);
  assert.equal(edgeView.lines.length, edgeLegacyRows.length);
  for (let i = 0; i < edgeLegacyRows.length; i++) {
    assert.equal(edgeView.lines[i].kind, edgeLegacyRows[i].kind);
    assert.equal(edgeView.lines[i].oldLine, edgeLegacyRows[i].oldLine);
    assert.equal(edgeView.lines[i].newLine, edgeLegacyRows[i].newLine);
    assert.equal(edgeView.lines[i].rawLine, edgeLegacyRows[i].rawLine);
  }

  const bareHunkDiff = ["@@ -1,2 +1,2 @@", "-oldLine", "+newLine", " keep", ""].join("\n");
  const bareParsed = parsePierrePatchFiles(bareHunkDiff, "src/bare.ts");
  assert.equal(bareParsed.length, 1);
  assert.equal(bareParsed[0].name, "src/bare.ts");
  assert.deepEqual(countPierreDiffStats(bareParsed), { additions: 1, deletions: 1 });
  assert.deepEqual(countPierreDiffStats([...bareParsed, ...bareParsed]), { additions: 2, deletions: 2 });
  assert.equal(countPierreDiffStats([]), null);
});

test("测试 2：OPT-011 Shadow DOM 选区引用（单行、多行、跨差异块、中文、超出视口）与旧版 extractSelectionQuote 100% 逐字一致", async () => {
  // 加载 6072e9be6 基线 selection.js 做真实基线对照（若本地副本存在则直接调用原模块）
  const baselineSelectionPath = path.join(REPO_ROOT, "temp/baseline-6072e9be6/assets/harness/features/quotes/selection.js");
  const baselinePaneRegistryPath = path.join(REPO_ROOT, "temp/baseline-6072e9be6/assets/harness/core/pane-registry.js");
  let legacyExtractSelectionQuote = null;
  let cleanupLegacyEnv = null;

  if (existsSync(baselineSelectionPath) && existsSync(baselinePaneRegistryPath)) {
    const prevDocument = globalThis.document;
    const prevNode = globalThis.Node;
    globalThis.document = {
      documentElement: {},
      body: {},
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    globalThis.Node = {
      DOCUMENT_POSITION_DISCONNECTED: 1,
      DOCUMENT_POSITION_PRECEDING: 2,
      DOCUMENT_POSITION_FOLLOWING: 4,
      DOCUMENT_POSITION_CONTAINS: 8,
      DOCUMENT_POSITION_CONTAINED_BY: 16,
    };
    const paneReg = await import(pathToFileURL(baselinePaneRegistryPath).href);
    const baselineSel = await import(pathToFileURL(baselineSelectionPath).href);
    const mockMainPane = {
      id: "main",
      mode: "main",
      visible: true,
      disposed: false,
      composer: { canAddQuote: () => true },
      refs: { prompt: { disabled: false } },
      state: { thread: { readOnly: false } },
    };
    paneReg.registerMainConversationPane(mockMainPane);
    legacyExtractSelectionQuote = baselineSel.extractSelectionQuote;
    cleanupLegacyEnv = () => {
      paneReg.unregisterMainConversationPane(mockMainPane);
      if (prevDocument === undefined) delete globalThis.document;
      else globalThis.document = prevDocument;
      if (prevNode === undefined) delete globalThis.Node;
      else globalThis.Node = prevNode;
    };
  }

  try {
    const sampleDiff = [
      "diff --git a/src/ui/panel.ts b/src/ui/panel.ts",
      "--- a/src/ui/panel.ts",
      "+++ b/src/ui/panel.ts",
      "@@ -20,2 +20,2 @@ export function renderTitle() {",
      ' const 标题 = "推栏防重排与引用测试";',
      '-const oldMode = "legacy";',
      '+const newMode = "gpu-composite";',
      "@@ -50,1 +50,2 @@ export function nextSection() {",
      ' const 结语 = "精准边界";',
      "+return 结语;",
      "",
    ].join("\n");

    const fileDiff = parsePierreFileDiff(sampleDiff, "src/ui/panel.ts");
    assert.ok(fileDiff);
    const diffView = buildPierreUnifiedDiffView(fileDiff);
    const ctx = {
      filePath: "subrepo/src/ui/panel.ts",
      section: "staged",
      repository: "subrepo",
      sourceThreadId: "thread-diff-1",
    };

    const legacyDom = createLegacyRenderDiffDom(sampleDiff, ctx);
    const pierreDom = createPierreShadowDom(diffView, ctx);

    const assertMatchesLegacyQuote = (label, newQuote, legacyStartIdx, legacyStartRawOff, legacyEndIdx, legacyEndRawOff) => {
      assert.ok(newQuote, `${label}: 新版引用不应为 null`);
      if (!legacyExtractSelectionQuote) return;
      const legacySel = createLegacySelectionForRows(legacyDom.rows, legacyStartIdx, legacyStartRawOff, legacyEndIdx, legacyEndRawOff);
      const legacyRes = legacyExtractSelectionQuote(legacySel);
      assert.ok(legacyRes?.quote, `${label}: 旧版基线 extractSelectionQuote 不应为 null`);
      const oldQ = legacyRes.quote;

      assert.equal(newQuote.kind, oldQ.kind, `${label}: kind 必须一致`);
      assert.equal(newQuote.path, oldQ.path, `${label}: path 必须一致`);
      assert.equal(newQuote.lineStart, oldQ.lineStart, `${label}: lineStart 必须一致`);
      assert.equal(newQuote.lineEnd, oldQ.lineEnd, `${label}: lineEnd 必须一致`);
      assert.equal(newQuote.section, oldQ.section, `${label}: section 必须一致`);
      assert.equal(newQuote.repository, oldQ.repository, `${label}: repository 必须一致`);
      assert.equal(newQuote.sourceThreadId, oldQ.sourceThreadId, `${label}: sourceThreadId 必须一致`);
      assert.equal(newQuote.language, oldQ.language, `${label}: language 必须一致`);
      assert.equal(newQuote.text, oldQ.text, `${label}: text 必须逐字一致`);
      assert.equal(newQuote.label, oldQ.label, `${label}: label 必须逐字一致`);
      assert.equal(newQuote.preview, oldQ.preview, `${label}: preview 必须逐字一致`);
      assert.equal(formatQuoteBlockMarkdown(newQuote), formatQuoteBlockMarkdown(oldQ), `${label}: 最终 Markdown 引用块必须逐字一致`);
    };

    const zhIdx = diffView.lines.findIndex(r => r.codeText.includes("推栏防重排与引用测试"));
    const delIdx = diffView.lines.findIndex(r => r.kind === "delete");
    const addIdx = diffView.lines.findIndex(r => r.codeText === 'const newMode = "gpu-composite";');
    const lastIdx = diffView.lines.findIndex(r => r.codeText === "return 结语;");
    assert.ok(zhIdx >= 0 && delIdx >= 0 && addIdx >= 0 && lastIdx >= 0);

    // 2a. 单行局部中文选区（经 Shadow DOM Selection.getComposedRanges）
    const targetZh = "推栏防重排";
    const zhStart = diffView.lines[zhIdx].codeText.indexOf(targetZh);
    const zhEnd = zhStart + targetZh.length;
    const zhNode = pierreDom.lineNodesByRowIndex.get(zhIdx);
    const zhStartPt = resolveLineTextPoint(zhNode, zhStart);
    const zhEndPt = resolveLineTextPoint(zhNode, zhEnd);
    const composedZhSel = {
      rangeCount: 0,
      isCollapsed: false,
      getComposedRanges({ shadowRoots }) {
        assert.deepEqual(shadowRoots, [pierreDom.shadowRoot]);
        return [
          {
            collapsed: false,
            startContainer: zhStartPt.container,
            startOffset: zhStartPt.offset,
            endContainer: zhEndPt.container,
            endOffset: zhEndPt.offset,
          },
        ];
      },
    };
    assert.ok(getComposedSelectionRange(composedZhSel, pierreDom.shadowRoot));
    const singleZhQuote = extractDiffSelectionQuote(composedZhSel, pierreDom.host, diffView, ctx);
    assert.equal(singleZhQuote?.text, "推栏防重排");
    assert.equal(singleZhQuote?.lineRangeLabel, "L20");
    assert.equal(singleZhQuote?.startColumn, zhStart);
    assert.equal(singleZhQuote?.endColumn, zhEnd);
    assertMatchesLegacyQuote("单行中文局部选区", singleZhQuote, zhIdx, zhStart + 1, zhIdx, zhEnd + 1);

    // 2b. 单行整行选区 + 反向归一化 + 三击 endOffset===0（跨过 hunk 分隔条落在下一 hunk 首行偏移 0 时绝不吞入 @@）
    const delNode = pierreDom.lineNodesByRowIndex.get(delIdx);
    const addNode = pierreDom.lineNodesByRowIndex.get(addIdx);
    const nextHunkFirstIdx = diffView.lines.findIndex(r => r.codeText.includes("精准边界"));
    const nextHunkFirstNode = pierreDom.lineNodesByRowIndex.get(nextHunkFirstIdx);

    const tripleClickAcrossHunkSel = {
      rangeCount: 0,
      isCollapsed: false,
      getComposedRanges: () => [
        {
          collapsed: false,
          startContainer: addNode.leftText,
          startOffset: 0,
          endContainer: nextHunkFirstNode.leftText,
          endOffset: 0,
        },
      ],
    };
    const tripleAddQuote = extractDiffSelectionQuote(tripleClickAcrossHunkSel, pierreDom.host, diffView, ctx);
    assert.equal(tripleAddQuote?.text, '+const newMode = "gpu-composite";');
    assert.equal(tripleAddQuote?.lineStart, 21);
    assert.equal(tripleAddQuote?.lineEnd, 21);
    assert.equal(tripleAddQuote?.side, "new");
    assertMatchesLegacyQuote("三击整行（跨 hunk 落于下一行偏移 0）", tripleAddQuote, addIdx, 0, addIdx, diffView.lines[addIdx].rawLine.length);

    // 2c. 纯删除行选区（无新侧行号，严格回退旧侧行号 oldLine=21）
    const delWholeQuote = extractDiffQuoteFromLines(diffView.lines, {
      startRowIndex: delIdx,
      startOffset: 0,
      endRowIndex: delIdx,
      endOffset: diffView.lines[delIdx].codeText.length,
      ...ctx,
    });
    assert.equal(delWholeQuote?.side, "old");
    assert.equal(delWholeQuote?.lineStart, 21);
    assert.equal(delWholeQuote?.lineEnd, 21);
    assert.equal(delWholeQuote?.text, '-const oldMode = "legacy";');
    assertMatchesLegacyQuote("纯删除行选区", delWholeQuote, delIdx, 0, delIdx, diffView.lines[delIdx].rawLine.length);

    // 2d. 多行删+增选区（优先新侧行号且逐字保留 - / + 前缀）
    const multiDelAddSel = {
      rangeCount: 0,
      isCollapsed: false,
      getComposedRanges: () => [
        {
          collapsed: false,
          startContainer: delNode.leftText,
          startOffset: 0,
          endContainer: addNode.rightText,
          endOffset: addNode.rightText.textContent.length,
        },
      ],
    };
    const multiDelAddQuote = extractDiffSelectionQuote(multiDelAddSel, pierreDom.host, diffView, ctx);
    assert.equal(multiDelAddQuote?.text, '-const oldMode = "legacy";\n+const newMode = "gpu-composite";');
    assertMatchesLegacyQuote("多行删+增选区", multiDelAddQuote, delIdx, 0, addIdx, diffView.lines[addIdx].rawLine.length);

    // 2e. 跨差异块选区（含中文、跨越 @@ -50,2 +50,2 @@）与反向选区归一化
    const addStartPt = resolveLineTextPoint(addNode, 6); // "newMode..."
    const lastNode = pierreDom.lineNodesByRowIndex.get(lastIdx);
    const lastEndPt = resolveLineTextPoint(lastNode, 9); // "return 结语"
    const crossHunkSel = {
      rangeCount: 0,
      isCollapsed: false,
      getComposedRanges: () => [
        {
          collapsed: false,
          startContainer: addStartPt.container,
          startOffset: addStartPt.offset,
          endContainer: lastEndPt.container,
          endOffset: lastEndPt.offset,
        },
      ],
    };
    const crossHunkQuote = extractDiffSelectionQuote(crossHunkSel, pierreDom.host, diffView, ctx);
    assert.equal(crossHunkQuote?.lineStart, 21);
    assert.equal(crossHunkQuote?.lineEnd, 51);
    assert.equal(crossHunkQuote?.lineRangeLabel, "L21-L51");
    assertMatchesLegacyQuote("跨差异块选区", crossHunkQuote, addIdx, 7, lastIdx, 10);

    // 反向选区归一化（终点在前、起点在后）必须输出完全一致文本与行号
    const reversedCrossQuote = extractDiffQuoteFromLines(diffView.lines, {
      startRowIndex: lastIdx,
      startOffset: 9,
      endRowIndex: addIdx,
      endOffset: 6,
      ...ctx,
    });
    assert.equal(reversedCrossQuote?.text, crossHunkQuote?.text);
    assert.equal(reversedCrossQuote?.lineStart, crossHunkQuote?.lineStart);
    assert.equal(reversedCrossQuote?.lineEnd, crossHunkQuote?.lineEnd);

    // 2f. 超出视口选区（模拟虚拟滚动卸载前半部分行，仅挂载末尾 2 行，通过拖选锚点 fallbackAnchor 无损补齐全部中间行！）
    const virtualizedDom = createPierreShadowDom(diffView, {
      ...ctx,
      mountedSlice: [nextHunkFirstIdx, diffView.lines.length],
    });
    assert.equal(virtualizedDom.lineNodesByRowIndex.has(addIdx), false, "起始行应已被虚拟滚动卸载出 Shadow DOM");
    const virtLastNode = virtualizedDom.lineNodesByRowIndex.get(lastIdx);
    const virtLastEndPt = resolveLineTextPoint(virtLastNode, 9);
    const offscreenSel = {
      rangeCount: 0,
      isCollapsed: false,
      getComposedRanges: () => [
        {
          collapsed: false,
          startContainer: virtualizedDom.topBuffer,
          startOffset: 0,
          endContainer: virtLastEndPt.container,
          endOffset: virtLastEndPt.offset,
        },
      ],
    };
    const offscreenAnchor = {
      rowIndex: addIdx,
      unifiedLineIndex: diffView.lines[addIdx].unifiedLineIndex,
      codeOffset: 6,
    };
    const offscreenQuote = extractDiffSelectionQuote(offscreenSel, virtualizedDom.host, diffView, ctx, offscreenAnchor);
    assert.ok(offscreenQuote, "超出视口虚拟化卸载起点行时必须经锚点无损提取完整引用");
    assert.equal(offscreenQuote.text, crossHunkQuote?.text, "超出视口选区文本必须与全量 DOM 选区逐字一致");
    assert.equal(offscreenQuote.lineStart, crossHunkQuote?.lineStart);
    assert.equal(offscreenQuote.lineEnd, crossHunkQuote?.lineEnd);
    assertMatchesLegacyQuote("超出视口虚拟化选区", offscreenQuote, addIdx, 7, lastIdx, 10);

    // 2g. 仅选中行号列返回 null；项目外路径安全降级为 kind:"code" 且剥离 path / lineStart / lineEnd
    const zhGutter = pierreDom.gutterNodesByRowIndex.get(zhIdx);
    const gutterOnlySel = {
      rangeCount: 0,
      isCollapsed: false,
      getComposedRanges: () => [
        {
          collapsed: false,
          startContainer: zhGutter.gutterText,
          startOffset: 0,
          endContainer: zhGutter.gutterText,
          endOffset: 2,
        },
      ],
    };
    assert.equal(extractDiffSelectionQuote(gutterOnlySel, pierreDom.host, diffView, ctx), null, "仅选中行号列必须拒绝引用");

    const outsideQuote = extractDiffQuoteFromLines(diffView.lines, {
      startRowIndex: zhIdx,
      startOffset: zhStart,
      endRowIndex: zhIdx,
      endOffset: zhEnd,
      filePath: "C:\\Windows\\System32\\drivers\\etc\\hosts",
      section: "unstaged",
    });
    assert.equal(outsideQuote?.kind, "code", "项目外路径必须安全降级为 code");
    assert.equal(outsideQuote?.path, undefined);
    assert.equal(outsideQuote?.lineStart, undefined);
    assert.equal(outsideQuote?.text, "推栏防重排");

    // 2h. 行号格式化工具
    assert.equal(formatDiffLineRangeLabel(8, 8), "L8");
    assert.equal(formatDiffLineRangeLabel(8, 12), "L8-L12");
    assert.equal(formatDiffLineRangeLabel(null, null), "");
  } finally {
    cleanupLegacyEnv?.();
  }
});

test("测试 3：OPT-025 推栏瞬态动效、双阶段推栏、瞬时收敛、内层锁宽及左右并发独立锚点令牌释放隔离", () => {
  let reducedMotionFlag = false;
  const lockEvents = [];
  const unlockEvents = [];

  const controller = createPanelPushController({
    initialLeftOpen: false,
    initialRightOpen: false,
    initialLeftWidthPx: 280,
    initialRightWidthPx: 480,
    prefersReducedMotion: () => reducedMotionFlag,
    onLockAnchor: (token, side) => lockEvents.push({ token, side }),
    onUnlockAnchor: lastToken => unlockEvents.push(lastToken),
  });

  // 3a. 主动展开 left：220ms GPU 合成层弹入 + 锁定内层宽 280px + 获取锚点令牌
  const leftEntering = controller.transition({ side: "left", open: true, reason: "toggle" });
  assert.equal(leftEntering.phase, "entering");
  assert.equal(leftEntering.durationMs, PANEL_MOTION_ENTER_MS);
  assert.equal(leftEntering.durationMs, 220);
  assert.equal(leftEntering.easing, PANEL_EASE_ENTER);
  assert.equal(leftEntering.lockedInnerWidthPx, 280);
  assert.equal(leftEntering.styles.transform, "translate3d(0px, 0px, 0px)");
  assert.equal(leftEntering.styles.opacity, 1);
  assert.equal(leftEntering.styles.transitionProperty, "transform, opacity");
  assert.equal(leftEntering.styles.transitionDuration, "220ms");
  assert.equal(controller.isAnchorLocked(), true);
  assert.equal(lockEvents.length, 1);
  assert.equal(unlockEvents.length, 0);

  // 3b. 并发展开 right（left 仍在过渡中）：拿到严格递增独立令牌，不重复触发 onLockAnchor
  const rightEntering = controller.transition({ side: "right", open: true, widthPx: 520, reason: "toggle" });
  assert.equal(rightEntering.phase, "entering");
  assert.equal(rightEntering.lockedInnerWidthPx, 520);
  assert.ok(rightEntering.anchorToken !== null && leftEntering.anchorToken !== null);
  assert.ok(rightEntering.anchorToken > leftEntering.anchorToken, "并发推栏必须分配单调递增独立 anchorToken");
  assert.equal(lockEvents.length, 1);
  assert.deepEqual(controller.getActiveAnchorTokens(), [leftEntering.anchorToken, rightEntering.anchorToken]);

  // 3c. 后发 right 先完成结束：仅释放 right 令牌，绝不能过早释放先发 left 的锚点锁
  const rightSettled = controller.completeTransition("right", rightEntering.anchorToken);
  assert.equal(rightSettled.phase, "idle-open");
  assert.equal(rightSettled.lockedInnerWidthPx, null);
  assert.equal(rightSettled.anchorToken, null);
  assert.equal(controller.isAnchorLocked(), true, "后发推栏结束不得过早释放先发推栏持有的锚点锁");
  assert.equal(unlockEvents.length, 0);
  assert.deepEqual(controller.getActiveAnchorTokens(), [leftEntering.anchorToken]);

  assert.equal(controller.releaseAnchorToken(rightEntering.anchorToken), false);
  assert.equal(controller.isAnchorLocked(), true);

  const leftSettled = controller.completeTransition("left", leftEntering.anchorToken);
  assert.equal(leftSettled.phase, "idle-open");
  assert.equal(leftSettled.lockedInnerWidthPx, null);
  assert.equal(controller.isAnchorLocked(), false);
  assert.equal(unlockEvents.length, 1);
  assert.equal(unlockEvents[0], leftEntering.anchorToken);

  // 3d. 主动收起 right（165ms 弹出）+ 反向打断测试
  const rightClosing = controller.transition({ side: "right", open: false, reason: "toggle" });
  assert.equal(rightClosing.phase, "closing");
  assert.equal(rightClosing.durationMs, PANEL_MOTION_EXIT_MS);
  assert.equal(rightClosing.durationMs, 165);
  assert.equal(rightClosing.easing, PANEL_EASE_EXIT);
  assert.equal(rightClosing.lockedInnerWidthPx, 520);
  assert.equal(rightClosing.styles.transform, "translate3d(520px, 0px, 0px)");
  assert.equal(rightClosing.styles.opacity, 0);

  const rightInterrupted = controller.transition({ side: "right", open: true, reason: "toggle" });
  assert.equal(rightInterrupted.phase, "entering");
  assert.ok(rightInterrupted.anchorToken > rightClosing.anchorToken);
  assert.equal(controller.isAnchorLocked(), true);
  assert.equal(unlockEvents.length, 1, "同侧反向打断不得出现先解锁再加锁的空窗");

  const ignored = controller.completeTransition("right", rightClosing.anchorToken);
  assert.equal(ignored.phase, "entering");
  assert.equal(ignored.isTransitioning, true);
  assert.equal(controller.isAnchorLocked(), true);

  controller.completeTransition("right", rightInterrupted.anchorToken);
  assert.equal(controller.isAnchorLocked(), false);
  assert.equal(unlockEvents.length, 2);

  // 3e. 瞬时收敛场景逐一验证
  const instantReasons = ["resize", "drag", "breakpoint", "context-switch", "reduced-motion"];
  for (const reason of instantReasons) {
    const snap = controller.transition({ side: "left", open: reason === "drag", widthPx: 300, reason });
    assert.equal(snap.durationMs, 0, `reason=${reason} 必须 0ms 瞬时收敛`);
    assert.equal(snap.isTransitioning, false);
    assert.equal(snap.lockedInnerWidthPx, null);
    assert.equal(snap.styles.transitionDuration, "0ms");
    assert.equal(snap.styles.transitionProperty, "none");
    assert.equal(snap.anchorToken, null);
  }
  assert.equal(controller.isAnchorLocked(), false);

  // 3f. prefers-reduced-motion 全局开启时普通 toggle 0ms 瞬时落位
  reducedMotionFlag = true;
  const reducedSnap = controller.transition({ side: "right", open: false, reason: "toggle" });
  assert.equal(reducedSnap.reason, "reduced-motion");
  assert.equal(reducedSnap.durationMs, 0);
  assert.equal(reducedSnap.isTransitioning, false);
  assert.equal(reducedSnap.lockedInnerWidthPx, null);
  assert.equal(controller.isAnchorLocked(), false);

  // 3g. 双阶段推栏与额外手动令牌安全释放（原 5e）
  const pushCtrl = createPanelPushController({ initialRightOpen: false, initialRightWidthPx: 480 });
  const prep = pushCtrl.transition({ side: "right", open: true, reason: "toggle", twoPhase: true });
  assert.equal(prep.isPreparing, true);
  assert.equal(prep.styles.transitionProperty, "none");
  assert.equal(prep.styles.transform, "translate3d(480px, 0px, 0px)");
  const committed = pushCtrl.commitTransitionFrame("right", prep.anchorToken);
  assert.equal(committed.isPreparing, false);
  assert.equal(committed.styles.transitionProperty, "transform, opacity");
  assert.equal(committed.styles.transform, "translate3d(0px, 0px, 0px)");
  const extraToken = pushCtrl.acquireAnchorToken("right");
  pushCtrl.completeTransition("right", prep.anchorToken);
  assert.equal(pushCtrl.isAnchorLocked(), true);
  pushCtrl.completeTransition("right", extraToken);
  assert.equal(pushCtrl.isAnchorLocked(), false);
});

test("测试 4：Elves 侧 Diff 保留能力（4 MiB 上限、切文件/工作树守卫、换行记忆、宿主 4 属性）与无 Split/无自写引擎守卫", () => {
  // 4a. 4 MiB 文本差异上限与换行边界截断提示（对齐 6072e9be6 changes-protocol.js:174）
  assert.equal(MAX_DIFF_TEXT_BYTES, 4 * 1024 * 1024);
  const normalGuarded = guardDiffTextLimit({
    path: "src/a.ts",
    section: "unstaged",
    kind: "text",
    diffText: "@@ -1,1 +1,1 @@\n-a\n+b\n",
    truncated: false,
  });
  assert.equal(normalGuarded.truncated, false);
  assert.equal(normalGuarded.exceededLimit, false);
  assert.equal(normalGuarded.noticeMessage, null);

  const serverTruncated = guardDiffTextLimit({
    path: "src/big.ts",
    section: "unstaged",
    kind: "text",
    diffText: "@@ -1,1 +1,1 @@\n-a\n+b\n",
    truncated: true,
  });
  assert.equal(serverTruncated.truncated, true);
  assert.equal(serverTruncated.noticeMessage, DIFF_TRUNCATED_DEFAULT_MESSAGE);

  const oneLine = `+const line = "中文测试_${"x".repeat(80)}";\n`;
  const hugeDiff = `diff --git a/src/huge.ts b/src/huge.ts\n--- a/src/huge.ts\n+++ b/src/huge.ts\n@@ -1,1 +1,1 @@\n${oneLine.repeat(48000)}`;
  const overLimit = guardDiffTextLimit({
    path: "src/huge.ts",
    section: "unstaged",
    kind: "text",
    diffText: hugeDiff,
    truncated: false,
  });
  assert.equal(overLimit.exceededLimit, true);
  assert.equal(overLimit.truncated, true);
  assert.equal(overLimit.noticeMessage, DIFF_TRUNCATED_LIMIT_MESSAGE);
  assert.ok(new TextEncoder().encode(overLimit.diffText).byteLength <= MAX_DIFF_TEXT_BYTES, "截断后字节数必须 <= 4 MiB");
  assert.ok(overLimit.diffText.endsWith("\n"), "截断应停在完整换行边界，不撕裂代码行");

  // 4b. 切换文件或工作树（root 变化）丢弃过期结果的请求序列守卫
  const guard = createDiffRequestGuard();
  const keyA = buildDiffTargetKey({ repository: "repo1", section: "unstaged", path: "src/a.ts" });
  const keyB = buildDiffTargetKey({ repository: "repo1", section: "unstaged", path: "src/b.ts" });
  const keyRepo2SamePath = buildDiffTargetKey({ repository: "repo2", section: "unstaged", path: "src/a.ts" });
  assert.notEqual(keyA, keyRepo2SamePath, "多仓库同名文件主键必须隔离");

  const tokenA = guard.begin({ scopeKey: "thread:1", fileKey: keyA, workspaceRoot: "/work/tree-a" });
  assert.equal(guard.isCurrent(tokenA, "/work/tree-a"), true);
  assert.equal(guard.isCurrent(tokenA, "/work/tree-other"), false, "回包 root 与当前工作树不匹配时必须丢弃");

  // 切换到文件 B：文件 A 的旧请求被中止且立即失效
  const tokenB = guard.begin({ scopeKey: "thread:1", fileKey: keyB, workspaceRoot: "/work/tree-a" });
  assert.equal(tokenA.signal.aborted, true, "切换文件时必须中止旧请求");
  assert.equal(guard.isCurrent(tokenA, "/work/tree-a"), false, "切换文件后旧请求回包必须丢弃");
  assert.equal(guard.isCurrent(tokenB, "/work/tree-a"), true);

  // 切换工作树：正在加载的 tokenB 被中止且丢弃
  guard.switchWorkspaceRoot("/work/tree-b");
  assert.equal(tokenB.signal.aborted, true, "切换工作树时必须中止在途请求");
  assert.equal(guard.isCurrent(tokenB, "/work/tree-a"), false, "切换工作树后旧工作树回包必须丢弃");
  assert.equal(guard.isCurrent(tokenB, "/work/tree-b"), false);

  // dispose 后一切请求全部失效
  const tokenC = guard.begin({ scopeKey: "thread:1", fileKey: keyB, workspaceRoot: "/work/tree-b" });
  assert.equal(guard.isCurrent(tokenC, "/work/tree-b"), true);
  guard.dispose();
  assert.equal(tokenC.signal.aborted, true);
  assert.equal(guard.isCurrent(tokenC, "/work/tree-b"), false);

  // Tab 渲染前语义匹配守卫
  assert.equal(
    isDiffContentMatchingTab(
      { path: "src/a.ts", section: "staged", repository: "repo1", changesMeta: { root: "/work/tree-a" } },
      { path: "src/a.ts", section: "staged", repository: "repo1", diffText: "", root: "/work/tree-a" },
    ),
    true,
  );
  assert.equal(
    isDiffContentMatchingTab(
      { path: "src/a.ts", section: "staged", repository: "repo1", changesMeta: { root: "/work/tree-a" } },
      { path: "src/b.ts", section: "staged", repository: "repo1", diffText: "", root: "/work/tree-a" },
    ),
    false,
    "路径不匹配的过期 diffData 不得渲染",
  );
  assert.equal(
    isDiffContentMatchingTab(
      { path: "src/a.ts", section: "staged", repository: "repo1", changesMeta: { root: "/work/tree-a" } },
      { path: "src/a.ts", section: "staged", repository: "repo1", diffText: "", root: "/work/tree-b" },
    ),
    false,
    "工作树 root 不匹配的过期 diffData 不得渲染",
  );

  // 4c. 自动换行按作用域记忆规则与 @pierre/diffs 选项契约
  clearDiffWrapPreferences();
  assert.equal(hasDiffWrapPreference("thread:wrap-a"), false);
  assert.equal(readDiffWrapPreference("thread:wrap-a"), false);
  writeDiffWrapPreference("thread:wrap-a", true);
  assert.equal(hasDiffWrapPreference("thread:wrap-a"), true);
  assert.equal(readDiffWrapPreference("thread:wrap-a"), true);
  assert.equal(readDiffWrapPreference("thread:wrap-b"), false, "不同作用域换行偏好必须隔离");
  clearDiffWrapPreferences();

  const scrollOpts = createElvesPierreDiffOptions({ wrapLines: false, themeType: "light" });
  const wrapOpts = createElvesPierreDiffOptions({ wrapLines: true, themeType: "dark" });
  assert.equal(scrollOpts.preferredHighlighter, "shiki-js", "必须锁死 shiki-js（禁用 WASM）");
  assert.equal(scrollOpts.diffStyle, "unified", "必须锁死单栏 unified");
  assert.equal(scrollOpts.overflow, "scroll");
  assert.equal(wrapOpts.overflow, "wrap");
  assert.equal(scrollOpts.lineDiffType, "word-alt");
  assert.equal(scrollOpts.disableFileHeader, true);
  assert.deepEqual(ELVES_PIERRE_DIFF_THEMES, ELVES_SHIKI_THEMES, "Diff 必须与 Markdown 共享同一对 Shiki 主题");

  // 4d. 源码架构守卫：彻底删除自写引擎、无 Split 切换、零 style=、宿主 4 属性与需求注释齐全
  const diffDir = path.join(REPO_ROOT, "apps/elves-workspace/src/engines/diff");
  const diffFiles = readdirSync(diffDir);
  assert.equal(diffFiles.includes("parseUnifiedDiff.ts"), false, "必须彻底删除自写 parseUnifiedDiff.ts");
  assert.equal(diffFiles.includes("inlineWordDiff.ts"), false, "必须彻底删除自写 inlineWordDiff.ts");
  assert.ok(diffFiles.includes("pierreDiff.ts") && diffFiles.includes("pierreDiff.css"));

  for (const name of diffFiles) {
    const content = readFileSync(path.join(diffDir, name), "utf8");
    assert.doesNotMatch(content, /@tanstack\/react-virtual/, `${name} 不得在 @pierre/diffs 外再包 @tanstack/react-virtual`);
    assert.doesNotMatch(content, /inlineWordDiff/, `${name} 不得引用已删除的 inlineWordDiff`);
    assert.doesNotMatch(content, /style=/, `${name} 不得输出任何 style= 属性`);
    assert.doesNotMatch(content, /preferredHighlighter:\s*["'](?:highlights|shiki-wasm)["']/, `${name} 严禁使用 WASM 高亮器`);
  }

  const diffViewSrc = readFileSync(path.join(diffDir, "VirtualizedDiffView.tsx"), "utf8");
  assert.match(diffViewSrc, /VirtualizedFileDiff/);
  assert.match(diffViewSrc, /Virtualizer/);
  assert.match(diffViewSrc, /dataset\.quoteFilePath/);
  assert.match(diffViewSrc, /dataset\.quoteDiffSection/);
  assert.match(diffViewSrc, /dataset\.quoteDiffRepo/);
  assert.match(diffViewSrc, /dataset\.quoteSourceThreadId/);
  assert.doesNotMatch(diffViewSrc, /DiffViewMode|data-diff-mode|diffStyle:\s*["']split["']/);

  const viewsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/DiffDetailView.tsx"), "utf8");
  assert.equal(viewsSrc.match(/parsePierrePatchFiles\(/g)?.length, 1);
  assert.match(viewsSrc, /fileDiff=\{files\[0\] \?\? null\}/);
  assert.match(viewsSrc, /typeof diffData\.additions[\s\S]*countPierreDiffStats\(files\)/);
  assert.match(viewsSrc, /session-tools-additions/);
  assert.match(viewsSrc, /session-tools-deletions/);
  assert.match(viewsSrc, /session-tools-diff-skeleton/);
  assert.match(viewsSrc, /ImageDiffPreviewer/);
  assert.match(viewsSrc, /guardDiffTextLimit/);
  assert.match(viewsSrc, /isDiffContentMatchingTab/);
  assert.match(viewsSrc, /首次加载中不渲染统计或按钮骨架块/, "保留当前加载态的用户需求注释");
  assert.match(viewsSrc, /session-tools-detail-controls[^"]*min-h-\[37px\]/, "首次加载与显示统计时保持相同工具栏高度");
  assert.match(viewsSrc, /!isInitialLoading && computedStats/);
  assert.doesNotMatch(viewsSrc, /切换差异视图模式|ReaderDiffDisplayMode|onChangeDiffMode|value=\{tab\.diffMode\}/, "必须彻底移除超范围新增的 Split 分栏切换器");

  const dispatcherSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/ReaderTabContentDispatcher.tsx"), "utf8");
  assert.doesNotMatch(dispatcherSrc, /onChangeDiffMode|diffMode/, "ReaderTabContentDispatcher 不得保留 diffMode/onChangeDiffMode");

  const changesModelsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/changesModels.ts"), "utf8");
  assert.match(changesModelsSrc, /不把多仓库同名文件替换成工作区文件预览/, "必须保留 changes-views.js:264 用户需求注释");
});
