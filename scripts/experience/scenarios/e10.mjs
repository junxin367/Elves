// E10：点正文里的文件链接打开 2,000 行文件，面板宽度到位之前，标签页正文新增元素 ≤ 60。

import fs from "node:fs";
import path from "node:path";
import { makeCheckResult, sleep } from "../probe.mjs";
import { REPO_ROOT, buildHistory, openWorkspaceApp } from "../replay.mjs";

const THREAD_IDS = ["th-conv-rich", "th-tools", "th-queued", "th-approvals"];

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
    const nodes = [...s.querySelectorAll(".message-file-reference, a.local-file-reference")];
    const a = ${requireInViewport}
      ? nodes.find(e => {
          const r = e.getBoundingClientRect();
          return window.__ux.visible(e) && r.top > box.top + 40 && r.bottom < box.bottom - 40;
        })
      : nodes[0];
    if (!a) return null;
    const r = a.getBoundingClientRect();
    return { x: r.left + 12, y: r.top + r.height / 2 };
  })()`);
  if (!link) throw new Error("未找到正文文件链接");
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

export async function runE10({ assetRoot, limits }) {
  const bigFile = buildTwoThousandLineFile();
  const sampleLine =
    bigFile
      .split("\n")
      .map(l => l.trim())
      .find(l => l.length >= 16 && !l.startsWith("//") && !l.startsWith("/*") && !l.startsWith("*"))
      ?.slice(0, 18) ?? "";
  const historyMap = buildFileLinkHistoryMap(THREAD_IDS);

  const app = await openWorkspaceApp({
    assetRoot,
    history: historyMap,
    startThread: THREAD_IDS[0],
    width: 1920,
    height: 1000,
    patchState: base => ({ workspaceFiles: { ...base.workspaceFiles, "src/app.ts": bigFile, "README.md": bigFile } }),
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
    const errors = await cdp.eval("window.__ux.errors");
    const ws = tl.filter(x => x[1] === "w");
    const fromW = ws[0]?.[2] ?? 0;
    const toW = ws.at(-1)?.[2] ?? 0;
    const ms = tl.filter(x => x[1] === "m");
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

    const lim = limits["E10.preSlideNodes"];
    return [
      makeCheckResult({
        id: "E10",
        target: "open-file-2000",
        device: "电脑",
        passed: toW > fromW && preSlideNodes <= lim && errors.length === 0,
        unmeasuredReasons: reasons,
        preconditions: {
          fromW,
          toW,
          visibleChars: contentCheck.visibleChars,
          matchedSnippet: contentCheck.matchedSnippet,
        },
        value: { preSlideNodes, midFrames, width: `${fromW}→${toW}` },
        limit: lim,
        summary: `滑动到位前新增元素 ${preSlideNodes} 个（中间帧 ${midFrames}，宽 ${fromW}→${toW}），上限 ${lim}`,
        rerunCmd: "npm run experience:check -- --only E10",
      }),
    ];
  } finally {
    await app.close();
  }
}
