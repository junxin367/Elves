// Phase 4（ARCH-004）读模型与渲染底座纯原生 ESM 单元测试：
// 1. windowed-transcript.js 双模式窗口状态机、长短会话切片、Pin 保护、LRU 缓存、贴底坐标与 64 项稳定导航分组；
// 2. api.js 新增只读接口封装（readTurnIndex / readTurnsAround / hydrateToolOutput）与 request-scheduler.js P0 优先级；
// 3. conversation-pane.js + history-view.js + items.js + tool-output.js 端到端 deferOutput onHydrate 生产写回闭环。

import assert from "node:assert/strict";
import test from "node:test";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { makeMockDomLinksNonEnumerable } from "./harness-test-safety.mjs";
import {
  classifyApiPriority,
  REQUEST_PRIORITY,
  resetRequestSchedulerForTests,
  runScheduledRequest,
} from "../assets/harness/core/request-scheduler.js";
import {
  WINDOW_MODES,
  DEFAULT_MIN_WINDOW_TURNS,
  DEFAULT_ESTIMATED_TURN_HEIGHT,
  collectSelectionPinnedTurnIds,
  computeDistanceFromBottomPx,
  createWindowedTranscriptController,
  groupNavigationEntries,
  restoreScrollTopFromBottom,
} from "../assets/harness/features/conversation/windowed-transcript.js";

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
    // 仅用于 console.log / util.inspect 默认调试摘要；注意 Node 22 AssertionError 内部固定传 customInspect: false，
    // 不能靠 inspect.custom 防 myersDiff OOM，已由 harness-test-safety.mjs 全局总闸 + 下方非枚举反向链双层兜底。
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
      if (typeof this.onclick === "function")
        this.onclick({ target: this, currentTarget: this, preventDefault: noop, stopPropagation: noop });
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
// 1. windowed-transcript.js 纯核心窗口算法单元测试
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
      assert.equal(
        res.topGapPx + res.renderedHeightPx + res.bottomGapPx,
        expectedTotalHeight,
        `total=${total} ratio=${ratio} 总高度必须精确守恒`,
      );
      assert.equal(
        res.omittedBefore + res.renderedTurns.length + res.omittedAfter,
        total,
        `total=${total} ratio=${ratio} 轮次总数必须精确守恒`,
      );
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
  assert.equal(
    collectSelectionPinnedTurnIds({ isCollapsed: true, anchorNode: turnTextNodes[2], focusNode: turnTextNodes[2] }, container).size,
    0,
  );
  // 2) 容器外选区返回空集合
  assert.equal(collectSelectionPinnedTurnIds({ isCollapsed: false, anchorNode: outsideText, focusNode: outsideText }, container).size, 0);
  // 3) 正向跨 5 轮选区（turn-2 -> turn-6），严格按文档顺序返回
  const forwardSet = collectSelectionPinnedTurnIds(
    { isCollapsed: false, anchorNode: turnTextNodes[2], focusNode: turnTextNodes[6] },
    container,
  );
  assert.deepEqual([...forwardSet], ["turn-2", "turn-3", "turn-4", "turn-5", "turn-6"]);

  // 4) 反向跨多轮选区（从下往上：anchor=turn-6, focus=turn-2），仍严格按文档顺序返回
  const backwardSet = collectSelectionPinnedTurnIds(
    { isCollapsed: false, anchorNode: turnTextNodes[6], focusNode: turnTextNodes[2] },
    container,
  );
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
// 2. api.js 新增只读封装与 request-scheduler.js P0 优先级
// ---------------------------------------------------------------------------

test("request-scheduler: turnIndex / turnsAround / hydrateOutput 均归属 P0 交互读优先级且直通不被后台请求阻塞", async () => {
  resetRequestSchedulerForTests();
  try {
    for (const path of ["/api/read/turnIndex", "/api/read/turnsAround", "/api/read/hydrateOutput"]) {
      assert.equal(classifyApiPriority(path), REQUEST_PRIORITY.P0, `${path} 须与 /api/read/history 一致归属 P0`);
      assert.equal(classifyApiPriority(path, { resourcePriority: "background" }), REQUEST_PRIORITY.P0);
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
  const wsCalls = [];
  const httpCalls = [];
  let wsHandler = async (action, body) => ({
    status: 200,
    body: { ok: true, via: "ws", action, body },
  });
  let httpHandler = async (path, init) => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => ({ ok: true, via: "http", path, body: JSON.parse(init.body) }),
  });

  await withHarnessMocks(
    {
      "channels.js": {
        WORKSPACE_READ_ENDPOINT_BY_PATH: new Map(),
        activateRemoteChannels: noop,
        raceRemoteRead: asyncNoop,
        requestReadOverWs: async (action, body, signal) => {
          wsCalls.push({ action, body, signal });
          return wsHandler(action, body, signal);
        },
        requestRemote: async (path, init, handler) => {
          httpCalls.push({ path, init });
          const resp = await httpHandler(path, init);
          return handler(resp);
        },
        validateRemoteReceipt: v => v,
      },
      "diagnostics.js": { receiveDiagnosticRequest: noop },
      "pwa.js": { beginPwaForegroundWork: () => noop },
      "core/actions.js": { requireAuthentication: noop },
      "core/state.js": { session: { device: { id: "dev-1", createdAtMs: 12345 } } },
      "features/session/capabilities.js": { threadActionReadOnly: () => false },
      "features/session/connection-state.js": {
        currentChannelMeasurements: () => [],
        markMessageChannelUnavailable: noop,
      },
      "features/sidebar/deletion-state.js": {
        threadDeleted: () => false,
        threadDeletionLocked: () => false,
      },
    },
    async loader => {
      const apiMod = await loader.importModule("features/api.js");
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
  );
});

// ---------------------------------------------------------------------------
// 3. 端到端 deferOutput onHydrate 生产写回闭环测试
// ---------------------------------------------------------------------------

async function withHydratePipelineHarness(hydrateImpl, runTest) {
  const hydrateCalls = [];
  const scheduledRafs = [];
  let rafSeq = 0;

  const ownerDocument = {
    createElement: tag => {
      const node = makeMiniEl(tag);
      node.ownerDocument = ownerDocument;
      return node;
    },
    hidden: false,
    addEventListener: noop,
    removeEventListener: noop,
  };
  const makeNode = (tag, cls = "", txt = null) => {
    const node = makeMiniEl(tag, cls, txt);
    node.ownerDocument = ownerDocument;
    return node;
  };
  const uiButton = (text, ariaLabel, onClick, cls = "") => {
    const btn = makeNode("button", cls, text);
    if (ariaLabel) btn.setAttribute("aria-label", ariaLabel);
    if (typeof onClick === "function") btn.onclick = onClick;
    return btn;
  };
  const createUiButton = ({ label = "", accessibleLabel = "", variant = "", size = "", onClick = null } = {}) => {
    const btn = makeNode("button", `ui-btn ${variant} ${size}`.trim(), label);
    if (accessibleLabel) btn.setAttribute("aria-label", accessibleLabel);
    if (typeof onClick === "function") btn.onclick = onClick;
    return btn;
  };

  let loaderRef = null;
  const loader = await withHarnessMocks(
    {
      "attachments.js": {
        bindMessageVideos: noop,
        renderMessageFileAttachment: () => null,
        videoPreviewMarkup: () => "",
      },
      "background-tasks.js": { visibleTaskTurn: t => t },
      "channels.js": { prepareRemoteTunnelAccess: asyncNoop },
      "display-labels.js": { formatReasoningEffortLabel: v => String(v || "") },
      "markdown.js": {
        clearScrollShrinkBuffer: noop,
        createWidthScrollAnchor: () => ({
          noteProgrammaticScroll: noop,
          scheduleRefresh: noop,
          dispose: noop,
        }),
        decayScrollShrinkBufferOnUserScroll: noop,
        getScrollShrinkBufferPx: () => 0,
        noteScrollShrinkBaseline: () => null,
        settleScrollAfterContentChange: () => false,
        stripGoalSentinelForDisplay: v => String(v || ""),
        withStableMessageLayout: (_root, fn) => fn?.(),
      },
      "features/messages/message-actions.js": { renderMessageActions: noop },
      "session-status.js": { sessionStatusPresentation: () => ({ label: "", tone: "" }) },
      "ui/button.js": { createButton: createUiButton },
      "ui/clipboard.js": { copyText: asyncNoop },
      "ui/dom.js": {
        $: (selector, root) => root?.querySelector?.(selector) || null,
        button: uiButton,
        element: makeNode,
      },
      "ui/icons.js": { icon: name => makeNode("span", `ui-icon icon-${name}`) },
      "ui/notice.js": { notice: noop },
      "ui/scroll-follow.js": {
        attachDelegatedScrollFollow: () => ({ clearTouch: noop, dispose: noop }),
        createAutoFollowScroller: (_el, { initialFollow = true } = {}) => {
          const tracker = {
            follow: initialFollow,
            lastTop: 0,
            syncTop(v) {
              this.lastTop = v || 0;
            },
            setFollow(v) {
              this.follow = Boolean(v);
            },
            reset({ follow = true, scrollTop = 0 } = {}) {
              this.follow = Boolean(follow);
              this.lastTop = scrollTop || 0;
            },
            scrollToBottom: noop,
            handleExternalUserScroll: noop,
            recheckAtBottom: () => false,
            dispose: noop,
          };
          return tracker;
        },
        initTrackedScroll: noop,
        isElementLayoutVisible: () => true,
        markTrackedScrollersHiddenIn: noop,
        restoreTrackedScrollPosition: noop,
        restoreTrackedScrollersIn: noop,
        withTrackedScrollUpdate: (_el, fn) => fn?.(),
      },
      "ui/state-block.js": {
        createStateBlock: ({ title = "" } = {}) => ({ root: makeNode("div", "ui-state-block", title) }),
        syncExclusiveEmptyStage: noop,
      },
      "core/overlay-coordinator.js": { getOpenOverlaySnapshot: () => [] },
      "core/stores.js": {
        readCache: { get: async () => null, remove: asyncNoop },
        transcriptCache: { get: () => null, remove: noop, takeView: () => null },
      },
      "features/api.js": {
        api: asyncNoop,
        hydrateToolOutput: async (threadId, blobId, opts) => {
          hydrateCalls.push({ threadId, blobId, opts });
          return hydrateImpl(threadId, blobId, opts);
        },
      },
      "features/approval-state.js": {
        blockingRequestState: () => ({ generation: 0 }),
        replaceAsyncQuestions: noop,
        replaceBlockingRequests: noop,
      },
      "features/composer/file-mentions.js": { isMentionOwnedByInlineFileMentions: () => false },
      "features/composer/options-state.js": { setSelectedEffort: noop, setSelectedModel: noop },
      "features/composer/prompt-editor.js": {
        focusPromptEditor: noop,
        focusPromptEnd: noop,
        requestPromptEndFocus: noop,
        resizeEditorInput: noop,
        syncRequestedPromptEndFocus: noop,
      },
      "features/composer/send-state.js": { sendSyncSatisfied: () => true },
      "features/composer/send-timing.js": { observeSendTimingMessages: noop },
      "features/composer/skill-catalog.js": { skillRenderVersion: 0, skillScopeKey: () => "" },
      "features/conversation/compaction.js": { compactionLocked: () => false },
      "features/conversation/fork.js": { forkAvailable: () => false, forkThread: asyncNoop },
      "features/conversation/history-state.js": {
        completedItem: item => item,
        historyLoadButton: () => makeNode("button", "history-load"),
        legacySentDisplayTurn: () => false,
        renderTurnPlan: () => null,
        setRecentHistoryPage: noop,
        storedTranscriptEventTypes: new Set(),
        threadInlineError: () => null,
        visibleMessageAnchor: root => {
          const first = root?.querySelector?.("[data-key]") || null;
          return first ? { key: first.dataset.key, offset: first.getBoundingClientRect().top - root.getBoundingClientRect().top } : null;
        },
      },
      "features/conversation/pending-state.js": { pending: null },
      "features/conversation/receipt-context.js": { beginReceiptActivity: noop, syncReceiptNotices: noop },
      "features/conversation/selection-state.js": {
        relatedReturnTranscript: null,
        setRelatedReturnTranscript: noop,
        welcomeNode: () => makeNode("div", "welcome"),
      },
      "features/conversation/session-reader.js": {
        createSessionDataController: ({ state, getThreadId, getOwnerScope, isDisposed }) => {
          return {
            loadHistory: asyncNoop,
            reloadThread: asyncNoop,
            abortReads: noop,
            schedulePoll: noop,
            scheduleReload: noop,
            stopPolling: noop,
            isEnded: () => false,
            hasInFlightRead: () => false,
            getInFlightReadState: () => ({}),
            getLastExecutedEffects: () => [],
            dispatchLifecycle: noop,
            syncLiveWatermark: noop,
            mirrorThreadMetaToLiveStore: noop,
            applyQueueSnapshot: noop,
            reloadQueue: asyncNoop,
            rebindThread: noop,
            setPendingOpenRead: noop,
            hydrateFromLiveStore: () => false,
            pullStateFromLiveStore: () => false,
            maybeCheckPendingCompaction: noop,
            handleAnchoredCompaction: noop,
            handleEvent: noop,
            handleRequestsChanged: noop,
            handleAsyncQuestionsChanged: noop,
            handleQueueChanged: noop,
            handleScheduledMessagesChanged: noop,
            dispose: noop,
            syncLiveStore: ({ touchTurns = null, touchItems = null } = {}) => {
              if (isDisposed?.()) return;
              const tid = getThreadId();
              const scope = getOwnerScope();
              if (!tid || !scope || !loaderRef) return;
              loaderRef.liveStoreMod.putLiveThreadStore(
                scope,
                tid,
                {
                  thread: state.thread,
                  turns: loaderRef.liveStoreMod.cloneTurnsMap(state.turns),
                  followMessages: state.followMessages,
                },
                { protectedThreadId: tid, touchTurns, touchItems },
              );
            },
          };
        },
      },
      "features/conversation/stream-pacer.js": {
        clearStreamPacer: noop,
        dropStreamPacerKey: noop,
        feedStreamText: () => false,
        flushStreamPacer: noop,
        pruneStreamPacer: noop,
        registerStreamPacerListener: noop,
        seedStreamPacerFromTurns: noop,
        streamPacerRenderState: () => ({ displayedLength: -1, active: false }),
        syncStreamText: (_key, text, { running = false } = {}) => ({ text: String(text || ""), streaming: running }),
        unregisterStreamPacerListener: noop,
      },
      "features/conversation/task-plan-scroll.js": {
        mountTaskPlanScroll: () => ({ dispose: noop }),
        taskPlanScrollHandled: () => false,
      },
      "features/conversation/transcript-events.js": {
        compactionAfterTurn: () => false,
        replaceTranscriptEvents: noop,
        transcriptEventTypes: new Set(),
      },
      "features/conversation/turn-error.js": {
        appendLinkedText: (el, text) => {
          el.textContent = text;
        },
        computeRetryChainState: () => ({ suppressedErrorTurnIds: new Set(), hiddenTurnIds: new Set(), continuationTurnIds: new Set() }),
        nativeTurnErrorTexts: () => [],
        renderActivityErrorItem: () => makeNode("div", "activity-error"),
        renderTurnErrorNotice: () => makeNode("div", "turn-error-notice"),
        turnErrorSignature: () => "",
      },
      "features/goal/state.js": { syncGoalLiveTimer: noop },
      "features/local-files.js": { localFileReferenceActions: () => ({}) },
      "features/messages/activity-state.js": {
        activityPresentation: () => ({ live: false }),
        claudeTurnAwaitingStart: () => false,
        finalMessageIndex: turn => (turn?.items || []).findLastIndex(it => it.type === "agentMessage"),
        registerActivityMap: noop,
        syncActivityTimer: noop,
        unregisterActivityMap: noop,
      },
      "features/messages/activity.js": {
        renderActivity: (turn, work, _live, _collapsible, renderMessage) => {
          const box = makeNode("div", "activity-group");
          box.dataset.activityKey = `${turn.id}:act`;
          for (const item of work) box.append(renderMessage(item, true));
          return box;
        },
      },
      "features/messages/edited-files.js": { renderEditedFiles: () => null },
      "features/messages/item-presentation.js": {
        genericToolPresentation: item => ({ icon: "tool", description: item?.tool || "工具" }),
        reasoningPreviewText: () => "",
        reconcileChildren(parent, list) {
          parent.replaceChildren(...list);
        },
        renderTranscriptEvent: () => makeNode("div"),
        transcriptModelName: () => "",
      },
      "features/messages/media-state.js": {
        abortMessageImageRefreshes: noop,
        itemMediaReadVersion: () => 0,
        markdownRenderVersion: 0,
        scheduleMermaidBlocks: noop,
      },
      "features/messages/media.js": {
        messageImage: () => null,
        renderImageViewItem: () => makeNode("div"),
        resolvePendingFileReferencesInRoot: noop,
        setMarkdown: (el, text) => {
          el.textContent = String(text || "");
        },
      },
      "features/messages/message-edit.js": {
        abortIdleMessageEdit: noop,
        beginMessageEdit: noop,
        editingMessage: null,
        isLocalMessageEditInFlight: () => false,
        updateMessageEditor: noop,
      },
      "features/messages/question-reply.js": {
        claudeQuestionReplies: () => null,
        renderClaudeQuestionReply: () => makeNode("div"),
        renderQuestionReplyPairs: noop,
      },
      "features/messages/subagents.js": {
        isSubagentItem: () => false,
        renderSubagentItem: () => makeNode("div"),
        subagentTool: () => null,
      },
      "features/messages/tool-info.js": {
        commandText: item => item?.command || "echo test",
        renderSkillReadItem: () => makeNode("div"),
        skillReadInfo: () => null,
        toolResultParts: () => [],
      },
      "features/messages/user-content.js": {
        loadMessageSkillChoices: asyncNoop,
        markVisibleThreadRead: asyncNoop,
        messageCopyText: item => item?.text || "",
        textContent: item => item?.text || "",
        userDisplayContent: item => ({ text: item?.text || "" }),
        userMessageHasSkills: () => false,
        userMessageSkillOptions: () => ({}),
      },
      "features/queue/sent-display.js": {
        reconcileSentMessageDisplays: () => false,
        sentMessageDisplayFor: () => null,
        withSentMessageDisplays: turns => turns,
      },
      "features/queue/state.js": { editingQueuedMessage: null },
      "features/quotes/model.js": {
        isMentionOwnedByWorkspaceQuotes: () => false,
        splitQuotesByPlacement: refs => ({ topQuotes: refs, inlineQuotes: [] }),
      },
      "features/quotes/render.js": { renderMessageQuotesBar: () => null },
      "features/session/action-capabilities.js": { threadSentMessageEditAllowed: () => false },
      "features/session/capabilities.js": {
        antigravityThreadId: () => false,
        backendConnected: () => true,
        claudeThreadId: () => false,
        conversationBackend: () => "codex",
        normalizeRelatedView: v => v,
        privateInputScope: sess => (sess?.device?.id ? `scope:${sess.device.id}` : ""),
        subagentsEnabled: () => false,
        threadForkAllowed: () => false,
        threadForkHistoryAllowed: () => false,
        threadReadOnly: () => false,
      },
      "features/session/related-state.js": {
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        setRelatedSessionView: noop,
      },
      "features/session/related.js": { syncRelatedSessionLayout: noop },
      "features/session/side-panel.js": {
        releasePaneSidePresence: noop,
        syncPaneSidePresence: noop,
      },
      "features/session/thread-cache.js": { currentThreadDisplay: () => null, readScope: null },
      "features/shell-state.js": { messagesWidthAnchor: null },
      "features/sidebar/list-state.js": { sidebarAttentionState: () => "idle" },
    },
    async loader => {
      const [stateMod, actionsMod, liveStoreMod, itemsMod, paneMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("core/actions.js"),
        loader.importModule("features/conversation/live-store.js"),
        loader.importModule("features/messages/items.js"),
        loader.importModule("features/conversation/conversation-pane.js"),
      ]);
      loaderRef = { stateMod, actionsMod, liveStoreMod, itemsMod, paneMod };
      stateMod.setSession({ device: { id: "dev-hydrate", createdAtMs: 1 }, readOnly: false });
      stateMod.setConnected(true);
      actionsMod.registerActions({
        renderItem: (...args) => itemsMod.renderItem(...args),
        selectThread: asyncNoop,
      });

      const rootEl = makeNode("section", "conversation");
      const messagesShell = makeNode("div", "messages-shell");
      const messagesEl = makeNode("div", "messages");
      messagesEl.clientHeight = 400;
      messagesEl.scrollHeight = 1200;
      messagesEl.scrollTop = 320;
      messagesShell.append(messagesEl);
      rootEl.append(messagesShell);
      rootEl._syncConnected(true);

      const pane = paneMod.createSessionPanel({
        container: rootEl,
        mode: "main",
        threadId: "thread-a",
        registerAsMain: true,
        attachElements: { root: rootEl, messagesShell, messages: messagesEl },
      });
      pane.setVisible(true);
      pane.setFollowMessages(false);
      pane.setThread({ id: "thread-a", title: "测试补水会话" });

      const flushRaf = () => {
        const pending = scheduledRafs.splice(0, scheduledRafs.length);
        for (const entry of pending) {
          if (!entry.canceled) entry.fn(16);
        }
      };

      try {
        return await runTest({
          pane,
          loader,
          ownerDocument,
          messagesEl,
          liveStoreMod,
          itemsMod,
          hydrateCalls,
          flushRaf,
        });
      } finally {
        pane.dispose();
      }
    },
    {
      globals: {
        document: ownerDocument,
        requestAnimationFrame: fn => {
          const entry = { id: ++rafSeq, fn, canceled: false };
          scheduledRafs.push(entry);
          return entry.id;
        },
        cancelAnimationFrame: id => {
          const found = scheduledRafs.find(e => e.id === id);
          if (found) found.canceled = true;
        },
      },
    },
  );
  return loader;
}

test("deferOutput onHydrate 生产写回闭环：单字段 commandExecution + 多字段 fileChange + 切会话竞态丢弃 + 失败重试", async () => {
  // ---- 场景 1：单字段 commandExecution.aggregatedOutput ----
  {
    const blobContent = "FULL_STDOUT_LINE_1\nFULL_STDOUT_LINE_2\n完成";
    let resolveHydrate = null;
    await withHydratePipelineHarness(
      async (_threadId, blobId) =>
        new Promise(resolve => {
          resolveHydrate = () => resolve({ ok: true, blobId, content: blobContent });
        }),
      async h => {
        const originalItem = {
          id: "cmd-1",
          type: "commandExecution",
          status: "completed",
          command: "npm test",
          aggregatedOutput: {
            deferred: true,
            blobId: "blob-cmd-1",
            byteLen: 128_000,
            preview: "preview head...",
          },
        };
        const originalTurn = { id: "turn:colon:1", status: "completed", items: [originalItem] };
        h.pane.setTurns(new Map([[originalTurn.id, originalTurn]]));
        h.pane.renderMessages(true);

        const details = h.messagesEl.querySelector("details");
        assert.ok(details, "应渲染出 commandExecution 的 <details> 节点");
        details.open = true;
        details.ontoggle();

        const deferredBody = details.querySelector(":scope > .tool-body");
        assert.equal(deferredBody?.dataset?.outputMode, "deferred");
        const actionBtn = deferredBody.querySelectorAll("button").find(b => b.textContent.includes("加载完整输出"));
        assert.ok(actionBtn, "应渲染‘加载完整输出’按钮");

        const prevScrollTop = h.messagesEl.scrollTop;
        actionBtn.click();
        assert.equal(h.hydrateCalls.length, 1);
        assert.equal(h.hydrateCalls[0].threadId, "thread-a");
        assert.equal(h.hydrateCalls[0].blobId, "blob-cmd-1");

        resolveHydrate();
        await new Promise(r => setTimeout(r, 0));
        h.flushRaf();

        // 不可变写回校验：原对象未被原地修改
        assert.equal(typeof originalItem.aggregatedOutput, "object");
        assert.equal(originalTurn.items[0], originalItem);

        // 面板 state.turns、版本与 liveStore 全部更新
        const updatedTurn = h.pane.state.turns.get("turn:colon:1");
        assert.notStrictEqual(updatedTurn, originalTurn);
        assert.equal(updatedTurn.items[0].aggregatedOutput, blobContent);
        assert.ok((h.pane.state.turnVersions.get("turn:colon:1") || 0) >= 1);
        assert.ok((h.pane.state.itemVersions.get("turn:colon:1:cmd-1") || 0) >= 1);

        const live = h.liveStoreMod.getLiveThreadStore("scope:dev-hydrate", "thread-a");
        assert.equal(live?.turns?.get("turn:colon:1")?.items?.[0]?.aggregatedOutput, blobContent, "补水结果须同步落入 liveStore");

        // 原位复用同一个 <details> 且仍保持展开，展示完整输出并保持滚动锚点稳定
        assert.strictEqual(h.messagesEl.querySelector("details"), details);
        assert.equal(details.open, true);
        const hydratedBody = details.querySelector(":scope > .tool-body");
        assert.notEqual(hydratedBody?.dataset?.outputMode, "deferred");
        assert.match(hydratedBody.textContent, /FULL_STDOUT_LINE_1/);
        assert.equal(h.messagesEl.scrollTop, prevScrollTop);
      },
    );
  }

  // ---- 场景 2：多字段 fileChange.changes[i].diff / patch 并发补水 ----
  {
    const blobs = new Map([
      ["blob-diff-0", "@@ -1 +1 @@\n-oldA\n+newA"],
      ["blob-patch-1", "@@ -10 +10 @@\n-oldB\n+newB"],
    ]);
    await withHydratePipelineHarness(
      async (_threadId, blobId) => ({
        ok: true,
        blobId,
        content: blobs.get(blobId),
      }),
      async h => {
        const originalChange0 = {
          path: "src/a.js",
          diff: { deferred: true, blobId: "blob-diff-0", byteLen: 64_000, preview: "diff-a preview" },
        };
        const originalChange1 = {
          path: "src/b.js",
          patch: { deferred: true, blobId: "blob-patch-1", byteLen: 48_000, preview: "patch-b preview" },
        };
        const originalItem = {
          id: "fc-1",
          type: "fileChange",
          status: "completed",
          changes: [originalChange0, originalChange1],
        };
        const originalTurn = { id: "turn-fc", status: "completed", items: [originalItem] };
        h.pane.setTurns(new Map([[originalTurn.id, originalTurn]]));
        h.pane.renderMessages(true);

        const details = h.messagesEl.querySelector("details");
        details.open = true;
        details.ontoggle();
        const actionBtn = details.querySelectorAll("button").find(b => b.textContent.includes("加载完整输出"));
        assert.ok(actionBtn);
        actionBtn.click();
        await new Promise(r => setTimeout(r, 0));
        h.flushRaf();

        assert.deepEqual(h.hydrateCalls.map(c => c.blobId).sort(), ["blob-diff-0", "blob-patch-1"]);
        // 原数组与子对象完全未被原地篡改
        assert.equal(typeof originalChange0.diff, "object");
        assert.equal(typeof originalChange1.patch, "object");
        const updatedItem = h.pane.state.turns.get("turn-fc").items[0];
        assert.equal(updatedItem.changes[0].diff, blobs.get("blob-diff-0"));
        assert.equal(updatedItem.changes[1].patch, blobs.get("blob-patch-1"));
        const bodyText = details.querySelector(":scope > .tool-body").textContent;
        assert.match(bodyText, /\+newA/);
        assert.match(bodyText, /\+newB/);
      },
    );
  }

  // ---- 场景 3：切会话竞态丢弃（bindingEpoch + threadId 变化） ----
  {
    let resolveLate = null;
    await withHydratePipelineHarness(
      async (_threadId, blobId) =>
        new Promise(resolve => {
          resolveLate = () => resolve({ ok: true, blobId, content: "STALE_SESSION_A_CONTENT" });
        }),
      async h => {
        const itemA = {
          id: "cmd-race",
          type: "commandExecution",
          status: "completed",
          command: "ls",
          output: { deferred: true, blobId: "blob-race", byteLen: 32_000, preview: "head" },
        };
        h.pane.setTurns(new Map([["turn-race", { id: "turn-race", status: "completed", items: [itemA] }]]));
        h.pane.renderMessages(true);

        const details = h.messagesEl.querySelector("details");
        details.open = true;
        details.ontoggle();
        const actionBtn = details.querySelectorAll("button").find(b => b.textContent.includes("加载完整输出"));
        actionBtn.click();
        assert.equal(h.hydrateCalls.length, 1);

        // 拉取在途期间切换到会话 B（推进 bindingEpoch），并在会话 B 放一个同名 turnId/itemId 验证绝不被串写！
        h.pane.rebind("thread-b");
        h.pane.setThread({ id: "thread-b", title: "会话 B" });
        const itemB = {
          id: "cmd-race",
          type: "commandExecution",
          status: "completed",
          command: "pwd",
          output: { deferred: true, blobId: "blob-b", byteLen: 16_000, preview: "b-head" },
        };
        h.pane.setTurns(new Map([["turn-race", { id: "turn-race", status: "completed", items: [itemB] }]]));
        const versionBeforeResolve = h.pane.state.messageVersion;

        resolveLate();
        await new Promise(r => setTimeout(r, 0));
        h.flushRaf();

        assert.strictEqual(h.pane.state.turns.get("turn-race").items[0], itemB, "会话 A 过期回包绝不能污染会话 B");
        assert.equal(h.pane.state.messageVersion, versionBeforeResolve);
      },
    );
  }

  // ---- 场景 4：服务端失败透传展示错误重试条，重试后恢复成功 ----
  {
    let shouldFail = true;
    await withHydratePipelineHarness(
      async (_threadId, blobId) => {
        if (shouldFail) throw new Error("延迟输出文件暂时不可读");
        return { ok: true, blobId, content: "RETRY_SUCCEEDED_CONTENT" };
      },
      async h => {
        const item = {
          id: "cmd-retry",
          type: "commandExecution",
          status: "completed",
          command: "cargo check",
          aggregatedOutput: { deferred: true, blobId: "blob-retry", byteLen: 50_000, preview: "err preview" },
        };
        h.pane.setTurns(new Map([["turn-retry", { id: "turn-retry", status: "completed", items: [item] }]]));
        h.pane.renderMessages(true);

        const details = h.messagesEl.querySelector("details");
        details.open = true;
        details.ontoggle();
        const actionBtn = details.querySelectorAll("button").find(b => b.textContent.includes("加载完整输出"));
        actionBtn.click();
        await new Promise(r => setTimeout(r, 0));

        const errorEl = details.querySelector(".tool-hydrate-error");
        assert.ok(errorEl, "失败时须透传抛错给 tool-output.js 展示错误提示");
        assert.match(errorEl.textContent, /延迟输出文件暂时不可读/);
        assert.equal(actionBtn.disabled, false, "失败后按钮须恢复可点击重试");
        assert.equal(typeof h.pane.state.turns.get("turn-retry").items[0].aggregatedOutput, "object");

        // 第二次重试成功
        shouldFail = false;
        actionBtn.click();
        await new Promise(r => setTimeout(r, 0));
        h.flushRaf();

        assert.equal(h.pane.state.turns.get("turn-retry").items[0].aggregatedOutput, "RETRY_SUCCEEDED_CONTENT");
        assert.equal(details.querySelector(".tool-hydrate-error"), null);
        assert.match(details.querySelector(":scope > .tool-body").textContent, /RETRY_SUCCEEDED_CONTENT/);
      },
    );
  }
});

// ---------------------------------------------------------------------------
// 4. Phase 4 生产渲染与读取管线集成测试（真实 conversation-pane + history-view + session-reader + history + windowed-transcript）
// ---------------------------------------------------------------------------

function makeSimpleTurn(
  id,
  {
    status = "completed",
    turnSeq = null,
    userText = `用户消息 ${id}`,
    replyText = `助手回复 ${id}`,
    userId = `u-${id}`,
    replyId = `a-${id}`,
    extraItems = [],
  } = {},
) {
  return {
    id,
    status,
    ...(Number.isInteger(turnSeq) ? { turnSeq } : {}),
    items: [
      { id: userId, type: "userMessage", status: "completed", text: userText },
      ...extraItems,
      { id: replyId, type: "agentMessage", status: status === "inProgress" ? "inProgress" : "completed", text: replyText },
    ],
  };
}

