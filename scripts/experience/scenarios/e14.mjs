// E14：“上下文已压缩”“模型已更改”“目标已完成”三种横线，与上下相邻内容的可见间距相同，差 ≤ 1px。

import { makeCheckResult, round1, sleep } from "../probe.mjs";
import { openWorkspaceApp } from "../replay.mjs";

const THREAD_ID = "th-conv-rich";

export function buildDividerHistory() {
  const u = (id, text = "帮我检查这一处滚动处理。") => ({ id, type: "userMessage", text });
  const a = (id, text = "已经查完，只有一处需要改。") => ({ id, type: "agentMessage", status: "completed", phase: "final_answer", text });
  const turn = (id, items) => ({ id, status: "completed", items, startedAt: 1797400000, completedAt: 1797400030, durationMs: 30000 });
  return [
    turn("t0", [u("u0"), a("a0")]),
    turn("t1", [u("u1"), a("a1"), { id: "k1", type: "contextCompaction", status: "completed" }]),
    turn("t1b", [u("u1b"), a("a1b")]),
    turn("t2", [
      u("u2"),
      a("a2"),
      { id: "m2", type: "modelChanged", status: "completed", fromModel: "gpt-5", toModel: "gpt-6", model: "gpt-6", previousModel: "gpt-5" },
    ]),
    turn("t2b", [u("u2b"), a("a2b")]),
    turn("t3", [
      u("u3"),
      a("a3"),
      { id: "g3", type: "goalCompleted", status: "completed", outcome: "completed", objective: "验证三种横线间距一致", completedAtMs: 1797400030000 },
    ]),
    turn("t4", [u("u4"), a("a4")]),
  ];
}

export async function measureE14InApp({ cdp, device, limits, expandHeight = false }) {
  const mobile = device === "手机";
  if (expandHeight) {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: mobile ? 390 : 1440,
      height: 4200,
      deviceScaleFactor: 1,
      mobile,
    });
    await sleep(250);
  }
  const rows = await cdp.eval(`(() => {
    const s = window.__ux.scroller();
    const list = s.querySelector('[data-role="virtual-transcript-list"]');
    const shown = el => {
      for (let e = el; e && e !== list; e = e.parentElement) {
        const st = getComputedStyle(e);
        if (st.visibility === "hidden" || st.display === "none" || Number(st.opacity) < 0.05) return false;
      }
      return true;
    };
    const out = [];
    for (const row of list.children) {
      if (!row.hasAttribute("data-index") || !window.__ux.visible(row)) continue;
      let top = 1e9;
      let bottom = -1e9;
      const w = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      while (w.nextNode()) {
        const n = w.currentNode;
        if (!n.data.trim() || !shown(n.parentElement)) continue;
        const rg = document.createRange();
        rg.selectNodeContents(n);
        for (const r of rg.getClientRects()) {
          if (r.width > 0 && r.height > 0) {
            top = Math.min(top, r.top);
            bottom = Math.max(bottom, r.bottom);
          }
        }
      }
      for (const e of row.querySelectorAll(".user-bubble, .edited-files-card, [data-role='edited-files-summary'], svg, img, hr")) {
        if (!shown(e)) continue;
        const r = e.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          top = Math.min(top, r.top);
          bottom = Math.max(bottom, r.bottom);
        }
      }
      if (top < bottom) {
        out.push({
          id: row.getAttribute("data-row-id") || "",
          top: +top.toFixed(1),
          bottom: +bottom.toFixed(1),
          text: (row.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 24),
        });
      }
    }
    return out;
  })()`);
  // 确保页面首开后经历完整延迟稳定窗口再读取未捕获异常，避免极短静态页在延迟报错触发前提前关闭浏览器
  const elapsedMs = await cdp.eval("performance.now()");
  if (elapsedMs < 1700) await sleep(Math.ceil(1700 - elapsedMs));
  const errors = await cdp.eval("window.__ux.errors");

  const targets = [
    { label: "压缩", match: r => r.text.includes("上下文已压缩") },
    { label: "换模型", match: r => r.text.includes("模型已") },
    { label: "目标完成", match: r => r.text.includes("目标已完成") },
  ];
  const samples = [];
  const missing = [];
  for (const t of targets) {
    const idx = rows.findIndex(t.match);
    if (idx > 0 && idx < rows.length - 1) {
      samples.push({
        label: t.label,
        topGap: round1(rows[idx].top - rows[idx - 1].bottom),
        bottomGap: round1(rows[idx + 1].top - rows[idx].bottom),
      });
    } else {
      missing.push(t.label);
    }
  }

  const reasons = [];
  if (samples.length !== 3) {
    reasons.push(`仅找到 ${samples.length}/3 种横线（缺少：${missing.join("、")}）`);
  }

  const allGaps = samples.flatMap(s => [s.topGap, s.bottomGap]);
  const spreadPx = samples.length === 3 ? round1(Math.max(...allGaps) - Math.min(...allGaps)) : 999;
  const lim = limits["E14.gapDiffPx"];
  const desc = samples.map(s => `${s.label}(上${s.topGap}/下${s.bottomGap})`).join("，");
  return makeCheckResult({
    id: "E14",
    target: "dividers",
    device,
    passed: spreadPx <= lim,
    errors,
    unmeasuredReasons: reasons,
    preconditions: { foundDividers: samples.map(s => s.label), count: samples.length },
    value: { spreadPx, samples },
    limit: lim,
    summary: `三种横线可见间距极差 ${spreadPx}px（${desc || "缺少横线"}），上限 ${lim}px`,
    rerunCmd: "npm run experience:check -- --only E14",
  });
}

export async function runE14({ device, assetRoot, limits }) {
  const mobile = device === "手机";
  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_ID]: buildDividerHistory() },
    startThread: THREAD_ID,
    mobile,
    desktop: !mobile,
    width: mobile ? 390 : 1440,
    height: 4200,
    cpu: 1,
  });

  try {
    return [await measureE14InApp({ cdp: app.cdp, device, limits, expandHeight: false })];
  } finally {
    await app.close();
  }
}
