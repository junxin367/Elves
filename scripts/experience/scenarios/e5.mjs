// E5：AGY 输出中用户滚轮（电脑）或触摸（手机）上翻退出跟随，1.5 秒内位置不动；翻回底部 1 秒后每帧离底 ≤ 1px。
// 阶段 1 返工 F12：在同一个浏览器里连着补测 user-scroll.mjs 全部 20 种操作（电脑 15 种、手机 5 种），做完一种点“回到底部”再做下一种。

import { makeCheckResult, round1, sleep } from "../probe.mjs";
import { buildHistory, openWorkspaceApp, patchThreadBackend, startRecordedAgyStream, waitStreamAnswerVisible } from "../replay.mjs";

const THREAD_ID = "th-conv-rich";
const JUMP_BTN = 'button[aria-label*="最新消息"]';

/** 验收修复（Neon R1）：判定单次 -320px 上翻手势后是否直接异常跳顶，防止把跳顶后的第 1 行误当成合法阅读锚点并误报“上翻 1.5s 位移 0px”。 */
export function isUnexpectedScrollUpJumpToTop(beforeScrollTop, afterScrollTop) {
  if (!Number.isFinite(beforeScrollTop) || !Number.isFinite(afterScrollTop)) return false;
  return beforeScrollTop > 1200 && (afterScrollTop <= 5 || beforeScrollTop - afterScrollTop > 2500);
}

async function dispatchUserScroll(cdp, box, dy, mobile) {
  if (mobile) {
    const dist = Math.max(-420, Math.min(420, -dy));
    const x = Math.round(box.x);
    const y0 = Math.round(box.y - dist / 2);
    const times = Math.min(14, Math.ceil(Math.abs(dy) / 420));
    for (let t = 0; t < times; t += 1) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: y0 }] });
      for (let k = 1; k <= 8; k += 1) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: Math.round(y0 + (dist * k) / 8) }] });
        await sleep(12);
      }
      await sleep(40);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await sleep(40);
    }
    return;
  }
  for (let k = 0; k < 4; k += 1) {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: box.x, y: box.y, deltaX: 0, deltaY: dy / 4 });
    await sleep(30);
  }
}

const sendKey = async (cdp, k, extra = {}) => {
  const base = { key: k, code: k, windowsVirtualKeyCode: { PageUp: 33, Home: 36, ArrowUp: 38, Tab: 9, " ": 32, End: 35, f: 70 }[k], ...extra };
  await cdp.send("Input.dispatchKeyEvent", { type: base.text ? "keyDown" : "rawKeyDown", ...base });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
};

const sendMouse = (cdp, type, x, y, more = {}) =>
  cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseMoved" ? 1 : 0, clickCount: 1, ...more });

const clickPoint = async (cdp, x, y) => {
  await sendMouse(cdp, "mousePressed", x, y);
  await sendMouse(cdp, "mouseReleased", x, y);
};

const sendSwipe = async (cdp, box, dist, { steps = 8, stepMs = 12, holdMs = 40 } = {}) => {
  const x = Math.round(box.x);
  const y0 = Math.round(box.y - dist / 2);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: y0 }] });
  for (let k = 1; k <= steps; k += 1) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: Math.round(y0 + (dist * k) / steps) }] });
    await sleep(stepMs);
  }
  if (holdMs) await sleep(holdMs);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
};

const tapSelector = async (cdp, selector, mobile) => {
  const p = await cdp.eval(
    `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; const r = e.getBoundingClientRect(); if (r.width <= 0 || r.height <= 0) return null; return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`,
  );
  if (!p) return false;
  if (mobile) {
    // R35-2：保留真实触摸坐标，移除 touchStart/touchEnd 间 sleep(40) 防止高负载下因弹跳或延迟被取消点击。
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [p] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } else {
    await clickPoint(cdp, p.x, p.y);
  }
  return true;
};

const layoutClamp = cdp =>
  cdp.eval(`(() => {
    const s = window.__ux.scroller();
    const list = s.querySelector('[data-role="virtual-transcript-list"]');
    const before = s.scrollTop;
    list.style.display = "none"; void s.scrollHeight; list.style.display = ""; void s.scrollHeight;
    return { before, after: s.scrollTop };
  })()`);

