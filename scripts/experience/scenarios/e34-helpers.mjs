// E34 浏览器侧粗指针注入与表面状态采集辅助（供 scripts/experience/scenarios/e34.mjs 静态导入）。

import { sleep } from "../probe.mjs";

const USER_ACTIONS_SEL = '.conversation-pane[data-pane-kind="main"] [data-role="message-actions"].user-message-action';
const ASST_MORE_SEL = '.conversation-pane[data-pane-kind="main"] [data-role="message-more-button"]';

export const readErrors = cdp => cdp.eval("Array.isArray(window.__ux?.errors) ? [...window.__ux.errors] : []");

export async function applyCoarseNoHoverEmulation(cdp, width, height) {
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: true });
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await sleep(180);
  return cdp.eval(`window.matchMedia("(hover: none) and (pointer: coarse)").matches === true`);
}

export async function clearHoverAndSelection(cdp) {
  await cdp.eval(`(() => {
    window.getSelection?.()?.removeAllRanges?.();
    document.dispatchEvent(new Event("selectionchange"));
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    return 1;
  })()`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1, button: "none" });
  await sleep(200);
}

export async function selectAndReadQuoteBars(cdp, selector, { dispatchMousePointerUp = true, pointerType = null } = {}) {
  const resolvedPointer = pointerType ?? (dispatchMousePointerUp ? "mouse" : "none");
  const selection = await cdp.eval(`(() => {
    const target = [...document.querySelectorAll(${JSON.stringify(selector)})].reverse().find(el => {
      if (!window.__ux?.visible?.(el)) return false;
      const r = el.getBoundingClientRect();
      return r.height > 8 && r.top >= 48 && r.bottom <= window.innerHeight - 40 && (el.textContent || "").trim().length >= 8;
    });
    if (!target) return { ok: false, text: "" };
    const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node && (node.textContent || "").trim().length < 6) node = walker.nextNode();
    if (!node) return { ok: false, text: "" };
    const raw = node.textContent || "";
    const start = Math.min(2, Math.max(0, raw.length - 2));
    const end = Math.min(raw.length, start + 14);
    if (end <= start) return { ok: false, text: "" };
    const pType = ${JSON.stringify(resolvedPointer)};
    if (pType === "touch") {
      target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "touch" }));
    }
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    if (pType === "mouse" || pType === "touch") {
      target.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: pType }));
    }
    const text = (sel?.toString() || "").trim();
    return { ok: text.length > 0, text };
  })()`);
  await sleep(320);
  const bars = await cdp.eval(`(() => ({
    mobileBars: [...document.querySelectorAll('[data-role="quote-mobile-bar"]')].filter(el => window.__ux?.visible?.(el)).length,
    pcBars: [...document.querySelectorAll('[data-role="quote-selection-toolbar"]')].filter(el => window.__ux?.visible?.(el)).length,
  }))()`);
  return { selection, bars };
}

export async function readSurfaceAudit(cdp, messageSelector) {
  return cdp.eval(`(() => {
    const inLayout = el => {
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.display !== "none" && st.visibility !== "hidden" && r.bottom > 0 && r.top < window.innerHeight;
    };
    const effectiveOpacity = el => {
      let alpha = 1;
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        const val = parseFloat(getComputedStyle(cur).opacity);
        if (Number.isFinite(val)) alpha *= val;
        if (alpha <= 0) return 0;
      }
      return alpha;
    };
    const nav = document.querySelector('nav[data-slot="main-navigation"]');
    const navRect = nav ? nav.getBoundingClientRect() : null;
    const mainNavVisible = Boolean(nav && window.__ux?.visible?.(nav) && navRect && navRect.width >= 48 && navRect.width <= 56);
    const msgNodes = [...document.querySelectorAll(${JSON.stringify(messageSelector)})].filter(el => window.__ux?.visible?.(el));
    const userBars = [...document.querySelectorAll(${JSON.stringify(USER_ACTIONS_SEL)})].filter(inLayout);
    const asstMore = [...document.querySelectorAll(${JSON.stringify(ASST_MORE_SEL)})].filter(inLayout);
    const visibleUserBars = userBars.filter(el => effectiveOpacity(el) >= 0.95).length;
    const alwaysVisibleActions =
      userBars.filter(el => effectiveOpacity(el) > 0.05).length +
      asstMore.filter(el => effectiveOpacity(el) > 0.05).length;
    const tabCloseBtns = [...document.querySelectorAll('.workspace-reader .workspace-reader-tab-close')].filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const visibleTabCloseBtns = tabCloseBtns.filter(el => effectiveOpacity(el) > 0.05).length;
    const hoverBox = userBars.at(-1)?.closest('[data-row-id], .message')?.getBoundingClientRect() ?? null;
    const firstTab = tabCloseBtns[0]?.closest('.workspace-reader-tab')?.getBoundingClientRect() ?? null;
    return {
      uiSurface: document.documentElement.dataset.uiSurface || "",
      mainNavVisible,
      msgCount: msgNodes.length,
      userBarCount: userBars.length,
      visibleUserBars,
      actionSampleCount: userBars.length + asstMore.length,
      alwaysVisibleActions,
      tabCloseCount: tabCloseBtns.length,
      visibleTabCloseBtns,
      lastUserBarOpacity: userBars.at(-1) ? effectiveOpacity(userBars.at(-1)) : -1,
      firstTabCloseOpacity: tabCloseBtns[0] ? effectiveOpacity(tabCloseBtns[0]) : -1,
      hoverPoint:
        hoverBox && hoverBox.width > 0 && hoverBox.height > 0
          ? { x: Math.round(hoverBox.left + hoverBox.width / 2), y: Math.round(hoverBox.top + Math.min(24, hoverBox.height / 2)) }
          : null,
      tabHoverPoint:
        firstTab && firstTab.width > 0 && firstTab.height > 0
          ? { x: Math.round(firstTab.left + firstTab.width / 2), y: Math.round(firstTab.top + firstTab.height / 2) }
          : null,
    };
  })()`);
}

export async function probeHoverOpacity(cdp, pt, field, messageSelector) {
  if (!pt) return -1;
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y, button: "none" });
  await sleep(220);
  const snap = await readSurfaceAudit(cdp, messageSelector);
  return snap[field];
}
