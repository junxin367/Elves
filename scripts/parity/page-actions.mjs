/**
 * 视觉对拍无头浏览器页面操作与截图原语（兼容 6072e9be6 旧版与新版工作区/代理管理器）。
 *
 * 约定：
 * 1. 所有隔离页面均设置固定时区 Asia/Shanghai、固定语言 zh-CN、prefers-reduced-motion: reduce 及固定视口；
 * 2. 截图前强制执行 `__PARITY_SETTLE__()`，确保字体加载、图片解码与动画收敛完成后再调用 CDP `Page.captureScreenshot`；
 * 3. 选择器优先按稳定语义（id / aria-label / role / 文案）定位，避免旧版/新版样式类名差异导致脚本不可复用。
 */

import { openIsolatedCdpPage, waitForPageCondition } from "../harness-browser-cdp.mjs";
import { PARITY_CUSTOM_BG_PNG_DATA_URL } from "./fixtures/parity-fixtures.mjs";
import { buildDeterministicInitScript, buildStorageSeedScript } from "./page-determinism.mjs";

export const VIEWPORTS = Object.freeze({
  pc: { id: "pc", label: "PC 1366×768", width: 1366, height: 768, mobile: false, deviceScaleFactor: 1 },
  mobile: { id: "mobile", label: "手机 390×844", width: 390, height: 844, mobile: true, deviceScaleFactor: 1 },
});

export async function openDeterministicPage({
  browser,
  baseUrl,
  viewport = VIEWPORTS.pc,
  theme = "light",
  injectDesktopClient = true,
  injectManagerTauri = false,
  isManager = false,
  startUrl = "",
}) {
  const session = await openIsolatedCdpPage(browser, {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: viewport.deviceScaleFactor ?? 1,
    mobile: Boolean(viewport.mobile),
  });
  const { cdp } = session;
  const colorScheme = theme === "dark" ? "dark" : "light";

  try {
    await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "Asia/Shanghai" }).catch(() => {});
    await cdp.send("Emulation.setLocaleOverride", { locale: "zh-CN" }).catch(() => {});
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-reduced-motion", value: "reduce" },
        { name: "prefers-color-scheme", value: colorScheme },
      ],
    });
    if (viewport.mobile) {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 }).catch(() => {});
    }

    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: buildDeterministicInitScript({
        theme,
        injectDesktopClient,
        injectManagerTauri,
      }),
    });

    await cdp.navigateAndWaitLoad(`${baseUrl}/parity-seed.html`);
    await cdp.eval(
      buildStorageSeedScript({
        theme,
        customBackgroundDataUrl: theme === "custom-bg" ? PARITY_CUSTOM_BG_PNG_DATA_URL : "",
        isManager,
      }),
    );

    const targetUrl = startUrl || `${baseUrl}/`;
    await cdp.navigateAndWaitLoad(targetUrl);
    return session;
  } catch (err) {
    await session.close().catch(() => {});
    throw err;
  }
}

export async function waitForExpr(cdp, expr, { timeoutMs = 12000, intervalMs = 30, label = expr } = {}) {
  return waitForPageCondition(cdp, expr, {
    timeoutMs,
    intervalMs,
    onTimeout: async () => {
      const diag = await cdp
        .eval(`({
          url: location.href,
          title: document.title,
          text: (document.body?.innerText || "").slice(0, 400),
          theme: document.documentElement?.dataset?.theme || document.documentElement?.className || "",
          hasBg: document.documentElement?.dataset?.hasBackground || "",
        })`)
        .catch(() => ({}));
      return `等待页面条件超时（${timeoutMs}ms）：${label}；diag=${JSON.stringify(diag)}；exceptions=${JSON.stringify(cdp.exceptions)}`;
    },
  });
}

