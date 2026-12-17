/**
 * 生成/更新 `temp/parity-compare-preview.html`（零外部依赖，浏览器离线直开）。
 *
 * 读取 `temp/parity/<域>/report.json`，将全部对拍场景的旧版基准图（6072e9be6）、
 * 新版截图、双色像素差异图（绿=旧版，红=新版）、差异像素数、占比与判读状态汇总到单一可交互 HTML 预览页，
 * 供用户在收尾时一次性快速核验所有「轻微差异待用户确认」及高亮/Diff 布局项。
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const PARITY_ROOT = path.join(REPO_ROOT, "temp", "parity");
const OUTPUT_HTML = path.join(REPO_ROOT, "temp", "parity-compare-preview.html");
// 用户要求（2026-12-16）：对比稿中去除「远程会话页（remote-access）」「代理管理器（proxy-manager）」「问答与审批（approvals）」「定时任务页（scheduled-tasks）」，均视为默认通过，不计入对比列表与统计。
const DEFAULT_PASSED_EXCLUDED_DOMAINS = new Set(["remote-access", "proxy-manager", "approvals", "scheduled-tasks"]);
// 用户要求（2026-12-16）：在「总场景对」右侧展示像素差异严格大于 3% 的场景数量。
const DIFF_RATIO_OVER_3PCT_THRESHOLD = 0.03;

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
      if (DEFAULT_PASSED_EXCLUDED_DOMAINS.has(entry.name)) continue;
      const reportPath = path.join(parityRoot, entry.name, "report.json");
      if (!existsSync(reportPath)) continue;
      try {
        const parsed = JSON.parse(readFileSync(reportPath, "utf8"));
        if (DEFAULT_PASSED_EXCLUDED_DOMAINS.has(parsed?.domain)) continue;
        reports.push(parsed);
      } catch {
        /* 跳过未完成的报告 */
      }
    }
  }

  let totalCases = 0;
  let over3PctCount = 0;
  let identicalCount = 0;
  let highlightCount = 0;
  let minorPendingCount = 0;
  let defectCount = 0;

  const domainSummaries = reports.map(rep => {
    const cases = Array.isArray(rep.cases) ? rep.cases : [];
    totalCases += cases.length;
    let over3Pct = 0;
    let identical = 0;
    let highlight = 0;
    let minor = 0;
    let defect = 0;
    for (const item of cases) {
      if (Number(item.diffRatio) > DIFF_RATIO_OVER_3PCT_THRESHOLD) over3Pct++;
      const v = item.verdict;
      if (v === "identical") identical++;
      else if (v === "highlight-consistent" || v === "equivalent") highlight++;
      else if (v === "minor-pending-user-confirm") minor++;
      else defect++;
    }
    over3PctCount += over3Pct;
    identicalCount += identical;
    highlightCount += highlight;
    minorPendingCount += minor;
    defectCount += defect;
    return { domain: rep.domain, total: cases.length, over3Pct, identical, highlight, minor, defect, cases };
  });

  const payloadJson = JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      excludedDefaultPassDomains: [...DEFAULT_PASSED_EXCLUDED_DOMAINS],
      totals: {
        domains: domainSummaries.length,
        totalCases,
        over3PctCount,
        identicalCount,
        highlightCount,
        minorPendingCount,
        defectCount,
      },
      domains: domainSummaries.map(d => ({
        domain: d.domain,
        total: d.total,
        over3Pct: d.over3Pct,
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
          baselineStyleProbes: Array.isArray(c.baselineStyleProbes) ? c.baselineStyleProbes : [],
          candidateStyleProbes: Array.isArray(c.candidateStyleProbes) ? c.candidateStyleProbes : [],
          styleMismatches: Array.isArray(c.computedStyleCheck?.mismatches) ? c.computedStyleCheck.mismatches : [],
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
    select, input[type="search"], input[type="number"], button { background: var(--card); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; font-size: 13px; }
    .pct-filter { display: inline-flex; align-items: center; gap: 6px; padding: 2px 8px; border: 1px solid var(--border); border-radius: 8px; background: var(--card); font-size: 13px; color: var(--muted); }
    .pct-filter input[type="number"] { width: 78px; padding: 4px 6px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg); color: var(--text); text-align: right; font-variant-numeric: tabular-nums; }
    .pct-presets { display: inline-flex; align-items: center; gap: 4px; }
    .pct-presets button { padding: 4px 8px; font-size: 12px; }
    .match-count { margin-left: auto; font-size: 13px; color: var(--muted); font-variant-numeric: tabular-nums; }
    button { cursor: pointer; }
    button.active { border-color: var(--accent); background: rgba(76, 141, 255, 0.16); color: var(--text); }
    main { padding: 18px 20px 60px; max-width: 1840px; margin: 0 auto; }
    .domain-block { margin-bottom: 28px; }
    .domain-title { font-size: 16px; margin: 0 0 12px; padding-bottom: 6px; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: center; }
    .case-card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 14px; margin-bottom: 14px; }
    .case-head { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; margin-bottom: 10px; font-size: 13px; }
    .case-id { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-weight: 600; font-size: 13px; }
    .case-meta { color: var(--muted); }
    .style-probes { margin-top: 10px; border-top: 1px solid var(--border); padding-top: 8px; font-size: 12px; }
    .style-probes summary { cursor: pointer; color: var(--muted); user-select: none; }
    .style-probes table { width: 100%; border-collapse: collapse; margin-top: 8px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; }
    .style-probes th, .style-probes td { text-align: left; padding: 4px 8px; border-bottom: 1px solid #1e293b; }
    .style-probes tr.mismatch td { background: #3b1219; color: #fecaca; }
    .swatch { display: inline-block; width: 10px; height: 10px; border-radius: 2px; border: 1px solid rgba(255,255,255,.35); vertical-align: middle; margin-right: 4px; }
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
        <option value="pc" selected>桌面端 (1366×768)</option>
        <option value="mobile">手机端 (390×844)</option>
      </select>
      <select id="themeFilter" aria-label="按主题筛选">
        <option value="all">全部主题</option>
      </select>
      <!-- 用户要求：支持手动输入差异百分比数值区间筛选，并保留常用快捷阈值与按差异排序 -->
      <div class="pct-filter" title="按像素差异百分比筛选（支持小数，留空表示不限）">
        <span>差异 %：</span>
        <input id="minDiffPct" type="number" step="0.1" min="0" max="100" inputmode="decimal" placeholder="最小" aria-label="最小差异百分比" />
        <span>~</span>
        <input id="maxDiffPct" type="number" step="0.1" min="0" max="100" inputmode="decimal" placeholder="最大" aria-label="最大差异百分比" />
        <span>%</span>
      </div>
      <div class="pct-presets" id="pctPresets">
        <button type="button" data-min="" data-max="" class="active">不限</button>
        <button type="button" data-min="3" data-max="">≥ 3%</button>
        <button type="button" data-min="10" data-max="">≥ 10%</button>
        <button type="button" data-min="0.001" data-max="3">&lt; 3%</button>
        <button type="button" data-min="0" data-max="0">0%</button>
      </div>
      <select id="sortFilter" aria-label="排序方式">
        <option value="default">默认排序</option>
        <option value="diff-desc">差异 % 从高到低</option>
        <option value="diff-asc">差异 % 从低到高</option>
      </select>
      <input id="searchInput" type="search" placeholder="筛选场景 ID / 主题 / 理由..." style="min-width: 220px;" />
      <span class="match-count" id="matchCount"></span>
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
    const themeFilter = document.getElementById("themeFilter");
    const minDiffPctInput = document.getElementById("minDiffPct");
    const maxDiffPctInput = document.getElementById("maxDiffPct");
    const pctPresets = document.getElementById("pctPresets");
    const sortFilter = document.getElementById("sortFilter");
    const searchInput = document.getElementById("searchInput");
    const matchCountEl = document.getElementById("matchCount");
    const root = document.getElementById("root");
    const lightbox = document.getElementById("lightbox");
    const lightboxImg = document.getElementById("lightboxImg");

    const t = data.totals;
    statsEl.innerHTML = [
      '<span class="pill">域数：' + t.domains + '</span>',
      '<span class="pill">总场景对：' + t.totalCases + '</span>',
      '<span class="pill ' + (t.over3PctCount > 0 ? 'err' : 'ok') + '">差异 &gt; 3%：' + t.over3PctCount + '</span>',
      '<span class="pill ok">0 像素一致：' + t.identicalCount + '</span>',
      '<span class="pill ok">高亮/等价一致：' + t.highlightCount + '</span>',
      '<span class="pill warn">轻微差异待确认：' + t.minorPendingCount + '</span>',
      '<span class="pill ' + (t.defectCount > 0 ? 'err' : 'ok') + '">未处置差异：' + t.defectCount + '</span>',
      '<span class="pill">生成时间：' + data.generatedAt + '</span>',
    ].join("");

    const DOMAIN_LABELS = {
      welcome: "欢迎页",
      conversation: "多轮会话与折叠卡",
      "streaming-markdown": "流式代码块",
      "tool-calls": "工具调用卡片",
      quotes: "划词引用与输入框",
      "context-menus": "右键菜单",
      "model-popover": "模型与思考深度弹层",
      settings: "设置与外观",
      approvals: "问答与审批卡",
      reader: "右侧多标签与 Diff",
      "mobile-nav": "手机整页导航",
      "remote-access": "远程会话页",
      "scheduled-tasks": "定时任务页",
      "proxy-manager": "代理管理器",
      "ui-components": "独立组件·多主题",
      "live-remote": "真实远程会话实景",
    };
    const domainLabel = id => DOMAIN_LABELS[id] || id;

    const THEME_LABELS = {
      "live-user-default": "远程会话当前真实主题",
      light: "白色 / 浅色主题",
      dark: "黑色 / 深色主题",
      "custom-theme-light": "自定义主题·暖米琥珀",
      "custom-theme-dark": "自定义主题·午夜靛翠",
      "custom-bg": "自定义背景图主题",
    };
    const themeLabel = id => THEME_LABELS[id] || id;
    const themeCounts = new Map();
    for (const d of data.domains) {
      const opt = document.createElement("option");
      opt.value = d.domain;
      opt.textContent = domainLabel(d.domain) + " (" + d.total + ")";
      domainFilter.appendChild(opt);
      for (const c of d.cases) {
        const key = c.theme || "unknown";
        themeCounts.set(key, (themeCounts.get(key) || 0) + 1);
      }
    }
    const themeOrder = ["live-user-default", "light", "dark", "custom-theme-light", "custom-theme-dark", "custom-bg"];
    const sortedThemes = [...themeCounts.keys()].sort((a, b) => {
      const ia = themeOrder.indexOf(a);
      const ib = themeOrder.indexOf(b);
      if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      return a.localeCompare(b);
    });
    for (const th of sortedThemes) {
      const opt = document.createElement("option");
      opt.value = th;
      opt.textContent = (THEME_LABELS[th] || th) + " (" + themeCounts.get(th) + ")";
      themeFilter.appendChild(opt);
    }
    // 用户要求（2026-12-16）：对比稿默认显示黑色主题（dark）PC 端窗口（pc）；如数据中存在对应选项则初始化默认选中。
    viewportFilter.value = "pc";
    if (themeCounts.has("dark")) {
      themeFilter.value = "dark";
    }

    function verdictBadge(v) {
      if (v === "identical") return '<span class="pill ok">一致 (0px)</span>';
      if (v === "highlight-consistent" || v === "equivalent") return '<span class="pill ok">高亮/等价通过</span>';
      if (v === "minor-pending-user-confirm") return '<span class="pill warn">轻微差异待用户确认</span>';
      return '<span class="pill err">未处置差异</span>';
    }

    function parseOptionalNumber(inputEl) {
      const raw = (inputEl.value || "").trim();
      if (raw === "") return null;
      const num = Number(raw);
      return Number.isFinite(num) ? num : null;
    }

    function syncPresetActive() {
      const minRaw = (minDiffPctInput.value || "").trim();
      const maxRaw = (maxDiffPctInput.value || "").trim();
      for (const btn of pctPresets.querySelectorAll("button")) {
        const matched = (btn.dataset.min || "") === minRaw && (btn.dataset.max || "") === maxRaw;
        btn.classList.toggle("active", matched);
      }
    }

    function escHtml(v) {
      return String(v ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
    }

    function fmtStyleCell(prop, val) {
      const s = String(val ?? "");
      if ((prop === "backgroundColor" || prop === "color" || prop === "borderColor") && s) {
        return '<span class="swatch" style="background:' + escHtml(s) + '"></span>' + escHtml(s);
      }
      return escHtml(s || "—");
    }

    function renderStyleProbesHtml(c) {
      const baseList = Array.isArray(c.baselineStyleProbes) ? c.baselineStyleProbes : [];
      const candList = Array.isArray(c.candidateStyleProbes) ? c.candidateStyleProbes : [];
      if (!baseList.length && !candList.length) return "";
      const props = ["backgroundColor", "color", "borderColor", "fontSize", "fontWeight", "borderRadius", "height"];
      const len = Math.max(baseList.length, candList.length);
      let mismatchCount = 0;
      const rows = [];
      for (let i = 0; i < len; i++) {
        const b = baseList[i] || {};
        const n = candList[i] || {};
        const label = b.label || n.label || ("item-" + i);
        for (const prop of props) {
          const bv = String(b[prop] ?? "").trim();
          const nv = String(n[prop] ?? "").trim();
          if (!bv && !nv) continue;
          const diff = bv !== nv;
          if (diff) mismatchCount++;
          rows.push(
            '<tr class="' + (diff ? "mismatch" : "") + '">' +
              '<td>' + escHtml(label) + '</td>' +
              '<td>' + escHtml(prop) + '</td>' +
              '<td>' + fmtStyleCell(prop, bv) + '</td>' +
              '<td>' + fmtStyleCell(prop, nv) + '</td>' +
            '</tr>'
          );
        }
      }
      if (!rows.length) return "";
      return (
        '<details class="style-probes"' + (mismatchCount > 0 ? ' open' : '') + '>' +
          '<summary>计算样式探针对比（背景/文字/边框色、字号、圆角、高度 · 差异项：' + mismatchCount + '）</summary>' +
          '<table><thead><tr><th>控件</th><th>属性</th><th>基线 6072e9be6</th><th>新版实现</th></tr></thead><tbody>' +
            rows.join("") +
          '</tbody></table>' +
        '</details>'
      );
    }

    function render() {
      const df = domainFilter.value;
      const vf = verdictFilter.value;
      const vp = viewportFilter.value;
      const tf = themeFilter.value;
      const minPct = parseOptionalNumber(minDiffPctInput);
      const maxPct = parseOptionalNumber(maxDiffPctInput);
      const sortMode = sortFilter.value;
      const q = (searchInput.value || "").trim().toLowerCase();
      syncPresetActive();
      root.innerHTML = "";
      let shownCount = 0;
      for (const d of data.domains) {
        if (df !== "all" && d.domain !== df) continue;
        const filtered = d.cases.filter(c => {
          if (vf !== "all" && c.verdict !== vf) return false;
          if (vp !== "all" && c.viewport !== vp) return false;
          if (tf !== "all" && (c.theme || "unknown") !== tf) return false;
          const pctValue = (c.diffRatio || 0) * 100;
          if (minPct !== null && pctValue < minPct) return false;
          if (maxPct !== null && pctValue > maxPct) return false;
          if (q && !(c.id + " " + d.domain + " " + domainLabel(d.domain) + " " + c.theme + " " + themeLabel(c.theme) + " " + (c.reason || "")).toLowerCase().includes(q)) return false;
          return true;
        });
        if (filtered.length === 0) continue;
        if (sortMode === "diff-desc") {
          filtered.sort((a, b) => (b.diffRatio || 0) - (a.diffRatio || 0));
        } else if (sortMode === "diff-asc") {
          filtered.sort((a, b) => (a.diffRatio || 0) - (b.diffRatio || 0));
        }
        shownCount += filtered.length;
        const sec = document.createElement("section");
        sec.className = "domain-block";
        sec.innerHTML = '<h2 class="domain-title"><span>' + domainLabel(d.domain) + '（显示 ' + filtered.length + ' / ' + d.total + '）</span></h2>';
        for (const c of filtered) {
          const pct = ((c.diffRatio || 0) * 100).toFixed(3) + "%";
          const card = document.createElement("article");
          card.className = "case-card";
          card.innerHTML =
            '<div class="case-head">' +
              '<div><span class="case-id">' + c.id + '</span> <span class="case-meta">(' + c.width + '×' + c.height + ' · ' + themeLabel(c.theme) + ')</span></div>' +
              '<div>' + verdictBadge(c.verdict) + ' <span class="case-meta">差异像素: ' + c.outsideDiffPixels + ' (' + pct + ') · ' + (c.reason || '') + '</span></div>' +
            '</div>' +
            '<div class="grid">' +
              '<figure><figcaption><span>基线 6072e9be6</span></figcaption><img loading="lazy" src="' + c.baselineSrc + '" alt="baseline" /></figure>' +
              '<figure><figcaption><span>新版实现</span></figcaption><img loading="lazy" src="' + c.candidateSrc + '" alt="candidate" /></figure>' +
              '<!-- 用户要求（2026-12-16）：像素差异图采用绿=旧版、红=新版双色标示 -->' +
              '<figure><figcaption><span>像素差异图（<span style="color:#4ade80">绿=旧版</span>，<span style="color:#f87171">红=新版</span>，蓝=遮罩）</span></figcaption><img loading="lazy" src="' + (c.diffSrc || c.candidateSrc) + '" alt="diff" /></figure>' +
            '</div>' +
            renderStyleProbesHtml(c);
          sec.appendChild(card);
        }
        root.appendChild(sec);
      }
      matchCountEl.textContent = "当前命中：" + shownCount + " / " + t.totalCases + " 对";
      if (shownCount === 0) {
        root.innerHTML = '<p style="color: var(--muted); text-align: center; padding: 48px 0;">当前筛选条件下无匹配场景</p>';
      }
    }

    root.addEventListener("click", e => {
      if (e.target && e.target.tagName === "IMG") {
        lightboxImg.src = e.target.src;
        lightbox.classList.add("open");
      }
    });
    lightbox.addEventListener("click", () => lightbox.classList.remove("open"));
    pctPresets.addEventListener("click", e => {
      const btn = e.target && e.target.closest ? e.target.closest("button[data-min]") : null;
      if (!btn) return;
      minDiffPctInput.value = btn.dataset.min || "";
      maxDiffPctInput.value = btn.dataset.max || "";
      render();
    });
    domainFilter.addEventListener("change", render);
    verdictFilter.addEventListener("change", render);
    viewportFilter.addEventListener("change", render);
    themeFilter.addEventListener("change", render);
    minDiffPctInput.addEventListener("input", render);
    maxDiffPctInput.addEventListener("input", render);
    sortFilter.addEventListener("change", render);
    searchInput.addEventListener("input", render);
    render();
  </script>
</body>
</html>
`;
  writeFileSync(outputPath, html, "utf8");
  return {
    outputPath,
    domains: domainSummaries.length,
    excludedDefaultPassDomains: [...DEFAULT_PASSED_EXCLUDED_DOMAINS],
    totalCases,
    over3PctCount,
    identicalCount,
    highlightCount,
    minorPendingCount,
    defectCount,
  };
}

if (import.meta.url === `file:///${process.argv[1]?.replaceAll("\\", "/")}` || process.argv[1]?.endsWith("build-preview-html.mjs")) {
  const result = buildParityPreviewHtml();
  console.log(JSON.stringify(result));
}