async function withWindowedPipelineHarness(
  {
    threadId = "claude:thread-win",
    apiImpl = async () => ({}),
    readTurnsAroundImpl = async () => ({ ok: true, turns: [], anchorTurnSeq: null, hasOlder: false, hasNewer: false, totalTurns: 0 }),
    hydrateToolOutputImpl = async () => ({ ok: true, content: "" }),
    turnOffsetHeight = 0,
    clientHeight = 400,
    initialEditingMessage = null,
    paneCallbacks = {},
    useRealScrollFollow = false,
    extraMocks = null,
  } = {},
  runTest,
) {
  const apiCalls = [];
  const turnsAroundCalls = [];
  const hydrateToolOutputCalls = [];
  const markReadCalls = [];
  const abortEditCalls = [];
  const scrollIntoViewCalls = [];
  const feedStreamTextCalls = [];
  const seedStreamPacerCalls = [];
  const docListeners = new Map();
  let currentSelection = null;
  const editBox = { editingMessage: initialEditingMessage };

  let activeMessagesEl = null;
  const measureFlowChildHeight = child => {
    if (!child || child.nodeType !== 1) return 0;
    if (child.classList?.contains?.("transcript-window-gap")) {
      const parsed = parseFloat(child.style?.height || "0");
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    }
    if (typeof child.offsetHeight === "number" && Number.isFinite(child.offsetHeight) && child.offsetHeight > 0) {
      return child.offsetHeight;
    }
    return child._rectHeight || 40;
  };
  const computeSimulatedRect = node => {
    if (!activeMessagesEl || node === activeMessagesEl) {
      const h = node === activeMessagesEl ? Number(node.clientHeight) || 0 : node._rectHeight || 40;
      return { top: 0, bottom: h, height: h, left: 0, right: 400, width: 400 };
    }
    // 若节点位于 messagesEl 内，按真实文档流累加前置兄弟（含 spacer 高度）并减去 scrollTop 计算视口坐标，
    // 确保 visibleMessageAnchor 与非贴底锚点滚动校正遵循真实浏览器几何，不把离屏 t-0 误判为可见锚点。
    let topChild = node;
    while (topChild && topChild.parentElement && topChild.parentElement !== activeMessagesEl) {
      topChild = topChild.parentElement;
    }
    if (topChild && topChild.parentElement === activeMessagesEl) {
      let flowTop = 0;
      for (const sibling of activeMessagesEl.children) {
        if (sibling === topChild) break;
        flowTop += measureFlowChildHeight(sibling);
      }
      const childHeight = measureFlowChildHeight(topChild);
      let top = flowTop - (Number(activeMessagesEl.scrollTop) || 0);
      let height = childHeight;
      if (node !== topChild) {
        const siblings = topChild.children || [];
        const idx = siblings.indexOf(node);
        if (idx >= 0 && siblings.length > 0) {
          const slotH = childHeight / siblings.length;
          top += idx * slotH;
          height = slotH;
        }
      }
      return { top, bottom: top + height, height, left: 0, right: 400, width: 400 };
    }
    return {
      top: node._rectTop,
      bottom: node._rectTop + node._rectHeight,
      height: node._rectHeight,
      left: 0,
      right: 400,
      width: 400,
    };
  };

  const ownerDocument = {
    hidden: false,
    body: makeMiniEl("body"),
    createElement(tag) {
      const node = makeMiniEl(tag);
      node.ownerDocument = ownerDocument;
      node.getBoundingClientRect = () => computeSimulatedRect(node);
      if (tag === "section") {
        Object.defineProperty(node, "offsetHeight", {
          configurable: true,
          get() {
            if (typeof this._offsetHeight === "number") return this._offsetHeight;
            return this.classList?.contains("turn") ? turnOffsetHeight : 0;
          },
          set(v) {
            this._offsetHeight = v;
          },
        });
        node.scrollIntoView = opts => {
          scrollIntoViewCalls.push({ turnId: node.dataset?.turnId || "", opts });
        };
      }
      return node;
    },
    createTextNode(text) {
      return makeMockDomLinksNonEnumerable({ nodeType: 3, nodeValue: String(text), parentNode: null, parentElement: null });
    },
    getElementById() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    getSelection() {
      return currentSelection;
    },
    addEventListener(type, fn, opts) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
      if (opts?.signal && typeof opts.signal.addEventListener === "function") {
        opts.signal.addEventListener(
          "abort",
          () => {
            docListeners.get(type)?.delete(fn);
          },
          { once: true },
        );
      }
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(docListeners.get(event?.type) || [])]) fn(event);
    },
  };
  ownerDocument.body.isConnected = true;

  const makeNode = (tag, cls = "", text = null) => {
    const el = ownerDocument.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  };
  const uiButton = (label, ariaLabel, action, cls = "") => {
    const el = makeNode("button", `ui-button ${cls}`.trim(), label);
    if (ariaLabel) el.setAttribute("aria-label", ariaLabel);
    if (typeof action === "function") el.onclick = action;
    return el;
  };
  const createUiButton = ({ label = "", accessibleLabel = "", variant = "", onClick = null } = {}) =>
    uiButton(label, accessibleLabel || label, onClick, variant ? `ui-button--${variant}` : "");

  const scheduledRafs = [];
  let rafSeq = 0;

  const baseMocks = {
    "background-tasks.js": {
      preserveBackgroundTaskSnapshot: noop,
      visibleTaskTurn: turn => turn,
    },
    "diagnostics.js": { recordDiagnostic: noop },
    "display-labels.js": { formatReasoningEffortLabel: v => String(v || "") },
    "markdown.js": {
      clearScrollShrinkBuffer: noop,
      createWidthScrollAnchor: () => ({
        invalidate: noop,
        noteProgrammaticScroll: noop,
        consumeProgrammaticScroll: () => false,
        onUserScroll: noop,
        handleResize: () => false,
        scheduleRefresh: noop,
        dispose: noop,
      }),
      decayScrollShrinkBufferOnUserScroll: noop,
      getScrollShrinkBufferPx: () => 0,
      isMarkdownRendererReady: () => true,
      noteScrollShrinkBaseline: () => null,
      settleScrollAfterContentChange: () => false,
      stripGoalSentinelForDisplay: v => String(v || ""),
      waitForMarkdownRenderer: asyncNoop,
      withStableMessageLayout: (_root, fn) => fn?.(),
    },
    "features/messages/message-actions.js": { renderMessageActions: noop },
    "session-status.js": { sessionStatusPresentation: () => ({ label: "", tone: "" }) },
    "ui/button.js": { createButton: createUiButton },
    "ui/clipboard.js": { copyText: asyncNoop },
    "ui/dom.js": {
      $: (selector, root) => root?.querySelector?.(selector) || null,
      button: uiButton,
      element: makeNode,
    },
    "ui/icons.js": { icon: name => makeNode("span", `ui-icon icon-${name}`) },
    "ui/notice.js": { notice: noop },
    ...(useRealScrollFollow
      ? {}
      : {
          "ui/scroll-follow.js": {
            attachDelegatedScrollFollow: () => ({ clearTouch: noop, dispose: noop }),
            createAutoFollowScroller: (el, { initialFollow = true } = {}) => {
              const tracker = {
                follow: initialFollow,
                lastTop: 0,
                syncTop(v) {
                  this.lastTop = v || 0;
                },
                setFollow(v) {
                  this.follow = Boolean(v);
                },
                reset({ follow = true, top = 0 } = {}) {
                  this.follow = Boolean(follow);
                  this.lastTop = top || 0;
                },
                scrollToBottom() {
                  if (el) el.scrollTop = el.scrollHeight;
                },
                handleExternalUserScroll: noop,
                recheckAtBottom: () => false,
                markHidden: noop,
                dispose: noop,
              };
              return tracker;
            },
            initTrackedScroll: noop,
            isElementLayoutVisible: el => Boolean(el && el.clientHeight > 0),
            markTrackedScrollHidden: noop,
            markTrackedScrollersHiddenIn: noop,
            restoreTrackedScrollPosition: noop,
            restoreTrackedScrollersIn: noop,
            setTrackedScrollFollow: noop,
            setTrackedScrollRestoring: noop,
            withTrackedScrollUpdate: (_el, fn) => fn?.(),
          },
        }),
    "ui/state-block.js": {
      createStateBlock: ({ title = "" } = {}) => ({ root: makeNode("div", "ui-state-block", title) }),
      syncExclusiveEmptyStage: noop,
    },
    "core/overlay-coordinator.js": { getOpenOverlaySnapshot: () => [] },
    "core/stores.js": {
      readCache: { get: async () => null, remove: asyncNoop },
      transcriptCache: { get: () => null, remove: noop, takeView: () => null },
    },
    "features/api.js": {
      api: async (path, body, method, signal, opts) => {
        apiCalls.push({ path, body, method, signal, opts });
        return apiImpl(path, body, method, signal, opts);
      },
      readTurnsAround: async (threadId, params, opts) => {
        turnsAroundCalls.push({ threadId, params, opts });
        return readTurnsAroundImpl(threadId, params, opts);
      },
      hydrateToolOutput: async (targetThreadId, blobId, opts) => {
        hydrateToolOutputCalls.push({ threadId: targetThreadId, blobId, opts });
        return hydrateToolOutputImpl(targetThreadId, blobId, opts);
      },
    },
    "features/approval-requests.js": {
      mergeBlockingRequestsRead: noop,
      syncAsyncQuestionsInBlockingState: noop,
    },
    "features/approval-state.js": {
      blockingRequestState: () => ({ generation: 0 }),
      replaceAsyncQuestions: noop,
      replaceBlockingRequests: noop,
    },
    "features/composer/draft-restore.js": { recoverFailedInput: asyncNoop },
    "features/composer/metrics.js": { updateContextUsage: noop },
    "features/composer/model-catalog.js": { reconcileRemoteFastPreference: v => v },
    "features/composer/options-state.js": { setSelectedEffort: noop, setSelectedModel: noop },
    "features/composer/prompt-editor.js": {
      focusPromptEditor: noop,
      focusPromptEnd: noop,
      requestPromptEndFocus: noop,
      resizeEditorInput: noop,
      syncRequestedPromptEndFocus: noop,
    },
    "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop },
    "features/composer/send-state.js": { sending: null, sendSyncSatisfied: () => true },
    "features/composer/send-timing.js": { observeSendTimingMessages: noop },
    "features/composer/skill-catalog.js": { skillRenderVersion: 0, skillScopeKey: () => "" },
    "features/conversation/compaction.js": {
      checkPendingCompactionReceipt: asyncNoop,
      compactionLocked: () => false,
      compactionVersion: 0,
      currentCompaction: () => null,
      normalizeCompaction: v => v || null,
      reconcileCompaction: (_id, c) => c || null,
    },
    "features/conversation/event-sync.js": {
      pendingOpenReadVersion: null,
      pendingPassiveReadThreadId: null,
      scheduleReload: noop,
      setPendingOpenReadVersion: noop,
      setPendingPassiveReadThreadId: noop,
    },
    "features/conversation/fork.js": { forkAvailable: () => false, forkThread: asyncNoop },
    "features/conversation/pending-state.js": { acceptedSendItem: () => null, pending: null },
    "features/conversation/receipt-context.js": { beginReceiptActivity: noop, syncReceiptNotices: noop },
    "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
    "features/conversation/selection-state.js": {
      relatedReturnTranscript: null,
      setRelatedReturnTranscript: noop,
      syncThreadHash: noop,
      welcomeNode: () => makeNode("div", "welcome"),
    },
    "features/conversation/stream-pacer.js": {
      clearStreamPacer: noop,
      dropStreamPacerKey: noop,
      feedStreamText: (key, text) => {
        feedStreamTextCalls.push({ key, text });
        return true;
      },
      flushStreamPacer: noop,
      pruneStreamPacer: noop,
      registerStreamPacerListener: noop,
      seedStreamPacerFromTurns: turns => {
        seedStreamPacerCalls.push(turns instanceof Map ? [...turns.keys()] : []);
      },
      streamPacerRenderState: () => ({ displayedLength: -1, active: false }),
      syncStreamText: (_key, text, { running = false } = {}) => ({ text: String(text || ""), streaming: running }),
      unregisterStreamPacerListener: noop,
    },
    "features/conversation/task-plan-scroll.js": {
      mountTaskPlanScroll: () => ({ dispose: noop }),
      taskPlanScrollHandled: () => false,
    },
    "features/conversation/transcript.js": {
      cancelPendingTranscriptPersist: noop,
      rememberTranscript: noop,
      resetMessages: noop,
    },
    "features/conversation/turn-error.js": {
      computeRetryChainState: () => ({ suppressedErrorTurnIds: new Set(), hiddenTurnIds: new Set(), continuationTurnIds: new Set() }),
      nativeTurnErrorTexts: () => [],
      renderTurnErrorNotice: () => makeNode("div", "turn-error-notice"),
      turnErrorSignature: () => "",
    },
    "features/goal/state.js": { syncGoalLiveTimer: noop },
    "features/local-files.js": { localFileReferenceActions: () => ({}) },
    "features/messages/activity-state.js": {
      activityPresentation: () => ({ live: false }),
      claudeTurnAwaitingStart: () => false,
      finalMessageIndex: turn => (turn?.items || []).findLastIndex(it => it.type === "agentMessage"),
      registerActivityMap: noop,
      syncActivityTimer: noop,
      unregisterActivityMap: noop,
    },
    "features/messages/activity.js": {
      renderActivity: (turn, work, _live, _collapsible, renderMessage) => {
        const box = makeNode("div", "activity-group");
        box.dataset.activityKey = `${turn.id}:act`;
        for (const item of work) box.append(renderMessage(item, true));
        return box;
      },
    },
    "features/messages/edited-files.js": { renderEditedFiles: () => null },
    "features/messages/item-presentation.js": {
      reasoningPreviewText: () => "",
      reconcileChildren(parent, list) {
        parent.replaceChildren(...list);
      },
      transcriptModelName: () => "",
    },
    "features/messages/media-state.js": {
      abortMessageImageRefreshes: noop,
      itemMediaReadVersion: () => 0,
      markdownRenderVersion: 0,
      messageImageMediaReads: new WeakMap(),
      messageImageReadSequence: 0,
      scheduleMermaidBlocks: noop,
      setMessageImageReadSequence: v => v,
    },
    "features/messages/media.js": { resolvePendingFileReferencesInRoot: noop },
    "features/messages/message-edit.js": {
      abortIdleMessageEdit: (threadId, opts) => {
        abortEditCalls.push({ threadId, opts });
      },
      applyAcceptedMessageEdit: () => null,
      beginMessageEdit: noop,
      get editingMessage() {
        return editBox.editingMessage;
      },
      isLocalMessageEditInFlight: () => false,
      noteLocalEditReverted: noop,
      prepareHistoryPageEditHandoff: () => null,
      setEditingMessage: v => {
        editBox.editingMessage = v;
      },
      updateMessageEditor: noop,
    },
    "features/messages/question-reply.js": { claudeQuestionReplies: () => null },
    "features/messages/subagents.js": { isSubagentItem: () => false, subagentTool: () => null },
    "features/messages/user-content.js": {
      loadMessageSkillChoices: asyncNoop,
      markVisibleThreadRead: async (threadId, opts) => {
        markReadCalls.push({ threadId, opts });
      },
      messageCopyText: item => item?.text || "",
      textContent: item => item?.text || "",
      userMessageHasSkills: () => false,
    },
    "features/queue/queue.js": { reconcileQueuedEditRecovery: noop },
    "features/queue/sent-display.js": {
      confirmedSendDisplayFor: () => false,
      reconcileConfirmedInputOrder: noop,
      reconcileSentMessageDisplays: () => false,
      sentMessageDisplayFor: () => null,
      withSentMessageDisplays: turns => turns,
    },
    "features/queue/state.js": {
      editingQueuedMessage: null,
      pendingSteer: null,
      queueSnapshotRemovedMessage: () => false,
      setPendingSteer: noop,
      syncEditableMessageMetadata: noop,
    },
    "features/session/action-capabilities.js": { threadSentMessageEditAllowed: () => true },
    "features/session/capabilities.js": {
      antigravityThreadId: id => typeof id === "string" && (id.startsWith("antigravity:") || id.startsWith("agy:")),
      backendConnected: () => true,
      claudeThreadId: id => typeof id === "string" && id.startsWith("claude:"),
      conversationBackend: t =>
        t?.id?.startsWith("claude:") ? "claude" : t?.id?.startsWith("antigravity:") || t?.id?.startsWith("agy:") ? "antigravity" : "codex",
      isActiveThread: () => false,
      normalizeRelatedView: v => v,
      panePollingEnabled: () => false,
      privateInputScope: sess => (sess?.device?.id ? `scope:${sess.device.id}` : ""),
      subagentsEnabled: () => false,
      threadForkAllowed: () => false,
      threadForkHistoryAllowed: () => false,
      threadReadOnly: () => false,
    },
    "features/session/connection-state.js": {
      foregroundReadGeneration: 1,
      recoveryErrorSilenceDepth: 0,
      refreshTimer: null,
      setRefreshTimer: noop,
    },
    "features/session/instances.js": { threadLocation: () => "" },
    "features/session/related-state.js": {
      relatedSessionView: null,
      relatedThreadViews: new Map(),
      setRelatedSessionView: noop,
    },
    "features/session/related.js": {
      applyRelatedThreadMetadata: noop,
      clearMissingThreadSelection: asyncNoop,
      isMissingThreadError: () => false,
      sideThreadExpired: () => false,
      syncRelatedSessionLayout: noop,
    },
    "features/session/thread-cache.js": {
      currentThreadDisplay: () => null,
      discardPersistentThreadDisplay: noop,
      readScope: null,
      threadDisplayKey: id => id,
      threadDisplays: new Map(),
      threadEphemeralState: () => false,
    },
    "features/session/thread-display.js": { rememberThreadDisplay: noop },
    "features/shell-state.js": {
      messagesWidthAnchor: null,
      sessionMenu: null,
      sessionTools: null,
    },
    "features/sidebar/deletion-state.js": { threadDeleted: () => false },
    "features/sidebar/list-state.js": { sidebarAttentionState: () => "idle" },
  };
  if (extraMocks && typeof extraMocks === "object") {
    for (const [modKey, modExports] of Object.entries(extraMocks)) {
      if (baseMocks[modKey] && typeof baseMocks[modKey] === "object" && modExports && typeof modExports === "object") {
        baseMocks[modKey] = { ...baseMocks[modKey], ...modExports };
      } else {
        baseMocks[modKey] = modExports;
      }
    }
  }
  await withHarnessMocks(
    baseMocks,
    async loader => {
      const [stateMod, actionsMod, historyMod, paneMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("core/actions.js"),
        loader.importModule("features/conversation/history.js"),
        loader.importModule("features/conversation/conversation-pane.js"),
      ]);
      stateMod.setSession({ device: { id: "dev-window", createdAtMs: 1 }, readOnly: false });
      stateMod.setConnected(true);
      actionsMod.registerActions({
        renderItem: (item, existing) => {
          const el = existing || makeNode("div", `message ${item.type === "userMessage" ? "user-message" : "agent-message"}`);
          el.textContent = item.text || "";
          return el;
        },
        selectThread: asyncNoop,
        renderApprovals: noop,
        renderMessages: noop,
        renderSidebar: noop,
        resolvePending: asyncNoop,
        scheduleMessages: noop,
        updateComposer: noop,
      });

      const rootEl = makeNode("section", "conversation");
      const messagesShell = makeNode("div", "messages-shell");
      const messagesEl = makeNode("div", "messages");
      activeMessagesEl = messagesEl;
      const scrollToBottomBtn = uiButton("", "跳转到最新消息", null, "scroll-to-bottom");
      scrollToBottomBtn.hidden = true;
      messagesEl.clientHeight = clientHeight;
      messagesEl.scrollHeight = 10000;
      messagesEl.scrollTop = 0;
      messagesShell.append(messagesEl, scrollToBottomBtn);
      rootEl.append(messagesShell);
      rootEl._syncConnected(true);

      const pane = paneMod.createSessionPanel({
        container: rootEl,
        mode: "main",
        threadId,
        registerAsMain: true,
        attachElements: { root: rootEl, messagesShell, messages: messagesEl, scrollToBottom: scrollToBottomBtn },
        callbacks: paneCallbacks,
      });
      pane.setVisible(true);
      pane.setThread({ id: threadId, title: "长会话虚拟化测试" });
      pane.setHistoryState({ initialized: true, checking: false });

      const flushRaf = () => {
        const pending = scheduledRafs.splice(0, scheduledRafs.length);
        for (const entry of pending) {
          if (!entry.canceled) entry.fn(16);
        }
      };

      try {
        return await runTest({
          pane,
          loader,
          stateMod,
          messagesEl,
          scrollToBottomBtn,
          ownerDocument,
          docListeners,
          historyMod,
          apiCalls,
          turnsAroundCalls,
          hydrateToolOutputCalls,
          markReadCalls,
          abortEditCalls,
          scrollIntoViewCalls,
          feedStreamTextCalls,
          seedStreamPacerCalls,
          editBox,
          setSelection: sel => {
            currentSelection = sel;
          },
          flushRaf,
        });
      } finally {
        pane.dispose();
      }
    },
    {
      globals: {
        document: ownerDocument,
        requestAnimationFrame: fn => {
          const entry = { id: ++rafSeq, fn, canceled: false };
          scheduledRafs.push(entry);
          return entry.id;
        },
        cancelAnimationFrame: id => {
          const found = scheduledRafs.find(e => e.id === id);
          if (found) found.canceled = true;
        },
      },
    },
  );
}

test("生产集成：长会话虚拟化 spacer + 短会话与零高度护栏 + 实测高度回写 + rAF 滚窗联动 + OPT-012 只读接口", async () => {
  await withWindowedPipelineHarness({ turnOffsetHeight: 320, clientHeight: 400 }, async h => {
    // 1. 短会话（18 轮）：零 spacer、全量挂载
    const turns18 = new Map(Array.from({ length: 18 }, (_, i) => [`t-${i}`, makeSimpleTurn(`t-${i}`, { turnSeq: i })]));
    h.pane.setFollowMessages(false);
    h.pane.setTurns(turns18);
    h.pane.renderMessages(true);
    assert.equal(h.messagesEl.querySelectorAll(".transcript-window-gap").length, 0, "18 轮短会话不应插入任何 spacer");
    assert.equal(h.messagesEl.querySelectorAll(".turn").length, 18, "18 轮短会话须全量挂载");

    // 2. 长会话（36 轮）但 clientHeight === 0：零回归护栏保持全量渲染且 0 spacer
    const turns36 = new Map(Array.from({ length: 36 }, (_, i) => [`t-${i}`, makeSimpleTurn(`t-${i}`, { turnSeq: i })]));
    h.messagesEl.clientHeight = 0;
    h.pane.setTurns(turns36);
    h.pane.renderMessages(true);
    assert.equal(h.messagesEl.querySelectorAll(".transcript-window-gap").length, 0, "clientHeight=0 轻量单测 DOM 必须零 spacer");
    assert.equal(h.messagesEl.querySelectorAll(".turn").length, 36);

    // 3. 开启真实视口高度（400px）并定位到中间 scrollTop = 3600：自动虚拟化并精确挂载上下 spacer
    const renderEvents = [];
    const unsubscribe = h.pane.onTranscriptRender(info => renderEvents.push(info));
    h.messagesEl.clientHeight = 400;
    h.messagesEl.scrollTop = 3600;
    h.pane.renderMessages(true);

    const renderedSections = h.messagesEl.querySelectorAll(".turn");
    const spacers = h.messagesEl.querySelectorAll(".transcript-window-gap");
    assert.ok(
      renderedSections.length > 0 && renderedSections.length < 36,
      `长会话中间视口应只挂载窗口切片（实得 ${renderedSections.length}）`,
    );
    assert.equal(spacers.length, 2, "中间视口须同时生成顶部与底部两个 .transcript-window-gap");
    const lastEvt = renderEvents.at(-1);
    assert.equal(lastEvt.windowPlan.virtualized, true);
    assert.equal(spacers[0].style.height, `${lastEvt.windowPlan.topGapPx}px`);
    assert.equal(spacers[1].style.height, `${lastEvt.windowPlan.bottomGapPx}px`);
    // 实测 offsetHeight (320) 已写回 windowController 高度缓存
    const mountedId = renderedSections[0].dataset.turnId;
    assert.equal(h.pane.getWindowController().getTurnHeight(mountedId), 320, "已挂载轮次的 offsetHeight 须实时写回高度缓存");
    // 离屏轮次数据与已记录高度绝不被清除
    assert.equal(h.pane.state.turns.size, 36, "虚拟卸载离屏轮次绝不清除 pane.state.turns");
    assert.ok(h.pane.getRenderedTurnNode(mountedId) === renderedSections[0], "getRenderedTurnNode 应返回已挂载轮次 DOM 节点");
    assert.equal(h.pane.getRenderedTurnNode("t-0"), null, "getRenderedTurnNode 对离屏未挂载轮次返回 null");

    // 4. 触发 scroll 事件（rAF 节流）滚回顶部 -> 自动重绘新窗口，且原已测高度仍留在缓存
    const prevStart = lastEvt.windowPlan.startIdx;
    h.messagesEl.scrollTop = 0;
    h.messagesEl.dispatchEvent({ type: "scroll" });
    h.flushRaf();
    const afterScrollEvt = renderEvents.at(-1);
    assert.ok(afterScrollEvt.windowPlan.startIdx < prevStart, "滚动后 rAF 应触发窗口起止更新重绘");
    assert.equal(afterScrollEvt.windowPlan.startIdx, 0);
    assert.ok(h.pane.getRenderedTurnNode("t-0"), "滚回顶部后 t-0 应挂载到 DOM");
    assert.equal(h.pane.windowController.getTurnHeight(mountedId), 320, "离屏后已测高度缓存必须保留");

    // 退订 onTranscriptRender 后不再接收通知
    const countBeforeUnsub = renderEvents.length;
    unsubscribe();
    h.pane.renderMessages(true);
    assert.equal(renderEvents.length, countBeforeUnsub, "退订后不应再收到 onTranscriptRender 回调");

    // 5. 贴底实时尾模式（followMessages = true）即使 scrollTop=0 首帧也直接锚定尾部轮次
    h.pane.setFollowMessages(true);
    h.messagesEl.scrollTop = 0;
    h.pane.renderMessages(true);
    assert.ok(h.pane.getRenderedTurnNode("t-35"), "贴底模式首帧必须直接渲染末轮 t-35，避免顶部渲染后闪白");
  });
});

test("生产集成：.is-settled-turn 精准标注 + 流式/行内编辑 Pin 防卸载 + 离屏绝不误触发 abortIdleMessageEdit", async () => {
  await withWindowedPipelineHarness(
    {
      turnOffsetHeight: 240,
      clientHeight: 400,
      initialEditingMessage: { threadId: "claude:thread-win", turnId: "t-0", messageId: "u-t-0" },
    },
    async h => {
      const turns = new Map();
      for (let i = 0; i < 30; i++) {
        turns.set(
          `t-${i}`,
          makeSimpleTurn(`t-${i}`, {
            turnSeq: i,
            status: i === 1 ? "inProgress" : "completed",
          }),
        );
      }
      h.pane.setFollowMessages(false);
      h.pane.setTurns(turns);
      // 模拟 t-0 正在行内编辑、t-1 正在流式执行，而视口滚到了末尾附近（t-20..t-29），且 t-25 存在活跃审批请求
      h.pane.setThread({
        id: "claude:thread-win",
        title: "settled 与 Pin 测试",
        requests: [{ id: "req-1", turnId: "t-25" }],
      });
      h.messagesEl.scrollTop = 5400;
      h.pane.renderMessages(true);

      // t-0（行内编辑）与 t-1（流式）虽远在视口上方，但均被自动 Pin 留在 DOM 中
      const editingNode = h.pane.getRenderedTurnNode("t-0");
      const streamingNode = h.pane.getRenderedTurnNode("t-1");
      assert.ok(editingNode, "行内编辑中的轮次 t-0 必须被 Pin 保留在 DOM 中");
      assert.ok(streamingNode, "流式活跃轮次 t-1 必须被 Pin 保留在 DOM 中");
      assert.equal(editingNode.classList.contains("is-settled-turn"), false, "编辑中轮次绝不得获 .is-settled-turn");
      assert.equal(streamingNode.classList.contains("is-settled-turn"), false, "流式活跃轮次绝不得获 .is-settled-turn");
      assert.equal(h.abortEditCalls.length, 0, "虚拟化滚动期间绝不得误触发 abortIdleMessageEdit");

      // 视口内正常终态轮次获 .is-settled-turn；关联审批轮次 t-25 不获 .is-settled-turn
      const settledNode = h.pane.getRenderedTurnNode("t-22");
      const approvalNode = h.pane.getRenderedTurnNode("t-25");
      assert.ok(settledNode?.classList.contains("is-settled-turn"), "历史终态无审批轮次必须获 .is-settled-turn");
      assert.ok(approvalNode && !approvalNode.classList.contains("is-settled-turn"), "含活跃审批轮次绝不得获 .is-settled-turn");

      // 仅当服务端真正删除了正在编辑的 t-0，才触发 abortIdleMessageEdit
      turns.delete("t-0");
      h.pane.renderMessages(true);
      assert.equal(h.abortEditCalls.length, 1, "目标编辑轮次从 state.turns 真正移除后须触发 abortIdleMessageEdit");
    },
  );
});

test("生产集成：活跃跨多轮划词选区经 selectionchange 自动 Pin 防虚拟卸载，释放后回收，dispose 清理监听", async () => {
  await withWindowedPipelineHarness({ turnOffsetHeight: 240, clientHeight: 400 }, async h => {
    const turns = new Map(Array.from({ length: 32 }, (_, i) => [`t-${i}`, makeSimpleTurn(`t-${i}`, { turnSeq: i })]));
    h.pane.setFollowMessages(false);
    h.pane.setTurns(turns);
    h.messagesEl.scrollTop = 0;
    h.pane.renderMessages(true);

    const node1 = h.pane.getRenderedTurnNode("t-1");
    const node3 = h.pane.getRenderedTurnNode("t-3");
    assert.ok(node1 && node3);
    const anchorText = makeTextNode("选中起点", node1);
    const focusText = makeTextNode("选中终点", node3);
    h.setSelection({ isCollapsed: false, anchorNode: anchorText, anchorOffset: 0, focusNode: focusText, focusOffset: 4 });
    h.ownerDocument.dispatchEvent({ type: "selectionchange" });

    const pinned = h.pane.windowController.getPinnedTurnIds();
    assert.ok(pinned.has("t-1") && pinned.has("t-2") && pinned.has("t-3"), "跨轮选区须自动 Pin 起止及全部中间轮次");

    // 滚动到遥远底部，选区覆盖的 t-1..t-3 依然保留在 DOM 不被卸载
    h.messagesEl.scrollTop = 6400;
    h.messagesEl.dispatchEvent({ type: "scroll" });
    h.flushRaf();
    assert.ok(h.pane.getRenderedTurnNode("t-1"), "跨轮选区 t-1 滚离视口后不得被卸载");
    assert.ok(h.pane.getRenderedTurnNode("t-2"), "跨轮选区中间轮 t-2 滚离视口后不得被卸载");
    assert.ok(h.pane.getRenderedTurnNode("t-3"), "跨轮选区 t-3 滚离视口后不得被卸载");

    // 折叠释放选区 -> 自动调度回收离屏轮次
    h.setSelection({ isCollapsed: true, anchorNode: anchorText, anchorOffset: 0, focusNode: anchorText, focusOffset: 0 });
    h.ownerDocument.dispatchEvent({ type: "selectionchange" });
    h.flushRaf();
    assert.equal(h.pane.windowController.getPinnedTurnIds().has("t-1"), false);
    assert.equal(h.pane.getRenderedTurnNode("t-1"), null, "释放选区后离屏轮次应自动回收");

    // dispose 清理 document selectionchange 监听
    assert.ok((h.docListeners.get("selectionchange")?.size || 0) >= 1);
    h.pane.dispose();
    assert.equal(h.docListeners.get("selectionchange")?.size || 0, 0, "dispose() 必须彻底移除 document selectionchange 监听");
  });
});

