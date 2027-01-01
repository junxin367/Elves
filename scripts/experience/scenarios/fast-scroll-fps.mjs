// 阶段 4（4-1 / UI-022 热点 2 & OPT-047）：手机级视口 + CPU 4x 节流下含多个带语言标签闭合代码块（含开启单块折行）的超长会话往返快速滚动帧率、内存增量与首帧高亮缓存检查。
// 三态退出码：0 达标（FPS >= 27、JSHeapUsedSize 增量 <= 30MB、重挂首帧命中 Shiki 着色零灰白回退、单块折行态不丢失）；
// 1 超限（帧率/内存/高亮/折行任一不达标或存在页面异常）；2 没测到（未触发真实虚拟卸载重挂或采样帧不足）。

import path from "node:path";
import { pathToFileURL } from "node:url";
import { waitForPageCondition } from "../../harness-browser-cdp.mjs";
import { frameStats, makeCheckResult, pct, round1, sleep } from "../probe.mjs";
import { DEFAULT_FIXTURES_DIR, REPO_ROOT, clickElement, openWorkspaceApp, runSingleCheckScenarioCli } from "../replay.mjs";

const TARGET_THREAD_ID = "th-conv-rich";
const CODE_LANGUAGES = ["ts", "rust", "json", "css", "python"];

export const FAST_SCROLL_FPS_DEFAULT_LIMITS = Object.freeze({
  "fastScroll.minFps": 27,
  "fastScroll.maxHeapDeltaMb": 30,
  "fastScroll.missingHighlight": 0,
  "fastScroll.lostWrapState": 0,
});

function buildCodeSnippetForTurn(turnIndex, slotIndex) {
  const lang = CODE_LANGUAGES[(turnIndex + slotIndex) % CODE_LANGUAGES.length];
  const tag = `${turnIndex}_${slotIndex}`;
  if (lang === "rust") {
    const lines = [
      `pub struct ScrollWindowMetric_${tag} { pub turn_index: usize, pub frame_budget_us: u64, pub cached_tokens: usize, pub keep_wrapped: bool }`,
    ];
    for (let line = 0; line < 18; line += 1) {
      lines.push(
        `pub fn evaluate_bucket_${tag}_${line}(metric: &ScrollWindowMetric_${tag}, overscan: usize) -> usize { metric.cached_tokens.saturating_add(overscan * ${line + 3}) }`,
      );
    }
    return `\`\`\`rust\n${lines.join("\n")}\n\`\`\``;
  }
  if (lang === "json") {
    const entries = [];
    for (let line = 0; line < 16; line += 1) {
      entries.push(
        `  "metric_${tag}_${line}": { "cached": true, "viewport": "mobile-390x844", "cpuThrottle": 4, "budgetBytes": ${(line + 1) * 4096}, "description": "shared-shiki-lru-verification-entry-${tag}-${line}" }`,
      );
    }
    return `\`\`\`json\n{\n${entries.join(",\n")}\n}\n\`\`\``;
  }
  if (lang === "css") {
    const rules = [];
    for (let line = 0; line < 16; line += 1) {
      rules.push(
        `.virtual-code-row-${tag}-${line} { contain: content; overflow-anchor: none; border-radius: 8px; padding-inline: 12px; background-color: var(--surface); color: var(--fg); }`,
      );
    }
    return `\`\`\`css\n${rules.join("\n")}\n\`\`\``;
  }
  if (lang === "python") {
    const lines = [`def compute_scroll_window_${tag}(rows: list[int], viewport_px: int = 844, cpu_rate: int = 4) -> dict[str, int]:`];
    for (let line = 0; line < 17; line += 1) {
      lines.push(`    step_${line} = max(1, (viewport_px + ${line * 19}) // cpu_rate) + (rows[${line} % len(rows)] if rows else ${turnIndex + line})`);
    }
    lines.push(`    return {"turn": ${turnIndex}, "slot": ${slotIndex}, "total": step_0 + step_8 + step_16}`);
    return `\`\`\`python\n${lines.join("\n")}\n\`\`\``;
  }
  const lines = [
    `export interface SettledHighlightEntry_${tag} { readonly key: string; readonly byteLength: number; readonly highlightedLines: number; readonly preserveSingleBlockWrap: boolean; }`,
  ];
  for (let line = 0; line < 18; line += 1) {
    lines.push(
      `export const computeHighlightSlice_${tag}_${line} = (entry: SettledHighlightEntry_${tag}, scrollTopPx: number): number => Math.max(0, Math.round(scrollTopPx * 0.5) + entry.highlightedLines + ${line * 7});`,
    );
  }
  return `\`\`\`ts\n${lines.join("\n")}\n\`\`\``;
}

