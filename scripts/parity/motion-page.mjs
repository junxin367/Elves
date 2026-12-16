/**
 * 动效对拍（motion parity）页面原语：打开确定性页面、注入动效运行时、触发前武装、逐帧暂停采样。
 *
 * 与静态截图对拍（page-actions.mjs）的关键差异：
 * 1. 不调用 `__PARITY_SETTLE__()` 的动画冻结逻辑，且将 prefers-reduced-motion 设为 no-preference，
 *    否则旧版/新版 CSS 会按“减少动态”直接去掉动画；
 * 2. 保留其余确定性（冻结 Date、固定随机数、固定时区/语言、存储种子），但恢复真实 `performance.now`，
 *    避免依赖帧时间的 JS 动效被冻结在第 0 帧；
 * 3. 触发交互前武装 `window.__MOTION__`：每帧扫描 `document.getAnimations()`，新出现的动画（CSS 动画、
 *    CSS 过渡、WAAPI）立即暂停并记录；同时挂起延时 ≥ 阈值的 setTimeout，防止退场动画结束前元素被定时器移除；
 * 4. 采样阶段按统一时间轴设置所有动画的 `currentTime` 并截取整视口截图，后续统一裁剪到两侧动画元素并集。
 */

import { openIsolatedCdpPage, waitForPageCondition } from "../harness-browser-cdp.mjs";
import { buildDeterministicInitScript, buildStorageSeedScript } from "./page-determinism.mjs";

export const MOTION_VIEWPORTS = Object.freeze({
  pc: { id: "pc", label: "PC 1366×768", width: 1366, height: 768, mobile: false, deviceScaleFactor: 1 },
  mobile: { id: "mobile", label: "手机 390×844", width: 390, height: 844, mobile: true, deviceScaleFactor: 1 },
});

/**
 * 动效运行时注入脚本（在确定性脚本之后执行）。
 * 只在 `arm()` 之后改变页面行为；未武装时 setTimeout 与动画完全保持原样。
 */
