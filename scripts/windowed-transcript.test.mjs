// Phase 4（ARCH-004）读模型与协议核心纯原生 ESM 单元测试（原样恢复自 6072e9be6，仅调整 TS 模块路径与加载器）：
// 1. windowed-transcript.ts 双模式窗口状态机、长短会话切片、Pin 保护、LRU 缓存、贴底坐标与 64 项稳定导航分组；
// 2. api.ts 新增只读接口封装（readTurnIndex / readTurnsAround / hydrateToolOutput）与 request-scheduler.js P0 优先级；
// 3. 回归 [ARCH-004 R1 / 项 2 纯算法]：groupNavigationEntries 字段变更引用隔离。
// 注：原基线中依赖已删除旧 Vanilla DOM 视图（conversation-pane.js / history-view.js / items.js / tool-output.js）的 25 个集成用例已记录于 temp/protocol-migration-report.md。

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { addDualMock, createWorkspaceSsrLoader, ensureProtocolTsHook, loadWorkspaceTsxInNode } from "./fixtures/logic-parity-test-helpers.mjs";
import { findCalls, findJsxOpenings, getJsxAttr, getMemberPath, getObjProp, getStaticStringValue, parseTsxFile } from "./harness-ast.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { makeMockDomLinksNonEnumerable } from "./harness-test-safety.mjs";
import { ensureWorkspaceTsHooks, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";
import { abortError, readJsonOverWsOrFallback as realReadJsonOverWsOrFallback, WORKSPACE_READ_ENDPOINT_BY_PATH } from "../assets/harness/channels.js";
import { classifyApiPriority, REQUEST_PRIORITY, resetRequestSchedulerForTests, runScheduledRequest } from "../assets/harness/core/request-scheduler.js";

ensureWorkspaceTsHooks();

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const PROTOCOL_ROOT = path.join(REPO_ROOT, "apps/elves-workspace/src/protocol");
const HARNESS_ROOT = path.join(REPO_ROOT, "assets/harness");

const {
  WINDOW_MODES,
  DEFAULT_MIN_WINDOW_TURNS,
  DEFAULT_ESTIMATED_TURN_HEIGHT,
  collectSelectionPinnedTurnIds,
  computeDistanceFromBottomPx,
  createWindowedTranscriptController,
  groupNavigationEntries,
  restoreScrollTopFromBottom,
} = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/windowed-transcript.ts");

const noop = () => {};
const asyncNoop = async () => {};

// ---------------------------------------------------------------------------
// 轻量纯 JS DOM 节点桩（零 jsdom / 零 vm / 零外部依赖）
// ---------------------------------------------------------------------------

function createMiniClassList(el) {
  const read = () =>
    String(el.className || "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  const write = list => {
    el.className = list.join(" ");
  };
  return {
    add(...names) {
      const set = new Set(read());
      for (const n of names) if (n) set.add(n);
      write([...set]);
    },
    remove(...names) {
      const drop = new Set(names);
      write(read().filter(n => !drop.has(n)));
    },
    contains(name) {
      return read().includes(name);
    },
    toggle(name, force) {
      const has = read().includes(name);
      const next = force === undefined ? !has : Boolean(force);
      if (next && !has) this.add(name);
      else if (!next && has) this.remove(name);
      return next;
    },
  };
}

function selectorMatches(el, selector) {
  const raw = String(selector || "").trim();
  if (!raw) return false;
  if (raw.includes(",")) return raw.split(",").some(part => selectorMatches(el, part));
  const clean = raw.startsWith(":scope >") ? raw.slice(":scope >".length).trim() : raw;
  if (clean === "[data-turn-id]") return Boolean(el.dataset?.turnId || el.getAttribute?.("data-turn-id"));
  if (clean.startsWith("[") && clean.endsWith("]")) {
    const attrName = clean.slice(1, -1).split("=")[0].trim();
    return Boolean(el.getAttribute?.(attrName));
  }
  const tagMatch = clean.match(/^([a-zA-Z0-9_-]+)/);
  if (tagMatch && el.tagName !== tagMatch[1].toUpperCase()) return false;
  const classMatches = [...clean.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map(m => m[1]);
  for (const cls of classMatches) {
    if (!el.classList?.contains(cls)) return false;
  }
  const attrMatches = [...clean.matchAll(/\[([a-zA-Z0-9_-]+)(?:=['"]?([^'"\]]+)['"]?)?\]/g)];
  for (const [, name, val] of attrMatches) {
    if (name === "open") {
      if (!el.open) return false;
      continue;
    }
    const actual = el.getAttribute?.(name);
    if (val === undefined ? actual == null : actual !== val) return false;
  }
  return true;
}

function makeMiniEl(tagName = "div", className = "", text = null) {
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    nodeType: 1,
    tagName: String(tagName || "div").toUpperCase(),
    className: String(className || ""),
    dataset: {},
    style: {},
    children: [],
    childNodes: [],
    parentNode: null,
    parentElement: null,
    isConnected: false,
    hidden: false,
    disabled: false,
    open: false,
    scrollTop: 0,
    scrollHeight: 600,
    clientHeight: 400,
    _rectTop: 0,
    _rectHeight: 40,
    _text: "",
    onclick: null,
    ontoggle: null,
    [Symbol.for("nodejs.util.inspect.custom")]() {
      const cls = this.className ? `.${this.className.trim().split(/\s+/).join(".")}` : "";
      const tid = this.dataset?.turnId ? ` data-turn-id="${this.dataset.turnId}"` : "";
      const key = this.dataset?.key ? ` data-key="${this.dataset.key}"` : "";
      return `<${this.tagName.toLowerCase()}${cls}${tid}${key}>`;
    },
    get firstChild() {
      return this.childNodes[0] || null;
    },
    get firstElementChild() {
      return this.children[0] || null;
    },
    get textContent() {
      if (this.childNodes.length === 0) return this._text;
      return this.childNodes.map(child => (child?.nodeType === 3 ? child.nodeValue : child?.textContent || "")).join("");
    },
    set textContent(value) {
      for (const child of this.childNodes) {
        if (child && typeof child === "object") {
          child.parentNode = null;
          child.parentElement = null;
        }
      }
      this.children = [];
      this.childNodes = [];
      this._text = value == null ? "" : String(value);
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
      if (name.startsWith("data-")) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = String(value);
      }
    },
    getAttribute(name) {
      if (attrs.has(name)) return attrs.get(name);
      if (name.startsWith("data-")) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        if (this.dataset[camel] !== undefined) return String(this.dataset[camel]);
      }
      return null;
    },
    removeAttribute(name) {
      attrs.delete(name);
      if (name.startsWith("data-")) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        delete this.dataset[camel];
      }
    },
    addEventListener(type, fn) {
      if (typeof fn !== "function") return;
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const type = event?.type;
      for (const fn of listeners.get(type) || []) fn(event);
    },
    click() {
      if (this.disabled) return;
      if (typeof this.onclick === "function") this.onclick({ target: this, currentTarget: this, preventDefault: noop, stopPropagation: noop });
      for (const fn of listeners.get("click") || []) fn({ target: this, currentTarget: this, preventDefault: noop, stopPropagation: noop });
    },
    getBoundingClientRect() {
      return { top: this._rectTop, bottom: this._rectTop + this._rectHeight, height: this._rectHeight, left: 0, right: 400, width: 400 };
    },
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode || cur.parentElement || null;
      }
      return false;
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.nodeType === 1 && selectorMatches(cur, selector)) return cur;
        cur = cur.parentElement || cur.parentNode || null;
      }
      return null;
    },
    _syncConnected(connected) {
      this.isConnected = connected;
      for (const child of this.children) child._syncConnected?.(connected);
    },
    append(...nodes) {
      for (const raw of nodes) {
        if (raw == null || raw === false) continue;
        const node =
          typeof raw === "string" || typeof raw === "number"
            ? makeMockDomLinksNonEnumerable({ nodeType: 3, nodeValue: String(raw), parentNode: null, parentElement: null })
            : raw;
        if (node.parentNode && node.parentNode !== this) node.remove?.();
        if (node.parentNode === this) {
          this.childNodes = this.childNodes.filter(c => c !== node);
          this.children = this.children.filter(c => c !== node);
        }
        node.parentNode = this;
        node.parentElement = this;
        this.childNodes.push(node);
        if (node.nodeType === 1) {
          this.children.push(node);
          node._syncConnected?.(this.isConnected);
        }
      }
    },
    insertBefore(node, refNode) {
      if (!refNode) {
        this.append(node);
        return node;
      }
      if (node.parentNode) node.remove?.();
      node.parentNode = this;
      node.parentElement = this;
      const cnIdx = this.childNodes.indexOf(refNode);
      if (cnIdx >= 0) this.childNodes.splice(cnIdx, 0, node);
      else this.childNodes.push(node);
      if (node.nodeType === 1) {
        const chIdx = this.children.indexOf(refNode);
        if (chIdx >= 0) this.children.splice(chIdx, 0, node);
        else this.children.push(node);
        node._syncConnected?.(this.isConnected);
      }
      return node;
    },
    replaceChildren(...nodes) {
      for (const old of this.childNodes) {
        if (old && typeof old === "object") {
          old.parentNode = null;
          old.parentElement = null;
          old._syncConnected?.(false);
        }
      }
      this.childNodes = [];
      this.children = [];
      this._text = "";
      this.append(...nodes);
    },
    remove() {
      const parent = this.parentNode;
      if (!parent) return;
      parent.childNodes = parent.childNodes.filter(c => c !== this);
      parent.children = parent.children.filter(c => c !== this);
      this.parentNode = null;
      this.parentElement = null;
      this._syncConnected?.(false);
    },
    replaceWith(nextNode) {
      const parent = this.parentNode;
      if (!parent) return;
      parent.insertBefore(nextNode, this);
      this.remove();
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const directOnly = String(selector || "")
        .trim()
        .startsWith(":scope >");
      const out = [];
      const walk = list => {
        for (const child of list) {
          if (child.nodeType !== 1) continue;
          if (selectorMatches(child, selector)) out.push(child);
          if (!directOnly) walk(child.children);
        }
      };
      walk(this.children);
      return out;
    },
  };
  el.classList = createMiniClassList(el);
  if (text != null) el.textContent = text;
  return makeMockDomLinksNonEnumerable(el);
}

function makeTextNode(text, parent) {
  const node = makeMockDomLinksNonEnumerable({ nodeType: 3, nodeValue: String(text), parentNode: parent, parentElement: parent });
  parent.childNodes.push(node);
  return node;
}

// ---------------------------------------------------------------------------
// 1. windowed-transcript.ts 纯核心窗口算法单元测试
// ---------------------------------------------------------------------------

test("windowed-transcript: 短会话（<= 18 轮）全量渲染且零 spacer 开销，超阈值进入虚拟化", () => {
  const ctrl = createWindowedTranscriptController();

  const empty = ctrl.computeVisibleWindow({ turns: [], viewportTop: 0, viewportHeight: 800 });
  assert.equal(empty.virtualized, false);
  assert.equal(empty.startIdx, -1);
  assert.equal(empty.endIdx, -1);
  assert.equal(empty.topGapPx, 0);
  assert.equal(empty.bottomGapPx, 0);
  assert.deepEqual(empty.renderedTurns, []);
  assert.deepEqual(empty.segments, []);

  const turns18 = Array.from({ length: DEFAULT_MIN_WINDOW_TURNS }, (_, i) => ({ id: `t-${i}` }));
  const shortRes = ctrl.computeVisibleWindow({ turns: turns18, viewportTop: 1200, viewportHeight: 600 });
  assert.equal(shortRes.virtualized, false);
  assert.equal(shortRes.startIdx, 0);
  assert.equal(shortRes.endIdx, DEFAULT_MIN_WINDOW_TURNS - 1);
  assert.equal(shortRes.topGapPx, 0);
  assert.equal(shortRes.bottomGapPx, 0);
  assert.equal(shortRes.omittedBefore, 0);
  assert.equal(shortRes.omittedAfter, 0);
  assert.equal(shortRes.renderedTurns.length, DEFAULT_MIN_WINDOW_TURNS);
  assert.equal(shortRes.totalHeightPx, DEFAULT_MIN_WINDOW_TURNS * DEFAULT_ESTIMATED_TURN_HEIGHT);

  const turns19 = Array.from({ length: DEFAULT_MIN_WINDOW_TURNS + 1 }, (_, i) => ({ id: `t-${i}` }));
  const virtRes = ctrl.computeVisibleWindow({
    turns: turns19,
    viewportTop: 0,
    viewportHeight: 400,
    overscanPx: 200,
  });
  assert.equal(virtRes.virtualized, true);
  assert.ok(virtRes.renderedTurns.length < turns19.length);
  assert.equal(virtRes.topGapPx, 0);
  assert.ok(virtRes.bottomGapPx > 0);
  assert.equal(virtRes.topGapPx + virtRes.renderedHeightPx + virtRes.bottomGapPx, virtRes.totalHeightPx);
});

test("windowed-transcript: 长会话（200 轮与 2,000 轮）精确切片、高度守恒与 maxRenderTurns 软上限", () => {
  for (const total of [200, 2000]) {
    const ctrl = createWindowedTranscriptController({
      estimatedTurnHeight: 240,
      maxHeightCacheSize: 2500,
    });
    const turns = Array.from({ length: total }, (_, i) => ({ id: `turn-${i}` }));
    let expectedTotalHeight = 0;
    for (let i = 0; i < total; i++) {
      if (i % 3 !== 0) {
        const h = 80 + ((i * 73) % 620);
        ctrl.setMeasuredHeight(turns[i].id, h);
        expectedTotalHeight += h;
      } else {
        expectedTotalHeight += 240;
      }
    }

    for (const ratio of [0, 0.25, 0.5, 0.85, 1]) {
      const viewportHeight = 800;
      const viewportTop = Math.max(0, Math.round(ratio * (expectedTotalHeight - viewportHeight)));
      const res = ctrl.computeVisibleWindow({
        turns,
        viewportTop,
        viewportHeight,
      });
      assert.equal(res.virtualized, true);
      assert.equal(res.totalHeightPx, expectedTotalHeight);
      assert.equal(res.topGapPx + res.renderedHeightPx + res.bottomGapPx, expectedTotalHeight, `total=${total} ratio=${ratio} 总高度必须精确守恒`);
      assert.equal(res.omittedBefore + res.renderedTurns.length + res.omittedAfter, total, `total=${total} ratio=${ratio} 轮次总数必须精确守恒`);
      assert.ok(res.renderedTurns.length > 0 && res.renderedTurns.length <= 80);

      // 校验 segments 分段总高度与总轮数同样严格守恒
      const segSpacerHeight = res.segments.filter(s => s.type === "spacer").reduce((acc, s) => acc + s.heightPx, 0);
      const segTurnCount = res.segments.filter(s => s.type === "turns").reduce((acc, s) => acc + s.turns.length, 0);
      assert.equal(segSpacerHeight, res.topGapPx + res.bottomGapPx);
      assert.equal(segTurnCount, res.renderedTurns.length);
    }

    // 极大视口 + 矮行高触发 maxRenderTurns 对称裁剪
    const capped = ctrl.computeVisibleWindow({
      turns,
      viewportTop: Math.floor(expectedTotalHeight / 2),
      viewportHeight: 30_000,
      overscanPx: 10_000,
      maxRenderTurns: 30,
    });
    assert.equal(capped.renderedTurns.length, 30);
    assert.equal(capped.topGapPx + capped.renderedHeightPx + capped.bottomGapPx, expectedTotalHeight);
  }
});