const readScrollState = cdp =>
  cdp.eval(
    `(() => { const s = window.__ux.scroller(); return { off: Math.round(s.scrollHeight - s.clientHeight - s.scrollTop), top: Math.round(s.scrollTop), follow: s.closest('[data-engine="virtual-transcript"]')?.getAttribute('data-auto-follow') ?? null }; })()`,
  );

const readBoxes = async cdp => {
  const box = await cdp.eval(
    `(() => { const r = window.__ux.scroller().getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, right: r.right, top: r.top, bottom: r.bottom }; })()`,
  );
  const textPoint = await cdp.eval(
    `(() => { const s = window.__ux.scroller(); const r = s.getBoundingClientRect(); const ps = [...s.querySelectorAll('.markdown p, .markdown li')].filter(e => { const b = e.getBoundingClientRect(); return b.top > r.top + 120 && b.bottom < r.bottom - 120 && b.height > 10; }); const b = (ps.at(-1) ?? s).getBoundingClientRect(); return { x: b.left + Math.min(60, b.width / 3), y: b.top + 9 }; })()`,
  );
  return { box, textPoint };
};

async function returnToBottomFollow(cdp, box, mobile) {
  await cdp.eval("window.getSelection?.()?.removeAllRanges?.(); 1");
  const cur = await readScrollState(cdp);
  if (cur.follow === "true" && cur.off <= 30) return true;
  const clicked = await tapSelector(cdp, JUMP_BTN, mobile);
  if (!clicked) {
    await dispatchUserScroll(cdp, box, 6000, mobile);
  }
  for (let i = 0; i < 18; i += 1) {
    await sleep(80);
    const st = await readScrollState(cdp);
    if (st.follow === "true" && st.off <= 30) {
      await sleep(160);
      return true;
    }
  }
  await dispatchUserScroll(cdp, box, 6000, mobile);
  for (let i = 0; i < 10; i += 1) {
    await sleep(80);
    const st = await readScrollState(cdp);
    if (st.follow === "true" && st.off <= 30) return true;
  }
  return false;
}

