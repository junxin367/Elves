/**
 * 生成/更新 `temp/parity-compare-preview.html`（零外部依赖，浏览器离线直开）。
 *
 * 读取 `temp/parity/<域>/report.json`，将全部对拍场景的旧版基准图（6072e9be6）、
 * 新版截图、红色差异图、差异像素数、占比与判读状态汇总到单一可交互 HTML 预览页，
 * 供用户在收尾时一次性快速核验所有「轻微差异待用户确认」及高亮/Diff 布局项。
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const PARITY_ROOT = path.join(REPO_ROOT, "temp", "parity");
const OUTPUT_HTML = path.join(REPO_ROOT, "temp", "parity-compare-preview.html");

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function toRelativeFromTemp(repoRelPath) {
  if (!repoRelPath) return "";
  const normalized = String(repoRelPath).replaceAll("\\", "/");
  return normalized.startsWith("temp/") ? normalized.slice("temp/".length) : normalized;
}

export function buildParityPreviewHtml({ parityRoot = PARITY_ROOT, outputPath = OUTPUT_HTML } = {}) {
  const reports = [];
  if (existsSync(parityRoot)) {
    for (const entry of readdirSync(parityRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const reportPath = path.join(parityRoot, entry.name, "report.json");
      if (!existsSync(reportPath)) continue;
      try {
        const parsed = JSON.parse(readFileSync(reportPath, "utf8"));
        reports.push(parsed);
      } catch {
        /* 跳过未完成的报告 */
      }
    }
  }

  let totalCases = 0;
  let identicalCount = 0;
  let highlightCount = 0;
  let minorPendingCount = 0;
  let defectCount = 0;

  const domainSummaries = reports.map(rep => {
    const cases = Array.isArray(rep.cases) ? rep.cases : [];
    totalCases += cases.length;
    let identical = 0;
    let highlight = 0;
    let minor = 0;
    let defect = 0;
    for (const item of cases) {
      const v = item.verdict;
      if (v === "identical") identical++;
      else if (v === "highlight-consistent" || v === "equivalent") highlight++;
      else if (v === "minor-pending-user-confirm") minor++;
      else defect++;
    }
    identicalCount += identical;
    highlightCount += highlight;
    minorPendingCount += minor;
    defectCount += defect;
    return { domain: rep.domain, total: cases.length, identical, highlight, minor, defect, cases };
  });

  const payloadJson = JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      totals: {
        domains: domainSummaries.length,
        totalCases,
        identicalCount,
        highlightCount,
        minorPendingCount,
        defectCount,
      },
      domains: domainSummaries.map(d => ({
        domain: d.domain,
        total: d.total,
        identical: d.identical,
        highlight: d.highlight,
        minor: d.minor,
        defect: d.defect,
        cases: d.cases.map(c => ({
          id: c.id,
          scenario: c.scenario,
          viewport: c.viewport,
          theme: c.theme,
          width: c.width,
          height: c.height,
          totalPixels: c.totalPixels,
          outsideDiffPixels: c.outsideDiffPixels,
          insideMaskDiffPixels: c.insideMaskDiffPixels,
          totalDiffPixels: c.totalDiffPixels,
          diffRatio: c.diffRatio,
          verdict: c.verdict,
          reason: c.reason,
          baselineSrc: toRelativeFromTemp(c.baselinePath),
          candidateSrc: toRelativeFromTemp(c.candidatePath),
          diffSrc: toRelativeFromTemp(c.diffPath),
        })),
      })),
    },
    null,
    2,
  ).replaceAll("</script>", "<\\/script>");

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Elves 架构重构视觉对拍汇总预览（基线 6072e9be6 vs 新版）</title>
  <style>
    :root { --bg: #0f1115; --card: #171a21; --border: #2a2f3a; --text: #e6ebf2; --muted: #9aa4b2; --accent: #4c8dff; --ok: #22c55e; --warn: #f59e0b; --err: #ef4444; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; }
    header { position: sticky; top: 0; z-index: 20; background: rgba(15, 17, 21, 0.94); backdrop-filter: blur(8px); border-bottom: 1px solid var(--border); padding: 14px 20px; }
    h1 { margin: 0 0 8px; font-size: 18px; }
    .stats { display: flex; flex-wrap: wrap; gap: 10px; font-size: 13px; color: var(--muted); }
    .pill { padding: 3px 10px; border-radius: 999px; border: 1px solid var(--border); background: var(--card); color: var(--text); }
    .pill.ok { border-color: rgba(34,197,94,.45); color: #86efac; }
    .pill.warn { border-color: rgba(245,158,11,.45); color: #fcd34d; }
    .pill.err { border-color: rgba(239,68,68,.45); color: #fca5a5; }
    .controls { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 10px; align-items: center; }
    select, input[type="search"], button { background: var(--card); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; font-size: 13px; }
    button { cursor: pointer; }
    button.active { border-color: var(--accent); background: rgba(76, 141, 255, 0.16); }
    main { padding: 18px 20px 60px; max-width: 1840px; margin: 0 auto; }
    .domain-block { margin-bottom: 28px; }
    .domain-title { font-size: 16px; margin: 0 0 12px; padding-bottom: 6px; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: center; }
    .case-card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 14px; margin-bottom: 14px; }
    .case-head { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; margin-bottom: 10px; font-size: 13px; }
    .case-id { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-weight: 600; font-size: 13px; }
    .case-meta { color: var(--muted); }
    .grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
    figure { margin: 0; background: #0a0c10; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; }
    figcaption { padding: 6px 10px; font-size: 12px; color: var(--muted); border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; }
    img { display: block; width: 100%; height: auto; cursor: zoom-in; background: repeating-conic-gradient(#1f2430 0% 25%, #161922 0% 50%) 50% / 16px 16px; }
    .lightbox { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.88); display: none; align-items: center; justify-content: center; z-index: 99; padding: 24px; }
    .lightbox.open { display: flex; }
    .lightbox img { max-width: 96vw; max-height: 92vh; width: auto; height: auto; cursor: zoom-out; border-radius: 8px; }
    @media (max-width: 980px) { .grid { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  <header>
    <h1>Elves 架构重构视觉对拍汇总预览（基线 6072e9be6 vs 新版）</h1>
    <div class="stats" id="stats"></div>
    <div class="controls">
      <select id="domainFilter"><option value="all">全部域</option></select>
      <select id="verdictFilter">
        <option value="all">全部状态</option>
        <option value="minor-pending-user-confirm">仅看：轻微差异待用户确认</option>
        <option value="diff">仅看：未处置差异</option>
        <option value="highlight-consistent">仅看：高亮/样式一致</option>
        <option value="identical">仅看：0 像素完全一致</option>
      </select>
      <select id="viewportFilter">
        <option value="all">全部视口</option>
        <option value="pc">PC (1366×768)</option>
        <option value="mobile">Mobile (390×844)</option>
      </select>
      <input id="searchInput" type="search" placeholder="筛选场景 ID / 主题 / 理由..." style="min-width: 240px;" />
    </div>
  </header>
  <main id="root"></main>
  <div class="lightbox" id="lightbox"><img id="lightboxImg" alt="preview" /></div>
  <script id="parity-data" type="application/json">${payloadJson}</script>
  <script>
    const data = JSON.parse(document.getElementById("parity-data").textContent);
    const statsEl = document.getElementById("stats");
    const domainFilter = document.getElementById("domainFilter");
    const verdictFilter = document.getElementById("verdictFilter");
    const viewportFilter = document.getElementById("viewportFilter");
    const searchInput = document.getElementById("searchInput");
    const root = document.getElementById("root");
    const lightbox = document.getElementById("lightbox");
    const lightboxImg = document.getElementById("lightboxImg");

    const t = data.totals;
    statsEl.innerHTML = [
      '<span class="pill">域数：' + t.domains + '</span>',
      '<span class="pill">总场景对：' + t.totalCases + '</span>',
      '<span class="pill ok">0 像素一致：' + t.identicalCount + '</span>',
      '<span class="pill ok">高亮/等价一致：' + t.highlightCount + '</span>',
      '<span class="pill warn">轻微差异待确认：' + t.minorPendingCount + '</span>',
      '<span class="pill ' + (t.defectCount > 0 ? 'err' : 'ok') + '">未处置差异：' + t.defectCount + '</span>',
      '<span class="pill">生成时间：' + data.generatedAt + '</span>',
    ].join("");

    for (const d of data.domains) {
      const opt = document.createElement("option");
      opt.value = d.domain;
      opt.textContent = d.domain + " (" + d.total + ")";
      domainFilter.appendChild(opt);
    }

    function verdictBadge(v) {
      if (v === "identical") return '<span class="pill ok">一致 (0px)</span>';
      if (v === "highlight-consistent" || v === "equivalent") return '<span class="pill ok">高亮/等价通过</span>';
      if (v === "minor-pending-user-confirm") return '<span class="pill warn">轻微差异待用户确认</span>';
      return '<span class="pill err">未处置差异</span>';
    }

    function render() {
      const df = domainFilter.value;
      const vf = verdictFilter.value;
      const vp = viewportFilter.value;
      const q = (searchInput.value || "").trim().toLowerCase();
      root.innerHTML = "";
      for (const d of data.domains) {
        if (df !== "all" && d.domain !== df) continue;
        const filtered = d.cases.filter(c => {
          if (vf !== "all" && c.verdict !== vf) return false;
          if (vp !== "all" && c.viewport !== vp) return false;
          if (q && !(c.id + " " + c.theme + " " + (c.reason || "")).toLowerCase().includes(q)) return false;
          return true;
        });
        if (filtered.length === 0) continue;
        const sec = document.createElement("section");
        sec.className = "domain-block";
        sec.innerHTML = '<h2 class="domain-title"><span>' + d.domain + '（显示 ' + filtered.length + ' / ' + d.total + '）</span></h2>';
        for (const c of filtered) {
          const pct = ((c.diffRatio || 0) * 100).toFixed(3) + "%";
          const card = document.createElement("article");
          card.className = "case-card";
          card.innerHTML =
            '<div class="case-head">' +
              '<div><span class="case-id">' + c.id + '</span> <span class="case-meta">(' + c.width + '×' + c.height + ' · ' + c.theme + ')</span></div>' +
              '<div>' + verdictBadge(c.verdict) + ' <span class="case-meta">差异像素: ' + c.outsideDiffPixels + ' (' + pct + ') · ' + (c.reason || '') + '</span></div>' +
            '</div>' +
            '<div class="grid">' +
              '<figure><figcaption><span>基线 6072e9be6</span></figcaption><img loading="lazy" src="' + c.baselineSrc + '" alt="baseline" /></figure>' +
              '<figure><figcaption><span>新版实现</span></figcaption><img loading="lazy" src="' + c.candidateSrc + '" alt="candidate" /></figure>' +
              '<figure><figcaption><span>像素差异图（红=差异，蓝=遮罩）</span></figcaption><img loading="lazy" src="' + (c.diffSrc || c.candidateSrc) + '" alt="diff" /></figure>' +
            '</div>';
          sec.appendChild(card);
        }
        root.appendChild(sec);
      }
    }

    root.addEventListener("click", e => {
      if (e.target && e.target.tagName === "IMG") {
        lightboxImg.src = e.target.src;
        lightbox.classList.add("open");
      }
    });
    lightbox.addEventListener("click", () => lightbox.classList.remove("open"));
    domainFilter.addEventListener("change", render);
    verdictFilter.addEventListener("change", render);
    viewportFilter.addEventListener("change", render);
    searchInput.addEventListener("input", render);
    render();
  </script>
</body>
</html>
`;
  writeFileSync(outputPath, html, "utf8");
  return { outputPath, domains: domainSummaries.length, totalCases, identicalCount, highlightCount, minorPendingCount, defectCount };
}

if (import.meta.url === `file:///${process.argv[1]?.replaceAll("\\", "/")}` || process.argv[1]?.endsWith("build-preview-html.mjs")) {
  const result = buildParityPreviewHtml();
  console.log(JSON.stringify(result));
}
