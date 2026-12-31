// E34（阶段 3.8 / UI-045）：全端宿主平台与交互表面形态单一真源防退化检查。
// CDP 注入 `(hover: none) and (pointer: coarse)` 验证：1) 桌面客户端 1440x900 与宽屏 PC 网页 1440x900 均保持 desktop、主导航可见、
// 未悬停操作栏与标签×隐藏、悬停消息操作栏与标签×均显现、划词只弹 PC 浮动条；2) 缩窄 390x844 自动回退 mobile（隐藏左主导航、操作栏常显、
// 划词只弹 quote-mobile-bar 且零 PC 浮动条），再扩回 1440x900 完整恢复 desktop。

import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { waitForPageCondition } from "../../harness-browser-cdp.mjs";
import { flushPendingBrowserUserDataDirs } from "../../harness-browser-launcher.mjs";
import { makeCheckResult, sleep } from "../probe.mjs";
import { REPO_ROOT, buildHistory, openFileTabFromMenu, openWorkspaceApp, patchThreadBackend } from "../replay.mjs";
import {
  applyCoarseNoHoverEmulation,
  clearHoverAndSelection,
  probeHoverOpacity,
  readErrors,
  readSurfaceAudit,
  selectAndReadQuoteBars,
} from "./e34-helpers.mjs";

const THREAD_ID = "th-conv-rich";
const DEFAULT_MESSAGE_SELECTOR = '.conversation-pane[data-pane-kind="main"] [data-row-id] .markdown p';
const RERUN_CMD = "npm run experience:check -- --only E34";

export const E34_DEFAULT_LIMITS = Object.freeze({
  "E34.desktopMobileQuoteBar": 0,
  "E34.desktopAlwaysVisibleActions": 0,
  "E34.desktopHoverBroken": 0,
  "E34.desktopTabCloseVisible": 0,
  "E34.desktopMissingMainNav": 0,
  "E34.mobileFallbackBroken": 0,
});

const resolveLimit = (limits, key) => (typeof limits?.[key] === "number" && Number.isFinite(limits[key]) ? limits[key] : E34_DEFAULT_LIMITS[key]);

