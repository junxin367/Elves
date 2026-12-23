//! 本机桌面端 HTML 隔离预览内置只读查找桥接资源（D1 无框融合标签页搜索）：
//! - 用户要求（2026-12-23）：选择方案 D1（无框融合），HTML 预览必须直接配合预览渲染效果支持标签页内查找，
//!   严禁出现“HTML 受限 / 未注入桥接脚本无法搜索 DOM”降级状态或向预览画面插入任何沙盒提示横幅；
//! - 通过同隔离源（`'self'`）虚拟只读静态资源 `/__elves_internal_preview_finder__.css` 与
//!   `/__elves_internal_preview_finder__.js` 注入 `GET /preview/{lease_id}/*.html`，零放宽远程/主站 CSP，
//!   兼容自带 `<meta http-equiv="Content-Security-Policy" content="default-src 'self'">` 的工作区 HTML；
//! - 优先采用浏览器原生 CSS Custom Highlight API（`CSS.highlights`）在不改动任何用户 DOM 节点的前提下高亮文本，
//!   确保 React / Vue / 动态交互式 HTML 预览不破损、零视觉污染。

pub(super) const FINDER_SCRIPT_FILE: &str = "__elves_internal_preview_finder__.js";
pub(super) const FINDER_STYLE_FILE: &str = "__elves_internal_preview_finder__.css";
const FINDER_MARKER_ATTR: &str = "data-elves-preview-finder=\"1\"";

pub(super) const FINDER_CSS: &str = r#"::highlight(elves-find-hit) {
  background-color: rgba(250, 204, 21, 0.42);
  color: inherit;
}
::highlight(elves-find-active) {
  background-color: #f59e0b;
  color: #141414;
}
"#;

