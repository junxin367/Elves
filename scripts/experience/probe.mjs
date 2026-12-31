// 会话体验自动检查：页面内逐帧探针与帧/位移/出字/代码上色分析（不依赖测试框架）。

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export const pct = (arr, p) => {
  if (!arr.length) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.round((sorted.length - 1) * p))];
};

export const round1 = v => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);

/**
 * 估算 Markdown 正文渲染为页面可见文本后的无空白正文字符串（剥离块级/行内语法标记，不删正文内容）。
 * 供 E1/E2b/E11/E25 统一复用，避免多处复制剥离逻辑产生漂移。
 */
export function expectedVisibleMarkdownText(md) {
  const lines = String(md || "")
    .replace(/\r\n/g, "\n")
    .split("\n");
  let inFence = false;
  const kept = [];
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      kept.push(line);
      continue;
    }
    if (/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line)) continue;
    let s = line;
    if (/^\s*#{1,6}\s+/.test(s)) {
      s = s.replace(/^\s*#{1,6}\s+/, "");
    } else {
      s = s
        .replace(/^\s*>\s?/, "")
        .replace(/^\s*[-*+]\s+/, "")
        .replace(/^\s*\d+\.\s+/, "");
    }
    s = s.replace(/\*\*|__|~~|`/g, "").replace(/\|/g, " ");
    kept.push(s);
  }
  return kept.join("").replace(/\s+/g, "");
}

/**
 * 估算 Markdown 正文渲染为页面可见文本后的非空白字符数（剥离块级/行内语法标记，不删正文内容）。
 * 用于 E1/E2b/E11 同口径核验“最后画出来的正文字数 ≥ 录制正文的 95%”，避免 Markdown 语法符造成误报。
 */
export function expectedVisibleMarkdownChars(md) {
  return expectedVisibleMarkdownText(md).length;
}

/**
 * 构造统一检查结果：
 * - T4：存在页面报错时一律判“不通过”，不受“允许暂时不通过”名单影响，汇总开头写明“页面报错 N 个：<第一条>”；
 * - R1：无页面报错但有未成立的前置条件时，结论为“没测到”，不受“允许暂时不通过”名单影响。
 */
export function makeCheckResult({
  id,
  target,
  device,
  passed = false,
  errors = [],
  unmeasuredReasons = [],
  preconditions = null,
  value = null,
  limit = null,
  summary = "",
  rerunCmd = "",
  retryable = false,
  details = [],
}) {
  const reasons = unmeasuredReasons.filter(Boolean);
  const pageErrors = Array.isArray(errors)
    ? errors
        .map(e =>
          String(e || "")
            .replace(/\s+/g, " ")
            .trim(),
        )
        .filter(Boolean)
    : [];
  if (pageErrors.length > 0) {
    const firstErr = pageErrors[0].slice(0, 160);
    const prefix = `页面报错 ${pageErrors.length} 个：${firstErr}`;
    const tail = reasons.length > 0 ? `未满足前置条件：${reasons.join("；")}` : summary;
    return {
      id,
      target,
      device,
      status: "failed",
      passed: false,
      hasPageErrors: true,
      pageErrors,
      retryable: false,
      unmeasuredReasons: reasons,
      preconditions,
      value,
      limit,
      summary: tail ? `${prefix}；${tail}` : prefix,
      details,
      rerunCmd,
    };
  }
  if (reasons.length > 0) {
    return {
      id,
      target,
      device,
      status: "unmeasured",
      passed: false,
      hasPageErrors: false,
      pageErrors: [],
      retryable: false,
      unmeasuredReasons: reasons,
      preconditions,
      value,
      limit,
      summary: `未满足前置条件：${reasons.join("；")}`,
      details,
      rerunCmd,
    };
  }
  return {
    id,
    target,
    device,
    status: passed ? "passed" : "failed",
    passed: Boolean(passed),
    hasPageErrors: false,
    pageErrors: [],
    retryable: Boolean(retryable),
    unmeasuredReasons: [],
    preconditions,
    value,
    limit,
    summary,
    details,
    rerunCmd,
  };
}

export function frameStatsFromDiffs(diffs) {
  if (!diffs.length) {
    return { frames: 0, avgFps: 0, medianMs: 0, p95Ms: 0, maxMs: 0, slowFramePct: 0, over50MsCount: 0 };
  }
  const total = diffs.reduce((a, b) => a + b, 0);
  return {
    frames: diffs.length,
    avgFps: round1((diffs.length * 1000) / Math.max(1, total)),
    medianMs: round1(pct(diffs, 0.5)),
    p95Ms: round1(pct(diffs, 0.95)),
    maxMs: round1(Math.max(...diffs)),
    slowFramePct: round1((100 * diffs.filter(x => x > 20).length) / diffs.length),
    over50MsCount: diffs.filter(x => x > 50).length,
  };
}

export function mergeFrameStats(windows) {
  const diffs = [];
  for (const frames of windows) {
    if (!Array.isArray(frames)) continue;
    for (let i = 1; i < frames.length; i += 1) {
      const dt = frames[i].t - frames[i - 1].t;
      if (dt > 0) diffs.push(dt);
    }
  }
  return frameStatsFromDiffs(diffs);
}

export function frameStats(frames) {
  return mergeFrameStats([frames]);
}

/**
 * 注入真实工作区页面的轻量探针。
 * 约束（检查项.md 第 3 节）：所有离底、位移与代码上色采样都在这一帧排版完成后通过 user-blocking 任务执行，
 * 不在内容更新与浏览器排版之间采样。
 */
export const PROBE_SOURCE = `(() => {
  if (window.__ux) return;
  const P = (window.__ux = {
    on: false,
    runToken: 0,
    light: false,
    names: false,
    answerIds: [],
    trackCodeColor: false,
    trackView: false,
    rawSymbolsSampler: null,
    fadeSampler: null,
    commitHookWorked: false,
    watch: null,
    frames: [],
    long: [],
    shifts: [],
    commits: [],
    errors: [],
    ids: new WeakMap(),
    nextId: 1,
  });
  const idOf = el => {
    let id = P.ids.get(el);
    if (!id) {
      id = P.nextId++;
      P.ids.set(el, id);
    }
    return id;
  };
  let rid = 0;
  const countWork = fiber => {
    let n = 0;
    let rootWorked = false;
    const stack = [[fiber, false]];
    const names = P.names ? new Map() : null;
    const origins = P.names ? new Map() : null;
    while (stack.length) {
      const [f, up] = stack.pop();
      if (!f) continue;
      const fn = f.tag === 0 || f.tag === 11 || f.tag === 14 || f.tag === 15 || f.tag === 1;
      const worked = fn && (f.flags & 1) !== 0;
      if (worked && (f.alternate === null || f.alternate !== f)) {
        n += 1;
        if (f.memoizedProps && typeof f.memoizedProps === "object" && "hostDeps" in f.memoizedProps) {
          rootWorked = true;
        }
        if (names) {
          const nm =
            (f.type && (f.type.displayName || f.type.name || (f.type.type && f.type.type.name) || (f.type.render && f.type.render.name))) || "?";
          names.set(nm, (names.get(nm) || 0) + 1);
          if (!up) origins.set(nm, (origins.get(nm) || 0) + 1);
        }
      }
      if (f.sibling) stack.push([f.sibling, up]);
      if (f.child && (f.alternate === null || f.child !== f.alternate.child)) {
        stack.push([f.child, up || (worked && (f.alternate === null || f.alternate !== f))]);
      }
    }
    return { n, rootWorked, names, origins };
  };
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    renderers: new Map(),
    supportsFiber: true,
    isDisabled: false,
    inject(r) {
      rid += 1;
      this.renderers.set(rid, r);
      return rid;
    },
    onCommitFiberRoot(_id, root) {
      // T3 用户要求：从页面加载起，只要有一次提交数出 ≥ 1 个组件就置真，避免 React 提交钩子失灵被误判通过。
      if (!P.on) {
        if (!P.commitHookWorked && root && root.current) {
          if (countWork(root.current).n >= 1) P.commitHookWorked = true;
        }
        return;
      }
      const t = performance.now();
      if (P.light) {
        P.commits.push([t, 0, null, null, false]);
        return;
      }
      const w = countWork(root.current);
      if (w.n >= 1) P.commitHookWorked = true;
      P.commits.push([
        t,
        w.n,
        w.names ? [...w.names].sort((a, b) => b[1] - a[1]).slice(0, 14) : null,
        w.origins ? [...w.origins.keys()] : null,
        w.rootWorked,
      ]);
    },
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    onScheduleFiberRoot() {},
    setStrictMode() {},
    checkDCE() {},
  };
  addEventListener("error", e => {
    const msg = String(e.message || "");
    if (!msg.includes("ResizeObserver loop")) P.errors.push(msg);
  });
  addEventListener("unhandledrejection", e => {
    const r = e.reason;
    const msg = String((r && (r.message || r)) || "Unhandled promise rejection");
    if (!msg.includes("ResizeObserver loop")) P.errors.push(msg);
  });
  try {
    new PerformanceObserver(l => {
      if (P.on) for (const e of l.getEntries()) P.long.push([e.startTime, e.duration]);
    }).observe({ type: "longtask" });
  } catch {}
  try {
    new PerformanceObserver(l => {
      if (P.on) for (const e of l.getEntries()) P.shifts.push([e.startTime, e.value]);
    }).observe({ type: "layout-shift" });
  } catch {}

  // P5 修复：CSS opacity 不继承且不改变子元素宽高，必须沿整条祖先链检查 display/visibility/opacity；
  // 支持传入已验证可见的祖先边界 stopAt，避免同一帧内对子块重复向上回溯整条公共祖先链。
  const ancestorsShown = (el, stopAt = null) => {
    for (let cur = el; cur && cur !== stopAt && cur.nodeType === 1; cur = cur.parentElement) {
      const st = getComputedStyle(cur);
      if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) <= 0.05) return false;
    }
    return true;
  };
  const visible = (el, stopAt = null) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    return ancestorsShown(el, stopAt);
  };
  const isElShown = el => {
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) <= 0.05) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  P.visible = visible;
  P.readerWidth = () => {
    const p = document.querySelector(".workspace-reader");
    if (!p) return 0;
    const st = getComputedStyle(p);
    if (st.display === "none" || st.visibility === "hidden") return 0;
    const r = p.getBoundingClientRect();
    const visibleRightSpan = Math.max(0, innerWidth - r.left);
    return Math.round(Math.max(0, Math.min(r.width, visibleRightSpan)));
  };
  // 向下剪枝遍历，每个元素仅校验一次样式与包围盒，避免逐文本节点向上回溯祖先链拖慢逐帧采样
  P.visibleTextString = (root, stopAt = null) => {
    if (!root || !visible(root, stopAt)) return "";
    const parts = [];
    const walk = node => {
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 3) {
          const text = (child.data || "").replace(/\\s+/g, "");
          if (text) parts.push(text);
        } else if (child.nodeType === 1) {
          if (child.tagName === "BUTTON" || child.classList.contains("code-header") || child.classList.contains("code-block-header") || child.classList.contains("code-block-toolbar")) continue;
          if (!isElShown(child)) continue;
          walk(child);
        }
      }
    };
    walk(root);
    return parts.join("");
  };
  P.visibleTextNoWs = (root, stopAt = null) => P.visibleTextString(root, stopAt).length;
  P.hasVisibleText = (root, stopAt = null) => {
    if (!root || !visible(root, stopAt)) return false;
    const walk = node => {
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 3) {
          if (child.data && /\\S/.test(child.data)) return true;
        } else if (child.nodeType === 1) {
          if (!isElShown(child)) continue;
          if (walk(child)) return true;
        }
      }
      return false;
    };
    return walk(root);
  };
  P.finalVisibleAnswerChars = answerIds => {
    const s = P.scroller();
    if (!s || !Array.isArray(answerIds) || !answerIds.length) return 0;
    const list = s.querySelector('[data-role="virtual-transcript-list"]');
    const rowNodes = list ? list.querySelectorAll(":scope > [data-index]") : s.querySelectorAll(".message[data-item-id]");
    let total = 0;
    for (const row of rowNodes) {
      const id = row.getAttribute("data-row-id") || row.dataset.itemId || "";
      if (!answerIds.includes(id) || !visible(row)) continue;
      const md = row.querySelector(".markdown");
      total += P.visibleTextNoWs(md || row);
    }
    return total;
  };
  P.hasThinkingRow = s => {
    if (!s) return false;
    const box = s.getBoundingClientRect();
    for (const el of s.querySelectorAll('[data-thinking="true"], .thinking-group, .thinking-status, [data-role="pending-steering-indicator"], .command-group, [role="status"]')) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.bottom <= box.top || r.top >= box.bottom) continue;
      if (
        el.getAttribute("data-thinking") === "true" ||
        el.classList.contains("thinking-group") ||
        el.classList.contains("thinking-status") ||
        el.getAttribute("data-role") === "pending-steering-indicator" ||
        (el.innerText || "").includes("正在思考")
      ) {
        return true;
      }
    }
    return false;
  };
  P.scroller = () => {
    for (const pane of document.querySelectorAll('.conversation-pane[data-pane-kind="main"]')) {
      if (!visible(pane)) continue;
      const s = pane.querySelector('[role="log"]');
      if (s && visible(s)) return s;
    }
    const old = document.querySelector("#messages");
    return old && visible(old) ? old : null;
  };

  const sampleCodeLines = row => {
    const pre = row.querySelector("pre");
    if (!pre || !visible(pre)) return null;
    const code = pre.querySelector("code") || pre;
    const out = [];
    let acc = "";
    let col = 0;
    // 这一行第一个有颜色的词写到第几个字结束。函数名要等后面的 "(" 写出来才有颜色，写完之前没有颜色是正常的
    let firstEnd = 0;
    const walk = (node, colored) => {
      if (node.nodeType === 3) {
        if (colored && !firstEnd && node.data.trim()) firstEnd = (acc + node.data.split("\\n")[0]).trim().length;
        for (const ch of node.data) {
          if (ch === "\\n") {
            out.push([acc.trim().length, col, firstEnd]);
            acc = "";
            col = 0;
            firstEnd = 0;
          } else {
            acc += ch;
            if (colored && ch.trim()) col += 1;
          }
        }
        return;
      }
      if (node.nodeType !== 1) return;
      const nextColored =
        colored ||
        (/elves-hl-|shiki/.test(String(node.className || "")) && node.tagName === "SPAN") ||
        Boolean(node.style && node.style.color);
      for (const child of node.childNodes) walk(child, nextColored);
    };
    walk(code, false);
    if (acc) out.push([acc.trim().length, col, firstEnd]);
    return out;
  };

  const sampleTurn = s => {
    const box = s.getBoundingClientRect();
    const list = s.querySelector('[data-role="virtual-transcript-list"]');
    // s 在 P.scroller() 中已经完成全祖先链校验，此处只需查 list 到 s 之间的中间祖先
    const listShown = !list || visible(list, s);
    const rowBoundary = list || s;
    const rowNodes = list ? list.querySelectorAll(":scope > [data-index]") : s.querySelectorAll(".message[data-item-id]");
    const blocks = [];
    const rows = [];
    let answer = 0;
    let visibleAnswer = 0;
    let colored = 0;
    let codeLines = null;
    let rawSymbols = null;
    if (listShown) {
      for (const row of rowNodes) {
        const id = row.getAttribute("data-row-id") || row.dataset.itemId || "";
        const r = row.getBoundingClientRect();
        const rowShown = visible(row, rowBoundary);
        if (rowShown && r.bottom > box.top && r.top < box.bottom) {
          rows.push([id, +(r.top - box.top).toFixed(1), +r.height.toFixed(1)]);
        }
        if (id === "u" || row.querySelector(".user-bubble")) continue;
        if (!rowShown || r.bottom < box.top || r.top > box.bottom) continue;
        const isAnswer = P.answerIds.includes(id);
        if (isAnswer) {
          const md = row.querySelector(".markdown");
          const contentShown = md ? visible(md, row) : true;
          if (contentShown) {
            answer += (md || row).textContent.length;
            visibleAnswer += P.visibleTextNoWs(md || row, row);
            colored += row.querySelectorAll('span[class*="elves-hl-"]').length;
            if (P.trackCodeColor && !codeLines) codeLines = sampleCodeLines(row);
            if (P.rawSymbolsSampler && !rawSymbols) rawSymbols = P.rawSymbolsSampler(row, visible);
          }
        }
        for (const b of row.querySelectorAll(list ? ".md-block, .code-block, .markdown > .table-scroll, .command-group" : "p, li, h1, h2, h3, table, pre")) {
          if (!visible(b, row)) continue;
          const q = b.getBoundingClientRect();
          if (q.bottom < box.top || q.top > box.bottom) continue;
          blocks.push([idOf(b), isAnswer ? 1 : 0, +(q.top - box.top).toFixed(1), +q.height.toFixed(1), b.textContent.length, b.textContent.slice(0, 24)]);
        }
      }
    }
    const lastRow = listShown ? [...rowNodes].filter(el => visible(el, rowBoundary)).at(-1) : null;
    const paneEl = s.closest('.conversation-pane');
    const isSubagentPane = paneEl?.getAttribute("data-pane-kind") === "subagent";
    const composerArea = paneEl?.querySelector('[data-role="composer-area"]');
    const hasComposerArea = isSubagentPane ? true : Boolean(composerArea && visible(composerArea));
    const bottomRef = composerArea && visible(composerArea) ? composerArea.getBoundingClientRect().top : box.bottom;
    const blankPx = lastRow ? +(bottomRef - lastRow.getBoundingClientRect().bottom).toFixed(1) : 0;
    const shrinkBuf = parseFloat(getComputedStyle(s).getPropertyValue("--messages-shrink-buffer")) || 0;
    return {
      blocks,
      rows,
      answer,
      visibleAnswer,
      colored,
      codeLines,
      rawSymbols,
      thinking: listShown && P.hasThinkingRow(s),
      off: +(s.scrollHeight - s.clientHeight - s.scrollTop).toFixed(2),
      blankPx,
      hasComposerArea,
      shrinkBuf: +shrinkBuf.toFixed(1),
    };
  };

  const sampleView = () => {
    let pane = null;
    for (const candidate of document.querySelectorAll('.conversation-pane[data-pane-kind="main"]')) {
      if (visible(candidate)) {
        pane = candidate;
        break;
      }
    }
    if (!pane) {
      return { paneVisible: false, thread: null, viewKind: "blank", hasContent: false, visibleRows: 0, visibleChars: 0, rows: [], anchorTop: null };
    }
    const paneRect = pane.getBoundingClientRect();
    const thread = (pane.getAttribute("data-thread-id") || "").trim();
    const s = pane.querySelector('[role="log"]');
    const sShown = Boolean(s && visible(s, pane));
    const list = sShown ? s.querySelector('[data-role="virtual-transcript-list"]') : null;
    const listShown = !list || visible(list, s);
    const rowBoundary = list || s;
    const rowNodes = sShown && listShown ? (list ? list.querySelectorAll(":scope > [data-index]") : s.querySelectorAll(".message[data-item-id]")) : [];
    const sBox = sShown ? s.getBoundingClientRect() : paneRect;
    const rows = [];
    let dimFadeChars = 0;
    const opacityCache = new WeakMap();
    const effectiveOpacity = (el, stopAt) => {
      if (!el || el === stopAt || el === document.body) return 1;
      if (opacityCache.has(el)) return opacityCache.get(el);
      const st = getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden") {
        opacityCache.set(el, null);
        return null;
      }
      const parentOp = effectiveOpacity(el.parentElement, stopAt);
      if (parentOp === null) {
        opacityCache.set(el, null);
        return null;
      }
      const own = Number(st.opacity);
      const val = Math.max(0, Math.min(1, Number.isFinite(own) ? own : 1)) * parentOp;
      opacityCache.set(el, val);
      return val;
    };
    for (const row of rowNodes) {
      if (!visible(row, rowBoundary)) continue;
      const r = row.getBoundingClientRect();
      if (r.bottom <= sBox.top || r.top >= sBox.bottom) continue;
      const id = row.getAttribute("data-row-id") || row.dataset.itemId || "";
      if (P.hasVisibleText(row, rowBoundary)) {
        rows.push([id, +(r.top - sBox.top).toFixed(1), +r.height.toFixed(1)]);
      }
      const md = row.querySelector(".markdown") || row;
      const walker = document.createTreeWalker(md, 4);
      while (walker.nextNode()) {
        const len = (walker.currentNode.data || "").replace(/\s+/g, "").length;
        if (!len) continue;
        const op = effectiveOpacity(walker.currentNode.parentElement, rowBoundary);
        if (op !== null && op < 0.95) dimFadeChars += len;
      }
    }
    if (thread) {
      const hasContent = sShown && rows.length > 0;
      return {
        paneVisible: true,
        thread,
        viewKind: hasContent ? "conversation" : "blank",
        hasContent,
        visibleRows: rows.length,
        rows,
        dimFadeChars,
        anchorTop: rows[0]?.[1] ?? null,
      };
    }
    // 新建会话 / 欢迎页视图：data-thread-id 为空，检测可见欢迎/表单内容并记录稳定锚点纵坐标
    const anchorEl =
      pane.querySelector("#new-chat-backend") ||
      pane.querySelector("#project-select") ||
      pane.querySelector(".welcome-stage, [data-role='welcome-stage']") ||
      pane.querySelector("form.composer .ProseMirror, form.composer .prompt-editor") ||
      pane.querySelector("form.composer");
    const anchorShown = Boolean(anchorEl && visible(anchorEl));
    const hasContent = anchorShown && rows.length === 0;
    const anchorTop = anchorShown ? +(anchorEl.getBoundingClientRect().top - paneRect.top).toFixed(1) : null;
    return {
      paneVisible: true,
      thread: "",
      viewKind: hasContent ? "new-chat" : rows.length > 0 ? "stale-conversation" : "blank",
      hasContent,
      visibleRows: rows.length,
      rows,
      anchorTop,
    };
  };

  const sample = t => {
    const s = P.scroller();
    const f = { t, now: performance.now() };
    if (s) {
      const box = s.getBoundingClientRect();
      f.st = s.scrollTop;
      f.sh = s.scrollHeight;
      f.ch = s.clientHeight;
      f.w = box.width;
      f.rw = P.readerWidth();
      f.off = +(s.scrollHeight - s.clientHeight - s.scrollTop).toFixed(2);
      const pane = s.closest(".conversation-pane");
      f.thread = pane ? pane.getAttribute("data-thread-id") : (/thread=([^&]+)/.exec(location.hash) || [])[1] || location.hash;
      const list = s.querySelector('[data-role="virtual-transcript-list"]');
      // G3/H2 要求：同时校验正文虚拟列表容器本身可见性，防止仅隐藏内层列表时因外层滚动容器仍可见而漏报正文消失。
      f.contentShown = list ? visible(list, s) : visible(s);
      f.n = list ? list.querySelectorAll(":scope > [data-index]").length : s.querySelectorAll(".message[data-item-id]").length;
      if (P.answerIds.length > 0) {
        f.turn = sampleTurn(s);
        if (P.fadeSampler) f.fade = P.fadeSampler(P.answerIds);
      }
    }
    if (P.trackView) f.view = sampleView();
    if (P.watch) f.watch = P.watch();
    P.frames.push(f);
  };

  const post =
    window.scheduler && typeof window.scheduler.postTask === "function"
      ? fn => window.scheduler.postTask(fn, { priority: "user-blocking" })
      : fn => setTimeout(fn, 0);

  const runLoop = token => {
    const loop = t => {
      if (!P.on || token !== P.runToken) return;
      requestAnimationFrame(loop);
      if (P.light) {
        P.frames.push({ t });
      } else {
        post(() => {
          if (P.on && token === P.runToken) sample(t);
        });
      }
    };
    requestAnimationFrame(loop);
  };

  P.start = ({ light = false, names = false, answerIds = [], trackCodeColor = false, trackView = false } = {}) => {
    P.runToken += 1;
    const token = P.runToken;
    P.light = Boolean(light);
    P.names = Boolean(names);
    P.answerIds = Array.isArray(answerIds) ? [...answerIds] : [];
    P.trackCodeColor = Boolean(trackCodeColor);
    P.trackView = Boolean(trackView);
    P.frames = [];
    P.long = [];
    P.shifts = [];
    P.commits = [];
    P.on = true;
    runLoop(token);
  };

  P.stop = () => {
    P.on = false;
    P.runToken += 1;
    return {
      frames: P.frames,
      long: P.long,
      shifts: P.shifts,
      commits: P.commits,
      errors: P.errors,
      commitHookWorked: P.commitHookWorked,
    };
  };
})();`;

/**
 * 分析一轮真实录制回放的逐帧数据，同时提取：
 * - E1①②（每次出现字数按 16.7ms 折算、连续超过 stallGapFrames 帧无新字占比，排除原生 ≥400ms 间隔段落）
 * - E1③（纯文字版每个字到达→绘制延迟，当 plainMode=true 时准确）
 * - E2a（出字阶段上方内容最大向下位移）
 * - E2b（结束阶段正文最大向下/向上位移、结束 1 秒后底部空白与缓冲）
 * - E3（代码行上色延迟帧数、已上色又变无色次数、结束时正文重建块数）
 * - E11（出字+结束期间 React 重算组件总数）
 */
export function analyzeTurnReplay({
  frames,
  commits,
  marks,
  arrivals,
  pageOffset,
  answerLength,
  arrivalSpanMs,
  bigGapWindows = [],
  stallGapFrames = 6,
  plainMode = false,
}) {
  const phaseOf = t => marks.reduce((label, m) => (m[1] <= t + 1 ? m[0] : label), "准备");
  const sampleAt = f => f.now ?? f.t;
  const typing = frames.filter(f => phaseOf(sampleAt(f)) === "出字");
  const ending = frames.filter(f => phaseOf(sampleAt(f)) === "结束");

  // 逐帧块位移、重建、整块掉色与前提条件统计（E2a 切换配对块、E2b 结束前后正文块配对帧数）
  let typingMaxDownPx = 0;
  let typingMaxUpPx = 0;
  let endMaxDownPx = 0;
  let endMaxUpPx = 0;
  let endSettledMaxUpPx = 0;
  let endRebuiltBlocks = 0;
  let colorDropped = 0;
  let sawThinkingRow = false;
  let sawFirstAnswerChar = false;
  let switchTransitionMatchedBlocks = 0;
  let capturedSwitchTransition = false;
  let endMatchedAnswerBlockFrames = 0;

  const endMarkT = marks.find(m => m[0] === "结束")?.[1] ?? 0;
  // 阶段 3（A3-1）+ 验收修复（Neon P1 / Carbon #1）：
  // - endMaxDownPx（向下回跳）与 endMaxUpPx（全段单帧上移，供 E2b②/③ 上限 60px）始终从 endMarkT 起全段测量，绝不漏报 turn/completed 生效瞬间跳动；
  // - endSettledMaxUpPx 专门给 E2b①（写完等 600ms 后要求 ≤1px 静止）从 Math.max(endMarkT, lastAnswerGrowT + 400) 起算，避开可能残留的平滑上移尾巴。
  let peakAnswerLenForE2b = 0;
  let lastAnswerGrowT = 0;
  for (const f of frames) {
    const len = f.turn?.answer ?? 0;
    if (len > peakAnswerLenForE2b) {
      peakAnswerLenForE2b = len;
      lastAnswerGrowT = sampleAt(f);
    }
  }
  const e2bSettledStartT = Math.max(endMarkT, lastAnswerGrowT > 0 ? lastAnswerGrowT + 400 : endMarkT);

  let prevTurn = null;
  let prevAnswerLen = 0;
  const medianOf = arr => (arr.length ? [...arr].sort((a, b) => a - b)[Math.floor(arr.length / 2)] : 0);
  for (const f of frames) {
    const w = f.turn;
    if (!w) continue;
    if (w.thinking) sawThinkingRow = true;
    if (w.answer > 0) sawFirstAnswerChar = true;
    const sampleT = sampleAt(f);
    const phase = phaseOf(sampleT);
    if (prevTurn) {
      const byId = new Map(prevTurn.blocks.map(b => [b[0], b]));
      const byText = new Map(prevTurn.blocks.map(b => [`${b[4]}|${b[5]}`, b]));
      // T7 ② 用户要求：E2a 只看正文以外的块（b[1]===0），E2b 只看正文的块（b[1]===1），避免彼此稀释中位数
      const nonAnswerDys = [];
      const answerDys = [];
      let swapped = 0;
      let matchedAnswerBlocks = 0;
      for (const b of w.blocks) {
        const old = byId.get(b[0]);
        if (old && old[4] === b[4] && Math.abs(old[3] - b[3]) < 0.6) {
          const diff = b[2] - old[2];
          if (b[1] === 1) {
            answerDys.push(diff);
            matchedAnswerBlocks += 1;
          } else {
            nonAnswerDys.push(diff);
          }
        } else if (!old) {
          const same = byText.get(`${b[4]}|${b[5]}`);
          if (same) {
            const diff = b[2] - same[2];
            swapped += 1;
            if (b[1] === 1) {
              answerDys.push(diff);
              matchedAnswerBlocks += 1;
            } else {
              nonAnswerDys.push(diff);
            }
          }
        }
      }
      if (!capturedSwitchTransition && prevAnswerLen === 0 && w.answer > 0) {
        capturedSwitchTransition = true;
        switchTransitionMatchedBlocks = nonAnswerDys.length;
      }
      if (phase === "出字") {
        const dy = medianOf(nonAnswerDys);
        if (dy > typingMaxDownPx) typingMaxDownPx = dy;
        if (-dy > typingMaxUpPx) typingMaxUpPx = -dy;
      } else if (phase === "结束") {
        endRebuiltBlocks += swapped;
        const dy = medianOf(answerDys);
        if (dy > endMaxDownPx) endMaxDownPx = dy;
        if (-dy > endMaxUpPx) endMaxUpPx = -dy;
        if (sampleT >= e2bSettledStartT && -dy > endSettledMaxUpPx) {
          endSettledMaxUpPx = -dy;
        }
        if (matchedAnswerBlocks > 0 && sampleT <= endMarkT + 1050) {
          endMatchedAnswerBlockFrames += 1;
        }
      }
      if (prevTurn.colored > 20 && w.colored < prevTurn.colored * 0.5) {
        colorDropped += 1;
      }
    }
    prevTurn = w;
    prevAnswerLen = w.answer;
  }

  // E1①：每次出现字数，按这一帧的帧间隔折算到每 16.7ms
  // E1②：连续超过 stallGapFrames 帧无新字的帧占比（排除录制本身相邻推送间隔 ≥ 400ms 的时间窗口）
  const inBigGap = frameT => {
    const nodeT = frameT - pageOffset;
    return bigGapWindows.some(([start, end]) => nodeT >= start - 10 && nodeT <= end + 30);
  };
  const scaledJumps = [];
  const rawJumps = [];
  const changeIndices = [];
  let prevLen = null;
  let prevFrameT = null;
  for (let i = 0; i < typing.length; i += 1) {
    const f = typing[i];
    const len = f.turn?.answer;
    if (len === undefined) continue;
    if (prevLen !== null && len > prevLen) {
      const delta = len - prevLen;
      const frameDt = prevFrameT !== null ? Math.max(16.7, f.t - prevFrameT) : 16.7;
      rawJumps.push(delta);
      scaledJumps.push(delta * (16.7 / frameDt));
      changeIndices.push(i);
    }
    prevLen = len;
    prevFrameT = f.t;
  }

  let eligibleFrames = 0;
  let stalledFrames = 0;
  if (changeIndices.length >= 2) {
    const firstChange = changeIndices[0];
    const lastChange = changeIndices.at(-1);
    const changeSet = new Set(changeIndices);
    let silentRun = 0;
    for (let i = firstChange + 1; i <= lastChange; i += 1) {
      const excluded = inBigGap(typing[i].t);
      if (changeSet.has(i)) {
        if (silentRun > stallGapFrames) stalledFrames += silentRun;
        silentRun = 0;
        if (!excluded) eligibleFrames += 1;
      } else if (!excluded) {
        eligibleFrames += 1;
        silentRun += 1;
      }
    }
    if (silentRun > stallGapFrames) stalledFrames += silentRun;
  }

  // E1③：每个字从到达页面到画出来的延迟；R7 要求结束时还没画出来的字按“结束时刻 − 到达时刻”计入
  const shownMax = Math.max(1, ...frames.map(f => f.turn?.answer ?? 0));
  const lags = [];
  if (arrivals.length > 0) {
    let seen = 0;
    for (const f of typing) {
      const n = f.turn?.answer ?? 0;
      for (; seen < n; seen += 1) {
        const srcPos = plainMode ? seen + 1 : ((seen + 1) * answerLength) / shownMax;
        const hit = arrivals.find(a => a[1] >= srcPos - 0.5);
        if (hit) lags.push(Math.max(0, f.t - pageOffset - hit[0]));
      }
    }
    if (plainMode && seen < answerLength) {
      const endNodeT = endMarkT > 0 ? endMarkT - pageOffset : (frames.at(-1)?.t ?? 0) - pageOffset;
      for (; seen < answerLength; seen += 1) {
        const srcPos = seen + 1;
        const hit = arrivals.find(a => a[1] >= srcPos - 0.5);
        if (hit) lags.push(Math.max(0, endNodeT - hit[0]));
      }
    }
  }

  // E3：代码行首次出现与首次上色延迟（数真实的采样帧，不按毫秒折算：机器忙时一帧会变长）及已上色又掉色次数
  // T7 ③ 用户要求：一行的已上色字数比上一帧少一半以上（含掉到 0），算 1 次掉色
  const lineFirstAt = new Map();
  const lineColoredAt = new Map();
  let codeRevertedCount = 0;
  let prevLines = null;
  const finalLines = frames.findLast(f => f.turn?.codeLines)?.turn.codeLines ?? [];
  for (const [n, f] of frames.entries()) {
    const lines = f.turn?.codeLines;
    if (!lines) continue;
    lines.forEach(([len, col], idx) => {
      if (len < 12) return;
      const due = Math.min(finalLines[idx]?.[0] ?? 0, (finalLines[idx]?.[2] ?? 0) + 1);
      if (!lineFirstAt.has(idx) && len >= due) lineFirstAt.set(idx, n);
      if (col > 0 && !lineColoredAt.has(idx)) {
        lineColoredAt.set(idx, n);
      }
      const prevCol = prevLines?.[idx]?.[1] ?? 0;
      if (prevCol > 0 && (col === 0 || col <= prevCol * 0.5)) {
        codeRevertedCount += 1;
      }
    });
    prevLines = lines;
  }
  const codeLagFrames = [];
  for (const [idx, firstT] of lineFirstAt.entries()) {
    const coloredT = lineColoredAt.get(idx);
    if (coloredT !== undefined) {
      codeLagFrames.push(Math.max(0, coloredT - firstT));
    } else {
      codeLagFrames.push(999);
    }
  }

  // E2b：结束前一帧、结束 1 秒后正文块可见性与底部空白/缓冲
  const preEndFrame = frames.filter(f => sampleAt(f) < endMarkT && f.turn).at(-1) ?? null;
  const preEndHasAnswerBlock = Boolean(preEndFrame?.turn?.blocks?.some(b => b[1] === 1));
  const settledFrames = ending.filter(f => sampleAt(f) >= endMarkT + 1000 && f.turn);
  const settledFinalTurn = settledFrames.at(-1)?.turn ?? null;
  const postEnd1sHasAnswerBlock = Boolean(settledFinalTurn?.blocks?.some(b => b[1] === 1));
  const finalTurn = settledFinalTurn ?? ending.at(-1)?.turn ?? prevTurn;
  // 验收修复（Neon #2 复验 & S35-3）：保留负 blankPx 不钳零，并透传 hasComposerArea（旧合成帧未填时兼容 true）防缺失输入区静默回退 box.bottom 假绿。
  const endSettledBlankPx = finalTurn ? finalTurn.blankPx : 0;
  const endSettledHasComposerArea = finalTurn ? finalTurn.hasComposerArea !== false : true;
  const endSettledOffPx = finalTurn ? Math.max(0, finalTurn.off) : 0;
  const endSettledBufPx = finalTurn ? Math.max(0, finalTurn.shrinkBuf) : 0;

  // E23（不闪，录制 12 项）：从开始出字（正文首次可见）到结束 1 秒后，正文整段消失 0 帧，相邻帧可见字数下降不超过 10%
  const e23WindowEndT = endMarkT > 0 ? endMarkT + 1000 : Infinity;
  const e23FirstVisibleIdx = frames.findIndex(f => {
    const p = phaseOf(sampleAt(f));
    return (p === "出字" || p === "结束") && (f.turn?.visibleAnswer ?? 0) > 0;
  });
  let e23FrameCount = 0;
  let e23StartVisible = false;
  let e23EndVisible = false;
  let e23BlankFrames = 0;
  let e23MaxDropPct = 0;
  let e23DropOver10Count = 0;
  let e23PeakVisibleChars = 0;
  if (e23FirstVisibleIdx >= 0) {
    const e23Frames = frames.slice(e23FirstVisibleIdx).filter(f => sampleAt(f) <= e23WindowEndT);
    e23FrameCount = e23Frames.length;
    e23StartVisible = (e23Frames[0]?.turn?.visibleAnswer ?? 0) > 0;
    // 窗口末尾 150ms 内存在可见正文帧（防止单次 2 帧闪烁恰好踩中最后一帧导致把真闪烁错判为“没测到”）
    const endTailStartT = (e23Frames.at(-1) ? sampleAt(e23Frames.at(-1)) : 0) - 150;
    e23EndVisible = e23Frames.some(f => sampleAt(f) >= endTailStartT && (f.turn?.visibleAnswer ?? 0) > 0);
    let prevVis = 0;
    for (const f of e23Frames) {
      const curVis = f.turn?.visibleAnswer ?? 0;
      if (curVis > e23PeakVisibleChars) e23PeakVisibleChars = curVis;
      if (curVis <= 0) {
        e23BlankFrames += 1;
      }
      if (prevVis > 0 && curVis < prevVis) {
        const dropPct = ((prevVis - curVis) / prevVis) * 100;
        if (dropPct > e23MaxDropPct) e23MaxDropPct = dropPct;
        if (dropPct > 10) e23DropOver10Count += 1;
      }
      prevVis = curVis;
    }
  }

  // E11：出字阶段的重算组件总数（排除过程步骤阶段，与检查项“一段回答”口径一致）
  const typingStartT = marks.find(m => m[0] === "出字")?.[1] ?? 0;
  const typingCommits = commits.filter(c => c[0] >= typingStartT && c[0] <= endMarkT + 50);
  const answerRecomputeTotal = typingCommits.reduce((sum, c) => sum + (c[1] || 0), 0);

  const arrivalPerFrame = answerLength / (Math.max(1, arrivalSpanMs) / 16.7);

  return {
    arrivalPerFrame: round1(arrivalPerFrame),
    jumpMedian: round1(pct(scaledJumps, 0.5) ?? 0),
    jumpP95: round1(pct(scaledJumps, 0.95) ?? 0),
    rawJumpMedian: round1(pct(rawJumps, 0.5) ?? 0),
    rawJumpP95: round1(pct(rawJumps, 0.95) ?? 0),
    typingNewCharFrames: changeIndices.length,
    stallRatioPct: round1((stalledFrames / Math.max(1, eligibleFrames)) * 100),
    lagMedianMs: Math.round(pct(lags, 0.5) ?? 0),
    lagP95Ms: Math.round(pct(lags, 0.95) ?? 0),
    typingMaxDownPx: round1(typingMaxDownPx),
    typingMaxUpPx: round1(typingMaxUpPx),
    sawThinkingRow,
    sawFirstAnswerChar,
    switchTransitionMatchedBlocks,
    endMaxDownPx: round1(endMaxDownPx),
    endMaxUpPx: round1(endMaxUpPx),
    endSettledMaxUpPx: round1(endSettledMaxUpPx),
    preEndHasAnswerBlock,
    postEnd1sHasAnswerBlock,
    endMatchedAnswerBlockFrames,
    endSettledBlankPx: round1(endSettledBlankPx),
    endSettledHasComposerArea,
    endSettledOffPx: round1(endSettledOffPx),
    endSettledBufPx: round1(endSettledBufPx),
    endRebuiltBlocks,
    codeLineCount: lineFirstAt.size,
    codeLagP95Frames: round1(pct(codeLagFrames, 0.95) ?? 0),
    codeLagMedianFrames: round1(pct(codeLagFrames, 0.5) ?? 0),
    codeRevertedCount: codeRevertedCount + colorDropped,
    answerRecomputeTotal,
    answerCommitCount: typingCommits.length,
    e23: {
      frameCount: e23FrameCount,
      startVisible: e23StartVisible,
      endVisible: e23EndVisible,
      blankFrames: e23BlankFrames,
      maxDropPct: round1(e23MaxDropPct),
      dropOver10Count: e23DropOver10Count,
      peakVisibleChars: e23PeakVisibleChars,
    },
    frameStats: frameStats(typing),
  };
}