test("生产集成：jumpToTurn（本地/远程 detached-window/空窗/竞态取消/切会话）+ LIVE_TAIL 统一窗口保护 + returnToLiveTail", async () => {
  let turnsAroundBehavior = async () => ({ ok: true, turns: [], anchorTurnSeq: null, hasOlder: false, hasNewer: false, totalTurns: 0 });
  let apiBehavior = async path => {
    if (path === "/api/read/thread") {
      return { thread: { id: "claude:thread-win", title: "长会话虚拟化测试", hasUnreadTurn: true, status: { type: "idle" } } };
    }
    if (path === "/api/read/history") {
      return {
        data: [
          makeSimpleTurn("t-199", { turnSeq: 199 }),
          makeSimpleTurn("t-198", { turnSeq: 198 }),
          makeSimpleTurn("t-197", { turnSeq: 197 }),
          makeSimpleTurn("t-196", { turnSeq: 196 }),
        ],
        turnIds: Array.from({ length: 200 }, (_, i) => `t-${i}`),
        nextCursor: "196",
      };
    }
    return {};
  };

  await withWindowedPipelineHarness(
    {
      turnOffsetHeight: 240,
      clientHeight: 400,
      apiImpl: (...args) => apiBehavior(...args),
      readTurnsAroundImpl: (...args) => turnsAroundBehavior(...args),
    },
    async h => {
      // 初始加载最新 25 轮（t-175..t-199）
      const initialTurns = new Map(
        Array.from({ length: 25 }, (_, i) => {
          const seq = 175 + i;
          return [`t-${seq}`, makeSimpleTurn(`t-${seq}`, { turnSeq: seq })];
        }),
      );
      h.pane.setTurns(initialTurns);
      h.pane.setFollowMessages(true);
      h.pane.renderMessages(true);

      // ---- 1. 本地命中 jumpToTurn ----
      const localRes = await h.pane.jumpToTurn({ turnId: "t-176" });
      assert.equal(localRes.ok, true);
      assert.equal(localRes.mode, "local");
      assert.equal(localRes.turnId, "t-176");
      assert.equal(h.turnsAroundCalls.length, 0, "本地命中不得发起 /api/read/turnsAround 请求");
      assert.equal(h.pane.state.followMessages, false, "跳定位后必须关闭自动贴底跟随");
      assert.ok(h.pane.getRenderedTurnNode("t-176"), "本地跳定位后目标轮次必须在 DOM 中挂载");
      assert.equal(h.scrollIntoViewCalls.at(-1)?.turnId, "t-176");
      assert.equal(h.markReadCalls.length, 0);

      // ---- 2. 远程空窗 / 未命中目标：明确返回失败且不破坏当前视图 ----
      turnsAroundBehavior = async () => ({
        ok: true,
        threadId: "claude:thread-win",
        anchorTurnSeq: null,
        turns: [],
        hasOlder: false,
        hasNewer: false,
        totalTurns: 200,
      });
      const emptyRes = await h.pane.jumpToTurn({ turnId: "t-missing" });
      assert.equal(emptyRes.ok, false);
      assert.equal(emptyRes.reason, "not_found_or_unavailable");
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.LIVE_TAIL, "空窗失败不得误进入 detached-window");
      assert.equal(h.pane.state.turns.has("t-176"), true, "空窗失败不得清空当前记录");

      // 相邻误返回（返回了 t-49/t-51 但不含请求的 t-50）同样必须拒绝
      turnsAroundBehavior = async () => ({
        ok: true,
        threadId: "claude:thread-win",
        anchorTurnSeq: 49,
        turns: [{ turnSeq: 49, turnId: "t-49", payload: makeSimpleTurn("t-49", { turnSeq: 49 }) }],
        hasOlder: true,
        hasNewer: true,
        totalTurns: 200,
      });
      const mismatchRes = await h.pane.jumpToTurn({ turnId: "t-50" });
      assert.equal(mismatchRes.ok, false);
      assert.equal(mismatchRes.reason, "not_found_or_unavailable");

      // ---- 3. 远程命中跳入 detached-window（含 StoredTurn.payload 解包） ----
      turnsAroundBehavior = async (_tid, params) => {
        assert.equal(params.before, 12);
        assert.equal(params.after, 12);
        const turns = Array.from({ length: 25 }, (_, offset) => {
          const seq = 38 + offset;
          return {
            sessionId: "claude:thread-win",
            turnSeq: seq,
            turnId: `t-${seq}`,
            payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }),
            updatedAtMs: 1700000000000 + seq,
            hasDeferredOutput: false,
          };
        });
        return {
          ok: true,
          threadId: "claude:thread-win",
          anchorTurnSeq: 50,
          turns,
          hasOlder: true,
          hasNewer: true,
          totalTurns: 200,
        };
      };
      const detachedRes = await h.pane.jumpToTurn({ turnId: "t-50" });
      assert.equal(detachedRes.ok, true);
      assert.equal(detachedRes.mode, "detached");
      assert.equal(detachedRes.turnId, "t-50");
      assert.equal(detachedRes.turnSeq, 50);
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);
      assert.equal(h.pane.windowController.isDetached(), true);
      assert.equal(h.pane.state.followMessages, false);
      assert.equal(h.markReadCalls.length, 0, "进入 detached-window 绝不得触发 markThreadRead");
      assert.ok(h.pane.getRenderedTurnNode("t-50"), "锚点轮次 t-50 必须挂载到 DOM");
      assert.equal(h.scrollToBottomBtn.hidden, false, "detached-window 且 hasNewer 时悬浮回到底部按钮必须可见");
      const newerBtn = h.messagesEl.querySelector(".history-load-newer");
      assert.ok(newerBtn, "detached-window 且 hasNewer 时底部须渲染 .history-load-newer 回到最新消息按钮");

      // ---- 4. detached-window 隔离后台最新页刷新 ----
      const allTurnIds = Array.from({ length: 200 }, (_, i) => `t-${i}`);
      h.historyMod.applyHistoryPageToState(
        {
          data: [makeSimpleTurn("t-199", { turnSeq: 199 }), makeSimpleTurn("t-198", { turnSeq: 198 })],
          turnIds: allTurnIds,
          nextCursor: "198",
        },
        {
          threadId: "claude:thread-win",
          older: false,
          latestPage: true,
          checkingCached: true,
          state: h.pane.state,
          windowController: h.pane.windowController,
        },
      );
      assert.equal(h.pane.state.turns.has("t-50"), true, "detached-window 下后台最新页合并绝不得清空分离历史窗口");
      assert.equal(h.pane.state.turns.has("t-38"), true);

      const apiCountBeforeReload = h.apiCalls.length;
      await h.pane.reloadThread();
      assert.equal(h.pane.state.turns.has("t-50"), true, "detached-window 下 reloadThread 不得冲刷分离窗口");
      assert.equal(
        h.apiCalls.slice(apiCountBeforeReload).some(c => c.path === "/api/read/history"),
        false,
        "detached-window 下 reloadThread 不应拉取最新历史页覆盖旧窗口",
      );
      assert.equal(h.pane.state.followMessages, false);
      assert.equal(h.markReadCalls.length, 0, "detached-window 下后台刷新绝不得标已读");

      // ---- 5. 外部取消信号与切会话竞态防御 ----
      let resolveRace = null;
      turnsAroundBehavior = async () =>
        new Promise(resolve => {
          resolveRace = () =>
            resolve({
              ok: true,
              threadId: "claude:thread-win",
              anchorTurnSeq: 10,
              turns: [{ turnSeq: 10, turnId: "t-10", payload: makeSimpleTurn("t-10", { turnSeq: 10 }) }],
              hasOlder: true,
              hasNewer: true,
              totalTurns: 200,
            });
        });
      const ac = new AbortController();
      const abortedPromise = h.pane.jumpToTurn({ turnId: "t-10", signal: ac.signal });
      ac.abort();
      resolveRace();
      const abortedRes = await abortedPromise;
      assert.equal(abortedRes.ok, false);
      assert.ok(abortedRes.reason === "aborted" || abortedRes.reason === "aborted_or_stale");
      assert.equal(h.pane.state.turns.has("t-50"), true, "被取消的请求绝不得覆盖当前分离窗口");

      // ---- 6. 点击底部 .history-load-newer 自动触发 returnToLiveTail 切回实时尾 ----
      const scrollBeforeReturn = h.messagesEl.scrollTop;
      newerBtn.click();
      await new Promise(r => setTimeout(r, 15));
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.LIVE_TAIL, "returnToLiveTail 后必须回到 live-tail 模式");
      assert.equal(h.pane.windowController.isLiveTail(), true);
      assert.equal(h.pane.state.followMessages, true, "回到实时尾后必须恢复贴底跟随");
      assert.equal(h.pane.state.turns.has("t-199"), true, "回到实时尾后必须拉回最新页轮次 t-199");
      assert.equal(h.pane.state.turns.has("t-50"), false, "回到实时尾后旧分离窗口轮次应被清理");
      assert.equal(h.messagesEl.querySelector(".history-load-newer"), null, "回到实时尾后 .history-load-newer 按钮须移除");
      assert.ok(h.messagesEl.scrollTop >= scrollBeforeReturn, "回到实时尾后须滚到底部");

      // ---- 6b. 再次进入 detached-window 后点击悬浮 scrollToBottomBtn 同样自动触发 returnToLiveTail ----
      turnsAroundBehavior = async () => ({
        ok: true,
        threadId: "claude:thread-win",
        anchorTurnSeq: 40,
        turns: [{ turnSeq: 40, turnId: "t-40", payload: makeSimpleTurn("t-40", { turnSeq: 40 }) }],
        hasOlder: true,
        hasNewer: true,
        totalTurns: 200,
      });
      const detachedAgain = await h.pane.jumpToTurn({ turnId: "t-40" });
      assert.equal(detachedAgain.ok, true);
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);
      assert.equal(h.scrollToBottomBtn.hidden, false);
      h.scrollToBottomBtn.click();
      await new Promise(r => setTimeout(r, 15));
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.LIVE_TAIL, "点击底部跳转按钮须自动触发 returnToLiveTail");
      assert.equal(h.pane.state.followMessages, true);
      assert.equal(h.pane.state.turns.has("t-199"), true);

      // ---- 7. 切会话（rebind）竞态与 windowController.reset() 验证 ----
      let resolveStaleJump = null;
      turnsAroundBehavior = async () =>
        new Promise(resolve => {
          resolveStaleJump = () =>
            resolve({
              ok: true,
              threadId: "claude:thread-win",
              anchorTurnSeq: 20,
              turns: [{ turnSeq: 20, turnId: "t-20", payload: makeSimpleTurn("t-20", { turnSeq: 20 }) }],
              hasOlder: true,
              hasNewer: true,
              totalTurns: 200,
            });
        });
      const staleJumpPromise = h.pane.jumpToTurn({ turnId: "t-20" });
      h.pane.rebind({ threadId: "claude:thread-other" });
      h.pane.setThread({ id: "claude:thread-other", title: "新会话" });
      h.pane.setTurns(new Map([["other-1", makeSimpleTurn("other-1", { turnSeq: 0 })]]));
      resolveStaleJump();
      const staleJumpRes = await staleJumpPromise;
      assert.equal(staleJumpRes.ok, false);
      assert.equal(staleJumpRes.reason, "aborted_or_stale");
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.LIVE_TAIL, "切会话后旧请求绝不得污染新会话窗口模式");
      assert.equal(h.pane.state.turns.has("t-20"), false, "切会话后旧请求绝不得串写进新会话");
      assert.equal(h.pane.state.turns.has("other-1"), true);
    },
  );
});

// ---------------------------------------------------------------------------
// 5. Phase 4 Round 1 防漏网回归测试（穿透真实生产链路：不 mock rememberTranscript / markVisibleThreadRead）
// ---------------------------------------------------------------------------

test("回归 [P0-1]：真实 rememberTranscript 在 DETACHED 禁写 liveStore/transcriptCache/IDB，真实 events.js::seedOptionsForThread 跳过 DETACHED 面板", async () => {
  const threadId = "claude:thread-p01";
  let mainPaneRef = null;
  const cachePutCalls = [];
  const idbWriteCalls = [];
  const docListeners = new Map();
  const ownerDocument = {
    hidden: false,
    body: makeMiniEl("body"),
    createElement(tag) {
      const node = makeMiniEl(tag);
      node.ownerDocument = ownerDocument;
      return node;
    },
    getElementById() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    getSelection() {
      return null;
    },
    addEventListener(type, fn, opts) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
      if (opts?.signal) opts.signal.addEventListener("abort", () => docListeners.get(type)?.delete(fn), { once: true });
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };
  ownerDocument.body.isConnected = true;
  const makeNode = (tag, cls = "", txt = null) => {
    const el = ownerDocument.createElement(tag);
    if (cls) el.className = cls;
    if (txt != null) el.textContent = txt;
    return el;
  };
  const uiButton = (label, ariaLabel, action, cls = "") => {
    const el = makeNode("button", `ui-button ${cls}`.trim(), label);
    if (ariaLabel) el.setAttribute("aria-label", ariaLabel);
    if (typeof action === "function") el.onclick = action;
    return el;
  };

  await withHarnessMocks(
    {
      "background-tasks.js": { preserveBackgroundTaskSnapshot: noop, visibleTaskTurn: t => t },
      "channels.js": { handleRemoteChannelEvent: noop },
      "diagnostics.js": { receiveDiagnosticRequest: noop, recordDiagnostic: noop },
      "display-labels.js": { formatReasoningEffortLabel: v => String(v || "") },
      "markdown.js": {
        clearScrollShrinkBuffer: noop,
        createWidthScrollAnchor: () => ({
          invalidate: noop,
          noteProgrammaticScroll: noop,
          consumeProgrammaticScroll: () => false,
          onUserScroll: noop,
          handleResize: () => false,
          scheduleRefresh: noop,
          dispose: noop,
        }),
        decayScrollShrinkBufferOnUserScroll: noop,
        getScrollShrinkBufferPx: () => 0,
        isMarkdownRendererReady: () => true,
        noteScrollShrinkBaseline: () => null,
        settleScrollAfterContentChange: () => false,
        stripGoalSentinelForDisplay: v => String(v || ""),
        waitForMarkdownRenderer: asyncNoop,
        withStableMessageLayout: (_root, fn) => fn?.(),
      },
      "features/messages/message-actions.js": { renderMessageActions: noop },
      "session-status.js": { sessionStatusPresentation: () => ({ label: "", tone: "" }) },
      "ui/button.js": { createButton: ({ label = "", onClick = null } = {}) => uiButton(label, label, onClick) },
      "ui/clipboard.js": { copyText: asyncNoop },
      "ui/dom.js": { $: (sel, root) => root?.querySelector?.(sel) || null, button: uiButton, element: makeNode },
      "ui/icons.js": { icon: name => makeNode("span", `ui-icon icon-${name}`) },
      "ui/notice.js": { notice: noop },
      "ui/scroll-follow.js": {
        attachDelegatedScrollFollow: () => ({ clearTouch: noop, dispose: noop }),
        createAutoFollowScroller: (_el, { initialFollow = true } = {}) => ({
          follow: initialFollow,
          lastTop: 0,
          syncTop(v) {
            this.lastTop = v || 0;
          },
          setFollow(v) {
            this.follow = Boolean(v);
          },
          reset({ follow = true, top = 0 } = {}) {
            this.follow = Boolean(follow);
            this.lastTop = top || 0;
          },
          scrollToBottom: noop,
          handleExternalUserScroll: noop,
          recheckAtBottom: () => false,
          markHidden: noop,
          dispose: noop,
        }),
        initTrackedScroll: noop,
        isElementLayoutVisible: el => Boolean(el && el.clientHeight > 0),
        markTrackedScrollHidden: noop,
        markTrackedScrollersHiddenIn: noop,
        restoreTrackedScrollPosition: noop,
        restoreTrackedScrollersIn: noop,
        setTrackedScrollFollow: noop,
        setTrackedScrollRestoring: noop,
        withTrackedScrollUpdate: (_el, fn) => fn?.(),
      },
      "ui/state-block.js": {
        createStateBlock: ({ title = "" } = {}) => ({ root: makeNode("div", "ui-state-block", title) }),
        syncExclusiveEmptyStage: noop,
      },
      "core/overlay-coordinator.js": { getOpenOverlaySnapshot: () => [] },
      "core/stores.js": {
        readCache: { get: async () => null, remove: asyncNoop },
        transcriptCache: {
          get: () => null,
          put: (deviceId, id, snapshot) => {
            cachePutCalls.push({ deviceId, id, turnIds: (snapshot?.turns || []).map(t => t.id) });
            return snapshot;
          },
          remove: noop,
          takeView: () => null,
        },
      },
      "features/api.js": {
        api: async () => ({}),
        readTurnsAround: async () => ({
          ok: true,
          threadId,
          anchorTurnSeq: 50,
          turns: [48, 49, 50, 51, 52].map(seq => ({
            turnSeq: seq,
            turnId: `t-${seq}`,
            payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }),
          })),
          hasOlder: true,
          hasNewer: true,
          totalTurns: 200,
        }),
        hydrateToolOutput: async () => ({ ok: true, content: "" }),
      },
      "features/approval-requests.js": {
        applyBlockingRequestsSnapshot: noop,
        invalidateBlockingRequests: noop,
        mergeBlockingRequestsRead: noop,
        syncAsyncQuestionsInBlockingState: noop,
      },
      "features/approval-state.js": {
        blockingRequestState: () => ({ generation: 0 }),
        replaceAsyncQuestions: noop,
        replaceBlockingRequests: noop,
      },
      "features/composer/draft-restore.js": { recoverFailedInput: asyncNoop },
      "features/composer/metrics.js": { updateContextUsage: noop },
      "features/composer/model-catalog.js": { reconcileRemoteFastPreference: v => v, rememberRemoteFastPreference: noop },
      "features/composer/options-state.js": { rememberPermissionSelection: noop, setSelectedEffort: noop, setSelectedModel: noop },
      "features/composer/prompt-editor.js": {
        focusPromptEditor: noop,
        focusPromptEnd: noop,
        requestPromptEndFocus: noop,
        resizeEditorInput: noop,
        syncRequestedPromptEndFocus: noop,
      },
      "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop, retireScheduledMessageRead: noop },
      "features/composer/send-state.js": { clearPendingFeedbackTimer: noop, sending: null, sendSyncSatisfied: () => true },
      "features/composer/send-timing.js": { observeSendTimingMessages: noop },
      "features/composer/skill-catalog.js": { skillRenderVersion: 0, skillScopeKey: () => "" },
      "features/composer/skills.js": { refreshSkillCatalog: asyncNoop },
      "features/conversation/compaction.js": {
        checkPendingCompactionReceipt: asyncNoop,
        compactionLocked: () => false,
        compactionVersion: 0,
        currentCompaction: () => null,
        normalizeCompaction: v => v || null,
        receiveCompactionLifecycle: noop,
        reconcileCompaction: (_id, c) => c || null,
      },
      "features/conversation/event-sync.js": {
        pendingOpenReadVersion: null,
        pendingPassiveReadThreadId: null,
        resetNotifiedPassiveState: noop,
        scheduleReload: noop,
        scheduleSidebarRefresh: noop,
        setPendingOpenReadVersion: noop,
        setPendingPassiveReadThreadId: noop,
      },
      "features/conversation/fork.js": { forkAvailable: () => false, forkThread: asyncNoop },
      "features/conversation/pending-state.js": { acceptedSendItem: () => null, pending: null },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: noop,
        receiptActivityForThread: () => null,
        syncReceiptNotices: noop,
      },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/conversation/selection-state.js": {
        relatedReturnTranscript: null,
        selectionController: null,
        setRelatedReturnTranscript: noop,
        setSelectionController: noop,
        syncThreadHash: noop,
        welcomeNode: () => makeNode("div", "welcome"),
      },
      "features/conversation/stream-pacer.js": {
        clearStreamPacer: noop,
        dropStreamPacerKey: noop,
        feedStreamText: () => false,
        flushStreamPacer: noop,
        pruneStreamPacer: noop,
        registerStreamPacerListener: noop,
        seedStreamPacerFromTurns: noop,
        streamPacerRenderState: () => ({ displayedLength: -1, active: false }),
        syncStreamText: (_k, text, { running = false } = {}) => ({ text: String(text || ""), streaming: running }),
        unregisterStreamPacerListener: noop,
      },
      "features/conversation/task-plan-scroll.js": { mountTaskPlanScroll: () => ({ dispose: noop }), taskPlanScrollHandled: () => false },
      "features/conversation/transcript-events.js": {
        compactionAfterTurn: () => false,
        enrichTurnTranscriptEvents: turn => turn,
        mergeItemProjection: (_prev, next) => next,
        mergeRemoteImageProjection: (_p, _s, item) => item,
        mergeTranscriptEventEntry: noop,
        mergeTranscriptEvents: noop,
        refreshTranscriptEvents: noop,
        replaceTranscriptEvents: noop,
        transcriptEventTypes: new Set(),
      },
      "features/conversation/turn-error.js": {
        computeRetryChainState: () => ({ suppressedErrorTurnIds: new Set(), hiddenTurnIds: new Set(), continuationTurnIds: new Set() }),
        nativeTurnErrorTexts: () => [],
        renderTurnErrorNotice: () => makeNode("div", "turn-error-notice"),
        turnErrorSignature: () => "",
      },
      "features/conversation/user-message-nav.js": {
        createUserMessageNav: () => ({ mount: noop, refresh: noop, syncCurrentReading: noop, onSessionChanged: noop, dispose: noop }),
      },
      "features/goal/state.js": { syncGoalLiveTimer: noop },
      "features/local-files.js": { localFileReferenceActions: () => ({}) },
      "features/messages/activity-state.js": {
        activityPresentation: () => ({ live: false }),
        claudeTurnAwaitingStart: () => false,
        finalMessageIndex: turn => (turn?.items || []).findLastIndex(it => it.type === "agentMessage"),
        registerActivityMap: noop,
        stopActivityTimer: noop,
        syncActivityTimer: noop,
        unregisterActivityMap: noop,
      },
      "features/messages/activity.js": {
        renderActivity: (turn, work, _l, _c, renderMessage) => {
          const box = makeNode("div", "activity-group");
          box.dataset.activityKey = `${turn.id}:act`;
          for (const item of work) box.append(renderMessage(item, true));
          return box;
        },
      },
      "features/messages/edited-files.js": { renderEditedFiles: () => null },
      "features/messages/item-presentation.js": {
        reasoningPreviewText: () => "",
        reconcileChildren(parent, list) {
          parent.replaceChildren(...list);
        },
        transcriptModelName: () => "",
      },
      "features/messages/media-state.js": {
        abortMessageImageRefreshes: noop,
        itemMediaReadVersion: () => 0,
        markdownRenderVersion: 0,
        messageImageReadSequence: 0,
        scheduleMermaidBlocks: noop,
        setMessageImageReadSequence: v => v,
      },
      "features/messages/media.js": { resolvePendingFileReferencesInRoot: noop },
      "features/messages/message-edit.js": {
        abortIdleMessageEdit: noop,
        applyAcceptedMessageEdit: () => null,
        applyMessageEditProgress: noop,
        beginMessageEdit: noop,
        clearCompletedLocalEditReverts: noop,
        consumeLocalEditRevertEcho: () => false,
        editingMessage: null,
        isLocalMessageEditInFlight: () => false,
        markMessageEditApplied: noop,
        noteLocalEditReverted: noop,
        prepareHistoryPageEditHandoff: () => null,
        registerTranscriptPersistCanceler: noop,
        setEditingMessage: noop,
        settleLocalEditRevertAfterApply: noop,
        updateMessageEditor: noop,
      },
      "features/messages/question-reply.js": { claudeQuestionReplies: () => null },
      "features/messages/subagents.js": { isSubagentItem: () => false, subagentTool: () => null },
      "features/messages/user-content.js": {
        loadMessageSkillChoices: asyncNoop,
        markVisibleThreadRead: asyncNoop,
        messageCopyText: item => item?.text || "",
        textContent: item => item?.text || "",
        userMessageHasSkills: () => false,
      },
      "features/queue/queue.js": { finishQueueDrag: noop, reconcileQueuedEditRecovery: noop },
      "features/queue/sent-display.js": {
        clearSentMessageDisplays: noop,
        confirmedSendDisplayFor: () => false,
        reconcileConfirmedInputOrder: noop,
        reconcileSentMessageDisplays: () => false,
        retiredSendPayloads: new Map(),
        sentMessageDisplayFor: () => null,
        withSentMessageDisplays: (turns = null) => (Array.isArray(turns) ? turns : [...(mainPaneRef?.state?.turns?.values?.() || [])]),
      },
      "features/queue/state.js": {
        editingQueuedMessage: null,
        pendingSteer: null,
        queueSnapshotRemovedMessage: () => false,
        setPendingSteer: noop,
        syncEditableMessageMetadata: noop,
      },
      "features/session/action-capabilities.js": { threadSentMessageEditAllowed: () => true },
      "features/session/capabilities.js": {
        antigravityThreadId: () => false,
        backendAvailable: () => true,
        backendConnected: () => true,
        claudeThreadId: id => typeof id === "string" && id.startsWith("claude:"),
        conversationBackend: t => (t?.id?.startsWith("claude:") ? "claude" : "codex"),
        isActiveThread: () => false,
        normalizeRelatedView: v => v,
        panePollingEnabled: () => false,
        privateInputScope: sess => (sess?.device?.id ? `scope:${sess.device.id}` : ""),
        subagentsEnabled: () => false,
        threadForkAllowed: () => false,
        threadForkHistoryAllowed: () => false,
        threadReadOnly: () => false,
      },
      "features/session/connection-state.js": {
        foregroundReadGeneration: 1,
        recoveryErrorSilenceDepth: 0,
        refreshTimer: null,
        setRefreshTimer: noop,
        stream: null,
        withRecoveryErrorSilence: (_m, fn) => fn?.(),
      },
      "features/session/connection.js": { refreshConnectedSession: asyncNoop, setConnection: noop },
      "features/session/instances.js": { threadLocation: () => "" },
      "features/session/related-state.js": {
        relatedMenuTimer: null,
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        setRelatedMenuTimer: noop,
        setRelatedSessionView: noop,
      },
      "features/session/related.js": {
        applyRelatedThreadMetadata: noop,
        clearMissingThreadSelection: asyncNoop,
        isMissingThreadError: () => false,
        retireNativeSideThreads: noop,
        sideThreadExpired: () => false,
        syncRelatedSessionLayout: noop,
      },
      "features/session/side-panel.js": { releasePaneSidePresence: noop, syncPaneSidePresence: noop },
      "features/session/thread-cache.js": {
        cacheDisplayData: (kind, id, data) => {
          idbWriteCalls.push({ kind, id, turnIds: (data?.turns || []).map(t => t.id) });
        },
        currentThreadDisplay: () => null,
        discardPersistentThreadDisplay: noop,
        readScope: "scope:dev-p01",
        readingPosition: () => ({ followMessages: true, scrollTop: 0, anchor: null }),
        rememberReadingPosition: noop,
        threadDisplayKey: id => id,
        threadDisplays: new Map(),
        threadEphemeralState: () => false,
      },
      "features/session/thread-display.js": { rememberBackgroundThreadDisplay: noop, rememberThreadDisplay: noop },
      "features/shell-state.js": { composerScroll: null, messagesWidthAnchor: null, sessionMenu: null, sessionTools: null },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
      "features/sidebar/list-state.js": {
        applySidebarThreadOutcome: noop,
        applySidebarThreadQueue: noop,
        applySidebarThreadReadState: noop,
        applySidebarThreadStarted: noop,
        applySidebarThreadStatus: noop,
        applySidebarThreadTitle: noop,
        sidebarAttentionState: () => "idle",
        sidebarDeferredReadRefreshIds: new Set(),
        sidebarPriorityRefreshSuppressions: new Map(),
        sidebarReadRefreshSuppressions: new Map(),
      },
      "features/sidebar/thread-deletion.js": { applyThreadDeletion: noop },
    },
    async loader => {
      const [stateMod, actionsMod, liveStoreMod, transcriptMod, eventsMod, paneMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("core/actions.js"),
        loader.importModule("features/conversation/live-store.js"),
        loader.importModule("features/conversation/transcript.js"),
        loader.importModule("features/conversation/events.js"),
        loader.importModule("features/conversation/conversation-pane.js"),
      ]);
      stateMod.setSession({ device: { id: "dev-p01", createdAtMs: 1 }, readOnly: false });
      stateMod.setConnected(true);
      actionsMod.registerActions({
        renderItem: (item, existing) => existing || makeNode("div", "message", item.text || ""),
        selectThread: asyncNoop,
        loadSidebar: asyncNoop,
        receiveSharedSettings: noop,
        renderApprovals: noop,
        renderMessages: noop,
        renderSidebar: noop,
        requireAuthentication: noop,
        resolvePending: asyncNoop,
        scheduleMessages: noop,
        updateComposer: noop,
      });

      const rootEl = makeNode("section", "conversation");
      const messagesShell = makeNode("div", "messages-shell");
      const messagesEl = makeNode("div", "messages");
      messagesEl.clientHeight = 400;
      messagesShell.append(messagesEl);
      rootEl.append(messagesShell);
      rootEl._syncConnected(true);

      const mainPane = paneMod.createSessionPanel({
        container: rootEl,
        mode: "main",
        threadId,
        registerAsMain: true,
        attachElements: { root: rootEl, messagesShell, messages: messagesEl },
      });
      mainPaneRef = mainPane;
      mainPane.setVisible(true);
      mainPane.setThread({ id: threadId, title: "P0-1 真实链路测试" });
      mainPane.setHistoryState({ initialized: true, checking: false });
      mainPane.setTurns(
        new Map([
          ["t-196", makeSimpleTurn("t-196", { turnSeq: 196 })],
          ["t-197", makeSimpleTurn("t-197", { turnSeq: 197 })],
          ["t-198", makeSimpleTurn("t-198", { turnSeq: 198 })],
          ["t-199", makeSimpleTurn("t-199", { turnSeq: 199 })],
        ]),
      );
      mainPane.renderMessages(true);

      let sidePane = null;
      try {
        // 1. LIVE_TAIL 下真实 rememberTranscript 正常落盘 liveStore、transcriptCache 与 IDB
        transcriptMod.rememberTranscript({ retainView: true, markFresh: true });
        const scope = "scope:dev-p01";
        const liveBefore = liveStoreMod.getLiveThreadStore(scope, threadId);
        assert.deepEqual([...liveBefore.turns.keys()], ["t-196", "t-197", "t-198", "t-199"]);
        assert.equal(cachePutCalls.length, 1);
        assert.equal(idbWriteCalls.length, 1);

        // 2. 进入 DETACHED 后调用真实 rememberTranscript：严禁覆写 liveStore / transcriptCache / IDB
        const jumpRes = await mainPane.jumpToTurn({ turnId: "t-50" });
        assert.equal(jumpRes.ok, true);
        assert.equal(mainPane.windowController.mode, WINDOW_MODES.DETACHED);
        assert.equal(mainPane.state.turns.has("t-50"), true);

        transcriptMod.rememberTranscript({ retainView: true, markFresh: true });
        const liveAfter = liveStoreMod.getLiveThreadStore(scope, threadId);
        assert.deepEqual(
          [...liveAfter.turns.keys()],
          ["t-196", "t-197", "t-198", "t-199"],
          "DETACHED 下 rememberTranscript 绝不得用分离窗口残片覆写 liveStore",
        );
        assert.equal(cachePutCalls.length, 1, "DETACHED 下 rememberTranscript 绝不得写入 transcriptCache");
        assert.equal(idbWriteCalls.length, 1, "DETACHED 下 rememberTranscript 绝不得写入离线 IDB 缓存");

        // 3. 仅有 DETACHED 面板订阅且 liveStore 为空时，真实 events.js::receiveEvent 不得用分离残片冷建 liveStore
        liveStoreMod.removeLiveThreadStore(scope, threadId);
        assert.equal(liveStoreMod.getLiveThreadStore(scope, threadId), null);
        eventsMod.receive({
          method: "item/agentMessage/delta",
          params: { threadId, turnId: "t-199", itemId: "a-199", delta: "后台流式增量" },
        });
        assert.equal(
          liveStoreMod.getLiveThreadStore(scope, threadId),
          null,
          "唯一订阅面板为 DETACHED 时 seedOptionsForThread 须跳过它，禁止用分离窗口冷建残缺 liveStore",
        );

        // 4. 若同时存在 LIVE_TAIL 兄弟面板，seedOptionsForThread 仅采用 LIVE_TAIL 兄弟面板冷建 liveStore
        const sideRoot = makeNode("section", "conversation");
        const sideShell = makeNode("div", "messages-shell");
        const sideMessages = makeNode("div", "messages");
        sideMessages.clientHeight = 400;
        sideShell.append(sideMessages);
        sideRoot.append(sideShell);
        sideRoot._syncConnected(true);
        sidePane = paneMod.createSessionPanel({
          container: sideRoot,
          mode: "side",
          threadId,
          attachElements: { root: sideRoot, messagesShell: sideShell, messages: sideMessages },
        });
        sidePane.setVisible(true);
        sidePane.setThread({ id: threadId, title: "P0-1 真实链路测试" });
        sidePane.setHistoryState({ initialized: true, checking: false });
        sidePane.setTurns(
          new Map([
            ["t-198", makeSimpleTurn("t-198", { turnSeq: 198 })],
            ["t-199", makeSimpleTurn("t-199", { turnSeq: 199, status: "inProgress" })],
          ]),
        );

        eventsMod.receive({
          method: "item/agentMessage/delta",
          params: { threadId, turnId: "t-199", itemId: "a-199", delta: "继续输出" },
        });
        const rebuiltLive = liveStoreMod.getLiveThreadStore(scope, threadId);
        assert.ok(rebuiltLive, "存在 LIVE_TAIL 兄弟面板时应由其冷建 liveStore");
        assert.equal(rebuiltLive.turns.has("t-199"), true);
        assert.equal(rebuiltLive.turns.has("t-50"), false, "冷建 liveStore 绝不得混入 DETACHED 主面板历史残片");
      } finally {
        sidePane?.dispose?.();
        mainPane.dispose();
      }
    },
    {
      globals: {
        document: ownerDocument,
        requestAnimationFrame: fn => setTimeout(() => fn(16), 0),
        cancelAnimationFrame: id => clearTimeout(id),
      },
    },
  );
});