async function runCoarseSessionPhase({ assetRoot, desktop, prefix, messageSelector }) {
  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_ID]: buildHistory(6, { prefix, rich: false }) },
    startThread: THREAD_ID,
    mobile: false,
    desktop,
    width: 1440,
    height: 900,
    cpu: 1,
    patchState: patchThreadBackend(THREAD_ID, "codex"),
  });
  try {
    const { cdp } = app;
    const wideCoarseMatched = await applyCoarseNoHoverEmulation(cdp, 1440, 900);
    await clearHoverAndSelection(cdp);
    const wideAudit = await readSurfaceAudit(cdp, messageSelector);
    const hoverOpacity = await probeHoverOpacity(cdp, wideAudit.hoverPoint, "lastUserBarOpacity", messageSelector);
    await clearHoverAndSelection(cdp);
    const wideQuote = await selectAndReadQuoteBars(cdp, messageSelector, { pointerType: "mouse" });
    // MUST-1：桌面表面触屏划选（pointerType="touch"）经 220ms 防抖须弹 PC 浮动条且绝不弹手机吸底条
    await clearHoverAndSelection(cdp);
    const wideTouchQuote = await selectAndReadQuoteBars(cdp, messageSelector, { pointerType: "touch" });

    let narrowDesktopPhase = null;
    let mobilePhase = null;
    if (desktop) {
      // MUST-2：桌面客户端缩窄至 640×900 仍须保持 desktop 表面、52px 左主导航可见与 PC 浮动划词条
      await clearHoverAndSelection(cdp);
      const narrowCoarseMatched = await applyCoarseNoHoverEmulation(cdp, 640, 900);
      await sleep(240);
      await clearHoverAndSelection(cdp);
      const narrowAudit = await readSurfaceAudit(cdp, messageSelector);
      const narrowQuote = await selectAndReadQuoteBars(cdp, messageSelector, { pointerType: "mouse" });
      narrowDesktopPhase = { narrowCoarseMatched, narrowAudit, narrowQuote };
      await clearHoverAndSelection(cdp);
      await applyCoarseNoHoverEmulation(cdp, 1440, 900);
      await sleep(200);
    } else {
      await clearHoverAndSelection(cdp);
      const narrowCoarseMatched = await applyCoarseNoHoverEmulation(cdp, 390, 844);
      await sleep(240);
      await clearHoverAndSelection(cdp);
      const mobileAudit = await readSurfaceAudit(cdp, messageSelector);
      const mobileQuote = await selectAndReadQuoteBars(cdp, messageSelector, { pointerType: "none" });
      // 扩回 1440×900 验证从手机态干净恢复回桌面态（恢复左主导航、操作栏隐藏与 PC 浮动条）
      await clearHoverAndSelection(cdp);
      const restoredCoarseMatched = await applyCoarseNoHoverEmulation(cdp, 1440, 900);
      await sleep(240);
      await clearHoverAndSelection(cdp);
      const restoredAudit = await readSurfaceAudit(cdp, messageSelector);
      const restoredQuote = await selectAndReadQuoteBars(cdp, messageSelector, { pointerType: "mouse" });
      mobilePhase = { narrowCoarseMatched, mobileAudit, mobileQuote, restoredCoarseMatched, restoredAudit, restoredQuote };
    }
    // 聊天正文划词往返完成后再打开文件标签，避免窄窗或改前旧产物整页阅读器遮挡聊天正文
    await openFileTabFromMenu(cdp);
    await waitForPageCondition(cdp, `document.querySelectorAll('.workspace-reader .workspace-reader-tab-close').length >= 1`, {
      timeoutMs: desktop ? 6000 : 3000,
      intervalMs: 30,
    }).catch(() => {});
    await clearHoverAndSelection(cdp);
    const tabAudit = await readSurfaceAudit(cdp, messageSelector);
    wideAudit.tabCloseCount = tabAudit.tabCloseCount;
    wideAudit.visibleTabCloseBtns = tabAudit.visibleTabCloseBtns;
    wideAudit.tabHoverPoint = tabAudit.tabHoverPoint;
    const tabHoverOpacity = await probeHoverOpacity(cdp, tabAudit.tabHoverPoint, "firstTabCloseOpacity", messageSelector);
    return {
      wideCoarseMatched,
      wideAudit,
      hoverOpacity,
      tabHoverOpacity,
      wideQuote,
      wideTouchQuote,
      narrowDesktopPhase,
      mobilePhase,
      errors: await readErrors(cdp),
    };
  } finally {
    await app.close();
  }
}

