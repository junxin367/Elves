import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import type { TabSearchTick } from "./tabSearchEngine";
import type { TabSearchEntry } from "./tabSearchStore";

/*
 * HTML 隔离预览无损查找桥接器（配合后端 html_preview_finder.rs 与内联 srcDoc 双通道）：
 * - 用户要求（2026-12-23）：选择方案 D1（无框融合），HTML 预览必须直接配合真实预览效果完成 DOM 搜索、高亮与定位，
 *   严禁出现“HTML 受限 / 当前跨源 iframe 未注入桥接脚本”状态或向 HTML 预览画面插入任何提示横幅；
 * - 隔离源 previewUrl 由后端 html_preview.rs 自动注入同源只读桥接脚本，内联 srcDoc 由本模块在内存注入同款只读桥接，
 *   父窗口严格校验 event.source === iframe.contentWindow 与受控隔离源 Origin，绝不放宽跨源或远程 CSP 边界。
 */

const FINDER_MARKER_ATTR = 'data-elves-preview-finder="1"';
const FINDER_MSG_FLAG = "__elvesHtmlFinder";

const SRCDOC_FINDER_SNIPPET = `<style data-elves-preview-finder="1">
::highlight(elves-find-hit){background-color:rgba(250,204,21,0.42);color:inherit;}
::highlight(elves-find-active){background-color:#f59e0b;color:#141414;}
</style><script data-elves-preview-finder="1">(() => {
  "use strict";
  if (window.__elvesHtmlPreviewFinderInstalled) return;
  window.__elvesHtmlPreviewFinderInstalled = true;
  const MSG_FLAG = "__elvesHtmlFinder";
  const MAX_MATCHES = 5000;
  const MAX_TICKS = 200;
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "TITLE", "META", "LINK"]);
  let state = { open: false, reqId: 0, query: "", caseSensitive: false, wholeWord: false, regex: false, activeIndex: 0 };
  let currentRanges = [];
  let overlayEl = null;
  const supportsCssHighlights = typeof CSS !== "undefined" && Boolean(CSS.highlights) && typeof window.Highlight === "function";
  const esc = (s) => String(s).replace(/[.*+?^$\x7b\x7d()|[\\]\\\\]/g, "\\\\$&");
  function compile(st) {
    if (!st.query) return { re: null, error: null };
    try {
      let b = st.regex ? st.query : esc(st.query);
      if (st.wholeWord) b = "(?:(?<![0-9A-Za-z_])(?:" + b + ")(?![0-9A-Za-z_]))";
      return { re: new RegExp(b, st.caseSensitive ? "g" : "gi"), error: null };
    } catch (_) { return { re: null, error: "语法无效" }; }
  }
  function isHidden(el) {
    let c = el;
    while (c && c.nodeType === 1) {
      if (c.hasAttribute("hidden") || c.getAttribute("data-elves-preview-finder") || SKIP_TAGS.has(c.tagName)) return true;
      const s = window.getComputedStyle(c);
      if (s.display === "none" || s.visibility === "hidden" || s.contentVisibility === "hidden") return true;
      const r = c.getRootNode && c.getRootNode();
      c = c.parentElement || (r && r.host ? r.host : null);
    }
    return false;
  }
  function collect(root, out) {
    if (!root) return;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    let n = w.nextNode();
    while (n) {
      if (n.nodeType === 1) {
        if (!SKIP_TAGS.has(n.tagName) && !n.getAttribute("data-elves-preview-finder") && n.shadowRoot) collect(n.shadowRoot, out);
      } else if (n.nodeType === 3 && n.nodeValue) {
        const p = n.parentElement || (n.parentNode && n.parentNode.host) || null;
        if (p && !isHidden(p)) out.push(n);
      }
      n = w.nextNode();
    }
  }
  function clear() {
    currentRanges = [];
    if (supportsCssHighlights) { try { CSS.highlights.delete("elves-find-hit"); CSS.highlights.delete("elves-find-active"); } catch (_) {} }
    if (overlayEl) overlayEl.replaceChildren();
  }
  function paintOverlay(actIdx) {
    if (supportsCssHighlights || !document.body) return;
    if (!currentRanges.length) { if (overlayEl) overlayEl.replaceChildren(); return; }
    if (!overlayEl || !overlayEl.isConnected) {
      overlayEl = document.createElement("div");
      overlayEl.setAttribute("data-elves-preview-finder", "1");
      overlayEl.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483646;overflow:hidden;";
      document.body.appendChild(overlayEl);
    }
    const f = document.createDocumentFragment();
    for (let i = 0; i < currentRanges.length; i += 1) {
      const rects = currentRanges[i].getClientRects();
      for (let j = 0; j < rects.length; j += 1) {
        const rc = rects[j];
        if (rc.width <= 0 || rc.height <= 0) continue;
        const b = document.createElement("div");
        b.setAttribute("data-elves-preview-finder", "1");
        b.style.cssText = (i === actIdx)
          ? "position:fixed;left:" + rc.left + "px;top:" + rc.top + "px;width:" + rc.width + "px;height:" + rc.height + "px;background:rgba(245,158,11,0.52);box-shadow:0 0 0 1.5px #b45309;border-radius:2px;"
          : "position:fixed;left:" + rc.left + "px;top:" + rc.top + "px;width:" + rc.width + "px;height:" + rc.height + "px;background:rgba(250,204,21,0.36);border-radius:2px;";
        f.appendChild(b);
      }
    }
    overlayEl.replaceChildren(f);
  }
  function apply(actIdx) {
    if (!currentRanges.length) { clear(); return; }
    const c = Math.max(0, Math.min(currentRanges.length - 1, actIdx));
    if (supportsCssHighlights) {
      const others = currentRanges.filter((_, i) => i !== c);
      if (others.length) CSS.highlights.set("elves-find-hit", new window.Highlight(...others));
      else CSS.highlights.delete("elves-find-hit");
      CSS.highlights.set("elves-find-active", new window.Highlight(currentRanges[c]));
    } else paintOverlay(c);
  }
  function scrollRange(r) {
    if (!r) return;
    const rc = r.getBoundingClientRect();
    let cur = r.startContainer && r.startContainer.nodeType === 1 ? r.startContainer : (r.startContainer ? r.startContainer.parentElement : null);
    let inner = false;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const s = window.getComputedStyle(cur);
      if ((s.overflowY === "auto" || s.overflowY === "scroll") && cur.scrollHeight > cur.clientHeight + 2) {
        const cr = cur.getBoundingClientRect();
        cur.scrollTo({ top: Math.max(0, cur.scrollTop + (rc.top - cr.top) - cr.height * 0.38), behavior: "smooth" });
        inner = true;
      }
      cur = cur.parentElement;
    }
    if (!inner) window.scrollTo({ top: Math.max(0, window.scrollY + rc.top - window.innerHeight * 0.38), behavior: "smooth" });
  }
  function ticks() {
    if (!currentRanges.length) return [];
    const h = Math.max(1, document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 1, window.innerHeight);
    const step = currentRanges.length > MAX_TICKS ? currentRanges.length / MAX_TICKS : 1;
    const out = [];
    for (let k = 0; k < Math.min(MAX_TICKS, currentRanges.length); k += 1) {
      const idx = Math.min(currentRanges.length - 1, Math.floor(k * step));
      const rc = currentRanges[idx].getBoundingClientRect();
      out.push({ index: idx, pct: Math.max(0.01, Math.min(0.99, (window.scrollY + rc.top + rc.height * 0.5) / h)) });
    }
    return out;
  }
  function post(p) { if (window.parent && window.parent !== window) window.parent.postMessage(Object.assign({ [MSG_FLAG]: true }, p), "*"); }
  function run(scrollAct) {
    if (!state.open || !state.query || !document.body) { clear(); post({ event: "result", reqId: state.reqId, total: 0, activeIndex: 0, ticks: [], error: null }); return; }
    const cp = compile(state);
    if (cp.error || !cp.re) { clear(); post({ event: "result", reqId: state.reqId, total: 0, activeIndex: 0, ticks: [], error: cp.error }); return; }
    const nodes = []; collect(document.body, nodes);
    const ranges = [];
    for (let i = 0; i < nodes.length && ranges.length < MAX_MATCHES; i += 1) {
      const t = nodes[i].nodeValue || ""; cp.re.lastIndex = 0;
      let m = cp.re.exec(t);
      while (m !== null) {
        if (!m[0].length) { cp.re.lastIndex += 1; m = cp.re.exec(t); continue; }
        const rg = document.createRange(); rg.setStart(nodes[i], m.index); rg.setEnd(nodes[i], m.index + m[0].length);
        ranges.push(rg); if (ranges.length >= MAX_MATCHES) break;
        m = cp.re.exec(t);
      }
    }
    currentRanges = ranges;
    const c = ranges.length ? Math.max(0, Math.min(ranges.length - 1, state.activeIndex)) : 0;
    state.activeIndex = c; apply(c);
    if (scrollAct && ranges.length) scrollRange(ranges[c]);
    post({ event: "result", reqId: state.reqId, total: ranges.length, activeIndex: c, ticks: ticks(), error: null });
  }
  window.addEventListener("message", (ev) => {
    if (ev.source !== window.parent || !ev.data || ev.data[MSG_FLAG] !== true) return;
    const d = ev.data;
    if (d.cmd === "clear") { state.open = false; clear(); return; }
    if (d.cmd === "search") {
      state = { open: Boolean(d.open), reqId: Number(d.reqId) || 0, query: String(d.query || ""), caseSensitive: Boolean(d.caseSensitive), wholeWord: Boolean(d.wholeWord), regex: Boolean(d.regex), activeIndex: Number(d.activeIndex) || 0 };
      run(Boolean(d.scrollToActive));
    } else if (d.cmd === "step" && currentRanges.length) {
      state.reqId = Number(d.reqId) || state.reqId;
      const c = Math.max(0, Math.min(currentRanges.length - 1, Number(d.activeIndex) || 0));
      state.activeIndex = c; apply(c); scrollRange(currentRanges[c]);
      post({ event: "result", reqId: state.reqId, total: currentRanges.length, activeIndex: c, ticks: ticks(), error: null });
    }
  });
  window.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    const kl = typeof e.key === "string" ? e.key.toLowerCase() : "";
    if (mod && !e.altKey && !e.shiftKey && kl === "f") {
      e.preventDefault();
      const s = window.getSelection ? String(window.getSelection() || "").trim() : "";
      post({ event: "hotkey", action: "open", selection: s && s.length <= 120 && !s.includes("\\n") ? s : "" });
    } else if (state.open && (e.key === "F3" || (mod && !e.altKey && kl === "g"))) {
      e.preventDefault(); post({ event: "hotkey", action: e.shiftKey ? "prev" : "next" });
    } else if (state.open && e.key === "Escape" && !e.altKey && !mod && !e.shiftKey) {
      e.preventDefault(); post({ event: "hotkey", action: "close" });
    }
  }, true);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => post({ event: "ready" }), { once: true });
  else post({ event: "ready" });
})();</script>`;