pub(super) const FINDER_JS: &str = r#"(() => {
  "use strict";
  if (window.__elvesHtmlPreviewFinderInstalled) return;
  window.__elvesHtmlPreviewFinderInstalled = true;

  const MSG_FLAG = "__elvesHtmlFinder";
  const MAX_MATCHES = 5000;
  const MAX_TICKS = 200;
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "TITLE", "META", "LINK"]);

  let state = {
    open: false,
    reqId: 0,
    query: "",
    caseSensitive: false,
    wholeWord: false,
    regex: false,
    activeIndex: 0,
  };
  let currentRanges = [];
  let overlayEl = null;
  let mutationTimer = null;

  const supportsCssHighlights =
    typeof CSS !== "undefined" &&
    Boolean(CSS.highlights) &&
    typeof window.Highlight === "function";

  function escapeRegex(raw) {
    return String(raw).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function compilePattern(st) {
    if (!st.query) return { re: null, error: null };
    try {
      let body = st.regex ? st.query : escapeRegex(st.query);
      if (st.wholeWord) {
        body = `(?:(?<![0-9A-Za-z_])(?:${body})(?![0-9A-Za-z_]))`;
      }
      const flags = st.caseSensitive ? "g" : "gi";
      return { re: new RegExp(body, flags), error: null };
    } catch (_err) {
      return { re: null, error: "语法无效" };
    }
  }

  function isElementHidden(el) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hasAttribute("hidden") || cur.getAttribute("data-elves-preview-finder")) return true;
      if (SKIP_TAGS.has(cur.tagName)) return true;
      const style = window.getComputedStyle(cur);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.visibility === "collapse" ||
        style.contentVisibility === "hidden"
      ) {
        return true;
      }
      const root = cur.getRootNode && cur.getRootNode();
      cur = cur.parentElement || (root && root.host ? root.host : null);
    }
    return false;
  }

  function collectVisibleTextNodes(root, out) {
    if (!root) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      if (node.nodeType === 1) {
        if (!SKIP_TAGS.has(node.tagName) && !node.getAttribute("data-elves-preview-finder") && node.shadowRoot) {
          collectVisibleTextNodes(node.shadowRoot, out);
        }
      } else if (node.nodeType === 3) {
        const text = node.nodeValue || "";
        const parent = node.parentElement || (node.parentNode && node.parentNode.host) || null;
        if (text && parent && !isElementHidden(parent)) {
          out.push(node);
        }
      }
      node = walker.nextNode();
    }
  }

  function clearOverlay() {
    if (overlayEl) {
      overlayEl.replaceChildren();
    }
  }

  function clearHighlights() {
    currentRanges = [];
    if (supportsCssHighlights) {
      try {
        CSS.highlights.delete("elves-find-hit");
        CSS.highlights.delete("elves-find-active");
      } catch (_e) {}
    }
    clearOverlay();
  }

  function renderFallbackOverlay(activeIdx) {
    if (supportsCssHighlights) return;
    if (!currentRanges.length || !document.body) {
      clearOverlay();
      return;
    }
    if (!overlayEl || !overlayEl.isConnected) {
      overlayEl = document.createElement("div");
      overlayEl.setAttribute("data-elves-preview-finder", "1");
      overlayEl.setAttribute("aria-hidden", "true");
      overlayEl.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483646;overflow:hidden;";
      document.body.appendChild(overlayEl);
    }
    const frag = document.createDocumentFragment();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    for (let i = 0; i < currentRanges.length; i += 1) {
      const r = currentRanges[i];
      const isAct = i === activeIdx;
      const rects = r.getClientRects();
      for (let j = 0; j < rects.length; j += 1) {
        const rect = rects[j];
        if (rect.width <= 0 || rect.height <= 0) continue;
        if (rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw) continue;
        const box = document.createElement("div");
        box.setAttribute("data-elves-preview-finder", "1");
        box.style.cssText = isAct
          ? `position:fixed;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;background:rgba(245,158,11,0.52);box-shadow:0 0 0 1.5px #b45309;border-radius:2px;`
          : `position:fixed;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;background:rgba(250,204,21,0.36);border-radius:2px;`;
        frag.appendChild(box);
      }
    }
    overlayEl.replaceChildren(frag);
  }

  function applyHighlightRegistry(activeIdx) {
    if (!currentRanges.length) {
      clearHighlights();
      return;
    }
    const clamped = Math.max(0, Math.min(currentRanges.length - 1, activeIdx));
    if (supportsCssHighlights) {
      try {
        const others = [];
        for (let i = 0; i < currentRanges.length; i += 1) {
          if (i !== clamped) others.push(currentRanges[i]);
        }
        if (others.length > 0) {
          CSS.highlights.set("elves-find-hit", new window.Highlight(...others));
        } else {
          CSS.highlights.delete("elves-find-hit");
        }
        CSS.highlights.set("elves-find-active", new window.Highlight(currentRanges[clamped]));
      } catch (_e) {}
    } else {
      renderFallbackOverlay(clamped);
    }
  }

  function findPrimaryScroller(startNode) {
    let cur = startNode && startNode.nodeType === 1 ? startNode : startNode ? startNode.parentElement : null;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const style = window.getComputedStyle(cur);
      const oy = style.overflowY;
      if ((oy === "auto" || oy === "scroll" || oy === "overlay") && cur.scrollHeight > cur.clientHeight + 2) {
        return cur;
      }
      const root = cur.getRootNode && cur.getRootNode();
      cur = cur.parentElement || (root && root.host ? root.host : null);
    }
    return document.scrollingElement || document.documentElement || document.body;
  }

  function scrollRangeIntoCenter(range) {
    if (!range) return;
    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return;
    let cur = range.startContainer && range.startContainer.nodeType === 1
      ? range.startContainer
      : range.startContainer
        ? range.startContainer.parentElement
        : null;
    let scrolledInner = false;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const style = window.getComputedStyle(cur);
      const oy = style.overflowY;
      const ox = style.overflowX;
      const canY = (oy === "auto" || oy === "scroll" || oy === "overlay") && cur.scrollHeight > cur.clientHeight + 2;
      const canX = (ox === "auto" || ox === "scroll" || ox === "overlay") && cur.scrollWidth > cur.clientWidth + 2;
      if (canY || canX) {
        const cRect = cur.getBoundingClientRect();
        const nextTop = canY ? cur.scrollTop + (rect.top - cRect.top) - cRect.height * 0.38 : cur.scrollTop;
        const nextLeft = canX ? cur.scrollLeft + (rect.left - cRect.left) - cRect.width * 0.35 : cur.scrollLeft;
        cur.scrollTo({ top: Math.max(0, nextTop), left: Math.max(0, nextLeft), behavior: "smooth" });
        scrolledInner = true;
      }
      const root = cur.getRootNode && cur.getRootNode();
      cur = cur.parentElement || (root && root.host ? root.host : null);
    }
    const rootScroller = document.scrollingElement || document.documentElement;
    if (rootScroller && (!scrolledInner || rootScroller.scrollHeight > window.innerHeight + 2)) {
      const targetY = window.scrollY + rect.top - window.innerHeight * 0.38;
      const targetX = window.scrollX + rect.left - window.innerWidth * 0.35;
      window.scrollTo({
        top: Math.max(0, targetY),
        left: rootScroller.scrollWidth > window.innerWidth + 2 ? Math.max(0, targetX) : window.scrollX,
        behavior: "smooth",
      });
    }
  }

  function computeTicks() {
    if (!currentRanges.length) return [];
    const firstNode = currentRanges[0].startContainer;
    const scroller = findPrimaryScroller(firstNode);
    const isRoot =
      !scroller || scroller === document.scrollingElement || scroller === document.documentElement || scroller === document.body;
    const totalHeight = Math.max(
      1,
      isRoot
        ? Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 1, window.innerHeight)
        : scroller.scrollHeight,
    );
    const scrollerRect = !isRoot ? scroller.getBoundingClientRect() : { top: 0 };
    const step = currentRanges.length > MAX_TICKS ? currentRanges.length / MAX_TICKS : 1;
    const ticks = [];
    for (let k = 0; k < Math.min(MAX_TICKS, currentRanges.length); k += 1) {
      const idx = Math.min(currentRanges.length - 1, Math.floor(k * step));
      const rect = currentRanges[idx].getBoundingClientRect();
      const absTop = isRoot ? window.scrollY + rect.top : scroller.scrollTop + (rect.top - scrollerRect.top);
      const pct = Math.max(0.01, Math.min(0.99, (absTop + rect.height * 0.5) / totalHeight));
      ticks.push({ index: idx, pct });
    }
    return ticks;
  }

  function postToParent(payload) {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ [MSG_FLAG]: true, ...payload }, "*");
    }
  }

  function runSearch({ scrollToActive = false } = {}) {
    if (!state.open || !state.query || !document.body) {
      clearHighlights();
      postToParent({
        event: "result",
        reqId: state.reqId,
        total: 0,
        activeIndex: 0,
        ticks: [],
        error: null,
      });
      return;
    }

    const compiled = compilePattern(state);
    if (compiled.error || !compiled.re) {
      clearHighlights();
      postToParent({
        event: "result",
        reqId: state.reqId,
        total: 0,
        activeIndex: 0,
        ticks: [],
        error: compiled.error,
      });
      return;
    }

    const nodes = [];
    collectVisibleTextNodes(document.body, nodes);
    const ranges = [];
    const re = compiled.re;

    for (let i = 0; i < nodes.length && ranges.length < MAX_MATCHES; i += 1) {
      const node = nodes[i];
      const text = node.nodeValue || "";
      re.lastIndex = 0;
      let match = re.exec(text);
      while (match !== null) {
        if (match[0].length === 0) {
          re.lastIndex += 1;
          match = re.exec(text);
          continue;
        }
        const range = document.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        ranges.push(range);
        if (ranges.length >= MAX_MATCHES) break;
        match = re.exec(text);
      }
    }

    currentRanges = ranges;
    const total = ranges.length;
    const clampedIdx = total === 0 ? 0 : Math.max(0, Math.min(total - 1, state.activeIndex));
    state.activeIndex = clampedIdx;
    applyHighlightRegistry(clampedIdx);

    if (scrollToActive && total > 0) {
      scrollRangeIntoCenter(currentRanges[clampedIdx]);
    }

    postToParent({
      event: "result",
      reqId: state.reqId,
      total,
      activeIndex: clampedIdx,
      ticks: computeTicks(),
      error: null,
    });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const data = event.data;
    if (!data || typeof data !== "object" || data[MSG_FLAG] !== true) return;

    if (data.cmd === "clear") {
      state.open = false;
      state.reqId = typeof data.reqId === "number" ? data.reqId : state.reqId;
      clearHighlights();
      return;
    }

    if (data.cmd === "search") {
      state = {
        open: Boolean(data.open),
        reqId: typeof data.reqId === "number" ? data.reqId : state.reqId + 1,
        query: typeof data.query === "string" ? data.query : "",
        caseSensitive: Boolean(data.caseSensitive),
        wholeWord: Boolean(data.wholeWord),
        regex: Boolean(data.regex),
        activeIndex: typeof data.activeIndex === "number" ? data.activeIndex : 0,
      };
      runSearch({ scrollToActive: Boolean(data.scrollToActive) });
      return;
    }

    if (data.cmd === "step") {
      if (typeof data.reqId === "number") state.reqId = data.reqId;
      if (typeof data.activeIndex === "number") state.activeIndex = data.activeIndex;
      if (!currentRanges.length && state.open && state.query) {
        runSearch({ scrollToActive: true });
        return;
      }
      if (currentRanges.length > 0) {
        const clamped = Math.max(0, Math.min(currentRanges.length - 1, state.activeIndex));
        state.activeIndex = clamped;
        applyHighlightRegistry(clamped);
        scrollRangeIntoCenter(currentRanges[clamped]);
        postToParent({
          event: "result",
          reqId: state.reqId,
          total: currentRanges.length,
          activeIndex: clamped,
          ticks: computeTicks(),
          error: null,
        });
      }
    }
  });

  window.addEventListener(
    "keydown",
    (e) => {
      if (e.isComposing) return;
      const mod = e.ctrlKey || e.metaKey;
      const keyLower = typeof e.key === "string" ? e.key.toLowerCase() : "";
      if (mod && !e.altKey && !e.shiftKey && keyLower === "f") {
        e.preventDefault();
        const rawSel = window.getSelection ? String(window.getSelection() || "").trim() : "";
        const selection = rawSel && rawSel.length <= 120 && !rawSel.includes("\n") ? rawSel : "";
        postToParent({ event: "hotkey", action: "open", selection });
        return;
      }
      if (state.open && (e.key === "F3" || (mod && !e.altKey && keyLower === "g"))) {
        e.preventDefault();
        postToParent({ event: "hotkey", action: e.shiftKey ? "prev" : "next" });
        return;
      }
      if (state.open && e.key === "Escape" && !e.altKey && !mod && !e.shiftKey) {
        if (document.querySelector && document.querySelector("dialog[open]")) return;
        e.preventDefault();
        postToParent({ event: "hotkey", action: "close" });
      }
    },
    true,
  );

  if (!supportsCssHighlights) {
    window.addEventListener("scroll", () => { if (state.open && currentRanges.length) renderFallbackOverlay(state.activeIndex); }, true);
    window.addEventListener("resize", () => { if (state.open && currentRanges.length) renderFallbackOverlay(state.activeIndex); });
  }

  function installMutationSync() {
    if (!document.body || typeof MutationObserver !== "function") return;
    const obs = new MutationObserver((records) => {
      if (!state.open || !state.query) return;
      for (let i = 0; i < records.length; i += 1) {
        const t = records[i].target;
        if (t && t.nodeType === 1 && t.getAttribute && t.getAttribute("data-elves-preview-finder")) continue;
        if (mutationTimer) clearTimeout(mutationTimer);
        mutationTimer = setTimeout(() => {
          mutationTimer = null;
          if (state.open && state.query) runSearch({ scrollToActive: false });
        }, 120);
        break;
      }
    });
    obs.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  function notifyReady() {
    installMutationSync();
    postToParent({ event: "ready" });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", notifyReady, { once: true });
  } else {
    notifyReady();
  }
})();
"#;