/** 构造含 56 轮、112 个带语言标签闭合代码块的超长会话夹具，保证手机级视口下拥有 > 40x 视口高度的大范围虚拟滚动卸载区间。 */
export function buildLongCodeSessionHistory(turnCount = 56) {
  return Array.from({ length: turnCount }, (_, i) => {
    const turnId = `fs-turn-${i}`;
    const snippetA = buildCodeSnippetForTurn(i, 0);
    const snippetB = buildCodeSnippetForTurn(i, 1);
    const answerText = [
      `### 第 ${i + 1} 轮定态代码块缓存与单块折行校验`,
      "",
      `当虚拟列表快速滚出视口再滚回时，定态闭合代码块直接从共享 \`shikiHighlightCache\` 同步恢复分桶着色状态，且不污染单块自动换行开关（轮次序号 \`#${i + 1}\`）。`,
      "",
      snippetA,
      "",
      `- 核验要点 A：重挂首帧绘制前已在布局副作用阶段写入高亮分桶；`,
      `- 核验要点 B：共享 LRU 按估算字节容量淘汰，内存增量严格受控。`,
      "",
      snippetB,
    ].join("\n");
    return {
      id: turnId,
      status: "completed",
      startedAt: 1797400000 + i * 45,
      completedAt: 1797400025 + i * 45,
      durationMs: 25000,
      items: [
        {
          id: `fs-u-${i}`,
          type: "userMessage",
          text: `第 ${i + 1} 次长会话滚动压测：请给出带语法高亮的多语言代码块实现示例并验证折行保持。`,
        },
        {
          id: `fs-a-${i}`,
          type: "agentMessage",
          status: "completed",
          phase: "final_answer",
          text: answerText,
        },
      ],
    };
  });
}

async function readJsHeapUsedBytes(cdp) {
  await cdp.send("HeapProfiler.enable").catch(() => {});
  await cdp.send("HeapProfiler.collectGarbage").catch(() => {});
  await sleep(30);
  const res = await cdp.send("Performance.getMetrics");
  const metric = (res?.metrics ?? []).find(m => m?.name === "JSHeapUsedSize");
  return typeof metric?.value === "number" && Number.isFinite(metric.value) ? metric.value : null;
}

