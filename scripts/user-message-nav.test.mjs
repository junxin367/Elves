// OPT-012 桌面主会话用户消息导航栏单元测试（原生 ESM + withHarnessMocks，零 node:vm）：
// 覆盖显示门槛（0/1/3/4 条与 <48px vs >=48px 左留白）、零首屏阻塞空闲调度、排除未确认草稿、
// 双源合并去重与 30s TTL / 32 会话 LRU 缓存、万级 64 项密度分组与独立滚动、300ms 悬停延迟与移出取消、
// 预览已开连续切项、邻项 data-proximity 梯度、书签持久化/隔离/不冒泡/无稳定键禁用、短/长距离定位与 1400ms 高亮、
// 未加载远程定位取消信号与失败不误跳、按住拖扫不触发远程补载、Alt+↑/↓ 与 ArrowRight/Esc 键盘导航、
// 跨会话/跨授权隔离、prefers-reduced-motion 及 CSS @layer 级联规范。

import test from "node:test";
import assert from "node:assert/strict";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { clearHarnessCssCache, loadHarnessCss } from "./harness-css-helper.mjs";
import { TestElement } from "./harness-ui-state/element.mjs";
import { remoteBrowserGlobals } from "./harness-ui-state/fixtures.mjs";
import { mockModules } from "./harness-ui-state/modules.mjs";

// ---------------------------------------------------------------------------
// 轻量 DOM / Storage / FakeTimer 测试基础设施
// ---------------------------------------------------------------------------

function createMiniClassList(el) {
  const tokens = () =>
    String(el.className || "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  const write = list => {
    el.className = [...new Set(list)].join(" ");
  };
  return {
    add(...names) {
      write([...tokens(), ...names.filter(Boolean)]);
    },
    remove(...names) {
      const drop = new Set(names);
      write(tokens().filter(t => !drop.has(t)));
    },
    contains(name) {
      return tokens().includes(name);
    },
    toggle(name, force) {
      const has = tokens().includes(name);
      const next = force === undefined ? !has : Boolean(force);
      if (next) this.add(name);
      else this.remove(name);
      return next;
    },
  };
}

function createMiniStyle() {
  const map = new Map();
  return new Proxy(
    {
      setProperty(name, value) {
        map.set(String(name), String(value));
      },
      getPropertyValue(name) {
        return map.get(String(name)) || "";
      },
      removeProperty(name) {
        map.delete(String(name));
      },
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        return map.get(String(prop)) || "";
      },
      set(_target, prop, value) {
        map.set(String(prop), String(value));
        return true;
      },
    },
  );
}

function camelToKebab(name) {
  return String(name).replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
}

function kebabToCamel(name) {
  return String(name).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function simpleMatches(el, selector) {
  if (!el || el.nodeType !== 1) return false;
  const raw = String(selector || "").trim();
  if (!raw) return false;
  const stripped = raw.replace(/^:scope\s*>\s*/, "");
  if (stripped.includes(",")) {
    return stripped.split(",").some(part => simpleMatches(el, part));
  }
  const tokens = stripped.match(/(?:\.[A-Za-z0-9_-]+|\[[^\]]+\]|^[A-Za-z][A-Za-z0-9_-]*)/g);
  if (!tokens || !tokens.length) return false;
  for (const token of tokens) {
    if (token.startsWith(".")) {
      if (!el.classList.contains(token.slice(1))) return false;
    } else if (token.startsWith("[")) {
      const m = token.match(/^\[([A-Za-z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]$/);
      if (!m) return false;
      const attr = m[1];
      const expected = m[2] ?? m[3] ?? m[4];
      const actual = el.getAttribute(attr);
      if (expected === undefined) {
        if (actual == null) return false;
      } else if (actual !== expected) {
        return false;
      }
    } else if (el.tagName !== token.toUpperCase()) {
      return false;
    }
  }
  return true;
}

function createMiniDocument() {
  const docListeners = new Map();
  const doc = {
    activeElement: null,
    _elementFromPointImpl: null,
    createElement(tag) {
      return createMiniElement(tag, doc);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const evt = normalizeMiniEvent(event, doc);
      for (const fn of [...(docListeners.get(evt.type) || [])]) {
        fn(evt);
      }
      return !evt.defaultPrevented;
    },
    elementFromPoint(x, y) {
      return typeof doc._elementFromPointImpl === "function" ? doc._elementFromPointImpl(x, y) : null;
    },
    querySelector(selector) {
      return doc.body?.querySelector?.(selector) || null;
    },
    querySelectorAll(selector) {
      return doc.body?.querySelectorAll?.(selector) || [];
    },
  };
  doc.body = createMiniElement("body", doc);
  return doc;
}

function normalizeMiniEvent(raw, target) {
  const evt = {
    type: "",
    bubbles: true,
    defaultPrevented: false,
    propagationStopped: false,
    target,
    currentTarget: target,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    },
    ...raw,
  };
  if (!evt.target) evt.target = target;
  return evt;
}

function createMiniElement(tagName, ownerDocument, className = "") {
  const attrs = new Map();
  const listeners = new Map();
  const dataset = new Proxy(
    {},
    {
      get(_t, prop) {
        if (typeof prop !== "string") return undefined;
        return attrs.get(`data-${camelToKebab(prop)}`);
      },
      set(_t, prop, value) {
        if (typeof prop !== "string") return true;
        attrs.set(`data-${camelToKebab(prop)}`, String(value));
        return true;
      },
      deleteProperty(_t, prop) {
        if (typeof prop !== "string") return true;
        attrs.delete(`data-${camelToKebab(prop)}`);
        return true;
      },
      has(_t, prop) {
        if (typeof prop !== "string") return false;
        return attrs.has(`data-${camelToKebab(prop)}`);
      },
    },
  );

  const el = {
    nodeType: 1,
    tagName: String(tagName || "DIV").toUpperCase(),
    ownerDocument,
    parentNode: null,
    parentElement: null,
    children: [],
    childNodes: [],
    className: String(className || ""),
    style: createMiniStyle(),
    dataset,
    hidden: false,
    disabled: false,
    type: "",
    title: "",
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    offsetTop: 0,
    _rect: { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 },
    _text: "",
    _innerHTML: "",
    _capturedPointerId: null,
    _scrollCalls: [],
    get textContent() {
      if (this.children.length === 0 && this.childNodes.length === 0) return this._text;
      return this.childNodes.map(n => (n.nodeType === 3 ? n.nodeValue : n.textContent)).join("");
    },
    set textContent(val) {
      this._text = String(val ?? "");
      this.children = [];
      this.childNodes = [];
    },
    get innerHTML() {
      return this._innerHTML;
    },
    set innerHTML(val) {
      this._innerHTML = String(val ?? "");
    },
    setAttribute(name, value) {
      const key = String(name);
      const str = String(value);
      attrs.set(key, str);
      if (key === "class") this.className = str;
      if (key === "disabled") this.disabled = true;
      if (key.startsWith("data-")) {
        // 已同步至 attrs Map
        void kebabToCamel(key.slice(5));
      }
    },
    getAttribute(name) {
      const key = String(name);
      if (key === "class") return this.className;
      return attrs.has(key) ? attrs.get(key) : null;
    },
    removeAttribute(name) {
      const key = String(name);
      attrs.delete(key);
      if (key === "disabled") this.disabled = false;
    },
    hasAttribute(name) {
      return attrs.has(String(name));
    },
    getBoundingClientRect() {
      return typeof this._getRect === "function" ? this._getRect() : this._rect;
    },
    scrollTo(arg1, arg2) {
      const opts =
        typeof arg1 === "object" && arg1 !== null
          ? { top: Number(arg1.top ?? this.scrollTop), behavior: arg1.behavior || "auto" }
          : { top: Number(arg2 ?? this.scrollTop), behavior: "auto" };
      this._scrollCalls.push(opts);
      this.scrollTop = opts.top;
    },
    setPointerCapture(pid) {
      this._capturedPointerId = pid;
    },
    releasePointerCapture(pid) {
      if (this._capturedPointerId === pid) this._capturedPointerId = null;
    },
    focus() {
      const prev = this.ownerDocument.activeElement;
      if (prev && prev !== this) {
        prev.dispatchEvent({ type: "focusout", bubbles: true, relatedTarget: this });
      }
      this.ownerDocument.activeElement = this;
      this.dispatchEvent({ type: "focusin", bubbles: true, relatedTarget: prev });
    },
    blur() {
      if (this.ownerDocument.activeElement === this) {
        this.ownerDocument.activeElement = null;
        this.dispatchEvent({ type: "focusout", bubbles: true, relatedTarget: null });
      }
    },
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (simpleMatches(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    append(...nodes) {
      for (const raw of nodes) {
        if (raw == null || raw === false) continue;
        const node = typeof raw === "string" || typeof raw === "number" ? { nodeType: 3, nodeValue: String(raw), parentNode: this, parentElement: this } : raw;
        if (node.parentNode && node.parentNode !== this) node.remove?.();
        node.parentNode = this;
        node.parentElement = this;
        this.childNodes.push(node);
        if (node.nodeType === 1) this.children.push(node);
      }
    },
    replaceChildren(...nodes) {
      for (const old of this.childNodes) {
        if (old && typeof old === "object") {
          old.parentNode = null;
          old.parentElement = null;
        }
      }
      this.childNodes = [];
      this.children = [];
      this._text = "";
      this.append(...nodes);
    },
    remove() {
      const p = this.parentNode;
      if (!p) return;
      p.childNodes = p.childNodes.filter(c => c !== this);
      p.children = p.children.filter(c => c !== this);
      this.parentNode = null;
      this.parentElement = null;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const trimmed = String(selector || "").trim();
      const directOnly = trimmed.startsWith(":scope >");
      // 支持两段后代选择器如 `[data-turn-id="t1"] [data-item-id="u1"]`
      const clean = trimmed.replace(/^:scope\s*>\s*/, "");
      const hasDescendant = !directOnly && !clean.includes(",") && /\s+/.test(clean);
      if (hasDescendant) {
        const [parentSel, ...rest] = clean.split(/\s+/);
        const childSel = rest.join(" ");
        const parents = this.querySelectorAll(parentSel);
        const found = [];
        for (const p of parents) found.push(...p.querySelectorAll(childSel));
        return found;
      }
      const out = [];
      const walk = list => {
        for (const child of list) {
          if (child.nodeType !== 1) continue;
          if (simpleMatches(child, clean)) out.push(child);
          if (!directOnly) walk(child.children);
        }
      };
      walk(this.children);
      return out;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const evt = normalizeMiniEvent(event, this);
      let cur = this;
      while (cur) {
        evt.currentTarget = cur;
        const bucket = cur._listeners?.get(evt.type);
        if (bucket) {
          for (const fn of [...bucket]) fn(evt);
        }
        if (!evt.bubbles || evt.propagationStopped) break;
        cur = cur.parentElement;
      }
      return !evt.defaultPrevented;
    },
    _listeners: listeners,
  };
  el.classList = createMiniClassList(el);
  return el;
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(String(k), String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    clear() {
      map.clear();
    },
    _raw: map,
  };
}

function makeTurn(index, opts = {}) {
  const id = opts.id ?? `turn-${index}`;
  const userId = opts.userItemId ?? `u-${index}`;
  const userText = opts.userText ?? `用户提问第 ${index} 轮`;
  const replyText = opts.replyText !== undefined ? opts.replyText : `助手回答第 ${index} 轮结论`;
  const items = opts.items ?? [
    { id: userId, type: "userMessage", content: [{ type: "text", text: userText }] },
    ...(opts.extraItems || []),
    ...(replyText !== null ? [{ id: `a-${index}`, type: "agentMessage", text: replyText }] : []),
  ];
  return {
    id,
    ...(opts.turnSeq !== undefined ? { turnSeq: opts.turnSeq } : {}),
    status: opts.status ?? "completed",
    ...(opts.turnProps || {}),
    items,
  };
}

function attachRenderedTurnNodes(doc, messagesEl, turns, { spacingPx = 220, contentLeft = 80 } = {}) {
  const nodeMap = new Map();
  messagesEl.replaceChildren();
  let top = 20;
  for (const turn of turns) {
    const section = createMiniElement("section", doc, "turn");
    section.dataset.turnId = turn.id;
    section.offsetTop = top;
    const sectionTop = top;
    section._getRect = () => ({
      left: contentLeft,
      top: sectionTop - messagesEl.scrollTop,
      width: 720,
      height: spacingPx - 20,
    });
    for (const item of turn.items || []) {
      if (item.type !== "userMessage") continue;
      const article = createMiniElement("article", doc, "message user-message");
      if (item.id) article.dataset.itemId = item.id;
      article.dataset.key = `${turn.id}:${item.id || ""}`;
      article.offsetTop = sectionTop;
      article._getRect = () => ({
        left: contentLeft,
        top: sectionTop - messagesEl.scrollTop,
        width: 720,
        height: 48,
      });
      const bubble = createMiniElement("div", doc, "user-bubble");
      article.append(bubble);
      section.append(article);
    }
    messagesEl.append(section);
    nodeMap.set(turn.id, section);
    top += spacingPx;
  }
  messagesEl.scrollHeight = Math.max(top + 200, messagesEl.clientHeight);
  return nodeMap;
}

async function flushMicrotasks(rounds = 12) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

async function runWithNavModule(fn, { extraMocks = {}, reducedMotion = false } = {}) {
  const doc = createMiniDocument();
  const winListeners = new Map();
  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener(type, fnListener) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fnListener);
    },
    removeEventListener(type, fnListener) {
      winListeners.get(type)?.delete(fnListener);
    },
    matchMedia() {
      return { matches: reducedMotion };
    },
    getComputedStyle() {
      return { paddingLeft: "0px" };
    },
  };

  return withHarnessMocks(
    {
      "features/api.js": {
        readTurnIndex: async () => ({ ok: true, entries: [] }),
        ...extraMocks["features/api.js"],
      },
      "ui/notice.js": {
        notice: () => {},
        ...extraMocks["ui/notice.js"],
      },
      ...extraMocks,
    },
    async loader => {
      const mod = await loader.importModule("features/conversation/user-message-nav.js");
      const statusMod = await loader.importModule("features/conversation/user-message-nav-status.js");
      return fn(mod, { doc, win, statusMod, loader });
    },
    {
      globals: {
        document: doc,
        window: win,
      },
    },
  );
}

// ---------------------------------------------------------------------------
// 1. 纯算法：排除未确认草稿、同轮多条、预览与产出提取、双源合并去重
// ---------------------------------------------------------------------------