const DESKTOP_GESTURES = [
  { name: "滚轮一格", up: true, run: c => c.cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: c.box.x, y: c.box.y, deltaX: 0, deltaY: -120 }) },
  {
    name: "触控板小步",
    up: true,
    run: async c => {
      for (let i = 0; i < 25; i += 1) {
        await c.cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: c.box.x, y: c.box.y, deltaX: 0, deltaY: -5 });
        await sleep(12);
      }
    },
  },
  {
    name: "拖滚动条",
    up: true,
    run: async c => {
      const x = c.box.right - 5;
      const y = c.box.bottom - 14;
      await sendMouse(c.cdp, "mousePressed", x, y);
      for (let i = 1; i <= 10; i += 1) {
        await sendMouse(c.cdp, "mouseMoved", x, y - i * 8);
        await sleep(25);
      }
      await sendMouse(c.cdp, "mouseReleased", x, y - 80);
    },
  },
  { name: "点滚动条空白处", up: true, run: c => clickPoint(c.cdp, c.box.right - 5, c.box.top + 60) },
  {
    name: "PageUp",
    up: true,
    run: async c => {
      await clickPoint(c.cdp, c.textPoint.x, c.textPoint.y);
      await sleep(80);
      await sendKey(c.cdp, "PageUp");
    },
  },
  {
    name: "Home",
    up: true,
    run: async c => {
      await clickPoint(c.cdp, c.textPoint.x, c.textPoint.y);
      await sleep(80);
      await sendKey(c.cdp, "Home");
    },
  },
  {
    name: "方向键上",
    up: true,
    run: async c => {
      await clickPoint(c.cdp, c.textPoint.x, c.textPoint.y);
      await sleep(80);
      for (let i = 0; i < 6; i += 1) {
        await sendKey(c.cdp, "ArrowUp");
        await sleep(40);
      }
    },
  },
  {
    name: "Shift+空格",
    up: true,
    run: async c => {
      await clickPoint(c.cdp, c.textPoint.x, c.textPoint.y);
      await sleep(80);
      await sendKey(c.cdp, " ", { modifiers: 8, code: "Space", text: " ", unmodifiedText: " " });
    },
  },
  {
    name: "焦点不在正文时按 PageUp",
    up: true,
    run: async c => {
      await clickPoint(c.cdp, c.textPoint.x, c.textPoint.y);
      await c.cdp.eval("document.activeElement?.blur(); 1");
      await sleep(80);
      await sendKey(c.cdp, "PageUp");
    },
  },
  {
    name: "划词拖到上边缘",
    up: true,
    run: async c => {
      await sendMouse(c.cdp, "mousePressed", c.textPoint.x, c.textPoint.y);
      for (let i = 1; i <= 12; i += 1) {
        await sendMouse(c.cdp, "mouseMoved", c.textPoint.x, Math.max(2, c.textPoint.y - i * 60));
        await sleep(30);
      }
      for (let i = 0; i < 12; i += 1) {
        await sendMouse(c.cdp, "mouseMoved", c.textPoint.x + (i % 2), Math.max(2, c.box.top - 30));
        await sleep(50);
      }
      await sendMouse(c.cdp, "mouseReleased", c.textPoint.x, Math.max(2, c.box.top - 30));
    },
  },
  {
    name: "中键自动滚动",
    up: true,
    run: async c => {
      await sendMouse(c.cdp, "mousePressed", c.textPoint.x, c.textPoint.y, { button: "middle", buttons: 4 });
      await sendMouse(c.cdp, "mouseReleased", c.textPoint.x, c.textPoint.y, { button: "middle", buttons: 0 });
      for (let i = 1; i <= 10; i += 1) {
        await sendMouse(c.cdp, "mouseMoved", c.textPoint.x, c.textPoint.y - i * 12, { button: "none", buttons: 0 });
        await sleep(45);
      }
      await sendMouse(c.cdp, "mousePressed", c.textPoint.x, c.textPoint.y - 120);
      await sendMouse(c.cdp, "mouseReleased", c.textPoint.x, c.textPoint.y - 120);
    },
  },
  {
    name: "页面查找（Ctrl+F）跳到上文",
    up: true,
    run: async c => {
      await clickPoint(c.cdp, c.textPoint.x, c.textPoint.y);
      await sendKey(c.cdp, "f", { code: "KeyF", modifiers: 2 });
      await sleep(120);
      return c.cdp.eval(
        `(() => { const s = window.__ux.scroller(); const top = s.getBoundingClientRect().top; const rows = [...s.querySelectorAll('[data-index]')].filter(e => e.getBoundingClientRect().bottom < top - 60); if (!rows.length) return 'no-row'; rows.at(-1).scrollIntoView({ block: 'center' }); return rows.length; })()`,
      );
    },
  },
  {
    name: "Shift+Tab 切到上文的链接",
    up: true,
    run: async c => {
      await c.cdp.eval(
        `(() => { const s = window.__ux.scroller(); const r = s.getBoundingClientRect(); const inScroller = [...s.querySelectorAll('a[href],button:not([disabled]),[tabindex="0"]')].filter(e => e.getBoundingClientRect().height > 0); const inView = inScroller.filter(e => { const b = e.getBoundingClientRect(); return b.top > r.top && b.bottom < r.bottom; }); (inView[0] ?? inScroller.at(-1))?.focus({ preventScroll: true }); return inView.length || inScroller.length; })()`,
      );
      for (let i = 0; i < 4; i += 1) {
        await sendKey(c.cdp, "Tab", { modifiers: 8 });
        await sleep(80);
      }
    },
  },
  {
    name: "点消息导航",
    up: true,
    run: c =>
      c.cdp.eval(
        `(() => { const rail = document.querySelector('[data-role="user-message-nav-rail"]'); const items = [...(rail?.querySelectorAll('button,[role="button"],[data-nav-index]') ?? [])]; const it = items[Math.max(0, items.length - 5)]; it?.click(); return items.length; })()`,
      ),
  },
  { name: "非用户：排版把位置挤小", up: false, run: c => layoutClamp(c.cdp) },
  {
    name: "输出时真人手速划词选中",
    custom: true,
    run: async c => {
      const hits = [];
      for (let i = 0; i < 6; i += 1) {
        const ok = await returnToBottomFollow(c.cdp, c.box, false);
        if (!ok) return { verdict: "没测到", detail: "输出时真人手速划词选中：动作前未能恢复贴底跟随" };
        const pt = await c.cdp.eval(`(() => {
          const s = window.__ux.scroller();
          const b = s.getBoundingClientRect();
          const w = document.createTreeWalker(s, 4);
          const list = [];
          while (w.nextNode()) {
            const t = w.currentNode;
            if (t.data.trim().length < 8 || !t.parentElement.closest(".markdown p, .markdown li") || t.parentElement.closest("a, button, summary, code, pre") || !t.parentElement.checkVisibility({ visibilityProperty: true })) continue;
            const g = document.createRange();
            g.setStart(t, 2);
            g.setEnd(t, 6);
            const r = g.getBoundingClientRect();
            if (r.height > 0 && r.top > b.top + 40 && r.bottom < b.bottom - 40) {
              list.push({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
            }
          }
          return list.length ? list[Math.floor((list.length * ${(i % 4) / 4}))] : null;
        })()`);
        if (!pt) {
          await sleep(160);
          continue;
        }
        await sendMouse(c.cdp, "mouseMoved", pt.x, pt.y, { buttons: 0 });
        await sendMouse(c.cdp, "mousePressed", pt.x, pt.y, { buttons: 1 });
        await sleep(90);
        for (let k = 1; k <= 12; k += 1) {
          await sendMouse(c.cdp, "mouseMoved", pt.x + k * 6, pt.y - k * 5);
          await sleep(16);
        }
        const during = await c.cdp.eval("window.getSelection()?.toString()?.length ?? 0");
        await sendMouse(c.cdp, "mouseReleased", pt.x + 72, pt.y - 60, { buttons: 0 });
        await sleep(600);
        const after = await c.cdp.eval("window.getSelection()?.toString()?.length ?? 0");
        hits.push({ during, after });
        await c.cdp.eval("window.getSelection?.()?.removeAllRanges?.(); 1");
      }
      if (hits.length < 3) return { verdict: "没测到", detail: `输出时真人手速划词选中：仅找到 ${hits.length} 次可拖选文字` };
      const miss = hits.filter(h => h.during < 2).length;
      const lost = hits.filter(h => h.during >= 2 && h.after < 2).length;
      return miss + lost === 0
        ? { verdict: "符合" }
        : { verdict: "不符合", detail: `输出时真人手速划词选中：拖选 ${hits.length} 次，未选中 ${miss} 次，松手后丢失 ${lost} 次` };
    },
  },
  {
    name: "输出时单击松手恢复跟随且不闪按钮",
    custom: true,
    run: async c => {
      let checked = 0;
      let badGap = 0;
      let flashFrames = 0;
      for (let i = 0; i < 4; i += 1) {
        const ok = await returnToBottomFollow(c.cdp, c.box, false);
        if (!ok) return { verdict: "没测到", detail: "输出时单击松手恢复跟随：动作前未能恢复贴底跟随" };
        const { textPoint } = await readBoxes(c.cdp);
        const shortPress = i % 2 === 0;
        await c.cdp.eval(`(() => {
          const w = (window.__e5JumpWatch = { on: true, frames: 0 });
          const tick = () => {
            if (!w.on) return;
            const b = document.querySelector(${JSON.stringify(JUMP_BTN)});
            if (b && b.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && Number(getComputedStyle(b).opacity) > 0.05) w.frames += 1;
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
          return 1;
        })()`);
        await sendMouse(c.cdp, "mousePressed", textPoint.x, textPoint.y, { buttons: 1 });
        await sleep(shortPress ? 80 : 450);
        await sendMouse(c.cdp, "mouseReleased", textPoint.x, textPoint.y, { buttons: 0 });
        await sleep(450);
        const frames = await c.cdp.eval("(window.__e5JumpWatch.on = false, window.__e5JumpWatch.frames)");
        const st = await readScrollState(c.cdp);
        checked += 1;
        if (st.follow !== "true" || st.off > 30) badGap += 1;
        if (shortPress && frames > 0) flashFrames += frames;
      }
      if (checked < 4) return { verdict: "没测到", detail: `输出时单击松手恢复跟随：仅测到 ${checked} 次` };
      return badGap + flashFrames === 0
        ? { verdict: "符合" }
        : { verdict: "不符合", detail: `输出时单击松手恢复跟随：未恢复贴底 ${badGap} 次，短按闪出回到底部按钮 ${flashFrames} 帧` };
    },
  },
];