test("回归 [P1-1]：真实 markVisibleThreadRead 在 DETACHED 拦截所有提交（含 opened: true）+ 窗外流式 delta/item/Claude preview 置 hasNewer 且零重绘", async () => {
  const threadId = "claude:thread-p11";
  const mutateCalls = [];
  const scheduledRafs = [];
  let rafSeq = 0;
  const ownerDocument = {
    hidden: false,
    body: makeMiniEl("body"),
    createElement(tag) {
      const node = makeMiniEl(tag);
      node.ownerDocument = ownerDocument;
      return node;
    },
    getElementById() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    getSelection() {
      return null;
    },
    addEventListener: noop,
    removeEventListener: noop,
  };
  ownerDocument.body.isConnected = true;
  const makeNode = (tag, cls = "", txt = null) => {
    const el = ownerDocument.createElement(tag);
    if (cls) el.className = cls;
    if (txt != null) el.textContent = txt;
    return el;
  };
  const uiButton = (label, ariaLabel, action, cls = "") => {
    const el = makeNode("button", `ui-button ${cls}`.trim(), label);
    if (ariaLabel) el.setAttribute("aria-label", ariaLabel);
    if (typeof action === "function") el.onclick = action;
    return el;
  };

  await withHarnessMocks(
    {
      "background-tasks.js": { preserveBackgroundTaskSnapshot: noop, visibleTaskTurn: t => t },
      "diagnostics.js": { recordDiagnostic: noop },
      "display-labels.js": { formatReasoningEffortLabel: v => String(v || "") },
      "markdown.js": {
        clearScrollShrinkBuffer: noop,
        createWidthScrollAnchor: () => ({
          invalidate: noop,
          noteProgrammaticScroll: noop,
          consumeProgrammaticScroll: () => false,
          onUserScroll: noop,
          handleResize: () => false,
          scheduleRefresh: noop,
          dispose: noop,
        }),
        decayScrollShrinkBufferOnUserScroll: noop,
        getScrollShrinkBufferPx: () => 0,
        isMarkdownRendererReady: () => true,
        noteScrollShrinkBaseline: () => null,
        settleScrollAfterContentChange: () => false,
        stripGoalSentinelForDisplay: v => String(v || ""),
        waitForMarkdownRenderer: asyncNoop,
        withStableMessageLayout: (_root, fn) => fn?.(),
      },
      "features/messages/message-actions.js": { renderMessageActions: noop },
      "session-status.js": { sessionStatusPresentation: () => ({ label: "", tone: "" }) },
      "skill-path.js": { COMMAND_SKILL_NAME_RE: /^$/, canonicalSkillPathKey: v => v, resolveMessageSkillPath: () => null },
      "ui/button.js": { createButton: ({ label = "", onClick = null } = {}) => uiButton(label, label, onClick) },
      "ui/clipboard.js": { copyText: asyncNoop },
      "ui/dom.js": { $: (sel, root) => root?.querySelector?.(sel) || null, button: uiButton, element: makeNode },
      "ui/icons.js": { icon: name => makeNode("span", `ui-icon icon-${name}`) },
      "ui/notice.js": { notice: noop },
      "ui/scroll-follow.js": {
        attachDelegatedScrollFollow: () => ({ clearTouch: noop, dispose: noop }),
        createAutoFollowScroller: (el, { initialFollow = true } = {}) => ({
          follow: initialFollow,
          lastTop: 0,
          syncTop(v) {
            this.lastTop = v || 0;
          },
          setFollow(v) {
            this.follow = Boolean(v);
          },
          reset({ follow = true, top = 0 } = {}) {
            this.follow = Boolean(follow);
            this.lastTop = top || 0;
          },
          scrollToBottom() {
            if (el) el.scrollTop = el.scrollHeight;
          },
          handleExternalUserScroll: noop,
          recheckAtBottom: () => false,
          markHidden: noop,
          dispose: noop,
        }),
        initTrackedScroll: noop,
        isElementLayoutVisible: el => Boolean(el && el.clientHeight > 0),
        markTrackedScrollHidden: noop,
        markTrackedScrollersHiddenIn: noop,
        restoreTrackedScrollPosition: noop,
        restoreTrackedScrollersIn: noop,
        setTrackedScrollFollow: noop,
        setTrackedScrollRestoring: noop,
        withTrackedScrollUpdate: (_el, fn) => fn?.(),
      },
      "ui/state-block.js": {
        createStateBlock: ({ title = "" } = {}) => ({ root: makeNode("div", "ui-state-block", title) }),
        syncExclusiveEmptyStage: noop,
      },
      "core/overlay-coordinator.js": { getOpenOverlaySnapshot: () => [] },
      "core/stores.js": {
        readCache: { get: async () => null, remove: asyncNoop },
        transcriptCache: { get: () => null, remove: noop, takeView: () => null },
      },
      "features/api.js": {
        api: async path => {
          if (path === "/api/read/history") {
            return {
              data: [makeSimpleTurn("t-199", { turnSeq: 199 }), makeSimpleTurn("t-198", { turnSeq: 198 })],
              turnIds: Array.from({ length: 200 }, (_, i) => `t-${i}`),
              nextCursor: "198",
            };
          }
          return {};
        },
        readTurnsAround: async () => ({
          ok: true,
          threadId,
          anchorTurnSeq: 50,
          turns: [48, 49, 50, 51, 52].map(seq => ({
            turnSeq: seq,
            turnId: `t-${seq}`,
            payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }),
          })),
          hasOlder: true,
          hasNewer: true,
          totalTurns: 200,
        }),
        hydrateToolOutput: async () => ({ ok: true, content: "" }),
      },
      "features/approval-requests.js": { mergeBlockingRequestsRead: noop, syncAsyncQuestionsInBlockingState: noop },
      "features/approval-state.js": {
        blockingRequestState: () => ({ generation: 0 }),
        replaceAsyncQuestions: noop,
        replaceBlockingRequests: noop,
      },
      "features/composer/composer-rules.js": { resolveSessionSkillList: () => [] },
      "features/composer/draft-restore.js": { recoverFailedInput: asyncNoop },
      "features/composer/metrics.js": { updateContextUsage: noop },
      "features/composer/model-catalog.js": { reconcileRemoteFastPreference: v => v },
      "features/composer/options-state.js": { setSelectedEffort: noop, setSelectedModel: noop },
      "features/composer/prompt-editor.js": {
        focusPromptEditor: noop,
        focusPromptEnd: noop,
        requestPromptEndFocus: noop,
        resizeEditorInput: noop,
        skillVisibleName: v => v,
        syncRequestedPromptEndFocus: noop,
      },
      "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop },
      "features/composer/send-state.js": { sending: null, sendSyncSatisfied: () => true },
      "features/composer/send-timing.js": { observeSendTimingMessages: noop },
      "features/composer/skill-catalog.js": {
        globalSkillChoices: () => [],
        messageSkillLoadScope: null,
        setMessageSkillLoadScope: noop,
        skillCatalogUsable: () => false,
        skillCatalogs: new Map(),
        skillChoices: () => [],
        skillRenderVersion: 0,
        skillScope: () => "",
        skillScopeKey: () => "",
      },
      "features/composer/skill-context.js": { resolveSkillTargetContext: () => ({}) },
      "features/conversation/compaction.js": {
        checkPendingCompactionReceipt: asyncNoop,
        compactionLocked: () => false,
        compactionVersion: 0,
        currentCompaction: () => null,
        normalizeCompaction: v => v || null,
        reconcileCompaction: (_id, c) => c || null,
      },
      "features/conversation/event-sync.js": {
        pendingOpenReadVersion: null,
        pendingPassiveReadThreadId: null,
        scheduleReload: noop,
        setPendingOpenReadVersion: noop,
        setPendingPassiveReadThreadId: noop,
      },
      "features/conversation/fork.js": { forkAvailable: () => false, forkThread: asyncNoop },
      "features/conversation/pending-state.js": { acceptedSendItem: () => null, pending: null },
      "features/conversation/receipt-context.js": { beginReceiptActivity: noop, syncReceiptNotices: noop },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/conversation/selection-state.js": {
        relatedReturnTranscript: null,
        setRelatedReturnTranscript: noop,
        syncThreadHash: noop,
        welcomeNode: () => makeNode("div", "welcome"),
      },
      "features/conversation/stream-pacer.js": {
        clearStreamPacer: noop,
        dropStreamPacerKey: noop,
        feedStreamText: () => false,
        flushStreamPacer: noop,
        pruneStreamPacer: noop,
        registerStreamPacerListener: noop,
        seedStreamPacerFromTurns: noop,
        streamPacerRenderState: () => ({ displayedLength: -1, active: false }),
        syncStreamText: (_k, text, { running = false } = {}) => ({ text: String(text || ""), streaming: running }),
        unregisterStreamPacerListener: noop,
      },
      "features/conversation/task-plan-scroll.js": { mountTaskPlanScroll: () => ({ dispose: noop }), taskPlanScrollHandled: () => false },
      "features/conversation/transcript-events.js": {
        compactionAfterTurn: () => false,
        enrichTurnTranscriptEvents: turn => turn,
        mergeItemProjection: (_prev, next) => next,
        mergeRemoteImageProjection: (_p, _s, item) => item,
        mergeTranscriptEventEntry: noop,
        mergeTranscriptEvents: noop,
        refreshTranscriptEvents: noop,
        replaceTranscriptEvents: noop,
        transcriptEventTypes: new Set(),
      },
      "features/conversation/transcript.js": { cancelPendingTranscriptPersist: noop, rememberTranscript: noop, resetMessages: noop },
      "features/conversation/turn-error.js": {
        computeRetryChainState: () => ({ suppressedErrorTurnIds: new Set(), hiddenTurnIds: new Set(), continuationTurnIds: new Set() }),
        nativeTurnErrorTexts: () => [],
        renderTurnErrorNotice: () => makeNode("div", "turn-error-notice"),
        turnErrorSignature: () => "",
      },
      "features/conversation/user-message-nav.js": {
        createUserMessageNav: () => ({ mount: noop, refresh: noop, syncCurrentReading: noop, onSessionChanged: noop, dispose: noop }),
      },
      "features/goal/state.js": { syncGoalLiveTimer: noop },
      "features/local-files.js": { localFileReferenceActions: () => ({}) },
      "features/messages/activity-state.js": {
        activityPresentation: () => ({ live: false }),
        claudeTurnAwaitingStart: () => false,
        finalMessageIndex: turn => (turn?.items || []).findLastIndex(it => it.type === "agentMessage"),
        registerActivityMap: noop,
        syncActivityTimer: noop,
        unregisterActivityMap: noop,
      },
      "features/messages/activity.js": {
        renderActivity: (turn, work, _l, _c, renderMessage) => {
          const box = makeNode("div", "activity-group");
          box.dataset.activityKey = `${turn.id}:act`;
          for (const item of work) box.append(renderMessage(item, true));
          return box;
        },
      },
      "features/messages/edited-files.js": { renderEditedFiles: () => null },
      "features/messages/item-presentation.js": {
        reasoningPreviewText: () => "",
        reconcileChildren(parent, list) {
          parent.replaceChildren(...list);
        },
        transcriptModelName: () => "",
      },
      "features/messages/media-state.js": {
        abortMessageImageRefreshes: noop,
        itemMediaReadVersion: () => 0,
        markdownRenderVersion: 0,
        messageImageReadSequence: 0,
        scheduleMermaidBlocks: noop,
        setMessageImageReadSequence: v => v,
      },
      "features/messages/media.js": { resolvePendingFileReferencesInRoot: noop },
      "features/messages/message-edit.js": {
        abortIdleMessageEdit: noop,
        applyAcceptedMessageEdit: () => null,
        beginMessageEdit: noop,
        editingMessage: null,
        isLocalMessageEditInFlight: () => false,
        noteLocalEditReverted: noop,
        prepareHistoryPageEditHandoff: () => null,
        setEditingMessage: noop,
        updateMessageEditor: noop,
      },
      "features/messages/question-reply.js": { claudeQuestionReplies: () => null },
      "features/messages/subagents.js": { isSubagentItem: () => false, subagentTool: () => null },
      "features/queue/queue.js": { reconcileQueuedEditRecovery: noop },
      "features/queue/sent-display.js": {
        confirmedSendDisplayFor: () => false,
        reconcileConfirmedInputOrder: noop,
        reconcileSentMessageDisplays: () => false,
        sentMessageDisplayFor: () => null,
        withSentMessageDisplays: turns => turns,
      },
      "features/queue/state.js": {
        editingQueuedMessage: null,
        pendingSteer: null,
        queueSnapshotRemovedMessage: () => false,
        setPendingSteer: noop,
        syncEditableMessageMetadata: noop,
      },
      "features/quotes/model.js": { extractEditableQuotesFromItem: () => [], formatQuotesForCopy: () => "" },
      "features/session/action-capabilities.js": { threadSentMessageEditAllowed: () => true },
      "features/session/capabilities.js": {
        antigravityThreadId: () => false,
        backendConnected: () => true,
        claudeThreadId: id => typeof id === "string" && id.startsWith("claude:"),
        conversationBackend: t => (t?.id?.startsWith("claude:") ? "claude" : "codex"),
        isActiveThread: () => false,
        isAntigravity: () => false,
        isClaude: () => true,
        normalizeRelatedView: v => v,
        panePollingEnabled: () => false,
        privateInputScope: sess => (sess?.device?.id ? `scope:${sess.device.id}` : ""),
        subagentsEnabled: () => false,
        threadActionReadOnly: () => false,
        threadForkAllowed: () => false,
        threadForkHistoryAllowed: () => false,
        threadReadOnly: () => false,
      },
      "features/session/connection-state.js": {
        foregroundReadGeneration: 1,
        recoveryErrorSilenceDepth: 0,
        refreshTimer: null,
        setRefreshTimer: noop,
      },
      "features/session/instances.js": { threadLocation: () => "" },
      "features/session/related-state.js": {
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        setRelatedSessionView: noop,
        syncSideThreadUnread: noop,
      },
      "features/session/related.js": {
        applyRelatedThreadMetadata: noop,
        clearMissingThreadSelection: asyncNoop,
        isMissingThreadError: () => false,
        sideThreadExpired: () => false,
        syncRelatedSessionLayout: noop,
      },
      "features/session/side-panel.js": { releasePaneSidePresence: noop, syncPaneSidePresence: noop },
      "features/session/thread-cache.js": {
        currentThreadDisplay: () => null,
        discardPersistentThreadDisplay: noop,
        readScope: null,
        threadDisplayKey: id => id,
        threadDisplays: new Map(),
        threadEphemeralState: () => false,
      },
      "features/session/thread-display.js": { rememberThreadDisplay: noop },
      "features/shell-state.js": { messagesWidthAnchor: null, sessionMenu: null, sessionTools: null },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
      "features/sidebar/list-state.js": {
        markSidebarThreadReadLocally: () => false,
        sidebarAttentionState: () => "idle",
        sidebarDeferredReadRefreshIds: new Set(),
        sidebarReadRefreshSuppressions: new Set(),
      },
    },
    async loader => {
      const [stateMod, actionsMod, userContentMod, paneMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("core/actions.js"),
        loader.importModule("features/messages/user-content.js"),
        loader.importModule("features/conversation/conversation-pane.js"),
      ]);
      stateMod.setSession({ device: { id: "dev-p11", createdAtMs: 1 }, readOnly: false });
      stateMod.setConnected(true);
      actionsMod.registerActions({
        renderItem: (item, existing) => existing || makeNode("div", "message", item.text || ""),
        mutate: async (path, body) => {
          mutateCalls.push({ path, body });
          return { ok: true };
        },
        loadPaneSkillChoices: asyncNoop,
        loadSidebar: asyncNoop,
        loadSkillChoices: asyncNoop,
        renderSidebar: noop,
        selectThread: asyncNoop,
        renderApprovals: noop,
        renderMessages: noop,
        resolvePending: asyncNoop,
        scheduleMessages: noop,
        updateComposer: noop,
      });

      const rootEl = makeNode("section", "conversation");
      const messagesShell = makeNode("div", "messages-shell");
      const messagesEl = makeNode("div", "messages");
      const scrollToBottomBtn = uiButton("", "跳转到最新消息", null, "scroll-to-bottom");
      scrollToBottomBtn.hidden = true;
      messagesEl.clientHeight = 400;
      messagesEl.scrollHeight = 400;
      messagesEl.scrollTop = 0;
      messagesShell.append(messagesEl, scrollToBottomBtn);
      rootEl.append(messagesShell);
      rootEl._syncConnected(true);

      const pane = paneMod.createSessionPanel({
        container: rootEl,
        mode: "main",
        threadId,
        registerAsMain: true,
        attachElements: { root: rootEl, messagesShell, messages: messagesEl, scrollToBottom: scrollToBottomBtn },
      });
      pane.setVisible(true);
      pane.setThread({ id: threadId, title: "P1-1 真实链路测试", hasUnreadTurn: true, status: { type: "idle" } });
      pane.setHistoryState({ initialized: true, checking: false });
      pane.setTurns(new Map([["t-199", makeSimpleTurn("t-199", { turnSeq: 199 })]]));
      pane.renderMessages(true);

      const flushRaf = () => {
        const pending = scheduledRafs.splice(0, scheduledRafs.length);
        for (const entry of pending) {
          if (!entry.canceled) entry.fn(16);
        }
      };

      try {
        // 1. 进入 DETACHED（hasNewer = true 时悬浮回底按钮立刻可见；即便人为清空 hasNewer 仍保留出口防死锁）
        const jumpRes = await pane.jumpToTurn({ turnId: "t-50" });
        assert.equal(jumpRes.ok, true);
        assert.equal(pane.windowController.mode, WINDOW_MODES.DETACHED);
        assert.equal(pane.windowController.hasNewer, true);
        assert.equal(scrollToBottomBtn.hidden, false);

        // 2. 真实 markVisibleThreadRead 在 DETACHED 拦截所有提交（包含 opened: true）
        await userContentMod.markVisibleThreadRead(threadId, { opened: true, pane });
        await userContentMod.markVisibleThreadRead(threadId, { opened: false, pane });
        await userContentMod.markVisibleThreadRead(threadId, { opened: true });
        assert.equal(mutateCalls.length, 0, "DETACHED 模式下 markVisibleThreadRead（含 opened: true）绝不得发 /api/action/markRead");
        assert.equal(pane.state.thread.hasUnreadTurn, true, "DETACHED 下不得误消未读红点");

        // 3. DETACHED 下收到窗外轮次流式 delta / item / turn / 真实结构 claude/history/updated 事件 -> 置 hasNewer 并彻底跳过重绘
        // 先将 hasNewer 临时置 false 验证各类事件确实重新置位 hasNewer（且纯 metadataOnly 不误置）
        pane.windowController.updateWindowMeta({ hasNewer: false });
        let renderCount = 0;
        const unsub = pane.onTranscriptRender(() => {
          renderCount++;
        });

        // 3a. 真实 claude/history/updated 纯元数据更新（metadataOnly: true / turns: []）绝不误置 hasNewer 且不重绘
        pane.handleEvent(
          { method: "claude/history/updated", params: { threadId, thread: { id: threadId }, turns: [], metadataOnly: true } },
          { threadId, thread: { id: threadId }, turns: [], metadataOnly: true },
          {},
        );
        flushRaf();
        assert.equal(pane.windowController.hasNewer, false, "claude/history/updated metadataOnly: true 绝不得误置 hasNewer");
        assert.equal(renderCount, 0);

        // 3b. 空 liveStore（ingestResult 未吸收）下收到 claude/history/updated preview: true 必须立即置位 hasNewer 且零重绘
        pane.handleEvent(
          {
            method: "claude/history/updated",
            params: { threadId, thread: { id: threadId }, turns: [makeSimpleTurn("t-199", { turnSeq: 199 })], preview: true },
          },
          { threadId, thread: { id: threadId }, turns: [makeSimpleTurn("t-199", { turnSeq: 199 })], preview: true },
          { ingestResult: false },
        );
        flushRaf();
        assert.equal(pane.windowController.hasNewer, true, "空 liveStore 下 claude/history/updated preview: true 必须置位 hasNewer = true");
        assert.equal(scrollToBottomBtn.hidden, false);
        assert.equal(renderCount, 0);

        // 3c. 其余窗外流式/条目/轮次与真实内容 claude/history/updated 事件均置 hasNewer 且零重绘
        pane.windowController.updateWindowMeta({ hasNewer: false });
        const offWindowEvents = [
          { method: "item/agentMessage/delta", params: { threadId, turnId: "t-199", itemId: "a-199", delta: "chunk-1" } },
          { method: "item/commandExecution/outputDelta", params: { threadId, turnId: "t-199", itemId: "cmd-199", delta: "out" } },
          { method: "item/fileChange/patchUpdated", params: { threadId, turnId: "t-199", itemId: "fc-199", changes: [] } },
          { method: "item/started", params: { threadId, turnId: "t-199", item: { id: "a-199", type: "agentMessage" } } },
          { method: "item/completed", params: { threadId, turnId: "t-199", item: { id: "a-199", type: "agentMessage" } } },
          { method: "turn/started", params: { threadId, turnId: "t-199" } },
          { method: "turn/completed", params: { threadId, turnId: "t-199" } },
          {
            method: "claude/history/updated",
            params: { threadId, thread: { id: threadId }, turns: [makeSimpleTurn("t-199", { turnSeq: 199 })], preview: true },
          },
          {
            method: "claude/history/updated",
            params: {
              threadId,
              thread: { id: threadId },
              turns: [makeSimpleTurn("t-199", { turnSeq: 199 })],
              preview: false,
              metadataOnly: false,
              completed: true,
            },
          },
        ];
        for (const evt of offWindowEvents) {
          pane.handleEvent(
            evt,
            evt.params,
            evt.method === "claude/history/updated" && evt.params.preview
              ? { ingestResult: { ingested: true } }
              : evt.method.endsWith("Delta") || evt.method.endsWith("/delta")
                ? {
                    ingestResult: { pureStreamDelta: { turnId: evt.params.turnId, item: { id: evt.params.itemId, type: "agentMessage" } } },
                  }
                : {},
          );
          flushRaf();
        }
        unsub();
        assert.equal(pane.windowController.hasNewer, true, "窗外流式事件必须置位 windowController.hasNewer = true");
        assert.equal(scrollToBottomBtn.hidden, false, "置位 hasNewer 后须同步展示回到底部控件");
        assert.equal(renderCount, 0, "DETACHED 收到窗外流式/条目/预览事件绝不得触发整页重绘");
        assert.equal(mutateCalls.length, 0, "DETACHED 下窗外完成事件绝不得触发已读上报");

        // 4. 切回 live-tail 后，真实 markVisibleThreadRead({ opened: true }) 正常恢复提交
        const ret = await pane.returnToLiveTail();
        assert.equal(ret.ok, true);
        pane.setThread({ id: threadId, title: "P1-1 真实链路测试", hasUnreadTurn: true, status: { type: "idle" } });
        await userContentMod.markVisibleThreadRead(threadId, { opened: true, pane });
        assert.equal(mutateCalls.length, 1, "回到 live-tail 后 markVisibleThreadRead({ opened: true }) 应正常提交");
        assert.equal(mutateCalls[0].path, "markRead");
      } finally {
        pane.dispose();
      }
    },
    {
      globals: {
        document: ownerDocument,
        requestAnimationFrame: fn => {
          const entry = { id: ++rafSeq, fn, canceled: false };
          scheduledRafs.push(entry);
          return entry.id;
        },
        cancelAnimationFrame: id => {
          const found = scheduledRafs.find(e => e.id === id);
          if (found) found.canceled = true;
        },
      },
    },
  );
});

test("回归 [P1-2]：returnToLiveTail 拉取失败或不可读时绝不清空原分离窗口且返回 { ok: false, reason }", async () => {
  let failHistory = true;
  await withWindowedPipelineHarness(
    {
      turnOffsetHeight: 240,
      clientHeight: 400,
      apiImpl: async path => {
        if (path === "/api/read/history") {
          if (failHistory) throw new Error("网络断开，无法拉取最新尾页");
          return {
            data: [makeSimpleTurn("t-199", { turnSeq: 199 }), makeSimpleTurn("t-198", { turnSeq: 198 })],
            turnIds: Array.from({ length: 200 }, (_, i) => `t-${i}`),
            nextCursor: "198",
          };
        }
        return {};
      },
      readTurnsAroundImpl: async () => ({
        ok: true,
        threadId: "claude:thread-win",
        anchorTurnSeq: 50,
        turns: Array.from({ length: 11 }, (_, i) => {
          const seq = 45 + i;
          return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
        }),
        hasOlder: true,
        hasNewer: true,
        totalTurns: 200,
      }),
    },
    async h => {
      h.pane.setTurns(new Map([["t-199", makeSimpleTurn("t-199", { turnSeq: 199 })]]));
      h.pane.renderMessages(true);
      const jumpRes = await h.pane.jumpToTurn({ turnId: "t-50" });
      assert.equal(jumpRes.ok, true);
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);
      assert.equal(h.pane.state.turns.size, 11);

      // 1. 服务端拉取失败 -> 返回 { ok: false, reason: "read_failed" } 且完整保留原分离窗口与 DOM
      const failRes = await h.pane.returnToLiveTail();
      assert.equal(failRes.ok, false);
      assert.equal(failRes.reason, "read_failed");
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED, "拉取失败不得退出 DETACHED");
      assert.equal(h.pane.state.turns.size, 11, "拉取失败不得清空 state.turns");
      assert.equal(h.pane.state.turns.has("t-50"), true);
      assert.ok(h.pane.getRenderedTurnNode("t-50"), "拉取失败后原分离窗口 DOM 必须保留不白屏");

      // 2. 面板隐藏（不可读） -> 直接返回 { ok: false, reason: "unavailable" } 且不发 /api/read/history
      const apiCountBeforeHidden = h.apiCalls.length;
      h.pane.setVisible(false);
      const hiddenPaneRes = await h.pane.returnToLiveTail();
      assert.equal(hiddenPaneRes.ok, false);
      assert.equal(hiddenPaneRes.reason, "unavailable");
      assert.equal(h.apiCalls.length, apiCountBeforeHidden, "面板不可见时不应发起历史读取");
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);
      assert.equal(h.pane.state.turns.has("t-50"), true);
      h.pane.setVisible(true);

      // 3. 页面切后台（document.hidden = true） -> 返回 { ok: false, reason: "unavailable" } 且保留原窗口
      const apiCountBeforeDocHidden = h.apiCalls.length;
      h.ownerDocument.hidden = true;
      const docHiddenRes = await h.pane.returnToLiveTail();
      assert.equal(docHiddenRes.ok, false);
      assert.equal(docHiddenRes.reason, "unavailable");
      assert.equal(h.apiCalls.length, apiCountBeforeDocHidden);
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);
      assert.equal(h.pane.state.turns.has("t-50"), true);
      h.ownerDocument.hidden = false;

      // 4. 网络恢复后重试 -> 原子切回 live-tail 并加载最新尾页
      failHistory = false;
      const okRes = await h.pane.returnToLiveTail();
      assert.equal(okRes.ok, true);
      assert.equal(okRes.mode, WINDOW_MODES.LIVE_TAIL);
      assert.equal(okRes.wasDetached, true);
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.LIVE_TAIL);
      assert.equal(h.pane.state.turns.has("t-199"), true);
      assert.equal(h.pane.state.turns.has("t-50"), false);
    },
  );
});

test("回归 [P2-1]：短轮次首帧高度显著收缩受控 rAF 补帧填满视口（含 2 次熔断）+ 非贴底 keepScroll=true/false 均 Pin anchorTid", async () => {
  // 1. 短轮次（48px vs 默认预估 240px，视口 400px）：首帧欠填后经受控 rAF 补帧填满视口
  await withWindowedPipelineHarness({ turnOffsetHeight: 48, clientHeight: 400 }, async h => {
    const turns36 = new Map(Array.from({ length: 36 }, (_, i) => [`t-${i}`, makeSimpleTurn(`t-${i}`, { turnSeq: i })]));
    h.pane.setFollowMessages(false);
    h.pane.setTurns(turns36);
    h.messagesEl.scrollTop = 0;

    let renderCount = 0;
    h.pane.onTranscriptRender(() => {
      renderCount++;
    });
    h.pane.renderMessages(true);
    const firstMountedCount = h.messagesEl.querySelectorAll(".turn").length;
    assert.ok(firstMountedCount * 48 < 400, `首帧按 240px 估算应欠填 400px 视口（实挂 ${firstMountedCount} 轮）`);

    // 触发补帧 rAF -> 实测 48px 写回后窗口自动扩容至填满 400px 视口
    h.flushRaf();
    const afterBackfillCount = h.messagesEl.querySelectorAll(".turn").length;
    assert.ok(afterBackfillCount > firstMountedCount, "高度显著收缩后 rAF 补帧须扩充挂载轮次");
    assert.ok(afterBackfillCount * 48 >= 400, `补帧后挂载总高须填满视口（实得 ${afterBackfillCount * 48}px）`);

    // 收敛后不再触发多余补帧
    const countAfterConverge = renderCount;
    h.flushRaf();
    assert.equal(renderCount, countAfterConverge, "填满视口后不得继续重复补帧");
  });

  // 2. 极端超矮轮次（16px，视口 400px）：修正未实测估算高度后 1 次补帧即一步填满视口并立即收敛，绝不死循环
  await withWindowedPipelineHarness({ turnOffsetHeight: 16, clientHeight: 400 }, async h => {
    const turns40 = new Map(Array.from({ length: 40 }, (_, i) => [`t-${i}`, makeSimpleTurn(`t-${i}`, { turnSeq: i })]));
    h.pane.setFollowMessages(false);
    h.pane.setTurns(turns40);
    h.messagesEl.scrollTop = 0;

    let renderCount = 0;
    h.pane.onTranscriptRender(() => {
      renderCount++;
    });
    h.pane.renderMessages(true);
    assert.equal(renderCount, 1);
    assert.equal(h.pane.windowController.estimatedTurnHeight, 16, "首帧显著收缩后须同步按实测均高修正未实测估算高度");
    for (let step = 0; step < 5; step++) h.flushRaf();
    const mountedCount = h.messagesEl.querySelectorAll(".turn").length;
    assert.ok(mountedCount * 16 >= 400, `修正估算高度后补帧须一步填满 400px 视口（实挂 ${mountedCount} 轮 = ${mountedCount * 16}px）`);
    assert.equal(renderCount, 2, "修正估算高度后仅需 1 次补帧即收敛填满视口，零多余补帧与死循环");
  });

  // 3. !bottom && anchor 无论 keepScroll 真假均 Pin anchorTid 防重绘误卸载并校正 scrollTop
  for (const keepScrollFlag of [true, false]) {
    await withWindowedPipelineHarness({ turnOffsetHeight: 240, clientHeight: 400 }, async h => {
      const turns36 = new Map(Array.from({ length: 36 }, (_, i) => [`t-${i}`, makeSimpleTurn(`t-${i}`, { turnSeq: i })]));
      h.pane.setFollowMessages(false);
      h.pane.setTurns(turns36);
      h.messagesEl.scrollTop = 12 * 240; // 2880 -> 当前视口锚点为 t-12
      h.pane.renderMessages(true);
      assert.ok(h.pane.getRenderedTurnNode("t-12"));

      // 人为制造前置轮次高度估算漂移（t-0..t-11 估算被压成 60px -> 偏移仅 720px，viewportTop=2880 对应切片将落在 t-18+）
      for (let i = 0; i < 12; i++) h.pane.windowController.recordTurnHeight(`t-${i}`, 60);
      h.pane.renderMessages(keepScrollFlag);
      assert.ok(h.pane.getRenderedTurnNode("t-12"), `非贴底 keepScroll=${keepScrollFlag} 时必须 Pin 住阅读锚点 t-12 防止卸载跳屏`);
      assert.equal(h.messagesEl.scrollTop, 12 * 60, `非贴底 keepScroll=${keepScrollFlag} 时须基于被 Pin 锚点校正 scrollTop 锁住原视口位置`);
    });
  }
});