test("windowed-transcript: 选区/编辑/流式/锚点 Pin 保护绝不卸载且高度守恒，支持跨多轮正反向选区采集", () => {
  const ctrl = createWindowedTranscriptController({ estimatedTurnHeight: 200 });
  const turns = Array.from({ length: 200 }, (_, i) => ({ id: `t-${i}` }));

  ctrl.setPinnedTurns("editing", ["t-5"]);
  ctrl.pinTurn("t-195", "streaming");
  // 同一个轮次同时在 selection 与 editing 中被 Pin
  ctrl.setPinnedTurns("selection", ["t-5", "t-6"]);

  // 滚到中间（第 100 轮附近）
  const mid = ctrl.computeVisibleWindow({
    turns,
    viewportTop: 100 * 200,
    viewportHeight: 600,
    overscanPx: 400,
  });
  assert.equal(mid.virtualized, true);
  assert.ok(mid.startIdx > 10 && mid.endIdx < 190);
  assert.deepEqual(mid.pinnedRetainedIds, ["t-5", "t-6", "t-195"]);
  assert.ok(mid.visibleTurnIds.includes("t-5"));
  assert.ok(mid.visibleTurnIds.includes("t-6"));
  assert.ok(mid.visibleTurnIds.includes("t-195"));
  assert.equal(mid.topGapPx + mid.renderedHeightPx + mid.bottomGapPx, mid.totalHeightPx);
  assert.equal(mid.omittedBefore + mid.renderedTurns.length + mid.omittedAfter, turns.length);
  // segments 应准确切出前导空洞、t-5..t-6、中间空洞、连续视口窗口、后部空洞、t-195、尾部空洞
  const spacerSum = mid.segments.filter(s => s.type === "spacer").reduce((sum, s) => sum + s.heightPx, 0);
  assert.equal(spacerSum, mid.topGapPx + mid.bottomGapPx);
  assert.equal(mid.segments.filter(s => s.type === "turns").length, 3);

  // 清除 selection Pin 后，仍被 editing Pin 的 t-5 保持存活，t-6 释放
  ctrl.clearPinnedTurns("selection");
  assert.equal(ctrl.pinnedTurnIds.has("t-5"), true);
  assert.equal(ctrl.pinnedTurnIds.has("t-6"), false);

  // collectSelectionPinnedTurnIds：构造多轮 DOM 树测试正向、反向、折叠与容器外选区
  const container = makeMiniEl("div", "messages");
  container._syncConnected(true);
  const turnTextNodes = [];
  for (let i = 0; i < 8; i++) {
    const sec = makeMiniEl("section", "turn");
    sec.setAttribute("data-turn-id", `turn-${i}`);
    const p = makeMiniEl("p", "body");
    const txt = makeTextNode(`第 ${i} 轮正文`, p);
    sec.append(p);
    container.append(sec);
    turnTextNodes.push(txt);
  }
  const outside = makeMiniEl("div", "sidebar");
  const outsideText = makeTextNode("侧栏文字", outside);

  // 1) 折叠选区返回空集合
  assert.equal(collectSelectionPinnedTurnIds({ isCollapsed: true, anchorNode: turnTextNodes[2], focusNode: turnTextNodes[2] }, container).size, 0);
  // 2) 容器外选区返回空集合
  assert.equal(collectSelectionPinnedTurnIds({ isCollapsed: false, anchorNode: outsideText, focusNode: outsideText }, container).size, 0);
  // 3) 正向跨 5 轮选区（turn-2 -> turn-6），严格按文档顺序返回
  const forwardSet = collectSelectionPinnedTurnIds({ isCollapsed: false, anchorNode: turnTextNodes[2], focusNode: turnTextNodes[6] }, container);
  assert.deepEqual([...forwardSet], ["turn-2", "turn-3", "turn-4", "turn-5", "turn-6"]);

  // 4) 反向跨多轮选区（从下往上：anchor=turn-6, focus=turn-2），仍严格按文档顺序返回
  const backwardSet = collectSelectionPinnedTurnIds({ isCollapsed: false, anchorNode: turnTextNodes[6], focusNode: turnTextNodes[2] }, container);
  assert.deepEqual([...backwardSet], ["turn-2", "turn-3", "turn-4", "turn-5", "turn-6"]);

  // 5) Range 回退与容器节点偏移定位
  const rangeSet = collectSelectionPinnedTurnIds(
    {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({ startContainer: container, startOffset: 1, endContainer: container, endOffset: 3 }),
    },
    container,
  );
  assert.deepEqual([...rangeSet], ["turn-1", "turn-2", "turn-3"]);
});

test("windowed-transcript: live-tail ↔ detached-window 双模式切换与统一窗口边界元数据", () => {
  const ctrl = createWindowedTranscriptController();
  assert.equal(ctrl.mode, WINDOW_MODES.LIVE_TAIL);
  assert.equal(ctrl.isLiveTail(), true);
  assert.equal(ctrl.isDetached(), false);
  assert.equal(ctrl.olderCursor, null);
  assert.equal(ctrl.anchorTurnId, null);
  assert.equal(ctrl.hasNewer, false);

  ctrl.setOlderCursor("180");
  assert.equal(ctrl.olderCursor, "180");
  assert.equal(ctrl.hasOlder, true, "LIVE_TAIL 下设置 olderCursor 须同步 hasOlder");

  ctrl.enterDetachedWindow({
    anchorTurnId: "t-420",
    anchorTurnSeq: 420,
    hasOlder: true,
    hasNewer: true,
    totalTurns: 1200,
  });
  assert.equal(ctrl.mode, WINDOW_MODES.DETACHED);
  assert.equal(ctrl.isDetached(), true);
  assert.equal(ctrl.isLiveTail(), false);
  assert.equal(ctrl.olderCursor, null, "进入分离窗口须清空旧实时尾游标");
  assert.equal(ctrl.anchorTurnId, "t-420");
  assert.equal(ctrl.anchorTurnSeq, 420);
  assert.equal(ctrl.hasOlder, true);
  assert.equal(ctrl.hasNewer, true);
  assert.equal(ctrl.totalTurns, 1200);
  assert.equal(ctrl.pinnedTurnIds.has("t-420"), true, "锚点轮次须自动纳入 Pin 保护");

  ctrl.updateWindowMeta({ hasOlder: false, totalTurns: 1205 });
  assert.equal(ctrl.hasOlder, false);
  assert.equal(ctrl.hasNewer, true);
  assert.equal(ctrl.totalTurns, 1205);

  ctrl.returnToLiveTail({ olderCursor: "1200", hasOlder: true, totalTurns: 1210 });
  assert.equal(ctrl.mode, WINDOW_MODES.LIVE_TAIL);
  assert.equal(ctrl.isLiveTail(), true);
  assert.equal(ctrl.isDetached(), false);
  assert.equal(ctrl.olderCursor, "1200");
  assert.equal(ctrl.anchorTurnId, null);
  assert.equal(ctrl.anchorTurnSeq, null);
  assert.equal(ctrl.hasNewer, false);
  assert.equal(ctrl.hasOlder, true);
  assert.equal(ctrl.totalTurns, 1210);
  assert.equal(ctrl.pinnedTurnIds.has("t-420"), false, "回到 live-tail 后须释放旧锚点 Pin");
});

test("windowed-transcript: heightByTurnId LRU 缓存上限回收与非法高度防御", () => {
  const ctrl = createWindowedTranscriptController({
    estimatedTurnHeight: 200,
    maxHeightCacheSize: 3,
  });

  assert.equal(ctrl.setMeasuredHeight("t-bad", 0), false);
  assert.equal(ctrl.setMeasuredHeight("t-bad2", -50), false);
  assert.equal(ctrl.setMeasuredHeight("t-bad3", Number.NaN), false);
  assert.equal(ctrl.heightByTurnId.size, 0);

  ctrl.recordMeasuredHeights([
    ["t-1", 110],
    ["t-2", 220],
    ["t-3", 330],
  ]);
  assert.equal(ctrl.heightByTurnId.size, 3);
  // 刷新 t-1，使其成为最新，随后写入 t-4 时最久未用的 t-2 应被淘汰
  ctrl.setMeasuredHeight("t-1", 115);
  ctrl.setMeasuredHeight("t-4", 440);
  assert.equal(ctrl.heightByTurnId.size, 3);
  assert.equal(ctrl.heightByTurnId.has("t-2"), false);
  assert.equal(ctrl.getTurnHeight("t-2"), 200, "被淘汰条目回退 estimatedTurnHeight");
  assert.equal(ctrl.getTurnHeight("t-1"), 115);
  assert.equal(ctrl.getTurnHeight("t-4"), 440);
});

test("windowed-transcript: distanceFromBottomPx 贴底坐标系往返与流式增长稳定保持", () => {
  const distBottom = computeDistanceFromBottomPx(5000, 4200, 800);
  assert.equal(distBottom, 0);
  assert.equal(restoreScrollTopFromBottom(5000, 800, distBottom), 4200);

  // 位于历史中间距底 1350px，底部流式增高 420px 后仍精确保持距底 1350px
  const distMid = computeDistanceFromBottomPx(5000, 2850, 800);
  assert.equal(distMid, 1350);
  assert.equal(restoreScrollTopFromBottom(5000, 800, distMid), 2850);
  assert.equal(restoreScrollTopFromBottom(5420, 800, distMid), 3270);

  // 越界输入自动安全钳位
  assert.equal(computeDistanceFromBottomPx(400, 999, 800), 0);
  assert.equal(restoreScrollTopFromBottom(500, 800, 200), 0);
  assert.equal(restoreScrollTopFromBottom(5000, 800, 999999), 0);
});

test("windowed-transcript: OPT-012 64 项稳定导航分组（0 / 64 / 65 / 1,000 / 10,000 与增量引用复用）", () => {
  assert.deepEqual(groupNavigationEntries([]), []);

  const makeEntries = n =>
    Array.from({ length: n }, (_, i) => ({
      turnSeq: i,
      turnId: `turn-id-${i}`,
      preview: `问题 ${i}`,
    }));

  const g64 = groupNavigationEntries(makeEntries(64));
  assert.equal(g64.length, 1);
  assert.equal(g64[0].count, 64);
  assert.equal(g64[0].label, "1–64");
  assert.equal(g64[0].firstTurnId, "turn-id-0");
  assert.equal(g64[0].lastTurnId, "turn-id-63");

  const g65 = groupNavigationEntries(makeEntries(65));
  assert.equal(g65.length, 2);
  assert.equal(g65[0].count, 64);
  assert.equal(g65[1].count, 1);
  assert.equal(g65[1].label, "65");
  assert.equal(g65[0].key, g64[0].key, "首组 key 跨边界追加必须稳定不变");

  const entries1000 = makeEntries(1000);
  const g1000 = groupNavigationEntries(entries1000);
  assert.equal(g1000.length, Math.ceil(1000 / 64)); // 16 组
  assert.equal(g1000.at(-1).count, 1000 - 15 * 64); // 40 项

  // 增量尾部追加 5 条并传入 prevGroups：前 15 组引用严格复用，末组 key 不变
  const entries1005 = [
    ...entries1000,
    ...Array.from({ length: 5 }, (_, k) => ({
      turnSeq: 1000 + k,
      turnId: `turn-id-${1000 + k}`,
      preview: `新增 ${k}`,
    })),
  ];
  const g1005 = groupNavigationEntries(entries1005, { prevGroups: g1000 });
  assert.equal(g1005.length, 16);
  for (let i = 0; i < 15; i++) {
    assert.strictEqual(g1005[i], g1000[i], `未变化的第 ${i} 组须严格复用旧对象引用避免抖动`);
  }
  assert.equal(g1005[15].key, g1000[15].key, "追加同组条目时末组 key 必须稳定");
  assert.equal(g1005[15].count, 45);
  assert.equal(g1005[15].lastTurnSeq, 1004);

  const g10000 = groupNavigationEntries(makeEntries(10_000));
  assert.equal(g10000.length, Math.ceil(10_000 / 64)); // 157 组
  assert.equal(g10000[0].startOrdinal, 1);
  assert.equal(g10000.at(-1).endOrdinal, 10_000);
});

// ---------------------------------------------------------------------------
// 2. api.ts 新增只读封装与 request-scheduler.js P0 优先级
// ---------------------------------------------------------------------------

test("request-scheduler: turnIndex / turnsAround / hydrateOutput 均归属 P0 交互读优先级且直通不被后台请求阻塞", async () => {
  resetRequestSchedulerForTests();
  try {
    for (const p of ["/api/read/turnIndex", "/api/read/turnsAround", "/api/read/hydrateOutput"]) {
      assert.equal(classifyApiPriority(p), REQUEST_PRIORITY.P0, `${p} 须与 /api/read/history 一致归属 P0`);
      assert.equal(classifyApiPriority(p, { resourcePriority: "background" }), REQUEST_PRIORITY.P0);
    }

    // 占满全部 2 个 aux HTTP 槽位后，P0 的 hydrateOutput 必须立刻获得槽位直通
    const releases = [];
    const holdAux = () =>
      runScheduledRequest({
        priority: REQUEST_PRIORITY.P2,
        run: async (_sig, acquireSlot) => {
          const release = await acquireSlot();
          releases.push(release);
          return "held";
        },
      });
    await holdAux();
    await holdAux();

    let p0GrantedImmediately = false;
    await runScheduledRequest({
      priority: classifyApiPriority("/api/read/hydrateOutput"),
      run: async (_sig, acquireSlot) => {
        const release = await acquireSlot();
        p0GrantedImmediately = true;
        release();
        return "ok";
      },
    });
    assert.equal(p0GrantedImmediately, true, "aux 槽位占满时 P0 交互读仍须直通不排队");
    for (const r of releases) r();
  } finally {
    resetRequestSchedulerForTests();
  }
});

test("api.js: readTurnIndex / readTurnsAround / hydrateToolOutput 路由封装、WS/HTTP 回退与错误归属标注", async () => {
  ensureProtocolTsHook();
  const wsCalls = [];
  const httpCalls = [];
  let wsHandler = async (action, body) => ({
    status: 200,
    body: { ok: true, via: "ws", action, body },
  });
  let httpHandler = async (reqPath, init) => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => ({ ok: true, via: "http", path: reqPath, body: JSON.parse(init.body) }),
  });

  const channelStub = {
    WORKSPACE_READ_ENDPOINT_BY_PATH,
    activateRemoteChannels: noop,
    measurementsExcludingOrigin: () => [],
    raceRemoteRead: asyncNoop,
    abortError,
    validateRemoteReceipt: value => value,
    requestReadOverWs: async (action, body, signal) => {
      wsCalls.push({ action, body, signal });
      return wsHandler(action, body, signal);
    },
    readJsonOverWsOrFallback: options => realReadJsonOverWsOrFallback({ ...options, readOverWs: channelStub.requestReadOverWs }),
    requestRemote: async (reqPath, init, handler) => {
      httpCalls.push({ path: reqPath, init });
      const resp = await httpHandler(reqPath, init);
      return handler(resp);
    },
  };

  const mocks = {};
  mocks[path.join(HARNESS_ROOT, "channels.js")] = channelStub;
  mocks[path.join(HARNESS_ROOT, "diagnostics.js")] = { receiveDiagnosticRequest: noop };
  mocks[path.join(HARNESS_ROOT, "pwa.js")] = { beginPwaForegroundWork: () => noop };
  addDualMock(mocks, "core/actions", { requireAuthentication: noop });
  addDualMock(mocks, "core/state", { session: { device: { id: "dev-1", createdAtMs: 12345 } } });
  addDualMock(mocks, "session/capabilities", { threadActionReadOnly: () => false });
  addDualMock(mocks, "session/connection-state", { currentChannelMeasurements: () => [], markMessageChannelUnavailable: noop });
  addDualMock(mocks, "sidebar/deletion-state", { threadDeleted: () => false, threadDeletionLocked: () => false });

  await withHarnessMocks(
    mocks,
    async loader => {
      const apiMod = await loader.importModule("api.ts");
      const { readTurnIndex, readTurnsAround, hydrateToolOutput } = apiMod;

      // 1) 参数校验拒绝
      await assert.rejects(
        () => readTurnIndex(""),
        err => err.code === 400 && err.notSubmitted === true,
      );
      await assert.rejects(
        () => readTurnsAround("th-1", {}),
        err => err.code === 400 && err.notSubmitted === true,
      );
      await assert.rejects(
        () => hydrateToolOutput("th-1", "   "),
        err => err.code === 400 && err.notSubmitted === true,
      );

      // 2) WS 快车道命中
      const idxRes = await readTurnIndex("th-1");
      assert.equal(idxRes.via, "ws");
      assert.equal(idxRes.action, "turnIndex");
      assert.deepEqual(idxRes.body, { threadId: "th-1" });

      const aroundRes = await readTurnsAround("th-1", { turnSeq: 42, turnId: "t-42", before: 15, after: 10 });
      assert.equal(aroundRes.via, "ws");
      assert.equal(aroundRes.action, "turnsAround");
      assert.deepEqual(aroundRes.body, { threadId: "th-1", turnSeq: 42, turnId: "t-42", before: 15, after: 10 });

      const hydRes = await hydrateToolOutput("th-1", "blob-abc");
      assert.equal(hydRes.via, "ws");
      assert.equal(hydRes.action, "hydrateOutput");
      assert.deepEqual(hydRes.body, { threadId: "th-1", blobId: "blob-abc" });

      // 3) WS 不可用时回退 HTTP
      wsHandler = async () => null;
      const fallbackRes = await hydrateToolOutput("th-2", "blob-fallback");
      assert.equal(fallbackRes.via, "http");
      assert.equal(fallbackRes.path, "/api/read/hydrateOutput");
      assert.deepEqual(fallbackRes.body, { threadId: "th-2", blobId: "blob-fallback" });
      assert.equal(httpCalls.length, 1);

      // 4) 服务端 404/503 错误附带 readThreadId / readThreadScope 归属标注
      wsHandler = async (action, body) => ({
        status: 404,
        body: { ok: false, message: `${action} missing`, threadId: body.threadId },
      });
      const expectedScope = JSON.stringify(["dev-1", 12345]);
      for (const invoke of [
        () => readTurnIndex("th-err-1"),
        () => readTurnsAround("th-err-2", { turnId: "t-9" }),
        () => hydrateToolOutput("th-err-3", "blob-404"),
      ]) {
        await assert.rejects(invoke, err => {
          assert.equal(err.code, 404);
          assert.equal(err.readThreadScope, expectedScope);
          assert.match(err.readThreadId, /^th-err-[123]$/);
          return true;
        });
      }
    },
    { assetRoot: PROTOCOL_ROOT },
  );
});

