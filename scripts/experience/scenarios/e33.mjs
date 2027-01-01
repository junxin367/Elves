// E33（阶段 4 · 4-8 / UI-044 + 4-9 / OPT-049 P-1 & P-2）：
// 1) OPT-049 P-1 & P-2：无前置 phase 的 AGY 多波次流式说明先挂载独立 assistant 行再因工具到达收编进 ActivityGroup 时上方消息下移 <= 1px，
//    且 autoFollow="true" 下切后台流式撑高再唤醒（hidden -> visible）期间回底圆钮假闪现 0 次；
// 2) UI-044：有/无背景图片两种模式下激活态 [role="log"] 均生成独立 OverflowScrolling 合成层、3 个后台保活槽 0 合成层、
//    流式期 listEl 图层切换 <= 2 次、-8px 微滚与短消息悬停扫过期间底部停靠输入区 0 合成层翻转、助手悬停 ActiveOpacityAnimation 碎片层 <= 1 个。

import path from "node:path";
import { pathToFileURL } from "node:url";
import { waitForPageCondition } from "../../harness-browser-cdp.mjs";
import { compressGapMs, synthesizeStreamFromStoredTurn } from "../derive.mjs";
import { makeCheckResult, round1, sleep } from "../probe.mjs";
import {
  DEFAULT_FIXTURES_DIR,
  LONG_ANSWER,
  buildHistory,
  loadRecording,
  openWorkspaceApp,
  patchThreadBackend,
  playPreparedRecording,
  prepareRecording,
  resolveFixturePath,
  runSingleCheckScenarioCli,
  switchThreadInApp,
  syncMockTurn,
} from "../replay.mjs";

const STAGE2_SHORT_ANSWER = "UI-044 合成层与悬停操作栏单层隔离校验短回复，核验有/无背景图模式下微滚与悬停零重影、零输入区拆层翻转。";

const THREAD_IDS = ["th-conv-rich", "th-tools", "th-queued", "th-approvals"];
const DEFAULT_ACTIVE_SCROLLER_SELECTOR = '[data-engine="virtual-transcript"][data-keepalive-active="true"] > [role="log"]';

export const E33_DEFAULT_LIMITS = Object.freeze({
  "E33.missingScrollerLayer": 0,
  "E33.inactiveSlotLayers": 0,
  "E33.streamListLayerFlips": 2,
  "E33.composerLayerFlips": 0,
  "E33.assistantHoverAnimLayers": 1,
  "E33.waveConsolidateDownPx": 1,
  "E33.hiddenWakeFalseJumpBtn": 0,
});

function collectSubtreeBackendNodeIds(node, out = new Set()) {
  if (!node || typeof node !== "object") return out;
  if (typeof node.backendNodeId === "number") {
    out.add(node.backendNodeId);
  }
  const walkList = list => {
    if (!Array.isArray(list)) return;
    for (const child of list) collectSubtreeBackendNodeIds(child, out);
  };
  walkList(node.children);
  walkList(node.shadowRoots);
  if (node.contentDocument) collectSubtreeBackendNodeIds(node.contentDocument, out);
  return out;
}

async function resolveSelectorBackendNodeIds(cdp, selector, { includeSubtree = false, all = false } = {}) {
  const expr = all
    ? `Array.from(document.querySelectorAll(${JSON.stringify(selector)}))`
    : `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? [el] : []; })()`;
  const evalRes = await cdp.send("Runtime.evaluate", {
    expression: expr,
    returnByValue: false,
  });
  const arrayObjectId = evalRes?.result?.objectId;
  if (!arrayObjectId) return { matchedCount: 0, directIds: new Set(), subtreeIds: new Set() };
  try {
    const props = await cdp.send("Runtime.getProperties", {
      objectId: arrayObjectId,
      ownProperties: true,
    });
    const directIds = new Set();
    const subtreeIds = new Set();
    let matchedCount = 0;
    for (const prop of props?.result ?? []) {
      if (!/^\d+$/.test(prop.name) || !prop.value?.objectId) continue;
      matchedCount += 1;
      try {
        const desc = await cdp.send("DOM.describeNode", {
          objectId: prop.value.objectId,
          depth: includeSubtree ? -1 : 0,
        });
        if (typeof desc?.node?.backendNodeId === "number") {
          directIds.add(desc.node.backendNodeId);
        }
        if (includeSubtree && desc?.node) {
          collectSubtreeBackendNodeIds(desc.node, subtreeIds);
        }
      } finally {
        await cdp.send("Runtime.releaseObject", { objectId: prop.value.objectId }).catch(() => {});
      }
    }
    return { matchedCount, directIds, subtreeIds: includeSubtree ? subtreeIds : directIds };
  } finally {
    await cdp.send("Runtime.releaseObject", { objectId: arrayObjectId }).catch(() => {});
  }
}

async function resolveRootDocumentBackendIds(cdp) {
  const rootIds = new Set();
  const docRes = await cdp.send("DOM.getDocument", { depth: 2 }).catch(() => null);
  const walkRoot = node => {
    if (!node || typeof node !== "object") return;
    const name = String(node.nodeName || "").toUpperCase();
    if (name === "#DOCUMENT" || name === "HTML" || name === "BODY") {
      if (typeof node.backendNodeId === "number") rootIds.add(node.backendNodeId);
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) walkRoot(child);
    }
  };
  if (docRes?.root) walkRoot(docRes.root);
  return rootIds;
}

async function inspectLayerReasons(cdp, layers) {
  const entries = [];
  for (const layer of layers) {
    if (!layer?.layerId) continue;
    const res = await cdp.send("LayerTree.compositingReasons", { layerId: layer.layerId }).catch(() => null);
    const reasons = [...(res?.compositingReasons ?? []), ...(res?.compositingReasonIds ?? [])].map(String);
    entries.push({ layer, reasons });
  }
  return entries;
}

function createLayerTreeTracker(cdp) {
  let latestLayers = [];
  const snapshots = [];
  const off = cdp.on("LayerTree.layerTreeDidChange", params => {
    if (Array.isArray(params?.layers)) {
      latestLayers = params.layers;
      snapshots.push(params.layers);
    }
  });
  return {
    getLatestLayers: () => latestLayers,
    reset: () => {
      latestLayers = [];
      snapshots.length = 0;
    },
    clearSnapshots: () => {
      snapshots.length = 0;
      if (latestLayers.length > 0) snapshots.push(latestLayers);
    },
    getSnapshots: () => [...snapshots],
    dispose: () => off(),
  };
}