const MOBILE_GESTURES = [
  { name: "手机慢慢拖", up: true, run: c => sendSwipe(c.cdp, c.box, 220, { steps: 14, stepMs: 25, holdMs: 120 }) },
  { name: "手机快速一甩", up: true, run: c => sendSwipe(c.cdp, c.box, 260, { steps: 5, stepMs: 8, holdMs: 0 }) },
  { name: "非用户：排版把位置挤小（手机）", up: false, run: c => layoutClamp(c.cdp) },
  {
    name: "非用户：手机上翻过、点回到底部之后，排版把位置挤小",
    up: false,
    run: async c => {
      await sendSwipe(c.cdp, c.box, 260, { steps: 5, stepMs: 8, holdMs: 0 });
      // 对齐 user-scroll.mjs：先等待快速一甩的惯性完全滚停（连续两帧采样 top 稳定），避免高并发下首下触摸仅用于刹停惯性而不触发按钮点击。
      await sleep(700);
      let prevTop = (await readScrollState(c.cdp)).top;
      for (let w = 0; w < 8; w += 1) {
        await sleep(120);
        const curTop = (await readScrollState(c.cdp)).top;
        if (Math.abs(curTop - prevTop) <= 1) break;
        prevTop = curTop;
      }
      let settled = await readScrollState(c.cdp);
      for (let i = 0; i < 20; i += 1) {
        settled = await readScrollState(c.cdp);
        if (settled.follow === "true" && settled.off <= 30) break;
        if (settled.follow !== "true" && i % 4 === 0) {
          await tapSelector(c.cdp, JUMP_BTN, true);
        }
        await sleep(120);
      }
      c.beforeClamp = settled;
      if (!(settled.follow === "true" && settled.off <= 30)) {
        c.beforeClampDiag = await c.cdp.eval(`(() => {
          const b = document.querySelector(${JSON.stringify(JUMP_BTN)});
          const r = b ? b.getBoundingClientRect() : null;
          const hit = r && r.width > 0 ? document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)) : null;
          return { hasBtn: Boolean(b), rect: r ? [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] : null, hit: hit ? hit.tagName + "." + String(hit.className).slice(0, 24) : null };
        })()`);
      }
      return layoutClamp(c.cdp);
    },
  },
  {
    name: "非用户：手机上翻过、发一条消息之后，排版把位置挤小",
    up: false,
    stopStreamFirst: true,
    run: async c => {
      await sendSwipe(c.cdp, c.box, 260, { steps: 5, stepMs: 8, holdMs: 0 });
      await sleep(700);
      await c.cdp.eval(`(() => { const e = document.querySelector('.ProseMirror'); e?.focus(); return 1; })()`);
      await sleep(250);
      await c.cdp.send("Input.insertText", { text: "再说一句" });
      await sleep(250);
      await c.cdp.eval(
        `(() => { const b = document.querySelector('[data-role="composer-send-button"]'); if (!b || b.disabled) return false; b.click(); return true; })()`,
      );
      await sleep(900);
      c.beforeClamp = await readScrollState(c.cdp);
      return layoutClamp(c.cdp);
    },
  },
];