export function buildMotionRuntimeScript() {
  return `(() => {
    try {
      delete globalThis.performance.now;
    } catch {}
    const realSetTimeout = globalThis.setTimeout.bind(globalThis);
    const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
    const HOVER_PROPS = new Set([
      "background-color",
      "color",
      "border-color",
      "border-top-color",
      "border-right-color",
      "border-bottom-color",
      "border-left-color",
      "box-shadow",
      "outline-color",
      "outline-offset",
      "fill",
      "stroke",
      "text-decoration-color",
      "background",
      "all",
    ]);
    const state = {
      hold: false,
      minDelay: 40,
      held: new Map(),
      seq: 900000000,
      armed: false,
      ignored: new WeakSet(),
      tracked: [],
      scope: [],
      trigger: null,
      firstSeenAt: 0,
      rafId: 0,
    };
    globalThis.setTimeout = function motionSetTimeout(fn, delay, ...args) {
      const d = Number(delay) || 0;
      if (state.hold && typeof fn === "function" && d >= state.minDelay) {
        state.seq += 1;
        state.held.set(state.seq, { fn, delay: d, args });
        return state.seq;
      }
      return realSetTimeout(fn, delay, ...args);
    };
    globalThis.clearTimeout = function motionClearTimeout(id) {
      if (state.held.has(id)) {
        state.held.delete(id);
        return;
      }
      return realClearTimeout(id);
    };
    const targetOf = anim => {
      const t = anim?.effect?.target;
      return t instanceof Element ? t : null;
    };
    const describe = el => {
      if (!el) return "";
      let out = el.tagName.toLowerCase();
      if (el.id) out += "#" + el.id;
      const testId = el.getAttribute("data-testid") || el.getAttribute("data-role") || el.getAttribute("data-slot");
      if (testId) out += "[" + (el.hasAttribute("data-testid") ? "data-testid" : el.hasAttribute("data-role") ? "data-role" : "data-slot") + "=" + testId + "]";
      const classes = Array.from(el.classList || []).filter(c => c.length < 48).slice(0, 4);
      if (classes.length) out += "." + classes.join(".");
      return out;
    };
    const inScope = el => {
      if (!state.scope.length) return true;
      if (!el) return false;
      for (const sel of state.scope) {
        try {
          if (el.matches(sel) || el.closest(sel)) return true;
        } catch {}
      }
      return false;
    };
    const isTriggerHover = anim => {
      if (!state.trigger || !(anim instanceof CSSTransition)) return false;
      const el = targetOf(anim);
      if (!el) return false;
      if (el !== state.trigger && !state.trigger.contains(el)) return false;
      return HOVER_PROPS.has(anim.transitionProperty);
    };
    const scan = () => {
      if (!state.armed) return 0;
      let added = 0;
      const list = document.getAnimations ? document.getAnimations() : [];
      for (const anim of list) {
        if (state.ignored.has(anim)) continue;
        state.ignored.add(anim);
        if (isTriggerHover(anim)) continue;
        try {
          anim.pause();
        } catch {}
        state.tracked.push(anim);
        added += 1;
      }
      if (added && !state.firstSeenAt) state.firstSeenAt = performance.now();
      return added;
    };
    const loop = () => {
      scan();
      if (state.armed) state.rafId = requestAnimationFrame(loop);
    };
    const nextFrames = (count = 2) =>
      new Promise(resolve => {
        let left = count;
        const step = () => {
          left -= 1;
          if (left <= 0) resolve(true);
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });
    const trimValue = v => {
      const s = String(v ?? "");
      return s.length > 140 ? s.slice(0, 137) + "..." : s;
    };
    const serializeKeyframes = effect => {
      try {
        return effect.getKeyframes().slice(0, 12).map(frame => {
          const out = {};
          for (const [key, value] of Object.entries(frame)) {
            if (key === "computedOffset" || key === "composite") continue;
            if (key === "offset") {
              out.offset = value == null ? null : Number(Number(value).toFixed(4));
              continue;
            }
            if (key === "easing" && value === "linear") continue;
            out[key] = trimValue(value);
          }
          return out;
        });
      } catch {
        return [];
      }
    };
    const meta = (anim, index) => {
      const effect = anim.effect;
      const timing = effect?.getTiming ? effect.getTiming() : {};
      const computed = effect?.getComputedTiming ? effect.getComputedTiming() : {};
      const el = targetOf(anim);
      const kind = anim instanceof CSSTransition ? "transition" : anim instanceof CSSAnimation ? "animation" : "waapi";
      const name = kind === "transition" ? anim.transitionProperty : kind === "animation" ? anim.animationName : anim.id || "";
      const duration = typeof timing.duration === "number" ? timing.duration : Number(computed.duration) || 0;
      return {
        index,
        kind,
        name,
        target: describe(el),
        pseudoElement: effect?.pseudoElement || "",
        inScope: inScope(el),
        connected: Boolean(el && el.isConnected),
        duration,
        delay: Number(timing.delay) || 0,
        endDelay: Number(timing.endDelay) || 0,
        easing: String(timing.easing || "linear"),
        iterations: timing.iterations === Infinity ? "infinite" : Number(timing.iterations ?? 1),
        direction: String(timing.direction || "normal"),
        fill: String(timing.fill || "auto"),
        endTime: Number.isFinite(computed.endTime) ? computed.endTime : null,
        keyframes: serializeKeyframes(effect),
      };
    };
    const unionRect = (rects, pad) => {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const r of rects) {
        if (!r || r.width <= 0 || r.height <= 0) continue;
        minX = Math.min(minX, r.left);
        minY = Math.min(minY, r.top);
        maxX = Math.max(maxX, r.right);
        maxY = Math.max(maxY, r.bottom);
      }
      if (!Number.isFinite(minX)) return null;
      const x = Math.max(0, Math.floor(minX - pad));
      const y = Math.max(0, Math.floor(minY - pad));
      const right = Math.min(innerWidth, Math.ceil(maxX + pad));
      const bottom = Math.min(innerHeight, Math.ceil(maxY + pad));
      if (right <= x || bottom <= y) return null;
      return { x, y, width: right - x, height: bottom - y };
    };
    const visibleRect = el => {
      if (!el || !el.isConnected) return null;
      const st = getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden") return null;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return r;
    };
    globalThis.__MOTION__ = {
      async settle() {
        try {
          if (document.fonts && document.fonts.ready) await document.fonts.ready;
        } catch {}
        await nextFrames(2);
        const list = document.getAnimations ? document.getAnimations() : [];
        for (const anim of list) {
          try {
            const timing = anim.effect?.getComputedTiming?.();
            if (timing && timing.iterations !== Infinity && anim.playState === "running") anim.finish();
          } catch {}
        }
        await nextFrames(2);
        return true;
      },
      arm({ scope = [], holdTimers = true, minDelay = 40, includeExisting = false, triggerPoint = null } = {}) {
        state.scope = Array.isArray(scope) ? scope : [];
        state.tracked = [];
        state.ignored = new WeakSet();
        state.firstSeenAt = 0;
        state.trigger = triggerPoint ? document.elementFromPoint(triggerPoint.x, triggerPoint.y) : null;
        const existing = document.getAnimations ? document.getAnimations() : [];
        for (const anim of existing) {
          const timing = anim.effect?.getComputedTiming?.();
          const keep = includeExisting && inScope(targetOf(anim)) && (timing?.iterations === Infinity || anim.playState === "running");
          if (!keep) state.ignored.add(anim);
        }
        state.minDelay = Number(minDelay) || 40;
        state.hold = Boolean(holdTimers);
        state.armed = true;
        if (includeExisting) scan();
        cancelAnimationFrame(state.rafId);
        state.rafId = requestAnimationFrame(loop);
        return { existing: existing.length };
      },
      scan() {
        scan();
        return {
          tracked: state.tracked.length,
          inScope: state.tracked.filter(a => inScope(targetOf(a))).length,
          sinceFirstMs: state.firstSeenAt ? performance.now() - state.firstSeenAt : -1,
        };
      },
      collect() {
        scan();
        return state.tracked.map((anim, index) => meta(anim, index));
      },
      async seek(ms) {
        scan();
        for (const anim of state.tracked) {
          try {
            if (anim.playState !== "paused") anim.pause();
            anim.currentTime = ms;
          } catch {}
        }
        await nextFrames(2);
        return true;
      },
      bounds({ selectors = [], pad = 16, onlyInScope = true } = {}) {
        const rects = [];
        for (const anim of state.tracked) {
          const el = targetOf(anim);
          if (onlyInScope && !inScope(el)) continue;
          const r = visibleRect(el);
          if (r) rects.push(r);
        }
        for (const sel of selectors) {
          let nodes = [];
          try {
            nodes = Array.from(document.querySelectorAll(sel));
          } catch {}
          for (const node of nodes) {
            const r = visibleRect(node);
            if (r) rects.push(r);
          }
        }
        return unionRect(rects, pad);
      },
      async release() {
        state.armed = false;
        cancelAnimationFrame(state.rafId);
        for (const anim of state.tracked) {
          try {
            anim.finish();
          } catch {}
        }
        state.hold = false;
        const pending = Array.from(state.held.values());
        state.held.clear();
        for (const item of pending) {
          realSetTimeout(item.fn, item.delay, ...item.args);
        }
        await nextFrames(2);
        return { released: pending.length };
      },
      heldTimers() {
        return state.held.size;
      },
    };
  })();`;
}