test("user-message-nav: 排除排队/发送中/未确认乐观项，支持同一轮多条已确认用户消息与分段回复/产出提取", async () => {
  await runWithNavModule(mod => {
    const turns = [
      // 未确认准入轮次 -> 全部排除
      makeTurn(0, { turnProps: { pendingUserMessageAdmission: true } }),
      // 正常轮次，包含多条已确认用户消息与多种未确认乐观占位
      {
        id: "turn-multi",
        turnSeq: 1,
        status: "completed",
        items: [
          { id: "u-queued", type: "userMessage", queued: true, content: [{ type: "text", text: "排队中草稿" }] },
          { id: "u-sending", type: "userMessage", sending: true, content: [{ type: "text", text: "发送中草稿" }] },
          { id: "u-pending", type: "userMessage", status: "pending", content: [{ type: "text", text: "pending 草稿" }] },
          { id: "u-opt", type: "userMessage", optimistic: true, content: [{ type: "text", text: "乐观占位" }] },
          { id: "u-steer", type: "userMessage", pendingSteering: true, content: [{ type: "text", text: "待生效引导" }] },
          { id: "u-rp", type: "userMessage", remotePendingInput: true, content: [{ type: "text", text: "未回执投影" }] },
          {
            id: "u-1",
            type: "userMessage",
            content: [{ type: "text", text: "第一条已确认提问".repeat(35) }], // 280 字符，超 240 上限应截断加省略号
          },
          { id: "a-1a", type: "agentMessage", phase: "commentary", text: "先分析一下..." },
          { id: "fc-1", type: "fileChange", changes: [{ path: "src/a.js" }, { path: "src/b.js" }, { path: "src/c.js" }] },
          { id: "cmd-1", type: "commandExecution", command: "npm test" },
          { id: "a-1b", type: "agentMessage", text: "第一段最终回复结论<!-- GOAL_COMPLETE -->" },
          {
            id: "u-2",
            type: "userMessage",
            remotePendingInput: true,
            remoteConfirmedInput: true, // 已回执确认的展示投影应保留
            content: [{ type: "text", text: "同一轮第二条追问" }],
          },
          { id: "web-1", type: "webSearch", query: "Elves docs" },
          { id: "a-2", type: "agentMessage", text: "第二段独立回复" },
        ],
      },
      // 无 AI 回复的轮次 -> replyState: "empty"
      makeTurn(2, { id: "turn-no-reply", turnSeq: 2, userText: "仅有提问尚未回复", replyText: null }),
    ];

    const entries = mod.buildMergedNavigationEntries({ turns, turnIndexEntries: [] });
    assert.equal(entries.length, 3);

    // 同轮多条使用稳定键 turnId:itemId 且互不冲突
    assert.equal(entries[0].entryKey, "turn-multi:u-1");
    assert.equal(entries[1].entryKey, "turn-multi:u-2");
    assert.equal(entries[2].entryKey, "turn-no-reply");

    // 顶部用户摘录单行截断 <= 240 字符
    assert.ok(entries[0].userPreview.length <= 240);
    assert.ok(entries[0].userPreview.endsWith("…"));

    // 分段回复隔离且剥离目标哨兵
    assert.equal(entries[0].replyState, "ready");
    assert.equal(entries[0].replyPreview, "第一段最终回复结论");
    assert.equal(entries[1].replyState, "ready");
    assert.equal(entries[1].replyPreview, "第二段独立回复");
    assert.equal(entries[2].replyState, "empty");
    assert.equal(entries[2].replyPreview, "");

    // 产出摘要：最多列 2 项，其余 +N；无产出不留白（长度 0）
    assert.equal(entries[0].artifacts.length, 2);
    assert.equal(entries[0].totalArtifacts, 4);
    assert.equal(entries[0].overflowArtifacts, 2);
    assert.equal(entries[1].artifacts.length, 1);
    assert.equal(entries[1].artifacts[0].kind, "web");
    assert.equal(entries[1].overflowArtifacts, 0);
    assert.equal(entries[2].artifacts.length, 0);
  });
});

test("user-message-nav: 双源合并去重（已加载优先完整内容、未加载用 TurnIndexEntry、远端空数组无缝降级）", async () => {
  await runWithNavModule(mod => {
    const remoteIndex = [
      { turnSeq: 0, turnId: "t-0", role: "user", userPreview: "远端第 0 轮提问", status: "completed" },
      { turnSeq: 1, turnId: "t-1", role: "assistant", userPreview: "", status: "completed" }, // 非用户无预览轮次应跳过
      { turnSeq: 2, turnId: "t-2", role: "user", userPreview: "远端截断预览", status: "completed" },
      { turnSeq: 3, turnId: "t-3", role: "user", userPreview: "远端第 3 轮", status: "completed" },
    ];
    const localTurns = [
      makeTurn(2, { id: "t-2", turnSeq: 2, userText: "本地完整正文第 2 轮", replyText: "本地完整 AI 回复" }),
      makeTurn(4, { id: "t-4", turnSeq: 4, userText: "本地新增尚未入索引第 4 轮", replyText: "新回复" }),
    ];

    const merged = mod.buildMergedNavigationEntries({ turns: localTurns, turnIndexEntries: remoteIndex });
    assert.deepEqual(
      merged.map(e => e.turnId),
      ["t-0", "t-2", "t-3", "t-4"],
    );
    assert.equal(merged[0].loaded, false);
    assert.equal(merged[0].replyState, "remote");
    assert.equal(merged[1].loaded, true);
    assert.equal(merged[1].userPreview, "本地完整正文第 2 轮");
    assert.equal(merged[1].replyPreview, "本地完整 AI 回复");
    assert.equal(merged[2].loaded, false);
    assert.equal(merged[3].loaded, true);

    // 远端返回空数组时无缝降级为仅本地轮次
    const localOnly = mod.buildMergedNavigationEntries({ turns: localTurns, turnIndexEntries: [] });
    assert.deepEqual(
      localOnly.map(e => e.turnId),
      ["t-2", "t-4"],
    );
  });
});

test("user-message-nav: TurnIndexCache 按 scope+threadId 隔离、30s TTL 与 32 会话 LRU 淘汰", async () => {
  await runWithNavModule(mod => {
    let clock = 1000;
    const cache = mod.createTurnIndexCache({ ttlMs: 30_000, maxThreads: 32, now: () => clock });

    cache.set("scope-a", "t-1", [{ turnSeq: 0, turnId: "x0", userPreview: "A" }]);
    cache.set("scope-b", "t-1", [{ turnSeq: 0, turnId: "y0", userPreview: "B" }]);
    assert.equal(cache.get("scope-a", "t-1")[0].userPreview, "A");
    assert.equal(cache.get("scope-b", "t-1")[0].userPreview, "B");

    // 30s 内新鲜，超过 30s 过期
    clock += 29_999;
    assert.ok(cache.get("scope-a", "t-1") !== null);
    clock += 2;
    assert.equal(cache.get("scope-a", "t-1"), null);

    // LRU 32 会话上限验证
    const lru = mod.createTurnIndexCache({ ttlMs: 60_000, maxThreads: 32, now: () => clock });
    for (let i = 0; i < 32; i++) lru.set("s", `thread-${i}`, [{ turnSeq: 0, turnId: `t-${i}` }]);
    assert.equal(lru.size(), 32);
    // 访问 thread-0 使其刷新为最近使用
    assert.ok(lru.get("s", "thread-0") !== null);
    // 再写入第 33 个会话 -> 应淘汰最久未用的 thread-1，保留 thread-0
    lru.set("s", "thread-32", [{ turnSeq: 0, turnId: "t-32" }]);
    assert.equal(lru.size(), 32);
    assert.ok(lru.get("s", "thread-0") !== null);
    assert.equal(lru.get("s", "thread-1"), null);
  });
});

// ---------------------------------------------------------------------------
// 2. 显示门槛（0/1/3/4 条、桌面主会话、<48px vs >=48px 左留白）与零首屏阻塞
// ---------------------------------------------------------------------------

test("user-message-nav: 显示门槛（0/1/3/4 条、桌面主会话、<48px vs >=48px）与空闲异步调度零首屏阻塞", async () => {
  await runWithNavModule(async (mod, { doc }) => {
    const hostEl = createMiniElement("section", doc, "conversation");
    const messagesEl = createMiniElement("div", doc, "messages");
    messagesEl._rect = { left: 0, top: 0, width: 1000, height: 700 };
    messagesEl.clientHeight = 700;
    hostEl.append(messagesEl);

    let turns = [];
    let desktopMain = true;
    let contentLeft = 80;
    const idleQueue = [];
    let readIndexCalls = 0;

    const nav = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => "thread-threshold",
      getOwnerScope: () => "local",
      getTurns: () => turns,
      readTurnIndex: async () => {
        readIndexCalls++;
        return { ok: true, entries: [] };
      },
      isDesktopMain: () => desktopMain,
      scheduleIdle: cb => {
        const token = { cb, cancelled: false };
        idleQueue.push(token);
        return token;
      },
      cancelIdle: token => {
        if (token) token.cancelled = true;
      },
    });

    const flushIdle = () => {
      while (idleQueue.length) {
        const next = idleQueue.shift();
        if (!next.cancelled) next.cb();
      }
    };

    // 首屏零阻塞：mount() 同步阶段不拉索引、不渲染刻度、保持 hidden
    turns = [makeTurn(0), makeTurn(1), makeTurn(2), makeTurn(3)];
    attachRenderedTurnNodes(doc, messagesEl, turns, { contentLeft });
    nav.mount();
    assert.equal(readIndexCalls, 0);
    assert.equal(nav.getState().visible, false);
    assert.equal(nav.getState().rootEl.hidden, true);
    assert.equal(idleQueue.length, 1);

    // 0 / 1 / 3 条均隐藏
    for (const count of [0, 1, 3]) {
      turns = Array.from({ length: count }, (_, i) => makeTurn(i));
      attachRenderedTurnNodes(doc, messagesEl, turns, { contentLeft: 80 });
      nav.refresh();
      flushIdle();
      assert.equal(nav.getState().visible, false, `${count} 条时应彻底隐藏`);
      assert.equal(nav.getState().rootEl.hidden, true);
      assert.equal(nav.getState().rootEl.getAttribute("aria-hidden"), "true");
    }

    // 4 条且左留白 47px（< 48px）隐藏
    turns = Array.from({ length: 4 }, (_, i) => makeTurn(i));
    attachRenderedTurnNodes(doc, messagesEl, turns, { contentLeft: 47 });
    nav.refresh();
    flushIdle();
    assert.equal(nav.getState().visible, false);

    // 左留白刚好 48px（>= 48px）显示
    attachRenderedTurnNodes(doc, messagesEl, turns, { contentLeft: 48 });
    nav.refresh();
    flushIdle();
    assert.equal(nav.getState().visible, true);
    assert.equal(nav.getState().rootEl.hidden, false);
    assert.equal(nav.getState().entryCount, 4);

    // 切为非桌面主会话立即隐藏
    desktopMain = false;
    nav.refresh();
    flushIdle();
    assert.equal(nav.getState().visible, false);
    assert.equal(nav.getState().rootEl.hidden, true);

    nav.dispose();
  });
});

// ---------------------------------------------------------------------------
// 3. 万级消息 64 项稳定密度分组（64 / 65 / 1,000 / 10,000）与独立滚动
// ---------------------------------------------------------------------------

test("user-message-nav: 64 / 65 / 1,000 / 10,000 项稳定分组、分组 DOM 复用与独立跟滚", async () => {
  await runWithNavModule(async (mod, { doc }) => {
    const hostEl = createMiniElement("section", doc, "conversation");
    const messagesEl = createMiniElement("div", doc, "messages");
    messagesEl.clientHeight = 700;
    hostEl.append(messagesEl);

    let remoteEntries = Array.from({ length: 64 }, (_, i) => ({
      turnSeq: i,
      turnId: `t-${i}`,
      role: "user",
      userPreview: `第 ${i} 条`,
    }));

    const nav = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => "thread-scale",
      getOwnerScope: () => "local",
      getTurns: () => [],
      getLeftGutterPx: () => 80,
      isDesktopMain: () => true,
      readTurnIndex: async () => ({ ok: true, entries: remoteEntries }),
    });

    nav.mount();
    nav.refresh({ immediate: true });
    await flushMicrotasks();

    // 64 项 -> 1 组，固定高度 64 * 12 = 768px
    assert.equal(nav.getState().entryCount, 64);
    assert.equal(nav.getState().groupCount, 1);
    const firstGroupNode = nav.getState().railEl.children[0];
    assert.equal(firstGroupNode.style.height, `${64 * mod.USER_MSG_NAV_TICK_STEP_PX}px`);

    // 尾部追加至 65 项 -> 2 组，第 0 组 DOM 节点引用原位复用零重建
    remoteEntries = [...remoteEntries, { turnSeq: 64, turnId: "t-64", role: "user", userPreview: "第 64 条" }];
    nav.refresh({ immediate: true, forceIndex: true });
    await flushMicrotasks();
    assert.equal(nav.getState().entryCount, 65);
    assert.equal(nav.getState().groupCount, 2);
    assert.equal(nav.getState().railEl.children[0], firstGroupNode, "既有 64 项分组节点应复用不重建");
    assert.equal(nav.getState().railEl.children[1].style.height, `${1 * mod.USER_MSG_NAV_TICK_STEP_PX}px`);

    // 1,000 项 -> 16 组
    remoteEntries = Array.from({ length: 1000 }, (_, i) => ({
      turnSeq: i,
      turnId: `t-${i}`,
      role: "user",
      userPreview: `千条 #${i}`,
    }));
    nav.refresh({ immediate: true, forceIndex: true });
    await flushMicrotasks();
    assert.equal(nav.getState().entryCount, 1000);
    assert.equal(nav.getState().groupCount, Math.ceil(1000 / 64));

    // 10,000 项 -> 157 组
    remoteEntries = Array.from({ length: 10_000 }, (_, i) => ({
      turnSeq: i,
      turnId: `t-${i}`,
      role: "user",
      userPreview: `万条 #${i}`,
    }));
    nav.refresh({ immediate: true, forceIndex: true });
    await flushMicrotasks();
    assert.equal(nav.getState().entryCount, 10_000);
    assert.equal(nav.getState().groupCount, Math.ceil(10_000 / 64));
    assert.equal(nav.getState().railEl.children.length, 157);

    nav.dispose();
  });
});

// ---------------------------------------------------------------------------
// 4. 300ms 悬停延迟、移出取消、已开预览连续切项、邻项 data-proximity 与移入预览卡
// ---------------------------------------------------------------------------

