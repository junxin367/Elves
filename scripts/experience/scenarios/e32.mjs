// E32：流式输出下大文件、150 项多分区变更列表与 1,500 行多 Hunk Diff 首次打开、关签二次重开与多保活标签隐藏→展开检查（阶段 3.7）。
// 同时导出 4 个共享重负载夹具构造函数，供 fps.mjs 与 watch.mjs 直接复用，避免重复造数据。

import path from "node:path";
import { fileURLToPath } from "node:url";
import { waitForPageCondition } from "../../harness-browser-cdp.mjs";
import { flushPendingBrowserUserDataDirs } from "../../harness-browser-launcher.mjs";
import { makeCheckResult, round1, sleep } from "../probe.mjs";
import {
  DEFAULT_FIXTURES_DIR,
  REPO_ROOT,
  buildHistory,
  clickElement,
  openWorkspaceApp,
  patchThreadBackend,
  readReaderWidth,
  runToggleWidthCycles,
  startRecordedAgyStream,
  switchThreadInApp,
  waitStreamAnswerVisible,
} from "../replay.mjs";

const THREAD_IDS = ["th-conv-rich", "th-tools", "th-queued", "th-approvals"];
export const HEAVY_FIRST_CHANGE_PATH = "src/heavy/engine-001.ts";
const FIRST_CHANGE_PATH = HEAVY_FIRST_CHANGE_PATH;
const HEAVY_CODE_PATH = "src/app.ts";
const HEAVY_MD_PATH = "README.md";
export const HEAVY_CHANGES_BUTTON_SELECTOR =
  '[data-reader-view="changes"] [data-change-repo] section button:not(.session-tools-section-header):not(.session-tools-repo-header)';
const DEFAULT_CHANGES_BUTTON_SELECTOR = HEAVY_CHANGES_BUTTON_SELECTOR;

export const E32_DEFAULT_LIMITS = Object.freeze({
  "E32.maxOffPx": 2,
  "E32.preSlideNodes": 60,
  "E32.changesDomButtons": 70,
  "E32.inactiveLayoutTabs": 0,
  "E32.firstOpenMaxFrameMs": 50,
  "E32.reopenMaxFrameMs": 50,
  "E32.toggleHeavyMaxFrameMs": 50,
  "E32.reopenMissingHighlight": 0,
  "E32.keepAliveScrollDriftPx": 2,
  "E32.keepAliveHeightCollapsePx": 2,
});

/** 构造 150 项多分区（staged / unstaged / untracked）变更列表夹具，首项固定为 src/heavy/engine-001.ts（排在最前的 staged 分区首位）。 */
export function buildHeavyChangesFixture() {
  const files = [
    {
      section: "staged",
      path: FIRST_CHANGE_PATH,
      status: "M",
      additions: 520,
      deletions: 280,
    },
  ];
  for (let i = 2; i <= 45; i += 1) {
    const seq = String(i).padStart(3, "0");
    files.push({
      section: "staged",
      path: `packages/elves-ui/src/components/panel-${seq}.tsx`,
      status: i % 6 === 0 ? "A" : "M",
      additions: 12 + (i % 40),
      deletions: i % 15,
    });
  }
  for (let i = 1; i <= 75; i += 1) {
    const seq = String(i).padStart(3, "0");
    files.push({
      section: "unstaged",
      path: `src/heavy/module-${seq}.ts`,
      status: i % 9 === 0 ? "D" : "M",
      additions: (i * 7) % 90,
      deletions: (i * 5) % 45,
    });
  }
  for (let i = 1; i <= 30; i += 1) {
    const seq = String(i).padStart(3, "0");
    files.push({
      section: "untracked",
      path: `docs/architecture/spec-${seq}.md`,
      status: "?",
      additions: 48 + (i % 25),
      deletions: 0,
    });
  }
  return {
    revision: "e32-heavy-changes-150",
    truncated: false,
    git: { branch: "main", dirty: true },
    files,
  };
}

/** 构造 1,500+ 行合法多 Hunk TypeScript Unified Diff 夹具，供 @pierre/diffs 解析与语法着色。 */
export function buildHeavyDiffFixture(filePath = FIRST_CHANGE_PATH) {
  const lines = [`diff --git a/${filePath} b/${filePath}`, "index 1122334..99aabb0 100644", `--- a/${filePath}`, `+++ b/${filePath}`];
  const hunkCount = 15;
  let oldCursor = 1;
  let newCursor = 1;
  for (let h = 0; h < hunkCount; h += 1) {
    const body = [];
    let oldCount = 0;
    let newCount = 0;
    const pushCtx = text => {
      body.push(` ${text}`);
      oldCount += 1;
      newCount += 1;
    };
    const pushDel = text => {
      body.push(`-${text}`);
      oldCount += 1;
    };
    const pushAdd = text => {
      body.push(`+${text}`);
      newCount += 1;
    };

    pushCtx(`export interface StageFrameMetric${h} {`);
    pushCtx(`  readonly index: number;`);
    pushCtx(`  readonly label: string;`);
    pushCtx(`}`);
    for (let row = 0; row < 24; row += 1) {
      const id = h * 100 + row;
      pushCtx(`export function computeWindowBudget_${id}(widthPx: number, overscan: number): number {`);
      pushDel(`  const legacyLimit = Math.max(12, widthPx * 0.5) + ${row};`);
      pushAdd(`  const tunedLimit = Math.max(16, Math.round(widthPx * 0.75)) + overscan * ${row + 1};`);
      pushAdd(`  return tunedLimit > 0 ? tunedLimit : ${id};`);
      pushCtx(`}`);
    }
    lines.push(`@@ -${oldCursor},${oldCount} +${newCursor},${newCount} @@ export function computeWindowBudget_${h * 100}`);
    lines.push(...body);
    oldCursor += oldCount + 12;
    newCursor += newCount + 12;
  }
  return `${lines.join("\n")}\n`;
}

/** 构造 2,000 行 TypeScript 代码文件夹具（> 16 KiB，确保触发分帧与 Shiki 语法高亮）。 */
export function buildHeavyCodeFileFixture() {
  const out = [
    "// 重负载工作区代码预览夹具（2,000 行 TypeScript）",
    "export interface ReaderBenchmarkRecord {",
    "  readonly id: string;",
    "  readonly frameMs: number;",
    "  readonly active: boolean;",
    "  readonly tags: readonly string[];",
    "}",
    "",
  ];
  let idx = 1;
  while (out.length < 2000) {
    out.push(
      `export function evaluateReaderSlice_${idx}(input: readonly ReaderBenchmarkRecord[], budgetMs = 16.7): number {`,
      `  const threshold = Math.max(1, budgetMs * ${((idx % 5) + 1).toFixed(1)});`,
      `  let totalScore = 0;`,
      `  for (const item of input) {`,
      `    if (!item.active) continue;`,
      `    const delta = item.frameMs - threshold;`,
      `    totalScore += delta > 0 ? Math.round(delta * 10) : item.tags.length + ${idx};`,
      `  }`,
      `  return totalScore;`,
      `}`,
      "",
    );
    idx += 1;
  }
  return out.slice(0, 2000).join("\n");
}