fn find_case_insensitive_last(haystack: &str, needle_lower: &str) -> Option<usize> {
    let h_bytes = haystack.as_bytes();
    let n_bytes = needle_lower.as_bytes();
    if n_bytes.is_empty() || h_bytes.len() < n_bytes.len() {
        return None;
    }
    let mut idx = h_bytes.len() - n_bytes.len();
    loop {
        let matched = h_bytes[idx..idx + n_bytes.len()]
            .iter()
            .zip(n_bytes.iter())
            .all(|(a, b)| a.to_ascii_lowercase() == *b);
        if matched && haystack.is_char_boundary(idx) {
            return Some(idx);
        }
        if idx == 0 {
            break;
        }
        idx -= 1;
    }
    None
}

/// 向隔离源预览 HTML 响应注入同源只读查找桥接标签（保持原文件首部 `<!DOCTYPE>` 位置不偏移，避免退化为怪异模式）。
pub(super) fn inject_finder_into_html_bytes(raw_bytes: Vec<u8>, lease_id: &str) -> Vec<u8> {
    let Ok(html) = std::str::from_utf8(&raw_bytes) else {
        return raw_bytes;
    };
    if html.contains(FINDER_MARKER_ATTR) {
        return raw_bytes;
    }
    let snippet = format!(
        "<link rel=\"stylesheet\" href=\"/preview/{lease_id}/{FINDER_STYLE_FILE}\" {FINDER_MARKER_ATTR} />\
         <script src=\"/preview/{lease_id}/{FINDER_SCRIPT_FILE}\" {FINDER_MARKER_ATTR}></script>"
    );
    let insert_at = find_case_insensitive_last(html, "</body>")
        .or_else(|| find_case_insensitive_last(html, "</html>"))
        .unwrap_or(html.len());
    let mut out = Vec::with_capacity(raw_bytes.len() + snippet.len());
    out.extend_from_slice(&raw_bytes[..insert_at]);
    out.extend_from_slice(snippet.as_bytes());
    out.extend_from_slice(&raw_bytes[insert_at..]);
    out
}