async function runGestureSuite({ cdp, mobile, stream }) {
  const gestures = mobile ? MOBILE_GESTURES : DESKTOP_GESTURES;
  const failed = [];
  const unmeasured = [];
  for (const item of gestures) {
    if (item.stopStreamFirst) {
      stream.stop();
      await sleep(300);
    }
    let attemptResult = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const initialBoxes = await readBoxes(cdp);
      const okFollow = await returnToBottomFollow(cdp, initialBoxes.box, mobile);
      if (!okFollow) {
        attemptResult = { verdict: "没测到", detail: `${item.name}：操作前未能恢复贴底跟随` };
        break;
      }
      // 回到贴底跟随后重新采样当前视口内的正文坐标，避免沿用上一项上翻时的旧 textPoint 落在空白区无法起选。
      const { box, textPoint } = await readBoxes(cdp);
      if (item.custom) {
        // 验收修复（Carbon C1）：按检查项.md 第 3 节，仅 E1 与 E3 上色快慢允许首轮失败重跑；自定义手势失败即失败，禁止静默 continue 重试掩盖偶发漏选或按钮闪烁。
        attemptResult = await item.run({ cdp, box, textPoint });
        break;
      }
      const before = await readScrollState(cdp);
      const ctx = { cdp, box, textPoint, beforeClamp: null };
      const info = await item.run(ctx);
      let minTop = Number.POSITIVE_INFINITY;
      let last = before;
      for (let i = 0; i < 9; i += 1) {
        const s = await readScrollState(cdp);
        minTop = Math.min(minTop, s.top);
        last = s;
        await sleep(100);
      }
      if (item.up) {
        const moved = before.top - minTop > 20;
        const stays = last.follow === "false" && last.off > 20;
        if (moved && stays) {
          attemptResult = { verdict: "符合" };
          break;
        }
        attemptResult = {
          verdict: "不符合",
          detail: `${item.name}：${!moved ? "未往上动（当帧被拉回）" : `被拉回底部（离底 ${last.off}px，follow=${last.follow}）`}`,
        };
        if (moved) break;
      } else {
        const ref = item.name.includes("之后") ? ctx.beforeClamp : before;
        const ready = ref && ref.follow === "true" && ref.off <= 30;
        const clamped = info && info.after < info.before - 20;
        const follows = last.follow === "true" && last.off <= 30;
        if (!ready || !clamped) {
          const diag = !ready
            ? `（follow=${ref?.follow ?? "?"}, off=${ref?.off ?? "?"}, top=${ref?.top ?? "?"}${ctx.beforeClampDiag ? `, btn=${JSON.stringify(ctx.beforeClampDiag)}` : ""}）`
            : "";
          attemptResult = { verdict: "没测到", detail: `${item.name}：${!ready ? `动作前未贴底跟随${diag}` : "未能把位置挤小"}` };
        } else if (follows) {
          attemptResult = { verdict: "符合" };
        } else {
          attemptResult = { verdict: "不符合", detail: `${item.name}：排版挤小后不再跟随（离底 ${last.off}px，follow=${last.follow}）` };
        }
        break;
      }
    }
    if (attemptResult?.verdict === "不符合") failed.push(attemptResult.detail);
    else if (attemptResult?.verdict === "没测到") unmeasured.push(attemptResult.detail);
  }
  return { total: gestures.length, failed, unmeasured };
}