test("回归 [P2-2]：含冒号 turnId 完整透传 + .tool-hydrate-loading 类切换与 settled 互斥 + live-tail anchor Pin 自动释放", async () => {
  // 1. 含多冒号 turnId + item.id 含冒号 + .tool-hydrate-loading 类生命周期与 .is-settled-turn 互斥
  {
    let mode = "fail";
    let resolvePending = null;
    const receivedPayloads = [];
    await withHydratePipelineHarness(
      async (_threadId, blobId) =>
        new Promise((resolve, reject) => {
          resolvePending = () => {
            if (mode === "fail") reject(new Error("临时补水失败"));
            else resolve({ ok: true, blobId, content: "COLON_TURN_FULL_OUTPUT" });
          };
        }),
      async h => {
        const origOnHydrate = h.pane.onHydrate;
        // 仅观察透传参数，保留真实 handleHydrateToolOutput 执行
        const turnId = "codex:2026:turn:42";
        const itemId = "cmd:sub:1";
        const deferredItem = {
          id: itemId,
          type: "commandExecution",
          status: "completed",
          command: "git status",
          aggregatedOutput: {
            deferred: true,
            blobId: "blob-colon-42",
            byteLen: 96_000,
            preview: "preview...",
          },
        };
        // 直接验证 items.js 脱离 history-view 仅靠 itemKey 时的 lastIndexOf(":") 兜底
        const directEl = h.pane.refs.messages.ownerDocument.createElement("div");
        assert.ok(directEl);
        h.pane.setTurns(new Map([[turnId, { id: turnId, status: "completed", items: [deferredItem] }]]));
        h.pane.renderMessages(true);

        const turnSection = h.pane.getRenderedTurnNode(turnId);
        assert.ok(turnSection?.classList.contains("is-settled-turn"), "空闲终态轮次初始应具 .is-settled-turn");

        const details = h.messagesEl.querySelector("details");
        assert.ok(details);
        // 包装一次 _toolOutputOptions.onHydrate 以采集真实解析出的 turnId（仍透传真实链路）
        const realHandler = details._toolOutputOptions.onHydrate;
        details._toolOutputOptions = {
          ...details._toolOutputOptions,
          onHydrate: payload => {
            receivedPayloads.push(payload);
            return realHandler(payload);
          },
        };
        details.open = true;
        details.ontoggle();

        const body = details.querySelector(":scope > .tool-body");
        const btn = body.querySelectorAll("button").find(b => b.textContent.includes("加载完整输出"));
        assert.ok(btn);
        assert.equal(body.classList.contains("tool-hydrate-loading"), false);

        // 点击补水 -> 在途期间挂 .tool-hydrate-loading，重绘时该轮次不得获 .is-settled-turn
        btn.click();
        assert.equal(body.classList.contains("tool-hydrate-loading"), true, "补水请求在途必须挂载 .tool-hydrate-loading");
        assert.equal(h.hydrateCalls.length, 1);
        h.pane.renderMessages(true);
        assert.equal(
          h.pane.getRenderedTurnNode(turnId)?.classList.contains("is-settled-turn"),
          false,
          "补水加载中（.tool-hydrate-loading）轮次绝不得标记 .is-settled-turn",
        );

        // 首次失败 -> 移除 .tool-hydrate-loading
        resolvePending();
        await new Promise(r => setTimeout(r, 0));
        assert.equal(body.classList.contains("tool-hydrate-loading"), false, "补水失败后必须移除 .tool-hydrate-loading");
        assert.ok(details.querySelector(".tool-hydrate-error"));

        // 二次重试成功 -> 移除 .tool-hydrate-loading、写回含冒号 turnId 轮次并恢复 .is-settled-turn
        mode = "ok";
        btn.click();
        assert.equal(body.classList.contains("tool-hydrate-loading"), true);
        resolvePending();
        await new Promise(r => setTimeout(r, 0));
        h.flushRaf();

        assert.equal(body.classList.contains("tool-hydrate-loading"), false, "补水完成后必须移除 .tool-hydrate-loading");
        assert.equal(h.pane.state.turns.get(turnId)?.items?.[0]?.aggregatedOutput, "COLON_TURN_FULL_OUTPUT");
        assert.equal(
          h.pane.getRenderedTurnNode(turnId)?.classList.contains("is-settled-turn"),
          true,
          "补水落盘后终态轮次应恢复 .is-settled-turn",
        );
        assert.ok(receivedPayloads.length >= 2);
        void origOnHydrate;
      },
    );
  }

  // 2. items.js 无 ctx.turnId 时使用 lastIndexOf(":") 精确解析含冒号 turnId
  await withHydratePipelineHarness(
    async () => ({ ok: true, content: "" }),
    async h => {
      const seenHydratePayloads = [];
      const item = {
        id: "item-plain-1",
        type: "commandExecution",
        status: "completed",
        command: "echo hi",
        aggregatedOutput: { deferred: true, blobId: "blob-colon-fallback", byteLen: 12_000, preview: "p" },
      };
      const details = h.itemsMod.renderItem(item, null, false, false, "provider:ns:turn:99:unknown-suffix", {
        onHydrate: async payload => {
          seenHydratePayloads.push(payload);
        },
      });
      details._syncConnected(true);
      details.open = true;
      details.ontoggle();
      const btn = details.querySelectorAll("button").find(b => b.textContent.includes("加载完整输出"));
      assert.ok(btn);
      btn.click();
      await new Promise(r => setTimeout(r, 0));
      assert.equal(seenHydratePayloads.length, 1);
      assert.equal(
        seenHydratePayloads[0].turnId,
        "provider:ns:turn:99",
        "items.js 在未传 ctx.turnId 时须按 lastIndexOf(':') 保留含冒号 turnId 完整前缀",
      );
    },
  );

  // 3. live-tail 本地命中 jumpToTurn 的 "anchor" Pin 在主动滚动离开与滚回贴底后自动释放
  await withWindowedPipelineHarness({ turnOffsetHeight: 240, clientHeight: 400 }, async h => {
    const turns30 = new Map(Array.from({ length: 30 }, (_, i) => [`t-${i}`, makeSimpleTurn(`t-${i}`, { turnSeq: i })]));
    h.pane.setTurns(turns30);
    h.pane.setFollowMessages(true);
    h.pane.renderMessages(true);

    // 本地 jumpToTurn 命中 t-2 -> 写入 "anchor" Pin
    const localRes = await h.pane.jumpToTurn({ turnId: "t-2" });
    assert.equal(localRes.ok, true);
    assert.equal(localRes.mode, "local");
    assert.equal(h.pane.windowController.mode, WINDOW_MODES.LIVE_TAIL);
    assert.equal(h.pane.windowController.getPinnedTurnIds().has("t-2"), true, "本地 jumpToTurn 须瞬时 Pin t-2");

    // 主动滚动离开至底部附近（scrollTop 远超 1.5px 阈值）并触发 scroll + flushRaf -> "anchor" Pin 自动释放且 t-2 卸载
    h.messagesEl.scrollTop = 5800;
    h.messagesEl.dispatchEvent({ type: "scroll" });
    h.flushRaf();
    assert.equal(h.pane.windowController.getPinnedTurnIds().has("t-2"), false, "主动滚动离开后 live-tail anchor Pin 须自动释放");
    assert.equal(h.pane.getRenderedTurnNode("t-2"), null, "释放 anchor Pin 后离屏 t-2 应被虚拟卸载");

    // 再次本地 jumpToTurn 写入 "anchor" Pin，随后点击回到底部按钮滚回贴底 -> "anchor" Pin 立即释放
    await h.pane.jumpToTurn({ turnId: "t-2" });
    assert.equal(h.pane.windowController.getPinnedTurnIds().has("t-2"), true);
    h.scrollToBottomBtn.click();
    h.flushRaf();
    assert.equal(h.pane.windowController.getPinnedTurnIds().has("t-2"), false, "滚回贴底后 live-tail anchor Pin 须自动释放");
    assert.equal(h.pane.state.followMessages, true);
  });
});

test("回归 [Round 2 P1-1]：returnToLiveTail 在 syncLiveStore/rememberTranscript 之前合并 stale/live 共享 liveStore 在途轮次且后续 delta 连续拼接", async () => {
  const afterHistorySnapshots = [];
  const threadId = "claude:thread-win";
  const scope = "scope:dev-window";
  let livePaneRef = null;

  await withWindowedPipelineHarness(
    {
      turnOffsetHeight: 240,
      clientHeight: 400,
      apiImpl: async path => {
        if (path === "/api/read/history") {
          // 服务端已落盘尾页仅包含 t-198、t-199，尚不含未落盘的在途轮次 t-200
          return {
            data: [makeSimpleTurn("t-199", { turnSeq: 199 }), makeSimpleTurn("t-198", { turnSeq: 198 })],
            turnIds: Array.from({ length: 200 }, (_, i) => `t-${i}`),
            nextCursor: "198",
          };
        }
        return {};
      },
      readTurnsAroundImpl: async () => ({
        ok: true,
        threadId,
        anchorTurnSeq: 50,
        turns: Array.from({ length: 7 }, (_, i) => {
          const seq = 47 + i;
          return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
        }),
        hasOlder: true,
        hasNewer: true,
        totalTurns: 200,
      }),
      paneCallbacks: {
        onAfterHistoryPage: info => {
          afterHistorySnapshots.push({
            ...info,
            turnIds: [...(livePaneRef?.state?.turns?.keys?.() || [])],
            inProgressText: livePaneRef?.state?.turns?.get?.("t-200")?.items?.find(it => it.id === "a-200")?.text || "",
          });
        },
      },
    },
    async h => {
      livePaneRef = h.pane;
      const [liveStoreMod, liveIngestMod, sessionModelMod] = await Promise.all([
        h.loader.importModule("features/conversation/live-store.js"),
        h.loader.importModule("features/conversation/live-ingest.js"),
        h.loader.importModule("features/conversation/session-model.js"),
      ]);
      const siblingBroadcastSnapshots = [];
      const unsubSibling = sessionModelMod.subscribeSessionStore(scope, threadId, "sibling-pane", () => {
        const store = liveStoreMod.getLiveThreadStore(scope, threadId);
        siblingBroadcastSnapshots.push({
          hasT200: Boolean(store?.turns?.has("t-200")),
          text: store?.turns?.get("t-200")?.items?.find(it => it.id === "a-200")?.text || "",
        });
      });

      // 1. 先以 live-tail 初始化并进入 DETACHED 分离窗口
      h.pane.setTurns(
        new Map([
          ["t-198", makeSimpleTurn("t-198", { turnSeq: 198 })],
          ["t-199", makeSimpleTurn("t-199", { turnSeq: 199 })],
        ]),
      );
      h.pane.renderMessages(true);
      const jumpRes = await h.pane.jumpToTurn({ turnId: "t-50" });
      assert.equal(jumpRes.ok, true);
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);

      // 2. DETACHED 期间后台在途轮次 t-200 写入共享 liveStore，且刻意标记 syncState = "stale" 验证不限 "live"
      const inProgressTurn = {
        id: "t-200",
        turnSeq: 200,
        status: "inProgress",
        items: [
          { id: "u-200", type: "userMessage", status: "completed", text: "请继续分析" },
          { id: "a-200", type: "agentMessage", status: "inProgress", text: "前半段流式输出" },
        ],
      };
      liveStoreMod.putLiveThreadStore(scope, threadId, {
        thread: { id: threadId, status: { type: "active" }, activeTurnId: "t-200" },
        turns: new Map([
          ["t-198", makeSimpleTurn("t-198", { turnSeq: 198 })],
          ["t-199", makeSimpleTurn("t-199", { turnSeq: 199 })],
          ["t-200", inProgressTurn],
        ]),
        syncState: "stale",
        markFresh: false,
      });
      assert.equal(liveStoreMod.getLiveThreadStore(scope, threadId)?.syncState, "stale");

      // 3. 调用 returnToLiveTail()：在途轮次 t-200 须在渲染、syncLiveStore 与 onAfterHistoryPage 之前合并进 state.turns
      const prevMsgVer = h.pane.state.messageVersion;
      const ret = await h.pane.returnToLiveTail();
      assert.equal(ret.ok, true);
      assert.equal(ret.mode, WINDOW_MODES.LIVE_TAIL);
      assert.equal(ret.wasDetached, true);
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.LIVE_TAIL);

      // 3a. 面板状态与版本/节拍器种子均包含 t-200
      assert.equal(h.pane.state.turns.has("t-200"), true, "面板切回实时尾后必须保留未落盘在途轮次 t-200");
      assert.equal(h.pane.state.turns.get("t-200").items.find(it => it.id === "a-200")?.text, "前半段流式输出");
      assert.ok(h.pane.state.messageVersion > prevMsgVer, "合并在途轮次后须推进 messageVersion");
      assert.ok((h.pane.state.turnVersions.get("t-200") || 0) > prevMsgVer, "合并在途轮次后须推进 turnVersions");
      assert.ok(
        h.seedStreamPacerCalls.some(ids => ids.includes("t-200")),
        "合并在途轮次后须刷新流式节拍器种子",
      );

      // 3b. onAfterHistoryPage（rememberTranscript）触发时已包含 t-200
      assert.equal(afterHistorySnapshots.length, 1);
      assert.equal(afterHistorySnapshots[0].turnIds.includes("t-200"), true, "rememberTranscript 触发时必须已合并在途轮次 t-200");
      assert.equal(afterHistorySnapshots[0].inProgressText, "前半段流式输出");

      // 3c. 共享 liveStore 与兄弟面板广播快照均绝不被不含在途轮次的已落盘历史页抹除
      const liveAfterReturn = liveStoreMod.getLiveThreadStore(scope, threadId);
      assert.equal(liveAfterReturn?.turns?.has("t-200"), true, "共享 liveStore 必须保留完整在途轮次 t-200");
      assert.equal(liveAfterReturn.turns.get("t-200").items.find(it => it.id === "a-200")?.text, "前半段流式输出");
      assert.ok(siblingBroadcastSnapshots.length >= 1, "returnToLiveTail 须向兄弟面板广播更新");
      assert.equal(siblingBroadcastSnapshots.at(-1).hasT200, true, "兄弟面板收到的广播 liveStore 必须已包含在途轮次 t-200");
      assert.equal(siblingBroadcastSnapshots.at(-1).text, "前半段流式输出");
      unsubSibling();

      // 4. 下一帧流式 delta 经真实 live-ingest 写入共享 liveStore 并派发给面板 -> 完整增量拼接，零截断蒸发
      const deltaEvt = {
        method: "item/agentMessage/delta",
        params: { threadId, turnId: "t-200", itemId: "a-200", delta: " + 后半段增量" },
      };
      const ingestResult = liveIngestMod.ingestBackgroundThreadEvent(scope, deltaEvt, deltaEvt.params, { allowSelected: true });
      assert.ok(ingestResult?.ingested, "真实 live-ingest 须成功增量吸收后续 delta");
      h.pane.handleEvent(deltaEvt, deltaEvt.params, { ingestResult });
      h.flushRaf();
      assert.equal(
        liveStoreMod
          .getLiveThreadStore(scope, threadId)
          ?.turns?.get("t-200")
          ?.items?.find(it => it.id === "a-200")?.text,
        "前半段流式输出 + 后半段增量",
        "共享 liveStore 后续 delta 须紧接前半段完整拼接",
      );
      assert.equal(
        h.pane.state.turns.get("t-200")?.items?.find(it => it.id === "a-200")?.text,
        "前半段流式输出 + 后半段增量",
        "面板状态后续 delta 须紧接前半段完整拼接，绝不截断蒸发前文",
      );
    },
  );
});

test("回归 [Round 2 P1-2]：jumpToTurn hasNewer=false 自动回归 LIVE_TAIL 不死锁 + 双重回底兜底 + DETACHED 冻结轮次流式穿透阻断", async () => {
  const threadId = "claude:thread-win";
  const scope = "scope:dev-window";
  let aroundReply = null;

  await withWindowedPipelineHarness(
    {
      turnOffsetHeight: 240,
      clientHeight: 400,
      apiImpl: async path => {
        if (path === "/api/read/history") {
          return {
            data: [makeSimpleTurn("t-199", { turnSeq: 199 }), makeSimpleTurn("t-198", { turnSeq: 198 })],
            turnIds: Array.from({ length: 200 }, (_, i) => `t-${i}`),
            nextCursor: "198",
          };
        }
        return {};
      },
      readTurnsAroundImpl: async () => aroundReply,
    },
    async h => {
      const liveStoreMod = await h.loader.importModule("features/conversation/live-store.js");

      // 1. 从 LIVE_TAIL 经 turnsAround 跳入触达尾轮的区间（hasNewer: false）-> 保持 LIVE_TAIL 且 followMessages = false
      h.pane.setTurns(new Map([["t-199", makeSimpleTurn("t-199", { turnSeq: 199 })]]));
      h.pane.setFollowMessages(true);
      h.pane.renderMessages(true);

      aroundReply = {
        ok: true,
        threadId,
        anchorTurnSeq: 190,
        turns: Array.from({ length: 15 }, (_, i) => {
          const seq = 185 + i;
          return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
        }),
        hasOlder: true,
        hasNewer: false,
        totalTurns: 200,
      };
      const tailJumpFromLive = await h.pane.jumpToTurn({ turnId: "t-190" });
      assert.equal(tailJumpFromLive.ok, true);
      assert.equal(tailJumpFromLive.mode, WINDOW_MODES.LIVE_TAIL, "hasNewer: false 时 jumpToTurn 必须返回 live-tail 模式");
      assert.equal(tailJumpFromLive.turnId, "t-190");
      assert.equal(tailJumpFromLive.turnSeq, 190);
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.LIVE_TAIL, "hasNewer: false 时绝不得锁入 DETACHED");
      assert.equal(h.pane.state.followMessages, false, "跳定位到历史尾段时必须保持 followMessages = false，绝不拉离目标轮次");
      assert.equal(h.pane.windowController.olderCursor, "185", "hasOlder: true 时须保留向上加载更早历史的游标衔接");
      assert.ok(h.pane.getRenderedTurnNode("t-190"), "目标轮次 t-190 须正确挂载");

      // 2. 先进入真正的中间段 DETACHED（hasNewer: true）
      aroundReply = {
        ok: true,
        threadId,
        anchorTurnSeq: 50,
        turns: Array.from({ length: 7 }, (_, i) => {
          const seq = 47 + i;
          return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
        }),
        hasOlder: true,
        hasNewer: true,
        totalTurns: 200,
      };
      const midJump = await h.pane.jumpToTurn({ turnId: "t-50" });
      assert.equal(midJump.ok, true);
      assert.equal(midJump.mode, "detached");
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);

      // 3. 双重兜底保险：即使强制把 DETACHED 下的 hasNewer 设为 false，底部按钮与悬浮回底按钮也必须始终可达
      h.pane.windowController.updateWindowMeta({ hasNewer: false });
      h.messagesEl.scrollTop = 0;
      h.messagesEl.scrollHeight = 400; // 刻意构造不足 100px 滚动距底的场景
      h.pane.renderMessages(true);
      assert.equal(h.scrollToBottomBtn.hidden, false, "DETACHED 模式下无论 hasNewer 布尔值如何，悬浮回底按钮必须始终可见");
      assert.ok(
        h.messagesEl.querySelector(".history-load-newer"),
        "DETACHED 模式下无论 hasNewer 布尔值如何，底部回到最新消息按钮必须始终渲染",
      );

      // 4. DETACHED 冻结轮次流式穿透阻断：事件 turnId 故意命中冻结窗内已有轮次 t-50，一律短路跳过重绘与流式节拍器
      let renderCount = 0;
      const unsub = h.pane.onTranscriptRender(() => {
        renderCount++;
      });
      h.feedStreamTextCalls.length = 0;
      const frozenTurnEvents = [
        {
          method: "item/agentMessage/delta",
          params: { threadId, turnId: "t-50", itemId: "a-50", delta: "穿透片段" },
          ingest: { pureStreamDelta: { turnId: "t-50", item: { id: "a-50", type: "agentMessage", text: "穿透片段" } } },
        },
        { method: "item/completed", params: { threadId, turnId: "t-50", item: { id: "a-50", type: "agentMessage" } }, ingest: {} },
        { method: "turn/started", params: { threadId, turnId: "t-50" }, ingest: {} },
        { method: "turn/completed", params: { threadId, turnId: "t-50" }, ingest: {} },
        { method: "turn/plan/updated", params: { threadId, turnId: "t-50", plan: [] }, ingest: {} },
        { method: "turn/diff/updated", params: { threadId, turnId: "t-50", diff: "" }, ingest: {} },
      ];
      for (const entry of frozenTurnEvents) {
        h.pane.windowController.updateWindowMeta({ hasNewer: false });
        h.pane.handleEvent({ method: entry.method, params: entry.params }, entry.params, { ingestResult: entry.ingest });
        h.flushRaf();
        assert.equal(h.pane.windowController.hasNewer, true, `DETACHED 命中冻结窗内轮次 ${entry.method} 必须置位 hasNewer = true`);
      }
      unsub();
      assert.equal(renderCount, 0, "DETACHED 下命中冻结窗内 turnId 的任何流式/轮次事件绝不得触发整页重绘");
      assert.equal(h.feedStreamTextCalls.length, 0, "DETACHED 下命中冻结窗内 turnId 的流式 delta 绝不得穿透触发 onStreamItemUpdate");

      // 5. 从 DETACHED 经 turnsAround 跳回触达最新尾（hasNewer: false）-> 合并共享 liveStore 在途轮次并恢复 LIVE_TAIL
      liveStoreMod.putLiveThreadStore(scope, threadId, {
        thread: { id: threadId, status: { type: "active" }, activeTurnId: "t-200" },
        turns: new Map([
          ["t-199", makeSimpleTurn("t-199", { turnSeq: 199 })],
          [
            "t-200",
            {
              id: "t-200",
              turnSeq: 200,
              status: "inProgress",
              items: [
                { id: "u-200", type: "userMessage", status: "completed", text: "最新在途问题" },
                { id: "a-200", type: "agentMessage", status: "inProgress", text: "正在输出中的最新回答" },
              ],
            },
          ],
        ]),
        syncState: "stale",
        markFresh: false,
      });
      aroundReply = {
        ok: true,
        threadId,
        anchorTurnSeq: 195,
        turns: Array.from({ length: 10 }, (_, i) => {
          const seq = 190 + i;
          return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
        }),
        hasOlder: true,
        hasNewer: false,
        totalTurns: 200,
      };
      const tailJumpFromDetached = await h.pane.jumpToTurn({ turnId: "t-195" });
      assert.equal(tailJumpFromDetached.ok, true);
      assert.equal(tailJumpFromDetached.mode, WINDOW_MODES.LIVE_TAIL);
      assert.equal(tailJumpFromDetached.turnId, "t-195");
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.LIVE_TAIL, "从 DETACHED 跳至 hasNewer=false 尾段须恢复 LIVE_TAIL");
      assert.equal(h.pane.state.followMessages, false, "跳至尾段指定轮次须保持 followMessages = false");
      assert.equal(h.pane.state.turns.has("t-200"), true, "从 DETACHED 跳回最新尾段须合并保留共享 liveStore 中的在途轮次 t-200");
      assert.equal(h.pane.state.turns.get("t-200").items.find(it => it.id === "a-200")?.text, "正在输出中的最新回答");
      assert.equal(h.messagesEl.querySelector(".history-load-newer"), null, "回归 LIVE_TAIL 后 .history-load-newer 按钮须移除");
    },
  );
});

test("回归 [Wave 3 结构根治 1a]：同 ID 在途轮次部分落盘不截断（returnToLiveTail + jumpToTurn hasNewer=false + AGY passiveActiveTurnId）", async () => {
  const scope = "scope:dev-window";

  // 1. 常规 inProgress 同 ID 部分落盘：returnToLiveTail 与 jumpToTurn(hasNewer=false) 均单调合并，零截断且保留未落盘工具条目
  {
    const threadId = "claude:thread-win";
    let aroundReply = null;
    await withWindowedPipelineHarness(
      {
        threadId,
        turnOffsetHeight: 240,
        clientHeight: 400,
        apiImpl: async path => {
          if (path === "/api/read/history") {
            return {
              data: [
                {
                  id: "t-200",
                  turnSeq: 200,
                  status: "inProgress",
                  items: [
                    { id: "u-200", type: "userMessage", status: "completed", text: "请执行完整分析" },
                    { id: "a-200", type: "agentMessage", status: "inProgress", text: "完整在途" },
                  ],
                },
                makeSimpleTurn("t-199", { turnSeq: 199 }),
              ],
              turnIds: Array.from({ length: 201 }, (_, i) => `t-${i}`),
              nextCursor: "199",
            };
          }
          return {};
        },
        readTurnsAroundImpl: async () => aroundReply,
      },
      async h => {
        const [liveStoreMod, liveIngestMod] = await Promise.all([
          h.loader.importModule("features/conversation/live-store.js"),
          h.loader.importModule("features/conversation/live-ingest.js"),
        ]);

        h.pane.setTurns(new Map([["t-199", makeSimpleTurn("t-199", { turnSeq: 199 })]]));
        h.pane.renderMessages(true);

        // 1a. 先进入 DETACHED（t-50）
        aroundReply = {
          ok: true,
          threadId,
          anchorTurnSeq: 50,
          turns: Array.from({ length: 7 }, (_, i) => {
            const seq = 47 + i;
            return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
          }),
          hasOlder: true,
          hasNewer: true,
          totalTurns: 201,
        };
        const midJump = await h.pane.jumpToTurn({ turnId: "t-50" });
        assert.equal(midJump.ok, true);
        assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);

        // 1b. 共享 liveStore 中同 ID t-200 领先于服务端快照：包含完整两段文本 + 未落盘工具条目 tool-live-1
        const seedRichInProgressLiveStore = () => {
          liveStoreMod.putLiveThreadStore(scope, threadId, {
            thread: { id: threadId, status: { type: "active" }, activeTurnId: "t-200" },
            turns: new Map([
              ["t-199", makeSimpleTurn("t-199", { turnSeq: 199 })],
              [
                "t-200",
                {
                  id: "t-200",
                  turnSeq: 200,
                  status: "inProgress",
                  items: [
                    { id: "u-200", type: "userMessage", status: "completed", text: "请执行完整分析" },
                    { id: "a-200", type: "agentMessage", status: "inProgress", text: "完整在途流式回复第一段+第二段" },
                    { id: "tool-live-1", type: "commandExecution", status: "inProgress", command: "npm test", aggregatedOutput: "running" },
                  ],
                },
              ],
            ]),
            syncState: "stale",
            markFresh: false,
          });
        };
        seedRichInProgressLiveStore();

        // 1c. returnToLiveTail 收到同 ID 部分落盘快照（仅含"完整在途"且无 tool-live-1）-> 零截断且保留未落盘条目
        const ret = await h.pane.returnToLiveTail();
        assert.equal(ret.ok, true);
        assert.equal(ret.mode, WINDOW_MODES.LIVE_TAIL);
        const stateT200AfterReturn = h.pane.state.turns.get("t-200");
        const liveT200AfterReturn = liveStoreMod.getLiveThreadStore(scope, threadId)?.turns?.get("t-200");
        assert.equal(
          stateT200AfterReturn?.items?.find(it => it.id === "a-200")?.text,
          "完整在途流式回复第一段+第二段",
          "returnToLiveTail 同 ID 部分落盘绝不得截断面板领先流式正文",
        );
        assert.ok(
          stateT200AfterReturn?.items?.some(it => it.id === "tool-live-1"),
          "returnToLiveTail 同 ID 部分落盘绝不得抹掉面板未落盘工具条目 tool-live-1",
        );
        assert.equal(
          liveT200AfterReturn?.items?.find(it => it.id === "a-200")?.text,
          "完整在途流式回复第一段+第二段",
          "returnToLiveTail 回写共享 liveStore 时绝不得截断领先流式正文",
        );
        assert.ok(
          liveT200AfterReturn?.items?.some(it => it.id === "tool-live-1"),
          "returnToLiveTail 回写共享 liveStore 时绝不得抹掉未落盘工具条目 tool-live-1",
        );

        // 1d. 后续 item/agentMessage/delta 经真实 live-ingest + pane.handleEvent 紧接完整正文之后
        const deltaAfterReturn = {
          method: "item/agentMessage/delta",
          params: { threadId, turnId: "t-200", itemId: "a-200", delta: "+第三段续写" },
        };
        const ingest1 = liveIngestMod.ingestBackgroundThreadEvent(scope, deltaAfterReturn, deltaAfterReturn.params, {
          allowSelected: true,
        });
        assert.ok(ingest1?.ingested);
        h.pane.handleEvent(deltaAfterReturn, deltaAfterReturn.params, { ingestResult: ingest1 });
        h.flushRaf();
        assert.equal(
          h.pane.state.turns.get("t-200")?.items?.find(it => it.id === "a-200")?.text,
          "完整在途流式回复第一段+第二段+第三段续写",
          "returnToLiveTail 后后续 delta 须紧接完整正文续写",
        );

        // 1e. 再次进入 DETACHED，经 jumpToTurn(hasNewer=false) 收到同 ID 部分落盘快照 -> 同样单调合并零截断
        const midJump2 = await h.pane.jumpToTurn({ turnId: "t-50" });
        assert.equal(midJump2.ok, true);
        assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);
        seedRichInProgressLiveStore();

        aroundReply = {
          ok: true,
          threadId,
          anchorTurnSeq: 195,
          turns: [
            ...Array.from({ length: 10 }, (_, i) => {
              const seq = 190 + i;
              return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
            }),
            {
              turnSeq: 200,
              turnId: "t-200",
              payload: {
                id: "t-200",
                status: "inProgress",
                items: [
                  { id: "u-200", type: "userMessage", status: "completed", text: "请执行完整分析" },
                  { id: "a-200", type: "agentMessage", status: "inProgress", text: "完整在途" },
                ],
              },
            },
          ],
          hasOlder: true,
          hasNewer: false,
          totalTurns: 201,
        };
        const tailJump = await h.pane.jumpToTurn({ turnId: "t-195" });
        assert.equal(tailJump.ok, true);
        assert.equal(tailJump.mode, WINDOW_MODES.LIVE_TAIL);
        const stateT200AfterJump = h.pane.state.turns.get("t-200");
        const liveT200AfterJump = liveStoreMod.getLiveThreadStore(scope, threadId)?.turns?.get("t-200");
        assert.equal(stateT200AfterJump?.turnSeq, 200, "jumpToTurn 同 ID 单调合并须保留 aroundSnapshot.turnSeq");
        assert.equal(
          stateT200AfterJump?.items?.find(it => it.id === "a-200")?.text,
          "完整在途流式回复第一段+第二段",
          "jumpToTurn(hasNewer=false) 同 ID 部分落盘绝不得截断面板领先流式正文",
        );
        assert.ok(
          stateT200AfterJump?.items?.some(it => it.id === "tool-live-1"),
          "jumpToTurn(hasNewer=false) 同 ID 部分落盘绝不得抹掉面板未落盘工具条目 tool-live-1",
        );
        assert.equal(
          liveT200AfterJump?.items?.find(it => it.id === "a-200")?.text,
          "完整在途流式回复第一段+第二段",
          "jumpToTurn(hasNewer=false) 回写共享 liveStore 时绝不得截断领先流式正文",
        );
        assert.ok(
          liveT200AfterJump?.items?.some(it => it.id === "tool-live-1"),
          "jumpToTurn(hasNewer=false) 回写共享 liveStore 时绝不得抹掉未落盘工具条目 tool-live-1",
        );

        const deltaAfterJump = {
          method: "item/agentMessage/delta",
          params: { threadId, turnId: "t-200", itemId: "a-200", delta: "+jump续写" },
        };
        const ingest2 = liveIngestMod.ingestBackgroundThreadEvent(scope, deltaAfterJump, deltaAfterJump.params, { allowSelected: true });
        assert.ok(ingest2?.ingested);
        h.pane.handleEvent(deltaAfterJump, deltaAfterJump.params, { ingestResult: ingest2 });
        h.flushRaf();
        assert.equal(
          h.pane.state.turns.get("t-200")?.items?.find(it => it.id === "a-200")?.text,
          "完整在途流式回复第一段+第二段+jump续写",
          "jumpToTurn 回归 LIVE_TAIL 后后续 delta 须紧接完整正文续写",
        );
      },
    );
  }

  // 2. AGY passiveActiveTurnId 终态壳体续跑同 ID 不截断（returnToLiveTail 与 jumpToTurn 双路径）
  {
    const agyThreadId = "antigravity:thread-agy-passive";
    let agyAroundReply = null;
    await withWindowedPipelineHarness(
      {
        threadId: agyThreadId,
        turnOffsetHeight: 240,
        clientHeight: 400,
        apiImpl: async path => {
          if (path === "/api/read/history") {
            return {
              backend: "antigravity",
              data: [
                {
                  id: "t-199",
                  turnSeq: 199,
                  status: "completed",
                  items: [
                    { id: "u-199", type: "userMessage", status: "completed", text: "后台任务完成后继续总结" },
                    { id: "a-199", type: "agentMessage", status: "inProgress", text: "AGY被动续跑前半" },
                  ],
                },
                makeSimpleTurn("t-198", { turnSeq: 198 }),
              ],
              turnIds: Array.from({ length: 200 }, (_, i) => `t-${i}`),
              nextCursor: "198",
            };
          }
          return {};
        },
        readTurnsAroundImpl: async () => agyAroundReply,
      },
      async h => {
        const liveStoreMod = await h.loader.importModule("features/conversation/live-store.js");
        h.pane.setTurns(
          new Map([
            ["t-198", makeSimpleTurn("t-198", { turnSeq: 198 })],
            ["t-199", makeSimpleTurn("t-199", { turnSeq: 199 })],
          ]),
        );
        h.pane.renderMessages(true);

        const enterDetachedMid = async () => {
          agyAroundReply = {
            ok: true,
            threadId: agyThreadId,
            anchorTurnSeq: 50,
            turns: Array.from({ length: 7 }, (_, i) => {
              const seq = 47 + i;
              return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
            }),
            hasOlder: true,
            hasNewer: true,
            totalTurns: 200,
          };
          const res = await h.pane.jumpToTurn({ turnId: "t-50" });
          assert.equal(res.ok, true);
          assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);
        };
        const seedPassiveLiveStore = () => {
          // 刻意保持 state.thread 不带 passiveActiveTurnId，验证 session-reader 自动从 liveStore 同步至 state.thread
          h.pane.setThread({ id: agyThreadId, title: "AGY 被动续跑测试" });
          liveStoreMod.putLiveThreadStore(scope, agyThreadId, {
            thread: { id: agyThreadId, status: { type: "idle" }, passiveActiveTurnId: "t-199" },
            turns: new Map([
              ["t-198", makeSimpleTurn("t-198", { turnSeq: 198 })],
              [
                "t-199",
                {
                  id: "t-199",
                  turnSeq: 199,
                  status: "completed",
                  items: [
                    { id: "u-199", type: "userMessage", status: "completed", text: "后台任务完成后继续总结" },
                    { id: "a-199", type: "agentMessage", status: "inProgress", text: "AGY被动续跑前半+后半完整正文" },
                    {
                      id: "tool-passive-1",
                      type: "commandExecution",
                      status: "inProgress",
                      command: "agy inspect",
                      aggregatedOutput: "ok",
                    },
                  ],
                },
              ],
            ]),
            syncState: "stale",
            markFresh: false,
          });
        };

        await enterDetachedMid();
        seedPassiveLiveStore();
        const retAgy = await h.pane.returnToLiveTail();
        assert.equal(retAgy.ok, true);
        assert.equal(
          h.pane.state.thread?.passiveActiveTurnId,
          "t-199",
          "切回实时尾须同步 liveStore.thread.passiveActiveTurnId 至 state.thread",
        );
        assert.equal(
          h.pane.state.turns.get("t-199")?.items?.find(it => it.id === "a-199")?.text,
          "AGY被动续跑前半+后半完整正文",
          "returnToLiveTail 下 AGY passiveActiveTurnId 同 ID 终态续跑绝不得截断",
        );
        assert.ok(
          h.pane.state.turns.get("t-199")?.items?.some(it => it.id === "tool-passive-1"),
          "returnToLiveTail 下 AGY passiveActiveTurnId 同 ID 终态续跑须保留未落盘工具条目",
        );

        await enterDetachedMid();
        seedPassiveLiveStore();
        agyAroundReply = {
          ok: true,
          threadId: agyThreadId,
          anchorTurnSeq: 195,
          turns: [
            ...Array.from({ length: 9 }, (_, i) => {
              const seq = 190 + i;
              return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
            }),
            {
              turnSeq: 199,
              turnId: "t-199",
              payload: {
                id: "t-199",
                status: "completed",
                items: [
                  { id: "u-199", type: "userMessage", status: "completed", text: "后台任务完成后继续总结" },
                  { id: "a-199", type: "agentMessage", status: "inProgress", text: "AGY被动续跑前半" },
                ],
              },
            },
          ],
          hasOlder: true,
          hasNewer: false,
          totalTurns: 200,
        };
        const jumpAgy = await h.pane.jumpToTurn({ turnId: "t-195" });
        assert.equal(jumpAgy.ok, true);
        assert.equal(jumpAgy.mode, WINDOW_MODES.LIVE_TAIL);
        assert.equal(
          h.pane.state.turns.get("t-199")?.items?.find(it => it.id === "a-199")?.text,
          "AGY被动续跑前半+后半完整正文",
          "jumpToTurn(hasNewer=false) 下 AGY passiveActiveTurnId 同 ID 终态续跑绝不得截断",
        );
        assert.ok(
          h.pane.state.turns.get("t-199")?.items?.some(it => it.id === "tool-passive-1"),
          "jumpToTurn(hasNewer=false) 下 AGY passiveActiveTurnId 同 ID 终态续跑须保留未落盘工具条目",
        );
      },
    );
  }
});