test("user-message-nav: 强制 300ms 悬停延迟、移出取消、已开预览 0ms 连续切项、邻项波浪梯度与移入预览卡保活", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  try {
    await runWithNavModule(async (mod, { doc }) => {
      assert.equal(mod.USER_MSG_NAV_HOVER_DELAY_MS, 300, "必须复用 DESIGN.md 300ms 悬停延迟");

      const hostEl = createMiniElement("section", doc, "conversation");
      const messagesEl = createMiniElement("div", doc, "messages");
      messagesEl.clientHeight = 600;
      hostEl.append(messagesEl);

      const turns = Array.from({ length: 10 }, (_, i) =>
        makeTurn(i, {
          userText: `问题 ${i}`,
          replyText: i === 2 ? null : `回复 ${i}`,
        }),
      );
      attachRenderedTurnNodes(doc, messagesEl, turns, { contentLeft: 80 });

      const nav = mod.createUserMessageNav({
        hostEl,
        messagesEl,
        getThreadId: () => "thread-hover",
        getOwnerScope: () => "local",
        getTurns: () => turns,
        getLeftGutterPx: () => 80,
        isDesktopMain: () => true,
        // 即使错误传入小于 300ms 的延迟，组件也必须强制钳位 >= 300ms
        hoverDelayMs: 150,
      });

      nav.mount();
      nav.refresh({ immediate: true });
      const rail = nav.getState().railEl;
      const preview = nav.getState().previewEl;
      const ticks = rail.querySelectorAll(".user-msg-nav-tick");
      assert.equal(ticks.length, 10);

      // 1. 移入刻度 5 后立即呈现邻项波浪放大，且 200ms 时预览卡尚未打开
      ticks[5].dispatchEvent({ type: "pointerover", bubbles: true });
      assert.equal(ticks[5].getAttribute("data-proximity"), "0");
      assert.equal(ticks[4].getAttribute("data-proximity"), "1");
      assert.equal(ticks[6].getAttribute("data-proximity"), "1");
      assert.equal(ticks[3].getAttribute("data-proximity"), "2");
      assert.equal(ticks[7].getAttribute("data-proximity"), "2");
      assert.equal(ticks[2].getAttribute("data-proximity"), "3");
      assert.equal(ticks[8].getAttribute("data-proximity"), "3");
      assert.equal(ticks[1].getAttribute("data-proximity"), null);
      assert.equal(ticks[9].getAttribute("data-proximity"), null);

      // 当前阅读项 aria-current="true" 与指向高亮独立共存
      assert.equal(ticks[0].getAttribute("aria-current"), "true");
      assert.equal(ticks[5].getAttribute("aria-current"), null);

      t.mock.timers.tick(200);
      await flushMicrotasks();
      assert.equal(nav.getState().previewOpen, false, "低于 300ms 不得提前打开预览卡");

      // 2. 在 300ms 前移出轨道，立即取消挂起计时与邻项波浪
      rail.dispatchEvent({ type: "pointerleave", bubbles: false });
      assert.equal(ticks[5].getAttribute("data-proximity"), null);
      t.mock.timers.tick(160);
      await flushMicrotasks();
      assert.equal(nav.getState().previewOpen, false, "300ms 内移出后不得迟到弹出");

      // 3. 重新移入刻度 5 并稳定悬停满 300ms -> 预览卡打开
      ticks[5].dispatchEvent({ type: "pointerover", bubbles: true });
      t.mock.timers.tick(330);
      await flushMicrotasks();
      assert.equal(nav.getState().previewOpen, true);
      assert.equal(preview.hidden, false);
      assert.equal(preview.querySelector(".user-msg-nav-preview-prompt").textContent, "问题 5");
      assert.equal(preview.querySelector(".user-msg-nav-preview-reply").textContent, "回复 5");

      // 4. 预览卡已打开后连续滑向刻度 2 -> 0ms 立即切换内容（且无回复显示“暂无回复”）
      ticks[2].dispatchEvent({ type: "pointerover", bubbles: true });
      assert.equal(nav.getState().previewIndex, 2);
      assert.equal(preview.querySelector(".user-msg-nav-preview-prompt").textContent, "问题 2");
      assert.equal(preview.querySelector(".user-msg-nav-preview-reply").textContent, "暂无回复");

      // 5. 离开刻度并移入预览卡 -> 预览卡保持可见（允许点击书签）
      rail.dispatchEvent({ type: "pointerleave", bubbles: false });
      preview.dispatchEvent({ type: "pointerenter", bubbles: false });
      t.mock.timers.tick(180);
      await flushMicrotasks();
      assert.equal(nav.getState().previewOpen, true, "鼠标移入预览卡时应保持可见");

      // 离开预览卡 -> 宽限期后关闭
      preview.dispatchEvent({ type: "pointerleave", bubbles: false });
      t.mock.timers.tick(160);
      await flushMicrotasks();
      assert.equal(nav.getState().previewOpen, false);

      nav.dispose();
    });
  } finally {
    t.mock.timers.reset();
  }
});

// ---------------------------------------------------------------------------
// 5. 书签持久化、跨会话与跨授权隔离、不冒泡跳转、无稳定键禁用
// ---------------------------------------------------------------------------

test("user-message-nav: 书签持久化、跨会话/跨授权隔离、点击不冒泡不跳转、无稳定键禁用", async () => {
  await runWithNavModule(async (mod, { doc }) => {
    const storage = createMemoryStorage();
    const hostEl = createMiniElement("section", doc, "conversation");
    const messagesEl = createMiniElement("div", doc, "messages");
    messagesEl.clientHeight = 600;
    hostEl.append(messagesEl);

    let threadId = "thread-bm-1";
    let ownerScope = "scope-alpha";
    let jumpCalls = 0;
    const turns = [
      makeTurn(0),
      makeTurn(1),
      makeTurn(2),
      makeTurn(3),
      // 缺少稳定 turnId / itemId / turnSeq 的条目 -> 必须禁用书签
      { id: "", items: [{ type: "userMessage", content: [{ type: "text", text: "无稳定标识消息" }] }] },
    ];
    attachRenderedTurnNodes(doc, messagesEl, turns.slice(0, 4), { contentLeft: 80 });

    const nav = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => threadId,
      getOwnerScope: () => ownerScope,
      getTurns: () => turns,
      getLeftGutterPx: () => 80,
      isDesktopMain: () => true,
      jumpToTurn: async () => {
        jumpCalls++;
        return { ok: true };
      },
      storage,
    });

    nav.mount();
    nav.refresh({ immediate: true });
    const ticks = nav.getState().railEl.querySelectorAll(".user-msg-nav-tick");
    const bookmarkBtn = nav.getState().previewBookmarkBtn;

    // 键盘聚焦刻度 1 立即打开预览卡
    ticks[1].focus();
    assert.equal(nav.getState().previewOpen, true);
    assert.equal(bookmarkBtn.disabled, false);

    // 点击书签按钮：不冒泡、不滚动、不触发跳转，且持久化写入 storage
    const scrollBefore = messagesEl._scrollCalls.length;
    const clickEvt = { type: "click", bubbles: true };
    bookmarkBtn.dispatchEvent(clickEvt);
    assert.equal(nav.getState().bookmarks.includes("turn-1"), true);
    assert.equal(ticks[1].classList.contains("is-bookmarked"), true);
    assert.equal(bookmarkBtn.getAttribute("aria-pressed"), "true");
    assert.equal(messagesEl._scrollCalls.length, scrollBefore, "点击书签不得触发滚动跳转");
    assert.equal(jumpCalls, 0, "点击书签不得触发远程定位");
    assert.ok(storage.getItem(mod.USER_MSG_NAV_BOOKMARK_STORAGE_KEY)?.includes("turn-1"));

    // 聚焦无稳定键条目（索引 4）-> 书签按钮禁用
    ticks[4].focus();
    assert.equal(bookmarkBtn.disabled, true);
    assert.equal(bookmarkBtn.getAttribute("aria-disabled"), "true");

    // 切到同 threadId 的另一授权作用域 -> 书签严格隔离
    ownerScope = "scope-beta";
    nav.onSessionChanged();
    nav.refresh({ immediate: true });
    assert.deepEqual(nav.getState().bookmarks, []);

    // 切到另一会话 -> 书签严格隔离
    ownerScope = "scope-alpha";
    threadId = "thread-bm-2";
    nav.onSessionChanged();
    nav.refresh({ immediate: true });
    assert.deepEqual(nav.getState().bookmarks, []);

    nav.dispose();

    // 重新挂载新实例回到原 scope + threadId -> 书签从持久化恢复
    threadId = "thread-bm-1";
    const nav2 = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => threadId,
      getOwnerScope: () => ownerScope,
      getTurns: () => turns,
      getLeftGutterPx: () => 80,
      isDesktopMain: () => true,
      storage,
    });
    nav2.mount();
    nav2.refresh({ immediate: true });
    assert.deepEqual(nav2.getState().bookmarks, ["turn-1"]);
    const restoredTicks = nav2.getState().railEl.querySelectorAll(".user-msg-nav-tick");
    assert.equal(restoredTicks[1].classList.contains("is-bookmarked"), true);
    nav2.dispose();
  });
});

// ---------------------------------------------------------------------------
// 6. 已加载短/长距离定位 + 1400ms 高亮 + reduced-motion + 未加载取消信号与失败不误跳
// ---------------------------------------------------------------------------

test("user-message-nav: 短距平滑/长距即时滚动、1400ms 闪烁与 prefers-reduced-motion 降级", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  try {
    await runWithNavModule(async (mod, { doc }) => {
      const hostEl = createMiniElement("section", doc, "conversation");
      const messagesEl = createMiniElement("div", doc, "messages");
      messagesEl.clientHeight = 500;
      hostEl.append(messagesEl);

      // 8 轮，每轮间隔 300px：t-1 在 320px（短距 <=500px），t-6 在 1820px（长距 >500px）
      const turns = Array.from({ length: 8 }, (_, i) => makeTurn(i));
      const nodeMap = attachRenderedTurnNodes(doc, messagesEl, turns, { spacingPx: 300, contentLeft: 80 });

      let reduced = false;
      const nav = mod.createUserMessageNav({
        hostEl,
        messagesEl,
        getThreadId: () => "thread-jump",
        getOwnerScope: () => "local",
        getTurns: () => turns,
        getTurnNode: id => nodeMap.get(id) || null,
        getLeftGutterPx: () => 80,
        isDesktopMain: () => true,
        isReducedMotion: () => reduced,
        flashDurationMs: 80, // 加速测试回收校验，生产默认仍为 USER_MSG_NAV_FLASH_MS (1400ms)
      });
      assert.equal(mod.USER_MSG_NAV_FLASH_MS, 1400);

      nav.mount();
      nav.refresh({ immediate: true });
      const ticks = nav.getState().railEl.querySelectorAll(".user-msg-nav-tick");

      // 1. 短距离（<= 1 视口）且非 reduced-motion -> smooth + 气泡挂 .user-msg-nav-flash 后自动移除
      ticks[1].dispatchEvent({ type: "click", bubbles: true });
      assert.equal(messagesEl._scrollCalls.at(-1).behavior, "smooth");
      const bubble1 = nodeMap.get("turn-1").querySelector(".user-bubble");
      assert.equal(bubble1.classList.contains("user-msg-nav-flash"), true);
      t.mock.timers.tick(110);
      await flushMicrotasks();
      assert.equal(bubble1.classList.contains("user-msg-nav-flash"), false, "高亮到期后应自动移除");

      // 2. 长距离（> 1 视口）-> 即时滚动 auto
      ticks[6].dispatchEvent({ type: "click", bubbles: true });
      assert.equal(messagesEl._scrollCalls.at(-1).behavior, "auto");

      // 3. prefers-reduced-motion: reduce -> 短距离也即时滚动，且跳过持续闪烁动画
      reduced = true;
      messagesEl.scrollTop = 0;
      ticks[1].dispatchEvent({ type: "click", bubbles: true });
      assert.equal(messagesEl._scrollCalls.at(-1).behavior, "auto");
      assert.equal(bubble1.classList.contains("user-msg-nav-flash"), false, "reduced-motion 下应跳过持续闪烁动画");

      nav.dispose();
    });
  } finally {
    t.mock.timers.reset();
  }
});

test("user-message-nav: 未加载远程定位支持 AbortSignal 抢占取消，失败/目标已删绝不误跳相邻消息", async () => {
  await runWithNavModule(async (mod, { doc }) => {
    const hostEl = createMiniElement("section", doc, "conversation");
    const messagesEl = createMiniElement("div", doc, "messages");
    messagesEl.clientHeight = 500;
    hostEl.append(messagesEl);

    const remoteEntries = Array.from({ length: 6 }, (_, i) => ({
      turnSeq: i,
      turnId: `remote-${i}`,
      role: "user",
      userPreview: `远端轮次 ${i}`,
    }));

    const localTurns = [makeTurn(5, { id: "remote-5", turnSeq: 5 })];
    const nodeMap = attachRenderedTurnNodes(doc, messagesEl, localTurns, { contentLeft: 80 });
    const notices = [];
    const jumpCalls = [];

    const nav = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => "thread-remote",
      getOwnerScope: () => "local",
      getTurns: () => localTurns,
      getTurnNode: id => nodeMap.get(id) || null,
      readTurnIndex: async () => ({ ok: true, entries: remoteEntries }),
      jumpToTurn: async req => {
        let resolvePromise;
        const promise = new Promise(r => {
          resolvePromise = r;
        });
        jumpCalls.push({ req, resolve: resolvePromise });
        return promise;
      },
      notice: (msg, err) => notices.push({ msg, err }),
      getLeftGutterPx: () => 80,
      isDesktopMain: () => true,
    });

    nav.mount();
    nav.refresh({ immediate: true });
    await flushMicrotasks();
    const ticks = nav.getState().railEl.querySelectorAll(".user-msg-nav-tick");
    assert.equal(ticks.length, 6);

    // 连续点击未加载的 remote-1 和 remote-2 -> 第 1 次定位请求必须立即被 abort
    ticks[1].focus();
    ticks[1].dispatchEvent({ type: "click", bubbles: true });
    assert.equal(jumpCalls.length, 1);
    assert.equal(jumpCalls[0].req.turnId, "remote-1");
    assert.equal(jumpCalls[0].req.turnSeq, 1);
    assert.equal(jumpCalls[0].req.signal.aborted, false);

    ticks[2].focus();
    ticks[2].dispatchEvent({ type: "click", bubbles: true });
    assert.equal(jumpCalls.length, 2);
    assert.equal(jumpCalls[0].req.signal.aborted, true, "新定位点击应立即 abort 上一次在途定位");
    assert.equal(jumpCalls[1].req.turnId, "remote-2");

    // 模拟第 2 次定位目标已被删除失败（服务端 404） -> 明确 notice 且预览卡显示失败原因，绝不误滚动
    const scrollBeforeFail = messagesEl._scrollCalls.length;
    jumpCalls[1].resolve({ ok: false, code: 404, message: "目标消息已被删除" });
    await flushMicrotasks();
    assert.equal(messagesEl._scrollCalls.length, scrollBeforeFail, "失败时绝不能误跳到相邻消息");
    assert.equal(notices.at(-1)?.msg, "目标消息已被删除");
    assert.equal(notices.at(-1)?.err, true);
    assert.equal(nav.getState().previewEl.querySelector(".user-msg-nav-preview-reply").textContent, "目标消息已被删除");
    assert.equal(nav.getState().previewEl.querySelector(".user-msg-nav-preview-reply").classList.contains("is-error"), true);

    // 模拟第 3 次定位虽然接口返回 ok:true，但 DOM 中仍无对应节点 -> 仍判失败不误跳相邻
    ticks[3].dispatchEvent({ type: "click", bubbles: true });
    jumpCalls[2].resolve({ ok: true });
    await flushMicrotasks();
    assert.equal(messagesEl._scrollCalls.length, scrollBeforeFail);
    assert.match(notices.at(-1)?.msg || "", /删除|回退|无法定位/);

    nav.dispose();
  });
});

// ---------------------------------------------------------------------------
// 7. 按住拖扫（pointer capture）：仅即时定位已加载项、不改导航滚动、严禁远程补载、抑制松手重复 click
// ---------------------------------------------------------------------------

