// E10：点正文里的文件链接打开 2,000 行文件，面板宽度到位之前，标签页正文新增元素 ≤ 60。
// 阶段 1 返工 F12：在同一次回放里补充验证 F9（关闭最后一个标签滑出期间滚动位置不变）与 F10（侧边会话、子智能体会话点击到出现内容 ≤ 500ms）。

import fs from "node:fs";
import path from "node:path";
import { makeCheckResult, round1, sleep } from "../probe.mjs";
import { REPO_ROOT, buildHistory, clickElement, openWorkspaceApp } from "../replay.mjs";
import { startMockHarnessServer } from "../../parity/mock-harness-server.mjs";

const THREAD_IDS = ["th-conv-rich", "th-tools", "th-queued", "th-approvals"];
const SIDE_THREAD_ID = "th-e10-side";
const SUBAGENT_THREAD_ID = "th-e10-sub";
const SIDE_MARKER = "E10侧边会话历史正文已就绪";
const SUBAGENT_MARKER = "E10子智能体会话历史正文已就绪";

export function buildTwoThousandLineFile() {
  const srcPath = path.join(REPO_ROOT, "apps", "elves-workspace", "src", "stores", "receiptStore.ts");
  const lines = fs.readFileSync(srcPath, "utf8").split("\n");
  const out = [];
  while (out.length < 2000) out.push(...lines);
  return out.slice(0, 2000).join("\n");
}

export function buildFileLinkHistoryMap(threadIds) {
  return Object.fromEntries(
    threadIds.map((id, i) => [
      id,
      buildHistory(19, { prefix: `p${i}` }).map((t, k, all) =>
        k === all.length - 1
          ? {
              ...t,
              items: t.items.map(x =>
                x.type === "agentMessage" ? { ...x, text: `${x.text}\n\n详见 [scrollAnchor.ts](src/app.ts)，入口在 [README.md](README.md)。\n` } : x,
              ),
            }
          : t,
      ),
    ]),
  );
}

export async function clickMessageFileLink(cdp, { requireInViewport = false, beforeClick = null } = {}) {
  const link = await cdp.eval(`(() => {
    const s = window.__ux.scroller();
    const box = s.getBoundingClientRect();
    const composerArea = s.closest('.conversation-pane')?.querySelector('[data-role="composer-area"]');
    const visibleBottom = composerArea && window.__ux.visible(composerArea) ? Math.min(box.bottom, composerArea.getBoundingClientRect().top) : box.bottom;
    const nodes = [...s.querySelectorAll(".message-file-reference, a.local-file-reference")];
    const isHitClickable = e => {
      if (!window.__ux.visible(e)) return false;
      const r = e.getBoundingClientRect();
      if (!(r.top >= box.top && r.bottom <= visibleBottom - 2)) return false;
      const cx = r.left + Math.min(12, Math.max(2, r.width / 2));
      const cy = r.top + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      return Boolean(hit && (hit === e || e.contains(hit)));
    };
    const a = ${requireInViewport}
      ? nodes.find(e => {
          const r = e.getBoundingClientRect();
          return r.top > box.top + 40 && r.bottom < visibleBottom - 40 && isHitClickable(e);
        }) ?? nodes.find(isHitClickable)
      : nodes.find(isHitClickable);
    if (!a) return null;
    const r = a.getBoundingClientRect();
    return { x: r.left + Math.min(12, Math.max(2, r.width / 2)), y: r.top + r.height / 2 };
  })()`);
  if (!link) throw new Error("未找到输入区顶边以上可点击的正文文件链接");
  if (beforeClick) await beforeClick();
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await cdp.send("Input.dispatchMouseEvent", {
      type,
      x: link.x,
      y: link.y,
      button: type === "mouseMoved" ? "none" : "left",
      clickCount: type === "mouseMoved" ? 0 : 1,
    });
  }
}