function countBooleanPresenceFlips(snapshots, predicate) {
  const flags = [];
  for (const layers of snapshots) {
    if (!Array.isArray(layers) || layers.length === 0) continue;
    const present = Boolean(predicate(layers));
    if (flags.length === 0 || flags[flags.length - 1] !== present) {
      flags.push(present);
    }
  }
  return flags.length <= 1 ? 0 : flags.length - 1;
}

function countSubtreeLayerCountFlips(snapshots, subtreeIds) {
  if (!subtreeIds || subtreeIds.size === 0) return 0;
  let prevCount = null;
  let flips = 0;
  for (const layers of snapshots) {
    if (!Array.isArray(layers) || layers.length === 0) continue;
    const count = layers.filter(l => typeof l?.backendNodeId === "number" && subtreeIds.has(l.backendNodeId)).length;
    if (prevCount !== null && count !== prevCount) {
      flips += 1;
    }
    prevCount = count;
  }
  return flips;
}

function buildMultiWaveAgyTurnFromFixture(agyStepsRaw, turnId) {
  const rawTurns = Array.isArray(agyStepsRaw?.history?.data) ? agyStepsRaw.history.data : [];
  const srcItems = rawTurns.flatMap(t => (Array.isArray(t?.items) ? t.items : []));
  const toolCandidates = srcItems.filter(item => item && typeof item === "object" && !["userMessage", "agentMessage", "reasoning"].includes(item.type));
  const fallbackTool = idx => ({
    id: `${turnId}-cmd-${idx}`,
    type: "commandExecution",
    status: "completed",
    command: `rg -n "OverflowScrolling" apps/elves-workspace/src`,
    aggregatedOutput: "workspace-app.css:658:  will-change: scroll-position;",
    exitCode: 0,
    durationMs: 120,
  });
  const tool1 = structuredClone(toolCandidates[0] ?? fallbackTool(1));
  const tool2 = structuredClone(toolCandidates[1] ?? fallbackTool(2));
  tool1.id = `${turnId}-tool-1`;
  tool2.id = `${turnId}-tool-2`;
  const baseMs = Date.now() - 12000;
  return {
    id: turnId,
    status: "completed",
    startedAtMs: baseMs,
    completedAtMs: baseMs + 9000,
    durationMs: 9000,
    items: [
      {
        id: `${turnId}-user`,
        type: "userMessage",
        text: "逐波检查滚动区合成层与后台唤醒状态。",
        sentAtMs: baseMs,
      },
      {
        id: `${turnId}-wave1-note`,
        type: "agentMessage",
        status: "completed",
        phase: "commentary",
        text: "第一波先完整核对激活保活槽的滚动容器样式、底部收缩缓冲基线以及独立流式说明行的操作栏预留占位高度。\n\n当后续工具调用或插队引导到达并把这段多行说明收编进同轮过程分组时，独立底栏卸载会产生约 36px 净减高，未吸收缓冲时上方历史消息必然单帧向下跳动超过 30px。",
      },
      tool1,
      {
        id: `${turnId}-wave2-note`,
        type: "agentMessage",
        status: "completed",
        phase: "commentary",
        text: "第二波继续核对同一轮次第二次多行独立流式说明转工具收编时上方历史消息的视口纵坐标与收缩缓冲吸收能力。\n\n收编进已有活动组后独立说明行卸载，若未正确计入可吸收减高，视口同样会出现显著下跳抽动。",
      },
      tool2,
      {
        id: `${turnId}-final`,
        type: "agentMessage",
        status: "completed",
        text: `${LONG_ANSWER}\n\n${LONG_ANSWER}`,
        sentAtMs: baseMs + 8800,
      },
    ],
  };
}