/** 单轮手机级（390×844 + CPU 4x）长会话往返快速滚动测量。 */
export async function measureSingleFastScrollRound({ assetRoot, turnCount = 56 } = {}) {
  const history = buildLongCodeSessionHistory(turnCount);
  const targetRowId = `fs-a-${turnCount - 2}`;
  const app = await openWorkspaceApp({
    assetRoot,
    history: { [TARGET_THREAD_ID]: history },
    startThread: TARGET_THREAD_ID,
    mobile: true,
    desktop: false,
    width: 390,
    height: 844,
    cpu: 1,
  });

  try {
    const { cdp } = app;

    // 1) 脱离 autoFollow 并滚到目标代码块位置，等待目标消息代码块完成首次 Shiki 上色
    const scrollerCenter = await cdp.eval(`(() => {
      const s = document.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"] > [role="log"]');
      if (!s) return null;
      const r = s.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    if (scrollerCenter) {
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: scrollerCenter.x, y: scrollerCenter.y, deltaX: 0, deltaY: -900 });
      await sleep(160);
    }
    await waitForPageCondition(
      cdp,
      `(() => {
        const s = document.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"] > [role="log"]');
        const row = s?.querySelector('[data-row-id="${targetRowId}"]');
        const block = row?.querySelector('.code-block[data-code-lang]');
        if (!block) return false;
        const tokens = block.querySelectorAll('code span[class*="elves-hl-"], code span[style*="color"]').length;
        return tokens > 0;
      })()`,
      { timeoutMs: 12000, intervalMs: 40 },
    ).catch(() => {});

    // 2) 将目标代码块居中到安全视口内后点击开启单块折行（OPT-047）
    await cdp.eval(`(() => {
      const s = document.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"] > [role="log"]');
      const block = s?.querySelector('[data-row-id="${targetRowId}"] .code-block[data-code-lang]');
      const btn = block?.querySelector('button.code-wrap-toggle');
      if (s && btn) {
        const sr = s.getBoundingClientRect();
        const br = btn.getBoundingClientRect();
        const targetOffset = br.top - sr.top - Math.round(sr.height * 0.35);
        s.scrollTop = Math.max(0, Math.min(s.scrollHeight - s.clientHeight, s.scrollTop + targetOffset));
      } else {
        block?.scrollIntoView({ block: "center" });
      }
      return 1;
    })()`);
    await sleep(180);

    const wrapBtnSelector = `[data-engine="virtual-transcript"][data-keepalive-active="true"] [data-row-id="${targetRowId}"] .code-block[data-code-lang] button.code-wrap-toggle`;
    const btnInView = await cdp.eval(`(() => {
      const btn = document.querySelector(${JSON.stringify(wrapBtnSelector)});
      if (!btn) return false;
      const r = btn.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.top >= 20 && r.bottom <= window.innerHeight - 20;
    })()`);
    if (btnInView) {
      await clickElement(cdp, [wrapBtnSelector]);
      await waitForPageCondition(
        cdp,
        `(() => {
          const block = document.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"] [data-row-id="${targetRowId}"] .code-block[data-code-lang]');
          const btn = block?.querySelector('button.code-wrap-toggle');
          return Boolean(block?.classList.contains('is-wrapped') && btn?.getAttribute('aria-pressed') === 'true');
        })()`,
        { timeoutMs: 4000, intervalMs: 30 },
      ).catch(() => {});
    }
    // 2.5) 阶段 4（MUST-7）：必须在预热滚动填满 shikiHighlightCache 之前采集 heapBeforeBytes 基线，
    // 确保 heapDeltaMb 真实包含共享 Shiki LRU 缓存本体占用（禁止被预热吞入基线致超限假绿）。
    await cdp.eval(`(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); return 1; })()`);
    await cdp.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const heapBeforeBytes = await readJsHeapUsedBytes(cdp);

    // 分步预浏览目标往返区间（1x 速率，约 10000px），确保区间内闭合代码块完成首次 Shiki 上色并温热共享 LRU（改前产物无跨卸载缓存，重挂仍会重跑 Shiki 掉帧）。
    const baseScrollPos = await cdp.eval(`(() => {
      const s = document.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"] > [role="log"]');
      return s ? s.scrollTop : 0;
    })()`);
    const scrollSpanTarget = 10000;
    const topTarget = Math.max(0, baseScrollPos - scrollSpanTarget);
    const warmSteps = 20;
    for (let i = 1; i <= warmSteps; i += 1) {
      const nextWarmTop = Math.round(baseScrollPos - (scrollSpanTarget * i) / warmSteps);
      await cdp.eval(`(() => {
        const s = document.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"] > [role="log"]');
        if (s) s.scrollTop = ${Math.max(0, nextWarmTop)};
        return 1;
      })()`);
      await sleep(35);
    }
    await cdp.eval(`(() => {
      const s = document.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"] > [role="log"]');
      if (s) s.scrollTop = ${Math.round(baseScrollPos)};
      return 1;
    })()`);
    await waitForPageCondition(
      cdp,
      `Boolean(document.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"] [data-row-id="${targetRowId}"] .code-block[data-code-lang] code[data-highlight-complete="true"]'))`,
      { timeoutMs: 5000, intervalMs: 30 },
    ).catch(() => {});
    await sleep(160);

    const setupState = await cdp.eval(`(() => {
      const s = document.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"] > [role="log"]');
      const list = s?.querySelector('[data-role="virtual-transcript-list"]');
      const row = list?.querySelector('[data-row-id="${targetRowId}"]');
      const block = row?.querySelector('.code-block[data-code-lang]');
      const btn = block?.querySelector('button.code-wrap-toggle');
      const initialTokens = block ? block.querySelectorAll('code span[class*="elves-hl-"], code span[style*="color"]').length : 0;
      const initialWrapped = Boolean(block?.classList.contains('is-wrapped') && btn?.getAttribute('aria-pressed') === 'true');

      // 挂载重挂首帧探针：
      // 1) 对全部新重挂的虚拟行代码块检查首帧同步命中缓存（data-highlight-complete="true" 且着色 token > 0，撤回共享 Shiki LRU 时 4x CPU 下 2ms 预算无法一次完成整块分词而必红）；
      // 2) 对目标行检查卸载/重挂次数与单块折行状态不丢失。
      const probe = (window.__fastScrollProbe = {
        mounted: Boolean(row),
        unmountCycles: 0,
        remountChecks: 0,
        remountedCodeBlocks: 0,
        remountMissingHighlight: 0,
        lostWrapState: 0,
        minScrollTop: s?.scrollTop ?? 0,
        maxScrollTop: s?.scrollTop ?? 0,
      });
      const inspectList = mutations => {
        if (!list) return;
        if (Array.isArray(mutations)) {
          for (const mut of mutations) {
            for (const added of mut.addedNodes) {
              if (!(added instanceof HTMLElement)) continue;
              const codeBlocks = added.querySelectorAll('.code-block[data-code-lang]');
              for (const cb of codeBlocks) {
                probe.remountedCodeBlocks += 1;
                const codeEl = cb.querySelector('code');
                const complete = codeEl?.dataset?.highlightComplete === 'true';
                const hasToken = Boolean(cb.querySelector('code span[class*="elves-hl-"], code span[style*="color"]'));
                if (!complete || !hasToken) {
                  probe.remountMissingHighlight += 1;
                }
              }
            }
          }
        }
        const curRow = list.querySelector('[data-row-id="${targetRowId}"]');
        if (!curRow) {
          if (probe.mounted) {
            probe.mounted = false;
            probe.unmountCycles += 1;
          }
          return;
        }
        if (!probe.mounted) {
          probe.mounted = true;
          probe.remountChecks += 1;
          const firstBlock = curRow.querySelector('.code-block[data-code-lang]');
          const firstBtn = firstBlock?.querySelector('button.code-wrap-toggle');
          const firstCode = firstBlock?.querySelector('code');
          const tokens = firstBlock ? firstBlock.querySelectorAll('code span[class*="elves-hl-"], code span[style*="color"]').length : 0;
          const wrapped = Boolean(firstBlock?.classList.contains('is-wrapped') && firstBtn?.getAttribute('aria-pressed') === 'true');
          if (firstCode?.dataset?.highlightComplete !== 'true' || tokens <= 0) {
            if (!Array.isArray(mutations)) probe.remountMissingHighlight += 1;
          }
          if (!wrapped) probe.lostWrapState += 1;
        }
      };
      const mo = new MutationObserver(mutations => inspectList(mutations));
      // 仅观察虚拟列表直接子行挂载/卸载（严禁 subtree: true，避免 CPU 4x 下数百高亮 span 触发探针自身开销污染帧率）
      if (list) mo.observe(list, { childList: true });
      window.__stopFastScrollProbe = () => {
        inspectList(null);
        mo.disconnect();
        return probe;
      };
      return {
        scrollHeight: s?.scrollHeight ?? 0,
        clientHeight: s?.clientHeight ?? 0,
        initialTokens,
        initialWrapped,
      };
    })()`);

    await cdp.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");

    // 3) 启用 CPU 4x 节流，按 4 段独立 cdp.eval 连续往返滚动 2 轮（每段仅 ~63 帧，规避 harness-browser-cdp.mjs 15s 单次 Runtime.evaluate 超时，
    // 确保改前低帧产物稳定产出 exit=1 而非 exit=2 超时，同时 window.__ux 保持全程无缝统一采样）
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    const startedAt = performance.now();
    await cdp.eval("window.__ux.start({ light: true }); 1");

    const lowTop = Math.round(topTarget);
    const highTop = Math.round(baseScrollPos);
    const stepPx = 160;
    const legs = [
      { dir: -1, target: lowTop },
      { dir: 1, target: highTop },
      { dir: -1, target: lowTop },
      { dir: 1, target: highTop },
    ];
    for (const leg of legs) {
      await cdp.eval(`new Promise(resolve => {
        const s = document.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"] > [role="log"]');
        if (!s) {
          resolve(0);
          return;
        }
        const dir = ${leg.dir};
        const target = ${leg.target};
        let ticksInLeg = 0;
        const stepFrame = () => {
          const nextTop = dir < 0 ? Math.max(target, s.scrollTop - ${stepPx}) : Math.min(target, s.scrollTop + ${stepPx});
          s.scrollTop = nextTop;
          if (window.__fastScrollProbe) {
            if (nextTop < window.__fastScrollProbe.minScrollTop) window.__fastScrollProbe.minScrollTop = nextTop;
            if (nextTop > window.__fastScrollProbe.maxScrollTop) window.__fastScrollProbe.maxScrollTop = nextTop;
          }
          ticksInLeg += 1;
          const reached = dir < 0 ? nextTop <= target + 2 : nextTop >= target - 2;
          if (reached || ticksInLeg >= 68) {
            s.scrollTop = target;
            requestAnimationFrame(() => resolve(ticksInLeg));
            return;
          }
          requestAnimationFrame(stepFrame);
        };
        requestAnimationFrame(stepFrame);
      })`);
    }
    await cdp.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");

    const windowMs = performance.now() - startedAt;
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    const uxData = await cdp.eval("window.__ux.stop()");
    const probeResult = await cdp.eval("window.__stopFastScrollProbe ? window.__stopFastScrollProbe() : null");
    await sleep(60);
    const heapAfterBytes = await readJsHeapUsedBytes(cdp);

    const rawFrames = Array.isArray(uxData?.frames) ? uxData.frames : [];
    const startT = rawFrames[0]?.t ?? 0;
    const clippedFrames = windowMs > 0 && rawFrames.length > 0 ? rawFrames.filter(f => f.t <= startT + windowMs) : rawFrames;
    const stats = frameStats(clippedFrames.length >= 2 ? clippedFrames : rawFrames);

    const heapBeforeMb = heapBeforeBytes !== null ? round1(heapBeforeBytes / (1024 * 1024)) : null;
    const heapAfterMb = heapAfterBytes !== null ? round1(heapAfterBytes / (1024 * 1024)) : null;
    const heapDeltaMb = heapBeforeBytes !== null && heapAfterBytes !== null ? round1(Math.max(0, (heapAfterBytes - heapBeforeBytes) / (1024 * 1024))) : null;

    return {
      ...stats,
      heapBeforeMb,
      heapAfterMb,
      heapDeltaMb,
      initialScrollHeight: setupState.scrollHeight,
      initialClientHeight: setupState.clientHeight,
      initialTokens: setupState.initialTokens,
      initialWrapped: setupState.initialWrapped,
      unmountCycles: probeResult?.unmountCycles ?? 0,
      remountChecks: probeResult?.remountChecks ?? 0,
      remountedCodeBlocks: probeResult?.remountedCodeBlocks ?? 0,
      remountMissingHighlight: probeResult?.remountMissingHighlight ?? 0,
      lostWrapState: probeResult?.lostWrapState ?? 0,
      scrollSpanPx: Math.max(0, Math.round((probeResult?.maxScrollTop ?? 0) - (probeResult?.minScrollTop ?? 0))),
      errors: Array.isArray(uxData?.errors) ? uxData.errors : [],
    };
  } finally {
    await app.close();
  }
}