test("回归 [Wave 3 结构根治 1b]：DETACHED 期间挂起 returnToLiveTail 收到 turn/completed 绝不污染 turnVersions 且零蒸发（服务端含/不含刚完成轮双场景）", async () => {
  const threadId = "claude:thread-win";
  const scope = "scope:dev-window";

  for (const serverIncludesCompletedTurn of [true, false]) {
    let resolveHistoryRead = null;
    let historyReadStarted = null;
    const historyReadStartedPromise = new Promise(resolve => {
      historyReadStarted = resolve;
    });

    await withWindowedPipelineHarness(
      {
        threadId,
        turnOffsetHeight: 240,
        clientHeight: 400,
        apiImpl: async path => {
          if (path === "/api/read/history") {
            historyReadStarted?.();
            return await new Promise(resolve => {
              resolveHistoryRead = resolve;
            });
          }
          return {};
        },
        readTurnsAroundImpl: async () => ({
          ok: true,
          threadId,
          anchorTurnSeq: 50,
          turns: Array.from({ length: 7 }, (_, i) => {
            const seq = 47 + i;
            return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
          }),
          hasOlder: true,
          hasNewer: true,
          totalTurns: 200,
        }),
      },
      async h => {
        const [liveStoreMod, liveIngestMod] = await Promise.all([
          h.loader.importModule("features/conversation/live-store.js"),
          h.loader.importModule("features/conversation/live-ingest.js"),
        ]);

        // 1. 初始化并进入 DETACHED
        h.pane.setTurns(
          new Map([
            ["t-198", makeSimpleTurn("t-198", { turnSeq: 198 })],
            ["t-199", makeSimpleTurn("t-199", { turnSeq: 199 })],
          ]),
        );
        h.pane.renderMessages(true);
        const jumpRes = await h.pane.jumpToTurn({ turnId: "t-50" });
        assert.equal(jumpRes.ok, true);
        assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);

        // 2. 共享 liveStore 中存在在途轮次 t-200
        liveStoreMod.putLiveThreadStore(scope, threadId, {
          thread: { id: threadId, status: { type: "active" }, activeTurnId: "t-200" },
          turns: new Map([
            ["t-198", makeSimpleTurn("t-198", { turnSeq: 198 })],
            ["t-199", makeSimpleTurn("t-199", { turnSeq: 199 })],
            [
              "t-200",
              {
                id: "t-200",
                turnSeq: 200,
                status: "inProgress",
                items: [
                  { id: "u-200", type: "userMessage", status: "completed", text: "刚完成的提问" },
                  { id: "a-200", type: "agentMessage", status: "inProgress", text: "刚完成的完整回答" },
                ],
              },
            ],
          ]),
          syncState: "live",
          markFresh: false,
        });

        // 3. 发起 returnToLiveTail() 并挂起 /api/read/history
        const versionBeforeReturn = h.pane.state.messageVersion;
        const returnPromise = h.pane.returnToLiveTail();
        await historyReadStartedPromise;

        // 4. 在 DETACHED 等待 /api/read/history 期间，通过真实 live-ingest + pane.handleEvent 送入 turn/completed
        const completedEvt = {
          method: "turn/completed",
          params: {
            threadId,
            turnId: "t-200",
            turn: {
              id: "t-200",
              status: "completed",
              items: [
                { id: "u-200", type: "userMessage", status: "completed", text: "刚完成的提问" },
                { id: "a-200", type: "agentMessage", status: "completed", text: "刚完成的完整回答" },
              ],
            },
          },
        };
        const ingestResult = liveIngestMod.ingestBackgroundThreadEvent(scope, completedEvt, completedEvt.params, { allowSelected: true });
        assert.ok(ingestResult?.ingested, "真实 live-ingest 须成功吸收 DETACHED 期间的 turn/completed");
        h.pane.handleEvent(completedEvt, completedEvt.params, { ingestResult });
        h.flushRaf();

        // 5. 断言 DETACHED 期间数据面与版本面严格耦合冻结：state.turnVersions 绝不被污染
        assert.equal(
          h.pane.state.turnVersions.has("t-200"),
          false,
          `serverIncludes=${serverIncludesCompletedTurn}：DETACHED 期间收到 turn/completed 严禁写入 state.turnVersions`,
        );
        assert.equal(
          h.pane.state.messageVersion,
          versionBeforeReturn,
          `serverIncludes=${serverIncludesCompletedTurn}：DETACHED 期间收到 turn/completed 严禁推高 state.messageVersion`,
        );
        assert.equal(
          liveStoreMod.getLiveThreadStore(scope, threadId)?.turns?.get("t-200")?.status,
          "completed",
          "共享 liveStore 须如实记录 t-200 已完成",
        );

        // 6. 放行 /api/read/history（分别覆盖服务端含/不含 t-200 两种回包）
        if (serverIncludesCompletedTurn) {
          resolveHistoryRead({
            data: [
              {
                id: "t-200",
                turnSeq: 200,
                status: "completed",
                items: [
                  { id: "u-200", type: "userMessage", status: "completed", text: "刚完成的提问" },
                  { id: "a-200", type: "agentMessage", status: "completed", text: "刚完成的完整回答" },
                ],
              },
              makeSimpleTurn("t-199", { turnSeq: 199 }),
              makeSimpleTurn("t-198", { turnSeq: 198 }),
            ],
            turnIds: Array.from({ length: 201 }, (_, i) => `t-${i}`),
            nextCursor: "198",
          });
        } else {
          resolveHistoryRead({
            data: [makeSimpleTurn("t-199", { turnSeq: 199 }), makeSimpleTurn("t-198", { turnSeq: 198 })],
            turnIds: Array.from({ length: 200 }, (_, i) => `t-${i}`),
            nextCursor: "198",
          });
        }

        const ret = await returnPromise;
        assert.equal(ret.ok, true);
        assert.equal(ret.mode, WINDOW_MODES.LIVE_TAIL);
        assert.equal(
          h.pane.state.turns.has("t-200"),
          true,
          `serverIncludes=${serverIncludesCompletedTurn}：returnToLiveTail 完成后 state.turns 必须完整保留刚完成轮次 t-200，绝不被 history.js:186 误过滤蒸发`,
        );
        assert.equal(h.pane.state.turns.get("t-200")?.status, "completed");
        assert.equal(h.pane.state.turns.get("t-200")?.items?.find(it => it.id === "a-200")?.text, "刚完成的完整回答");
        const liveAfter = liveStoreMod.getLiveThreadStore(scope, threadId);
        assert.equal(
          liveAfter?.turns?.has("t-200"),
          true,
          `serverIncludes=${serverIncludesCompletedTurn}：共享 liveStore 必须完整保留刚完成轮次 t-200`,
        );
        assert.equal(liveAfter?.turns?.get("t-200")?.status, "completed");
        assert.equal(h.pane.windowController.olderCursor, "198", "新尾轮预灌不得破坏 refreshedTopCursor 游标更新");
        if (!serverIncludesCompletedTurn) {
          assert.equal(h.pane.state.claudeOrder?.at(-1), "t-200", "未进入权威 turnIds 的刚完成尾轮须同步追加到 claudeOrder 尾部");
        }
      },
    );
  }
});

test("回归 [Wave 3 结构根治 2]：Codex 不透明游标 jumpToTurn(hasOlder=true, hasNewer=false) 绝不回填错位 prevCursor；对齐游标或无更早历史时正常进 LIVE_TAIL 并同步 itemVersions", async () => {
  const threadId = "codex-thread-cursor";
  const scope = "scope:dev-window";
  let aroundReply = null;

  await withWindowedPipelineHarness(
    {
      threadId,
      turnOffsetHeight: 240,
      clientHeight: 400,
      apiImpl: async path => {
        if (path === "/api/read/history") {
          return {
            data: [
              makeSimpleTurn("t-199", { turnSeq: 199 }),
              makeSimpleTurn("t-198", { turnSeq: 198 }),
              makeSimpleTurn("t-197", { turnSeq: 197 }),
            ],
            nextCursor: "opaque-before-197",
          };
        }
        return {};
      },
      readTurnsAroundImpl: async () => aroundReply,
    },
    async h => {
      const liveStoreMod = await h.loader.importModule("features/conversation/live-store.js");

      // 1. 首屏初始化 LIVE_TAIL（t-197..t-199），携带不透明游标 "opaque-before-197"
      h.pane.setTurns(
        new Map([
          ["t-197", makeSimpleTurn("t-197", { turnSeq: 197 })],
          ["t-198", makeSimpleTurn("t-198", { turnSeq: 198 })],
          ["t-199", makeSimpleTurn("t-199", { turnSeq: 199 })],
        ]),
      );
      h.pane.setHistoryState({ cursor: "opaque-before-197", initialized: true, checking: false });
      h.pane.renderMessages(true);
      h.pane.syncLiveStore({ markFresh: true, broadcast: false });
      assert.equal(liveStoreMod.getLiveThreadStore(scope, threadId)?.olderCursor, "opaque-before-197");

      // 2. Codex turnsAround 返回 t-178..t-199、hasOlder=true, hasNewer=false 且无 olderCursor ->
      //    绝不强行切 LIVE_TAIL 回填错位 "opaque-before-197"，须退入 DETACHED 且双出口可达
      aroundReply = {
        ok: true,
        threadId,
        anchorTurnSeq: 190,
        turns: Array.from({ length: 22 }, (_, i) => {
          const seq = 178 + i;
          return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
        }),
        hasOlder: true,
        hasNewer: false,
        totalTurns: 200,
      };
      const detachedRes = await h.pane.jumpToTurn({ turnId: "t-190" });
      assert.equal(detachedRes.ok, true);
      assert.equal(detachedRes.mode, "detached", "不透明游标后端缺失 olderCursor 且 hasOlder=true 时严禁强切 LIVE_TAIL");
      assert.equal(detachedRes.hasOlder, true);
      assert.equal(detachedRes.hasNewer, false);
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);
      assert.equal(h.pane.windowController.olderCursor, null, "退入 DETACHED 后绝不得回填指向更晚窗口的错位 prevCursor");
      assert.equal(
        liveStoreMod.getLiveThreadStore(scope, threadId)?.olderCursor,
        "opaque-before-197",
        "退入 DETACHED 绝不得污染共享 liveStore 原有 olderCursor",
      );

      // 验证底部 .history-load-newer 与悬浮 .scroll-to-bottom 双出口均可达，且 returnToLiveTail 可干净恢复 LIVE_TAIL
      h.messagesEl.scrollTop = 0;
      h.messagesEl.scrollHeight = 400;
      h.pane.renderMessages(true);
      assert.ok(h.messagesEl.querySelector(".history-load-newer"), "DETACHED(hasNewer=false) 底部回到最新按钮必须可达");
      assert.equal(h.scrollToBottomBtn.hidden, false, "DETACHED(hasNewer=false) 悬浮回底按钮必须可达");

      const recovered = await h.pane.returnToLiveTail();
      assert.equal(recovered.ok, true);
      assert.equal(recovered.mode, WINDOW_MODES.LIVE_TAIL);
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.LIVE_TAIL);
      assert.equal(h.pane.windowController.olderCursor, "opaque-before-197", "returnToLiveTail 后恢复对齐的最新页游标");

      // 3. Codex 显式返回对齐 olderCursor: "opaque-before-178" 且当前 LIVE_TAIL 含尚未写入 liveStore 的在途轮次 t-200 ->
      //    正常进入 LIVE_TAIL，写入对齐游标并同步 turnVersions 与 itemVersions
      h.pane.state.turns.set("t-200", {
        id: "t-200",
        turnSeq: 200,
        status: "inProgress",
        items: [
          { id: "u-200", type: "userMessage", status: "completed", text: "本地在途问题" },
          { id: "a-200", type: "agentMessage", status: "inProgress", text: "本地在途流式回复" },
        ],
      });
      aroundReply = {
        ok: true,
        threadId,
        anchorTurnSeq: 190,
        olderCursor: "opaque-before-178",
        turns: Array.from({ length: 22 }, (_, i) => {
          const seq = 178 + i;
          return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
        }),
        hasOlder: true,
        hasNewer: false,
        totalTurns: 200,
      };
      const explicitCursorRes = await h.pane.jumpToTurn({ turnId: "t-190" });
      assert.equal(explicitCursorRes.ok, true);
      assert.equal(explicitCursorRes.mode, WINDOW_MODES.LIVE_TAIL, "显式返回对齐 olderCursor 时 Codex 须正常进入 LIVE_TAIL");
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.LIVE_TAIL);
      assert.equal(h.pane.windowController.olderCursor, "opaque-before-178", "须写入后端返回的对齐 olderCursor");
      assert.equal(liveStoreMod.getLiveThreadStore(scope, threadId)?.olderCursor, "opaque-before-178");
      assert.equal(h.pane.state.turns.has("t-200"), true, "须完整保留在途轮次 t-200");
      assert.ok((h.pane.state.turnVersions.get("t-200") || 0) > 0, "须同步在途轮次 turnVersions");
      assert.ok((h.pane.state.itemVersions.get("t-200:u-200") || 0) > 0, "须同步在途轮次 userMessage itemVersions");
      assert.ok((h.pane.state.itemVersions.get("t-200:a-200") || 0) > 0, "须同步在途轮次 agentMessage itemVersions");

      // 4. Codex hasOlder=false, hasNewer=false（已含首轮）-> 正常进入 LIVE_TAIL，游标置 null 并同步 itemVersions
      h.pane.state.itemVersions.delete("t-200:u-200");
      h.pane.state.itemVersions.delete("t-200:a-200");
      aroundReply = {
        ok: true,
        threadId,
        anchorTurnSeq: 170,
        turns: Array.from({ length: 30 }, (_, i) => {
          const seq = 170 + i;
          return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
        }),
        hasOlder: false,
        hasNewer: false,
        totalTurns: 30,
      };
      const fullWindowRes = await h.pane.jumpToTurn({ turnId: "t-170" });
      assert.equal(fullWindowRes.ok, true);
      assert.equal(fullWindowRes.mode, WINDOW_MODES.LIVE_TAIL, "hasOlder=false, hasNewer=false 时 Codex 须正常进入 LIVE_TAIL");
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.LIVE_TAIL);
      assert.equal(h.pane.windowController.olderCursor, null, "hasOlder=false 时 olderCursor 必须为 null");
      assert.equal(liveStoreMod.getLiveThreadStore(scope, threadId)?.olderCursor, null);
      assert.equal(h.pane.state.turns.has("t-200"), true);
      assert.ok((h.pane.state.itemVersions.get("t-200:u-200") || 0) > 0, "hasOlder=false 进 LIVE_TAIL 须同步 itemVersions");
      assert.ok((h.pane.state.itemVersions.get("t-200:a-200") || 0) > 0, "hasOlder=false 进 LIVE_TAIL 须同步 itemVersions");
    },
  );
});

test("回归 [R4 P1-1]：DETACHED 下 handleHydrateToolOutput 并发 returnToLiveTail 绝不推进版本面且零蒸发重叠轮次", async () => {
  const threadId = "codex-thread-r4-p1-1";
  const scope = "scope:dev-window";
  let resolveHydrate = null;
  let hydrateStarted = null;
  const hydrateStartedPromise = new Promise(resolve => {
    hydrateStarted = resolve;
  });
  let resolveHistory = null;
  let historyStarted = null;
  const historyStartedPromise = new Promise(resolve => {
    historyStarted = resolve;
  });
  let deferHydrate = true;

  const makeDeferredTurn198 = () => ({
    id: "t-198",
    turnSeq: 198,
    status: "completed",
    items: [
      { id: "u-198", type: "userMessage", status: "completed", text: "运行构建检查" },
      {
        id: "cmd-198",
        type: "commandExecution",
        status: "completed",
        command: "npm run check",
        aggregatedOutput: {
          _deferred: true,
          blobId: "blob-198",
          bytes: 8192,
          preview: "构建日志前段...",
        },
      },
    ],
  });

  await withWindowedPipelineHarness(
    {
      threadId,
      turnOffsetHeight: 240,
      clientHeight: 400,
      hydrateToolOutputImpl: async (_tid, blobId) => {
        if (deferHydrate) {
          hydrateStarted?.(blobId);
          return await new Promise(resolve => {
            resolveHydrate = resolve;
          });
        }
        return { ok: true, content: `实时尾补水内容:${blobId}` };
      },
      apiImpl: async path => {
        if (path === "/api/read/history") {
          historyStarted?.();
          return await new Promise(resolve => {
            resolveHistory = resolve;
          });
        }
        return {};
      },
      readTurnsAroundImpl: async () => ({
        ok: true,
        threadId,
        anchorTurnSeq: 190,
        turns: Array.from({ length: 22 }, (_, i) => {
          const seq = 178 + i;
          return {
            turnSeq: seq,
            turnId: `t-${seq}`,
            payload: seq === 198 ? makeDeferredTurn198() : makeSimpleTurn(`t-${seq}`, { turnSeq: seq }),
          };
        }),
        hasOlder: true,
        hasNewer: false,
        totalTurns: 200,
      }),
    },
    async h => {
      const liveStoreMod = await h.loader.importModule("features/conversation/live-store.js");

      // 1. 首屏初始化 LIVE_TAIL（t-197..t-199）并同步共享 liveStore
      h.pane.setTurns(
        new Map([
          ["t-197", makeSimpleTurn("t-197", { turnSeq: 197 })],
          ["t-198", makeDeferredTurn198()],
          ["t-199", makeSimpleTurn("t-199", { turnSeq: 199 })],
        ]),
      );
      h.pane.setHistoryState({ cursor: "opaque-before-197", initialized: true, checking: false });
      h.pane.renderMessages(true);
      h.pane.syncLiveStore({ markFresh: true, broadcast: false });

      // 2. Codex 跳定位（hasOlder=true, hasNewer=false 且无 olderCursor）安全退入 DETACHED，窗口含重叠轮次 t-198
      const jumpRes = await h.pane.jumpToTurn({ turnId: "t-190" });
      assert.equal(jumpRes.ok, true);
      assert.equal(jumpRes.mode, "detached");
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);
      assert.equal(h.pane.state.turns.has("t-198"), true);

      const versionBefore = h.pane.state.messageVersion;

      // 3. 并发挂起 DETACHED 补水与 returnToLiveTail，且让补水先返回、/api/read/history 后返回
      const hydratePromise = h.pane.onHydrate({
        turnId: "t-198",
        itemId: "cmd-198",
        blobId: "blob-198",
        fieldName: "aggregatedOutput",
      });
      const returnPromise = h.pane.returnToLiveTail();
      await Promise.all([hydrateStartedPromise, historyStartedPromise]);

      resolveHydrate({ ok: true, content: "DETACHED 完整补水输出" });
      const hydRes = await hydratePromise;
      assert.equal(hydRes.hydrated, true);
      assert.equal(
        h.pane.state.turns.get("t-198")?.items?.find(it => it.id === "cmd-198")?.aggregatedOutput,
        "DETACHED 完整补水输出",
        "DETACHED 期间补水应就地更新当前分离窗口视图",
      );
      assert.equal(h.pane.state.messageVersion, versionBefore, "DETACHED 补水严禁推进 state.messageVersion");
      assert.equal(h.pane.state.turnVersions.has("t-198"), false, "DETACHED 补水严禁写入 state.turnVersions 污染版本面");
      assert.equal(h.pane.state.itemVersions.has("t-198:cmd-198"), false, "DETACHED 补水严禁写入 state.itemVersions");
      assert.equal(
        typeof liveStoreMod
          .getLiveThreadStore(scope, threadId)
          ?.turns?.get("t-198")
          ?.items?.find(it => it.id === "cmd-198")?.aggregatedOutput,
        "object",
        "DETACHED 补水严禁调用 syncLiveStore 覆盖共享 liveStore",
      );

      // 4. 放行 /api/read/history：t-198 绝不被 history.js:186 误过滤蒸发，且共享 liveStore 完整保留 t-198
      resolveHistory({
        data: [makeSimpleTurn("t-199", { turnSeq: 199 }), makeDeferredTurn198(), makeSimpleTurn("t-197", { turnSeq: 197 })],
        nextCursor: "opaque-before-197",
      });
      const ret = await returnPromise;
      assert.equal(ret.ok, true);
      assert.equal(ret.mode, WINDOW_MODES.LIVE_TAIL);
      assert.equal(h.pane.state.turns.has("t-198"), true, "returnToLiveTail 后重叠轮次 t-198 绝不得被 history.js:186 误过滤蒸发");
      assert.equal(h.pane.state.turns.has("t-197"), true);
      assert.equal(h.pane.state.turns.has("t-199"), true);
      assert.equal(liveStoreMod.getLiveThreadStore(scope, threadId)?.turns?.has("t-198"), true, "回写共享 liveStore 必须完整保留 t-198");

      // 5. 对照：回归 LIVE_TAIL 后补水应恢复正常的版本推进与 syncLiveStore 同步
      deferHydrate = false;
      const liveVersionBefore = h.pane.state.messageVersion;
      const liveHydRes = await h.pane.onHydrate({
        turnId: "t-198",
        itemId: "cmd-198",
        blobId: "blob-198",
        fieldName: "aggregatedOutput",
      });
      assert.equal(liveHydRes.hydrated, true);
      assert.equal(h.pane.state.messageVersion, liveVersionBefore + 1, "LIVE_TAIL 补水应正常推进 state.messageVersion");
      assert.equal(h.pane.state.turnVersions.get("t-198"), liveVersionBefore + 1);
      assert.equal(h.pane.state.itemVersions.get("t-198:cmd-198"), liveVersionBefore + 1);
      assert.equal(
        liveStoreMod
          .getLiveThreadStore(scope, threadId)
          ?.turns?.get("t-198")
          ?.items?.find(it => it.id === "cmd-198")?.aggregatedOutput,
        "实时尾补水内容:blob-198",
      );
    },
  );
});

test("回归 [R4 P1-2]：DETACHED 期间先完成再点击 returnToLiveTail/jumpToTurn 零蒸发 + 真实 Claude _nativeUserId 正反对照", async () => {
  const scope = "scope:dev-window";

  // 场景 A：进入 DETACHED 后先完成轮次（未在请求挂起期间），再点击 returnToLiveTail 与 jumpToTurn(hasNewer=false)
  {
    const threadId = "claude:thread-r4-p1-2a";
    let historyReply = null;
    let aroundReply = null;

    await withWindowedPipelineHarness(
      {
        threadId,
        turnOffsetHeight: 240,
        clientHeight: 400,
        apiImpl: async path => (path === "/api/read/history" ? historyReply : {}),
        readTurnsAroundImpl: async () => aroundReply,
      },
      async h => {
        const [liveStoreMod, liveIngestMod] = await Promise.all([
          h.loader.importModule("features/conversation/live-store.js"),
          h.loader.importModule("features/conversation/live-ingest.js"),
        ]);

        // 预置 liveStore 但刻意不主动 syncLiveStore，同时验证首次进入 DETACHED 自动锚定冻结基线水位
        h.pane.setTurns(
          new Map([
            ["t-198", makeSimpleTurn("t-198", { turnSeq: 198 })],
            ["t-199", makeSimpleTurn("t-199", { turnSeq: 199 })],
          ]),
        );
        h.pane.renderMessages(true);
        liveStoreMod.putLiveThreadStore(scope, threadId, {
          thread: { id: threadId, status: { type: "idle" } },
          turns: new Map([
            ["t-198", makeSimpleTurn("t-198", { turnSeq: 198 })],
            ["t-199", makeSimpleTurn("t-199", { turnSeq: 199 })],
          ]),
          claudeOrder: Array.from({ length: 200 }, (_, i) => `t-${i}`),
          syncState: "live",
          markFresh: true,
        });

        aroundReply = {
          ok: true,
          threadId,
          anchorTurnSeq: 50,
          turns: Array.from({ length: 7 }, (_, i) => {
            const seq = 47 + i;
            return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
          }),
          hasOlder: true,
          hasNewer: true,
          totalTurns: 200,
        };
        const midJump = await h.pane.jumpToTurn({ turnId: "t-50" });
        assert.equal(midJump.ok, true);
        assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);

        // DETACHED 期间 t-200 先经真实 live-ingest 完成（早于点击 returnToLiveTail）
        const start200 = {
          method: "turn/started",
          params: {
            threadId,
            turnId: "t-200",
            turn: {
              id: "t-200",
              status: "inProgress",
              items: [{ id: "u-200", type: "userMessage", status: "completed", text: "先完成的新轮提问" }],
            },
          },
        };
        const done200 = {
          method: "turn/completed",
          params: {
            threadId,
            turnId: "t-200",
            turn: {
              id: "t-200",
              status: "completed",
              items: [
                { id: "u-200", type: "userMessage", status: "completed", text: "先完成的新轮提问" },
                { id: "a-200", type: "agentMessage", status: "completed", text: "先完成的完整答案" },
              ],
            },
          },
        };
        const ingStart200 = liveIngestMod.ingestBackgroundThreadEvent(scope, start200, start200.params, { allowSelected: true });
        h.pane.handleEvent(start200, start200.params, { ingestResult: ingStart200 });
        const ingDone200 = liveIngestMod.ingestBackgroundThreadEvent(scope, done200, done200.params, { allowSelected: true });
        assert.ok(ingDone200?.ingested);
        h.pane.handleEvent(done200, done200.params, { ingestResult: ingDone200 });

        // 之后点击 returnToLiveTail，服务端返回不含 t-200 的滞后历史页
        historyReply = {
          data: [makeSimpleTurn("t-199", { turnSeq: 199 }), makeSimpleTurn("t-198", { turnSeq: 198 })],
          turnIds: Array.from({ length: 200 }, (_, i) => `t-${i}`),
          nextCursor: "198",
        };
        const ret = await h.pane.returnToLiveTail();
        assert.equal(ret.ok, true);
        assert.equal(ret.mode, WINDOW_MODES.LIVE_TAIL);
        assert.equal(h.pane.state.turns.has("t-200"), true, "先完成再点击 returnToLiveTail 绝不得蒸发 t-200");
        assert.equal(h.pane.state.turns.get("t-200")?.status, "completed");
        assert.equal(h.pane.state.turns.get("t-200")?.items?.find(it => it.id === "a-200")?.text, "先完成的完整答案");
        assert.equal(
          liveStoreMod.getLiveThreadStore(scope, threadId)?.turns?.has("t-200"),
          true,
          "共享 liveStore 须完整保留先完成轮次 t-200",
        );
        assert.equal(h.pane.state.claudeOrder?.at(-1), "t-200");

        // 再次切入 DETACHED，经真实 live-ingest 先完成 t-201，再点击 jumpToTurn(hasNewer=false) 返回不含 t-201 的滞后窗口
        const midJump2 = await h.pane.jumpToTurn({ turnId: "t-50" });
        assert.equal(midJump2.ok, true);
        assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);

        const start201 = {
          method: "turn/started",
          params: {
            threadId,
            turnId: "t-201",
            turn: {
              id: "t-201",
              status: "inProgress",
              items: [{ id: "u-201", type: "userMessage", status: "completed", text: "跳尾段前完成的问题" }],
            },
          },
        };
        const done201 = {
          method: "turn/completed",
          params: {
            threadId,
            turnId: "t-201",
            turn: {
              id: "t-201",
              status: "completed",
              items: [
                { id: "u-201", type: "userMessage", status: "completed", text: "跳尾段前完成的问题" },
                { id: "a-201", type: "agentMessage", status: "completed", text: "跳尾段前完成的答案" },
              ],
            },
          },
        };
        const ingStart201 = liveIngestMod.ingestBackgroundThreadEvent(scope, start201, start201.params, { allowSelected: true });
        h.pane.handleEvent(start201, start201.params, { ingestResult: ingStart201 });
        const ingDone201 = liveIngestMod.ingestBackgroundThreadEvent(scope, done201, done201.params, { allowSelected: true });
        assert.ok(ingDone201?.ingested);
        h.pane.handleEvent(done201, done201.params, { ingestResult: ingDone201 });

        aroundReply = {
          ok: true,
          threadId,
          anchorTurnSeq: 195,
          turns: Array.from({ length: 11 }, (_, i) => {
            const seq = 190 + i;
            return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
          }),
          hasOlder: true,
          hasNewer: false,
          totalTurns: 201,
        };
        const tailJump = await h.pane.jumpToTurn({ turnId: "t-195" });
        assert.equal(tailJump.ok, true);
        assert.equal(tailJump.mode, WINDOW_MODES.LIVE_TAIL);
        assert.equal(h.pane.state.turns.has("t-201"), true, "先完成再 jumpToTurn(hasNewer=false) 绝不得蒸发 t-201");
        assert.equal(h.pane.state.turns.get("t-201")?.status, "completed");
        assert.equal(
          liveStoreMod.getLiveThreadStore(scope, threadId)?.turns?.has("t-201"),
          true,
          "共享 liveStore 须完整保留先完成轮次 t-201",
        );
      },
    );
  }

  // 场景 B：真实 Claude _nativeUserId & itemsComplete:true 正反对照 + _nativePreview 气泡保留
  {
    const threadId = "claude:thread-r4-p1-2b";
    const basis = "a".repeat(64);
    let historyReply = null;
    let aroundReply = null;

    await withWindowedPipelineHarness(
      {
        threadId,
        turnOffsetHeight: 240,
        clientHeight: 400,
        apiImpl: async path => (path === "/api/read/history" ? historyReply : {}),
        readTurnsAroundImpl: async () => aroundReply,
      },
      async h => {
        const [liveStoreMod, liveIngestMod] = await Promise.all([
          h.loader.importModule("features/conversation/live-store.js"),
          h.loader.importModule("features/conversation/live-ingest.js"),
        ]);

        const enterDetached = async () => {
          aroundReply = {
            ok: true,
            threadId,
            anchorTurnSeq: 50,
            turns: Array.from({ length: 7 }, (_, i) => {
              const seq = 47 + i;
              return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
            }),
            hasOlder: true,
            hasNewer: true,
            totalTurns: 205,
          };
          const res = await h.pane.jumpToTurn({ turnId: "t-50" });
          assert.equal(res.ok, true);
          assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);
        };

        // B1 正向：DETACHED 期间 claude/history/updated 将 _nativeUserId 轮次推进至 completed，
        // 随后 returnToLiveTail 与 jumpToTurn(hasNewer=false) 返回同 ID 滞后 inProgress 快照 -> 保持 completed 绝不回退
        h.pane.setTurns(
          new Map([
            ["t-199", makeSimpleTurn("t-199", { turnSeq: 199 })],
            [
              "t-200",
              {
                id: "t-200",
                status: "inProgress",
                _nativeUserId: "nu-200",
                _process: "proc-200",
                _nativePreviewBasis: basis,
                _nativeDone: false,
                itemsComplete: true,
                items: [
                  { id: "u-200", type: "userMessage", status: "completed", text: "Claude 正向提问" },
                  { id: "a-200", type: "agentMessage", status: "inProgress", text: "前半截回答" },
                ],
              },
            ],
          ]),
        );
        h.pane.renderMessages(true);
        h.pane.syncLiveStore({ markFresh: true, broadcast: false });

        await enterDetached();
        const claudeCompletedEvt = {
          method: "claude/history/updated",
          params: {
            threadId,
            preview: false,
            completed: true,
            thread: { id: threadId, status: { type: "idle" } },
            turnIds: Array.from({ length: 201 }, (_, i) => `t-${i}`),
            turns: [
              {
                id: "t-200",
                status: "completed",
                _nativeUserId: "nu-200",
                _process: "proc-200",
                _nativePreviewBasis: basis,
                _nativeDone: true,
                itemsComplete: true,
                items: [
                  { id: "u-200", type: "userMessage", status: "completed", text: "Claude 正向提问" },
                  { id: "a-200", type: "agentMessage", status: "completed", text: "Claude 最终定稿回答" },
                ],
              },
            ],
          },
        };
        const ingClaudeDone = liveIngestMod.ingestBackgroundThreadEvent(scope, claudeCompletedEvt, claudeCompletedEvt.params, {
          allowSelected: true,
        });
        assert.ok(ingClaudeDone?.ingested);
        h.pane.handleEvent(claudeCompletedEvt, claudeCompletedEvt.params, { ingestResult: ingClaudeDone });

        const stalePendingT200 = {
          id: "t-200",
          turnSeq: 200,
          status: "inProgress",
          _nativeUserId: "nu-200",
          _process: "proc-200",
          _nativePreviewBasis: basis,
          _nativeDone: false,
          itemsComplete: true,
          items: [
            { id: "u-200", type: "userMessage", status: "completed", text: "Claude 正向提问" },
            { id: "a-200", type: "agentMessage", status: "inProgress", text: "滞后快照半截回答" },
          ],
        };
        historyReply = {
          data: [stalePendingT200, makeSimpleTurn("t-199", { turnSeq: 199 })],
          turnIds: Array.from({ length: 201 }, (_, i) => `t-${i}`),
          nextCursor: "199",
        };
        const retPos = await h.pane.returnToLiveTail();
        assert.equal(retPos.ok, true);
        assert.equal(
          h.pane.state.turns.get("t-200")?.status,
          "completed",
          "Claude _nativeUserId 本地已终态面对滞后 inProgress 快照绝不得回退",
        );
        assert.equal(h.pane.state.turns.get("t-200")?.items?.find(it => it.id === "a-200")?.text, "Claude 最终定稿回答");

        await enterDetached();
        aroundReply = {
          ok: true,
          threadId,
          anchorTurnSeq: 199,
          turns: [
            { turnSeq: 199, turnId: "t-199", payload: makeSimpleTurn("t-199", { turnSeq: 199 }) },
            { turnSeq: 200, turnId: "t-200", payload: stalePendingT200 },
          ],
          hasOlder: true,
          hasNewer: false,
          totalTurns: 201,
        };
        const jumpPos = await h.pane.jumpToTurn({ turnId: "t-199" });
        assert.equal(jumpPos.ok, true);
        assert.equal(jumpPos.mode, WINDOW_MODES.LIVE_TAIL);
        assert.equal(
          h.pane.state.turns.get("t-200")?.status,
          "completed",
          "jumpToTurn(hasNewer=false) 下 Claude _nativeUserId 本地终态同样绝不回退",
        );
        assert.equal(h.pane.state.turns.get("t-200")?.items?.find(it => it.id === "a-200")?.text, "Claude 最终定稿回答");

        // B2 反向：本地仍 inProgress（未在请求后新更新），服务端推进至更完整 completed -> 自然采纳服务端终态不死锁
        h.pane.setTurns(
          new Map([
            ["t-200", makeSimpleTurn("t-200", { turnSeq: 200 })],
            [
              "t-201",
              {
                id: "t-201",
                status: "inProgress",
                _nativeUserId: "nu-201",
                _process: "proc-201",
                _nativePreviewBasis: basis,
                _nativeDone: false,
                itemsComplete: true,
                items: [
                  { id: "u-201", type: "userMessage", status: "completed", text: "Claude 反向提问" },
                  { id: "native-live-nu-201", type: "agentMessage", status: "inProgress", _nativePreview: true, text: "旧临时预览" },
                ],
              },
            ],
          ]),
        );
        h.pane.renderMessages(true);
        h.pane.syncLiveStore({ markFresh: true, broadcast: false });
        await enterDetached();

        historyReply = {
          data: [
            {
              id: "t-201",
              turnSeq: 201,
              status: "completed",
              _nativeUserId: "nu-201",
              _process: "proc-201",
              _nativePreviewBasis: basis,
              _nativeDone: true,
              itemsComplete: true,
              items: [
                { id: "u-201", type: "userMessage", status: "completed", text: "Claude 反向提问" },
                { id: "a-201", type: "agentMessage", status: "completed", text: "服务端权威完成正文" },
              ],
            },
            makeSimpleTurn("t-200", { turnSeq: 200 }),
          ],
          turnIds: Array.from({ length: 202 }, (_, i) => `t-${i}`),
          nextCursor: "200",
        };
        const retNeg = await h.pane.returnToLiveTail();
        assert.equal(retNeg.ok, true);
        assert.equal(
          h.pane.state.turns.get("t-201")?.status,
          "completed",
          "本地仍 inProgress 时必须自然采纳服务端 completed 终态，绝不死锁",
        );
        assert.equal(h.pane.state.turns.get("t-201")?.items?.find(it => it.id === "a-201")?.text, "服务端权威完成正文");
        assert.equal(
          h.pane.state.turns.get("t-201")?.items?.some(it => it._nativePreview === true),
          false,
          "采纳服务端终态后应清除旧 _nativePreview 临时气泡",
        );

        // B3 双方仍 inProgress 且 basis 一致 -> 完整保留 _nativePreview 气泡
        h.pane.setTurns(
          new Map([
            ["t-201", makeSimpleTurn("t-201", { turnSeq: 201 })],
            [
              "t-202",
              {
                id: "t-202",
                status: "inProgress",
                _nativeUserId: "nu-202",
                _process: "proc-202",
                _nativePreviewBasis: basis,
                _nativeDone: false,
                itemsComplete: true,
                items: [
                  { id: "u-202", type: "userMessage", status: "completed", text: "Claude 流式提问" },
                  {
                    id: "native-live-nu-202",
                    type: "agentMessage",
                    status: "inProgress",
                    _nativePreview: true,
                    text: "保留中的实时预览气泡",
                  },
                ],
              },
            ],
          ]),
        );
        h.pane.renderMessages(true);
        h.pane.syncLiveStore({ markFresh: true, broadcast: false });
        await enterDetached();

        historyReply = {
          data: [
            {
              id: "t-202",
              turnSeq: 202,
              status: "inProgress",
              _nativeUserId: "nu-202",
              _process: "proc-202",
              _nativePreviewBasis: basis,
              _nativeDone: false,
              itemsComplete: true,
              items: [{ id: "u-202", type: "userMessage", status: "completed", text: "Claude 流式提问" }],
            },
            makeSimpleTurn("t-201", { turnSeq: 201 }),
          ],
          turnIds: Array.from({ length: 203 }, (_, i) => `t-${i}`),
          nextCursor: "201",
        };
        const retPreview = await h.pane.returnToLiveTail();
        assert.equal(retPreview.ok, true);
        assert.equal(h.pane.state.turns.get("t-202")?.status, "inProgress");
        assert.equal(
          h.pane.state.turns.get("t-202")?.items?.find(it => it.id === "native-live-nu-202")?.text,
          "保留中的实时预览气泡",
          "双方仍 inProgress 且 basis 一致时须完整保留 _nativePreview 气泡",
        );
        assert.equal(
          liveStoreMod
            .getLiveThreadStore(scope, threadId)
            ?.turns?.get("t-202")
            ?.items?.find(it => it.id === "native-live-nu-202")?.text,
          "保留中的实时预览气泡",
        );
      },
    );
  }
});