async function runStage1Opt049Probe({ cdp, mock, tid, baseHistory, agyStepsRaw, layerTracker }) {
  const turnId = "e33-agy-wave-turn";
  const storedTurn = buildMultiWaveAgyTurnFromFixture(agyStepsRaw, turnId);
  const synthesized = synthesizeStreamFromStoredTurn(storedTurn, {
    backend: "antigravity",
    threadId: tid,
  });
  const turn = { id: turnId, status: "inProgress", items: [] };
  const prepared = prepareRecording(synthesized, {
    threadId: tid,
    turn,
    historyIds: baseHistory.map(t => t.id),
  });

  await cdp.eval(`(() => {
    const host = document.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"]');
    const scroller = host?.querySelector(':scope > [role="log"]');
    const scrollerRect = scroller?.getBoundingClientRect();
    const anchorIds = [];
    if (scroller && scrollerRect) {
      const rows = Array.from(scroller.querySelectorAll('[data-index][data-row-id]'));
      for (const row of rows) {
        if (row.getAttribute('data-row-role') === 'activity') continue;
        const r = row.getBoundingClientRect();
        if (r.height > 8 && r.top >= scrollerRect.top + 16 && r.bottom <= scrollerRect.bottom - 40) {
          const id = row.getAttribute('data-row-id');
          if (id) anchorIds.push(id);
        }
      }
    }
    const trackedAnchors = anchorIds.slice(-2);
    const probe = (window.__e33Stage1 = {
      trackedAnchors,
      standaloneActive: false,
      consolidateObserveFramesLeft: 0,
      baselineTops: Object.create(null),
      sawStandaloneStreamingAssistant: false,
      sawConsolidatedIntoActivity: false,
      consolidationCount: 0,
      maxConsolidateDownPx: 0,
      jumpProbeArmed: false,
      hiddenWakeFalseJumpBtn: 0,
      jumpBtnWasVisible: false,
      running: true,
    });

    const readAnchorTops = () => {
      const s = document.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"] > [role="log"]');
      if (!s) return null;
      const sr = s.getBoundingClientRect();
      const map = Object.create(null);
      const ids = [...probe.trackedAnchors, "${turnId}-user"];
      for (const id of ids) {
        const el = s.querySelector('[data-row-id="' + id + '"]');
        if (!el) continue;
        const r = el.getBoundingClientRect();
        if (r.bottom > sr.top + 4 && r.top < sr.bottom - 4) {
          map[id] = r.top - sr.top;
        }
      }
      return map;
    };

    const sampleJumpBtn = () => {
      if (!probe.jumpProbeArmed) return;
      const h = document.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"]');
      if (!h) return;
      const btn = document.querySelector('[data-role="scroll-to-bottom"]');
      const visible = Boolean(btn && btn.getBoundingClientRect().width > 0 && getComputedStyle(btn).visibility !== 'hidden');
      const detachedByBug = h.getAttribute('data-auto-follow') !== 'true';
      if ((visible || detachedByBug) && !probe.jumpBtnWasVisible) {
        probe.hiddenWakeFalseJumpBtn += 1;
      }
      probe.jumpBtnWasVisible = visible || detachedByBug;
    };

    const measureDownFromBaseline = tops => {
      if (!tops) return;
      for (const id of Object.keys(tops)) {
        if (typeof probe.baselineTops[id] === 'number') {
          const downPx = tops[id] - probe.baselineTops[id];
          if (downPx > probe.maxConsolidateDownPx) {
            probe.maxConsolidateDownPx = downPx;
          }
        }
      }
    };

    const sampleWave = (isRafTick = false) => {
      const s = document.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"] > [role="log"]');
      if (!s) return;
      if (!isRafTick) {
        sampleJumpBtn();
        return;
      }
      const standalone = s.querySelector('[data-turn-id="${turnId}"][data-row-role="assistant"][data-row-streaming="true"]');
      const activity = s.querySelector('[data-turn-id="${turnId}"][data-row-role="activity"]');
      const tops = readAnchorTops();
      if (standalone) {
        probe.sawStandaloneStreamingAssistant = true;
        probe.standaloneActive = true;
        probe.consolidateObserveFramesLeft = 0;
        if (tops) probe.baselineTops = tops;
      } else if (probe.standaloneActive && activity) {
        // 首次在 rAF 看到收编完成时，该帧 ResizeObserver（W1）尚未运行；从下一绘制帧起采样 8 帧，严格按检查项规则在排版完成后量取真实上屏位移。
        probe.standaloneActive = false;
        probe.sawConsolidatedIntoActivity = true;
        probe.consolidationCount += 1;
        probe.consolidateObserveFramesLeft = 8;
      } else if (probe.consolidateObserveFramesLeft > 0) {
        measureDownFromBaseline(tops);
        probe.consolidateObserveFramesLeft -= 1;
      }
      sampleJumpBtn();
    };

    const mo = new MutationObserver(() => sampleWave(false));
    if (host) mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-row-streaming', 'data-auto-follow', 'style'] });
    const tick = () => {
      if (!probe.running) {
        mo.disconnect();
        return;
      }
      sampleWave(true);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return trackedAnchors.length;
  })()`);

  const listIds = await resolveSelectorBackendNodeIds(
    cdp,
    '[data-engine="virtual-transcript"][data-keepalive-active="true"] [data-role="virtual-transcript-list"]',
  );
  layerTracker.clearSnapshots();

  let visibilityOverridden = false;
  let completedHiddenToVisible = false;
  let bgScrollHeightBefore = 0;
  let bgScrollTopBefore = 0;
  let bgScrollHeightAfter = 0;
  let wakeBottomOffPx = 0;
  let streamFlips = 0;

  try {
    const finalStartIdx = Math.max(0, prepared.from);
    const hideTriggerIdx = finalStartIdx + Math.max(2, Math.floor((prepared.to - finalStartIdx) * 0.35));
    const wakeTriggerIdx = finalStartIdx + Math.max(4, Math.floor((prepared.to - finalStartIdx) * 0.85));
    const wave1FirstIdx = prepared.events.findIndex(([, ev]) => ev?.params?.item?.id === `${turnId}-wave1-note` && ev?.params?.item?.status === "inProgress");
    const wave1ConsolidateIdx = prepared.events.findIndex(
      ([, ev]) => ev?.params?.item?.id === `${turnId}-wave1-note` && ev?.params?.item?.phase === "commentary",
    );
    const tool1DoneIdx = prepared.events.findIndex(([, ev]) => ev?.params?.item?.id === `${turnId}-tool-1` && ev?.params?.item?.status === "completed");
    let steeringInserted = false;
    let steeringCleared = false;

    for (let i = 0; i < prepared.events.length; i += 1) {
      const [at, ev] = prepared.events[i];
      const rawGap = i > 0 ? at - prepared.events[i - 1][0] : 0;
      const delayMs = compressGapMs(rawGap, { maxGapMs: 140, speed: 1.5 });
      if (delayMs > 0) await sleep(delayMs);

      if (i === wave1ConsolidateIdx && steeringInserted) {
        // 待首波独立流式说明完整出字并结束平滑上移落稳后，再下发收编帧，清晰隔离纯收编位移（不受前序流式增高过渡干扰）
        await sleep(360);
        await cdp.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
      }

      if (i === hideTriggerIdx && !visibilityOverridden) {
        streamFlips = countBooleanPresenceFlips(layerTracker.getSnapshots(), layers =>
          layers.some(l => typeof l?.backendNodeId === "number" && listIds.directIds.has(l.backendNodeId)),
        );
        const bgBefore = await cdp.eval(`(() => {
          const s = document.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"] > [role="log"]');
          return { scrollHeight: s?.scrollHeight ?? 0, scrollTop: s?.scrollTop ?? 0 };
        })()`);
        bgScrollHeightBefore = bgBefore?.scrollHeight ?? 0;
        bgScrollTopBefore = bgBefore?.scrollTop ?? 0;
        await cdp.eval(`(() => { if (window.__e33Stage1) window.__e33Stage1.jumpProbeArmed = true; return 1; })()`);
        visibilityOverridden = true;
        await cdp.eval(
          `(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); return 1; })()`,
        );
      }

      prepared.apply(ev);
      syncMockTurn(mock, tid, turn, baseHistory);
      mock.pushEvent(ev);

      // 首波独立流式说明挂载后注入运行中引导（deferWorkingBelow=true），使后续收编进 ActivityGroup 时不叠加 trailing-work-slot，
      // 真实暴露独立助手行底栏卸载引起的 -36px 净减高（OPT-049 P-1）；改前/撤回 P-1 时上方消息必下移 +36px，改后由收缩缓冲吸收 <= 1px。
      if (i === wave1FirstIdx && !steeringInserted) {
        steeringInserted = true;
        await sleep(220);
        const steerItem = {
          id: `${turnId}-pending-steer`,
          type: "userMessage",
          text: "请继续核对多波次收编减高缓冲。",
          pendingSteering: true,
          sentAtMs: Date.now(),
        };
        const steerEv = { ...structuredClone(ev), params: { ...(ev.params ?? {}), threadId: tid, turnId, item: steerItem } };
        prepared.apply(steerEv);
        syncMockTurn(mock, tid, turn, baseHistory);
        mock.pushEvent(steerEv);
        await sleep(160);
      }

      if (i === wave1ConsolidateIdx && steeringInserted) {
        // 留出完整观察窗口（>= 8 帧 rAF），在后续工具到达前精准捕获收编净减高引发的视口下移
        await sleep(260);
      }

      if (i === tool1DoneIdx && steeringInserted && !steeringCleared) {
        steeringCleared = true;
        const settledSteer = {
          id: `${turnId}-pending-steer`,
          type: "userMessage",
          text: "请继续核对多波次收编减高缓冲。",
          pendingSteering: false,
          sentAtMs: Date.now(),
        };
        const settleEv = { ...structuredClone(ev), params: { ...(ev.params ?? {}), threadId: tid, turnId, item: settledSteer } };
        prepared.apply(settleEv);
        syncMockTurn(mock, tid, turn, baseHistory);
        mock.pushEvent(settleEv);
      }

      if (i < finalStartIdx) {
        await cdp.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
      }

      if (i === wakeTriggerIdx && visibilityOverridden) {
        await sleep(80);
        // 还原真实 Win32 最小化切后台期间 rAF/滚动提交挂起导致的滞后 scrollTop 瞬态（distanceFromBottom > 200px 且保持 autoFollow=true），
        // 随后切回 visible 并派发 visibilitychange 验证：① 改前 scrollAnchor 立刻闪现回底圆钮且唤醒不贴底；② 改后零假闪且同帧贴回底部。
        bgScrollHeightAfter = await cdp.eval(`(() => {
          const s = document.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"] > [role="log"]');
          if (!s) return 0;
          const h = s.scrollHeight;
          const maxTop = Math.max(0, h - s.clientHeight);
          const staleTop = Math.max(0, Math.min(${Math.round(bgScrollTopBefore)}, maxTop - 260));
          if (maxTop - staleTop >= 180) {
            s.scrollTop = staleTop;
            s.dispatchEvent(new Event("scroll"));
          }
          return h;
        })()`);
        await cdp.eval("new Promise(r => requestAnimationFrame(r))");
        await cdp.eval(
          `(() => { delete document.hidden; delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); return 1; })()`,
        );
        visibilityOverridden = false;
        completedHiddenToVisible = true;
        await cdp.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
        wakeBottomOffPx = await cdp.eval(`(() => {
          const s = document.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"] > [role="log"]');
          if (!s) return 0;
          return Math.max(0, Math.round(s.scrollHeight - s.clientHeight - s.scrollTop));
        })()`);
      }
    }

    if (visibilityOverridden) {
      bgScrollHeightAfter = await cdp.eval(
        `document.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"] > [role="log"]')?.scrollHeight ?? 0`,
      );
      await cdp.eval(`(() => { delete document.hidden; delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); return 1; })()`);
      visibilityOverridden = false;
      completedHiddenToVisible = true;
    }

    await sleep(320);
  } finally {
    if (visibilityOverridden) {
      await cdp
        .eval(`(() => { delete document.hidden; delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); return 1; })()`)
        .catch(() => {});
    }
  }

  const stage1Probe = await cdp.eval(`(() => {
    const p = window.__e33Stage1;
    if (p) p.running = false;
    return p
      ? {
          trackedAnchorCount: p.trackedAnchors.length,
          sawStandaloneStreamingAssistant: p.sawStandaloneStreamingAssistant,
          sawConsolidatedIntoActivity: p.sawConsolidatedIntoActivity,
          consolidationCount: p.consolidationCount,
          waveConsolidateDownPx: p.maxConsolidateDownPx,
          hiddenWakeFalseJumpBtn: p.hiddenWakeFalseJumpBtn,
        }
      : null;
  })()`);

  return {
    ...stage1Probe,
    completedHiddenToVisible,
    bgHeightGrowthPx: Math.max(0, bgScrollHeightAfter - bgScrollHeightBefore),
    wakeBottomOffPx,
    streamListLayerFlips: streamFlips,
  };
}