export async function runE34({ assetRoot, limits = {}, forceUnmeasured = false, selectorOverride } = {}) {
  if (forceUnmeasured) {
    return [
      makeCheckResult({
        id: "E34",
        target: "coarse-surface-isolation",
        device: "电脑",
        passed: false,
        unmeasuredReasons: ["强制触发未测前置条件（forceUnmeasured=true）"],
        preconditions: { forceUnmeasured: true },
        rerunCmd: RERUN_CMD,
      }),
    ];
  }

  const messageSelector = selectorOverride || DEFAULT_MESSAGE_SELECTOR;
  const desktopPhase = await runCoarseSessionPhase({ assetRoot, desktop: true, prefix: "e34d", messageSelector });
  const webPhase = await runCoarseSessionPhase({ assetRoot, desktop: false, prefix: "e34w", messageSelector });
  const narrowDesk = desktopPhase.narrowDesktopPhase;
  const mob = webPhase.mobilePhase;

  const unmeasuredReasons = [];
  for (const [label, ph, requireTabClose] of [
    ["桌面客户端", desktopPhase, true],
    ["宽屏 PC 网页", webPhase, webPhase.wideAudit.mainNavVisible && webPhase.wideAudit.uiSurface === "desktop"],
  ]) {
    if (!ph.wideCoarseMatched) unmeasuredReasons.push(`${label}阶段 CDP 未命中 (hover: none) and (pointer: coarse)`);
    if (ph.wideAudit.msgCount === 0) unmeasuredReasons.push(`${label}阶段未找到消息正文节点（selector=${messageSelector}）`);
    if (ph.wideAudit.actionSampleCount === 0) unmeasuredReasons.push(`${label}阶段未渲染消息操作栏`);
    if (requireTabClose && (ph.wideAudit.tabCloseCount === 0 || !ph.wideAudit.tabHoverPoint)) {
      unmeasuredReasons.push(`${label}阶段未渲染右侧标签关闭按钮 .workspace-reader-tab-close`);
    }
    if (!ph.wideQuote.selection.ok || !ph.wideTouchQuote.selection.ok) unmeasuredReasons.push(`${label}阶段划选文本为空`);
  }
  if (!narrowDesk?.narrowCoarseMatched || !narrowDesk?.narrowQuote.selection.ok) unmeasuredReasons.push("桌面客户端 640×900 窄窗阶段未完成划选");
  if (!narrowDesk?.narrowAudit.actionSampleCount) unmeasuredReasons.push("桌面客户端 640×900 窄窗阶段未渲染消息操作栏");
  if (!mob?.narrowCoarseMatched) unmeasuredReasons.push("窄屏 390×844 回退阶段 CDP 未命中 (hover: none) and (pointer: coarse)");
  if (!mob?.mobileQuote.selection.ok) unmeasuredReasons.push("窄屏 390×844 回退阶段划选文本为空");
  if (!mob?.mobileAudit.userBarCount) unmeasuredReasons.push("窄屏 390×844 回退阶段未渲染消息操作栏");
  if (!mob?.restoredCoarseMatched || !mob?.restoredQuote.selection.ok) unmeasuredReasons.push("扩回 1440×900 桌面恢复阶段未完成划选");

  const desktopMobileQuoteBar =
    desktopPhase.wideQuote.bars.mobileBars +
    (desktopPhase.wideQuote.bars.pcBars === 0 ? 1 : 0) +
    desktopPhase.wideTouchQuote.bars.mobileBars +
    (desktopPhase.wideTouchQuote.bars.pcBars === 0 ? 1 : 0) +
    (narrowDesk?.narrowQuote.bars.mobileBars ?? 0) +
    ((narrowDesk?.narrowQuote.bars.pcBars ?? 0) === 0 ? 1 : 0) +
    webPhase.wideQuote.bars.mobileBars +
    (webPhase.wideQuote.bars.pcBars === 0 ? 1 : 0) +
    webPhase.wideTouchQuote.bars.mobileBars +
    (webPhase.wideTouchQuote.bars.pcBars === 0 ? 1 : 0);
  const desktopAlwaysVisibleActions =
    desktopPhase.wideAudit.alwaysVisibleActions + (narrowDesk?.narrowAudit.alwaysVisibleActions ?? 0) + webPhase.wideAudit.alwaysVisibleActions;
  const desktopHoverBroken =
    (desktopPhase.hoverOpacity >= 0.95 ? 0 : 1) +
    (desktopPhase.tabHoverOpacity >= 0.95 ? 0 : 1) +
    (webPhase.hoverOpacity >= 0.95 ? 0 : 1) +
    (webPhase.tabHoverOpacity >= 0.95 ? 0 : 1);
  const desktopTabCloseVisible = desktopPhase.wideAudit.visibleTabCloseBtns + webPhase.wideAudit.visibleTabCloseBtns;
  const desktopMissingMainNav =
    (desktopPhase.wideAudit.mainNavVisible ? 0 : 1) +
    (desktopPhase.wideAudit.uiSurface === "desktop" ? 0 : 1) +
    (narrowDesk?.narrowAudit.mainNavVisible ? 0 : 1) +
    (narrowDesk?.narrowAudit.uiSurface === "desktop" ? 0 : 1) +
    (webPhase.wideAudit.mainNavVisible ? 0 : 1) +
    (webPhase.wideAudit.uiSurface === "desktop" ? 0 : 1);
  const mobileFallbackBroken =
    (mob?.mobileAudit.uiSurface === "mobile" ? 0 : 1) +
    (mob?.mobileAudit.mainNavVisible ? 1 : 0) +
    (mob?.mobileAudit.userBarCount > 0 && mob.mobileAudit.visibleUserBars === mob.mobileAudit.userBarCount ? 0 : 1) +
    ((mob?.mobileQuote.bars.mobileBars ?? 0) >= 1 ? 0 : 1) +
    (mob?.mobileQuote.bars.pcBars ?? 0) +
    (mob?.restoredAudit.uiSurface === "desktop" ? 0 : 1) +
    (mob?.restoredAudit.mainNavVisible ? 0 : 1) +
    (mob?.restoredAudit.alwaysVisibleActions ?? 0) +
    (mob?.restoredQuote.bars.mobileBars ?? 0) +
    ((mob?.restoredQuote.bars.pcBars ?? 0) >= 1 ? 0 : 1);

  const lim = Object.fromEntries(Object.keys(E34_DEFAULT_LIMITS).map(k => [k.slice(4), resolveLimit(limits, k)]));
  const val = { desktopMobileQuoteBar, desktopAlwaysVisibleActions, desktopHoverBroken, desktopTabCloseVisible, desktopMissingMainNav, mobileFallbackBroken };
  const passed = Object.keys(lim).every(k => val[k] <= lim[k]);

  return [
    makeCheckResult({
      id: "E34",
      target: "coarse-surface-isolation",
      device: "电脑",
      passed,
      errors: [...desktopPhase.errors, ...webPhase.errors],
      unmeasuredReasons,
      preconditions: {
        desktopCoarseMatched: desktopPhase.wideCoarseMatched,
        webWideCoarseMatched: webPhase.wideCoarseMatched,
        webNarrowCoarseMatched: Boolean(mob?.narrowCoarseMatched),
        webRestoredCoarseMatched: Boolean(mob?.restoredCoarseMatched),
        desktopTabHoverOpacity: desktopPhase.tabHoverOpacity,
        webTabHoverOpacity: webPhase.tabHoverOpacity,
      },
      value: val,
      limit: lim,
      summary: `粗指针桌面划词异常=${desktopMobileQuoteBar}，常显操作栏=${desktopAlwaysVisibleActions}，悬停失效=${desktopHoverBroken}，标签×常显=${desktopTabCloseVisible}，主导航/表面异常=${desktopMissingMainNav}，390px往返手机回退异常=${mobileFallbackBroken}`,
      rerunCmd: RERUN_CMD,
    }),
  ];
}

