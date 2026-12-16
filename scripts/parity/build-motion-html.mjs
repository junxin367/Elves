#!/usr/bin/env node
/**
 * 生成自包含中文 UI 动效对比预览页：`temp/motion-compare-preview.html`。
 *
 * 读取 `temp/motion/report.json` 与全量 52 关键帧盘点清单，提供：
 * - 顶部结论统计与按域/按结论/按视口/关键词筛选；
 * - 每个场景的旧版 vs 新版时序参数对照表（动画名、时长、缓动曲线、延迟、次数、目标元素）；
 * - 双侧同步翻页播放器（支持原速 1x 与 0.25x 慢动作播放、暂停与逐帧拖拽）；
 * - 旧版/新版双胶片条（Filmstrip）与逐帧像素差异百分比；
 * - 底部完整的 6072e9be6 基线 52 关键帧与核心过渡全量盘点表（无遗漏隐藏）。
 */

import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { MOTION_DOMAIN_LABELS, MOTION_INVENTORY } from "./motion-scenarios.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const REPORT_PATH = path.join(REPO_ROOT, "temp", "motion", "report.json");
const OUTPUT_HTML = path.join(REPO_ROOT, "temp", "motion-compare-preview.html");

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeJsonForScript(data) {
  return JSON.stringify(data).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

function buildHtml(report) {
  const payload = {
    generatedAt: report.generatedAt,
    baselineDir: report.baselineDir,
    candidateDir: report.candidateDir,
    theme: report.theme || "light",
    domainLabels: MOTION_DOMAIN_LABELS,
    scenarios: report.scenarios || [],
    inventory: report.inventory || MOTION_INVENTORY,
  };

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Elves UI 动效旧新对比预览</title>
<style>
  :root {
    --bg: #f6f7f9;
    --card: #ffffff;
    --side: #f0f2f5;
    --text: #111827;
    --muted: #6b7280;
    --line: #e5e7eb;
    --accent: #2563eb;
    --ok: #15803d;
    --ok-bg: #dcfce7;
    --warn: #b45309;
    --warn-bg: #fef3c7;
    --bad: #b91c1c;
    --bad-bg: #fee2e2;
    --info: #1d4ed8;
    --info-bg: #dbeafe;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0f1115;
      --card: #161920;
      --side: #1d212a;
      --text: #f3f4f6;
      --muted: #9ca3af;
      --line: #2a303c;
      --accent: #60a5fa;
      --ok: #4ade80;
      --ok-bg: rgba(21, 128, 61, 0.2);
      --warn: #fbbf24;
      --warn-bg: rgba(180, 83, 9, 0.22);
      --bad: #f87171;
      --bad-bg: rgba(185, 28, 28, 0.22);
      --info: #93c5fd;
      --info-bg: rgba(37, 99, 235, 0.22);
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    background: var(--bg);
    color: var(--text);
  }
  header {
    position: sticky;
    top: 0;
    z-index: 20;
    background: var(--card);
    border-bottom: 1px solid var(--line);
    padding: 14px 20px;
  }
  .top-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 10px;
  }
  h1 { margin: 0; font-size: 18px; }
  .meta { font-size: 12px; color: var(--muted); }
  .summary-pills { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 10px; }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    border: 1px solid var(--line);
    background: var(--side);
  }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
  }
  select, input[type="search"] {
    height: 32px;
    padding: 0 10px;
    border-radius: 8px;
    border: 1px solid var(--line);
    background: var(--bg);
    color: var(--text);
    font-size: 13px;
  }
  input[type="search"] { min-width: 220px; }
  main {
    max-width: 1520px;
    margin: 0 auto;
    padding: 18px 20px 60px;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .card {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 12px;
    overflow: hidden;
  }
  .card-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 12px 16px;
    border-bottom: 1px solid var(--line);
    background: var(--side);
  }
  .card-title { font-weight: 600; font-size: 15px; }
  .card-sub { font-size: 12px; color: var(--muted); margin-top: 2px; }
  .badge {
    display: inline-flex;
    align-items: center;
    padding: 2px 9px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    white-space: nowrap;
  }
  .badge-ok { background: var(--ok-bg); color: var(--ok); }
  .badge-info { background: var(--info-bg); color: var(--info); }
  .badge-warn { background: var(--warn-bg); color: var(--warn); }
  .badge-bad { background: var(--bad-bg); color: var(--bad); }
  .card-body { padding: 14px 16px; display: flex; flex-direction: column; gap: 14px; }
  .reason { font-size: 13px; color: var(--muted); }
  .player-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    padding: 8px 12px;
    border-radius: 8px;
    background: var(--side);
    border: 1px solid var(--line);
  }
  button.ctrl {
    height: 30px;
    padding: 0 12px;
    border-radius: 7px;
    border: 1px solid var(--line);
    background: var(--card);
    color: var(--text);
    cursor: pointer;
    font-size: 12px;
    font-weight: 500;
  }
  button.ctrl.active {
    background: var(--accent);
    color: #fff;
    border-color: var(--accent);
  }
  .stage-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }
  @media (max-width: 900px) {
    .stage-grid { grid-template-columns: 1fr; }
  }
  .stage-box {
    border: 1px solid var(--line);
    border-radius: 10px;
    padding: 10px;
    background: var(--bg);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .stage-label {
    display: flex;
    justify-content: space-between;
    font-size: 12px;
    font-weight: 600;
    color: var(--muted);
  }
  .stage-img-wrap {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 160px;
    max-height: 440px;
    overflow: hidden;
    border-radius: 6px;
    background: #00000014;
  }
  .stage-img-wrap img {
    max-width: 100%;
    max-height: 420px;
    object-fit: contain;
    display: block;
  }
  .filmstrip {
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    gap: 6px;
    overflow-x: auto;
  }
  .thumb {
    border: 2px solid transparent;
    border-radius: 6px;
    padding: 3px;
    background: var(--side);
    cursor: pointer;
    text-align: center;
  }
  .thumb.active { border-color: var(--accent); }
  .thumb img {
    width: 100%;
    height: 70px;
    object-fit: contain;
    display: block;
    background: #00000010;
    border-radius: 4px;
  }
  .thumb .cap { font-size: 11px; color: var(--muted); margin-top: 2px; font-variant-numeric: tabular-nums; }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
  }
  th, td {
    text-align: left;
    padding: 7px 10px;
    border-bottom: 1px solid var(--line);
    vertical-align: top;
  }
  th { color: var(--muted); font-weight: 600; background: var(--side); }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11.5px;
    background: var(--side);
    padding: 1px 4px;
    border-radius: 4px;
  }
  .timing-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }
  @media (max-width: 960px) {
    .timing-grid { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
<header>
  <div class="top-row">
    <div>
      <h1>Elves UI 动效旧新对比预览</h1>
      <div class="meta" id="meta-line"></div>
    </div>
    <div class="meta" id="match-count"></div>
  </div>
  <div class="summary-pills" id="summary-pills"></div>
  <div class="toolbar">
    <select id="filter-domain">
      <option value="all">全部动效域</option>
    </select>
    <select id="filter-verdict">
      <option value="all">全部结论</option>
      <option value="一致">一致</option>
      <option value="实现不同效果一致">实现不同效果一致</option>
      <option value="参数不同">参数不同</option>
      <option value="新版缺失">新版缺失</option>
      <option value="旧版无">旧版无</option>
      <option value="采集失败">采集失败</option>
    </select>
    <select id="filter-viewport">
      <option value="all">全部视口</option>
      <option value="pc">桌面端 (1366×768)</option>
      <option value="mobile">手机端 (390×844)</option>
    </select>
    <input type="search" id="filter-search" placeholder="搜索场景名、动画名、选择器或备注…">
  </div>
</header>
<main>
  <section id="scenarios-root"></section>
  <section class="card" id="inventory-card">
    <div class="card-head">
      <div>
        <div class="card-title">基线 6072e9be6 全量 52 关键帧与核心过渡盘点表</div>
        <div class="card-sub">覆盖全部 4 个动效域（含未单独录制场景的项，完整保留状态与源码位置）</div>
      </div>
      <span class="badge badge-info" id="inventory-count"></span>
    </div>
    <div style="overflow-x:auto">
      <table>
        <thead>
          <tr>
            <th>域</th>
            <th>动效项</th>
            <th>旧版位置与参数</th>
            <th>新版实现位置</th>
            <th>状态</th>
            <th>对应实测场景</th>
            <th>备注</th>
          </tr>
        </thead>
        <tbody id="inventory-body"></tbody>
      </table>
    </div>
  </section>
</main>
<script>
const DATA = ${safeJsonForScript(payload)};
const activeTimers = [];

function badgeClass(text) {
  if (text === "一致" || text === "已补齐" || text === "已修正") return "badge badge-ok";
  if (text === "实现不同效果一致") return "badge badge-info";
  if (text === "参数不同" || text === "旧版无") return "badge badge-warn";
  return "badge badge-bad";
}

function esc(v) {
  return String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function renderAnimRows(list) {
  if (!list || list.length === 0) {
    return '<tr><td colspan="5" style="color:var(--muted)">未检测到运行中动画</td></tr>';
  }
  return list.slice(0, 12).map(a => {
    const iter = a.iterations === "infinite" ? "循环" : String(a.iterations ?? 1);
    const effEasing = (a.kind === "animation" && a.keyframes && a.keyframes[0] && a.keyframes[0].easing && a.keyframes[0].easing !== "linear")
      ? a.keyframes[0].easing
      : a.easing;
    return "<tr>"
      + "<td><code>" + esc(a.kind) + ":" + esc(a.name || "-") + "</code></td>"
      + "<td>" + esc(Math.round(Number(a.duration) || 0)) + "ms" + (a.delay ? " (+" + Math.round(a.delay) + "ms)" : "") + "</td>"
      + "<td><code>" + esc(effEasing) + "</code></td>"
      + "<td>" + esc(iter) + "</td>"
      + "<td><code>" + esc(a.target) + "</code></td>"
      + "</tr>";
  }).join("");
}

function initHeader() {
  document.getElementById("meta-line").textContent =
    "生成时间：" + new Date(DATA.generatedAt).toLocaleString("zh-CN") +
    " ｜ 基线：" + DATA.baselineDir +
    " ｜ 新版：" + DATA.candidateDir;

  const domainSelect = document.getElementById("filter-domain");
  for (const [k, label] of Object.entries(DATA.domainLabels)) {
    const opt = document.createElement("option");
    opt.value = k;
    opt.textContent = label;
    domainSelect.appendChild(opt);
  }

  const counts = {};
  for (const s of DATA.scenarios) counts[s.verdict] = (counts[s.verdict] || 0) + 1;
  const pills = document.getElementById("summary-pills");
  const order = ["一致", "实现不同效果一致", "参数不同", "新版缺失", "旧版无", "采集失败"];
  pills.innerHTML = '<span class="pill">采集场景：' + DATA.scenarios.length + '</span>'
    + order.filter(k => counts[k]).map(k => '<span class="' + badgeClass(k) + '">' + k + '：' + counts[k] + '</span>').join("")
    + '<span class="pill">盘点清单：' + DATA.inventory.length + ' 组</span>';
}

function stopAllTimers() {
  while (activeTimers.length) clearInterval(activeTimers.pop());
}

function renderScenarios() {
  stopAllTimers();
  const domain = document.getElementById("filter-domain").value;
  const verdict = document.getElementById("filter-verdict").value;
  const viewport = document.getElementById("filter-viewport").value;
  const q = document.getElementById("filter-search").value.trim().toLowerCase();

  const matched = DATA.scenarios.filter(s => {
    if (domain !== "all" && s.domain !== domain) return false;
    if (verdict !== "all" && s.verdict !== verdict) return false;
    if (viewport !== "all" && s.viewport !== viewport) return false;
    if (q) {
      const hay = JSON.stringify([s.id, s.label, s.trigger, s.reason, s.baseline.animations, s.candidate.animations]).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  document.getElementById("match-count").textContent = "命中 " + matched.length + " / " + DATA.scenarios.length + " 组场景";
  const root = document.getElementById("scenarios-root");
  root.innerHTML = "";

  for (const s of matched) {
    const card = document.createElement("article");
    card.className = "card";
    card.id = "scenario-" + s.id;

    const frames = s.frames || [];
    const hasFrames = frames.length > 0;
    const first = frames[0] || {};

    card.innerHTML =
      '<div class="card-head">'
      + '<div><div class="card-title">' + esc(s.label) + ' <span style="color:var(--muted);font-weight:400;font-size:12px">[' + esc(s.id) + ']</span></div>'
      + '<div class="card-sub">' + esc(s.domainLabel) + ' · ' + esc(s.viewportLabel) + ' · 触发：' + esc(s.trigger) + '</div></div>'
      + '<span class="' + badgeClass(s.verdict) + '">' + esc(s.verdict) + '</span>'
      + '</div>'
      + '<div class="card-body">'
      + '<div class="reason">' + esc(s.reason) + '</div>'
      + (hasFrames
        ? '<div class="player-bar">'
          + '<button class="ctrl" data-play>播放</button>'
          + '<button class="ctrl" data-slow>0.25× 慢动作</button>'
          + '<input type="range" min="0" max="' + (frames.length - 1) + '" value="0" data-scrub style="flex:1;min-width:140px">'
          + '<span class="meta" data-time>' + esc(first.timeMs) + 'ms / ' + esc(s.durationMs) + 'ms · 帧差 ' + ((first.diffRatio || 0) * 100).toFixed(2) + '%</span>'
          + '</div>'
          + '<div class="stage-grid">'
          + '<div class="stage-box"><div class="stage-label"><span>旧版基线 (6072e9be6)</span><span data-ts-a>' + esc(first.timeMs) + 'ms</span></div><div class="stage-img-wrap"><img data-img-a src="' + esc(first.baselineRel) + '" alt="旧版"></div></div>'
          + '<div class="stage-box"><div class="stage-label"><span>新版 React 工作区</span><span data-ts-b>' + esc(first.timeMs) + 'ms</span></div><div class="stage-img-wrap"><img data-img-b src="' + esc(first.candidateRel) + '" alt="新版"></div></div>'
          + '</div>'
          + '<div class="meta">旧版关键帧条（点击跳帧）：</div>'
          + '<div class="filmstrip" data-strip-a>'
          + frames.map((f, idx) => '<div class="thumb' + (idx === 0 ? ' active' : '') + '" data-idx="' + idx + '"><img src="' + esc(f.baselineRel) + '" loading="lazy"><div class="cap">' + f.timeMs + 'ms</div></div>').join("")
          + '</div>'
          + '<div class="meta">新版关键帧条（标注每帧差异 %）：</div>'
          + '<div class="filmstrip" data-strip-b>'
          + frames.map((f, idx) => '<div class="thumb' + (idx === 0 ? ' active' : '') + '" data-idx="' + idx + '"><img src="' + esc(f.candidateRel) + '" loading="lazy"><div class="cap">' + f.timeMs + 'ms · ' + (f.diffRatio * 100).toFixed(1) + '%</div></div>').join("")
          + '</div>'
        : '')
      + '<div class="timing-grid">'
      + '<div><div class="meta" style="margin-bottom:4px">旧版捕获动画（' + (s.baseline.animations || []).length + ' 条）</div><table><thead><tr><th>类型/名称</th><th>时长</th><th>缓动曲线</th><th>次数</th><th>目标元素</th></tr></thead><tbody>' + renderAnimRows(s.baseline.animations) + '</tbody></table></div>'
      + '<div><div class="meta" style="margin-bottom:4px">新版捕获动画（' + (s.candidate.animations || []).length + ' 条）</div><table><thead><tr><th>类型/名称</th><th>时长</th><th>缓动曲线</th><th>次数</th><th>目标元素</th></tr></thead><tbody>' + renderAnimRows(s.candidate.animations) + '</tbody></table></div>'
      + '</div>'
      + '</div>';

    if (hasFrames) {
      let frameIdx = 0;
      let playing = false;
      let slow = false;
      let timerId = null;

      const imgA = card.querySelector("[data-img-a]");
      const imgB = card.querySelector("[data-img-b]");
      const tsA = card.querySelector("[data-ts-a]");
      const tsB = card.querySelector("[data-ts-b]");
      const timeLabel = card.querySelector("[data-time]");
      const scrub = card.querySelector("[data-scrub]");
      const playBtn = card.querySelector("[data-play]");
      const slowBtn = card.querySelector("[data-slow]");
      const thumbs = card.querySelectorAll(".thumb");

      const setFrame = idx => {
        frameIdx = ((idx % frames.length) + frames.length) % frames.length;
        const f = frames[frameIdx];
        imgA.src = f.baselineRel;
        imgB.src = f.candidateRel;
        tsA.textContent = f.timeMs + "ms";
        tsB.textContent = f.timeMs + "ms";
        timeLabel.textContent = f.timeMs + "ms / " + s.durationMs + "ms · 帧差 " + (f.diffRatio * 100).toFixed(2) + "%";
        scrub.value = String(frameIdx);
        thumbs.forEach(el => el.classList.toggle("active", Number(el.dataset.idx) === frameIdx));
      };

      const restartLoop = () => {
        if (timerId) clearInterval(timerId);
        if (!playing) return;
        const baseStep = Math.max(40, Math.round((s.durationMs || 220) / Math.max(1, frames.length - 1)));
        const intervalMs = slow ? baseStep * 4 : baseStep;
        timerId = setInterval(() => setFrame(frameIdx + 1), intervalMs);
        activeTimers.push(timerId);
      };

      playBtn.addEventListener("click", () => {
        playing = !playing;
        playBtn.textContent = playing ? "暂停" : "播放";
        playBtn.classList.toggle("active", playing);
        restartLoop();
      });

      slowBtn.addEventListener("click", () => {
        slow = !slow;
        slowBtn.classList.toggle("active", slow);
        restartLoop();
      });

      scrub.addEventListener("input", () => setFrame(Number(scrub.value)));
      thumbs.forEach(el => el.addEventListener("click", () => setFrame(Number(el.dataset.idx))));
    }

    root.appendChild(card);
  }
}

function renderInventory() {
  const domain = document.getElementById("filter-domain").value;
  const q = document.getElementById("filter-search").value.trim().toLowerCase();
  const capturedIds = new Set(DATA.scenarios.map(s => s.id));

  const rows = DATA.inventory.filter(item => {
    if (domain !== "all" && item.domain !== domain) return false;
    if (q) {
      const hay = JSON.stringify(item).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  document.getElementById("inventory-count").textContent = rows.length + " 组";
  document.getElementById("inventory-body").innerHTML = rows.map(item => {
    const link = item.scenarioId && capturedIds.has(item.scenarioId)
      ? '<a href="#scenario-' + esc(item.scenarioId) + '"><code>' + esc(item.scenarioId) + '</code></a>'
      : '<span style="color:var(--muted)">未采集（盘点透明记录）</span>';
    return "<tr>"
      + "<td>" + esc(DATA.domainLabels[item.domain] || item.domain) + "</td>"
      + "<td><strong>" + esc(item.label) + "</strong></td>"
      + "<td><code>" + esc(item.baseline) + "</code></td>"
      + "<td><code>" + esc(item.candidate) + "</code></td>"
      + '<td><span class="' + badgeClass(item.status) + '">' + esc(item.status) + "</span></td>"
      + "<td>" + link + "</td>"
      + "<td>" + esc(item.note) + "</td>"
      + "</tr>";
  }).join("");
}

initHeader();
renderScenarios();
renderInventory();

for (const id of ["filter-domain", "filter-verdict", "filter-viewport", "filter-search"]) {
  document.getElementById(id).addEventListener("input", () => {
    renderScenarios();
    renderInventory();
  });
}
</script>
</body>
</html>
`;
}

async function main() {
  if (!existsSync(REPORT_PATH)) {
    throw new Error(`未找到动效采集报告：${REPORT_PATH}；请先运行 node scripts/parity/capture-motion.mjs`);
  }
  const report = JSON.parse(await readFile(REPORT_PATH, "utf8"));
  const html = buildHtml(report);
  await writeFile(OUTPUT_HTML, html, "utf8");
  console.log(
    `已生成中文 UI 动效对比页：${path.relative(REPO_ROOT, OUTPUT_HTML)}（${(report.scenarios || []).length} 组采集场景 + ${(report.inventory || []).length} 组全量盘点）`,
  );
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