test("回归 [R4 P2-1]：lastSharedIdx < 0 断层陈旧 inProgress 绝不倒插末尾掉底（Codex 无 turnIds + Claude authoritativeTurnIds 紧邻场景）", async () => {
  const scope = "scope:dev-window";

  // 1. Codex 无 turnIds 断层场景：liveStore 停留 [t-9, t-10(inProgress)]，服务端已推进至完全无交集 [t-16..t-25]
  {
    const codexThreadId = "codex-thread-r4-p2-1";
    let aroundReply = null;
    await withWindowedPipelineHarness(
      {
        threadId: codexThreadId,
        turnOffsetHeight: 240,
        clientHeight: 400,
        apiImpl: async path => {
          if (path === "/api/read/history") {
            return {
              data: Array.from({ length: 10 }, (_, i) => {
                const seq = 25 - i;
                return makeSimpleTurn(`t-${seq}`, { turnSeq: seq });
              }),
              nextCursor: "opaque-before-16",
            };
          }
          return {};
        },
        readTurnsAroundImpl: async () => aroundReply,
      },
      async h => {
        const liveStoreMod = await h.loader.importModule("features/conversation/live-store.js");

        for (const staleMode of ["stale_flag", "old_watermark_no_new_touch"]) {
          const staleT10 = {
            id: "t-10",
            status: "inProgress",
            items: [
              { id: "u-10", type: "userMessage", status: "completed", text: "断网前旧提问" },
              { id: "a-10", type: "agentMessage", status: "inProgress", text: "断网前残留半截回答" },
            ],
          };
          h.pane.setTurns(
            new Map([
              ["t-9", makeSimpleTurn("t-9")],
              ["t-10", staleT10],
            ]),
          );
          h.pane.renderMessages(true);
          if (staleMode === "old_watermark_no_new_touch") {
            // 模拟 syncState:"live" 但 t-10 停留在进入 DETACHED 前的旧水位、未有新 touch
            h.pane.syncLiveStore({ markFresh: true, broadcast: false, touchTurns: ["t-10"] });
          } else {
            liveStoreMod.putLiveThreadStore(
              scope,
              codexThreadId,
              {
                thread: { id: codexThreadId, status: { type: "active" }, activeTurnId: "t-10" },
                turns: new Map([
                  ["t-9", makeSimpleTurn("t-9")],
                  ["t-10", staleT10],
                ]),
                syncState: "stale",
                markFresh: false,
              },
              { touchTurns: ["t-10"] },
            );
          }

          // 进入 DETACHED
          aroundReply = {
            ok: true,
            threadId: codexThreadId,
            anchorTurnSeq: 5,
            turns: Array.from({ length: 5 }, (_, i) => {
              const seq = 3 + i;
              return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
            }),
            hasOlder: true,
            hasNewer: true,
            totalTurns: 26,
          };
          const detachedJump = await h.pane.jumpToTurn({ turnId: "t-5" });
          assert.equal(detachedJump.ok, true);
          assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);

          // 1a. returnToLiveTail -> 服务端返回 [t-16..t-25]，绝不将陈旧 t-10 倒插到 t-25 之后
          const ret = await h.pane.returnToLiveTail();
          assert.equal(ret.ok, true);
          assert.equal(h.pane.state.turns.has("t-10"), false, `mode=${staleMode}：returnToLiveTail 绝不得把断层陈旧 t-10 倒插末尾`);
          assert.equal([...h.pane.state.turns.keys()].at(-1), "t-25");
          assert.equal(liveStoreMod.getLiveThreadStore(scope, codexThreadId)?.turns?.has("t-10"), false);

          // 1b. 重新置入断层 liveStore 后验证 jumpToTurn(hasNewer=false) 同样绝不把陈旧 t-10 倒插末尾
          if (staleMode === "old_watermark_no_new_touch") {
            h.pane.setTurns(
              new Map([
                ["t-9", makeSimpleTurn("t-9")],
                ["t-10", staleT10],
              ]),
            );
            h.pane.syncLiveStore({ markFresh: true, broadcast: false, touchTurns: ["t-10"] });
          } else {
            liveStoreMod.putLiveThreadStore(
              scope,
              codexThreadId,
              {
                thread: { id: codexThreadId, status: { type: "active" }, activeTurnId: "t-10" },
                turns: new Map([
                  ["t-9", makeSimpleTurn("t-9")],
                  ["t-10", staleT10],
                ]),
                syncState: "stale",
                markFresh: false,
              },
              { touchTurns: ["t-10"] },
            );
          }
          const detachedJump2 = await h.pane.jumpToTurn({ turnId: "t-5" });
          assert.equal(detachedJump2.ok, true);
          aroundReply = {
            ok: true,
            threadId: codexThreadId,
            anchorTurnSeq: 20,
            olderCursor: "opaque-before-16",
            turns: Array.from({ length: 10 }, (_, i) => {
              const seq = 16 + i;
              return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
            }),
            hasOlder: true,
            hasNewer: false,
            totalTurns: 26,
          };
          const tailJump = await h.pane.jumpToTurn({ turnId: "t-20" });
          assert.equal(tailJump.ok, true);
          assert.equal(tailJump.mode, WINDOW_MODES.LIVE_TAIL);
          assert.equal(
            h.pane.state.turns.has("t-10"),
            false,
            `mode=${staleMode}：jumpToTurn(hasNewer=false) 绝不得把断层陈旧 t-10 倒插末尾`,
          );
          assert.equal([...h.pane.state.turns.keys()].at(-1), "t-25");
          assert.equal(liveStoreMod.getLiveThreadStore(scope, codexThreadId)?.turns?.has("t-10"), false);
        }
      },
    );
  }

  // 2. Claude authoritativeTurnIds 含 t-15 紧邻场景 + claudeOrder 顺序护栏
  {
    const claudeThreadId = "claude:thread-r4-p2-1";
    let aroundReply = null;
    await withWindowedPipelineHarness(
      {
        threadId: claudeThreadId,
        turnOffsetHeight: 240,
        clientHeight: 400,
        apiImpl: async path => {
          if (path === "/api/read/history") {
            return {
              data: Array.from({ length: 10 }, (_, i) => {
                const seq = 25 - i;
                return makeSimpleTurn(`t-${seq}`, { turnSeq: seq });
              }),
              turnIds: Array.from({ length: 26 }, (_, i) => `t-${i}`),
              nextCursor: "16",
            };
          }
          return {};
        },
        readTurnsAroundImpl: async () => aroundReply,
      },
      async h => {
        const liveStoreMod = await h.loader.importModule("features/conversation/live-store.js");
        const staleT15 = {
          id: "t-15",
          status: "inProgress",
          items: [
            { id: "u-15", type: "userMessage", status: "completed", text: "紧邻断层旧轮 t-15" },
            { id: "a-15", type: "agentMessage", status: "inProgress", text: "残留正文" },
          ],
        };
        h.pane.setTurns(
          new Map([
            ["t-14", makeSimpleTurn("t-14")],
            ["t-15", staleT15],
          ]),
        );
        h.pane.renderMessages(true);
        h.pane.syncLiveStore({ markFresh: true, broadcast: false });

        aroundReply = {
          ok: true,
          threadId: claudeThreadId,
          anchorTurnSeq: 5,
          turns: Array.from({ length: 5 }, (_, i) => {
            const seq = 3 + i;
            return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
          }),
          hasOlder: true,
          hasNewer: true,
          totalTurns: 26,
        };
        await h.pane.jumpToTurn({ turnId: "t-5" });
        assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);

        // 即便 liveStore 标记为 live 且对 t-15 打过 touch，只要权威 turnIds 已含 t-15，returnToLiveTail 绝不倒插 t-15
        liveStoreMod.putLiveThreadStore(
          scope,
          claudeThreadId,
          {
            thread: { id: claudeThreadId, status: { type: "active" }, activeTurnId: "t-15" },
            turns: new Map([
              ["t-14", makeSimpleTurn("t-14")],
              ["t-15", staleT15],
            ]),
            claudeOrder: Array.from({ length: 26 }, (_, i) => `t-${i}`),
            syncState: "live",
            markFresh: true,
          },
          { touchTurns: ["t-15"] },
        );

        const ret = await h.pane.returnToLiveTail();
        assert.equal(ret.ok, true);
        assert.equal(h.pane.state.turns.has("t-15"), false, "权威 turnIds 已包含 t-15 且未落最新页时，绝不得倒插 t-15 到 t-25 之后");
        assert.equal([...h.pane.state.turns.keys()].at(-1), "t-25");

        // jumpToTurn(hasNewer=false) 不带 turnIds 时，依靠 claudeOrder 顺序护栏同样绝不倒插 t-15
        await h.pane.jumpToTurn({ turnId: "t-5" });
        assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);
        liveStoreMod.putLiveThreadStore(
          scope,
          claudeThreadId,
          {
            thread: { id: claudeThreadId, status: { type: "active" }, activeTurnId: "t-15" },
            turns: new Map([
              ["t-14", makeSimpleTurn("t-14")],
              ["t-15", staleT15],
            ]),
            claudeOrder: Array.from({ length: 26 }, (_, i) => `t-${i}`),
            syncState: "live",
            markFresh: true,
          },
          { touchTurns: ["t-15"] },
        );

        aroundReply = {
          ok: true,
          threadId: claudeThreadId,
          anchorTurnSeq: 20,
          turns: Array.from({ length: 10 }, (_, i) => {
            const seq = 16 + i;
            return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
          }),
          hasOlder: true,
          hasNewer: false,
          totalTurns: 26,
        };
        const jumpTail = await h.pane.jumpToTurn({ turnId: "t-20" });
        assert.equal(jumpTail.ok, true);
        assert.equal(jumpTail.mode, WINDOW_MODES.LIVE_TAIL);
        assert.equal(h.pane.state.turns.has("t-15"), false, "claudeOrder 已证明 t-15 不晚于窗口末轮 t-25 时，jumpToTurn 绝不得倒插 t-15");
        assert.equal([...h.pane.state.turns.keys()].at(-1), "t-25");
      },
    );
  }
});

test("回归 [R4 P2-2]：jumpToTurn 首轮缺 turnSeq 不误跨首轮 + DETACHED->LIVE_TAIL 保留 transcriptEvents 与请求期间新 diff/plan/sessionPlan", async () => {
  const scope = "scope:dev-window";

  // 1. 首轮缺失 turnSeq 或 turnSeq===0 而次轮 turnSeq===186 时，Claude 绝不误用 "186" 强进 LIVE_TAIL
  for (const badFirstSeq of [undefined, 0]) {
    const threadId = `claude:thread-r4-p2-2a-${badFirstSeq ?? "undef"}`;
    await withWindowedPipelineHarness(
      {
        threadId,
        turnOffsetHeight: 240,
        clientHeight: 400,
        readTurnsAroundImpl: async () => ({
          ok: true,
          threadId,
          anchorTurnSeq: 186,
          turns: [
            {
              ...(badFirstSeq !== undefined ? { turnSeq: badFirstSeq } : {}),
              turnId: "t-185",
              payload: makeSimpleTurn("t-185", badFirstSeq !== undefined ? { turnSeq: badFirstSeq } : {}),
            },
            { turnSeq: 186, turnId: "t-186", payload: makeSimpleTurn("t-186", { turnSeq: 186 }) },
            { turnSeq: 187, turnId: "t-187", payload: makeSimpleTurn("t-187", { turnSeq: 187 }) },
          ],
          hasOlder: true,
          hasNewer: false,
          totalTurns: 188,
        }),
      },
      async h => {
        h.pane.setTurns(new Map([["t-187", makeSimpleTurn("t-187", { turnSeq: 187 })]]));
        h.pane.renderMessages(true);
        const res = await h.pane.jumpToTurn({ turnId: "t-186" });
        assert.equal(res.ok, true);
        assert.equal(res.mode, "detached", `firstTurn.turnSeq=${badFirstSeq} 时严禁向后跨取次轮 turnSeq=186 强进 LIVE_TAIL`);
        assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);
        assert.equal(h.pane.windowController.olderCursor, null);
      },
    );
  }

  // 2. DETACHED 期间写入 liveStore.transcriptEvents 的 contextCompaction 在 returnToLiveTail 与 jumpToTurn(hasNewer=false) 后完整保留
  {
    const threadId = "claude:thread-r4-p2-2b";
    let aroundReply = null;
    await withWindowedPipelineHarness(
      {
        threadId,
        turnOffsetHeight: 240,
        clientHeight: 400,
        apiImpl: async path => {
          if (path === "/api/read/history") {
            return {
              data: [makeSimpleTurn("t-199", { turnSeq: 199 }), makeSimpleTurn("t-198", { turnSeq: 198 })],
              turnIds: Array.from({ length: 200 }, (_, i) => `t-${i}`),
              nextCursor: "198",
            };
          }
          return {};
        },
        readTurnsAroundImpl: async () => aroundReply,
      },
      async h => {
        const [liveStoreMod, liveIngestMod] = await Promise.all([
          h.loader.importModule("features/conversation/live-store.js"),
          h.loader.importModule("features/conversation/live-ingest.js"),
        ]);

        h.pane.setTurns(
          new Map([
            ["t-198", makeSimpleTurn("t-198", { turnSeq: 198 })],
            ["t-199", makeSimpleTurn("t-199", { turnSeq: 199 })],
          ]),
        );
        h.pane.renderMessages(true);
        h.pane.syncLiveStore({ markFresh: true, broadcast: false });

        const enterDetached = async () => {
          aroundReply = {
            ok: true,
            threadId,
            anchorTurnSeq: 50,
            turns: Array.from({ length: 7 }, (_, i) => {
              const seq = 47 + i;
              return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
            }),
            hasOlder: true,
            hasNewer: true,
            totalTurns: 200,
          };
          const res = await h.pane.jumpToTurn({ turnId: "t-50" });
          assert.equal(res.ok, true);
          assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);
        };

        // 2a. returnToLiveTail 路径保留 contextCompaction
        await enterDetached();
        const compactEvt1 = {
          method: "item/completed",
          params: {
            threadId,
            turnId: "t-199",
            item: { id: "cmp-live-ret", type: "contextCompaction", completed: true, summary: "已压缩上下文" },
          },
        };
        const ingCompact1 = liveIngestMod.ingestBackgroundThreadEvent(scope, compactEvt1, compactEvt1.params, { allowSelected: true });
        assert.ok(ingCompact1?.ingested);
        h.pane.handleEvent(compactEvt1, compactEvt1.params, { ingestResult: ingCompact1 });
        assert.equal(h.pane.state.transcriptEvents.has("t-199:cmp-live-ret"), false, "DETACHED 期间面板 transcriptEvents 保持冻结");
        assert.equal(liveStoreMod.getLiveThreadStore(scope, threadId)?.transcriptEvents?.has("t-199:cmp-live-ret"), true);

        const ret = await h.pane.returnToLiveTail();
        assert.equal(ret.ok, true);
        assert.equal(
          h.pane.state.transcriptEvents.has("t-199:cmp-live-ret"),
          true,
          "returnToLiveTail 进入 LIVE_TAIL 后须恢复并保留 liveStore.transcriptEvents",
        );
        assert.equal(
          liveStoreMod.getLiveThreadStore(scope, threadId)?.transcriptEvents?.has("t-199:cmp-live-ret"),
          true,
          "returnToLiveTail 后的 syncLiveStore 绝不得抹除 DETACHED 期间写入的 contextCompaction",
        );

        // 2b. jumpToTurn(hasNewer=false) 路径保留 contextCompaction
        await enterDetached();
        const compactEvt2 = {
          method: "item/completed",
          params: {
            threadId,
            turnId: "t-199",
            item: { id: "cmp-live-jump", type: "contextCompaction", completed: true, summary: "跳尾前压缩" },
          },
        };
        const ingCompact2 = liveIngestMod.ingestBackgroundThreadEvent(scope, compactEvt2, compactEvt2.params, { allowSelected: true });
        assert.ok(ingCompact2?.ingested);
        h.pane.handleEvent(compactEvt2, compactEvt2.params, { ingestResult: ingCompact2 });
        assert.equal(h.pane.state.transcriptEvents.has("t-199:cmp-live-jump"), false);

        aroundReply = {
          ok: true,
          threadId,
          anchorTurnSeq: 195,
          turns: Array.from({ length: 10 }, (_, i) => {
            const seq = 190 + i;
            return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
          }),
          hasOlder: true,
          hasNewer: false,
          totalTurns: 200,
        };
        const jumpTail = await h.pane.jumpToTurn({ turnId: "t-195" });
        assert.equal(jumpTail.ok, true);
        assert.equal(jumpTail.mode, WINDOW_MODES.LIVE_TAIL);
        assert.equal(
          h.pane.state.transcriptEvents.has("t-199:cmp-live-jump"),
          true,
          "jumpToTurn(hasNewer=false) 切回 LIVE_TAIL 须恢复 liveStore.transcriptEvents",
        );
        assert.equal(
          liveStoreMod.getLiveThreadStore(scope, threadId)?.transcriptEvents?.has("t-199:cmp-live-jump"),
          true,
          "jumpToTurn(hasNewer=false) 后的 syncLiveStore 绝不得抹除 DETACHED 期间写入的 contextCompaction",
        );
      },
    );
  }

  // 3. 挂起期间收到的 turn/diff/updated、turn/plan/updated 与 Claude sessionPlan 不被较旧服务端快照覆盖
  {
    const threadId = "claude:thread-r4-p2-2c";
    let resolveHistory = null;
    let historyStarted = null;
    const historyStartedPromise = new Promise(resolve => {
      historyStarted = resolve;
    });
    let resolveAround = null;
    let aroundStarted = null;
    let deferAround = false;
    let aroundReplyImmediate = null;

    await withWindowedPipelineHarness(
      {
        threadId,
        turnOffsetHeight: 240,
        clientHeight: 400,
        apiImpl: async path => {
          if (path === "/api/read/history") {
            historyStarted?.();
            return await new Promise(resolve => {
              resolveHistory = resolve;
            });
          }
          return {};
        },
        readTurnsAroundImpl: async () => {
          if (deferAround) {
            aroundStarted?.();
            return await new Promise(resolve => {
              resolveAround = resolve;
            });
          }
          return aroundReplyImmediate;
        },
      },
      async h => {
        const [liveStoreMod, liveIngestMod] = await Promise.all([
          h.loader.importModule("features/conversation/live-store.js"),
          h.loader.importModule("features/conversation/live-ingest.js"),
        ]);

        const enterDetached = async () => {
          deferAround = false;
          aroundReplyImmediate = {
            ok: true,
            threadId,
            anchorTurnSeq: 50,
            turns: Array.from({ length: 7 }, (_, i) => {
              const seq = 47 + i;
              return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
            }),
            hasOlder: true,
            hasNewer: true,
            totalTurns: 200,
          };
          const res = await h.pane.jumpToTurn({ turnId: "t-50" });
          assert.equal(res.ok, true);
          assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);
        };

        h.pane.setTurns(
          new Map([
            ["t-198", makeSimpleTurn("t-198", { turnSeq: 198 })],
            [
              "t-199",
              {
                ...makeSimpleTurn("t-199", { turnSeq: 199 }),
                diff: "+initial diff",
                plan: [{ step: "初始轮次计划", status: "pending" }],
              },
            ],
          ]),
        );
        h.pane.setSessionPlan([{ step: "初始会话计划", status: "pending" }]);
        h.pane.renderMessages(true);
        h.pane.syncLiveStore({ markFresh: true, broadcast: false });

        // 3a. returnToLiveTail 挂起期间收到 turn/diff/updated、turn/plan/updated 与 claude/history/updated(sessionPlan)
        await enterDetached();
        const planVerBeforeReturn = h.pane.state.turnFieldVersions.get("$session:plan") || 0;
        const returnPromise = h.pane.returnToLiveTail();
        await historyStartedPromise;

        const diffEvt = {
          method: "turn/diff/updated",
          params: { threadId, turnId: "t-199", diff: "+挂起期间最新diff" },
        };
        const planEvt = {
          method: "turn/plan/updated",
          params: { threadId, turnId: "t-199", plan: [{ step: "挂起期间最新轮次计划", status: "in_progress" }] },
        };
        const sessionPlanEvt = {
          method: "claude/history/updated",
          params: {
            threadId,
            preview: false,
            metadataOnly: true,
            thread: { id: threadId, status: { type: "idle" } },
            turns: [],
            sessionPlan: [{ step: "挂起期间最新会话计划", status: "in_progress" }],
          },
        };
        const ingDiff = liveIngestMod.ingestBackgroundThreadEvent(scope, diffEvt, diffEvt.params, { allowSelected: true });
        h.pane.handleEvent(diffEvt, diffEvt.params, { ingestResult: ingDiff });
        const ingPlan = liveIngestMod.ingestBackgroundThreadEvent(scope, planEvt, planEvt.params, { allowSelected: true });
        h.pane.handleEvent(planEvt, planEvt.params, { ingestResult: ingPlan });
        const ingSessionPlan = liveIngestMod.ingestBackgroundThreadEvent(scope, sessionPlanEvt, sessionPlanEvt.params, {
          allowSelected: true,
        });
        h.pane.handleEvent(sessionPlanEvt, sessionPlanEvt.params, { ingestResult: ingSessionPlan });

        assert.equal(
          h.pane.state.turnFieldVersions.get("$session:plan") || 0,
          planVerBeforeReturn,
          "DETACHED 期间收到 claude/history/updated sessionPlan 严禁写入 state.turnFieldVersions",
        );

        // 放行较旧服务端快照
        resolveHistory({
          data: [
            {
              ...makeSimpleTurn("t-199", { turnSeq: 199 }),
              diff: "+较旧服务端diff",
              plan: [{ step: "较旧服务端轮次计划", status: "pending" }],
            },
            makeSimpleTurn("t-198", { turnSeq: 198 }),
          ],
          sessionPlan: [{ step: "较旧服务端会话计划", status: "pending" }],
          turnIds: Array.from({ length: 200 }, (_, i) => `t-${i}`),
          nextCursor: "198",
        });
        const ret = await returnPromise;
        assert.equal(ret.ok, true);
        assert.deepEqual(
          h.pane.state.sessionPlan,
          [{ step: "挂起期间最新会话计划", status: "in_progress" }],
          "replacingDetached 后绝不得被较旧 result.sessionPlan 倒覆",
        );
        assert.deepEqual(liveStoreMod.getLiveThreadStore(scope, threadId)?.sessionPlan, [
          { step: "挂起期间最新会话计划", status: "in_progress" },
        ]);
        assert.equal(h.pane.state.turns.get("t-199")?.diff, "+挂起期间最新diff", "replacingDetached 后绝不得被较旧服务端 diff 覆盖");
        assert.deepEqual(
          h.pane.state.turns.get("t-199")?.plan,
          [{ step: "挂起期间最新轮次计划", status: "in_progress" }],
          "replacingDetached 后绝不得被较旧服务端 plan 覆盖",
        );

        // 3b. jumpToTurn(hasNewer=false) 挂起期间收到新 diff/plan 同样不被较旧 turnsAround 快照覆盖
        await enterDetached();
        deferAround = true;
        const aroundStartedPromise = new Promise(resolve => {
          aroundStarted = resolve;
        });
        const jumpPromise = h.pane.jumpToTurn({ turnId: "t-195" });
        await aroundStartedPromise;

        const diffEvtJump = {
          method: "turn/diff/updated",
          params: { threadId, turnId: "t-199", diff: "+jump挂起期间最新diff" },
        };
        const planEvtJump = {
          method: "turn/plan/updated",
          params: { threadId, turnId: "t-199", plan: [{ step: "jump挂起期间最新plan", status: "completed" }] },
        };
        const ingDiffJump = liveIngestMod.ingestBackgroundThreadEvent(scope, diffEvtJump, diffEvtJump.params, { allowSelected: true });
        h.pane.handleEvent(diffEvtJump, diffEvtJump.params, { ingestResult: ingDiffJump });
        const ingPlanJump = liveIngestMod.ingestBackgroundThreadEvent(scope, planEvtJump, planEvtJump.params, { allowSelected: true });
        h.pane.handleEvent(planEvtJump, planEvtJump.params, { ingestResult: ingPlanJump });

        resolveAround({
          ok: true,
          threadId,
          anchorTurnSeq: 195,
          turns: [
            ...Array.from({ length: 9 }, (_, i) => {
              const seq = 190 + i;
              return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
            }),
            {
              turnSeq: 199,
              turnId: "t-199",
              payload: {
                ...makeSimpleTurn("t-199", { turnSeq: 199 }),
                diff: "+jump较旧服务端diff",
                plan: [{ step: "jump较旧服务端plan", status: "pending" }],
              },
            },
          ],
          hasOlder: true,
          hasNewer: false,
          totalTurns: 200,
        });
        const jumpTail = await jumpPromise;
        assert.equal(jumpTail.ok, true);
        assert.equal(jumpTail.mode, WINDOW_MODES.LIVE_TAIL);
        assert.equal(h.pane.state.turns.get("t-199")?.diff, "+jump挂起期间最新diff");
        assert.deepEqual(h.pane.state.turns.get("t-199")?.plan, [{ step: "jump挂起期间最新plan", status: "completed" }]);
      },
    );
  }
});