test("回归 [ARCH-004 R1 / 项 2 纯算法]：groupNavigationEntries 对 loaded / itemId / userPreview / turnId 变更不再误复用旧分组", () => {
  const prevEntries = [
    { turnId: "t-0", turnSeq: 0, loaded: false, itemId: null, userPreview: "旧截断预览" },
    { turnId: "t-1", turnSeq: 1, loaded: true, itemId: "u-1", userPreview: "完整提问 1" },
  ];
  const prevGroups = groupNavigationEntries(prevEntries, { groupSize: 64 });

  // 1) 完全等价的副本：必须复用原分组对象引用
  const sameGroups = groupNavigationEntries(
    prevEntries.map(e => ({ ...e })),
    { groupSize: 64, prevGroups },
  );
  assert.strictEqual(sameGroups[0], prevGroups[0], "关键状态字段均未变时应继续复用旧分组引用");

  // 2) loaded 从 false -> true：必须产出新分组对象
  const loadedChanged = groupNavigationEntries([{ ...prevEntries[0], loaded: true }, { ...prevEntries[1] }], { groupSize: 64, prevGroups });
  assert.notStrictEqual(loadedChanged[0], prevGroups[0]);
  assert.equal(loadedChanged[0].entries[0].loaded, true);

  // 3) itemId 更新：必须产出新分组对象
  const itemIdChanged = groupNavigationEntries([{ ...prevEntries[0], itemId: "u-0" }, { ...prevEntries[1] }], {
    groupSize: 64,
    prevGroups,
  });
  assert.notStrictEqual(itemIdChanged[0], prevGroups[0]);
  assert.equal(itemIdChanged[0].entries[0].itemId, "u-0");

  // 4) userPreview 更新：必须产出新分组对象
  const previewChanged = groupNavigationEntries([{ ...prevEntries[0], userPreview: "完整补载后的用户提问" }, { ...prevEntries[1] }], {
    groupSize: 64,
    prevGroups,
  });
  assert.notStrictEqual(previewChanged[0], prevGroups[0]);
  assert.equal(previewChanged[0].entries[0].userPreview, "完整补载后的用户提问");

  // 5) turnId 补齐（seq:0 -> turnId）：必须产出新分组对象
  const seqOnlyPrev = groupNavigationEntries([{ turnSeq: 0, loaded: false, itemId: null, userPreview: "远端项" }], { groupSize: 64 });
  const seqPromoted = groupNavigationEntries([{ turnId: "srv-0", turnSeq: 0, loaded: true, itemId: "u-srv-0", userPreview: "远端项" }], {
    groupSize: 64,
    prevGroups: seqOnlyPrev,
  });
  assert.notStrictEqual(seqPromoted[0], seqOnlyPrev[0]);
  assert.equal(seqPromoted[0].entries[0].turnId, "srv-0");
});

// ---------------------------------------------------------------------------
// 3. LPK-transcript-01：会话正文事件行、工具展示、子代理状态与输出分页/补水回归
// ---------------------------------------------------------------------------

const { taskNoticeText, visibleTaskTurn } = await import("../assets/harness/background-tasks.js");
const viewProjectors = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
const activityStreamMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/activityStreamModel.ts");
const toolPresentationMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/toolPresentationModel.ts");
const subagentsProto = await importWorkspaceModule("apps/elves-workspace/src/protocol/messages/subagents.ts");
const optionsStateProto = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/options-state.ts");
const compactionProto = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/compaction.ts");
const coreStateProto = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
const coreStoreProto = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/store.ts");

// 原旧用例：scripts/harness-ui-state/09-claude-codex-history-models.case.mjs:2549「后台任务只渲染原生续跑，失败与旧缓存均不切断原回复」
// 及 scripts/harness-ui-state/05-goal-queue-compaction.case.mjs:4627「Claude 自动续跑提示使用中文，recap 沿用原生前缀，未知写法保留原文」
test("LP-0337: 后台任务只渲染原生续跑，失败与旧缓存均不切断原回复且不留空轮次", () => {
  for (const [kind, status, label] of [
    ["progress", "notified", "后台命令仍在运行"],
    ["timer", "triggered", "定时器已触发"],
    ["agentReply", "received", "子代理已回信"],
  ]) {
    const item = { id: `agy-${kind}`, type: "backgroundTaskContinuation", source: "antigravity", taskId: "native", kind, status };
    assert.equal(taskNoticeText(item).label, `${label} · AGY 自动继续`);
    assert.equal(taskNoticeText({ ...item, status: "completed" }), null);
    assert.equal(taskNoticeText({ ...item, source: "codex" }), null);
    const projected = viewProjectors.projectTurnsToTranscript([{ id: `turn-agy-${kind}`, status: "completed", items: [item] }], {
      backend: "antigravity",
    });
    assert.equal(projected.length, 1, `AGY ${kind} 原生续跑必须投影为事件行`);
    assert.equal(projected[0].role, "system");
    assert.equal(typeof viewProjectors.buildTranscriptEventPresentation, "function");
    const pres = viewProjectors.buildTranscriptEventPresentation(projected[0].eventPayload);
    assert.equal(pres.label, `${label} · AGY 自动继续`);
    assert.equal(pres.variantClass, "task-notification");
    assert.equal(pres.iconKind, "play");
  }

  for (const [source, name] of [
    ["claude", "Claude"],
    ["antigravity", "AGY"],
    ["codex", "Codex"],
  ]) {
    const confirmed = {
      id: "notice",
      taskId: "task",
      source,
      type: "backgroundTaskContinuation",
      status: "completed",
      kind: "command",
      summary: " \t原生摘要\r\n",
    };
    assert.deepEqual(taskNoticeText(confirmed), {
      label: `后台命令已完成 · ${name} 自动继续`,
      description: " \t原生摘要\r\n",
    });
    for (const status of ["running", "failed", "stopped", "killed", "canceled", "cancelled", undefined]) {
      assert.equal(taskNoticeText({ ...confirmed, status }), null);
    }
    assert.equal(taskNoticeText({ ...confirmed, source: "unknown" }), null);
    assert.equal(taskNoticeText({ ...confirmed, taskId: "" }), null);

    const last = { id: "reply", type: "agentMessage", text: "  真实回复  " };
    const error = { id: "err", type: "error", message: "  原生错误\r\n" };
    const hidden = { ...confirmed, id: "hidden-old", type: "claudeTaskNotification" };
    const turn = { id: `t-${source}`, status: "completed", items: [confirmed, error, last, hidden] };
    const visible = visibleTaskTurn(turn);
    assert.deepEqual(visible.items, [confirmed, error, last]);
    assert.equal(turn.items.length, 4, "不能改写原轮次或原回复");
    assert.equal(visibleTaskTurn(visible), visible);

    const projected = viewProjectors.projectTurnsToTranscript([turn], { backend: source });
    assert.equal(turn.items.length, 4, "投影不得原地修改 turn.items");
    assert.ok(projected.some(entry => entry.role === "assistant" && entry.text === last.text));
    const notices = projected.filter(entry => entry.role === "system" && entry.eventPayload?.type === "backgroundTaskContinuation");
    assert.equal(notices.length, 1, "只应渲染 1 条原生续跑通知");
    assert.equal(viewProjectors.buildTranscriptEventPresentation(notices[0].eventPayload).label, `后台命令已完成 · ${name} 自动继续`);
    const activities = projected.filter(entry => entry.role === "activity");
    assert.ok(!activities.some(act => (act.activityEntries || []).some(e => e.id === "notice")));
  }

  // Claude 监控收到事件渲染，失败/旧缓存及 W1 定时任务（kind="schedule"）不渲染
  const monitorProjected = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-monitor",
        status: "completed",
        items: [
          { id: "m1", type: "claudeTaskNotification", source: "claude", kind: "monitor", summary: 'Monitor event: "等待"', event: "EXIT=0" },
          { id: "s1", type: "claudeTaskNotification", source: "claude", kind: "schedule", summary: "定时触发", event: "Running" },
        ],
      },
    ],
    { backend: "claude" },
  );
  assert.equal(monitorProjected.length, 1, "监控事件应渲染，W1 定时任务不应渲染");
  assert.deepEqual(
    {
      label: viewProjectors.buildTranscriptEventPresentation(monitorProjected[0].eventPayload).label,
      description: viewProjectors.buildTranscriptEventPresentation(monitorProjected[0].eventPayload).description,
    },
    { label: "监控收到事件", description: 'Monitor event: "等待"\nEXIT=0' },
  );

  // 仅含失败旧缓存通知的轮次不留下空轮次或完成分隔线
  const silentProjected = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "silent",
        _claudeAutoTurn: true,
        status: "completed",
        items: [{ id: "f1", type: "claudeTaskNotification", status: "failed", source: "claude" }],
      },
    ],
    { backend: "claude" },
  );
  assert.equal(silentProjected.length, 0, "不留下空轮次或完成分隔线");
});

// 原旧用例：scripts/harness-ui-state/09-claude-codex-history-models.case.mjs:4793「Claude 已接收但未启动时显示等待提示，执行与完成后自然接替，不改变真实执行状态」
test("LP-0615: Claude 已接收待启动按 nativeDialog 区分 5 种等待文案并产出活动占位，非待启动不误显", () => {
  const baseTurn = {
    id: "accepted",
    _nativeUserId: "native-accepted",
    status: "pending",
    turnStartedAtMs: Date.now() - 3000,
    items: [{ id: "input", type: "userMessage", text: "测试消息" }],
  };
  const cases = [
    [null, "已接收，等待 Claude 开始"],
    [{ kind: "model", state: "waiting" }, "已接收，等待确认模型切换"],
    [{ kind: "effort", state: "waiting" }, "已接收，等待确认思考深度切换"],
    [{ kind: "unknown", state: "waiting" }, "已接收，等待 Claude 本机确认"],
    [{ kind: "model", state: "submitted" }, "已接收，正在确认操作结果"],
  ];
  for (const [nativeDialog, expectedLabel] of cases) {
    const projected = viewProjectors.projectTurnsToTranscript([baseTurn], {
      backend: "claude",
      threadRunning: false,
      nativeDialog,
    });
    const act = projected.find(entry => entry.role === "activity");
    assert.ok(act, `nativeDialog=${JSON.stringify(nativeDialog)} 时应渲染待启动活动占位`);
    assert.equal(act.activitySummaryLabel, expectedLabel);
    assert.equal(act.activityRunning, false);
    assert.equal(act.activityStartedAtMs, null);
    assert.equal(act.activityDurationMs, null);
    assert.equal(baseTurn.status, "pending", "等待提示不得改写原轮次状态");
  }

  // 完成后不再保留待启动占位
  const doneProjected = viewProjectors.projectTurnsToTranscript(
    [
      {
        ...baseTurn,
        status: "completed",
        _nativeDone: true,
        items: [...baseTurn.items, { id: "reply", type: "agentMessage", text: "已完成", phase: "final_answer" }],
      },
    ],
    { backend: "claude", threadRunning: false },
  );
  assert.equal(
    doneProjected.some(entry => entry.role === "activity"),
    false,
    "已完成后不能继续保留待启动占位",
  );

  // 非待启动轮次不误显
  for (const invalidTurn of [
    { ...baseTurn, _nativeUserId: undefined },
    { ...baseTurn, status: "unknown" },
    { ...baseTurn, _nativeDone: true },
    { ...baseTurn, items: [{ id: "input", type: "userMessage", text: "测试", remotePendingInput: true }] },
  ]) {
    const projected = viewProjectors.projectTurnsToTranscript([invalidTurn], { backend: "claude", threadRunning: false });
    assert.equal(
      projected.some(entry => entry.role === "activity"),
      false,
    );
  }

  // 原旧逻辑：assets/harness/features/messages/activity-state.js:263 workGroupSummary 无路径 fileChange 汇总文案“有文件修改”
  const withPaths = activityStreamMod.summarizeActivitySteps(
    [
      { id: "fc-1", kind: "fileChange", title: "修改文件", status: "completed", paths: ["src/a.ts", "src/b.ts"] },
      { id: "fc-2", kind: "fileChange", title: "修改文件", status: "completed", paths: ["src/a.ts"] },
    ],
    false,
  );
  assert.ok(withPaths.description.includes("2 个文件修改"), `有路径时应按去重路径数展示，实测：${withPaths.description}`);
  const withoutPaths = activityStreamMod.summarizeActivitySteps(
    [
      { id: "fc-3", kind: "fileChange", title: "修改文件", status: "completed" },
      { id: "fc-4", kind: "fileChange", title: "修改文件", status: "completed", paths: [] },
    ],
    false,
  );
  assert.ok(withoutPaths.description.includes("有文件修改"), `无具体路径的 fileChange 必须汇总为“有文件修改”，实测：${withoutPaths.description}`);
  assert.equal(withoutPaths.description.includes("2 个文件修改"), false, "无路径时不得以条目数冒充文件数");
});

