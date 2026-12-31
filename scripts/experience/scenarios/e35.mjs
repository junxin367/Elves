// E35（阶段 3.8 / UI-046）：Codex 中间引导消息完结后跨 3 轮滑出窗口、单轮 >40 步终态截断重读、
// 切走 4 个会话驱逐保活槽再切回及经由导航刻度条 jumpToTurn 跳回尾页零沉底检查。

import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { flushPendingBrowserUserDataDirs } from "../../harness-browser-launcher.mjs";
import { makeCheckResult, sleep } from "../probe.mjs";
import { REPO_ROOT, buildHistory, openWorkspaceApp, switchThreadInApp } from "../replay.mjs";
import {
  DEFAULT_ROW_SELECTOR,
  EVICT_THREAD_IDS,
  TARGET_THREAD_ID,
  TURN4_FINAL_TEXT,
  buildSimpleTurn,
  buildTurn0Archived,
  createE35ReadOverrideHandler,
  findSunkSteersBelowAnchor,
  inspectTranscriptRows,
  installSteerActionHandler,
  waitTwoFrames,
} from "./e35-helpers.mjs";
import { runStage1WithTwoSteers, runStage2SlideAndJump } from "./e35-stages.mjs";

export const E35_DEFAULT_LIMITS = Object.freeze({
  "E35.sunkSteerBubbles": 0,
  "E35.droppedLoadedEarlierTurns": 0,
});