test("回归 [R5 P1-1 / P2-1]：putLiveThreadStore 同谱系对象替换（touchEpoch）零假阳性 + 进入 DETACHED 强制锚定水位", async () => {
  const scope = "scope:dev-window";

  // 1) 单面板 Codex 主会话：rememberTranscript 路径 putLiveThreadStore 替换对象（syncState="live" 且保留历史 touchedTurns）后进 DETACHED，
  //    再遇无交集断层新页（无 turnIds / 无 claudeOrder / 无 turnSeq）绝不误判 touchedSinceDetached 倒插陈旧 t-10
  {
    const threadId = "codex-r5-lineage";
    let historyPage = {
      data: [
        {
          id: "t-10",
          status: "inProgress",
          items: [
            { id: "u-10", type: "userMessage", status: "completed", text: "旧问题10" },
            { id: "a-10", type: "agentMessage", status: "inProgress", text: "旧半截输出" },
          ],
        },
        { id: "t-9", status: "completed", items: [{ id: "u-9", type: "userMessage", status: "completed", text: "旧问题9" }] },
      ],
      nextCursor: "opaque-9",
    };
    let aroundReply = null;
    await withWindowedPipelineHarness(
      {
        threadId,
        turnOffsetHeight: 240,
        clientHeight: 400,
        apiImpl: async path => (path === "/api/read/history" ? historyPage : {}),
        readTurnsAroundImpl: async () => aroundReply,
      },
      async h => {
        const [liveStoreMod, liveIngestMod] = await Promise.all([
          h.loader.importModule("features/conversation/live-store.js"),
          h.loader.importModule("features/conversation/live-ingest.js"),
        ]);
        // 1a. 首屏加载并在 liveStore 留下历史 touchedTurns("t-10")，再模拟 rememberTranscript 替换出全新对象 store_2（syncState: "live"）
        const initRes = await h.pane.loadHistory(false);
        assert.equal(initRes.ok, true);
        const startEvt = { method: "turn/started", params: { threadId, turn: { id: "t-10", status: "inProgress", items: [] } } };
        const ingStart = liveIngestMod.ingestBackgroundThreadEvent(scope, startEvt, startEvt.params, { allowSelected: true });
        h.pane.handleEvent(startEvt, startEvt.params, { ingestResult: ingStart });
        const store1 = liveStoreMod.getLiveThreadStore(scope, threadId);
        assert.ok(store1 && Number.isInteger(store1.touchEpoch) && store1.touchEpoch > 0);
        assert.equal(store1.touchedTurns.has("t-10"), true);

        // 模拟 rememberTranscript 调用 putLiveThreadStore 替换池中对象（不传 touchTurns，不经过 syncLiveWatermark）
        const store2 = liveStoreMod.putLiveThreadStore(scope, threadId, {
          thread: { id: threadId, status: { type: "active" }, activeTurnId: "t-10" },
          turns: new Map(store1.turns),
          syncState: "live",
          hydrated: true,
        });
        assert.notEqual(store2, store1, "putLiveThreadStore 会创建新对象引用");
        assert.equal(store2.touchEpoch, store1.touchEpoch, "常规 putLiveThreadStore 必须继承同一 touchEpoch 谱系");
        assert.equal(store2.touchRevision, store1.touchRevision, "无新增 touch 时 touchRevision 保持不变");
        assert.equal(store2.touchedTurns.has("t-10"), true);

        // 1b. 进入 DETACHED（t-5）后，服务端多端续聊推进至无交集 [t-16..t-25]（刻意不带 turnSeq）
        aroundReply = {
          ok: true,
          threadId,
          anchorTurnSeq: 5,
          turns: [{ turnSeq: 5, turnId: "t-5", payload: makeSimpleTurn("t-5", { turnSeq: 5 }) }],
          hasOlder: true,
          hasNewer: true,
          totalTurns: 25,
        };
        const det = await h.pane.jumpToTurn({ turnId: "t-5" });
        assert.equal(det.ok, true);
        assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);

        // 1c. returnToLiveTail：无交集、无 turnSeq、liveStore.syncState="live" 且存在历史 touchedTurns("t-10")，绝不可倒插 t-10
        historyPage = {
          data: [
            { id: "t-25", status: "completed", items: [{ id: "u-25", type: "userMessage", status: "completed", text: "新问题25" }] },
            { id: "t-24", status: "completed", items: [{ id: "u-24", type: "userMessage", status: "completed", text: "新问题24" }] },
          ],
          nextCursor: "opaque-24",
        };
        const ret = await h.pane.returnToLiveTail();
        assert.equal(ret.ok, true);
        assert.deepEqual([...h.pane.state.turns.keys()], ["t-24", "t-25"], "同谱系对象替换后断层旧 t-10 绝不得倒插掉底");

        // 1d. 再次进入 DETACHED 后经 jumpToTurn(hasNewer=false, olderCursor) 验证同样不误插断层旧轮
        liveStoreMod.putLiveThreadStore(scope, threadId, {
          thread: { id: threadId, status: { type: "active" }, activeTurnId: "t-10" },
          turns: new Map(store2.turns),
          syncState: "live",
          hydrated: true,
        });
        const det2 = await h.pane.jumpToTurn({ turnId: "t-5" });
        assert.equal(det2.ok, true);
        aroundReply = {
          ok: true,
          threadId,
          turns: [
            {
              turnId: "t-24",
              payload: {
                id: "t-24",
                status: "completed",
                items: [{ id: "u-24", type: "userMessage", status: "completed", text: "新问题24" }],
              },
            },
            {
              turnId: "t-25",
              payload: {
                id: "t-25",
                status: "completed",
                items: [{ id: "u-25", type: "userMessage", status: "completed", text: "新问题25" }],
              },
            },
          ],
          olderCursor: "opaque-24",
          hasOlder: true,
          hasNewer: false,
          totalTurns: 25,
        };
        const tailJump = await h.pane.jumpToTurn({ turnId: "t-24" });
        assert.equal(tailJump.ok, true);
        assert.equal(tailJump.mode, WINDOW_MODES.LIVE_TAIL);
        assert.deepEqual(
          [...h.pane.state.turns.keys()],
          ["t-24", "t-25"],
          "jumpToTurn 同谱系对象替换后绝不得误判 touchedSinceDetached 倒插旧轮",
        );
      },
    );
  }

  // 2) 同会话双面板并发：主面板 returnToLiveTail 挂起期间，兄弟面板触发无新 touch 的 putLiveThreadStore 替换对象引用，
  //    验证 afterStartProbe 零假阳性：不锁死服务端 completed 终态、不旧覆新 sessionPlan / diff / plan，且 resetTouches: true 会分配新谱系
  {
    const threadId = "claude:r5-dual-pane";
    let resolveHistory = null;
    await withWindowedPipelineHarness(
      {
        threadId,
        turnOffsetHeight: 240,
        clientHeight: 400,
        apiImpl: async path => {
          if (path === "/api/read/history") {
            return new Promise(resolve => {
              resolveHistory = resolve;
            });
          }
          return {};
        },
        readTurnsAroundImpl: async () => ({
          ok: true,
          threadId,
          anchorTurnSeq: 50,
          turns: [{ turnSeq: 50, turnId: "t-50", payload: makeSimpleTurn("t-50", { turnSeq: 50 }) }],
          hasOlder: true,
          hasNewer: true,
          totalTurns: 200,
        }),
      },
      async h => {
        const liveStoreMod = await h.loader.importModule("features/conversation/live-store.js");
        // 准备历史 liveStore（含历史上 touch 过的 t-199 inProgress、旧 sessionPlan、旧 diff/plan）
        const storeBefore = liveStoreMod.putLiveThreadStore(
          scope,
          threadId,
          {
            thread: { id: threadId, status: { type: "active" }, activeTurnId: "t-199" },
            turns: new Map([
              ["t-198", makeSimpleTurn("t-198", { turnSeq: 198 })],
              [
                "t-199",
                {
                  id: "t-199",
                  turnSeq: 199,
                  status: "inProgress",
                  _nativeUserId: "nu-199",
                  itemsComplete: true,
                  diff: "+旧liveStore_diff",
                  plan: [{ step: "旧liveStore_plan", status: "in_progress" }],
                  items: [
                    { id: "u-199", type: "userMessage", status: "completed", text: "问题199" },
                    { id: "a-199", type: "agentMessage", status: "inProgress", text: "旧半截输出" },
                  ],
                },
              ],
            ]),
            sessionPlan: [{ step: "旧liveStore_sessionPlan", status: "in_progress" }],
            syncState: "live",
            hydrated: true,
          },
          {
            touchTurns: ["t-199"],
            touchItems: ["t-199:a-199"],
            touchFields: ["$session:plan", "t-199:diff", "t-199:plan"],
          },
        );

        const det = await h.pane.jumpToTurn({ turnId: "t-50" });
        assert.equal(det.ok, true);
        assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);

        // 发起 returnToLiveTail 挂起
        const retPromise = h.pane.returnToLiveTail();
        await Promise.resolve();
        assert.equal(typeof resolveHistory, "function");

        // 挂起期间兄弟面板常规 syncLiveStore -> putLiveThreadStore 生成新对象 storeMid（无新 touch）
        const storeMid = liveStoreMod.putLiveThreadStore(scope, threadId, {
          thread: storeBefore.thread,
          turns: new Map(storeBefore.turns),
          sessionPlan: storeBefore.sessionPlan,
          syncState: "live",
          hydrated: true,
        });
        assert.notEqual(storeMid, storeBefore);
        assert.equal(storeMid.touchEpoch, storeBefore.touchEpoch);
        assert.equal(storeMid.touchRevision, storeBefore.touchRevision);

        // 服务端返回权威 completed 终态 + 最新 sessionPlan + 最新 diff/plan
        resolveHistory({
          data: [
            {
              id: "t-199",
              turnSeq: 199,
              status: "completed",
              _nativeUserId: "nu-199",
              itemsComplete: true,
              diff: "+服务端最新diff",
              plan: [{ step: "服务端最新plan", status: "completed" }],
              items: [
                { id: "u-199", type: "userMessage", status: "completed", text: "问题199" },
                { id: "a-199", type: "agentMessage", status: "completed", text: "服务端权威完成正文" },
              ],
            },
            makeSimpleTurn("t-198", { turnSeq: 198 }),
          ],
          turnIds: Array.from({ length: 200 }, (_, i) => `t-${i}`),
          sessionPlan: [{ step: "服务端最新sessionPlan", status: "completed" }],
          nextCursor: "198",
        });
        const ret = await retPromise;
        assert.equal(ret.ok, true);
        assert.equal(ret.mode, WINDOW_MODES.LIVE_TAIL);
        const t199 = h.pane.state.turns.get("t-199");
        assert.equal(t199?.status, "completed", "兄弟面板无新 touch 替换对象引用不得导致服务端 completed 终态被旧 inProgress 锁死");
        assert.equal(t199?.items?.find(it => it.id === "a-199")?.text, "服务端权威完成正文");
        assert.equal(t199?.diff, "+服务端最新diff", "兄弟面板无新 touch 替换对象引用不得用旧 diff 倒覆服务端最新 diff");
        assert.deepEqual(t199?.plan, [{ step: "服务端最新plan", status: "completed" }]);
        assert.deepEqual(
          h.pane.state.sessionPlan,
          [{ step: "服务端最新sessionPlan", status: "completed" }],
          "兄弟面板无新 touch 替换对象引用不得用旧 sessionPlan 倒覆服务端最新 sessionPlan",
        );

        // 附加验证：resetTouches: true 必须分配新 touchEpoch 谱系
        const storeReset = liveStoreMod.putLiveThreadStore(
          scope,
          threadId,
          {
            thread: storeMid.thread,
            turns: new Map(storeMid.turns),
            syncState: "live",
            hydrated: true,
          },
          { resetTouches: true },
        );
        assert.ok(storeReset.touchEpoch > storeMid.touchEpoch, "resetTouches: true 必须递增分配新的 touchEpoch 谱系");
      },
    );
  }
});

// ---------------------------------------------------------------------------
// ARCH-004 Round 1 架构与代码修复全面回归测试
// ---------------------------------------------------------------------------

test("回归 [ARCH-004 R1 / 项 1 & 7a 端到端]：conversation-pane 受控导航滚动距底 <= 24px 零误 reengage/已读，虚拟拖扫同步估算且零远程请求", async () => {
  const threadId = "claude:r1-nav-scroll-e2e";
  await withWindowedPipelineHarness(
    {
      threadId,
      turnOffsetHeight: 120,
      clientHeight: 400,
      useRealScrollFollow: true,
    },
    async h => {
      const turns40 = new Map(Array.from({ length: 40 }, (_, i) => [`t-${i}`, makeSimpleTurn(`t-${i}`, { turnSeq: i })]));
      h.pane.setFollowMessages(false);
      h.pane.setTurns(turns40);
      h.messagesEl.scrollHeight = 40 * 120; // 4800, maxScrollTop = 4400
      h.messagesEl.scrollTop = 4000;
      h.pane.renderMessages(true);
      assert.equal(h.pane.state.followMessages, false);
      assert.equal(h.markReadCalls.length, 0);

      // 模拟平滑 scrollTo：记录目标并不立即落地，由后续多帧 scroll 事件模拟浏览器平滑动画逼近距底 10px（<= 24px）
      const scrollToCalls = [];
      h.messagesEl.scrollTo = opts => {
        scrollToCalls.push(opts);
        if (opts?.behavior !== "smooth") {
          h.messagesEl.scrollTop = opts.top;
        }
      };

      // 1) 平滑导航至 maxScrollTop - 10 = 4390（距底 10px <= 24px）
      assert.equal(h.pane.performNavigationScroll({ top: 4390, behavior: "smooth", smooth: true, reason: "click" }), true);
      assert.equal(scrollToCalls.at(-1)?.behavior, "smooth");
      for (const frameTop of [4150, 4300, 4380, 4390]) {
        h.messagesEl.scrollTop = frameTop;
        h.messagesEl.dispatchEvent({ type: "scroll" });
      }
      assert.equal(h.pane.state.followMessages, false, "LIVE_TAIL 非跟随态下 smooth 导航至距底 <= 24px 绝不得误触发 reengage");
      assert.equal(h.markReadCalls.length, 0, "LIVE_TAIL 非跟随态下导航至距底 <= 24px 绝不得误触发 markVisibleThreadRead");

      // 2) 拖扫（Scrub）命中本地已加载但 DOM 已被虚拟卸载的早期轮次 t-2：同步滚动估算偏移并 rAF 挂载，严禁发 readTurnsAround
      assert.equal(h.pane.getRenderedTurnNode("t-2"), null, "滚在底部时早期轮次 t-2 应处于虚拟卸载状态");
      assert.equal(h.pane.scrollToVirtualTurn({ turnId: "t-2" }), true, "scrollToVirtualTurn 必须成功定位虚拟卸载的本地轮次");
      assert.equal(h.turnsAroundCalls.length, 0, "虚拟拖扫严禁触发远程 readTurnsAround");
      assert.ok(h.messagesEl.scrollTop < 1000, `应按估算偏移滚回顶部附近（实得 ${h.messagesEl.scrollTop}）`);
      h.flushRaf();
      assert.ok(h.pane.getRenderedTurnNode("t-2"), "rAF 窗口同步后目标轮次 t-2 应成功挂载到 DOM");

      // 3) 再次滚回近底并由用户主动向下滚轮：立即恢复 follow=true 并上报已读
      assert.equal(h.pane.performNavigationScroll({ top: 4392, behavior: "auto", smooth: false, reason: "click" }), true);
      h.messagesEl.dispatchEvent({ type: "scroll" });
      assert.equal(h.pane.state.followMessages, false);
      assert.equal(h.markReadCalls.length, 0);

      h.messagesEl.dispatchEvent({
        type: "wheel",
        deltaY: 80,
        deltaX: 0,
        deltaMode: 0,
        target: h.messagesEl,
        defaultPrevented: false,
      });
      assert.equal(h.pane.state.followMessages, true, "用户主动向下滚轮必须恢复贴底跟随");
      assert.equal(h.markReadCalls.length, 1, "仅在用户主动回底后才允许上报已读");
    },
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

test("回归 [ARCH-004 R1 / 项 4（ARCH-005 交叉承接）]：history-view 真实透传完整能力上下文给 describeMessageObject，杜绝旧大布尔架空", async () => {
  const observed = [];
  await withHarnessMocks(
    {
      "ui/popup.js": { activePopup: null, closePopup: noop, togglePopup: noop },
    },
    async maLoader => {
      const realMessageActions = await maLoader.importModule("features/messages/message-actions.js");
      await withWindowedPipelineHarness(
        {
          threadId: "codex-r1-arch005",
          turnOffsetHeight: 120,
          clientHeight: 500,
          extraMocks: {
            "features/messages/message-actions.js": {
              renderMessageActions: (rootNode, item, options, callbacks) => {
                const state = realMessageActions.messageActionState({ item, ...options });
                observed.push({ itemId: item.id, options, state });
                return realMessageActions.renderMessageActions(rootNode, item, options, callbacks);
              },
            },
            "features/conversation/fork.js": {
              forkAvailable: () => true,
              forkThread: asyncNoop,
            },
            "features/session/capabilities.js": {
              claudeThreadId: () => false,
              antigravityThreadId: () => false,
              normalizeRelatedView: v => v,
              privateInputScope: () => "scope-win",
              subagentsEnabled: () => false,
              threadForkAllowed: () => true,
              threadForkHistoryAllowed: () => true,
            },
          },
        },
        async h => {
          const turn = {
            id: "turn-arch005-1",
            status: "completed",
            items: [
              {
                id: "u-arch005-1",
                type: "userMessage",
                status: "completed",
                text: "你好",
                messageMetadata: { editable: true, sentAtMs: 1700000000000 },
              },
              { id: "a-arch005-1", type: "agentMessage", status: "completed", text: "收到", messageMetadata: { sentAtMs: 1700000001000 } },
            ],
          };
          h.pane.setTurns(new Map([[turn.id, turn]]));

          // 1) 正向：空闲健康主会话，透传完整上下文且 canEdit / canFork 均开放
          h.pane.setThread({
            id: "codex-r1-arch005",
            backend: "codex",
            capabilities: { messageEdit: true, forkThread: true, forkHistory: true },
            requests: [],
          });
          observed.length = 0;
          h.pane.renderMessages(true);
          const userOk = observed.find(entry => entry.itemId === "u-arch005-1");
          const agentOk = observed.find(entry => entry.itemId === "a-arch005-1");
          assert.ok(userOk && agentOk);
          assert.equal(userOk.options.backend, "codex");
          assert.equal(userOk.options.capabilities?.fork, true);
          assert.equal(userOk.options.connected, true);
          assert.equal(userOk.options.isSideThread, false);
          assert.equal(userOk.options.isSubagent, false);
          assert.equal(userOk.options.hasPendingRequests, false);
          assert.equal(userOk.options.compacting, false);
          assert.equal(userOk.options.busy, false);
          assert.equal(userOk.options.stopping, false);
          assert.equal(userOk.options.pending, false);
          assert.equal(userOk.options.editingMessage, false);
          assert.equal(userOk.options.editingQueuedMessage, false);
          assert.equal(userOk.state.canEdit, true, "健康主会话末条用户消息应允许编辑");
          assert.equal(agentOk.state.canFork, true, "健康主会话已结束回复应允许分支");
          assert.equal(agentOk.state.forkDisabled, false);

          // 2) 负向：存在待处理审批请求（hasPendingRequests: true）——即使 editSupported=true，也由 describeMessageObject 真实上下文拦下 canEdit
          h.pane.setThread({
            id: "codex-r1-arch005",
            backend: "codex",
            capabilities: { messageEdit: true, forkThread: true, forkHistory: true },
            requests: [{ id: "req-1", method: "approval" }],
          });
          observed.length = 0;
          h.pane.renderMessages(true);
          const userWithReq = observed.find(entry => entry.itemId === "u-arch005-1");
          assert.equal(userWithReq.options.hasPendingRequests, true);
          assert.equal(userWithReq.options.editSupported, true, "editSupported 仅表达后端/面板级支持，不再掩盖运行态明细");
          assert.equal(userWithReq.state.canEdit, false, "describeMessageObject 须依据真实透传的 hasPendingRequests 禁用编辑");

          // 3) 负向：busy=true 时由真实透传上下文禁用编辑与分支
          h.pane.setThread({
            id: "codex-r1-arch005",
            backend: "codex",
            capabilities: { messageEdit: true, forkThread: true, forkHistory: true },
            requests: [],
          });
          h.stateMod.setBusy(true);
          observed.length = 0;
          h.pane.renderMessages(true);
          const userBusy = observed.find(entry => entry.itemId === "u-arch005-1");
          const agentBusy = observed.find(entry => entry.itemId === "a-arch005-1");
          assert.equal(userBusy.options.busy, true);
          assert.equal(userBusy.state.canEdit, false, "busy=true 时 describeMessageObject 须禁用编辑");
          assert.equal(agentBusy.state.forkDisabled, true, "busy=true 时 forkDisabled 须为 true");
          h.stateMod.setBusy(false);

          // 4) 负向：侧边会话 viewKind="side" 时由真实透传的 isSideThread=true 拦截编辑与分支
          h.pane.setThread({
            id: "codex-r1-arch005",
            backend: "codex",
            viewKind: "side",
            capabilities: { messageEdit: true, forkThread: true, forkHistory: true },
            requests: [],
          });
          observed.length = 0;
          h.pane.renderMessages(true);
          const userSide = observed.find(entry => entry.itemId === "u-arch005-1");
          const agentSide = observed.find(entry => entry.itemId === "a-arch005-1");
          assert.equal(userSide.options.isSideThread, true);
          assert.equal(userSide.state.canEdit, false, "侧边会话须由 describeMessageObject 禁用编辑");
          assert.equal(agentSide.state.canFork, false, "侧边会话须由 describeMessageObject 隐藏分支");
        },
      );
    },
  );
});

test("回归 [ARCH-004 R1 / 项 5]：deferOutput turnId 透传 + (threadId, blobId) 去重 + 虚拟卸载重挂载回填加载禁用态 + truncated 展示兼容", async () => {
  let resolveHydrate = null;
  let apiRequestCount = 0;
  await withHydratePipelineHarness(
    async (_threadId, blobId) => {
      apiRequestCount += 1;
      return new Promise(resolve => {
        resolveHydrate = () => resolve({ ok: true, blobId, content: "HYDRATED_DEDUP_FULL_OUTPUT" });
      });
    },
    async h => {
      const toolOutputMod = await h.loader.importModule("features/messages/tool-output.js");
      const deferredItem = {
        id: "cmd-dedup-1",
        type: "commandExecution",
        command: "cargo test",
        status: "completed",
        aggregatedOutput: {
          deferred: true,
          blobId: "blob-dedup-42",
          byteLen: 128_000,
          preview: "preview head...",
        },
      };
      const turn = {
        id: "turn-dedup-01",
        status: "completed",
        items: [deferredItem],
      };
      h.pane.setTurns(new Map([[turn.id, turn]]));
      h.pane.renderMessages(true);

      // 1) 直接在 tool-output.js 挂载到带 [data-turn-id] 的容器上，验证 hydratePayload 自动透传 turnId 并触发 pane 补水
      const turnSection = h.ownerDocument.createElement("section");
      turnSection.dataset.turnId = "turn-dedup-01";
      const details1 = h.ownerDocument.createElement("details");
      details1.open = true;
      turnSection.append(details1);

      const capturedPayloads = [];
      const wrappedOnHydrate = payload => {
        capturedPayloads.push(payload);
        return h.pane.onHydrate(payload);
      };
      wrappedOnHydrate.getPendingHydration = h.pane.getPendingHydration;

      toolOutputMod.renderToolOutput(details1, deferredItem, { onHydrate: wrappedOnHydrate });
      const body1 = details1.querySelector(":scope > .tool-body");
      const btn1 = body1.children.find(c => c.tagName === "BUTTON");
      assert.ok(btn1);
      btn1.onclick();
      assert.equal(capturedPayloads.length, 1);
      assert.equal(capturedPayloads[0].turnId, "turn-dedup-01", "tool-output.js 须在 hydratePayload 中透传 turnId");
      assert.equal(capturedPayloads[0].itemId, "cmd-dedup-1");
      assert.equal(apiRequestCount, 1);
      assert.equal(btn1.disabled, true);
      assert.equal(btn1.textContent, "正在加载完整输出...");

      // 2) 模拟虚拟滚动卸载旧 details1 并重新挂载全新 details2：
      //    新挂载节点须自动查询 pane 在途状态并立刻回填禁用态与 .tool-hydrate-loading，且重复点击/并发调用绝不发第二次请求
      details1.open = false;
      toolOutputMod.renderToolOutput(details1, deferredItem, { onHydrate: wrappedOnHydrate });
      const details2 = h.ownerDocument.createElement("details");
      details2.open = true;
      turnSection.append(details2);
      toolOutputMod.renderToolOutput(details2, deferredItem, {
        onHydrate: wrappedOnHydrate,
        getPendingHydration: h.pane.getPendingHydration,
      });
      const body2 = details2.querySelector(":scope > .tool-body");
      const btn2 = body2.children.find(c => c.tagName === "BUTTON");
      assert.equal(body2.classList.contains("tool-hydrate-loading"), true, "重挂载时须立即回填 .tool-hydrate-loading 保护类");
      assert.equal(btn2.disabled, true, "重挂载时须立即回填禁用态");
      assert.equal(btn2.textContent, "正在加载完整输出...", "重挂载时须回填加载中文案");

      // 即使直接并发再次调用 pane.onHydrate 同一 (threadId, blobId)，也直接复用在途 Promise 零重复网络请求
      const dupPromise = h.pane.onHydrate({
        blobId: "blob-dedup-42",
        turnId: "turn-dedup-01",
        itemId: "cmd-dedup-1",
        item: deferredItem,
      });
      assert.equal(apiRequestCount, 1, "同一 (threadId, blobId) 在途期间严禁发出重复 /api/hydrateToolOutput 请求");

      // 完成在途补水：写回成功且重挂载节点安全清理加载态
      resolveHydrate();
      const res = await dupPromise;
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(res.hydrated, true);
      assert.equal(h.pane.state.turns.get("turn-dedup-01").items[0].aggregatedOutput, "HYDRATED_DEDUP_FULL_OUTPUT");
      assert.equal(body2.classList.contains("tool-hydrate-loading"), false);
      assert.equal(btn2.disabled, false);

      // 3) 核对 tool-output.js 对 describeToolOutputPipeline 返回的 truncated 状态展示兼容
      const truncCmdDetails = h.ownerDocument.createElement("details");
      truncCmdDetails.open = true;
      toolOutputMod.renderToolOutput(truncCmdDetails, {
        id: "cmd-trunc-1",
        type: "commandExecution",
        command: "rg foo",
        aggregatedOutput: "partial output",
        outputTruncated: true,
      });
      const truncCmdBody = truncCmdDetails.querySelector(":scope > .tool-body");
      assert.equal(truncCmdBody.dataset.outputMode, "truncated", "commandExecution 服务端截断须标注 outputMode=truncated");
      assert.match(truncCmdBody.querySelector(".command-shell-title")?.textContent || "", /输出已截取/);

      const truncGenericDetails = h.ownerDocument.createElement("details");
      truncGenericDetails.open = true;
      toolOutputMod.renderToolOutput(truncGenericDetails, {
        id: "fc-trunc-1",
        type: "fileChange",
        outputTruncated: true,
        changes: [{ path: "a.js", diff: "+line" }],
      });
      const truncGenericBody = truncGenericDetails.querySelector(":scope > .tool-body");
      assert.equal(truncGenericBody.dataset.outputMode, "truncated");
      assert.match(truncGenericBody.querySelector(".tool-result-empty")?.textContent || "", /输出已在服务端截取/);
    },
  );
});

test("回归 [ARCH-004 R1 / 项 6]：超高视口 + 极矮轮次自动修正估算高度填满首屏零空白，阶梯极端场景受单调扩张与有限熔断保护", async () => {
  // 1) 超高视口 2000px + 80 轮极矮轮次（每轮 32px，贴底跟随态）：
  //    静态 240px 估算首帧严重欠填；修正估算高度后一步补帧挂满 >= 2000px，顶部无残留空白
  await withWindowedPipelineHarness({ turnOffsetHeight: 32, clientHeight: 2000 }, async h => {
    const turns80 = new Map(Array.from({ length: 80 }, (_, i) => [`t-${i}`, makeSimpleTurn(`t-${i}`, { turnSeq: i })]));
    h.pane.setFollowMessages(true);
    h.pane.setTurns(turns80);
    h.messagesEl.scrollHeight = 80 * 240;
    h.messagesEl.scrollTop = h.messagesEl.scrollHeight;

    let renderCount = 0;
    h.pane.onTranscriptRender(() => {
      renderCount++;
    });
    h.pane.renderMessages(true);
    const firstMounted = h.messagesEl.querySelectorAll(".turn").length;
    assert.ok(firstMounted * 32 < 2000, `首帧按 240px 估算应欠填 2000px 超高视口（实挂 ${firstMounted} 轮 = ${firstMounted * 32}px）`);
    assert.equal(h.pane.windowController.estimatedTurnHeight, 32, "首帧须按实测均高修正未实测估算高度至 32px");

    for (let step = 0; step < 8; step++) h.flushRaf();
    const finalMounted = h.messagesEl.querySelectorAll(".turn").length;
    assert.ok(finalMounted * 32 >= 2000, `超高视口补帧后已挂载总高须 >= 2000px（实得 ${finalMounted} 轮 = ${finalMounted * 32}px）`);
    assert.ok(renderCount <= 3, `修正估算高度后应在极少帧内收敛（实渲染 ${renderCount} 次）`);
  });

  // 2) 对抗性超长极矮场景（200 轮 * 16px，视口 3200px，单帧 maxRenderTurns=80 最多覆盖 1280px < 3200px）：
  //    即使物理上触及 maxRenderTurns 上限仍小于视口，也必须受单调扩张 + 有限熔断保护迅速停机，绝不死循环
  await withWindowedPipelineHarness({ turnOffsetHeight: 16, clientHeight: 3200 }, async h => {
    const turns200 = new Map(Array.from({ length: 200 }, (_, i) => [`t-${i}`, makeSimpleTurn(`t-${i}`, { turnSeq: i })]));
    h.pane.setFollowMessages(true);
    h.pane.setTurns(turns200);
    h.messagesEl.scrollHeight = 200 * 240;
    h.messagesEl.scrollTop = h.messagesEl.scrollHeight;

    let renderCount = 0;
    h.pane.onTranscriptRender(() => {
      renderCount++;
    });
    h.pane.renderMessages(true);
    for (let step = 0; step < 20; step++) h.flushRaf();
    const mountedCount = h.messagesEl.querySelectorAll(".turn").length;
    assert.equal(mountedCount, 80, "应一步扩张至 maxRenderTurns=80 上限");
    assert.ok(renderCount <= 7, `触达 maxRenderTurns 后必须由单调扩张/熔断立刻停机（实渲染 ${renderCount} 次）`);
  });
});

test("回归 [ARCH-R11]：移除旧窗口字段代理后，DETACHED 显式保留 olderCursor 翻更早页且 pane-registry 直读 windowController", async () => {
  const threadId = "codex-thread-r11-detached-cursor";
  const historyPayloads = [];

  await withWindowedPipelineHarness(
    {
      threadId,
      turnOffsetHeight: 240,
      clientHeight: 400,
      apiImpl: async (path, payload) => {
        if (path === "/api/read/history") {
          historyPayloads.push(payload);
          return {
            data: [makeSimpleTurn("t-46", { turnSeq: 46 }), makeSimpleTurn("t-45", { turnSeq: 45 })],
            nextCursor: "opaque-detached-45",
          };
        }
        return {};
      },
      readTurnsAroundImpl: async () => ({
        ok: true,
        threadId,
        anchorTurnSeq: 50,
        olderCursor: "opaque-detached-47",
        turns: Array.from({ length: 7 }, (_, i) => {
          const seq = 47 + i;
          return { turnSeq: seq, turnId: `t-${seq}`, payload: makeSimpleTurn(`t-${seq}`, { turnSeq: seq }) };
        }),
        hasOlder: true,
        hasNewer: true,
        totalTurns: 200,
      }),
    },
    async h => {
      const winMod = await h.loader.importModule("features/conversation/windowed-transcript.js");
      const regMod = await h.loader.importModule("core/pane-registry.js");
      assert.equal("bindWindowStateAccessors" in winMod, false, "bindWindowStateAccessors 必须已从 windowed-transcript.js 删除");
      for (const removedField of ["history" + "Cursor", "window" + "HasOlder", "window" + "HasNewer", "window" + "TotalTurns"]) {
        assert.equal(Object.hasOwn(h.pane.state, removedField), false, `pane.state 不得再定义旧代理字段 ${removedField}`);
      }

      h.pane.setTurns(new Map([["t-199", makeSimpleTurn("t-199", { turnSeq: 199 })]]));
      h.pane.setHistoryState({ cursor: "opaque-tail-199", initialized: true, checking: false });
      h.pane.renderMessages(true);
      assert.equal(
        regMod.readMainSessionState().olderCursor,
        "opaque-tail-199",
        "readMainSessionState().olderCursor 须直读 windowController",
      );

      // 1. 进入 DETACHED 窗口：显式保留 olderCursor 供上翻更早历史页使用
      const jumpRes = await h.pane.jumpToTurn({ turnId: "t-50" });
      assert.equal(jumpRes.ok, true);
      assert.equal(jumpRes.mode, "detached");
      assert.equal(h.pane.windowController.mode, WINDOW_MODES.DETACHED);
      assert.equal(h.pane.windowController.olderCursor, "opaque-detached-47", "DETACHED 必须显式保留 olderCursor");
      assert.equal(h.pane.windowController.hasOlder, true);
      assert.equal(h.pane.windowController.hasNewer, true);
      assert.equal(h.pane.windowController.totalTurns, 200);
      assert.equal(regMod.readMainSessionState().olderCursor, "opaque-detached-47");

      // 2. 在 DETACHED 模式下向上加载更早页，验证携带 opaque-detached-47 且刷新为 opaque-detached-45
      const olderRes = await h.pane.loadHistory(true);
      assert.equal(olderRes.ok, true);
      assert.equal(historyPayloads.length, 1);
      assert.equal(historyPayloads[0].cursor, "opaque-detached-47", "DETACHED 上翻必须携带 windowController.olderCursor");
      assert.equal(h.pane.windowController.olderCursor, "opaque-detached-45", "上翻返回后须同步更新 windowController.olderCursor");
      assert.equal(h.pane.state.turns.has("t-45"), true);
      assert.equal(h.pane.state.turns.has("t-46"), true);
    },
  );
});