// 原旧用例：scripts/harness-ui-state/05-goal-queue-compaction.case.mjs:4653-4675「Claude 自动续跑提示使用中文，recap 沿用原生前缀，未知写法保留原文」
test("LP-0618: transcriptModelName / claudeEventText 全分支与非压缩事件行投影恢复", () => {
  assert.equal(typeof viewProjectors.transcriptModelName, "function");
  assert.equal(typeof viewProjectors.buildTranscriptEventPresentation, "function");

  // 1) transcriptModelName：空值返回“未知模型”，目录查 displayName，未命中回退原 ID
  const prevModels = optionsStateProto.models;
  try {
    optionsStateProto.setModels([{ id: "claude-sonnet-4-5", model: "claude-sonnet-4-5", displayName: "Claude Sonnet 4.5" }]);
    assert.equal(viewProjectors.transcriptModelName(""), "未知模型");
    assert.equal(viewProjectors.transcriptModelName(undefined), "未知模型");
    assert.equal(viewProjectors.transcriptModelName("claude-sonnet-4-5"), "Claude Sonnet 4.5");
    assert.equal(viewProjectors.transcriptModelName("gpt-5.4"), "gpt-5.4");
  } finally {
    optionsStateProto.setModels(prevModels);
  }

  // 2) claudeLocalCommand & claudeNotice 全分支文案
  const ev = item => viewProjectors.buildTranscriptEventPresentation(item);
  assert.deepEqual(
    {
      label: ev({ type: "claudeLocalCommand", name: "/resume", args: "", output: "已在后台运行" }).label,
      description: ev({ type: "claudeLocalCommand", name: "/resume", args: "", output: "已在后台运行" }).description,
    },
    { label: "终端执行了 /resume", description: "已在后台运行" },
  );
  assert.deepEqual(
    {
      label: ev({ type: "claudeLocalCommand", name: "/context", args: "", via: "sdk", output: "## Context Usage" }).label,
      description: ev({ type: "claudeLocalCommand", name: "/context", args: "", via: "sdk", output: "## Context Usage" }).description,
    },
    { label: "执行了 /context", description: "## Context Usage" },
  );
  assert.equal(ev({ type: "claudeLocalCommand", name: "/usage", args: "", via: "sdk", output: null }).label, "执行了 /usage");
  assert.equal(ev({ type: "claudeLocalCommand", name: "/skills", output: null }).description, "尚未收到命令输出。");
  assert.equal(ev({ type: "claudeLocalCommand", name: "/skills", output: "" }).description, "命令没有输出。");
  assert.equal(ev({ type: "claudeLocalCommand", name: "", args: "", output: "" }).label, "终端执行了 本地命令");

  assert.equal(ev({ type: "claudeNotice", kind: "awaySummary", text: "已问候" }).label, "※ recap: 已问候");
  assert.equal(ev({ type: "claudeNotice", kind: "awaySummary", text: "" }).description, "原生回顾没有内容。");
  assert.deepEqual(
    {
      label: ev({ type: "claudeNotice", kind: "stopHook", prevented: true, reason: "测试未通过", errors: ["exit 2"] }).label,
      description: ev({ type: "claudeNotice", kind: "stopHook", prevented: true, reason: "测试未通过", errors: ["exit 2"] }).description,
    },
    { label: "Stop Hook 阻止了继续执行", description: "测试未通过\nexit 2" },
  );
  assert.deepEqual(
    {
      label: ev({ type: "claudeNotice", kind: "stopHook", prevented: false }).label,
      description: ev({ type: "claudeNotice", kind: "stopHook", prevented: false }).description,
    },
    { label: "Stop Hook 执行出错", description: "原生记录没有提供原因。" },
  );
  assert.equal(ev({ type: "claudeNotice", kind: "informational", text: "x".repeat(130) }).label, `Claude 提示：${"x".repeat(120)}…`);
  assert.equal(ev({ type: "claudeNotice", kind: "informational", text: "" }).description, "原生提示没有内容。");

  // 3) workspaceViewProjectors 不再静默丢弃 claudeLocalCommand / claudeNotice / goalCompleted
  const projected = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-events",
        status: "completed",
        items: [
          { id: "cmd1", type: "claudeLocalCommand", name: "/resume", args: "", output: "ok" },
          { id: "n1", type: "claudeNotice", kind: "stopHook", prevented: true, reason: "阻止原因" },
          { id: "reply", type: "agentMessage", text: "回复正文", phase: "final_answer" },
          { id: "g1", type: "goalCompleted", outcome: "completed", objective: "目标达成" },
        ],
      },
    ],
    { backend: "claude" },
  );
  const systemEvents = projected.filter(entry => entry.role === "system");
  assert.deepEqual(
    systemEvents.map(entry => entry.eventPayload?.type),
    ["claudeLocalCommand", "claudeNotice", "goalCompleted"],
    "投影层必须保留全部事件行而不是仅保留 contextCompaction",
  );
});

// 原旧用例：scripts/harness-ui-state/05-goal-queue-compaction.case.mjs:1432-1438 & item-presentation.js:199,245-261
test("LP-0619: 压缩进行中动态读取 compactionQueueSendReason，且 modelChanged / modelRerouted 完整投影", () => {
  const threadId = "th-lp0619-compact";
  // 1) modelChanged / modelRerouted 在 projectTurnsToTranscript 中不再被丢弃，且透传 threadId 给 contextCompaction
  const projected = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-model",
        status: "completed",
        items: [
          {
            id: "mc1",
            type: "modelChanged",
            fromModel: "gpt-5",
            toModel: "gpt-5",
            fromEffort: "medium",
            toEffort: "high",
            source: "claude",
            remoteInlineEvent: true,
          },
          { id: "mr1", type: "modelRerouted", fromModel: "", toModel: "gpt-5.4", reason: "配额切换" },
          { id: "cmp-live", type: "contextCompaction", status: "running", completed: false },
        ],
      },
    ],
    { backend: "codex", threadId },
  );
  const modelEvents = projected.filter(entry => entry.role === "system");
  assert.deepEqual(
    modelEvents.map(entry => entry.eventPayload?.type),
    ["modelChanged", "modelRerouted"],
  );
  const mcPres = viewProjectors.buildTranscriptEventPresentation(modelEvents[0].eventPayload);
  assert.equal(mcPres.label, "思考深度已从 中 更改为 高");
  assert.equal(mcPres.description, "已根据 Claude 原生实际请求确认，从此处开始使用此配置。");
  assert.equal(mcPres.iconKind, "model");
  const mrPres = viewProjectors.buildTranscriptEventPresentation(modelEvents[1].eventPayload);
  assert.equal(mrPres.label, "模型已从 未知模型 重新路由到 gpt-5.4");
  assert.match(mrPres.description, /原因：配额切换/);
  const cmpRow = projected.find(entry => entry.role === "compaction");
  assert.equal(cmpRow?.eventPayload?.threadId, threadId, "压缩事件载荷须透传 threadId 供动态查询队列原因");

  // 2) compactionQueueSendReason 动态影响压缩进行中气泡说明
  const prevSession = coreStateProto.session;
  try {
    coreStateProto.setSession({ device: { id: "dev-new" }, capabilities: { compactionQueueSend: true } });
    compactionProto.compactions.set(threadId, {
      state: "running",
      threadId,
      deviceId: "dev-old",
      acknowledged: true,
      nativeConfirmed: true,
    });
    const oldDevicePres = viewProjectors.buildTranscriptEventPresentation({
      id: "cmp-1",
      type: "contextCompaction",
      threadId,
      status: "running",
      completed: false,
    });
    assert.match(oldDevicePres.description, /旧设备授权/, "旧设备授权的压缩应动态展示真实队列阻止原因");

    compactionProto.compactions.set(threadId, {
      state: "running",
      threadId,
      deviceId: "dev-new",
      acknowledged: true,
      nativeConfirmed: true,
    });
    coreStateProto.setSession({ device: { id: "dev-new" }, capabilities: { compactionQueueSend: false } });
    const unsupportedPres = viewProjectors.buildTranscriptEventPresentation({
      id: "cmp-2",
      type: "contextCompaction",
      threadId,
      status: "running",
      completed: false,
    });
    assert.match(unsupportedPres.description, /不支持压缩期间排队/, "服务不支持压缩期间排队时应展示真实原因");
    assert.doesNotMatch(unsupportedPres.description, /正在缩短较早/, "进行中气泡不应重复拼接冗余前半句");

    coreStateProto.setSession({ device: { id: "dev-new" }, capabilities: { compactionQueueSend: true } });
    const allowedPres = viewProjectors.buildTranscriptEventPresentation({
      id: "cmp-3",
      type: "contextCompaction",
      threadId,
      status: "running",
      completed: false,
    });
    assert.equal(allowedPres.description.split("\n")[0], compactionProto.COMPACTION_COPY.queueAllowed);
    assert.doesNotMatch(allowedPres.description, /正在缩短较早/, "进行中气泡不应重复标题语义");

    // 验证旧设备授权通过共享 resolveCompactionQueueBlockReason 与 compactionQueueSendReason 输出一致短文案
    assert.equal(
      compactionProto.resolveCompactionQueueBlockReason({
        deviceId: "dev-old",
        currentDeviceId: "dev-new",
        requireKnownCurrentDevice: true,
        state: "running",
        compactionQueueSendSupported: true,
      }),
      compactionProto.COMPACTION_COPY.queueOldDevice,
    );

    // 3) 回归（LP-0618 / LP-0619）：projectTurnsToTranscript 透传 models 与 compactionQueueSendReason，
    //    不依赖旧协议层全局 compactions Map 即可在不支持队列的压缩进行中气泡展示动态原因，并按目录映射模型 displayName 且保持非压缩事件 enableTooltip=false。
    compactionProto.compactions.delete(threadId);
    const dynamicProjected = viewProjectors.projectTurnsToTranscript(
      [
        {
          id: "t-dyn-619",
          status: "inProgress",
          items: [
            { id: "cmp-nq", type: "contextCompaction", status: "inProgress", completed: false, backend: "codex" },
            { id: "mr-mapped", type: "modelRerouted", fromModel: "claude-sonnet-4-5", toModel: "claude-opus-4-1", source: "claude", remoteInlineEvent: true },
          ],
        },
      ],
      {
        backend: "codex",
        threadId: "th-no-proto-map",
        models: [
          { id: "claude-sonnet-4-5", displayName: "Sonnet 4.5" },
          { id: "claude-opus-4-1", displayName: "Opus 4.1" },
        ],
        compactionQueueSendReason: compactionProto.COMPACTION_COPY.queueUnsupported,
      },
    );
    const nqPres = viewProjectors.buildTranscriptEventPresentation(dynamicProjected.find(e => e.id === "cmp-nq")?.eventPayload);
    assert.match(nqPres.description, /不支持压缩期间排队/, "不支持队列的压缩进行中气泡须透传动态不可排队原因");
    assert.equal(nqPres.enableTooltip, true, "压缩事件保持启用详情气泡");
    const mrMappedPres = viewProjectors.buildTranscriptEventPresentation(dynamicProjected.find(e => e.id === "mr-mapped")?.eventPayload);
    assert.equal(mrMappedPres.label, "模型已从 Sonnet 4.5 重新路由到 Opus 4.1", "modelRerouted 须按 models 目录映射 displayName");
    assert.equal(mrMappedPres.enableTooltip, false, "非压缩事件行必须保持 enableTooltip: false");
  } finally {
    compactionProto.compactions.delete(threadId);
    coreStateProto.setSession(prevSession);
  }
});

test("LP-0620: 通用工具无名兜底返回“调用工具”（禁止“动态工具”），非子智能体 collabAgentToolCall 兜底“协作任务”", () => {
  assert.equal(toolPresentationMod.readableToolName({ type: "dynamicToolCall" }), "调用工具");
  assert.equal(toolPresentationMod.readableToolName({ type: "mcpToolCall" }), "调用工具");
  assert.equal(toolPresentationMod.genericToolPresentation({ kind: "dynamicToolCall", type: "dynamicToolCall" }).description, "调用工具");
  assert.equal(toolPresentationMod.genericToolPresentation({ kind: "tool", type: "mcpToolCall" }).description, "调用工具");
  assert.equal(toolPresentationMod.genericToolPresentation({ type: "collabAgentToolCall" }).description, "协作任务");
  assert.equal(toolPresentationMod.fallbackItemTitle?.("collabAgentToolCall"), "协作任务");
  assert.equal(toolPresentationMod.fallbackItemTitle?.("dynamicToolCall"), "调用工具");
  assert.equal(toolPresentationMod.fallbackItemTitle?.("mcpToolCall"), "调用工具");

  // 投影层无工具名的 dynamicToolCall 不得伪造 tool="动态工具"
  const projected = viewProjectors.projectTurnsToTranscript([
    {
      id: "t-dyn",
      status: "completed",
      items: [
        { id: "d1", type: "dynamicToolCall", source: "claude", status: "completed" },
        { id: "m1", type: "mcpToolCall", status: "completed" },
      ],
    },
  ]);
  const steps = projected.find(entry => entry.role === "activity")?.activitySteps ?? [];
  assert.equal(steps.length, 2);
  assert.equal(steps[0].title, "调用工具");
  assert.equal(steps[0].tool, undefined, "不得向无名 dynamicToolCall 硬塞“动态工具”");
  assert.equal(steps[1].title, "调用工具");
});

test("LP-0633: subagentPresentation 完整恢复第二层 tool/status/agentsStates/running 状态推导与 14 个细分文案", () => {
  assert.equal(typeof subagentsProto.subagentPresentation, "function", "protocol/messages/subagents.ts 必须导出 subagentPresentation");
  const cases = [
    [
      { type: "collabAgentToolCall", tool: "wait_agent", status: "completed", agentsStates: { a1: "failed" } },
      false,
      "failed",
      "等待结束 · 有失败",
      false,
      true,
    ],
    [{ type: "collabAgentToolCall", tool: "spawn_agent", status: "failed" }, false, "failed", "执行失败", false, true],
    [{ type: "collabAgentToolCall", tool: "close_agent", status: "completed" }, false, "closed", "已关闭", false, false],
    [{ type: "collabAgentToolCall", tool: "interrupt_agent", status: "completed" }, false, "interrupted", "已中断", false, false],
    [{ type: "collabAgentToolCall", tool: "spawn_agent", status: "inProgress" }, true, "active", "正在启动", true, false],
    [{ type: "collabAgentToolCall", tool: "send_input", status: "running" }, true, "active", "正在发送", true, false],
    [{ type: "collabAgentToolCall", tool: "resume_agent", status: "pending" }, false, "active", "正在恢复", true, false],
    [{ type: "collabAgentToolCall", tool: "wait", status: "running" }, true, "active", "正在等待", true, false],
    [{ type: "collabAgentToolCall", tool: "close_agent", status: "running" }, true, "active", "正在关闭", true, false],
    [{ type: "collabAgentToolCall", tool: "interrupt_agent", status: "running" }, true, "active", "正在中断", true, false],
    [{ type: "collabAgentToolCall", tool: "list_agents", status: "running" }, true, "active", "正在刷新", true, false],
    [
      { type: "collabAgentToolCall", tool: "wait_agent", status: "completed", agentsStates: { a1: { status: "running" } } },
      false,
      "active",
      "等待结束 · 仍在执行",
      true,
      false,
    ],
    [
      { type: "collabAgentToolCall", tool: "spawn_agent", status: "completed", agentsStates: { a1: { status: "pending_init" } } },
      false,
      "active",
      "已启动 · 执行中",
      true,
      false,
    ],
    [{ type: "collabAgentToolCall", tool: "spawn_agent", status: "completed" }, false, "unknown", "已启动", false, false],
    [{ type: "collabAgentToolCall", tool: "send_message", status: "completed" }, false, "unknown", "消息已发送", false, false],
    [{ type: "collabAgentToolCall", tool: "followup_task", status: "completed" }, false, "unknown", "任务已发送", false, false],
    [{ type: "collabAgentToolCall", tool: "resume_agent", status: "completed" }, false, "unknown", "已恢复", false, false],
    [{ type: "collabAgentToolCall", tool: "wait", status: "completed" }, false, "unknown", "等待结束", false, false],
    [{ type: "collabAgentToolCall", tool: "list_agents", status: "completed" }, false, "unknown", "状态已刷新", false, false],
    [{ type: "collabAgentToolCall", tool: "spawn_agent", status: "completed", agentsStates: { a1: "completed" } }, false, "completed", "已完成", false, false],
    [{ type: "collabAgentToolCall", tool: "spawn_agent", status: "completed", agentsStates: { a1: "shutdown" } }, false, "closed", "已关闭", false, false],
    [
      { type: "collabAgentToolCall", tool: "spawn_agent", status: "completed", agentsStates: { a1: "interrupted" } },
      false,
      "interrupted",
      "已中断",
      false,
      false,
    ],
  ];
  for (const [item, running, state, label, active, failed] of cases) {
    assert.deepEqual(subagentsProto.subagentPresentation(item, running), { state, label, active, failed });
  }

  // 投影层复用 subagentPresentation，不再退化为“状态未知”
  const projected = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-sub",
        status: "inProgress",
        items: [
          { id: "sa1", type: "collabAgentToolCall", tool: "resume_agent", status: "inProgress", agentThreadId: "sub-1", displayName: "研究员" },
          { id: "sa2", type: "collabAgentToolCall", tool: "followup_task", status: "completed", agentThreadId: "sub-2", displayName: "测试员" },
        ],
      },
    ],
    { threadId: "main-1", threadRunning: true },
  );
  const entries = projected.find(entry => entry.role === "activity")?.activityEntries ?? [];
  assert.equal(entries[0]?.kind, "subagent");
  assert.equal(entries[0]?.subagent.statusLabel, "正在恢复");
  assert.equal(entries[0]?.subagent.running, true);
  assert.equal(entries[1]?.kind, "subagent");
  assert.equal(entries[1]?.subagent.statusLabel, "任务已发送");
  assert.equal(entries[1]?.subagent.running, false);
});