test("user-message-nav: 按住拖扫仅即时定位已加载项、扫过未加载项绝不触发远程补载、不改轨道滚动且抑制重复 click", async () => {
  await runWithNavModule(async (mod, { doc }) => {
    const hostEl = createMiniElement("section", doc, "conversation");
    const messagesEl = createMiniElement("div", doc, "messages");
    messagesEl.clientHeight = 500;
    hostEl.append(messagesEl);

    // 0/1 未加载远端，2/3/4/5 本地已加载
    const remoteEntries = Array.from({ length: 6 }, (_, i) => ({
      turnSeq: i,
      turnId: `t-${i}`,
      role: "user",
      userPreview: `消息 ${i}`,
    }));
    const localTurns = [2, 3, 4, 5].map(i => makeTurn(i, { id: `t-${i}`, turnSeq: i }));
    const nodeMap = attachRenderedTurnNodes(doc, messagesEl, localTurns, { spacingPx: 200, contentLeft: 80 });

    let remoteJumpCalls = 0;
    const nav = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => "thread-scrub",
      getOwnerScope: () => "local",
      getTurns: () => localTurns,
      getTurnNode: id => nodeMap.get(id) || null,
      readTurnIndex: async () => ({ ok: true, entries: remoteEntries }),
      jumpToTurn: async () => {
        remoteJumpCalls++;
        return { ok: true };
      },
      getLeftGutterPx: () => 80,
      isDesktopMain: () => true,
    });

    nav.mount();
    nav.refresh({ immediate: true });
    await flushMicrotasks();

    const rail = nav.getState().railEl;
    rail._rect = { left: 8, top: 100, width: 36, height: 240 };
    rail.clientHeight = 36;
    rail.scrollHeight = 120;
    rail.scrollTop = 10;

    const ticks = rail.querySelectorAll(".user-msg-nav-tick");
    // 按下刻度 2（clientY = 106 + 2 * 12 = 130）
    ticks[2].dispatchEvent({ type: "pointerdown", bubbles: true, button: 0, pointerId: 7, clientX: 16, clientY: 130 });
    assert.equal(rail._capturedPointerId, 7);

    // 拖扫至刻度 4（已加载）-> 即时滚动定位且不改 rail.scrollTop
    doc._elementFromPointImpl = () => ticks[4];
    rail.dispatchEvent({ type: "pointermove", bubbles: true, pointerId: 7, clientX: 16, clientY: 154 });
    assert.equal(nav.getState().scrubbing, true);
    assert.equal(messagesEl._scrollCalls.length, 1);
    assert.equal(messagesEl._scrollCalls[0].behavior, "auto");
    assert.equal(rail.scrollTop, 10, "拖扫期间严禁自动调整导航栏 scrollTop");

    // 继续拖扫经过刻度 0（未加载远端项）-> 停止即时定位，严禁调用 jumpToTurn
    doc._elementFromPointImpl = () => ticks[0];
    rail.dispatchEvent({ type: "pointermove", bubbles: true, pointerId: 7, clientX: 16, clientY: 108 });
    assert.equal(remoteJumpCalls, 0, "拖扫期间严禁逐项触发远程补载");
    assert.equal(messagesEl._scrollCalls.length, 1, "扫过未加载项应停止即时定位");

    // 松手并紧接着触发浏览器合成的 click -> 必须被抑制，不得重复定位或误发远程补载
    rail.dispatchEvent({ type: "pointerup", bubbles: true, pointerId: 7, clientX: 16, clientY: 108 });
    assert.equal(rail._capturedPointerId, null);
    ticks[0].dispatchEvent({ type: "click", bubbles: true });
    assert.equal(remoteJumpCalls, 0, "松手后的合成 click 必须被抑制");

    nav.dispose();
  });
});

// ---------------------------------------------------------------------------
// 8. 键盘导航：focus 即显、ArrowRight 进书签、Esc 回刻度、Alt+ArrowUp/Down 及 defaultPrevented 避让
// ---------------------------------------------------------------------------

test("user-message-nav: 键盘焦点即显、ArrowRight/Esc 回焦与 Alt+ArrowUp/Down 避让 defaultPrevented", async () => {
  await runWithNavModule(async (mod, { doc }) => {
    const hostEl = createMiniElement("section", doc, "conversation");
    const messagesEl = createMiniElement("div", doc, "messages");
    messagesEl.clientHeight = 500;
    hostEl.append(messagesEl);

    const turns = Array.from({ length: 5 }, (_, i) => makeTurn(i));
    const nodeMap = attachRenderedTurnNodes(doc, messagesEl, turns, { spacingPx: 220, contentLeft: 80 });

    const nav = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => "thread-kb",
      getOwnerScope: () => "local",
      getTurns: () => turns,
      getTurnNode: id => nodeMap.get(id) || null,
      getLeftGutterPx: () => 80,
      isDesktopMain: () => true,
    });

    nav.mount();
    nav.refresh({ immediate: true });
    const ticks = nav.getState().railEl.querySelectorAll(".user-msg-nav-tick");
    const bookmarkBtn = nav.getState().previewBookmarkBtn;

    // 1. 聚焦刻度 2 -> 立即打开预览卡（无 300ms 等待）
    ticks[2].focus();
    assert.equal(nav.getState().previewOpen, true);
    assert.equal(nav.getState().previewIndex, 2);

    // 2. ArrowRight -> 焦点移入预览卡书签按钮
    ticks[2].dispatchEvent({ type: "keydown", bubbles: true, key: "ArrowRight" });
    assert.equal(doc.activeElement, bookmarkBtn);

    // 3. Esc -> 关闭预览卡并将焦点返回原刻度 2
    bookmarkBtn.dispatchEvent({ type: "keydown", bubbles: true, key: "Escape" });
    assert.equal(nav.getState().previewOpen, false);
    assert.equal(doc.activeElement, ticks[2]);

    // 4. Alt+ArrowDown / Alt+ArrowUp 切换定位下一条/上一条用户消息
    assert.equal(nav.getState().currentEntryIndex, 0);
    doc.dispatchEvent({ type: "keydown", key: "ArrowDown", altKey: true });
    assert.equal(nav.getState().currentEntryIndex, 1);
    doc.dispatchEvent({ type: "keydown", key: "ArrowDown", altKey: true });
    assert.equal(nav.getState().currentEntryIndex, 2);
    doc.dispatchEvent({ type: "keydown", key: "ArrowUp", altKey: true });
    assert.equal(nav.getState().currentEntryIndex, 1);

    // 5. 若已有其他处理器消费（defaultPrevented === true），Alt+ArrowDown 必须避让
    doc.dispatchEvent({ type: "keydown", key: "ArrowDown", altKey: true, defaultPrevented: true });
    assert.equal(nav.getState().currentEntryIndex, 1, "已 defaultPrevented 的事件必须避让");

    nav.dispose();
  });
});

// ---------------------------------------------------------------------------
// 9. 跨会话/授权切换立即 abort 在途请求，旧会话晚到结果绝不污染新会话
// ---------------------------------------------------------------------------

test("user-message-nav: 切换会话/变更授权立即 abort 在途 turnIndex，旧结果绝不污染新会话", async () => {
  await runWithNavModule(async (mod, { doc }) => {
    const hostEl = createMiniElement("section", doc, "conversation");
    const messagesEl = createMiniElement("div", doc, "messages");
    messagesEl.clientHeight = 600;
    hostEl.append(messagesEl);

    let threadId = "thread-A";
    let ownerScope = "scope-1";
    const pendingIndexCalls = [];

    const nav = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => threadId,
      getOwnerScope: () => ownerScope,
      getTurns: () => [],
      getLeftGutterPx: () => 80,
      isDesktopMain: () => true,
      readTurnIndex: (id, { signal }) =>
        new Promise(resolve => {
          pendingIndexCalls.push({ id, signal, resolve });
        }),
    });

    nav.mount();
    nav.refresh({ immediate: true });
    assert.equal(pendingIndexCalls.length, 1);
    assert.equal(pendingIndexCalls[0].id, "thread-A");
    assert.equal(pendingIndexCalls[0].signal.aborted, false);

    // 切换到 thread-B -> 旧请求立即被 abort
    threadId = "thread-B";
    nav.onSessionChanged();
    nav.refresh({ immediate: true });
    assert.equal(pendingIndexCalls[0].signal.aborted, true, "切会话必须立即 abort 旧会话 turnIndex 请求");
    assert.equal(pendingIndexCalls.length, 2);
    assert.equal(pendingIndexCalls[1].id, "thread-B");

    // 即使旧 Promise 晚到 resolve 了 5 条数据，也绝不能污染 thread-B
    pendingIndexCalls[0].resolve({
      ok: true,
      entries: Array.from({ length: 5 }, (_, i) => ({ turnSeq: i, turnId: `stale-${i}`, role: "user", userPreview: `旧会话 ${i}` })),
    });
    await flushMicrotasks();
    assert.equal(nav.getState().entryCount, 0);
    assert.equal(nav.getState().visible, false);

    // 新会话返回 4 条 -> 正常显示新会话数据
    pendingIndexCalls[1].resolve({
      ok: true,
      entries: Array.from({ length: 4 }, (_, i) => ({ turnSeq: i, turnId: `fresh-${i}`, role: "user", userPreview: `新会话 ${i}` })),
    });
    await flushMicrotasks();
    assert.equal(nav.getState().visible, true);
    assert.deepEqual(
      nav.getState().entries.map(e => e.turnId),
      ["fresh-0", "fresh-1", "fresh-2", "fresh-3"],
    );

    // 变更授权 scope-2 -> 立即清空并不复用 scope-1 缓存
    ownerScope = "scope-2";
    nav.onSessionChanged();
    nav.refresh({ immediate: true });
    assert.equal(pendingIndexCalls.length, 3);
    assert.equal(nav.getState().visible, false);

    nav.dispose();
  });
});

// ---------------------------------------------------------------------------
// 10. 补充边界：导航栏独立跟滚、预览卡产出芯片与远端加载态流转、书签容量/容错、缩窄隐藏中止请求
// ---------------------------------------------------------------------------

test("user-message-nav: 导航栏仅在当前刻度滚出可视区时轻调 rail.scrollTop", async () => {
  await runWithNavModule(async (mod, { doc }) => {
    const hostEl = createMiniElement("section", doc, "conversation");
    const messagesEl = createMiniElement("div", doc, "messages");
    messagesEl.clientHeight = 400;
    hostEl.append(messagesEl);

    const turns = Array.from({ length: 40 }, (_, i) => makeTurn(i));
    const nodeMap = attachRenderedTurnNodes(doc, messagesEl, turns, { spacingPx: 200, contentLeft: 80 });

    const nav = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => "thread-rail-scroll",
      getOwnerScope: () => "local",
      getTurns: () => turns,
      getTurnNode: id => nodeMap.get(id) || null,
      getLeftGutterPx: () => 80,
      isDesktopMain: () => true,
    });

    nav.mount();
    nav.refresh({ immediate: true });
    const rail = nav.getState().railEl;
    // 导航栏可视区仅容 10 条（120px），总高 480px
    rail.clientHeight = 120;
    rail.scrollHeight = 480;
    rail.scrollTop = 0;

    // 当前阅读推进到第 3 条（top=36px，仍在 0..120px 可视区内）-> 不应改 rail.scrollTop
    messagesEl.scrollTop = 600;
    nav.syncCurrentReading();
    assert.equal(nav.getState().currentEntryIndex, 3);
    assert.equal(rail.scrollTop, 0, "当前刻度仍在导航栏可视区内时不应修改 rail.scrollTop");

    // 当前阅读滚到第 25 条（top=300px，超出 0..120px 可视区）-> 轻调 rail.scrollTop 将其带入可视区
    messagesEl.scrollTop = 5000;
    nav.syncCurrentReading();
    assert.equal(nav.getState().currentEntryIndex, 25);
    assert.ok(rail.scrollTop > 0, "当前刻度滚出导航栏可视区时应轻调 rail.scrollTop");
    const tickTop = 25 * mod.USER_MSG_NAV_TICK_STEP_PX;
    assert.ok(tickTop >= rail.scrollTop && tickTop + mod.USER_MSG_NAV_TICK_STEP_PX <= rail.scrollTop + rail.clientHeight);

    nav.dispose();
  });
});

test("user-message-nav: 预览卡产出芯片（最多 2 项 + +N / 无产出隐藏）与远端未加载→加载中→已加载状态流转", async () => {
  await runWithNavModule(async (mod, { doc }) => {
    const hostEl = createMiniElement("section", doc, "conversation");
    const messagesEl = createMiniElement("div", doc, "messages");
    messagesEl.clientHeight = 600;
    hostEl.append(messagesEl);

    const remoteEntries = [
      { turnSeq: 0, turnId: "t-0", role: "user", userPreview: "远端未加载第 0 轮" },
      { turnSeq: 1, turnId: "t-1", role: "user", userPreview: "本地多产出第 1 轮" },
      { turnSeq: 2, turnId: "t-2", role: "user", userPreview: "本地无产出第 2 轮" },
      { turnSeq: 3, turnId: "t-3", role: "user", userPreview: "本地第 3 轮" },
    ];
    let localTurns = [
      makeTurn(1, {
        id: "t-1",
        turnSeq: 1,
        userText: "本地多产出第 1 轮",
        replyText: "已修改多个文件并运行命令",
        extraItems: [
          { id: "fc-1", type: "fileChange", changes: [{ path: "a.js" }, { path: "b.js" }, { path: "c.js" }] },
          { id: "cmd-1", type: "commandExecution", command: "node --test" },
        ],
      }),
      makeTurn(2, { id: "t-2", turnSeq: 2, userText: "本地无产出第 2 轮", replyText: "普通文字回答" }),
      makeTurn(3, { id: "t-3", turnSeq: 3, userText: "本地第 3 轮", replyText: "完成" }),
    ];
    let nodeMap = attachRenderedTurnNodes(doc, messagesEl, localTurns, { contentLeft: 80 });
    let resolveJump;

    const nav = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => "thread-preview-states",
      getOwnerScope: () => "local",
      getTurns: () => localTurns,
      getTurnNode: id => nodeMap.get(id) || null,
      readTurnIndex: async () => ({ ok: true, entries: remoteEntries }),
      jumpToTurn: async () =>
        new Promise(r => {
          resolveJump = r;
        }),
      getLeftGutterPx: () => 80,
      isDesktopMain: () => true,
    });

    nav.mount();
    nav.refresh({ immediate: true });
    await flushMicrotasks();
    const ticks = nav.getState().railEl.querySelectorAll(".user-msg-nav-tick");
    const preview = nav.getState().previewEl;
    const replyEl = preview.querySelector(".user-msg-nav-preview-reply");
    const artifactsEl = preview.querySelector(".user-msg-nav-preview-artifacts");

    // 1. 多产出项：最多渲染 2 个芯片 + "+2"
    ticks[1].focus();
    assert.equal(artifactsEl.hidden, false);
    assert.equal(artifactsEl.querySelectorAll(".user-msg-nav-artifact-chip").length, 2);
    assert.equal(artifactsEl.querySelector(".user-msg-nav-artifact-more").textContent, "+2");

    // 2. 无产出项：产出区隐藏不留白
    ticks[2].focus();
    assert.equal(artifactsEl.hidden, true);
    assert.equal(artifactsEl.children.length, 0);

    // 3. 远端未加载项 -> 提示“点击加载并定位该轮历史” -> 点击进入“正在加载该轮历史…” -> 加载后更新为真实回复
    ticks[0].focus();
    assert.equal(replyEl.classList.contains("is-remote"), true);
    assert.match(replyEl.textContent, /点击加载并定位/);

    ticks[0].dispatchEvent({ type: "click", bubbles: true });
    assert.equal(replyEl.classList.contains("is-loading"), true);
    assert.match(replyEl.textContent, /正在加载/);

    localTurns = [makeTurn(0, { id: "t-0", turnSeq: 0, userText: "远端未加载第 0 轮", replyText: "补载回来的真实历史回复" }), ...localTurns];
    nodeMap = attachRenderedTurnNodes(doc, messagesEl, localTurns, { contentLeft: 80 });
    resolveJump({ ok: true });
    await flushMicrotasks();

    assert.equal(replyEl.classList.contains("is-ready"), true);
    assert.equal(replyEl.textContent, "补载回来的真实历史回复");

    nav.dispose();
  });
});