/** 构造 >= 40 KiB Markdown 文档夹具（触发 WorkerDocument 分页渲染）。 */
export function buildHeavyMarkdownFixture() {
  const blocks = [
    "# 重负载工作区 Markdown 预览基准文档（40 KiB）",
    "",
    "本夹具用于验证流式输出叠加大型 Markdown 文档首次打开、多保活标签隐藏退布局及二次展开 60FPS 稳定性。",
    "",
    "| 阶段 | 目标对象 | 关键指标 | 阈值 |",
    "| --- | --- | --- | --- |",
    "| 首次打开 | 变更列表与代码 Diff | 首帧不阻塞推栏 | <= 50ms |",
    "| 二次重开 | 代码与 Diff 缓存命中 | 首帧零无色白板 | 0 缺失 |",
    "| 隐藏展开 | 多标签保活容器 | 后台零参与布局 | 0 个 |",
    "",
  ];
  let section = 1;
  while (Buffer.byteLength(blocks.join("\n"), "utf8") < 42 * 1024) {
    blocks.push(
      `## 第 ${section} 节：流式渲染与右侧保活协同说明`,
      "",
      `第 ${section} 段详细记录桌面三列网格在推栏动画期间的布局隔离边界：非激活保活槽退出布局树，避免主会话每帧吐字触发后台百行文档重排。`,
      "",
      `- 要点 ${section}.1：面板滑入到位前仅渲染标签栏与加载占位，严格控制新增 DOM 节点数量。`,
      `- 要点 ${section}.2：关签后重新打开同一文件或差异时，直接复用共享分词与差异缓存并同步完成首帧上色。`,
      "",
      "```ts",
      `export const sectionMetric_${section} = { id: "sec-${section}", maxFrameMs: 16.7, keepAliveHidden: true };`,
      "```",
      "",
    );
    section += 1;
  }
  return blocks.join("\n");
}

/** watch.mjs 重负载推栏场景的循环续流文本解析：expandWithRecordedCadence 仅兼容 AGY，Codex/Claude 必须返回 null 走原生完整录制防崩溃与尾包掉字。 */
export function resolveWatchLoopText(scenario, instance, longAnswer) {
  const isToggleScenario = scenario === "toggle" || scenario === "toggle-diff" || scenario === "toggle-file";
  return isToggleScenario && instance === "antigravity" ? String(longAnswer || "").repeat(2) : null;
}

export function measureWindowFrameGap(frames, startT, endT) {
  if (!Array.isArray(frames) || frames.length === 0) {
    return { frameCount: 0, maxGapMs: null };
  }
  let frameCount = 0;
  let maxGap = 0;
  for (let i = 0; i < frames.length; i += 1) {
    const t = frames[i]?.t;
    if (typeof t !== "number" || !Number.isFinite(t)) continue;
    if (t >= startT && t <= endT) frameCount += 1;
    if (i > 0) {
      const prevT = frames[i - 1]?.t;
      if (typeof prevT === "number" && Number.isFinite(prevT) && t >= startT && prevT <= endT) {
        const dt = t - prevT;
        if (dt > maxGap) maxGap = dt;
      }
    }
  }
  return { frameCount, maxGapMs: frameCount >= 2 ? round1(maxGap) : null };
}

async function readAnswerCharsOnPage(cdp, answerIds) {
  return cdp.eval(`(() => {
    const scroller = window.__ux?.scroller?.();
    return scroller
      ? ${JSON.stringify(answerIds)}.reduce((sum, id) => {
          const el = scroller.querySelector('[data-row-id="' + id + '"]');
          return el && window.__ux.visible(el) ? sum + el.textContent.length : sum;
        }, 0)
      : 0;
  })()`);
}

export async function waitDiffRenderedLines(cdp, timeoutMs = 8000) {
  await waitForPageCondition(
    cdp,
    `Boolean(document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="diff"] diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length)`,
    { timeoutMs, intervalMs: 25 },
  ).catch(() => {});
  return cdp.eval(
    `document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="diff"] diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0`,
  );
}

export async function waitFilesTreeReady(cdp, timeoutMs = 6000) {
  return waitForPageCondition(
    cdp,
    `Boolean(document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="files"] [role="treeitem"]'))`,
    { timeoutMs, intervalMs: 25 },
  )
    .then(() => true)
    .catch(() => false);
}

export async function waitMarkdownReadyChars(cdp, timeoutMs = 8000) {
  await waitForPageCondition(
    cdp,
    `(() => { const md = document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] .session-files-markdown'); return Boolean(md && window.__ux.visibleTextNoWs(md) >= 100); })()`,
    { timeoutMs, intervalMs: 25 },
  ).catch(() => {});
  return cdp.eval(
    `(() => { const md = document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] .session-files-markdown'); return md ? window.__ux.visibleTextNoWs(md) : 0; })()`,
  );
}

export async function waitClickableChangesButton(cdp, selector = HEAVY_CHANGES_BUTTON_SELECTOR, timeoutMs = 8000) {
  return waitForPageCondition(
    cdp,
    `(() => {
      if (window.__ux.readerWidth() < 260) return false;
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el || !window.__ux.visible(el)) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth + 1;
    })()`,
    { timeoutMs, intervalMs: 25 },
  )
    .then(() => true)
    .catch(() => false);
}

export async function openMenuEntry(cdp, label, { beforeClickItem = null } = {}) {
  const expanded = await cdp.eval(`document.querySelector("#open-session-tools")?.getAttribute("aria-expanded") === "true"`);
  if (!expanded) {
    await clickElement(cdp, ["#open-session-tools", "[data-action='open-session-tools']", "button[aria-label='会话菜单']"]);
  }
  await waitForPageCondition(
    cdp,
    `[...document.querySelectorAll('[role="menuitem"], .session-related-menu-item')].some(el => window.__ux.visible(el) && (el.textContent || "").trim() === ${JSON.stringify(label)})`,
    { timeoutMs: 4000, intervalMs: 25 },
  );
  if (beforeClickItem) await beforeClickItem();
  await clickElement(cdp, ["[role='menuitem']", ".session-related-menu-item"], label, true);
}