test("LP-0635: 延迟输出补水 loading 与失败语义区分 isSessionStoreSyncingError 与普通错误前缀/句号", () => {
  assert.equal(typeof toolPresentationMod.resolveToolHydrateFailure, "function", "须提供统一补水失败语义裁决函数");

  // 1) 会话存储同步中错误：使用 sessionStoreSyncingMessage，按钮改“重试加载完整输出”
  const syncErr = Object.assign(new Error("会话索引正在同步"), { errorCode: coreStoreProto.SESSION_STORE_SYNCING_ERROR_CODE });
  const syncRes = toolPresentationMod.resolveToolHydrateFailure(syncErr, "加载完整输出");
  assert.equal(syncRes.syncing, true);
  assert.equal(syncRes.buttonLabel, "重试加载完整输出");
  assert.equal(syncRes.errorText, coreStoreProto.sessionStoreSyncingMessage(syncErr));

  // 2) 普通 Error 带消息：加“加载完整输出失败：”前缀，按钮恢复原文案
  const plainRes = toolPresentationMod.resolveToolHydrateFailure(new Error("网络断开"), "加载完整输出");
  assert.equal(plainRes.syncing, false);
  assert.equal(plainRes.buttonLabel, "加载完整输出");
  assert.equal(plainRes.errorText, "加载完整输出失败：网络断开");

  // 3) 空错误：兜底带句号“加载完整输出失败，请重试。”，按钮恢复原文案
  const emptyRes = toolPresentationMod.resolveToolHydrateFailure(new Error(""), "加载完整输出");
  assert.equal(emptyRes.syncing, false);
  assert.equal(emptyRes.buttonLabel, "加载完整输出");
  assert.equal(emptyRes.errorText, "加载完整输出失败，请重试。");

  // 4) 状态机流转：loading -> .tool-hydrate-loading / disabled / “正在加载完整输出...”，成功恢复原文案
  assert.equal(typeof toolPresentationMod.reduceToolHydrateState, "function");
  const init = toolPresentationMod.createInitialToolHydrateState("加载完整输出");
  const loading = toolPresentationMod.reduceToolHydrateState(init, { type: "start" });
  assert.equal(loading.hydrating, true);
  assert.equal(loading.buttonLabel, "正在加载完整输出...");
  assert.equal(loading.errorText, "");
  const failed = toolPresentationMod.reduceToolHydrateState(loading, { type: "fail", error: syncErr });
  assert.equal(failed.hydrating, false);
  assert.equal(failed.buttonLabel, "重试加载完整输出");
  assert.equal(failed.errorText, coreStoreProto.sessionStoreSyncingMessage(syncErr));
  const succeeded = toolPresentationMod.reduceToolHydrateState(loading, { type: "succeed" });
  assert.equal(succeeded.hydrating, false);
  assert.equal(succeeded.buttonLabel, "加载完整输出");
  assert.equal(succeeded.errorText, "");

  // 5) 回归（LP-0635）：WorkspaceRootApp 透传 onHydrateToolOutput 不得经吞掉返回 Promise 的 withThread 包装
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.doesNotMatch(rootSrc, /onHydrateToolOutput:\s*withThread\(/, "onHydrateToolOutput 必须返回补水 Promise，严禁经 void withThread 吞掉");
});

// 原旧用例：scripts/harness-ui-state/15-streaming-scheduler-worker.case.mjs:143-190 & 16-ws-binary-media-collapsed.case.mjs:1982-2000
test("LP-0637: 工具输出 20,000 字分页在流式追加时不归零，保留贴底跟随语义并透传服务端截断提示", () => {
  assert.equal(toolPresentationMod.TOOL_OUTPUT_PAGE_CHARS, 20_000);
  assert.equal(typeof toolPresentationMod.resolveNextShownChars, "function");
  assert.equal(typeof toolPresentationMod.resolveOutputScrollFollow, "function");
  assert.equal(typeof toolPresentationMod.resolveBackendTruncatedNote, "function");

  // 1) 同一步骤流式追加或截断切换时不得把已展开的 40,000 字重置回 20,000；切换步骤/命令才重置
  assert.equal(toolPresentationMod.resolveNextShownChars(40_000, "c1:cargo test", "c1:cargo test"), 40_000);
  assert.equal(toolPresentationMod.resolveNextShownChars(40_000, "c1:cargo test", "c2:cargo build"), 20_000);

  // 2) 流式滚底跟随：用户贴底（距底 <= 24px）自动滚底；用户上滑脱附保留原 scrollTop；滑回 <= 8px 重新附着
  assert.deepEqual(
    toolPresentationMod.resolveOutputScrollFollow({ scrollTop: 380, scrollHeight: 800, clientHeight: 400, wasFollowing: true, streaming: true }),
    { shouldScrollToBottom: true, nextFollowing: true },
  );
  assert.deepEqual(
    toolPresentationMod.resolveOutputScrollFollow({ scrollTop: 12, scrollHeight: 800, clientHeight: 400, wasFollowing: false, streaming: true }),
    { shouldScrollToBottom: false, nextFollowing: false },
  );
  assert.deepEqual(
    toolPresentationMod.resolveOutputScrollFollow({ scrollTop: 396, scrollHeight: 800, clientHeight: 400, wasFollowing: false, streaming: false }),
    { shouldScrollToBottom: true, nextFollowing: true },
  );

  // 3) 服务端截断提示兜底
  assert.equal(toolPresentationMod.resolveBackendTruncatedNote(true, ""), "输出已在服务端截取");
  assert.equal(toolPresentationMod.resolveBackendTruncatedNote(true, "已截取尾部 128 KB"), "已截取尾部 128 KB");
  assert.equal(toolPresentationMod.resolveBackendTruncatedNote(false, "任意"), "");

  // 4) 投影层对 fileChange / commandExecution 透传 backendTruncated 与 outputSummary
  const projected = viewProjectors.projectTurnsToTranscript([
    {
      id: "t-trunc",
      status: "completed",
      items: [
        {
          id: "fc1",
          type: "fileChange",
          status: "completed",
          outputTruncated: true,
          changes: [{ path: "a.js", diff: "a".repeat(21_000) }],
        },
        {
          id: "cmd1",
          type: "commandExecution",
          status: "completed",
          command: "cat big.log",
          aggregatedOutput: "b".repeat(25_000),
          outputTruncated: true,
        },
      ],
    },
  ]);
  const steps = projected.find(entry => entry.role === "activity")?.activitySteps ?? [];
  assert.equal(steps[0]?.backendTruncated, true);
  assert.equal(steps[1]?.backgroundOutputTruncated, true);
  assert.equal(steps[1]?.backendTruncated, true);
});

// ---------------------------------------------------------------------------
// 4. LPK-transcript-02：LP-0410 / LP-0563 / LP-0051 投影与模型对齐回归
// ---------------------------------------------------------------------------

// 原旧用例：scripts/object-capabilities.test.mjs:582「describeToolOutputPipeline: deferOutput 存根、空输出、短输出、超长截断与代理对安全裁剪」
test("LP-0410: workspaceViewProjectors 统一复用 describeToolOutputPipeline 解析 deferOutput 存根并拒绝非法/业务 JSON", () => {
  const projected = viewProjectors.projectTurnsToTranscript([
    {
      id: "t-defer-strict",
      status: "completed",
      items: [
        // 1) snake_case blob_id / byte_len / previewText 与白名单字段 stdout
        {
          id: "cmd-snake",
          type: "commandExecution",
          status: "completed",
          command: "ls -la",
          stdout: { deferred: true, blob_id: "blob-snake-1", byte_len: 4096, previewText: "total 64" },
        },
        // 2) 非法存根（负数 byteLen / 非字符串 preview / 空白 blobId）绝不得误标为 deferred
        {
          id: "cmd-neg-len",
          type: "commandExecution",
          status: "completed",
          command: "echo neg",
          aggregatedOutput: { deferred: true, blobId: "blob-bad-1", byteLen: -1, preview: "x" },
        },
        {
          id: "cmd-bad-preview",
          type: "commandExecution",
          status: "completed",
          command: "echo prev",
          aggregatedOutput: { deferred: true, blobId: "blob-bad-2", byteLen: 100, preview: 123 },
        },
        {
          id: "cmd-blank-blob",
          type: "commandExecution",
          status: "completed",
          command: "echo blank",
          output: { deferred: true, blobId: "   ", byteLen: 10, preview: "x" },
        },
        // 3) 已补水非空 backgroundOutput 优先屏蔽早期 deferred aggregatedOutput；空串不屏蔽
        {
          id: "cmd-bg-wins",
          type: "commandExecution",
          status: "completed",
          command: "npm test",
          backgroundOutput: "PASS all tests",
          aggregatedOutput: { deferred: true, blobId: "blob-old-agg", byteLen: 8192, preview: "old" },
        },
        {
          id: "cmd-bg-empty",
          type: "commandExecution",
          status: "completed",
          command: "npm test",
          backgroundOutput: "",
          aggregatedOutput: { deferred: true, blob_id: "blob-still-deferred", bytes: 2048, previewText: "partial..." },
        },
        // 4) fileChange.changes[*].{diff,patch,content} 延迟存根
        {
          id: "fc-deferred",
          type: "fileChange",
          status: "completed",
          changes: [
            { path: "src/a.ts", diff: { deferred: true, blobId: "blob-fc-1", byteLen: 3000, preview: "@@ -1 +1 @@\n+a" } },
            { path: "src/b.ts", patch: { deferred: true, blob_id: "blob-fc-2", bytes: 2000, previewText: "+b" } },
          ],
        },
        // 5) mcpToolCall / dynamicToolCall 常规业务 result 中含 { deferred: true, blobId } 严禁误吞；白名单 deferredOutput 正常识别
        {
          id: "mcp-biz",
          type: "mcpToolCall",
          status: "completed",
          server: "erp",
          tool: "getOrder",
          result: { deferred: true, blobId: "biz-order-1", byteLen: 100, preview: "order" },
        },
        {
          id: "dyn-deferred",
          type: "dynamicToolCall",
          status: "completed",
          source: "claude",
          tool: "Read",
          deferredOutput: { deferred: true, blob_id: "blob-dyn-1", bytes: 5120, previewText: "line 1" },
        },
      ],
    },
  ]);

  const byId = new Map((projected.find(entry => entry.role === "activity")?.activitySteps ?? []).map(step => [step.id, step]));

  assert.equal(byId.get("cmd-snake")?.outputDeferred, true);
  assert.equal(byId.get("cmd-snake")?.deferredBlobId, "blob-snake-1");
  assert.equal(byId.get("cmd-snake")?.deferredByteLen, 4096);
  assert.equal(byId.get("cmd-snake")?.outputPreview, "total 64");

  assert.equal(byId.get("cmd-neg-len")?.outputDeferred, false, "负数 byteLen 的伪存根必须被拒绝");
  assert.equal(byId.get("cmd-bad-preview")?.outputDeferred, false, "非字符串 preview 的伪存根必须被拒绝");
  assert.equal(byId.get("cmd-blank-blob")?.outputDeferred, false, "纯空白 blobId 的伪存根必须被拒绝");

  assert.equal(byId.get("cmd-bg-wins")?.outputDeferred, false, "已补水非空 backgroundOutput 须屏蔽早期 deferred aggregatedOutput");
  assert.equal(byId.get("cmd-bg-wins")?.output, "PASS all tests");
  assert.equal(byId.get("cmd-bg-empty")?.outputDeferred, true, "空串 backgroundOutput 不得屏蔽 aggregatedOutput 延迟存根");
  assert.equal(byId.get("cmd-bg-empty")?.deferredBlobId, "blob-still-deferred");
  assert.equal(byId.get("cmd-bg-empty")?.deferredByteLen, 2048);

  assert.equal(byId.get("fc-deferred")?.outputDeferred, true, "fileChange.changes[*].{diff,patch,content} 延迟存根须被识别");
  assert.equal(byId.get("fc-deferred")?.deferredBlobId, "blob-fc-1");
  assert.equal(byId.get("fc-deferred")?.deferredByteLen, 5000);
  assert.ok(byId.get("fc-deferred")?.outputPreview?.includes("src/a.ts"));

  assert.equal(byId.get("mcp-biz")?.outputDeferred, false, "严禁扫描 result 导致业务 JSON 被误吞为 deferOutput 存根");
  assert.equal(byId.get("dyn-deferred")?.outputDeferred, true, "白名单 deferredOutput 须识别为延迟存根");
  assert.equal(byId.get("dyn-deferred")?.deferredBlobId, "blob-dyn-1");
  assert.equal(byId.get("dyn-deferred")?.deferredByteLen, 5120);
  assert.equal(byId.get("dyn-deferred")?.outputPreview, "line 1");
});

// 原旧用例：scripts/harness-ui-state/09-claude-codex-history-models.case.mjs & 16-ws-binary-media-collapsed.case.mjs
test("LP-0563: renderTurnSection#part2 尾部事件区、Claude 原生未回复/撤回提示与轮次中断「已停止」标记", () => {
  // 1) afterFinalEvents（最终回复后的 error）与 afterTurnEvents（独立压缩与尾部 goalCompleted 置于附属卡片后）
  const turnFull = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-order",
        status: "completed",
        plan: [{ step: "收尾验证", status: "completed" }],
        items: [
          { id: "u1", type: "userMessage", text: "执行任务" },
          { id: "fc1", type: "fileChange", status: "completed", changes: [{ path: "a.ts", diff: "+1" }] },
          { id: "a1", type: "agentMessage", text: "任务完成", phase: "final_answer" },
          { id: "err-after-final", type: "error", message: "回复后独立报错" },
          {
            id: "cmp-after",
            type: "contextCompaction",
            backend: "claude",
            completed: true,
            compactionAnchor: { afterTurn: true, afterItemId: "err-after-final" },
          },
          { id: "goal-after", type: "goalCompleted", outcome: "completed", objective: "交付上线" },
        ],
      },
    ],
    { backend: "claude" },
  );
  const idxOf = id => turnFull.findIndex(item => item.id === id);
  assert.ok(idxOf("a1") >= 0);
  assert.ok(
    idxOf("err-after-final") > idxOf("a1") && idxOf("err-after-final") < idxOf("t-order-edited-files"),
    "最终回复后的 error 须紧随回复之后、附属卡片之前",
  );
  assert.ok(idxOf("cmp-after") > idxOf("t-order-turn-plan"), "尾部压缩须位于已编辑文件与任务清单之后");
  assert.ok(idxOf("goal-after") > idxOf("t-order-turn-plan"), "尾部无可见正文/工具的 goalCompleted 须位于附属卡片之后");

  // 1b) Claude 压缩后的续接事件（modelChanged / claudeNotice）归入 afterTurnEvents，置于附属卡片之后
  const claudeContinuation = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-claude-cmp",
        status: "completed",
        plan: [{ step: "计划", status: "completed" }],
        items: [
          { id: "u-c1", type: "userMessage", text: "压缩" },
          { id: "cmp-c1", type: "contextCompaction", backend: "claude", completed: true, compactionAnchor: { afterTurn: true, afterItemId: "u-c1" } },
          { id: "mc-after-cmp", type: "modelChanged", fromModel: "a", toModel: "b" },
          { id: "notice-after-cmp", type: "claudeNotice", kind: "info", text: "压缩后续提示" },
        ],
      },
    ],
    { backend: "claude" },
  );
  const planIdxC = claudeContinuation.findIndex(i => i.id === "t-claude-cmp-turn-plan");
  assert.ok(claudeContinuation.findIndex(i => i.id === "cmp-c1") > planIdxC);
  assert.ok(claudeContinuation.findIndex(i => i.id === "mc-after-cmp") > claudeContinuation.findIndex(i => i.id === "cmp-c1"));
  assert.ok(claudeContinuation.findIndex(i => i.id === "notice-after-cmp") > claudeContinuation.findIndex(i => i.id === "mc-after-cmp"));

  // 1c) 三端统一压缩位置回归（U2/U3/U4/U5/U7A/U7B/U8/U9/U11）：
  // - 无最终回复直接报错轮（U3）与停止轮（U4）后触发压缩：Codex 与 Claude 在压缩中/压缩后均位于 turn.error / 已停止 / 任务清单下方；
  for (const backend of ["codex", "claude"]) {
    for (const cmpStatus of ["inProgress", "completed"]) {
      const noReplyErrored = viewProjectors.projectTurnsToTranscript(
        [
          {
            id: `t-err-noreply-${backend}`,
            status: "failed",
            error: { message: "502 Bad Gateway", statusCode: 502 },
            plan: [{ step: "执行检查", status: "inProgress" }],
            items: [
              { id: "u-err", type: "userMessage", text: "跑集成测试" },
              { id: "cmd-err", type: "commandExecution", command: "cargo test", status: "failed", exitCode: 101 },
              {
                id: "cmp-err",
                type: "contextCompaction",
                backend,
                source: "manual",
                status: cmpStatus,
                completed: cmpStatus === "completed",
                remoteCompactionLifecycle: true,
                ...(backend === "claude" ? { compactionAnchor: { afterItemId: "cmd-err", afterTurn: true } } : {}),
              },
            ],
          },
        ],
        { backend },
      );
      const errRowIdx = noReplyErrored.findIndex(i => i.role === "error");
      const errPlanIdx = noReplyErrored.findIndex(i => i.role === "turn_plan");
      const errCmpIdx = noReplyErrored.findIndex(i => i.id === "cmp-err");
      assert.ok(errRowIdx >= 0 && errPlanIdx > errRowIdx && errCmpIdx > errPlanIdx, `[${backend}/${cmpStatus}] 无回复报错后压缩须在 turn.error 与 Tasks 下方`);

      const noReplyStopped = viewProjectors.projectTurnsToTranscript(
        [
          {
            id: `t-stop-noreply-${backend}`,
            status: "interrupted",
            items: [
              { id: "u-stop", type: "userMessage", text: "扫描全仓" },
              {
                id: "cmp-stop",
                type: "contextCompaction",
                backend,
                source: "manual",
                status: cmpStatus,
                completed: cmpStatus === "completed",
                remoteCompactionLifecycle: true,
                ...(backend === "claude" ? { compactionAnchor: { afterItemId: "u-stop", afterTurn: true } } : {}),
              },
            ],
          },
        ],
        { backend, threadRunning: false },
      );
      const stopNoteIdx = noReplyStopped.findIndex(i => i.turnEndNote?.text === "已停止");
      const stopCmpIdx = noReplyStopped.findIndex(i => i.id === "cmp-stop");
      assert.ok(stopNoteIdx >= 0 && stopCmpIdx > stopNoteIdx, `[${backend}/${cmpStatus}] 无回复停止后压缩须在「已停止」下方`);
    }
  }

  // - 非 Claude 轮末多事件保序（U5）：goalCompleted -> 轮末压缩 -> 空闲期无锚点 modelChanged 严格保序，不倒挂回 userMessage 之前
  const codexTailContinuation = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-codex-tail-events",
        status: "completed",
        plan: [{ step: "收尾", status: "completed" }],
        items: [
          { id: "u-ct1", type: "userMessage", text: "收尾" },
          { id: "a-ct1", type: "agentMessage", text: "已完成", phase: "final_answer" },
          { id: "goal-ct1", type: "goalCompleted", outcome: "completed", objective: "发布" },
          {
            id: "cmp-ct1",
            type: "contextCompaction",
            backend: "codex",
            source: "manual",
            status: "inProgress",
            completed: false,
            remoteCompactionLifecycle: true,
          },
          { id: "mc-ct1", type: "modelChanged", fromModel: "gpt-5.4", toModel: "gpt-5.4-pro" },
        ],
      },
    ],
    { backend: "codex" },
  );
  const idxCt = id => codexTailContinuation.findIndex(i => i.id === id);
  assert.ok(
    idxCt("t-codex-tail-events-turn-plan") < idxCt("goal-ct1") && idxCt("goal-ct1") < idxCt("cmp-ct1") && idxCt("cmp-ct1") < idxCt("mc-ct1"),
    "Codex 轮末 goalCompleted、进行中手动压缩与后续 modelChanged 须按序留在 Tasks 之后",
  );

  // - 执行中【已有 Tasks】触发轮内自动压缩（U7B）及随后报错（U8）：压缩中与压缩后均在前半轮下、Tasks（与后发报错）上方，双方零翻转
  const inTurnTasksRunning = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-inturn-tasks",
        status: "inProgress",
        plan: [
          { step: "盘点门禁", status: "completed" },
          { step: "统一锚点", status: "inProgress" },
        ],
        items: [
          { id: "u-it", type: "userMessage", text: "按计划重构" },
          { id: "m-mid", type: "agentMessage", text: "已完成第一步盘点，准备进入第二步" },
          { id: "cmp-it", type: "contextCompaction", source: "automatic", status: "inProgress", completed: false, startedAtMs: 1000 },
        ],
      },
    ],
    { backend: "codex", threadRunning: true },
  );
  assert.deepEqual(
    inTurnTasksRunning.map(i => i.role),
    ["user", "activity", "compaction", "turn_plan"],
    "执行中已有 Tasks 触发轮内自动压缩时：前置中间说明收敛进 activity、不追加多余空思考段，且压缩行必须在 Tasks 上方",
  );
  const inTurnTasksCompleted = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-inturn-tasks",
        status: "completed",
        plan: [
          { step: "盘点门禁", status: "completed" },
          { step: "统一锚点", status: "completed" },
        ],
        items: [
          { id: "u-it", type: "userMessage", text: "按计划重构" },
          { id: "m-mid", type: "agentMessage", text: "已完成第一步盘点，准备进入第二步" },
          { id: "cmp-it", type: "contextCompaction", source: "automatic", status: "completed", completed: true, startedAtMs: 1000, completedAtMs: 3000 },
          { id: "cmd-it2", type: "commandExecution", command: "node --test", status: "completed", exitCode: 0 },
          { id: "a-final", type: "agentMessage", text: "全部完成", phase: "final_answer" },
        ],
      },
    ],
    { backend: "codex", threadRunning: false },
  );
  assert.deepEqual(
    inTurnTasksCompleted.map(i => i.role),
    ["user", "activity", "compaction", "activity", "assistant", "turn_plan"],
    "轮内自动压缩完成后：后半轮步骤与最终回复插在压缩行与 Tasks 之间，压缩行与 Tasks 零翻转",
  );

  // - 轮内自动压缩启动在前、报错发生在后（U8 因果镜像）：刷新冷读后压缩行仍在 turn.error 与 Tasks 上方
  const inTurnAutoThenError = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-auto-then-err",
        status: "failed",
        error: { message: "Upstream reset during post-compaction request", statusCode: 502 },
        plan: [{ step: "步骤一", status: "inProgress" }],
        items: [
          { id: "u-ae", type: "userMessage", text: "继续分析" },
          { id: "cmd-ae", type: "commandExecution", command: "rg ERROR", status: "completed", exitCode: 0 },
          { id: "cmp-ae", type: "contextCompaction", source: "automatic", status: "completed", completed: true },
        ],
      },
    ],
    { backend: "codex", threadRunning: false },
  );
  assert.deepEqual(
    inTurnAutoThenError.map(i => i.role),
    ["user", "activity", "compaction", "error", "turn_plan"],
    "先轮内自动压缩、后发生报错时，报错与 Tasks 均排在压缩行下方",
  );

  // - 独立纯压缩合成轮不夺走 lastRealTurnIndex（U2 重试保留 + U11 Claude 跨轮 sessionPlan 稳定）
  const codexRetryWithStandaloneCompact = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-429",
        status: "failed",
        error: { message: "Rate limit reached", statusCode: 429 },
        items: [{ id: "u-429", type: "userMessage", text: "请求" }],
      },
      {
        id: "t-standalone-compact",
        status: "completed",
        items: [{ id: "cmp-standalone", type: "contextCompaction", status: "completed", completed: true }],
      },
    ],
    {
      backend: "codex",
      threadId: "codex-retry-thread",
      threadRunning: false,
      retryGate: { codexTurnRetrySupported: true, connected: true, instanceReady: true },
    },
  );
  const retryErrItem = codexRetryWithStandaloneCompact.find(i => i.role === "error");
  assert.equal(retryErrItem?.errorPayload?.canRetry, true, "尾部跟有独立纯压缩轮时，上一真实失败轮须保留 Codex 429 重试资格");

  const claudeCrossTurnPlan = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "cl-t1",
        status: "completed",
        items: [
          { id: "u-cl1", type: "userMessage", text: "制定计划" },
          { id: "a-cl1", type: "agentMessage", text: "已完成第一步", phase: "final_answer" },
        ],
      },
      {
        id: "compact-cl1",
        status: "completed",
        items: [{ id: "cmp-cl-standalone", type: "contextCompaction", backend: "claude", status: "completed", completed: true }],
      },
    ],
    {
      backend: "claude",
      sessionPlan: [
        { step: "第一步", status: "completed" },
        { step: "第二步", status: "inProgress" },
      ],
    },
  );
  assert.ok(
    claudeCrossTurnPlan.findIndex(i => i.role === "turn_plan") < claudeCrossTurnPlan.findIndex(i => i.id === "cmp-cl-standalone"),
    "Claude 独立压缩轮期间唯一 sessionPlan 须保持在上一真实轮底部（压缩行上方）",
  );

  // 2) goalCompleted 后仍有可见正文时留在原位，不拖到末尾
  const turnMidGoal = viewProjectors.projectTurnsToTranscript([
    {
      id: "t-mid-goal",
      status: "completed",
      items: [
        { id: "u1", type: "userMessage", text: "继续" },
        { id: "g1", type: "goalCompleted", outcome: "completed" },
        { id: "a1", type: "agentMessage", text: "后续回复", phase: "final_answer" },
      ],
    },
  ]);
  assert.ok(turnMidGoal.findIndex(i => i.id === "g1") < turnMidGoal.findIndex(i => i.id === "a1"), "后续有可见正文时 goalCompleted 不得移到末尾");

  // 3) Claude 原生结束但未生成回复：区分 _nativeWithdrawn 与普通未回复
  const withdrawnTurn = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-withdrawn",
        status: "completed",
        _nativeEndedWithoutReply: true,
        _nativeWithdrawn: true,
        items: [{ id: "u1", type: "userMessage", text: "刚发出就被撤回" }],
      },
    ],
    { backend: "claude" },
  );
  const withdrawnNote = withdrawnTurn.find(i => i.turnEndNote);
  assert.ok(withdrawnNote, "_nativeEndedWithoutReply=true 必须产出轮次终态提示");
  assert.equal(withdrawnNote.turnEndNote.text, "已撤回：Claude 在开始回复前停止，原文已放回原版终端输入框，不会进入对话");

  const noReplyTurn = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-no-reply",
        status: "completed",
        _nativeEndedWithoutReply: true,
        items: [{ id: "u1", type: "userMessage", text: "无回复结束" }],
      },
    ],
    { backend: "claude" },
  );
  const noReplyNote = noReplyTurn.find(i => i.turnEndNote);
  assert.ok(noReplyNote);
  assert.equal(noReplyNote.turnEndNote.text, "本轮已结束，未生成回复");

  // 4) 轮次中断终态：统一显示「已停止」，Claude 原生中断保留悬浮说明与 data-native-interruption；运行中及空 _claudeAutoTurn 不显示
  const interruptedClaude = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-int-claude",
        status: "interrupted",
        nativeInterruption: { source: "claude", id: "ni-42", text: "[Request interrupted by user]" },
        items: [{ id: "u1", type: "userMessage", text: "执行构建" }],
      },
    ],
    { backend: "claude", threadRunning: false },
  );
  const intNote = interruptedClaude.find(i => i.turnEndNote);
  assert.ok(intNote, "interrupted 非运行轮次必须产出「已停止」提示");
  assert.equal(intNote.turnEndNote.text, "已停止");
  assert.equal(intNote.turnEndNote.nativeInterruptionId, "ni-42");
  assert.equal(intNote.turnEndNote.nativeInterruptionTitle, "Claude 原生中断记录：[Request interrupted by user]");

  const interruptedCodex = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-int-codex",
        status: "interrupted",
        plan: [{ step: "步骤", status: "pending" }],
        items: [{ id: "u1", type: "userMessage", text: "中断测试" }],
      },
    ],
    { backend: "codex", threadRunning: false },
  );
  const codexIntIdx = interruptedCodex.findIndex(i => i.turnEndNote?.text === "已停止");
  const codexPlanIdx = interruptedCodex.findIndex(i => i.role === "turn_plan");
  assert.ok(codexIntIdx >= 0 && codexIntIdx < codexPlanIdx, "「已停止」标记须位于 turn_plan 之前");
  assert.equal(interruptedCodex[codexIntIdx].turnEndNote.nativeInterruptionId, undefined);

  const emptyAutoInterrupted = viewProjectors.projectTurnsToTranscript([{ id: "t-auto-empty", status: "interrupted", _claudeAutoTurn: true, items: [] }], {
    backend: "claude",
    threadRunning: false,
  });
  assert.equal(emptyAutoInterrupted.length, 0, "空 _claudeAutoTurn 且无 nativeInterruption 时不输出「已停止」");
});

