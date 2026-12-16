#!/usr/bin/env node
/**
 * Diff 验收样本、旧版 `renderDiff` 行数据与旧版 `extractSelectionQuote` 基准生成器（E2 组，对应执行提示词第 6.2 节第 1、2、4 条）。
 *
 * 产出物（全部落盘 `temp/engine-baselines/diff/`）：
 * 1. `real-700.patch`：仓库真实提交提取的约 700 行 unified diff（`470bce93772ed446db155a9f9b526c50aa8f89b4`）；
 * 2. `real-6800.patch`：仓库真实提交提取的约 6,800 行 unified diff（`344a8394e4ae17f95e709cf688e6b942c75b9886`）；
 * 3. `stress-12000.patch`：确定性 12,000 行压力 unified diff（200 个差异块，含中文注释与超长代码行）；
 * 4. `old-render-diff-*.json`：直接加载并运行 `temp/baseline-6072e9be6/assets/harness/session-tools/changes-views.js`
 *    的旧 `renderDiff` 逻辑导出的逐行类型、新旧行号、行文本与增删计数；
 * 5. `old-quote-baselines.json`：直接加载并运行 `temp/baseline-6072e9be6/assets/harness/features/quotes/selection.js`
 *    的旧 `extractSelectionQuote`（含 `extractDiffQuote`）生成的 5 类选区逐字基准输出；
 * 6. `diff-baseline-summary.json`：全量索引与元信息汇总。
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileHiddenSync } from "../../hidden-process.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const BASELINE_HARNESS_DIR = path.join(REPO_ROOT, "temp", "baseline-6072e9be6", "assets", "harness");
const OUTPUT_ROOT = path.join(REPO_ROOT, "temp", "engine-baselines", "diff");

const REAL_DIFF_SPECS = Object.freeze([
  {
    id: "real-700",
    label: "真实提交约 700 行样本",
    commit: "470bce93772ed446db155a9f9b526c50aa8f89b4",
    filePath: "scripts/harness-ui-state/12-instances-ui-components.case.mjs",
    section: "unstaged",
  },
  {
    id: "real-6800",
    label: "真实提交约 6,800 行样本",
    commit: "344a8394e4ae17f95e709cf688e6b942c75b9886",
    filePath: "scripts/harness-ui-state/06-sidebar-prompt-queue-receipts.case.mjs",
    section: "unstaged",
  },
]);

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function readRealCommitDiff({ commit, filePath }) {
  const stdout = execFileHiddenSync("git", ["--no-pager", "diff", `${commit}~1`, commit, "--", filePath], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const normalized = stdout.replace(/\r\n/g, "\n");
  if (!normalized.trim()) {
    throw new Error(`未能从提交 ${commit} 提取到 ${filePath} 的 unified diff`);
  }
  return normalized.endsWith("\n") ? normalized : `${normalized}\n`;
}

function readCommitSubject(commit) {
  return execFileHiddenSync("git", ["--no-pager", "show", "-s", "--format=%s", commit], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim();
}

/**
 * 构造精确 12,000 行的确定性 TypeScript 压力 unified diff（200 个差异块，含中文注释、多段上下文、增删改与超长折行文本）。
 * 构成：4 行文件头 + 199 个 60 行常规 hunk（1 hunk 头 + 20 context + 20 delete + 19 add）+ 1 个 56 行尾 hunk（1 + 18 + 18 + 19）= 12,000 行。
 */
function buildStress12000Patch() {
  const filePath = "src/stress-virtualized-diff.ts";
  const lines = [`diff --git a/${filePath} b/${filePath}`, "index 111111111..222222222 100644", `--- a/${filePath}`, `+++ b/${filePath}`];
  let oldLine = 1;
  let newLine = 1;
  const hunkCount = 200;
  for (let h = 0; h < hunkCount; h++) {
    const isLast = h === hunkCount - 1;
    const ctxHead = isLast ? 9 : 10;
    const ctxTail = isLast ? 9 : 10;
    const delCount = isLast ? 18 : 20;
    const addCount = 19;
    const oldSpan = ctxHead + delCount + ctxTail;
    const newSpan = ctxHead + addCount + ctxTail;
    lines.push(`@@ -${oldLine},${oldSpan} +${newLine},${newSpan} @@ export function processVirtualChunk_${h}(payload: DiffChunkPayload) {`);

    for (let i = 0; i < ctxHead; i++) {
      lines.push(`  const ctxHead_${h}_${i} = resolveRowOffset(${oldLine + i}, "块_${h}_前置上下文");`);
    }
    for (let i = 0; i < delCount; i++) {
      const longTail =
        i % 7 === 0 ? ` // 旧实现超长注释用于验证自动换行模式滚动无重叠跳动：chunk=${h} row=${i} detail=${"legacy_wrap_segment_".repeat(5)}` : "";
      lines.push(`-  const legacyValue_${h}_${i} = renderLegacyLine(${h}, ${i}, "旧版渲染行_${h}_${i}");${longTail}`);
    }
    for (let i = 0; i < addCount; i++) {
      const longTail = i % 6 === 0 ? ` // 新实现超长注释用于验证虚拟化与自动换行稳定性：chunk=${h} row=${i} detail=${"pierre_wrap_segment_".repeat(5)}` : "";
      lines.push(`+  const virtualValue_${h}_${i} = renderPierreLine(${h}, ${i}, "新版高亮行_${h}_${i}");${longTail}`);
    }
    for (let i = 0; i < ctxTail; i++) {
      lines.push(`  const ctxTail_${h}_${i} = finalizeRowOffset(${newLine + ctxHead + addCount + i}, "块_${h}_后置上下文");`);
    }

    oldLine += oldSpan + 12;
    newLine += newSpan + 12;
  }

  if (lines.length !== 12000) {
    throw new Error(`12,000 行压力样本行数不符：实际 ${lines.length} 行`);
  }
  return {
    id: "stress-12000",
    label: "12,000 行压力样本（合成）",
    commit: "synthetic-deterministic-v1",
    commitSubject: "确定性构造的 12,000 行 TypeScript unified diff（200 个差异块）",
    filePath,
    section: "unstaged",
    patch: `${lines.join("\n")}\n`,
  };
}

