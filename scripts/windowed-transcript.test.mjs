// Phase 4（ARCH-004）读模型与协议核心纯原生 ESM 单元测试（原样恢复自 6072e9be6，仅调整 TS 模块路径与加载器）：
// 1. windowed-transcript.ts 双模式窗口状态机、长短会话切片、Pin 保护、LRU 缓存、贴底坐标与 64 项稳定导航分组；
// 2. api.ts 新增只读接口封装（readTurnIndex / readTurnsAround / hydrateToolOutput）与 request-scheduler.js P0 优先级；
// 3. 回归 [ARCH-004 R1 / 项 2 纯算法]：groupNavigationEntries 字段变更引用隔离。
// 注：原基线中依赖已删除旧 Vanilla DOM 视图（conversation-pane.js / history-view.js / items.js / tool-output.js）的 25 个集成用例已记录于 temp/protocol-migration-report.md。

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { makeMockDomLinksNonEnumerable } from "./harness-test-safety.mjs";
import { ensureWorkspaceTsHooks, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";
import { abortError, readJsonOverWsOrFallback as realReadJsonOverWsOrFallback, WORKSPACE_READ_ENDPOINT_BY_PATH } from "../assets/harness/channels.js";
import { classifyApiPriority, REQUEST_PRIORITY, resetRequestSchedulerForTests, runScheduledRequest } from "../assets/harness/core/request-scheduler.js";

ensureWorkspaceTsHooks();

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const PROTOCOL_ROOT = path.join(REPO_ROOT, "apps/elves-workspace/src/protocol");
const HARNESS_ROOT = path.join(REPO_ROOT, "assets/harness");

let protocolTsHookReady = false;
function ensureProtocolTsHook() {
  if (protocolTsHookReady) return;
  protocolTsHookReady = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (specifier.startsWith("file:")) {
          const u = new URL(specifier);
          const cleanPath = fileURLToPath(u);
          if (!cleanPath.endsWith(".ts") && !cleanPath.endsWith(".js") && existsSync(cleanPath + ".ts")) {
            const nextUrl = pathToFileURL(cleanPath + ".ts");
            nextUrl.search = u.search;
            nextUrl.hash = u.hash;
            return nextResolve(nextUrl.href, context);
          }
        }
        throw err;
      }
    },
  });
}

function addDualMock(mocks, relNoExt, value) {
  mocks[relNoExt] = value;
  mocks[relNoExt + ".ts"] = value;
}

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