export async function waitWorkspaceReady(cdp, { requireCustomBg = false } = {}) {
  await waitForExpr(
    cdp,
    `Boolean(document.querySelector(".workspace, [data-role='workspace-shell'], #session-sidebar, main.conversation")) &&
     !document.querySelector(".login-card, #login-form") &&
     Boolean(document.querySelector("#sidebar-content .thread-row, [data-thread-id]")) &&
     !(document.querySelector("#connection-state")?.textContent || "").includes("连接中")`,
    { label: "工作区主骨架、侧栏与事件通道就绪" },
  );
  if (requireCustomBg) {
    await waitForExpr(
      cdp,
      `(() => {
        const img = document.querySelector("#remote-background");
        return Boolean(img && !img.hidden && img.complete && img.naturalWidth > 0);
      })()`,
      { label: "自定义背景图加载完成" },
    );
  }
}

export async function waitManagerReady(cdp) {
  await waitForExpr(cdp, `Boolean(document.querySelector("nav[aria-label='管理器页面']")) && !document.querySelector(".ui-state-block--loading")`, {
    label: "代理管理器主界面就绪",
  });
}

export async function clickLocator(cdp, { selectors = [], text = "", ariaLabel = "", exactText = false, allowHidden = false } = {}) {
  const box = await cdp.eval(`(() => {
    const isVisible = el => {
      if (!el || !el.isConnected) return false;
      if (${JSON.stringify(allowHidden)}) return true;
      const st = getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden") return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const wantedText = ${JSON.stringify(text)};
    const exact = ${JSON.stringify(exactText)};
    const wantedAria = ${JSON.stringify(ariaLabel)};
    const matchesText = el => {
      if (!wantedText) return true;
      const txt = (el.textContent || "").trim();
      return exact ? txt === wantedText : txt.includes(wantedText);
    };
    const matchesAria = el => {
      if (!wantedAria) return true;
      const attr = el.getAttribute("aria-label") || "";
      return attr === wantedAria || attr.includes(wantedAria);
    };
    let target = null;
    for (const sel of ${JSON.stringify(selectors)}) {
      const nodes = Array.from(document.querySelectorAll(sel)).filter(isVisible);
      if (!nodes.length) continue;
      if (wantedText || wantedAria) {
        target = nodes.find(el => matchesText(el) && matchesAria(el)) || null;
      } else {
        target = nodes[0] || null;
      }
      if (target) break;
    }
    if (!target && wantedAria) {
      const nodes = Array.from(document.querySelectorAll("[aria-label]"));
      target = nodes.find(el => isVisible(el) && el.getAttribute("aria-label") === wantedAria) ||
               nodes.find(el => isVisible(el) && (el.getAttribute("aria-label") || "").includes(wantedAria)) || null;
    }
    if (!target && wantedText) {
      const nodes = Array.from(document.querySelectorAll("button, [role='button'], [role='menuitem'], [role='option'], [role='tab'], a, summary"));
      target = nodes.find(el => isVisible(el) && matchesText(el)) || null;
    }
    if (!target) return null;
    target.scrollIntoView({ block: "center", inline: "center" });
    const rect = target.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, w: rect.width, h: rect.height };
  })()`);
  if (!box) {
    throw new Error(`未找到可点击目标：${JSON.stringify({ selectors, text, ariaLabel })}`);
  }
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y, button: "none" });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
  return box;
}

