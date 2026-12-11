// Phase 4（ARCH-004）读模型与渲染底座纯原生 ESM 单元测试：
// 1. windowed-transcript.js 双模式窗口状态机、长短会话切片、Pin 保护、LRU 缓存、贴底坐标与 64 项稳定导航分组；
// 2. api.js 新增只读接口封装（readTurnIndex / readTurnsAround / hydrateToolOutput）与 request-scheduler.js P0 优先级；
// 3. conversation-pane.js + history-view.js + items.js + tool-output.js 端到端 deferOutput onHydrate 生产写回闭环。

import assert from "node:assert/strict";
import test from "node:test";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { classifyApiPriority, REQUEST_PRIORITY, resetRequestSchedulerForTests, runScheduledRequest } from "../assets/harness/core/request-scheduler.js";
import {
  WINDOW_MODES,
  DEFAULT_MIN_WINDOW_TURNS,
  DEFAULT_ESTIMATED_TURN_HEIGHT,
  collectSelectionPinnedTurnIds,
  computeDistanceFromBottomPx,
  createWindowedTranscriptController,
  groupNavigationEntries,
  restoreScrollTopFromBottom
} from "../assets/harness/features/conversation/windowed-transcript.js";

const noop = () => {};
const asyncNoop = async () => {};

// ---------------------------------------------------------------------------
// 轻量纯 JS DOM 节点桩（零 jsdom / 零 vm / 零外部依赖）
// ---------------------------------------------------------------------------

function createMiniClassList(el) {
  const read = () => String(el.className || "").trim().split(/\s+/).filter(Boolean);
  const write = list => { el.className = list.join(" "); };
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
    }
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
    get firstChild() { return this.childNodes[0] || null; },
    get firstElementChild() { return this.children[0] || null; },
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
        const node = typeof raw === "string" || typeof raw === "number"
          ? { nodeType: 3, nodeValue: String(raw), parentNode: null, parentElement: null }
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
      const directOnly = String(selector || "").trim().startsWith(":scope >");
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
    }
  };
  el.classList = createMiniClassList(el);
  if (text != null) el.textContent = text;
  return el;
}

function makeTextNode(text, parent) {
  const node = { nodeType: 3, nodeValue: String(text), parentNode: parent, parentElement: parent };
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
    overscanPx: 200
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
      maxHeightCacheSize: 2500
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
        viewportHeight
      });
      assert.equal(res.virtualized, true);
      assert.equal(res.totalHeightPx, expectedTotalHeight);
      assert.equal(res.topGapPx + res.renderedHeightPx + res.bottomGapPx, expectedTotalHeight,
        `total=${total} ratio=${ratio} 总高度必须精确守恒`);
      assert.equal(res.omittedBefore + res.renderedTurns.length + res.omittedAfter, total,
        `total=${total} ratio=${ratio} 轮次总数必须精确守恒`);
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
      maxRenderTurns: 30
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
    overscanPx: 400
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
    0
  );
  // 2) 容器外选区返回空集合
  assert.equal(
    collectSelectionPinnedTurnIds({ isCollapsed: false, anchorNode: outsideText, focusNode: outsideText }, container).size,
    0
  );
  // 3) 正向跨 5 轮选区（turn-2 -> turn-6），严格按文档顺序返回
  const forwardSet = collectSelectionPinnedTurnIds({ isCollapsed: false, anchorNode: turnTextNodes[2], focusNode: turnTextNodes[6] }, container);
  assert.deepEqual([...forwardSet], ["turn-2", "turn-3", "turn-4", "turn-5", "turn-6"]);

  // 4) 反向跨多轮选区（从下往上：anchor=turn-6, focus=turn-2），仍严格按文档顺序返回
  const backwardSet = collectSelectionPinnedTurnIds({ isCollapsed: false, anchorNode: turnTextNodes[6], focusNode: turnTextNodes[2] }, container);
  assert.deepEqual([...backwardSet], ["turn-2", "turn-3", "turn-4", "turn-5", "turn-6"]);

  // 5) Range 回退与容器节点偏移定位
  const rangeSet = collectSelectionPinnedTurnIds({
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => ({ startContainer: container, startOffset: 1, endContainer: container, endOffset: 3 })
  }, container);
  assert.deepEqual([...rangeSet], ["turn-1", "turn-2", "turn-3"]);
});