// ============================================================================
// 最小规范 DOM 宿主：支撑直接运行 6072e9be6 原版 changes-views.js 与 selection.js
// ============================================================================

function toKebabAttr(prop) {
  return `data-${String(prop).replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`)}`;
}

function toCamelDatasetKey(attrName) {
  return attrName.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function matchesSingleSelector(el, rawSel) {
  if (!el || el.nodeType !== 1) return false;
  const sel = rawSel.trim();
  if (!sel) return false;

  // 支持 tag.cls1.cls2[attr="v"][attr2] 组合选择器
  const attrRegex = /\[([^=\]]+)(?:="([^"]*)")?\]/g;
  const attrChecks = [];
  const withoutAttrs = sel.replace(attrRegex, (_, name, val) => {
    attrChecks.push([name.trim(), val]);
    return "";
  });

  const parts = withoutAttrs.split(".");
  const tagPart = parts[0].trim();
  const classParts = parts.slice(1).filter(Boolean);

  if (tagPart && tagPart !== "*" && el.tagName !== tagPart.toUpperCase()) return false;
  for (const cls of classParts) {
    if (!el.classList.contains(cls)) return false;
  }
  for (const [name, expected] of attrChecks) {
    if (expected === undefined) {
      if (!el.hasAttribute(name)) return false;
    } else if (el.getAttribute(name) !== expected) {
      return false;
    }
  }
  return true;
}

function matchesSelectorList(el, selector) {
  return String(selector || "")
    .split(",")
    .some(part => matchesSingleSelector(el, part));
}

function createMiniDomEnvironment() {
  const NODE_CONSTANTS = {
    ELEMENT_NODE: 1,
    TEXT_NODE: 3,
    DOCUMENT_NODE: 9,
    DOCUMENT_FRAGMENT_NODE: 11,
    DOCUMENT_POSITION_DISCONNECTED: 1,
    DOCUMENT_POSITION_PRECEDING: 2,
    DOCUMENT_POSITION_FOLLOWING: 4,
    DOCUMENT_POSITION_CONTAINS: 8,
    DOCUMENT_POSITION_CONTAINED_BY: 16,
  };

  class MiniNode {
    constructor(nodeType, ownerDocument) {
      this.nodeType = nodeType;
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.childNodes = [];
    }

    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }

    get firstChild() {
      return this.childNodes[0] || null;
    }

    get lastChild() {
      return this.childNodes.at(-1) || null;
    }

    get previousSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
    }

    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 && idx + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[idx + 1] : null;
    }

    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc || cur === doc.body || cur === doc.documentElement) return true;
        cur = cur.parentNode;
      }
      return false;
    }

    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }

    appendChild(child) {
      if (!child) return child;
      if (child.nodeType === 11) {
        const moved = [...child.childNodes];
        for (const item of moved) this.appendChild(item);
        return child;
      }
      if (child.parentNode) {
        child.parentNode.removeChild(child);
      }
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }

    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }

    append(...items) {
      for (const item of items) {
        if (item == null) continue;
        if (typeof item === "string") {
          this.appendChild(new MiniText(item, this.ownerDocument));
        } else {
          this.appendChild(item);
        }
      }
    }

    replaceChildren(...items) {
      for (const child of [...this.childNodes]) {
        child.parentNode = null;
      }
      this.childNodes.length = 0;
      this.append(...items);
    }

    compareDocumentPosition(other) {
      if (this === other) return 0;
      if (this.contains(other)) return NODE_CONSTANTS.DOCUMENT_POSITION_FOLLOWING | NODE_CONSTANTS.DOCUMENT_POSITION_CONTAINED_BY;
      if (other?.contains?.(this)) return NODE_CONSTANTS.DOCUMENT_POSITION_PRECEDING | NODE_CONSTANTS.DOCUMENT_POSITION_CONTAINS;

      const pathOf = n => {
        const list = [];
        let cur = n;
        while (cur) {
          list.push(cur);
          cur = cur.parentNode;
        }
        return list.reverse();
      };
      const a = pathOf(this);
      const b = pathOf(other);
      if (a[0] !== b[0]) return NODE_CONSTANTS.DOCUMENT_POSITION_DISCONNECTED;
      let i = 0;
      while (i < a.length && i < b.length && a[i] === b[i]) i++;
      const parent = a[i - 1];
      const idxA = parent.childNodes.indexOf(a[i]);
      const idxB = parent.childNodes.indexOf(b[i]);
      return idxA < idxB ? NODE_CONSTANTS.DOCUMENT_POSITION_FOLLOWING : NODE_CONSTANTS.DOCUMENT_POSITION_PRECEDING;
    }
  }

  class MiniText extends MiniNode {
    constructor(text, ownerDocument) {
      super(3, ownerDocument);
      this._text = String(text ?? "");
    }

    get textContent() {
      return this._text;
    }

    set textContent(val) {
      this._text = String(val ?? "");
    }

    get length() {
      return this._text.length;
    }
  }

  class MiniFragment extends MiniNode {
    constructor(ownerDocument) {
      super(11, ownerDocument);
    }
  }

  class MiniElement extends MiniNode {
    constructor(tagName, ownerDocument) {
      super(1, ownerDocument);
      this.tagName = String(tagName || "div").toUpperCase();
      this._attrs = new Map();
      this._classes = new Set();
      this._styleMap = new Map();
      this.hidden = false;
      this.inert = false;
      this.disabled = false;
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this.tabIndex = -1;
      this.title = "";

      this.classList = {
        add: (...tokens) => {
          for (const t of tokens) {
            if (t) this._classes.add(String(t));
          }
          this._syncClassAttr();
        },
        remove: (...tokens) => {
          for (const t of tokens) this._classes.delete(String(t));
          this._syncClassAttr();
        },
        toggle: (token, force) => {
          const want = force !== undefined ? Boolean(force) : !this._classes.has(token);
          if (want) this._classes.add(token);
          else this._classes.delete(token);
          this._syncClassAttr();
          return want;
        },
        contains: token => this._classes.has(token),
        [Symbol.iterator]: () => this._classes[Symbol.iterator](),
      };

      this.style = {
        setProperty: (k, v) => {
          this._styleMap.set(k, String(v));
        },
        getPropertyValue: k => this._styleMap.get(k) || "",
        removeProperty: k => {
          this._styleMap.delete(k);
        },
      };

      this.dataset = new Proxy(
        {},
        {
          get: (_target, prop) => {
            if (typeof prop !== "string") return undefined;
            const val = this._attrs.get(toKebabAttr(prop));
            return val === undefined ? undefined : val;
          },
          set: (_target, prop, value) => {
            if (typeof prop === "string") {
              this._attrs.set(toKebabAttr(prop), String(value));
            }
            return true;
          },
          deleteProperty: (_target, prop) => {
            if (typeof prop === "string") {
              this._attrs.delete(toKebabAttr(prop));
            }
            return true;
          },
          ownKeys: () => [...this._attrs.keys()].filter(k => k.startsWith("data-")).map(toCamelDatasetKey),
          getOwnPropertyDescriptor: (_target, prop) => {
            if (typeof prop !== "string") return undefined;
            const attr = toKebabAttr(prop);
            if (!this._attrs.has(attr)) return undefined;
            return { enumerable: true, configurable: true, value: this._attrs.get(attr) };
          },
        },
      );
    }

    _syncClassAttr() {
      const value = [...this._classes].join(" ");
      if (value) this._attrs.set("class", value);
      else this._attrs.delete("class");
    }

    get className() {
      return [...this._classes].join(" ");
    }

    set className(value) {
      this._classes.clear();
      for (const token of String(value || "").split(/\s+/)) {
        if (token) this._classes.add(token);
      }
      this._syncClassAttr();
    }

    get children() {
      return this.childNodes.filter(n => n.nodeType === 1);
    }

    get firstElementChild() {
      return this.children[0] || null;
    }

    get textContent() {
      return this.childNodes.map(c => c.textContent ?? "").join("");
    }

    set textContent(value) {
      const text = String(value ?? "");
      for (const child of [...this.childNodes]) child.parentNode = null;
      this.childNodes.length = 0;
      if (text !== "") {
        this.appendChild(new MiniText(text, this.ownerDocument));
      }
    }

    setAttribute(name, value) {
      const key = String(name);
      const val = String(value);
      if (key === "class") {
        this.className = val;
        return;
      }
      this._attrs.set(key, val);
    }

    getAttribute(name) {
      return this._attrs.has(name) ? this._attrs.get(name) : null;
    }

    hasAttribute(name) {
      return this._attrs.has(name);
    }

    removeAttribute(name) {
      this._attrs.delete(name);
    }

    addEventListener() {}
    removeEventListener() {}

    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchesSelectorList(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }

    querySelectorAll(selector) {
      const out = [];
      const walk = parent => {
        for (const child of parent.childNodes) {
          if (child.nodeType === 1) {
            if (matchesSelectorList(child, selector)) out.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return out;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }

    getBoundingClientRect() {
      return { top: 0, left: 0, right: 800, bottom: 24, width: 800, height: 24 };
    }
  }

  const doc = {
    nodeType: 9,
    documentElement: null,
    body: null,
    createElement(tag) {
      return new MiniElement(tag, doc);
    },
    createDocumentFragment() {
      return new MiniFragment(doc);
    },
    createTextNode(text) {
      return new MiniText(text, doc);
    },
    querySelector(selector) {
      return doc.body.querySelector(selector);
    },
    querySelectorAll(selector) {
      return doc.body.querySelectorAll(selector);
    },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = new MiniElement("html", doc);
  doc.body = new MiniElement("body", doc);
  doc.documentElement.appendChild(doc.body);

  // 为 core/state.js 顶层 `export const app = $("#app")` 挂载根节点
  const appEl = doc.createElement("div");
  appEl.setAttribute("id", "app");
  doc.body.appendChild(appEl);

  const win = {
    document: doc,
    location: { protocol: "http:", host: "127.0.0.1", hostname: "127.0.0.1", origin: "http://127.0.0.1", href: "http://127.0.0.1/" },
    navigator: { userAgent: "ElvesBaselineNode/1.0", platform: "Win32" },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
    setTimeout,
    clearTimeout,
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: el => ({
      display: el?.hidden ? "none" : "block",
      visibility: "visible",
      userSelect: el?.classList?.contains?.("session-tools-line-number") ? "none" : "text",
      whiteSpace: el?.tagName === "CODE" || el?.tagName === "PRE" ? "pre" : "normal",
    }),
  };

  Object.assign(globalThis, {
    Node: NODE_CONSTANTS,
    Element: MiniElement,
    document: doc,
    window: win,
    location: win.location,
    matchMedia: win.matchMedia,
    getComputedStyle: win.getComputedStyle,
  });

  return { doc, win, MiniElement, MiniText, NODE_CONSTANTS };
}

function createDomRange(startContainer, startOffset, endContainer, endOffset) {
  const findCommonAncestor = (a, b) => {
    const ancestors = new Set();
    let cur = a;
    while (cur) {
      ancestors.add(cur);
      cur = cur.parentNode;
    }
    cur = b;
    while (cur) {
      if (ancestors.has(cur)) return cur;
      cur = cur.parentNode;
    }
    return globalThis.document.body;
  };

  const comparePoints = (nodeA, offA, nodeB, offB) => {
    if (nodeA === nodeB) return offA < offB ? -1 : offA > offB ? 1 : 0;
    const pos = nodeA.compareDocumentPosition(nodeB);
    if (pos & globalThis.Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    if (pos & globalThis.Node.DOCUMENT_POSITION_PRECEDING) return 1;
    return 0;
  };

  return {
    startContainer,
    startOffset,
    endContainer,
    endOffset,
    collapsed: startContainer === endContainer && startOffset === endOffset,
    commonAncestorContainer: findCommonAncestor(startContainer, endContainer),
    comparePoint(node, offset) {
      if (comparePoints(node, offset, startContainer, startOffset) < 0) return -1;
      if (comparePoints(node, offset, endContainer, endOffset) > 0) return 1;
      return 0;
    },
    intersectsNode(node) {
      if (!node || !node.parentNode) return false;
      // 区间 [start, end] 与 node 相交当且仅当：node 起点在 end 之前且 node 终点在 start 之后
      const startBeforeOrInside =
        node.contains(startContainer) || Boolean(startContainer.compareDocumentPosition(node) & globalThis.Node.DOCUMENT_POSITION_FOLLOWING);
      const endAfterOrInside = node.contains(endContainer) || Boolean(node.compareDocumentPosition(endContainer) & globalThis.Node.DOCUMENT_POSITION_FOLLOWING);
      return startBeforeOrInside && endAfterOrInside;
    },
  };
}

/**
 * 按行区间与字符偏移在旧版 `.session-tools-diff` DOM 树上构造真实浏览器语义 Selection：
 * - Range 起止精确落在 `row.querySelector("code").firstChild` 文本节点内；
 * - `selection.toString()` 跳过 `user-select: none` 的 `.session-tools-line-number` 行号列，
 *   按行拼接 `code` 正文（与 Chromium 布局感知原生 selection.toString() 一致）。
 */
function buildDiffSelection(diffEl, { startRowIndex, startCharOffset, endRowIndex, endCharOffset }) {
  const rows = diffEl.querySelectorAll(".session-tools-diff-line");
  const startRow = rows[startRowIndex];
  const endRow = rows[endRowIndex];
  if (!startRow || !endRow) {
    throw new Error(`Diff 选区行越界：start=${startRowIndex}, end=${endRowIndex}, total=${rows.length}`);
  }
  const startCode = startRow.querySelector("code");
  const endCode = endRow.querySelector("code");
  const startTextNode = startCode?.firstChild;
  const endTextNode = endCode?.firstChild;
  if (!startTextNode || !endTextNode) {
    throw new Error(`Diff 选区目标行缺少 code 文本节点：start=${startRowIndex}, end=${endRowIndex}`);
  }
  const safeStart = Math.max(0, Math.min(startCharOffset, startTextNode.textContent.length));
  const safeEnd = Math.max(0, Math.min(endCharOffset, endTextNode.textContent.length));
  const range = createDomRange(startTextNode, safeStart, endTextNode, safeEnd);

  const pieces = [];
  for (let i = startRowIndex; i <= endRowIndex; i++) {
    const raw = rows[i].querySelector("code")?.textContent || "";
    if (i === startRowIndex && i === endRowIndex) {
      pieces.push(raw.slice(safeStart, safeEnd));
    } else if (i === startRowIndex) {
      pieces.push(raw.slice(safeStart));
    } else if (i === endRowIndex) {
      pieces.push(raw.slice(0, safeEnd));
    } else {
      pieces.push(raw);
    }
  }
  const selectedText = pieces.join("\n");

  return {
    rangeCount: 1,
    isCollapsed: range.collapsed,
    getRangeAt(index) {
      if (index !== 0) throw new RangeError("index out of range");
      return range;
    },
    toString() {
      return selectedText;
    },
  };
}

function runOldRenderDiffViaBaseline({ createChangesViews, doc, patchText, fileMeta, threadId = "th-diff-baseline" }) {
  const hostDetail = doc.createElement("div");
  hostDetail.className = "session-tools-detail";
  const diffStats = doc.createElement("div");
  const wrapButton = doc.createElement("button");
  const wrapButtonSkel = doc.createElement("span");
  const detailControls = doc.createElement("div");
  const detailNotice = doc.createElement("p");
  const detailTitle = doc.createElement("span");
  const fileList = doc.createElement("div");
  const changesStatus = doc.createElement("p");

  const store = {
    state: {
      project: null,
      displayedProject: null,
      files: [],
      changesLoaded: true,
      selectedFile: {
        path: fileMeta.filePath,
        section: fileMeta.section,
        repository: fileMeta.repository || "",
        status: "M",
      },
      detailRecord: null,
      detailEpoch: 1,
      authorized: true,
      deferredDetail: null,
    },
    markViewChanged() {},
    trimMemory() {},
  };

  const views = createChangesViews({
    getContext: () => ({ threadId }),
    openImagePreview: null,
    onFileContextMenu: null,
    navigationOwner: "e2-baseline",
    store,
    dom: {
      changesStatus,
      fileSearch: { value: "" },
      fileSearchControl: { sync() {} },
      fileList,
      rootLocation: { set() {} },
      detail: hostDetail,
      detailTitle,
      detailLocation: { branch: doc.createElement("span"), set() {} },
      detailControls,
      diffStats,
      wrapButton,
      wrapButtonSkel,
      detailNotice,
      detailControlsScroll: { reset() {} },
    },
    hooks: {
      isDisposed: () => false,
      isOpened: () => true,
      isDetailVisible: () => true,
      showDetail() {},
    },
  });

  doc.body.appendChild(hostDetail);

  const record = {
    response: {
      root: "E:/code/junes/github/CodexPlusPlus",
      path: fileMeta.filePath,
      section: fileMeta.section,
      repository: fileMeta.repository || "",
      kind: "text",
      truncated: false,
      diff: patchText,
    },
    scrollTop: 0,
    scrollLeft: 0,
    used: 0,
    view: null,
    stats: null,
  };

  views.paintDetail(record, store.state.selectedFile);

  const diffEl = hostDetail.querySelector(".session-tools-diff");
  if (!diffEl) {
    throw new Error(`旧 renderDiff 未生成 .session-tools-diff 容器：${fileMeta.id}`);
  }

  const rowEls = diffEl.querySelectorAll(".session-tools-diff-line");
  const rows = [];
  const kindCounts = { meta: 0, hunk: 0, add: 0, delete: 0, context: 0 };

  for (let i = 0; i < rowEls.length; i++) {
    const row = rowEls[i];
    const kind = row.dataset.diffKind || "meta";
    const oldLine = row.dataset.oldLine !== undefined ? Number(row.dataset.oldLine) : null;
    const newLine = row.dataset.newLine !== undefined ? Number(row.dataset.newLine) : null;
    const lineNumberText = row.querySelector(".session-tools-line-number")?.textContent || "";
    const text = row.querySelector("code")?.textContent || "";
    kindCounts[kind] = (kindCounts[kind] || 0) + 1;
    rows.push({
      rowIndex: i,
      kind,
      oldLine,
      newLine,
      lineNumberText,
      text,
    });
  }

  const additionsBadge = diffStats.querySelector(".session-tools-additions")?.textContent || "";
  const deletionsBadge = diffStats.querySelector(".session-tools-deletions")?.textContent || "";
  const expectedAddBadge = `+${kindCounts.add}`;
  const expectedDelBadge = `−${kindCounts.delete}`;
  if (additionsBadge !== expectedAddBadge || deletionsBadge !== expectedDelBadge) {
    throw new Error(`旧 renderDiff 增删徽章计数不一致：badge=(${additionsBadge}, ${deletionsBadge}) vs rows=(${expectedAddBadge}, ${expectedDelBadge})`);
  }

  return {
    hostDetail,
    diffEl,
    rows,
    kindCounts,
    additions: kindCounts.add,
    deletions: kindCounts.delete,
    additionsBadge,
    deletionsBadge,
    dataset: {
      quoteFilePath: diffEl.dataset.quoteFilePath || "",
      quoteDiffSection: diffEl.dataset.quoteDiffSection || "",
      quoteDiffRepo: diffEl.dataset.quoteDiffRepo || "",
      quoteSourceThreadId: diffEl.dataset.quoteSourceThreadId || "",
    },
  };
}

function buildFiveQuoteCases({ real700Result, real6800Result }) {
  const rows700 = real700Result.rows;
  const rows6800 = real6800Result.rows;

  const findRow = (rows, predicate, fromIndex = 0) => {
    for (let i = fromIndex; i < rows.length; i++) {
      if (predicate(rows[i], i)) return i;
    }
    return -1;
  };

  // 1. 单行选区：首条新增行（部分或整行代码）
  const singleIdx = findRow(rows700, r => r.kind === "add" && r.text.length >= 24);
  if (singleIdx < 0) throw new Error("未在 real-700 中找到合适的单行选区目标");

  // 2. 多行选区（含上下文 + 删除 + 新增混合，验证新侧行号优先范围）
  const firstHunkIdx = findRow(rows700, r => r.kind === "hunk");
  const multiStart = firstHunkIdx + 1;
  const multiEnd = Math.min(rows700.length - 1, multiStart + 5);

  // 2b. 纯删除多行子用例（验证无 newLine 时回落 minOld..maxOld）
  const pureDeleteStart = findRow(rows700, (r, idx) => r.kind === "delete" && rows700[idx + 1]?.kind === "delete" && rows700[idx + 2]?.kind === "delete");
  const pureDeleteEnd = pureDeleteStart >= 0 ? pureDeleteStart + 2 : -1;

  // 3. 跨差异块选区：起点在第 1 个 hunk 末尾，跨过第 2 个 @@ 差异块头至第 2 个 hunk 内容行
  const secondHunkIdx = findRow(rows700, r => r.kind === "hunk", firstHunkIdx + 1);
  if (secondHunkIdx < 2) throw new Error("未在 real-700 中找到第 2 个 hunk 供跨差异块选区使用");
  const crossStart = secondHunkIdx - 2;
  const crossEnd = Math.min(rows700.length - 1, secondHunkIdx + 3);

  // 4. 中文选区：明确包含中文字符与全角标点的差异行（覆盖删除行与新增行）
  const chineseStart = findRow(rows700, r => r.kind === "delete" && /[\u4e00-\u9fff]/.test(r.text));
  const chineseEnd = chineseStart >= 0 ? Math.min(rows700.length - 1, chineseStart + 2) : -1;
  if (chineseStart < 0) throw new Error("未在 real-700 中找到含中文的差异行");

  // 5. 超出视口选区（real-6800 样本，跨 90 行约 2,070px 高 > 768px PC 视口，且总字符 ≤ 3,800 字可完整入栏）
  const hunk6800First = findRow(rows6800, r => r.kind === "hunk");
  const beyondStart = hunk6800First + 1;
  let beyondEnd = beyondStart;
  let accChars = 0;
  for (let i = beyondStart; i < rows6800.length && i < beyondStart + 120; i++) {
    const nextLen = accChars + rows6800[i].text.length + 1;
    if (nextLen > 3600 && i - beyondStart >= 60) break;
    accChars = nextLen;
    beyondEnd = i;
  }

  const cases = [
    {
      caseId: "diff-quote-single-line",
      category: "single-line",
      label: "单行选区",
      sampleId: "real-700",
      diffEl: real700Result.diffEl,
      rows: rows700,
      selectionSpec: {
        startRowIndex: singleIdx,
        startCharOffset: 1,
        endRowIndex: singleIdx,
        endCharOffset: rows700[singleIdx].text.length,
      },
    },
    {
      caseId: "diff-quote-multi-line",
      category: "multi-line",
      label: "多行选区（上下文+删除+新增混合）",
      sampleId: "real-700",
      diffEl: real700Result.diffEl,
      rows: rows700,
      selectionSpec: {
        startRowIndex: multiStart,
        startCharOffset: 0,
        endRowIndex: multiEnd,
        endCharOffset: rows700[multiEnd].text.length,
      },
    },
    ...(pureDeleteStart >= 0
      ? [
          {
            caseId: "diff-quote-multi-line-delete-only",
            category: "multi-line",
            label: "多行选区（纯删除行回落旧行号）",
            sampleId: "real-700",
            diffEl: real700Result.diffEl,
            rows: rows700,
            selectionSpec: {
              startRowIndex: pureDeleteStart,
              startCharOffset: 0,
              endRowIndex: pureDeleteEnd,
              endCharOffset: rows700[pureDeleteEnd].text.length,
            },
          },
        ]
      : []),
    {
      caseId: "diff-quote-cross-hunk",
      category: "cross-hunk",
      label: "跨差异块选区（跨越 @@ hunk 头）",
      sampleId: "real-700",
      diffEl: real700Result.diffEl,
      rows: rows700,
      selectionSpec: {
        startRowIndex: crossStart,
        startCharOffset: 0,
        endRowIndex: crossEnd,
        endCharOffset: rows700[crossEnd].text.length,
      },
    },
    {
      caseId: "diff-quote-chinese",
      category: "chinese-text",
      label: "中文选区（含中文字符与标点）",
      sampleId: "real-700",
      diffEl: real700Result.diffEl,
      rows: rows700,
      selectionSpec: {
        startRowIndex: chineseStart,
        startCharOffset: 0,
        endRowIndex: chineseEnd,
        endCharOffset: rows700[chineseEnd].text.length,
      },
    },
    {
      caseId: "diff-quote-beyond-viewport",
      category: "beyond-viewport",
      label: `超出视口选区（real-6800 跨越 ${beyondEnd - beyondStart + 1} 行，估算高度 ${(beyondEnd - beyondStart + 1) * 23}px > 768px 视口）`,
      sampleId: "real-6800",
      diffEl: real6800Result.diffEl,
      rows: rows6800,
      selectionSpec: {
        startRowIndex: beyondStart,
        startCharOffset: 0,
        endRowIndex: beyondEnd,
        endCharOffset: rows6800[beyondEnd].text.length,
      },
    },
  ];

  return cases;
}

async function main() {
  const startedAt = Date.now();
  await mkdir(OUTPUT_ROOT, { recursive: true });

  const requiredFiles = ["session-tools/changes-views.js", "features/quotes/selection.js", "features/quotes/model.js", "core/pane-registry.js"];
  for (const rel of requiredFiles) {
    const abs = path.join(BASELINE_HARNESS_DIR, rel);
    if (!existsSync(abs)) {
      throw new Error(`缺少 6072e9be6 基线文件：${abs}`);
    }
  }

  const domEnv = createMiniDomEnvironment();

  const [changesViewsMod, selectionMod, quoteModelMod, paneRegistryMod] = await Promise.all([
    import(pathToFileURL(path.join(BASELINE_HARNESS_DIR, "session-tools/changes-views.js")).href),
    import(pathToFileURL(path.join(BASELINE_HARNESS_DIR, "features/quotes/selection.js")).href),
    import(pathToFileURL(path.join(BASELINE_HARNESS_DIR, "features/quotes/model.js")).href),
    import(pathToFileURL(path.join(BASELINE_HARNESS_DIR, "core/pane-registry.js")).href),
  ]);

  // 注册可写主会话桩，让原版 extractSelectionQuote 的 resolveTargetWritablePane 完整执行通过
  paneRegistryMod.registerMainConversationPane({
    id: "main-e2-baseline",
    mode: "main",
    disposed: false,
    visible: true,
    composer: { canAddQuote: () => true },
    refs: { prompt: { disabled: false } },
    state: { thread: { id: "th-diff-baseline", readOnly: false } },
  });

  // 1. 准备 3 份 unified diff 样本（2 份真实提交 + 1 份 12,000 行压力样本）
  const samples = [
    ...REAL_DIFF_SPECS.map(spec => ({
      ...spec,
      commitSubject: readCommitSubject(spec.commit),
      patch: readRealCommitDiff(spec),
    })),
    buildStress12000Patch(),
  ];

  const renderResultsById = new Map();
  const sampleSummaries = [];

  for (const sample of samples) {
    const patchFileName = `${sample.id}.patch`;
    const patchAbsPath = path.join(OUTPUT_ROOT, patchFileName);
    await writeFile(patchAbsPath, sample.patch, "utf8");

    const patchLineCount = sample.patch.endsWith("\n") ? sample.patch.slice(0, -1).split("\n").length : sample.patch.split("\n").length;
    const patchBytes = Buffer.byteLength(sample.patch, "utf8");
    const patchSha256 = sha256Hex(sample.patch);

    const renderRes = runOldRenderDiffViaBaseline({
      createChangesViews: changesViewsMod.createChangesViews,
      doc: domEnv.doc,
      patchText: sample.patch,
      fileMeta: sample,
    });
    renderResultsById.set(sample.id, renderRes);

    const outJsonName = `old-render-diff-${sample.id}.json`;
    const outJsonPath = path.join(OUTPUT_ROOT, outJsonName);
    const renderPayload = {
      schemaVersion: 1,
      baselineCommit: "6072e9be6",
      baselineSource: "temp/baseline-6072e9be6/assets/harness/session-tools/changes-views.js",
      id: sample.id,
      label: sample.label,
      sourceCommit: sample.commit,
      sourceCommitSubject: sample.commitSubject,
      filePath: sample.filePath,
      section: sample.section,
      patchPath: `temp/engine-baselines/diff/${patchFileName}`,
      patchSha256,
      patchBytes,
      exactPatchLines: patchLineCount,
      renderedRowCount: renderRes.rows.length,
      kindCounts: renderRes.kindCounts,
      additions: renderRes.additions,
      deletions: renderRes.deletions,
      additionsBadge: renderRes.additionsBadge,
      deletionsBadge: renderRes.deletionsBadge,
      dataset: renderRes.dataset,
      rowsSha256: sha256Hex(JSON.stringify(renderRes.rows)),
      rows: renderRes.rows,
    };
    await writeFile(outJsonPath, JSON.stringify(renderPayload), "utf8");

    sampleSummaries.push({
      id: sample.id,
      label: sample.label,
      sourceCommit: sample.commit,
      sourceCommitSubject: sample.commitSubject,
      filePath: sample.filePath,
      patchPath: `temp/engine-baselines/diff/${patchFileName}`,
      oldRenderDiffPath: `temp/engine-baselines/diff/${outJsonName}`,
      patchSha256,
      patchBytes,
      exactPatchLines: patchLineCount,
      renderedRowCount: renderRes.rows.length,
      hunkCount: renderRes.kindCounts.hunk,
      additions: renderRes.additions,
      deletions: renderRes.deletions,
      contextLines: renderRes.kindCounts.context,
      metaLines: renderRes.kindCounts.meta,
      rowsSha256: renderPayload.rowsSha256,
    });

    process.stdout.write(
      `[diff-baseline] ${sample.id}: ${patchLineCount} lines (${renderRes.kindCounts.hunk} hunks, +${renderRes.additions}/-${renderRes.deletions}, context=${renderRes.kindCounts.context}, meta=${renderRes.kindCounts.meta})\n`,
    );
  }

  // 2. 运行原版 extractSelectionQuote（含 extractDiffQuote）生成 5 类选区逐字基准
  const quoteSpecs = buildFiveQuoteCases({
    real700Result: renderResultsById.get("real-700"),
    real6800Result: renderResultsById.get("real-6800"),
  });

  const quoteBaselines = [];
  for (const spec of quoteSpecs) {
    const selection = buildDiffSelection(spec.diffEl, spec.selectionSpec);
    const extracted = selectionMod.extractSelectionQuote(selection);
    if (!extracted || !extracted.quote) {
      throw new Error(`旧版 extractSelectionQuote 返回空：${spec.caseId}`);
    }
    // 固定确定性 ID 仅用于可复现快照比对，其余字段 100% 保持原版输出
    const { id: _randomId, ...stableQuote } = extracted.quote;
    const quoteForFormat = { id: spec.caseId, ...stableQuote };
    const formattedBlockMarkdown = quoteModelMod.formatQuoteBlockMarkdown(quoteForFormat);
    const formattedCopyWithPrompt = quoteModelMod.formatQuotesForCopy([quoteForFormat], "请解释这段差异改动的影响。");

    const startRow = spec.rows[spec.selectionSpec.startRowIndex];
    const endRow = spec.rows[spec.selectionSpec.endRowIndex];

    quoteBaselines.push({
      caseId: spec.caseId,
      category: spec.category,
      label: spec.label,
      sampleId: spec.sampleId,
      diffDataset: {
        quoteFilePath: spec.diffEl.dataset.quoteFilePath || "",
        quoteDiffSection: spec.diffEl.dataset.quoteDiffSection || "",
        quoteDiffRepo: spec.diffEl.dataset.quoteDiffRepo || "",
        quoteSourceThreadId: spec.diffEl.dataset.quoteSourceThreadId || "",
      },
      selection: {
        ...spec.selectionSpec,
        spannedRowCount: spec.selectionSpec.endRowIndex - spec.selectionSpec.startRowIndex + 1,
        startRowKind: startRow.kind,
        startRowOldLine: startRow.oldLine,
        startRowNewLine: startRow.newLine,
        endRowKind: endRow.kind,
        endRowOldLine: endRow.oldLine,
        endRowNewLine: endRow.newLine,
        rawSelectionText: extracted.rawText,
        rawSelectionSha256: sha256Hex(extracted.rawText),
      },
      sourceKind: extracted.sourceKind,
      inMobileFullScreen: extracted.inMobileFullScreen,
      quote: stableQuote,
      formattedBlockMarkdown,
      formattedBlockSha256: sha256Hex(formattedBlockMarkdown),
      formattedCopyWithPrompt,
      formattedCopySha256: sha256Hex(formattedCopyWithPrompt),
    });

    process.stdout.write(
      `[diff-quote] ${spec.caseId} (${spec.category}): path=${stableQuote.path} L${stableQuote.lineStart}-L${stableQuote.lineEnd}, textLen=${stableQuote.text.length}\n`,
    );
  }

  const quoteOutputPath = path.join(OUTPUT_ROOT, "old-quote-baselines.json");
  await writeFile(
    quoteOutputPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        baselineCommit: "6072e9be6",
        baselineSources: [
          "temp/baseline-6072e9be6/assets/harness/session-tools/changes-views.js",
          "temp/baseline-6072e9be6/assets/harness/features/quotes/selection.js",
          "temp/baseline-6072e9be6/assets/harness/features/quotes/model.js",
        ],
        generatedAt: new Date().toISOString(),
        coveredCategories: ["single-line", "multi-line", "cross-hunk", "chinese-text", "beyond-viewport"],
        caseCount: quoteBaselines.length,
        cases: quoteBaselines,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const summaryPath = path.join(OUTPUT_ROOT, "diff-baseline-summary.json");
  await writeFile(
    summaryPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        baselineCommit: "6072e9be6",
        generatedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt,
        samples: sampleSummaries,
        quoteBaselinesPath: "temp/engine-baselines/diff/old-quote-baselines.json",
        quoteCaseCount: quoteBaselines.length,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  process.stdout.write(
    `[diff-baseline] 完成：3 份 patch、3 份旧 renderDiff 行数据、${quoteBaselines.length} 条选区引用基准，耗时 ${Date.now() - startedAt}ms\n`,
  );
}

main().catch(err => {
  console.error("[diff-baseline] 失败：", err);
  process.exit(1);
});