export async function runFastScrollFps({
  assetRoot = path.join(REPO_ROOT, "assets", "harness"),
  fixturesDir = DEFAULT_FIXTURES_DIR,
  limits = {},
  rounds = 3,
  forceUnmeasured = false,
} = {}) {
  void fixturesDir;
  const rerunCmd = "node scripts/experience/scenarios/fast-scroll-fps.mjs --assets assets/harness";
  if (forceUnmeasured) {
    return [
      makeCheckResult({
        id: "FAST-SCROLL-FPS",
        target: "mobile-long-code-scroll",
        device: "手机级",
        unmeasuredReasons: ["forceUnmeasured=true 破坏性自检注入"],
        preconditions: { forceUnmeasured: true },
        rerunCmd,
      }),
    ];
  }

  const effectiveRounds = Math.max(1, Number(rounds) || 3);
  const roundResults = [];
  for (let r = 0; r < effectiveRounds; r += 1) {
    roundResults.push(await measureSingleFastScrollRound({ assetRoot }));
    if (r + 1 < effectiveRounds) await sleep(150);
  }

  const allErrors = roundResults.flatMap(r => r.errors ?? []);
  const reasons = [];
  for (let i = 0; i < roundResults.length; i += 1) {
    const r = roundResults[i];
    const tag = `第 ${i + 1} 轮`;
    if (r.initialScrollHeight <= r.initialClientHeight * 4) {
      reasons.push(`${tag}长会话高度不足以触发大跨度虚拟卸载（scrollHeight=${r.initialScrollHeight}, clientHeight=${r.initialClientHeight}）`);
    }
    if (r.initialTokens <= 0) {
      reasons.push(`${tag}目标闭合代码块初始未完成 Shiki 高亮（tokens=${r.initialTokens}）`);
    }
    if (!r.initialWrapped) {
      reasons.push(`${tag}目标代码块单块自动换行初始未生效`);
    }
    if (r.unmountCycles < 1 || r.remountChecks < 1) {
      reasons.push(`${tag}快滚未触发目标代码块真实虚拟卸载与重挂（unmount=${r.unmountCycles}, remount=${r.remountChecks}）`);
    }
    if ((r.remountedCodeBlocks ?? 0) < 1) {
      reasons.push(`${tag}MutationObserver 未观测到任何重挂代码块（remountedCodeBlocks=${r.remountedCodeBlocks ?? 0}）`);
    }
    if (r.frames < 10) {
      reasons.push(`${tag}CPU 4x 快滚采样帧数不足（frames=${r.frames} < 10）`);
    }
    if (r.heapDeltaMb === null) {
      reasons.push(`${tag}CDP Performance.getMetrics 未返回 JSHeapUsedSize`);
    }
  }

  const medianFps =
    round1(
      pct(
        roundResults.map(r => r.avgFps),
        0.5,
      ),
    ) ?? 0;
  const medianSlowFramePct =
    round1(
      pct(
        roundResults.map(r => r.slowFramePct),
        0.5,
      ),
    ) ?? 0;
  const medianOver50Ms = Math.round(
    pct(
      roundResults.map(r => r.over50MsCount),
      0.5,
    ) ?? 0,
  );
  const medianMaxMs =
    round1(
      pct(
        roundResults.map(r => r.maxMs),
        0.5,
      ),
    ) ?? 0;
  const maxHeapDeltaMb = roundResults.some(r => r.heapDeltaMb !== null) ? round1(Math.max(...roundResults.map(r => r.heapDeltaMb ?? 0))) : null;
  const totalMissingHighlight = roundResults.reduce((sum, r) => sum + r.remountMissingHighlight, 0);
  const totalRemountedCodeBlocks = roundResults.reduce((sum, r) => sum + (r.remountedCodeBlocks ?? 0), 0);
  const totalLostWrapState = roundResults.reduce((sum, r) => sum + r.lostWrapState, 0);
  const minUnmountCycles = Math.min(...roundResults.map(r => r.unmountCycles));

  const limMinFps = limits["fastScroll.minFps"] ?? FAST_SCROLL_FPS_DEFAULT_LIMITS["fastScroll.minFps"];
  const limMaxHeapDeltaMb = limits["fastScroll.maxHeapDeltaMb"] ?? FAST_SCROLL_FPS_DEFAULT_LIMITS["fastScroll.maxHeapDeltaMb"];
  const limMissingHighlight = limits["fastScroll.missingHighlight"] ?? FAST_SCROLL_FPS_DEFAULT_LIMITS["fastScroll.missingHighlight"];
  const limLostWrap = limits["fastScroll.lostWrapState"] ?? FAST_SCROLL_FPS_DEFAULT_LIMITS["fastScroll.lostWrapState"];

  const passed =
    reasons.length === 0 &&
    medianFps >= limMinFps &&
    maxHeapDeltaMb !== null &&
    maxHeapDeltaMb <= limMaxHeapDeltaMb &&
    totalMissingHighlight <= limMissingHighlight &&
    totalLostWrapState <= limLostWrap;

  return [
    makeCheckResult({
      id: "FAST-SCROLL-FPS",
      target: "mobile-long-code-scroll",
      device: "手机级",
      passed,
      errors: allErrors,
      unmeasuredReasons: reasons,
      preconditions: {
        rounds: effectiveRounds,
        minUnmountCycles,
        totalRemountedCodeBlocks,
        scrollHeights: roundResults.map(r => r.initialScrollHeight),
        scrollSpansPx: roundResults.map(r => r.scrollSpanPx),
      },
      value: {
        avgFps: medianFps,
        slowFramePct: medianSlowFramePct,
        over50MsCount: medianOver50Ms,
        maxMs: medianMaxMs,
        heapDeltaMb: maxHeapDeltaMb,
        remountMissingHighlight: totalMissingHighlight,
        lostWrapState: totalLostWrapState,
        rounds: roundResults,
      },
      limit: {
        minFps: limMinFps,
        maxHeapDeltaMb: limMaxHeapDeltaMb,
        missingHighlight: limMissingHighlight,
        lostWrapState: limLostWrap,
      },
      summary:
        `中位 ${medianFps}FPS（≥${limMinFps}），堆内存最大增量 ${maxHeapDeltaMb}MB（≤${limMaxHeapDeltaMb}MB），` +
        `重挂首帧缺高亮 ${totalMissingHighlight}（≤${limMissingHighlight}），丢单块折行 ${totalLostWrapState}（≤${limLostWrap}），` +
        `最小卸载往返 ${minUnmountCycles} 次`,
      rerunCmd,
    }),
  ];
}

if (Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runSingleCheckScenarioCli(args =>
    runFastScrollFps({
      assetRoot: args.assets,
      fixturesDir: args.fixtures,
      rounds: args.get("rounds") ? Math.max(1, Number(args.get("rounds")) || 3) : 3,
      forceUnmeasured: args.has("force-unmeasured"),
    }),
  );
}