test("windowed-transcript: live-tail ↔ detached-window 双模式切换与 shouldAllowPruneNonContiguous 门禁", () => {
  const ctrl = createWindowedTranscriptController();
  assert.equal(ctrl.mode, WINDOW_MODES.LIVE_TAIL);
  assert.equal(ctrl.shouldAllowPruneNonContiguous(), true);
  assert.equal(ctrl.anchorTurnId, null);
  assert.equal(ctrl.hasNewer, false);

  ctrl.enterDetachedWindow({
    anchorTurnId: "t-420",
    anchorTurnSeq: 420,
    hasOlder: true,
    hasNewer: true,
    totalTurns: 1200
  });
  assert.equal(ctrl.mode, WINDOW_MODES.DETACHED);
  assert.equal(ctrl.shouldAllowPruneNonContiguous(), false, "分离窗口下严禁后台刷新裁剪非连续轮次");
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

  ctrl.returnToLiveTail({ hasOlder: true, totalTurns: 1210 });
  assert.equal(ctrl.mode, WINDOW_MODES.LIVE_TAIL);
  assert.equal(ctrl.shouldAllowPruneNonContiguous(), true);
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
    maxHeightCacheSize: 3
  });

  assert.equal(ctrl.setMeasuredHeight("t-bad", 0), false);
  assert.equal(ctrl.setMeasuredHeight("t-bad2", -50), false);
  assert.equal(ctrl.setMeasuredHeight("t-bad3", Number.NaN), false);
  assert.equal(ctrl.heightByTurnId.size, 0);

  ctrl.recordMeasuredHeights([["t-1", 110], ["t-2", 220], ["t-3", 330]]);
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

  const makeEntries = n => Array.from({ length: n }, (_, i) => ({
    turnSeq: i,
    turnId: `turn-id-${i}`,
    preview: `问题 ${i}`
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
  const entries1005 = [...entries1000, ...Array.from({ length: 5 }, (_, k) => ({
    turnSeq: 1000 + k,
    turnId: `turn-id-${1000 + k}`,
    preview: `新增 ${k}`
  }))];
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
    const holdAux = () => runScheduledRequest({
      priority: REQUEST_PRIORITY.P2,
      run: async (_sig, acquireSlot) => {
        const release = await acquireSlot();
        releases.push(release);
        return "held";
      }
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
      }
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
    body: { ok: true, via: "ws", action, body }
  });
  let httpHandler = async (path, init) => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => ({ ok: true, via: "http", path, body: JSON.parse(init.body) })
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
        validateRemoteReceipt: v => v
      },
      "diagnostics.js": { receiveDiagnosticRequest: noop },
      "pwa.js": { beginPwaForegroundWork: () => noop },
      "core/actions.js": { requireAuthentication: noop },
      "core/state.js": { session: { device: { id: "dev-1", createdAtMs: 12345 } } },
      "features/session/capabilities.js": { threadActionReadOnly: () => false },
      "features/session/connection-state.js": {
        currentChannelMeasurements: () => [],
        markMessageChannelUnavailable: noop
      },
      "features/sidebar/deletion-state.js": {
        threadDeleted: () => false,
        threadDeletionLocked: () => false
      }
    },
    async loader => {
      const apiMod = await loader.importModule("features/api.js");
      const { readTurnIndex, readTurnsAround, hydrateToolOutput } = apiMod;

      // 1) 参数校验拒绝
      await assert.rejects(() => readTurnIndex(""), err => err.code === 400 && err.notSubmitted === true);
      await assert.rejects(() => readTurnsAround("th-1", {}), err => err.code === 400 && err.notSubmitted === true);
      await assert.rejects(() => hydrateToolOutput("th-1", "   "), err => err.code === 400 && err.notSubmitted === true);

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
        body: { ok: false, message: `${action} missing`, threadId: body.threadId }
      });
      const expectedScope = JSON.stringify(["dev-1", 12345]);
      for (const invoke of [
        () => readTurnIndex("th-err-1"),
        () => readTurnsAround("th-err-2", { turnId: "t-9" }),
        () => hydrateToolOutput("th-err-3", "blob-404")
      ]) {
        await assert.rejects(invoke, err => {
          assert.equal(err.code, 404);
          assert.equal(err.readThreadScope, expectedScope);
          assert.match(err.readThreadId, /^th-err-[123]$/);
          return true;
        });
      }
    }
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
    removeEventListener: noop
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
        videoPreviewMarkup: () => ""
      },
      "background-tasks.js": { visibleTaskTurn: t => t },
      "channels.js": { prepareRemoteTunnelAccess: asyncNoop },
      "display-labels.js": { formatReasoningEffortLabel: v => String(v || "") },
      "markdown.js": {
        clearScrollShrinkBuffer: noop,
        createWidthScrollAnchor: () => ({
          noteProgrammaticScroll: noop,
          scheduleRefresh: noop,
          dispose: noop
        }),
        decayScrollShrinkBufferOnUserScroll: noop,
        getScrollShrinkBufferPx: () => 0,
        noteScrollShrinkBaseline: () => null,
        settleScrollAfterContentChange: () => false,
        stripGoalSentinelForDisplay: v => String(v || ""),
        withStableMessageLayout: (_root, fn) => fn?.()
      },
      "message-actions.js": { renderMessageActions: noop },
      "session-status.js": { sessionStatusPresentation: () => ({ label: "", tone: "" }) },
      "ui/button.js": { createButton: createUiButton },
      "ui/clipboard.js": { copyText: asyncNoop },
      "ui/dom.js": {
        $: (selector, root) => root?.querySelector?.(selector) || null,
        button: uiButton,
        element: makeNode
      },
      "ui/icons.js": { icon: name => makeNode("span", `ui-icon icon-${name}`) },
      "ui/notice.js": { notice: noop },
      "ui/scroll-follow.js": {
        attachDelegatedScrollFollow: () => ({ clearTouch: noop, dispose: noop }),
        createAutoFollowScroller: (_el, { initialFollow = true } = {}) => {
          const tracker = {
            follow: initialFollow,
            lastTop: 0,
            syncTop(v) { this.lastTop = v || 0; },
            setFollow(v) { this.follow = Boolean(v); },
            reset({ follow = true, scrollTop = 0 } = {}) {
              this.follow = Boolean(follow);
              this.lastTop = scrollTop || 0;
            },
            scrollToBottom: noop,
            handleExternalUserScroll: noop,
            recheckAtBottom: () => false,
            dispose: noop
          };
          return tracker;
        },
        initTrackedScroll: noop,
        isElementLayoutVisible: () => true,
        markTrackedScrollersHiddenIn: noop,
        restoreTrackedScrollPosition: noop,
        restoreTrackedScrollersIn: noop,
        withTrackedScrollUpdate: (_el, fn) => fn?.()
      },
      "ui/state-block.js": {
        createStateBlock: ({ title = "" } = {}) => ({ root: makeNode("div", "ui-state-block", title) }),
        syncExclusiveEmptyStage: noop
      },
      "core/overlay-coordinator.js": { getOpenOverlaySnapshot: () => [] },
      "core/stores.js": {
        readCache: { get: async () => null, remove: asyncNoop },
        transcriptCache: { get: () => null, remove: noop, takeView: () => null }
      },
      "features/api.js": {
        api: asyncNoop,
        hydrateToolOutput: async (threadId, blobId, opts) => {
          hydrateCalls.push({ threadId, blobId, opts });
          return hydrateImpl(threadId, blobId, opts);
        }
      },
      "features/approval-state.js": {
        blockingRequestState: () => ({ generation: 0 }),
        replaceAsyncQuestions: noop,
        replaceBlockingRequests: noop
      },
      "features/composer/file-mentions.js": { isMentionOwnedByInlineFileMentions: () => false },
      "features/composer/options-state.js": { setSelectedEffort: noop, setSelectedModel: noop },
      "features/composer/prompt-editor.js": { resizeEditorInput: noop },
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
        }
      },
      "features/conversation/pending-state.js": { pending: null },
      "features/conversation/receipt-context.js": { beginReceiptActivity: noop, syncReceiptNotices: noop },
      "features/conversation/selection-state.js": {
        relatedReturnTranscript: null,
        setRelatedReturnTranscript: noop,
        welcomeNode: () => makeNode("div", "welcome")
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
              loaderRef.liveStoreMod.putLiveThreadStore(scope, tid, {
                thread: state.thread,
                turns: loaderRef.liveStoreMod.cloneTurnsMap(state.turns),
                followMessages: state.followMessages
              }, { protectedThreadId: tid, touchTurns, touchItems });
            }
          };
        }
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
        unregisterStreamPacerListener: noop
      },
      "features/conversation/task-plan-scroll.js": {
        mountTaskPlanScroll: () => ({ dispose: noop }),
        taskPlanScrollHandled: () => false
      },
      "features/conversation/transcript-events.js": {
        compactionAfterTurn: () => false,
        replaceTranscriptEvents: noop,
        transcriptEventTypes: new Set()
      },
      "features/conversation/turn-error.js": {
        appendLinkedText: (el, text) => { el.textContent = text; },
        computeRetryChainState: () => ({ suppressedErrorTurnIds: new Set(), hiddenTurnIds: new Set(), continuationTurnIds: new Set() }),
        nativeTurnErrorTexts: () => [],
        renderActivityErrorItem: () => makeNode("div", "activity-error"),
        renderTurnErrorNotice: () => makeNode("div", "turn-error-notice"),
        turnErrorSignature: () => ""
      },
      "features/goal/state.js": { syncGoalLiveTimer: noop },
      "features/local-files.js": { localFileReferenceActions: () => ({}) },
      "features/messages/activity-state.js": {
        activityPresentation: () => ({ live: false }),
        claudeTurnAwaitingStart: () => false,
        finalMessageIndex: turn => (turn?.items || []).findLastIndex(it => it.type === "agentMessage"),
        registerActivityMap: noop,
        syncActivityTimer: noop,
        unregisterActivityMap: noop
      },
      "features/messages/activity.js": {
        renderActivity: (turn, work, _live, _collapsible, renderMessage) => {
          const box = makeNode("div", "activity-group");
          box.dataset.activityKey = `${turn.id}:act`;
          for (const item of work) box.append(renderMessage(item, true));
          return box;
        }
      },
      "features/messages/edited-files.js": { renderEditedFiles: () => null },
      "features/messages/item-presentation.js": {
        genericToolPresentation: item => ({ icon: "tool", description: item?.tool || "工具" }),
        reasoningPreviewText: () => "",
        reconcileChildren(parent, list) { parent.replaceChildren(...list); },
        renderTranscriptEvent: () => makeNode("div"),
        transcriptModelName: () => ""
      },
      "features/messages/media-state.js": {
        abortMessageImageRefreshes: noop,
        itemMediaReadVersion: () => 0,
        markdownRenderVersion: 0,
        scheduleMermaidBlocks: noop
      },
      "features/messages/media.js": {
        messageImage: () => null,
        renderImageViewItem: () => makeNode("div"),
        resolvePendingFileReferencesInRoot: noop,
        setMarkdown: (el, text) => { el.textContent = String(text || ""); }
      },
      "features/messages/message-edit.js": {
        abortIdleMessageEdit: noop,
        beginMessageEdit: noop,
        editingMessage: null,
        isLocalMessageEditInFlight: () => false,
        updateMessageEditor: noop
      },
      "features/messages/question-reply.js": {
        claudeQuestionReplies: () => null,
        renderClaudeQuestionReply: () => makeNode("div"),
        renderQuestionReplyPairs: noop
      },
      "features/messages/subagents.js": {
        isSubagentItem: () => false,
        renderSubagentItem: () => makeNode("div"),
        subagentTool: () => null
      },
      "features/messages/tool-info.js": {
        commandText: item => item?.command || "echo test",
        renderSkillReadItem: () => makeNode("div"),
        skillReadInfo: () => null,
        toolResultParts: () => []
      },
      "features/messages/user-content.js": {
        loadMessageSkillChoices: asyncNoop,
        markVisibleThreadRead: asyncNoop,
        messageCopyText: item => item?.text || "",
        textContent: item => item?.text || "",
        userDisplayContent: item => ({ text: item?.text || "" }),
        userMessageHasSkills: () => false,
        userMessageSkillOptions: () => ({})
      },
      "features/queue/sent-display.js": {
        reconcileSentMessageDisplays: () => false,
        sentMessageDisplayFor: () => null,
        withSentMessageDisplays: turns => turns
      },
      "features/queue/state.js": { editingQueuedMessage: null },
      "features/quotes/model.js": {
        isMentionOwnedByWorkspaceQuotes: () => false,
        splitQuotesByPlacement: refs => ({ topQuotes: refs, inlineQuotes: [] })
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
        threadReadOnly: () => false
      },
      "features/session/related-state.js": {
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        setRelatedSessionView: noop
      },
      "features/session/related.js": { syncRelatedSessionLayout: noop },
      "features/session/side-panel.js": {
        releasePaneSidePresence: noop,
        syncPaneSidePresence: noop
      },
      "features/session/thread-cache.js": { currentThreadDisplay: () => null, readScope: null },
      "features/shell-state.js": { messagesWidthAnchor: null },
      "features/sidebar/list-state.js": { sidebarAttentionState: () => "idle" }
    },
    async loader => {
      const [stateMod, actionsMod, liveStoreMod, itemsMod, paneMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("core/actions.js"),
        loader.importModule("features/conversation/live-store.js"),
        loader.importModule("features/messages/items.js"),
        loader.importModule("features/conversation/conversation-pane.js")
      ]);
      loaderRef = { stateMod, actionsMod, liveStoreMod, itemsMod, paneMod };
      stateMod.setSession({ device: { id: "dev-hydrate", createdAtMs: 1 }, readOnly: false });
      stateMod.setConnected(true);
      actionsMod.registerActions({
        renderItem: (...args) => itemsMod.renderItem(...args),
        selectThread: asyncNoop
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
        attachElements: { root: rootEl, messagesShell, messages: messagesEl }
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
          messagesEl,
          liveStoreMod,
          hydrateCalls,
          flushRaf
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
        }
      }
    }
  );
  return loader;
}