export async function runE5({ device, assetRoot, fixturesDir, limits }) {
  const mobile = device === "手机";
  const baseHistory = buildHistory(20);
  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_ID]: baseHistory },
    startThread: THREAD_ID,
    mobile,
    desktop: !mobile,
    width: mobile ? 390 : 1440,
    height: mobile ? 844 : 900,
    cpu: 1,
    patchState: patchThreadBackend(THREAD_ID, "antigravity"),
  });
  const stream = startRecordedAgyStream({ fixturesDir, mock: app.mock, threadId: THREAD_ID, baseHistory, repeats: 12 });
  try {
    const { cdp } = app;
    await stream.textStarted;
    await waitStreamAnswerVisible(cdp, stream.answerIds);
    await sleep(1400);
    const beforeScroll = await cdp.eval(
      `(() => { const s = window.__ux.scroller(); const r = s.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, scrollTop: Math.round(s.scrollTop) }; })()`,
    );
    const box = { x: beforeScroll.x, y: beforeScroll.y };

    await dispatchUserScroll(cdp, box, -320, mobile);
    await sleep(250);

    const anchor = await cdp.eval(`(() => {
      const s = window.__ux.scroller();
      const top = s.getBoundingClientRect().top;
      const r = [...s.querySelectorAll("[data-index]")].find(e => window.__ux.visible(e) && e.getBoundingClientRect().bottom > top + 5);
      return {
        row: r?.getAttribute("data-row-id") ?? null,
        y: r ? +(r.getBoundingClientRect().top - top).toFixed(2) : null,
        scrollTop: Math.round(s.scrollTop),
        dist: Math.round(s.scrollHeight - s.clientHeight - s.scrollTop),
        sh: s.scrollHeight,
      };
    })()`);
    const jumpedToTopOnScrollUp = isUnexpectedScrollUpJumpToTop(beforeScroll.scrollTop, anchor.scrollTop);

    await cdp.eval(`window.__ux.watch = () => {
      const s = window.__ux.scroller();
      if (!s) return { missingPane: true, y: null, dist: null, sh: null, answerChars: 0 };
      const list = s.querySelector('[data-role="virtual-transcript-list"]');
      if (list && !window.__ux.visible(list, s)) return { missingPane: true, y: null, dist: null, sh: null, answerChars: 0 };
      const sRect = s.getBoundingClientRect();
      const top = sRect.top;
      const r = ${JSON.stringify(anchor.row)} ? s.querySelector('[data-row-id="' + ${JSON.stringify(anchor.row)} + '"]') : null;
      let y = null;
      if (r && window.__ux.visible(r)) {
        const rr = r.getBoundingClientRect();
        if (rr.bottom > sRect.top && rr.top < sRect.bottom) {
          y = +(rr.top - top).toFixed(2);
        }
      }
      let answerChars = 0;
      for (const id of ${JSON.stringify(stream.answerIds)}) {
        const a = s.querySelector('[data-row-id="' + id + '"]');
        if (a && window.__ux.visible(a)) answerChars += a.textContent.length;
      }
      return { missingPane: false, y, dist: +(s.scrollHeight - s.clientHeight - s.scrollTop).toFixed(2), sh: s.scrollHeight, answerChars };
    }; window.__ux.start({ light: false }); 1`);
    await sleep(1500);
    const readData = await cdp.eval("window.__ux.stop()");

    // G3/H2 用户要求：采不到正文区或正文虚拟列表不可见的帧不能丢弃，直接算不通过并在汇总写“正文消失 N 帧”。
    const readMissingPaneFrames = readData.frames.filter(
      f => !f.watch || f.watch.missingPane || !f.contentShown || !(typeof f.off === "number" && Number.isFinite(f.off)),
    ).length;
    const watchSamples = readData.frames.map(f => f.watch).filter(w => w && !w.missingPane);
    const firstWatch = watchSamples[0];
    const lastWatch = watchSamples.at(-1);
    const scrollHeightDelta = firstWatch && lastWatch ? lastWatch.sh - firstWatch.sh : 0;
    const answerCharDelta = firstWatch && lastWatch ? lastWatch.answerChars - firstWatch.answerChars : 0;

    const reasons = [];
    if (readData.frames.length === 0) reasons.push("上翻阅读期间未采到任何帧");
    if (!(anchor.dist > 100)) reasons.push(`上翻后离底 ${anchor.dist}px ≤ 100px`);
    if (anchor.row === null || anchor.y === null) reasons.push("上翻后未找到锚定阅读行");
    if (readMissingPaneFrames === 0 && scrollHeightDelta <= 0 && answerCharDelta <= 0) {
      reasons.push(`阅读 1.5 秒内页面未收到新正文推送（scrollHeight 变化 ${scrollHeightDelta}px，正文字数变化 ${answerCharDelta}）`);
    }

    // T10 ① 用户要求：阅读期间找不到原来那一行的帧不能丢弃，直接算不通过并在汇总写“正在读的内容不见了”
    const missingAnchorFrames = watchSamples.filter(w => w.y === null).length;
    const readMoves = watchSamples
      .map(w => w.y)
      .filter(v => typeof v === "number")
      .map(y => Math.abs(y - anchor.y));
    const maxReadMovePx = anchor.y !== null && readMoves.length ? round1(Math.max(...readMoves)) : 999;

    await dispatchUserScroll(cdp, box, 6000, mobile);
    await sleep(1000);
    await cdp.eval("window.__ux.watch = null; window.__ux.start({ light: false }); 1");
    await sleep(1200);
    const backData = await cdp.eval("window.__ux.stop()");
    if (backData.frames.length === 0) reasons.push("回到底部后未采到任何帧");
    const backMissingPaneFrames = backData.frames.filter(f => !f.contentShown || !(typeof f.off === "number" && Number.isFinite(f.off))).length;
    const backOffs = backData.frames.map(f => f.off).filter(v => typeof v === "number" && Number.isFinite(v));
    const maxBackOffPx = backOffs.length ? round1(Math.max(...backOffs)) : 999;
    const missingPaneFrames = readMissingPaneFrames + backMissingPaneFrames;

    // 阶段 1 返工 F12：在同一个浏览器里连续验证本端全部用户上翻与非用户挤压操作（电脑 15 种 / 手机 5 种）
    const gestureSuite = await runGestureSuite({ cdp, mobile, stream });
    const finalErrors = await cdp.eval("window.__ux.errors");
    if (gestureSuite.unmeasured.length > 0) {
      reasons.push(...gestureSuite.unmeasured);
    }

    const limRead = limits["E5.readMovePx"];
    const limBack = limits["E5.backOffPx"];
    const limGesture = limits["E5.gestureFailed"] ?? 0;
    const passed =
      !jumpedToTopOnScrollUp &&
      missingPaneFrames === 0 &&
      missingAnchorFrames === 0 &&
      maxReadMovePx <= limRead &&
      maxBackOffPx <= limBack &&
      gestureSuite.failed.length <= limGesture;
    const panePrefix = missingPaneFrames > 0 ? `正文消失 ${missingPaneFrames} 帧，` : "";
    const readSummary = jumpedToTopOnScrollUp
      ? `上翻后异常跳顶（scrollTop ${beforeScroll.scrollTop}→${anchor.scrollTop}）`
      : missingAnchorFrames > 0
        ? `正在读的内容不见了（${missingAnchorFrames} 帧找不到原阅读行）`
        : `上翻 1.5s 位移 ${maxReadMovePx}px（上限 ${limRead}px）`;
    return [
      makeCheckResult({
        id: "E5",
        target: "antigravity",
        device,
        passed,
        errors: finalErrors.length ? finalErrors : backData.errors,
        unmeasuredReasons: reasons,
        preconditions: {
          distAfterScrollUpPx: anchor.dist,
          scrollHeightDeltaPx: scrollHeightDelta,
          answerCharDelta,
          readFrames: readData.frames.length,
          backFrames: backData.frames.length,
          gestureTotal: gestureSuite.total,
        },
        value: {
          readMovePx: maxReadMovePx,
          missingAnchorFrames,
          missingPaneFrames,
          backOffPx: maxBackOffPx,
          gestureFailed: gestureSuite.failed.length,
          gestureTotal: gestureSuite.total,
        },
        limit: {
          readMovePx: limRead,
          missingAnchorFrames: 0,
          missingPaneFrames: 0,
          backOffPx: limBack,
          gestureFailed: limGesture,
        },
        summary: `${panePrefix}${readSummary}，回底后离底 ${maxBackOffPx}px（上限 ${limBack}px），${gestureSuite.total} 种操作失败 ${gestureSuite.failed.length} 种`,
        details: gestureSuite.failed,
        rerunCmd: "npm run experience:check -- --only E5",
      }),
    ];
  } finally {
    stream.stop();
    await app.close();
  }
}