test("user-message-nav: BookmarkStore 容量上限裁剪、损坏 JSON 容错，以及隐藏时立即中止在途请求", async () => {
  await runWithNavModule(async (mod, { doc }) => {
    // 1. 损坏 JSON 容错与单会话条数/桶数上限裁剪
    const brokenStorage = createMemoryStorage({ [mod.USER_MSG_NAV_BOOKMARK_STORAGE_KEY]: "{bad-json" });
    let clock = 100;
    const store = mod.createBookmarkStore({
      storage: brokenStorage,
      maxBuckets: 2,
      maxPerThread: 3,
      now: () => ++clock,
    });
    assert.deepEqual(store.list("s", "t1"), []);
    store.toggle("s", "t1", "k1");
    store.toggle("s", "t1", "k2");
    store.toggle("s", "t1", "k3");
    store.toggle("s", "t1", "k4");
    assert.deepEqual(store.list("s", "t1"), ["k2", "k3", "k4"], "超单会话上限应淘汰最早收藏");

    store.toggle("s", "t2", "a1");
    store.toggle("s", "t3", "b1");
    // 重新加载验证仅保留最近 2 个会话桶（t2、t3），最早的 t1 被淘汰
    store.reload();
    assert.deepEqual(store.list("s", "t1"), []);
    assert.deepEqual(store.list("s", "t2"), ["a1"]);
    assert.deepEqual(store.list("s", "t3"), ["b1"]);

    // 2. 留白缩窄至 < 48px 隐藏时，立即 abort 在途 turnIndex 请求
    const hostEl = createMiniElement("section", doc, "conversation");
    const messagesEl = createMiniElement("div", doc, "messages");
    hostEl.append(messagesEl);
    let gutter = 80;
    let indexSignal = null;
    const nav = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => "thread-hide-abort",
      getOwnerScope: () => "local",
      getTurns: () => [],
      getLeftGutterPx: () => gutter,
      isDesktopMain: () => true,
      readTurnIndex: (_id, { signal }) => {
        indexSignal = signal;
        return new Promise(() => {});
      },
    });
    nav.mount();
    nav.refresh({ immediate: true });
    assert.ok(indexSignal && !indexSignal.aborted);

    gutter = 24;
    nav.refresh({ immediate: true });
    assert.equal(indexSignal.aborted, true, "导航栏因留白不足隐藏时必须立即 abort 在途索引请求");
    nav.dispose();
  });
});

// ---------------------------------------------------------------------------
// 11. 样式契约检查（经 harness-css-helper 按 @layer 级联解析）
// ---------------------------------------------------------------------------

test("user-message-nav: features.css 样式均严格归属合法 @layer 并包含独立滚动、64 项分组、波浪梯度与 reduced-motion", () => {
  clearHarnessCssCache();
  const sheet = loadHarnessCss();

  // 全部 .user-msg-nav* 规则必须归属合法白名单层
  const navRules = sheet.allRules.filter(rule => rule.normalizedSelectorText.includes("user-msg-nav"));
  assert.ok(navRules.length >= 20, `应包含完整用户消息导航栏规则，实得 ${navRules.length}`);
  for (const rule of navRules) {
    assert.ok(rule.layer.length > 0, `规则必须显式归属 @layer：${rule.normalizedSelectorText}`);
    assert.ok(["features", "overrides"].includes(rule.layer[0]), `非法层名：${rule.layer.join(".")}`);
  }

  assert.equal(sheet.getDeclarationValue(".user-msg-nav-rail", "max-height", { layer: "features" }), "min(70vh,40rem)");
  assert.equal(sheet.getDeclarationValue(".user-msg-nav-rail", "overflow-y", { layer: "features" }), "auto");
  assert.equal(sheet.getDeclarationValue(".user-msg-nav-group", "contain", { layer: "features" }), "strict");
  assert.equal(sheet.getDeclarationValue(".user-msg-nav-group", "content-visibility", { layer: "features" }), "auto");

  // 邻项波浪长度进度（默认 6px，3/2/1/0 对应 10/14/20/26px）
  assert.equal(sheet.getDeclarationValue(".user-msg-nav-bar", "width", { layer: "features" }), "6px");
  assert.equal(sheet.getDeclarationValue('.user-msg-nav-tick[data-proximity="3"] > .user-msg-nav-bar', "width", { layer: "features" }), "10px");
  assert.equal(sheet.getDeclarationValue('.user-msg-nav-tick[data-proximity="2"] > .user-msg-nav-bar', "width", { layer: "features" }), "14px");
  assert.equal(sheet.getDeclarationValue('.user-msg-nav-tick[data-proximity="1"] > .user-msg-nav-bar', "width", { layer: "features" }), "20px");
  assert.equal(sheet.getDeclarationValue('.user-msg-nav-tick[data-proximity="0"] > .user-msg-nav-bar', "width", { layer: "features" }), "26px");

  // 预览卡脱离文档流且支持 prefers-reduced-motion 降级
  assert.equal(sheet.getDeclarationValue(".user-msg-nav-preview", "position", { layer: "features" }), "absolute");
  assert.equal(
    sheet.getDeclarationValue(".user-msg-nav-preview", "animation", {
      layer: "features",
      media: "prefers-reduced-motion:reduce",
    }),
    "none",
  );
  assert.equal(
    sheet.getDeclarationValue(".user-msg-nav-flash", "animation", {
      layer: "features",
      media: "prefers-reduced-motion:reduce",
    }),
    "none",
  );
});

// ---------------------------------------------------------------------------
// 12. Phase 4 Round 1 回归测试（P1-3 键盘全场景避让与脱附回调 + P1-4 turnSeq-only 单次精确滚动高亮）
// ---------------------------------------------------------------------------

test("回归 [P1-3]：Alt+ArrowUp/Down 完整避让各类输入/下拉/富文本/模态框/右侧栏/隐藏容器，且本地点击与拖扫严格先调 onBeforeScrollNavigate", async () => {
  await runWithNavModule(async (mod, { doc }) => {
    const outerWrapper = createMiniElement("div", doc, "workspace-shell");
    const hostEl = createMiniElement("section", doc, "conversation");
    const messagesEl = createMiniElement("div", doc, "messages");
    messagesEl.clientHeight = 500;
    hostEl.append(messagesEl);
    outerWrapper.append(hostEl);
    doc.body.append(outerWrapper);

    const turns = Array.from({ length: 6 }, (_, i) => makeTurn(i));
    const nodeMap = attachRenderedTurnNodes(doc, messagesEl, turns, { spacingPx: 220, contentLeft: 80 });

    const eventOrder = [];
    let followMessages = true;
    const origScrollTo = messagesEl.scrollTo.bind(messagesEl);
    messagesEl.scrollTo = (...args) => {
      eventOrder.push("scroll");
      return origScrollTo(...args);
    };

    const nav = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => "thread-p13",
      getOwnerScope: () => "local",
      getTurns: () => turns,
      getTurnNode: id => nodeMap.get(id) || null,
      onBeforeScrollNavigate: () => {
        eventOrder.push("beforeNavigate");
        followMessages = false;
      },
      getLeftGutterPx: () => 80,
      isDesktopMain: () => true,
    });

    nav.mount();
    nav.refresh({ immediate: true });
    assert.equal(nav.getState().visible, true);
    assert.equal(nav.getState().currentEntryIndex, 0);

    const dispatchAltDown = (target = doc) => {
      const consumed = !doc.dispatchEvent({
        type: "keydown",
        key: "ArrowDown",
        altKey: true,
        target,
      });
      return { defaultPrevented: consumed };
    };

    // 1. 可编辑控件与富文本节点：<input> / <textarea> / <select> / [contenteditable] / .ProseMirror 子节点
    const inputEl = createMiniElement("input", doc);
    const textareaEl = createMiniElement("textarea", doc);
    const selectEl = createMiniElement("select", doc);
    const ceTrue = createMiniElement("div", doc);
    ceTrue.setAttribute("contenteditable", "true");
    const ceTrueChild = createMiniElement("span", doc);
    ceTrue.append(ceTrueChild);
    const ceEmpty = createMiniElement("div", doc);
    ceEmpty.setAttribute("contenteditable", "");
    const cePlain = createMiniElement("div", doc);
    cePlain.setAttribute("contenteditable", "plaintext-only");
    const proseMirror = createMiniElement("div", doc, "ProseMirror");
    const proseChild = createMiniElement("p", doc);
    proseMirror.append(proseChild);
    const readerPanel = createMiniElement("aside", doc, "workspace-reader");
    const readerChild = createMiniElement("div", doc, "reader-body");
    readerPanel.append(readerChild);
    doc.body.append(inputEl, textareaEl, selectEl, ceTrue, ceEmpty, cePlain, proseMirror, readerPanel);

    const blockedTargets = [
      ["<input>", inputEl],
      ["<textarea>", textareaEl],
      ["<select>", selectEl],
      ["[contenteditable='true']", ceTrue],
      ["[contenteditable='true'] 子节点", ceTrueChild],
      ["[contenteditable='']", ceEmpty],
      ["[contenteditable='plaintext-only']", cePlain],
      [".ProseMirror", proseMirror],
      [".ProseMirror 子节点", proseChild],
      [".workspace-reader", readerPanel],
      [".workspace-reader 子节点", readerChild],
    ];
    for (const [label, el] of blockedTargets) {
      const scrollBefore = messagesEl._scrollCalls.length;
      const evt = dispatchAltDown(el);
      assert.equal(evt.defaultPrevented, false, `${label} 必须避让 Alt+ArrowDown 不得 preventDefault`);
      assert.equal(nav.getState().currentEntryIndex, 0, `${label} 不得触发导航切换`);
      assert.equal(messagesEl._scrollCalls.length, scrollBefore, `${label} 不得触发正文滚动`);
    }

    // 1b. event.target 为 document 但 activeElement 在 <input> 内同样必须避让
    doc.activeElement = inputEl;
    assert.equal(dispatchAltDown(doc).defaultPrevented, false, "activeElement 为 <input> 时必须避让");
    doc.activeElement = null;

    // 2. 存在已打开模态框 dialog[open] 时避让
    const openDialog = createMiniElement("dialog", doc);
    openDialog.setAttribute("open", "");
    doc.body.append(openDialog);
    assert.equal(dispatchAltDown(doc).defaultPrevented, false, "存在 dialog[open] 时必须避让");
    assert.equal(nav.getState().currentEntryIndex, 0);
    openDialog.remove();

    // 3. 隐藏/inert 容器避让（hostEl.hidden / hostEl.inert / 祖先 hidden / display:none）
    hostEl.hidden = true;
    assert.equal(dispatchAltDown(doc).defaultPrevented, false, "hostEl.hidden 时必须避让");
    hostEl.hidden = false;

    hostEl.inert = true;
    assert.equal(dispatchAltDown(doc).defaultPrevented, false, "hostEl.inert 时必须避让");
    hostEl.inert = false;

    outerWrapper.hidden = true;
    assert.equal(dispatchAltDown(doc).defaultPrevented, false, "祖先容器 hidden 时必须避让");
    outerWrapper.hidden = false;

    hostEl.style.display = "none";
    assert.equal(dispatchAltDown(doc).defaultPrevented, false, "hostEl display:none 时必须避让");
    hostEl.style.display = "";

    // 4. 恢复正常无遮挡状态后，Alt+ArrowDown 正常导航且先调用 onBeforeScrollNavigate
    eventOrder.length = 0;
    followMessages = true;
    const okEvt = dispatchAltDown(doc);
    assert.equal(okEvt.defaultPrevented, true, "正常状态下 Alt+ArrowDown 应被消费");
    assert.equal(nav.getState().currentEntryIndex, 1);
    assert.deepEqual(eventOrder, ["beforeNavigate", "scroll"]);
    assert.equal(followMessages, false);

    // 5. 本地点击严格先调用 onBeforeScrollNavigate 再滚动并退出 followMessages
    const ticks = nav.getState().railEl.querySelectorAll(".user-msg-nav-tick");
    eventOrder.length = 0;
    followMessages = true;
    ticks[3].dispatchEvent({ type: "click", bubbles: true });
    assert.deepEqual(eventOrder, ["beforeNavigate", "scroll"], "本地点击须严格先调用 onBeforeScrollNavigate 再滚动");
    assert.equal(followMessages, false, "本地点击导航须先退出 followMessages");

    // 6. 按住拖扫同样严格先调用 onBeforeScrollNavigate 再即时滚动
    const rail = nav.getState().railEl;
    rail._rect = { left: 8, top: 100, width: 36, height: 240 };
    eventOrder.length = 0;
    followMessages = true;
    ticks[3].dispatchEvent({ type: "pointerdown", bubbles: true, button: 0, pointerId: 11, clientX: 16, clientY: 142 });
    doc._elementFromPointImpl = () => ticks[5];
    rail.dispatchEvent({ type: "pointermove", bubbles: true, pointerId: 11, clientX: 16, clientY: 166 });
    rail.dispatchEvent({ type: "pointerup", bubbles: true, pointerId: 11, clientX: 16, clientY: 166 });
    assert.deepEqual(eventOrder, ["beforeNavigate", "scroll"], "按住拖扫须严格先调用 onBeforeScrollNavigate 再滚动");
    assert.equal(followMessages, false, "拖扫定位须先退出 followMessages");

    nav.dispose();
  });
});