// 原旧用例：scripts/antigravity-pending-steering.test.mjs:181（投影层与 activityStreamModel 单元测试）
test("LP-0051: Antigravity 双层引导 deferWorkingBelow、history-load-pending 键隔离、审批/压缩抑制与 pending-thinking 复用", () => {
  // 1) preferActiveTool=true 时：仅进行中 reasoning 收敛为安静汇总；进行中命令 + 末尾 reasoning 优先显示“正在运行命令”
  const onlyReasoning = activityStreamMod.summarizeActivitySteps([{ id: "t1", kind: "reasoning", title: "正在思考", status: "inProgress" }], true, {
    preferActiveTool: true,
  });
  assert.equal(onlyReasoning.active, false, "preferActiveTool 下纯思考不得显示活跃流光");
  assert.equal(onlyReasoning.thinking, false);

  const cmdPlusReasoning = activityStreamMod.summarizeActivitySteps(
    [
      { id: "c1", kind: "command", title: "cargo test", command: "cargo test", status: "inProgress" },
      { id: "t2", kind: "reasoning", title: "等待命令输出", status: "inProgress" },
    ],
    true,
    { preferActiveTool: true },
  );
  assert.equal(cmdPlusReasoning.active, true, "上方存在进行中命令时应保留真实命令进度");
  assert.equal(cmdPlusReasoning.text, "正在运行命令");
  assert.equal(cmdPlusReasoning.thinking, false);

  const u0 = { id: "u0", type: "userMessage", content: [{ type: "text", text: "原始问题" }] };
  const steer = pending => ({ id: "turn-1-steer-q1", type: "userMessage", pendingSteering: pending, content: [{ type: "text", text: "新会话也要放到前面" }] });

  // 2) 阶段 1d：带 itemsNextCursor 且无工作项时，上方使用 history-load-pending + deferWorkingBelow，底部保留独立 pending-thinking
  const phase1d = viewProjectors.projectTurnsToTranscript(
    [{ id: "turn-1", status: "inProgress", itemsNextCursor: "older-cursor-1", items: [u0, steer(true)] }],
    { backend: "antigravity", threadRunning: true },
  );
  const histAct = phase1d.find(i => i.activityKey === "turn-1:history-load-pending");
  const tailAct = phase1d.find(i => i.activityKey === "turn-1:pending-thinking");
  const steerIdx = phase1d.findIndex(i => i.id === "turn-1-steer-q1");
  const tailIdx = phase1d.findIndex(i => i.activityKey === "turn-1:pending-thinking");
  assert.ok(histAct, "带 itemsNextCursor 的空占位必须使用独立键 turn-1:history-load-pending");
  assert.equal(histAct.activityDeferWorkingBelow, true);
  assert.deepEqual(histAct.activityHistoryLoad, { turnId: "turn-1", cursor: "older-cursor-1" });
  assert.ok(tailAct, "底部待生效引导下方必须挂载独立 turn-1:pending-thinking 节点");
  assert.equal(tailIdx, steerIdx + 1);

  // 3) 阶段 3（转正）：移除 pendingSteering 后复用同一 turn-1:pending-thinking 节点
  const phase3 = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "turn-1",
        status: "inProgress",
        items: [
          u0,
          { id: "t1", type: "reasoning", status: "completed", content: ["慢步骤长推理"] },
          { id: "m1", type: "agentMessage", status: "completed", text: "旧慢步骤迟到正文" },
          steer(false),
        ],
      },
    ],
    { backend: "antigravity", threadRunning: true },
  );
  const steerIdx3 = phase3.findIndex(i => i.id === "turn-1-steer-q1");
  const tailIdx3 = phase3.findIndex(i => i.activityKey === "turn-1:pending-thinking");
  assert.equal(phase3[steerIdx3]?.pendingSteering, undefined, "转正后清除 pendingSteering");
  assert.equal(tailIdx3, steerIdx3 + 1, "转正后同一 turn-1:pending-thinking 节点继续在引导气泡下方承接");

  // 4) 压缩锁定 / 审批请求 / waitingOnApproval / waitingOnUserInput 时抑制底部 pending-thinking 节点
  for (const suppressOpts of [
    { compacting: true },
    { hasPendingRequests: true },
    { activeFlags: ["waitingOnApproval"] },
    { activeFlags: ["waitingOnUserInput"] },
    { forkGate: { thread: { id: "th", status: { type: "active", activeFlags: ["waitingOnApproval"] } }, compacting: false, hasPendingRequests: false } },
  ]) {
    const suppressed = viewProjectors.projectTurnsToTranscript([{ id: "turn-1", status: "inProgress", items: [u0, steer(true)] }], {
      backend: "antigravity",
      threadRunning: true,
      ...suppressOpts,
    });
    assert.equal(
      suppressed.some(i => i.activityKey === "turn-1:pending-thinking"),
      false,
      `suppressOpts=${JSON.stringify(suppressOpts)} 时必须抑制底部 pending-thinking 承接节点`,
    );
  }
});