/**
 * 为内联 srcDoc HTML 预览幂等注入只读查找桥接脚本（保持首行 DOCTYPE 不偏移）。
 */
export function injectHtmlPreviewFinderIntoSrcDoc(rawHtml: string | undefined | null): string | undefined {
  if (typeof rawHtml !== "string" || rawHtml.length === 0) return rawHtml ?? undefined;
  if (rawHtml.includes(FINDER_MARKER_ATTR)) return rawHtml;
  const lower = rawHtml.toLowerCase();
  const bodyClose = lower.lastIndexOf("</body>");
  const htmlClose = bodyClose >= 0 ? bodyClose : lower.lastIndexOf("</html>");
  if (htmlClose >= 0) {
    return `${rawHtml.slice(0, htmlClose)}${SRCDOC_FINDER_SNIPPET}${rawHtml.slice(htmlClose)}`;
  }
  return `${rawHtml}${SRCDOC_FINDER_SNIPPET}`;
}

export interface HtmlPreviewFinderBridgeState {
  readonly total: number;
  readonly activeIndex: number;
  readonly ticks: ReadonlyArray<TabSearchTick>;
  readonly error: string | null;
}

export function useHtmlPreviewFinderBridge(params: {
  readonly iframeRef: RefObject<HTMLIFrameElement | null>;
  readonly frameKey: string;
  readonly safeUrl: string | null | undefined;
  readonly searchEntry: TabSearchEntry;
  readonly onHotkeyOpen: (selection?: string) => void;
  readonly onHotkeyStep: (delta: 1 | -1) => void;
  readonly onHotkeyClose: () => void;
}): HtmlPreviewFinderBridgeState {
  const { iframeRef, frameKey, safeUrl, searchEntry, onHotkeyOpen, onHotkeyStep, onHotkeyClose } = params;
  const [bridgeState, setBridgeState] = useState<HtmlPreviewFinderBridgeState>({
    total: 0,
    activeIndex: 0,
    ticks: [],
    error: null,
  });
  const [frameReadySeq, setFrameReadySeq] = useState(0);
  const reqIdRef = useRef(0);
  const lastRevealSeqRef = useRef(searchEntry.revealSeq);
  const callbacksRef = useRef({ onHotkeyOpen, onHotkeyStep, onHotkeyClose });
  callbacksRef.current = { onHotkeyOpen, onHotkeyStep, onHotkeyClose };

  const expectedOrigin = useMemo(() => {
    if (!safeUrl) return null;
    try {
      return new URL(safeUrl).origin;
    } catch {
      return null;
    }
  }, [safeUrl]);

  useEffect(() => {
    setBridgeState({ total: 0, activeIndex: 0, ticks: [], error: null });
  }, [frameKey]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleMessage = (event: MessageEvent) => {
      const targetWin = iframeRef.current?.contentWindow;
      if (!targetWin || event.source !== targetWin) return;
      if (expectedOrigin && event.origin !== expectedOrigin && event.origin !== "null") return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== "object" || data[FINDER_MSG_FLAG] !== true) return;

      if (data.event === "ready") {
        setFrameReadySeq(seq => seq + 1);
        return;
      }

      if (data.event === "hotkey") {
        const action = data.action;
        if (action === "open") {
          callbacksRef.current.onHotkeyOpen(typeof data.selection === "string" ? data.selection : undefined);
        } else if (action === "next") {
          callbacksRef.current.onHotkeyStep(1);
        } else if (action === "prev") {
          callbacksRef.current.onHotkeyStep(-1);
        } else if (action === "close") {
          callbacksRef.current.onHotkeyClose();
        }
        return;
      }

      if (data.event === "result") {
        if (typeof data.reqId === "number" && data.reqId < reqIdRef.current) return;
        const total = typeof data.total === "number" && Number.isFinite(data.total) ? Math.max(0, Math.trunc(data.total)) : 0;
        const activeIdx = typeof data.activeIndex === "number" && Number.isFinite(data.activeIndex) ? Math.max(0, Math.trunc(data.activeIndex)) : 0;
        const rawTicks = Array.isArray(data.ticks) ? data.ticks : [];
        const ticks: TabSearchTick[] = rawTicks
          .filter((t): t is { index: number; pct: number } => Boolean(t && typeof t.index === "number" && typeof t.pct === "number"))
          .map(t => ({ index: t.index, pct: t.pct }));
        const err = typeof data.error === "string" && data.error ? data.error : null;
        setBridgeState({ total, activeIndex: activeIdx, ticks, error: err });
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [expectedOrigin, iframeRef]);

  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    const targetOrigin = expectedOrigin ?? "*";
    const nextReqId = reqIdRef.current + 1;
    reqIdRef.current = nextReqId;

    if (!searchEntry.open || !searchEntry.query) {
      setBridgeState(prev => (prev.total === 0 && !prev.error && prev.ticks.length === 0 ? prev : { total: 0, activeIndex: 0, ticks: [], error: null }));
      try {
        win?.postMessage({ [FINDER_MSG_FLAG]: true, cmd: "clear", reqId: nextReqId }, targetOrigin);
      } catch {}
      return;
    }

    const shouldScroll = searchEntry.revealSeq !== lastRevealSeqRef.current;
    lastRevealSeqRef.current = searchEntry.revealSeq;

    try {
      win?.postMessage(
        {
          [FINDER_MSG_FLAG]: true,
          cmd: "search",
          reqId: nextReqId,
          open: true,
          query: searchEntry.query,
          caseSensitive: searchEntry.caseSensitive,
          wholeWord: searchEntry.wholeWord,
          regex: searchEntry.regex,
          activeIndex: searchEntry.activeIndex,
          scrollToActive: shouldScroll,
        },
        targetOrigin,
      );
    } catch {}
  }, [
    expectedOrigin,
    frameKey,
    frameReadySeq,
    iframeRef,
    searchEntry.activeIndex,
    searchEntry.caseSensitive,
    searchEntry.open,
    searchEntry.query,
    searchEntry.regex,
    searchEntry.revealSeq,
    searchEntry.wholeWord,
  ]);

  return bridgeState;
}