export function buildHeavyWorkspaceStatePatch(tid) {
  const heavyChanges = buildHeavyChangesFixture();
  const heavyDiff = buildHeavyDiffFixture(FIRST_CHANGE_PATH);
  const heavyCode = buildHeavyCodeFileFixture();
  const heavyMd = buildHeavyMarkdownFixture();
  return base => ({
    ...patchThreadBackend(tid, "antigravity")(base),
    approvalMode: "none",
    workspaceFiles: {
      ...base.workspaceFiles,
      [HEAVY_CODE_PATH]: heavyCode,
      [HEAVY_MD_PATH]: heavyMd,
    },
    workspaceChanges: heavyChanges,
    workspaceDiffs: {
      [FIRST_CHANGE_PATH]: heavyDiff,
      "*": heavyDiff,
    },
  });
}

async function clickTabByText(cdp, text) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const ready = await cdp.eval(`(() => {
      const items = [...document.querySelectorAll('.workspace-reader [data-reader-tab-id]')];
      const target = items.find(el => (el.textContent || "").includes(${JSON.stringify(text)}));
      const btn = target?.querySelector('button[role="tab"]');
      if (!btn) return false;
      btn.scrollIntoView({ inline: "center", block: "nearest" });
      return true;
    })()`);
    if (!ready) throw new Error(`未找到目标标签：${text}`);
    await sleep(40);
    await clickElement(cdp, ['.workspace-reader [data-reader-tab-id] button[role="tab"]'], text, false);
    const selected = await waitForPageCondition(
      cdp,
      `(() => {
        const items = [...document.querySelectorAll('.workspace-reader [data-reader-tab-id]')];
        const target = items.find(el => (el.textContent || "").includes(${JSON.stringify(text)}));
        return target?.querySelector('button[role="tab"]')?.getAttribute('aria-selected') === 'true';
      })()`,
      { timeoutMs: 400, intervalMs: 25 },
    )
      .then(() => true)
      .catch(() => false);
    if (selected) return;
  }
}