test("deferOutput onHydrate 生产写回闭环：单字段 commandExecution + 多字段 fileChange + 切会话竞态丢弃 + 失败重试", async () => {
  // ---- 场景 1：单字段 commandExecution.aggregatedOutput ----
  {
    const blobContent = "FULL_STDOUT_LINE_1\nFULL_STDOUT_LINE_2\n完成";
    let resolveHydrate = null;
    await withHydratePipelineHarness(async (_threadId, blobId) => new Promise(resolve => {
      resolveHydrate = () => resolve({ ok: true, blobId, content: blobContent });
    }), async h => {
      const originalItem = {
        id: "cmd-1",
        type: "commandExecution",
        status: "completed",
        command: "npm test",
        aggregatedOutput: {
          deferred: true,
          blobId: "blob-cmd-1",
          byteLen: 128_000,
          preview: "preview head..."
        }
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
      assert.equal(live?.turns?.get("turn:colon:1")?.items?.[0]?.aggregatedOutput, blobContent,
        "补水结果须同步落入 liveStore");

      // 原位复用同一个 <details> 且仍保持展开，展示完整输出并保持滚动锚点稳定
      assert.strictEqual(h.messagesEl.querySelector("details"), details);
      assert.equal(details.open, true);
      const hydratedBody = details.querySelector(":scope > .tool-body");
      assert.notEqual(hydratedBody?.dataset?.outputMode, "deferred");
      assert.match(hydratedBody.textContent, /FULL_STDOUT_LINE_1/);
      assert.equal(h.messagesEl.scrollTop, prevScrollTop);
    });
  }

  // ---- 场景 2：多字段 fileChange.changes[i].diff / patch 并发补水 ----
  {
    const blobs = new Map([
      ["blob-diff-0", "@@ -1 +1 @@\n-oldA\n+newA"],
      ["blob-patch-1", "@@ -10 +10 @@\n-oldB\n+newB"]
    ]);
    await withHydratePipelineHarness(async (_threadId, blobId) => ({
      ok: true,
      blobId,
      content: blobs.get(blobId)
    }), async h => {
      const originalChange0 = {
        path: "src/a.js",
        diff: { deferred: true, blobId: "blob-diff-0", byteLen: 64_000, preview: "diff-a preview" }
      };
      const originalChange1 = {
        path: "src/b.js",
        patch: { deferred: true, blobId: "blob-patch-1", byteLen: 48_000, preview: "patch-b preview" }
      };
      const originalItem = {
        id: "fc-1",
        type: "fileChange",
        status: "completed",
        changes: [originalChange0, originalChange1]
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
    });
  }

  // ---- 场景 3：切会话竞态丢弃（bindingEpoch + threadId 变化） ----
  {
    let resolveLate = null;
    await withHydratePipelineHarness(async (_threadId, blobId) => new Promise(resolve => {
      resolveLate = () => resolve({ ok: true, blobId, content: "STALE_SESSION_A_CONTENT" });
    }), async h => {
      const itemA = {
        id: "cmd-race",
        type: "commandExecution",
        status: "completed",
        command: "ls",
        output: { deferred: true, blobId: "blob-race", byteLen: 32_000, preview: "head" }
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
        output: { deferred: true, blobId: "blob-b", byteLen: 16_000, preview: "b-head" }
      };
      h.pane.setTurns(new Map([["turn-race", { id: "turn-race", status: "completed", items: [itemB] }]]));
      const versionBeforeResolve = h.pane.state.messageVersion;

      resolveLate();
      await new Promise(r => setTimeout(r, 0));
      h.flushRaf();

      assert.strictEqual(h.pane.state.turns.get("turn-race").items[0], itemB, "会话 A 过期回包绝不能污染会话 B");
      assert.equal(h.pane.state.messageVersion, versionBeforeResolve);
    });
  }

  // ---- 场景 4：服务端失败透传展示错误重试条，重试后恢复成功 ----
  {
    let shouldFail = true;
    await withHydratePipelineHarness(async (_threadId, blobId) => {
      if (shouldFail) throw new Error("延迟输出文件暂时不可读");
      return { ok: true, blobId, content: "RETRY_SUCCEEDED_CONTENT" };
    }, async h => {
      const item = {
        id: "cmd-retry",
        type: "commandExecution",
        status: "completed",
        command: "cargo check",
        aggregatedOutput: { deferred: true, blobId: "blob-retry", byteLen: 50_000, preview: "err preview" }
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
    });
  }
});