export async function dispatchContextMenuOn(cdp, selector, { useDomEvent = false } = {}) {
  const result = await cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: "center", inline: "center" });
    const rect = el.getBoundingClientRect();
    const x = Math.round(rect.left + Math.min(rect.width / 2, 48));
    const y = Math.round(rect.top + Math.min(rect.height / 2, 24));
    if (${JSON.stringify(useDomEvent)}) {
      const ev = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        button: 2,
        buttons: 2,
        view: window,
      });
      el.dispatchEvent(ev);
    }
    return { x, y, w: rect.width, h: rect.height };
  })()`);
  if (!result) {
    throw new Error(`未找到待触发右键菜单的元素：${selector}`);
  }
  if (!useDomEvent) {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: result.x, y: result.y, button: "none" });
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: result.x, y: result.y, button: "right", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: result.x, y: result.y, button: "right", clickCount: 1 });
  }
  return result;
}

export async function selectTextInSelector(cdp, selector, { startOffset = 0, endOffset = 18 } = {}) {
  const rect = await cdp.eval(`(() => {
    const root = document.querySelector(${JSON.stringify(selector)});
    if (!root) return null;
    root.scrollIntoView({ block: "center", inline: "center" });
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let textNode = null;
    while (walker.nextNode()) {
      if ((walker.currentNode.nodeValue || "").trim().length >= 6) {
        textNode = walker.currentNode;
        break;
      }
    }
    if (!textNode) return null;
    const len = textNode.nodeValue.length;
    const s = Math.max(0, Math.min(${Number(startOffset)}, len - 1));
    const e = Math.max(s + 1, Math.min(${Number(endOffset)}, len));
    const range = document.createRange();
    range.setStart(textNode, s);
    range.setEnd(textNode, e);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    const r = range.getBoundingClientRect();
    document.dispatchEvent(new Event("selectionchange"));
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    if (typeof PointerEvent === "function") {
      root.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          cancelable: true,
          clientX: cx,
          clientY: cy,
          button: 0,
          pointerType: "mouse",
          isPrimary: true,
        }),
      );
    }
    root.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, clientX: cx, clientY: cy, button: 0 }));
    return { x: cx, y: cy, text: sel.toString() };
  })()`);
  if (!rect || !rect.text) {
    throw new Error(`无法在 ${selector} 中建立有效划词选区`);
  }
  return rect;
}

export async function openSidebarOnMobileIfClosed(cdp, viewport) {
  if (!viewport.mobile) return;
  const open = await cdp.eval(`(() => {
    if (document.querySelector(".workspace.sidebar-open, [data-sidebar-open='true'], #session-sidebar[aria-hidden='false']")) return true;
    const sb = document.querySelector("#session-sidebar[data-sidebar-visible='true']");
    if (sb) {
      const r = sb.getBoundingClientRect();
      if (r.width >= 100 && r.left >= 0) return true;
    }
    return false;
  })()`);
  if (!open) {
    await clickLocator(cdp, {
      selectors: [
        "#open-sidebar",
        "[data-action='toggle-sidebar']",
        "button[aria-controls='session-sidebar']",
        "button[aria-label='打开侧边栏']",
        "button[aria-label='展开侧栏']",
      ],
    });
    await waitForExpr(
      cdp,
      `(() => {
        if (document.querySelector(".workspace.sidebar-open, [data-sidebar-open='true'], #session-sidebar[aria-hidden='false']")) return true;
        const sb = document.querySelector("#session-sidebar[data-sidebar-visible='true']");
        return Boolean(sb && sb.getBoundingClientRect().width >= 100 && sb.getBoundingClientRect().left >= 0);
      })()`,
      {
        label: "手机端侧栏抽屉展开",
      },
    );
    await new Promise(resolve => setTimeout(resolve, 260));
  }
}

export async function selectThreadFromSidebar(cdp, viewport, threadTitle) {
  await openSidebarOnMobileIfClosed(cdp, viewport);
  await waitForExpr(cdp, `Boolean(document.querySelector("#sidebar-content .thread-row, [data-thread-id]"))`, {
    label: "侧栏会话列表已加载",
  });
  await clickLocator(cdp, { text: threadTitle });
}

export async function openSettingsFromShell(cdp, viewport) {
  const hasDesktopNavBtn = await cdp.eval(`(() => {
    const el = document.querySelector(".main-navigation #appearance-button, nav[aria-label='主导航'] button[aria-label='设置']");
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  })()`);
  if (hasDesktopNavBtn) {
    await clickLocator(cdp, { selectors: [".main-navigation #appearance-button", "nav[aria-label='主导航'] button[aria-label='设置']"] });
  } else {
    await openSidebarOnMobileIfClosed(cdp, viewport);
    await clickLocator(cdp, { selectors: ["#appearance-button", "button[aria-label='设置']"], text: "设置" });
  }
  await waitForExpr(
    cdp,
    `(() => {
      const btn = document.querySelector("#appearance-general-entry, .appearance-nav .appearance-nav-item");
      if (!btn) return false;
      const r = btn.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    })()`,
    {
      label: "设置页与侧栏导航渲染就绪",
    },
  );
}

export async function collectMarkdownCodeMaskAndStyles(cdp) {
  return cdp.eval(`(() => {
    const resolveBg = el => {
      let cur = el;
      for (let depth = 0; cur && depth < 5; depth++) {
        const bg = getComputedStyle(cur).backgroundColor;
        if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") return bg;
        cur = cur.parentElement;
      }
      return getComputedStyle(el).backgroundColor;
    };
    const nodes = Array.from(document.querySelectorAll(".markdown pre code, pre code"));
    const masks = [];
    const styles = [];
    for (let i = 0; i < nodes.length; i++) {
      const code = nodes[i];
      const pre = code.closest("pre") || code;
      const r = code.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const clipHost = code.closest("#messages, .messages, .workspace-reader-view, .session-tools-screen");
      const clipRect = clipHost ? clipHost.getBoundingClientRect() : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
      const left = Math.max(0, clipRect.left, r.left);
      const top = Math.max(0, clipRect.top, r.top);
      const right = Math.min(window.innerWidth, clipRect.right, r.right);
      const bottom = Math.min(window.innerHeight, clipRect.bottom, r.bottom);
      if (right <= left || bottom <= top) continue;
      const csCode = getComputedStyle(code);
      const csPre = getComputedStyle(pre);
      masks.push({
        label: "markdown-code-" + i,
        x: Math.floor(left),
        y: Math.floor(top),
        width: Math.ceil(right - Math.floor(left)),
        height: Math.ceil(bottom - Math.floor(top)),
      });
      styles.push({
        label: "markdown-code-" + i,
        fontFamily: csCode.fontFamily,
        fontSize: csCode.fontSize,
        lineHeight: csCode.lineHeight,
        paddingTop: csPre.paddingTop,
        paddingRight: csPre.paddingRight,
        paddingBottom: csPre.paddingBottom,
        paddingLeft: csPre.paddingLeft,
        backgroundColor: resolveBg(pre),
      });
    }
    return { masks, styles };
  })()`);
}

export async function collectDiffRegionMaskAndStyles(cdp) {
  return cdp.eval(`(() => {
    const candidates = Array.from(document.querySelectorAll(".session-tools-diff, [data-quote-diff-section], .diffs-host"));
    const host = candidates.find(el => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
    if (!host) return { masks: [], styles: [] };
    const r = host.getBoundingClientRect();
    const queryDeep = sel => {
      const direct = host.querySelector(sel);
      if (direct) return direct;
      const roots = [host, ...Array.from(host.querySelectorAll("*"))];
      for (const node of roots) {
        if (node.shadowRoot) {
          const hit = node.shadowRoot.querySelector(sel);
          if (hit) return hit;
        }
      }
      return null;
    };
    const sampleLine = queryDeep(".session-tools-diff-line code, .diff-line code, [data-line] code, .diff-line, tr, code") || host;
    const addLine = queryDeep(".session-tools-diff-line.add, [data-diff-kind='add'], .diff-line-add, .diff-add, [data-line-type='change-addition'], [data-line-type='addition']");
    const delLine = queryDeep(".session-tools-diff-line.delete, [data-diff-kind='delete'], .diff-line-del, .diff-del, [data-line-type='change-deletion'], [data-line-type='deletion']");
    const csLine = getComputedStyle(sampleLine);
    return {
      masks: [
        {
          label: "diff-render-region",
          x: Math.max(0, Math.floor(r.left)),
          y: Math.max(0, Math.floor(r.top)),
          width: Math.ceil(Math.min(r.width, window.innerWidth - Math.max(0, r.left))),
          height: Math.ceil(Math.min(r.height, window.innerHeight - Math.max(0, r.top))),
        },
      ],
      styles: [
        {
          label: "diff-render-region",
          fontFamily: csLine.fontFamily,
          fontSize: csLine.fontSize,
          lineHeight: csLine.lineHeight,
          additionBg: addLine ? getComputedStyle(addLine).backgroundColor : "",
          deletionBg: delLine ? getComputedStyle(delLine).backgroundColor : "",
        },
      ],
    };
  })()`);
}

export async function settleAndCapturePng(
  cdp,
  { collectMaskKind = "", clipSelectors = null, clipPadding = 12, clipMode = "union", collectStyleProbes = null } = {},
) {
  await cdp.eval(`window.__PARITY_SETTLE__ ? window.__PARITY_SETTLE__() : true`);
  let meta = { masks: [], styles: [] };
  if (collectMaskKind === "markdown-code") {
    meta = await collectMarkdownCodeMaskAndStyles(cdp);
  } else if (collectMaskKind === "diff-region") {
    meta = await collectDiffRegionMaskAndStyles(cdp);
  }
  if (Array.isArray(collectStyleProbes) && collectStyleProbes.length > 0) {
    const probed = await cdp.eval(`(() => {
      const probes = ${JSON.stringify(collectStyleProbes)};
      const out = [];
      for (const p of probes) {
        let el = null;
        for (const sel of (p.selectors || [])) {
          const nodes = Array.from(document.querySelectorAll(sel));
          el = nodes.find(node => {
            const r = node.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && getComputedStyle(node).visibility !== "hidden";
          });
          if (el) break;
        }
        if (!el) continue;
        const cs = getComputedStyle(el);
        out.push({
          label: p.label,
          backgroundColor: cs.backgroundColor,
          color: cs.color,
          borderColor: cs.borderColor,
          fontSize: cs.fontSize,
          height: cs.height,
        });
      }
      return out;
    })()`);
    if (Array.isArray(probed) && probed.length > 0) {
      meta.styles = [...(meta.styles || []), ...probed];
    }
  }
  let clip;
  if (Array.isArray(clipSelectors) && clipSelectors.length > 0) {
    const box = await cdp.eval(`(() => {
      const selectors = ${JSON.stringify(clipSelectors)};
      const pad = ${Number(clipPadding) || 0};
      const firstOnly = ${JSON.stringify(clipMode)} === "first";
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const sel of selectors) {
        const nodes = Array.from(document.querySelectorAll(sel));
        const hit = nodes.find(node => {
          const r = node.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(node).visibility !== "hidden";
        });
        if (!hit) continue;
        const r = hit.getBoundingClientRect();
        minX = Math.min(minX, r.left);
        minY = Math.min(minY, r.top);
        maxX = Math.max(maxX, r.right);
        maxY = Math.max(maxY, r.bottom);
        if (firstOnly) break;
      }
      if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) return null;
      const x = Math.max(0, Math.floor(minX - pad));
      const y = Math.max(0, Math.floor(minY - pad));
      const right = Math.min(window.innerWidth, Math.ceil(maxX + pad));
      const bottom = Math.min(window.innerHeight, Math.ceil(maxY + pad));
      return { x, y, width: Math.max(1, right - x), height: Math.max(1, bottom - y), scale: 1 };
    })()`);
    if (box) clip = box;
  }
  const shot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true, ...(clip ? { clip } : {}) });
  // 当传入 clipSelectors 裁切区域时，将视口坐标的 masks 平移并裁切到截图局部坐标系，避免差异遮罩错位。
  const adjustedMasks = clip
    ? (meta.masks || [])
        .map(m => {
          const x0 = Math.max(0, Math.floor(m.x - clip.x));
          const y0 = Math.max(0, Math.floor(m.y - clip.y));
          const x1 = Math.min(clip.width, Math.ceil(m.x + m.width - clip.x));
          const y1 = Math.min(clip.height, Math.ceil(m.y + m.height - clip.y));
          if (x1 <= x0 || y1 <= y0) return null;
          return { ...m, x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
        })
        .filter(Boolean)
    : meta.masks || [];
  return {
    buffer: Buffer.from(shot.data, "base64"),
    masks: adjustedMasks,
    computedStyles: meta.styles || [],
  };
}