async function closeTabByKind(cdp, kind) {
  const closed = await cdp.eval(`(() => {
    const target = document.querySelector('.workspace-reader [data-reader-tab-kind=' + ${JSON.stringify(kind)} + ']');
    const btn = target?.querySelector('button[aria-label^="关闭"]');
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  if (closed) await sleep(120);
  return closed;
}

async function closeTabByPredicate(cdp, matchSubstring) {
  const closed = await cdp.eval(`(() => {
    const items = [...document.querySelectorAll('.workspace-reader [data-reader-tab-id]')];
    const target = items.find(el => (el.textContent || "").includes(${JSON.stringify(matchSubstring)}));
    if (!target) return false;
    const btn = target.querySelector('button[aria-label^="关闭"]');
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  if (closed) await sleep(120);
  return closed;
}

async function closeAllReaderTabs(cdp) {
  for (let i = 0; i < 12; i += 1) {
    const clicked = await cdp.eval(`(() => {
      const btn = document.querySelector('.workspace-reader [data-reader-tab-id] button[aria-label^="关闭"]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    if (!clicked) break;
    await sleep(90);
  }
  await waitForPageCondition(cdp, `window.__ux.readerWidth() <= 5 && document.querySelectorAll('.workspace-reader [data-reader-tab-id]').length === 0`, {
    timeoutMs: 4000,
    intervalMs: 25,
  }).catch(() => {});
  await sleep(160);
}

async function countInactiveLayoutTabs(cdp) {
  return cdp.eval(`(() => {
    const slots = [...document.querySelectorAll('[data-tab-keepalive-tab]')];
    let bad = 0;
    for (const slot of slots) {
      if (slot.getAttribute('data-keepalive-visible') === 'true') continue;
      if (getComputedStyle(slot).display !== 'none') bad += 1;
    }
    return { total: slots.length, bad };
  })()`);
}

export async function openFileFromFilesTree(cdp, filePath) {
  await clickTabByText(cdp, "文件");
  await waitForPageCondition(
    cdp,
    `Boolean(document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="files"] [role="treeitem"]'))`,
    { timeoutMs: 6000, intervalMs: 25 },
  );
  if (filePath.includes("/")) {
    const dirName = filePath.split("/")[0];
    const hasChild = await cdp.eval(`(() => {
      const view = document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="files"]');
      if (!view) return false;
      return [...view.querySelectorAll('[role="treeitem"]')].some(el => (el.getAttribute('title') || el.textContent || '').includes(${JSON.stringify(filePath)}));
    })()`);
    if (!hasChild) {
      await clickElement(cdp, ['[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="files"] [role="treeitem"]'], dirName, false);
      await waitForPageCondition(
        cdp,
        `(() => {
          const view = document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="files"]');
          return Boolean(view && [...view.querySelectorAll('[role="treeitem"]')].some(el => (el.getAttribute('title') || el.textContent || '').includes(${JSON.stringify(filePath)})));
        })()`,
        { timeoutMs: 6000, intervalMs: 25 },
      );
    }
  }
  const baseName = filePath.split("/").pop() || filePath;
  await waitForPageCondition(
    cdp,
    `(() => {
      const view = document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="files"]');
      if (!view) return false;
      return [...view.querySelectorAll('[role="treeitem"]')].some(el => window.__ux.visible(el) && (el.textContent || '').includes(${JSON.stringify(baseName)}));
    })()`,
    { timeoutMs: 6000, intervalMs: 25 },
  );
  await sleep(30);
  await clickElement(cdp, ['[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="files"] [role="treeitem"]'], baseName, false);
}

export async function runE32({ assetRoot, fixturesDir = DEFAULT_FIXTURES_DIR, limits = {}, forceUnmeasured = false, selectorOverride } = {}) {
  const limMaxOffPx = limits["E32.maxOffPx"] ?? E32_DEFAULT_LIMITS["E32.maxOffPx"];
  const limPreSlideNodes = limits["E32.preSlideNodes"] ?? E32_DEFAULT_LIMITS["E32.preSlideNodes"];
  const limChangesDomButtons = limits["E32.changesDomButtons"] ?? E32_DEFAULT_LIMITS["E32.changesDomButtons"];
  const limInactiveLayoutTabs = limits["E32.inactiveLayoutTabs"] ?? E32_DEFAULT_LIMITS["E32.inactiveLayoutTabs"];
  const limFirstOpenMaxFrameMs = limits["E32.firstOpenMaxFrameMs"] ?? E32_DEFAULT_LIMITS["E32.firstOpenMaxFrameMs"];
  const limReopenMaxFrameMs = limits["E32.reopenMaxFrameMs"] ?? E32_DEFAULT_LIMITS["E32.reopenMaxFrameMs"];
  const limToggleHeavyMaxFrameMs = limits["E32.toggleHeavyMaxFrameMs"] ?? E32_DEFAULT_LIMITS["E32.toggleHeavyMaxFrameMs"];
  const limReopenMissingHighlight = limits["E32.reopenMissingHighlight"] ?? E32_DEFAULT_LIMITS["E32.reopenMissingHighlight"];
  const limKeepAliveScrollDriftPx = limits["E32.keepAliveScrollDriftPx"] ?? E32_DEFAULT_LIMITS["E32.keepAliveScrollDriftPx"];
  const limKeepAliveHeightCollapsePx = limits["E32.keepAliveHeightCollapsePx"] ?? E32_DEFAULT_LIMITS["E32.keepAliveHeightCollapsePx"];

  if (forceUnmeasured) {
    return [
      makeCheckResult({
        id: "E32",
        target: "heavy-reader-stream",
        device: "电脑",
        passed: false,
        unmeasuredReasons: ["强制触发未测前置条件（forceUnmeasured=true）"],
        preconditions: { forceUnmeasured: true },
        rerunCmd: "npm run experience:check -- --only E32",
      }),
    ];
  }

  const changesBtnSelector = selectorOverride || DEFAULT_CHANGES_BUTTON_SELECTOR;
  const tid = THREAD_IDS[0];
  const historyMap = Object.fromEntries(THREAD_IDS.map((id, idx) => [id, buildHistory(18, { prefix: `e32p${idx}` })]));

  const app = await openWorkspaceApp({
    assetRoot,
    history: historyMap,
    startThread: tid,
    mobile: false,
    desktop: true,
    width: 1440,
    height: 1000,
    cpu: 1,
    patchState: buildHeavyWorkspaceStatePatch(tid),
  });

  let stream = null;
  try {
    const { cdp, mock } = app;
    for (const id of [...THREAD_IDS.slice(1), tid]) {
      await switchThreadInApp(cdp, id, 200);
    }

    stream = startRecordedAgyStream({ fixturesDir, mock, threadId: tid, baseHistory: historyMap[tid], repeats: 8 });
    await stream.textStarted;
    await waitStreamAnswerVisible(cdp, stream.answerIds);
    await sleep(300);

    const answerBefore = await readAnswerCharsOnPage(cdp, stream.answerIds);

    // 挂载滑入前新增节点统计与重开首帧高亮探针：
    // M4 修复：同时在 DOM/Shadow DOM 变更微任务（MutationObserver）与 window.__ux.watch 双重捕获首帧高亮，
    // 防止快速异步 Worker（2~5ms）在下一帧 rAF 头部到来前补色而掩盖真实的 Frame 2 无色灰白闪烁；
    // 按需连接并及时 disconnect，避免在无关阶段常驻观察整棵 document.body 子树干扰流式主线程帧率。
    await cdp.eval(`(() => {
      window.__e32SlideTl = [];
      window.__e32TrackSlide = false;
      window.__e32HighlightProbe = null;
      let activeShadowMo = null;
      const disconnectHighlightObservers = () => {
        hlMo.disconnect();
        if (activeShadowMo) {
          activeShadowMo.disconnect();
          activeShadowMo = null;
        }
      };
      const tryCaptureHighlight = () => {
        const probe = window.__e32HighlightProbe;
        if (!probe || probe.captured) return;
        if (probe.kind === "file") {
          const view = document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="file"][data-file-path="' + probe.path + '"]');
          const lines = view ? view.querySelectorAll("[data-file-line]") : [];
          if (lines.length > 0) {
            const tokens = view.querySelectorAll('[data-file-line] span[class*="elves-hl-"], [data-file-line] span[style*="color"]').length;
            probe.captured = true;
            probe.lines = lines.length;
            probe.tokens = tokens;
            disconnectHighlightObservers();
          }
        } else if (probe.kind === "diff") {
          const host = document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="diff"] diffs-container');
          const sr = host?.shadowRoot;
          if (sr && !activeShadowMo) {
            activeShadowMo = new MutationObserver(() => tryCaptureHighlight());
            activeShadowMo.observe(sr, { childList: true, subtree: true });
          }
          const lines = sr ? sr.querySelectorAll("[data-line]") : [];
          if (lines.length > 0) {
            const tokens = sr.querySelectorAll('[data-line] span[style*="--diffs-token-"], [data-line] span[style*="--shiki"], [data-line] span[style*="color"], [data-line] span[class*="elves-hl-"]').length;
            probe.captured = true;
            probe.lines = lines.length;
            probe.tokens = tokens;
            disconnectHighlightObservers();
          }
        }
      };
      const slideMo = new MutationObserver(list => {
        if (!window.__e32TrackSlide) return;
        for (const m of list) {
          for (const n of m.addedNodes) {
            if (n.nodeType === 1 && n.closest?.(".workspace-reader") && !n.closest?.("[aria-label='工作区标签页']")) {
              window.__e32SlideTl.push([performance.now(), "m", 1 + n.querySelectorAll("*").length]);
            }
          }
        }
      });
      const hlMo = new MutationObserver(() => tryCaptureHighlight());
      window.__e32SetTrackSlide = active => {
        window.__e32TrackSlide = Boolean(active);
        slideMo.disconnect();
        if (window.__e32TrackSlide) {
          const root = document.querySelector(".workspace-reader") || document.body;
          slideMo.observe(root, { childList: true, subtree: true });
        }
      };
      window.__e32ArmHighlightProbe = (kind, targetPath) => {
        disconnectHighlightObservers();
        window.__e32HighlightProbe = { kind, path: targetPath, captured: false, lines: 0, tokens: 0 };
        const root = document.querySelector(".workspace-reader-view") || document.querySelector(".workspace-reader") || document.body;
        hlMo.observe(root, { childList: true, subtree: true });
        tryCaptureHighlight();
      };
      window.__ux.watch = () => {
        if (window.__e32TrackSlide) {
          window.__e32SlideTl.push([performance.now(), "w", window.__ux.readerWidth()]);
        }
        if (window.__e32HighlightProbe && !window.__e32HighlightProbe.captured) {
          tryCaptureHighlight();
        }
        return null;
      };
      return 1;
    })()`);

    // 阶段 3.7：不传 answerIds 以关闭 probe.mjs 逐帧 sampleTurn 的全正文 getComputedStyle/innerText 扫描，
    // 避免探针自身高频 DOM 读取干扰真实帧间隔，同时保留逐帧 off / contentShown / watch() 采样并在各阶段边界核验正文增长。
    await cdp.eval(`window.__ux.start({ light: false, answerIds: [] }); 1`);
    await sleep(100);

    // ======================== 阶段 1：首次打开（变更列表 150 项 → Diff 1,500 行 → 代码 2,000 行 → MD 40 KiB） ========================
    const phase1Start = await cdp.eval("performance.now()");
    const widthBeforeFirstOpen = await readReaderWidth(cdp);
    await openMenuEntry(cdp, "变更", {
      beforeClickItem: async () => {
        await cdp.eval("window.__e32SlideTl.length = 0; window.__e32SetTrackSlide(true); 1");
        await sleep(32);
      },
    });
    const firstChangesClickable = await waitClickableChangesButton(cdp, changesBtnSelector);
    await sleep(320);
    await cdp.eval("window.__e32SetTrackSlide(false); 1");
    const widthAfterFirstOpen = await readReaderWidth(cdp);
    const slideTl = await cdp.eval("window.__e32SlideTl");
    const changesDomButtons = await cdp.eval(`document.querySelectorAll(${JSON.stringify(changesBtnSelector)}).length`);

    // 点击变更首项打开 1,500 行 Diff
    let firstDiffLines = 0;
    if (firstChangesClickable && changesDomButtons > 0) {
      await clickElement(cdp, [changesBtnSelector]);
      firstDiffLines = await waitDiffRenderedLines(cdp);
      await sleep(220);
    }

    // 打开文件树 → 2,000 行 TS 代码文件（等待首轮高亮完成以温热缓存）
    await openMenuEntry(cdp, "文件");
    await waitFilesTreeReady(cdp);
    await openFileFromFilesTree(cdp, HEAVY_CODE_PATH);
    await waitForPageCondition(
      cdp,
      `(() => {
        const view = document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="file"][data-file-path="${HEAVY_CODE_PATH}"]');
        return Boolean(view && view.querySelectorAll('[data-file-line]').length > 0 && view.querySelectorAll('[data-file-line] span[class*="elves-hl-"]').length > 0);
      })()`,
      { timeoutMs: 8000, intervalMs: 25 },
    ).catch(() => {});
    await sleep(180);
    const firstCodeLines = await cdp.eval(
      `document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="file"][data-file-path="${HEAVY_CODE_PATH}"]')?.querySelectorAll('[data-file-line]').length ?? 0`,
    );

    // 打开 40 KiB Markdown 文件
    await openFileFromFilesTree(cdp, HEAVY_MD_PATH);
    const firstMdChars = await waitMarkdownReadyChars(cdp);
    await sleep(160);
    const phase1End = await cdp.eval("performance.now()");
    const answerAfterPhase1 = await readAnswerCharsOnPage(cdp, stream.answerIds);

    // ======================== 阶段 2：关签二次重开（保留变更面板开 + 关闭全部标签后再重开） ========================
    await closeTabByKind(cdp, "diff");
    await closeTabByPredicate(cdp, "app.ts");
    await sleep(160);

    const phase2Start = await cdp.eval("performance.now()");

    const armHighlightProbe = (kind, targetPath) => cdp.eval(`window.__e32ArmHighlightProbe(${JSON.stringify(kind)}, ${JSON.stringify(targetPath)}); 1`);

    // 2a) 保持变更列表使面板开启，二次打开同一 1,500 行 Diff 并采集首帧高亮
    await clickTabByText(cdp, "变更");
    const tab2aReady = await waitClickableChangesButton(cdp, changesBtnSelector);
    await armHighlightProbe("diff", FIRST_CHANGE_PATH);
    if (tab2aReady && changesDomButtons > 0) {
      await clickElement(cdp, [changesBtnSelector]);
      await waitForPageCondition(cdp, `Boolean(window.__e32HighlightProbe?.captured)`, { timeoutMs: 8000, intervalMs: 16 }).catch(() => {});
      await sleep(220);
    }
    const reopenDiffProbe = await cdp.eval("window.__e32HighlightProbe");

    // 2b) 保持面板开启，二次打开同一 2,000 行代码文件并采集首帧高亮
    await armHighlightProbe("file", HEAVY_CODE_PATH);
    await openFileFromFilesTree(cdp, HEAVY_CODE_PATH);
    await waitForPageCondition(cdp, `Boolean(window.__e32HighlightProbe?.captured)`, { timeoutMs: 8000, intervalMs: 16 }).catch(() => {});
    await sleep(220);
    const reopenCodeProbe = await cdp.eval("window.__e32HighlightProbe");

    // 2b+) M1/M5 校验：变更列表滚动至中下部（scrollTop=900）后切走使其 display:none ≥340ms 再切回，核验虚拟总高不塌缩、scrollTop 零漂移、首见行不跳项
    const sampleChangesScroll = () =>
      cdp.eval(`(() => {
        const view = document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="changes"]');
        const scroller = view?.querySelector('[data-reader-scroll], .overflow-y-auto, .overflow-auto');
        const listBox = scroller?.querySelector(':scope > div[style*="height"]');
        const rect = scroller?.getBoundingClientRect();
        let topItemText = "";
        if (view && rect) {
          const btns = [...view.querySelectorAll('[data-change-repo] section button:not(.session-tools-section-header):not(.session-tools-repo-header)')];
          const hit = btns.find(b => b.getBoundingClientRect().bottom > rect.top + 4 && b.getBoundingClientRect().top < rect.bottom);
          topItemText = (hit?.textContent || "").trim().slice(0, 60);
        }
        return {
          scrollTop: Math.round(scroller?.scrollTop ?? 0),
          totalH: Math.round(parseFloat(listBox?.style?.height || "0") || scroller?.scrollHeight || 0),
          topItemText,
        };
      })()`);
    await clickTabByText(cdp, "变更");
    await waitClickableChangesButton(cdp, changesBtnSelector);
    await cdp.eval(`(() => {
      const scroller = document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="changes"]')?.querySelector('[data-reader-scroll], .overflow-y-auto, .overflow-auto');
      if (scroller) scroller.scrollTop = 900;
      return 1;
    })()`);
    await sleep(120);
    const changesScrollBefore = await sampleChangesScroll();
    await clickTabByText(cdp, "app.ts");
    await sleep(360);
    await clickTabByText(cdp, "变更");
    await waitClickableChangesButton(cdp, changesBtnSelector);
    await sleep(220);
    const changesScrollAfter = await sampleChangesScroll();
    const changesScrollDriftPx = Math.abs((changesScrollAfter?.scrollTop ?? 0) - (changesScrollBefore?.scrollTop ?? 0));
    const changesTotalHCollapsePx = Math.abs((changesScrollAfter?.totalH ?? 0) - (changesScrollBefore?.totalH ?? 0));
    const changesTopItemMatched = Boolean(changesScrollBefore?.topItemText && changesScrollBefore.topItemText === changesScrollAfter?.topItemText);

    // 2b++）阶段 3.7 [MUST-7]：代码文件开启「换行」滚至中段后切走 display:none ≥360ms 再切回，校验折行行高不塌缩、scrollTop 零漂移、首见行号一致
    const sampleCodeWrapScroll = () =>
      cdp.eval(`(() => {
        const view = document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="file"][data-file-path="${HEAVY_CODE_PATH}"]');
        const scroller = view?.querySelector('.overflow-auto, .overflow-y-auto');
        const rect = scroller?.getBoundingClientRect();
        let firstLineNum = 0;
        if (view && rect) {
          const rows = [...view.querySelectorAll('[data-file-line]')];
          const hit = rows.find(r => r.getBoundingClientRect().bottom > rect.top + 4 && r.getBoundingClientRect().top < rect.bottom);
          firstLineNum = Number(hit?.getAttribute('data-file-line') || 0);
        }
        return { scrollTop: Math.round(scroller?.scrollTop ?? 0), firstLineNum };
      })()`);
    await clickTabByText(cdp, "app.ts");
    const wrapEnabled = await cdp.eval(`(() => {
      const view = document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="file"][data-file-path="${HEAVY_CODE_PATH}"]');
      const btn = [...(view?.querySelectorAll('button[aria-pressed]') ?? [])].find(b => (b.textContent || '').trim() === '换行');
      if (!btn) return false;
      if (btn.getAttribute('aria-pressed') !== 'true') btn.click();
      return true;
    })()`);
    await sleep(160);
    const wrapPressed = await cdp.eval(`(() => {
      const view = document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="file"][data-file-path="${HEAVY_CODE_PATH}"]');
      const btn = [...(view?.querySelectorAll('button[aria-pressed]') ?? [])].find(b => (b.textContent || '').trim() === '换行');
      return btn?.getAttribute('aria-pressed') === 'true';
    })()`);
    await cdp.eval(`(() => {
      const scroller = document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="file"][data-file-path="${HEAVY_CODE_PATH}"]')?.querySelector('.overflow-auto, .overflow-y-auto');
      if (scroller) scroller.scrollTop = 1800;
      return 1;
    })()`);
    await sleep(140);
    const codeWrapScrollBefore = await sampleCodeWrapScroll();
    await clickTabByText(cdp, "变更");
    await sleep(360);
    await clickTabByText(cdp, "app.ts");
    await sleep(220);
    const codeWrapScrollAfter = await sampleCodeWrapScroll();
    const codeWrapScrollDriftPx = Math.abs((codeWrapScrollAfter?.scrollTop ?? 0) - (codeWrapScrollBefore?.scrollTop ?? 0));
    const codeWrapTopLineMatched = Boolean(codeWrapScrollBefore?.firstLineNum > 1 && codeWrapScrollBefore.firstLineNum === codeWrapScrollAfter?.firstLineNum);

    // 2c) 关闭全部标签后再点开（重建 4 个重型保活标签：changes + diff + code + md），同步检验全关重开 Diff/代码首帧高亮与全部就绪前置
    await closeAllReaderTabs(cdp);
    await openMenuEntry(cdp, "变更");
    const reopenChangesClickable = await waitClickableChangesButton(cdp, changesBtnSelector);
    await sleep(220);
    let reopenAllDiffLines = 0;
    let reopenAllDiffProbe = null;
    if (reopenChangesClickable) {
      await armHighlightProbe("diff", FIRST_CHANGE_PATH);
      await clickElement(cdp, [changesBtnSelector]);
      reopenAllDiffLines = await waitDiffRenderedLines(cdp);
      await waitForPageCondition(cdp, `Boolean(window.__e32HighlightProbe?.captured)`, { timeoutMs: 8000, intervalMs: 16 }).catch(() => {});
      reopenAllDiffProbe = await cdp.eval("window.__e32HighlightProbe");
    }
    await openMenuEntry(cdp, "文件");
    await waitFilesTreeReady(cdp);
    await armHighlightProbe("file", HEAVY_CODE_PATH);
    await openFileFromFilesTree(cdp, HEAVY_CODE_PATH);
    await waitForPageCondition(cdp, `Boolean(window.__e32HighlightProbe?.captured)`, { timeoutMs: 8000, intervalMs: 16 }).catch(() => {});
    const reopenAllCodeLines = await cdp.eval(
      `document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="file"][data-file-path="${HEAVY_CODE_PATH}"]')?.querySelectorAll('[data-file-line]').length ?? 0`,
    );
    const reopenAllCodeProbe = await cdp.eval("window.__e32HighlightProbe");
    await sleep(100);
    await openFileFromFilesTree(cdp, HEAVY_MD_PATH);
    const reopenAllMdChars = await waitMarkdownReadyChars(cdp, 6000);
    await closeTabByKind(cdp, "files");
    await sleep(160);
    const phase2End = await cdp.eval("performance.now()");
    const answerAfterPhase2 = await readAnswerCharsOnPage(cdp, stream.answerIds);

    // ======================== 阶段 3：4 个重型保活标签（changes + diff + code + md）隐藏 → 展开 × 2 轮 ========================
    const layoutBeforeToggle = await countInactiveLayoutTabs(cdp);
    const phase3Start = await cdp.eval("performance.now()");
    const toggleTransitions = await runToggleWidthCycles(cdp, { cycles: 2, waitMs: 550 });
    const phase3End = await cdp.eval("performance.now()");
    const layoutAfterToggle = await countInactiveLayoutTabs(cdp);

    const answerAfter = await readAnswerCharsOnPage(cdp, stream.answerIds);
    const data = await cdp.eval("window.__ux.stop()");

    // 解析滑入前新增节点数与全程离底/正文增长指标
    const widthSamples = [];
    const mutationSamples = [];
    for (const sample of slideTl) {
      if (sample[1] === "w") widthSamples.push(sample);
      else if (sample[1] === "m") mutationSamples.push(sample);
    }
    const startWidth = widthSamples[0]?.[2] ?? widthBeforeFirstOpen;
    const finalWidth = widthSamples.at(-1)?.[2] ?? widthAfterFirstOpen;
    let preSlideNodes = 0;
    if (finalWidth > startWidth) {
      let settledAt = Infinity;
      for (let i = widthSamples.length - 1; i >= 0; i -= 1) {
        if (widthSamples[i][2] !== finalWidth) break;
        settledAt = widthSamples[i][0];
      }
      const moveStart = widthSamples.find(s => s[2] !== startWidth)?.[0] ?? Infinity;
      const slideWindowStart = Math.min(mutationSamples[0]?.[0] ?? Infinity, moveStart);
      for (const m of mutationSamples) {
        if (m[0] >= slideWindowStart && m[0] < settledAt) preSlideNodes += m[2];
      }
    }

    const answerSamples = [answerBefore, answerAfterPhase1, answerAfterPhase2, answerAfter].filter(v => typeof v === "number" && Number.isFinite(v));
    let minAnswer = answerSamples.length > 0 ? Math.min(...answerSamples) : answerBefore;
    let maxAnswer = answerSamples.length > 0 ? Math.max(...answerSamples) : answerAfter;
    let missingPaneFrames = 0;
    let maxOffRaw = -1;
    for (const frame of data.frames) {
      const validOff = typeof frame.off === "number" && Number.isFinite(frame.off);
      if (!frame.contentShown || !validOff) {
        missingPaneFrames += 1;
      } else if (frame.off > maxOffRaw) {
        maxOffRaw = frame.off;
      }
    }
    const phase1AnswerDelta = Math.max(0, answerAfterPhase1 - answerBefore);
    const phase2AnswerDelta = Math.max(0, answerAfterPhase2 - answerAfterPhase1);
    const phase3AnswerDelta = Math.max(0, answerAfter - answerAfterPhase2);
    const answerDelta = Math.max(0, maxAnswer - minAnswer);
    const maxOffPx = maxOffRaw >= 0 ? round1(maxOffRaw) : 999;

    const inactiveLayoutTabs = Math.max(layoutBeforeToggle.bad, layoutAfterToggle.bad);
    const phase1Gap = measureWindowFrameGap(data.frames, phase1Start, phase1End);
    const phase2Gap = measureWindowFrameGap(data.frames, phase2Start, phase2End);
    const phase3Gap = measureWindowFrameGap(data.frames, phase3Start, phase3End);
    const firstOpenMaxFrameMs = phase1Gap.maxGapMs;
    const reopenMaxFrameMs = phase2Gap.maxGapMs;
    const toggleHeavyMaxFrameMs = phase3Gap.maxGapMs;

    let reopenMissingHighlight = 0;
    if (reopenDiffProbe?.captured && reopenDiffProbe.tokens <= 0) reopenMissingHighlight += 1;
    if (reopenCodeProbe?.captured && reopenCodeProbe.tokens <= 0) reopenMissingHighlight += 1;
    if (reopenAllDiffProbe?.captured && reopenAllDiffProbe.tokens <= 0) reopenMissingHighlight += 1;
    if (reopenAllCodeProbe?.captured && reopenAllCodeProbe.tokens <= 0) reopenMissingHighlight += 1;

    const reasons = [];
    if (phase1Gap.frameCount < 2 || phase2Gap.frameCount < 2 || phase3Gap.frameCount < 2) {
      reasons.push(`帧探针在阶段窗口内采样不足（阶段 1/2/3 帧数 ${phase1Gap.frameCount}/${phase2Gap.frameCount}/${phase3Gap.frameCount}，要求各 >= 2）`);
    }
    if (widthSamples.length < 2 || mutationSamples.length < 1) {
      reasons.push(`滑入观测器 __e32SlideTl 采样不足（宽度样本 ${widthSamples.length} 条要求 >= 2，节点变更样本 ${mutationSamples.length} 条要求 >= 1）`);
    }
    if (answerDelta <= 50 || phase1AnswerDelta <= 0 || phase2AnswerDelta <= 0 || phase3AnswerDelta <= 0) {
      reasons.push(
        `流式正文字符增长不足（总增 ${answerDelta} 字，阶段 1/2/3 增量 ${phase1AnswerDelta}/${phase2AnswerDelta}/${phase3AnswerDelta}，要求总增 > 50 且各阶段均 > 0）`,
      );
    }
    if (changesDomButtons < 1) {
      reasons.push(`变更列表未渲染出条目（选择器=${changesBtnSelector}，数量=${changesDomButtons}）`);
    }
    if ((changesScrollBefore?.scrollTop ?? 0) < 700 || (changesScrollBefore?.totalH ?? 0) < 4000 || !changesScrollBefore?.topItemText) {
      reasons.push(`变更列表非零滚动前置未就绪（scrollTop=${changesScrollBefore?.scrollTop ?? 0}, totalH=${changesScrollBefore?.totalH ?? 0}）`);
    }
    if (!wrapEnabled || !wrapPressed || (codeWrapScrollBefore?.scrollTop ?? 0) < 700 || (codeWrapScrollBefore?.firstLineNum ?? 0) <= 1) {
      reasons.push(
        `换行代码文件滚动前置未就绪（wrapEnabled=${wrapEnabled}, wrapPressed=${wrapPressed}, scrollTop=${codeWrapScrollBefore?.scrollTop ?? 0}, firstLine=${codeWrapScrollBefore?.firstLineNum ?? 0}）`,
      );
    }
    if (firstDiffLines < 1 || !reopenDiffProbe?.captured || reopenDiffProbe.lines < 1 || reopenAllDiffLines < 1 || !reopenAllDiffProbe?.captured) {
      reasons.push(
        `Diff Shadow DOM 内未渲染出差异代码行（首次 ${firstDiffLines} 行，2a 重开 ${reopenDiffProbe?.lines ?? 0} 行，2c 全关重开 ${reopenAllDiffLines} 行）`,
      );
    }
    if (firstCodeLines < 1 || !reopenCodeProbe?.captured || reopenCodeProbe.lines < 1 || reopenAllCodeLines < 1 || !reopenAllCodeProbe?.captured) {
      reasons.push(`代码文件未渲染出正文行（首次 ${firstCodeLines} 行，2b 重开 ${reopenCodeProbe?.lines ?? 0} 行，2c 全关重开 ${reopenAllCodeLines} 行）`);
    }
    if (firstMdChars < 100 || reopenAllMdChars < 100) {
      reasons.push(`40 KiB Markdown 文件未渲染出正文（首次可见字符 ${firstMdChars}，2c 全关重开可见字符 ${reopenAllMdChars}）`);
    }
    const failedToggleSteps = toggleTransitions.filter(step => !step.changed);
    if (!(widthBeforeFirstOpen <= 5 && widthAfterFirstOpen > 50) || failedToggleSteps.length > 0) {
      reasons.push(
        `面板开关宽度未发生有效变化（首开 ${widthBeforeFirstOpen}→${widthAfterFirstOpen}，开关失败 ${failedToggleSteps.map(s => `${s.action}:${s.beforeW}→${s.afterW}`).join("，") || "无"}）`,
      );
    }
    if (layoutBeforeToggle.total < 4) {
      reasons.push(`多标签保活数量不足（仅 ${layoutBeforeToggle.total} 个，要求 >= 4）`);
    }

    const passed =
      reasons.length === 0 &&
      missingPaneFrames === 0 &&
      maxOffPx <= limMaxOffPx &&
      preSlideNodes <= limPreSlideNodes &&
      changesDomButtons <= limChangesDomButtons &&
      inactiveLayoutTabs <= limInactiveLayoutTabs &&
      firstOpenMaxFrameMs !== null &&
      firstOpenMaxFrameMs <= limFirstOpenMaxFrameMs &&
      reopenMaxFrameMs !== null &&
      reopenMaxFrameMs <= limReopenMaxFrameMs &&
      toggleHeavyMaxFrameMs !== null &&
      toggleHeavyMaxFrameMs <= limToggleHeavyMaxFrameMs &&
      reopenMissingHighlight <= limReopenMissingHighlight &&
      changesScrollDriftPx <= limKeepAliveScrollDriftPx &&
      changesTotalHCollapsePx <= limKeepAliveHeightCollapsePx &&
      changesTopItemMatched &&
      codeWrapScrollDriftPx <= limKeepAliveScrollDriftPx &&
      codeWrapTopLineMatched;

    return [
      makeCheckResult({
        id: "E32",
        target: "heavy-reader-stream",
        device: "电脑",
        passed,
        errors: data.errors,
        unmeasuredReasons: reasons,
        preconditions: {
          answerDelta,
          phaseAnswerDeltas: [phase1AnswerDelta, phase2AnswerDelta, phase3AnswerDelta],
          widthFirstOpen: `${widthBeforeFirstOpen}→${widthAfterFirstOpen}`,
          firstDiffLines,
          reopenDiffLines: reopenDiffProbe?.lines ?? 0,
          reopenDiffTokens: reopenDiffProbe?.tokens ?? 0,
          reopenAllDiffLines,
          reopenAllDiffTokens: reopenAllDiffProbe?.tokens ?? 0,
          firstCodeLines,
          reopenCodeLines: reopenCodeProbe?.lines ?? 0,
          reopenCodeTokens: reopenCodeProbe?.tokens ?? 0,
          reopenAllCodeLines,
          reopenAllCodeTokens: reopenAllCodeProbe?.tokens ?? 0,
          firstMdChars,
          reopenAllMdChars,
          keepAliveTabsCount: layoutBeforeToggle.total,
          changesScrollBefore,
          changesScrollAfter,
          codeWrapScrollBefore,
          codeWrapScrollAfter,
          toggleTransitions,
        },
        value: {
          maxOffPx,
          missingPaneFrames,
          preSlideNodes,
          changesDomButtons,
          inactiveLayoutTabs,
          firstOpenMaxFrameMs,
          reopenMaxFrameMs,
          toggleHeavyMaxFrameMs,
          reopenMissingHighlight,
          changesScrollDriftPx,
          changesTotalHCollapsePx,
          changesTopItemMatched,
          codeWrapScrollDriftPx,
          codeWrapTopLineMatched,
        },
        limit: {
          maxOffPx: limMaxOffPx,
          preSlideNodes: limPreSlideNodes,
          changesDomButtons: limChangesDomButtons,
          inactiveLayoutTabs: limInactiveLayoutTabs,
          firstOpenMaxFrameMs: limFirstOpenMaxFrameMs,
          reopenMaxFrameMs: limReopenMaxFrameMs,
          toggleHeavyMaxFrameMs: limToggleHeavyMaxFrameMs,
          reopenMissingHighlight: limReopenMissingHighlight,
          keepAliveScrollDriftPx: limKeepAliveScrollDriftPx,
          keepAliveHeightCollapsePx: limKeepAliveHeightCollapsePx,
        },
        summary:
          `离底 ${maxOffPx}px（≤${limMaxOffPx}），滑前节点 ${preSlideNodes}（≤${limPreSlideNodes}），变更按钮 ${changesDomButtons}（≤${limChangesDomButtons}），` +
          `后台未退布局 ${inactiveLayoutTabs}（≤${limInactiveLayoutTabs}），变更/换行代码切回漂移 ${changesScrollDriftPx}/${codeWrapScrollDriftPx}px（≤${limKeepAliveScrollDriftPx}，塌缩 ${changesTotalHCollapsePx}px≤${limKeepAliveHeightCollapsePx}，首行一致=${changesTopItemMatched}/${codeWrapTopLineMatched}），` +
          `首开/重开/重载开关最大帧 ${firstOpenMaxFrameMs}/${reopenMaxFrameMs}/${toggleHeavyMaxFrameMs}ms（≤${limFirstOpenMaxFrameMs}/${limReopenMaxFrameMs}/${limToggleHeavyMaxFrameMs}ms），` +
          `重开丢高亮 ${reopenMissingHighlight}（≤${limReopenMissingHighlight}）`,
        rerunCmd: "npm run experience:check -- --only E32",
      }),
    ];
  } finally {
    stream?.stop();
    await app.close();
  }
}

async function runCli(argv = process.argv.slice(2)) {
  const get = name => {
    const idx = argv.indexOf(`--${name}`);
    return idx >= 0 ? argv[idx + 1] : null;
  };
  const assetRoot = get("assets") ? path.resolve(get("assets")) : path.join(REPO_ROOT, "assets", "harness");
  const fixturesDir = get("fixtures") ? path.resolve(get("fixtures")) : DEFAULT_FIXTURES_DIR;
  const forceUnmeasured = argv.includes("--force-unmeasured") && get("force-unmeasured") !== "false" && get("force-unmeasured") !== "0";
  const selectorOverride = get("selector") || undefined;

  let results = [];
  try {
    results = await runE32({ assetRoot, fixturesDir, forceUnmeasured, selectorOverride });
  } finally {
    await flushPendingBrowserUserDataDirs({ waitRetry: true });
  }
  const r = results[0];
  const statusText = r.status === "passed" ? "通过" : r.status === "unmeasured" ? "没测到" : "不通过";
  console.log(`${r.id.padEnd(6)} ${r.target.padEnd(24)} ${r.device.padEnd(4)} ${statusText}  ${r.summary}`);
  process.exit(r.status === "passed" ? 0 : r.status === "unmeasured" ? 2 : 1);
}

const isDirectEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectEntry) {
  runCli().catch(async err => {
    console.error(err?.stack || err);
    await flushPendingBrowserUserDataDirs({ waitRetry: true });
    process.exit(2);
  });
}