async function runE34Cli() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: { assets: { type: "string" }, selector: { type: "string" }, "force-unmeasured": { type: "boolean", default: false } },
    strict: false,
  });
  let exitCode = 2;
  try {
    const results = await runE34({
      assetRoot: typeof values.assets === "string" ? path.resolve(values.assets) : path.join(REPO_ROOT, "assets", "harness"),
      limits: E34_DEFAULT_LIMITS,
      forceUnmeasured: Boolean(values["force-unmeasured"]),
      selectorOverride: typeof values.selector === "string" ? values.selector : undefined,
    });
    for (const item of results) {
      const label = item.status === "passed" ? "通过" : item.status === "unmeasured" ? "没测到" : "不通过";
      console.log(`${item.id.padEnd(6)} ${item.target.padEnd(26)} ${item.device.padEnd(4)} ${label}  ${item.summary}`);
      if (item.status === "unmeasured" && item.unmeasuredReasons?.length) console.log(`      原因：${item.unmeasuredReasons.join("；")}`);
      if (item.errors?.length) console.log(`      页面报错：${item.errors.slice(0, 3).join(" | ")}`);
    }
    exitCode = results.some(item => item.status === "unmeasured") ? 2 : results.some(item => item.status === "failed") ? 1 : 0;
  } catch (error) {
    console.error(error?.stack || error);
  } finally {
    await flushPendingBrowserUserDataDirs({ waitRetry: true });
  }
  process.exit(exitCode);
}

const entryArg = process.argv[1];
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  void runE34Cli();
}