test("回归 [P1-4]：turnSeq-only 远端项调用 jumpToTurn({ scroll: false }) 并凭 result.turnId 单次 forceInstant 精确滚动高亮（零双跳）", async () => {
  await runWithNavModule(async (mod, { doc }) => {
    const hostEl = createMiniElement("section", doc, "conversation");
    const messagesEl = createMiniElement("div", doc, "messages");
    messagesEl.clientHeight = 500;
    hostEl.append(messagesEl);
    doc.body.append(hostEl);

    // 远端轻目录中的 turnSeq=12 刻意不提供 turnId（turnSeq-only 远端项）
    const remoteEntries = [
      { turnSeq: 10, turnId: "srv-turn-10", role: "user", userPreview: "历史第 10 轮" },
      { turnSeq: 12, role: "user", userPreview: "仅含 turnSeq 的远端历史消息" },
      { turnSeq: 18, turnId: "srv-turn-18", role: "user", userPreview: "本地第 18 轮" },
      { turnSeq: 19, turnId: "srv-turn-19", role: "user", userPreview: "本地第 19 轮" },
    ];
    let localTurns = [makeTurn(18, { id: "srv-turn-18", turnSeq: 18 }), makeTurn(19, { id: "srv-turn-19", turnSeq: 19 })];
    let nodeMap = attachRenderedTurnNodes(doc, messagesEl, localTurns, { spacingPx: 260, contentLeft: 80 });

    const jumpRequests = [];
    const beforeNavigateCalls = [];
    const nav = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => "thread-p14",
      getOwnerScope: () => "local",
      getTurns: () => localTurns,
      getTurnNode: id => nodeMap.get(id) || null,
      readTurnIndex: async () => ({ ok: true, entries: remoteEntries }),
      onBeforeScrollNavigate: () => {
        beforeNavigateCalls.push(messagesEl._scrollCalls.length);
      },
      jumpToTurn: async req => {
        jumpRequests.push(req);
        // 生产中 scroll: false 时 session-reader/history-view 只负责挂载节点不执行 scrollToRenderedTurn，
        // 这里模拟服务端解包回写带有真实 server turnId 的轮次并挂载到 DOM。
        assert.equal(req.scroll, false, "导航栏调用 jumpToTurn 必须显式传 scroll: false 防止双次冲突滚动");
        const loadedTurn = makeTurn(12, {
          id: "srv-turn-12",
          turnSeq: 12,
          userText: "仅含 turnSeq 的远端历史消息",
          replyText: "服务端补载回来的完整回答",
        });
        localTurns = [loadedTurn];
        nodeMap = attachRenderedTurnNodes(doc, messagesEl, localTurns, { spacingPx: 260, contentLeft: 80 });
        return { ok: true, mode: "detached", turnId: "srv-turn-12", turnSeq: 12 };
      },
      getLeftGutterPx: () => 80,
      isDesktopMain: () => true,
      flashDurationMs: 80,
    });

    nav.mount();
    nav.refresh({ immediate: true });
    await flushMicrotasks();

    const ticks = nav.getState().railEl.querySelectorAll(".user-msg-nav-tick");
    assert.equal(ticks.length, 4);
    assert.equal(ticks[1].dataset.entryKey, "seq:12");
    assert.equal(ticks[1].dataset.turnId, undefined);

    // 聚焦后点击该 turnSeq-only 远端项
    ticks[1].focus();
    const previewEl = nav.getState().previewEl;
    assert.equal(previewEl.hidden, false, "聚焦刻度后预览卡应处于打开态");
    assert.equal(ticks[1].getAttribute("data-proximity"), "0", "初始聚焦态目标刻度波浪梯度应为 0");
    assert.equal(ticks[0].getAttribute("data-proximity"), "1");
    assert.equal(ticks[2].getAttribute("data-proximity"), "1");

    // 监听 previewEl.hidden 与 aria-hidden 变更轨迹，严格验证晋升 key 期间绝不先 hidePreview 再重开
    const hiddenTransitions = [];
    let hiddenBacking = previewEl.hidden;
    Object.defineProperty(previewEl, "hidden", {
      configurable: true,
      get() {
        return hiddenBacking;
      },
      set(val) {
        hiddenBacking = Boolean(val);
        hiddenTransitions.push(hiddenBacking);
      },
    });
    const origSetAttr = previewEl.setAttribute.bind(previewEl);
    const ariaHiddenTransitions = [];
    previewEl.setAttribute = (name, value) => {
      if (name === "aria-hidden") ariaHiddenTransitions.push(String(value));
      return origSetAttr(name, value);
    };

    const scrollsBeforeClick = messagesEl._scrollCalls.length;
    ticks[1].dispatchEvent({ type: "click", bubbles: true });
    await flushMicrotasks();

    assert.equal(jumpRequests.length, 1);
    assert.equal(jumpRequests[0].turnId, null);
    assert.equal(jumpRequests[0].turnSeq, 12);
    assert.equal(jumpRequests[0].scroll, false);

    // 补载晋升 key（seq:12 -> srv-turn-12）期间零 hidePreview 闪烁，波浪态完整保持
    assert.equal(hiddenTransitions.includes(true), false, "turnSeq-only 补载晋升 key 期间绝不得触发 hidePreview 关闭预览卡");
    assert.equal(ariaHiddenTransitions.includes("true"), false, "turnSeq-only 补载晋升 key 期间 aria-hidden 绝不得变为 true");
    assert.equal(previewEl.hidden, false);
    assert.equal(previewEl.dataset.entryKey, "srv-turn-12", "预览卡 entryKey 必须原地晋升为真实 turnId");
    assert.equal(nav.getState().hoveredIndex, 1, "补载晋升 key 后 hoveredIndex 须保持不变");
    const updatedTicks = nav.getState().railEl.querySelectorAll(".user-msg-nav-tick");
    assert.equal(updatedTicks[1].getAttribute("data-proximity"), "0", "补载晋升后目标刻度波浪梯度必须保持为 0");
    assert.equal(updatedTicks[0].getAttribute("data-proximity"), "1", "补载晋升后邻近刻度波浪梯度必须保持为 1");
    assert.equal(updatedTicks[2].getAttribute("data-proximity"), "1", "补载晋升后邻近刻度波浪梯度必须保持为 1");
    assert.equal(updatedTicks[3].getAttribute("data-proximity"), "2", "补载晋升后次邻刻度波浪梯度必须保持为 2");

    // 仅发生恰好 1 次即时滚动（forceInstant: true -> behavior: "auto"），且先调用 onBeforeScrollNavigate
    assert.equal(beforeNavigateCalls.length, 1);
    assert.equal(beforeNavigateCalls[0], scrollsBeforeClick, "onBeforeScrollNavigate 必须发生在单次滚动之前");
    assert.equal(messagesEl._scrollCalls.length, scrollsBeforeClick + 1, "跨窗定位必须仅执行单次滚动，零双跳");
    assert.equal(messagesEl._scrollCalls.at(-1).behavior, "auto", "远端跳定位必须以 forceInstant: true 瞬时落位");

    // 凭 result.turnId 精准定位到 srv-turn-12 气泡并挂上高亮闪烁
    const targetBubble = nodeMap.get("srv-turn-12")?.querySelector(".user-bubble");
    assert.ok(targetBubble, "应解析到 srv-turn-12 对应的真实用户气泡");
    assert.equal(targetBubble.classList.contains("user-msg-nav-flash"), true, "定位到达后必须高亮闪烁目标气泡");
    assert.equal(nav.getState().currentEntryIndex, 1, "currentEntryIndex 必须精确同步至 turnSeq=12 对应项");
    assert.equal(nav.getState().previewEl.querySelector(".user-msg-nav-preview-reply").textContent, "服务端补载回来的完整回答");

    nav.dispose();
  });
});

test("回归 [Round 2 P2-1]：turnSeq-only 补载晋升 key 后若目标 DOM 节点缺失，零 hidePreview 且预览卡原地直接展示失败文案", async () => {
  await runWithNavModule(async (mod, { doc }) => {
    const hostEl = createMiniElement("section", doc, "conversation");
    const messagesEl = createMiniElement("div", doc, "messages");
    messagesEl.clientHeight = 500;
    hostEl.append(messagesEl);
    doc.body.append(hostEl);

    const remoteEntries = [
      { turnSeq: 10, turnId: "srv-turn-10", role: "user", userPreview: "历史第 10 轮" },
      { turnSeq: 12, role: "user", userPreview: "DOM 缺失的远端历史消息" },
      { turnSeq: 18, turnId: "srv-turn-18", role: "user", userPreview: "本地第 18 轮" },
      { turnSeq: 19, turnId: "srv-turn-19", role: "user", userPreview: "本地第 19 轮" },
    ];
    let localTurns = [makeTurn(18, { id: "srv-turn-18", turnSeq: 18 }), makeTurn(19, { id: "srv-turn-19", turnSeq: 19 })];
    const nodeMap = attachRenderedTurnNodes(doc, messagesEl, localTurns, { spacingPx: 260, contentLeft: 80 });
    const notices = [];

    const nav = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => "thread-p21-missing-dom",
      getOwnerScope: () => "local",
      getTurns: () => localTurns,
      // 刻意不将 srv-turn-12 挂载进 nodeMap，模拟补载返回后目标 DOM 节点缺失
      getTurnNode: id => nodeMap.get(id) || null,
      readTurnIndex: async () => ({ ok: true, entries: remoteEntries }),
      notice: (msg, isError) => {
        notices.push({ msg, isError });
      },
      jumpToTurn: async () => {
        localTurns = [
          makeTurn(12, {
            id: "srv-turn-12",
            turnSeq: 12,
            userText: "DOM 缺失的远端历史消息",
            replyText: "服务端有记录但 DOM 被回退",
          }),
        ];
        return { ok: true, mode: "detached", turnId: "srv-turn-12", turnSeq: 12 };
      },
      getLeftGutterPx: () => 80,
      isDesktopMain: () => true,
      flashDurationMs: 80,
    });

    nav.mount();
    nav.refresh({ immediate: true });
    await flushMicrotasks();

    const ticks = nav.getState().railEl.querySelectorAll(".user-msg-nav-tick");
    assert.equal(ticks[1].dataset.entryKey, "seq:12");
    ticks[1].focus();

    const previewEl = nav.getState().previewEl;
    assert.equal(previewEl.hidden, false);
    const hiddenTransitions = [];
    let hiddenBacking = previewEl.hidden;
    Object.defineProperty(previewEl, "hidden", {
      configurable: true,
      get() {
        return hiddenBacking;
      },
      set(val) {
        hiddenBacking = Boolean(val);
        hiddenTransitions.push(hiddenBacking);
      },
    });

    ticks[1].dispatchEvent({ type: "click", bubbles: true });
    await flushMicrotasks();

    assert.equal(hiddenTransitions.includes(true), false, "目标 DOM 缺失失败时绝不得先 hidePreview 关闭预览卡");
    assert.equal(previewEl.hidden, false, "目标 DOM 缺失时预览卡须保持打开以展示失败文案");
    assert.equal(previewEl.dataset.entryKey, "srv-turn-12");
    assert.equal(nav.getState().hoveredIndex, 1, "失败路径下波浪 hoveredIndex 须保持完整");
    const updatedTicks = nav.getState().railEl.querySelectorAll(".user-msg-nav-tick");
    assert.equal(updatedTicks[1].getAttribute("data-proximity"), "0");
    assert.equal(updatedTicks[0].getAttribute("data-proximity"), "1");
    assert.equal(updatedTicks[2].getAttribute("data-proximity"), "1");

    const replyEl = previewEl.querySelector(".user-msg-nav-preview-reply");
    assert.equal(replyEl.className.includes("is-error"), true, "预览卡回复区须原地切换为 .is-error 样式");
    assert.equal(replyEl.textContent, "目标消息已被删除或回退，无法定位");
    assert.equal(notices.length, 1);
    assert.equal(notices[0].isError, true);

    nav.dispose();
  });
});

// ---------------------------------------------------------------------------
// 7. ARCH-004 Round 1 审查回归：导航近底防误 reengage、补载刻度刷新、拖扫虚拟卸载与父链环防御
// ---------------------------------------------------------------------------

test("回归 [ARCH-004 R1 / 项 1]：受控导航滚动收口（含 smooth 多帧与 Alt+ArrowDown）距底 <= 24px 绝不误触发 reengage 与已读，仅主动手势恢复", async () => {
  const { createAutoFollowScroller } = await import("../assets/harness/ui/scroll-follow.js");
  await runWithNavModule(async (mod, { doc }) => {
    const hostEl = createMiniElement("section", doc, "conversation");
    const messagesEl = createMiniElement("div", doc, "messages");
    messagesEl.clientHeight = 500;
    messagesEl.scrollHeight = 1400; // maxScrollTop = 900
    messagesEl.scrollTop = 520;
    hostEl.append(messagesEl);
    doc.body.append(hostEl);

    const turns = Array.from({ length: 5 }, (_, i) =>
      makeTurn(i, {
        id: `turn-nav-${i}`,
        turnSeq: i,
        userText: `第 ${i} 条用户消息`,
        replyText: `第 ${i} 条回复`,
      }),
    );
    const nodeMap = attachRenderedTurnNodes(doc, messagesEl, turns, { spacingPx: 220, contentLeft: 80 });
    // attachRenderedTurnNodes 将第 5 轮（index 4）放在 sectionTop = 20 + 4 * 220 = 900，targetTop = 900 - 24 = 876；
    // 设 scrollHeight = 1386（maxScrollTop = 886），则落点 876 距底仅 10px（<= 24px），且 876 - 520 = 356 <= 500 触发 smooth。
    messagesEl.scrollHeight = 1386;
    messagesEl.scrollTop = 520;
    messagesEl._rect = { left: 0, top: 0, width: 900, height: 500 };

    const reengageReasons = [];
    let readCount = 0;
    const scrollFollow = createAutoFollowScroller(messagesEl, {
      reengageThresholdPx: 24,
      upwardHoldMs: 250,
      initialFollow: false,
      listenKeys: true,
      onReengage: ({ reason }) => {
        reengageReasons.push(reason);
        readCount += 1;
      },
    });
    scrollFollow.syncTop(messagesEl.scrollTop);

    // 模拟真实浏览器 smooth 滚动：调用 scrollTo({ top, behavior: "smooth" }) 时不立即跳终态，而是记录待多帧推进
    const pendingSmoothScrolls = [];
    messagesEl.scrollTo = opts => {
      const top = typeof opts === "object" ? opts.top : opts;
      const behavior = typeof opts === "object" ? opts.behavior || "auto" : "auto";
      messagesEl._scrollCalls.push({ top, behavior });
      if (behavior === "smooth") {
        pendingSmoothScrolls.push(top);
      } else {
        messagesEl.scrollTop = top;
      }
    };

    const navScrollInvocations = [];
    const performNavigationScroll = ({ top = null, node = null, behavior = "auto", smooth = false, reason = "nav" }) => {
      navScrollInvocations.push({ top, behavior, smooth, reason });
      scrollFollow.setFollow(false);
      scrollFollow.beginProgrammaticNavigation({ smooth, targetTop: top, durationMs: smooth ? 1200 : 160 });
      if (top != null) {
        messagesEl.scrollTo({ top, behavior });
      } else if (node) {
        node.scrollIntoView?.({ block: "start", behavior });
      }
      scrollFollow.syncTop(messagesEl.scrollTop);
      return true;
    };

    const nav = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => "thread-r1-near-bottom",
      getOwnerScope: () => "local",
      getTurns: () => turns,
      getTurnNode: id => nodeMap.get(id) || null,
      readTurnIndex: async () => ({ ok: true, entries: [] }),
      onBeforeScrollNavigate: () => {
        scrollFollow.setFollow(false);
      },
      performNavigationScroll,
      getLeftGutterPx: () => 80,
      isDesktopMain: () => true,
      flashDurationMs: 0,
    });

    nav.mount();
    nav.refresh({ immediate: true });
    await flushMicrotasks();

    const ticks = nav.getState().railEl.querySelectorAll(".user-msg-nav-tick");
    assert.equal(ticks.length, 5);

    // 1) 点击末条刻度触发 smooth 多帧导航到距底 10px（<= 24px）处
    ticks[4].dispatchEvent({ type: "click", bubbles: true });
    await flushMicrotasks();
    assert.equal(navScrollInvocations.length, 1);
    assert.equal(navScrollInvocations[0].smooth, true, "距离 <= 1 视口应走 smooth 导航");
    assert.equal(pendingSmoothScrolls.at(-1), 876);

    // 模拟浏览器多帧平滑动画派发中间帧与终态帧 scroll（520 -> 680 -> 820 -> 870 -> 876，末两帧均距底 <= 24px）
    for (const frameTop of [680, 820, 870, 876]) {
      messagesEl.scrollTop = frameTop;
      messagesEl.dispatchEvent({ type: "scroll" });
    }
    assert.equal(scrollFollow.follow, false, "smooth 导航多帧逼近距底 <= 24px 绝不得触发 reengage");
    assert.equal(reengageReasons.length, 0);
    assert.equal(readCount, 0, "导航至近底消息绝不得误上报已读");

    // 2) 焦点在 messagesEl 内按 Alt+ArrowDown：既不触发 scroll-follow 键盘 reengage，也不因导航滚动 reengage
    messagesEl.scrollTop = 780;
    scrollFollow.syncTop(780);
    const altDownEvent = {
      type: "keydown",
      key: "ArrowDown",
      altKey: true,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      target: messagesEl,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    messagesEl.dispatchEvent(altDownEvent);
    assert.equal(scrollFollow.follow, false, "Alt+ArrowDown 不得被 scroll-follow 误判为普通 ArrowDown 触发 reengage");
    doc.dispatchEvent(altDownEvent);
    await flushMicrotasks();
    for (const frameTop of [840, 876]) {
      messagesEl.scrollTop = frameTop;
      messagesEl.dispatchEvent({ type: "scroll" });
    }
    assert.equal(scrollFollow.follow, false, "Alt+ArrowDown 导航到距底 <= 24px 同样绝不得触发 reengage");
    assert.equal(readCount, 0);

    // 3) 用户主动向下滚轮：立即解除导航锁、恢复 follow=true 并上报已读
    messagesEl.dispatchEvent({
      type: "wheel",
      deltaY: 60,
      deltaX: 0,
      deltaMode: 0,
      target: messagesEl,
      defaultPrevented: false,
    });
    assert.equal(scrollFollow.follow, true, "用户主动向下滚轮必须恢复贴底跟随");
    assert.deepEqual(reengageReasons, ["wheel"]);
    assert.equal(readCount, 1);

    // 4) 再次脱附后经导航到距底 10px，验证主动触摸下滑（touchmove dy < 0）恢复 follow 与已读
    scrollFollow.disengage({ holdUpward: false, reason: "test" });
    messagesEl.scrollTop = 700;
    scrollFollow.syncTop(700);
    ticks[4].dispatchEvent({ type: "click", bubbles: true });
    await flushMicrotasks();
    messagesEl.scrollTop = 876;
    messagesEl.dispatchEvent({ type: "scroll" });
    assert.equal(scrollFollow.follow, false);
    assert.equal(readCount, 1);

    messagesEl.dispatchEvent({ type: "touchstart", touches: [{ clientX: 100, clientY: 300 }] });
    messagesEl.dispatchEvent({
      type: "touchmove",
      touches: [{ clientX: 100, clientY: 260 }], // dy = -40 -> 向下翻阅
      target: messagesEl,
      defaultPrevented: false,
    });
    assert.equal(scrollFollow.follow, true, "用户主动触摸下滑必须解除导航锁并恢复跟随");
    assert.equal(readCount, 2);

    nav.dispose();
    scrollFollow.dispose();
  });
});

