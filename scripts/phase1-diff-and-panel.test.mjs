import "./harness-test-safety.mjs";
import { loadWorkspaceTsxInNode } from "./fixtures/logic-parity-test-helpers.mjs";
import { stripModuleSyntaxWithAst } from "./harness-ast.mjs";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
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
 * 轻量模拟 DOM 工厂，用于构造 @pierre/diffs 开放 Shadow DOM（[data-gutter] + [data-content] + [data-line-index] + 嵌套 syntax <span> / [data-diff-span]）
 * 并喂给 diffQuoteSelection.ts::extractDiffSelectionQuote（经 Selection.getComposedRanges）。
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

test("测试 2：OPT-011 Shadow DOM 选区引用（单行、多行、跨差异块、中文、超出视口）固定预期文本与属性精确断言", () => {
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

  const pierreDom = createPierreShadowDom(diffView, ctx);

  const assertQuoteMetadata = (label, quote, expected) => {
    assert.ok(quote, `${label}: 引用不应为 null`);
    assert.equal(quote.kind, "diff", `${label}: kind 必须为 diff`);
    assert.equal(quote.path, "subrepo/src/ui/panel.ts", `${label}: path 必须一致`);
    assert.equal(quote.section, "staged", `${label}: section 必须一致`);
    assert.equal(quote.repository, "subrepo", `${label}: repository 必须一致`);
    assert.equal(quote.sourceThreadId, "thread-diff-1", `${label}: sourceThreadId 必须一致`);
    assert.equal(quote.language, "diff", `${label}: language 必须为 diff`);
    assert.equal(quote.side, expected.side, `${label}: side 必须一致`);
    assert.equal(quote.lineStart, expected.lineStart, `${label}: lineStart 必须一致`);
    assert.equal(quote.lineEnd, expected.lineEnd, `${label}: lineEnd 必须一致`);
    assert.equal(quote.lineRangeLabel, expected.lineRangeLabel, `${label}: lineRangeLabel 必须一致`);
    assert.equal(quote.text, expected.text, `${label}: text 必须逐字一致`);
    assert.equal(quote.label, expected.label, `${label}: label 必须逐字一致`);
    const expectedPreview = [...expected.text.replace(/\s+/g, " ").trim()].slice(0, 120).join("");
    assert.ok(quote.preview.length > 0 && quote.preview.length <= 120, `${label}: preview 须非空且不超过 120 字符`);
    assert.equal(quote.preview.includes("\n"), false, `${label}: preview 须归一化为单行摘要`);
    assert.equal(quote.preview, expectedPreview, `${label}: preview 须与选区单行折叠/截断规则一致`);
    const markdown = formatQuoteBlockMarkdown(quote);
    const expectedHeader = `\`subrepo/src/ui/panel.ts:${expected.lineRangeLabel} (Diff · staged)\``;
    assert.equal(markdown.startsWith(`${expectedHeader}\n\`\`\`diff\n`), true, `${label}: Markdown 引用块首行须含规范路径/行号头部与 diff 围栏`);
    assert.equal(markdown.endsWith("\n```"), true, `${label}: Markdown 引用块须以规范围栏闭合`);
    assert.equal(markdown, `${expectedHeader}\n\`\`\`diff\n${expected.text}\n\`\`\``, `${label}: 格式化后的 Markdown 引用块须完整保留头部、围栏与选中正文`);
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
  assert.equal(singleZhQuote?.startColumn, zhStart);
  assert.equal(singleZhQuote?.endColumn, zhEnd);
  assertQuoteMetadata("单行中文局部选区", singleZhQuote, {
    side: "both",
    lineStart: 20,
    lineEnd: 20,
    lineRangeLabel: "L20",
    label: "± panel.ts:L20",
    text: "推栏防重排",
  });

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
  assertQuoteMetadata("三击整行（跨 hunk 落于下一行偏移 0）", tripleAddQuote, {
    side: "new",
    lineStart: 21,
    lineEnd: 21,
    lineRangeLabel: "L21",
    label: "± panel.ts:L21",
    text: '+const newMode = "gpu-composite";',
  });

  // 2c. 纯删除行选区（无新侧行号，严格回退旧侧行号 oldLine=21）
  const delWholeQuote = extractDiffQuoteFromLines(diffView.lines, {
    startRowIndex: delIdx,
    startOffset: 0,
    endRowIndex: delIdx,
    endOffset: diffView.lines[delIdx].codeText.length,
    ...ctx,
  });
  assertQuoteMetadata("纯删除行选区", delWholeQuote, {
    side: "old",
    lineStart: 21,
    lineEnd: 21,
    lineRangeLabel: "L21",
    label: "± panel.ts:L21",
    text: '-const oldMode = "legacy";',
  });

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
  assertQuoteMetadata("多行删+增选区", multiDelAddQuote, {
    side: "both",
    lineStart: 21,
    lineEnd: 21,
    lineRangeLabel: "L21",
    label: "± panel.ts:L21",
    text: '-const oldMode = "legacy";\n+const newMode = "gpu-composite";',
  });

  // 2e. 跨差异块选区（含中文、跨越 @@ -50,1 +50,2 @@）与反向选区归一化（固定预期文本与全部引用属性）
  const expectedCrossHunkText = [
    'newMode = "gpu-composite";',
    "@@ -50,1 +50,2 @@ export function nextSection() {",
    ' const 结语 = "精准边界";',
    "+return 结语",
  ].join("\n");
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
  assert.equal(crossHunkQuote?.startColumn, 6);
  assert.equal(crossHunkQuote?.endColumn, 9);
  assertQuoteMetadata("跨差异块选区", crossHunkQuote, {
    side: "both",
    lineStart: 21,
    lineEnd: 51,
    lineRangeLabel: "L21-L51",
    label: "± panel.ts:L21-L51",
    text: expectedCrossHunkText,
  });

  // 反向选区归一化（终点在前、起点在后）必须输出完全一致文本、行号与属性
  const reversedCrossQuote = extractDiffQuoteFromLines(diffView.lines, {
    startRowIndex: lastIdx,
    startOffset: 9,
    endRowIndex: addIdx,
    endOffset: 6,
    ...ctx,
  });
  assertQuoteMetadata("反向跨差异块选区", reversedCrossQuote, {
    side: "both",
    lineStart: 21,
    lineEnd: 51,
    lineRangeLabel: "L21-L51",
    label: "± panel.ts:L21-L51",
    text: expectedCrossHunkText,
  });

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
  assert.equal(offscreenQuote?.startColumn, 6);
  assert.equal(offscreenQuote?.endColumn, 9);
  assertQuoteMetadata("超出视口虚拟化选区", offscreenQuote, {
    side: "both",
    lineStart: 21,
    lineEnd: 51,
    lineRangeLabel: "L21-L51",
    label: "± panel.ts:L21-L51",
    text: expectedCrossHunkText,
  });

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

// ---------------- LPK-reader-04 逻辑对齐行为回归测试（LP-0271 / LP-0678 / LP-0682 / LP-0764 / LP-0765 / LP-0781） ----------------

const readerStoreMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStore.ts");
const readerStoreHelpersMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStoreHelpers.ts");
const readerControllerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
const sidebarListStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/sidebar/list-state.ts");
const { createReaderStore } = readerStoreMod;
const { createReaderController } = readerControllerMod;
const { sidebarReadRefreshSuppressions } = sidebarListStateMod;
const READER_SRC_DIR = path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader");

function createMiniHookBindings() {
  const stateSlots = [];
  const refSlots = [];
  const memoSlots = [];
  let sIdx = 0;
  let rIdx = 0;
  let mIdx = 0;
  return {
    resetIndices() {
      sIdx = 0;
      rIdx = 0;
      mIdx = 0;
    },
    hooks: {
      __el: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      __Fr: Symbol("Fr"),
      useState: init => {
        const i = sIdx++;
        if (!(i in stateSlots)) stateSlots[i] = typeof init === "function" ? init() : init;
        return [stateSlots[i], v => (stateSlots[i] = typeof v === "function" ? v(stateSlots[i]) : v)];
      },
      useRef: init => {
        const i = rIdx++;
        if (!(i in refSlots)) refSlots[i] = { current: init };
        return refSlots[i];
      },
      useCallback: fn => fn,
      useMemo: (fn, deps) => {
        const i = mIdx++;
        const prev = memoSlots[i];
        if (!prev || !deps || prev.deps.length !== deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
          memoSlots[i] = { deps: deps ? [...deps] : [], value: fn() };
        }
        return memoSlots[i].value;
      },
    },
  };
}

async function mountTsxComponent(fileName, exportName, extraBindings = {}) {
  const { transformWithOxc } = await import("vite");
  const compileTsxBody = async targetFileName => {
    const targetFullPath = path.join(READER_SRC_DIR, targetFileName);
    const res = await transformWithOxc(readFileSync(targetFullPath, "utf8"), targetFullPath, {
      lang: "tsx",
      jsx: { runtime: "classic", pragma: "__el", pragmaFrag: "__Fr" },
    });
    return stripModuleSyntaxWithAst(res.code, targetFullPath).code;
  };
  const body =
    fileName === "ReaderListViews.tsx"
      ? `${await compileTsxBody("ReaderListViewsParts.tsx")}\n${await compileTsxBody(fileName)}`
      : fileName === "RichFilePreviewers.tsx"
        ? `${await compileTsxBody("spreadsheetLayout.ts")}\n${await compileTsxBody(fileName)}`
        : await compileTsxBody(fileName);
  const hookRuntime = createMiniHookBindings();
  const tag = name => Object.assign(props => ({ type: name, props }), { displayName: name });
  const bindings = {
    ...hookRuntime.hooks,
    useEffect: () => {},
    useLayoutEffect: () => {},
    cn: (...parts) => parts.filter(Boolean).join(" "),
    Badge: tag("Badge"),
    Button: tag("Button"),
    FileIcon: tag("FileIcon"),
    Icon: tag("Icon"),
    MobileScreen: tag("MobileScreen"),
    Segmented: tag("Segmented"),
    Spinner: tag("Spinner"),
    StateBlock: tag("StateBlock"),
    StateStage: tag("StateStage"),
    copyClipboardText: () => Promise.resolve(),
    useVirtualizer: ({ count }) => ({
      getTotalSize: () => count * 20,
      getVirtualItems: () => Array.from({ length: Math.min(count, 20) }, (_, index) => ({ index, key: `L${index + 1}`, start: index * 20 })),
      measure: () => {},
      measureElement: () => {},
      scrollToIndex: () => {},
    }),
    formatByteSize: n => `${n} B`,
    buildFileCodeHighlightKey: () => "",
    createFileCodeHighlightDriver: () => ({ subscribe: () => () => {}, sync: () => {} }),
    getHighlightedLineTokens: () => null,
    MarkdownView: tag("MarkdownView"),
    useTextIndex: text => {
      const arr = typeof text === "string" ? text.split("\n") : [];
      return { length: arr.length, widest: 0, pending: false, get: i => arr[i] ?? "" };
    },
    invalidateWorkspaceFilePreview: readerControllerMod.invalidateWorkspaceFilePreview,
    getFileWindowReadState: readerControllerMod.getFileWindowReadState,
    parseFileWindowRequestError: readerControllerMod.parseFileWindowRequestError,
    resolveFileWindowBannerState: readerControllerMod.resolveFileWindowBannerState,
    PREVIEW_CONTROLS_SHELL_STYLE: readerControllerMod.PREVIEW_CONTROLS_SHELL_STYLE,
    createWorkspaceRowContextGesture: readerControllerMod.createWorkspaceRowContextGesture,
    createProjectFileSearchDriver: readerControllerMod.createProjectFileSearchDriver,
    flattenVisibleFileTree: readerControllerMod.flattenVisibleFileTree,
    resolveSideMenuPendingSubagents: readerControllerMod.resolveSideMenuPendingSubagents,
    extractCodeSelectionQuote: () => null,
    FileEntryTrailingMeta: tag("FileEntryTrailingMeta"),
    useRestoredScrollTop: () => ({ ref: { current: null }, handleScroll: () => {} }),
    ArchiveHeaderActions: tag("ArchiveHeaderActions"),
    ArchiveHeaderMeta: tag("ArchiveHeaderMeta"),
    ArchiveTreePreviewer: tag("ArchiveTreePreviewer"),
    ImageFilePreviewer: tag("ImageFilePreviewer"),
    ImageDiffPreviewer: tag("ImageDiffPreviewer"),
    MediaFilePreviewer: tag("MediaFilePreviewer"),
    RichDocumentHeaderActions: tag("RichDocumentHeaderActions"),
    RichDocumentHeaderMeta: tag("RichDocumentHeaderMeta"),
    RichDocumentPreviewer: tag("RichDocumentPreviewer"),
    SharedImageLightbox: tag("SharedImageLightbox"),
    SharedVideoLightbox: tag("SharedVideoLightbox"),
    SpreadsheetPreviewer: tag("SpreadsheetPreviewer"),
    UnavailableFileCard: tag("UnavailableFileCard"),
    computeArchiveHeaderState: () => null,
    computeRichDocumentHeaderState: () => null,
    isVirtualSourceHeightCapped: () => false,
    computeVirtualSourceHeightPx: (count, lineH, pad = 16) => Math.max(0, count * lineH + pad),
    computeVirtualSourceRowTranslateY: rowStart => rowStart,
    mapDomScrollTopToVirtual: top => top,
    ...(
      await loadWorkspaceTsxInNode(
        "apps/elves-workspace/src/workspace/reader/ReaderContentViewsParts.tsx",
        {
          Button: tag("Button"),
          FileIcon: tag("FileIcon"),
          Icon: tag("Icon"),
          StateBlock: tag("StateBlock"),
          StateStage: tag("StateStage"),
          cn: (...a) => a.filter(Boolean).join(" "),
          FileEntryTrailingMeta: tag("FileEntryTrailingMeta"),
          getHighlightedLineTokens: () => null,
          renderSourceLineWithSearchHits: ({ lineText }) => lineText,
          computeVirtualSourceHeightPx: (count, lineH, pad = 16) => Math.max(0, count * lineH + pad),
          computeVirtualSourceRowTranslateY: rowStart => rowStart,
          mapDomScrollTopToVirtual: (...args) => (extraBindings.mapDomScrollTopToVirtual ?? (top => top))(...args),
          useWorkspaceRowGesture: () => ({
            shouldSuppressClick: () => false,
            onContextMenu() {},
            onKeyDown() {},
            onPointerDown() {},
            onPointerMove() {},
            onPointerUp() {},
            onPointerCancel() {},
            syncCallbacks() {},
            dispose() {},
          }),
          useEffect: () => {},
          useState: hookRuntime.hooks.useState,
          ...readerStoreMod,
          ...readerStoreHelpersMod,
          __h: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
          __Frag: Symbol("Fr"),
        },
        [
          "DirectoryPreviewBody",
          "createCappedVisibleVirtualOffsetObserver",
          "createVisibleVirtualizerGuards",
          "measureVisibleCodeRowElement",
          "observeVisibleVirtualOffset",
          "observeVisibleVirtualRect",
          "renderVirtualSourceCodeView",
          "useDeferredOverscan",
        ],
      )
    ).exports,
    useFileLineHeight: () => 20,
    VirtualizedDiffView: tag("VirtualizedDiffView"),
    countPierreDiffStats,
    parsePierrePatchFiles,
    guardDiffTextLimit,
    isDiffContentMatchingTab,
    createPreviewControlsScrollController: () => ({ reset() {}, dispose() {} }),
    FileVideoPreviewer: tag("FileVideoPreviewer"),
    probeWorkspaceMediaHead: async () => null,
    startMediaPlayback: async () => {},
    IMAGE_PREVIEW_LOAD_DELAY_MS: 180,
    MEDIA_LOAD_TIMEOUT_MS: 15000,
    VIDEO_PREVIEW_LOADING_DELAY_MS: 180,
    closeActiveMediaPreviews: () => {},
    releaseVideoElement: () => {},
    useImageContextMenu: () => ({ openForImage() {}, close() {}, contextMenuNode: null }),
    useTabSearchStore: {
      getState: () => ({
        openSearch: () => {},
        closeSearch: () => {},
        setQuery: () => {},
        toggleOption: () => {},
        cycleDiffScope: () => {},
        stepMatch: () => {},
      }),
    },
    useScopedTabSearchEntry: () => ({
      open: false,
      query: "",
      caseSensitive: false,
      wholeWord: false,
      regex: false,
      diffScope: "all",
      revealSeq: 0,
      activeIndex: 0,
    }),
    useReaderTabSearchHotkeys: () => {},
    compileTabSearchRegex: () => ({ regex: null, error: null }),
    findMatchesInPierreDiff: () => null,
    buildPierreUnifiedDiffView,
    TabSearchD1Layer: tag("TabSearchD1Layer"),
    MatchTickRail: tag("MatchTickRail"),
    useFileDetailTabSearch: () => ({
      isSearching: false,
      canSearch: false,
      entry: { open: false, query: "", revealSeq: 0 },
      total: 0,
      error: null,
      placeholder: "",
      scopeAction: null,
      ticks: [],
      clampedActiveIndex: 0,
      spreadsheetSearchResult: null,
      lineSearchResult: null,
      onClose: () => {},
    }),
    memo: fn => fn,
    renderSourceLineWithSearchHits: ({ line }) => line,
    ...readerStoreMod,
    ...readerStoreHelpersMod,
    ...extraBindings,
  };
  const keys = Object.keys(bindings);
  const comp = new Function(...keys, `${body}\nreturn ${exportName};`)(...keys.map(k => bindings[k]));
  const flatten = (node, out = []) => {
    if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") return out;
    if (Array.isArray(node)) {
      for (const item of node) flatten(item, out);
      return out;
    }
    if (typeof node.type === "function" && !node.type.displayName) {
      return flatten(node.type(node.props || {}), out);
    }
    out.push(node);
    const props = node.props || {};
    for (const extra of [props.children, props.actions]) flatten(extra, out);
    return out;
  };
  const textOf = node => {
    if (node == null || typeof node === "boolean") return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(textOf).join("");
    if (typeof node.type === "function" && !node.type.displayName) {
      return textOf(node.type(node.props || {}));
    }
    const props = node.props || {};
    return [props.title, props.description, props.children, props.actions].map(textOf).join("");
  };
  return {
    component: comp,
    render(props) {
      hookRuntime.resetIndices();
      const tree = comp(props);
      return { tree, nodes: flatten(tree), text: textOf(tree) };
    },
    textOf,
  };
}

// 搬运旧用例：scripts/harness-ui-state/13-context-menu-live-store.case.mjs::会话工具：后台轮询不锁刷新按钮，变更列表原位复用（LP-0271 补全 DiffDetailView）
test("LP-0271: DiffDetailView 手动点击刷新期间禁用按钮并标 aria-busy 防重入，后台静默更新不禁用", async () => {
  const host = await mountTsxComponent("DiffDetailView.tsx", "DiffDetailView");
  let resolveRefresh;
  let refreshCalls = 0;
  const makeTab = diffText => ({
    id: "diff-tab-1",
    kind: "diff",
    scopeKey: "thread:lp-0271",
    dedupeKey: "diff::thread:lp-0271::::unstaged::src/app.ts",
    title: "app.ts",
    path: "src/app.ts",
    section: "unstaged",
    scrollTop: 0,
    viewMode: "source",
    wrapLines: false,
    filterQuery: "",
    expandedDirs: [],
    loadState: "ready",
    errorMessage: null,
    diffData: { path: "src/app.ts", section: "unstaged", diffText, kind: "text" },
    createdAt: 1,
    lastActiveAt: 1,
  });
  const onRefresh = () => {
    refreshCalls += 1;
    return new Promise(resolve => {
      resolveRefresh = resolve;
    });
  };
  const findRefreshBtn = rendered => rendered.nodes.find(n => n.props?.["aria-label"] === "刷新变更差异");

  // 1) 初始态与后台静默更新均不禁用刷新按钮
  let view = host.render({ tab: makeTab("+v1"), onToggleWrapLines() {}, onRefresh });
  let btn = findRefreshBtn(view);
  assert.ok(btn, "存在变更差异刷新按钮");
  assert.equal(Boolean(btn.props.disabled), false, "初始态刷新按钮不得禁用");
  assert.equal(btn.props["aria-busy"], undefined, "初始态不得标记 aria-busy");

  view = host.render({ tab: makeTab("+v2-bg-poll"), onToggleWrapLines() {}, onRefresh });
  btn = findRefreshBtn(view);
  assert.equal(Boolean(btn.props.disabled), false, "后台静默更新后刷新按钮不得禁用");
  assert.equal(btn.props["aria-busy"], undefined, "后台静默更新不得标记 aria-busy");

  // 2) 手动点击刷新期间禁用按钮并标 aria-busy，重复点击被拦截防重入
  btn.props.onClick();
  assert.equal(refreshCalls, 1, "首次点击应发起手动刷新");
  view = host.render({ tab: makeTab("+v2-bg-poll"), onToggleWrapLines() {}, onRefresh });
  btn = findRefreshBtn(view);
  assert.equal(btn.props.disabled, true, "手动刷新期间刷新按钮必须禁用");
  assert.equal(btn.props["aria-busy"], "true", "手动刷新期间刷新按钮必须标记 aria-busy=true");
  btn.props.onClick();
  assert.equal(refreshCalls, 1, "手动刷新进行中再次点击必须防重入");

  // 3) 刷新完成后恢复可用
  resolveRefresh();
  await Promise.resolve();
  await Promise.resolve();
  view = host.render({ tab: makeTab("+v3"), onToggleWrapLines() {}, onRefresh });
  btn = findRefreshBtn(view);
  assert.equal(Boolean(btn.props.disabled), false, "手动刷新结束后刷新按钮必须恢复启用");
  assert.equal(btn.props["aria-busy"], undefined, "手动刷新结束后必须清除 aria-busy");
});

// 搬运旧用例：scripts/harness-ui-state/03-files-subagents-filters.case.mjs:3688 + assets/harness/features/session/open-in.js:683-795
test("LP-0678: open-in fetchTargets 校验会话/授权归属、AbortSignal 隔离复用在途请求、失败清缓存及文本编辑器共享缓存", async () => {
  const store = createReaderStore({ storage: null });
  let authScope = "dev-1";
  let failNext = false;
  let holdPending = false;
  const pendingResolvers = [];
  let requestCount = 0;
  const ctrl = createReaderController({
    readerStore: store,
    getAuthScope: () => authScope,
    transport: {
      request: async (endpoint, opts) => {
        assert.equal(endpoint, "/api/workspace/open-in-targets");
        requestCount += 1;
        if (failNext) throw new Error("文件不存在或已被删除");
        if (holdPending) {
          return await new Promise((resolve, reject) => {
            pendingResolvers.push({ resolve, reject, body: opts.body, signal: opts.signal });
          });
        }
        const reqPath = opts.body?.path;
        return {
          ok: true,
          root: "E:/repo",
          ...(reqPath ? { path: reqPath } : {}),
          targets: [
            ...(reqPath ? [{ target: "defaultApp", label: "默认应用", available: true }] : []),
            { target: "vscode", label: "VS Code", available: true },
            { target: "powershell", label: "PowerShell", available: true },
          ],
        };
      },
      action: async () => ({}),
    },
  });

  const target = { threadId: "t-open-in" };

  // 1) 请求前 owns 返回 false 立即拒绝且不发请求
  await assert.rejects(() => ctrl.loadOpenInTargets(target, "a.ts", { owns: () => false }), /会话已变化，请重新打开菜单。/, "请求前上下文归属失效须立即拒绝");
  assert.equal(requestCount, 0, "请求前归属失效不得发起网络请求");

  // 2) 首次拉取文本文件 a.ts：写入精确缓存与不含 defaultApp 的文本通用编辑器共享缓存
  assert.equal(ctrl.peekOpenInTargets(target, "a.ts"), null, "首次未拉取前 peek 返回 null");
  const resA = await ctrl.loadOpenInTargets(target, "a.ts");
  assert.deepEqual(
    resA.targets.map(t => t.target),
    ["defaultApp", "vscode", "powershell"],
  );
  assert.deepEqual(
    ctrl.peekOpenInTargets(target, "a.ts")?.targets.map(t => t.target),
    ["defaultApp", "vscode", "powershell"],
    "同文件 peek 命中精确缓存",
  );
  assert.deepEqual(
    ctrl.peekOpenInTargets(target, "b.ts")?.targets.map(t => t.target),
    ["vscode", "powershell"],
    "同会话另一文本文件 peek 须零闪现命中共享通用编辑器缓存（排除 defaultApp）",
  );

  // 3) 授权范围变化后，原缓存与文本共享缓存全部失效
  authScope = "dev-2";
  assert.equal(ctrl.peekOpenInTargets(target, "a.ts"), null, "授权变化后精确缓存必须失效");
  assert.equal(ctrl.peekOpenInTargets(target, "b.ts"), null, "授权变化后文本通用编辑器缓存必须失效");

  // 4) 请求在途期间会话上下文失效：响应返回后须拒绝且不写入缓存
  holdPending = true;
  let owned = true;
  const stalePromise = ctrl.loadOpenInTargets(target, "c.ts", { owns: () => owned });
  assert.equal(pendingResolvers.length, 1);
  owned = false;
  pendingResolvers.shift().resolve({
    ok: true,
    root: "E:/repo",
    path: "c.ts",
    targets: [{ target: "vscode", label: "VS Code", available: true }],
  });
  await assert.rejects(stalePromise, /会话已变化，请重新打开菜单。/, "响应返回后会话变化须拒绝");
  assert.equal(ctrl.peekOpenInTargets(target, "c.ts"), null, "会话变化被拒绝的结果不得写入缓存");

  // 5) 调用方 AbortSignal 隔离复用在途请求：调用方 B 中止仅拒绝 B，调用方 A 正常拿到结果
  const acA = new AbortController();
  const acB = new AbortController();
  const countBefore = requestCount;
  const pA = ctrl.loadOpenInTargets(target, "shared.ts", { signal: acA.signal });
  const pB = ctrl.loadOpenInTargets(target, "shared.ts", { signal: acB.signal });
  assert.equal(requestCount, countBefore + 1, "同上下文非强制请求须复用同一在途请求");
  acB.abort();
  await assert.rejects(pB, err => err?.name === "AbortError", "调用方 B 中止后仅拒绝 B");
  pendingResolvers.shift().resolve({
    ok: true,
    root: "E:/repo",
    path: "shared.ts",
    targets: [{ target: "vscode", label: "VS Code", available: true }],
  });
  const resShared = await pA;
  assert.deepEqual(
    resShared.targets.map(t => t.target),
    ["vscode"],
    "调用方 A 不受调用方 B AbortSignal 中止影响",
  );

  // 6) 非 AbortError 失败后必须清除旧缓存
  holdPending = false;
  assert.ok(ctrl.peekOpenInTargets(target, "shared.ts"));
  failNext = true;
  await assert.rejects(() => ctrl.loadOpenInTargets(target, "shared.ts", { force: true }), /文件不存在或已被删除/);
  assert.equal(ctrl.peekOpenInTargets(target, "shared.ts"), null, "拉取失败后必须清除对应旧缓存");
  ctrl.dispose();
});

// 覆盖旧实现：assets/harness/features/session/related.js:646-672（LP-0682 分支 3）
test("LP-0682: refreshRelatedSnapshot 双能力关闭短路、主会话/授权/返回结构/完整性字段校验及未读抑制过滤", async () => {
  const store = createReaderStore({ storage: null });
  let caps = { subagents: false, sideThreads: false };
  let authScope = "scope-1";
  let nextResponse = null;
  let holdNext = false;
  let pendingResolve = null;
  let reqCount = 0;
  const notices = [];
  const ctrl = createReaderController({
    readerStore: store,
    getCapabilities: () => caps,
    getAuthScope: () => authScope,
    onNotice: (msg, isErr) => notices.push({ msg, isErr }),
    transport: {
      request: async (endpoint, opts) => {
        assert.equal(endpoint, "/api/read/relatedThreads");
        reqCount += 1;
        if (holdNext) {
          return await new Promise(resolve => {
            pendingResolve = resolve;
          });
        }
        return typeof nextResponse === "function" ? nextResponse(opts.body) : nextResponse;
      },
      action: async () => ({}),
    },
  });

  // 1) 双能力关闭时短路返回空结构，不发请求
  const shortCircuited = await ctrl.refreshRelatedSnapshot("main-1");
  assert.equal(reqCount, 0, "subagents 与 sideThreads 均关闭时必须短路不发请求");
  assert.equal(shortCircuited?.threadId, "main-1");
  assert.deepEqual(shortCircuited?.subagents, []);
  assert.deepEqual(shortCircuited?.sideThreads, []);
  assert.equal(shortCircuited?.canCreateSideThread, false);

  // 2) 开启能力后校验无效主会话 ID
  caps = { subagents: true, sideThreads: true };
  const invalidEmpty = await ctrl.refreshRelatedSnapshot("   ", { quiet: false });
  assert.equal(invalidEmpty, null);
  assert.equal(notices.at(-1)?.msg, "请先选择主会话");
  assert.equal(reqCount, 0);

  // 3) 响应 threadId 不匹配或数组类型非法 -> 拒绝并拒写缓存，仅返回 loadErrorMessage，不弹全局错误 Toast
  const noticesBeforeValidation = notices.length;
  nextResponse = { threadId: "wrong-parent", subagents: [], sideThreads: [] };
  const wrongParentSnap = await ctrl.refreshRelatedSnapshot("main-1", { quiet: false, force: true });
  assert.equal(wrongParentSnap?.loadErrorMessage, "相关会话读取失败，请重新打开菜单");
  assert.equal(ctrl.getCachedRelatedSnapshot("main-1"), null);

  nextResponse = { threadId: "main-1", subagents: null, sideThreads: [] };
  const badSubagentsSnap = await ctrl.refreshRelatedSnapshot("main-1", { quiet: false, force: true });
  assert.equal(badSubagentsSnap?.loadErrorMessage, "相关会话读取失败，请重新打开菜单");
  assert.equal(ctrl.getCachedRelatedSnapshot("main-1"), null);

  // 4) 完整性字段类型非法 -> 拒绝并拒写缓存，不弹全局错误 Toast
  nextResponse = { threadId: "main-1", subagents: [], sideThreads: [], sideThreadsComplete: "yes" };
  const badCompleteSnap = await ctrl.refreshRelatedSnapshot("main-1", { quiet: false, force: true });
  assert.equal(badCompleteSnap?.loadErrorMessage, "相关会话读取失败，请重新打开菜单");
  assert.equal(ctrl.getCachedRelatedSnapshot("main-1"), null);

  nextResponse = { threadId: "main-1", subagents: [], sideThreads: [], sideThreadsError: 123 };
  const badErrorSnap = await ctrl.refreshRelatedSnapshot("main-1", { quiet: false, force: true });
  assert.equal(badErrorSnap?.loadErrorMessage, "相关会话读取失败，请重新打开菜单");
  assert.equal(ctrl.getCachedRelatedSnapshot("main-1"), null);

  // 5) 请求前后授权 scope 变化 -> 拒绝并拒写缓存，不弹全局错误 Toast
  holdNext = true;
  const authRace = ctrl.refreshRelatedSnapshot("main-1", { quiet: false, force: true });
  authScope = "scope-2";
  pendingResolve({ threadId: "main-1", subagents: [], sideThreads: [] });
  const authRaceSnap = await authRace;
  assert.equal(authRaceSnap?.loadErrorMessage, "相关会话读取失败，请重新打开菜单");
  assert.equal(ctrl.getCachedRelatedSnapshot("main-1"), null);
  assert.equal(notices.length, noticesBeforeValidation, "会话菜单读取校验/授权失败不再弹全局错误 Toast");
  holdNext = false;

  // 6) sidebarReadRefreshSuppressions 抑制过滤未读态
  sidebarReadRefreshSuppressions.add("side-muted");
  try {
    nextResponse = {
      threadId: "main-1",
      subagents: [],
      sideThreads: [
        { id: "side-muted", title: "已读抑制", hasUnreadTurn: true },
        { id: "side-active", title: "正常未读", hasUnreadTurn: true },
      ],
      sideThreadsComplete: true,
    };
    const snap = await ctrl.refreshRelatedSnapshot("main-1", { quiet: false, force: true });
    assert.equal(snap?.sideThreads.find(s => s.threadId === "side-muted")?.hasUnreadTurn, false, "被抑制的侧边会话 hasUnreadTurn 须归零");
    assert.equal(snap?.sideThreads.find(s => s.threadId === "side-muted")?.unread, false, "被抑制的侧边会话 unread 须归零");
    assert.equal(snap?.sideThreads.find(s => s.threadId === "side-active")?.hasUnreadTurn, true, "未抑制项保持未读");
  } finally {
    sidebarReadRefreshSuppressions.delete("side-muted");
    ctrl.dispose();
  }
});

// 搬运旧用例：scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:5395-5467 + session-files.js:1874-1894
test("LP-0764: Markdown 行号临时源码不污染默认预览与滚动位置、异步规范路径复核、旧服务大文件降级提示及已有内容刷新失败保留并重试", async () => {
  const store = createReaderStore({ storage: null });
  const scope = "thread:lp-0764";
  store.getState().setActiveSessionScope(scope);
  let caps = { workspaceFilePreview: true };
  let failFile = null;
  const responses = new Map([
    ["docs/guide.markdown", { kind: "text", path: "docs/guide.markdown", text: "# Heading\n\nline 3\nline 4\n", size: 36, revision: "rev-1" }],
    ["docs/fresh.mkd", { kind: "text", path: "docs/fresh.mkd", text: "# Fresh\n\nsecond\n", size: 20, revision: "rev-2" }],
    ["docs/readme-link", { kind: "text", path: "docs/resolved-target.markdown", text: "# Resolved\n", size: 16, revision: "rev-3" }],
    ["logs/legacy-big.log", { kind: "text", path: "logs/legacy-big.log", text: "partial...", size: 5 * 1024 * 1024, truncated: true, revision: "rev-4" }],
  ]);
  const ctrl = createReaderController({
    readerStore: store,
    getCapabilities: () => caps,
    transport: {
      request: async (_endpoint, opts) => {
        if (failFile) throw failFile;
        return responses.get(opts.body?.path);
      },
      action: async () => ({}),
    },
  });
  const identity = { scopeKey: scope, threadId: "lp-0764" };
  const getTab = id => store.getState().sessions[scope].tabs.find(t => t.id === id);

  // 1) 首次无行号打开 Markdown -> 默认 preview，记录滚动位置 260
  const guideId = await ctrl.openFileTab(identity, "docs/guide.markdown");
  assert.equal(getTab(guideId).viewMode, "preview", "首次无行号打开应进入 Markdown 预览");
  store.getState().setTabScrollTop(guideId, 260, scope);

  // 2) 带正整数行号再次打开 -> 临时进入源码态并定位行号，源码滚动到 980
  await ctrl.openFileTab(identity, "docs/guide.markdown", { line: 3 });
  assert.equal(getTab(guideId).viewMode, "source", "带正整数行号打开应临时进入源码态");
  assert.equal(getTab(guideId).line, 3);
  store.getState().setTabScrollTop(guideId, 980, scope);

  // 3) 再次无行号打开 -> 回到 preview 且恢复原预览滚动位置 260
  await ctrl.openFileTab(identity, "docs/guide.markdown");
  assert.equal(getTab(guideId).viewMode, "preview", "带行号跳转后再次无行号打开不得滞留源码态");
  assert.equal(getTab(guideId).scrollTop, 260, "应恢复行号跳转前的预览滚动位置，不被源码滚动污染");

  // 4) 首开即带行号，随后无行号打开 -> 回到默认 preview 且位于顶部 0
  const freshId = await ctrl.openFileTab(identity, "docs/fresh.mkd", { line: 1 });
  assert.equal(getTab(freshId).viewMode, "source");
  store.getState().setTabScrollTop(freshId, 640, scope);
  await ctrl.openFileTab(identity, "docs/fresh.mkd");
  assert.equal(getTab(freshId).viewMode, "preview", "首开即带行号的 Markdown 再次无行号打开应回到默认预览");
  assert.equal(getTab(freshId).scrollTop, 0, "无历史预览位置时应回到顶部");

  // 5) 非法行号按无行号处理，不强切源码
  for (const invalidLine of [-1, 0, "0", Number.NaN]) {
    await ctrl.openFileTab(identity, "docs/fresh.mkd", { line: invalidLine });
    assert.equal(getTab(freshId).viewMode, "preview", `非法行号 ${String(invalidLine)} 不得强制切入源码`);
  }

  // 6) 用户手动切换偏好在重开同文件时保留
  store.getState().updateTab(guideId, { viewMode: "source" }, scope);
  await ctrl.openFileTab(identity, "docs/guide.markdown");
  assert.equal(getTab(guideId).viewMode, "source", "用户手动切到源码的偏好重开后应保留");
  store.getState().updateTab(guideId, { viewMode: "preview" }, scope);
  await ctrl.openFileTab(identity, "docs/guide.markdown");
  assert.equal(getTab(guideId).viewMode, "preview", "用户手动切回预览的偏好重开后应保留");

  // 7) 异步回包按后端规范路径 value.path 复核默认预览态
  const linkId = await ctrl.openFileTab(identity, "docs/readme-link");
  assert.equal(getTab(linkId).viewMode, "preview", "后端返回规范 Markdown 路径时应自动进入默认预览");

  // 8) 旧版 Harness 不支持 workspaceFilePreview 且超 4 MiB 截断 -> 降级提示
  caps = { workspaceFilePreview: false };
  const bigId = await ctrl.openFileTab(identity, "logs/legacy-big.log");
  assert.equal(getTab(bigId).fileData?.message, "仅显示部分内容；更新 Harness 后可使用分块预览。");

  // 9) 已有文件内容时刷新失败（500）-> 保留旧内容并在 FileDetailView 渲染错误条+重试按钮；遇 409/422 清空内容
  const fileHost = await mountTsxComponent("ReaderContentViews.tsx", "FileDetailView");
  failFile = Object.assign(new Error("临时读取异常"), { status: 500 });
  await ctrl.loadFile(identity, guideId, "docs/guide.markdown");
  assert.equal(getTab(guideId).loadState, "ready", "非失效错误须保留 ready 与旧文件内容");
  assert.ok(getTab(guideId).fileData, "非失效错误不得清空已有 fileData");
  assert.equal(getTab(guideId).errorMessage, "正在显示上次内容：临时读取异常");
  let retryHits = 0;
  const errBannerView = fileHost.render({
    tab: getTab(guideId),
    onChangeViewMode() {},
    onToggleWrapLines() {},
    onRefresh: () => {
      retryHits += 1;
    },
    onScrollTopChange() {},
  });
  assert.equal(errBannerView.text.includes("正在显示上次内容：临时读取异常"), true, "已有内容刷新失败须在顶部展示缓存告警");
  const retryBtn = errBannerView.nodes.find(n => n.type?.displayName === "Button" && fileHost.textOf(n) === "重试");
  assert.ok(retryBtn, "已有内容刷新失败状态条须附带「重试」按钮");
  retryBtn.props.onClick();
  assert.equal(retryHits, 1);

  const bigView = fileHost.render({
    tab: getTab(bigId),
    onChangeViewMode() {},
    onToggleWrapLines() {},
    onScrollTopChange() {},
  });
  assert.equal(bigView.text.includes("仅显示部分内容；更新 Harness 后可使用分块预览。"), true, "旧服务大文件截断须展示降级提示");

  failFile = Object.assign(new Error("资源冲突"), { status: 409 });
  await ctrl.loadFile(identity, guideId, "docs/guide.markdown");
  assert.equal(getTab(guideId).loadState, "error");
  assert.equal(getTab(guideId).fileData, null, "409 失败须清空旧文件内容");
  ctrl.dispose();
});

// 覆盖旧实现：assets/harness/session-files.js:1896-2174
test("LP-0765: Markdown 越界相对链接拦截提示、目录直接预览上级目录与 2000 项截断提示、控件属性及无效图片数据提示", async () => {
  const fileHost = await mountTsxComponent("ReaderContentViews.tsx", "FileDetailView");
  const openedLinks = [];
  const baseTab = {
    id: "file-lp-0765",
    kind: "file",
    scopeKey: "thread:lp-0765",
    dedupeKey: "file::thread:lp-0765::docs/a.md",
    title: "a.md",
    path: "docs/a.md",
    scrollTop: 0,
    viewMode: "preview",
    wrapLines: false,
    filterQuery: "",
    expandedDirs: [],
    loadState: "ready",
    errorMessage: null,
    fileData: { path: "docs/a.md", root: "D:/repo", text: "[bad](../../outside.md)", size: 30 },
    createdAt: 1,
    lastActiveAt: 1,
  };

  // 1) Markdown 越界相对链接拦截并提示「该路径超出了当前项目。」
  let mdView = fileHost.render({
    tab: baseTab,
    onChangeViewMode() {},
    onToggleWrapLines() {},
    onOpenFileLink: (p, l) => openedLinks.push({ p, l }),
    onScrollTopChange() {},
  });
  const mdNode = mdView.nodes.find(n => n.type?.displayName === "MarkdownView");
  assert.ok(mdNode);
  mdNode.props.onOpenFileLink("../../outside.md", null);
  assert.equal(openedLinks.length, 0, "越界相对链接不得透传给 onOpenFileLink");
  mdView = fileHost.render({
    tab: baseTab,
    onChangeViewMode() {},
    onToggleWrapLines() {},
    onOpenFileLink: (p, l) => openedLinks.push({ p, l }),
    onScrollTopChange() {},
  });
  assert.equal(mdView.text.includes("该路径超出了当前项目。"), true, "越界相对链接须在状态栏提示「该路径超出了当前项目。」");

  mdNode.props.onOpenFileLink("./sibling.md", 5);
  assert.deepEqual(openedLinks, [{ p: "D:/repo/docs/sibling.md", l: 5 }], "合法相对链接须沿文件真实根目录解析");

  // 2) 直接预览目录：role="group" aria-label="目录列表：..."、上级目录导航、2000 项截断提示
  const dirOpened = [];
  const dirView = fileHost.render({
    tab: {
      ...baseTab,
      id: "dir-lp-0765",
      path: "src/components",
      fileData: {
        path: "src/components",
        root: "D:/repo",
        text: "",
        previewKind: "directory",
        truncated: true,
        directoryEntries: [{ path: "src/components/Button.tsx", name: "Button.tsx", isDirectory: false, size: 120 }],
      },
    },
    onChangeViewMode() {},
    onToggleWrapLines() {},
    onOpenFileLink: p => dirOpened.push(p),
    onScrollTopChange() {},
  });
  const dirGroup = dirView.nodes.find(n => n.props?.role === "group" && n.props?.["aria-label"] === "目录列表：src/components");
  assert.ok(dirGroup, '目录直接预览须声明 role="group" 与 aria-label="目录列表：src/components"');
  const parentBtn = dirView.nodes.find(n => n.type === "button" && fileHost.textOf(n).includes("上级目录"));
  assert.ok(parentBtn, "存在父目录时必须展示「上级目录」导航行");
  parentBtn.props.onClick();
  assert.deepEqual(dirOpened, ["D:/repo/src"], "点击「上级目录」须按真实根目录导航到父目录");
  assert.equal(dirView.text.includes("目录条目较多，仅展示前 2000 项。"), true, "truncated 目录必须展示 2000 项截断提示");

  // 3) 表格布局按钮 title、源码/预览 Segmented 选项 title、源码滚动区 aria-label="文件源码，可横向滚动"
  const sheetView = fileHost.render({
    tab: {
      ...baseTab,
      id: "sheet-lp-0765",
      path: "data.xlsx",
      spreadsheetLayout: "compact",
      fileData: { path: "data.xlsx", text: "", previewKind: "spreadsheet", spreadsheet: { sheets: [] } },
    },
    onChangeViewMode() {},
    onToggleWrapLines() {},
    onToggleSpreadsheetLayout() {},
    onScrollTopChange() {},
  });
  const layoutBtn = sheetView.nodes.find(n => n.type?.displayName === "Button" && fileHost.textOf(n.props?.children) === "原始布局");
  assert.equal(layoutBtn?.props?.title, "切换到原始布局", "表格布局按钮须设 title「切换到原始布局」");

  const srcView = fileHost.render({
    tab: { ...baseTab, id: "src-lp-0765", viewMode: "source" },
    onChangeViewMode() {},
    onToggleWrapLines() {},
    onScrollTopChange() {},
  });
  const seg = srcView.nodes.find(n => n.type?.displayName === "Segmented");
  assert.deepEqual(
    seg?.props?.options?.map(o => o.title),
    ["切换到预览", "切换到源码"],
    "预览/源码切换选项须附带 title 提示",
  );
  const codeArea = srcView.nodes.find(n => n.props?.["aria-label"] === "文件源码，可横向滚动");
  assert.ok(codeArea, '源码滚动区须声明 aria-label="文件源码，可横向滚动"');
  assert.equal(codeArea.props.tabIndex, 0, "源码滚动区须可键盘聚焦 tabIndex=0");

  // 4) 无效图片数据降级提示文案
  const imgHost = await mountTsxComponent("MediaAndImagePreviewers.tsx", "ImageFilePreviewer");
  const badImgView = imgHost.render({
    filePath: "broken.png",
    fileData: { path: "broken.png", text: "", previewKind: "image", dataUrl: "javascript:alert(1)" },
  });
  assert.equal(badImgView.text.includes("图片预览数据无效，请刷新后重试。"), true, "无效图片数据须提示「图片预览数据无效，请刷新后重试。」");
});

// 覆盖旧实现：assets/harness/session-tools/changes-views.js:475-511,630-705
test("LP-0781: 变更图片双栏文案、loadDiff 409 自动刷列表/403-422 失效/root 变化/notModified 失配重读及重试按钮无障碍名", async () => {
  // 1) ImageDiffPreviewer 双栏缺失侧与不可预览降级文案
  const imgDiffHost = await mountTsxComponent("MediaAndImagePreviewers.tsx", "ImageDiffPreviewer");
  const imgDiffView = imgDiffHost.render({
    filePath: "icon.png",
    diffData: {
      path: "icon.png",
      section: "unstaged",
      diffText: "",
      kind: "image",
      before: { exists: false },
      after: { exists: true, size: 9999999, dataUrl: null },
    },
  });
  assert.equal(imgDiffView.text.includes("此侧不存在文件"), true, "不存在侧须展示「此侧不存在文件」");
  assert.equal(imgDiffView.text.includes("图片预览不可用，可能超出读取大小限制。"), true, "不可预览侧须展示「图片预览不可用，可能超出读取大小限制。」");

  // 2) DiffDetailView 错误态重试按钮带 aria-label="重新读取该文件差异"
  const diffHost = await mountTsxComponent("DiffDetailView.tsx", "DiffDetailView");
  const errDiffView = diffHost.render({
    tab: {
      id: "diff-err",
      kind: "diff",
      scopeKey: "thread:lp-0781",
      dedupeKey: "diff::thread:lp-0781::::unstaged::a.ts",
      title: "a.ts",
      path: "a.ts",
      section: "unstaged",
      scrollTop: 0,
      viewMode: "source",
      wrapLines: false,
      filterQuery: "",
      expandedDirs: [],
      loadState: "error",
      errorMessage: "读取差异失败：网络中断",
      diffData: null,
      createdAt: 1,
      lastActiveAt: 1,
    },
    onToggleWrapLines() {},
    onRefresh() {},
  });
  const diffRetryBtn = errDiffView.nodes.find(n => n.type?.displayName === "Button" && diffHost.textOf(n) === "重试");
  assert.equal(diffRetryBtn?.props?.["aria-label"], "重新读取该文件差异", '差异错误重试按钮须带 aria-label="重新读取该文件差异"');

  // 3) readerController.loadDiff 协议分支：notModified 失配重读、root 变化自动刷列表、409 350ms 自动刷列表、403/404/422 立即失效
  const store = createReaderStore({ storage: null });
  const scope = "thread:lp-0781";
  store.getState().setActiveSessionScope(scope);
  let changeCalls = 0;
  let changesListCalls = 0;
  let diffMode = "ok-v1";
  let readingDiff = false;
  const ctrl = createReaderController({
    readerStore: store,
    changesConflictRefreshDelayMs: 25,
    isReadingSelection: kind => kind === "diff" && readingDiff,
    transport: {
      request: async (endpoint, opts) => {
        if (endpoint === "/api/workspace/changes") {
          changesListCalls += 1;
          return {
            ok: true,
            root: "D:/repo-1",
            revision: "1".repeat(64),
            truncated: false,
            files: [{ path: "a.ts", section: "unstaged", status: "M" }],
          };
        }
        if (endpoint === "/api/workspace/change") {
          changeCalls += 1;
          if (diffMode === "ok-v1") {
            return { ok: true, root: "D:/repo-1", revision: "a".repeat(64), path: "a.ts", section: "unstaged", kind: "text", truncated: false, diff: "+v1" };
          }
          if (diffMode === "not-modified-mismatch") {
            if (opts.body?.ifRevision) {
              return { ok: true, notModified: true, root: "D:/repo-1", revision: "b".repeat(64) };
            }
            return {
              ok: true,
              root: "D:/repo-1",
              revision: "b".repeat(64),
              path: "a.ts",
              section: "unstaged",
              kind: "text",
              truncated: false,
              diff: "+v2-refetched",
            };
          }
          if (diffMode === "root-changed") {
            return {
              ok: true,
              root: "D:/repo-2",
              revision: "c".repeat(64),
              path: "a.ts",
              section: "unstaged",
              kind: "text",
              truncated: false,
              diff: "+other-root",
            };
          }
          if (diffMode === "conflict-409") {
            throw Object.assign(new Error("该文件的变更状态已更新，请刷新变更列表"), { status: 409, code: 409 });
          }
          if (diffMode === "forbidden-403") {
            throw Object.assign(new Error("权限不足"), { status: 403, code: 403 });
          }
        }
        throw new Error(`unexpected ${endpoint}`);
      },
      action: async () => ({}),
    },
  });
  const target = { scopeKey: scope, threadId: "lp-0781" };
  const listTabId = await ctrl.openChangesTab(target);
  const diffTabId = await ctrl.openDiffTab(target, { path: "a.ts", section: "unstaged" });
  const getTab = id => store.getState().sessions[scope].tabs.find(t => t.id === id);
  assert.ok(listTabId && diffTabId);
  assert.equal(getTab(diffTabId).diffData?.diffText, "+v1");

  // 3a) notModified revision 失配时去掉 ifRevision 自动重读
  const callsBeforeMismatch = changeCalls;
  diffMode = "not-modified-mismatch";
  await ctrl.loadDiff(target, diffTabId, { path: "a.ts", section: "unstaged" });
  assert.equal(changeCalls, callsBeforeMismatch + 2, "notModified revision 失配时必须去掉 ifRevision 重读一次");
  assert.equal(getTab(diffTabId).diffData?.diffText, "+v2-refetched");

  // 3b) 409「该文件的变更状态已更新，请刷新变更列表」：非选区清空详情并在延迟后自动刷新变更列表
  const listCallsBefore409 = changesListCalls;
  diffMode = "conflict-409";
  await ctrl.loadDiff(target, diffTabId, { path: "a.ts", section: "unstaged" });
  assert.equal(getTab(diffTabId).diffData, null, "409 非选区状态应清空当前差异详情");
  assert.equal(getTab(diffTabId).errorMessage, "该文件的变更状态已更新，请刷新变更列表");
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.ok(changesListCalls > listCallsBefore409, "409 后须自动定时刷新变更列表");

  // 3c) root 变化时清空缓存提示并自动刷新变更列表
  diffMode = "ok-v1";
  await ctrl.loadDiff(target, diffTabId, { path: "a.ts", section: "unstaged" });
  const listCallsBeforeRoot = changesListCalls;
  diffMode = "root-changed";
  await ctrl.loadDiff(target, diffTabId, { path: "a.ts", section: "unstaged" });
  assert.equal(getTab(diffTabId).diffData, null);
  assert.equal(getTab(diffTabId).errorMessage, "工作目录已变化，请返回列表后重新打开文件。");
  assert.ok(changesListCalls > listCallsBeforeRoot, "详情 root 与列表不一致时须自动触发刷新变更列表");

  // 3d) 403/404/422 立即失效并展示「读取差异失败：...」
  diffMode = "ok-v1";
  await ctrl.loadDiff(target, diffTabId, { path: "a.ts", section: "unstaged" });
  diffMode = "forbidden-403";
  await ctrl.loadDiff(target, diffTabId, { path: "a.ts", section: "unstaged" });
  assert.equal(getTab(diffTabId).diffData, null, "403 须清空已有缓存差异");
  assert.equal(getTab(diffTabId).loadState, "error");
  assert.equal(getTab(diffTabId).errorMessage, "读取差异失败：权限不足");
  ctrl.dispose();
});

// ---------------- LPK-reader-05 逻辑对齐行为回归测试（LP-0768 / LP-0761 / LP-0766 / LP-0779） ----------------

const changesModelsMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/changesModels.ts");
const sideMenuHooksMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/sideSessionMenuHooks.ts");

// 搬运旧用例：scripts/harness-ui-state/03-files-subagents-filters.case.mjs:1546-1567 + assets/harness/session-menu.js:11-41,1224-1250
test("LP-0768: /api/read/relatedThreads 协议严格校验与菜单刷新失败有/无缓存降级提示", async () => {
  assert.equal(typeof readerControllerMod.validateSessionMenuResponse, "function", "readerController 必须导出 validateSessionMenuResponse");
  const { validateSessionMenuResponse } = readerControllerMod;

  // 1) validateSessionMenuResponse 严格按 session-menu.js:11-41 校验全部非法格式
  const validPayload = {
    ok: true,
    threadId: "parent",
    subagents: [{ id: "child-1", status: "active" }],
    completedSubagents: [{ id: "done-1", status: "completed" }],
    completedSubagentCount: 1,
    sideThreads: [{ id: "side-1", title: "侧边" }],
    subagentsComplete: true,
    subagentsLoading: false,
    sideThreadsComplete: true,
  };
  assert.equal(validateSessionMenuResponse(validPayload, "parent").threadId, "parent");

  const invalidCases = [
    null,
    { ...validPayload, ok: false },
    { ...validPayload, threadId: "other" },
    { ...validPayload, subagents: [{}] },
    { ...validPayload, sideThreads: [{ title: "no-id" }] },
    { ...validPayload, completedSubagents: [{ id: "done-1" }], completedSubagentCount: 2 },
    { ...validPayload, completedSubagents: [{}], completedSubagentCount: 1 },
    { ...validPayload, completedSubagentCount: -1 },
    { ...validPayload, completedSubagentCount: 1.5 },
    { ...validPayload, subagentsComplete: "yes" },
    { ...validPayload, subagentsLoading: 1 },
    { ...validPayload, subagentsError: 123 },
    { ...validPayload, sideThreadsComplete: "no" },
    { ...validPayload, sideThreadsError: 99 },
  ];
  for (const bad of invalidCases) {
    assert.throws(() => validateSessionMenuResponse(bad, "parent"), /会话菜单数据格式无效，请重试。/, `非法菜单载荷须抛格式无效: ${JSON.stringify(bad)}`);
  }

  // 2) refreshRelatedSnapshot 拒绝畸形数据（ok: false / 缺 id / completedSubagentCount 失配），并按有/无缓存分别降级
  const store = createReaderStore({ storage: null });
  const notices = [];
  let mode = "ok";
  let loadCalls = 0;
  const ctrl = createReaderController({
    readerStore: store,
    getCapabilities: () => ({ subagents: true, sideThreads: true }),
    onNotice: (msg, isErr) => notices.push({ msg, isErr }),
    transport: {
      request: async endpoint => {
        assert.equal(endpoint, "/api/read/relatedThreads");
        loadCalls += 1;
        if (mode === "bad-ok") return { ...validPayload, ok: false };
        if (mode === "bad-subagent-id") return { ...validPayload, subagents: [{ status: "active" }] };
        if (mode === "bad-completed-count") return { ...validPayload, completedSubagents: [{ id: "d1" }], completedSubagentCount: 3 };
        if (mode === "fail-msg") throw new Error("引擎暂时不可用");
        if (mode === "fail-empty") throw new Error("");
        return {
          ok: true,
          threadId: "parent",
          subagentsComplete: true,
          subagents: [{ id: "child", status: "active" }],
          completedSubagents: [],
          completedSubagentCount: 0,
          sideThreads: [],
        };
      },
      action: async () => ({}),
    },
  });

  // 2a) 无缓存时畸形响应 -> 不写缓存、不弹全局错误 Toast，仅返回供菜单展示的失败占位「相关会话读取失败，请重新打开菜单」
  const noticesBeforeMalformed = notices.length;
  mode = "bad-ok";
  const failNoCache = await ctrl.refreshRelatedSnapshot("parent", { scopeKey: "thread:parent", quiet: false, force: true });
  assert.equal(ctrl.getCachedRelatedSnapshot("parent"), null, "无缓存失败后不得写入假缓存快照");
  assert.equal(failNoCache?.loadErrorMessage, "相关会话读取失败，请重新打开菜单");

  mode = "bad-subagent-id";
  const failBadId = await ctrl.refreshRelatedSnapshot("parent", { scopeKey: "thread:parent", quiet: false, force: true });
  assert.equal(failBadId?.loadErrorMessage, "相关会话读取失败，请重新打开菜单");

  mode = "bad-completed-count";
  const failBadCount = await ctrl.refreshRelatedSnapshot("parent", { scopeKey: "thread:parent", quiet: false, force: true });
  assert.equal(failBadCount?.loadErrorMessage, "相关会话读取失败，请重新打开菜单");
  assert.equal(notices.length, noticesBeforeMalformed, "会话菜单无缓存畸形响应不再弹全局错误 Toast");

  // 2b) 首次成功建立缓存，随后刷新失败（带消息与空消息）-> 保留旧结果、标记 stale 与 subagentsError（空消息兜底「暂时无法读取，请稍后重试」），不重复弹 Toast
  mode = "ok";
  const okSnap = await ctrl.refreshRelatedSnapshot("parent", { scopeKey: "thread:parent", quiet: false, force: true });
  assert.equal(okSnap?.subagents[0]?.id, "child");
  const noticesBeforeCachedFail = notices.length;

  mode = "fail-msg";
  const staleSnap1 = await ctrl.refreshRelatedSnapshot("parent", { scopeKey: "thread:parent", quiet: true, force: true });
  assert.equal(staleSnap1?.subagents[0]?.id, "child", "有缓存失败须保留旧子智能体列表");
  assert.equal(staleSnap1?.subagentsComplete, false);
  assert.equal(staleSnap1?.subagentsLoading, false);
  assert.equal(staleSnap1?.subagentsStale, true);
  assert.equal(staleSnap1?.subagentsError, "引擎暂时不可用");
  assert.equal(notices.length, noticesBeforeCachedFail, "后台刷新且已有缓存不得重复弹通知");

  mode = "fail-empty";
  const staleSnap2 = await ctrl.refreshRelatedSnapshot("parent", { scopeKey: "thread:parent", quiet: false, force: true });
  assert.equal(staleSnap2?.subagentsStale, true);
  assert.equal(staleSnap2?.subagentsError, "暂时无法读取，请稍后重试", "无错误正文时须兜底「暂时无法读取，请稍后重试」");
  assert.equal(notices.length, noticesBeforeCachedFail, "已有缓存刷新失败改在菜单内提示，不重复弹 Toast");

  // 2c) 后续刷新恢复成功 -> 清除 subagentsStale 与 subagentsError
  mode = "ok";
  const recoveredSnap = await ctrl.refreshRelatedSnapshot("parent", { scopeKey: "thread:parent", quiet: true, force: true });
  assert.equal(recoveredSnap?.subagentsStale, undefined);
  assert.equal(recoveredSnap?.subagentsError, null);
  assert.ok(loadCalls >= 6);

  // 3) SideSessionMenu 静默读取加载：无缓存失败、有缓存降级、加载中/未完整与侧边读取不完整均不在菜单内展示提示，且保留既有条目
  const tag = name => Object.assign(props => ({ type: name, props }), { displayName: name });
  const menuHost = await mountTsxComponent("SideSessionMenu.tsx", "SideSessionMenu", {
    useId: () => "lp0768-id",
    ContextMenu: tag("ContextMenu"),
    PopoverRoot: tag("PopoverRoot"),
    PopoverContent: tag("PopoverContent"),
    PopoverTrigger: tag("PopoverTrigger"),
    SubagentAvatarIcon: tag("SubagentAvatarIcon"),
    SideSessionMenuBackgroundSection: tag("SideSessionMenuBackgroundSection"),
    ...changesModelsMod,
    ...sideMenuHooksMod,
    useMobileSideMenuDismiss: () => {},
    useSideMenuBoundsPosition: () => {},
    READER_MOBILE_BREAKPOINT_PX: 760,
  });
  const noCacheMenuView = menuHost.render({
    open: true,
    connected: true,
    hasSelectedThread: true,
    snapshot: failNoCache,
  });
  assert.equal(noCacheMenuView.text.includes("相关会话读取失败，请重新打开菜单"), false, "无缓存刷新失败时会话菜单内不得展示读取失败提示");
  assert.equal(noCacheMenuView.text.includes("子智能体列表尚未完整，正在同步…"), false, "无缓存刷新失败时会话菜单内不得展示未完整同步提示");

  const staleMenuView = menuHost.render({
    open: true,
    connected: true,
    hasSelectedThread: true,
    snapshot: staleSnap2,
  });
  assert.equal(
    staleMenuView.nodes.some(node => node?.props?.["data-menu-key"] === "subagent:child"),
    true,
    "有缓存刷新失败时会话菜单仍须静默保留旧条目",
  );
  assert.equal(staleMenuView.text.includes("子智能体读取失败"), false, "有缓存刷新失败时会话菜单内不得展示子智能体读取失败提示");
  assert.equal(staleMenuView.text.includes("暂时无法读取，请稍后重试"), false, "有缓存刷新失败时会话菜单内不得展示失败兜底文案");

  const syncingMenuView = menuHost.render({
    open: true,
    connected: true,
    hasSelectedThread: true,
    snapshot: {
      ...staleSnap2,
      subagentsError: null,
      subagentsStale: false,
      subagentsLoading: true,
      subagentsComplete: false,
      sideThreadsComplete: false,
      sideThreadsError: "引擎忙",
    },
  });
  assert.equal(syncingMenuView.text.includes("正在读取子智能体"), false, "会话菜单内不得展示正在读取子智能体提示");
  assert.equal(syncingMenuView.text.includes("子智能体列表尚未完整"), false, "会话菜单内不得展示子智能体未完整提示");
  assert.equal(syncingMenuView.text.includes("持久侧边读取不完整"), false, "会话菜单内不得展示持久侧边读取不完整提示");

  const sideIncompleteMenuView = menuHost.render({
    open: true,
    connected: true,
    hasSelectedThread: true,
    snapshot: {
      ...staleSnap2,
      subagentsError: null,
      subagentsStale: false,
      subagentsLoading: false,
      subagentsComplete: true,
      sideThreadsComplete: false,
      sideThreadsError: null,
    },
  });
  assert.equal(sideIncompleteMenuView.text.includes("持久侧边列表尚未完整"), false, "会话菜单内不得展示持久侧边尚未完整提示");

  // 4) 对齐基线 6072e9be6 session-menu.js:491：运行中子智能体行仅显示纯耗时，不含“执行中 · ”前缀；等待与状态暂不可用保持原样
  const subagentTimingView = menuHost.render({
    open: true,
    connected: true,
    hasSelectedThread: true,
    clock: () => 10_000,
    snapshot: {
      threadId: "t-timing",
      subagents: [
        { id: "sa-active", name: "Receipt Isolator", status: "active", elapsedMs: 209_000 },
        { id: "sa-waiting", name: "Waiter", status: "waiting", elapsedMs: 12_000 },
        { id: "sa-unknown", name: "Unknown Agent", status: "unknown" },
      ],
      completedSubagents: [],
      completedSubagentCount: 0,
      sideThreads: [],
      loadedAtMs: 10_000,
    },
  });
  const timeLabels = subagentTimingView.nodes
    .filter(node => node?.props?.title === "执行时间")
    .map(node => (Array.isArray(node.props.children) ? node.props.children.join("") : node.props.children));
  // 无时间戳时 sortSubagentsByRecent 按 id 升序排列：sa-active -> sa-unknown -> sa-waiting
  assert.deepEqual(timeLabels, ["3m29s", "状态暂不可用", "等待 · 12s"], "会话菜单运行中子智能体须仅显示纯耗时，等待与未知状态保持基线文案");
  assert.equal(subagentTimingView.text.includes("执行中 · "), false, "会话菜单运行中子智能体不得显示“执行中 · ”前缀");

  // 5) 离线有缓存、离线无缓存与失败占位均静默不渲染底部异常提示条，有缓存时仍保留既有条目
  const offlineCachedView = menuHost.render({
    open: true,
    connected: false,
    hasSelectedThread: true,
    snapshot: staleSnap2,
  });
  assert.equal(
    offlineCachedView.nodes.some(node => node?.props?.["data-menu-key"] === "subagent:child"),
    true,
    "离线有缓存时仍须静默保留旧子智能体条目",
  );
  assert.equal(offlineCachedView.text.includes("当前离线，显示上次记录"), false, "离线有缓存时菜单底部不得展示提示");
  assert.equal(offlineCachedView.text.includes("当前授权不可用"), false, "菜单底部不得展示授权不可用提示");
  assert.equal(
    offlineCachedView.nodes.some(node => node?.props?.role === "status"),
    false,
    "离线有缓存时不得渲染 role=status 提示条",
  );

  const offlineEmptyView = menuHost.render({
    open: true,
    connected: false,
    hasSelectedThread: true,
    snapshot: failNoCache,
  });
  assert.equal(offlineEmptyView.text.includes("当前离线，连接后读取相关会话"), false, "离线无缓存时菜单底部不得展示提示");
  assert.equal(offlineEmptyView.text.includes("当前授权不可用"), false, "菜单底部不得展示授权不可用提示");
  assert.equal(
    offlineEmptyView.nodes.some(node => node?.props?.role === "status"),
    false,
    "离线无缓存时不得渲染 role=status 提示条",
  );
  ctrl.dispose();
});

// 搬运旧用例：file-mentions.test.mjs:871-977 + 03-files-subagents-filters.case.mjs:310-330 + 04-permissions-composer-theme.case.mjs:4959-5019
test("LP-0761: 工作区列表右键/鼠标悬停/右键按下预热/ContextMenu+Shift+F10/长按防重、表格空表与截断文案及文件预览第二行渐进收展", async () => {
  const tag = name => Object.assign(props => ({ type: name, props }), { displayName: name });

  // 1) ReaderListViews 文件树与变更列表右键手势（仅 mouse pointerenter 预热、右键按下即时预热、ContextMenu/Shift+F10 键盘菜单、长按防重与点击抑制）
  const filesHost = await mountTsxComponent("ReaderListViews.tsx", "FilesTreeView", {
    SearchInput: tag("SearchInput"),
    ...changesModelsMod,
    ...readerControllerMod,
  });
  const hoverPrefetches = [];
  const immediatePrefetches = [];
  let hoverCancels = 0;
  const ctxOpens = [];
  const fileOpens = [];
  const filesTab = {
    id: "files-lp-0761",
    kind: "files",
    scopeKey: "thread:lp-0761",
    dedupeKey: "files::thread:lp-0761",
    title: "文件",
    path: "",
    scrollTop: 0,
    viewMode: "source",
    wrapLines: false,
    filterQuery: "",
    expandedDirs: [],
    loadState: "ready",
    errorMessage: null,
    filesData: [{ path: "README.md", name: "README.md", isDirectory: false, size: 128 }],
    createdAt: 1,
    lastActiveAt: 1,
  };
  const filesView = filesHost.render({
    tab: filesTab,
    allowHtmlPreview: false,
    onFilterChange() {},
    onToggleDir() {},
    onOpenFile: p => fileOpens.push(p),
    onOpenHtmlPreview() {},
    onItemContextMenu: (ev, target) => ctxOpens.push({ ev, target }),
    onItemHoverPrefetch: target => hoverPrefetches.push(target),
    onItemImmediatePrefetch: target => immediatePrefetches.push(target),
    onItemHoverCancel: () => {
      hoverCancels += 1;
    },
    onScrollTopChange() {},
  });
  const fileBtn = filesView.nodes.find(n => n.type === "button" && n.props?.["data-path"] === "README.md");
  assert.ok(fileBtn, "FilesTreeView 应渲染文件行按钮");
  // pointerenter 仅对 mouse 触发预热
  fileBtn.props.onPointerEnter({ pointerType: "touch" });
  assert.equal(hoverPrefetches.length, 0, "touch pointerenter 不得触发鼠标悬停预热");
  fileBtn.props.onPointerEnter({ pointerType: "mouse" });
  assert.equal(hoverPrefetches.length, 1, "mouse pointerenter 应触发预热");
  fileBtn.props.onPointerLeave({ pointerType: "mouse" });
  assert.equal(hoverCancels, 1, "pointerleave 应取消预热");
  // 右键按下（button === 2）取消悬停防抖并立即预热
  assert.equal(typeof fileBtn.props.onPointerDown, "function", "文件树行必须绑定 onPointerDown 以支持右键按下预热与触屏长按");
  fileBtn.props.onPointerDown({ button: 2, pointerType: "mouse", isPrimary: true, pointerId: 1, clientX: 10, clientY: 10 });
  assert.equal(immediatePrefetches.length, 1, "文件树右键按下应零延迟触发预热");
  // ContextMenu 与 Shift+F10 键盘打开右键菜单
  assert.equal(typeof fileBtn.props.onKeyDown, "function", "文件树行必须绑定 onKeyDown 响应 ContextMenu / Shift+F10");
  let kbPrevented = 0;
  fileBtn.props.onKeyDown({
    key: "ContextMenu",
    shiftKey: false,
    currentTarget: { getBoundingClientRect: () => ({ left: 10, top: 20, bottom: 50, right: 200 }) },
    preventDefault: () => {
      kbPrevented += 1;
    },
    stopPropagation() {},
  });
  fileBtn.props.onKeyDown({
    key: "F10",
    shiftKey: true,
    currentTarget: { getBoundingClientRect: () => ({ left: 10, top: 20, bottom: 50, right: 200 }) },
    preventDefault: () => {
      kbPrevented += 1;
    },
    stopPropagation() {},
  });
  assert.equal(ctxOpens.length, 2, "ContextMenu 与 Shift+F10 均须打开文件右键菜单");
  assert.equal(ctxOpens[0].ev.clientX, 0, "键盘右键菜单事件须带 clientX=0 供锚点定位");
  assert.equal(kbPrevented, 2);

  // 触屏长按 500ms：按下即预热、>10px 移动取消、500ms 触发菜单后抑制 1200ms 点击并阻止重复 contextmenu
  const origLPSetTimeout = globalThis.setTimeout;
  const origLPClearTimeout = globalThis.clearTimeout;
  const lpTimers = [];
  try {
    globalThis.setTimeout = (fn, delay) => {
      const id = lpTimers.length + 1;
      lpTimers.push({ id, fn, delay, cleared: false });
      return id;
    };
    globalThis.clearTimeout = id => {
      const hit = lpTimers.find(item => item.id === id);
      if (hit) hit.cleared = true;
    };
    const fakeBtnEl = { isConnected: true };
    fileBtn.props.onPointerDown({ button: 0, pointerType: "touch", isPrimary: true, pointerId: 9, clientX: 50, clientY: 50, currentTarget: fakeBtnEl });
    assert.equal(immediatePrefetches.length, 2, "触屏长按按下时须立即预热");
    assert.equal(lpTimers[0].delay, 500, "触屏长按定时器必须为 500ms");
    fileBtn.props.onPointerMove({ pointerId: 9, clientX: 65, clientY: 50 });
    assert.equal(lpTimers[0].cleared, true, "移动超过 10px 必须取消长按");

    fileBtn.props.onPointerDown({ button: 0, pointerType: "touch", isPrimary: true, pointerId: 10, clientX: 50, clientY: 50, currentTarget: fakeBtnEl });
    lpTimers[1].fn();
    assert.equal(ctxOpens.length, 3, "触屏长按满 500ms 必须打开右键菜单");
    let dupPrevented = 0;
    fileBtn.props.onContextMenu({
      preventDefault: () => {
        dupPrevented += 1;
      },
      stopPropagation() {},
    });
    assert.equal(ctxOpens.length, 3, "长按已打开菜单后必须阻止重复 contextmenu");
    assert.equal(dupPrevented, 1);
    let clickPrevented = 0;
    fileBtn.props.onClick({
      preventDefault: () => {
        clickPrevented += 1;
      },
      stopPropagation() {},
    });
    assert.equal(fileOpens.length, 0, "长按触发后 1200ms 内合成点击必须被抑制");
    assert.equal(clickPrevented, 1);
  } finally {
    globalThis.setTimeout = origLPSetTimeout;
    globalThis.clearTimeout = origLPClearTimeout;
  }

  // ChangesListView 同样校验仅 mouse 悬停预热、右键按下预热与 ContextMenu/Shift+F10
  const changesHost = await mountTsxComponent("ReaderListViews.tsx", "ChangesListView", {
    SearchInput: tag("SearchInput"),
    ...changesModelsMod,
    ...readerControllerMod,
  });
  const changeHoverPrefetches = [];
  const changeImmediatePrefetches = [];
  const changeCtxOpens = [];
  const changesView = changesHost.render({
    tab: {
      ...filesTab,
      id: "changes-lp-0761",
      kind: "changes",
      changesData: [{ path: "src/index.js", section: "unstaged", status: "M" }],
      changesMeta: { root: "D:/repo" },
    },
    onFilterChange() {},
    onOpenDiff() {},
    onItemContextMenu: (ev, target) => changeCtxOpens.push({ ev, target }),
    onItemHoverPrefetch: target => changeHoverPrefetches.push(target),
    onItemImmediatePrefetch: target => changeImmediatePrefetches.push(target),
    onItemHoverCancel() {},
    onScrollTopChange() {},
  });
  const changeBtn = changesView.nodes.find(n => n.type === "button" && n.props?.["aria-label"] === "src/index.js");
  assert.ok(changeBtn, "ChangesListView 应渲染变更文件按钮");
  changeBtn.props.onPointerEnter({ pointerType: "pen" });
  assert.equal(changeHoverPrefetches.length, 0, "非 mouse pointerenter 不得触发变更项预热");
  changeBtn.props.onPointerEnter({ pointerType: "mouse" });
  assert.equal(changeHoverPrefetches.length, 1);
  assert.equal(typeof changeBtn.props.onPointerDown, "function", "变更列表行必须绑定 onPointerDown");
  changeBtn.props.onPointerDown({ button: 2, pointerType: "mouse", isPrimary: true, pointerId: 2, clientX: 15, clientY: 15 });
  assert.equal(changeImmediatePrefetches.length, 1, "变更列表右键按下应立即触发预热");
  assert.equal(typeof changeBtn.props.onKeyDown, "function", "变更列表行必须绑定 onKeyDown");
  changeBtn.props.onKeyDown({
    key: "F10",
    shiftKey: true,
    currentTarget: { getBoundingClientRect: () => ({ left: 10, top: 20, bottom: 50, right: 200 }) },
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(changeCtxOpens.length, 1, "变更列表 Shift+F10 必须打开右键菜单");

  // 2) RichFilePreviewers：空表「此表格为空」与「0 / 0 行」、截断工作表「此工作表仅显示限额内的内容」、文档小表无翻页/长表有翻页
  const sheetHost = await mountTsxComponent("RichFilePreviewers.tsx", "SpreadsheetPreviewer", {
    buildArchiveTree: () => [],
    formatCompressionRatio: () => "",
    isSafeImageSourceUrl: () => true,
  });
  const emptyAndTruncSheetView = sheetHost.render({
    fileData: {
      path: "book.xlsx",
      text: "",
      spreadsheet: {
        sheets: [{ name: "空表", columnCount: 0, truncated: true, rows: [] }],
      },
    },
  });
  assert.equal(emptyAndTruncSheetView.text.includes("此表格为空"), true, "空表格必须展示「此表格为空」");
  assert.equal(emptyAndTruncSheetView.text.includes("0 / 0 行"), true, "空表格必须汇报「0 / 0 行」");
  assert.equal(emptyAndTruncSheetView.text.includes("此工作表仅显示限额内的内容"), true, "截断工作表必须展示「此工作表仅显示限额内的内容」");

  const docHost = await mountTsxComponent("RichFilePreviewers.tsx", "RichDocumentPreviewer", {
    buildArchiveTree: () => [],
    formatCompressionRatio: () => "",
    isSafeImageSourceUrl: () => true,
  });
  const smallAndEmptyDocView = docHost.render({
    filePath: "report.docx",
    fileData: {
      path: "report.docx",
      text: "",
      document: {
        format: "docx",
        sections: [
          {
            title: "表格",
            blocks: [
              { kind: "table", rows: [] },
              { kind: "table", rows: [["A", "B"]] },
            ],
          },
        ],
      },
    },
  });
  assert.equal(smallAndEmptyDocView.text.includes("此表格为空"), true, "文档空表必须展示「此表格为空」");
  assert.equal(smallAndEmptyDocView.text.includes("下一页"), false, "文档小表不再另占一行翻页栏");

  const longDocView = docHost.render({
    filePath: "long.docx",
    fileData: {
      path: "long.docx",
      text: "",
      document: {
        format: "docx",
        sections: [
          {
            title: "长表",
            blocks: [{ kind: "table", rows: Array.from({ length: 120 }, (_, i) => [`r-${i}`, "v"]) }],
          },
        ],
      },
    },
  });
  assert.equal(longDocView.text.includes("1–100 / 120 行"), true, "文档长表必须保留分页范围提示");
  assert.equal(longDocView.text.includes("下一页"), true, "文档长表必须保留翻页控件");

  // 3) ReaderContentViews FileDetailView 与 DiffDetailView 必须接入 createPreviewControlsScrollController 渐进收展，
  // 且 isActive 必须用 !shell.parentElement?.closest("[inert]") 避开 shell.inert=true 收起后自锁（UI-041）
  const contentViewsSrc = readFileSync(path.join(READER_SRC_DIR, "ReaderContentViews.tsx"), "utf8");
  const diffViewSrc = readFileSync(path.join(READER_SRC_DIR, "DiffDetailView.tsx"), "utf8");
  assert.match(contentViewsSrc, /createPreviewControlsScrollController/, "FileDetailView 必须复用 createPreviewControlsScrollController 渐进收展");
  assert.match(contentViewsSrc, /session-preview-controls/, "FileDetailView 必须包裹 session-preview-controls 渐进收展容器");
  assert.match(contentViewsSrc, /!shell\.parentElement\?\.closest\("\[inert\]"\)/, "FileDetailView 须检查父级 inert 防止收起自锁");
  assert.match(diffViewSrc, /!shell\.parentElement\?\.closest\("\[inert\]"\)/, "DiffDetailView 须检查父级 inert 防止收起自锁");

  // 搬运旧用例 04-permissions-composer-theme.case.mjs:4959-5019 并叠加 UI-041 touchstart 缓存边界 + touchmove 零回流单飞 rAF 与收起后恢复验证
  const makeTarget = (extra = {}) => {
    const listeners = new Map();
    return {
      ...extra,
      _listeners: listeners,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent(ev) {
        const event = typeof ev === "string" ? { type: ev } : ev;
        for (const fn of listeners.get(event.type) || []) fn(event);
      },
    };
  };
  const propsMap = new Map();
  let ancestorInert = false;
  const shell = {
    inert: false,
    parentElement: {
      closest: selector => (selector === "[inert]" && ancestorInert ? { inert: true } : null),
    },
    closest: selector => (selector === "[inert]" && (shell.inert || ancestorInert) ? shell : null),
    style: {
      pointerEvents: "",
      setProperty: (k, v) => propsMap.set(k, v),
      removeProperty: k => propsMap.delete(k),
      getPropertyValue: k => propsMap.get(k) || "",
    },
  };
  let bodyScrollHeight = 2000;
  let bodyClientHeight = 600;
  let bodyScrollTop = 0;
  let controlsScrollHeight = 40;
  let layoutReadCount = 0;
  const body = makeTarget({});
  Object.defineProperties(body, {
    scrollHeight: {
      get: () => {
        layoutReadCount += 1;
        return bodyScrollHeight;
      },
      set: v => {
        bodyScrollHeight = v;
      },
    },
    clientHeight: {
      get: () => {
        layoutReadCount += 1;
        return bodyClientHeight;
      },
      set: v => {
        bodyClientHeight = v;
      },
    },
    scrollTop: {
      get: () => {
        layoutReadCount += 1;
        return bodyScrollTop;
      },
      set: v => {
        bodyScrollTop = v;
      },
    },
  });
  const controls = makeTarget({ hidden: false });
  Object.defineProperty(controls, "scrollHeight", {
    get: () => {
      layoutReadCount += 1;
      return controlsScrollHeight;
    },
    set: v => {
      controlsScrollHeight = v;
    },
  });
  let active = true;
  const reveal = () => Number(shell.style.getPropertyValue("--preview-controls-reveal") || 1);
  const rafQueue = new Map();
  let rafSeq = 0;
  let rafScheduledCount = 0;
  let rafCancelledCount = 0;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = cb => {
    rafSeq += 1;
    rafScheduledCount += 1;
    rafQueue.set(rafSeq, cb);
    return rafSeq;
  };
  globalThis.cancelAnimationFrame = id => {
    if (rafQueue.delete(id)) rafCancelledCount += 1;
  };
  const flushRaf = () => {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) cb(16);
  };
  try {
    const scrollCtrl = sideMenuHooksMod.createPreviewControlsScrollController({
      shell,
      body,
      controls,
      isActive: () => active && !shell.parentElement?.closest("[inert]"),
    });
    body.dispatchEvent({ type: "wheel", deltaY: 40, deltaX: 0, deltaMode: 0, target: body });
    assert.equal(reveal(), 0.5);
    body.dispatchEvent({ type: "wheel", deltaY: 120, deltaX: 0, deltaMode: 0, target: body });
    assert.equal(reveal(), 0);
    assert.equal(shell.inert, true);
    body.dispatchEvent({ type: "wheel", deltaY: -80, deltaX: 0, deltaMode: 0, target: body });
    assert.equal(reveal(), 1);
    assert.equal(shell.inert, false);
    body.dispatchEvent({ type: "wheel", deltaY: 80, deltaX: 0, deltaMode: 0, target: body });
    assert.equal(reveal(), 0);
    controls.dispatchEvent("focusin");
    assert.equal(reveal(), 1);
    assert.equal(shell.style.getPropertyValue("--preview-controls-rows"), "");
    body.dispatchEvent({ type: "wheel", deltaY: 500, deltaX: 0, deltaMode: 0, target: body });
    scrollCtrl.reset();
    assert.equal(reveal(), 1);
    // 短文件、横向滚动、ctrlKey 缩放、非活跃
    body.scrollHeight = 600;
    body.dispatchEvent({ type: "wheel", deltaY: 100, deltaX: 0, deltaMode: 0, target: body });
    assert.equal(reveal(), 1);
    body.scrollHeight = 2000;
    body.dispatchEvent({ type: "wheel", deltaX: 200, deltaY: 50, deltaMode: 0, target: body });
    body.dispatchEvent({ type: "wheel", ctrlKey: true, deltaY: 200, deltaX: 0, deltaMode: 0, target: body });
    assert.equal(reveal(), 1);
    active = false;
    body.dispatchEvent({ type: "wheel", deltaY: 200, deltaX: 0, deltaMode: 0, target: body });
    assert.equal(reveal(), 1);
    active = true;

    // UI-041：touchstart 缓存高度与滚动边界，连续 touchmove 零同步布局读取且仅排 1 次单飞 rAF
    rafScheduledCount = 0;
    body.dispatchEvent({ type: "touchstart", touches: [{ clientX: 100, clientY: 300 }], target: body });
    const readsAfterTouchStart = layoutReadCount;
    body.dispatchEvent({ type: "touchmove", touches: [{ clientX: 100, clientY: 280 }], target: body });
    body.dispatchEvent({ type: "touchmove", touches: [{ clientX: 100, clientY: 260 }], target: body });
    assert.equal(layoutReadCount, readsAfterTouchStart, "touchmove 热路径不得触发任何同步布局读取");
    assert.equal(rafScheduledCount, 1, "同一帧内连续多次 touchmove 须合并为单飞 rAF");
    assert.equal(reveal(), 1, "rAF 未冲刷前 touchmove 不得同步写 --preview-controls-rows");
    flushRaf();
    assert.equal(reveal(), 0.5, "单飞 rAF 冲刷后应累加全部触屏位移并更新展开比例");
    assert.equal(shell.style.getPropertyValue("--preview-controls-rows"), "0.5fr");

    // 横向滑动与程序恢复 scrollTop 不改变展开比例
    body.dispatchEvent({ type: "touchmove", touches: [{ clientX: 200, clientY: 250 }], target: body });
    flushRaf();
    assert.equal(reveal(), 0.5);
    body.scrollTop = 800;
    assert.equal(reveal(), 0.5, "恢复滚动位置不应改变工具行展开比例");

    // 继续上滑完全收起（shell.inert=true），松手后再次下滑必须可恢复显示（无自锁）
    body.dispatchEvent({ type: "touchmove", touches: [{ clientX: 200, clientY: 170 }], target: body });
    flushRaf();
    assert.equal(reveal(), 0);
    assert.equal(shell.inert, true);
    body.dispatchEvent({ type: "touchend" });

    body.dispatchEvent({ type: "touchstart", touches: [{ clientX: 100, clientY: 150 }], target: body });
    body.dispatchEvent({ type: "touchmove", touches: [{ clientX: 100, clientY: 250 }], target: body });
    flushRaf();
    assert.equal(reveal(), 1, "收起后下滑必须恢复显示第二行操作栏");
    assert.equal(shell.inert, false);
    body.dispatchEvent({ type: "touchend" });

    // 祖先容器 inert（后台隐藏保活槽）时仍禁止响应手势
    ancestorInert = true;
    body.dispatchEvent({ type: "touchstart", touches: [{ clientX: 100, clientY: 300 }], target: body });
    body.dispatchEvent({ type: "touchmove", touches: [{ clientX: 100, clientY: 180 }], target: body });
    flushRaf();
    assert.equal(reveal(), 1, "祖先容器 inert 时不得响应滑动收起");
    ancestorInert = false;

    // dispose 取消在途 rAF 并移除全部监听
    body.dispatchEvent({ type: "touchstart", touches: [{ clientX: 100, clientY: 300 }], target: body });
    body.dispatchEvent({ type: "touchmove", touches: [{ clientX: 100, clientY: 260 }], target: body });
    scrollCtrl.dispose();
    assert.equal(rafCancelledCount, 1, "dispose 须取消挂起的单飞 rAF");
    assert.equal(
      [...body._listeners.values()].reduce((acc, s) => acc + s.size, 0),
      0,
    );
    assert.equal(
      [...controls._listeners.values()].reduce((acc, s) => acc + s.size, 0),
      0,
    );
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }
});

// 覆盖旧实现：assets/harness/session-files.js:1765-1815,2175-2207,2367-2382
test("LP-0766: 大文本分段/格式分页加载「正在读取…」与非 401 失败「重新打开」按钮，以及全项目后端递归文件搜索（180ms 防抖+内联微旋转环）", async () => {
  const store = createReaderStore({ storage: null });
  const scope = "thread:lp-0766";
  store.getState().setActiveSessionScope(scope);
  let windowFail = null;
  const fileRequests = [];
  const searchRequests = [];
  const ctrl = createReaderController({
    readerStore: store,
    getCapabilities: () => ({ workspaceFilePreview: true }),
    transport: {
      request: async (endpoint, opts) => {
        if (endpoint === "/api/workspace/preview" || endpoint === "/api/workspace/file") {
          fileRequests.push(opts.body);
          if (opts.body?.window || opts.body?.page !== undefined) {
            if (windowFail) throw windowFail;
          }
          return {
            ok: true,
            kind: "textWindow",
            path: "logs/huge.log",
            fileVersion: "fv-1",
            text: "line1\nline2\n",
            size: 5 * 1024 * 1024,
            start: 0,
            end: 256,
            first: 0,
            revision: "rev-w1",
          };
        }
        if (endpoint === "/api/workspace/files") {
          searchRequests.push({ body: opts.body, signal: opts.signal });
          if (opts.body?.query === "deep") {
            return {
              ok: true,
              root: "D:/repo",
              path: "",
              revision: "rev-s1",
              truncated: false,
              files: [{ name: "deep-target.ts", path: "packages/nested/deep-target.ts", kind: "file", size: 42 }],
            };
          }
          if (opts.body?.query === "many") {
            return {
              ok: true,
              root: "D:/repo",
              path: "",
              revision: "rev-s2",
              truncated: true,
              files: [{ name: "a.ts", path: "a.ts", kind: "file", size: 10 }],
            };
          }
          if (opts.body?.query === "ranked") {
            const withIgnored = opts.body?.includeIgnored === true;
            return {
              ok: true,
              root: "D:/repo",
              path: "",
              revision: withIgnored ? "rev-r-ign" : "rev-r-pri",
              truncated: false,
              includeIgnored: withIgnored,
              autoIncludedIgnored: false,
              ignoredMatchCount: 1,
              files: withIgnored
                ? [
                    { name: "z_exact.ts", path: "packages/core/z_exact.ts", kind: "file", size: 88 },
                    { name: "a_sub.ts", path: "apps/web/a_sub.ts", kind: "file", size: 44 },
                    { name: "temp-report.html", path: "temp/temp-report.html", kind: "file", size: 120, ignored: true },
                    { name: "nested", path: "packages/nested", kind: "directory" },
                  ]
                : [
                    { name: "z_exact.ts", path: "packages/core/z_exact.ts", kind: "file", size: 88 },
                    { name: "a_sub.ts", path: "apps/web/a_sub.ts", kind: "file", size: 44 },
                  ],
            };
          }
          return {
            ok: true,
            root: "D:/repo",
            path: "",
            revision: "rev-root",
            truncated: false,
            files: [{ name: "packages", path: "packages", kind: "directory" }],
          };
        }
        throw new Error(`unexpected ${endpoint}`);
      },
      action: async () => ({}),
    },
  });

  const target = { scopeKey: scope, threadId: "lp-0766" };
  const fileTabId = await ctrl.openFileTab(target, "logs/huge.log");
  const getTab = id => store.getState().sessions[scope].tabs.find(t => t.id === id);

  // 1) readWindow 失败（500 / 404 / 401）与 FileDetailView「正在读取…」及非 401「重新打开」按钮
  const fileHost = await mountTsxComponent("ReaderContentViews.tsx", "FileDetailView", {
    getFileWindowReadState: readerControllerMod.getFileWindowReadState,
  });

  // 1a) 500 分段失败：不静默吞错，保留 fileData 并带「重新打开」按钮
  windowFail = Object.assign(new Error("分段读取暂时失败"), { status: 500 });
  await ctrl.loadFile(target, fileTabId, "logs/huge.log", { window: { direction: "next", offset: 256, mode: "append" } });
  assert.equal(getTab(fileTabId).errorMessage, "分段读取暂时失败", "分段读取 500 失败不得被静默吞掉");
  let reopenClicks = 0;
  const err500View = fileHost.render({
    tab: getTab(fileTabId),
    onChangeViewMode() {},
    onToggleWrapLines() {},
    onRefresh: () => {
      reopenClicks += 1;
    },
    onScrollTopChange() {},
  });
  const reopenBtn500 = err500View.nodes.find(n => n.type?.displayName === "Button" && fileHost.textOf(n) === "重新打开");
  assert.ok(reopenBtn500, "非 401 分段读取失败须展示「重新打开」按钮");
  reopenBtn500.props.onClick();
  assert.equal(reopenClicks, 1);

  // 1b) 401 分段失败：清空内容且不得渲染「重新打开」按钮
  windowFail = Object.assign(new Error("登录已失效"), { status: 401 });
  await ctrl.loadFile(target, fileTabId, "logs/huge.log", { window: { direction: "next", offset: 256, mode: "append" } });
  assert.equal(getTab(fileTabId).fileData, null, "401 分段失败须清空旧内容");
  const err401View = fileHost.render({
    tab: getTab(fileTabId),
    onChangeViewMode() {},
    onToggleWrapLines() {},
    onRefresh() {},
    onScrollTopChange() {},
  });
  const reopenBtn401 = err401View.nodes.find(n => n.type?.displayName === "Button" && fileHost.textOf(n) === "重新打开");
  assert.equal(reopenBtn401, undefined, "401 未授权失败不得展示「重新打开」按钮");

  // 1c) 格式分页请求进行中显示「正在读取…」
  let resolveFormat;
  windowFail = null;
  await ctrl.loadFile(target, fileTabId, "logs/huge.log");
  const formatHost = await mountTsxComponent("ReaderContentViews.tsx", "FileDetailView", {
    getFileWindowReadState: readerControllerMod.getFileWindowReadState,
  });
  const pendingProps = {
    tab: {
      ...getTab(fileTabId),
      fileData: { path: "doc.pdf", text: "", previewKind: "pdf", document: { format: "pdf", page: 0, totalPages: 3, sections: [] } },
    },
    onChangeViewMode() {},
    onToggleWrapLines() {},
    onRequestFormat: () => new Promise(r => (resolveFormat = r)),
    onScrollTopChange() {},
  };
  let fmtView = formatHost.render(pendingProps);
  const docPreviewNode = fmtView.nodes.find(n => n.type?.displayName === "RichDocumentPreviewer");
  assert.ok(docPreviewNode);
  void docPreviewNode.props.onRequestFormat({ page: 1 });
  fmtView = formatHost.render(pendingProps);
  assert.equal(fmtView.text.includes("正在读取…"), true, "格式分页加载期间必须展示「正在读取…」");
  resolveFormat?.();

  // 2) 全项目后端文件搜索：readerController.searchProjectFiles + FilesTreeView 180ms 防抖与内联微旋转环
  assert.equal(typeof ctrl.searchProjectFiles, "function", "readerController 必须提供 searchProjectFiles 后端全项目递归搜索");
  const deepRes = await ctrl.searchProjectFiles(target, "deep");
  assert.equal(deepRes?.files.length, 1);
  assert.equal(deepRes?.files[0]?.path, "packages/nested/deep-target.ts", "必须能通过后端递归搜索找到未展开子目录内的文件");
  assert.equal(searchRequests.at(-1)?.body?.query, "deep");

  // 缓存命中仅在 root 与当前列表一致时生效（双空 root 不得误命中）
  assert.equal(ctrl.peekProjectFileSearchCache(target, "deep", undefined), null, "列表 root 为空时不得误命中搜索缓存");
  assert.equal(ctrl.peekProjectFileSearchCache(target, "deep", "D:/other"), null, "root 不一致时不得误命中搜索缓存");
  assert.equal(ctrl.peekProjectFileSearchCache(target, "deep", "D:/repo")?.files[0]?.path, "packages/nested/deep-target.ts");

  // FilesTreeView 180ms 防抖、内联微旋转环、2000 项截断文案与清空恢复目录树
  const tag = name => Object.assign(props => ({ type: name, props }), { displayName: name });
  const scheduled = [];
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const filesTreeHost = await mountTsxComponent("ReaderListViews.tsx", "FilesTreeView", {
    SearchInput: tag("SearchInput"),
    ...changesModelsMod,
    ...readerControllerMod,
  });
  let currentFilter = "";
  const searchSignals = [];
  const openedFiles = [];
  const toggledDirs = [];
  const makeFilesProps = () => ({
    tab: {
      id: "files-search-lp-0766",
      kind: "files",
      scopeKey: scope,
      dedupeKey: `files::${scope}`,
      title: "文件",
      path: "",
      scrollTop: 0,
      viewMode: "source",
      wrapLines: false,
      filterQuery: currentFilter,
      expandedDirs: [],
      loadState: "ready",
      errorMessage: null,
      filesData: [{ path: "packages", name: "packages", isDirectory: true }],
      filesMeta: { root: "D:/repo", path: "" },
      createdAt: 1,
      lastActiveAt: 1,
    },
    onFilterChange: q => {
      currentFilter = q;
    },
    onSearchFiles: async (query, signal, opts) => {
      searchSignals.push({ query, signal, opts });
      return ctrl.searchProjectFiles(target, query, { signal, includeIgnored: opts?.includeIgnored });
    },
    peekCachedSearch: (query, opts) => ctrl.peekProjectFileSearchCache(target, query, "D:/repo", opts),
    onToggleDir(dir) {
      toggledDirs.push(dir);
    },
    onOpenFile(filePath) {
      openedFiles.push(filePath);
    },
    onOpenHtmlPreview() {},
    onScrollTopChange() {},
  });

  try {
    globalThis.setTimeout = (fn, delay) => {
      const id = scheduled.length + 1;
      scheduled.push({ id, fn, delay, cleared: false });
      return id;
    };
    globalThis.clearTimeout = id => {
      const hit = scheduled.find(item => item.id === id);
      if (hit) hit.cleared = true;
    };
    let v = filesTreeHost.render(makeFilesProps());
    const searchInput = v.nodes.find(n => n.type?.displayName === "SearchInput");
    assert.ok(searchInput);
    searchInput.props.onValueChange("many");
    assert.equal(scheduled.length, 1, "输入搜索词必须启动防抖定时器");
    assert.equal(scheduled[0].delay, 180, "文件搜索防抖必须为 180ms");
    v = filesTreeHost.render(makeFilesProps());
    const spinnerWhileTyping = v.nodes.find(n => n.props?.["data-file-search-spinner"] === "true");
    assert.ok(spinnerWhileTyping && !spinnerWhileTyping.props?.hidden, "搜索防抖期间必须点亮搜索框内联微旋转环");
    await scheduled[0].fn();
    v = filesTreeHost.render(makeFilesProps());
    assert.equal(v.text.includes("搜索结果较多，仅显示前 2000 项。"), true, "truncated 搜索结果须展示 2000 项截断提示");
    const spinnerAfterDone = v.nodes.find(n => n.props?.["data-file-search-spinner"] === "true");
    assert.equal(Boolean(spinnerAfterDone && !spinnerAfterDone.props?.hidden), false, "搜索完成后必须隐藏内联微旋转环");

    // 清空搜索立即隐藏微旋转环并恢复目录树
    searchInput.props.onValueChange("");
    v = filesTreeHost.render(makeFilesProps());
    assert.equal(v.text.includes("packages"), true, "清空搜索后必须恢复原始目录树");
    assert.equal(v.text.includes("搜索结果较多"), false);

    // 相关性保序、父目录路径消歧、忽略层开关即时重查、键盘导航与目录定位展开
    searchInput.props.onValueChange("ranked");
    await scheduled.at(-1).fn();
    v = filesTreeHost.render(makeFilesProps());
    const rankedRows = v.nodes.filter(n => n.props?.role === "treeitem");
    assert.deepEqual(
      rankedRows.map(n => n.props?.["data-path"]),
      ["packages/core/z_exact.ts", "apps/web/a_sub.ts"],
      "搜索结果必须严格保留后端相关性排序，禁止按字母序覆盖",
    );
    assert.equal(v.text.includes("packages/core"), true, "扁平搜索结果行须展示父目录相对路径以区分同名文件");
    const ignoredToggleBtn = v.nodes.find(n => n.props?.["data-files-toggle-ignored"] === "true");
    assert.ok(ignoredToggleBtn, "存在未展开忽略层命中时应在元信息栏展示忽略项切换入口");
    await ignoredToggleBtn.props.onClick();
    v = filesTreeHost.render(makeFilesProps());
    assert.equal(searchRequests.at(-1)?.body?.includeIgnored, true, "点击忽略项开关应立即以 includeIgnored: true 重新查询");
    assert.ok(
      v.nodes.some(n => n.props?.["data-file-ignored-badge"] === "true"),
      "来自 .gitignore 忽略层的结果行须展示「已忽略」视觉标签",
    );
    const activeInput = v.nodes.find(n => n.type?.displayName === "SearchInput");
    activeInput.props.onKeyDown({ key: "ArrowDown", nativeEvent: {}, preventDefault() {} });
    v = filesTreeHost.render(makeFilesProps());
    v.nodes.find(n => n.type?.displayName === "SearchInput").props.onKeyDown({ key: "Enter", nativeEvent: {}, preventDefault() {} });
    assert.equal(openedFiles.at(-1), "apps/web/a_sub.ts", "搜索框 ArrowDown + Enter 应直接打开当前高亮文件");
    const dirMatchBtn = v.nodes.find(n => n.props?.["data-path"] === "packages/nested");
    assert.ok(dirMatchBtn, "搜索结果须支持文件夹命中");
    dirMatchBtn.props.onClick({ preventDefault() {}, stopPropagation() {} });
    assert.equal(currentFilter, "", "搜索态点击命中目录应自动清空筛选并回到文件树");
    assert.deepEqual(toggledDirs, ["packages", "packages/nested"], "搜索态点击目录应自动逐级展开祖先目录链并定位");

    // P1-R2-1 回归：定位清空筛选后立即输入无关新词（Cargo.toml），180ms 防抖期间严禁闪现上一次旧搜索结果
    v = filesTreeHost.render(makeFilesProps());
    v.nodes.find(n => n.type?.displayName === "SearchInput").props.onValueChange("Cargo.toml");
    v = filesTreeHost.render(makeFilesProps());
    assert.equal(v.text.includes("z_exact.ts"), false, "定位清空后输入新词的 180ms 防抖期内严禁闪现上一次旧搜索结果");
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    ctrl.dispose();
  }
});

// 覆盖旧实现：assets/harness/session-tools/changes-store.js:189-195,298-300,652-665,818-860 + 14-skeleton-scheduled-redesign.case.mjs:2986
test("LP-0779: 变更未选目标提示、首次加载文案、notModified 目录变化重读、403/404/409/422 清缓存与失效通知、刷新失败通知 Diff 及 forgetDetails", async () => {
  // 1) ChangesListView 首次加载提示「正在读取当前项目变更…」
  const tag = name => Object.assign(props => ({ type: name, props }), { displayName: name });
  const changesViewHost = await mountTsxComponent("ReaderListViews.tsx", "ChangesListView", {
    SearchInput: tag("SearchInput"),
    ...changesModelsMod,
    ...readerControllerMod,
  });
  const loadingView = changesViewHost.render({
    tab: {
      id: "chg-loading",
      kind: "changes",
      scopeKey: "thread:lp-0779",
      dedupeKey: "changes::thread:lp-0779",
      title: "变更",
      path: "",
      scrollTop: 0,
      viewMode: "source",
      wrapLines: false,
      filterQuery: "",
      expandedDirs: [],
      loadState: "loading",
      errorMessage: null,
      changesData: [],
      changesMeta: null,
      createdAt: 1,
      lastActiveAt: 1,
    },
    onFilterChange() {},
    onOpenDiff() {},
    onScrollTopChange() {},
  });
  assert.equal(loadingView.text.includes("正在读取当前项目变更…"), true, "首次加载变更列表须提示「正在读取当前项目变更…」");

  // 2) readerController.loadChanges 与 forgetProjectChangeDetails 全分支
  const store = createReaderStore({ storage: null });
  const scope = "thread:lp-0779";
  store.getState().setActiveSessionScope(scope);
  const rev1 = "1".repeat(64);
  const rev2 = "2".repeat(64);
  let changesMode = "ok-root1";
  let holdDiffResolve = null;
  let diffAborted = false;
  const observedMidStates = [];
  const unsub = store.subscribe(state => {
    const tab = state.sessions[scope]?.tabs.find(t => t.kind === "changes");
    if (tab?.errorMessage) observedMidStates.push(tab.errorMessage);
  });
  const notices = [];
  const ctrl = createReaderController({
    readerStore: store,
    onNotice: (msg, isErr) => notices.push({ msg, isErr }),
    transport: {
      request: async (endpoint, opts) => {
        if (endpoint === "/api/workspace/changes") {
          if (changesMode === "ok-root1") {
            return { ok: true, root: "D:/repo-1", revision: rev1, truncated: false, files: [{ path: "a.ts", section: "unstaged", status: "M" }] };
          }
          if (changesMode === "not-modified-root-changed") {
            if (opts.body?.ifRevision) return { ok: true, notModified: true, root: "D:/repo-2", revision: rev1 };
            return { ok: true, root: "D:/repo-2", revision: rev2, truncated: false, files: [{ path: "b.ts", section: "unstaged", status: "M" }] };
          }
          if (changesMode === "bad-json-shape") {
            return { ok: true, root: "D:/repo-1", files: "not-an-array" };
          }
          if (changesMode === "err-403") {
            throw Object.assign(new Error("无权访问工作区"), { status: 403, code: 403 });
          }
          if (changesMode === "err-404") {
            throw Object.assign(new Error("工作区不存在"), { status: 404, code: 404 });
          }
          if (changesMode === "err-409") {
            throw Object.assign(new Error("变更状态已过期"), { status: 409, code: 409 });
          }
          if (changesMode === "err-422") {
            throw Object.assign(new Error("请求参数无效"), { status: 422, code: 422 });
          }
          if (changesMode === "err-empty") {
            throw new Error("");
          }
        }
        if (endpoint === "/api/workspace/change") {
          if (changesMode === "hold-diff") {
            return await new Promise((resolve, reject) => {
              holdDiffResolve = resolve;
              opts.signal?.addEventListener(
                "abort",
                () => {
                  diffAborted = true;
                  reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
                },
                { once: true },
              );
            });
          }
          return { ok: true, root: "D:/repo-1", revision: rev1, path: "a.ts", section: "unstaged", kind: "text", truncated: false, diff: "+hello" };
        }
        throw new Error(`unexpected ${endpoint}`);
      },
      action: async () => ({}),
    },
  });

  // 2a) 未选择会话且新建未选项目 -> 明确提示「请选择一个已有会话，或为新建会话选择项目后查看变更。」
  await ctrl.loadChanges({}, "missing-tab");
  assert.equal(notices.at(-1)?.msg, "请选择一个已有会话，或为新建会话选择项目后查看变更。", "未选会话且未选项目查看变更须给出明确提示");

  const target = { scopeKey: scope, threadId: "lp-0779" };
  const listTabId = await ctrl.openChangesTab(target);
  const diffTabId = await ctrl.openDiffTab(target, { path: "a.ts", section: "unstaged" });
  const getTab = id => store.getState().sessions[scope].tabs.find(t => t.id === id);

  // 2b) notModified: true 且 root 变化 -> 失效缓存并提示「工作目录已变化，正在重新读取变更。」后自动重读
  changesMode = "not-modified-root-changed";
  await ctrl.loadChanges(target, listTabId, { fresh: true });
  assert.equal(
    observedMidStates.some(msg => msg.includes("工作目录已变化，正在重新读取变更。")),
    true,
    "notModified 且 root 变化须先提示「工作目录已变化，正在重新读取变更。」再自动重读",
  );
  assert.equal(getTab(listTabId).changesMeta?.root, "D:/repo-2");
  assert.equal(getTab(diffTabId).diffData, null, "root 变化后必须清空已打开 Diff 详情");

  // 2c) 非法响应格式 -> 报「变更列表响应无效，请重新打开变更页。」
  changesMode = "bad-json-shape";
  await ctrl.loadChanges(target, listTabId, { fresh: true });
  assert.match(getTab(listTabId).errorMessage || "", /变更列表响应无效，请重新打开变更页。/);

  // 2d) 恢复有效列表与 Diff，逐一验证 403/404/409/422 -> 清空旧列表、报「读取变更失败：...」并同步失效已打开 Diff 标签
  const statusInvalidationCases = [
    { mode: "err-403", status: 403, expected: "读取变更失败：无权访问工作区" },
    { mode: "err-404", status: 404, expected: "读取变更失败：工作区不存在" },
    { mode: "err-409", status: 409, expected: "读取变更失败：变更状态已过期" },
    { mode: "err-422", status: 422, expected: "读取变更失败：请求参数无效" },
  ];
  for (const tc of statusInvalidationCases) {
    changesMode = "ok-root1";
    await ctrl.loadChanges(target, listTabId, { fresh: true });
    await ctrl.loadDiff(target, diffTabId, { path: "a.ts", section: "unstaged" });
    assert.equal(getTab(listTabId).changesData.length, 1, `${tc.status} 预置阶段须先加载出变更列表`);
    assert.equal(getTab(diffTabId).diffData?.diffText, "+hello", `${tc.status} 预置阶段须先加载出 Diff 详情`);

    changesMode = tc.mode;
    await ctrl.loadChanges(target, listTabId, { fresh: true });
    assert.equal(getTab(listTabId).loadState, "error", `${tc.status} 列表须进入 error 状态`);
    assert.equal(getTab(listTabId).changesData.length, 0, `${tc.status} 须清空旧变更列表缓存`);
    assert.equal(getTab(listTabId).changesMeta, null, `${tc.status} 须清空旧变更列表元信息`);
    assert.equal(getTab(listTabId).errorMessage, tc.expected, `${tc.status} 须带「读取变更失败：」前缀`);
    assert.equal(getTab(diffTabId).loadState, "error", `${tc.status} 失效项目时 Diff 标签须同步进入 error 状态`);
    assert.equal(getTab(diffTabId).diffData, null, `${tc.status} 失效项目时须同步清空已打开 Diff 详情`);
    assert.equal(getTab(diffTabId).errorMessage, tc.expected, `${tc.status} 失效项目时须同步透传错误原因至 Diff 标签`);
  }

  // 2e) 变更列表刷新失败且当前有打开 Diff 标签（且无错误正文时兜底「未能核对变更，请刷新后重试。」）
  changesMode = "ok-root1";
  await ctrl.loadChanges(target, listTabId, { fresh: true });
  await ctrl.loadDiff(target, diffTabId, { path: "a.ts", section: "unstaged" });
  changesMode = "err-empty";
  await ctrl.loadChanges(target, listTabId, { fresh: true });
  assert.equal(getTab(diffTabId).errorMessage?.includes("未能核对变更，请刷新后重试。"), true, "列表刷新失败须通知已打开 Diff 标签并带兜底文案");

  // 2f) forgetDetails（forgetProjectChangeDetails）：中止在途详情请求、清空详情、隔离迟到响应并提示「文件变更已失效，请返回列表。」
  assert.equal(typeof ctrl.forgetProjectChangeDetails, "function", "readerController 必须提供 forgetProjectChangeDetails");
  changesMode = "hold-diff";
  const inFlightDiff = ctrl.loadDiff(target, diffTabId, { path: "a.ts", section: "unstaged" }, { fresh: true });
  assert.ok(holdDiffResolve, "在途 Diff 请求必须已进入 /api/workspace/change");
  ctrl.forgetProjectChangeDetails(target);
  const inFlightResult = await inFlightDiff;
  assert.equal(inFlightResult, null, "被中止的在途 Diff 请求应返回 null");
  assert.equal(diffAborted, true, "forgetProjectChangeDetails 必须中止在途 Diff 详情请求");
  // 模拟传输层在 abort 后仍迟到 resolve，验证不会覆盖已失效状态
  holdDiffResolve({ ok: true, root: "D:/repo-1", revision: rev1, path: "a.ts", section: "unstaged", kind: "text", truncated: false, diff: "+stale-late" });
  await Promise.resolve();
  assert.equal(getTab(diffTabId).loadState, "error", "迟到响应不得将已失效 Diff 标签恢复为 ready");
  assert.equal(getTab(diffTabId).diffData, null, "forgetProjectChangeDetails 必须清空已打开 Diff 详情且拦截迟到响应");
  assert.equal(getTab(diffTabId).errorMessage, "文件变更已失效，请返回列表。", "默认失效提示必须为「文件变更已失效，请返回列表。」");
  unsub();
  ctrl.dispose();
});

// ---------------- LPK-reader-06 逻辑对齐行为回归测试（LP-0763 / LP-0773 / LP-0810） ----------------

// 覆盖旧实现：assets/harness/session-files.js:1379-1495,1613-1636,1794,1804
test("LP-0763: 工作区文件/目录读取未选目标提示、超时/网络/HTTP/格式/409与notModified缓存失效、401/403清缓存、有缓存目录刷新失败降级展示与重试及搜索元信息", async () => {
  const store = createReaderStore({ storage: null });
  const scope = "thread:lp-0763";
  store.getState().setActiveSessionScope(scope);
  const target = { scopeKey: scope, threadId: "lp-0763" };
  const notices = [];
  const unauthorizedErrors = [];
  let mode = "ok";
  let requestCount = 0;

  const ctrl = createReaderController({
    readerStore: store,
    filesTimeoutMs: 25,
    onNotice: (msg, isErr) => notices.push({ msg, isErr }),
    transport: {
      onUnauthorized: err => unauthorizedErrors.push(err),
      request: async (endpoint, opts) => {
        requestCount += 1;
        if (endpoint === "/api/workspace/files") {
          if (mode === "ok") {
            return {
              ok: true,
              root: "D:/repo",
              path: "",
              revision: "a".repeat(64),
              truncated: false,
              files: [{ name: "README.md", path: "README.md", kind: "file", size: 120 }],
            };
          }
          if (mode === "timeout") {
            return await new Promise((_resolve, reject) => {
              opts.signal?.addEventListener("abort", () => reject(opts.signal.reason ?? new DOMException("读取超时", "TimeoutError")), { once: true });
            });
          }
          if (mode === "network") {
            throw new TypeError("Failed to fetch");
          }
          if (mode === "http-502-empty") {
            throw Object.assign(new Error(""), { status: 502, code: 502 });
          }
          if (mode === "bad-format-files") {
            return { ok: true, root: "D:/repo", path: "", revision: "b".repeat(64), truncated: false, files: "invalid" };
          }
          if (mode === "not-modified-mismatch") {
            return { ok: true, notModified: true, root: "D:/repo-other", revision: "c".repeat(64) };
          }
          if (mode === "err-401") {
            throw Object.assign(new Error("未授权"), { status: 401, code: 401 });
          }
          if (mode === "err-403") {
            throw Object.assign(new Error("无权访问目录"), { status: 403, code: 403 });
          }
          if (mode === "err-500") {
            throw Object.assign(new Error("服务端忙"), { status: 500, code: 500 });
          }
        }
        if (endpoint === "/api/workspace/preview" || endpoint === "/api/workspace/file") {
          if (mode === "bad-format-file-text") {
            return { ok: true, root: "D:/repo", path: "README.md", revision: "d".repeat(64), truncated: false, kind: "text", text: 12345 };
          }
          if (mode === "err-409-empty") {
            throw Object.assign(new Error(""), { status: 409, code: 409 });
          }
          return {
            ok: true,
            root: "D:/repo",
            path: "README.md",
            revision: "e".repeat(64),
            truncated: false,
            kind: "text",
            text: "hello",
            size: 5,
          };
        }
        throw new Error(`unexpected ${endpoint}`);
      },
      action: async () => ({}),
    },
  });

  const getTab = id => store.getState().sessions[scope]?.tabs.find(t => t.id === id);

  // 1) 未选择会话且新建未选项目 -> 提示「请先选择已有会话，或为新建会话选择项目。」
  await ctrl.loadDirectory({}, "missing-dir-tab");
  assert.equal(notices.at(-1)?.msg, "请先选择已有会话，或为新建会话选择项目。", "无有效目标调用 loadDirectory 须提示明确中文引导");
  await ctrl.loadFile({}, "missing-file-tab", "README.md");
  assert.equal(notices.at(-1)?.msg, "请先选择已有会话，或为新建会话选择项目。", "无有效目标调用 loadFile 须提示明确中文引导");
  await assert.rejects(
    () => ctrl.searchProjectFiles({}, "foo"),
    /请先选择已有会话，或为新建会话选择项目。/,
    "无有效目标调用 searchProjectFiles 须抛出明确中文引导",
  );

  // 2) 先成功加载目录列表建立缓存
  const filesTabId = await ctrl.openFilesTab(target);
  assert.ok(filesTabId);
  assert.equal(getTab(filesTabId).filesData.length, 1);

  // 3) 已有缓存列表时刷新失败（500 / 超时 / 网络错误 / HTTP 空消息 / 非法格式 / notModified 失配）：
  //    非 401/403/404/409/422 须保留上次 filesData，并标「正在显示上次内容：...」
  mode = "timeout";
  await ctrl.loadDirectory(target, filesTabId, "");
  assert.equal(getTab(filesTabId).loadState, "ready", "有缓存时超时失败须保留上次目录列表展示态");
  assert.equal(getTab(filesTabId).filesData.length, 1, "有缓存时超时失败不得清空上次目录列表");
  assert.equal(
    getTab(filesTabId).errorMessage,
    "正在显示上次内容：读取超时，请检查远程连接后重试。",
    "超时须映射为「读取超时，请检查远程连接后重试。」并加缓存降级前缀",
  );

  mode = "network";
  await ctrl.loadDirectory(target, filesTabId, "");
  assert.equal(getTab(filesTabId).errorMessage, "正在显示上次内容：无法连接电脑端服务，请重试。", "网络失败须映射为「无法连接电脑端服务，请重试。」");

  mode = "http-502-empty";
  await ctrl.loadDirectory(target, filesTabId, "");
  assert.equal(getTab(filesTabId).errorMessage, "正在显示上次内容：读取失败（HTTP 502）", "空消息 HTTP 错误须兜底为「读取失败（HTTP {status}）」");

  mode = "bad-format-files";
  await ctrl.loadDirectory(target, filesTabId, "");
  assert.equal(getTab(filesTabId).errorMessage, "正在显示上次内容：文件响应格式无效", "非法目录响应须报「文件响应格式无效」");

  mode = "not-modified-mismatch";
  await ctrl.loadDirectory(target, filesTabId, "");
  assert.equal(getTab(filesTabId).errorMessage, "正在显示上次内容：文件缓存已失效，请重新打开", "notModified 缓存不匹配须报「文件缓存已失效，请重新打开」");

  // 4) 403 清空上次列表与缓存；401 清空缓存与列表并回调 onUnauthorized
  mode = "err-403";
  await ctrl.loadDirectory(target, filesTabId, "");
  assert.equal(getTab(filesTabId).loadState, "error", "403 须进入错误态");
  assert.equal(getTab(filesTabId).filesData.length, 0, "403 须清空上次目录列表");

  mode = "ok";
  await ctrl.loadDirectory(target, filesTabId, "");
  assert.equal(getTab(filesTabId).filesData.length, 1);

  mode = "err-401";
  await ctrl.loadDirectory(target, filesTabId, "");
  assert.equal(getTab(filesTabId).loadState, "error", "401 须进入错误态");
  assert.equal(getTab(filesTabId).filesData.length, 0, "401 须清空上次目录列表");
  assert.equal(unauthorizedErrors.length, 1, "401 必须触发 transport.onUnauthorized");

  // 5) 单文件读取响应格式校验与非增量 409 提示
  mode = "bad-format-file-text";
  const fileTabId = await ctrl.openFileTab(target, "README.md");
  assert.equal(getTab(fileTabId).errorMessage, "文件响应格式无效", "非法文本文件响应须报「文件响应格式无效」");

  mode = "err-409-empty";
  await ctrl.loadFile(target, fileTabId, "README.md");
  assert.equal(getTab(fileTabId).errorMessage, "文件缓存已失效，请重新打开", "非增量 409 无消息须提示「文件缓存已失效，请重新打开」");

  // 6) FilesTreeView 视图层：有缓存目录刷新失败时必须标红显示「正在显示上次内容：...」+「重试」按钮，且搜索空态显示「没有匹配的文件。」
  const tag = name => Object.assign(props => ({ type: name, props }), { displayName: name });
  const filesHost = await mountTsxComponent("ReaderListViews.tsx", "FilesTreeView", {
    SearchInput: tag("SearchInput"),
    ...changesModelsMod,
    ...readerControllerMod,
  });
  let retryClicked = 0;
  const cachedErrorView = filesHost.render({
    tab: {
      id: "files-cached-err",
      kind: "files",
      scopeKey: scope,
      dedupeKey: `files::${scope}`,
      title: "文件",
      path: "",
      scrollTop: 0,
      viewMode: "source",
      wrapLines: false,
      filterQuery: "",
      expandedDirs: [],
      loadState: "ready",
      errorMessage: "正在显示上次内容：服务端忙",
      filesData: [{ path: "README.md", name: "README.md", isDirectory: false, kind: "file", size: 120 }],
      filesMeta: { root: "D:/repo", path: "" },
      createdAt: 1,
      lastActiveAt: 1,
    },
    onFilterChange() {},
    onToggleDir() {},
    onOpenFile() {},
    onOpenHtmlPreview() {},
    onRefresh: () => {
      retryClicked += 1;
    },
    onScrollTopChange() {},
  });
  assert.equal(cachedErrorView.text.includes("正在显示上次内容：服务端忙"), true, "已有列表缓存刷新出错时必须在界面展示「正在显示上次内容：...」");
  const retryBtn = cachedErrorView.nodes.find(n => n.type?.displayName === "Button" && String(n.props?.children ?? "").includes("重试"));
  assert.ok(retryBtn, "已有列表缓存刷新出错时必须展示「重试」按钮");
  retryBtn.props.onClick?.();
  assert.equal(retryClicked, 1, "点击缓存降级告警中的「重试」按钮须触发 onRefresh");

  const emptySearchView = filesHost.render({
    tab: {
      id: "files-empty-search",
      kind: "files",
      scopeKey: scope,
      dedupeKey: `files::${scope}`,
      title: "文件",
      path: "",
      scrollTop: 0,
      viewMode: "source",
      wrapLines: false,
      filterQuery: "no-such-file-xyz",
      expandedDirs: [],
      loadState: "ready",
      errorMessage: null,
      filesData: [{ path: "README.md", name: "README.md", isDirectory: false, kind: "file", size: 120 }],
      filesMeta: { root: "D:/repo", path: "" },
      createdAt: 1,
      lastActiveAt: 1,
    },
    onFilterChange() {},
    onToggleDir() {},
    onOpenFile() {},
    onOpenHtmlPreview() {},
    onScrollTopChange() {},
  });
  assert.equal(emptySearchView.text.includes("没有匹配的文件。"), true, "项目文件搜索无匹配时须展示「没有匹配的文件。」");
  assert.ok(requestCount > 0);
  ctrl.dispose();
});

// 搬运旧用例：ref/scripts/workspace-tabs.test.mjs::[W5-4 回归] / [Fix-2 / P1-6 & P2-3 回归] / [Fix2-2 / P1-3] / [Fix2-2 / P1-4 & P2-7] / [StructFix-3 / 用例 1 & 2]
test("LP-0773: openChange 多仓前缀剥离、桌面并发双击临时标签防残留与已确认不误关，及移动端 165ms 退场/popstate 重进/mobileOverride 防复活防反杀", async () => {
  const store = createReaderStore({ storage: null });
  const scope = "thread:lp-0773-main";
  store.getState().setActiveSessionScope(scope);
  const target = { scopeKey: scope, threadId: "lp-0773-main" };
  const revA = "1".repeat(64);
  const revB = "2".repeat(64);

  let holdList = false;
  let ignoreAbort = false;
  let currentFiles = [
    { path: "src/app.js", section: "unstaged", status: "M", repository: "packages/sub" },
    { path: "src/staged-only.js", section: "staged", status: "M", repository: "" },
  ];
  let currentRepos = [
    { path: "", root: "D:/repo" },
    { path: "packages/sub", root: "D:/repo/packages/sub" },
  ];
  const deferredLists = [];
  const changeRequests = [];
  const listRequestBodies = [];

  const ctrl = createReaderController({
    readerStore: store,
    transport: {
      request: async (endpoint, opts) => {
        if (endpoint === "/api/workspace/changes") {
          listRequestBodies.push(opts.body);
          const buildResp = (files = currentFiles, rev = revA) => ({
            ok: true,
            root: "D:/repo",
            revision: rev,
            truncated: false,
            repositories: currentRepos,
            files,
          });
          if (!holdList) return buildResp();
          return await new Promise((resolve, reject) => {
            const entry = {
              signal: opts.signal,
              body: opts.body,
              resolve: (files = currentFiles, rev = revA) => resolve(buildResp(files, rev)),
              reject,
            };
            deferredLists.push(entry);
            if (!ignoreAbort) {
              opts.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
            }
          });
        }
        if (endpoint === "/api/workspace/change") {
          changeRequests.push(opts.body);
          return {
            ok: true,
            root: "D:/repo",
            revision: revA,
            path: opts.body.path,
            section: opts.body.section,
            repository: opts.body.repository || "",
            kind: "text",
            truncated: false,
            diff: `+${opts.body.section}:${opts.body.path}`,
          };
        }
        throw new Error(`unexpected ${endpoint}`);
      },
      action: async () => ({}),
    },
  });

  const getTabs = () => store.getState().sessions[scope]?.tabs ?? [];

  // 1) 多仓剥离 repository/ 前缀 + 跨分区回退 + 无差异关闭临时标签返回 false
  const repoPrefixedOk = await ctrl.openChange(target, { path: "packages/sub/src/app.js", section: "unstaged", repository: "packages/sub/" });
  assert.equal(repoPrefixedOk, true, "openChange 必须自动剥离 repository/ 前缀后命中子仓库变更并返回 true");
  assert.equal(changeRequests.at(-1)?.path, "src/app.js", "发往 /api/workspace/change 的路径必须已剥离 repository/ 前缀");
  assert.equal(changeRequests.at(-1)?.repository, "packages/sub");

  const fallbackOk = await ctrl.openChange(target, { path: "src/staged-only.js", section: "unstaged" });
  assert.equal(fallbackOk, true, "跨分区回退命中 staged 变更须返回 true");
  assert.equal(changeRequests.at(-1)?.section, "staged");

  const countBeforeMissing = changeRequests.length;
  const missingOk = await ctrl.openChange(target, { path: "src/no-diff.js", section: "unstaged" });
  assert.equal(missingOk, false, "全部分区无差异须返回 false 供降级打开文件");
  assert.equal(changeRequests.length, countBeforeMissing, "无差异不得发起 /api/workspace/change 请求");
  assert.equal(
    getTabs().some(t => t.path === "src/no-diff.js"),
    false,
    "无差异临时标签须自动关闭",
  );

  // 2) [Fix2-2 / P1-3] 桌面端并发双击「已无差异」新变更文件：不得因第二次复用临时标签而残留空标签；
  //    已确认命中的标签后续无差异时不得误关既有标签。
  holdList = true;
  currentFiles = [];
  const click1 = ctrl.openChange(target, { path: "src/gone.js", section: "unstaged" });
  assert.equal(deferredLists.length, 1);
  assert.equal(getTabs().filter(t => t.path === "src/gone.js").length, 1, "首次双击应新建临时变更标签");

  const click2 = ctrl.openChange(target, { path: "src/gone.js", section: "unstaged" });
  assert.equal(deferredLists.length, 2);
  assert.equal(deferredLists[0].signal?.aborted, true, "第二次双击同文件应中止第一次请求");
  assert.equal(await click1, false, "被新点击取代的旧 openChange 须返回 false");
  assert.equal(getTabs().filter(t => t.path === "src/gone.js").length, 1, "旧请求返回 false 绝不能提前销毁请求 2 正在加载的标签");
  assert.equal(getTabs().find(t => t.path === "src/gone.js")?.loadState, "loading", "请求 2 的加载骨架状态必须保持");

  deferredLists[1].resolve([], revA);
  assert.equal(await click2, false, "请求 2 确认无差异须返回 false");
  assert.equal(
    getTabs().some(t => t.path === "src/gone.js"),
    false,
    "并发双击已无差异新变更文件后必须关闭临时标签，绝不残留空标签",
  );

  // 已确认命中真实差异的标签清除 provisional 标记，后续再无差异时不误关
  const confirmedFiles = [{ path: "src/confirmed.js", section: "unstaged", status: "M", repository: "" }];
  currentFiles = confirmedFiles;
  const confirmedOpen = ctrl.openChange(target, { path: "src/confirmed.js", section: "unstaged" });
  deferredLists.at(-1).resolve(confirmedFiles, revA);
  assert.equal(await confirmedOpen, true, "命中真实差异须返回 true 并清除 provisional 标记");
  assert.equal(
    getTabs().some(t => t.path === "src/confirmed.js"),
    true,
  );

  currentFiles = [];
  const reopenClean = ctrl.openChange(target, { path: "src/confirmed.js", section: "unstaged" });
  deferredLists.at(-1).resolve([], revB);
  assert.equal(await reopenClean, false);
  assert.equal(
    getTabs().some(t => t.path === "src/confirmed.js"),
    true,
    "已确认存在过的既有变更标签在后续无差异时不得被误关",
  );

  // 3) [StructFix-3 / P1-4 & P2-7] 移动端 165ms 退场协调：onOverlayExitStart / onOverlayReenter / onOverlayChange 与 mobileOverride 防泄漏、防复活、防反杀
  assert.ok(ctrl.mobileOverlay, "readerController 必须暴露 mobileOverlay 移动端覆盖层协调器");
  ctrl.mobileOverlay.setBaseContext({ threadId: "lp-0773-main" });
  ignoreAbort = true;
  const mobileScope = scope;
  store.getState().setPanelOpen(true, mobileScope);

  // 3a) 发起跨项目移动端 openChange 并挂起于列表请求
  const crossOpen = ctrl.openChange(
    { scopeKey: mobileScope, threadId: "lp-0773-main", sourceProjectId: "proj-cross-99" },
    { path: "src/cross-exit.js", section: "unstaged" },
    { singleInstance: true },
  );
  const crossDeferred = deferredLists.at(-1);
  assert.equal(listRequestBodies.at(-1)?.projectId, "proj-cross-99", "跨项目 openChange 须携带跨项目 projectId");
  assert.equal(ctrl.mobileOverlay.resolveContext({ threadId: "lp-0773-main" }).projectId, "proj-cross-99", "加载期间跨项目 mobileOverride 须生效");

  // 3b) 挂起期间触发逻辑关闭 onOverlayExitStart（模拟 165ms 退场动画开始，尚未完成）
  ctrl.mobileOverlay.onOverlayExitStart();
  assert.equal(
    ctrl.mobileOverlay.resolveContext({ threadId: "lp-0773-main" }).projectId,
    "proj-cross-99",
    "165ms 退场动画播放期间不得提前清空 mobileOverride，防止退场画面闪变标题/内容",
  );

  // 3c) 退场期内浏览器 popstate 指向已过期的跨项目路由 -> 必须返回 rejected 拒绝复活
  const rejectedResult = ctrl.mobileOverlay.onOverlayReenter(base => base.projectId === "proj-cross-99");
  assert.equal(rejectedResult, "rejected", "165ms 退场期内指向过期跨项目路由的 popstate 必须拒绝复活");
  assert.equal(ctrl.mobileOverlay.resolveContext({ threadId: "lp-0773-main" }).projectId, "proj-cross-99", "拒绝过期路由后仍保持退场期上下文直至动画完成");

  // 3d) 退场期内浏览器 popstate 指向基础主会话路由 -> 返回 cleared、清零过期 mobileOverride 并推进代次
  const clearedResult = ctrl.mobileOverlay.onOverlayReenter(base => base.threadId === "lp-0773-main");
  assert.equal(clearedResult, "cleared", "165ms 退场期内指向基础主会话路由的 popstate 必须清零过期 mobileOverride 并放行");
  assert.equal(ctrl.mobileOverlay.resolveContext({ threadId: "lp-0773-main" }).threadId, "lp-0773-main", "重进后须恢复主会话 threadId");
  assert.equal(ctrl.mobileOverlay.resolveContext({ threadId: "lp-0773-main" }).projectId || "", "", "重进后不得残留跨项目 projectId");

  // 3e) 旧跨项目迟到回包返回空列表 -> 绝不得反杀重进后的主会话覆盖层
  store.getState().setPanelOpen(true, mobileScope);
  crossDeferred.resolve([], revB);
  assert.equal(await crossOpen, false, "被返回/重进中断的旧跨项目 openChange 须返回 false");
  assert.equal(store.getState().sessions[mobileScope].open, true, "旧跨项目 openChange 迟到返回 false 绝不能反杀关闭重进后的主会话页面");

  // 3f) 165ms 退场自然完成路径：onOverlayChange(false) 清零 mobileOverride 并推进代次
  const crossOpen2 = ctrl.openChange(
    { scopeKey: mobileScope, threadId: "lp-0773-main", sourceProjectId: "proj-cross-finish" },
    { path: "src/cross-finish.js", section: "unstaged" },
    { singleInstance: true },
  );
  const crossDeferred2 = deferredLists.at(-1);
  ctrl.mobileOverlay.onOverlayExitStart();
  ctrl.mobileOverlay.onOverlayChange(false);
  assert.equal(ctrl.mobileOverlay.resolveContext({ threadId: "lp-0773-main" }).threadId, "lp-0773-main", "165ms 退场完成后须清零 mobileOverride 恢复主会话");
  assert.equal(ctrl.mobileOverlay.resolveContext({ threadId: "lp-0773-main" }).projectId || "", "");
  store.getState().setPanelOpen(true, mobileScope);
  crossDeferred2.resolve([], revB);
  assert.equal(await crossOpen2, false);
  assert.equal(store.getState().sessions[mobileScope].open, true, "onOverlayChange(false) 推进代次后旧迟到请求不得反杀新开页面");

  // 3g) MobileReaderOverlay 组件退场周期验证：open true -> false 同步调 onOverlayExitStart，退场期间保留快照，165ms 后调 onOverlayChange(false)
  const overlayEvents = [];
  const overlayTimers = [];
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const overlayHost = await mountTsxComponent("MobileReaderOverlay.tsx", "MobileReaderOverlay", {
    RemoteBackgroundMirrorLayer: Object.assign(props => ({ type: "RemoteBackgroundMirrorLayer", props }), { displayName: "RemoteBackgroundMirrorLayer" }),
    QuoteSelectionToolbar: Object.assign(props => ({ type: "QuoteSelectionToolbar", props }), { displayName: "QuoteSelectionToolbar" }),
    formatSubagentsSummaryLabel: () => "",
    resolveMobileReaderBackLabel: () => "返回",
    shouldShowMobileReaderQuoteDock: () => false,
    MOBILE_SCREEN_EXIT_MS: 165,
    ...readerControllerMod,
  });
  const sampleTab = {
    id: "mob-tab-1",
    kind: "changes",
    scopeKey: mobileScope,
    dedupeKey: `changes::${mobileScope}`,
    title: "变更",
    path: "",
    scrollTop: 0,
    viewMode: "source",
    wrapLines: false,
    filterQuery: "",
    expandedDirs: [],
    loadState: "ready",
    errorMessage: null,
    createdAt: 1,
    lastActiveAt: 1,
  };
  try {
    globalThis.setTimeout = (fn, delay) => {
      const id = overlayTimers.length + 1;
      overlayTimers.push({ id, fn, delay, cleared: false });
      return id;
    };
    globalThis.clearTimeout = id => {
      const hit = overlayTimers.find(item => item.id === id);
      if (hit) hit.cleared = true;
    };
    const baseOverlayProps = {
      scopeKey: mobileScope,
      activeTab: sampleTab,
      parentListTab: null,
      onBack() {},
      renderTab: () => null,
      renderHtmlPreview: () => null,
      onOverlayExitStart: () => overlayEvents.push("exit-start"),
      onOverlayChange: active => overlayEvents.push(`change:${active}`),
    };
    overlayHost.render({ ...baseOverlayProps, open: true });
    overlayHost.render({ ...baseOverlayProps, open: false, activeTab: null });
    assert.equal(overlayEvents.includes("exit-start"), true, "MobileReaderOverlay open true->false 必须同步触发 onOverlayExitStart");
    assert.equal(overlayEvents.includes("change:false"), false, "165ms 视觉退场未结束前不得提前触发 onOverlayChange(false)");
    const exitTimer = overlayTimers.find(t => !t.cleared && t.delay === 165);
    assert.ok(exitTimer, "MobileReaderOverlay 必须调度 165ms 视觉退场收尾定时器");
    exitTimer.fn();
    assert.equal(overlayEvents.at(-1), "change:false", "165ms 视觉退场结束后必须触发 onOverlayChange(false)");
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }

  ctrl.dispose();
});

// 覆盖旧实现：assets/harness/ui/dom.js:98-191 + assets/harness/session-files.js:104-173,1665-1676
test("LP-0810: 统一长按指针手势内核（消除 useLongPressContextMenu 重复实现），完整恢复 pen/touch 支持、滚动取消、hidden/inert 拦截、pointerup 阻断传播与 1200ms 一次性点击抑制", async () => {
  // 1) 确认 useReaderHooks.ts 已移除残缺的 TouchEvent 第二套实现 useLongPressContextMenu
  const hooksSrc = readFileSync(path.join(READER_SRC_DIR, "useReaderHooks.ts"), "utf8");
  assert.doesNotMatch(hooksSrc, /\buseLongPressContextMenu\b/, "useReaderHooks.ts 必须删除重复且残缺的 TouchEvent 实现 useLongPressContextMenu");

  // 2) markdown.ts 导出统一长按指针内核 createLongPressPointerController 与 bindLongPressPointerGesture
  const markdownMod = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/markdown.ts");
  assert.equal(typeof markdownMod.createLongPressPointerController, "function", "markdown.ts 必须导出统一长按指针内核 createLongPressPointerController");
  assert.equal(typeof markdownMod.bindLongPressPointerGesture, "function", "markdown.ts 必须保留 bindLongPressPointerGesture");

  // 3) createWorkspaceRowContextGesture 复用同一长按内核并补齐全部旧分支
  const listeners = new Map();
  const prevWindow = globalThis.window;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origDateNow = Date.now;
  let now = 10_000;
  const timers = [];

  globalThis.window = {
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, opts });
      opts?.signal?.addEventListener?.(
        "abort",
        () => {
          const arr = listeners.get(type) ?? [];
          listeners.set(
            type,
            arr.filter(item => item.fn !== fn),
          );
        },
        { once: true },
      );
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type) ?? [];
      listeners.set(
        type,
        arr.filter(item => item.fn !== fn),
      );
    },
  };
  Date.now = () => now;
  globalThis.setTimeout = (fn, delay) => {
    const id = timers.length + 1;
    timers.push({ id, fn, delay, cleared: false });
    return id;
  };
  globalThis.clearTimeout = id => {
    const hit = timers.find(item => item.id === id);
    if (hit) hit.cleared = true;
  };

  try {
    const openedMenus = [];
    const gesture = readerControllerMod.createWorkspaceRowContextGesture({
      onItemContextMenu: (ev, target) => openedMenus.push({ ev, target }),
    });
    const rowTarget = { kind: "file", path: "src/index.ts" };

    // 3a) [hidden] / [inert] 祖先拦截：长按到期时元素被隐藏或置 inert，禁止弹出右键菜单
    const hiddenEl = {
      isConnected: true,
      closest: sel => (sel === "[hidden]" ? {} : null),
    };
    gesture.onPointerDown(
      { button: 0, isPrimary: true, pointerType: "pen", pointerId: 1, clientX: 20, clientY: 30, currentTarget: hiddenEl },
      rowTarget,
      false,
    );
    assert.equal(timers.at(-1)?.delay, 500, "pen 指针长按须启动 500ms 定时器");
    timers.at(-1).fn();
    assert.equal(openedMenus.length, 0, "元素位于 [hidden] 祖先内时 canOpen 必须阻止长按弹出菜单");

    const inertEl = {
      isConnected: true,
      closest: sel => (sel === "[inert]" ? {} : null),
    };
    gesture.onPointerDown(
      { button: 0, isPrimary: true, pointerType: "touch", pointerId: 2, clientX: 20, clientY: 30, currentTarget: inertEl },
      rowTarget,
      false,
    );
    timers.at(-1).fn();
    assert.equal(openedMenus.length, 0, "元素位于 [inert] 祖先内时 canOpen 必须阻止长按弹出菜单");

    // 3b) 滚动取消：长按尚未触发时发生捕获期 scroll，立即取消定时器且不抑制后续点击
    const activeEl = { isConnected: true, closest: () => null };
    gesture.onPointerDown(
      { button: 0, isPrimary: true, pointerType: "touch", pointerId: 3, clientX: 20, clientY: 30, currentTarget: activeEl },
      rowTarget,
      false,
    );
    const scrollTimer = timers.at(-1);
    for (const item of [...(listeners.get("scroll") ?? [])]) item.fn();
    assert.equal(scrollTimer.cleared, true, "页面滚动必须立即取消待触发的长按定时器");
    assert.equal(gesture.shouldSuppressClick(rowTarget), false, "滚动取消不得误抑制后续正常点击");

    // 3c) 正常 500ms 长按触发 -> pointerup 须阻断默认与 stopImmediatePropagation -> 1200ms 抑制且消费一次即清空
    gesture.onPointerDown(
      { button: 0, isPrimary: true, pointerType: "pen", pointerId: 4, clientX: 40, clientY: 50, currentTarget: activeEl },
      rowTarget,
      false,
    );
    now += 500;
    timers.at(-1).fn();
    assert.equal(openedMenus.length, 1, "pen 指针 500ms 长按须触发上下文菜单");

    let defaultPrevented = false;
    let immediateStopped = false;
    gesture.onPointerUp({
      pointerId: 4,
      preventDefault: () => {
        defaultPrevented = true;
      },
      stopPropagation: () => {},
      stopImmediatePropagation: () => {
        immediateStopped = true;
      },
    });
    assert.equal(defaultPrevented, true, "长按已打开后 pointerup 须调用 preventDefault");
    assert.equal(immediateStopped, true, "长按已打开后 pointerup 须调用 stopImmediatePropagation 阻断同级监听");

    // 1200ms 内首次合成 click 被抑制并立即消费（删除抑制键，避免连续第二次主动操作被多余拦截）
    now += 600;
    assert.equal(gesture.shouldSuppressClick(rowTarget), true, "长按松手后 1200ms 内首次合成 click 必须被抑制");
    assert.equal(gesture.shouldSuppressClick(rowTarget), false, "合成 click 消费一次抑制标记后必须清除，不得持续拦截后续点击");

    // 3d) 再次长按触发后，新的主动 pointerdown 立即清除旧抑制时间戳
    gesture.onPointerDown(
      { button: 0, isPrimary: true, pointerType: "touch", pointerId: 5, clientX: 40, clientY: 50, currentTarget: activeEl },
      rowTarget,
      false,
    );
    now += 500;
    timers.at(-1).fn();
    gesture.onPointerUp({ pointerId: 5, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
    // 新的主动点击先发 pointerdown，立即清除旧抑制
    gesture.onPointerDown(
      { button: 0, isPrimary: true, pointerType: "touch", pointerId: 6, clientX: 40, clientY: 50, currentTarget: activeEl },
      rowTarget,
      false,
    );
    gesture.onPointerUp({ pointerId: 6, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
    assert.equal(gesture.shouldSuppressClick(rowTarget), false, "新的主动 pointerdown 必须清除旧抑制时间戳");

    gesture.dispose();
  } finally {
    globalThis.window = prevWindow;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    Date.now = origDateNow;
  }
});

// LP-0332：搬运旧用例 scripts/harness-ui-state/03-files-subagents-filters.case.mjs:477-570,1489-1567
test("LP-0332: 表格原始行高/自动换行增高/紧凑整表列宽与合并分摊翻页不跳变，及子智能体后台刷新失败同步标签 stale", async () => {
  const readerModelsMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerModels.ts");
  const { validRichFilePreview } = readerModelsMod;

  // 1) 搬运 03-files-subagents-filters.case.mjs:477-532：原始布局文件行高、自动换行允许增高、紧凑布局解除固定高度与非法行高拒绝
  const sheetValue = {
    kind: "spreadsheet",
    sheets: [
      {
        name: "尺寸",
        columnCount: 2,
        columnWidths: [480, 200],
        defaultRowHeight: 24,
        truncated: false,
        rows: [
          { number: 1, height: 80, cells: ["短", "一行\n第二行"] },
          { number: 2, cells: ["末行", "值"] },
        ],
      },
    ],
  };
  assert.equal(validRichFilePreview(sheetValue), true);

  const previewBindings = {
    buildArchiveTree: () => [],
    formatCompressionRatio: () => "",
    isSafeImageSourceUrl: () => true,
  };
  const sheetHost = await mountTsxComponent("RichFilePreviewers.tsx", "SpreadsheetPreviewer", previewBindings);
  const fixedView = sheetHost.render({
    fileData: { path: "sizes.xlsx", text: "", spreadsheet: { sheets: sheetValue.sheets } },
    layout: "original",
    wrapLines: false,
  });
  const fixedCells = fixedView.nodes.filter(n => typeof n.props?.className === "string" && n.props.className.includes("session-files-cell-content"));
  assert.equal(fixedCells[0]?.props?.style?.height, "79px", "原始布局首行单元格须应用文件行高 80-1=79px");
  assert.equal(fixedCells[2]?.props?.style?.height, "23px", "原始布局次行单元格须回退 defaultRowHeight 24-1=23px");
  assert.equal(fixedView.nodes.find(n => n.type === "td")?.props?.style?.whiteSpace, "pre");

  const wrappedView = sheetHost.render({
    fileData: { path: "sizes.xlsx", text: "", spreadsheet: { sheets: sheetValue.sheets } },
    layout: "original",
    wrapLines: true,
  });
  const wrappedCell = wrappedView.nodes.find(n => typeof n.props?.className === "string" && n.props.className.includes("session-files-cell-content"));
  assert.equal(wrappedCell?.props?.style?.minHeight, "79px", "原始布局开启自动换行须改用 minHeight 允许增高");
  assert.equal(wrappedView.nodes.find(n => n.type === "td")?.props?.style?.whiteSpace, "pre-wrap");

  const compactView = sheetHost.render({
    fileData: { path: "sizes.xlsx", text: "", spreadsheet: { sheets: sheetValue.sheets } },
    layout: "compact",
    wrapLines: true,
  });
  const compactCell = compactView.nodes.find(n => typeof n.props?.className === "string" && n.props.className.includes("session-files-cell-content"));
  assert.equal(compactCell?.props?.style?.height, undefined, "紧凑布局须解除文件固定高度 height");
  assert.equal(compactCell?.props?.style?.minHeight, undefined, "紧凑布局须解除文件固定最小高度 minHeight");
  assert.equal(compactView.nodes.find(n => n.type === "table")?.props?.["data-layout"], "compact");
  const compactCols = compactView.nodes.filter(n => n.type === "col");
  assert.equal(String(compactCols[1]?.props?.style?.width || "").startsWith("clamp(48px,"), true, "紧凑布局列宽须采用 clamp(48px, ...)");

  for (const change of [
    v => (v.sheets[0].rows[0].height = 0),
    v => (v.sheets[0].rows[0].height = Infinity),
    v => (v.sheets[0].rows[0].height = "80"),
    v => (v.sheets[0].defaultRowHeight = 2049),
    v => (v.sheets[0].defaultRowHeight = -1),
  ]) {
    const invalid = structuredClone(sheetValue);
    change(invalid);
    assert.equal(validRichFilePreview(invalid), false);
  }

  // 2) 搬运 03-files-subagents-filters.case.mjs:534-570：compactSpreadsheetWidths 整表测量、合并标题等宽分摊、480px 上限与翻页不跳变
  const widthsHost = await mountTsxComponent(
    "RichFilePreviewers.tsx",
    "(typeof compactSpreadsheetWidths === 'function' ? compactSpreadsheetWidths : null)",
    previewBindings,
  );
  const compactSpreadsheetWidthsFn = widthsHost.component;
  assert.equal(typeof compactSpreadsheetWidthsFn, "function", "RichFilePreviewers.tsx 必须导出 compactSpreadsheetWidths");
  const measure = text => text.length * 10;
  const mergeRows = [
    { number: 1, cells: ["合并标题".repeat(10), "", "短"] },
    { number: 2, cells: ["A", "B", "多".repeat(100)] },
  ];
  const widths = compactSpreadsheetWidthsFn(mergeRows, 3, [], [{ startRow: 1, endRow: 1, startColumn: 0, endColumn: 1 }], measure);
  assert.equal(widths[0], widths[1], "合并标题不能只撑宽 A 列");
  assert.match(widths[0], /^clamp\(48px,calc\(/);
  assert.match(widths[2], /,480px\)$/);

  const multiPageHost = await mountTsxComponent("RichFilePreviewers.tsx", "SpreadsheetPreviewer", previewBindings);
  const multiPageProps = {
    fileData: {
      path: "paged.xlsx",
      text: "",
      spreadsheet: {
        sheets: [
          {
            name: "跨页",
            columnCount: 1,
            columnWidths: [480],
            truncated: false,
            rows: Array.from({ length: 105 }, (_, index) => ({
              number: index + 1,
              cells: [index === 104 ? "很长的末页内容".repeat(30) : "短"],
            })),
          },
        ],
      },
    },
    layout: "compact",
    wrapLines: false,
  };
  const page1View = multiPageHost.render(multiPageProps);
  const firstWidth = page1View.nodes.find(n => n.type === "table")?.props?.style?.width;
  assert.equal(typeof firstWidth, "string", "表格必须输出由整表列宽计算的 table.style.width");
  assert.match(firstWidth, /480px\)/, "整表计算必须提前包含末页长内容并封顶 480px");
  const nextBtn = page1View.nodes.find(n => n.type?.displayName === "Button" && String(n.props?.children?.join?.("") || "").includes("下一页"));
  assert.ok(nextBtn, "超过 100 行必须提供下一页按钮");
  nextBtn.props.onClick();
  const page2View = multiPageHost.render(multiPageProps);
  assert.equal(page2View.nodes.find(n => n.type === "table")?.props?.style?.width, firstWidth, "翻页后 table.style.width 不得跳变");
  assert.equal(page2View.nodes.find(n => n.type === "table")?.props?.["data-layout"], "compact");
  assert.equal(page2View.nodes.find(n => n.type === "table")?.props?.["data-wrap"], "false");
  assert.equal(page2View.text.includes("101–105 / 105 行"), true, "翻页后应进入第 2 页");

  // 3) 搬运 03-files-subagents-filters.case.mjs:1489-1567：子智能体后台刷新失败保留旧列表/loadedAtMs、标 stale 并同步已打开 subagents 标签，再次成功清除 stale
  const readerStore = readerStoreMod.createReaderStore({ storage: null });
  let tickNow = 1_000_000;
  let loadCalls = 0;
  let failLoad = false;
  const notices = [];
  const ctrl = createReaderController({
    readerStore,
    now: () => tickNow,
    onNotice: (msg, isErr) => notices.push({ msg, isErr }),
    getCapabilities: () => ({ subagents: true, sideThreads: false }),
    transport: {
      request: async path => {
        if (path === "/api/read/relatedThreads") {
          loadCalls += 1;
          if (failLoad) throw new Error("引擎暂时不可用");
          return {
            ok: true,
            threadId: "parent",
            subagentsComplete: true,
            subagents: [{ id: "child", status: "active" }],
            completedSubagents: [],
            completedSubagentCount: 0,
            sideThreads: [],
          };
        }
        return {};
      },
      action: async () => ({}),
      readReceipt: async () => ({}),
    },
  });
  const scopeKey = "thread:parent";
  readerStore.getState().setActiveSessionScope(scopeKey);
  const subTab = readerStore.getState().openTab({ kind: "subagents", title: "子智能体", dedupeKey: "subagents:parent" }, scopeKey);
  const subTabId = subTab.tab.id;

  const snap1 = await ctrl.refreshRelatedSnapshot("parent", { scopeKey, tabId: subTabId });
  assert.equal(loadCalls, 1);
  assert.equal(snap1?.subagents[0]?.id, "child");
  const initialLoadedAtMs = snap1?.loadedAtMs;

  tickNow += 3000;
  failLoad = true;
  const snapFail = await ctrl.refreshRelatedSnapshot("parent", { scopeKey, quiet: true, tabId: subTabId });
  assert.equal(loadCalls, 2);
  assert.equal(notices.length, 0, "后台刷新失败不得弹出重复通知");
  assert.equal(snapFail?.subagents[0]?.id, "child");
  assert.equal(snapFail?.subagentsComplete, false);
  assert.equal(snapFail?.subagentsStale, true);
  assert.equal(snapFail?.subagentsError, "引擎暂时不可用");
  assert.equal(snapFail?.loadedAtMs, initialLoadedAtMs, "降级快照须保留原 loadedAtMs 防计时回退");
  const subTabAfterFail = readerStore.getState().sessions[scopeKey]?.tabs.find(t => t.id === subTabId);
  assert.equal(subTabAfterFail?.subagentsData?.subagentsStale, true, "已打开的 subagents 标签须同步写入 subagentsStale=true");
  assert.equal(subTabAfterFail?.subagentsData?.subagentsComplete, false, "已打开的 subagents 标签须同步写入 subagentsComplete=false");
  assert.equal(subTabAfterFail?.subagentsData?.subagentsError, "引擎暂时不可用", "已打开的 subagents 标签须同步写入错误提示");

  failLoad = false;
  const snapRecovered = await ctrl.refreshRelatedSnapshot("parent", { scopeKey, quiet: true, tabId: subTabId });
  assert.equal(loadCalls, 3, "刷新失败后应清理在途请求以便下次立即重读");
  assert.equal(snapRecovered?.subagentsStale, undefined, "再次刷新成功后须清除 subagentsStale");
  const subTabAfterRecover = readerStore.getState().sessions[scopeKey]?.tabs.find(t => t.id === subTabId);
  assert.equal(subTabAfterRecover?.subagentsData?.subagentsStale, undefined, "恢复成功后 subagents 标签须清除 subagentsStale");
  ctrl.dispose();
});

// LP-0404：搬运 commit 5892eebad (ARCH-R22) 网络失败判定（channels.js::isNetworkFailure）至 runtimeTransport / readerController / authController
test("LP-0404: runtimeTransport、readerController 与 authController 经 isNetworkFailure 拦截 TypeError 转中文且不透出 Failed to fetch", async () => {
  const runtimeTransportMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/runtimeTransport.ts");
  const authControllerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/authController.ts");

  // 1) toRuntimeApiError 遇到 fetch TypeError 须经 isNetworkFailure 转为中文，保留 cause，不透出 Failed to fetch
  const netErr = new TypeError("Failed to fetch");
  const normalized = runtimeTransportMod.toRuntimeApiError(netErr, "读取文件失败");
  assert.equal(normalized.message, "无法连接电脑端服务，请重试。", "toRuntimeApiError 对 TypeError 须转为中文网络提示");
  assert.equal(/failed|fetch/i.test(normalized.message), false, "网络错误提示绝不得透出 Failed to fetch");
  assert.equal(normalized.cause, netErr, "toRuntimeApiError 须保留原始 TypeError 作为 cause 供下游区分文案");

  // 2) createFetchRuntimeTransport 底层 fetch 抛 TypeError 时，readerController 文件读取与变更读取各自保留 5892eebad 原有中文文案
  const failingTransport = runtimeTransportMod.createFetchRuntimeTransport({
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
  });
  await assert.rejects(
    failingTransport.request("/api/workspace/file", { method: "POST", body: { threadId: "t-net", path: "a.ts" } }),
    err => err.message === "无法连接电脑端服务，请重试。" && !/failed|fetch/i.test(err.message),
  );

  const readerStore = readerStoreMod.createReaderStore({ storage: null });
  const readerCtrl = createReaderController({
    readerStore,
    transport: failingTransport,
    getCapabilities: () => ({ workspaceFiles: true, workspaceChanges: true }),
  });
  const scopeKey = "thread:t-net";
  readerStore.getState().setActiveSessionScope(scopeKey);
  const netTarget = { scopeKey, threadId: "t-net" };
  const fileTabId = await readerCtrl.openFileTab(netTarget, "a.ts");
  const fileTab = readerStore.getState().sessions[scopeKey]?.tabs.find(t => t.id === fileTabId);
  assert.equal(fileTab?.errorMessage, "无法连接电脑端服务，请重试。", "文件读取遇到 fetch TypeError 须展示 session-files 中文网络提示");
  assert.equal(/failed|fetch/i.test(fileTab?.errorMessage || ""), false);

  assert.equal(
    readerControllerMod.formatChangesRequestError(normalized),
    "无法连接电脑端服务，请检查远程连接后重试。",
    "formatChangesRequestError 对经 toRuntimeApiError 包装的网络 TypeError 须保留 changes-store 原有中文提示",
  );
  const changesTabId = await readerCtrl.openChangesTab(netTarget);
  const changesTab = readerStore.getState().sessions[scopeKey]?.tabs.find(t => t.id === changesTabId);
  assert.equal(
    changesTab?.errorMessage,
    "读取变更失败：无法连接电脑端服务，请检查远程连接后重试。",
    "变更读取遇到 fetch TypeError 须展示 changes-store 原有中文网络提示",
  );
  assert.equal(/failed|fetch/i.test(changesTab?.errorMessage || ""), false);
  readerCtrl.dispose();

  // 3) authController 的 toApiError / bootstrap / showConnectionRecovery / 连接恢复页重试 / loginWithAccessKey 遇到 TypeError 均经 isNetworkFailure 转中文
  const apiNetErr = authControllerMod.toApiError(new TypeError("Failed to fetch"), "连接失败");
  assert.equal(apiNetErr.message, "无法连接服务，请检查网络和远程访问地址后重试。", "authController.toApiError 遇到 TypeError 须转为登录/连接中文提示");
  assert.equal(/failed|fetch/i.test(apiNetErr.message), false);

  const wrappedNetErr = authControllerMod.toApiError(normalized, "连接失败");
  assert.equal(
    wrappedNetErr.message,
    "无法连接服务，请检查网络和远程访问地址后重试。",
    "经 toRuntimeApiError 包装的 TypeError 也须识别为网络失败并转为中文连接提示",
  );

  const memStorage = () => {
    const map = new Map();
    return {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: k => map.delete(k),
    };
  };
  const auth = authControllerMod.createAuthController({
    transport: {
      requestJson: async () => {
        throw new TypeError("Failed to fetch");
      },
      isElvesClient: () => false,
    },
    clientIdStorage: memStorage(),
    sessionStorage: memStorage(),
  });
  const bootState = await auth.bootstrap();
  assert.equal(bootState.phase, "connection_error");
  assert.equal(bootState.errorMessage, "无法连接服务，请检查网络和远程访问地址后重试。", "bootstrap 遇到 TypeError 不得透出 Failed to fetch");
  assert.equal(/failed|fetch/i.test(bootState.errorMessage), false);

  // 连接恢复页重试遇到网络失败仍展示中文连接提示
  await assert.rejects(auth.connectSession());
  assert.equal(auth.getState().errorMessage, "无法连接服务，请检查网络和远程访问地址后重试。");
  assert.equal(/failed|fetch/i.test(auth.getState().errorMessage), false);

  // showConnectionRecovery 传入 TypeError 展示中文连接提示
  auth.showConnectionRecovery(new TypeError("Failed to fetch"));
  assert.equal(auth.getState().errorMessage, "无法连接服务，请检查网络和远程访问地址后重试。");

  // loginWithAccessKey 遇到经 toRuntimeApiError 包装的网络失败也展示中文连接提示
  const authWrapped = authControllerMod.createAuthController({
    transport: {
      requestJson: async () => {
        throw runtimeTransportMod.toRuntimeApiError(new TypeError("Failed to fetch"));
      },
      isElvesClient: () => false,
    },
    clientIdStorage: memStorage(),
    sessionStorage: memStorage(),
  });
  await assert.rejects(authWrapped.loginWithAccessKey("valid-key-123456"));
  assert.equal(authWrapped.getState().errorMessage, "无法连接服务，请检查网络和远程访问地址后重试。");
  assert.equal(/failed|fetch/i.test(authWrapped.getState().errorMessage), false);
  auth.dispose();
  authWrapped.dispose();
});

test("阶段 3.7-2①：变更列表 buildChangesVirtualRows 展平、ChangesListView 虚拟化窗口与 useRestoredScrollTop 隐藏态零值防护", async () => {
  const changesModelsMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/changesModels.ts");
  const buildRowsHost = await mountTsxComponent("ReaderListViews.tsx", "(typeof buildChangesVirtualRows === 'function' ? buildChangesVirtualRows : null)", {
    ...changesModelsMod,
    ...readerControllerMod,
  });
  assert.equal(typeof buildRowsHost.component, "function", "ReaderListViews.tsx 必须定义并导出 buildChangesVirtualRows");

  const multiRepoGroups = changesModelsMod.groupChangesByRepository(
    [
      { repository: "web/alpha", path: "src/a.ts", section: "staged", status: "M", additions: 3, deletions: 1 },
      { repository: "web/alpha", path: "src/b.ts", section: "unstaged", status: "A", additions: 10, deletions: 0 },
      { repository: "web/beta", path: "index.ts", section: "untracked", status: "?" },
    ],
    {
      root: "D:/workspace",
      repositories: [
        { path: "web/alpha", root: "D:/workspace/web/alpha", truncated: true, error: "git 部分失败", git: { branch: "main", detachedHead: null } },
        { path: "web/beta", root: "D:/workspace/web/beta", git: { branch: "dev", detachedHead: null } },
      ],
    },
  );
  const expandedRows = buildRowsHost.component(multiRepoGroups, "", {});
  assert.deepEqual(
    expandedRows.map(r => r.kind),
    [
      "repo-header",
      "repo-notice",
      "repo-notice",
      "section-header",
      "change-file",
      "section-header",
      "change-file",
      "repo-header",
      "section-header",
      "change-file",
    ],
    "展平序列须依次包含 repo-header / repo-notice(error+truncated) / section-header / change-file",
  );
  const collapsedRepoRows = buildRowsHost.component(multiRepoGroups, "", { [`repo:${multiRepoGroups[0].key}`]: true });
  assert.deepEqual(
    collapsedRepoRows.map(r => r.kind),
    ["repo-header", "repo-header", "section-header", "change-file"],
    "折叠仓库时仅保留该仓库 repo-header，隐藏其 notice/section/file 行",
  );

  // 150 项变更接入 useVirtualizer（initialRect: 480×720, overscan: 10），实际渲染按钮数 <= 70 且保留兼容 DOM 选择器结构
  const virtualizerCalls = [];
  const changesHost = await mountTsxComponent("ReaderListViews.tsx", "ChangesListView", {
    SearchInput: Object.assign(props => ({ type: "SearchInput", props }), { displayName: "SearchInput" }),
    ...changesModelsMod,
    ...readerControllerMod,
    useVirtualizer: opts => {
      virtualizerCalls.push(opts);
      const visibleCount = Math.min(opts.count, 32);
      return {
        getTotalSize: () => opts.count * 44,
        getVirtualItems: () =>
          Array.from({ length: visibleCount }, (_, index) => ({
            index,
            key: opts.getItemKey ? opts.getItemKey(index) : index,
            start: index * 44,
          })),
        measureElement: () => {},
        scrollToIndex: () => {},
      };
    },
  });
  const heavyEntries = Array.from({ length: 150 }, (_, idx) => ({
    repository: idx < 75 ? "web/alpha" : "web/beta",
    path: `src/module-${idx % 10}/file-${idx}.ts`,
    section: idx % 3 === 0 ? "staged" : idx % 3 === 1 ? "unstaged" : "untracked",
    status: "M",
    additions: 2,
    deletions: 1,
  }));
  const heavyView = changesHost.render({
    tab: {
      id: "changes-virtual-150",
      kind: "changes",
      scopeKey: "thread:virtual-150",
      dedupeKey: "changes::thread:virtual-150",
      title: "变更",
      path: "",
      scrollTop: 0,
      viewMode: "preview",
      wrapLines: false,
      filterQuery: "",
      expandedDirs: [],
      loadState: "ready",
      errorMessage: null,
      changesData: heavyEntries,
      changesMeta: {
        root: "D:/workspace",
        repositories: [
          { path: "web/alpha", root: "D:/workspace/web/alpha", git: { branch: "main", detachedHead: null } },
          { path: "web/beta", root: "D:/workspace/web/beta", git: { branch: "dev", detachedHead: null } },
        ],
      },
      createdAt: 1,
      lastActiveAt: 1,
    },
    onFilterChange() {},
    onOpenDiff() {},
    onScrollTopChange() {},
  });
  assert.equal(virtualizerCalls.length, 1, "ChangesListView 必须调用 useVirtualizer");
  assert.deepEqual(virtualizerCalls[0].initialRect, { width: 480, height: 720 }, "ChangesListView 虚拟器须设置 initialRect { width: 480, height: 720 }");
  assert.equal(virtualizerCalls[0].overscan, 10, "ChangesListView 虚拟器须设置 overscan: 10");
  assert.ok(virtualizerCalls[0].count > 150, "展平总行数须包含 150 文件及分组头");
  const renderedFileButtons = heavyView.nodes.filter(
    n => n.type === "button" && typeof n.props?.title === "string" && n.props?.["aria-label"]?.includes("/file-"),
  );
  assert.ok(renderedFileButtons.length > 0 && renderedFileButtons.length <= 70, `150 项变更仅应挂载窗口按钮（<=70），实际 ${renderedFileButtons.length}`);
  // 校验 repo-header 外层为 <div data-change-repo><button aria-expanded> 且 change-file 外层为 <div data-change-repo><section><button title>
  const repoDivs = heavyView.nodes.filter(n => n.type === "div" && typeof n.props?.["data-change-repo"] === "string");
  assert.ok(
    repoDivs.some(d => d.props.children?.some?.(c => c?.type === "button" && "aria-expanded" in (c.props || {}))),
    "repo-header 行须保持 <div data-change-repo><button aria-expanded> 结构兼容既有选择器",
  );
  assert.ok(
    repoDivs.some(d => d.props.children?.some?.(c => c?.type === "section" && typeof c.props?.["aria-label"] === "string")),
    "change-file 行须保持 <div data-change-repo><section aria-label> 结构兼容既有选择器",
  );

  // useRestoredScrollTop 忽略隐藏态（clientHeight === 0 或祖先 [hidden]）的 0 回写
  const scrollHookHost = await mountTsxComponent("ReaderListViewsParts.tsx", "useRestoredScrollTop", { ...changesModelsMod, ...readerControllerMod });
  const reportedScrolls = [];
  const hookRes = scrollHookHost.component("tab-scroll-guard", 120, top => reportedScrolls.push(top));
  hookRes.ref.current = { scrollTop: 0, clientHeight: 0, closest: () => null };
  hookRes.handleScroll();
  hookRes.ref.current = { scrollTop: 0, clientHeight: 400, closest: sel => (sel === "[hidden]" ? {} : null) };
  hookRes.handleScroll();
  assert.deepEqual(reportedScrolls, [], "隐藏态（clientHeight===0 或位于 [hidden] 内）触发滚动不得回写 0");
  hookRes.ref.current = { scrollTop: 240, clientHeight: 400, closest: () => null };
  hookRes.handleScroll();
  assert.deepEqual(reportedScrolls, [240], "可见态滚动必须正常上报 scrollTop");
});

test("阶段 3.7-2②：pierreDiffCache（16 槽 / 8 MiB LRU + authEpoch 清空）与 parsePierrePatchFiles / buildPierreUnifiedDiffView 缓存打通", async () => {
  const diffCacheMod = await importWorkspaceModule("apps/elves-workspace/src/engines/diff/pierreDiffCache.ts");
  const { workerRuntime } = await importWorkspaceModule("apps/elves-workspace/src/workers/runtime/workerRuntime.ts");

  assert.equal(diffCacheMod.PIERRE_DIFF_CACHE_MAX_ENTRIES, 16, "pierreDiffCache 槽位上限必须为 16");
  assert.equal(diffCacheMod.PIERRE_DIFF_CACHE_MAX_BYTES, 8 * 1024 * 1024, "pierreDiffCache 字节上限必须为 8 MiB");
  assert.equal(typeof diffCacheMod.getPierreDiffCacheStats, "function");
  assert.equal(typeof diffCacheMod.clearPierreDiffCache, "function");
  const diffIndexSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/diff/index.ts"), "utf8");
  assert.match(diffIndexSrc, /from "\.\/pierreDiffCache"/, "engines/diff/index.ts 须转出 pierreDiffCache 导出项");

  diffCacheMod.clearPierreDiffCache();
  const sampleA = buildFallbackSyntheticDiff("src/cache-a.ts", 2);
  const sampleB = sampleA.replace("旧值_0", "旧值_变更");

  // 1) 确定性 cacheKeyPrefix 传入 parsePatchFiles，命中复用 FileDiffMetadata 与 PierreUnifiedDiffView
  const parsedA1 = parsePierreFileDiff(sampleA, "src\\cache-a.ts");
  const parsedA2 = parsePierreFileDiff(sampleA, "/src/cache-a.ts");
  const parsedB = parsePierreFileDiff(sampleB, "src/cache-a.ts");
  assert.ok(parsedA1?.cacheKey && parsedA1.cacheKey.length > 0, "parsePierreFileDiff 必须生成非空 fileDiff.cacheKey 以命中 WorkerPoolManager.diffCache");
  assert.equal(parsedA1.cacheKey, parsedA2?.cacheKey, "相同内容与规范化路径须生成确定性 cacheKey");
  assert.equal(parsedA1, parsedA2, "命中 pierreDiffCache 须直接复用同一 FileDiffMetadata 实例");
  assert.notEqual(parsedA1.cacheKey, parsedB?.cacheKey, "内容变化必须生成不同 cacheKey");

  const viewA1 = buildPierreUnifiedDiffView(parsedA1);
  const viewA2 = buildPierreUnifiedDiffView(parsedA2);
  assert.equal(viewA1, viewA2, "buildPierreUnifiedDiffView 命中缓存须复用同一视图对象");

  // 2) 16 槽 LRU 驱逐（刷新首项访问序后淘汰最久未用的第 2 项）
  diffCacheMod.clearPierreDiffCache();
  const firstDiff = buildFallbackSyntheticDiff("src/lru-0.ts", 1);
  const secondDiff = buildFallbackSyntheticDiff("src/lru-1.ts", 1);
  const firstMeta = parsePierreFileDiff(firstDiff, "src/lru-0.ts");
  const secondMeta = parsePierreFileDiff(secondDiff, "src/lru-1.ts");
  for (let i = 2; i < 16; i++) {
    parsePierreFileDiff(buildFallbackSyntheticDiff(`src/lru-${i}.ts`, 1), `src/lru-${i}.ts`);
  }
  assert.equal(diffCacheMod.getPierreDiffCacheStats().entries, 16);
  // 刷新 lru-0，使 lru-1 成为最久未用
  assert.equal(parsePierreFileDiff(firstDiff, "src/lru-0.ts"), firstMeta);
  parsePierreFileDiff(buildFallbackSyntheticDiff("src/lru-16.ts", 1), "src/lru-16.ts");
  assert.equal(diffCacheMod.getPierreDiffCacheStats().entries, 16, "超出 16 槽后须按 LRU 驱逐保持 <= 16 槽");
  assert.equal(parsePierreFileDiff(firstDiff, "src/lru-0.ts"), firstMeta, "刚访问过的条目应保留在缓存中");
  assert.notEqual(parsePierreFileDiff(secondDiff, "src/lru-1.ts"), secondMeta, "最久未用条目应已被驱逐");

  // 3) 8 MiB 字节上限 LRU 驱逐（每份 ~1.5 MiB，UTF-16 估算 >= 3 MiB，写入 4 份须触发字节驱逐且总字节 <= 8 MiB）
  diffCacheMod.clearPierreDiffCache();
  const bigLine = "x".repeat(512);
  const makeLargeDiff = id => {
    const lines = [`diff --git a/big-${id}.ts b/big-${id}.ts`, `--- a/big-${id}.ts`, `+++ b/big-${id}.ts`, "@@ -0,0 +1,1600 @@"];
    for (let i = 0; i < 1600; i++) lines.push(`+const big_${id}_${i} = "${bigLine}";`);
    return `${lines.join("\n")}\n`;
  };
  const large0 = makeLargeDiff(0);
  const large0Meta = parsePierreFileDiff(large0, "big-0.ts");
  for (let i = 1; i <= 4; i++) {
    parsePierreFileDiff(makeLargeDiff(i), `big-${i}.ts`);
  }
  const byteStats = diffCacheMod.getPierreDiffCacheStats();
  assert.ok(byteStats.bytes <= 8 * 1024 * 1024, `缓存字节数须严格 <= 8 MiB，实际 ${byteStats.bytes}`);
  assert.ok(byteStats.entries < 5, `总字节超 8 MiB 时必须提前触发 LRU 驱逐，当前槽数 ${byteStats.entries}`);
  assert.notEqual(parsePierreFileDiff(large0, "big-0.ts"), large0Meta, "最早写入的大 Diff 应已被字节上限驱逐");

  // 4) authEpoch 变更（workerRuntime.reset）后所有入口立即清空缓存
  const beforeReset = parsePierreFileDiff(sampleA, "src/cache-a.ts");
  assert.ok(diffCacheMod.getPierreDiffCacheStats().entries > 0);
  workerRuntime.reset();
  const statsAfterReset = diffCacheMod.getPierreDiffCacheStats();
  assert.equal(statsAfterReset.entries, 0, "workerRuntime.reset() 后查询统计入口须立即同步清空缓存");
  assert.equal(statsAfterReset.bytes, 0, "workerRuntime.reset() 后缓存字节计数须归零");
  const afterReset = parsePierreFileDiff(sampleA, "src/cache-a.ts");
  assert.notEqual(afterReset, beforeReset, "切换授权代次后不得复用旧代次 FileDiffMetadata");
  assert.notEqual(afterReset?.cacheKey, beforeReset?.cacheKey, "切换授权代次后须生成新代次 cacheKey");
});

test("阶段 3.7-2③：DiffDetailView 按需建行表、VirtualizedDiffView 隐藏恢复滚动闭环与 pierreWorkerPool 空闲预热即归还", async () => {
  // 1) DiffDetailView 未开启搜索时不得调用 buildPierreUnifiedDiffView，开启搜索后才构建
  let buildViewCalls = 0;
  let searchOpenFlag = false;
  const diffHost = await mountTsxComponent("DiffDetailView.tsx", "DiffDetailView", {
    buildPierreUnifiedDiffView: fileDiff => {
      buildViewCalls += 1;
      return buildPierreUnifiedDiffView(fileDiff);
    },
    useScopedTabSearchEntry: () => ({
      open: searchOpenFlag,
      query: searchOpenFlag ? "newVal" : "",
      caseSensitive: false,
      wholeWord: false,
      regex: false,
      diffScope: "all",
      revealSeq: 0,
      activeIndex: 0,
    }),
  });
  const sampleDiffText = buildFallbackSyntheticDiff("src/single-pass.ts", 1);
  const diffTab = {
    id: "diff-single-pass",
    kind: "diff",
    scopeKey: "thread:single-pass",
    dedupeKey: "diff::unstaged::src/single-pass.ts",
    title: "single-pass.ts",
    path: "src/single-pass.ts",
    section: "unstaged",
    scrollTop: 0,
    viewMode: "preview",
    wrapLines: false,
    filterQuery: "",
    expandedDirs: [],
    loadState: "ready",
    errorMessage: null,
    diffData: { path: "src/single-pass.ts", section: "unstaged", kind: "text", diffText: sampleDiffText },
    createdAt: 1,
    lastActiveAt: 1,
  };
  diffHost.render({ tab: diffTab, visible: true, onToggleWrapLines() {} });
  assert.equal(buildViewCalls, 0, "未打开 Diff 搜索时 DiffDetailView 不得调用 buildPierreUnifiedDiffView");
  searchOpenFlag = true;
  diffHost.render({ tab: diffTab, visible: true, onToggleWrapLines() {} });
  assert.equal(buildViewCalls, 1, "打开 Diff 搜索时 DiffDetailView 才按需调用 buildPierreUnifiedDiffView");

  // 2) VirtualizedDiffView 隐藏态忽略 clientHeight===0 的 0 回写，切回可见时 useLayoutEffect 调 markDOMDirty + scrollTo(instant)
  const virtSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/diff/VirtualizedDiffView.tsx"), "utf8");
  const { transformWithOxc } = await import("vite");
  const virtCompiled = stripModuleSyntaxWithAst(
    (
      await transformWithOxc(virtSrc, "VirtualizedDiffView.tsx", {
        lang: "tsx",
        jsx: { runtime: "classic", pragma: "__el", pragmaFrag: "__Fr" },
      })
    ).code,
    "VirtualizedDiffView.tsx",
  ).code;
  const virtCalls = [];
  const scrollListeners = new Map();
  const fakeScroller = {
    clientHeight: 500,
    scrollTop: 0,
    scrollLeft: 0,
    closest: () => null,
    addEventListener(type, fn) {
      scrollListeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (scrollListeners.get(type) === fn) scrollListeners.delete(type);
    },
  };
  const fakeContent = { replaceChildren() {} };
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  globalThis.document = {
    documentElement: { dataset: { theme: "light" } },
    createElement: () => ({ className: "", dataset: {}, remove() {} }),
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.window = { matchMedia: () => ({ matches: false }) };
  try {
    const hookRuntime = createMiniHookBindings();
    let pendingEffects = [];
    let pendingLayoutEffects = [];
    const cleanups = [];
    class FakeVirtualizer {
      setup() {}
      cleanUp() {}
      markDOMDirty() {
        virtCalls.push({ kind: "markDOMDirty" });
      }
      scrollTo(opts) {
        virtCalls.push({ kind: "scrollTo", opts });
      }
    }
    class FakeVirtualizedFileDiff {
      setOptions() {}
      render() {}
      cleanUp() {}
      scrollToLine() {}
    }
    let diffViewBuildCount = 0;
    const bindings = {
      ...hookRuntime.hooks,
      DIFFS_TAG_NAME: "diffs-container",
      Virtualizer: FakeVirtualizer,
      VirtualizedFileDiff: FakeVirtualizedFileDiff,
      useEffect: (fn, deps) => pendingEffects.push({ fn, deps, key: `e:${pendingEffects.length}` }),
      useLayoutEffect: (fn, deps) => pendingLayoutEffects.push({ fn, deps, key: `l:${pendingLayoutEffects.length}` }),
      ELVES_PIERRE_DIFF_METRICS: {},
      buildPierreUnifiedDiffView: (...args) => {
        diffViewBuildCount += 1;
        return buildPierreUnifiedDiffView(...args);
      },
      createElvesPierreDiffOptions,
      parsePierreFileDiff,
      usePierreDiffSearchSync: () => {},
      guardPierreVirtualizerWhileHidden: (v, _getScroller) => v,
      acquirePierrePool: () => ({ ready: Promise.resolve(undefined), release() {} }),
      extractDiffSelectionQuote: () => null,
      getComposedSelectionRange: () => null,
      resolveShadowSelectionAnchor: () => null,
    };
    const keys = Object.keys(bindings);
    const VirtualizedDiffViewComp = new Function(...keys, `${virtCompiled}\nreturn VirtualizedDiffView;`)(...keys.map(k => bindings[k]));
    const prevDeps = new Map();
    const runEffectBatch = list => {
      for (const item of list) {
        const old = prevDeps.get(item.key);
        if (!old || !item.deps || old.length !== item.deps.length || item.deps.some((d, idx) => !Object.is(d, old[idx]))) {
          prevDeps.set(item.key, item.deps ? [...item.deps] : []);
          const cleanup = item.fn();
          if (typeof cleanup === "function") cleanups.push(cleanup);
        }
      }
    };
    const renderVirt = (visible, searchOpen = false) => {
      hookRuntime.resetIndices();
      pendingEffects = [];
      pendingLayoutEffects = [];
      const tree = VirtualizedDiffViewComp({ filePath: "src/single-pass.ts", diffText: sampleDiffText, visible, searchOpen });
      if (typeof tree.props.ref === "function") tree.props.ref(fakeScroller);
      const inner = tree.props.children?.[0];
      if (inner?.props?.ref) inner.props.ref.current = fakeContent;
      runEffectBatch(pendingLayoutEffects);
      runEffectBatch(pendingEffects);
    };

    renderVirt(true);
    assert.equal(diffViewBuildCount, 0, "[MUST-6] VirtualizedDiffView 未开启搜索且无选区时挂载帧不得同步调用 buildPierreUnifiedDiffView");
    await Promise.resolve();
    renderVirt(true);
    assert.equal(diffViewBuildCount, 0, "[MUST-6] Worker 池就绪渲染帧仍不得在未开搜索/无选区时构建行表");
    renderVirt(true, true);
    assert.equal(diffViewBuildCount, 1, "[MUST-6] 开启搜索时才按需惰性构建并缓存 PierreUnifiedDiffView");
    renderVirt(true, false);
    fakeScroller.clientHeight = 500;
    fakeScroller.scrollTop = 320;
    scrollListeners.get("scroll")?.();
    renderVirt(false);
    fakeScroller.clientHeight = 0;
    fakeScroller.scrollTop = 0;
    scrollListeners.get("scroll")?.();
    virtCalls.length = 0;
    fakeScroller.clientHeight = 500;
    renderVirt(true);
    assert.deepEqual(
      virtCalls,
      [{ kind: "markDOMDirty" }, { kind: "scrollTo", opts: { top: 320, behavior: "instant" } }],
      "VirtualizedDiffView 从 hidden 切回 visible 时须调 markDOMDirty() 并以 instant 恢复上次有效 scrollTop",
    );
    // scrollTop 为 0 且容器高度未变时，配合隐藏态守卫无需冗余 markDOMDirty() 或 scrollTo(0)；高度变化时才标脏重测
    fakeScroller.scrollTop = 0;
    scrollListeners.get("scroll")?.();
    renderVirt(false);
    virtCalls.length = 0;
    renderVirt(true);
    assert.deepEqual(virtCalls, [], "scrollTop=0 且同尺寸切回可见时不应触发冗余 markDOMDirty 或 scrollTo(0)");
    renderVirt(false);
    virtCalls.length = 0;
    fakeScroller.clientHeight = 640;
    renderVirt(true);
    assert.deepEqual(virtCalls, [{ kind: "markDOMDirty" }], "scrollTop=0 但容器高度变化后切回可见须调 markDOMDirty() 重测");
  } finally {
    globalThis.document = origDoc;
    globalThis.window = origWin;
  }

  // 3) pierreWorkerPool.prewarmPierrePoolOnIdle：空闲内触发并在 ready 完成后立即归还 lease（consumers === 0），不占满 highlight 预算
  const poolMod = await importWorkspaceModule("apps/elves-workspace/src/engines/diff/pierreWorkerPool.ts");
  assert.equal(typeof poolMod.prewarmPierrePoolOnIdle, "function", "pierreWorkerPool 必须导出 prewarmPierrePoolOnIdle");
  assert.equal(typeof poolMod.getPierrePoolStatus, "function", "pierreWorkerPool 必须导出 getPierrePoolStatus");

  const origWorker = globalThis.Worker;
  const origRic = globalThis.requestIdleCallback;
  const origCic = globalThis.cancelIdleCallback;
  const origRaf = globalThis.requestAnimationFrame;
  const origCaf = globalThis.cancelAnimationFrame;
  const idleQueue = [];
  const pendingRafs = new Set();
  globalThis.Worker = class FakeWorker {
    terminate() {}
    postMessage() {}
    addEventListener() {}
    removeEventListener() {}
  };
  globalThis.requestIdleCallback = cb => {
    idleQueue.push(cb);
    return idleQueue.length;
  };
  globalThis.cancelIdleCallback = () => {};
  globalThis.requestAnimationFrame = cb => {
    const id = setTimeout(() => {
      pendingRafs.delete(id);
      cb(performance.now());
    }, 0);
    pendingRafs.add(id);
    return id;
  };
  globalThis.cancelAnimationFrame = id => {
    pendingRafs.delete(id);
    clearTimeout(id);
  };
  try {
    const { workerRuntime } = await importWorkspaceModule("apps/elves-workspace/src/workers/runtime/workerRuntime.ts");
    workerRuntime.reset();
    const initialBudget = workerRuntime.budget.available;
    poolMod.prewarmPierrePoolOnIdle();
    assert.equal(idleQueue.length, 1, "prewarmPierrePoolOnIdle 须通过空闲回调延后执行，不阻塞当前帧");
    assert.equal(poolMod.getPierrePoolStatus().consumers, 0, "空闲回调尚未执行前 consumers 必须为 0");
    poolMod.prewarmPierrePoolOnIdle();
    assert.equal(idleQueue.length, 1, "重复调用 prewarmPierrePoolOnIdle 须去重防重入");
    idleQueue.shift()();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(poolMod.getPierrePoolStatus().consumers, 0, "预热完成后必须立即归还 lease 使 consumers 回到 0，严禁常驻占满 highlight 预算");
    // 模拟 highlight 任务到来触发 releaseUnusedPool，空闲池须立即让位归还全部预算
    const highlightLease = await workerRuntime.budget.acquire(1, true);
    if (highlightLease) highlightLease.release();
    workerRuntime.reset();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(workerRuntime.budget.available, initialBudget, "reset 后 Diff Worker 池预算必须完全释放归位");
  } finally {
    for (const id of pendingRafs) clearTimeout(id);
    pendingRafs.clear();
    globalThis.Worker = origWorker;
    globalThis.requestIdleCallback = origRic;
    globalThis.cancelIdleCallback = origCic;
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCaf;
  }
});

test("阶段 3.7 验收复现（M1）：ChangesListView 与 FilesTreeView 接入隐藏态虚拟化防塌缩守卫，display:none 报 0×0/0px 不清零行高与滚动偏移", async () => {
  const capturedCalls = [];
  const captureVirtualizer = opts => {
    capturedCalls.push(opts);
    return {
      getTotalSize: () => opts.count * 44,
      getVirtualItems: () => Array.from({ length: Math.min(opts.count, 10) }, (_, index) => ({ index, key: `r-${index}`, start: index * 44 })),
      measure: () => {},
      measureElement: () => {},
      scrollToIndex: () => {},
    };
  };
  const noop = () => null;
  const partsMod = (
    await loadWorkspaceTsxInNode(
      "apps/elves-workspace/src/workspace/reader/ReaderContentViewsParts.tsx",
      {
        Button: noop,
        FileIcon: noop,
        Icon: noop,
        StateBlock: noop,
        StateStage: noop,
        cn: (...a) => a.join(" "),
        FileEntryTrailingMeta: noop,
        getHighlightedLineTokens: noop,
        renderSourceLineWithSearchHits: () => "",
        computeVirtualSourceHeightPx: () => 0,
        computeVirtualSourceRowTranslateY: () => 0,
        useWorkspaceRowGesture: () => ({}),
        __h: noop,
        __Frag: Symbol("Fr"),
      },
      ["measureVisibleCodeRowElement", "observeVisibleVirtualRect", "observeVisibleVirtualOffset"],
    )
  ).exports;
  assert.equal(typeof partsMod.observeVisibleVirtualOffset, "function", "ReaderContentViewsParts 须导出 observeVisibleVirtualOffset");
  assert.equal(typeof partsMod.measureVisibleCodeRowElement, "function", "ReaderContentViewsParts 须导出 measureVisibleCodeRowElement");

  // 1) measureVisibleCodeRowElement：隐藏态 blockSize=0 时优先返回 itemSizeCache 已测高度，不得写回 0 导致 totalH 塌缩
  const fakeInstance = {
    indexFromElement: () => 19,
    itemSizeCache: new Map([["row-19", 58]]),
    options: { getItemKey: i => `row-${i}`, estimateSize: () => 44 },
  };
  const zeroEl = { offsetHeight: 0, getBoundingClientRect: () => ({ height: 0 }) };
  const measuredHidden = partsMod.measureVisibleCodeRowElement(zeroEl, 44, { borderBoxSize: [{ blockSize: 0 }] }, fakeInstance);
  assert.equal(measuredHidden, 58, "隐藏态 blockSize=0 必须保留原缓存行高 58px，不得塌缩为 0 或回退估算高");

  // 2) observeVisibleVirtualOffset：隐藏态（clientHeight=0 或祖先 [hidden]）触发 scroll=0 时不得回写 0 覆盖偏移
  const scrollListeners = new Map();
  const fakeScrollEl = {
    scrollTop: 900,
    clientHeight: 720,
    closest: () => null,
    addEventListener(ev, fn) {
      scrollListeners.set(ev, fn);
    },
    removeEventListener(ev) {
      scrollListeners.delete(ev);
    },
  };
  const observedOffsets = [];
  const stopObs = partsMod.observeVisibleVirtualOffset({ scrollElement: fakeScrollEl }, offset => observedOffsets.push(offset));
  assert.deepEqual(observedOffsets, [900], "可见态初始化应上报有效 scrollTop=900");
  fakeScrollEl.clientHeight = 0;
  fakeScrollEl.scrollTop = 0;
  scrollListeners.get("scroll")?.();
  assert.deepEqual(observedOffsets, [900], "display:none 隐藏态产生的 scrollTop=0 必须被忽略");
  stopObs?.();

  // 3) ChangesListView 与 FilesTreeView 均须向 useVirtualizer 注入 observeElementRect / observeElementOffset / measureElement
  const searchStub = props => ({ type: "SearchInput", props });
  const changesHost = await mountTsxComponent("ReaderListViews.tsx", "ChangesListView", {
    SearchInput: searchStub,
    useVirtualizer: captureVirtualizer,
  });
  changesHost.render({
    tab: {
      id: "tab-c",
      scopeKey: "s",
      kind: "changes",
      path: "",
      loadState: "ready",
      filterQuery: "",
      scrollTop: 0,
      changesData: [{ path: "a.ts", section: "staged", status: "M", additions: 1, deletions: 0 }],
    },
    onFilterChange: () => {},
    onOpenDiff: () => {},
    onScrollTopChange: () => {},
  });
  const changesOpts = capturedCalls.at(-1);
  assert.equal(typeof changesOpts?.observeElementRect, "function", "ChangesListView 须注入 observeElementRect 防 0×0 塌缩");
  assert.equal(typeof changesOpts?.observeElementOffset, "function", "ChangesListView 须注入 observeElementOffset 防隐藏态 scrollTop=0 污染");
  assert.equal(typeof changesOpts?.measureElement, "function", "ChangesListView 须注入隐藏态安全 measureElement");

  const filesHost = await mountTsxComponent("ReaderListViews.tsx", "FilesTreeView", {
    SearchInput: searchStub,
    useVirtualizer: captureVirtualizer,
  });
  filesHost.render({
    tab: {
      id: "tab-f",
      scopeKey: "s",
      kind: "files",
      path: "",
      loadState: "ready",
      filterQuery: "",
      scrollTop: 0,
      filesData: [{ name: "a.ts", path: "a.ts", kind: "file", size: 10 }],
    },
    onFilterChange: () => {},
    onToggleDir: () => {},
    onOpenFile: () => {},
    onScrollTopChange: () => {},
  });
  const filesOpts = capturedCalls.at(-1);
  assert.equal(typeof filesOpts?.observeElementRect, "function", "FilesTreeView 须注入 observeElementRect 防 0×0 塌缩");
  assert.equal(typeof filesOpts?.observeElementOffset, "function", "FilesTreeView 须注入 observeElementOffset 防隐藏态 scrollTop=0 污染");
  assert.equal(typeof filesOpts?.measureElement, "function", "FilesTreeView 须注入隐藏态安全 measureElement");

  // 4) 阶段 3.7 [MUST-2]：FileDetailView 普通分支与 isHeightCapped 分支均须保留折行缓存行高且忽略隐藏态 scrollTop=0
  const sampleFileTab = {
    id: "tab-code-wrap",
    scopeKey: "s",
    kind: "file",
    path: "src/wrap.ts",
    loadState: "ready",
    wrapLines: true,
    scrollTop: 0,
    fileData: { path: "src/wrap.ts", text: Array.from({ length: 40 }, (_, i) => `const line_${i} = "${"x".repeat(80)}";`).join("\n"), size: 4000 },
  };
  for (const capped of [false, true]) {
    const fileHost = await mountTsxComponent("ReaderContentViews.tsx", "FileDetailView", {
      useVirtualizer: captureVirtualizer,
      isVirtualSourceHeightCapped: () => capped,
      mapDomScrollTopToVirtual: top => top * 2,
    });
    fileHost.render({
      tab: sampleFileTab,
      visible: true,
      onChangeViewMode() {},
      onToggleWrapLines() {},
      onScrollTopChange() {},
    });
    const codeOpts = capturedCalls.at(-1);
    assert.equal(typeof codeOpts?.observeElementOffset, "function", `FileDetailView(capped=${capped}) 必须注入 observeElementOffset 防隐藏态 0 偏移污染`);
    const measuredWrapHidden = codeOpts.measureElement(zeroEl, { borderBoxSize: [{ blockSize: 0 }] }, fakeInstance);
    assert.equal(measuredWrapHidden, 58, `FileDetailView(capped=${capped}) measureElement 必须透传 instance 保留折行缓存行高 58px`);
    const capOffsets = [];
    const capListeners = new Map();
    const capEl = {
      scrollTop: 600,
      clientHeight: 700,
      closest: () => null,
      addEventListener: (ev, fn) => capListeners.set(ev, fn),
      removeEventListener: ev => capListeners.delete(ev),
    };
    const stopCap = codeOpts.observeElementOffset({ scrollElement: capEl }, off => capOffsets.push(off));
    assert.deepEqual(capOffsets, [capped ? 1200 : 600], `FileDetailView(capped=${capped}) 可见态须上报有效偏移`);
    capEl.clientHeight = 0;
    capEl.scrollTop = 0;
    capListeners.get("scroll")?.();
    capEl.clientHeight = 700;
    capEl.closest = sel => (sel === "[hidden]" ? {} : null);
    capListeners.get("scroll")?.();
    assert.deepEqual(capOffsets, [capped ? 1200 : 600], `FileDetailView(capped=${capped}) 隐藏态 clientHeight=0 或 [hidden] 下不得回调 0 偏移`);
    stopCap?.();
  }
});

test("阶段 3.7（空载热点 #2）：@pierre/diffs Virtualizer 隐藏态防销毁/防强排守卫与首帧行数收紧", async () => {
  const guardMod = await importWorkspaceModule("apps/elves-workspace/src/engines/diff/pierreVirtualizerGuard.ts");
  const pierreDiffMod = await importWorkspaceModule("apps/elves-workspace/src/engines/diff/pierreDiff.ts");
  assert.equal(typeof guardMod.guardPierreVirtualizerWhileHidden, "function", "必须导出 guardPierreVirtualizerWhileHidden");
  assert.equal(pierreDiffMod.ELVES_PIERRE_DIFF_METRICS.hunkLineCount, 8, "hunkLineCount 须收紧至 8 以削减首开 Shadow DOM 量化溢出");

  let resizeCalls = 0;
  let ioCalls = 0;
  let emitCalls = 0;
  const fakeVirtualizer = {
    handleContainerResize: () => {
      resizeCalls += 1;
    },
    handleIntersectionChange: () => {
      ioCalls += 1;
    },
    computeRenderRangeAndEmit: () => {
      emitCalls += 1;
    },
  };
  const fakeScroller = {
    isConnected: true,
    clientHeight: 820,
    closest: () => null,
  };

  guardMod.guardPierreVirtualizerWhileHidden(fakeVirtualizer, () => fakeScroller);

  // 可见态正常放行
  fakeVirtualizer.handleContainerResize([]);
  fakeVirtualizer.handleIntersectionChange([]);
  fakeVirtualizer.computeRenderRangeAndEmit();
  assert.equal(resizeCalls, 1);
  assert.equal(ioCalls, 1);
  assert.equal(emitCalls, 1);

  // 切入 display:none（clientHeight=0）或祖先 [hidden]（推栏收起/保活隐藏）：必须拦截，防止销毁 Diff Shadow DOM 与推栏中强排 3067 节点
  fakeScroller.clientHeight = 0;
  fakeVirtualizer.handleContainerResize([]);
  fakeVirtualizer.handleIntersectionChange([]);
  fakeVirtualizer.computeRenderRangeAndEmit();
  fakeScroller.clientHeight = 820;
  fakeScroller.closest = sel => (sel === "[hidden]" ? {} : null);
  fakeVirtualizer.handleContainerResize([]);
  fakeVirtualizer.handleIntersectionChange([]);
  fakeVirtualizer.computeRenderRangeAndEmit();
  assert.equal(resizeCalls, 1, "隐藏态不得触发 handleContainerResize 污染 height=0");
  assert.equal(ioCalls, 1, "隐藏态不得触发 handleIntersectionChange 调用 setVisibility(false) 销毁 Shadow DOM");
  assert.equal(emitCalls, 1, "隐藏态不得执行 computeRenderRangeAndEmit (fn=Je) 触发整页强排");

  // 恢复可见态重新放行
  fakeScroller.closest = () => null;
  fakeVirtualizer.computeRenderRangeAndEmit();
  assert.equal(emitCalls, 2, "恢复可见后 computeRenderRangeAndEmit 须正常放行");

  const { readFileSync } = await import("node:fs");
  const diffViewSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/diff/VirtualizedDiffView.tsx"), "utf8");
  assert.ok(diffViewSrc.includes("guardPierreVirtualizerWhileHidden"), "VirtualizedDiffView 必须接入 guardPierreVirtualizerWhileHidden");
});