function loadVirtualizedTranscriptExports(exportNames) {
  return loadWorkspaceTsxInNode(
    "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx",
    {
      cn: (...a) => a.filter(Boolean).join(" "),
      defaultRangeExtractor: r => r,
      elementScroll: noop,
      useVirtualizer: () => ({}),
      useCallback: fn => fn,
      useEffect: noop,
      useLayoutEffect: noop,
      useMemo: fn => fn(),
      useRef: v => ({ current: v }),
      useState: v => [typeof v === "function" ? v() : v, noop],
      LAYOUT_MOTION_FREEZE_CLASS: "",
      LAYOUT_MOTION_FROZEN_ATTR: "",
      LAYOUT_MOTION_VISIBLE_CLASS: "",
      isElementOffscreenFrozen: () => false,
      useThemeStore: () => ({}),
      mountTaskPlanScroll: () => ({ dispose: noop }),
      taskPlanScrollHandled: () => false,
      BOTTOM_SNAP_THRESHOLD_PX: 24,
      canNestedVerticalScrollConsume: () => false,
      createScrollAnchorController: () => ({}),
      createWheelScrollLayerTracker: () => ({}),
      createTranscriptAnchorExecutor: () => ({}),
      readRealContentHeight: () => 0,
      readDockReservePx: () => 0,
      writeDockReservePx: noop,
      registerDockReserveSync: () => noop,
      syncDockReserveForScrollElement: noop,
      measureUserScrollDelta: () => 0,
      __h: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      __Frag: "Fragment",
    },
    exportNames,
  );
}

test("[LP-0161] VirtualizedTranscript 生产入口超矮轮次 maxRenderTurns=80 对称裁剪且保活远端 Pin 行", async () => {
  const { exports: vtMod } = await loadVirtualizedTranscriptExports([
    "DEFAULT_MAX_RENDER_TURNS",
    "clampTranscriptVisibleIndices",
    "mergePinnedTranscriptIndices",
  ]);
  assert.equal(vtMod.DEFAULT_MAX_RENDER_TURNS, 80, "VirtualizedTranscript 默认基础窗口软上限须为 80 轮");
  const ultraShort200 = Array.from({ length: 200 }, (_, i) => i);
  const clamped = vtMod.clampTranscriptVisibleIndices(ultraShort200);
  assert.equal(clamped.length, 80, "200 条超矮轮次基础视口窗口必须被裁剪至 80 轮");
  assert.equal(clamped[0], 60, "裁剪须围绕窗口中心对称保留 [60..139]");
  assert.equal(clamped.at(-1), 139);
  assert.deepEqual(vtMod.clampTranscriptVisibleIndices([0, 1, 2, 3, 4]), [0, 1, 2, 3, 4], "未超上限时原样保留");

  // 叠加编辑/流式/锚点 Pin 保护：远端 Pin 轮次绝不被软上限卸载
  const withPins = vtMod.mergePinnedTranscriptIndices(clamped, {
    pinnedIndices: [2, 198],
    selectionRange: null,
    totalCount: 200,
  });
  assert.equal(withPins.length, 82);
  assert.equal(withPins[0], 2);
  assert.equal(withPins.at(-1), 198);
});