async function configureBackgroundMode(cdp, baseUrl, tid, wantBackground, layerTracker) {
  await cdp.eval(`(() => {
    const raw = localStorage.getItem("elves-web-appearance");
    const parsed = raw ? JSON.parse(raw) : {};
    if (${JSON.stringify(wantBackground)}) {
      delete parsed.backgroundPreset;
      parsed.backgroundPresetCustomized = false;
    } else {
      parsed.backgroundPreset = "none";
      parsed.backgroundPresetCustomized = true;
    }
    localStorage.setItem("elves-web-appearance", JSON.stringify(parsed));
    localStorage.setItem("elves-has-remote-background-v1", "0");
    sessionStorage.setItem("__ux_seeded", "1");
    return 1;
  })()`);
  layerTracker?.reset();
  await cdp.navigateAndWaitLoad(`${baseUrl}/#thread=${tid}`);
  await waitForPageCondition(cdp, `(() => { const s = window.__ux?.scroller?.(); return Boolean(s && s.querySelectorAll('[data-index]').length > 2); })()`, {
    timeoutMs: 15000,
  });
  await cdp.send("LayerTree.disable").catch(() => {});
  await cdp.send("LayerTree.enable");
  await cdp.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
  await sleep(300);
}

async function runStage2Ui044Mode({ cdp, mock, tid, baseHistory, codexStepsRaw, wantBackground, scrollerSelector, layerTracker, turnSeq }) {
  for (const id of [...THREAD_IDS.slice(1), tid]) {
    await switchThreadInApp(cdp, id, 180);
  }
  await cdp.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");

  const domPrecheck = await cdp.eval(`(() => {
    const hasBgAttr = document.documentElement.dataset.hasBackground ?? "";
    const bgEl = document.getElementById("remote-background");
    const bgHidden = bgEl ? Boolean(bgEl.hidden) : true;
    const bgSrc = bgEl?.getAttribute("src") || "";
    const activeSlots = document.querySelectorAll('[data-engine="virtual-transcript"][data-keepalive-active="true"]').length;
    const inactiveSlots = document.querySelectorAll('[data-engine="virtual-transcript"][data-keepalive-active="false"]').length;
    const scroller = document.querySelector(${JSON.stringify(scrollerSelector)});
    return {
      hasBgAttr,
      bgExists: Boolean(bgEl),
      bgHidden,
      hasBgSrc: bgSrc.length > 0,
      activeSlots,
      inactiveSlots,
      scrollerMatched: Boolean(scroller),
      scrollHeight: scroller?.scrollHeight ?? 0,
      clientHeight: scroller?.clientHeight ?? 0,
    };
  })()`);

  const turnId = `e33-codex-${turnSeq}`;
  const turn = { id: turnId, status: "inProgress", items: [] };
  const prepared = prepareRecording(codexStepsRaw, {
    threadId: tid,
    turn,
    historyIds: baseHistory.map(t => t.id),
    text: STAGE2_SHORT_ANSWER,
  });

  const listIds = await resolveSelectorBackendNodeIds(
    cdp,
    '[data-engine="virtual-transcript"][data-keepalive-active="true"] [data-role="virtual-transcript-list"]',
  );
  layerTracker.clearSnapshots();

  await playPreparedRecording({
    prepared,
    mock,
    cdp,
    threadId: tid,
    turn,
    baseHistory,
    speed: 2,
    skipPageOffset: true,
  });

  const modeStreamListFlips = countBooleanPresenceFlips(layerTracker.getSnapshots(), layers =>
    layers.some(l => typeof l?.backendNodeId === "number" && listIds.directIds.has(l.backendNodeId)),
  );

  // 回填录制 history 中的 agentMessage.sentAtMs，确保助手底部同时挂载 [data-role="message-more-button"] 与 time.message-time（避陷阱 P2）
  const recordedLastTurn = prepared.history?.at(-1);
  const recordedFinalMsg = [...(recordedLastTurn?.items ?? [])].reverse().find(it => it?.type === "agentMessage");
  const fallbackSentAtMs =
    recordedFinalMsg?.sentAtMs ??
    recordedFinalMsg?.messageMetadata?.sentAtMs ??
    recordedFinalMsg?.completedAtMs ??
    (typeof recordedLastTurn?.completedAt === "number"
      ? recordedLastTurn.completedAt < 1e11
        ? recordedLastTurn.completedAt * 1000
        : recordedLastTurn.completedAt
      : Date.now());
  const finalAgentItem = [...(turn.items ?? [])].reverse().find(it => it?.type === "agentMessage");
  if (finalAgentItem) {
    finalAgentItem.sentAtMs = fallbackSentAtMs;
    finalAgentItem.messageMetadata = { ...(finalAgentItem.messageMetadata ?? {}), sentAtMs: fallbackSentAtMs };
  }
  const doneTemplate = [...prepared.events].reverse().find(([, ev]) => ev?.method === "turn/completed")?.[1];
  syncMockTurn(mock, tid, turn, baseHistory);
  if (doneTemplate) {
    mock.pushEvent({
      ...structuredClone(doneTemplate),
      params: {
        ...(doneTemplate.params ?? {}),
        threadId: tid,
        turnId: turn.id,
        turn: structuredClone(turn),
      },
    });
  }

  await waitForPageCondition(
    cdp,
    `(() => {
      const s = document.querySelector(${JSON.stringify(scrollerSelector)});
      if (!s) return false;
      const articles = s.querySelectorAll("article.agent-message");
      const last = articles[articles.length - 1];
      return Boolean(last && last.querySelector('[data-role="message-more-button"]') && last.querySelector("time.message-time"));
    })()`,
    { timeoutMs: 6000, intervalMs: 40 },
  ).catch(() => {});
  await sleep(220);

  // 检查合成层树：非 #document 的子级 OverflowScrolling 层 + 3 个后台保活槽合成层数
  await cdp.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
  await sleep(80);
  const currentLayers = layerTracker.getLatestLayers();
  const rootIds = await resolveRootDocumentBackendIds(cdp);
  const scrollerNodeInfo = await resolveSelectorBackendNodeIds(cdp, scrollerSelector);
  const inactiveSlotsInfo = await resolveSelectorBackendNodeIds(cdp, '[data-engine="virtual-transcript"][data-keepalive-active="false"]', {
    includeSubtree: true,
    all: true,
  });
  const layerReasonEntries = await inspectLayerReasons(cdp, currentLayers);
  const hasOverflowScrollingLayer = layerReasonEntries.some(({ layer, reasons }) => {
    const bid = layer.backendNodeId;
    if (typeof bid !== "number" || rootIds.has(bid)) return false;
    if (!scrollerNodeInfo.directIds.has(bid)) return false;
    return reasons.some(r => /overflowScrolling/i.test(r));
  });
  const inactiveSlotLayers = currentLayers.filter(l => typeof l?.backendNodeId === "number" && inactiveSlotsInfo.subtreeIds.has(l.backendNodeId)).length;

  // -8px 微滚并校验三个悬停目标及按钮/时间戳均在滚动视口可见区内（陷阱 P2）
  const composerInfo = await resolveSelectorBackendNodeIds(
    cdp,
    '.conversation-pane > [data-role="composer-dock-stage"], .conversation-pane > [data-role="composer-area"], form.composer',
    { includeSubtree: true, all: true },
  );
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 8, y: 8 });
  await sleep(80);

  const hoverPlan = await cdp.eval(`(() => {
    const s = document.querySelector(${JSON.stringify(scrollerSelector)});
    if (!s) return null;
    s.scrollTop = Math.max(0, s.scrollHeight - s.clientHeight);
    s.scrollTop = Math.max(0, s.scrollTop - 8);
    const sr = s.getBoundingClientRect();
    const rows = Array.from(s.querySelectorAll('[data-turn-id="${turn.id}"]'));
    const scopeRoot = rows.length > 0 ? rows : Array.from(s.querySelectorAll('[data-index]')).slice(-4);
    const findLast = sel => {
      for (let i = scopeRoot.length - 1; i >= 0; i -= 1) {
        const hit = scopeRoot[i].matches?.(sel) ? scopeRoot[i] : scopeRoot[i].querySelector?.(sel);
        if (hit) return hit;
      }
      const all = s.querySelectorAll(sel);
      return all.length ? all[all.length - 1] : null;
    };
    const userBubble = findLast(".user-bubble");
    const activitySummary = findLast("details.activity-group > summary");
    const agentArticle = findLast("article.agent-message");
    const moreBtn = agentArticle?.querySelector('[data-role="message-more-button"]') ?? null;
    const timeEl = agentArticle?.querySelector("time.message-time") ?? null;
    const pointOf = el => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      const x = Math.round(r.left + Math.min(r.width * 0.5, 160));
      const y = Math.round(r.top + r.height * 0.5);
      const inScroller = y >= sr.top + 2 && y <= sr.bottom - 2 && x >= sr.left + 2 && x <= sr.right - 2;
      return { x, y, inScroller, top: r.top, bottom: r.bottom };
    };
    return {
      hasMoreBtn: Boolean(moreBtn),
      hasTimeEl: Boolean(timeEl),
      moreInViewport: Boolean(pointOf(moreBtn)?.inScroller),
      timeInViewport: Boolean(pointOf(timeEl)?.inScroller),
      userPt: pointOf(userBubble),
      summaryPt: pointOf(activitySummary),
      agentPt: pointOf(agentArticle),
    };
  })()`);

  await cdp.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
  layerTracker.clearSnapshots();

  let peakAssistantOpacityAnimLayers = 0;
  let hoverRevealConfirmed = false;
  const agentInfo = await resolveSelectorBackendNodeIds(
    cdp,
    `${scrollerSelector} article.agent-message:last-of-type, [data-turn-id="${turn.id}"] article.agent-message`,
    { includeSubtree: true, all: true },
  );

  if (hoverPlan?.userPt?.inScroller && hoverPlan?.summaryPt?.inScroller && hoverPlan?.agentPt?.inScroller) {
    for (const pt of [hoverPlan.userPt, hoverPlan.summaryPt]) {
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
      await sleep(50);
      await sleep(160);
    }

    // 悬停 article.agent-message：在 150ms opacity 过渡窗口内高频采样 ActiveOpacityAnimation 合成层峰值，
    // 并在过渡结束时核实 ⋯ 与时间有效合成透明度 >= 0.5（防止悬停彻底失灵时 0 <= 1 漏报假通过）。
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: hoverPlan.agentPt.x, y: hoverPlan.agentPt.y });
    for (const waitMs of [20, 30, 35, 95]) {
      await sleep(waitMs);
      const snapLayers = layerTracker.getLatestLayers();
      const reasonsList = await inspectLayerReasons(cdp, snapLayers);
      const animCount = reasonsList.filter(({ layer, reasons }) => {
        const isOpacityAnim = reasons.some(r => /activeOpacityAnimation/i.test(r));
        if (!isOpacityAnim) return false;
        if (agentInfo.subtreeIds.size > 0 && typeof layer.backendNodeId === "number") {
          return agentInfo.subtreeIds.has(layer.backendNodeId);
        }
        return true;
      }).length;
      if (animCount > peakAssistantOpacityAnimLayers) {
        peakAssistantOpacityAnimLayers = animCount;
      }
    }
    hoverRevealConfirmed = await cdp.eval(`(() => {
      const effectiveOpacity = el => {
        if (!el) return 0;
        let alpha = 1;
        for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
          const val = parseFloat(getComputedStyle(cur).opacity);
          if (Number.isFinite(val)) alpha *= val;
          if (alpha <= 0) return 0;
        }
        return alpha;
      };
      const s = document.querySelector(${JSON.stringify(scrollerSelector)});
      const articles = s ? s.querySelectorAll("article.agent-message") : [];
      const last = articles.length ? articles[articles.length - 1] : null;
      const moreBtn = last?.querySelector('[data-role="message-more-button"]') ?? null;
      const timeEl = last?.querySelector("time.message-time") ?? null;
      return effectiveOpacity(moreBtn) >= 0.5 && effectiveOpacity(timeEl) >= 0.5;
    })()`);

    // 移出消息区域
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 8, y: 8 });
    await sleep(190);
  }

  const composerLayerFlips = countSubtreeLayerCountFlips(layerTracker.getSnapshots(), composerInfo.subtreeIds);

  return {
    wantBackground,
    domPrecheck,
    totalLayers: currentLayers.length,
    hasOverflowScrollingLayer,
    inactiveSlotLayers,
    streamListLayerFlips: modeStreamListFlips,
    composerLayerFlips,
    assistantHoverAnimLayers: peakAssistantOpacityAnimLayers,
    hoverRevealConfirmed,
    hoverPlan,
  };
}