async function measureRelatedTabOpenMs(cdp, menuKey, markerText) {
  const isExpanded = await cdp.eval(`document.querySelector("#open-session-tools")?.getAttribute("aria-expanded") === "true"`);
  if (!isExpanded) {
    await clickElement(cdp, ["#open-session-tools", "[data-action='open-session-tools']", "button[aria-label='会话菜单']"]);
  }
  const selector = `[role="menuitem"][data-menu-key="${menuKey}"]`;
  const waitUntil = Date.now() + 2500;
  let ready = false;
  while (Date.now() < waitUntil) {
    ready = await cdp.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el || el.disabled) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth + 1 && getComputedStyle(el).visibility !== "hidden" && getComputedStyle(el).display !== "none";
    })()`);
    if (ready) break;
    await sleep(40);
  }
  if (!ready) {
    const seen = await cdp.eval(`[...document.querySelectorAll("[data-menu-key]")].map(e => e.getAttribute("data-menu-key")).join(",") || "(empty)"`);
    throw new Error(`找不到可点击元素 ${selector}（菜单项=${seen}）`);
  }
  const { clickedAt } = await clickElement(cdp, [selector]);
  const deadline = Date.now() + 4000;
  let visibleAt = null;
  while (Date.now() < deadline) {
    const hit = await cdp.eval(`(() => {
      const reader = document.querySelector(".workspace-reader");
      if (!reader || !window.__ux.visible(reader)) return null;
      const text = reader.innerText || "";
      return text.includes(${JSON.stringify(markerText)}) ? performance.now() : null;
    })()`);
    if (typeof hit === "number") {
      visibleAt = hit;
      break;
    }
    await sleep(16);
  }
  if (visibleAt === null) {
    const diag = await cdp.eval(`(() => {
      const r = document.querySelector(".workspace-reader");
      const tabs = [...document.querySelectorAll('.workspace-reader [role="tab"]')].map(e => e.textContent?.trim());
      return { width: window.__ux.readerWidth(), tabs, text: (r?.innerText || "").slice(0, 180) };
    })()`);
    return { ms: null, diag };
  }
  await sleep(200);
  return { ms: Math.max(0, Math.round(visibleAt - clickedAt)), diag: null };
}

export async function runE10({ assetRoot, limits }) {
  const bigFile = buildTwoThousandLineFile();
  const sampleLine =
    bigFile
      .split("\n")
      .map(l => l.trim())
      .find(l => l.length >= 16 && !l.startsWith("//") && !l.startsWith("/*") && !l.startsWith("*"))
      ?.slice(0, 18) ?? "";
  const historyMap = {
    ...buildFileLinkHistoryMap(THREAD_IDS),
    [SIDE_THREAD_ID]: [
      {
        id: "side-turn-1",
        status: "completed",
        items: [
          { id: "side-u-1", type: "userMessage", text: "查看侧边会话上下文" },
          {
            id: "side-a-1",
            type: "agentMessage",
            status: "completed",
            phase: "final_answer",
            text: `${SIDE_MARKER}：用于校验点击即发历史请求且滑到位后及时显示。`,
          },
        ],
      },
    ],
    [SUBAGENT_THREAD_ID]: [
      {
        id: "sub-turn-1",
        status: "completed",
        items: [
          { id: "sub-u-1", type: "userMessage", text: "子智能体检查任务" },
          {
            id: "sub-a-1",
            type: "agentMessage",
            status: "completed",
            phase: "final_answer",
            text: `${SUBAGENT_MARKER}：用于校验子智能体点击到内容出现耗时不超过 500 毫秒。`,
          },
        ],
      },
    ],
  };

  const sharedMock = await startMockHarnessServer({ assetRoot });
  // 阶段 1 返工 F10：给目标侧边/子智能体会话历史响应施加 220ms 真实往返延迟（同时覆盖 HTTP 与 WebSocket RPC），
  // 返工前滑到位后再发请求会串行超过 500ms 报错；返工后点击即发与 220ms 滑入并行可在 500ms 内显示内容。
  let delayRelatedHistory = false;
  let sideDelayHits = 0;
  let subagentDelayHits = 0;
  const sideMarkerBuf = Buffer.from(SIDE_MARKER, "utf8");
  const subagentMarkerBuf = Buffer.from(SUBAGENT_MARKER, "utf8");
  const matchTargetHistoryBuf = chunk => {
    if (!delayRelatedHistory || !chunk) return null;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    if (buf.includes(sideMarkerBuf)) return "side";
    if (buf.includes(subagentMarkerBuf)) return "subagent";
    return null;
  };
  const recordDelayHit = kind => {
    if (kind === "side") sideDelayHits += 1;
    else if (kind === "subagent") subagentDelayHits += 1;
  };
  sharedMock.server.prependListener("request", (_req, res) => {
    const origEnd = res.end.bind(res);
    res.end = (chunk, ...rest) => {
      const kind = matchTargetHistoryBuf(chunk);
      if (kind) {
        recordDelayHit(kind);
        setTimeout(() => {
          if (!res.writableEnded) origEnd(chunk, ...rest);
        }, 220);
        return res;
      }
      return origEnd(chunk, ...rest);
    };
  });
  sharedMock.server.prependListener("upgrade", (_req, socket) => {
    const origWrite = socket.write.bind(socket);
    socket.write = (buf, ...rest) => {
      const kind = matchTargetHistoryBuf(buf);
      if (kind) {
        recordDelayHit(kind);
        setTimeout(() => {
          if (!socket.destroyed) origWrite(buf, ...rest);
        }, 220);
        return true;
      }
      return origWrite(buf, ...rest);
    };
  });

  const app = await openWorkspaceApp({
    assetRoot,
    sharedMock,
    history: historyMap,
    startThread: THREAD_IDS[0],
    width: 1920,
    height: 1000,
    patchState: base => ({
      approvalMode: "none",
      workspaceFiles: { ...base.workspaceFiles, "src/app.ts": bigFile, "README.md": bigFile },
      threads: {
        ...base.threads,
        [SIDE_THREAD_ID]: {
          id: SIDE_THREAD_ID,
          title: "E10 侧边会话",
          preview: "E10 侧边会话列表预览",
          backend: "antigravity",
          instanceId: "antigravity:local",
          viewKind: "side",
          ephemeral: false,
          parentThreadId: THREAD_IDS[0],
          cwd: base.threads[THREAD_IDS[0]]?.cwd || "E:/code/demo",
          status: { type: "idle" },
          updatedAt: Math.floor(Date.now() / 1000),
        },
        [SUBAGENT_THREAD_ID]: {
          id: SUBAGENT_THREAD_ID,
          title: "E10 子智能体",
          preview: "E10 子智能体列表预览",
          backend: "antigravity",
          instanceId: "antigravity:local",
          viewKind: "subagent",
          parentThreadId: THREAD_IDS[0],
          cwd: base.threads[THREAD_IDS[0]]?.cwd || "E:/code/demo",
          status: { type: "active", activeFlags: [] },
          updatedAt: Math.floor(Date.now() / 1000),
        },
      },
      relatedThreadsByThread: {
        [THREAD_IDS[0]]: {
          sideThreads: [{ id: SIDE_THREAD_ID, threadId: SIDE_THREAD_ID, title: "E10 侧边会话", ephemeral: false, status: { type: "idle" }, unread: false }],
          subagents: [
            {
              id: SUBAGENT_THREAD_ID,
              threadId: SUBAGENT_THREAD_ID,
              name: "探针助手",
              title: "E10 子智能体",
              status: "active",
              elapsedMs: 5000,
              startedAtMs: Date.now() - 5000,
            },
          ],
          completedSubagents: [],
          completedSubagentCount: 0,
        },
      },
    }),
  });

  try {
    const { cdp } = app;
    for (const id of [...THREAD_IDS.slice(1), THREAD_IDS[0]]) {
      await cdp.eval(`location.hash = "#thread=${id}"; 1`);
      await sleep(700);
    }

    await cdp.eval(`(() => {
      window.__e10Tl = [];
      const tick = () => {
        window.__e10Tl.push([performance.now(), "w", window.__ux.readerWidth()]);
        requestAnimationFrame(tick);
      };
      tick();
      new MutationObserver(list => {
        for (const m of list) {
          for (const n of m.addedNodes) {
            if (n.nodeType === 1 && n.closest?.(".workspace-reader") && !n.closest?.("[aria-label='工作区标签页']")) {
              window.__e10Tl.push([performance.now(), "m", 1 + n.querySelectorAll("*").length]);
            }
          }
        }
      }).observe(document.body, { childList: true, subtree: true });
      return 1;
    })()`);

    await clickMessageFileLink(cdp, {
      requireInViewport: true,
      beforeClick: async () => {
        await cdp.eval("window.__e10Tl.length = 0; 1");
        await sleep(60);
      },
    });
    await sleep(700);

    const tl = await cdp.eval("window.__e10Tl");
    const contentCheck = await cdp.eval(`(() => {
      const view = document.querySelector(".workspace-reader .workspace-reader-view") || document.querySelector(".workspace-reader");
      if (!view || !window.__ux.visible(view)) return { visibleChars: 0, matchedSnippet: false, readerWidth: window.__ux.readerWidth() };
      const text = (view.innerText || "").trim();
      const visibleChars = window.__ux.visibleTextNoWs(view);
      const snippet = ${JSON.stringify(sampleLine)};
      return {
        visibleChars,
        matchedSnippet: snippet ? text.includes(snippet) : visibleChars >= 100,
        readerWidth: window.__ux.readerWidth(),
      };
    })()`);

    // F9：两个会话都开着文件标签，关掉当前会话的最后一个标签时，滑出期间文件滚动位置不变且节点不提前卸载
    await clickElement(cdp, [`#sidebar-content [data-thread-id="${THREAD_IDS[1]}"]`, `[data-thread-id="${THREAD_IDS[1]}"]`]);
    await sleep(600);
    await clickMessageFileLink(cdp);
    await sleep(900);
    await clickElement(cdp, [`#sidebar-content [data-thread-id="${THREAD_IDS[0]}"]`, `[data-thread-id="${THREAD_IDS[0]}"]`]);
    await sleep(600);
    const closeBeforeTop = await cdp.eval(`(() => {
      const r = document.querySelector('.workspace-reader');
      for (const e of r?.querySelectorAll('*') ?? []) {
        if (!(e.scrollHeight > e.clientHeight + 2000 && e.clientHeight > 100)) continue;
        const b = e.getBoundingClientRect();
        const hit = document.elementFromPoint(b.left + b.width / 2, b.top + 60);
        if (!hit || !e.contains(hit)) continue;
        e.scrollTop = 3600;
        if (e.scrollTop > 1000) {
          window.__e10CloseBox = e;
          return e.scrollTop;
        }
      }
      return 0;
    })()`);
    let closeSlideFrames = 0;
    let closeDetachedFrames = 0;
    let closeScrollDriftPx = 0;
    if (closeBeforeTop > 0) {
      await sleep(250);
      await cdp.eval(`(() => {
        window.__e10Close = [];
        window.__e10CloseOn = true;
        const tick = () => {
          if (!window.__e10CloseOn) return;
          const e = window.__e10CloseBox;
          window.__e10Close.push([Boolean(e?.isConnected), Math.round(e?.scrollTop ?? -1), Math.round(window.__ux.readerWidth())]);
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
        [...document.querySelectorAll('.workspace-reader button')].find(x => /^关闭(?!查找)/.test(x.getAttribute('aria-label') ?? '') && x.checkVisibility())?.click();
        return 1;
      })()`);
      await sleep(700);
      const closeFrames = await cdp.eval("(() => { window.__e10CloseOn = false; return window.__e10Close; })()");
      const startW = closeFrames[0]?.[2] ?? 0;
      const during = closeFrames.filter(x => x[2] > 5 && x[2] < startW - 1);
      closeSlideFrames = during.length;
      for (const [connected, top] of during) {
        if (!connected) closeDetachedFrames += 1;
        else closeScrollDriftPx = Math.max(closeScrollDriftPx, Math.abs(top - Math.round(closeBeforeTop)));
      }
    }

    // F10：点击侧边会话与子智能体会话，从点击到出现内容 ≤ 500ms（先等前一次标签页完全滑出并卸载后再打开菜单，避免关闭收尾冲掉刚展开的菜单）
    delayRelatedHistory = true;
    const sideOpen = await measureRelatedTabOpenMs(cdp, `side:${SIDE_THREAD_ID}`, SIDE_MARKER);
    const sideOpenMs = sideOpen.ms;
    await cdp.eval(
      `(() => { [...document.querySelectorAll('.workspace-reader button')].find(x => /^关闭(?!查找)/.test(x.getAttribute('aria-label') ?? '') && x.checkVisibility())?.click(); return 1; })()`,
    );
    for (let i = 0; i < 30; i += 1) {
      await sleep(50);
      const closed = await cdp.eval(`window.__ux.readerWidth() <= 5 && document.querySelectorAll('.workspace-reader [role="tab"]').length === 0`);
      if (closed) break;
    }
    await sleep(300);
    const subagentOpen = await measureRelatedTabOpenMs(cdp, `subagent:${SUBAGENT_THREAD_ID}`, SUBAGENT_MARKER);
    const subagentOpenMs = subagentOpen.ms;
    delayRelatedHistory = false;

    const errors = await cdp.eval("window.__ux.errors");
    const ws = tl.filter(x => x[1] === "w");
    const fromW = ws[0]?.[2] ?? 0;
    const toW = ws.at(-1)?.[2] ?? 0;
    const ms = tl.filter(x => x[1] === "m");
    const totalAddedNodes = ms.reduce((sum, x) => sum + x[2], 0);
    let preSlideNodes = 9999;
    let midFrames = 0;
    if (toW > fromW) {
      const firstMoveT = ws.find(x => x[2] !== fromW)?.[0] ?? Infinity;
      const begin = Math.min(ms[0]?.[0] ?? Infinity, firstMoveT);
      const end = ws.find((x, i) => x[2] === toW && ws.slice(i).every(y => y[2] === toW))?.[0] ?? Infinity;
      midFrames = new Set(ws.filter(x => x[2] !== fromW && x[2] !== toW).map(x => x[2])).size;
      preSlideNodes = ms.filter(x => x[0] >= begin && x[0] < end).reduce((sum, x) => sum + x[2], 0);
    }

    const reasons = [];
    if (!(toW > fromW && contentCheck.readerWidth > 50)) {
      reasons.push(`右侧文件面板未打开（宽 ${fromW}→${toW}，最终宽 ${contentCheck.readerWidth}px）`);
    }
    if (!(contentCheck.visibleChars >= 100 && contentCheck.matchedSnippet)) {
      reasons.push(`文件内容最后未显示出来（可见字符 ${contentCheck.visibleChars}，匹配文件内容=${contentCheck.matchedSnippet}）`);
    }
    if (totalAddedNodes < 50) {
      reasons.push(`打开 2,000 行文件全程仅捕获到 ${totalAddedNodes} 个新增节点（MutationObserver 选择器可能已失效）`);
    }
    if (midFrames === 0) {
      reasons.push(`面板滑开未采到过渡中间帧（midFrames=0，宽 ${fromW}→${toW}）`);
    }
    if (closeBeforeTop <= 0 || closeSlideFrames === 0) {
      reasons.push(`关闭最后标签滑出检查未采到有效帧（关前滚动 ${closeBeforeTop}，滑出帧 ${closeSlideFrames}）`);
    }
    if (sideOpenMs === null) {
      reasons.push(`点击侧边会话后未在右侧面板看到历史内容（${JSON.stringify(sideOpen.diag)}）`);
    } else if (sideDelayHits < 1) {
      reasons.push(`侧边会话历史响应未命中 220ms 延迟拦截（sideDelayHits=${sideDelayHits}）`);
    }
    if (subagentOpenMs === null) {
      reasons.push(`点击子智能体会话后未在右侧面板看到历史内容（${JSON.stringify(subagentOpen.diag)}）`);
    } else if (subagentDelayHits < 1) {
      reasons.push(`子智能体会话历史响应未命中 220ms 延迟拦截（subagentDelayHits=${subagentDelayHits}）`);
    }

    const lim = limits["E10.preSlideNodes"];
    const limCloseDrift = limits["E10.closeScrollDriftPx"] ?? 1;
    const limRelatedMs = limits["E10.relatedOpenMs"] ?? 500;
    const maxRelatedOpenMs = Math.max(sideOpenMs ?? 9999, subagentOpenMs ?? 9999);
    const passed =
      reasons.length === 0 &&
      toW > fromW &&
      preSlideNodes <= lim &&
      closeDetachedFrames === 0 &&
      closeScrollDriftPx <= limCloseDrift &&
      maxRelatedOpenMs <= limRelatedMs;
    return [
      makeCheckResult({
        id: "E10",
        target: "open-file-2000",
        device: "电脑",
        passed,
        errors,
        unmeasuredReasons: reasons,
        preconditions: {
          fromW,
          toW,
          visibleChars: contentCheck.visibleChars,
          matchedSnippet: contentCheck.matchedSnippet,
          closeBeforeTop,
          closeSlideFrames,
          sideDelayHits,
          subagentDelayHits,
        },
        value: {
          preSlideNodes,
          midFrames,
          width: `${fromW}→${toW}`,
          closeScrollDriftPx: round1(closeScrollDriftPx),
          closeDetachedFrames,
          sideOpenMs,
          subagentOpenMs,
        },
        limit: {
          preSlideNodes: lim,
          closeScrollDriftPx: limCloseDrift,
          closeDetachedFrames: 0,
          relatedOpenMs: limRelatedMs,
        },
        summary: `滑到位前新增 ${preSlideNodes} 元素（上限 ${lim}），关标签滑出偏移 ${round1(closeScrollDriftPx)}px/卸载 ${closeDetachedFrames} 帧（上限 ${limCloseDrift}px/0），侧边 ${sideOpenMs ?? "超时"}ms、子智能体 ${subagentOpenMs ?? "超时"}ms（上限 ${limRelatedMs}ms）`,
        rerunCmd: "npm run experience:check -- --only E10",
      }),
    ];
  } finally {
    await app.close();
    await sharedMock.close();
  }
}