test("回归 [ARCH-004 R1 / 项 2]：远端刻度补载后 groupNavigationEntries 识别状态变化，syncExistingGroupTicks 同步 loaded / itemId / aria-label", async () => {
  await runWithNavModule(async (mod, { doc }) => {
    const hostEl = createMiniElement("section", doc, "conversation");
    const messagesEl = createMiniElement("div", doc, "messages");
    messagesEl.clientHeight = 600;
    hostEl.append(messagesEl);
    doc.body.append(hostEl);

    const remoteEntries = [
      { turnSeq: 0, turnId: "t-0", role: "user", userPreview: "远端第 0 轮截断预览" },
      { turnSeq: 1, turnId: "t-1", role: "user", userPreview: "远端第 1 轮截断预览" },
      { turnSeq: 2, turnId: "t-2", role: "user", userPreview: "本地第 2 轮" },
      { turnSeq: 3, turnId: "t-3", role: "user", userPreview: "本地第 3 轮" },
    ];
    let localTurns = [
      makeTurn(2, { id: "t-2", turnSeq: 2, userId: "u-2", userText: "本地第 2 轮" }),
      makeTurn(3, { id: "t-3", turnSeq: 3, userId: "u-3", userText: "本地第 3 轮" }),
    ];

    const nav = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => "thread-r1-tick-sync",
      getOwnerScope: () => "local",
      getTurns: () => localTurns,
      readTurnIndex: async () => ({ ok: true, entries: remoteEntries }),
      getLeftGutterPx: () => 80,
      isDesktopMain: () => true,
    });

    nav.mount();
    nav.refresh({ immediate: true });
    await flushMicrotasks();

    const firstGroupElBefore = nav.getState().railEl.children[0];
    const ticksBefore = nav.getState().railEl.querySelectorAll(".user-msg-nav-tick");
    assert.equal(ticksBefore[0].dataset.loaded, "false");
    assert.equal(ticksBefore[0].dataset.itemId, undefined);
    assert.equal(ticksBefore[0].getAttribute("aria-label"), "第 1 条用户消息：远端第 0 轮截断预览");

    // 模拟远端第 0 轮已补载至本地 turns（loaded: false -> true、补齐 itemId 与完整预览）
    const hydratedTurn0 = makeTurn(0, { id: "t-0", turnSeq: 0, userText: "补载后的完整第 0 轮提问内容" });
    hydratedTurn0.items[0].id = "u-hydrated-0";
    localTurns = [hydratedTurn0, ...localTurns];
    nav.refresh({ immediate: true });
    await flushMicrotasks();

    assert.strictEqual(nav.getState().railEl.children[0], firstGroupElBefore, "同分组刻度数不变时应原位复用分组 DOM 节点");
    const ticksAfter = nav.getState().railEl.querySelectorAll(".user-msg-nav-tick");
    assert.strictEqual(ticksAfter[0], ticksBefore[0], "同位置刻度按钮应原位同步属性不闪烁");
    assert.equal(ticksAfter[0].dataset.loaded, "true", "补载后 tick.dataset.loaded 必须更新为 true");
    assert.equal(ticksAfter[0].dataset.itemId, "u-hydrated-0", "补载后 tick.dataset.itemId 必须同步为真实 itemId");
    assert.equal(ticksAfter[0].getAttribute("aria-label"), "第 1 条用户消息：补载后的完整第 0 轮提问内容");
    // 未补载的第 1 轮保持 loaded="false"
    assert.equal(ticksAfter[1].dataset.loaded, "false");

    nav.dispose();
  });
});

test("回归 [ARCH-004 R1 / 项 7a & 7b]：拖扫命中已加载但虚拟卸载轮次经 scrollToVirtualTurn 定位，且父链环节点零死循环", async () => {
  await runWithNavModule(async (mod, { doc }) => {
    const hostEl = createMiniElement("section", doc, "conversation");
    const messagesEl = createMiniElement("div", doc, "messages");
    messagesEl.clientHeight = 500;
    messagesEl.scrollHeight = 3000;
    hostEl.append(messagesEl);
    doc.body.append(hostEl);

    const remoteEntries = [
      { turnSeq: 0, turnId: "t-remote-0", role: "user", userPreview: "未加载远端第 0 轮" },
      { turnSeq: 1, turnId: "t-virtual-1", role: "user", userPreview: "已加载但虚拟卸载第 1 轮" },
      { turnSeq: 2, turnId: "t-mounted-2", role: "user", userPreview: "已挂载第 2 轮" },
      { turnSeq: 3, turnId: "t-mounted-3", role: "user", userPreview: "已挂载第 3 轮" },
    ];
    const localTurns = [
      makeTurn(1, { id: "t-virtual-1", turnSeq: 1, userId: "u-v1", userText: "已加载但虚拟卸载第 1 轮" }),
      makeTurn(2, { id: "t-mounted-2", turnSeq: 2, userId: "u-m2", userText: "已挂载第 2 轮" }),
      makeTurn(3, { id: "t-mounted-3", turnSeq: 3, userId: "u-m3", userText: "已挂载第 3 轮" }),
    ];
    // 仅挂载 t-mounted-2 与 t-mounted-3，t-virtual-1 已在本地 turns 中但 DOM 被虚拟卸载
    const nodeMap = attachRenderedTurnNodes(doc, messagesEl, localTurns.slice(1), { spacingPx: 260, contentLeft: 80 });

    const virtualScrubCalls = [];
    const jumpCalls = [];
    const nav = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => "thread-r1-scrub-virtual",
      getOwnerScope: () => "local",
      getTurns: () => localTurns,
      getTurnNode: id => nodeMap.get(id) || null,
      readTurnIndex: async () => ({ ok: true, entries: remoteEntries }),
      jumpToTurn: async req => {
        jumpCalls.push(req);
        return { ok: true };
      },
      scrollToVirtualTurn: req => {
        virtualScrubCalls.push(req);
        messagesEl.scrollTop = 320;
        return true;
      },
      getLeftGutterPx: () => 80,
      isDesktopMain: () => true,
    });

    nav.mount();
    nav.refresh({ immediate: true });
    await flushMicrotasks();

    const railEl = nav.getState().railEl;
    const ticks = railEl.querySelectorAll(".user-msg-nav-tick");
    assert.equal(ticks.length, 4);

    // 7a) 按住从第 3 条拖扫至已加载但 DOM 虚拟卸载的第 1 条（index=1）
    railEl.dispatchEvent({ type: "pointerdown", button: 0, pointerId: 11, clientY: 42, target: ticks[3] });
    railEl.dispatchEvent({ type: "pointermove", pointerId: 11, clientY: 18, target: ticks[1] });
    assert.equal(virtualScrubCalls.length, 1, "拖扫命中已加载但虚拟卸载轮次必须调用 scrollToVirtualTurn 定位");
    assert.equal(virtualScrubCalls[0].turnId, "t-virtual-1");
    assert.equal(messagesEl.scrollTop, 320);
    assert.equal(nav.getState().currentEntryIndex, 1, "虚拟拖扫成功后应同步刷新当前阅读标记");
    assert.equal(jumpCalls.length, 0, "拖扫严禁触发远程 jumpToTurn 补载");

    // 继续扫过未加载远端项（index=0）：严禁触发 scrollToVirtualTurn 或 jumpToTurn
    railEl.dispatchEvent({ type: "pointermove", pointerId: 11, clientY: 6, target: ticks[0] });
    assert.equal(virtualScrubCalls.length, 1, "扫过未加载远端项不得触发 scrollToVirtualTurn");
    assert.equal(jumpCalls.length, 0, "扫过未加载远端项不得触发远程补载");
    railEl.dispatchEvent({ type: "pointerup", pointerId: 11 });

    // 7b) 父链成环防御：同时构造环状 target 与环状 hostEl.parentElement 触发 Alt+ArrowDown，验证安全退出不死循环
    const cyclicA = createMiniElement("div", doc);
    const cyclicB = createMiniElement("div", doc);
    cyclicA.parentElement = cyclicB;
    cyclicB.parentElement = cyclicA;
    const origHostParent = hostEl.parentElement;
    hostEl.parentElement = cyclicA;
    try {
      const keyEvt = {
        type: "keydown",
        key: "ArrowDown",
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        target: cyclicA,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };
      const notPrevented = doc.dispatchEvent(keyEvt);
      assert.equal(notPrevented, false, "环状父链下经 guard < 2048 保护安全终止并正常消费 Alt+ArrowDown 快捷键");
      assert.equal(nav.getState().currentEntryIndex, 2, "快捷键导航应前进至下一已加载轮次");
    } finally {
      hostEl.parentElement = origHostParent;
      cyclicA.parentElement = null;
      cyclicB.parentElement = null;
    }

    nav.dispose();
  });
});

// ---------------------------------------------------------------------------
// 13. ARCH-R02 复核补充：503 sessionStoreSyncing 提示与重试 + 导航失败禁显内部原因码
// ---------------------------------------------------------------------------

test("ARCH-R02: /api/read/turnIndex 返回 503 sessionStoreSyncing 时展示服务端中文消息并提供重试按钮，点击重试后恢复目录", async () => {
  await runWithNavModule(async (mod, { doc }) => {
    const hostEl = createMiniElement("section", doc, "conversation");
    const messagesEl = createMiniElement("div", doc, "messages");
    messagesEl.clientHeight = 500;
    hostEl.append(messagesEl);
    doc.body.append(hostEl);

    const serverMsg = "会话记录正在同步中，请稍后重试";
    const notices = [];
    let fetchAttempt = 0;
    const remoteEntries = Array.from({ length: 5 }, (_, i) => ({
      turnId: `t-sync-${i}`,
      turnSeq: i,
      userPreview: `远端同步问题 #${i}`,
      replyPreview: `远端回复 #${i}`,
    }));

    const nav = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => "thread-r02-index-sync",
      getOwnerScope: () => "local",
      getTurns: () => [],
      getLeftGutterPx: () => 80,
      isDesktopMain: () => true,
      notice: (msg, err) => notices.push({ msg, err }),
      readTurnIndex: async () => {
        fetchAttempt++;
        if (fetchAttempt === 1) {
          throw Object.assign(new Error(serverMsg), { code: 503, errorCode: "sessionStoreSyncing" });
        }
        return { ok: true, entries: remoteEntries };
      },
    });

    nav.mount();
    nav.refresh({ immediate: true });
    await flushMicrotasks();

    const st1 = nav.getState();
    assert.equal(fetchAttempt, 1);
    assert.equal(st1.visible, true, "turnIndex 同步中时应展示重试提示区");
    assert.equal(st1.turnIndexSyncError, serverMsg);
    assert.equal(st1.syncNoticeEl.hidden, false);
    assert.ok(st1.syncNoticeEl.textContent.includes(serverMsg), "应直接展示服务端中文消息");
    assert.ok(
      notices.some(item => item.msg === serverMsg && item.err === true),
      "应通过 notice 弹出服务端中文提示",
    );
    assert.equal(st1.syncRetryBtn.disabled, false);

    // 点击“重试”按钮重新请求 /api/read/turnIndex 并恢复完整目录
    st1.syncRetryBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const st2 = nav.getState();
    assert.equal(fetchAttempt, 2, "点击重试按钮必须再次请求 /api/read/turnIndex");
    assert.equal(st2.turnIndexSyncError, "");
    assert.equal(st2.syncNoticeEl.hidden, true, "重试成功后应隐藏同步提示");
    assert.equal(st2.entryCount, 5, "重试成功后应渲染全部 5 条远端目录项");
    nav.dispose();
  });
});

test("ARCH-R02: /api/read/turnsAround 503 同步中支持预览卡重试恢复，且导航失败绝不显示 not_found_or_unavailable 等内部原因码", async () => {
  await runWithNavModule(async (mod, { doc, statusMod }) => {
    const hostEl = createMiniElement("section", doc, "conversation");
    const messagesEl = createMiniElement("div", doc, "messages");
    messagesEl.clientHeight = 500;
    hostEl.append(messagesEl);
    doc.body.append(hostEl);

    const serverMsg = "会话记录正在同步中，请稍后重试";
    const remoteEntries = Array.from({ length: 5 }, (_, i) => ({
      turnId: `t-jump-${i}`,
      turnSeq: i,
      userPreview: `远端问题 #${i}`,
      replyPreview: `远端回复 #${i}`,
    }));
    const localTurns = [makeTurn(3, { id: "t-jump-3", turnSeq: 3 }), makeTurn(4, { id: "t-jump-4", turnSeq: 4 })];
    const nodeMap = attachRenderedTurnNodes(doc, messagesEl, localTurns, { spacingPx: 220, contentLeft: 80 });

    const notices = [];
    let jumpMode = "not_found";
    let jumpCalls = 0;

    const nav = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => "thread-r02-jump-sync",
      getOwnerScope: () => "local",
      getTurns: () => localTurns,
      getTurnNode: id => nodeMap.get(id) || null,
      readTurnIndex: async () => ({ ok: true, entries: remoteEntries }),
      notice: (msg, err) => notices.push({ msg, err }),
      jumpToTurn: async req => {
        jumpCalls++;
        if (jumpMode === "not_found") {
          return { ok: false, reason: "not_found_or_unavailable" };
        }
        if (jumpMode === "syncing") {
          return {
            ok: false,
            reason: "session_store_syncing",
            errorCode: "sessionStoreSyncing",
            message: serverMsg,
            retryable: true,
          };
        }
        const loadedTurn = makeTurn(0, { id: req.turnId || "t-jump-0", turnSeq: 0 });
        localTurns.unshift(loadedTurn);
        const added = attachRenderedTurnNodes(doc, messagesEl, [loadedTurn], { spacingPx: 220, contentLeft: 80 });
        for (const [k, v] of added) nodeMap.set(k, v);
        return { ok: true, turnId: loadedTurn.id, turnSeq: 0, node: nodeMap.get(loadedTurn.id) };
      },
      getLeftGutterPx: () => 80,
      isDesktopMain: () => true,
    });

    nav.mount();
    nav.refresh({ immediate: true });
    await flushMicrotasks();

    const railEl = nav.getState().railEl;
    const ticks = railEl.querySelectorAll(".user-msg-nav-tick");
    assert.equal(ticks.length, 5);

    // 1) 触发预览卡打开并点击未加载项（jumpToTurn 返回 { ok: false, reason: "not_found_or_unavailable" }）
    railEl.dispatchEvent({ type: "focusin", target: ticks[0] });
    railEl.dispatchEvent({ type: "click", target: ticks[0] });
    await flushMicrotasks();

    const stNotFound = nav.getState();
    assert.equal(jumpCalls, 1);
    const notFoundReply = stNotFound.previewEl.querySelector(".user-msg-nav-preview-reply").textContent;
    assert.ok(notFoundReply.length > 0 && /[\u4e00-\u9fff]/.test(notFoundReply), `失败提示应为可读中文，实得：${notFoundReply}`);
    assert.ok(!notFoundReply.includes("not_found_or_unavailable"), "预览卡错误提示绝不得包含内部原因码 not_found_or_unavailable");
    assert.ok(
      notices.every(n => !String(n.msg).includes("not_found_or_unavailable")),
      "Toast 提示绝不得包含内部原因码 not_found_or_unavailable",
    );
    assert.equal(stNotFound.previewRetryBtn.hidden, false, "跳转失败后预览卡应显示重试按钮");

    // 2) 校验 formatNavJumpFailureMessage（由 user-message-nav-status.js 独占导出，原模块不再重新导出）对其余内部原因码一律转译为中文
    assert.equal("formatNavJumpFailureMessage" in mod, false, "user-message-nav.js 不得再重新导出 formatNavJumpFailureMessage");
    for (const rawCode of ["not_found_or_unavailable", "aborted_or_stale", "disposed_or_unbound", "read_failed"]) {
      const text = statusMod.formatNavJumpFailureMessage({ ok: false, reason: rawCode });
      assert.ok(!text.includes(rawCode), `formatNavJumpFailureMessage 不得原样输出 ${rawCode}，实得：${text}`);
      assert.ok(/[\u4e00-\u9fff]/.test(text), `formatNavJumpFailureMessage 应输出中文，实得：${text}`);
    }

    // 3) 切换为 503 sessionStoreSyncing 并点击预览卡“重试”按钮 → 展示服务端中文文案且继续提供重试
    jumpMode = "syncing";
    stNotFound.previewRetryBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    assert.equal(jumpCalls, 2);
    const syncingReply = nav.getState().previewEl.querySelector(".user-msg-nav-preview-reply").textContent;
    assert.equal(syncingReply, serverMsg, "turnsAround 503 时预览卡必须展示服务端中文消息");
    assert.equal(notices[notices.length - 1]?.msg, serverMsg, "turnsAround 503 时 Toast 必须展示服务端中文消息");
    assert.equal(nav.getState().previewRetryBtn.hidden, false, "503 同步中时预览卡必须保留可点击重试按钮");

    // 4) 恢复服务端成功响应，再次点击预览卡“重试”按钮 → 成功加载定位并隐藏重试按钮
    jumpMode = "ok";
    nav.getState().previewRetryBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    assert.equal(jumpCalls, 3, "再次点击预览卡重试按钮必须重新调用 jumpToTurn");
    assert.equal(nav.getState().previewRetryBtn.hidden, true, "重试定位成功后应隐藏重试按钮");
    assert.equal(nav.getState().currentEntryIndex, 0, "定位成功后当前阅读索引应落在目标消息 #0");
    nav.dispose();
  });
});