export async function runE35({ assetRoot, limits = {}, forceUnmeasured = false, selectorOverride = null } = {}) {
  const limSunk = limits["E35.sunkSteerBubbles"] ?? E35_DEFAULT_LIMITS["E35.sunkSteerBubbles"];
  const limDropped = limits["E35.droppedLoadedEarlierTurns"] ?? E35_DEFAULT_LIMITS["E35.droppedLoadedEarlierTurns"];
  if (forceUnmeasured) {
    return [
      makeCheckResult({
        id: "E35",
        target: "codex-steer-pagination",
        device: "电脑",
        passed: false,
        unmeasuredReasons: ["forceUnmeasured 强制触发未测前置检验"],
        rerunCmd: "npm run experience:check -- --only E35",
      }),
    ];
  }

  const rowSelector = selectorOverride || DEFAULT_ROW_SELECTOR;
  const turns = {
    turn0: buildTurn0Archived(),
    turn2: buildSimpleTurn(2, "【第二轮】确认历史分页状态", "【第二轮终答】第二轮已完成。"),
    turn3: buildSimpleTurn(3, "【第三轮】确认窗口滚动状态", "【第三轮终答】第三轮已完成。"),
    turn4: buildSimpleTurn(4, "【第四轮】确认跨轮滑出状态", TURN4_FINAL_TEXT),
  };
  const state = {
    stage: "init",
    maxTurnSeq: 0,
    liveTurn1: null,
    partialTurn1: null,
    steerReceipts: 0,
    partialHistoryReads: 0,
    slideHistoryReads: 0,
    turnsAroundToTurn0: 0,
    turnsAroundToTurn4: 0,
    blockOlderCursorLoad: false,
  };
  const evictHistoryMap = Object.fromEntries(EVICT_THREAD_IDS.map((id, idx) => [id, buildHistory(3, { prefix: `e35-ev-${idx}` })]));

  const app = await openWorkspaceApp({
    assetRoot,
    history: { [TARGET_THREAD_ID]: [], ...evictHistoryMap },
    startThread: TARGET_THREAD_ID,
    allowEmptyHistory: true,
    mobile: false,
    desktop: true,
    width: 1440,
    height: 960,
    cpu: 1,
    patchState: base => {
      const threads = {
        ...base.threads,
        [TARGET_THREAD_ID]: { ...base.threads[TARGET_THREAD_ID], backend: "codex", instanceId: "codex:local", status: { type: "idle" } },
      };
      for (const id of EVICT_THREAD_IDS) {
        if (threads[id]) {
          threads[id] = { ...threads[id], status: { type: "idle" }, priority: { ...(threads[id].priority ?? {}), active: false, attentionState: "idle" } };
        }
      }
      return {
        threads,
        approvalMode: "none",
        queuesByThread: Object.fromEntries(
          EVICT_THREAD_IDS.map(id => [id, { queuedMessages: [], queuedEdits: [], queueEpoch: "parity-q-1", queueRevision: 0 }]),
        ),
        readOverrideHandler: createE35ReadOverrideHandler(state, turns),
      };
    },
  });

  try {
    const { mock, cdp } = app;
    installSteerActionHandler(mock, state);
    await cdp.eval("window.__ux.start({ light: true }); 1");

    const { sawAlphaRunning, sawBetaRunning } = await runStage1WithTwoSteers({ app, rowSelector, state });
    const stage1aSnap = await inspectTranscriptRows(cdp, { rowSelector, scrollTo: "bottom" });
    const stage1aSunk = findSunkSteersBelowAnchor(stage1aSnap.rows, "【首轮终答】");
    const stage2 = await runStage2SlideAndJump({ mock, cdp, rowSelector, state, turns });

    const partialReadsBeforeEvict = state.partialHistoryReads;
    state.stage = "turn1_evicted_cold";
    for (const otherId of EVICT_THREAD_IDS) await switchThreadInApp(cdp, otherId, 180);
    await switchThreadInApp(cdp, TARGET_THREAD_ID, 300);
    const evictDeadline = performance.now() + 5000;
    while (performance.now() < evictDeadline && state.partialHistoryReads <= partialReadsBeforeEvict) await sleep(50);
    await sleep(300);
    await waitTwoFrames(cdp);
    const stage1bSnap = await inspectTranscriptRows(cdp, { rowSelector, scrollTo: "bottom" });
    const stage1bSunk = findSunkSteersBelowAnchor(stage1bSnap.rows, "【首轮终答】");
    const ux = await cdp.eval("window.__ux.stop()");

    const reasons = [];
    if (state.steerReceipts < 2) reasons.push(`引导回执触发不足 2 次（实际 ${state.steerReceipts} 次）`);
    if (!sawAlphaRunning || !sawBetaRunning) {
      reasons.push(`第 1 轮运行期两条引导未同时渲染进正文（甲=${sawAlphaRunning}，乙=${sawBetaRunning}，selector=${rowSelector}）`);
    }
    if (state.partialHistoryReads < 2) reasons.push(`itemsComplete:false 历史读取不足 2 次（实际 ${state.partialHistoryReads} 次）`);
    if (!stage1aSunk.anchorFound || !stage1bSunk.anchorFound) {
      reasons.push(`第 1 轮【首轮终答】未在正文锚定命中（本页=${stage1aSunk.anchorFound}，驱逐切回=${stage1bSunk.anchorFound}）`);
    }
    if (state.slideHistoryReads < 1 || !stage2.stage2aSunk.anchorFound) {
      reasons.push(`第 4 轮跨轮滑出读取或渲染未完成（slideReads=${state.slideHistoryReads}，anchor=${stage2.stage2aSunk.anchorFound}）`);
    }
    if (state.turnsAroundToTurn0 < 1 || state.turnsAroundToTurn4 < 1 || !stage2.stage2bSunk.anchorFound) {
      reasons.push(
        `jumpToTurn 远端跳转回第 4 轮未触发或未渲染（navTicks=${stage2.navReady.count}，toTurn0=${state.turnsAroundToTurn0}，toTurn4=${state.turnsAroundToTurn4}，anchor=${stage2.stage2bSunk.anchorFound}）`,
      );
    }

    const details = [];
    for (const [label, res] of [
      ["阶段①a 本页 itemsComplete:false 静默重读", stage1aSunk],
      ["阶段①b 驱逐 4 保活槽切回", stage1bSunk],
      ["阶段②a 跨 3 轮滑出窗口", stage2.stage2aSunk],
      ["阶段②b jumpToTurn 回第 4 轮 live_tail", stage2.stage2bSunk],
    ]) {
      for (const item of res.sunk) details.push(`[沉底] ${label}：rowId=${item.rowId} turnId=${item.turnId} "${item.text}"`);
    }
    const sunkSteerBubbles = stage1aSunk.sunk.length + stage1bSunk.sunk.length + stage2.stage2aSunk.sunk.length + stage2.stage2bSunk.sunk.length;
    const droppedLoadedEarlierTurns = stage2.hasLoadedTurn1AtTop ? 0 : 1;
    if (droppedLoadedEarlierTurns > 0) details.push("[吞顶] 阶段②a 跨 3 轮滑出窗口后，未驱逐前顶部已加载的 e35-turn-1 被吞空");

    return [
      makeCheckResult({
        id: "E35",
        target: "codex-steer-pagination",
        device: "电脑",
        passed: reasons.length === 0 && sunkSteerBubbles <= limSunk && droppedLoadedEarlierTurns <= limDropped,
        errors: ux.errors,
        unmeasuredReasons: reasons,
        preconditions: {
          steerReceipts: state.steerReceipts,
          sawAlphaRunning,
          sawBetaRunning,
          partialHistoryReads: state.partialHistoryReads,
          slideHistoryReads: state.slideHistoryReads,
          turnsAroundToTurn0: state.turnsAroundToTurn0,
          turnsAroundToTurn4: state.turnsAroundToTurn4,
        },
        value: { sunkSteerBubbles, droppedLoadedEarlierTurns },
        limit: { sunkSteerBubbles: limSunk, droppedLoadedEarlierTurns: limDropped },
        summary: `沉底历史引导气泡 ${sunkSteerBubbles} 条（≤${limSunk}），未驱逐前顶部旧轮被吞 ${droppedLoadedEarlierTurns} 轮（≤${limDropped}）`,
        details,
        rerunCmd: "npm run experience:check -- --only E35",
      }),
    ];
  } finally {
    await app.close();
  }
}

async function main() {
  const { values } = parseArgs({
    options: { assets: { type: "string" }, selector: { type: "string" }, "force-unmeasured": { type: "boolean", default: false } },
    strict: false,
  });
  const assetRoot = typeof values.assets === "string" && values.assets ? path.resolve(values.assets) : path.join(REPO_ROOT, "assets", "harness");
  let outcome = null;
  try {
    [outcome] = await runE35({
      assetRoot,
      forceUnmeasured: values["force-unmeasured"] === true,
      selectorOverride: typeof values.selector === "string" && values.selector ? values.selector : null,
    });
  } finally {
    await flushPendingBrowserUserDataDirs({ waitRetry: true });
  }
  const label = { passed: "通过", failed: "不通过", unmeasured: "没测到" }[outcome?.status] ?? "没测到";
  console.log(`${outcome.id.padEnd(6)} ${outcome.target.padEnd(24)} ${outcome.device.padEnd(4)} ${label}  ${outcome.summary}`);
  for (const line of outcome.details ?? []) console.log(`  ${line}`);
  process.exit({ passed: 0, failed: 1, unmeasured: 2 }[outcome?.status] ?? 2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(async err => {
    console.error(err?.stack || err);
    await flushPendingBrowserUserDataDirs({ waitRetry: true });
    process.exit(2);
  });
}