test("[LP-0559] 轮次内过程补载不锁死顶部翻页按钮，且含步骤活动组展开不抢发 itemCursor", async () => {
  const { exports: vtMod } = await loadVirtualizedTranscriptExports(["resolveHistoryLoadButtonState"]);
  // 顶部「加载更早的消息」在生产调用点 VirtualizedTranscript.tsx 传入独立顶部锁（loadingTurnId=""），
  // 当传入单轮 loadingTurnId 时 helper 保留原按钮文案不误翻为“加载中…”，且 disabled 按入参 loading 反映锁状态。
  assert.deepEqual(
    vtMod.resolveHistoryLoadButtonState({ label: "加载更早的消息", historyPage: "older" }, { loading: false, loadingOlder: false, loadingTurnId: "t-1" }),
    { disabled: false, text: "加载更早的消息", ariaLabel: "加载更早的消息" },
  );
  assert.deepEqual(
    vtMod.resolveHistoryLoadButtonState({ label: "加载更早的消息", historyPage: "older" }, { loading: true, loadingOlder: false, loadingTurnId: "t-1" }),
    { disabled: true, text: "加载更早的消息", ariaLabel: "加载更早的消息" },
  );
  assert.deepEqual(
    vtMod.resolveHistoryLoadButtonState(
      { label: "查看更早的过程记录", historyPage: "older", turnId: "t-1" },
      { loading: true, loadingOlder: false, loadingTurnId: "t-1" },
    ),
    { disabled: true, text: "加载中…", ariaLabel: "查看更早的过程记录" },
  );
  const { program: vtAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"));
  const olderButtonCalls = findCalls(vtAst, "resolveHistoryLoadButtonState").filter(
    call => getStaticStringValue(getObjProp(call.arguments?.[0], "historyPage")?.value) === "older",
  );
  assert.ok(olderButtonCalls.length >= 1, "LP-0559：VirtualizedTranscript 必须调用 resolveHistoryLoadButtonState 构造顶部翻页按钮状态");
  const olderCall = olderButtonCalls[0];
  assert.equal(getStaticStringValue(getObjProp(olderCall.arguments?.[0], "label")?.value), "加载更早的消息", "LP-0559：顶部翻页按钮文案须为「加载更早的消息」");
  assert.equal(getStaticStringValue(getObjProp(olderCall.arguments?.[0], "turnId")?.value), "", "LP-0559：顶部翻页参数不得绑定单轮 turnId");
  assert.equal(
    getMemberPath(getObjProp(olderCall.arguments?.[1], "loading")?.value),
    "effectiveOlderLoading",
    "LP-0559：顶部翻页 loading 必须使用独立顶部锁 effectiveOlderLoading",
  );
  assert.equal(
    getMemberPath(getObjProp(olderCall.arguments?.[1], "loadingOlder")?.value),
    "effectiveOlderLoading",
    "LP-0559：顶部翻页 loadingOlder 必须使用独立顶部锁 effectiveOlderLoading",
  );
  assert.equal(getStaticStringValue(getObjProp(olderCall.arguments?.[1], "loadingTurnId")?.value), "", "LP-0559：顶部翻页不得传递单轮 loadingTurnId");
  // 直接实测 syncActivityGroupLifecycleCache：仅无实际步骤的空历史占位活动组展开时自动补载 itemCursor
  const { syncActivityGroupLifecycleCache } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const loadCalls = [];
  const onLoadTurnHistory = (turnId, cursor) => loadCalls.push({ turnId, cursor });
  const historyLoad = { turnId: "t-559", cursor: "cur-1" };
  // 1) 含步骤的活动组展开时不抢发 itemCursor
  syncActivityGroupLifecycleCache(
    "g-steps",
    null,
    false,
    true,
    false,
    true,
    [{ kind: "command-group", id: "b1", steps: [{ id: "s1" }] }],
    1000,
    historyLoad,
    onLoadTurnHistory,
  );
  assert.deepEqual(loadCalls, [], "LP-0559：含步骤活动组展开时不得抢发 itemCursor");
  // 2) 已展开的活动组刷新时不重复补载
  syncActivityGroupLifecycleCache("g-empty", null, true, true, false, true, [], 1000, historyLoad, onLoadTurnHistory);
  assert.deepEqual(loadCalls, [], "LP-0559：已展开的活动组不得重复补载 itemCursor");
  // 3) 从收起转为展开的空占位活动组自动补载一次
  syncActivityGroupLifecycleCache("g-empty", null, false, true, false, true, [], 1000, historyLoad, onLoadTurnHistory);
  assert.deepEqual(loadCalls, [{ turnId: "t-559", cursor: "cur-1" }], "LP-0559：仅空占位活动组展开时自动补载 itemCursor");
});

test("阶段 0.6-6（P8 与 Claude 待生效末轮）：无回答被引导截断的过程用下一条用户消息 sentAtMs 算用时、算不出时不显示用时，且 Claude 待生效末轮位置正确", async () => {
  const viewProjectors = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");

  // 1) 同轮多波次被引导截断（如 Codex）：首段与次段均无最终回答，分别用下一条用户消息的 sentAtMs 当结束时刻
  const multiWaveTurn = {
    id: "cdx-steer-t1",
    status: "completed",
    turnStartedAtMs: 10_000,
    turnCompletedAtMs: 50_000,
    items: [
      { id: "u1", type: "userMessage", sentAtMs: 10_000, content: [{ type: "text", text: "【首】" }] },
      { id: "c1", type: "commandExecution", status: "completed", command: "sleep 3", startedAtMs: 10_500 },
      { id: "u2", type: "userMessage", sentAtMs: 25_000, content: [{ type: "text", text: "【甲】" }] },
      { id: "c2", type: "commandExecution", status: "completed", command: "sleep 3", startedAtMs: 25_200 },
      { id: "u3", type: "userMessage", sentAtMs: 39_000, content: [{ type: "text", text: "【乙】" }] },
      { id: "c3", type: "commandExecution", status: "completed", command: "sleep 3", startedAtMs: 39_200 },
      { id: "m3", type: "agentMessage", status: "completed", phase: "final_answer", sentAtMs: 50_000, text: "甲收到 乙收到" },
    ],
  };
  const multiProjected = viewProjectors.projectTurnsToTranscript([multiWaveTurn], {
    backend: "codex",
    threadId: "cdx-p8",
    threadRunning: false,
  });
  const multiActs = multiProjected.filter(it => it.role === "activity");
  assert.equal(multiActs.length, 3);
  assert.equal(multiActs[0].activityDurationMs, 15_000, "P8 同轮首段无回答：应用下一条用户消息 u2.sentAtMs(25000) - 10000 = 15000");
  assert.equal(multiActs[0].activityShowSummary, true);
  assert.equal(multiActs[1].activityDurationMs, 14_000, "P8 同轮次段无回答：应用下一条用户消息 u3.sentAtMs(39000) - 25000 = 14000");
  assert.equal(multiActs[1].activityShowSummary, true);
  assert.equal(multiActs[2].activityDurationMs, 11_000, "末段有回答：50000 - 39000 = 11000");

  // 2) 跨轮次（T6）：前轮只用后端给出的自身结束时间（turnCompletedAtMs），跨轮一律不借用下一轮用户消息的 sentAtMs；
  // 停止、失败或回答没带 phase 后隔 3 小时再发，上一轮绝不能显示“3小时0分”。
  const THREE_HOURS = 3 * 3600 * 1000;
  const crossTurnTurns = [
    {
      id: "cl-t1",
      status: "completed",
      turnCompletedAtMs: 118_000,
      items: [
        { id: "cl-u1", type: "userMessage", sentAtMs: 100_000, content: [{ type: "text", text: "【首】" }] },
        { id: "cl-c1", type: "commandExecution", status: "completed", command: "sleep 3" },
      ],
    },
    {
      id: "cl-t2",
      status: "completed",
      items: [
        { id: "cl-u2", type: "userMessage", sentAtMs: 118_000, content: [{ type: "text", text: "【甲】" }] },
        { id: "cl-c2", type: "commandExecution", status: "completed", command: "sleep 3" },
        { id: "cl-m2", type: "agentMessage", status: "completed", sentAtMs: 130_000, text: "甲收到（无 phase）" },
      ],
    },
    {
      id: "cl-t3-stopped",
      status: "interrupted",
      turnStartedAtMs: 200_000,
      turnCompletedAtMs: 207_500,
      items: [
        { id: "cl-u3", type: "userMessage", sentAtMs: 200_000, content: [{ type: "text", text: "【停】" }] },
        { id: "cl-c3", type: "commandExecution", status: "interrupted", command: "sleep 30" },
      ],
    },
    {
      id: "cl-t4-later",
      status: "completed",
      turnStartedAtMs: 200_000 + THREE_HOURS,
      turnCompletedAtMs: 204_000 + THREE_HOURS,
      items: [
        { id: "cl-u4", type: "userMessage", sentAtMs: 200_000 + THREE_HOURS, content: [{ type: "text", text: "三小时后再发" }] },
        { id: "cl-m4", type: "agentMessage", status: "completed", phase: "final_answer", sentAtMs: 204_000 + THREE_HOURS, text: "好的" },
      ],
    },
  ];
  const crossProjected = viewProjectors.projectTurnsToTranscript(crossTurnTurns, {
    backend: "claude",
    threadId: "cl-p8",
    threadRunning: false,
  });
  const crossActs = crossProjected.filter(it => it.role === "activity");
  assert.equal(crossActs.length, 4);
  assert.equal(crossActs[0].activityDurationMs, 18_000, "T6 跨轮前轮应使用后端给的 turnCompletedAtMs(118000) - 100000 = 18000");
  assert.equal(crossActs[0].activityShowSummary, true);
  assert.equal(crossActs[1].activityDurationMs, 12_000, "T6 回答不带 phase 也应复用 finalMessageIndex 识别并用自身时间算 12s，不借用后续轮次");
  assert.equal(crossActs[2].activityDurationMs, 7_500, "T6 停止轮隔 3 小时再发应使用自身 turnCompletedAtMs 算 7.5s，绝不显示 3 小时");
  assert.equal(crossActs[3].activitySummaryOnly, true, "阶段 1 补修 G3：无步骤但有明确用时的末轮保留 summaryOnly 摘要行");
  assert.equal(crossActs[3].activityDurationMs, 4_000, "末轮使用自身 turnCompletedAtMs 算 4s");

  // 3) 实在算不出用时（无 durationMs/turnCompletedAtMs/completedAt 且无最终回答，即使 3 小时后有下一轮）：不显示用时，绝不显示“1秒”或“3小时”
  const uncomputableTurn = {
    id: "no-ts-t1",
    status: "interrupted",
    items: [
      { id: "u-nt", type: "userMessage", sentAtMs: 500_000, content: [{ type: "text", text: "【停】" }] },
      { id: "c-nt", type: "commandExecution", status: "completed", command: "sleep 3" },
    ],
  };
  const laterTurn = {
    id: "later-t2",
    status: "completed",
    turnStartedAtMs: 500_000 + THREE_HOURS,
    items: [
      { id: "u-later", type: "userMessage", sentAtMs: 500_000 + THREE_HOURS, content: [{ type: "text", text: "三小时后再发" }] },
      { id: "m-later", type: "agentMessage", status: "completed", sentAtMs: 503_000 + THREE_HOURS, text: "收到" },
    ],
  };
  const uncomputableProjected = viewProjectors.projectTurnsToTranscript([uncomputableTurn, laterTurn], {
    backend: "codex",
    threadId: "no-ts",
    threadRunning: false,
  });
  const uncomputableAct = uncomputableProjected.find(it => it.role === "activity" && it.turnId === "no-ts-t1");
  assert.equal(uncomputableAct?.activityDurationMs, null);
  assert.equal(uncomputableAct?.activityShowSummary, false, "T6/P8：无自身结束时间且无最终回答时必须隐藏用时摘要，绝不借用 3 小时后下一轮或显示 1秒");

  // 4) Claude 待生效引导作为最后一轮（带 pendingSteering: true）：渲染在正文最底部与“正在思考”之上，且前轮保持运行态
  const claudePendingLastTurns = [
    {
      id: "cl-live-1",
      status: "inProgress",
      turnStartedAtMs: 200_000,
      items: [
        { id: "cl-live-u1", type: "userMessage", sentAtMs: 200_000, content: [{ type: "text", text: "【首】" }] },
        { id: "cl-live-c1", type: "commandExecution", status: "inProgress", command: "sleep 3" },
      ],
    },
    {
      id: "cl-steer-msg-2",
      status: "pending",
      items: [
        {
          id: "cl-steer-msg-2",
          type: "userMessage",
          clientId: "cid-cl-steer-2",
          pendingSteering: true,
          sentAtMs: 215_000,
          content: [{ type: "text", text: "【甲】引导" }],
        },
      ],
    },
  ];
  const claudePendingProjected = viewProjectors.projectTurnsToTranscript(claudePendingLastTurns, {
    backend: "claude",
    threadId: "cl-pending-last",
    threadRunning: true,
    nowMs: 217_000,
  });
  const runningAct = claudePendingProjected.find(it => it.role === "activity" && it.turnId === "cl-live-1");
  assert.equal(runningAct?.activityRunning, true, "Claude 待生效引导作为最后一轮时，前面正在执行的真实轮次必须保持运行态");
  assert.equal(runningAct?.activityDeferWorkingBelow, true, "存在底部待生效引导时，上方运行轮应把“正在思考”下沉到底部待生效气泡下方");
  const steerIdx = claudePendingProjected.findIndex(it => it.role === "user" && it.clientId === "cid-cl-steer-2");
  const thinkingIdx = claudePendingProjected.findIndex(it => it.role === "activity" && it.activityKey?.endsWith(":pending-thinking"));
  assert.ok(steerIdx > 0, "Claude 待生效引导气泡必须渲染在正文最底部区域");
  assert.equal(claudePendingProjected[steerIdx].pendingSteering, true);
  assert.equal(claudePendingProjected[steerIdx].createdAtMs, 215_000, "Claude 待生效引导气泡必须带 sentAtMs");
  assert.ok(thinkingIdx > steerIdx, "“正在思考”占位必须渲染在 Claude 待生效引导气泡下方");

  // 5) R7 防回归：多波次末波（如 Codex 同轮引导）有 finalItem.startedAtMs 且有更晚的 turn.turnCompletedAtMs 时，
  // 必须采用 turn.turnCompletedAtMs 算完整出字用时，不得被 finalItem.startedAtMs 提前截断；
  // 停止/失败轮次无自身结束时间但保留 T16 半截 agentMessage（带 startedAtMs）时，单波次与多波次均不显示偏小用时。
  const multiWaveEndTurn = {
    id: "codex-mw-end",
    status: "completed",
    turnStartedAtMs: 1_000_000,
    turnCompletedAtMs: 1_045_000,
    items: [
      { id: "mw-u1", type: "userMessage", sentAtMs: 1_000_000, content: [{ type: "text", text: "【首】" }] },
      { id: "mw-c1", type: "commandExecution", status: "completed", command: "sleep 5", startedAtMs: 1_000_500 },
      { id: "mw-u2", type: "userMessage", sentAtMs: 1_015_000, content: [{ type: "text", text: "【甲】引导" }] },
      { id: "mw-c2", type: "commandExecution", status: "completed", command: "echo hi", startedAtMs: 1_016_000 },
      { id: "mw-a2", type: "agentMessage", status: "completed", phase: "final_answer", startedAtMs: 1_025_000, text: "完整回答" },
    ],
  };
  const mwProjected = viewProjectors.projectTurnsToTranscript([multiWaveEndTurn], {
    backend: "codex",
    threadId: "codex-mw-end-th",
    threadRunning: false,
  });
  const mwActs = mwProjected.filter(it => it.role === "activity");
  assert.equal(mwActs.length, 2);
  assert.equal(
    mwActs[1].activityDurationMs,
    30_000,
    "R7：多波次末波必须以 turnCompletedAtMs(1045s) - 1015s = 30s 计算，不得被 finalItem.startedAtMs(1025s) 截成 10s",
  );

  const stoppedPartialSingleTurn = {
    id: "stopped-partial-single",
    status: "interrupted",
    turnStartedAtMs: 2_000_000,
    items: [
      { id: "sp-u1", type: "userMessage", sentAtMs: 2_000_000, content: [{ type: "text", text: "【停】" }] },
      { id: "sp-c1", type: "commandExecution", status: "completed", command: "sleep 2", startedAtMs: 2_000_500 },
      { id: "sp-a1", type: "agentMessage", status: "interrupted", startedAtMs: 2_003_000, text: "写到一半的回答" },
    ],
  };
  const stoppedSingleAct = viewProjectors
    .projectTurnsToTranscript([stoppedPartialSingleTurn], { backend: "codex", threadId: "sp-s", threadRunning: false })
    .find(it => it.role === "activity");
  assert.equal(stoppedSingleAct?.activityDurationMs, null, "R7：停止轮无自身结束时间时，不得回退到 T16 半截回答的 startedAtMs 显示偏小用时");

  const stoppedPartialMultiTurn = {
    id: "stopped-partial-multi",
    status: "interrupted",
    turnStartedAtMs: 3_000_000,
    items: [
      { id: "spm-u1", type: "userMessage", sentAtMs: 3_000_000, content: [{ type: "text", text: "【首】" }] },
      { id: "spm-c1", type: "commandExecution", status: "completed", command: "sleep 2", startedAtMs: 3_000_500 },
      { id: "spm-u2", type: "userMessage", sentAtMs: 3_010_000, content: [{ type: "text", text: "【甲】" }] },
      { id: "spm-c2", type: "commandExecution", status: "completed", command: "sleep 2", startedAtMs: 3_010_500 },
      { id: "spm-a2", type: "agentMessage", status: "interrupted", startedAtMs: 3_013_000, text: "末波半截回答" },
    ],
  };
  const stoppedMultiActs = viewProjectors
    .projectTurnsToTranscript([stoppedPartialMultiTurn], { backend: "codex", threadId: "sp-m", threadRunning: false })
    .filter(it => it.role === "activity");
  assert.equal(stoppedMultiActs.at(-1)?.activityDurationMs, null, "R7：多波次停止轮无自身结束时间时，末波不得回退到半截回答的 startedAtMs");
});

test("阶段 4（4-1 / UI-022 热点 2）：长会话窗口滚出再滚回期间聊天定态闭合代码块复用共享 shikiHighlightCache、authEpoch 清空、12 MiB 封顶与 OPT-047 折行隔离", async () => {
  // 1) AST 契约校验：MarkdownBlockView -> CodeBlockView -> CodePreBucketsView 透传 streamingActive，且聊天定态闭合块统一接入共享 shikiHighlightCache
  const { program: mdAst } = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/markdown/MarkdownView.tsx"));
  const codeBlockOpenings = findJsxOpenings(mdAst, "CodeBlockView");
  assert.ok(
    codeBlockOpenings.some(node => Boolean(getJsxAttr(node, "streamingActive"))),
    "4-1：MarkdownBlockView 必须向 CodeBlockView 显式透传 streamingActive",
  );
  const preBucketsOpenings = findJsxOpenings(mdAst, "CodePreBucketsView");
  assert.ok(
    preBucketsOpenings.some(node => Boolean(getJsxAttr(node, "streamingActive"))),
    "4-1：CodeBlockView 必须向 CodePreBucketsView 显式透传 streamingActive",
  );

  // 2) 通过单源 Vite SSR 模块图模拟 120 轮长会话窗口滚出视口卸载再滚回重挂
  const prevDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
  if (typeof globalThis.document === "undefined") {
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      writable: true,
      value: { addEventListener() {}, querySelectorAll: () => [] },
    });
  }

  const { getSsr, closeSsr } = createWorkspaceSsrLoader(REPO_ROOT);
  try {
    const ssr = await getSsr();
    const [mdViewMod, highlightMod, engineMod, delegationMod, workerMod, paneModelMod] = await Promise.all([
      ssr.ssrLoadModule("/src/engines/markdown/MarkdownView.tsx"),
      ssr.ssrLoadModule("/src/engines/highlight/index.ts"),
      ssr.ssrLoadModule("/src/engines/markdown/incrementalEngine.ts"),
      ssr.ssrLoadModule("/src/engines/markdown/htmlBlockCopyDelegation.ts"),
      ssr.ssrLoadModule("/src/workers/runtime/workerRuntime.ts"),
      ssr.ssrLoadModule("/src/workspace/conversation/conversationPaneModel.ts"),
    ]);

    assert.equal(typeof mdViewMod.resolveSettledCodeHighlightCacheKey, "function", "MarkdownView 须导出 resolveSettledCodeHighlightCacheKey");
    assert.equal(typeof mdViewMod.readSyncedCachedCodeHighlight, "function", "MarkdownView 须导出 readSyncedCachedCodeHighlight");

    highlightMod.clearCachedShikiHighlightStates();
    delegationMod.clearWrappedCodeBlocks();
    await highlightMod.ensureShikiLanguageLoaded("typescript");

    const ctrl = createWindowedTranscriptController({ estimatedTurnHeight: 220 });
    const turns = Array.from({ length: 120 }, (_, i) => ({ id: `turn-${i}` }));

    // 顶部视口挂载 turn-0：聊天正文（fileDocument=false）定态闭合代码块完成首次高亮并写入 shikiHighlightCache，同时开启单块折行（OPT-047）
    const topWindow = ctrl.computeVisibleWindow({ turns, viewportTop: 0, viewportHeight: 660, overscanPx: 220 });
    assert.equal(topWindow.virtualized, true);
    assert.equal(topWindow.visibleTurnIds.includes("turn-0"), true, "初始在顶部时 turn-0 应处于可见挂载窗口");

    const engine = engineMod.createIncrementalMarkdownEngine({ fileDocument: false });
    const chatCodeDoc = [
      "长会话顶部轮次代码示例：",
      "",
      "```ts",
      "export function computeScrollDelta(top: number, prev: number): number {",
      "  return Math.round(top - prev);",
      "}",
      "```",
    ].join("\n");

    const streamSnap = engine.update(chatCodeDoc.slice(0, -4), { streaming: true });
    const streamingCodeBlock = streamSnap.blocks.find(b => b.kind === "code");
    assert.ok(streamingCodeBlock);
    assert.equal(mdViewMod.resolveSettledCodeHighlightCacheKey(streamingCodeBlock, "typescript", true), "", "流式未闭合代码块不得生成共享 Shiki 缓存键");

    const settledSnap = engine.update(chatCodeDoc, { streaming: false });
    const settledCodeBlock = settledSnap.blocks.find(b => b.kind === "code");
    assert.ok(settledCodeBlock && settledCodeBlock.closed && settledCodeBlock.partialTailLine === null);
    const cacheKey = mdViewMod.resolveSettledCodeHighlightCacheKey(settledCodeBlock, "typescript", false);
    assert.equal(
      cacheKey,
      highlightMod.buildShikiHighlightCacheKey("typescript", settledCodeBlock.codeText),
      "聊天定态闭合代码块必须生成 ${shikiLang}\\0${codeText} 共享缓存键",
    );

    const firstHl = highlightMod.advanceIncrementalShikiHighlight(settledCodeBlock.committedLines, settledCodeBlock.rawLanguage, null, {
      budgetMs: Number.POSITIVE_INFINITY,
    });
    assert.ok(firstHl && firstHl.complete && firstHl.highlightedCount === settledCodeBlock.committedLines.length);
    highlightMod.storeCachedShikiHighlightState(cacheKey, firstHl);

    const wrapScope = paneModelMod.buildPaneMarkdownWrapScope({ paneId: "main", threadId: "th-win-41" }, "turn-0", "msg-0");
    const wrapKey = `${wrapScope}::code::${settledCodeBlock.id}`;
    delegationMod.setCodeBlockWrapped(wrapKey, true);
    assert.equal(cacheKey.includes(wrapScope), false, "OPT-047 折行作用域与开关状态绝不得混入 Shiki 缓存键");

    // 向下快滚至底部（turn-0 滚出视口卸载）
    const bottomWindow = ctrl.computeVisibleWindow({ turns, viewportTop: 110 * 220, viewportHeight: 660, overscanPx: 220 });
    assert.equal(bottomWindow.visibleTurnIds.includes("turn-0"), false, "快滚到底部后 turn-0 必须已从窗口卸载");

    // 再滚回顶部（turn-0 重新挂载）：首帧同步命中完整 ShikiCodeHighlightState，且单块折行状态完好保留
    const backTopWindow = ctrl.computeVisibleWindow({ turns, viewportTop: 0, viewportHeight: 660, overscanPx: 220 });
    assert.equal(backTopWindow.visibleTurnIds.includes("turn-0"), true, "滚回顶部后 turn-0 重新进入挂载窗口");
    const remountHit = mdViewMod.readSyncedCachedCodeHighlight(cacheKey, "typescript", settledCodeBlock.committedLines);
    assert.strictEqual(remountHit, firstHl, "滚回重挂首帧必须直接命中共享 shikiHighlightCache 中的完整 ShikiCodeHighlightState");
    assert.equal(delegationMod.isCodeBlockWrapped(wrapKey), true, "滚出再滚回后单块折行状态必须保留");

    // 3) LRU 12 MiB 字节上限驱逐校验
    const makeLargeHl = (seed, count) => ({
      lang: "typescript",
      lines: Array.from({ length: count }, (_, idx) => {
        const raw = `const v_${seed}_${idx} = "${seed.repeat(1800)}";`;
        return { raw, tokens: [{ text: raw, className: "elves-hl-d-addcff" }], stateOut: undefined };
      }),
      highlightedCount: count,
      complete: true,
      totalProcessedLines: count,
    });
    for (const tag of ["L1", "L2", "L3", "L4"]) {
      highlightMod.storeCachedShikiHighlightState(highlightMod.buildShikiHighlightCacheKey("typescript", tag), makeLargeHl(tag, 170));
    }
    const cappedStats = highlightMod.getCachedShikiHighlightStats();
    assert.ok(cappedStats.totalBytes <= highlightMod.MAX_SHIKI_HIGHLIGHT_CACHE_BYTES, `Shiki 缓存总字节(${cappedStats.totalBytes})必须受 12 MiB 上限封顶`);

    // 4) authEpoch 递增后立即清空不串用
    workerMod.workerRuntime.reset();
    assert.equal(highlightMod.getCachedShikiHighlightStats().entries, 0, "authEpoch 递增后必须清空共享 Shiki 缓存");
    assert.equal(mdViewMod.readSyncedCachedCodeHighlight(cacheKey, "typescript", settledCodeBlock.committedLines), null);

    highlightMod.clearCachedShikiHighlightStates();
    delegationMod.clearWrappedCodeBlocks();
  } finally {
    await closeSsr();
    if (prevDocDesc) Object.defineProperty(globalThis, "document", prevDocDesc);
    else delete globalThis.document;
  }
});