/**
 * 打开确定性页面（动效版）：与 openDeterministicPage 相同的时区/语言/存储种子流程，
 * 但 prefers-reduced-motion 为 no-preference 并额外注入动效运行时。
 */
export async function openMotionPage({ browser, baseUrl, viewport = MOTION_VIEWPORTS.pc, theme = "light", injectDesktopClient = true, startUrl = "" }) {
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
        { name: "prefers-reduced-motion", value: "no-preference" },
        { name: "prefers-color-scheme", value: colorScheme },
      ],
    });
    if (viewport.mobile) {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 }).catch(() => {});
    }
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: buildDeterministicInitScript({ theme, injectDesktopClient }),
    });
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: buildMotionRuntimeScript() });
    await cdp.navigateAndWaitLoad(`${baseUrl}/parity-seed.html`);
    await cdp.eval(buildStorageSeedScript({ theme }));
    await cdp.navigateAndWaitLoad(startUrl || `${baseUrl}/`);
    return session;
  } catch (err) {
    await session.close().catch(() => {});
    throw err;
  }
}

export async function waitForMotionExpr(cdp, expr, { timeoutMs = 12000, intervalMs = 30, label = expr } = {}) {
  return waitForPageCondition(cdp, expr, {
    timeoutMs,
    intervalMs,
    onTimeout: async () => {
      const diag = await cdp.eval(`({ url: location.href, text: (document.body?.innerText || "").slice(0, 240) })`).catch(() => ({}));
      return `等待页面条件超时（${timeoutMs}ms）：${label}；diag=${JSON.stringify(diag)}；exceptions=${JSON.stringify(cdp.exceptions.slice(-3))}`;
    },
  });
}