export async function runE33({ assetRoot, fixturesDir = DEFAULT_FIXTURES_DIR, limits = {}, forceUnmeasured = false, selectorOverride } = {}) {
  const rerunCmd = "npm run experience:check -- --only E33";
  if (forceUnmeasured) {
    return [
      makeCheckResult({
        id: "E33",
        target: "scroll-compositing",
        device: "电脑",
        unmeasuredReasons: ["forceUnmeasured=true 破坏性自检注入"],
        preconditions: { forceUnmeasured: true },
        rerunCmd,
      }),
    ];
  }

  const scrollerSelector = selectorOverride || DEFAULT_ACTIVE_SCROLLER_SELECTOR;
  const tid = THREAD_IDS[0];
  const agyStepsRaw = loadRecording(resolveFixturePath(fixturesDir, "agy-steps"));
  const codexStepsRaw = loadRecording(resolveFixturePath(fixturesDir, "codex-steps"));
  const historyMap = Object.fromEntries(THREAD_IDS.map((id, idx) => [id, buildHistory(24, { prefix: `e33h${idx}` })]));

  const app = await openWorkspaceApp({
    assetRoot,
    history: historyMap,
    startThread: tid,
    mobile: false,
    desktop: true,
    width: 1280,
    height: 860,
    cpu: 1,
    patchState: patchThreadBackend(tid, "antigravity"),
  });

  let layerTracker = null;
  try {
    const { cdp, mock } = app;
    await cdp.send("DOM.enable");
    await cdp.send("LayerTree.enable");
    layerTracker = createLayerTreeTracker(cdp);

    // 切过 4 个会话填满 K=4 主会话保活池
    for (const id of [...THREAD_IDS.slice(1), tid]) {
      await switchThreadInApp(cdp, id, 180);
    }
    await sleep(150);

    const selectorMatched = await cdp.eval(`Boolean(document.querySelector(${JSON.stringify(scrollerSelector)}))`);
    if (!selectorMatched) {
      const pageErrors = await cdp.eval("window.__ux?.errors ?? []");
      return [
        makeCheckResult({
          id: "E33",
          target: "scroll-compositing",
          device: "电脑",
          errors: pageErrors,
          unmeasuredReasons: [`目标滚动容器选择器未命中：${scrollerSelector}`],
          preconditions: { scrollerSelector, selectorMatched: false },
          rerunCmd,
        }),
      ];
    }

    const initialMetrics = await cdp.eval(`(() => {
      const s = document.querySelector(${JSON.stringify(scrollerSelector)});
      return s ? { scrollHeight: s.scrollHeight, clientHeight: s.clientHeight } : { scrollHeight: 0, clientHeight: 0 };
    })()`);

    // 采样阶段 ①：OPT-049 P-1 多波次无 phase 流式说明收编位移 + P-2 切后台唤醒防回底圆钮假闪现
    const stage1 = await runStage1Opt049Probe({
      cdp,
      mock,
      tid,
      baseHistory: historyMap[tid],
      agyStepsRaw,
      layerTracker,
    });

    // 切换主测试会话为 codex:local，以同时渲染助手底部 Fork 更多菜单按钮 [data-role="message-more-button"] 与时间戳
    const baseState = mock.getState();
    const codexHistory = buildHistory(24, { prefix: "e33codex" });
    mock.setState({
      threads: {
        ...baseState.threads,
        [tid]: { ...baseState.threads[tid], backend: "codex", instanceId: "codex:local" },
      },
      historyByThread: {
        ...baseState.historyByThread,
        [tid]: codexHistory,
      },
    });

    // 采样阶段 ②-A：有背景图片模式（默认浅色主题内置背景预设）
    await configureBackgroundMode(cdp, mock.baseUrl, tid, true, layerTracker);
    const modeHasBg = await runStage2Ui044Mode({
      cdp,
      mock,
      tid,
      baseHistory: codexHistory,
      codexStepsRaw,
      wantBackground: true,
      scrollerSelector,
      layerTracker,
      turnSeq: 1,
    });

    // 采样阶段 ②-B：无背景图片模式（显式种子 backgroundPreset: "none", backgroundPresetCustomized: true）
    const codexHistoryNoBg = buildHistory(24, { prefix: "e33nobg" });
    mock.setState({
      historyByThread: {
        ...mock.getState().historyByThread,
        [tid]: codexHistoryNoBg,
      },
    });
    await configureBackgroundMode(cdp, mock.baseUrl, tid, false, layerTracker);
    const modeNoBg = await runStage2Ui044Mode({
      cdp,
      mock,
      tid,
      baseHistory: codexHistoryNoBg,
      codexStepsRaw,
      wantBackground: false,
      scrollerSelector,
      layerTracker,
      turnSeq: 2,
    });

    const pageErrors = await cdp.eval("window.__ux?.errors ?? []");
    const reasons = [];

    if (initialMetrics.scrollHeight <= initialMetrics.clientHeight + 200) {
      reasons.push(`主会话初始历史未溢出视口（scrollHeight=${initialMetrics.scrollHeight} <= clientHeight+200=${initialMetrics.clientHeight + 200}）`);
    }
    for (const m of [modeHasBg, modeNoBg]) {
      const label = m.wantBackground ? "有背景图" : "无背景图";
      if (m.totalLayers < 3) {
        reasons.push(`${label}模式 LayerTree 总层数不足（${m.totalLayers} < 3）`);
      }
      if (m.domPrecheck.scrollHeight <= m.domPrecheck.clientHeight + 200) {
        reasons.push(`${label}模式初始内容未溢出（${m.domPrecheck.scrollHeight} <= ${m.domPrecheck.clientHeight + 200}）`);
      }
      if (m.domPrecheck.activeSlots !== 1 || m.domPrecheck.inactiveSlots < 3) {
        reasons.push(`${label}模式 K=4 保活池未满载（active=${m.domPrecheck.activeSlots}, inactive=${m.domPrecheck.inactiveSlots}）`);
      }
      if (m.wantBackground) {
        if (m.domPrecheck.hasBgAttr !== "true" || !m.domPrecheck.bgExists || m.domPrecheck.bgHidden || !m.domPrecheck.hasBgSrc) {
          reasons.push(`有背景图模式 DOM 前置未命中（dataset.hasBackground=${m.domPrecheck.hasBgAttr}, hidden=${m.domPrecheck.bgHidden}）`);
        }
      } else if (m.domPrecheck.hasBgAttr !== "false" || !m.domPrecheck.bgExists || !m.domPrecheck.bgHidden) {
        reasons.push(`无背景图模式 DOM 前置未命中（dataset.hasBackground=${m.domPrecheck.hasBgAttr}, hidden=${m.domPrecheck.bgHidden}）`);
      }
      if (!m.hoverPlan?.hasMoreBtn || !m.hoverPlan?.hasTimeEl) {
        reasons.push(
          `${label}模式助手回复缺少 [data-role="message-more-button"]（${Boolean(m.hoverPlan?.hasMoreBtn)}）或 time.message-time（${Boolean(m.hoverPlan?.hasTimeEl)}）`,
        );
      }
      if (
        !m.hoverPlan?.userPt?.inScroller ||
        !m.hoverPlan?.summaryPt?.inScroller ||
        !m.hoverPlan?.agentPt?.inScroller ||
        !m.hoverPlan?.moreInViewport ||
        !m.hoverPlan?.timeInViewport
      ) {
        reasons.push(`${label}模式悬停采样目标点未全部落在滚动视口可见区内`);
      }
    }

    if (!stage1?.sawStandaloneStreamingAssistant || !stage1?.sawConsolidatedIntoActivity || (stage1?.trackedAnchorCount ?? 0) < 1) {
      reasons.push(
        `阶段 ① 未观测到独立流式 assistant 行先挂载再收编入 ActivityGroup（standalone=${Boolean(stage1?.sawStandaloneStreamingAssistant)}, consolidated=${Boolean(stage1?.sawConsolidatedIntoActivity)}, anchors=${stage1?.trackedAnchorCount ?? 0}）`,
      );
    }
    if (!stage1?.completedHiddenToVisible || (stage1?.bgHeightGrowthPx ?? 0) <= 40) {
      reasons.push(
        `阶段 ① 未完成后台流式撑高与 hidden->visible 唤醒采样（completed=${Boolean(stage1?.completedHiddenToVisible)}, growth=${stage1?.bgHeightGrowthPx ?? 0}px）`,
      );
    }

    const missingScrollerLayer = (modeHasBg.hasOverflowScrollingLayer ? 0 : 1) + (modeNoBg.hasOverflowScrollingLayer ? 0 : 1);
    const inactiveSlotLayers = Math.max(modeHasBg.inactiveSlotLayers, modeNoBg.inactiveSlotLayers);
    const streamListLayerFlips = Math.max(stage1.streamListLayerFlips ?? 0, modeHasBg.streamListLayerFlips, modeNoBg.streamListLayerFlips);
    const composerLayerFlips = Math.max(modeHasBg.composerLayerFlips, modeNoBg.composerLayerFlips);
    const assistantHoverAnimLayers = Math.max(modeHasBg.assistantHoverAnimLayers, modeNoBg.assistantHoverAnimLayers);
    const hoverRevealBroken = (modeHasBg.hoverRevealConfirmed ? 0 : 1) + (modeNoBg.hoverRevealConfirmed ? 0 : 1);
    const waveConsolidateDownPx = round1(stage1.waveConsolidateDownPx ?? 0) ?? 0;
    const hiddenWakeFalseJumpBtn = stage1.hiddenWakeFalseJumpBtn ?? 0;
    const wakeBottomOffPx = stage1.wakeBottomOffPx ?? 0;

    const limMissingScroller = limits["E33.missingScrollerLayer"] ?? E33_DEFAULT_LIMITS["E33.missingScrollerLayer"];
    const limInactiveSlots = limits["E33.inactiveSlotLayers"] ?? E33_DEFAULT_LIMITS["E33.inactiveSlotLayers"];
    const limStreamListFlips = limits["E33.streamListLayerFlips"] ?? E33_DEFAULT_LIMITS["E33.streamListLayerFlips"];
    const limComposerFlips = limits["E33.composerLayerFlips"] ?? E33_DEFAULT_LIMITS["E33.composerLayerFlips"];
    const limHoverAnimLayers = limits["E33.assistantHoverAnimLayers"] ?? E33_DEFAULT_LIMITS["E33.assistantHoverAnimLayers"];
    const limWaveDownPx = limits["E33.waveConsolidateDownPx"] ?? E33_DEFAULT_LIMITS["E33.waveConsolidateDownPx"];
    const limWakeJumpBtn = limits["E33.hiddenWakeFalseJumpBtn"] ?? E33_DEFAULT_LIMITS["E33.hiddenWakeFalseJumpBtn"];

    const passed =
      reasons.length === 0 &&
      missingScrollerLayer <= limMissingScroller &&
      inactiveSlotLayers <= limInactiveSlots &&
      streamListLayerFlips <= limStreamListFlips &&
      composerLayerFlips <= limComposerFlips &&
      assistantHoverAnimLayers <= limHoverAnimLayers &&
      hoverRevealBroken === 0 &&
      waveConsolidateDownPx <= limWaveDownPx &&
      hiddenWakeFalseJumpBtn <= limWakeJumpBtn &&
      wakeBottomOffPx <= 4;

    return [
      makeCheckResult({
        id: "E33",
        target: "scroll-compositing",
        device: "电脑",
        passed,
        errors: pageErrors,
        unmeasuredReasons: reasons,
        preconditions: {
          scrollerSelector,
          initialMetrics,
          stage1: {
            trackedAnchorCount: stage1?.trackedAnchorCount ?? 0,
            consolidationCount: stage1?.consolidationCount ?? 0,
            completedHiddenToVisible: stage1?.completedHiddenToVisible ?? false,
            bgHeightGrowthPx: stage1?.bgHeightGrowthPx ?? 0,
          },
          hasBgTotalLayers: modeHasBg.totalLayers,
          noBgTotalLayers: modeNoBg.totalLayers,
        },
        value: {
          missingScrollerLayer,
          inactiveSlotLayers,
          streamListLayerFlips,
          composerLayerFlips,
          assistantHoverAnimLayers,
          waveConsolidateDownPx,
          hiddenWakeFalseJumpBtn,
        },
        limit: {
          missingScrollerLayer: limMissingScroller,
          inactiveSlotLayers: limInactiveSlots,
          streamListLayerFlips: limStreamListFlips,
          composerLayerFlips: limComposerFlips,
          assistantHoverAnimLayers: limHoverAnimLayers,
          waveConsolidateDownPx: limWaveDownPx,
          hiddenWakeFalseJumpBtn: limWakeJumpBtn,
        },
        summary:
          `缺滚动层 ${missingScrollerLayer}（≤${limMissingScroller}），后台槽层 ${inactiveSlotLayers}（≤${limInactiveSlots}），` +
          `流式列表层切换 ${streamListLayerFlips}（≤${limStreamListFlips}），输入区层翻转 ${composerLayerFlips}（≤${limComposerFlips}），` +
          `悬停动画碎片层 ${assistantHoverAnimLayers}（≤${limHoverAnimLayers}），多波次收编下移 ${waveConsolidateDownPx}px（≤${limWaveDownPx}px），` +
          `唤醒假闪圆钮 ${hiddenWakeFalseJumpBtn}（≤${limWakeJumpBtn}）`,
        rerunCmd,
      }),
    ];
  } finally {
    layerTracker?.dispose();
    await app.close();
  }
}

if (Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runSingleCheckScenarioCli(args => runE33({ assetRoot: args.assets, fixturesDir: args.fixtures }));
}