// ---------------------------------------------------------------------------
// 14. ARCH-R22：失败提示禁显英文技术信息 + channels.js 统一 isNetworkFailure 判定
// ---------------------------------------------------------------------------

test("ARCH-R22: formatNavJumpFailureMessage 对网络失败/非服务端异常返回中文提示，服务端带数字 HTTP code 错误原样展示", async () => {
  await runWithNavModule(async (mod, { doc, statusMod, loader }) => {
    const channelsMod = await loader.importModule("channels.js");
    assert.equal(typeof channelsMod.isNetworkFailure, "function", "channels.js 必须导出 isNetworkFailure");
    assert.equal(channelsMod.isNetworkFailure(new TypeError("Failed to fetch")), true);
    assert.equal(channelsMod.isNetworkFailure(new Error("普通错误")), false);
    assert.equal(channelsMod.isNetworkFailure(new DOMException("The operation was aborted", "AbortError")), false);
    assert.equal(channelsMod.isNetworkFailure(null), false);
    assert.equal(channelsMod.isNetworkFailure({}), false);

    // 1) new TypeError("Failed to fetch")（直接传入及嵌套在 result.error 中）均返回中文提示，绝不含 Failed / fetch
    for (const input of [
      new TypeError("Failed to fetch"),
      { ok: false, reason: "read_failed", error: new TypeError("Failed to fetch") },
      { ok: false, reason: "not_found_or_unavailable", error: new TypeError("Load failed") },
      { error: new TypeError("Failed to fetch") },
    ]) {
      const msg = statusMod.formatNavJumpFailureMessage(input, "定位目标历史消息失败");
      assert.equal(msg, "无法连接电脑端服务，请重试。", `网络失败提示应统一为中文，实得：${msg}`);
      assert.ok(!/failed|fetch|load/i.test(msg), `网络失败提示不得包含英文技术信息，实得：${msg}`);
    }

    // 2) 非服务端异常（AbortError、无 code 的脚本错误、裸英文字符串）走中文兜底，绝不拼接 error.message
    const abortErr = new DOMException("The operation was aborted.", "AbortError");
    const abortMsg = statusMod.formatNavJumpFailureMessage({ ok: false, reason: "read_failed", error: abortErr }, "定位目标历史消息失败");
    assert.equal(abortMsg, "加载目标消息失败，请稍后重试");
    assert.ok(!/abort|operation/i.test(abortMsg));

    const scriptErrMsg = statusMod.formatNavJumpFailureMessage(
      { error: new Error("Cannot read properties of undefined (reading 'turns')") },
      "定位目标历史消息失败",
    );
    assert.equal(scriptErrMsg, "定位目标历史消息失败");
    assert.ok(!/cannot|undefined|reading/i.test(scriptErrMsg));

    const rawStringErrMsg = statusMod.formatNavJumpFailureMessage(
      { ok: false, error: "NetworkError when attempting to fetch resource." },
      "目标消息已不存在或加载失败",
    );
    assert.equal(rawStringErrMsg, "目标消息已不存在或加载失败");
    assert.ok(!/networkerror|fetch/i.test(rawStringErrMsg));

    // 3) 服务端返回带数字 HTTP 状态码 code 的中文错误原样展示
    const serverErr503 = Object.assign(new Error("目标会话暂时繁忙，请稍后重试"), { code: 503 });
    assert.equal(statusMod.formatNavJumpFailureMessage(serverErr503), "目标会话暂时繁忙，请稍后重试");
    assert.equal(
      statusMod.formatNavJumpFailureMessage({
        ok: false,
        reason: "not_found_or_unavailable",
        error: Object.assign(new Error("目标轮次已被归档清理"), { code: 404 }),
      }),
      "目标轮次已被归档清理",
    );
    assert.equal(statusMod.formatNavJumpFailureMessage({ ok: false, code: 500, message: "会话存储读取失败，请重试" }), "会话存储读取失败，请重试");

    // 4) 端到端通过 createUserMessageNav 触发网络失败（TypeError("Failed to fetch")）：预览卡与 Toast 均展示中文提示
    const hostEl = createMiniElement("section", doc, "conversation");
    const messagesEl = createMiniElement("div", doc, "messages");
    messagesEl.clientHeight = 500;
    hostEl.append(messagesEl);
    doc.body.append(hostEl);
    const notices = [];
    const loadedTurn = {
      id: "t-r22-4",
      status: "completed",
      items: [
        { id: "u-4", type: "userMessage", content: [{ type: "text", text: "最新消息" }] },
        { id: "a-4", type: "agentMessage", text: "最新回复" },
      ],
    };
    const remoteEntries = Array.from({ length: 5 }, (_, i) => ({
      turnId: `t-r22-${i}`,
      turnSeq: i,
      userPreview: `历史消息 #${i}`,
      replyPreview: `历史回复 #${i}`,
    }));
    const nav = mod.createUserMessageNav({
      hostEl,
      messagesEl,
      getThreadId: () => "thread-r22-network-fail",
      getOwnerScope: () => "local",
      getTurns: () => [loadedTurn],
      readTurnIndex: async () => ({ ok: true, entries: remoteEntries }),
      notice: (msg, err) => notices.push({ msg, err }),
      jumpToTurn: async () => {
        throw new TypeError("Failed to fetch");
      },
      getLeftGutterPx: () => 80,
      isDesktopMain: () => true,
    });
    nav.mount();
    nav.refresh({ immediate: true });
    await flushMicrotasks();

    const railEl = nav.getState().railEl;
    const ticks = railEl.querySelectorAll(".user-msg-nav-tick");
    railEl.dispatchEvent({ type: "focusin", target: ticks[0] });
    railEl.dispatchEvent({ type: "click", target: ticks[0] });
    await flushMicrotasks();

    const st = nav.getState();
    const previewReply = st.previewEl.querySelector(".user-msg-nav-preview-reply").textContent;
    assert.equal(previewReply, "无法连接电脑端服务，请重试。", "导航网络失败时预览卡应展示中文提示");
    assert.ok(!/failed|fetch/i.test(previewReply));
    assert.equal(notices[notices.length - 1]?.msg, "无法连接电脑端服务，请重试。", "导航网络失败时 Toast 应展示中文提示");
    assert.equal(st.previewRetryBtn.hidden, false, "导航网络失败后预览卡应保留重试按钮");
    nav.dispose();
  });
});

test("ARCH-R22: 4 处网络失败调用点统一使用 isNetworkFailure 且原有中文文案保持不变", async () => {
  const noop = () => {};
  const makeEl = (tag, cls = "", text = "") => {
    const el = new TestElement(tag, cls, text);
    el.isConnected = true;
    el.focus = noop;
    el.select = noop;
    el.setSelectionRange = noop;
    return el;
  };
  const globals = remoteBrowserGlobals(makeEl);
  const doc = globals.document;

  await withHarnessMocks(
    {
      ...mockModules(["attachments", "markdown", "notice", "popup", "platform", "mainNavigation", "apply", "lazyPage"], {
        dom: {
          $: sel => (sel === "#app" ? doc.body : null),
          element: makeEl,
          button: (text = "", label = "", onclick = noop, cls = "") => {
            const btn = makeEl("button", cls, text);
            btn.setAttribute("aria-label", label);
            btn.onclick = onclick;
            return btn;
          },
        },
        icons: {
          icon: () => makeEl("span"),
          productLogo: () => makeEl("img"),
          productLogoSrc: () => "/logo.svg",
        },
        api: {
          api: async path => {
            if (path === "/api/login-status") return { locked: false };
            throw new TypeError("Failed to fetch");
          },
        },
        theme: { appearance: { theme: "dark" } },
      }),
      "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
      "ui/mobile-screen.js": {
        acquireWorkspaceInertLock: noop,
        cancelMobileScreenExit: noop,
        clearMobileScreenRoutes: () => ({}),
        enterMobileScreen: noop,
        exitMobileScreen: () => ({ active: false, cancel: noop }),
        hasTopModalOrPopup: () => false,
        releaseWorkspaceInertLock: noop,
        restoreMobileScreenFocus: noop,
        stripRelatedReturnToParent: noop,
        trapMobileScreenTabFocus: noop,
      },
      "ui/workspace-branch.js": {
        createWorkspaceBranch: () => makeEl("div"),
        setWorkspaceBranch: noop,
        workspaceBranchLabel: () => "",
      },
      "session-tools/file-preview-formatters.js": {
        validFileWindow: () => false,
        renderTextWindow: noop,
        virtualSource: () => null,
        validResource: () => false,
        mountFileMedia: noop,
        validFormat: () => false,
        formatNav: () => null,
      },
      "session-tools/file-preview-modal.js": {
        isBinaryPreview: () => false,
        createPreviewModal: () => ({ active: () => false, close: noop, closePreview: noop, dispose: noop }),
        imageValid: () => false,
        revisionValid: () => false,
        richPreview: () => null,
        mountPreviewZoom: noop,
        mountPicture: noop,
        renderArchive: noop,
        renderUnavailableFile: noop,
      },
    },
    async loader => {
      // 1) features/session/connection-state.js（使用真实 channels.js isNetworkFailure）
      const { connectionErrorMessage } = await loader.importModule("features/session/connection-state.js");
      assert.equal(
        connectionErrorMessage(new TypeError("Failed to fetch")),
        "无法连接服务，请检查网络和远程访问地址后重试。",
        "connection-state.js 网络失败文案必须保持不变",
      );

      // 2) session-tools/changes-store.js（使用真实 channels.js isNetworkFailure）
      const { createChangesStore } = await loader.importModule("session-tools/changes-store.js");
      const store = createChangesStore({
        workspace: makeEl("div"),
        getContext: () => ({ deviceId: "dev-r22", cacheScope: "s-r22", threadId: "t-r22", connected: true }),
        onUnauthorized: noop,
        cache: null,
        transport: async () => {
          throw new TypeError("Failed to fetch");
        },
        dom: {
          changesStatus: makeEl("p"),
          fileList: makeEl("div"),
          detail: makeEl("div"),
          fileSearch: makeEl("input"),
          refreshListButton: makeEl("button"),
          refreshDetailButton: makeEl("button"),
          rootLocation: { set: noop },
        },
        hooks: {
          clearDetailControls: noop,
          isDisposed: () => false,
          isOpened: () => true,
          isDetailVisible: () => false,
        },
      });
      await assert.rejects(
        () => store.request("/api/workspace/changes", { threadId: "t-r22" }, new AbortController().signal, store.currentContext()),
        error => {
          assert.equal(error?.message, "无法连接电脑端服务，请检查远程连接后重试。", "changes-store.js 网络失败文案必须保持不变");
          return true;
        },
      );
      store.dispose();

      // 3) session-files.js（使用真实 channels.js isNetworkFailure）
      const { mountSessionFiles } = await loader.importModule("session-files.js");
      const ws = makeEl("div");
      const trig = makeEl("button");
      doc.body.append(ws, trig);
      const filesView = mountSessionFiles({
        workspace: ws,
        trigger: trig,
        getContext: () => ({ deviceId: "dev-r22", cacheScope: "s-r22", threadId: "t-r22" }),
        request: async () => {
          throw new TypeError("Failed to fetch");
        },
      });
      await filesView.open();
      await flushMicrotasks();
      const filesText = ws.textContent;
      assert.ok(filesText.includes("无法连接电脑端服务，请重试。"), `session-files.js 网络失败文案必须保持不变，实得：${filesText}`);
      filesView.dispose();
    },
    { globals },
  );

  // 4) features/session/login.js（使用真实 channels.js isNetworkFailure）
  const loginGlobals = remoteBrowserGlobals(makeEl);
  const loginDoc = loginGlobals.document;
  await withHarnessMocks(
    mockModules(["notice", "popup", "platform", "mainNavigation", "apply"], {
      dom: {
        $: sel => (sel === "#app" ? loginDoc.body : null),
        element: makeEl,
        button: (text = "", label = "", onclick = noop, cls = "") => {
          const btn = makeEl("button", cls, text);
          btn.setAttribute("aria-label", label);
          btn.onclick = onclick;
          return btn;
        },
      },
      icons: {
        icon: () => makeEl("span"),
        productLogo: () => makeEl("img"),
        productLogoSrc: () => "/logo.svg",
      },
      lazyPage: { mountLazyPage: () => noop },
      theme: { appearance: { theme: "dark" } },
      api: {
        api: async path => {
          if (path === "/api/login-status") return { locked: false };
          throw new TypeError("Failed to fetch");
        },
      },
    }),
    async loader => {
      const { showLogin } = await loader.importModule("features/session/login.js");
      showLogin();
      await flushMicrotasks();
      const loginInput = loginDoc.body.querySelector("input");
      const loginForm = loginDoc.body.querySelector("form");
      assert.ok(loginInput && loginForm, "showLogin() 应渲染登录表单与密钥输入框");
      loginInput.value = "test-access-key-r22";
      const submitEvent = { type: "submit", preventDefault: noop };
      if (typeof loginForm.onsubmit === "function") {
        await loginForm.onsubmit(submitEvent);
      }
      for (const listener of loginForm.listeners.get("submit") || []) {
        await listener(submitEvent);
      }
      await flushMicrotasks();
      const loginText = loginDoc.body.textContent;
      assert.ok(loginText.includes("无法连接服务，请检查网络和远程访问地址后重试。"), `login.js 网络失败文案必须保持不变，实得：${loginText}`);
    },
    { globals: loginGlobals },
  );
});