export async function waitMotionWorkspaceReady(cdp) {
  await waitForMotionExpr(
    cdp,
    `Boolean(document.querySelector(".workspace, [data-role='workspace-shell'], #session-sidebar, main.conversation")) &&
     !document.querySelector(".login-card, #login-form") &&
     Boolean(document.querySelector("#sidebar-content .thread-row, [data-thread-id]")) &&
     !(document.querySelector("#connection-state")?.textContent || "").includes("连接中")`,
    { label: "工作区主骨架、侧栏与事件通道就绪" },
  );
}

/**
 * 在一个干净的工作区页面中执行回调（失败时对“骨架未就绪”重试一次，与静态对拍一致）。
 */
export async function runMotionWorkspacePage({ browser, mock, viewport, theme = "light", injectDesktopClient, startHash = "", statePatch = {} }, fn) {
  const desktop = injectDesktopClient ?? !viewport.mobile;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    mock.resetState({ transportMode: desktop ? "desktop" : "remote", ...statePatch });
    const session = await openMotionPage({
      browser,
      baseUrl: mock.baseUrl,
      viewport,
      theme,
      injectDesktopClient: desktop,
      startUrl: startHash ? `${mock.baseUrl}/${startHash}` : `${mock.baseUrl}/`,
    });
    try {
      await waitMotionWorkspaceReady(session.cdp);
      return await fn(session.cdp);
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && String(err?.message || "").includes("工作区主骨架、侧栏与事件通道就绪")) continue;
      throw err;
    } finally {
      mock.releasePendingLoading();
      await session.close().catch(() => {});
    }
  }
  throw lastErr;
}

/** 定位首个可见目标并返回中心点（不点击）。 */
export async function locateTarget(cdp, { selectors = [], text = "", ariaLabel = "", exactText = false } = {}) {
  return cdp.eval(`(() => {
    const isVisible = el => {
      if (!el || !el.isConnected) return false;
      const st = getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden") return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const wantedText = ${JSON.stringify(text)};
    const exact = ${JSON.stringify(exactText)};
    const wantedAria = ${JSON.stringify(ariaLabel)};
    const matches = el => {
      const txt = (el.textContent || "").trim();
      if (wantedText && !(exact ? txt === wantedText : txt.includes(wantedText))) return false;
      const aria = el.getAttribute("aria-label") || "";
      if (wantedAria && !aria.includes(wantedAria)) return false;
      return true;
    };
    let target = null;
    for (const sel of ${JSON.stringify(selectors)}) {
      let nodes = [];
      try {
        nodes = Array.from(document.querySelectorAll(sel)).filter(isVisible);
      } catch {}
      target = nodes.find(matches) || null;
      if (target) break;
    }
    if (!target && (wantedText || wantedAria)) {
      const nodes = Array.from(document.querySelectorAll("button, [role='button'], [role='menuitem'], [role='option'], [role='tab'], a, summary, [aria-label]"));
      target = nodes.find(el => isVisible(el) && matches(el)) || null;
    }
    if (!target) return null;
    target.scrollIntoView({ block: "nearest", inline: "nearest" });
    const r = target.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  })()`);
}

export async function mouseMove(cdp, box) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y, button: "none" });
}

export async function mouseClick(cdp, box, { button = "left" } = {}) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button, clickCount: 1 });
}

export async function pressKey(cdp, key) {
  const codes = { Escape: 27, Enter: 13, Tab: 9 };
  const code = codes[key] || 0;
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code });
}

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function captureViewportPng(cdp) {
  const shot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  return Buffer.from(shot.data, "base64");
}
