import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  classTokensFromText,
  collectClassExprStrings,
  collectStaticStrings,
  collectTopLevelConstStrings,
  findJsxOpenings as findAstJsxOpenings,
  getExportedNames as getNamedExportedNames,
  getJsxAttr,
  getJsxClassTokens as getJsxOpeningClassTokens,
  getJsxStaticAttrText,
  getMemberPath,
  getObjProp as getObjectProp,
  hasAstNode,
  jsxNameOf,
  parseTsxFile,
  stripCommentsWithOxc,
  unwrapTsExpr,
  walkAst,
} from "./harness-ast.mjs";
import { createFakeClock, createWorkspaceSsrLoader } from "./fixtures/logic-parity-test-helpers.mjs";
import { loadHarnessCss, loadUiStylesheet } from "./harness-css-helper.mjs";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const shellModel = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/shellModel.ts");
const openInModel = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/openInModel.ts");
const shellGlobalInput = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/shellGlobalInputModel.ts");
const viewProjectors = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
const sidebarStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
const clipboardMod = await importWorkspaceModule("packages/elves-ui/src/lib/clipboard.ts");
const overlayCoordinator = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/overlay-coordinator.ts");
const coreState = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
const capabilitiesProtocol = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/capabilities.ts");

// 共享 AST 解析与结构断言辅助（统一复用 harness-ast.mjs，避免正则绑死换行、属性顺序或误删字符串中的 // 字面量）。
const loadPhase4Ast = relPath => {
  const parsed = parseTsxFile(path.join(REPO_ROOT, relPath));
  return { source: parsed.sourceText, program: parsed.program, comments: parsed.comments };
};
const stripSourceComments = relPath => stripCommentsWithOxc(loadPhase4Ast(relPath).source, relPath);
const getMemberChain = node => {
  const p = getMemberPath(node);
  return p ? p.split(".") : null;
};
const getJsxTagName = opening => jsxNameOf(opening?.name);
const getJsxAttrString = (opening, attrName) => (getJsxAttr(opening, attrName)?.value ? getJsxStaticAttrText(opening, attrName) : null);
function getJsxAttrChain(opening, attrName) {
  const attr = getJsxAttr(opening, attrName);
  return attr?.value?.type === "JSXExpressionContainer" ? getMemberPath(attr.value.expression) : null;
}
function collectStringLiterals(node) {
  const out = [];
  walkAst(node, inner => {
    if (inner.type === "Literal" && typeof inner.value === "string") out.push(inner.value);
    if (inner.type === "TemplateElement" && typeof inner.value?.cooked === "string") out.push(inner.value.cooked);
  });
  return out;
}
function buildScopedConstMap(program, targetNode, baseConstMap = null) {
  const map = new Map(baseConstMap || collectTopLevelConstStrings(program));
  if (typeof targetNode?.start !== "number" || typeof targetNode?.end !== "number") return map;
  const enclosingBlocks = [];
  walkAst(program, node => {
    if (node.type === "BlockStatement" && node.start <= targetNode.start && node.end >= targetNode.end) {
      enclosingBlocks.push(node);
    }
  });
  enclosingBlocks.sort((a, b) => a.start - b.start);
  for (const block of enclosingBlocks) {
    for (const stmt of block.body || []) {
      if (stmt?.type !== "VariableDeclaration" || stmt.start > targetNode.start) continue;
      for (const decl of stmt.declarations || []) {
        if (decl?.type === "VariableDeclarator" && decl.id?.type === "Identifier" && decl.init) {
          const strings = collectClassExprStrings(decl.init, map, [], new Set([decl.id.name]));
          if (strings.length > 0) map.set(decl.id.name, strings);
        }
      }
    }
  }
  return map;
}
const getJsxClassTokens = (opening, program = null) => getJsxOpeningClassTokens(opening, program ? buildScopedConstMap(program, opening) : null);
const hasAstCall = (root, expectedChain) => hasAstNode(root, node => node.type === "CallExpression" && getMemberPath(node.callee) === expectedChain);
const hasAstIdentifier = (root, identName) => hasAstNode(root, node => node.type === "Identifier" && node.name === identName);
const findJsxOpenings = (root, predicate) => findAstJsxOpenings(root, predicate ? (_name, node) => predicate(node) : null);
function getVarInit(program, varName) {
  let found = null;
  walkAst(program, node => {
    if (!found && node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.id.name === varName) found = node.init;
  });
  return found;
}

function createAutoCloseTestFixture() {
  const clock = createFakeClock();
  const state = { closeCount: 0 };
  const machine = createSidebarSearchAutoCloseMachine({
    initialOpen: true,
    initialQuery: "",
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onAutoClose: () => {
      state.closeCount += 1;
    },
  });
  return { clock, machine, getCloseCount: () => state.closeCount };
}

function saveGlobalProps(...keys) {
  const saved = keys.map(key => ({
    key,
    hadOwn: Object.prototype.hasOwnProperty.call(globalThis, key),
    desc: Object.getOwnPropertyDescriptor(globalThis, key),
  }));
  return () => {
    for (const { key, hadOwn, desc } of saved) {
      if (!hadOwn) delete globalThis[key];
      else if (desc) Object.defineProperty(globalThis, key, desc);
    }
  };
}

const sharedShellSsrLoader = createWorkspaceSsrLoader(REPO_ROOT);
let sharedShellSsrPromise = null;
async function getSharedShellSsrServer() {
  if (!sharedShellSsrPromise) {
    sharedShellSsrPromise = sharedShellSsrLoader.getSsr();
  }
  return sharedShellSsrPromise;
}

function createPendingHostHooksFixture(pendingMod, { deviceId, threadId, saveDraft = async () => {}, showNotice = () => {} }) {
  const scope = JSON.stringify([deviceId, 1]);
  return pendingMod.createWorkspacePendingHostHooks({
    auth: { getState: () => ({ deviceId, authScope: scope }) },
    composer: { loadDraft: async () => null, saveDraft, deleteDraft: async () => {}, cancelPromptOptimizationsForThread: () => {} },
    conversation: { selectAndLoadThread: async () => {}, reloadThread: async () => {} },
    sidebar: { loadSidebar: async () => {} },
    approval: { reloadQueue: async () => {}, handleQueueMutationEvent: () => {} },
    stores: {
      threadLive: threadLiveStoreMod.createThreadLiveStore(),
      receipt: { getState: () => ({ owners: {}, clearPending: () => {}, setPending: () => {} }) },
      streamPacer: { clearThread: () => {} },
    },
    getSelectedThreadId: () => threadId,
    showNotice,
    getRecoveryScope: () => scope,
    setRecoveryScope: () => {},
  });
}

const {
  MACOS_TRAFFIC_LIGHTS_TOP_INSET_PX,
  MAIN_NAV_BUTTON_RADIUS_PX,
  MAIN_NAV_BUTTON_SIZE_PX,
  MAIN_NAV_PADDING_X_PX,
  MAIN_NAV_UPDATE_GAP_PX,
  MAIN_NAV_WIDTH_PX,
  MOBILE_BOTTOM_NAV_HEIGHT_PX,
  MOBILE_NAV_BREAKPOINT_PX,
  SESSION_STATUS_DEFINITIONS,
  SESSION_VISUAL_STATES,
  SIDEBAR_SEARCH_AUTO_CLOSE_MS,
  THREAD_RENAME_MAX_LENGTH,
  buildPriorityHeaderMenuItems,
  buildProjectContextMenuItems,
  buildProjectExpandMoreSentinel,
  buildThreadContextMenuItems,
  canAccessNavRoute,
  canShowLogoutAction,
  clampUpdateDownloadPercent,
  createSidebarSearchAutoCloseMachine,
  filterAndFlattenSidebar,
  formatDesktopUpdateBadgeText,
  formatDesktopUpdateTooltipText,
  formatSessionIdForCopy,
  formatSidebarRelativeTime,
  getInstanceFilterSummary,
  getMainNavItems,
  getMainNavigationPlan,
  isSameVersionPatchUpdate,
  normalizeInstanceFilter,
  normalizeSessionVisualState,
  parseProjectExpandMoreSentinel,
  resolveSafeNavRoute,
  resolveSessionStatus,
  resolveThreadSecondaryBadges,
  shouldShowDesktopUpdateBadge,
  shouldUseMobileBottomNav,
  toggleInstanceFilterSelection,
  validateThreadRenameTitle,
} = shellModel;

const {
  DEFAULT_PROJECT_THREAD_LIMIT,
  DEFAULT_RECENT_LIMIT,
  OWNERSHIP_RETRY_DELAY_MS,
  PENDING_DELETION_POLL_DELAYS_MS,
  PRIORITY_DEMOTION_DRAFT_LEAVE_DELAY_MS,
  PRIORITY_DEMOTION_IDLE_GRACE_MS,
  PRIORITY_DEMOTION_LEAVE_DELAY_MS,
  SIDEBAR_READ_SUPPRESSION_WINDOW_MS,
  THREAD_DELETION_STORAGE_KEY,
  computeUnreadBadgeCount,
  createSelectedThreadReconciler,
  createSidebarSearchAutoCloseController,
  createSidebarStore,
  fromSharedSidebarMode,
  groupRecentThreadsByDate,
  isRecentPriorityPendingState,
  normalizeDeletionErrorMessage,
  prepareRecentSidebarView,
  preserveClearableIdsOnConcurrentUpdate,
  reconcileRecentPriorityStatusState,
  toSharedSidebarMode,
} = sidebarStoreMod;

/* ============================================================================
 * 1. 主导航跨端隔离、路由边界与尺寸规范
 * ========================================================================== */

test("主导航尺寸常量与跨端隔离：Desktop 2+1 vs Web/PWA/Android 仅会话+设置", () => {
  // 布局硬性尺寸常量校验
  assert.equal(MAIN_NAV_WIDTH_PX, 52);
  assert.equal(MAIN_NAV_BUTTON_SIZE_PX, 36);
  assert.equal(MAIN_NAV_PADDING_X_PX, 8);
  assert.equal(MAIN_NAV_BUTTON_RADIUS_PX, 10);
  assert.equal(MAIN_NAV_UPDATE_GAP_PX, 8);
  assert.equal(MOBILE_BOTTOM_NAV_HEIGHT_PX, 60);
  assert.equal(MOBILE_NAV_BREAKPOINT_PX, 760);
  assert.ok(MACOS_TRAFFIC_LIGHTS_TOP_INSET_PX >= 32);

  // Desktop 本机端：固定 2 主项（会话、远程会话）+ 底部设置，无退出登录
  const desktopPlan = getMainNavigationPlan("desktop");
  assert.deepEqual(
    desktopPlan.primaryItems.map(item => item.id),
    ["sessions", "remote-access"],
  );
  assert.equal(desktopPlan.settingsItem.id, "settings");
  assert.equal(desktopPlan.showLogout, false);
  assert.equal(desktopPlan.allowDesktopUpdateEntry, true);
  assert.equal(canShowLogoutAction("desktop"), false);

  // Desktop 禁用 remote-access 能力时仅隐藏远程会话
  const desktopNoRemote = getMainNavItems("desktop", { desktopRemoteAccess: false });
  assert.deepEqual(
    desktopNoRemote.map(item => item.id),
    ["sessions", "settings"],
  );

  // Web / PWA / Android：仅显示 sessions + settings，严禁暴露远程会话、代理管理器或日志
  for (const remotePlatform of ["web", "pwa", "android"]) {
    const plan = getMainNavigationPlan(remotePlatform);
    assert.deepEqual(
      plan.primaryItems.map(item => item.id),
      ["sessions"],
      `${remotePlatform} 顶栏仅允许会话入口`,
    );
    assert.deepEqual(plan.allowedRoutes, ["sessions", "settings"]);
    assert.equal(plan.showLogout, true);
    assert.equal(plan.allowDesktopUpdateEntry, false);
    assert.equal(canAccessNavRoute(remotePlatform, "sessions"), true);
    assert.equal(canAccessNavRoute(remotePlatform, "settings"), true);
    assert.equal(canAccessNavRoute(remotePlatform, "remote-access"), false, `${remotePlatform} 严禁开放远程会话配置`);
    assert.equal(canAccessNavRoute(remotePlatform, "proxy-manager"), false);
    assert.equal(resolveSafeNavRoute(remotePlatform, "remote-access"), "sessions");
    assert.equal(resolveSafeNavRoute(remotePlatform, "settings"), "settings");
  }
});

test("移动端底部双按钮导航切换规则：桌面端永不切换，Android 始终切换，Web/PWA 按 <=760px 或粗指针切换", () => {
  // Desktop 缩窄视口或粗指针也绝不切换为移动端底部退出栏
  assert.equal(shouldUseMobileBottomNav("desktop", { viewportWidth: 360, isCoarseNoHover: true }), false);
  assert.equal(shouldUseMobileBottomNav("desktop", { viewportWidth: 1280, isCoarseNoHover: false }), false);

  // Android 无论横竖屏始终使用移动端底栏
  assert.equal(shouldUseMobileBottomNav("android", { viewportWidth: 1440, isCoarseNoHover: false }), true);
  assert.equal(shouldUseMobileBottomNav("android", { viewportWidth: 390, isCoarseNoHover: true }), true);

  // Web / PWA 响应式断点（UI-045 单一真源）：桌面 OS 宽屏粗指针保持桌面主导航，仅 <= 760px 或移动 OS（含横屏）切入移动端底栏
  for (const webPlatform of ["web", "pwa"]) {
    assert.equal(shouldUseMobileBottomNav(webPlatform, { viewportWidth: 760, isCoarseNoHover: false }), true);
    assert.equal(shouldUseMobileBottomNav(webPlatform, { viewportWidth: 761, isCoarseNoHover: false }), false);
    assert.equal(shouldUseMobileBottomNav(webPlatform, { viewportWidth: 1024, isCoarseNoHover: true }), false);
    assert.equal(shouldUseMobileBottomNav(webPlatform, { viewportWidth: 1024, isMobileOs: true }), true);
  }
});

/* ============================================================================
 * 2. 桌面端自动更新角标条件与文案
 * ========================================================================== */

test("桌面端自动更新角标：仅 desktop 主工作区在可用/下载/校验/已下载/拉起态显示，非桌面端一律隐藏", () => {
  for (const visibleStatus of ["available", "downloading", "verifying", "ready", "launching"]) {
    assert.equal(shouldShowDesktopUpdateBadge("desktop", { status: visibleStatus, latestVersion: "1.9.0" }), true);
    // 独立会话窗口不挂载自动更新入口
    assert.equal(shouldShowDesktopUpdateBadge("desktop", { status: visibleStatus, latestVersion: "1.9.0" }, { isSessionWindow: true }), false);
    // 非桌面端一律隐藏
    for (const remotePlatform of ["web", "pwa", "android"]) {
      assert.equal(shouldShowDesktopUpdateBadge(remotePlatform, { status: visibleStatus, latestVersion: "1.9.0" }), false);
    }
  }

  // 无更新 / 检查中 / 隐藏态错误均不展示
  assert.equal(shouldShowDesktopUpdateBadge("desktop", null), false);
  assert.equal(shouldShowDesktopUpdateBadge("desktop", { status: "idle" }), false);
  assert.equal(shouldShowDesktopUpdateBadge("desktop", { status: "checking" }), false);
  assert.equal(shouldShowDesktopUpdateBadge("desktop", { status: "error", visibleOnError: false }), false);
  assert.equal(shouldShowDesktopUpdateBadge("desktop", { status: "error", visibleOnError: true }), true);

  // 版本微胶囊与同版本补丁文案
  assert.equal(formatDesktopUpdateBadgeText({ currentVersion: "1.8.0", latestVersion: "v1.9.0" }), "1.9.0");
  assert.equal(isSameVersionPatchUpdate({ currentVersion: "1.9.0", currentBuild: 1, latestVersion: "1.9.0", latestBuild: 2 }), true);
  assert.equal(formatDesktopUpdateBadgeText({ currentVersion: "1.9.0", currentBuild: 1, latestVersion: "1.9.0", latestBuild: 2 }), "补丁");

  // 下载百分比钳位在 0~99
  assert.equal(clampUpdateDownloadPercent(-5), 0);
  assert.equal(clampUpdateDownloadPercent(42.6), 43);
  assert.equal(clampUpdateDownloadPercent(100), 99);
  assert.match(formatDesktopUpdateTooltipText({ status: "downloading", latestVersion: "1.9.0", progressPercent: 68 }), /68%/);
  assert.match(formatDesktopUpdateTooltipText({ status: "ready", latestVersion: "1.9.0" }), /点击直接安装/);
});

/* ============================================================================
 * 3. 会话 9 态状态模型与优先级裁决
 * ========================================================================== */

test("会话 9 态状态模型：完整 9 态映射、优先级 1..9、仅 running 启用 sessionActive 彗星环动效", () => {
  assert.equal(SESSION_VISUAL_STATES.length, 9);
  assert.deepEqual(
    [...SESSION_VISUAL_STATES],
    ["occupied", "waitingApproval", "waitingInput", "running", "error", "unread", "background", "scheduled", "idle"],
  );

  // 优先级 1..9 严格递增且仅 running 启用 sessionActive 彗星动效
  SESSION_VISUAL_STATES.forEach((state, idx) => {
    const def = SESSION_STATUS_DEFINITIONS[state];
    assert.equal(def.priority, idx + 1);
    assert.ok(def.defaultAriaLabel.length > 0);
    if (state === "running") {
      assert.equal(def.usesCometAnimation, true);
      assert.equal(def.icon, "sessionActive");
    } else {
      assert.equal(def.usesCometAnimation, false, `${state} 不得启用 sessionActive 彗星动效`);
    }
  });

  const fixedNow = new Date(2026, 11, 15, 14, 0, 0).getTime();
  const sameDayFuture = new Date(2026, 11, 15, 18, 30, 0).getTime();

  // 全态并存时严格遵循优先级 1 > 2 > 3 > 4 > 5 > 6 > 7 > 8 > 9
  const allSignals = {
    externalWriter: true,
    requests: [{ method: "item/commandExecution/requestApproval" }, { method: "item/tool/requestUserInput" }],
    running: true,
    lastTurnOutcome: { status: "failed", kind: "rateLimit" },
    unread: true,
    backgroundTaskItems: [{ id: "bg-1" }, { id: "bg-2" }],
    scheduledMessageSummary: { count: 2, nextSendAtMs: sameDayFuture },
  };

  // 1. occupied 最高
  assert.equal(resolveSessionStatus(allSignals, fixedNow).state, "occupied");
  // 2. waitingApproval（同时存在审批与回复时显示审批图标 + 合并文案）
  const approvalAndReply = resolveSessionStatus({ ...allSignals, externalWriter: false }, fixedNow);
  assert.equal(approvalAndReply.state, "waitingApproval");
  assert.equal(approvalAndReply.icon, "textCheck");
  assert.equal(approvalAndReply.ariaLabel, "等待你的回复或审批");
  // 3. waitingInput（仅回复请求）
  const replyOnly = resolveSessionStatus({ ...allSignals, externalWriter: false, requests: [{ method: "item/tool/requestUserInput" }] }, fixedNow);
  assert.equal(replyOnly.state, "waitingInput");
  assert.equal(replyOnly.icon, "chatMore");
  assert.equal(replyOnly.ariaLabel, "等待你的回复");
  // 未知待处理请求绝不猜成审批，保留三点气泡与综合文案
  const unknownWaiting = resolveSessionStatus({ waiting: true }, fixedNow);
  assert.equal(unknownWaiting.state, "waitingInput");
  assert.equal(unknownWaiting.icon, "chatMore");
  assert.equal(unknownWaiting.ariaLabel, "等待你的回复或审批");
  // 4. running（启用 sessionActive 星轨彗星）
  const runningState = resolveSessionStatus({ ...allSignals, externalWriter: false, requests: [] }, fixedNow);
  assert.equal(runningState.state, "running");
  assert.equal(runningState.usesCometAnimation, true);
  assert.equal(runningState.icon, "sessionActive");
  // 5. error（区分流量限制与常规执行失败）
  const rateLimitErr = resolveSessionStatus({ ...allSignals, externalWriter: false, requests: [], running: false }, fixedNow);
  assert.equal(rateLimitErr.state, "error");
  assert.equal(rateLimitErr.ariaLabel, "触发流量限制");
  assert.equal(resolveSessionStatus({ lastTurnOutcome: { status: "failed" } }, fixedNow).ariaLabel, "执行失败");
  // 6. unread
  const unreadState = resolveSessionStatus({ ...allSignals, externalWriter: false, requests: [], running: false, lastTurnOutcome: null }, fixedNow);
  assert.equal(unreadState.state, "unread");
  assert.equal(unreadState.icon, "unreadDot");
  // 7. background
  const bgState = resolveSessionStatus({ ...allSignals, externalWriter: false, requests: [], running: false, lastTurnOutcome: null, unread: false }, fixedNow);
  assert.equal(bgState.state, "background");
  assert.equal(bgState.icon, "terminal");
  assert.equal(bgState.ariaLabel, "后台任务运行中 · 2 项");
  // 8. scheduled
  const scheduledState = resolveSessionStatus(
    {
      ...allSignals,
      externalWriter: false,
      requests: [],
      running: false,
      lastTurnOutcome: null,
      unread: false,
      backgroundTaskItems: [],
    },
    fixedNow,
  );
  assert.equal(scheduledState.state, "scheduled");
  assert.equal(scheduledState.icon, "clock");
  assert.equal(scheduledState.ariaLabel, "待定时发送 2 条，最近：今天 18:30");
  // 9. idle
  const idleState = resolveSessionStatus({}, fixedNow);
  assert.equal(idleState.state, "idle");
  assert.equal(idleState.icon, null);

  // 严格对齐基线 6072e9be6 assets/harness/session-status.js：仅接受 9 态内部名与基线状态名，拒绝未登记别名
  assert.equal(normalizeSessionVisualState("active"), "running");
  assert.equal(normalizeSessionVisualState("approval"), "waitingApproval");
  assert.equal(normalizeSessionVisualState("reply"), "waitingInput");
  assert.equal(normalizeSessionVisualState("waiting"), "waitingInput");
  assert.equal(normalizeSessionVisualState("inProgress"), null);
  assert.equal(normalizeSessionVisualState("failed"), null);
  assert.equal(normalizeSessionVisualState("rateLimit"), null);
  assert.equal(normalizeSessionVisualState("queued"), null);
  assert.equal(normalizeSessionVisualState("completed"), null);
  assert.equal(normalizeSessionVisualState("archived"), null);
  assert.equal(normalizeSessionVisualState("disconnected"), null);
  // 缺少 nextSendAtMs 的 scheduledMessageCount 与孤立 backgroundTaskCount 不得触发非基线兜底
  assert.equal(resolveSessionStatus({ scheduledMessageCount: 2 }, fixedNow).state, "idle");
  assert.equal(resolveSessionStatus({ backgroundTaskCount: 1 }, fixedNow).state, "idle");
  assert.equal(resolveSessionStatus({ displayStatus: { state: "queued", label: "排队中" } }, fixedNow).state, "idle");
});

/* ============================================================================
 * 4. 实例多选筛选、置顶保序、折叠态保留与右键菜单跨端裁剪
 * ========================================================================== */

test("实例多选筛选、置顶项目/会话保序、WSL 实例隔离与折叠态保留", () => {
  const instances = [
    { id: "codex:local", backend: "codex", label: "Codex 本机", enabled: true },
    { id: "claude:wsl:wsl-elves-us", backend: "claude", label: "Claude (wsl-elves-us)", wslDistribution: "wsl-elves-us", enabled: true },
    { id: "antigravity:local", backend: "antigravity", label: "Antigravity 本机", enabled: true },
    { id: "claude:wsl:disabled-box", backend: "claude", label: "已禁用实例", wslDistribution: "disabled-box", enabled: false },
  ];

  // 多选切换逻辑：all -> 单选 -> 多选 -> 取消回 all，禁用实例不可选
  assert.deepEqual(toggleInstanceFilterSelection("all", "codex:local", instances), ["codex:local"]);
  assert.deepEqual(toggleInstanceFilterSelection(["codex:local"], "claude:wsl:wsl-elves-us", instances), ["codex:local", "claude:wsl:wsl-elves-us"]);
  assert.equal(toggleInstanceFilterSelection(["codex:local"], "codex:local", instances), "all");
  assert.equal(toggleInstanceFilterSelection(["codex:local"], "all", instances), "all");
  assert.deepEqual(toggleInstanceFilterSelection(["codex:local"], "claude:wsl:disabled-box", instances), ["codex:local"]);
  assert.equal(normalizeInstanceFilter(["claude:wsl:disabled-box"], instances), "all");

  assert.equal(getInstanceFilterSummary("all", instances).label, "全部会话");
  assert.equal(getInstanceFilterSummary("all", instances).isWsl, false);
  const localSummary = getInstanceFilterSummary(["codex:local"], instances);
  assert.equal(localSummary.iconBackend, "codex");
  assert.equal(localSummary.isWsl, false);
  const wslSummary = getInstanceFilterSummary(["claude:wsl:wsl-elves-us"], instances);
  assert.equal(wslSummary.iconBackend, "claude");
  assert.equal(wslSummary.isWsl, true);
  const multiSummary = getInstanceFilterSummary(["codex:local", "antigravity:local"], instances);
  assert.equal(multiSummary.label, "已选 2 个会话实例");
  assert.equal(multiSummary.isWsl, false);

  const groups = [
    {
      id: "proj-regular",
      name: "常规前端项目",
      instanceId: "codex:local",
      backend: "codex",
      pinned: false,
      threads: [
        { id: "t-codex-1", title: "重构侧栏列表", instanceId: "codex:local", backend: "codex", updatedAtMs: 1000 },
        { id: "t-disabled", title: "禁用实例的会话", instanceId: "claude:wsl:disabled-box", backend: "claude" },
      ],
    },
    {
      id: "proj-pinned",
      name: "置顶核心仓库",
      instanceId: "claude:wsl:wsl-elves-us",
      backend: "claude",
      pinned: true,
      threads: [
        { id: "t-claude-pin", title: "WSL 调试会话", instanceId: "claude:wsl:wsl-elves-us", backend: "claude", pinned: true },
        { id: "t-agy-1", title: "Antigravity ACP 验证", instanceId: "antigravity:local", backend: "antigravity" },
      ],
    },
    {
      id: "proj-empty-codex",
      name: "空 Codex 项目",
      instanceId: "codex:local",
      backend: "codex",
      pinned: false,
      threads: [],
    },
  ];

  // 1. 全选无搜索词：置顶项目排第一、禁用实例过滤、空 Codex 项目保留、折叠态保持
  const full = filterAndFlattenSidebar({
    groups,
    instances,
    instanceFilter: "all",
    query: "",
    collapsedProjectIds: new Set(["proj-regular"]),
  });

  // 禁用实例会话被隔离
  assert.equal(
    full.flattenedItems.some(row => row.kind === "thread" && row.threadId === "t-disabled"),
    false,
  );
  // 置顶分区优先且包含置顶会话
  assert.equal(full.flattenedItems[0].kind, "section");
  assert.equal(full.flattenedItems[1].kind, "thread");
  assert.equal(full.flattenedItems[1].threadId, "t-claude-pin");

  // 置顶项目在普通项目之前
  const projectRows = full.flattenedItems.filter(row => row.kind === "project");
  assert.deepEqual(
    projectRows.map(row => row.projectId),
    ["proj-pinned", "proj-regular", "proj-empty-codex"],
  );
  // 折叠项目不展开子会话
  const regularRow = projectRows.find(row => row.projectId === "proj-regular");
  assert.equal(regularRow.collapsed, true);
  assert.equal(
    full.flattenedItems.some(row => row.kind === "thread" && row.threadId === "t-codex-1"),
    false,
  );

  // 2. 多选筛选仅看 Claude WSL + Antigravity：Codex 空项目与 Codex 会话不出现
  const filteredByInstances = filterAndFlattenSidebar({
    groups,
    instances,
    instanceFilter: ["claude:wsl:wsl-elves-us", "antigravity:local"],
    query: "",
  });
  assert.deepEqual(
    filteredByInstances.flattenedItems.filter(row => row.kind === "project").map(row => row.projectId),
    ["proj-pinned"],
  );
  assert.deepEqual(
    filteredByInstances.flattenedItems.filter(row => row.kind === "thread").map(row => row.threadId),
    ["t-claude-pin", "t-agy-1"],
  );
  const sharedProject = { ...groups[2], projectInstanceIds: ["antigravity:local", "claude:local"] };
  const shared = filterAndFlattenSidebar({ groups: [sharedProject], instances, instanceFilter: ["antigravity:local"], query: "" });
  assert.deepEqual(
    shared.flattenedItems.filter(row => row.kind === "project").map(row => row.projectId),
    ["proj-empty-codex"],
  );
  assert.equal(
    shared.flattenedItems.some(row => row.kind === "thread"),
    false,
  );

  // 3. 标题关键词筛选：可匹配项目名称与会话标题，严禁检索非标题字段（如假想消息正文）
  const byTitle = filterAndFlattenSidebar({
    groups,
    instances,
    instanceFilter: "all",
    query: "ACP",
  });
  assert.deepEqual(
    byTitle.flattenedItems.filter(row => row.kind === "thread").map(row => row.threadId),
    ["t-agy-1"],
  );
  const byProjectName = filterAndFlattenSidebar({
    groups,
    instances,
    instanceFilter: "all",
    query: "空 Codex",
  });
  assert.deepEqual(
    byProjectName.flattenedItems.filter(row => row.kind === "project").map(row => row.projectId),
    ["proj-empty-codex"],
  );
});

test("无 Codex 边界（场景 A）：手动添加文件夹 instanceId 为空时在仅启用 Claude / WSL Claude / Antigravity 下保持可见", () => {
  const projected = viewProjectors.projectSidebarData({
    projects: [
      { id: "elves-project-manual-null", name: "手动目录Null", cwd: "E:/manual-null", instanceId: null, threads: [] },
      { id: "elves-project-manual-empty", name: "手动目录Empty", cwd: "E:/manual-empty", instanceId: "", threads: [] },
      { id: "elves-project-codex-only", name: "仅Codex目录", cwd: "E:/codex-only", instanceId: "codex:local", threads: [] },
    ],
    threads: [],
    pinned: [],
    nextCursor: null,
    hasMore: false,
  });
  assert.equal(projected.groups[0].instanceId, undefined, "instanceId: null 须归一化为 undefined");
  assert.equal(projected.groups[1].instanceId, undefined, "instanceId: 空串 须归一化为 undefined");
  assert.equal(projected.groups[2].instanceId, "codex:local");

  for (const enabledOnly of [
    [{ id: "claude:local", backend: "claude", enabled: true, ready: true, label: "Claude" }],
    [{ id: "claude:wsl:wsl-elves-us", backend: "claude", enabled: true, ready: true, label: "Claude WSL" }],
    [{ id: "antigravity:local", backend: "antigravity", enabled: true, ready: true, label: "Antigravity" }],
  ]) {
    const res = filterAndFlattenSidebar({
      groups: projected.groups,
      instances: enabledOnly,
      instanceFilter: "all",
      query: "",
    });
    assert.deepEqual(
      res.flattenedItems.filter(row => row.kind === "project").map(row => row.projectId),
      ["elves-project-manual-null", "elves-project-manual-empty"],
      `仅启用 ${enabledOnly[0].id} 时无会话的手动添加文件夹必须可见，且仅归属 codex:local 的空项目不可见`,
    );
  }
});

test("OPT-026：部分侧栏快照不补回已移除项目的旧最近或置顶会话，不按相同目录误伤其他会话", async () => {
  const { mergeIncompleteSidebar } = await importWorkspaceModule("apps/elves-workspace/src/protocol/sidebar/list-state.ts");
  const hidden = { id: "hidden", projectId: "a" };
  const legacy = { id: "legacy" };
  const unrelated = { id: "elsewhere", projectId: "b", cwd: "D:/repo" };
  const previous = {
    nativeBridge: "harness",
    projects: [
      { id: "a", threads: [hidden, legacy] },
      { id: "b", threads: [unrelated] },
    ],
    recent: [hidden, legacy, unrelated, { id: "none", cwd: "D:/repo", projectId: null }],
    pinnedThreads: [hidden, legacy, unrelated],
  };
  const current = { nativeBridge: "harness", complete: false, projects: [{ id: "b", threads: [] }], removedProjectIds: ["a"], recent: [], pinnedThreads: [] };
  const merged = mergeIncompleteSidebar(previous, current);
  assert.deepEqual(
    merged.recent.map(t => t.id),
    ["elsewhere", "none"],
  );
  assert.deepEqual(merged.pinnedThreads, [unrelated]);
  assert.deepEqual(merged.projects[0].threads, [unrelated]);
  assert.equal(previous.recent.length, 4);
});

test("右键菜单跨端裁剪与相对时间格式化", () => {
  // 项目菜单：Desktop 允许「在本地应用打开」，Web/PWA/Android 严禁展示且不留禁用占位；各端均提供「复制工作路径」且无可用目录时置灰禁用。
  const desktopProjectMenu = buildProjectContextMenuItems({ pinned: false, platform: "desktop", canOpenInLocalApp: true });
  assert.deepEqual(
    desktopProjectMenu.map(item => item.id),
    ["new-session", "toggle-pin-project", "open-in-local", "copy-cwd", "remove-project"],
  );
  const desktopCopyCwd = desktopProjectMenu.find(item => item.id === "copy-cwd");
  assert.equal(desktopCopyCwd?.label, "复制工作路径");
  assert.equal(desktopCopyCwd?.icon, "folderClosed");
  assert.equal(desktopCopyCwd?.separatorBefore, undefined);
  assert.equal(desktopCopyCwd?.disabled, false);
  assert.equal(
    buildProjectContextMenuItems({ platform: "desktop", canOpenInExplorer: true, copyWorkingPathDisabled: true }).find(item => item.id === "copy-cwd")
      ?.disabled,
    true,
  );
  for (const remotePlatform of ["web", "pwa", "android"]) {
    const remoteProjectMenu = buildProjectContextMenuItems({ pinned: true, platform: remotePlatform, canOpenInLocalApp: true });
    assert.deepEqual(
      remoteProjectMenu.map(item => item.id),
      ["new-session", "toggle-pin-project", "copy-cwd", "remove-project"],
    );
  }
  for (const platform of ["desktop", "web", "pwa", "android"]) {
    const remove = buildProjectContextMenuItems({ platform }).at(-1);
    assert.equal(remove.id, "remove-project");
    assert.equal(remove.label, "移除项目");
    assert.equal(remove.separatorBefore, true);
    assert.equal(remove.danger, true);
    const readOnlyMenu = buildProjectContextMenuItems({ platform, readOnly: true });
    assert.equal(readOnlyMenu.find(item => item.id === "remove-project")?.disabled, true);
    assert.equal(readOnlyMenu.find(item => item.id === "copy-cwd")?.disabled, false);
  }

  // 会话菜单：Desktop 含独立窗口与本地应用打开，远程端裁剪；运行中隐藏标记已读/未读
  const runningThread = { id: "th-1", title: "运行中", cwd: "E:/repo", running: true };
  const runningDesktopMenu = buildThreadContextMenuItems({
    thread: runningThread,
    status: resolveSessionStatus(runningThread),
    platform: "desktop",
    canOpenInWindow: true,
    canOpenInLocalApp: true,
  });
  assert.equal(
    runningDesktopMenu.some(item => item.id === "toggle-read"),
    false,
  );
  assert.equal(
    runningDesktopMenu.some(item => item.id === "open-in-window"),
    true,
  );
  assert.equal(
    runningDesktopMenu.some(item => item.id === "open-in-local"),
    true,
  );

  const idleThread = { id: "th-2", title: "已完成", cwd: "E:/repo", unread: true };
  const webThreadMenu = buildThreadContextMenuItems({
    thread: idleThread,
    status: resolveSessionStatus(idleThread),
    platform: "web",
    canOpenInWindow: true,
    canOpenInLocalApp: true,
    inPrioritySection: true,
  });
  assert.equal(
    webThreadMenu.some(item => item.id === "open-in-window"),
    false,
  );
  assert.equal(
    webThreadMenu.some(item => item.id === "open-in-local"),
    false,
  );
  assert.equal(webThreadMenu.find(item => item.id === "toggle-read")?.label, "标记为已读");
  assert.equal(
    webThreadMenu.some(item => item.id === "remove-from-priority"),
    true,
  );

  // 相对时间
  const now = new Date(2026, 11, 15, 15, 0, 0).getTime();
  assert.equal(formatSidebarRelativeTime(now - 20_000, now), "刚刚");
  assert.equal(formatSidebarRelativeTime(now - 5 * 60_000, now), "5 分钟前");
  assert.equal(formatSidebarRelativeTime(now - 3 * 3_600_000, now), "3 小时前");
  assert.equal(formatSidebarRelativeTime(now - 26 * 3_600_000, now), "昨天");
});

/* ============================================================================
 * 5. 4 秒空搜索自动收起纯状态机全分支
 * ========================================================================== */

test("4 秒空搜索自动收起：常规延迟、非空（含纯空格）保留、IME 组词保护", () => {
  assert.equal(SIDEBAR_SEARCH_AUTO_CLOSE_MS, 4000);

  const { clock, machine, getCloseCount } = createAutoCloseTestFixture();

  // 1. 焦点离开空搜索框：3999ms 不关，4000ms 关闭
  machine.onFocusIn("external");
  assert.equal(machine.hasPendingTimer(), true);
  clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_MS - 1);
  assert.equal(getCloseCount(), 0);
  clock.advance(1);
  assert.equal(getCloseCount(), 1);
  assert.equal(machine.getSnapshot().open, false);

  // 2. 搜索框非空（含纯空格）绝不启动倒计时，也不受侧栏隐藏即时关闭影响
  for (const nonEmpty of ["elves", "   "]) {
    machine.setOpen(true);
    machine.setQuery(nonEmpty);
    machine.onFocusIn("external");
    assert.equal(machine.hasPendingTimer(), false, `query=${JSON.stringify(nonEmpty)} 不得启动倒计时`);
    clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_MS * 3);
    assert.equal(getCloseCount(), 1);
    assert.equal(machine.onSidebarVisibilityChange(false), false, "非空搜索框在侧栏隐藏时仍须保留");
  }

  // 3. IME 组合输入中（composing === true）绝不启动倒计时；若在点击外部按住期间结束组词且仍为空，松手后正常启动 4000ms
  machine.setOpen(true);
  machine.setQuery("");
  machine.onCompositionStart();
  machine.onFocusIn("external");
  assert.equal(machine.hasPendingTimer(), false, "IME 组词期间不得启动倒计时");
  machine.onPointerDown({ area: "external", button: 0, pointerId: 7, isPrimary: true });
  machine.onCompositionEnd("");
  machine.onPointerUp({ area: "external", pointerId: 7 });
  assert.equal(machine.hasPendingTimer(), true, "组词在 pointerdown-pointerup 间结束且为空时须启动 4000ms 倒计时");
  clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_MS);
  assert.equal(getCloseCount(), 2);
});

test("4 秒空搜索自动收起：搜索框内 pointerdown 暂停、释放后重置 4000ms、copy / contextmenu 续期", () => {
  const { clock, machine, getCloseCount } = createAutoCloseTestFixture();

  // 先进入外部焦点启动倒计时，推进 3500ms
  machine.onFocusIn("external");
  clock.advance(3500);
  assert.equal(getCloseCount(), 0);

  // 搜索框内 pointerdown 立即暂停倒计时；即使长按超过 10 秒也不收起
  machine.onPointerDown({ area: "search", button: 0, pointerId: 1, isPrimary: true });
  assert.equal(machine.hasPendingTimer(), false, "搜索框内 pointerdown 必须暂停倒计时");
  clock.advance(10_000);
  assert.equal(getCloseCount(), 0);

  // 释放指针后（焦点未回到搜索相关区域），重置完整 4000ms 倒计时
  machine.onPointerUp({ area: "search", pointerId: 1 });
  assert.equal(machine.hasPendingTimer(), true, "释放后须重置 4000ms 倒计时");
  clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_MS - 500);
  assert.equal(getCloseCount(), 0);

  // 外部触发 copy 重置完整 4000ms 倒计时
  machine.onCopy("external");
  clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_MS - 500);
  assert.equal(getCloseCount(), 0, "触发 copy 后须刷新完整 4000ms 窗口");

  // 外部触发 contextmenu 重置完整 4000ms 倒计时
  machine.onContextMenu("external");
  clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_MS - 1);
  assert.equal(getCloseCount(), 0, "触发 contextmenu 后未满 4000ms 不得收起");
  clock.advance(1);
  assert.equal(getCloseCount(), 1);

  // 重新打开并验证：搜索框/相关弹层活跃期间，迟到的 copy 不得误重启倒计时
  machine.setOpen(true);
  machine.onFocusIn("search");
  machine.onCopy("external");
  assert.equal(machine.hasPendingTimer(), false, "焦点在搜索框内时 copy 不得启动倒计时");

  machine.onFocusIn("external");
  machine.setRelatedPopupOpen(true);
  machine.onCopy("external");
  assert.equal(machine.hasPendingTimer(), false, "相关筛选菜单展开期间 copy 不得启动倒计时");
});

test("4 秒空搜索自动收起：侧栏隐藏立即关闭、window blur 不关闭且复位拖拽态、dispose 清理", () => {
  const { clock, machine, getCloseCount } = createAutoCloseTestFixture();

  // 1. 外部主按键拖选期间（含次指针干扰）暂停倒计时；鼠标拖出窗口外松手移回经 pointermove 兜底结算
  machine.onFocusIn("external");
  machine.onPointerDown({ area: "external", button: 0, pointerId: 10, isPrimary: true });
  machine.onPointerDown({ area: "external", button: 0, pointerId: 11, isPrimary: false });
  machine.onPointerUp({ area: "external", pointerId: 11 });
  assert.equal(machine.hasPendingTimer(), false);
  machine.onPointerMove({ area: "external", pointerType: "mouse", pointerId: 10, buttons: 0 });
  assert.equal(machine.hasPendingTimer(), true);

  // 2. window blur（切换外部窗口）绝不触发关闭，同时复位未闭合拖拽态防止卡死
  machine.onPointerDown({ area: "external", button: 0, pointerId: 20, isPrimary: true });
  machine.onWindowBlur();
  assert.equal(machine.getSnapshot().externalPrimaryPointerDown, false);
  assert.equal(machine.hasPendingTimer(), false);
  clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_MS * 3);
  assert.equal(getCloseCount(), 0, "window blur 绝不能触发自动关闭");

  // 切回后外部聚焦仍可正常倒计时，未被拖拽态卡死
  machine.onFocusIn("external");
  assert.equal(machine.hasPendingTimer(), true);

  // 3. 侧栏隐藏/折叠时立即同步关闭空搜索框
  assert.equal(machine.onSidebarVisibilityChange(false), true);
  assert.equal(getCloseCount(), 1);
  assert.equal(machine.getSnapshot().open, false);

  // 4. dispose 后已挂起的定时器不再触发
  machine.setOpen(true);
  machine.onFocusIn("external");
  assert.equal(machine.hasPendingTimer(), true);
  machine.dispose();
  clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_MS * 2);
  assert.equal(getCloseCount(), 1, "dispose 后旧定时器不得继续触发");
});

/* ============================================================================
 * 6. 源码合规守卫（边界、范围禁令、术语、原语复用）
 * ========================================================================== */

test("源码合规守卫：严禁 OPT-016 / OPT-020 / 代理管理器泄露 / 旧术语 / dangerouslySetInnerHTML", () => {
  const shellRelDir = "apps/elves-workspace/src/workspace/shell";
  const shellDir = path.join(REPO_ROOT, shellRelDir);
  const files = readdirSync(shellDir).filter(name => name.endsWith(".ts") || name.endsWith(".tsx"));

  for (const requiredFile of ["shellModel.ts", "MainNavigation.tsx", "MobileBottomNav.tsx", "WorkspaceSidebar.tsx", "index.ts"]) {
    assert.ok(files.includes(requiredFile), `缺少必备文件：${requiredFile}`);
  }

  // 基于 oxc-parser comments span 精确剥离注释，避免正则误伤 URL 等含 // 的字符串字面量
  const combinedSource = files.map(name => loadPhase4Ast(`${shellRelDir}/${name}`).source).join("\n");
  const combinedCodeOnly = files.map(name => stripSourceComments(`${shellRelDir}/${name}`)).join("\n");

  // 1. 严禁出现 OPT-016（会话内容搜索）与 OPT-020（权限弹窗 UI）
  for (const forbidden of ["OPT-016", "OPT-020", "会话内容搜索", "消息全文检索", "权限弹窗", "PermissionModal"]) {
    assert.equal(combinedCodeOnly.includes(forbidden), false, `严禁实现范围外能力：${forbidden}`);
  }

  // 2. 严禁向导航或侧栏泄露代理管理器页面或接口
  for (const forbidden of ["渠道管理", "本地代理", "上下文压缩", "/api/management/", "/management/", "请求日志"]) {
    assert.equal(combinedCodeOnly.includes(forbidden), false, `工作区壳层严禁暴露代理管理器内容：${forbidden}`);
  }

  // 3. 严禁旧废止术语与不安全 HTML 注入
  for (const forbidden of ["推理等级", "思考等级", "思路深度", "dangerouslySetInnerHTML"]) {
    assert.equal(combinedSource.includes(forbidden), false, `严禁出现禁用模式或旧术语：${forbidden}`);
  }

  // 4. 核对核心组件规范接入（AST 校验，不受 JSX 属性顺序或换行影响）
  const mainNavAst = loadPhase4Ast(`${shellRelDir}/MainNavigation.tsx`).program;
  const mobileNavAst = loadPhase4Ast(`${shellRelDir}/MobileBottomNav.tsx`).program;
  const sidebarAst = loadPhase4Ast(`${shellRelDir}/WorkspaceSidebar.tsx`).program;
  const indexAst = loadPhase4Ast(`${shellRelDir}/index.ts`).program;

  assert.ok(findJsxOpenings(mainNavAst, el => Boolean(getJsxAttr(el, "aria-current"))).length > 0, "MainNavigation 须设置 aria-current");
  assert.ok(findJsxOpenings(mainNavAst, el => Boolean(getJsxAttr(el, "data-platform"))).length > 0, "MainNavigation 须适配 macOS data-platform 留白");
  assert.equal(hasAstIdentifier(mainNavAst, "MAIN_NAV_WIDTH_PX"), true, "MainNavigation 须引用 52px 宽度常量");
  assert.equal(hasAstIdentifier(mainNavAst, "MAIN_NAV_UPDATE_GAP_PX"), true, "MainNavigation 须引用设置上方 8px 更新间距常量");
  assert.ok(findJsxOpenings(mainNavAst, el => getJsxTagName(el) === "MobileBottomNav").length > 0, "MainNavigation 须支持自动切换 MobileBottomNav");

  assert.equal(hasAstIdentifier(mobileNavAst, "MOBILE_BOTTOM_NAV_HEIGHT_PX"), true, "MobileBottomNav 须引用 60px 基础高度常量");
  assert.equal(
    collectStringLiterals(mobileNavAst).some(s => s.includes("safe-area-inset-bottom")),
    true,
    "MobileBottomNav 须叠加系统底部安全区",
  );
  assert.equal(
    collectStringLiterals(mobileNavAst).some(s => s.includes("退出登录")),
    true,
    "MobileBottomNav 须包含退出登录按钮",
  );
  assert.equal(hasAstCall(mobileNavAst, "canShowLogoutAction"), true, "MobileBottomNav 须屏蔽桌面本机端退出登录");

  // 按 commit 8474f8bc7（回归基线 6072e9be6）：无缓存首次加载保持侧栏空白已移除 SkeletonLine，保留 RevalidatingContainer 2px 扫光条
  for (const requiredComp of ["VirtualizedSidebarList", "PopoverMenu", "SearchInput", "ContextMenu", "StateBlock", "RevalidatingContainer"]) {
    assert.ok(hasAstIdentifier(sidebarAst, requiredComp), `WorkspaceSidebar 须复用 ${requiredComp}`);
  }
  assert.equal(hasAstIdentifier(sidebarAst, "SkeletonLine"), false, "WorkspaceSidebar 不得恢复已按基线移除的 SkeletonLine");

  const shellExports = getNamedExportedNames(indexAst);
  for (const expName of ["MainNavigation", "MobileBottomNav", "WorkspaceSidebar"]) {
    assert.equal(shellExports.has(expName), true, `index.ts 须导出 ${expName}`);
  }

  // 5. 壳层收口与基线纠偏回归核对：WorkspaceApp 常驻挂载 + 手机底栏归属侧栏抽屉不重复渲染 + 完整基线顶栏 + 全局输入与右键菜单接入
  const appAst = loadPhase4Ast("apps/elves-workspace/src/workspace/WorkspaceApp.tsx").program;
  const stageEls = findJsxOpenings(appAst, el => getJsxAttrString(el, "data-slot") === "workspace-sessions-stage");
  assert.ok(stageEls.length > 0, "WorkspaceApp 须渲染 workspace-sessions-stage 常驻容器");
  assert.ok(
    getJsxAttr(stageEls[0], "hidden") && getJsxAttr(stageEls[0], "inert"),
    "WorkspaceApp 会话层必须常驻挂载并经 hidden + inert 切换显隐（含手机进入设置页 220ms 入场保护）",
  );
  const appStrings = collectStaticStrings(appAst);
  assert.ok(appStrings.length > 0, "WorkspaceApp AST 必须提取到非空静态字符串（防空树假绿）");
  const hasForbiddenMobileFlexColToggle = hasAstNode(appAst, node => {
    if (node.type !== "ConditionalExpression") return false;
    if (!hasAstNode(node.test, inner => inner.type === "Identifier" && inner.name === "useMobileBottomNav")) return false;
    const consTokens = new Set(collectStaticStrings(node.consequent).flatMap(classTokensFromText));
    const altTokens = new Set(collectStaticStrings(node.alternate).flatMap(classTokensFromText));
    return (consTokens.has("flex-col") && altTokens.has("flex-row")) || (consTokens.has("flex-row") && altTokens.has("flex-col"));
  });
  assert.equal(hasForbiddenMobileFlexColToggle, false, "WorkspaceApp 严禁在主视口切 flex-col 重复挂底部导航栏");
  assert.equal(
    appStrings.some(s => /\border-last\b/.test(s)),
    false,
    "WorkspaceApp 严禁在主视口用 order-last 重复渲染手机底栏",
  );
  let hasConditionalMainNav = false;
  walkAst(appAst, node => {
    if (
      node.type === "ConditionalExpression" &&
      node.test?.type === "UnaryExpression" &&
      node.test.operator === "!" &&
      getMemberChain(node.test.argument)?.join(".") === "useMobileBottomNav" &&
      findJsxOpenings(node.consequent, el => getJsxTagName(el) === "MainNavigation").length > 0
    ) {
      hasConditionalMainNav = true;
    }
  });
  assert.equal(hasConditionalMainNav, true, "移动端必须取消左侧 52px 主导航占位");
  let hasMobileBottomNavProp = false;
  walkAst(appAst, node => {
    if (node.type === "Property" && node.key?.name === "showMobileBottomNav") {
      const val = unwrapTsExpr(node.value);
      if (
        val?.type === "LogicalExpression" &&
        val.operator === "??" &&
        getMemberChain(val.left)?.join(".") === "sidebar.showMobileBottomNav" &&
        getMemberChain(val.right)?.join(".") === "useMobileBottomNav"
      ) {
        hasMobileBottomNavProp = true;
      }
    }
  });
  assert.equal(hasMobileBottomNavProp, true, "手机端底部设置与退出双按钮必须挂载在 WorkspaceSidebar 底部");
  assert.ok(
    findJsxOpenings(appAst, el => getJsxTagName(el) === "GlobalTextContextMenu").length > 0,
    "WorkspaceApp 必须挂载 @elves/ui GlobalTextContextMenu（W-24）",
  );
  assert.equal(hasAstCall(appAst, "useShellGlobalInput"), true, "WorkspaceApp 必须接入壳层全局输入仲裁 useShellGlobalInput（G-1～G-6）");
  assert.ok(
    findJsxOpenings(appAst, el => getJsxTagName(el) === "ConnectionStateButton").length > 0,
    "WorkspaceApp 顶栏必须恢复网络延迟探测指示器（#connection-state）",
  );
  assert.ok(findJsxOpenings(appAst, el => getJsxTagName(el) === "WorkspaceOpenInControl").length > 0, "WorkspaceApp 顶栏必须恢复 Open in 拆分按钮组");
  const stageBridgeAst = loadPhase4Ast("apps/elves-workspace/src/workspace/WorkspaceReaderStageBridge.tsx").program;
  assert.ok(
    findJsxOpenings(appAst, el => getJsxTagName(el) === "WorkspaceSessionToolsTrigger").length > 0 ||
      (findJsxOpenings(appAst, el => getJsxTagName(el) === "ConnectedHeaderSessionToolsTrigger").length > 0 &&
        findJsxOpenings(stageBridgeAst, el => getJsxTagName(el) === "WorkspaceSessionToolsTrigger").length > 0),
    "WorkspaceApp 顶栏必须恢复会话菜单触发器（#open-session-tools）",
  );
  const guardInit = getVarInit(appAst, "MOBILE_SIDEBAR_BACKDROP_GUARD_MS");
  assert.equal(guardInit?.type === "Literal" && guardInit.value === 100, true, "移动端侧栏遮罩必须保留 100ms 独立手势防误关保护");
  assert.ok(
    findJsxOpenings(appAst, el => {
      const tag = getJsxTagName(el);
      if (tag !== "WorkspaceSidebar" && tag !== "SidebarComponent") return false;
      const attr = getJsxAttr(el, "panelPushController");
      if (attr?.value?.type !== "JSXExpressionContainer") return false;
      const expr = unwrapTsExpr(attr.value.expression);
      if (expr?.type !== "ConditionalExpression") return false;
      const testExpr = unwrapTsExpr(expr.test);
      const testHasMobileBottomNav =
        testExpr?.type !== "UnaryExpression" && hasAstNode(testExpr, inner => inner.type === "Identifier" && inner.name === "useMobileBottomNav");
      const consExpr = unwrapTsExpr(expr.consequent);
      const consIsUndefined =
        (consExpr?.type === "Identifier" && consExpr.name === "undefined") || (consExpr?.type === "UnaryExpression" && consExpr.operator === "void");
      const altIsController = getMemberPath(expr.alternate) === "panelPushController";
      return testHasMobileBottomNav && consIsUndefined && altIsController;
    }).length > 0,
    "WorkspaceApp 必须经 useMobileBottomNav ? undefined : panelPushController 将 OPT-025 panelPushController 仅接入桌面 WorkspaceSidebar",
  );

  // 严禁在壳层与侧栏中残留不存在的 --control-font-size-xs、选中态加粗、实例筛选 searchMode="auto" 及 UI-001 标题区状态图标
  const recentViewAst = loadPhase4Ast(`${shellRelDir}/SidebarRecentView.tsx`).program;
  const rowBadgesAst = loadPhase4Ast(`${shellRelDir}/SidebarRowBadges.tsx`).program;
  for (const [label, ast] of [
    ["WorkspaceSidebar.tsx", sidebarAst],
    ["SidebarRecentView.tsx", recentViewAst],
    ["SidebarRowBadges.tsx", rowBadgesAst],
    ["WorkspaceApp.tsx", appAst],
  ]) {
    assert.equal(
      collectStringLiterals(ast).some(s => s.includes("--control-font-size-xs")),
      false,
      `${label} 严禁使用不存在的 --control-font-size-xs，应统一改为 --menu-description-font-size`,
    );
  }
  let selectedHasFontMedium = false;
  walkAst(recentViewAst, node => {
    if (
      node.type === "LogicalExpression" &&
      node.operator === "&&" &&
      getMemberChain(node.left)?.join(".") === "isSelected" &&
      collectStringLiterals(node.right).some(s => /\bfont-medium\b/.test(s))
    ) {
      selectedHasFontMedium = true;
    }
  });
  assert.equal(selectedHasFontMedium, false, "选中会话时标题严禁额外加粗（layout.css:231）");
  assert.ok(
    findJsxOpenings(
      sidebarAst,
      el => getJsxTagName(el) === "PopoverMenu" && getJsxAttrString(el, "menuLabel") === "会话实例多选筛选" && getJsxAttrString(el, "searchMode") === "off",
    ).length > 0,
    '实例筛选菜单必须固定 searchMode="off"（docs/product-standards/core/components.md#菜单搜索框）',
  );
  assert.equal(findJsxOpenings(appAst, el => getJsxAttrString(el, "id") === "thread-state").length, 0, "UI-001：顶栏严禁恢复 #thread-state 状态图标");

  assert.equal(
    findJsxOpenings(sidebarAst, el => getJsxTagName(el) === "span" && getJsxAttrString(el, "role") === "button").length,
    0,
    "WorkspaceSidebar 的 ... 菜单按钮须为真正的兄弟 <button> 而非 <span role=button>",
  );
  let passesInPrioritySection = false;
  walkAst(sidebarAst, node => {
    if (node.type === "Property" && node.key?.name === "inPrioritySection" && getMemberChain(node.value)?.join(".") === "contextMenuTarget.inPrioritySection") {
      passesInPrioritySection = true;
    }
  });
  assert.equal(passesInPrioritySection, true, "WorkspaceSidebar 必须透传 inPrioritySection 激活「移出分组」");
  assert.equal(hasAstIdentifier(sidebarAst, "canRemoveFromPriority"), true, "WorkspaceSidebar 必须透传 canRemoveFromPriority");
  assert.equal(
    findJsxOpenings(sidebarAst, el => getJsxTagName(el) === "SessionStatusIndicator" && [...getJsxClassTokens(el)].includes("group-hover/thread:opacity-0"))
      .length,
    0,
    "非空闲状态图标在 hover 时必须保持可见不得隐藏",
  );

  // 确认已消除 shellModel.ts 对 format.js / session-id-copy.js 的重复实现（AST ImportDeclaration）
  const shellModelAst = loadPhase4Ast(`${shellRelDir}/shellModel.ts`).program;
  const importedSources = [];
  walkAst(shellModelAst, node => {
    if (node.type === "ImportDeclaration" && typeof node.source?.value === "string") importedSources.push(node.source.value);
  });
  assert.ok(
    importedSources.some(src => src.endsWith("assets/harness/format.js")),
    "shellModel.ts 必须直接复用 assets/harness/format.js 真源",
  );
  assert.ok(
    importedSources.some(src => src.endsWith("assets/harness/session-id-copy.js")),
    "shellModel.ts 必须直接复用 assets/harness/session-id-copy.js 真源",
  );

  // 6. Wave 3 基线补齐合规守卫：子组件拆分、stores 导出、Tailwind v4 length: 前缀与裸 button border-0 保护
  for (const extraFile of ["SidebarRecentView.tsx", "SidebarRenameDialog.tsx", "SidebarRowBadges.tsx"]) {
    assert.ok(files.includes(extraFile), `缺少 Wave 3 拆分辅助组件：${extraFile}`);
  }
  const storesIndexAst = loadPhase4Ast("apps/elves-workspace/src/stores/index.ts").program;
  assert.equal(getNamedExportedNames(storesIndexAst).has("useSidebarStore"), true, "stores/index.ts 须导出 useSidebarStore");
  const workspaceStoresInit = getVarInit(storesIndexAst, "workspaceStores");
  const sidebarStoreProp = getObjectProp(workspaceStoresInit, "sidebar");
  assert.equal(getMemberChain(sidebarStoreProp?.value)?.join("."), "useSidebarStore", "workspaceStores 须挂载 sidebar: useSidebarStore");

  // 严禁在 workspace/shell/ 内使用未带类型前缀的 text-[var(--...)]
  for (const fileName of files) {
    const ast = loadPhase4Ast(`${shellRelDir}/${fileName}`).program;
    assert.equal(
      collectStringLiterals(ast).some(s => s.includes("text-[var(--")),
      false,
      `${fileName} 禁止使用未带 length:/color: 前缀的 Tailwind v4 text-[var(--...]`,
    );
    if (fileName.endsWith(".tsx")) {
      for (const btn of findJsxOpenings(ast, el => getJsxTagName(el) === "button")) {
        const tokens = getJsxClassTokens(btn, ast);
        const hasExplicitBorder = tokens.has("border-0") || (tokens.has("border") && [...tokens].some(t => t.startsWith("border-")));
        assert.equal(hasExplicitBorder, true, `${fileName} 中的裸 <button> 必须显式声明 border-0 或明确边框防止 tokens.css:83 泄漏`);
      }
    }
  }
});

/* ============================================================================
 * 7. Wave 3 全量基线补齐：sidebarStore 双视图、优先关注下沉保护、分页、删除事务、复核、未读角标与行副态
 * ========================================================================== */

function createMemoryStorage(options = {}) {
  const map = new Map();
  return {
    getItem(key) {
      if (options.throwOnRead) throw new Error("storage read blocked");
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      if (options.throwOnWrite) throw new Error("quota exceeded");
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    snapshot() {
      return Object.fromEntries(map.entries());
    },
  };
}

test("双视图模式（项目 ↔ 最近）、共享偏好同步与日期分组（recencyAt 优先）", () => {
  assert.equal(fromSharedSidebarMode("project"), "projects");
  assert.equal(fromSharedSidebarMode("list"), "recent");
  assert.equal(toSharedSidebarMode("projects"), "project");
  assert.equal(toSharedSidebarMode("recent"), "list");

  const store = createSidebarStore();
  assert.equal(store.getState().viewMode, "projects");

  // 同步共享偏好 sharedSettings.sidebar
  store.getState().syncSharedPreferences({
    scope: "dev-1",
    epoch: "ep-1",
    ready: true,
    sidebar: { mode: "list", showPinned: true, prioritySort: "status", chats: "updated_at", projects: "manual", pinned: "manual" },
  });
  assert.equal(store.getState().viewMode, "recent");
  assert.equal(store.getState().showPinned, true);
  assert.equal(store.getState().prioritySort, "status");

  // 在途排序目标去重：连点同项返回 null，反向切回允许排队
  assert.equal(store.getState().beginPendingPrioritySort("status"), null);
  const tok1 = store.getState().beginPendingPrioritySort("default");
  assert.equal(typeof tok1, "number");
  assert.equal(store.getState().hasPendingPrioritySort(), true);
  assert.equal(store.getState().beginPendingPrioritySort("default"), null);
  const tok2 = store.getState().beginPendingPrioritySort("status");
  assert.ok(typeof tok2 === "number" && tok2 > tok1);
  store.getState().clearPendingPrioritySort(tok1);
  assert.equal(store.getState().hasPendingPrioritySort(), true, "旧 token 清理不得抹除更新的在途目标");
  store.getState().clearPendingPrioritySort(tok2);
  assert.equal(store.getState().hasPendingPrioritySort(), false);

  // 最近视图日期分组（默认日历分组 + 粗粒度 4 档分组，recencyAt 优先于 updatedAt）
  const fixedNow = new Date(2026, 11, 15, 15, 30, 0).getTime(); // 2026-12-15 周二
  const dayMs = 86_400_000;
  const items = [
    { id: "t-today", title: "今天会话", recencyAt: fixedNow - 60_000, updatedAtMs: fixedNow - 10 * dayMs },
    { id: "t-yesterday", title: "昨天会话", recencyAt: fixedNow - 1 * dayMs },
    { id: "t-before-yest", title: "前天会话", recencyAt: fixedNow - 2 * dayMs },
    { id: "t-4days", title: "四天前会话", recencyAt: fixedNow - 4 * dayMs },
    // 仅打开旧会话更新了 updatedAtMs，但 recencyAt 仍在 20 天前 -> 必须留在历史/更早，不得上浮至今天
    { id: "t-old-viewed", title: "旧会话被浏览", recencyAt: fixedNow - 20 * dayMs, updatedAtMs: fixedNow - 1000 },
  ];

  const calendarGroups = groupRecentThreadsByDate(items, fixedNow);
  assert.deepEqual(
    calendarGroups.filter(g => g.items.length > 0).map(g => [g.key, g.label, g.items.map(i => i.id)]),
    [
      ["today", "今天", ["t-today"]],
      ["yesterday", "昨天", ["t-yesterday"]],
      ["before-yesterday", "前天", ["t-before-yest"]],
      ["weekday-4", "星期五", ["t-4days"]],
      ["history", "历史", ["t-old-viewed"]],
    ],
  );

  const coarseGroups = groupRecentThreadsByDate(items, fixedNow, { strategy: "coarse" });
  assert.deepEqual(
    coarseGroups.map(g => [g.label, g.items.map(i => i.id)]),
    [
      ["今日", ["t-today"]],
      ["昨日", ["t-yesterday"]],
      ["近 7 天", ["t-before-yest", "t-4days"]],
      ["更早", ["t-old-viewed"]],
    ],
  );

  // prepareRecentSidebarView：开启 showPinned 时置顶会话不在日期分组重复、仍可进入优先事项，
  // 且默认（manual）严格保持服务端 pinnedThreads 原序（即使 recentThreads 时间更晚也不得覆盖），pinnedSort="updated_at" 时才按时间降序
  const pinOldManualFirst = { id: "t-pin-codex-old", title: "置顶 Codex 较早", projectId: "p1", pinned: true, recencyAt: fixedNow - 9000 };
  const pinMidIdle = { id: "t-pin-idle", title: "置顶空闲", projectId: "p1", pinned: true, recencyAt: fixedNow - 2000 };
  const pinNewRun = { id: "t-pin-run", title: "置顶运行中", projectId: "p1", pinned: true, running: true, recencyAt: fixedNow - 1000 };
  const normalThread = { id: "t-normal", title: "普通会话", projectId: "p1", recencyAt: fixedNow - 3000 };
  const serverPinnedOrder = [pinOldManualFirst, pinMidIdle, pinNewRun];
  const recentOrder = [pinNewRun, pinMidIdle, normalThread, pinOldManualFirst];

  const preparedManual = prepareRecentSidebarView({
    groups: [{ id: "p1", name: "Core", threads: [] }],
    recentThreads: recentOrder,
    pinnedThreads: serverPinnedOrder,
    recentPriorityIds: ["t-pin-run"],
    recentPriorityClearableIds: [],
    showPinned: true,
    nowMs: fixedNow,
  });
  assert.deepEqual(
    preparedManual.priorityThreads.map(t => t.id),
    ["t-pin-run"],
  );
  assert.deepEqual(
    preparedManual.pinnedThreads.map(t => t.id),
    ["t-pin-codex-old", "t-pin-idle", "t-pin-run"],
    "最近视图默认（manual）必须严格保留服务端 pinnedThreads 原序，不得被 recentThreads 时间序覆盖",
  );
  assert.deepEqual(
    preparedManual.dateGroups.flatMap(g => g.items.map(t => t.id)),
    ["t-normal"],
  );

  const preparedUpdatedAt = prepareRecentSidebarView({
    groups: [{ id: "p1", name: "Core", threads: [] }],
    recentThreads: recentOrder,
    pinnedThreads: serverPinnedOrder,
    recentPriorityIds: ["t-pin-run"],
    recentPriorityClearableIds: [],
    showPinned: true,
    pinnedSort: "updated_at",
    nowMs: fixedNow,
  });
  assert.deepEqual(
    preparedUpdatedAt.pinnedThreads.map(t => t.id),
    ["t-pin-run", "t-pin-idle", "t-pin-codex-old"],
    "最近视图 pinnedSort='updated_at' 时应按最近活动时间降序排列",
  );

  // 项目视图 filterAndFlattenSidebar 与最近视图共用同一置顶排序规则（默认 manual 保序，updated_at 按时间降序）
  const treeManual = filterAndFlattenSidebar({
    groups: [{ id: "p1", name: "Core", threads: [normalThread] }],
    pinnedThreads: serverPinnedOrder,
  });
  assert.deepEqual(
    treeManual.pinnedThreads.map(t => t.id),
    ["t-pin-codex-old", "t-pin-idle", "t-pin-run"],
  );
  const treeUpdatedAt = filterAndFlattenSidebar({
    groups: [{ id: "p1", name: "Core", threads: [normalThread] }],
    pinnedThreads: serverPinnedOrder,
    pinnedSort: "updated_at",
  });
  assert.deepEqual(
    treeUpdatedAt.pinnedThreads.map(t => t.id),
    ["t-pin-run", "t-pin-idle", "t-pin-codex-old"],
  );

  // sidebarStore 默认 pinnedSort 对齐后端默认 "manual"，共享设置为 null 时保持 "manual"，显式设置时同步
  const pinnedStore = createSidebarStore();
  assert.equal(pinnedStore.getState().pinnedSort, "manual");
  pinnedStore.getState().syncSharedPreferences({ scope: "s1", ready: true, sidebar: { pinned: null } });
  assert.equal(pinnedStore.getState().pinnedSort, "manual");
  pinnedStore.getState().syncSharedPreferences({ scope: "s1", ready: true, sidebar: { pinned: "updated_at" } });
  assert.equal(pinnedStore.getState().pinnedSort, "updated_at");
  pinnedStore.getState().syncSharedPreferences({ scope: "s2", ready: true, sidebar: { pinned: null } });
  assert.equal(pinnedStore.getState().pinnedSort, "manual");
});

test("优先事项并发防闪灰锁（priorityEpoch / priorityRevision）与状态优先悬停/按压延迟下沉保护", () => {
  // 1. 待处理判定：activeQueue 为待处理，externalWriter 穿透核对底层真实状态，background/scheduled 为已消除
  assert.equal(isRecentPriorityPendingState({ id: "q1", hasActiveQueue: true }), true);
  assert.equal(isRecentPriorityPendingState({ id: "q2", sideThreadAttention: { activeQueue: true } }), true);
  assert.equal(isRecentPriorityPendingState({ id: "occ-idle", externalWriter: true }), false);
  assert.equal(isRecentPriorityPendingState({ id: "occ-run", externalWriter: true, running: true }), true);
  assert.equal(isRecentPriorityPendingState({ id: "bg", backgroundTaskItems: [{ id: "b1" }] }), false);
  assert.equal(isRecentPriorityPendingState({ id: "sch", scheduledMessageCount: 1 }), false);

  // 2. priorityEpoch / priorityRevision 并发防闪灰锁
  const prevSnap = {
    priorityEpoch: "epoch-A",
    priorityRevision: 5,
    recentPriorityIds: ["t1", "t2", "t3"],
    recentPriorityClearableIds: ["t1", "t2", "t3"],
  };
  const nextIncompleteSameEpoch = {
    priorityEpoch: "epoch-A",
    priorityRevision: 6,
    recentPriorityIds: ["t1", "t2", "t3"],
    recentPriorityClearableIds: [],
    recentPriorityClearableComplete: false,
    recent: [
      { id: "t1", backend: "codex" }, // 已核验空闲 -> 保留
      { id: "t2", backend: "codex", statusUnverified: true }, // 未核验 -> 不保留
      { id: "t3", backend: "claude", running: true }, // 已转为待处理 -> 不保留
    ],
  };
  assert.deepEqual(preserveClearableIdsOnConcurrentUpdate(prevSnap, nextIncompleteSameEpoch), ["t1"]);
  // 跨 epoch 不得保留旧 epoch 资格
  assert.deepEqual(preserveClearableIdsOnConcurrentUpdate(prevSnap, { ...nextIncompleteSameEpoch, priorityEpoch: "epoch-B" }), []);

  // 3. 状态优先防挤压排序规则
  const initOrder = reconcileRecentPriorityStatusState(
    null,
    ["p1", "c1", "p2", "c2"],
    new Map([
      ["p1", true],
      ["c1", false],
      ["p2", true],
      ["c2", false],
    ]),
  );
  assert.deepEqual(initOrder.order, ["p1", "p2", "c1", "c2"]);
  // 同为待处理层状态互转严格保位；新加入待处理 & 重激活待处理排入待处理层最前面
  const evolved = reconcileRecentPriorityStatusState(
    initOrder,
    ["p1", "p2", "c1", "c2", "p-new"],
    new Map([
      ["p1", true],
      ["p2", true],
      ["c1", true], // 重激活
      ["c2", false],
      ["p-new", true], // 新加入
    ]),
  );
  assert.deepEqual(evolved.order, ["p-new", "c1", "p1", "p2", "c2"]);

  // 4. 悬停 / 按压 / 弹层与聚焦延迟下沉保护（priorityDemotionState）
  const clock = createFakeClock();
  const localStorage = createMemoryStorage();
  const store = createSidebarStore({
    now: () => clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    localStorage,
  });
  store.getState().setScope("device-demo");
  store.getState().setPrioritySort("status");

  // 首次评估建立基线：a、b 均为待处理
  let res = store.getState().evaluatePriorityStatusOrder({
    baseIds: ["a", "b"],
    pendingById: new Map([
      ["a", true],
      ["b", true],
    ]),
    focusedThreadId: "a",
  });
  assert.deepEqual(res.order, ["a", "b"]);

  // a 正在被查看，变为已读空闲 -> 进入 focus-hold，持续保位且锁定「移出分组 / 清除已读」
  res = store.getState().evaluatePriorityStatusOrder({
    baseIds: ["a", "b"],
    pendingById: new Map([
      ["a", false],
      ["b", true],
    ]),
    focusedThreadId: "a",
  });
  assert.deepEqual(res.order, ["a", "b"]);
  assert.equal(res.protectedIds.has("a"), true);
  assert.equal(store.getState().isThreadProtectedFromPriorityClear("a", { id: "a" }), true);

  // 切离 a（无草稿）-> 启动 4000ms 短缓冲，同时悬停优先事项区（mouse）阻断到期下沉
  res = store.getState().evaluatePriorityStatusOrder({
    baseIds: ["a", "b"],
    pendingById: new Map([
      ["a", false],
      ["b", true],
    ]),
    focusedThreadId: "b",
    hasUnsentDraft: () => false,
  });
  assert.equal(store.getState().priorityDemotionState.entries.a.mode, "grace");
  assert.equal(store.getState().priorityDemotionState.entries.a.dueAt, clock.now + PRIORITY_DEMOTION_LEAVE_DELAY_MS);

  // touch 指针不得锁死悬停守卫；mouse 悬停才会阻断下沉
  store.getState().setPriorityHovering(true, "touch");
  assert.equal(store.getState().isPriorityDemotionBlocked(), false);
  store.getState().setPriorityHovering(true, "mouse");
  assert.equal(store.getState().isPriorityDemotionBlocked(), true);

  // 推进 4000ms 到期：因鼠标仍悬停在优先事项区，a 仍原地保位不跳行
  clock.advance(PRIORITY_DEMOTION_LEAVE_DELAY_MS);
  res = store.getState().evaluatePriorityStatusOrder({
    baseIds: ["a", "b"],
    pendingById: new Map([
      ["a", false],
      ["b", true],
    ]),
    focusedThreadId: "b",
  });
  assert.deepEqual(res.order, ["a", "b"], "悬停优先事项区期间过期会话不得在指针下跳行");
  assert.equal(res.protectedIds.has("a"), true);

  // 鼠标移出优先事项区 -> 立即递增 demotionTick 并允许结算下沉至 b 之后
  const tickBeforeLeave = store.getState().priorityDemotionState.demotionTick;
  store.getState().setPriorityHovering(false, "mouse");
  assert.ok(store.getState().priorityDemotionState.demotionTick > tickBeforeLeave);

  let settledIds = [];
  res = store.getState().evaluatePriorityStatusOrder({
    baseIds: ["a", "b"],
    pendingById: new Map([
      ["a", false],
      ["b", true],
    ]),
    focusedThreadId: "b",
    onDemotionSettled: ids => {
      settledIds = ids;
    },
  });
  assert.deepEqual(res.order, ["b", "a"], "移出悬停区后 a 平滑结算沉至 b 之后");
  assert.deepEqual(settledIds, ["a"]);
  assert.equal(store.getState().isThreadProtectedFromPriorityClear("a", { id: "a" }), false);

  // 含草稿切离延长至 10000ms，非当前会话防抖 3000ms
  store.getState().evaluatePriorityStatusOrder({
    baseIds: ["b", "c"],
    pendingById: new Map([
      ["b", true],
      ["c", true],
    ]),
    focusedThreadId: "b",
  });
  // b 聚焦转空闲，随后带草稿切离 -> 10000ms；c 非聚焦转空闲 -> 3000ms
  store.getState().evaluatePriorityStatusOrder({
    baseIds: ["b", "c"],
    pendingById: new Map([
      ["b", false],
      ["c", false],
    ]),
    focusedThreadId: "b",
  });
  const tStart = clock.now;
  store.getState().evaluatePriorityStatusOrder({
    baseIds: ["b", "c"],
    pendingById: new Map([
      ["b", false],
      ["c", false],
    ]),
    focusedThreadId: null,
    hasUnsentDraft: id => id === "b",
  });
  assert.equal(store.getState().priorityDemotionState.entries.b.dueAt, tStart + PRIORITY_DEMOTION_DRAFT_LEAVE_DELAY_MS);
  assert.equal(store.getState().priorityDemotionState.entries.c.dueAt, tStart + PRIORITY_DEMOTION_IDLE_GRACE_MS);

  // 回执 revision 并发防倒写
  store.getState().syncPrioritySnapshot({ priorityEpoch: "ep1", priorityRevision: 10, recentPriorityIds: ["a", "b"], recentPriorityClearableIds: ["a"] });
  assert.equal(store.getState().applyPriorityClearResult({ removed: 1, recentPriorityIds: ["b"], priorityEpoch: "ep1", priorityRevision: 9 }).applied, false);
  const applied = store
    .getState()
    .applyPriorityClearResult({ removed: 1, removedIds: ["a"], recentPriorityIds: ["b"], priorityEpoch: "ep1", priorityRevision: 11 }, 2);
  assert.equal(applied.applied, true);
  assert.equal(applied.needsBackgroundRefresh, true, "部分移出须触发后台非阻塞补齐");
  assert.deepEqual(store.getState().recentPriorityIds, ["b"]);

  // 优先事项分组头菜单项校验
  const menuItems = buildPriorityHeaderMenuItems({ showPinned: true, prioritySort: "status" });
  assert.deepEqual(
    menuItems.map(m => [m.id, m.selected, m.role]),
    [
      ["show-pinned", true, "menuitemcheckbox"],
      ["priority-sort-status", true, "menuitemradio"],
      ["priority-sort-default", false, "menuitemradio"],
    ],
  );
  store.getState().dispose();
});

test("服务端分页、最近视图本地 +40 增量与项目内单组展开条数（expandedProjectLimits）", () => {
  const store = createSidebarStore();
  assert.equal(store.getState().recentLimit, DEFAULT_RECENT_LIMIT);
  assert.equal(store.getState().projectThreadLimit, DEFAULT_PROJECT_THREAD_LIMIT);

  const now = new Date(2026, 11, 15, 12, 0, 0).getTime();
  const manyThreads = Array.from({ length: 95 }, (_, idx) => ({
    id: `recent-${idx + 1}`,
    title: `会话 ${idx + 1}`,
    recencyAt: now - idx * 60_000,
  }));

  store.getState().setPagination({ nextCursor: "cursor-page-2", hasMore: true, loadingMore: false });
  assert.equal(store.getState().nextCursor, "cursor-page-2");
  assert.equal(store.getState().hasMore, true);

  const readRecentView = () =>
    prepareRecentSidebarView({
      groups: [],
      recentThreads: manyThreads,
      recentPriorityIds: [],
      recentLimit: store.getState().recentLimit,
      nextCursor: store.getState().nextCursor,
      hasMore: store.getState().hasMore,
      nowMs: now,
    });
  let view = readRecentView();
  assert.equal(view.visibleDatedCount, 40);
  assert.equal(view.hasMoreLocalRecent, true);

  // 每次增量 +40：40 -> 80 -> 120
  assert.equal(store.getState().expandRecentLimit(), 80);
  assert.equal(store.getState().expandRecentLimit(), 120);
  view = readRecentView();
  assert.equal(view.visibleDatedCount, 95);
  assert.equal(view.hasMoreLocalRecent, false);
  assert.equal(view.hasMoreServer, true);

  // 项目内单组展开条数：p1 5 -> 10 -> 12；折叠 p1 重置 p1 上限但不影响 p2
  assert.equal(store.getState().expandProjectLimit("p1", 12), 10);
  assert.equal(store.getState().expandProjectLimit("p1", 12), 12);
  assert.equal(store.getState().expandProjectLimit("p2", 20), 10);
  store.getState().toggleProjectCollapsed("p1", true);
  assert.equal(store.getState().expandedProjectLimits.p1, undefined);
  assert.equal(store.getState().expandedProjectLimits.p2, 10);

  // 切换实例筛选重置 recentLimit 与 expandedProjectLimits
  store.getState().setInstanceFilter(["codex:local"]);
  assert.equal(store.getState().recentLimit, 40);
  assert.deepEqual(store.getState().expandedProjectLimits, {});

  // 项目内「显示更多会话」哨兵行编解码
  const sentinel = buildProjectExpandMoreSentinel("proj-1", 7, 12);
  assert.deepEqual(parseProjectExpandMoreSentinel(sentinel), { projectId: "proj-1", hiddenCount: 7, totalCount: 12 });
  assert.equal(parseProjectExpandMoreSentinel({ id: "normal-thread" }), null);
});

test("会话删除事务状态机：写拦截、矛盾回执保护、退避轮询收敛与持久化恢复", () => {
  const clock = createFakeClock();
  const sessionStorage = createMemoryStorage();
  const store = createSidebarStore({
    now: () => clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    sessionStorage,
  });
  store.getState().setScope("dev-del");

  // 1. confirming -> 拦截重复删除 -> 取消释放
  const rec1 = store.getState().beginDeletionConfirm("th-del", "待删会话", "req-001");
  assert.equal(rec1.state, "confirming");
  assert.equal(store.getState().beginDeletionConfirm("th-del", "待删会话", "req-002"), null);
  assert.equal(store.getState().isThreadDeletionLocked("th-del"), true);
  store.getState().cancelDeletionConfirm("th-del");
  assert.equal(store.getState().isThreadDeletionLocked("th-del"), false);

  // 2. submitting 持久化到 sessionStorage，并检验右键菜单拦截写操作
  store.getState().beginDeletionConfirm("th-del", "待删会话", "req-003");
  store.getState().markDeletionSubmitting("th-del", undefined, { requiredStorage: true });
  const submittingRecord = store.getState().getThreadDeletion("th-del");
  assert.equal(submittingRecord.state, "submitting");

  const submittingMenu = buildThreadContextMenuItems({
    thread: { id: "th-del", title: "待删会话", cwd: "E:/repo" },
    status: resolveSessionStatus({}),
    platform: "desktop",
    canOpenInWindow: true,
    canOpenInLocalApp: true,
    inPrioritySection: true,
    canRemoveFromPriority: true,
    deletion: submittingRecord,
  });
  for (const id of ["rename", "toggle-pin", "toggle-read", "open-in-window", "open-in-local", "remove-from-priority", "delete"]) {
    assert.equal(submittingMenu.find(m => m.id === id)?.disabled, true, `submitting 态须禁用 ${id}`);
  }
  assert.equal(submittingMenu.find(m => m.id === "delete")?.label, "正在删除会话…");

  // 刷新后从 sessionStorage 恢复：submitting 自动降级为 unknown，绝不自动重删
  const storeAfterReload = createSidebarStore({ sessionStorage });
  storeAfterReload.getState().setScope("dev-del");
  storeAfterReload.getState().restoreDeletionsFromStorage();
  assert.equal(storeAfterReload.getState().getThreadDeletion("th-del")?.state, "unknown");
  assert.equal(storeAfterReload.getState().isThreadDeletionLocked("th-del"), true);

  // 3. 矛盾成功（threadId 不匹配）严禁误判已删除，转为 unknown 并开放「核对删除结果」
  const contradictory = store.getState().resolveDeletionOutcome("th-del", { ok: true, deleted: true, threadId: "other-id" });
  assert.equal(contradictory.nextState, "unknown");
  const unknownMenu = buildThreadContextMenuItems({
    thread: { id: "th-del", title: "待删会话" },
    status: resolveSessionStatus({}),
    platform: "web",
    deletion: store.getState().getThreadDeletion("th-del"),
    deletionCheckPending: false,
  });
  assert.equal(unknownMenu.find(m => m.id === "delete")?.label, "核对删除结果");
  assert.equal(unknownMenu.find(m => m.id === "delete")?.disabled, false);

  // 4. pending 退避轮询 [2000, 3000, 4000, 5000, 5000, 5000] 并在核对确认后收敛为 deleted
  store.getState().clearDeletionRecord("th-del");
  store.getState().beginDeletionConfirm("th-poll", "慢删会话", "req-poll");
  store.getState().markDeletionSubmitting("th-poll");
  const p1 = store.getState().resolveDeletionOutcome("th-poll", { operationState: "pending" });
  assert.equal(p1.nextState, "pending");
  assert.equal(p1.nextPollDelayMs, PENDING_DELETION_POLL_DELAYS_MS[0]);

  let pollChecks = 0;
  const scheduledDelay = store.getState().schedulePendingDeletionPoll("th-poll", () => {
    pollChecks += 1;
    store.getState().resolveDeletionOutcome("th-poll", { ok: true, deleted: true, threadId: "th-poll", receiptState: "completed" });
  });
  assert.equal(scheduledDelay, 2000);
  clock.advance(1999);
  assert.equal(pollChecks, 0);
  clock.advance(1);
  assert.equal(pollChecks, 1);
  assert.equal(store.getState().isThreadDeleted("th-poll"), true);
  assert.equal(store.getState().isThreadDeletionLocked("th-poll"), false);

  // 5. 明确未删除失败回执解锁记录 & 修正历史误用发送文案
  store.getState().beginDeletionConfirm("th-fail", "未删会话", "req-fail");
  store.getState().markDeletionSubmitting("th-fail");
  const failedRes = store.getState().resolveDeletionOutcome("th-fail", { receiptState: "failed", ok: false, deleted: false, message: "权限不足" });
  assert.equal(failedRes.nextState, "cleared");
  assert.equal(store.getState().getThreadDeletion("th-fail"), null);
  assert.equal(normalizeDeletionErrorMessage("送达状态未知，请查看原生会话，不要重复发送"), "删除结果尚未确认，请在原生客户端核对，勿重复删除。");

  // 6. 存储不可用且 requiredStorage=true 时抛错并保持回滚
  const brokenStorage = createMemoryStorage({ throwOnWrite: true });
  const brokenStore = createSidebarStore({ sessionStorage: brokenStorage });
  brokenStore.getState().setScope("dev-x");
  brokenStore.getState().beginDeletionConfirm("th-ro", "受限存储", "req-ro");
  assert.throws(() => brokenStore.getState().markDeletionSubmitting("th-ro", undefined, { requiredStorage: true }), /无法保存删除回执/);
  assert.equal(brokenStore.getState().getThreadDeletion("th-ro")?.state, "confirming");
  assert.ok(THREAD_DELETION_STORAGE_KEY.length > 0);
  store.getState().dispose();
});

test("选中会话一致性复核（externalWriter 占用同步与 updatedAt 内容过期补读）", () => {
  const clock = createFakeClock();
  const store = createSidebarStore({ now: () => clock.now });
  store.getState().setScope("dev-rec");

  // 1. 首次选中只建立基线不补读
  let decision = store.getState().evaluateSelectedThreadReconcile({
    id: "antigravity-1",
    row: { externalWriter: false, updatedAt: 1000 },
    thread: { id: "antigravity-1", externalWriter: false },
    contentReconcile: true,
  });
  assert.deepEqual(decision, { needsReconcile: false, reload: false, reason: "" });

  // 2. 列表 externalWriter 变为 true，详情仍为 false -> 立即触发 ownership 补读
  decision = store.getState().evaluateSelectedThreadReconcile({
    id: "antigravity-1",
    row: { externalWriter: true, updatedAt: 1000 },
    thread: { id: "antigravity-1", externalWriter: false },
    contentReconcile: true,
  });
  assert.deepEqual(decision, { needsReconcile: true, reload: true, reason: "ownership" });
  assert.equal(store.getState().lastReconcileSignal?.reason, "ownership");
  store.getState().acknowledgeReconcileSignal();
  assert.equal(store.getState().lastReconcileSignal, null);

  // 3000ms 内持续不一致不重复触发；满 3000ms 后允许最后 1 次重试；再之后停止
  clock.advance(OWNERSHIP_RETRY_DELAY_MS - 1);
  assert.equal(
    store.getState().evaluateSelectedThreadReconcile({
      id: "antigravity-1",
      row: { externalWriter: true, updatedAt: 1000 },
      thread: { id: "antigravity-1", externalWriter: false },
      contentReconcile: true,
    }).needsReconcile,
    false,
  );
  clock.advance(1);
  const evalAgy = (row, thread, busy = false) =>
    store.getState().evaluateSelectedThreadReconcile({ id: "antigravity-1", row, thread, ...(busy ? { busy: true } : {}), contentReconcile: true });
  assert.equal(evalAgy({ externalWriter: true, updatedAt: 1000 }, { id: "antigravity-1", externalWriter: false }).reason, "ownership");
  clock.advance(OWNERSHIP_RETRY_DELAY_MS * 2);
  assert.equal(
    evalAgy({ externalWriter: true, updatedAt: 1000 }, { id: "antigravity-1", externalWriter: false }).needsReconcile,
    false,
    "同一列表值最多补读 2 次",
  );

  // 3. AGY 内容 updatedAt 超前：busy 期间保留旧基线不丢失，busy 解除后立即触发 content 补读
  evalAgy({ externalWriter: true, updatedAt: 1000 }, { id: "antigravity-1", externalWriter: true });
  assert.equal(evalAgy({ externalWriter: true, updatedAt: 2000 }, { id: "antigravity-1", externalWriter: true }, true).needsReconcile, false);
  assert.equal(
    store.getState().evaluateSelectedThreadReconcile({
      id: "antigravity-1",
      row: { externalWriter: true, updatedAt: 2000 },
      thread: { id: "antigravity-1", externalWriter: true },
      busy: false,
      contentReconcile: true,
    }).reason,
    "content",
  );

  // 4. 非 AGY（contentReconcile: false）不因 updatedAt 推进触发 content 补读；执行中/刚结束吸收推进
  const standalone = createSelectedThreadReconciler({ now: () => clock.now });
  standalone.evaluate({ id: "codex-1", row: { updatedAt: 1000 }, thread: { id: "codex-1" }, active: false, contentReconcile: false });
  assert.equal(
    standalone.evaluate({ id: "codex-1", row: { updatedAt: 2000 }, thread: { id: "codex-1" }, active: false, contentReconcile: false }).needsReconcile,
    false,
  );
});

test("桌面未读角标汇总、5s 已读刷新抑制与 OPT-017 对称未读/已读保护", () => {
  const clock = createFakeClock();
  const store = createSidebarStore({
    now: () => clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  store.getState().setScope("dev-unread");

  // 1. 桌面未读角标汇总：去重、排除执行中/等待/外部占用/侧边/子智能体/归档、尊重显式 hasUnreadTurn=false
  const badgeCount = store.getState().updateUnreadBadgeFromSnapshot({
    recent: [
      { id: "u-1", hasUnreadTurn: true },
      { id: "u-running", hasUnreadTurn: true, running: true }, // 执行中不计入
      { id: "u-occupied", hasUnreadTurn: true, externalWriter: true }, // 外部占用锁显示期不计入
      { id: "u-error", hasUnreadTurn: true, lastTurnOutcome: { status: "failed" } }, // 异常且未读计入
      { id: "u-suppressed", hasUnreadTurn: false, priority: { attentionState: "unread" } }, // 显式 false 不计入
      { id: "u-side", hasUnreadTurn: true }, // 侧边不计入
      { id: "u-subagent", hasUnreadTurn: true, threadSource: "subagent" }, // 子智能体不计入
      { id: "u-archived", hasUnreadTurn: true, archived: true }, // 归档不计入
    ],
    pinnedThreads: [{ id: "u-1", hasUnreadTurn: true }], // 重复出现只计 1
    projects: [{ id: "p1", threads: [{ id: "u-proj-only", hasUnreadTurn: true }] }],
    sideThreadIds: ["u-side"],
  });
  assert.equal(badgeCount, 3, "仅统计 u-1、u-error、u-proj-only 共 3 条");
  assert.equal(computeUnreadBadgeCount(null), 0);

  // 2. 5000ms 已读刷新抑制窗口 + 延迟优先事项补拉
  store.getState().syncPrioritySnapshot({ recentPriorityIds: ["u-1"], recentPriorityClearableIds: [] });
  let deferredReloads = 0;
  const token = store.getState().beginReadRefreshSuppression("u-1", {
    isCurrentScope: () => true,
    onDeferredReload: () => {
      deferredReloads += 1;
    },
  });
  store.getState().markDeferredPriorityReadRefresh("u-1", token);
  assert.equal(store.getState().isReadRefreshSuppressed("u-1"), true);

  const suppressedList = store
    .getState()
    .applyReadRefreshSuppressions([{ id: "u-1", hasUnreadTurn: true, priority: { attentionState: "unread", active: false } }]);
  assert.equal(suppressedList[0].hasUnreadTurn, false);
  assert.equal(suppressedList[0].priority.attentionState, "idle");

  clock.advance(SIDEBAR_READ_SUPPRESSION_WINDOW_MS - 1);
  assert.equal(deferredReloads, 0);
  clock.advance(1);
  assert.equal(deferredReloads, 1, "5000ms 到期且仍缺可清除资格时须触发一次静默补拉");
  assert.equal(store.getState().isReadRefreshSuppressed("u-1"), false);

  // 3. OPT-017 手动未读防反冲保护 & 外部占用穿透检查
  store.getState().holdManualUnread("u-1");
  assert.equal(store.getState().isManualUnreadHeld("u-1"), true);
  store.getState().clearManualUnreadHold("u-1");
  assert.equal(store.getState().isManualUnreadHeld("u-1"), false);

  const occRunningThread = { id: "occ-run", title: "占用并运行", externalWriter: true, running: true };
  const occRunningMenu = buildThreadContextMenuItems({
    thread: occRunningThread,
    status: resolveSessionStatus(occRunningThread),
    platform: "desktop",
  });
  assert.equal(
    occRunningMenu.some(m => m.id === "toggle-read"),
    false,
    "外部占用叠加运行态须穿透隐藏标记未读/已读",
  );

  const occIdleThread = { id: "occ-idle", title: "占用但空闲", externalWriter: true, hasUnreadTurn: false };
  const occIdleMenu = buildThreadContextMenuItems({
    thread: occIdleThread,
    status: resolveSessionStatus(occIdleThread),
    platform: "desktop",
    unreadPending: true,
  });
  assert.equal(occIdleMenu.find(m => m.id === "toggle-read")?.label, "标记为未读");
  assert.equal(occIdleMenu.find(m => m.id === "toggle-read")?.disabled, true);
  store.getState().dispose();
});

test("行副态指示、重命名校验、会话 ID 复制与 sidebarStore 空搜索 4000ms 自动收起控制器", () => {
  const fixedNow = new Date(2026, 11, 15, 14, 0, 0).getTime();
  const badges = resolveThreadSecondaryBadges(
    {
      id: "th-rich",
      externalWriter: true,
      requests: [{ method: "item/commandExecution/requestApproval" }],
      backgroundTaskItems: [
        { id: "bg-1", status: "running" },
        { id: "bg-2", status: "running" },
        { id: "bg-ambient", status: "running", ambient: true },
        { id: "bg-done", status: "completed" },
      ],
      scheduledMessageSummary: { count: 2, nextSendAtMs: fixedNow + 3_600_000 },
    },
    {
      deletion: { id: "r1", deviceId: "d1", threadId: "th-rich", title: "t", state: "unknown", time: fixedNow },
      nowMs: fixedNow,
    },
  );
  assert.equal(badges.backgroundTaskCount, 2, "仅统计 running 且非 ambient 后台任务");
  assert.equal(badges.scheduledMessageCount, 2);
  assert.match(badges.scheduledLabel, /待定时发送 2 条/);
  assert.equal(badges.waitingKind, "approval");
  assert.equal(badges.isExternalWriter, true);
  assert.equal(badges.deletionState, "unknown");
  assert.equal(badges.deletionLabel, "待核对");
  assert.equal(badges.isDeletionLocked, true);

  // 重命名输入校验（1..200 字符与无变化短路）
  assert.equal(validateThreadRenameTitle("   ", "原标题").valid, false);
  assert.equal(validateThreadRenameTitle("a".repeat(THREAD_RENAME_MAX_LENGTH + 1), "原标题").valid, false);
  assert.deepEqual(validateThreadRenameTitle("  原标题  ", "原标题"), { valid: true, trimmed: "原标题", unchanged: true, error: null });
  assert.deepEqual(validateThreadRenameTitle("  新标题  ", "原标题"), { valid: true, trimmed: "新标题", unchanged: false, error: null });

  // 会话 ID 复制格式（本机 vs WSL + 非法拒绝）
  assert.equal(formatSessionIdForCopy({ id: "t1", nativeId: "nat-123", backend: "claude", instanceId: "claude:local" }), "claude nat-123");
  assert.equal(
    formatSessionIdForCopy({ id: "t2", nativeId: "nat-456", backend: "claude", instanceId: "claude:wsl:wsl-elves-us", wslDistribution: "wsl-elves-us" }),
    "wsl-elves-us claude nat-456",
  );
  assert.equal(formatSessionIdForCopy({ id: "t3", backend: "claude", instanceId: "claude:wsl:wsl-elves-us", wslDistribution: "" }), "");
  assert.equal(formatSessionIdForCopy({ id: "t4", backend: "codex", instanceId: "claude:local" }), "");

  // sidebarStore 联动 4000ms 空搜索自动收起控制器（含复制续期、IME 保护与视图切换按钮相关区取消）
  const clock = createFakeClock();
  const store = createSidebarStore({ now: () => clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  store.getState().setSearchOpen(true);
  const ctrl = createSidebarSearchAutoCloseController(store, { setTimer: clock.setTimer, clearTimer: clock.clearTimer });

  ctrl.onFocusIn("external");
  clock.advance(3500);
  assert.equal(store.getState().searchOpen, true);
  // 外部复制续期 4000ms
  ctrl.onCopy("external");
  clock.advance(3500);
  assert.equal(store.getState().searchOpen, true);
  // 点击视图切换等 related 控件立即取消收起
  ctrl.onPointerDown({ area: "related", button: 0, pointerId: 1, isPrimary: true });
  clock.advance(10_000);
  assert.equal(store.getState().searchOpen, true);
  // 再次外部聚焦满 4000ms 自动收起并同步 store.searchOpen=false
  ctrl.onFocusIn("external");
  clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_MS);
  assert.equal(store.getState().searchOpen, false);
  ctrl.dispose();
  store.getState().dispose();
});

/* ============================================================================
 * 8. W-01 / W-02 多后端独立判活、审批隔离与全局壳层动作守卫（对照 harness-ui-state 07 & 20）
 * ========================================================================== */

test("W-01/W-02：按目标会话后端独立判活与审批隔离，新建与侧栏行菜单遵守 anyBackendConnected / sidebarBusy 不被局部只读连坐", () => {
  const { resolveAnyBackendConnected, resolveApprovalsAllowed, resolveBackendConnected, resolveGlobalShellActionGuards } = viewProjectors;

  // 场景 1：传输在线，Codex 服务离线，但 Claude 与 Antigravity 在线（含各后端独立审批权限）
  const mixedSession = {
    serviceConnected: false,
    allowApprovals: false,
    claudeAllowApprovals: true,
    antigravityAllowApprovals: true,
    capabilities: { claudeSessions: true, antigravitySessions: true },
  };
  assert.equal(resolveBackendConnected("codex", { transportConnected: true, session: mixedSession }), false);
  assert.equal(resolveBackendConnected({ id: "claude-0195b6c2-1111-7222-8333-444455556666" }, { transportConnected: true, session: mixedSession }), true);
  assert.equal(resolveBackendConnected({ id: "antigravity-abc123" }, { transportConnected: true, session: mixedSession }), true);
  assert.equal(resolveAnyBackendConnected({ transportConnected: true, session: mixedSession }), true);

  // 审批权限按目标后端严格隔离（Codex=false 不影响 Claude/AGY=true）
  assert.equal(resolveApprovalsAllowed("codex", { session: mixedSession }), false);
  assert.equal(resolveApprovalsAllowed({ id: "claude-0195b6c2-1111-7222-8333-444455556666" }, { session: mixedSession }), true);
  assert.equal(resolveApprovalsAllowed({ id: "antigravity-abc123" }, { session: mixedSession }), true);

  // 全局壳层动作守卫：Codex 离线或当前主会话局部只读时，只要任意后端在线且非全局只读，新建与行菜单均可用；
  // 单个会话写操作按其自身后端独立判定
  const guards = resolveGlobalShellActionGuards({
    globalReadOnly: false,
    sidebarBusy: false,
    transportConnected: true,
    session: mixedSession,
  });
  assert.equal(guards.anyBackendOnline, true);
  assert.equal(guards.canCreateNewThread, true);
  assert.equal(guards.canOpenSidebarRowMenu, true);
  assert.equal(guards.canMutateThread({ id: "codex-1", backend: "codex" }), false);
  assert.equal(guards.canMutateThread({ id: "antigravity-1", backend: "antigravity" }), true);

  // sidebarBusy 仅锁定行菜单，不影响新建会话判断；globalReadOnly 锁定全部
  const busyGuards = resolveGlobalShellActionGuards({
    globalReadOnly: false,
    sidebarBusy: true,
    transportConnected: true,
    session: mixedSession,
  });
  assert.equal(busyGuards.canCreateNewThread, true);
  assert.equal(busyGuards.canOpenSidebarRowMenu, false);

  // 场景 2：传输层断开时，即使 session 残留在线标记，新建与全部后端判活一律返回 false
  const disconnectedGuards = resolveGlobalShellActionGuards({
    globalReadOnly: false,
    sidebarBusy: false,
    transportConnected: false,
    session: { serviceConnected: true, capabilities: { claudeSessions: true, antigravitySessions: true } },
  });
  assert.equal(disconnectedGuards.anyBackendOnline, false);
  assert.equal(disconnectedGuards.canCreateNewThread, false);
  assert.equal(disconnectedGuards.canOpenSidebarRowMenu, false);
  assert.equal(disconnectedGuards.canMutateThread({ id: "codex-1", backend: "codex" }), false);

  // 侧栏会话右键菜单按单会话 backendConnected 独立禁用/放行（Codex 离线禁用，Claude 在线可用）
  const codexMenu = buildThreadContextMenuItems({
    thread: { id: "codex-offline", backend: "codex", title: "离线 Codex" },
    status: resolveSessionStatus({ id: "codex-offline", status: "idle" }),
    platform: "desktop",
    readOnly: false,
    backendConnected: false,
  });
  assert.equal(codexMenu.find(i => i.id === "rename")?.disabled, true);
  assert.equal(codexMenu.find(i => i.id === "toggle-pin")?.disabled, true);
  assert.equal(codexMenu.find(i => i.id === "toggle-read")?.disabled, true);
  assert.equal(codexMenu.find(i => i.id === "delete")?.disabled, true);

  const claudeMenu = buildThreadContextMenuItems({
    thread: { id: "claude-online", backend: "claude", title: "在线 Claude" },
    status: resolveSessionStatus({ id: "claude-online", status: "idle" }),
    platform: "desktop",
    readOnly: false,
    backendConnected: true,
  });
  assert.equal(claudeMenu.find(i => i.id === "rename")?.disabled, false);
  assert.equal(claudeMenu.find(i => i.id === "toggle-read")?.disabled, false);

  // 同步验证直连 protocol/session/capabilities.ts 的回退路径
  const prevConnected = coreState.getConnected();
  const prevTransport = coreState.getTransportConnected();
  const prevSession = coreState.session;
  try {
    coreState.setSession(mixedSession);
    coreState.setConnected(false);
    coreState.setTransportConnected(true);
    assert.equal(capabilitiesProtocol.anyBackendConnected(), true);
    assert.equal(capabilitiesProtocol.backendConnected("codex"), false);
    assert.equal(capabilitiesProtocol.backendConnected("antigravity"), true);
    assert.equal(resolveBackendConnected("antigravity"), true);
    assert.equal(resolveApprovalsAllowed("antigravity"), true);
    assert.equal(resolveApprovalsAllowed("codex"), false);
  } finally {
    coreState.setSession(prevSession);
    coreState.setConnected(prevConnected);
    coreState.setTransportConnected(prevTransport);
  }
});

/* ============================================================================
 * 9. G-1～G-6 壳层全局键盘/返回键仲裁、F5/Ctrl+F5、Ctrl+Alt+S 与独立窗口标题同步
 * ========================================================================== */

test("G-1～G-6：捕获阶段模态与子菜单放行、Esc 分级优先级、右侧阅读器保护、computer-use 中断、Android 返回键引用优先与挂起子智能体透传", () => {
  const {
    dispatchShellBubbleKeydown,
    dispatchShellCaptureKeydown,
    dispatchShellNativeBack,
    isCreateSideThreadShortcut,
    resolveCaptureKeyModality,
    resolveSessionWindowDocumentTitle,
    shouldInterceptF5Refresh,
  } = shellGlobalInput;

  const makeKeyEvent = (key, overrides = {}) => {
    let defaultPrevented = false;
    let immediateStopped = false;
    let stopped = false;
    return {
      key,
      code: overrides.code ?? "",
      ctrlKey: Boolean(overrides.ctrlKey),
      metaKey: Boolean(overrides.metaKey),
      altKey: Boolean(overrides.altKey),
      shiftKey: Boolean(overrides.shiftKey),
      repeat: Boolean(overrides.repeat),
      isComposing: Boolean(overrides.isComposing),
      target: overrides.target ?? null,
      getModifierState: mod => Boolean(overrides.modifiers?.[mod]),
      composedPath: () => overrides.path ?? (overrides.target ? [overrides.target] : []),
      get defaultPrevented() {
        return defaultPrevented;
      },
      get immediateStopped() {
        return immediateStopped;
      },
      get stopped() {
        return stopped;
      },
      preventDefault() {
        defaultPrevented = true;
      },
      stopImmediatePropagation() {
        immediateStopped = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
  };

  // G-1：捕获阶段按键更新键盘模态；展开菜单/二级子菜单中的方向键不提前吞掉
  const fakeDoc = {
    documentElement: { dataset: {} },
    querySelector: () => null,
  };
  const submenuNode = { closest: sel => (sel.includes('[role="menu"]') ? {} : null) };
  const restoreElement = saveGlobalProps("Element");
  globalThis.Element = Object;
  try {
    const modRes = resolveCaptureKeyModality({ key: "ArrowDown", target: submenuNode });
    assert.equal(modRes.nextModality, "keyboard");
    assert.equal(modRes.allowSubmenuNavigation, true);

    const navEv = makeKeyEvent("ArrowDown", { target: submenuNode });
    assert.equal(dispatchShellCaptureKeydown(navEv, { isSessionsRoute: true, mobileSidebarOpen: false, closeMobileSidebar: () => {} }, fakeDoc), false);
    assert.equal(fakeDoc.documentElement.dataset.inputModality, "keyboard");

    // G-1 捕获阶段 Esc 先关闭顶层 React 弹出层
    let closedTop = 0;
    const escCapEv = makeKeyEvent("Escape");
    const capHandled = dispatchShellCaptureKeydown(
      escCapEv,
      {
        isSessionsRoute: true,
        mobileSidebarOpen: false,
        closeMobileSidebar: () => {},
        closeTopReactOverlay: () => {
          closedTop += 1;
          return true;
        },
      },
      fakeDoc,
    );
    assert.equal(capHandled, true);
    assert.equal(closedTop, 1);
    assert.equal(escCapEv.defaultPrevented, true);

    // F5 拦截，Ctrl+F5 放行
    assert.equal(shouldInterceptF5Refresh(makeKeyEvent("F5")), true);
    assert.equal(shouldInterceptF5Refresh(makeKeyEvent("F5", { ctrlKey: true })), false);
    const f5Ev = makeKeyEvent("F5");
    assert.equal(dispatchShellCaptureKeydown(f5Ev, { isSessionsRoute: true, mobileSidebarOpen: false, closeMobileSidebar: () => {} }, fakeDoc), true);
    assert.equal(f5Ev.defaultPrevented, true);

    // 新建侧边快捷键：Windows/Linux Ctrl+Alt+KeyS，macOS Cmd+Option+KeyS；排除 IME/AltGr/repeat
    assert.equal(isCreateSideThreadShortcut(makeKeyEvent("s", { code: "KeyS", ctrlKey: true, altKey: true }), false), true);
    assert.equal(isCreateSideThreadShortcut(makeKeyEvent("ß", { code: "KeyS", metaKey: true, altKey: true }), true), true);
    assert.equal(isCreateSideThreadShortcut(makeKeyEvent("s", { code: "KeyS", ctrlKey: true, altKey: true, repeat: true }), false), false);
    assert.equal(isCreateSideThreadShortcut(makeKeyEvent("s", { code: "KeyS", ctrlKey: true, altKey: true, isComposing: true }), false), false);
    assert.equal(isCreateSideThreadShortcut(makeKeyEvent("s", { code: "KeyS", ctrlKey: true, altKey: true, modifiers: { AltGraph: true } }), false), false);

    // G-2 + G-3：右侧侧边会话/子智能体阅读器（.workspace-reader）内按 Esc 严禁关闭标签，也不触发主会话 computer-use 中断或关联返回
    const readerTarget = {
      matches: sel => sel === overlayCoordinator.WORKSPACE_READER_SELECTOR,
      closest: sel => (sel === overlayCoordinator.WORKSPACE_READER_SELECTOR ? {} : null),
    };
    let computerUseStopped = 0;
    let relatedReturned = 0;
    const readerEsc = makeKeyEvent("Escape", { target: readerTarget, path: [readerTarget] });
    dispatchShellBubbleKeydown(readerEsc, {
      isSessionsRoute: true,
      mobileSidebarOpen: false,
      closeMobileSidebar: () => {},
      isComputerUseRunning: () => true,
      stopComputerUse: () => {
        computerUseStopped += 1;
      },
      isRelatedSessionOpen: () => true,
      returnToParentSession: () => {
        relatedReturned += 1;
      },
    });
    assert.equal(computerUseStopped, 0, "G-3：右侧 .workspace-reader 内按 Esc 严禁触发主会话 computer-use 中断");
    assert.equal(relatedReturned, 0, "G-3：右侧 .workspace-reader 内按 Esc 严禁触发关联返回");

    // G-4：主工作区焦点且 computer-use 活跃态按 Esc 触发中断；非活跃普通轮次不误触
    const mainEsc = makeKeyEvent("Escape");
    const cuHandled = dispatchShellBubbleKeydown(mainEsc, {
      isSessionsRoute: true,
      mobileSidebarOpen: false,
      closeMobileSidebar: () => {},
      isComputerUseRunning: () => true,
      stopComputerUse: () => {
        computerUseStopped += 1;
      },
    });
    assert.equal(cuHandled, true);
    assert.equal(computerUseStopped, 1);

    // G-2 优先级：queueDrag > 移动端侧栏抽屉 > computer-use
    let dragFinished = 0;
    const dragEsc = makeKeyEvent("Escape");
    dispatchShellBubbleKeydown(dragEsc, {
      isSessionsRoute: true,
      mobileSidebarOpen: true,
      closeMobileSidebar: () => {
        throw new Error("queueDrag 期间不应先关闭侧栏");
      },
      isQueueDragging: () => true,
      finishQueueDrag: () => {
        dragFinished += 1;
      },
    });
    assert.equal(dragFinished, 1);

    // G-5：Android 原生返回键优先关闭选区引用浮层，再关侧栏抽屉，再退出非会话路由
    let quoteDismissed = 0;
    let drawerClosed = 0;
    let returnedSessions = 0;
    const makeBackEv = () => {
      let prevented = false;
      return {
        get defaultPrevented() {
          return prevented;
        },
        preventDefault() {
          prevented = true;
        },
      };
    };

    const backQuote = dispatchShellNativeBack(makeBackEv(), {
      isSessionsRoute: true,
      mobileSidebarOpen: true,
      closeMobileSidebar: () => {
        drawerClosed += 1;
      },
      dismissQuoteSelectionToolbar: () => {
        quoteDismissed += 1;
        return true;
      },
    });
    assert.equal(backQuote.handled, true);
    assert.equal(backQuote.reason, "quote-selection-toolbar");
    assert.equal(quoteDismissed, 1);
    assert.equal(drawerClosed, 0);

    // G-6：挂起垫底的子智能体列表（.subagents-mobile-suspended）不得拦截子代理详情返回父会话
    const restoreDocument = saveGlobalProps("document");
    globalThis.document = {
      querySelector: sel => {
        if (sel.includes(":not(.subagents-mobile-suspended)")) return null;
        if (sel.includes(".subagents-mobile-suspended")) return { className: "session-tools-screen session-tools-visible subagents-mobile-suspended" };
        return null;
      },
    };
    try {
      const backSuspended = dispatchShellNativeBack(makeBackEv(), {
        isSessionsRoute: true,
        mobileSidebarOpen: false,
        closeMobileSidebar: () => {},
        isRelatedSessionOpen: () => true,
        returnToParentSession: () => {
          relatedReturned += 1;
        },
      });
      assert.equal(backSuspended.handled, true);
      assert.equal(relatedReturned, 1, "G-6：挂起垫底子智能体列表绝不能阻塞子代理详情返回键");
    } finally {
      restoreDocument();
    }

    // 返回键在设置/子页时退回会话页
    const backRoute = dispatchShellNativeBack(makeBackEv(), {
      isSessionsRoute: false,
      mobileSidebarOpen: false,
      closeMobileSidebar: () => {},
      canReturnToSessions: true,
      returnToSessions: () => {
        returnedSessions += 1;
      },
    });
    assert.equal(backRoute.handled, true);
    assert.equal(backRoute.reason, "return-to-sessions");
    assert.equal(returnedSessions, 1);

    // 独立会话窗口标题同步（默认占位回退原标题，真实标题统一带「 · Elves」后缀，对齐 LP-0016）
    assert.equal(resolveSessionWindowDocumentTitle("远程会话", "Elves"), "Elves");
    assert.equal(resolveSessionWindowDocumentTitle("   ", "Elves"), "Elves");
    assert.equal(resolveSessionWindowDocumentTitle("重构验收会话", "Elves"), "重构验收会话 · Elves");
    assert.equal(
      viewProjectors.resolveSessionWindowDocumentTitle({ isSessionWindow: true, authenticated: true, title: "重构验收会话", fallbackTitle: "Elves" }),
      "重构验收会话 · Elves",
    );
  } finally {
    restoreElement();
  }
});

/* ============================================================================
 * 10. Open in 全量基线模型、30s 缓存、CLI 占用判定与 UI-005 跨端文件右键菜单裁剪
 * ========================================================================== */

test("Open in 14+ 目标、WSL/本机严格隔离、外部占用不隐藏、固定向左 178px、30s 缓存与 UI-005 文件右键裁剪", async () => {
  const {
    OPEN_IN_SUBMENU_CACHE_TTL_MS,
    OPEN_IN_SUBMENU_WIDTH,
    OPEN_IN_TARGET_SPECS,
    buildOpenInContextKey,
    canShowWorkspaceOpenIn,
    computeOpenInMenuPosition,
    createOpenInTargetsCache,
    filterOpenInTargetsForInstance,
    normalizeOpenInLaunchResult,
    resolveLocalFileContextActions,
    resolveOpenInCliOccupancyDecision,
    resolveOpenInNativeIcon,
    shouldShowProjectOpenInExplorer,
  } = openInModel;

  assert.ok(OPEN_IN_TARGET_SPECS.length >= 20, "Open in 必须完整覆盖服务端 14+ 目标与三实例 CLI / WSL");
  assert.ok(
    OPEN_IN_TARGET_SPECS.some(spec => spec.id === "winc" && spec.label === "Winc" && spec.fallbackKind === "editor"),
    "Open in 必须包含 Winc 编辑器规格并允许前后端白名单放行",
  );
  assert.equal(OPEN_IN_SUBMENU_WIDTH, 178);
  assert.equal(OPEN_IN_SUBMENU_CACHE_TTL_MS, 30_000);

  // 远程 PC / 手机 / PWA / Android 或缺少服务端 workspaceOpenIn 一律隐藏；外部占用不隐藏 Open in；切会话保留 fallbackThreadMeta 不闪隐
  assert.equal(canShowWorkspaceOpenIn({ workspaceOpenIn: false, isDesktopClient: true, thread: { id: "t1" } }), false);
  assert.equal(canShowWorkspaceOpenIn({ workspaceOpenIn: true, isDesktopClient: false, thread: { id: "t1" } }), false);
  assert.equal(canShowWorkspaceOpenIn({ workspaceOpenIn: true, isDesktopClient: true, thread: { id: "t1", viewKind: "subagent" } }), false);
  assert.equal(
    canShowWorkspaceOpenIn({ workspaceOpenIn: true, isDesktopClient: true, thread: { id: "t1", readOnly: true, externalWriter: { owner: "codex", pid: 42 } } }),
    true,
    "会话被外部应用占用不得隐藏 Open in",
  );
  assert.equal(
    canShowWorkspaceOpenIn({ workspaceOpenIn: true, isDesktopClient: true, thread: null, fallbackThreadMeta: { id: "t1", backend: "claude" } }),
    true,
    "切换会话初期 thread 暂空时复用侧栏摘要不闪隐",
  );

  // WSL 实例同时开放 wsl 与对应实例 CLI；本机实例只开放对应实例 CLI（不按 cwd 推断）
  const rawTargets = [
    { target: "explorer", label: "File Explorer" },
    { target: "vscode", label: "VS Code" },
    { target: "wsl", label: "WSL" },
    { target: "codexCli", label: "Codex CLI" },
    { target: "claudeCli", label: "Claude CLI" },
    { target: "antigravityCli", label: "Antigravity CLI" },
  ];
  const localClaudeIds = filterOpenInTargetsForInstance(rawTargets, { backend: "claude", instanceId: "claude:local" }).map(x => x.target);
  assert.deepEqual(localClaudeIds, ["explorer", "vscode", "claudeCli"]);
  const wslAgyIds = filterOpenInTargetsForInstance(rawTargets, {
    backend: "antigravity",
    instanceId: "antigravity:wsl:wsl-elves-us",
    wslDistribution: "wsl-elves-us",
  }).map(x => x.target);
  assert.deepEqual(wslAgyIds, ["explorer", "vscode", "wsl", "antigravityCli"]);

  // 实例 CLI 占用拦截规则；纯 WSL 不拦截
  assert.equal(
    resolveOpenInCliOccupancyDecision({ targetId: "wsl", externalWriter: { owner: "cli", pid: 9 }, elvesOwnsSession: true, sessionRunning: true }).kind,
    "proceed",
  );
  assert.equal(resolveOpenInCliOccupancyDecision({ targetId: "claudeCli", externalWriter: { owner: "cli", pid: 9 } }).kind, "blocked_external");
  assert.equal(resolveOpenInCliOccupancyDecision({ targetId: "claudeCli", elvesOwnsSession: true, sessionRunning: true }).kind, "blocked_running");
  assert.equal(resolveOpenInCliOccupancyDecision({ targetId: "claudeCli", elvesOwnsSession: true, sessionRunning: false }).kind, "confirm_release");

  // 去除“前台未确认” warning 提示，保留 preferredTarget
  const launchRes = normalizeOpenInLaunchResult({ ok: true, warning: "window not focused", preferredTarget: "vscode" });
  assert.deepEqual(launchRes, { ok: true, preferredTarget: "vscode", error: null });

  // 原生 PNG 图标白名单校验
  assert.equal(resolveOpenInNativeIcon("data:image/png;base64,iVBORw0KGgo="), "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(resolveOpenInNativeIcon("javascript:alert(1)"), null);

  // 固定向左 178px 定位：右边缘对齐整个按钮组，保留 8px 视口留白与 6px 垂直间隔，空间不足只平移不反向
  const posNormal = computeOpenInMenuPosition({ groupRect: { left: 700, right: 820, top: 10, bottom: 42 }, viewportWidth: 1200, viewportHeight: 800 });
  assert.equal(posNormal.width, 178);
  assert.equal(posNormal.left, 820 - 178);
  assert.equal(posNormal.top, 48);
  const posTight = computeOpenInMenuPosition({ groupRect: { left: 20, right: 100, top: 10, bottom: 42 }, viewportWidth: 320, viewportHeight: 800 });
  assert.equal(posTight.left, 8, "左侧空间不足时平移贴 8px 留白而不反向展开");

  // 30s 短缓存、在途复用与授权代次失效
  const cache = createOpenInTargetsCache(30_000);
  const key = buildOpenInContextKey({ scope: "s1", threadId: "t1", connectionVersion: 1, cwd: "/repo", instanceId: "claude:local" });
  let fetches = 0;
  const first = await cache.getOrFetch(
    key,
    async () => {
      fetches += 1;
      return { targets: rawTargets, preferredTarget: "vscode" };
    },
    { now: 1000 },
  );
  const second = await cache.getOrFetch(
    key,
    async () => {
      fetches += 1;
      return { targets: [] };
    },
    { now: 15_000 },
  );
  assert.equal(fetches, 1);
  assert.equal(second.preferredTarget, first.preferredTarget);
  cache.invalidateAll();
  assert.equal(cache.peek(key, 15_000), null);

  // 项目右键「在资源管理器中打开」：仅本机桌面可写工作区显示，远程隐藏；「复制工作路径」紧跟其后并在远程端保留
  assert.equal(shouldShowProjectOpenInExplorer({ workspaceOpenIn: true, isDesktopClient: true, readOnly: false }), true);
  assert.equal(shouldShowProjectOpenInExplorer({ workspaceOpenIn: false, isDesktopClient: true, readOnly: false }), false);
  assert.equal(shouldShowProjectOpenInExplorer({ workspaceOpenIn: true, isDesktopClient: false, readOnly: false }), false);
  const desktopProjMenu = buildProjectContextMenuItems({ platform: "desktop", canOpenInExplorer: true, readOnly: false });
  assert.deepEqual(
    desktopProjMenu.map(item => item.id),
    ["new-session", "toggle-pin-project", "open-in-explorer", "copy-cwd", "remove-project"],
  );
  assert.ok(desktopProjMenu.some(item => item.id === "open-in-explorer" && item.label === "在资源管理器中打开"));
  const remoteProjMenu = buildProjectContextMenuItems({ platform: "web", canOpenInExplorer: true, readOnly: false });
  assert.deepEqual(
    remoteProjMenu.map(item => item.id),
    ["new-session", "toggle-pin-project", "copy-cwd", "remove-project"],
  );
  assert.equal(
    remoteProjMenu.some(item => item.id === "open-in-explorer"),
    false,
  );

  // UI-005 跨端文件右键菜单动态裁剪
  const desktopFile = resolveLocalFileContextActions({
    isDesktopClient: true,
    isWideDesktop: true,
    isAndroid: false,
    workspaceOpenIn: true,
    isDirectory: false,
    canOpenFile: true,
    canOpenWindow: true,
    canOpenBrowser: true,
    canQuote: true,
    hasAbsolutePath: true,
    hasRelativePath: true,
  });
  assert.deepEqual(
    desktopFile.actions.map(a => a.id),
    ["open-file", "open-window", "open-browser", "open-explorer", "open-with", "quote-file", "copy-path", "copy-relative-path"],
  );
  assert.equal(desktopFile.actions.find(a => a.id === "open-browser")?.browserTarget, "system-default");
  assert.equal(desktopFile.actions.find(a => a.id === "quote-file")?.quoteInsertionMode, "inline-mention");
  assert.equal(desktopFile.showSeparatorBeforeCopy, true);

  // Android 端裁剪独立窗口/Explorer/打开方式，浏览器打开固定走 android-in-app
  const androidFile = resolveLocalFileContextActions({
    isDesktopClient: false,
    isWideDesktop: false,
    isAndroid: true,
    workspaceOpenIn: false,
    isDirectory: false,
    canOpenFile: true,
    canOpenWindow: true,
    canOpenBrowser: true,
    hasAbsolutePath: true,
    hasRelativePath: true,
  });
  assert.deepEqual(
    androidFile.actions.map(a => a.id),
    ["open-file", "open-browser", "copy-path", "copy-relative-path"],
  );
  assert.equal(androidFile.actions.find(a => a.id === "open-browser")?.browserTarget, "android-in-app");

  // 远程 PC / 手机网页 / PWA 端隐藏宿主机浏览器打开、独立窗口、Explorer 与打开方式（P0-4）
  const remoteWebFile = resolveLocalFileContextActions({
    isDesktopClient: false,
    isWideDesktop: true,
    isAndroid: false,
    workspaceOpenIn: false,
    isDirectory: false,
    canOpenFile: true,
    canOpenWindow: true,
    canOpenBrowser: true,
    canQuote: true,
    hasAbsolutePath: true,
    hasRelativePath: true,
  });
  assert.deepEqual(
    remoteWebFile.actions.map(a => a.id),
    ["open-file", "quote-file", "copy-path", "copy-relative-path"],
  );
  assert.equal(remoteWebFile.showSeparatorBeforeCopy, true);

  // 目录禁开文件/预览，无打开项时不渲染悬空分隔线，旧授权 scope 拒绝操作
  const dirOnlyCopy = resolveLocalFileContextActions({
    isDesktopClient: false,
    isWideDesktop: false,
    isAndroid: false,
    workspaceOpenIn: false,
    isDirectory: true,
    canOpenFile: true,
    canOpenWindow: true,
    canOpenBrowser: true,
    hasAbsolutePath: true,
    hasRelativePath: false,
  });
  assert.deepEqual(
    dirOnlyCopy.actions.map(a => a.id),
    ["copy-path"],
  );
  assert.equal(dirOnlyCopy.showSeparatorBeforeCopy, false, "复制区上方无打开项时不留悬空分隔线");

  const staleScope = resolveLocalFileContextActions({
    isDesktopClient: true,
    isWideDesktop: true,
    isAndroid: false,
    workspaceOpenIn: true,
    isDirectory: false,
    canOpenFile: true,
    canOpenWindow: true,
    canOpenBrowser: true,
    hasAbsolutePath: true,
    hasRelativePath: true,
    scopeMatchesCurrent: false,
  });
  assert.equal(staleScope.actions.length, 0, "旧会话/授权不得借用当前身份弹出文件菜单");
});

/* ============================================================================
 * 11. 顶栏连接指示静默探测、Claude 终端 /rewind 提示、OPT-001 预热与 UI-001/UI-004 保底
 * ========================================================================== */

test("顶栏连接延迟指示静默刷新、软重连宽限文案、Claude /rewind 提示与 OPT-001 启用实例预热", () => {
  const { formatConnectionIndicatorText } = openInModel;
  const { projectClaudeNativeNotices, resolveEnabledInstancePrewarmIds, resolveRelatedClosePolicy } = viewProjectors;

  // 在线静默探测（probing: true）保留当前延迟展示，不切“正在探测…”
  assert.deepEqual(formatConnectionIndicatorText({ connected: true, rttMs: 11, probing: true }), { text: "11ms", tone: "online" });
  // 手机 Wi-Fi 切换软重连宽限期柔和显示“重连中…”
  assert.deepEqual(formatConnectionIndicatorText({ connected: false, reconnecting: true }), { text: "重连中…", tone: "pending" });
  // 硬离线显示“连接中断”
  assert.deepEqual(formatConnectionIndicatorText({ connected: false, reconnecting: false }), { text: "连接中断", tone: "offline" });
  // 初始连接中
  assert.deepEqual(formatConnectionIndicatorText({ connected: false, connecting: true }), { text: "连接中…", tone: "pending" });
  assert.deepEqual(formatConnectionIndicatorText({ connected: true, rttMs: null }), { text: "连接中…", tone: "pending" });

  // Claude /rewind 与目标暂停原生原因投影
  const rewindProj = projectClaudeNativeNotices({ rewindMenuOpen: true, goalStoppedReason: "达到目标轮次上限" });
  assert.equal(rewindProj.showRewindNotice, true);
  assert.match(rewindProj.rewindNoticeText, /\/rewind/);
  assert.equal(rewindProj.goalPauseReason, "达到目标轮次上限");

  // OPT-001 启用实例模型目录预热名单
  assert.deepEqual(
    resolveEnabledInstancePrewarmIds([
      { id: "codex:local", enabled: true },
      { id: "claude:wsl:wsl-elves-us", enabled: true },
      { id: "antigravity:local", enabled: false },
    ]),
    ["codex:local", "claude:wsl:wsl-elves-us"],
  );

  // 持久侧边关闭只卸载标签，临时侧边终态释放
  assert.equal(resolveRelatedClosePolicy(false), "unmount-tab-only");
  assert.equal(resolveRelatedClosePolicy(true), "dispose-ephemeral");
});

/* ============================================================================
 * 12. 补齐 sidebar-search-auto-close Test 8、manual-unread Test 3/6 与 session-active-sync Tests 1～3 视图断言
 * ========================================================================== */

test("sidebar-search-auto-close Test 8 接线、manual-unread 视图回归与 session-active-sync 星轨彗星同步契约", async () => {
  // 1) sidebar-search-auto-close Test 8：copyText 派发 elves-copy 事件，WorkspaceSidebar 完整接线空搜索自动收起
  const sidebarSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  assert.match(sidebarSrc, /elves-copy/, "WorkspaceSidebar 必须监听应用内剪贴板 elves-copy 事件续期空搜索框");
  assert.match(sidebarSrc, /createSidebarSearchAutoCloseMachine/, "WorkspaceSidebar 必须接入空搜索框自动收起状态机");
  assert.match(sidebarSrc, /onCompositionStart[\s\S]*onCompositionEnd/, "WorkspaceSidebar 必须接入 IME 组词保护");
  assert.match(sidebarSrc, /onSidebarVisibilityChange/, "侧栏隐藏或主导航切离会话页时必须立即静默收起空搜索框");

  let dispatchedElvesCopy = 0;
  const restoreCopyGlobals = saveGlobalProps("document", "navigator");
  globalThis.document = {
    dispatchEvent(ev) {
      if (ev?.type === "elves-copy") dispatchedElvesCopy += 1;
      return true;
    },
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: async () => {} } },
  });
  try {
    const ok = await clipboardMod.copyText("hello-elves", { silent: true });
    assert.equal(ok, true);
    assert.equal(dispatchedElvesCopy, 1, "应用内 copyText 必须向 document 派发 elves-copy 事件供空搜索框刷新延迟");
  } finally {
    restoreCopyGlobals();
  }

  // 2) manual-unread Test 3 & Test 6 视图断言：markRead/markUnread SVG 路径精度 + OPT-017 穿透占用隐藏执行/等待态
  const shellIconsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/ShellIcons.tsx"), "utf8");
  assert.match(shellIconsSrc, /export function MarkUnreadIcon/, "ShellIcons 必须导出 MarkUnreadIcon");
  assert.match(shellIconsSrc, /export function MarkReadIcon/, "ShellIcons 必须导出 MarkReadIcon");
  const occupiedWaitingMenu = buildThreadContextMenuItems({
    thread: { id: "th-occ-wait", externalWriter: true, requests: [{ method: "item/commandExecution/requestApproval" }] },
    status: resolveSessionStatus({ id: "th-occ-wait", externalWriter: true, requests: [{ method: "item/commandExecution/requestApproval" }] }),
    platform: "desktop",
  });
  assert.equal(
    occupiedWaitingMenu.some(item => item.id === "toggle-read"),
    false,
    "OPT-017：穿透 externalWriter 识别底层等待态并隐藏标未读/已读",
  );
  const occupiedIdleMenu = buildThreadContextMenuItems({
    thread: { id: "th-occ-idle", externalWriter: true, status: "idle", unread: false },
    status: resolveSessionStatus({ id: "th-occ-idle", externalWriter: true, status: "idle" }),
    platform: "desktop",
  });
  assert.equal(occupiedIdleMenu.find(item => item.id === "toggle-read")?.label, "标记为未读", "OPT-017：外部占用空闲主会话放行标记为未读");

  // 3) session-active-sync Tests 1～3 视图与安装器契约：对齐星轨彗星 startTime=0、忽略无关动效、隐藏期跳过
  const orbitAnim = { animationName: "session-active-orbit", playState: "running", timeline: { currentTime: 500 }, startTime: 320 };
  const haloAnim = { animationName: "session-active-halo", playState: "running", timeline: { currentTime: 500 }, startTime: 210 };
  const unrelatedAnim = { animationName: "thread-spin", playState: "running", timeline: { currentTime: 500 }, startTime: 99 };
  const cometNode = { getAnimations: () => [orbitAnim, haloAnim, unrelatedAnim] };
  const listeners = new Map();
  const fakeDoc = {
    hidden: false,
    querySelectorAll: sel => (sel.includes("session-active-rotor") ? [cometNode] : []),
    addEventListener: (type, fn, opts) => listeners.set(type, { fn, opts }),
    removeEventListener: type => listeners.delete(type),
  };
  const restoreAnimDoc = saveGlobalProps("document");
  globalThis.document = fakeDoc;
  try {
    await withShellBodySsrServer(async server => {
      const spinnerMod = await server.ssrLoadModule("/../../packages/elves-ui/src/primitives/Spinner.tsx");
      const uninstall = spinnerMod.installSessionActiveAnimationSync(fakeDoc);
      assert.equal(orbitAnim.startTime, 0, "session-active-orbit 必须对齐到 startTime = 0");
      assert.equal(haloAnim.startTime, 0, "session-active-halo 必须对齐到 startTime = 0");
      assert.equal(unrelatedAnim.startTime, 99, "不得篡改无关动画 thread-spin 的 startTime");
      const animOpts = listeners.get("animationstart")?.opts;
      assert.equal(animOpts === true || animOpts?.capture === true, true, "animationstart 必须在 capture 阶段监听");

      // 隐藏态跳过同步
      orbitAnim.startTime = 777;
      fakeDoc.hidden = true;
      spinnerMod.syncSessionActiveAnimations(fakeDoc);
      assert.equal(orbitAnim.startTime, 777, "页面隐藏期间 syncSessionActiveAnimations 必须跳过同步");
      uninstall();
      assert.equal(listeners.size, 0);
    });
  } finally {
    restoreAnimDoc();
  }
});

/* ============================================================================
 * 13. 补齐 priority-sort 12 项侧栏视图与状态机回归断言
 * ========================================================================== */

test("priority-sort 12 项侧栏视图回归：方案 B 菜单结构、九态分层、搜索保序、冷启动只读与错误容错、悬停/按压防误触与保护期锁定解锁", () => {
  // 1) 方案 B 优先事项更多功能菜单结构（分组显示置顶 checkbox + 排序规则 状态优先/加入顺序 radio + 无描述文案 + 只读禁用说明）
  const writableMenu = buildPriorityHeaderMenuItems({ showPinned: true, prioritySort: "status", disabled: false });
  assert.deepEqual(
    writableMenu.map(item => ({ id: item.id, group: item.group, role: item.role, selected: item.selected, keepOpen: item.keepOpen })),
    [
      { id: "show-pinned", group: "分组显示", role: "menuitemcheckbox", selected: true, keepOpen: true },
      { id: "priority-sort-status", group: "排序规则", role: "menuitemradio", selected: true, keepOpen: true },
      { id: "priority-sort-default", group: "排序规则", role: "menuitemradio", selected: false, keepOpen: true },
    ],
  );
  const readonlyMenu = buildPriorityHeaderMenuItems({ showPinned: false, prioritySort: "default", disabled: true, disabledReason: "只读模式下不可修改" });
  assert.ok(readonlyMenu.every(item => item.disabled === true && item.accessibleLabel.includes("只读模式下不可修改")));

  // 确认 sortOrder / sortStatus 图标含不同有效 SVG 路径
  const iconsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/ShellIcons.tsx"), "utf8");
  assert.match(iconsSrc, /export function SortOrderIcon/);
  assert.match(iconsSrc, /export function SortStatusIcon/);

  // 2) 九态分层边界：后台任务/待定时发送/外部占用空闲属已消除层；外部占用未读/侧边异常/活跃队列属待处理层
  assert.equal(isRecentPriorityPendingState({ id: "t-bg", backgroundTasks: "1 running" }), false);
  assert.equal(isRecentPriorityPendingState({ id: "t-sched", scheduledMessageCount: 2 }), false);
  assert.equal(isRecentPriorityPendingState({ id: "t-occ-idle", externalWriter: true, status: "idle" }), false);
  assert.equal(isRecentPriorityPendingState({ id: "t-occ-unread", externalWriter: true, unread: true }), true);
  assert.equal(isRecentPriorityPendingState({ id: "t-side-err", sideThreadAttention: { error: true } }), true);
  assert.equal(isRecentPriorityPendingState({ id: "t-side-queue", sideThreadAttention: { activeQueue: true } }), true);
  assert.equal(isRecentPriorityPendingState({ id: "t-queue", hasActiveQueue: true }), true);

  // 3) 搜索与实例筛选只过滤视图不破坏完整演进序
  const clock = createFakeClock();
  const storage = createMemoryStorage();
  const store = createSidebarStore({ now: () => clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, storage });
  store.getState().syncSharedPreferences({
    scope: "dev-p",
    epoch: "ep-1",
    ready: true,
    sidebar: { mode: "list", showPinned: true, prioritySort: "status", chats: "updated_at", projects: "manual", pinned: "manual" },
  });
  store.getState().evaluatePriorityStatusOrder({
    baseIds: ["t1", "t2", "t3"],
    pendingById: new Map([
      ["t1", true],
      ["t2", true],
      ["t3", false],
    ]),
    focusedThreadId: "t2",
  });
  const baseOrder = store.getState().priorityStatusOrder?.order ?? [];
  assert.deepEqual(baseOrder, ["t1", "t2", "t3"]);

  const allThreads = [
    { id: "t1", title: "Alpha 任务", backend: "codex", instanceId: "codex:local", unread: true },
    { id: "t2", title: "Beta 文档", backend: "claude", instanceId: "claude:local", unread: true },
    { id: "t3", title: "Gamma 归档", backend: "codex", instanceId: "codex:local", status: "idle" },
  ];
  const filteredView = prepareRecentSidebarView({
    groups: [],
    recentThreads: allThreads,
    query: "Beta",
    recentPriorityIds: ["t1", "t2", "t3"],
    orderedPriorityIds: baseOrder,
    recentPriorityClearableIds: ["t3"],
    showPinned: true,
  });
  assert.deepEqual(
    filteredView.priorityThreads.map(t => t.id),
    ["t2"],
  );
  // 清空搜索后完整演进序原样保留
  const restoredView = prepareRecentSidebarView({
    groups: [],
    recentThreads: allThreads,
    query: "",
    recentPriorityIds: ["t1", "t2", "t3"],
    orderedPriorityIds: baseOrder,
    recentPriorityClearableIds: ["t3"],
    showPinned: true,
  });
  assert.deepEqual(
    restoredView.priorityThreads.map(t => t.id),
    ["t1", "t2", "t3"],
  );

  // 4) 焦点保位与切离缓冲（无草稿 4s、有草稿 10s）+ 悬停/按压延后沉降；排序保位期间已读空闲会话仍可直接「移出分组」
  store.getState().evaluatePriorityStatusOrder({
    baseIds: ["t1", "t2", "t3"],
    pendingById: new Map([
      ["t1", true],
      ["t2", false],
      ["t3", false],
    ]),
    focusedThreadId: "t2",
  });
  clock.advance(60_000);
  // 聚焦 t2 期间排序持续原地保位，但已读空闲并加入 clearable 后可立即移出分组
  assert.deepEqual(store.getState().priorityStatusOrder?.order, ["t1", "t2", "t3"]);
  assert.ok("t2" in store.getState().priorityDemotionState.entries);
  const protectedView = prepareRecentSidebarView({
    groups: [],
    recentThreads: allThreads.map(t =>
      t.id === "t2" ? { ...t, status: "idle", unread: false, hasUnreadTurn: false, priority: { attentionState: "idle", active: false } } : t,
    ),
    recentPriorityIds: ["t1", "t2", "t3"],
    orderedPriorityIds: store.getState().priorityStatusOrder?.order,
    recentPriorityClearableIds: ["t2", "t3"],
    showPinned: true,
  });
  assert.equal(protectedView.clearablePriorityIds.includes("t2"), true, "排序保护期内的已读空闲会话仍须进入可清除名单");
  const protectedMenu = buildThreadContextMenuItems({
    thread: allThreads[1],
    status: resolveSessionStatus({ id: "t2", status: "idle" }),
    platform: "desktop",
    inPrioritySection: true,
    canRemoveFromPriority: true,
    removeFromPriorityDisabledReason: "",
  });
  const removeItem = protectedMenu.find(item => item.id === "remove-from-priority");
  assert.equal(removeItem?.disabled, false);
  assert.equal(removeItem?.separatorBefore, true);

  // 鼠标悬停优先事项区期间切离 t2（有草稿享 10s 宽限），满 10s 仍受 hover 保护不跳行；移出指针后立即结算下沉
  store.getState().setPriorityHovering(true, "mouse");
  const evalAfterLeave = () =>
    store.getState().evaluatePriorityStatusOrder({
      baseIds: ["t1", "t2", "t3"],
      pendingById: new Map([
        ["t1", true],
        ["t2", false],
        ["t3", false],
      ]),
      focusedThreadId: "t1",
      hasUnsentDraft: id => id === "t2",
    });
  evalAfterLeave();
  clock.advance(PRIORITY_DEMOTION_DRAFT_LEAVE_DELAY_MS + 1000);
  evalAfterLeave();
  assert.ok("t2" in store.getState().priorityDemotionState.entries, "鼠标悬停优先事项区期间延后到期沉降");
  store.getState().setPriorityHovering(false, "mouse");
  evalAfterLeave();
  assert.equal("t2" in store.getState().priorityDemotionState.entries, false, "鼠标移出优先事项区后立即结算下沉");

  // 5) 隐私模式 localStorage 抛错（SecurityError）与配额满（QuotaExceededError）均不崩溃且保持内存演进
  const throwingStore = createSidebarStore({
    now: () => clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    storage: createMemoryStorage({ throwOnRead: true, throwOnWrite: true }),
  });
  assert.doesNotThrow(() => {
    throwingStore.getState().syncSharedPreferences({
      scope: "dev-priv",
      epoch: "ep-priv",
      ready: true,
      sidebar: { mode: "list", showPinned: false, prioritySort: "status", chats: "updated_at", projects: "manual", pinned: "manual" },
    });
    throwingStore.getState().evaluatePriorityStatusOrder({
      baseIds: ["a1", "a2"],
      pendingById: new Map([
        ["a1", true],
        ["a2", false],
      ]),
      focusedThreadId: null,
    });
  });
  assert.deepEqual(throwingStore.getState().priorityStatusOrder?.order, ["a1", "a2"]);

  // 6) 跨 epoch 排序在途 token 隔离：旧 epoch 回包不得覆盖新 epoch 正在切换的排序目标
  const oldToken = store.getState().beginPendingPrioritySort("default");
  store.getState().syncSharedPreferences({
    scope: "dev-p",
    epoch: "ep-2",
    ready: true,
    sidebar: { mode: "list", showPinned: true, prioritySort: "status", chats: "updated_at", projects: "manual", pinned: "manual" },
  });
  const newToken = store.getState().beginPendingPrioritySort("default");
  assert.notEqual(oldToken, newToken);

  throwingStore.getState().dispose();
  store.getState().dispose();
});

test("会话菜单对齐基线 SideSessionMenu 与侧栏实例筛选单行紧凑展示", () => {
  const sidebarAst = loadPhase4Ast("apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx").program;
  const recentAst = loadPhase4Ast("apps/elves-workspace/src/workspace/shell/SidebarRecentView.tsx").program;
  const rowBadgesAst = loadPhase4Ast("apps/elves-workspace/src/workspace/shell/SidebarRowBadges.tsx").program;
  const shellIconsAst = loadPhase4Ast("apps/elves-workspace/src/workspace/shell/ShellIcons.tsx").program;
  const sideMenuAst = loadPhase4Ast("apps/elves-workspace/src/workspace/reader/SideSessionMenu.tsx").program;
  const sideMenuHooksAst = loadPhase4Ast("apps/elves-workspace/src/workspace/reader/sideSessionMenuHooks.ts").program;
  const appAst = loadPhase4Ast("apps/elves-workspace/src/workspace/WorkspaceApp.tsx").program;
  const rootAppAst = loadPhase4Ast("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx").program;

  let hasWslMenuDescription = false;
  walkAst(sidebarAst, node => {
    if (node.type === "Property" && node.key?.name === "description" && collectStringLiterals(node.value).some(s => s.includes("WSL ·"))) {
      hasWslMenuDescription = true;
    }
  });
  assert.equal(hasWslMenuDescription, false, "侧栏会话实例筛选菜单不得附加冗余第二行 WSL 副标题，避免同组拉高成双行空白");
  assert.ok(findJsxOpenings(appAst, el => getJsxTagName(el) === "SideSessionMenu").length > 0, "WorkspaceApp 顶栏必须接入基线级 SideSessionMenu");
  assert.ok(
    findJsxOpenings(rootAppAst, el => Boolean(getJsxAttr(el, "sideSessionMenu"))).length > 0,
    "WorkspaceRootApp 必须向顶栏传入完整 sideSessionMenu 快照与操作回调",
  );
  assert.ok(
    findJsxOpenings(sideMenuAst, el => getJsxAttrString(el, "id") === "open-session-tools").length > 0,
    "SideSessionMenu 触发器必须保留 #open-session-tools",
  );
  assert.ok(
    findJsxOpenings(sideMenuAst, el => getJsxTagName(el) === "Icon" && getJsxAttrString(el, "name") === "tools").length > 0,
    "SideSessionMenu 触发器必须使用旧基线四宫格 tools 图标",
  );
  assert.equal(hasAstIdentifier(sideMenuAst, "showMobileTaskRecordsItem"), true, "窄屏保留后台任务入口，桌面端顶部仅展示变更与文件");

  const sheet = loadHarnessCss();
  const hasRule = (selMatcher, prop, value) =>
    sheet.allRules.some(rule => selMatcher(rule.selectorText) && rule.declarations.some(d => d.prop === prop && d.value === value));
  assert.equal(
    hasRule(sel => sel.includes(".session-tools-unread-dot") && !sel.includes("has-unread-side-thread"), "display", "none"),
    true,
    "四宫格左下未读蓝点必须默认隐藏，防止无未读时露出多余圆圈",
  );
  assert.equal(
    hasRule(sel => sel.includes("has-unread-side-thread") && sel.includes(".session-tools-unread-dot"), "display", "block"),
    true,
    "存在未读侧边会话时四宫格左下蓝点必须显示",
  );
  // 按 v0.1.3 基线还原（UIP-0318 / style.css:3738-3739）：会话主菜单复用 --control-bg 与 --control-hover，不再覆写为 var(--bg)。
  const uiWorkspaceSheet = loadUiStylesheet("ui-workspace");
  assert.equal(
    uiWorkspaceSheet.allRules.some(
      rule =>
        rule.selectorText === ".elves-menu-popup" &&
        rule.declarations.some(d => d.prop === "background" && d.value === "var(--control-bg, var(--side))") &&
        rule.declarations.some(d => d.prop === "--hover" && d.value === "var(--control-hover)"),
    ),
    true,
    "全部菜单弹层（含常驻会话主菜单）背景色必须对齐基线 var(--control-bg, var(--side))（UIP-0318）",
  );
  assert.equal(
    hasRule(sel => sel.includes(".elves-menu-popup.session-related-menu"), "background", "var(--bg)"),
    false,
    "常驻会话主菜单不得被单独覆写为 var(--bg)（UIP-0318）",
  );
  assert.equal(hasAstCall(sideMenuAst, "eventDetails.cancel"), true, "SideSessionMenu 必须拦截 Base UI 自动 outside-press 关闭");
  assert.equal(hasAstCall(sideMenuAst, "useMobileSideMenuDismiss"), true, "SideSessionMenu 必须接入抽离后的手机外点关闭 Hook");
  assert.equal(hasAstIdentifier(sideMenuHooksAst, "canDismissOutside"), true, "手机端会话菜单必须通过主会话区外点/滑动判定关闭");

  // 用户要求（2026-12-17 / 2026-12-18 13:04 明确指定按原基线对齐）：桌面与手机统一在主会话顶栏最左显示 #open-sidebar 汉堡开关，侧栏顶栏右侧仅保留三图标组
  const showBtnInit = getVarInit(appAst, "showHeaderSidebarButton");
  assert.equal(
    showBtnInit?.type === "UnaryExpression" && showBtnInit.operator === "!" && getMemberChain(showBtnInit.argument)?.join(".") === "navigation.isSessionWindow",
    true,
    "桌面端与手机/窄窗统一在主会话顶栏最左显示 #open-sidebar",
  );
  assert.equal(
    findJsxOpenings(appAst, el => getJsxAttrString(el, "data-slot") === "sidebar-toggle-floater").length,
    0,
    "桌面端不得再渲染悬浮侧栏开关 sidebar-toggle-floater",
  );
  assert.equal(findJsxOpenings(sidebarAst, el => getJsxAttrString(el, "data-slot") === "sidebar-toggle-slot").length, 0, "侧栏顶栏右侧不得预留悬浮开关槽位");
  const sidebarHeaders = findJsxOpenings(sidebarAst, el => getJsxClassTokens(el).has("sidebar-header"));
  assert.ok(sidebarHeaders.length > 0, "须渲染 .sidebar-header 顶栏容器");
  const headerTokens = getJsxClassTokens(sidebarHeaders[0]);
  for (const tok of ["flex", "items-center", "justify-between", "gap-2", "px-2", "pb-4"]) {
    assert.equal(headerTokens.has(tok), true, `侧栏顶栏须保持原基线类名 ${tok}`);
  }
  const recentStrings = collectStringLiterals(recentAst);
  assert.equal(
    recentStrings.some(s => s.split(/\s+/).includes("min-h-[36px]")),
    true,
    "最近视图分组头须对齐旧基线 36px 高度",
  );
  assert.equal(
    recentStrings.some(s => s.split(/\s+/).includes("min-h-[48px]")),
    true,
    "最近视图会话行须对齐旧基线 48px 高度",
  );
  assert.ok(
    findJsxOpenings(recentAst, el => getJsxTagName(el) === "SidebarThreadActionSlot").length > 0,
    "最近视图会话行须复用 SidebarThreadActionSlot 实现状态图标与「…」同槽位互斥",
  );
  assert.ok(
    findJsxOpenings(sidebarAst, el => getJsxTagName(el) === "SidebarThreadActionSlot").length > 0,
    "项目视图会话行须复用 SidebarThreadActionSlot 实现状态图标与「…」同槽位互斥",
  );
  assert.ok(
    findJsxOpenings(rowBadgesAst, el => getJsxAttrString(el, "data-thread-action-slot") === "true").length > 0,
    "右侧状态与更多按钮必须共用同一 34px/42px 网格槽位",
  );
  assert.equal(
    collectStringLiterals(rowBadgesAst).some(s => s.includes("group-hover/thread:opacity-0")),
    true,
    "PC 悬停会话行时主状态图标必须原地隐藏，避免与「…」并排挤位",
  );
  assert.equal(
    collectStringLiterals(shellIconsAst).some(s => s.split(/\s+/).includes("text-[#3076df]")),
    true,
    "侧栏未读状态点必须固定旧基线蓝点 #3076df",
  );
});

test("UIP-0304 回归：已读/运行中会话不发 markRead，未读会话并发触发合并为单次且不陷入重渲染风暴", async () => {
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");

  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const markReadCalls = [];
  let releasePending;

  const transport = {
    requestJson: async (endpoint, body) => {
      if (endpoint === "/api/action/markRead") {
        markReadCalls.push(body?.threadId);
        await new Promise(resolve => {
          releasePending = resolve;
        });
        return { ok: true };
      }
      return { ok: true };
    },
    isReadOnly: () => false,
  };
  const controller = createConversationController({ transport, threadLiveStore: liveStore, receiptStore });

  // 1) 已读会话多次上报：发送 0 次 /api/action/markRead
  liveStore.getState().ingestThreadMeta("t-read", { id: "t-read", hasUnreadTurn: false, updatedAt: 100 });
  const readRes1 = await controller.reportThreadRead("t-read");
  const readRes2 = await controller.reportThreadRead("t-read");
  assert.equal(readRes1.reported, false);
  assert.equal(readRes2.reported, false);
  assert.equal(markReadCalls.length, 0);

  // 2) 运行中未读会话不提前消蓝点
  liveStore.getState().ingestThreadMeta("t-running", { id: "t-running", hasUnreadTurn: true, status: "active", updatedAt: 100 });
  const runRes = await controller.reportThreadRead("t-running");
  assert.equal(runRes.suppressed, true);
  assert.equal(markReadCalls.length, 0);

  // 3) 空闲未读会话并发触发 5 次：合并为 1 次请求，完成后置 hasUnreadTurn=false，后续触发不再发请求
  liveStore.getState().ingestThreadMeta("t-unread", { id: "t-unread", hasUnreadTurn: true, status: "idle", updatedAt: 100 });
  const pending = Promise.all(Array.from({ length: 5 }, () => controller.reportThreadRead("t-unread")));
  assert.equal(markReadCalls.length, 1, "并发 reportThreadRead 必须按 threadId 去重为 1 次网络请求");
  releasePending();
  const results = await pending;
  assert.equal(
    results.every(r => r.reported === true),
    true,
  );
  assert.equal(liveStore.getState().byThreadId["t-unread"]?.thread?.hasUnreadTurn, false);
  const afterRes = await controller.reportThreadRead("t-unread");
  assert.equal(afterRes.suppressed, true);
  assert.equal(markReadCalls.length, 1, "已标为已读后再次触发不得继续发 /api/action/markRead");

  controller.dispose();

  const rootAppSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  const paneHelpersSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPaneHelpers.tsx"), "utf8");
  assert.match(rootAppSource, /const handleMarkRead = useCallback\(/, "WorkspaceRootApp 必须以稳定引用透传 onMarkRead");
  assert.match(paneHelpersSource, /const onMarkReadRef = useRef\(onMarkRead\);/, "ConversationPaneHelpers 必须通过 ref 持有 onMarkRead 防止重渲染死循环");
});

test("UIP-0038 / UIP-0092 / UIP-0093 / UIP-0105 / UIP-0106 / UIP-0274 / UIP-0321 基线回归契约", () => {
  const store = createSidebarStore();
  store.getState().expandProjectLimit("p-1", 12, 5);
  assert.equal(store.getState().expandedProjectLimits["p-1"], 10);
  store.getState().setProjectThreadLimit(10);
  assert.equal(store.getState().projectThreadLimit, 10);
  assert.deepEqual(store.getState().expandedProjectLimits, {}, "修改 projectThreadLimit 时须重置单组展开计数");
  store.getState().dispose();

  const sidebarAst = loadPhase4Ast("apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx").program;
  const appAst = loadPhase4Ast("apps/elves-workspace/src/workspace/WorkspaceApp.tsx").program;
  const rootAppAst = loadPhase4Ast("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx").program;
  const sideMenuAst = loadPhase4Ast("apps/elves-workspace/src/workspace/reader/SideSessionMenu.tsx").program;

  let subscribesProjectLimit = false;
  walkAst(sidebarAst, node => {
    if (node.type === "CallExpression" && getMemberChain(node.callee)?.join(".") === "sidebarStore") {
      if (getMemberChain(node.arguments?.[0]?.body)?.join(".") === "state.projectThreadLimit") subscribesProjectLimit = true;
    }
  });
  assert.equal(subscribesProjectLimit, true, "WorkspaceSidebar 必须订阅 sidebarStore.projectThreadLimit");
  const sidebarStrings = collectStringLiterals(sidebarAst);
  assert.equal(sidebarStrings.includes("会话已移至置顶区"), true, "WorkspaceSidebar 须保留「会话已移至置顶区」空态文案");
  assert.equal(sidebarStrings.includes("没有符合实例筛选的会话"), true, "WorkspaceSidebar 须保留「没有符合实例筛选的会话」空态文案");

  const activeScopeInit = getVarInit(rootAppAst, "activeScopeKey");
  assert.equal(
    activeScopeInit?.type === "ConditionalExpression" && getMemberChain(activeScopeInit.test)?.join(".") === "creating",
    true,
    "activeScopeKey 须基于 creating 分支",
  );
  assert.equal(
    collectStringLiterals(activeScopeInit?.consequent).some(s => s.startsWith("new:")),
    true,
    "无项目新建会话须保留 new: 作用域使顶栏阅读器开关可见（UIP-0038/0105）",
  );
  let hasTargetWired = false;
  let hasNewSessionInherit = false;
  walkAst(rootAppAst, node => {
    if (node.type === "Property" && node.key?.name === "hasTarget" && getMemberChain(node.value)?.join(".") === "hasReaderTarget") hasTargetWired = true;
    if (node.type === "Property" && node.key?.name === "onNewSession") {
      walkAst(node.value, inner => {
        if (inner.type === "CallExpression" && getMemberChain(inner.callee)?.join(".") === "switchSessionView") {
          const pidProp = getObjectProp(inner.arguments?.[0], "projectId");
          if (pidProp && hasAstCall(pidProp.value, "resolveSelectedThreadProjectId")) hasNewSessionInherit = true;
        }
      });
    }
  });
  assert.equal(hasTargetWired, true, "无项目新建会话新标签页 hasTarget 须保持 false");
  assert.equal(hasNewSessionInherit, true, "点击新建会话须继承当前会话项目（UIP-0106）");

  const titleMemo = getVarInit(rootAppAst, "activeConversationTitle");
  let creatingReturnsNewTitle = false;
  walkAst(titleMemo?.arguments?.[0], node => {
    if (
      node.type === "IfStatement" &&
      getMemberChain(node.test)?.join(".") === "creating" &&
      node.consequent?.type === "ReturnStatement" &&
      node.consequent.argument?.value === "新建会话"
    ) {
      creatingReturnsNewTitle = true;
    }
  });
  assert.equal(creatingReturnsNewTitle, true, "新建会话态即便继承项目，顶栏主标题也须对齐基线固定返回「新建会话」（UIP-0039）");

  assert.ok(
    findJsxOpenings(appAst, el => getJsxAttrChain(el, "workspaceVisible") === "isSessionsActive").length > 0,
    "WorkspaceApp 必须向 SideSessionMenu 透传 workspaceVisible（UIP-0274）",
  );
  const effOpenInit = getVarInit(sideMenuAst, "effectiveOpen");
  assert.equal(
    effOpenInit?.type === "LogicalExpression" &&
      effOpenInit.operator === "&&" &&
      getMemberChain(effOpenInit.left)?.join(".") === "isOpen" &&
      getMemberChain(effOpenInit.right)?.join(".") === "workspaceVisible",
    true,
    "SideSessionMenu 切离会话视图首帧即须阻断 Portal 渲染（UIP-0274）",
  );
  assert.ok(
    findJsxOpenings(
      sideMenuAst,
      el =>
        getJsxTagName(el) === "button" &&
        getJsxAttrString(el, "role") === "menuitem" &&
        getJsxAttrString(el, "data-menu-key") === "create" &&
        getJsxAttrChain(el, "aria-keyshortcuts") === "createSideKeyShortcuts",
    ).length > 0,
    "新建侧边会话按钮须还原 role=menuitem、data-menu-key=create 与桌面 aria-keyshortcuts（UIP-0321）",
  );
});

test("UIP-0282~0289 / UIP-0318~0320 / UIP-0323 富文本 Tooltip 与会话菜单基线回归契约", () => {
  const sheet = loadUiStylesheet("ui-workspace");
  const tooltipRule = sheet.allRules.find(rule => rule.selectorText === ".elves-tooltip-popup");
  assert.ok(tooltipRule, "workspace.css 必须声明 .elves-tooltip-popup 规则");
  const tipDecl = prop => tooltipRule.declarations.find(d => d.prop === prop)?.value;
  assert.equal(tipDecl("padding"), "8px 10px", "Tooltip 内边距须对齐基线 8px 10px（UIP-0283）");
  assert.equal(tipDecl("border-radius"), "12px", "Tooltip 圆角须对齐基线 12px（UIP-0284）");
  assert.equal(
    tipDecl("border"),
    "1px solid color-mix(in srgb, var(--tooltip-text) 18%, var(--tooltip-bg))",
    "Tooltip 描边须对齐基线 1px solid 混色边框（UIP-0285）",
  );
  assert.equal(tipDecl("font-size"), "var(--control-font-size-sm, 12px)", "Tooltip 字号须对齐基线 12px（UIP-0286）");
  assert.equal(tipDecl("line-height"), "1.45", "Tooltip 行高须对齐基线 1.45（17.4px，UIP-0286）");
  assert.equal(tipDecl("box-shadow"), "0 4px 16px #0002", "Tooltip 阴影须对齐基线单层 0 4px 16px #0002（UIP-0287）");
  assert.equal(tipDecl("pointer-events"), "none", "普通 Tooltip 默认须保持 pointer-events: none（UIP-0288）");
  assert.equal(tipDecl("transition"), undefined, "Tooltip 不得声明 CSS 过渡以保持 0ms 直显直隐（UIP-0289）");
  assert.equal(
    sheet.allRules.some(rule => rule.selectorText.includes(".elves-tooltip-popup[data-ending-style]")),
    false,
    "Tooltip 不得保留退场过渡规则（UIP-0289）",
  );

  const tooltipAst = loadPhase4Ast("packages/elves-ui/src/primitives/Tooltip.tsx").program;
  const matrixAst = loadPhase4Ast("apps/elves-workspace/src/pages/settings/extensions/ExtensionMatrixShell.tsx").program;
  const sideMenuAst = loadPhase4Ast("apps/elves-workspace/src/workspace/reader/SideSessionMenu.tsx").program;

  assert.equal(
    collectStringLiterals(tooltipAst).some(s => s.split(/\s+/).includes("max-w-[min(310px,calc(100vw-16px))]")),
    true,
    "Tooltip 最大宽度须对齐基线 min(310px, calc(100vw - 16px))（UIP-0282）",
  );
  assert.equal(
    findJsxOpenings(tooltipAst, el => Boolean(getJsxAttr(el, "data-tooltip-pin-trigger"))).length > 0,
    true,
    "Tooltip pinOnClick 须区分触发器防二次点击翻转（UIP-0282 手机连带）",
  );

  let richFn = null;
  walkAst(matrixAst, node => {
    if (!richFn && node.type === "FunctionDeclaration" && node.id?.name === "RichTooltipContent") richFn = node;
  });
  assert.ok(richFn, "ExtensionMatrixShell 须导出 RichTooltipContent");
  assert.equal(
    collectStringLiterals(richFn.body).some(s => s.split(/\s+/).includes("leading-[1.35]")),
    false,
    "RichTooltipContent 标题须继承外层 1.45 行高以确保 85.2px 总高（UIP-0282）",
  );
  assert.ok(
    findJsxOpenings(matrixAst, el => {
      if (getJsxTagName(el) !== "Tooltip" || !getJsxAttr(el, "pinOnClick")) return false;
      const delayAttr = getJsxAttr(el, "delay");
      const contentAttr = getJsxAttr(el, "content");
      return (
        delayAttr?.value?.expression?.value === 350 &&
        contentAttr &&
        findJsxOpenings(contentAttr, inner => getJsxTagName(inner) === "RichTooltipContent" && getJsxAttrChain(inner, "title") === "config.infoTipTitle")
          .length > 0
      );
    }).length > 0,
    "MCP/Skills 页头同步规则说明须开启 pinOnClick 以支持手机点按打开（UIP-0282 手机连带）",
  );

  const popoverEls = findJsxOpenings(sideMenuAst, el => getJsxTagName(el) === "PopoverContent");
  assert.ok(popoverEls.length > 0, "SideSessionMenu 须渲染 PopoverContent");
  const popoverTokens = getJsxClassTokens(popoverEls[0]);
  assert.equal(popoverTokens.has("bg-bg"), false, "SideSessionMenu 外层弹层不得写死 bg-bg（UIP-0318）");
  assert.equal(popoverTokens.has("max-h-[var(--side-menu-max-height,min(480px,80dvh))]"), true, "SideSessionMenu 外层弹层须约束 max-height 480px（UIP-0319）");
  assert.equal(popoverTokens.has("overflow-y-auto"), true, "SideSessionMenu 外层弹层须声明 overflow-y-auto（UIP-0319）");

  const completedBtns = findJsxOpenings(sideMenuAst, el => getJsxAttrString(el, "data-menu-key") === "open-subagents-list");
  assert.ok(completedBtns.length > 0, "SideSessionMenu 须渲染已完成子智能体汇总行");
  let completedRowJsx = null;
  walkAst(sideMenuAst, node => {
    if (node.type === "JSXElement" && getJsxAttrString(node.openingElement, "data-menu-key") === "open-subagents-list") completedRowJsx = node;
  });
  const completedStrings = collectStringLiterals(completedRowJsx);
  assert.equal(
    completedStrings.some(s => s.split(/\s+/).includes("justify-start")),
    false,
    "已完成子智能体汇总行不得使用 justify-start 覆盖 space-between（UIP-0320）",
  );
  assert.equal(
    completedStrings.some(s => s.split(/\s+/).includes("flex-1")),
    false,
    "已完成子智能体汇总行计数不得加 flex-1 挤向左侧（UIP-0320）",
  );
  let comparesEscapeReason = false;
  walkAst(sideMenuAst, node => {
    if (
      node.type === "BinaryExpression" &&
      (node.operator === "===" || node.operator === "==") &&
      (node.right?.value === "escape-key" || node.left?.value === "escape-key")
    ) {
      comparesEscapeReason = true;
    }
  });
  assert.equal(comparesEscapeReason, false, "常驻会话主菜单按 Escape 不得自动关闭（UIP-0323 / UIP-0025）");
});

test("UIP-0130 / UIP-0512 回归：fileChange.changes[*].diff 延迟存根自动批量水合、复用缓存并完整统计增删行", async () => {
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { projectTurnsToTranscript } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");

  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const hydratedDiff = [
    "@@ -1,3 +1,4 @@",
    " const keep = 1;",
    "-const oldA = 2;",
    "-const oldB = 3;",
    "+const nextA = 20;",
    "+const nextB = 30;",
    "+const nextC = 40;",
  ].join("\n");
  const inlineDiff = "@@ -1,1 +1,2 @@\n keep\n+addedLine";
  const hydrateCalls = [];

  const historyTurn = () => ({
    id: "turn-defer-1",
    status: "completed",
    items: [
      { id: "msg-u1", type: "userMessage", content: [{ type: "text", text: "统计补丁" }] },
      {
        id: "fc-1",
        type: "fileChange",
        status: "completed",
        changes: [
          { path: "src/BigFile.tsx", kind: "update", status: "completed", diff: { deferred: true, blobId: "blob-big-1", byteLen: 5200, preview: "@@ -1,3" } },
          { path: "src/SmallFile.tsx", kind: "update", status: "completed", diff: inlineDiff },
        ],
      },
      { id: "msg-a1", type: "agentMessage", text: "完成", status: "completed" },
    ],
  });

  const transport = {
    requestJson: async (endpoint, body) => {
      if (endpoint === "/api/read/thread") return { thread: { id: "t-defer", status: "idle", hasUnreadTurn: false } };
      if (endpoint === "/api/read/history") return { threadId: "t-defer", data: [historyTurn()], nextCursor: null, totalTurns: 1 };
      if (endpoint === "/api/read/hydrateOutput") {
        hydrateCalls.push(body?.blobId);
        return { ok: true, threadId: body?.threadId, blobId: body?.blobId, content: hydratedDiff };
      }
      return { ok: true };
    },
    isReadOnly: () => false,
  };

  const controller = createConversationController({ transport, threadLiveStore: liveStore, receiptStore });
  await controller.selectAndLoadThread("t-defer");
  for (let i = 0; i < 10; i += 1) {
    const firstChange = liveStore.getState().byThreadId["t-defer"]?.turns[0]?.items?.[1]?.changes?.[0];
    if (typeof firstChange?.diff === "string") break;
    await new Promise(resolve => setImmediate(resolve));
  }

  assert.deepEqual(hydrateCalls, ["blob-big-1"], "必须自动对 fileChange.changes[*].diff 延迟存根调用 1 次 /api/read/hydrateOutput");
  const turnsAfterHydrate = liveStore.getState().byThreadId["t-defer"]?.turns ?? [];
  const projected = projectTurnsToTranscript(turnsAfterHydrate, { threadId: "t-defer" });
  const summaryItem = projected.find(item => item.kind === "editedFilesSummary");
  assert.ok(summaryItem, "投影必须产出已编辑文件汇总卡");
  const bigEntry = summaryItem.editedFiles?.find(f => f.path === "src/BigFile.tsx");
  const smallEntry = summaryItem.editedFiles?.find(f => f.path === "src/SmallFile.tsx");
  assert.deepEqual({ add: bigEntry?.additions, del: bigEntry?.deletions }, { add: 3, del: 2 }, "水合后大补丁文件增删行必须完整统计（+3 -2）");
  assert.deepEqual({ add: smallEntry?.additions, del: smallEntry?.deletions }, { add: 1, del: 0 }, "内联小补丁文件增删行必须正常统计（+1 -0）");

  // 二次重载相同历史：应复用内存已水合缓存，不重复请求 /api/read/hydrateOutput
  await controller.reloadThread("t-defer");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(hydrateCalls, ["blob-big-1"], "二次重载同会话须直接复用内存已水合 diff，不得重复发请求");
  const afterReloadDiff = liveStore.getState().byThreadId["t-defer"]?.turns[0]?.items?.[1]?.changes?.[0]?.diff;
  assert.equal(afterReloadDiff, hydratedDiff, "二次重载后延迟存根须立即以缓存原文回填，避免统计闪回");
  controller.dispose();
});

test("打开并关闭设置或切往远程会话时，左侧会话列表保持展开态不触发推栏收起再弹出动画", async () => {
  const { createPanelPushController } = await importWorkspaceModule("apps/elves-workspace/src/engines/panel/panelPushController.ts");
  const appAst = loadPhase4Ast("apps/elves-workspace/src/workspace/WorkspaceApp.tsx").program;
  const sidebarAst = loadPhase4Ast("apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx").program;

  // 1. AST 契约：WorkspaceApp 必须拆分侧栏自身展开态（不含 isSessionsActive）与页面可见态，分别透传 sidebarOpen 与 sidebarVisible
  const appOpenInit = getVarInit(appAst, "effectiveSidebarOpen");
  assert.ok(appOpenInit, "WorkspaceApp 须声明 effectiveSidebarOpen");
  assert.equal(
    hasAstIdentifier(appOpenInit, "isSessionsActive"),
    false,
    "WorkspaceApp 的 effectiveSidebarOpen 不得混入 isSessionsActive，切往设置/远程会话页不得改动侧栏展开态",
  );
  const appVisibleInit = getVarInit(appAst, "effectiveSidebarVisible");
  assert.equal(
    appVisibleInit?.type === "LogicalExpression" &&
      appVisibleInit.operator === "&&" &&
      getMemberChain(appVisibleInit.left)?.join(".") === "isSessionsActive" &&
      getMemberChain(appVisibleInit.right)?.join(".") === "effectiveSidebarOpen",
    true,
    "WorkspaceApp 须保留 effectiveSidebarVisible 表达路由可见性，用于切离会话页时静默关闭空搜索框",
  );
  assert.ok(
    findJsxOpenings(
      appAst,
      el =>
        (getJsxTagName(el) === "WorkspaceSidebar" || getJsxTagName(el) === "SidebarComponent") &&
        getJsxAttrChain(el, "sidebarOpen") === "effectiveSidebarOpen" &&
        getJsxAttrChain(el, "sidebarVisible") === "effectiveSidebarVisible",
    ).length > 0,
    "WorkspaceApp 必须向 WorkspaceSidebar 同时透传 sidebarOpen 与 sidebarVisible",
  );

  // 2. WorkspaceSidebar 桌面左推栏控制器必须仅由 effectiveSidebarOpen 驱动，不得依赖 sidebarVisible
  const sidebarOpenInit = getVarInit(sidebarAst, "effectiveSidebarOpen");
  assert.equal(
    sidebarOpenInit?.type === "LogicalExpression" &&
      sidebarOpenInit.operator === "??" &&
      getMemberChain(sidebarOpenInit.left)?.join(".") === "sidebarOpen" &&
      getMemberChain(sidebarOpenInit.right)?.join(".") === "sidebarVisible",
    true,
    "WorkspaceSidebar 须优先使用 sidebarOpen（缺省回退 sidebarVisible）驱动桌面推栏",
  );
  let transitionUsesOpen = false;
  let leftPushDeps = null;
  walkAst(sidebarAst, node => {
    if (node.type === "CallExpression" && getMemberChain(node.callee)?.join(".") === "activeLeftPushController.transition") {
      const arg = node.arguments?.[0];
      if (
        getObjectProp(arg, "side")?.value?.value === "left" &&
        getMemberChain(getObjectProp(arg, "open")?.value)?.join(".") === "effectiveSidebarOpen" &&
        getMemberChain(getObjectProp(arg, "twoPhase")?.value)?.join(".") === "effectiveSidebarOpen"
      ) {
        transitionUsesOpen = true;
      }
    }
    if (
      node.type === "CallExpression" &&
      getMemberChain(node.callee)?.join(".") === "useLayoutEffect" &&
      hasAstCall(node.arguments?.[0], "activeLeftPushController.transition")
    ) {
      const depsArr = unwrapTsExpr(node.arguments?.[1]);
      leftPushDeps =
        depsArr?.type === "ArrayExpression"
          ? depsArr.elements.map(el => (el?.type === "Identifier" ? el.name : el?.type === "Literal" ? String(el.value) : null)).filter(Boolean)
          : null;
    }
  });
  assert.equal(transitionUsesOpen, true, "桌面左推栏 transition 必须由 effectiveSidebarOpen 变化触发");
  assert.ok(leftPushDeps, "须定位桌面左推栏 useLayoutEffect 依赖数组");
  assert.equal(leftPushDeps.includes("effectiveSidebarOpen"), true, "桌面左推栏 useLayoutEffect 须依赖 effectiveSidebarOpen");
  assert.equal(leftPushDeps.includes("sidebarVisible"), false, "桌面左推栏 useLayoutEffect 依赖数组不得包含 sidebarVisible，避免打开/关闭设置触发误过渡");

  // 3. 状态机联调验证：打开设置（sidebarVisible=false, sidebarOpen=true）再关闭设置，空搜索框收起而推栏保持稳态不触发 transition
  let searchClosedCount = 0;
  const searchMachine = createSidebarSearchAutoCloseMachine({
    initialOpen: true,
    onAutoClose: () => {
      searchClosedCount += 1;
    },
  });

  const pushController = createPanelPushController({ initialLeftOpen: true });
  let transitionEvents = 0;
  pushController.subscribe(state => {
    if (state.left.isTransitioning) transitionEvents += 1;
  });

  // 模拟点「设置」再关「设置」：路由可见性变化仅通知搜索栏状态机，不改变桌面左推栏 open
  searchMachine.onSidebarVisibilityChange(false);
  assert.equal(searchClosedCount, 1, "切入设置页时应静默关闭空搜索框");
  assert.equal(pushController.getSideState("left").open, true, "切入设置页时桌面左推栏须保持展开态");
  assert.equal(pushController.getSideState("left").phase, "idle-open", "切入设置页时不得进入 closing 动画态");

  searchMachine.onSidebarVisibilityChange(true);
  assert.equal(pushController.getSideState("left").open, true, "关闭设置回到会话页时左推栏须稳态展开");
  assert.equal(pushController.getSideState("left").phase, "idle-open", "关闭设置回到会话页时不得触发 entering 弹出动画");
  assert.equal(transitionEvents, 0, "打开并关闭设置全程不得触发任何左推栏过渡事件");

  // 4. 用户主动点击 #open-sidebar 切换侧栏时，仍正常触发收起与展开推栏动画
  const closingSnap = pushController.transition({ side: "left", open: false, widthPx: 280, reason: "toggle", twoPhase: false });
  assert.equal(closingSnap.phase, "closing");
  assert.equal(closingSnap.isTransitioning, true);
  pushController.completeTransition("left", closingSnap.anchorToken);

  const enteringPrep = pushController.transition({ side: "left", open: true, widthPx: 280, reason: "toggle", twoPhase: true });
  assert.equal(enteringPrep.phase, "entering");
  assert.equal(enteringPrep.isPreparing, true);
  pushController.dispose();
  searchMachine.dispose();
});

test("2026-12-18 回归：左侧会话列表无会话与搜索/筛选无匹配按旧基线渲染极简纯文字（无 StateBlock 卡片与重复新建按钮）", () => {
  const sidebarSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  assert.match(
    sidebarSource,
    /<p[\s\S]*?data-role="sidebar-empty-hint"[\s\S]*?empty-project[\s\S]*?hasActiveFilter \? "没有匹配的会话或项目" : "暂无最近会话"/,
    "左侧栏空态必须使用基线 <p class='empty-project'> 并在无匹配/无会话间切换准确文案",
  );
  assert.doesNotMatch(sidebarSource, /title="未找到匹配的会话"/, "左侧栏筛选无匹配不得再渲染厚重 StateBlock 卡片");
  assert.doesNotMatch(sidebarSource, /title="暂无会话"/, "左侧栏全部无会话不得再渲染带重复新建按钮的 StateBlock 卡片");
});

test("2026-12-18 回归：Button plain 变体与壳层/侧栏纯图标按钮悬停统一保持透明无灰底", async () => {
  // 1) 运行时校验 Button plain 变体实际产出的类名
  await withShellBodySsrServer(async server => {
    const buttonMod = await server.ssrLoadModule("/../../packages/elves-ui/src/primitives/Button.tsx");
    const plainTokens = new Set(String(buttonMod.buttonVariants({ variant: "plain" })).split(/\s+/));
    for (const expected of ["bg-transparent", "text-fg", "border-transparent", "active:enabled:opacity-65"]) {
      assert.equal(plainTokens.has(expected), true, `Button plain 变体须包含 ${expected}`);
    }
    assert.equal(plainTokens.has("hover:bg-hover"), false, "Button plain 变体严禁包含 hover:bg-hover");
  });

  // 2) AST 精准核验各图标按钮变体与类名（无字符窗口偏移耦合）
  const appAst = loadPhase4Ast("apps/elves-workspace/src/workspace/WorkspaceApp.tsx").program;
  const stageBridgeAst = loadPhase4Ast("apps/elves-workspace/src/workspace/WorkspaceReaderStageBridge.tsx").program;
  const sidebarAst = loadPhase4Ast("apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx").program;
  const recentAst = loadPhase4Ast("apps/elves-workspace/src/workspace/shell/SidebarRecentView.tsx").program;
  const badgesAst = loadPhase4Ast("apps/elves-workspace/src/workspace/shell/SidebarRowBadges.tsx").program;
  const headerAst = loadPhase4Ast("apps/elves-workspace/src/workspace/shell/WorkspaceHeaderControls.tsx").program;

  const constMapCache = new WeakMap();
  const getAstConstMap = ast => {
    let map = constMapCache.get(ast);
    if (!map) {
      map = collectTopLevelConstStrings(ast);
      constMapCache.set(ast, map);
    }
    return map;
  };
  const assertPlainNoHover = (ast, label, predicate) => {
    const constMap = getAstConstMap(ast);
    const matches = findJsxOpenings(ast, el => predicate(el, buildScopedConstMap(ast, el, constMap)));
    assert.ok(matches.length >= 1, `未找到目标按钮：${label}`);
    for (const el of matches) {
      assert.equal(getJsxAttrString(el, "variant"), "plain", `${label} 须使用 variant="plain"`);
      assert.equal(getJsxOpeningClassTokens(el, buildScopedConstMap(ast, el, constMap)).has("hover:bg-hover"), false, `${label} 不得叠加 hover:bg-hover`);
    }
  };
  const assertNoHover = (ast, label, predicate) => {
    const constMap = getAstConstMap(ast);
    const matches = findJsxOpenings(ast, el => predicate(el, buildScopedConstMap(ast, el, constMap)));
    assert.ok(matches.length >= 1, `未找到目标按钮：${label}`);
    for (const el of matches) {
      assert.equal(getJsxOpeningClassTokens(el, buildScopedConstMap(ast, el, constMap)).has("hover:bg-hover"), false, `${label} 不得叠加 hover:bg-hover`);
    }
  };

  assertPlainNoHover(appAst, "主顶栏 #open-sidebar", el => getJsxAttrString(el, "id") === "open-sidebar");
  assertPlainNoHover(stageBridgeAst, "推栏钉住态阅读器开关", el => getJsxAttrString(el, "data-slot") === "workspace-reader-toggle-pinned");
  assertPlainNoHover(headerAst, "顶栏阅读器开关", el => getJsxAttrString(el, "data-action") === "toggle-reader");
  assertNoHover(headerAst, "顶栏回退会话菜单按钮", el => getJsxAttrString(el, "data-action") === "open-session-tools");
  assertPlainNoHover(sidebarAst, "侧栏实例筛选", el => getJsxAttrString(el, "data-sidebar-instance-filter") === "true");
  assertPlainNoHover(sidebarAst, "侧栏视图切换", el => getJsxAttrString(el, "data-sidebar-view-toggle") === "true");
  assertPlainNoHover(sidebarAst, "侧栏搜索切换", el => getJsxAttrString(el, "data-sidebar-search-toggle") === "true");
  assertNoHover(sidebarAst, "项目行更多菜单按钮", el => getJsxAttrString(el, "data-row-menu-button") === "true");
  assertNoHover(badgesAst, "会话行更多菜单按钮", el => getJsxTagName(el) === "button" && getJsxAttrString(el, "data-row-menu-button") === "true");
  assertNoHover(recentAst, "优先事项清除按钮", (el, constMap) => getJsxOpeningClassTokens(el, constMap).has("priority-clear-button"));
  assertNoHover(recentAst, "优先事项选项按钮", (el, constMap) => getJsxOpeningClassTokens(el, constMap).has("priority-options-button"));
});

/* ============================================================================
 * LP-0018 / LP-0199 / LP-0489：删除收尾宿主回调接线与会话底栏统计拉取时机恢复
 * ========================================================================== */

const threadDeletionMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/sidebar/thread-deletion.ts");
const coreActionsMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/actions.ts");
const coreStoresMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/stores.ts");
const queueStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/state.ts");
const goalStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/state.ts");
const relatedStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/related-state.ts");
const protocolUiHooksMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/ui/host-hooks.ts");
const deletionStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/sidebar/deletion-state.ts");
const composerControllerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
const threadLiveStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
const eventsBridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
const sessionStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
const receiptStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
const metricsProtocolMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/metrics.ts");
const workspaceRootAuxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");

const createTextDraft = text => ({
  text,
  fileMentions: [],
  skills: [],
  inlineQuotes: [],
  quotes: [],
  attachments: [],
  goalMode: false,
  scheduledAtMs: null,
});

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function createMetricsControllerHarness() {
  assert.equal(
    typeof workspaceRootAuxMod.createSessionMetricsController,
    "function",
    "LP-0199/LP-0489：useWorkspaceRootAux 必须导出 createSessionMetricsController",
  );
  const requests = [];
  const timers = new Map();
  const remembered = [];
  let now = 100_000;
  let timerSeq = 0;
  let currentValue = null;
  const cachedByThread = new Map();

  const ctx = {
    authenticated: true,
    connected: true,
    metricsActive: true,
    documentHidden: false,
    sessionMetricsCap: true,
    creating: false,
    authScope: "device-a",
    backend: "codex",
    instanceId: "codex:local",
    selectedThreadId: "thread-1",
    active: true,
    tokenUsageVersion: 0,
    threadMeta: { id: "thread-1", backend: "codex", instanceId: "codex:local" },
    turns: new Map([["turn-current", { id: "turn-current", status: "inProgress" }]]),
  };

  const makePayloadMetrics = (overrides = {}) => {
    const metrics = {
      source: "codex-rollout",
      turnId: "turn-current",
      inputTokens: 999_952,
      outputTokens: 48,
      cachedInputTokens: 968_000,
      turnTokens: 1_000_000,
      totalTokens: 5_000_000,
      steps: 20,
      durationMs: 18_620,
      tokensPerSecond: 48,
      firstTokenMs: 1_240,
      cacheHitRate: 0.968,
      ...overrides,
    };
    if (metrics.tokensPerSecond != null && metrics.steps > 0 && metrics.outputTokens > 0) {
      metrics.timedRequests ??= metrics.steps;
      metrics.timedOutputTokens ??= metrics.outputTokens;
      metrics.requestDurationMs ??= 1000;
      if (!Object.hasOwn(metrics, "requestTimingSource")) metrics.requestTimingSource = "client";
      if (!Object.hasOwn(metrics, "requestTimingVersion")) metrics.requestTimingVersion = 3;
    }
    return metrics;
  };

  const controller = workspaceRootAuxMod.createSessionMetricsController({
    now: () => now,
    setTimer: (callback, delay) => {
      const id = ++timerSeq;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimer: id => {
      timers.delete(id);
    },
    isDocumentHidden: () => ctx.documentHidden,
    requestMetrics: (payload, { signal, resourcePriority }) => {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      requests.push({ payload, signal, resourcePriority, resolve, reject });
      return promise;
    },
    getCachedMetrics: threadId => cachedByThread.get(threadId) ?? ctx.threadMeta?.sessionMetrics ?? null,
    onSnapshot: (value, meta) => {
      currentValue = value;
      if (value && meta?.threadId) {
        remembered.push({ threadId: meta.threadId, value, persist: meta.persist });
        cachedByThread.set(meta.threadId, value);
      }
    },
  });

  const sync = () =>
    controller.sync({
      authenticated: ctx.authenticated,
      connected: ctx.connected,
      metricsActive: ctx.metricsActive,
      capabilities: { sessionMetrics: ctx.sessionMetricsCap },
      creating: ctx.creating,
      authScope: ctx.authScope,
      activeBackend: ctx.backend,
      activeInstanceId: ctx.instanceId,
      selectedThreadId: ctx.selectedThreadId,
      threadMeta: ctx.threadMeta,
      threadTurns: [...ctx.turns.values()],
      isRunning: ctx.active,
      tokenUsageVersion: ctx.tokenUsageVersion,
    });

  const complete = (index = 0, overrides = {}) => {
    const req = requests[index];
    assert.ok(req, `缺少索引为 ${index} 的 sessionMetrics 请求`);
    req.resolve({
      ok: true,
      threadId: req.payload.threadId,
      backend: req.payload.backend,
      metrics: makePayloadMetrics(overrides),
    });
  };

  const text = () => {
    const presentation = metricsProtocolMod.buildComposerMetricsPresentation(currentValue);
    return presentation ? presentation.barParts.join("  ") : "";
  };

  const fireTimer = () => {
    const state = controller.getState();
    const id = state?.timer;
    const task = timers.get(id);
    assert.ok(task, "应存在待触发的统计定时器");
    timers.delete(id);
    now += task.delay;
    task.callback();
  };

  const currentTimerDelay = () => {
    const id = controller.getState()?.timer;
    return id ? timers.get(id)?.delay : undefined;
  };

  return {
    ctx,
    controller,
    requests,
    timers,
    remembered,
    cachedByThread,
    sync,
    complete,
    text,
    fireTimer,
    currentTimerDelay,
    get value() {
      return currentValue;
    },
    advance(ms) {
      now += ms;
    },
    flush: flushMicrotasks,
  };
}

test("LP-0018：确认删除清理取回及冲突草稿的持久记录，只作用于准确会话（搬迁自 07-ownership-deletion-send-recovery.case.mjs:2456）", async () => {
  // 旧用例：scripts/harness-ui-state/07-ownership-deletion-send-recovery.case.mjs:2456
  // 「确认删除清理取回及冲突草稿的持久记录，只作用于准确会话」
  const prevSession = coreState.session;
  const prevRemove = coreStoresMod.recoveryStore.remove;
  const restoreDelGlobals = saveGlobalProps("sessionStorage", "location", "history");
  const storage = createMemoryStorage();
  globalThis.sessionStorage = storage;
  globalThis.location = { pathname: "/", search: "", hash: "" };
  globalThis.history = { replaceState: () => {} };

  const targetId = "thread-del-target";
  const controlId = "thread-del-control";
  const removed = [];
  const failedInputRecoveries = new Map();
  const readMarkRequests = new Set([targetId, controlId]);
  const deletedDraftIds = [];

  try {
    coreState.setSession({ device: { id: "device-a", createdAtMs: 1 }, capabilities: {} });
    coreStoresMod.recoveryStore.remove = async (...args) => {
      removed.push(args);
    };
    coreActionsMod.registerActions({
      showWelcome: () => {},
      renderSidebar: () => {},
      updateComposer: () => {},
      renderApprovals: () => {},
    });
    protocolUiHooksMod.registerProtocolUiHooks({ notice: () => {} });

    threadDeletionMod.registerThreadDeletionHostHooks({
      failedInputRecoveries,
      readMarkRequests,
      getRecoveryScope: () => "scope",
      deleteDraft: id => deletedDraftIds.push(id),
      persistSmallInputRecoveries: () => {
        const serialized = JSON.stringify([...failedInputRecoveries.values()].filter(record => record.sessionRecovery));
        storage.setItem("elves-failed-inputs", serialized);
      },
      persistQueuedEditDraft: async (edit, remove = false) => {
        if (remove) await coreStoresMod.recoveryStore.remove("scope", "queue-edit", edit.editId);
      },
      persistQueuedEdits: () => {
        if (queueStateMod.queuedEdits.size) storage.setItem("elves-queue-edits", JSON.stringify([...queueStateMod.queuedEdits.values()]));
        else storage.removeItem("elves-queue-edits");
      },
      persistGoalComposerRecoveries: () => true,
      cancelPromptOptimizationsForThread: () => 0,
    });

    queueStateMod.queuedEdits.set(targetId, {
      editId: "target-edit",
      state: "editing",
      threadId: targetId,
      deviceId: "device-a",
      previousEdit: {
        editId: "target-edit-parent",
        state: "editing",
        threadId: targetId,
        deviceId: "device-a",
      },
    });
    queueStateMod.queuedEdits.set(controlId, {
      editId: "control-edit",
      state: "editing",
      threadId: controlId,
      deviceId: "device-a",
    });
    queueStateMod.queuedEditChecks.set("target-edit", true);
    queueStateMod.queuedEditChecks.set("target-edit-parent", true);
    queueStateMod.queuedEditChecks.set("control-edit", true);

    failedInputRecoveries.set("target", { deviceId: "device-a", payload: { threadId: targetId } });
    failedInputRecoveries.set("control", { deviceId: "device-a", payload: { threadId: controlId } });

    threadDeletionMod.applyThreadDeletion(targetId, "device-a");
    await flushMicrotasks();

    assert.equal(failedInputRecoveries.has("target"), false, "目标会话失败输入恢复记录必须被清除");
    assert.equal(failedInputRecoveries.has("control"), true, "控制组会话失败输入恢复记录必须保留");
    assert.equal(
      removed.some(entry => entry[0] === "scope" && entry[1] === "failed" && entry[2] === "target"),
      true,
      "recoveryStore.remove 必须移除目标会话的 failed 记录",
    );
    assert.equal(
      removed.some(entry => entry[0] === "scope" && entry[1] === "queue-edit" && entry[2] === "target-edit"),
      true,
      "recoveryStore.remove 必须移除目标会话顶层 queue-edit 记录",
    );
    assert.equal(
      removed.some(entry => entry[0] === "scope" && entry[1] === "queue-edit" && entry[2] === "target-edit-parent"),
      true,
      "连续排队编辑栈必须逐层移除深层 queue-edit 记录",
    );
    assert.equal(queueStateMod.queuedEdits.has(targetId), false);
    assert.equal(queueStateMod.queuedEdits.has(controlId), true);
    assert.equal(queueStateMod.queuedEditChecks.has("target-edit"), false);
    assert.equal(queueStateMod.queuedEditChecks.has("target-edit-parent"), false);
    assert.equal(queueStateMod.queuedEditChecks.has("control-edit"), true);
    assert.deepEqual(deletedDraftIds, [targetId]);
    assert.equal(readMarkRequests.has(targetId), false);
    assert.equal(readMarkRequests.has(controlId), true);
  } finally {
    queueStateMod.queuedEdits.clear();
    queueStateMod.queuedEditChecks.clear();
    deletionStateMod.threadDeletions.clear();
    coreStoresMod.recoveryStore.remove = prevRemove;
    coreState.setSession(prevSession);
    restoreDelGlobals();
  }
});

test("LP-0018：生产组装路径 useWorkspaceRuntime 登记全部 registerThreadDeletionHostHooks 真实回调并完整收尾（含侧边退回父会话与 hash 清理）", async () => {
  // 1) 长期契约检查：生产唯一组装位置 useWorkspaceRuntime.ts 必须调用 registerThreadDeletionHostHooks 并以真实 threadDeletionHooks 绑定全部必需回调
  const runtimeSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  const regMatch = runtimeSrc.match(/registerThreadDeletionHostHooks\s*\(\s*\{([\s\S]*?)\}\s*\)/);
  assert.ok(regMatch, "useWorkspaceRuntime.ts 必须在生产启动路径调用 registerThreadDeletionHostHooks({...})");
  const regBody = regMatch[1];
  for (const hookName of [
    "deleteDraft",
    "getRecoveryScope",
    "persistSmallInputRecoveries",
    "persistQueuedEditDraft",
    "persistQueuedEdits",
    "persistGoalComposerRecoveries",
    "cancelPromptOptimizationsForThread",
    ...threadDeletionMod.THREAD_DELETION_REQUIRED_HOST_HOOKS,
  ]) {
    assert.match(
      regBody,
      new RegExp(`\\b${hookName}\\s*:\\s*threadDeletionHooks\\.${hookName}\\b`),
      `useWorkspaceRuntime.ts 的 registerThreadDeletionHostHooks 必须真实接线 ${hookName}: threadDeletionHooks.${hookName}`,
    );
  }
  assert.doesNotMatch(regBody, /=>\s*\{\s*\}/, "registerThreadDeletionHostHooks 登记体不得包含空函数");
  assert.equal(
    typeof threadDeletionMod.createWorkspaceThreadDeletionHostHooks,
    "function",
    "thread-deletion.ts 必须导出 createWorkspaceThreadDeletionHostHooks",
  );
  assert.equal(typeof threadDeletionMod.getThreadDeletionHostHooks, "function", "thread-deletion.ts 必须导出 getThreadDeletionHostHooks");

  // 2) 运行时端到端行为验证：草稿顺序（先退出再删草稿）、失败输入恢复、目标恢复、提示词优化取消、排队编辑栈、location.hash、手机/Android 侧边退回父会话
  const prevSession = coreState.session;
  const prevRemove = coreStoresMod.recoveryStore.remove;
  const prevPut = coreStoresMod.recoveryStore.put;
  const restoreDelRuntimeGlobals = saveGlobalProps("sessionStorage", "location", "history");
  const storage = createMemoryStorage();
  globalThis.sessionStorage = storage;

  const draftMem = new Map();
  const draftBacking = {
    get: k => draftMem.get(k) ?? null,
    set: (k, v) => void draftMem.set(k, v),
    remove: k => void draftMem.delete(k),
  };

  const sessionStore = sessionStoreMod.useSessionStore;
  const threadLiveStore = threadLiveStoreMod.createThreadLiveStore();
  const receiptStore = receiptStoreMod.createReceiptStore();
  const sidebarStore = createSidebarStore();

  const cancelledOptRequests = [];
  const optimizeDeferreds = new Map();
  const transport = {
    requestJson: async (apiPath, body) => {
      if (apiPath === "/api/action/cancelPromptOptimize") {
        cancelledOptRequests.push(body?.requestId);
        return { ok: true };
      }
      if (apiPath === "/api/action/optimizePrompt") {
        let resolve;
        const promise = new Promise(res => {
          resolve = res;
        });
        optimizeDeferreds.set(body?.input, { resolve });
        return await promise;
      }
      return { ok: true };
    },
    getAuthScope: () => "scope-rt",
    getDeviceId: () => "device-rt",
    getAuthEpoch: () => 1,
    isReadOnly: () => false,
  };
  const composer = composerControllerMod.createComposerController({
    transport,
    sessionStore,
    liveStore: threadLiveStore,
    receiptStore,
    draftBacking,
  });

  const removedRecords = [];
  const notices = [];
  const callOrder = [];
  const returnedParents = [];
  let selectedId = "thread-main-del";
  const replaceStateCalls = [];
  globalThis.location = { pathname: "/", search: "?tab=1", hash: "#thread=thread-main-del&view=chat" };
  globalThis.history = {
    replaceState: (_s, _t, url) => {
      replaceStateCalls.push(url);
      const hashIdx = String(url).indexOf("#");
      globalThis.location.hash = hashIdx >= 0 ? String(url).slice(hashIdx) : "";
    },
  };

  try {
    coreState.setSession({ device: { id: "device-rt", createdAtMs: 1 }, capabilities: {} });
    coreStoresMod.recoveryStore.remove = async (...args) => {
      removedRecords.push(args);
    };
    coreStoresMod.recoveryStore.put = async () => {};
    protocolUiHooksMod.registerProtocolUiHooks({
      notice: (message, isError = false) => notices.push({ message, isError }),
    });
    coreActionsMod.registerActions({
      showWelcome: () => {
        callOrder.push("showWelcome");
        selectedId = null;
      },
      renderSidebar: () => {},
      updateComposer: () => {},
      renderApprovals: () => {},
    });

    const hostHooks = threadDeletionMod.createWorkspaceThreadDeletionHostHooks({
      composer,
      getCurrentDeviceId: () => "device-rt",
      getRecoveryScope: () => "scope-rt",
      getSelectedThreadId: () => selectedId,
      isParentThreadDeleted: parentId =>
        deletionStateMod.threadDeleted(parentId, "device-rt") || sidebarStore.getState().isThreadDeleted(parentId, "device-rt"),
      returnToParentSession: async parentId => {
        callOrder.push(`returnToParent:${parentId}`);
        returnedParents.push(parentId);
        selectedId = parentId;
      },
      onNotice: (message, isError = false) => notices.push({ message, isError }),
    });
    const origDeleteDraft = hostHooks.deleteDraft;
    threadDeletionMod.registerThreadDeletionHostHooks({
      ...hostHooks,
      deleteDraft: id => {
        callOrder.push(`deleteDraft:${id}`);
        return origDeleteDraft(id);
      },
    });

    const registered = threadDeletionMod.getThreadDeletionHostHooks();
    for (const key of threadDeletionMod.THREAD_DELETION_REQUIRED_HOST_HOOKS) {
      assert.equal(typeof registered[key], "function", `必需宿主回调 ${key} 必须登记为函数`);
    }

    // 准备草稿、失败输入恢复、目标恢复、后台在途提示词优化、排队编辑栈
    await composer.saveDraft("thread-main-del", createTextDraft("待删除草稿"));
    await composer.saveDraft("thread-keep", createTextDraft("保留草稿"));
    registered.failedInputRecoveries.set("rec-del-small", {
      deviceId: "device-rt",
      sessionRecovery: true,
      payload: { threadId: "thread-main-del" },
    });
    registered.failedInputRecoveries.set("rec-del-idb", {
      deviceId: "device-rt",
      sessionRecovery: false,
      payload: { threadId: "thread-main-del" },
    });
    registered.failedInputRecoveries.set("rec-keep", {
      deviceId: "device-rt",
      sessionRecovery: true,
      payload: { threadId: "thread-keep" },
    });
    goalStateMod.goalComposerRecoveries.set("thread-main-del", {
      id: "goal-del",
      deviceId: "device-rt",
      recoveryRef: "goal-ref-del",
      payload: { threadId: "thread-main-del", goalMode: true },
    });
    goalStateMod.goalComposerRecoveries.set("thread-keep", {
      id: "goal-keep",
      deviceId: "device-rt",
      recoveryRef: "goal-ref-keep",
      payload: { threadId: "thread-keep", goalMode: true },
    });
    queueStateMod.queuedEdits.set("thread-main-del", {
      editId: "qe-1",
      threadId: "thread-main-del",
      deviceId: "device-rt",
      state: "editing",
    });

    let optCancelledForTarget = false;
    let optCancelledForKeep = false;
    const optDelPromise = composer.optimizePrompt({
      input: "target-prompt",
      threadId: "thread-main-del",
      onCancel: () => {
        optCancelledForTarget = true;
      },
    });
    const optKeepPromise = composer.optimizePrompt({
      input: "keep-prompt",
      threadId: "thread-keep",
      onCancel: () => {
        optCancelledForKeep = true;
      },
    });

    // 通过 eventsBridge 收到 thread/deleted 广播触发删除收尾
    const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
      sessionStore,
      threadLiveStore,
      receiptStore,
      sidebarStore,
      onThreadDeleted: (tid, ctx) => {
        threadDeletionMod.applyThreadDeletion(tid, ctx?.deviceId || "device-rt");
      },
    });
    bridge.receive({ method: "thread/deleted", params: { threadId: "thread-main-del" } });
    await flushMicrotasks();

    assert.deepEqual(callOrder.slice(0, 2), ["showWelcome", "deleteDraft:thread-main-del"], "必须先 showWelcome 再 deleteDraft");
    assert.equal(await composer.loadDraft("thread-main-del"), null, "目标会话持久化草稿必须被清除");
    assert.equal((await composer.loadDraft("thread-keep"))?.text, "保留草稿", "控制组会话草稿必须保留");
    assert.equal(registered.failedInputRecoveries.has("rec-del-small"), false);
    assert.equal(registered.failedInputRecoveries.has("rec-del-idb"), false);
    assert.equal(registered.failedInputRecoveries.has("rec-keep"), true);
    assert.equal(
      removedRecords.some(r => r[0] === "scope-rt" && r[1] === "failed" && r[2] === "rec-del-idb"),
      true,
    );
    const storedFailed = JSON.parse(storage.getItem("elves-failed-inputs") || "[]");
    assert.equal(storedFailed.length, 1);
    assert.equal(storedFailed[0].payload.threadId, "thread-keep");
    assert.equal(goalStateMod.goalComposerRecoveries.has("thread-main-del"), false);
    assert.equal(goalStateMod.goalComposerRecoveries.has("thread-keep"), true);
    assert.equal(
      removedRecords.some(r => r[0] === "scope-rt" && r[1] === "pending" && r[2] === "goal-ref-del"),
      true,
      "目标草稿恢复记录须同步从 recoveryStore 移除",
    );
    assert.equal(optCancelledForTarget, true, "目标会话在途提示词优化必须被取消");
    assert.equal(optCancelledForKeep, false, "控制组会话在途提示词优化不得被误取消");
    assert.equal(
      removedRecords.some(r => r[0] === "scope-rt" && r[1] === "queue-edit" && r[2] === "qe-1"),
      true,
    );
    assert.equal(storage.getItem("elves-queue-edits"), null);
    assert.equal(globalThis.location.hash, "#view=chat", "URL hash 须移除已删除会话的 thread 参数并保留其余参数");
    assert.equal(replaceStateCalls.length, 1);

    // 清理挂起的优化 promise
    optimizeDeferreds.get("target-prompt")?.resolve({ state: "completed", result: { state: "cancelled" } });
    optimizeDeferreds.get("keep-prompt")?.resolve({ state: "completed", result: { state: "completed", text: "ok" } });
    await Promise.all([optDelPromise, optKeepPromise]);

    // 3) 手机/Android 整页正在查看侧边会话时被删除：普通侧边与 AGY 侧边分别提示并退回父会话，不跳新建页
    notices.length = 0;
    callOrder.length = 0;
    selectedId = "side-codex-1";
    relatedStateMod.setRelatedSessionView({
      kind: "side",
      threadId: "side-codex-1",
      parentThreadId: "parent-1",
      openedFromThreadId: "parent-1",
    });
    threadDeletionMod.applyThreadDeletion("side-codex-1", "device-rt");
    await flushMicrotasks();
    assert.equal(notices.at(-1)?.message, "此侧边会话已删除");
    assert.deepEqual(returnedParents, ["parent-1"], "手机/Android 整页侧边被删除须退回父会话");
    assert.equal(callOrder.includes("showWelcome"), false, "侧边退回父会话时绝不抢占跳进新建会话页");

    // Antigravity 侧边提示「此侧边会话已关闭或删除」
    notices.length = 0;
    callOrder.length = 0;
    selectedId = "antigravity-side-1";
    relatedStateMod.setRelatedSessionView({
      kind: "side",
      threadId: "antigravity-side-1",
      parentThreadId: "antigravity-parent-1",
      openedFromThreadId: "antigravity-parent-1",
    });
    threadDeletionMod.applyThreadDeletion("antigravity-side-1", "device-rt");
    await flushMicrotasks();
    assert.equal(notices.at(-1)?.message, "此侧边会话已关闭或删除");
    assert.equal(returnedParents.at(-1), "antigravity-parent-1");
    assert.equal(callOrder.includes("showWelcome"), false);
  } finally {
    relatedStateMod.setRelatedSessionView(null);
    goalStateMod.goalComposerRecoveries.clear();
    queueStateMod.queuedEdits.clear();
    queueStateMod.queuedEditChecks.clear();
    deletionStateMod.threadDeletions.clear();
    coreStoresMod.recoveryStore.remove = prevRemove;
    coreStoresMod.recoveryStore.put = prevPut;
    coreState.setSession(prevSession);
    restoreDelRuntimeGlobals();
  }
});

test("LP-0199：eventsBridge 收到 thread/tokenUsage/updated 递增 threadLiveStore.tokenUsageVersion 且保持 4 项 revisions 结构", () => {
  const store = threadLiveStoreMod.createThreadLiveStore();
  const sessionStore = sessionStoreMod.useSessionStore;
  const receiptStore = receiptStoreMod.createReceiptStore();
  const sidebarStore = createSidebarStore();
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    sessionStore,
    threadLiveStore: store,
    receiptStore,
    sidebarStore,
  });

  const usagePayload = { last: { totalTokens: 422_933 }, modelContextWindow: 1_048_576 };
  bridge.receive({ method: "thread/tokenUsage/updated", params: { threadId: "th-usage", tokenUsage: usagePayload } });
  const slice1 = store.getState().byThreadId["th-usage"];
  assert.equal(slice1?.tokenUsageVersion, 1, "首次收到 thread/tokenUsage/updated 须将 tokenUsageVersion 递增为 1");
  assert.deepEqual(Object.keys(slice1.revisions), ["turnsRev", "metaRev", "queueRev", "statusRev"]);

  // 即使收到相同对象引用的用量更新事件，单步完成信号也必须继续递增 tokenUsageVersion
  bridge.receive({ method: "thread/tokenUsage/updated", params: { threadId: "th-usage", tokenUsage: usagePayload } });
  const slice2 = store.getState().byThreadId["th-usage"];
  assert.equal(slice2?.tokenUsageVersion, 2, "重复用量事件须继续递增 tokenUsageVersion");
});

test("LP-0199：会话底栏统计收到 tokenUsageVersion 事件后防抖 120ms 提前拉取，不清空旧快照也不混入占用数据（搬迁自 10-workspace-metrics-prosemirror.case.mjs:2587）", async () => {
  // 旧用例：scripts/harness-ui-state/10-workspace-metrics-prosemirror.case.mjs:2587
  const h = createMetricsControllerHarness();
  const c = h.ctx;
  c.backend = "antigravity";
  c.instanceId = "antigravity:local";
  c.threadMeta = { id: "thread-1", backend: "antigravity", instanceId: "antigravity:local" };
  const step1 = {
    source: "antigravity-acp",
    turnId: "turn-current",
    steps: 1,
    turnTokens: 400_000,
    totalTokens: 2_000_000,
    requestDurationMs: 40_000,
    inputTokens: 398_000,
    outputTokens: 2_000,
  };
  const step2 = {
    ...step1,
    steps: 2,
    turnTokens: 820_000,
    totalTokens: 2_420_000,
    outputTokens: 4_060,
    requestDurationMs: 70_000,
  };
  h.sync();
  h.complete(0, step1);
  await h.flush();
  assert.equal(h.text(), "50tk/s  本轮 1步 400k  总 2M");
  assert.equal(h.currentTimerDelay(), 2000);

  h.advance(300);
  c.threadMeta = { ...c.threadMeta, tokenUsage: { last: { totalTokens: 422_933 }, modelContextWindow: 1_048_576 } };
  c.tokenUsageVersion += 1;
  h.sync();
  assert.equal(h.requests.length, 1, "防抖窗口内不立刻发请求，等待转录落盘");
  assert.equal(h.text(), "50tk/s  本轮 1步 400k  总 2M", "事件本身不改写或清空底栏");
  assert.equal(h.currentTimerDelay(), 120);

  h.advance(50);
  c.tokenUsageVersion += 1;
  h.sync();
  assert.equal(h.requests.length, 1);
  assert.equal(h.currentTimerDelay(), 120);

  h.fireTimer();
  assert.equal(h.requests.length, 2, "120ms 到期后提前拉取，不必空等剩余 2 秒轮询");
  c.tokenUsageVersion += 1;
  h.sync();
  h.advance(20);
  h.complete(1, step2);
  await h.flush();
  assert.equal(h.text(), "58tk/s  本轮 2步 820k  总 2.4M");
  assert.equal(h.currentTimerDelay(), 100, "在途期间的新事件按剩余防抖时间补拉");

  h.fireTimer();
  assert.equal(h.requests.length, 3);
  h.complete(2, step2);
  await h.flush();
  assert.equal(h.currentTimerDelay(), 2000, "无新事件后恢复 2 秒正常执行轮询");
});

test("LP-0489：轮次结束首读未落盘或缺少步数时仅短补刷 2 次后回归 15 秒空闲轮询，不清空上一轮快照（搬迁自 10-workspace-metrics-prosemirror.case.mjs:2647）", async () => {
  // 旧用例：scripts/harness-ui-state/10-workspace-metrics-prosemirror.case.mjs:2647
  const h1 = createMetricsControllerHarness();
  const c1 = h1.ctx;
  c1.backend = "antigravity";
  c1.instanceId = "antigravity:local";
  c1.threadMeta = { id: "thread-1", backend: "antigravity", instanceId: "antigravity:local" };
  const prev = {
    source: "antigravity-acp",
    turnId: "turn-current",
    steps: 4,
    turnTokens: 1_600_000,
    totalTokens: 24_000_000,
    requestDurationMs: 800,
  };
  h1.sync();
  h1.complete(0, prev);
  await h1.flush();
  c1.turns.set("turn-next", { id: "turn-next", status: "inProgress" });
  h1.sync();
  h1.requests[1].resolve({ ok: true, threadId: c1.selectedThreadId, backend: "antigravity", metrics: null });
  await h1.flush();
  assert.equal(h1.text(), "60tk/s  本轮 4步 1.6M  总 24M", "补刷时保留上一轮完整数据，不显示 —tk/s");

  c1.turns.get("turn-next").status = "completed";
  c1.active = false;
  h1.sync();
  assert.equal(h1.requests.length, 3);
  h1.complete(2, {
    source: "antigravity-acp",
    turnId: "turn-next",
    steps: null,
    turnTokens: 422_933,
    totalTokens: 24_422_933,
    requestDurationMs: 738,
  });
  await h1.flush();
  assert.equal(h1.currentTimerDelay(), 300, "缺少 steps 时安排 300ms 短补刷");

  h1.fireTimer();
  assert.equal(h1.requests.length, 4);
  h1.complete(3, {
    source: "antigravity-acp",
    turnId: "turn-next",
    steps: 1,
    turnTokens: 422_933,
    totalTokens: 24_422_933,
    requestDurationMs: 738,
  });
  await h1.flush();
  assert.equal(h1.text(), "65tk/s  本轮 1步 422.9k  总 24.4M");
  assert.equal(h1.currentTimerDelay(), 15000, "补齐后立刻回到 15 秒空闲周期");

  const h2 = createMetricsControllerHarness();
  const c2 = h2.ctx;
  h2.sync();
  h2.complete(0);
  await h2.flush();
  c2.turns.set("turn-empty", { id: "turn-empty", status: "completed" });
  c2.active = false;
  h2.sync();
  h2.requests[1].resolve({ ok: true, threadId: c2.selectedThreadId, backend: "codex", metrics: null });
  await h2.flush();
  assert.equal(h2.text(), "48tk/s  本轮 20步 1M  总 5M", "补刷扑空仍保留上一轮完整数据，不显示 —tk/s");
  assert.equal(h2.currentTimerDelay(), 300);
  h2.fireTimer();
  h2.requests[2].resolve({ ok: true, threadId: c2.selectedThreadId, backend: "codex", metrics: null });
  await h2.flush();
  assert.equal(h2.currentTimerDelay(), 1000);
  h2.fireTimer();
  h2.requests[3].resolve({ ok: true, threadId: c2.selectedThreadId, backend: "codex", metrics: null });
  await h2.flush();
  assert.equal(h2.currentTimerDelay(), 15000, "2 次短补刷后收敛回 15 秒");

  const h3 = createMetricsControllerHarness();
  const c3 = h3.ctx;
  c3.backend = "antigravity";
  c3.instanceId = "antigravity:local";
  c3.threadMeta = { id: "thread-1", backend: "antigravity", instanceId: "antigravity:local" };
  const s1 = {
    source: "antigravity-acp",
    turnId: "turn-current",
    steps: 1,
    turnTokens: 400_000,
    totalTokens: 1_400_000,
    requestDurationMs: 960,
  };
  const s2 = {
    ...s1,
    steps: 2,
    turnTokens: 820_000,
    totalTokens: 1_820_000,
    outputTokens: 120,
    requestDurationMs: 2000,
  };
  h3.sync();
  h3.complete(0, s1);
  await h3.flush();
  h3.advance(500);
  c3.tokenUsageVersion += 1;
  h3.sync();
  h3.advance(5);
  c3.active = false;
  h3.sync();
  assert.equal(h3.requests.length, 2, "turn/completed 立即触发首读");
  h3.complete(1, s1);
  await h3.flush();
  assert.equal(h3.currentTimerDelay(), 300, "刚有新用量通知但步数未前进时补刷一次");
  h3.fireTimer();
  h3.complete(2, s2);
  await h3.flush();
  assert.equal(h3.text(), "60tk/s  本轮 2步 820k  总 1.8M");
  assert.equal(h3.currentTimerDelay(), 15000);

  const late = createMetricsControllerHarness();
  const lc = late.ctx;
  late.sync();
  late.complete(0);
  await late.flush();
  lc.active = false;
  late.sync();
  late.complete(1, { steps: 2, timedRequests: 1, timedOutputTokens: 48, requestDurationMs: 1000 });
  await late.flush();
  assert.equal(late.currentTimerDelay(), 300, "最终步数已到但时长尚缺也要补读");
});

test("LP-0489：执行中 300ms 计时补刷、跨轮 totalIncomplete/旧 turnId 保护、同源预填、background 优先级与 15 秒失败退避", async () => {
  const auxSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"), "utf8");
  assert.match(auxSrc, /用户要求按方案 A 仅优化统计拉取时机，不混用上下文占用（used\/size），也不清空上一轮快照。/, "LP-0489 必须原文保留用户要求注释");

  const h = createMetricsControllerHarness();
  const c = h.ctx;

  // 1) 同源预填 + background 优先级
  h.cachedByThread.set("thread-1", {
    source: "codex-rollout",
    turnId: "turn-current",
    steps: 20,
    turnTokens: 1_000_000,
    totalTokens: 5_000_000,
    outputTokens: 48,
    timedRequests: 20,
    timedOutputTokens: 48,
    requestDurationMs: 1000,
    requestTimingSource: "client",
    requestTimingVersion: 3,
  });
  h.sync();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M", "切回已有缓存的会话须立即预填同源快照");
  assert.equal(h.requests[0].resourcePriority, "background", "统计请求必须带 resourcePriority: 'background'");

  // 2) 校验 backend/source 不匹配丢弃
  h.requests[0].resolve({
    ok: true,
    threadId: "thread-1",
    backend: "claude",
    metrics: { source: "claude-native", turnId: "turn-current", steps: 1, turnTokens: 100, totalTokens: 100 },
  });
  await h.flush();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M", "backend/source 不匹配不得覆盖当前快照");

  // 3) 执行中收到用量事件后，若 steps > timedRequests 触发一次 300ms 计时补刷（同一 usageSignalAt 最多一次）
  h.advance(200);
  c.tokenUsageVersion += 1;
  h.sync();
  h.fireTimer();
  assert.equal(h.requests.length, 2);
  h.complete(1, { steps: 21, timedRequests: 20, timedOutputTokens: 48, requestDurationMs: 1000, turnTokens: 1_100_000, totalTokens: 5_100_000 });
  await h.flush();
  assert.equal(h.currentTimerDelay(), 300, "执行中步数领先于已计时请求数须安排 300ms requestTimingRetry");

  h.fireTimer();
  assert.equal(h.requests.length, 3);
  h.complete(2, { steps: 21, timedRequests: 20, timedOutputTokens: 48, requestDurationMs: 1000, turnTokens: 1_100_000, totalTokens: 5_100_000 });
  await h.flush();
  assert.equal(h.currentTimerDelay(), 2000, "同一 usageSignalAt 最多补刷一次计时后回归 2000ms");

  // 4) 新轮次过渡期 totalIncomplete 与旧 turnId 保护
  c.turns.set("turn-new", { id: "turn-new", status: "inProgress" });
  h.sync();
  assert.equal(h.requests.length, 4);
  h.requests[3].resolve({
    ok: true,
    threadId: "thread-1",
    backend: "codex",
    metrics: {
      source: "codex-rollout",
      turnId: "turn-new",
      inputTokens: null,
      outputTokens: null,
      turnTokens: null,
      totalTokens: null,
      steps: null,
      tokensPerSecond: null,
      totalIncomplete: true,
    },
  });
  await h.flush();
  assert.equal(h.value?.turnId, "turn-current", "跨轮过渡期 totalIncomplete 不得冲空上一轮快照");

  // 新轮次落盘后，迟到的旧 turnId 不得覆盖新 currentTurnId
  h.advance(2000);
  h.sync();
  h.complete(4, {
    turnId: "turn-new",
    steps: 1,
    turnTokens: 200_000,
    totalTokens: 5_300_000,
    timedRequests: 1,
    timedOutputTokens: 50,
    requestDurationMs: 1000,
  });
  await h.flush();
  assert.equal(h.value?.turnId, "turn-new");

  h.advance(2000);
  h.sync();
  h.complete(5, { turnId: "turn-current", steps: 20, turnTokens: 1_000_000, totalTokens: 5_000_000 });
  await h.flush();
  assert.equal(h.value?.turnId, "turn-new", "旧 turnId 不得覆盖最新 currentTurnId");

  // 5) 请求失败时保留快照并按 15000ms 退避（即便处于执行中也不按 2000ms 重试）
  h.advance(2000);
  h.sync();
  h.requests[6].reject(new Error("metrics unavailable"));
  await h.flush();
  assert.equal(h.value?.turnId, "turn-new", "失败须保留上次快照");
  assert.equal(h.currentTimerDelay(), 15000, "失败须按 15000ms 退避，而非执行中 2000ms 重试");
});

const sidebarControllerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");

function createFakeEventTarget() {
  const listeners = new Map();
  return {
    isConnected: true,
    addEventListener(type, fn, opts) {
      const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
      const list = listeners.get(type) ?? [];
      list.push({ fn, capture });
      listeners.set(type, list);
      if (opts && typeof opts === "object" && opts.signal) {
        opts.signal.addEventListener("abort", () => this.removeEventListener(type, fn, capture));
      }
    },
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(
        type,
        list.filter(entry => entry.fn !== fn || entry.capture !== capture),
      );
    },
    dispatch(type, event = {}) {
      for (const entry of [...(listeners.get(type) ?? [])]) {
        entry.fn({ type, ...event });
      }
    },
    listenerCount(type) {
      return (listeners.get(type) ?? []).length;
    },
  };
}

test("LP-0005：项目视图底部展示可折叠“最近”分区并按 chatsSort 排序，冷启动 sharedPreferencesReady=false 保护本地序", () => {
  const groups = [
    {
      id: "proj-a",
      name: "Project A",
      instanceId: "codex:local",
      backend: "codex",
      threads: [{ id: "t-in-proj", title: "项目内会话", projectId: "proj-a", instanceId: "codex:local", backend: "codex", updatedAtMs: 3000 }],
    },
  ];
  const pinnedThreads = [
    { id: "t-pin-unassigned", title: "置顶无项目会话", projectId: null, instanceId: "codex:local", backend: "codex", pinned: true, updatedAtMs: 5000 },
  ];
  const recentThreads = [
    { id: "t-in-proj", title: "项目内会话", projectId: "proj-a", instanceId: "codex:local", backend: "codex", updatedAtMs: 3000 },
    { id: "t-pin-unassigned", title: "置顶无项目会话", projectId: null, instanceId: "codex:local", backend: "codex", pinned: true, updatedAtMs: 5000 },
    { id: "t-free-old", title: "无项目旧会话", projectId: null, instanceId: "codex:local", backend: "codex", updatedAtMs: 1000, createdAt: 1000 },
    { id: "t-free-new", title: "无项目新会话", projectId: null, instanceId: "claude:local", backend: "claude", updatedAtMs: 4000, createdAt: 4000 },
  ];
  const instances = [
    { id: "codex:local", backend: "codex", enabled: true },
    { id: "claude:local", backend: "claude", enabled: true },
  ];

  // 1) 项目视图底部输出“最近”分区（仅含 !projectId && !pinned），按 chatsSort=updated_at 降序
  const byUpdated = filterAndFlattenSidebar({
    groups,
    pinnedThreads,
    recentThreads,
    instances,
    chatsSort: "updated_at",
  });
  assert.deepEqual(
    byUpdated.recentThreads.map(t => t.id),
    ["t-free-new", "t-free-old"],
    "chatsSort=updated_at 时项目视图底部最近分区须按最近活动时间降序排列无项目未置顶会话",
  );
  const recentHeaderIdx = byUpdated.flattenedItems.findIndex(item => item.kind === "section" && item.sectionId === "recent");
  assert.ok(recentHeaderIdx > 0, "项目视图扁平列表底部须包含 sectionId='recent' 的“最近”分区头");
  assert.equal(byUpdated.flattenedItems[recentHeaderIdx].label, "最近");
  assert.deepEqual(
    byUpdated.flattenedItems.slice(recentHeaderIdx + 1).map(item => item.threadId),
    ["t-free-new", "t-free-old"],
  );

  // 2) chatsSort=manual 保持原输入顺序；折叠 recentSectionCollapsed 隐藏子项；实例/搜索过滤无匹配时不显示“最近”分区
  const byManual = filterAndFlattenSidebar({
    groups,
    pinnedThreads,
    recentThreads,
    instances,
    chatsSort: "manual",
  });
  assert.deepEqual(
    byManual.recentThreads.map(t => t.id),
    ["t-free-old", "t-free-new"],
    "chatsSort=manual 时保持原顺序",
  );
  const collapsedRecent = filterAndFlattenSidebar({
    groups,
    pinnedThreads,
    recentThreads,
    instances,
    recentSectionCollapsed: true,
  });
  const collapsedHeader = collapsedRecent.flattenedItems.find(item => item.kind === "section" && item.sectionId === "recent");
  assert.equal(collapsedHeader?.collapsed, true);
  assert.equal(
    collapsedRecent.flattenedItems.some(item => item.kind === "thread" && item.threadId === "t-free-new"),
    false,
    "折叠“最近”分区后隐藏其下会话行",
  );
  const noMatch = filterAndFlattenSidebar({
    groups,
    pinnedThreads,
    recentThreads,
    instances,
    query: "项目内会话",
  });
  assert.equal(
    noMatch.flattenedItems.some(item => item.kind === "section" && item.sectionId === "recent"),
    false,
    "无匹配的无项目会话时不渲染“最近”分区",
  );

  // 3) 运行时验证冷启动 sharedPreferencesReady=false 保护本地持久化状态优先序且禁用优先事项菜单，ready=true 时才权威清空
  const restoreColdStorage = saveGlobalProps("localStorage");
  const coldStorage = createMemoryStorage();
  globalThis.localStorage = coldStorage;
  try {
    const coldStore = createSidebarStore({ localStorage: coldStorage });
    coldStore.getState().setScope("scope-cold-0005");
    coldStore.getState().setPrioritySort("status");
    const seededOrder = coldStore.getState().evaluatePriorityStatusOrder({
      baseIds: ["t-a", "t-b"],
      pendingById: new Map([
        ["t-a", false],
        ["t-b", true],
      ]),
      focusedThreadId: null,
    });
    assert.deepEqual(seededOrder.order, ["t-b", "t-a"]);
    const persistedBefore = coldStorage.snapshot();
    assert.ok(Object.keys(persistedBefore).length > 0, "status 排序评估后须持久化本地状态优先序");

    coldStore.getState().syncSharedPreferences({
      scope: "scope-cold-0005",
      epoch: "ep-cold",
      ready: false,
      error: "共享设置暂不可用",
      sidebar: { mode: "list", showPinned: false, prioritySort: "default", chats: "updated_at", projects: "updated_at", pinned: "manual" },
    });
    assert.equal(coldStore.getState().sharedPreferencesReady, false);
    assert.deepEqual(coldStore.getState().priorityStatusOrder?.order, ["t-b", "t-a"], "sharedPreferencesReady=false 时不得擦除内存状态优先序");
    assert.deepEqual(coldStorage.snapshot(), persistedBefore, "sharedPreferencesReady=false 时不得擦除本地持久化状态优先序");
    const unreadyControls = shellModel.resolvePriorityControlsState({
      scope: "scope-cold-0005",
      online: true,
      readOnly: false,
      clearing: false,
      sharedPreferencesReady: coldStore.getState().sharedPreferencesReady,
      sharedPreferencesError: coldStore.getState().sharedPreferencesError,
    });
    assert.equal(unreadyControls.menuDisabled, true, "sharedPreferencesReady=false 时必须禁用优先事项排序菜单");
    assert.equal(unreadyControls.menuDisabledReason, "共享设置暂不可用");

    coldStore.getState().syncSharedPreferences({
      scope: "scope-cold-0005",
      epoch: "ep-cold",
      ready: true,
      error: null,
      sidebar: { mode: "list", showPinned: false, prioritySort: "default", chats: "updated_at", projects: "updated_at", pinned: "manual" },
    });
    assert.equal(coldStore.getState().sharedPreferencesReady, true);
    assert.equal(coldStore.getState().priorityStatusOrder, null, "sharedPreferencesReady=true 权威确认 default 排序时须清空状态优先序");
  } finally {
    restoreColdStorage();
  }

  // 4) 校验 WorkspaceSidebar 已消费 sidebarStore.chatsSort 与 sharedPreferencesReady
  const sidebarSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  assert.match(sidebarSrc, /state\s*=>\s*state\.chatsSort/, "WorkspaceSidebar 须读取 sidebarStore.chatsSort");
  assert.match(sidebarSrc, /state\s*=>\s*state\.sharedPreferencesReady/, "WorkspaceSidebar 须读取 sidebarStore.sharedPreferencesReady");
  assert.match(sidebarSrc, /project:recent/, "WorkspaceSidebar 须使用 project:recent 分区折叠键");
});

test("LP-0736：优先事项排序切换不再提前改写 store 阻塞持久化，并恢复完整侧栏按压守卫（参考 priority-sort.test.mjs）", async () => {
  const clock = createFakeClock();
  const store = createSidebarStore({ now: () => clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  store.getState().syncSharedPreferences({
    scope: "dev-736",
    epoch: "ep-1",
    ready: true,
    sidebar: { mode: "list", showPinned: false, prioritySort: "default", chats: "updated_at", projects: "updated_at", pinned: "manual" },
  });

  // 1) shouldTriggerPrioritySortSwitch（旧 list.js:1090 createPrioritySortSwitchAction）：过滤重复点击，允许在途反向切回
  assert.equal(typeof shellModel.shouldTriggerPrioritySortSwitch, "function", "须导出 shouldTriggerPrioritySortSwitch");
  assert.equal(shellModel.shouldTriggerPrioritySortSwitch("default", "default", false), false, "重复点击当前已选项且无在途时不得触发");
  assert.equal(shellModel.shouldTriggerPrioritySortSwitch("status", "default", false), true, "切向另一排序项时允许触发");
  assert.equal(shellModel.shouldTriggerPrioritySortSwitch("default", "default", true), true, "在途期间反向切回允许触发");

  // 2) WorkspaceSidebar 传 onPrioritySortChange 时不得先调 setPrioritySort 导致 beginPendingPrioritySort 返回 null
  const savedBodies = [];
  const controller = sidebarControllerMod.createSidebarController({
    sidebarStore: store,
    transport: {
      getDeviceId: () => "dev-736",
      getScope: () => "dev-736",
      getReadOnly: () => false,
      request: async (url, init) => {
        if (url === "/api/settings/shared" && init?.method === "POST") {
          savedBodies.push(init.body);
          return {
            ok: true,
            snapshot: {
              epoch: "ep-1",
              revision: 2,
              settings: { sidebar: { mode: "list", showPinned: false, prioritySort: init.body?.patch?.sidebar?.prioritySort ?? "default" } },
            },
          };
        }
        return { ok: true };
      },
      action: async () => ({ ok: true }),
      readReceipt: async () => ({ state: "completed", result: { ok: true } }),
    },
  });
  await controller.setPrioritySort("status");
  assert.equal(savedBodies.length, 1, "切到状态优先须通过 /api/settings/shared 持久化");
  assert.equal(savedBodies[0].patch.sidebar.prioritySort, "status");

  const sidebarSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  assert.doesNotMatch(
    sidebarSrc,
    /if \(controlledPrioritySort === undefined\) sidebarStore\.getState\(\)\.setPrioritySort\(nextSort\);\s*onPrioritySortChange\?\.\(nextSort\)/,
    "WorkspaceSidebar 不得在调用 onPrioritySortChange 前提前改写 store.prioritySort",
  );

  // 3) 侧栏按压守卫 installSidebarPressGuard：覆盖行/项目头/分组头/加载更多，支持 window 级释放、60ms 同行兜底、0ms 拖出释放、click 立即解锁与 1500ms 兜底
  assert.equal(typeof shellModel.installSidebarPressGuard, "function", "须导出 installSidebarPressGuard");
  const root = createFakeEventTarget();
  const win = createFakeEventTarget();
  const anchorRow = {
    nodeType: 1,
    closest: selector => (selector.includes(".thread-row") ? anchorRow : null),
    contains: node => node === anchorRow,
  };
  const outsideNode = { nodeType: 1, closest: () => null };
  const pressChanges = [];
  const disposeGuard = shellModel.installSidebarPressGuard({
    root,
    win,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onPressingChange: next => {
      pressChanges.push(next);
      store.getState().setSidebarPressing(next);
    },
  });

  // 3a) 按下拖出后在 window pointerup：0ms 释放不卡死
  root.dispatch("pointerdown", { isPrimary: true, button: 0, pointerId: 1, target: anchorRow });
  assert.equal(store.getState().priorityDemotionState.pressingSidebar, true);
  win.dispatch("pointerup", { pointerId: 1, target: outsideNode });
  clock.advance(0);
  assert.equal(store.getState().priorityDemotionState.pressingSidebar, false, "拖出释放须立即解锁，不得永久卡死 pressingSidebar");

  // 3b) 同行 pointerup 延后 60ms 兜底，click 捕获立即解锁
  root.dispatch("pointerdown", { isPrimary: true, button: 0, pointerId: 2, target: anchorRow });
  win.dispatch("pointerup", { pointerId: 2, target: anchorRow });
  clock.advance(30);
  assert.equal(store.getState().priorityDemotionState.pressingSidebar, true, "同行抬起 60ms 内维持按压保护防吞 click");
  root.dispatch("click", { target: anchorRow });
  assert.equal(store.getState().priorityDemotionState.pressingSidebar, false, "click 捕获须立即解锁");

  // 3c) 丢失释放事件时 1500ms 兜底自动释放
  root.dispatch("pointerdown", { isPrimary: true, button: 0, pointerId: 3, target: anchorRow });
  clock.advance(1499);
  assert.equal(store.getState().priorityDemotionState.pressingSidebar, true);
  clock.advance(1);
  assert.equal(store.getState().priorityDemotionState.pressingSidebar, false, "1500ms 兜底定时器须自动释放按压锁");

  // 3d) window blur 释放
  root.dispatch("pointerdown", { isPrimary: true, button: 0, pointerId: 4, target: anchorRow });
  win.dispatch("blur", {});
  clock.advance(0);
  assert.equal(store.getState().priorityDemotionState.pressingSidebar, false, "window blur 须释放按压锁");

  disposeGuard();
  controller.dispose();
  store.getState().dispose();
});

test("LP-0737：优先事项悬停守卫在 window.blur/visibilitychange(hidden) 立即复位，分页加载失败弹错误 Toast", async () => {
  // 1) 优先事项悬停守卫失焦/切后台复位（旧 list.js:1358-1373）
  assert.equal(typeof shellModel.installPriorityHoverResetListeners, "function", "须导出 installPriorityHoverResetListeners");
  const clock = createFakeClock();
  const store = createSidebarStore({ now: () => clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  const win = createFakeEventTarget();
  const doc = Object.assign(createFakeEventTarget(), { hidden: false });
  const disposeHover = shellModel.installPriorityHoverResetListeners({
    win,
    doc,
    onReset: () => store.getState().setPriorityHovering(false),
  });

  store.getState().setPriorityHovering(true, "mouse");
  assert.equal(store.getState().priorityDemotionState.hoveringPriorityArea, true);
  win.dispatch("blur", {});
  assert.equal(store.getState().priorityDemotionState.hoveringPriorityArea, false, "window.blur 须复位 hoveringPriorityArea");

  store.getState().setPriorityHovering(true, "mouse");
  doc.hidden = false;
  doc.dispatch("visibilitychange", {});
  assert.equal(store.getState().priorityDemotionState.hoveringPriorityArea, true, "页面仍可见时不复位");
  doc.hidden = true;
  doc.dispatch("visibilitychange", {});
  assert.equal(store.getState().priorityDemotionState.hoveringPriorityArea, false, "document.hidden=true 须立即复位 hoveringPriorityArea");
  disposeHover();

  // 2) loadMoreSidebar 失败时弹错误 Toast 且复位 loadingMore（旧 list.js:1083-1088 loadNextSidebarPage）
  const notices = [];
  store.getState().setPagination({ nextCursor: "cursor-2", hasMore: true, loadingMore: false });
  const controller = sidebarControllerMod.createSidebarController({
    sidebarStore: store,
    onNotice: (message, isError) => notices.push({ message, isError }),
    transport: {
      getDeviceId: () => "dev-737",
      getScope: () => "dev-737",
      getReadOnly: () => false,
      request: async () => {
        throw new Error("分页接口超时");
      },
      action: async () => ({ ok: true }),
      readReceipt: async () => ({ state: "completed", result: { ok: true } }),
    },
  });
  const res = await controller.loadMoreSidebar();
  assert.equal(res, null);
  assert.equal(store.getState().loadingMore, false, "失败后须复位 loadingMore");
  assert.equal(notices.length, 1, "loadMoreSidebar 失败须弹出错误 Toast");
  assert.equal(notices[0].isError, true);
  assert.match(notices[0].message, /分页接口超时/);

  controller.dispose();
  store.getState().dispose();
});

test("LP-0738：搜索态分组自动展开与点击短路、全实例始终显示品牌图标、标题悬停状态提示与当前选中行实时审批聚合", () => {
  // 1) 搜索态自动展开已折叠的置顶分区与项目分组
  const groups = [
    {
      id: "p1",
      name: "Core",
      instanceId: "codex:local",
      backend: "codex",
      threads: [{ id: "t1", title: "修复搜索折叠", projectId: "p1", instanceId: "codex:local", backend: "codex" }],
    },
  ];
  const pinned = [{ id: "t-pin", title: "置顶搜索命中", projectId: null, instanceId: "codex:local", backend: "codex", pinned: true }];
  const searched = filterAndFlattenSidebar({
    groups,
    pinnedThreads: pinned,
    query: "搜索",
    collapsedProjectIds: new Set(["p1"]),
    pinnedSectionCollapsed: true,
  });
  const pinnedSection = searched.flattenedItems.find(item => item.kind === "section" && item.sectionId === "pinned");
  assert.equal(pinnedSection?.collapsed, false, "搜索态须强制展开已折叠的置顶分区");
  assert.ok(
    searched.flattenedItems.some(item => item.kind === "thread" && item.threadId === "t-pin"),
    "搜索态已折叠置顶分区内的匹配会话须可见",
  );
  const projectRow = searched.flattenedItems.find(item => item.kind === "project" && item.projectId === "p1");
  assert.equal(projectRow?.collapsed, false, "搜索态须强制展开已折叠项目");
  assert.ok(
    searched.flattenedItems.some(item => item.kind === "thread" && item.threadId === "t1"),
    "搜索态已折叠项目内的匹配会话须可见",
  );

  // 2) 标题悬停状态提示 buildThreadRowTitleTooltip（旧 list.js:1603-1630）
  assert.equal(typeof shellModel.buildThreadRowTitleTooltip, "function", "须导出 buildThreadRowTitleTooltip");
  const waitingThread = { id: "t-wait", title: "审批会话", requests: [{ method: "item/commandExecution/requestApproval" }] };
  assert.equal(shellModel.buildThreadRowTitleTooltip(waitingThread, resolveSessionStatus(waitingThread), null), "审批会话 · 等待你的审批");
  const occupiedThread = { id: "t-occ", title: "占用会话", externalWriter: true };
  assert.equal(
    shellModel.buildThreadRowTitleTooltip(occupiedThread, resolveSessionStatus(occupiedThread), null),
    "占用会话 · 已在另一个应用中打开，当前仅可查看",
  );
  const idleThread = { id: "t-idle", title: "普通会话", status: "idle" };
  assert.equal(shellModel.buildThreadRowTitleTooltip(idleThread, resolveSessionStatus(idleThread), null), "普通会话");
  assert.equal(
    shellModel.buildThreadRowTitleTooltip(idleThread, resolveSessionStatus(idleThread), {
      id: "del-1",
      threadId: "t-idle",
      deviceId: "d1",
      title: "普通会话",
      state: "submitting",
      startedAt: 1,
    }),
    "普通会话 · 正在删除会话…",
  );
  assert.equal(
    shellModel.buildThreadRowTitleTooltip(idleThread, resolveSessionStatus(idleThread), {
      id: "del-2",
      threadId: "t-idle",
      deviceId: "d1",
      title: "普通会话",
      state: "pending",
      startedAt: 1,
    }),
    "普通会话 · 待核对删除结果",
  );

  // 3) 当前选中行审批/问答实时聚合 mergeSelectedThreadRequests（旧 list.js:1400-1404）
  assert.equal(typeof shellModel.mergeSelectedThreadRequests, "function", "须导出 mergeSelectedThreadRequests");
  const mergedSelected = shellModel.mergeSelectedThreadRequests({ id: "t-sel", title: "选中会话", hasUnreadTurn: false, requests: [] }, "t-sel", [
    { method: "item/tool/requestUserInput" },
  ]);
  assert.equal(resolveSessionStatus(mergedSelected).state, "waitingInput", "当前选中行须借用正文实时 requests 立即提醒问答");
  assert.equal(mergedSelected.hasUnreadTurn, false, "借用 requests 不得覆盖侧栏条目原有 hasUnreadTurn");
  const untouchedOther = shellModel.mergeSelectedThreadRequests({ id: "t-other", title: "其他会话", requests: [] }, "t-sel", [
    { method: "item/tool/requestUserInput" },
  ]);
  assert.equal(resolveSessionStatus(untouchedOther).state, "idle", "非当前选中行不得借用当前正文 requests");

  // 4) 品牌图标与单实例可见性、搜索态分组头短路、置顶区折叠态入 store
  assert.equal(typeof shellModel.resolveThreadBackend, "function", "须导出 resolveThreadBackend");
  assert.equal(shellModel.resolveThreadBackend({ id: "claude-1" }), "claude");
  assert.equal(shellModel.resolveThreadBackend({ id: "antigravity-1" }), "antigravity");
  assert.equal(shellModel.resolveThreadBackend({ id: "thread-1" }), "codex");

  const sidebarSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  assert.doesNotMatch(sidebarSrc, /const showMultiInstanceBadge = enabledInstances\.length > 1;/, "单实例时不得隐藏品牌图标");
  assert.match(sidebarSrc, /project:pinned/, "置顶分区折叠态须入 sidebarStore（project:pinned）");
});

test("LP-0739：项目搜索 \\ 与 / 归一化、命中项目名/路径/roots 展示全量子会话与项目标题悬浮路径提示", () => {
  const groups = [
    {
      id: "proj-win",
      name: "Elves Repo",
      cwd: "E:\\code\\junes\\Elves",
      roots: ["D:/mirror/workspace"],
      instanceId: "codex:local",
      backend: "codex",
      threads: [
        { id: "t-1", title: "完全无关标题一", projectId: "proj-win", instanceId: "codex:local", backend: "codex", updatedAtMs: 100 },
        { id: "t-2", title: "完全无关标题二", projectId: "proj-win", instanceId: "codex:local", backend: "codex", updatedAtMs: 200 },
      ],
    },
  ];
  const instances = [{ id: "codex:local", backend: "codex", enabled: true }];

  // 1) 路径分隔符 \ 与 / 归一化，且命中项目 cwd/roots 时展示该项目全部符合实例筛选的会话
  const bySlash = filterAndFlattenSidebar({
    groups,
    instances,
    query: "junes/Elves",
    collapsedProjectIds: new Set(["proj-win"]),
  });
  assert.deepEqual(
    bySlash.groups[0]?.threads?.map(t => t.id),
    ["t-2", "t-1"],
    "搜索用正斜杠匹配反斜杠项目路径时，须展示该项目下全部符合实例筛选的子会话",
  );
  const projRow = bySlash.flattenedItems.find(item => item.kind === "project" && item.projectId === "proj-win");
  assert.equal(projRow?.collapsed, false, "搜索命中已折叠项目时须强制展开");

  const byRoot = filterAndFlattenSidebar({
    groups,
    instances,
    query: "mirror\\workspace",
  });
  assert.equal(byRoot.groups.length, 1, "搜索须匹配项目 roots 并归一化分隔符");
  assert.equal(byRoot.groups[0].threads?.length, 2, "命中项目 roots 时须保留全部子会话");

  // 2) WorkspaceSidebar 项目标题 title={project.cwd || project.path || project.name || row.label} 与折叠态入 store
  const sidebarSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  assert.match(sidebarSrc, /title=\{project\.cwd \|\| project\.path \|\| project\.name \|\| row\.label\}/, "项目标题须设置 cwd/name 悬浮路径提示");
  assert.match(sidebarSrc, /state\s*=>\s*state\.collapsedProjectIds/, "项目折叠集合须接入 sidebarStore.collapsedProjectIds");
});

test("LP-0740：清除已读按钮离线/无 scope 禁用，状态优先正式下沉缺清除资格时后台补拉并去重（搬运 priority-sort.test.mjs:1833）", async () => {
  const clock = createFakeClock();
  const store = createSidebarStore({ now: () => clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  store.getState().syncSharedPreferences({
    scope: "dev-740",
    epoch: "ep-1",
    ready: true,
    sidebar: { mode: "list", showPinned: false, prioritySort: "status", chats: "updated_at", projects: "updated_at", pinned: "manual" },
  });
  store.getState().syncPrioritySnapshot({
    recentPriorityIds: ["t2", "t6", "t1"],
    recentPriorityClearableIds: [],
    recentPriorityClearableComplete: true,
  });

  const loadCalls = [];
  const controller = sidebarControllerMod.createSidebarController({
    sidebarStore: store,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    isDocumentHidden: () => false,
    transport: {
      getDeviceId: () => "dev-740",
      getScope: () => "dev-740",
      getReadOnly: () => false,
      request: async (url, init) => {
        if (url === "/api/read/sidebar") {
          loadCalls.push(init);
          return { recent: [], pinnedThreads: [], projects: [], recentPriorityIds: ["t2", "t6", "t1"], recentPriorityClearableIds: ["t2"] };
        }
        return { ok: true };
      },
      action: async () => ({ ok: true }),
      readReceipt: async () => ({ state: "completed", result: { ok: true } }),
    },
  });

  // 1) 初始化状态优先序（t2/t6 待处理，t1 已消除）
  const evalStatus = (focusedThreadId, canRefreshClearable = true) =>
    store.getState().evaluatePriorityStatusOrder({
      baseIds: ["t2", "t6", "t1"],
      pendingById: new Map([
        ["t2", focusedThreadId === "init"],
        ["t6", true],
        ["t1", false],
      ]),
      focusedThreadId: focusedThreadId === "init" ? null : focusedThreadId,
      canRefreshClearable,
      onDemotionSettled: demotedIds => {
        if (!canRefreshClearable) return;
        const known = new Set(store.getState().recentPriorityClearableIds);
        const missing = demotedIds.filter(id => store.getState().recentPriorityIds.includes(id) && !known.has(id));
        if (missing.length > 0) store.getState().requestPriorityDemotionRefresh(missing);
      },
    });

  evalStatus("init");
  // 点进 t2 标已读并登记待补拉
  const tok = store.getState().beginReadRefreshSuppression("t2");
  store.getState().markDeferredPriorityReadRefresh("t2", tok);
  evalStatus("t2");
  assert.equal(loadCalls.length, 0, "焦点保护期内不得提前补拉");

  // 切离 t2 -> 4000ms 宽限到期正式下沉 -> 自动触发后台 fresh loadSidebar 并清除 deferredReadRefreshIds
  evalStatus("t6");
  clock.advance(3999);
  evalStatus("t6");
  assert.equal(loadCalls.length, 0, "宽限期未到不得补拉");
  clock.advance(1);
  evalStatus("t6");
  assert.equal(loadCalls.length, 1, "正式下沉且缺 recentPriorityClearableIds 时须立即触发一次后台补拉");
  assert.equal(loadCalls[0].resourcePriority, "background");
  assert.equal(store.getState().deferredReadRefreshIds.includes("t2"), false, "在线下沉接管补拉后须消重 deferredReadRefreshIds");

  // 2) 离线状态正式下沉时不清除 deferredReadRefreshIds，也不发起无效补拉
  const tok6 = store.getState().beginReadRefreshSuppression("t6");
  store.getState().markDeferredPriorityReadRefresh("t6", tok6);
  evalStatus("t6", false);
  evalStatus("t1", false);
  clock.advance(4000);
  evalStatus("t1", false);
  assert.equal(loadCalls.length, 1, "离线正式下沉不得发起无效 loadSidebar");
  assert.equal(store.getState().deferredReadRefreshIds.includes("t6"), true, "离线未补拉时须保留 deferredReadRefreshIds 标记");

  // 3) 清除按钮离线/无 scope 禁用校验
  assert.equal(typeof shellModel.resolvePriorityControlsState, "function", "须导出 resolvePriorityControlsState");
  assert.equal(
    shellModel.resolvePriorityControlsState({ scope: "dev-740", online: false, readOnly: false, clearing: false, sharedPreferencesReady: true }).clearDisabled,
    true,
    "离线时须禁用清除已读按钮",
  );
  assert.equal(
    shellModel.resolvePriorityControlsState({ scope: "", online: true, readOnly: false, clearing: false, sharedPreferencesReady: true }).clearDisabled,
    true,
    "无 scope 时须禁用清除已读按钮",
  );

  controller.dispose();
  store.getState().dispose();
});

test("LP-0741：优先事项按钮方向键展开、离线/未就绪菜单禁用原因与移出分组完整禁用口径（搬运 priority-sort & 06-sidebar 用例）", async () => {
  assert.equal(typeof shellModel.resolvePriorityControlsState, "function", "须导出 resolvePriorityControlsState");

  // 1) 离线、只读、共享设置未就绪/失败禁用原因优先级（旧 list.js:1969-1976 & priority-sort.test.mjs:1086-1119）
  const ro = shellModel.resolvePriorityControlsState({ scope: "dev-1", online: true, readOnly: true, clearing: false, sharedPreferencesReady: true });
  assert.equal(ro.menuDisabled, true);
  assert.equal(ro.menuDisabledReason, "只读模式下不可修改");

  const off = shellModel.resolvePriorityControlsState({ scope: "dev-1", online: false, readOnly: false, clearing: false, sharedPreferencesReady: true });
  assert.equal(off.menuDisabled, true);
  assert.equal(off.menuDisabledReason, "当前离线，暂不可修改");

  const unready = shellModel.resolvePriorityControlsState({
    scope: "dev-1",
    online: true,
    readOnly: false,
    clearing: false,
    sharedPreferencesReady: false,
    sharedPreferencesError: null,
  });
  assert.equal(unready.menuDisabled, true);
  assert.equal(unready.menuDisabledReason, "共享设置尚未就绪，暂不可修改");

  const errState = shellModel.resolvePriorityControlsState({
    scope: "dev-1",
    online: true,
    readOnly: false,
    clearing: false,
    sharedPreferencesReady: false,
    sharedPreferencesError: "当前服务不支持共享设置，请更新服务后修改。",
  });
  assert.equal(errState.menuDisabled, true);
  assert.match(errState.menuDisabledReason, /当前服务不支持共享设置/);

  // 2) sidebarController.syncSharedPreferences 在旧服务不支持或失败时写入 sharedPreferencesError
  const store = createSidebarStore();
  store.getState().setScope("dev-741");
  const unsupportedCtrl = sidebarControllerMod.createSidebarController({
    sidebarStore: store,
    getCapabilities: () => ({ sharedSettings: false }),
    transport: {
      getDeviceId: () => "dev-741",
      getScope: () => "dev-741",
      getReadOnly: () => false,
      request: async () => ({ ok: true }),
      action: async () => ({ ok: true }),
      readReceipt: async () => ({ state: "completed", result: { ok: true } }),
    },
  });
  await unsupportedCtrl.syncSharedPreferences();
  assert.equal(store.getState().sharedPreferencesReady, false);
  assert.match(store.getState().sharedPreferencesError ?? "", /当前服务不支持共享设置/);
  unsupportedCtrl.dispose();
  store.getState().dispose();

  // 3) 优先事项右键「移出分组」禁用口径与原因顺序（不再受排序保护期拦截）
  assert.equal(typeof shellModel.resolvePriorityRemoveState, "function", "须导出 resolvePriorityRemoveState");
  assert.deepEqual(shellModel.resolvePriorityRemoveState({ scope: "dev-1", online: false, readOnly: false, clearing: false, clearable: true }), {
    disabled: true,
    disabledReason: "当前离线，暂不可移出分组",
  });
  assert.deepEqual(shellModel.resolvePriorityRemoveState({ scope: "dev-1", online: true, readOnly: false, clearing: true, clearable: true }), {
    disabled: true,
    disabledReason: "正在移出优先事项",
  });
  assert.deepEqual(shellModel.resolvePriorityRemoveState({ scope: "dev-1", online: true, readOnly: false, clearing: false, clearable: false }), {
    disabled: true,
    disabledReason: "仅空闲且已读或异常状态的会话可移出分组",
  });
  assert.deepEqual(shellModel.resolvePriorityRemoveState({ scope: "dev-1", online: true, readOnly: false, clearing: false, clearable: true }), {
    disabled: false,
    disabledReason: "",
  });

  // 4) 校验 SidebarRecentView 绑定 ArrowDown/ArrowUp 展开菜单，且 WorkspaceSidebar 透传 ariaLabel 与 clearablePriorityIds 默认裁决
  const recentSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/SidebarRecentView.tsx"), "utf8");
  assert.match(
    recentSrc,
    /ArrowDown[\s\S]{0,120}ArrowUp[\s\S]{0,160}onPriorityOptionsMenuOpenChange\(true\)/,
    "优先事项更多功能按钮须响应 ArrowDown/ArrowUp 打开菜单",
  );
  const sidebarSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  assert.match(sidebarSrc, /ariaLabel:\s*desc\.accessibleLabel/, "优先事项菜单项须透传 accessibleLabel 至 PopoverMenuItem.ariaLabel");
  assert.match(sidebarSrc, /allowError:\s*true,\s*requireError:\s*true/, "移出分组须复用 allowError+requireError 允许移出异常状态会话");
  const rootAppSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(
    rootAppSrc,
    /onClearPriorityRead:\s*ids\s*=>\s*void sidebar\.clearRecentPriority\(ids,\s*\{\s*allowError:\s*true\s*\}\)/,
    "WorkspaceRootApp 分组统一清除回调须透传 allowError: true",
  );
  assert.match(
    rootAppSrc,
    /onRemoveThreadFromPriority:\s*thread\s*=>\s*void sidebar\.clearRecentPriority\(\[thread\.id\],\s*\{\s*single:\s*true,\s*allowError:\s*true\s*\}\)/,
    "WorkspaceRootApp 移出分组回调须透传 allowError: true",
  );
  assert.match(
    recentSrc,
    /const visibleClearableIds = view\.priorityThreads\.filter\(thread => view\.clearablePriorityIds\.includes\(thread\.id\)\)\.map\(thread => thread\.id\);/,
    "SidebarRecentView 统一清除按钮须仅提交当前可见且可移出的会话 ID",
  );

  // 5) LP-0741：共享设置未就绪时 setViewMode 禁止发 POST /api/settings/shared，且权威同步的 mode 须落盘供同 scope 重载恢复
  let postCount741 = 0;
  const store741 = createSidebarStore();
  store741.getState().setScope("dev-741-unready");
  const ctrl741 = sidebarControllerMod.createSidebarController({
    sidebarStore: store741,
    transport: {
      getDeviceId: () => "dev-741-unready",
      getScope: () => "dev-741-unready",
      getReadOnly: () => false,
      getConnected: () => true,
      request: async (_p, opts) => {
        if (opts?.method === "POST") postCount741 += 1;
        return { ok: true, snapshot: { epoch: "e1", revision: 1, settings: { sidebar: { mode: "list" } } } };
      },
      action: async () => ({ ok: true }),
      readReceipt: async () => ({ state: "completed", result: { ok: true } }),
    },
  });
  await ctrl741.setViewMode("recent");
  assert.equal(postCount741, 0, "LP-0741：sharedPreferencesReady=false 时 setViewMode 严禁发 POST /api/settings/shared");
  assert.equal(store741.getState().sharedPreferencesReady, false, "LP-0741：未就绪切视图后 sharedPreferencesReady 须保持 false");
  ctrl741.dispose();
  store741.getState().dispose();
});

test("[LP-0182] 设备级 readOnly=true 时侧栏会话行与项目行 DOM 不渲染行菜单按钮", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  await withShellBodySsrServer(async server => {
    const badgesMod = await server.ssrLoadModule("/src/workspace/shell/SidebarRowBadges.tsx");
    const status = { state: "unread", label: "未读", ariaLabel: "未读", icon: "unreadDot", priority: 6, usesCometAnimation: false };
    const readOnlyHtml = renderToStaticMarkup(
      React.createElement(badgesMod.SidebarThreadActionSlot, {
        titleText: "只读测试会话",
        status,
        hideMenuButton: true,
        onOpenMenu: () => {},
      }),
    );
    assert.equal(readOnlyHtml.includes('data-row-menu-button="true"'), false, "LP-0182：hideMenuButton=true 时会话行真实 DOM 不得渲染行菜单按钮");
    assert.equal(readOnlyHtml.includes("data-scheduled-message-count"), false, "按 6072e9be6 基线，侧栏会话行不得并存定时发送胶囊");
    assert.equal(readOnlyHtml.includes("data-background-task-count"), false, "按 6072e9be6 基线，侧栏会话行不得并存后台任务计数胶囊");
    assert.equal(readOnlyHtml.includes("data-deletion-badge"), false, "按 6072e9be6 基线，侧栏会话行不得并存删除态胶囊");

    const writableHtml = renderToStaticMarkup(
      React.createElement(badgesMod.SidebarThreadActionSlot, {
        titleText: "可写测试会话",
        status,
        hideMenuButton: false,
        onOpenMenu: () => {},
      }),
    );
    assert.equal(writableHtml.includes('data-row-menu-button="true"'), true, "LP-0182：hideMenuButton=false 时会话行须正常渲染行菜单按钮");
  });

  // AST 验证 SidebarRowBadges 无遗留副态徽章且 WorkspaceSidebar 项目行按钮受 !readOnly 条件守卫
  const badgesAst = loadPhase4Ast("apps/elves-workspace/src/workspace/shell/SidebarRowBadges.tsx").program;
  assert.equal(
    findJsxOpenings(badgesAst, el => Boolean(getJsxAttr(el, "includePrimaryStatus"))).length,
    0,
    "SidebarThreadActionSlot 不得在主状态左侧叠加副态徽章",
  );
  const sidebarAst = loadPhase4Ast("apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx").program;
  let guardedByNotReadOnly = false;
  walkAst(sidebarAst, node => {
    if (
      node.type === "ConditionalExpression" &&
      node.test?.type === "UnaryExpression" &&
      node.test.operator === "!" &&
      getMemberChain(node.test.argument)?.join(".") === "readOnly" &&
      findJsxOpenings(node.consequent, el => getJsxTagName(el) === "button" && getJsxAttrString(el, "data-row-menu-button") === "true").length > 0
    ) {
      guardedByNotReadOnly = true;
    }
  });
  assert.equal(guardedByNotReadOnly, true, "LP-0182：项目行设备级 readOnly 时须不渲染行菜单按钮");
});

const sidebarTreeMod = await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/sidebarTree.ts");

test("[LP-0036] 优先事项移出回执防倒退、批量部分移出后台补拉与中止旧请求、快照剥离进程内版本与重启新代次、同版本缺完整可清除名单补拉（搬运 06-sidebar:2360,2381,2455,2491）", async () => {
  const clock = createFakeClock();
  const persistedSnapshots = [];
  const loads = [];
  let loadHandler = async () => ({ recent: [], pinnedThreads: [], projects: [], recentPriorityIds: [], recentPriorityClearableIds: [] });
  let actionHandler = async () => ({ ok: true });
  const store = createSidebarStore({ now: () => clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  store.getState().setScope("dev-36");
  const controller = sidebarControllerMod.createSidebarController({
    sidebarStore: store,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    isDocumentHidden: () => false,
    onPersistDisplaySnapshot: snap => persistedSnapshots.push(snap),
    transport: {
      getDeviceId: () => "dev-36",
      getScope: () => "dev-36",
      getReadOnly: () => false,
      request: async (url, init) => {
        if (url === "/api/read/sidebar") {
          loads.push(init);
          return loadHandler(init);
        }
        return { ok: true };
      },
      action: async (name, payload, opts) => actionHandler(name, payload, opts),
      readReceipt: async () => ({ state: "completed", result: { ok: true } }),
    },
  });

  // 1) C2-0563（06-sidebar:2360）：旧移出回执（priorityRevision=43 < 45）不得倒退较新名单，且不得发起多余侧栏加载
  store.getState().syncPrioritySnapshot({
    priorityRevision: 45,
    recentPriorityIds: ["idle-second", "pinned-unread"],
    recentPriorityClearableIds: ["idle-second"],
    recentPriorityClearableComplete: true,
  });
  actionHandler = async () => ({
    ok: true,
    removed: 1,
    removedIds: ["idle-second"],
    recentPriorityIds: ["stale-rev-43-only"],
    priorityRevision: 43,
  });
  await controller.clearRecentPriority(["idle-second"], { single: true });
  assert.deepEqual(store.getState().recentPriorityIds, ["idle-second", "pinned-unread"], "更低 priorityRevision 的回执不得倒退覆盖已同步的更新侧栏名单");
  assert.equal(loads.length, 0, "staleByRev 且 recentPriorityClearableComplete!==false 时不得发起多余侧栏加载");

  // 2) C2-0564（06-sidebar:2381）：批量部分移出立即更新并后台非阻塞补拉，再次移出中止旧请求并补发新拉取
  store.getState().syncPrioritySnapshot({
    priorityRevision: 45,
    recentPriorityIds: ["idle-second", "idle-third", "pinned-unread"],
    recentPriorityClearableIds: ["idle-second", "idle-third"],
    recentPriorityClearableComplete: true,
  });
  let releaseBackgroundLoad;
  let firstSignalAborted = false;
  loadHandler = async init => {
    init?.signal?.addEventListener?.("abort", () => {
      firstSignalAborted = true;
    });
    await new Promise(resolve => {
      releaseBackgroundLoad = resolve;
    });
    return { recent: [], pinnedThreads: [], projects: [], recentPriorityIds: ["idle-third", "pinned-unread"], recentPriorityClearableIds: ["idle-third"] };
  };
  actionHandler = async () => ({
    ok: true,
    removed: 1,
    removedIds: ["idle-second"],
    recentPriorityIds: ["idle-third", "pinned-unread"],
    priorityRevision: 46,
  });
  await controller.clearRecentPriority(["idle-second", "idle-third"]);
  assert.deepEqual(store.getState().recentPriorityIds, ["idle-third", "pinned-unread"], "部分移出时已确认移出的项应立即从界面移除，不阻塞等待后台刷新完成");
  assert.equal(loads.length, 1, "部分移出须在后台非阻塞触发一次 fresh loadSidebar 同步保留项最新状态");
  assert.equal(loads[0]?.resourcePriority, "background");

  // 再次移出时旧在途 loadSidebar 必须被 abort，且在后台补发第 2 次拉取
  loadHandler = async () => ({ recent: [], pinnedThreads: [], projects: [], recentPriorityIds: ["pinned-unread"], recentPriorityClearableIds: [] });
  actionHandler = async () => ({
    ok: true,
    removed: 1,
    removedIds: ["idle-third"],
    recentPriorityIds: ["pinned-unread"],
    priorityRevision: 47,
  });
  await controller.clearRecentPriority(["idle-third"], { single: true });
  assert.equal(firstSignalAborted, true, "递增 loadVersion 时必须中止旧在途 sidebarRequest");
  assert.equal(loads.length, 2, "中止旧在途侧栏请求后必须在后台补发 fresh loadSidebar，不丢非优先事项更新");
  releaseBackgroundLoad?.();
  await new Promise(resolve => setTimeout(resolve, 0));

  // 3) C2-0565（06-sidebar:2455）：冷启动持久化快照剥离 priorityRevision / priorityEpoch / recentPriorityClearableComplete，服务重启换新 epoch 接受低版本并后台补拉
  persistedSnapshots.length = 0;
  loads.length = 0;
  loadHandler = async () => ({
    recent: [
      { id: "idle-second", title: "空闲", status: { type: "idle" } },
      { id: "pinned-unread", title: "未读", hasUnreadTurn: true },
    ],
    pinnedThreads: [],
    projects: [],
    priorityEpoch: "epoch-old",
    priorityRevision: 500,
    recentPriorityIds: ["idle-second", "pinned-unread"],
    recentPriorityClearableIds: ["idle-second"],
    recentPriorityClearableComplete: true,
  });
  await controller.loadSidebar({ fresh: true });
  assert.equal(persistedSnapshots.length, 1, "loadSidebar 提交快照后必须持久化冷启动展示快照");
  assert.equal("priorityRevision" in persistedSnapshots[0], false, "冷启动缓存不得持久化进程内 priorityRevision");
  assert.equal("priorityEpoch" in persistedSnapshots[0], false, "冷启动缓存不得持久化进程内 priorityEpoch");
  assert.equal("recentPriorityClearableComplete" in persistedSnapshots[0], false, "冷启动缓存不得持久化 recentPriorityClearableComplete");

  loads.length = 0;
  persistedSnapshots.length = 0;
  loadHandler = async () => ({ recent: [], pinnedThreads: [], projects: [], recentPriorityIds: ["pinned-unread"], recentPriorityClearableIds: [] });
  actionHandler = async () => ({
    ok: true,
    removed: 1,
    removedIds: ["idle-second"],
    recentPriorityIds: ["pinned-unread"],
    priorityRevision: 1,
    priorityEpoch: "epoch-restarted",
  });
  await controller.clearRecentPriority(["idle-second"], { single: true });
  assert.deepEqual(store.getState().recentPriorityIds, ["pinned-unread"], "跨服务重启（priorityEpoch 变化）即使 priorityRevision 归零也必须立即应用新权威名单");
  assert.equal(store.getState().priorityEpoch, "epoch-restarted");
  assert.equal(store.getState().priorityRevision, 1);
  assert.equal(loads.length, 1, "跨服务重启后应在后台补拉一次全量侧栏");
  assert.equal(loads[0]?.resourcePriority, "background");
  assert.ok(persistedSnapshots.length >= 1, "移出回执应用后必须同步持久化剥离版本的展示快照");
  assert.equal("priorityRevision" in persistedSnapshots[0], false);
  assert.equal("priorityEpoch" in persistedSnapshots[0], false);
  assert.equal("recentPriorityClearableComplete" in persistedSnapshots[0], false);
  await new Promise(resolve => setTimeout(resolve, 0));

  // 4) C2-0566（06-sidebar:2491）：同版本 staleByRev 且 recentPriorityClearableComplete=false 时触发 1 次非阻塞后台补拉
  loads.length = 0;
  let releaseClearableBackfill;
  loadHandler = async () => {
    await new Promise(resolve => {
      releaseClearableBackfill = resolve;
    });
    return {
      recent: [],
      pinnedThreads: [],
      projects: [],
      recentPriorityIds: ["pinned-unread"],
      recentPriorityClearableIds: [],
      recentPriorityClearableComplete: true,
    };
  };
  store.getState().syncPrioritySnapshot({
    priorityEpoch: "epoch-restarted",
    priorityRevision: 50,
    recentPriorityClearableComplete: false,
    recentPriorityIds: ["idle-second", "pinned-unread"],
    recentPriorityClearableIds: ["idle-second"],
  });
  actionHandler = async () => ({
    ok: true,
    removed: 1,
    removedIds: ["idle-second"],
    recentPriorityIds: ["pinned-unread"],
    priorityRevision: 50,
    priorityEpoch: "epoch-restarted",
  });
  await controller.clearRecentPriority(["idle-second"], { single: true });
  assert.equal(loads.length, 1, "staleByRev 且 recentPriorityClearableComplete=false 时必须触发后台补拉");
  assert.equal(loads[0]?.resourcePriority, "background", "同版本缺完整可清除名单补拉必须为非阻塞后台拉取");
  releaseClearableBackfill?.();

  // 5) 回执 removed=0 时必须清理预先登记的回声抑制键，不残留 30 秒误抑
  let capturedReceiptId = "";
  actionHandler = async (_name, _payload, opts) => {
    capturedReceiptId = opts?.receiptId ?? "";
    return { ok: true, removed: 0 };
  };
  loads.length = 0;
  loadHandler = async () => ({ recent: [], pinnedThreads: [], projects: [], recentPriorityIds: ["pinned-unread"], recentPriorityClearableIds: [] });
  await controller.clearRecentPriority(["pinned-unread"], { single: true });
  assert.ok(capturedReceiptId);
  assert.equal(store.getState().isPriorityRefreshSuppressed(`req:${capturedReceiptId}`), false, "removed=0 时须撤销预先登记的回声抑制键");

  controller.dispose();
  store.getState().dispose();
});

test("[LP-0044] 侧栏按压期冻结项目视图与最近视图后台重排，click 立即解锁、拖出下帧补绘、右键不阻塞（搬运 13-context-menu-live-store:3738）", () => {
  assert.equal(typeof sidebarTreeMod.createPressFreezeGate, "function", "sidebarTree 须导出 createPressFreezeGate 供项目与最近视图共用");
  const clock = createFakeClock();
  const root = createFakeEventTarget();
  const win = createFakeEventTarget();
  const t3Row = {
    nodeType: 1,
    closest: selector => (selector.includes(".thread-row") ? t3Row : null),
    contains: node => node === t3Row,
  };
  const outsideNode = { nodeType: 1, closest: () => null };
  const store = createSidebarStore({ now: () => clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  const gate = sidebarTreeMod.createPressFreezeGate();
  const disposeGuard = shellModel.installSidebarPressGuard({
    root,
    win,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onPressingChange: pressing => store.getState().setSidebarPressing(pressing),
  });

  // 初始顺序 [t1, t2, t3]
  const snap1 = [
    { id: "t1", title: "会话一" },
    { id: "t2", title: "会话二" },
    { id: "t3", title: "会话三" },
  ];
  const renderOrder = live => gate.resolve(live, store.getState().priorityDemotionState.pressingSidebar);
  assert.deepEqual(
    renderOrder(snap1).map(x => x.id),
    ["t1", "t2", "t3"],
  );

  // 1) 左键 pointerdown 按压期间后台重排 [t3, t1, t2] 与改名必须延后，不移动 DOM
  root.dispatch("pointerdown", { target: t3Row, pointerId: 7, button: 0, isPrimary: true });
  assert.equal(store.getState().priorityDemotionState.pressingSidebar, true);
  const snap2 = [
    { id: "t3", title: "会话三（后台更新）" },
    { id: "t1", title: "会话一" },
    { id: "t2", title: "会话二" },
  ];
  assert.deepEqual(
    renderOrder(snap2).map(x => x.id),
    ["t1", "t2", "t3"],
    "按压期间后台重排必须冻结，不得在 mouseup 前移动行导致浏览器吞掉 click",
  );
  assert.equal(gate.hasDeferredUpdate(), true);

  // pointerup 同行释放当帧仍保持冻结以保护同步 click 派发
  win.dispatch("pointerup", { target: t3Row, pointerId: 7, type: "pointerup" });
  assert.deepEqual(
    renderOrder(snap2).map(x => x.id),
    ["t1", "t2", "t3"],
    "pointerup 当帧尚未进入 click 前必须保持冻结",
  );

  // click 命中后立即解锁并呈现最新后台顺序与标题
  root.dispatch("click", { target: t3Row });
  assert.equal(store.getState().priorityDemotionState.pressingSidebar, false);
  const afterClick = renderOrder(snap2);
  assert.deepEqual(
    afterClick.map(x => x.id),
    ["t3", "t1", "t2"],
    "click 解锁后必须立即呈现最新后台顺序",
  );
  assert.equal(afterClick[0].title, "会话三（后台更新）");

  // 2) 按压后拖出释放（无 click）：当帧冻结，下一宏任务（0ms）自动补绘最新顺序
  const snap3 = [
    { id: "t1", title: "会话一（拖出释放后补绘）" },
    { id: "t3", title: "会话三（后台更新）" },
    { id: "t2", title: "会话二" },
  ];
  root.dispatch("pointerdown", { target: t3Row, pointerId: 8, button: 0, isPrimary: true });
  assert.deepEqual(
    renderOrder(snap3).map(x => x.id),
    ["t3", "t1", "t2"],
  );
  win.dispatch("pointerup", { target: outsideNode, pointerId: 8, type: "pointerup" });
  assert.deepEqual(
    renderOrder(snap3).map(x => x.id),
    ["t3", "t1", "t2"],
  );
  clock.advance(0);
  const afterDragRelease = renderOrder(snap3);
  assert.deepEqual(
    afterDragRelease.map(x => x.id),
    ["t1", "t3", "t2"],
    "无 click 的拖出 pointerup 释放后须在下一宏任务补绘延后的后台侧栏更新",
  );
  assert.equal(afterDragRelease[0].title, "会话一（拖出释放后补绘）");

  // 3) 右键（button === 2）按压不得阻塞侧栏重绘
  const snap4 = [
    { id: "t1", title: "会话一（拖出释放后补绘）" },
    { id: "t3", title: "会话三（后台更新）" },
    { id: "t2", title: "会话二（右键不阻塞）" },
  ];
  root.dispatch("pointerdown", { target: t3Row, pointerId: 9, button: 2, isPrimary: true });
  assert.equal(store.getState().priorityDemotionState.pressingSidebar, false);
  assert.equal(renderOrder(snap4)[2].title, "会话二（右键不阻塞）");

  // 4) 校验 WorkspaceSidebar 与 VirtualizedSidebarList 均已接入按压期冻结守卫
  const sidebarSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  const virtualSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/virtual/VirtualizedSidebarList.tsx"), "utf8");
  assert.match(sidebarSrc, /priorityDemotionState\.pressingSidebar/, "WorkspaceSidebar 须订阅 pressingSidebar 驱动列表按压冻结");
  assert.match(sidebarSrc, /createPressFreezeGate/, "WorkspaceSidebar 须用 createPressFreezeGate 冻结项目树与最近视图后台重排");
  assert.match(sidebarSrc, /freezeUpdates=/, "WorkspaceSidebar 须向 VirtualizedSidebarList 传入 freezeUpdates");
  assert.match(virtualSrc, /freezeUpdates/, "VirtualizedSidebarList 须支持 freezeUpdates 按压冻结平铺条目");
  assert.match(virtualSrc, /createPressFreezeGate/, "VirtualizedSidebarList 须通过 createPressFreezeGate 冻结 flatItems");

  disposeGuard();
  store.getState().dispose();
});

// ============================================================================
// LPK-sidebar-events-01: LP-0410 / LP-0255 / LP-0301 / LP-0040 / LP-0035 / LP-0300 / LP-0307
// ============================================================================

async function createSidebarEventsRuntimeFixture(opts = {}) {
  const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const sessionStore = sessionStoreMod.useSessionStore;
  sessionStore.getState().syncFromCoreState({ sidebar: null, selectedThreadId: null, readOnly: false });
  const sidebarStore = createSidebarStore(opts.sidebarStoreOpts);
  const threadLiveStore = threadLiveStoreMod.createThreadLiveStore(opts.liveStoreOpts);
  const receiptStore = createReceiptStore();
  return { sessionStore, sidebarStore, threadLiveStore, receiptStore, createConversationController };
}

test("[LP-0410] conversationController 统一复用 isDeferredToolOutputStub 校验 deferOutput 存根，支持 blob_id/byte_len，拒绝非法存根且绝不扫描 result 业务字段（搬运 object-capabilities.test.mjs）", async () => {
  const { sessionStore, sidebarStore, threadLiveStore, receiptStore, createConversationController } = await createSidebarEventsRuntimeFixture();
  const hydratedCalls = [];
  const transport = {
    requestJson: async (apiPath, body) => {
      if (apiPath === "/api/read/hydrateOutput") {
        hydratedCalls.push(body);
        return { content: `hydrated:${body?.blobId}` };
      }
      if (apiPath === "/api/read/thread") {
        return { thread: { id: "t-defer", title: "defer" } };
      }
      if (apiPath === "/api/read/history") {
        return {
          data: [
            {
              id: "turn-1",
              status: "completed",
              items: [
                {
                  id: "fc-1",
                  type: "fileChange",
                  status: "completed",
                  changes: [
                    // 合法 snake_case 存根：应被自动水合
                    { path: "a.ts", status: "completed", diff: { deferred: true, blob_id: "blob-snake", byte_len: 120, previewText: "+ok" } },
                    // 非法负数 byteLen：必须拒绝
                    { path: "b.ts", status: "completed", diff: { deferred: true, blobId: "blob-neg", byteLen: -1 } },
                    // 非法非字符串 preview：必须拒绝
                    { path: "c.ts", status: "completed", diff: { deferred: true, blobId: "blob-bad-preview", byteLen: 50, preview: 123 } },
                  ],
                },
                {
                  id: "mcp-1",
                  type: "mcpToolCall",
                  status: "completed",
                  // 常规业务 JSON 含 deferred:true + blobId：严禁被当作 deferOutput 存根覆写
                  result: { deferred: true, blobId: "blob-biz", orderId: 42 },
                  output: { deferred: true, blob_id: "blob-cmd", bytes: 64 },
                },
              ],
            },
          ],
          nextCursor: null,
        };
      }
      return {};
    },
    getAuthScope: () => "dev-410",
  };
  const controller = createConversationController({
    transport,
    initialThreadId: "t-defer",
    sessionStore,
    sidebarStore,
    threadLiveStore,
    receiptStore,
  });
  await controller.reloadThread("t-defer");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(
    hydratedCalls.map(c => c.blobId),
    ["blob-snake"],
    "自动 fileChange 水合必须支持 blob_id/byte_len 且严格拒绝负数 byteLen 与非字符串 preview",
  );
  const fcAfter = threadLiveStore.getState().byThreadId["t-defer"].turns[0].items[0];
  assert.equal(fcAfter.changes[0].diff, "hydrated:blob-snake");
  assert.equal(typeof fcAfter.changes[1].diff, "object");
  assert.equal(typeof fcAfter.changes[2].diff, "object");

  // 对 mcp-1 的合法白名单字段 output (blob_id: "blob-cmd") 水合成功
  const resCmd = await controller.hydrateToolOutput("t-defer", { blobId: "blob-cmd", itemId: "mcp-1", turnId: "turn-1" });
  assert.equal(resCmd.hydrated, true);
  assert.equal(threadLiveStore.getState().byThreadId["t-defer"].turns[0].items[1].output, "hydrated:blob-cmd");

  // 对 result 中的业务 JSON（非白名单字段）发起水合：绝不能覆盖 result 业务对象
  await controller.hydrateToolOutput("t-defer", { blobId: "blob-biz", turnId: "turn-1" });
  assert.deepEqual(
    threadLiveStore.getState().byThreadId["t-defer"].turns[0].items[1].result,
    { deferred: true, blobId: "blob-biz", orderId: 42 },
    "applyHydratedContent 严禁扫描非白名单业务字段 result",
  );
  controller.dispose();
  sidebarStore.getState().dispose();
});

test("[LP-0255] 正文压缩小事件 remote/resync(antigravity_checkpoint)：无关线程忽略、缺轮次或锚点标脏不改正文、命中原位合并去重且仅手动触发一次生命周期（搬运 11-compaction-fork-scheduled.case.mjs:719）", async () => {
  const { sessionStore, sidebarStore, threadLiveStore, receiptStore } = await createSidebarEventsRuntimeFixture();
  let renders = 0;
  let unappliedDispatches = 0;
  let lifecycle = 0;
  let resyncThreadCalls = 0;
  let sidebarRefreshes = 0;

  sessionStore.getState().syncFromCoreState({ selectedThreadId: "thread" });
  threadLiveStore.getState().ingestTurnsPatch("thread", {
    mode: "replace",
    turns: [{ id: "turn", status: "completed", items: [{ id: "answer" }, { id: "next" }] }],
    syncState: "live",
  });
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    sessionStore,
    sidebarStore,
    threadLiveStore,
    receiptStore,
    onAnchoredCompaction: payload => {
      if (payload.applied) renders += 1;
      else unappliedDispatches += 1;
    },
    onCompactionLifecycle: () => {
      lifecycle += 1;
    },
    onResyncThread: () => {
      resyncThreadCalls += 1;
    },
    onScheduleSidebarRefresh: () => {
      sidebarRefreshes += 1;
    },
  });

  const sendAnchored = (threadId, entries) =>
    bridge.receive({
      method: "remote/resync",
      params: { threadId, reason: "antigravity_checkpoint", transcriptUpdates: entries },
    });
  const start = {
    turnId: "turn",
    afterItemId: "answer",
    item: { type: "contextCompaction", id: "op", completed: false },
  };
  const checkpoint = {
    turnId: "turn",
    item: { type: "contextCompaction", id: "checkpoint", completed: true, beforeItemId: "next" },
  };

  sendAnchored("wrong", [start]);
  assert.equal(renders, 0, "无关线程的锚点事件不得影响当前线程");
  assert.equal(unappliedDispatches, 0);
  assert.equal(threadLiveStore.getState().byThreadId.thread.syncState, "live");

  sendAnchored("thread", [start, { ...start, afterItemId: "absent" }]);
  sendAnchored("thread", [{ ...start, turnId: "missing" }]);
  assert.equal(renders, 0, "整批定位成功前不改正文");
  assert.equal(unappliedDispatches, 2, "无法定位的锚点必须通知该线程订阅面板补拉");
  assert.equal(threadLiveStore.getState().byThreadId.thread.syncState, "stale", "无法定位的锚点必须将 liveStore 标脏");
  assert.equal(sidebarRefreshes, 2, "当前选中线程无法定位锚点时应调度侧栏刷新");

  // 恢复 live 状态后测试锚点命中
  threadLiveStore.getState().ingestThreadMeta("thread", { syncState: "live" });
  const beforeResync = resyncThreadCalls;
  sendAnchored("thread", [start]);
  assert.equal(renders, 1, "锚点定位成功后通知订阅面板刷新");
  sendAnchored("thread", [checkpoint, checkpoint]);
  assert.equal(renders, 2);
  assert.equal(resyncThreadCalls, beforeResync, "锚点原位合并成功不得退化为整会话全量重拉");
  assert.deepEqual(
    threadLiveStore.getState().byThreadId.thread.turns[0].items.map(i => i.id),
    ["answer", "op", "checkpoint", "next"],
  );
  assert.equal(lifecycle, 1, "仅带 afterItemId 的手动开始条目触发一次生命周期，自动完成不影响执行锁");
  sidebarStore.getState().dispose();
});

test("[LP-0301] AGY 子代理卡片合并经 mergeItemProjection 保留已绑定 agentThreadId 与已核对终态，支持 item/updated 续跑唤醒并防历史刷新倒退（搬运 14-skeleton-scheduled-redesign.case.mjs:620）", async () => {
  const { sessionStore, sidebarStore, threadLiveStore, receiptStore, createConversationController } = await createSidebarEventsRuntimeFixture();
  const parentId = "antigravity-027a2c7f-9939-46e3-a555-607bfd5db7c7";
  const childId = "antigravity-agent-027a2c7f-9939-46e3-a555-607bfd5db7c7__945a55fc-4560-4180-8d04-304de672710a";
  const unbound = {
    id: "agy-tool-call_1",
    type: "collabAgentToolCall",
    source: "antigravity",
    tool: "spawn_agent",
    displayName: "Frontend Stream Render Auditor",
    displayStatus: "active",
    status: "inProgress",
  };
  const bound = { ...unbound, agentThreadId: childId };
  const reconciled = { ...bound, displayStatus: "completed", status: "completed", completedAtMs: 5000 };

  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    sessionStore,
    sidebarStore,
    threadLiveStore,
    receiptStore,
  });

  // 1) 写入已核对终态
  threadLiveStore.getState().ingestTurnsPatch(parentId, {
    mode: "replace",
    turns: [{ id: "t1", status: "completed", items: [reconciled] }],
  });

  // 2) 无 ID（undefined / null / "" / "   "）的迟到 item/updated / item/started 不得覆盖 agentThreadId 与已核对终态
  for (const nullish of [undefined, null, "", "   "]) {
    const incoming = { ...unbound, completedAtMs: 2000 };
    if (nullish !== undefined) incoming.agentThreadId = nullish;
    bridge.receive({ method: "item/updated", params: { threadId: parentId, turnId: "t1", item: incoming } });
    const item = threadLiveStore.getState().byThreadId[parentId].turns[0].items[0];
    assert.equal(item.agentThreadId, childId, `agentThreadId=${String(nullish)} 不得抹除已绑定 ID`);
    assert.equal(item.displayStatus, "completed");
    assert.equal(item.status, "completed");
  }

  // 3) turn/completed 携带的活跃态快照（fromTurnCompleted）不得将已核对终态回退为 active
  bridge.receive({
    method: "turn/completed",
    params: { threadId: parentId, turn: { id: "t1", status: "completed", items: [{ ...bound, displayStatus: "active", status: "inProgress" }] } },
  });
  let afterTurnCompleted = threadLiveStore.getState().byThreadId[parentId].turns[0].items[0];
  assert.equal(afterTurnCompleted.agentThreadId, childId);
  assert.equal(afterTurnCompleted.displayStatus, "completed");
  assert.equal(afterTurnCompleted.status, "completed");

  // 4) 真实后端 item/updated 携带同一 agentThreadId 续跑唤醒：允许从 completed 切回 active 且不继承旧 completedAtMs
  bridge.receive({
    method: "item/updated",
    params: { threadId: parentId, turnId: "t1", item: { ...bound, displayStatus: "active", status: "inProgress" } },
  });
  const reactivated = threadLiveStore.getState().byThreadId[parentId].turns[0].items[0];
  assert.equal(reactivated.agentThreadId, childId);
  assert.equal(reactivated.displayStatus, "active");
  assert.equal(reactivated.status, "inProgress");
  assert.equal(reactivated.completedAtMs, undefined, "同 ID 续跑唤醒不得继承旧 completedAtMs");

  // 5) 历史刷新合并全路径：
  let nextHistoryItems = [];
  const controller = createConversationController({
    transport: {
      requestJson: async apiPath => {
        if (apiPath === "/api/read/thread") return { thread: { id: parentId } };
        if (apiPath === "/api/read/history") return { data: [{ id: "t1", status: "completed", items: nextHistoryItems }], nextCursor: null };
        return {};
      },
      getAuthScope: () => "dev-301",
    },
    initialThreadId: parentId,
    sessionStore,
    sidebarStore,
    threadLiveStore,
    receiptStore,
  });

  // 5a) live 为活跃态（含旧 remoteItemCompleted）合并服务端已核对终态 -> 升级为 completed
  threadLiveStore.getState().ingestTurnsPatch(parentId, {
    mode: "replace",
    turns: [{ id: "t1", status: "completed", items: [{ ...bound, remoteItemCompleted: true }] }],
  });
  nextHistoryItems = [reconciled];
  await controller.reloadThread(parentId);
  assert.equal(threadLiveStore.getState().byThreadId[parentId].turns[0].items[0].displayStatus, "completed");
  assert.equal(threadLiveStore.getState().byThreadId[parentId].turns[0].items[0].agentThreadId, childId);

  // 5b) live 已核对终态合并迟到无 ID 活跃态快照 -> 保持 completed 与 agentThreadId
  nextHistoryItems = [unbound];
  await controller.reloadThread(parentId);
  assert.equal(threadLiveStore.getState().byThreadId[parentId].turns[0].items[0].displayStatus, "completed");
  assert.equal(threadLiveStore.getState().byThreadId[parentId].turns[0].items[0].agentThreadId, childId);

  // 5c) active -> active 合并（快照显式 agentThreadId: null）-> 保留已绑定 agentThreadId
  threadLiveStore.getState().ingestTurnsPatch(parentId, {
    mode: "replace",
    turns: [{ id: "t1", status: "completed", items: [bound] }],
  });
  nextHistoryItems = [{ ...unbound, agentThreadId: null }];
  await controller.reloadThread(parentId);
  assert.equal(threadLiveStore.getState().byThreadId[parentId].turns[0].items[0].agentThreadId, childId);
  assert.equal(threadLiveStore.getState().byThreadId[parentId].turns[0].items[0].displayStatus, "active");

  controller.dispose();
  sidebarStore.getState().dispose();
});

test("[LP-0040] Claude 统一 item/updated 正式编号单调更新防倒退防覆盖已完成正文 + sidebarController 冷启动旧缓存清洗合成项目与 externalWriter（搬运 09-claude-codex-history-models.case.mjs:4930,5973）", async () => {
  const { sessionStore, sidebarStore, threadLiveStore, receiptStore } = await createSidebarEventsRuntimeFixture();
  let sidebarRefreshes = 0;
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    sessionStore,
    sidebarStore,
    threadLiveStore,
    receiptStore,
    onScheduleSidebarRefresh: () => {
      sidebarRefreshes += 1;
    },
  });

  // 1) Claude 统一 item/updated 正式编号单调更新保护（搬运并按阶段 0.5 演进 09-claude-codex-history-models.case.mjs:4930）
  const canonical = {
    id: "turn",
    _nativeUserId: "native-user",
    _process: "generation",
    status: "inProgress",
    items: [
      { id: "user", type: "userMessage", text: "question" },
      { id: "msg_1-0", type: "agentMessage", text: "正式 **Markdown** 正文", status: "completed" },
    ],
  };
  const baseEvent = {
    threadId: "claude-stream",
    thread: { id: "claude-stream", status: { type: "active" }, queuedMessages: [], queuedEdits: [] },
    turns: [canonical],
    turnIds: ["turn"],
  };
  bridge.receive({ method: "claude/history/updated", params: baseEvent });
  const revAfterCanonical = threadLiveStore.getState().byThreadId["claude-stream"].turnsRev;
  const sendItemUpdate = (itemId, text, status = "inProgress", threadId = "claude-stream") =>
    bridge.receive({
      method: "item/updated",
      params: {
        threadId,
        turnId: "turn",
        item: { id: itemId, type: "agentMessage", text, status },
      },
    });

  // 同编号已完成正式正文不能被迟到的 inProgress item/updated 覆盖回退
  sendItemUpdate("msg_1-0", "旧的流式片段");
  const sliceAfterStale = threadLiveStore.getState().byThreadId["claude-stream"];
  assert.equal(sliceAfterStale.turns[0].items.length, 2);
  assert.equal(sliceAfterStale.turns[0].items[1].id, "msg_1-0", "迟到流式更新不能把正式回复替换掉");
  assert.equal(sliceAfterStale.turns[0].items[1].text, "正式 **Markdown** 正文");
  assert.equal(sliceAfterStale.turns[0].items[1].status, "completed");
  assert.equal(sliceAfterStale.turnsRev, revAfterCanonical, "无效迟到更新不递增 turnsRev 触发页面重绘");

  // 新段落经 item/updated 使用正式编号推入
  sendItemUpdate("msg_2-0", "下一段回复");
  const sliceAfterValid = threadLiveStore.getState().byThreadId["claude-stream"];
  assert.equal(sliceAfterValid.turns[0].items[0].text, "question");
  assert.equal(sliceAfterValid.turns[0].items[1].text, "正式 **Markdown** 正文");
  assert.equal(sliceAfterValid.turns[0].items[2].id, "msg_2-0");
  assert.equal(sliceAfterValid.turns[0].items[2].text, "下一段回复");

  // 同编号缩短文本不得倒退且不递增 turnsRev
  const revBeforeShort = sliceAfterValid.turnsRev;
  sendItemUpdate("msg_2-0", "下一段");
  assert.equal(threadLiveStore.getState().byThreadId["claude-stream"].turns[0].items[2].text, "下一段回复");
  assert.equal(threadLiveStore.getState().byThreadId["claude-stream"].turnsRev, revBeforeShort);

  // 同编号重复相同文本也不递增 turnsRev
  sendItemUpdate("msg_2-0", "下一段回复");
  assert.equal(threadLiveStore.getState().byThreadId["claude-stream"].turnsRev, revBeforeShort);

  // 同编号单调增长正常推进（含末尾换行）且迟到去尾换行帧不得倒退
  sendItemUpdate("msg_2-0", "下一段回复继续\n\n");
  assert.equal(threadLiveStore.getState().byThreadId["claude-stream"].turns[0].items[2].text, "下一段回复继续\n\n");
  const revBeforeTrimmedStale = threadLiveStore.getState().byThreadId["claude-stream"].turnsRev;
  sendItemUpdate("msg_2-0", "下一段回复继续");
  assert.equal(threadLiveStore.getState().byThreadId["claude-stream"].turns[0].items[2].text, "下一段回复继续\n\n", "仅缺少末尾换行的迟到帧不得回退正文");
  assert.equal(threadLiveStore.getState().byThreadId["claude-stream"].turnsRev, revBeforeTrimmedStale);

  // 进行中收到滞后 claude/history/updated（不含刚推的 msg_2-0 或同编号未完成文本更短）不得截断或抹除已上屏流式正文
  bridge.receive({
    method: "claude/history/updated",
    params: {
      ...baseEvent,
      turns: [{ ...canonical, items: [...canonical.items, { id: "msg_2-0", type: "agentMessage", text: "下一段", status: "inProgress" }] }],
    },
  });
  assert.equal(
    threadLiveStore.getState().byThreadId["claude-stream"].turns[0].items[2]?.text,
    "下一段回复继续\n\n",
    "滞后 claude/history/updated 不得截断同编号未完成流式正文",
  );
  bridge.receive({
    method: "claude/history/updated",
    params: { ...baseEvent, turns: [canonical] },
  });
  assert.equal(
    threadLiveStore.getState().byThreadId["claude-stream"].turns[0].items[2]?.id,
    "msg_2-0",
    "滞后 claude/history/updated 不得抹除同轮刚到达的未完成流式正文",
  );
  assert.equal(threadLiveStore.getState().byThreadId["claude-stream"].turns[0].items[2]?.text, "下一段回复继续\n\n");

  // 正式快照落定同编号 msg_2-0 为 completed 后，同编号迟到 item/updated 必须被忽略
  bridge.receive({
    method: "claude/history/updated",
    params: {
      ...baseEvent,
      turns: [
        {
          ...canonical,
          items: [...canonical.items, { id: "msg_2-0", type: "agentMessage", text: "下一段**回复**继续", status: "completed" }],
        },
      ],
    },
  });
  const revAfterSecondCanonical = threadLiveStore.getState().byThreadId["claude-stream"].turnsRev;
  sendItemUpdate("msg_2-0", "下一段回复的迟到片段");
  const sliceAfterCompleted = threadLiveStore.getState().byThreadId["claude-stream"];
  assert.deepEqual(
    sliceAfterCompleted.turns[0].items.map(item => item.id),
    ["user", "msg_1-0", "msg_2-0"],
  );
  assert.equal(sliceAfterCompleted.turns[0].items[2].text, "下一段**回复**继续");
  assert.equal(sliceAfterCompleted.turns[0].items[2].status, "completed");
  assert.equal(sliceAfterCompleted.turnsRev, revAfterSecondCanonical);

  const refreshesBefore = sidebarRefreshes;
  sendItemUpdate("msg_other-0", "其他会话流式片段", "inProgress", "another");
  assert.equal(sidebarRefreshes, refreshesBefore, "其他会话的流式 item/updated 不触发重复侧栏读取");

  // 2) 旧服务缓存去除合成项目后保留无项目会话及已有项目名称和顺序（搬运 09-claude-codex-history-models.case.mjs:5973）
  const controller = sidebarControllerMod.createSidebarController({
    transport: { request: async () => ({}), getDeviceId: () => "dev-40", getScope: () => "dev-40" },
    sidebarStore,
    sessionStore,
  });
  assert.equal(typeof controller.applyCachedSidebarSnapshot, "function", "sidebarController 必须提供冷启动缓存装载与清洗入口");
  const cleaned = controller.applyCachedSidebarSnapshot({
    nativeBridge: "harness",
    recent: [
      {
        id: "loose",
        projectId: "workspace-old",
        externalWriter: true,
        displayStatus: { state: "occupied", label: "旧占用状态" },
      },
      { id: "assigned", projectId: "saved-z" },
    ],
    pinnedThreads: [{ id: "pinned-loose", projectId: "workspace-old" }],
    projects: [
      { id: "saved-z", name: "已保存项目", threads: [{ id: "assigned", projectId: "saved-z" }] },
      { id: "workspace-old", name: "new-chat", synthetic: true, threads: [{ id: "loose" }] },
      { id: "saved-a", name: "空项目", threads: [] },
    ],
  });
  assert.deepEqual(
    cleaned.projects.map(p => p.id),
    ["saved-z", "saved-a"],
  );
  assert.equal(cleaned.recent[0].projectId, null);
  assert.equal(cleaned.recent[0].externalWriter, undefined);
  assert.equal(cleaned.recent[0].displayStatus, undefined);
  assert.equal(cleaned.recent[1].projectId, "saved-z");
  assert.equal(cleaned.pinnedThreads[0].projectId, null);
  assert.equal(cleaned.projects[0].name, "已保存项目");
  assert.deepEqual(
    sessionStore.getState().sidebar?.projects.map(p => p.id),
    ["saved-z", "saved-a"],
  );
  controller.dispose();
  sidebarStore.getState().dispose();
});

test("[LP-0035] 点进未读会话已读后蓝点立消不被旧 priority 留住、完成即退 active 且迟到同轮 started 不复活 live/receipt、冷启动缓存不展示清除按钮（搬运 06-sidebar-prompt-queue-receipts.case.mjs:1220,1254,1287,1929,2003）", async () => {
  const { sessionStore, sidebarStore, threadLiveStore, receiptStore, createConversationController } = await createSidebarEventsRuntimeFixture();

  // 1) 从其他会话点进未读会话：已读回执成功后选中会话全部重复行蓝点立即消失，不被旧 priority.attentionState="unread" 留住
  const unreadRow = {
    id: "t-unread",
    title: "未读会话",
    hasUnreadTurn: true,
    unread: true,
    priority: { attentionState: "unread", active: false, eligible: true },
  };
  sessionStore.getState().syncFromCoreState({
    selectedThreadId: "t-unread",
    sidebar: {
      projects: [{ id: "p1", name: "项目", threads: [{ ...unreadRow }] }],
      threads: [{ ...unreadRow }],
      pinned: [{ ...unreadRow }],
      nextCursor: null,
      hasMore: false,
    },
  });
  threadLiveStore.getState().ingestThreadMeta("t-unread", {
    id: "t-unread",
    hasUnreadTurn: true,
    priority: { attentionState: "unread", active: false, eligible: true },
  });
  const controller = createConversationController({
    transport: {
      requestJson: async (_apiPath, _body, reqOpts) => ({ ok: true, state: "completed", receiptId: reqOpts?.idempotencyKey }),
      getAuthScope: () => "dev-35",
    },
    sessionStore,
    sidebarStore,
    threadLiveStore,
    receiptStore,
  });
  const readRes = await controller.reportThreadRead("t-unread");
  assert.equal(readRes.reported, true);
  const allRowsAfterRead = [
    sessionStore.getState().sidebar.threads[0],
    sessionStore.getState().sidebar.pinned[0],
    sessionStore.getState().sidebar.projects[0].threads[0],
  ];
  for (const row of allRowsAfterRead) {
    assert.equal(resolveSessionStatus(row).state, "idle", "已读回执成功后选中会话全部重复行不得残留 unread 蓝点");
    assert.equal(row.hasUnreadTurn, false);
    assert.equal(row.priority?.attentionState, "idle");
  }
  assert.equal(threadLiveStore.getState().byThreadId["t-unread"].thread.priority?.attentionState, "idle");

  // 2) 当前会话执行时留在原会话：完成后立即退出 active；同轮迟到 turn/started 绝不复活侧栏、liveStore 与 receiptStore
  const runningRow = {
    id: "t-run",
    title: "运行中",
    status: { type: "active" },
    hasUnreadTurn: false,
    priority: { attentionState: "active", active: true, eligible: true },
  };
  sessionStore.getState().syncFromCoreState({
    selectedThreadId: "t-run",
    sidebar: { projects: [], threads: [runningRow], pinned: [], nextCursor: null, hasMore: false },
  });
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    sessionStore,
    sidebarStore,
    threadLiveStore,
    receiptStore,
  });
  bridge.receive({ method: "turn/completed", params: { threadId: "t-run", turn: { id: "turn-1", status: "completed" } } });
  assert.notEqual(resolveSessionStatus(sessionStore.getState().sidebar.threads[0]).state, "running", "完成后立即退出 running/active");
  assert.equal(sessionStore.getState().sidebar.threads[0].priority?.active, false);

  // 同轮迟到的 turn/started 不得复活侧栏 active、liveStore status 或 receiptStore busy
  bridge.receive({ method: "turn/started", params: { threadId: "t-run", turn: { id: "turn-1", status: { type: "active" } } } });
  assert.equal(sessionStore.getState().sidebar.threads[0].priority?.active, false, "迟到同轮 started 不得复活侧栏 active");
  assert.equal(sessionStore.getState().sidebar.threads[0].lastTurnOutcome?.status, "completed");
  assert.notEqual(threadLiveStore.getState().byThreadId["t-run"]?.status?.type, "active", "迟到同轮 started 不得复活 liveStore.status");
  assert.equal(receiptStore.getState().owners.main?.activities.busy ?? false, false, "迟到同轮 started 不得复活 receiptStore.busy");

  // 新一轮 turn-2 started 立即显示 running（图标 sessionActive）
  bridge.receive({ method: "turn/started", params: { threadId: "t-run", turn: { id: "turn-2", status: { type: "active" } } } });
  assert.equal(resolveSessionStatus(sessionStore.getState().sidebar.threads[0]).state, "running");

  // 3) 冷启动展示缓存（statusAuthoritative: false）保留已读优先事项但不输出任何可清除 ID（隐藏可写清除按钮）
  const { sidebarSnapshot } = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/thread-cache.ts");
  const coldSnap = sidebarSnapshot({
    nativeBridge: "harness",
    recent: [{ id: "running", title: "已读优先", priority: { attentionState: "idle", active: false }, hasUnreadTurn: false }],
    pinnedThreads: [],
    projects: [],
    recentPriorityIds: ["running"],
    recentPriorityClearableIds: ["running"],
  });
  sidebarStore.getState().syncPrioritySnapshot(coldSnap);
  assert.equal(sidebarStore.getState().sidebarStatusAuthoritative, false);
  assert.deepEqual(sidebarStore.getState().recentPriorityClearableIds, [], "展示缓存态绝不输出可写清除资格，防移动端冷启动误展示清除按钮");
  const viewCold = prepareRecentSidebarView({
    groups: [],
    recentThreads: coldSnap.recent,
    pinnedThreads: [],
    instances: [],
    instanceFilter: "all",
    query: "",
    recentPriorityIds: sidebarStore.getState().recentPriorityIds,
    recentPriorityClearableIds: sidebarStore.getState().recentPriorityClearableIds,
    showPinned: false,
    pinnedSort: "manual",
    recentLimit: 20,
    nextCursor: null,
    hasMore: false,
    deletedThreadIds: new Set(),
  });
  assert.deepEqual(
    viewCold.priorityThreads.map(t => t.id),
    ["running"],
  );
  assert.deepEqual(viewCold.clearablePriorityIds, []);

  controller.dispose();
  sidebarStore.getState().dispose();
});

test("[LP-0300] 切会话零加载与首读防三段闪烁：SSE CONNECTING 跳过 IDB、离线读 IDB、live+指纹一致免读 history、指纹失配置 transcriptChecking=true、stale 保持画面并发补拉（搬运 13-context-menu-live-store.case.mjs:4504）", async () => {
  const { sessionStore, sidebarStore, threadLiveStore, receiptStore, createConversationController } = await createSidebarEventsRuntimeFixture();
  const cacheCalls = [];
  const threadCalls = [];
  const historyCalls = [];
  const checkingAtHistoryLoad = [];
  let connected = false;
  let streamReadyState = 0; // EventSource.CONNECTING
  let inErrorBackoff = false;
  let nextThreadResponse = id => ({ thread: { id, title: id, status: { type: "idle" } } });

  const controller = createConversationController({
    transport: {
      requestJson: async (apiPath, body) => {
        const tid = body?.threadId;
        if (apiPath === "/api/read/thread") {
          threadCalls.push(tid);
          return nextThreadResponse(tid);
        }
        if (apiPath === "/api/read/history") {
          historyCalls.push(tid);
          checkingAtHistoryLoad.push(Boolean(threadLiveStore.getState().byThreadId[tid]?.transcriptChecking));
          return { data: [], nextCursor: null };
        }
        return {};
      },
      getAuthScope: () => "dev-300",
    },
    sessionStore,
    sidebarStore,
    threadLiveStore,
    receiptStore,
    getStreamState: () => ({ connected, readyState: streamReadyState, inErrorBackoff }),
    readCache: {
      get: async (scope, kind, id) => {
        cacheCalls.push([kind, id]);
        if (kind === "transcript" && id === "first-offline") {
          return { id, turns: [{ id: "cached-t1", status: "completed", items: [{ id: "u1", type: "userMessage", text: "离线快照" }] }] };
        }
        return null;
      },
    },
  });

  // 场景 1：冷启动 SSE CONNECTING（非退避）视作在线态，跳过 IDB 正文缓存
  await controller.selectAndLoadThread("first-online");
  assert.equal(
    cacheCalls.some(([kind, id]) => kind === "transcript" && id === "first-online"),
    false,
    "冷启动 SSE CONNECTING 期间不得读取 IndexedDB 旧正文快照",
  );
  assert.deepEqual(threadCalls, ["first-online"]);
  assert.deepEqual(historyCalls, ["first-online"]);

  // 场景 2：真正离线（connected=false 且 SSE CLOSED=2）保留 IndexedDB 正文回退
  cacheCalls.length = 0;
  threadCalls.length = 0;
  historyCalls.length = 0;
  connected = false;
  streamReadyState = 2;
  await controller.selectAndLoadThread("first-offline");
  assert.equal(
    cacheCalls.some(([kind, id]) => kind === "transcript" && id === "first-offline"),
    true,
    "真正离线首读应保留 IndexedDB 正文回退",
  );
  assert.equal(threadLiveStore.getState().byThreadId["first-offline"]?.turns[0]?.id, "cached-t1");

  // 场景 3：命中 live 状态池且真实指纹一致 -> 零占位、零 /api/read/history、仅静默 /api/read/thread、transcriptChecking=false
  cacheCalls.length = 0;
  threadCalls.length = 0;
  historyCalls.length = 0;
  checkingAtHistoryLoad.length = 0;
  connected = true;
  streamReadyState = 1;
  const liveTurn = {
    id: "turn-latest",
    status: "inProgress",
    items: [{ id: "item-thinking", type: "reasoning", status: "inProgress", summary: ["思考中"] }],
  };
  threadLiveStore.getState().ingestThreadMeta("agy-live", { id: "agy-live", title: "AGY 执行中", status: { type: "active" } });
  threadLiveStore.getState().ingestTurnsPatch("agy-live", { mode: "replace", turns: [liveTurn], totalTurns: 1, syncState: "live" });
  nextThreadResponse = id => ({
    thread: {
      id,
      title: "AGY 执行中",
      status: { type: "active" },
      historyFingerprint: {
        turnCount: 1,
        latestTurnId: "turn-latest",
        latestTurnStatus: "inProgress",
        latestItemCount: 1,
        latestItemId: "item-thinking",
        latestItemStatus: "inProgress",
        incompleteItemCount: 1,
        latestItemContentLen: "思考中".length,
        checkpointCount: 0,
        truncatable: false,
      },
    },
  });
  const res3 = await controller.selectAndLoadThread("agy-live");
  assert.equal(res3.skippedHistory, true);
  assert.deepEqual(threadCalls, ["agy-live"], "仍应静默发起 /api/read/thread 核对状态与指纹");
  assert.deepEqual(historyCalls, [], "真实指纹一致时应彻底免发 /api/read/history");
  assert.equal(threadLiveStore.getState().byThreadId["agy-live"].transcriptChecking, false, "live 会话切回后不锁分页状态");

  // 场景 4：命中 live 但指纹失配 -> 保持现有画面、发起补拉前已置 transcriptChecking=true 且期间禁止 loadOlderHistory
  threadCalls.length = 0;
  historyCalls.length = 0;
  checkingAtHistoryLoad.length = 0;
  nextThreadResponse = id => ({
    thread: {
      id,
      title: "AGY 执行中",
      status: { type: "idle" },
      historyFingerprint: {
        turnCount: 8,
        latestTurnId: "turn-8",
        latestTurnStatus: "completed",
        latestItemCount: 2,
        latestItemId: "item-new-reply",
        latestItemStatus: "completed",
        incompleteItemCount: 0,
        latestItemContentLen: 10,
        checkpointCount: 0,
        truncatable: false,
      },
    },
  });
  await controller.selectAndLoadThread("agy-live");
  assert.deepEqual(historyCalls, ["agy-live"], "指纹失配时自动静默补拉历史");
  assert.deepEqual(checkingAtHistoryLoad, [true], "指纹失配发起补拉前必须置 transcriptChecking=true 防跨页断层");
  assert.equal(threadLiveStore.getState().byThreadId["agy-live"].transcriptChecking, false, "补拉完成后复位 transcriptChecking");

  // 场景 5：stale 状态池（断线重连后）-> 保持原内容不回退加载中、立即并发补拉且补拉前已置 transcriptChecking=true
  threadCalls.length = 0;
  historyCalls.length = 0;
  checkingAtHistoryLoad.length = 0;
  threadLiveStore.getState().ingestTurnsPatch("agy-live", { mode: "replace", turns: [liveTurn], syncState: "live" });
  threadLiveStore.getState().markThreadStale("agy-live");
  await controller.selectAndLoadThread("agy-live");
  assert.deepEqual(historyCalls, ["agy-live"], "stale 会话切回立即触发后台补拉历史");
  assert.deepEqual(checkingAtHistoryLoad, [true], "stale 补拉前必须置 transcriptChecking=true");
  assert.equal(threadLiveStore.getState().byThreadId["agy-live"].transcriptChecking, false);

  controller.dispose();
  sidebarStore.getState().dispose();
});

test("[LP-0307] putLiveThreadStore 同谱系对象替换（touchEpoch）零假阳性 + 进入 DETACHED 强制锚定水位 + 双面板并发合流（搬运 windowed-transcript.test.mjs:4016）", async () => {
  const { sessionStore, sidebarStore, threadLiveStore, receiptStore, createConversationController } = await createSidebarEventsRuntimeFixture();

  // 1) 单面板 Codex：同谱系替换继承 touchEpoch/touchRevision，进入 DETACHED 锚定水位后遇无交集断层新页绝不倒插陈旧 t-10
  const threadId = "codex-r5-lineage";
  const makeUserTurn = (id, text, extra = {}) => ({
    id,
    status: "completed",
    items: [{ id: `u-${id}`, type: "userMessage", text }],
    ...extra,
  });
  threadLiveStore.getState().ingestTurnsPatch(threadId, {
    mode: "replace",
    turns: [makeUserTurn("t-9", "旧问题9"), makeUserTurn("t-10", "旧问题10", { status: "inProgress" })],
    olderCursor: "opaque-9",
    hasOlder: true,
    syncState: "live",
  });
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    sessionStore,
    sidebarStore,
    threadLiveStore,
    receiptStore,
  });
  bridge.receive({ method: "turn/started", params: { threadId, turn: { id: "t-10", status: "inProgress", items: [] } } });
  const slice1 = threadLiveStore.getState().byThreadId[threadId];
  assert.ok(Number.isInteger(slice1.touchEpoch) && slice1.touchEpoch > 0, "切片必须维护正整数 touchEpoch 谱系");
  assert.equal(slice1.touchedTurns.has("t-10"), true);

  // 模拟同谱系常规替换（无新增 touch）
  threadLiveStore.getState().putLiveSnapshot(threadId, {
    thread: { id: threadId, status: { type: "active" }, activeTurnId: "t-10" },
    turns: [...slice1.turns],
    syncState: "live",
  });
  const slice2 = threadLiveStore.getState().byThreadId[threadId];
  assert.notEqual(slice2, slice1);
  assert.equal(slice2.touchEpoch, slice1.touchEpoch, "常规替换必须继承同一 touchEpoch 谱系");
  assert.equal(slice2.touchRevision, slice1.touchRevision, "无新增 touch 时 touchRevision 保持不变");
  assert.equal(slice2.touchedTurns.has("t-10"), true);

  let nextHistoryResp = {
    data: [makeUserTurn("t-25", "新问题25"), makeUserTurn("t-24", "新问题24")],
    nextCursor: "opaque-24",
  };
  let nextAroundResp = {
    anchorTurnId: "t-5",
    anchorTurnSeq: 5,
    turns: [{ turnId: "t-5", turnSeq: 5, payload: makeUserTurn("t-5", "问题5", { turnSeq: 5 }) }],
    olderCursor: "opaque-5",
    hasOlder: true,
    hasNewer: true,
    totalTurns: 25,
  };
  const controller = createConversationController({
    transport: {
      requestJson: async apiPath => {
        if (apiPath === "/api/read/turnsAround") return nextAroundResp;
        if (apiPath === "/api/read/history") return nextHistoryResp;
        return {};
      },
      getAuthScope: () => "dev-307",
    },
    initialThreadId: threadId,
    sessionStore,
    sidebarStore,
    threadLiveStore,
    receiptStore,
  });

  // 进入 DETACHED 锚定水位
  const det = await controller.jumpToTurn(threadId, { turnId: "t-5" });
  assert.equal(det.ok, true);
  assert.equal(det.mode, "detached");

  // returnToLiveTail 遇无交集断层新页 [t-24, t-25]：绝不可倒插历史 t-10
  const ret = await controller.returnToLiveTail(threadId);
  assert.equal(ret.ok, true);
  assert.deepEqual(
    threadLiveStore.getState().byThreadId[threadId].turns.map(t => t.id),
    ["t-24", "t-25"],
    "同谱系替换后断层旧 t-10 绝不得倒插掉底",
  );

  // 再次进入 DETACHED 后经 jumpToTurn(hasNewer=false) 验证同样不倒插旧轮
  threadLiveStore.getState().putLiveSnapshot(threadId, {
    thread: { id: threadId, status: { type: "active" }, activeTurnId: "t-10" },
    turns: [...slice2.turns],
    syncState: "live",
  });
  await controller.jumpToTurn(threadId, { turnId: "t-5" });
  nextAroundResp = {
    turns: [
      { turnId: "t-24", payload: makeUserTurn("t-24", "新问题24") },
      { turnId: "t-25", payload: makeUserTurn("t-25", "新问题25") },
    ],
    olderCursor: "opaque-24",
    hasOlder: true,
    hasNewer: false,
    totalTurns: 25,
  };
  const tailJump = await controller.jumpToTurn(threadId, { turnId: "t-24" });
  assert.equal(tailJump.ok, true);
  assert.equal(tailJump.mode, "live_tail");
  assert.deepEqual(
    threadLiveStore.getState().byThreadId[threadId].turns.map(t => t.id),
    ["t-24", "t-25"],
    "jumpToTurn(hasNewer=false) 同谱系替换后绝不得误判 touchedSinceDetached 倒插旧轮",
  );

  // 2) 同会话双面板并发：returnToLiveTail 挂起期间兄弟面板常规替换对象引用（无新 touch），
  //    服务端返回权威 completed 终态 + 最新 sessionPlan / diff / plan 绝不被旧 inProgress 锁死或倒覆
  const dualId = "claude:r5-dual-pane";
  let resolveHistory;
  const dualController = createConversationController({
    transport: {
      requestJson: async apiPath => {
        if (apiPath === "/api/read/turnsAround") {
          return {
            anchorTurnId: "t-50",
            anchorTurnSeq: 50,
            turns: [{ turnId: "t-50", turnSeq: 50, payload: makeUserTurn("t-50", "问题50", { turnSeq: 50 }) }],
            olderCursor: "opaque-50",
            hasOlder: true,
            hasNewer: true,
            totalTurns: 199,
          };
        }
        if (apiPath === "/api/read/history") {
          return new Promise(resolve => {
            resolveHistory = resolve;
          });
        }
        return {};
      },
      getAuthScope: () => "dev-307",
    },
    initialThreadId: dualId,
    sessionStore,
    sidebarStore,
    threadLiveStore,
    receiptStore,
  });
  threadLiveStore.getState().putLiveSnapshot(
    dualId,
    {
      thread: { id: dualId, backend: "claude", status: { type: "active" }, activeTurnId: "t-199" },
      turns: [
        makeUserTurn("t-198", "问题198", { turnSeq: 198 }),
        {
          id: "t-199",
          turnSeq: 199,
          status: "inProgress",
          items: [
            { id: "u-199", type: "userMessage", text: "问题199" },
            { id: "a-199", type: "agentMessage", text: "旧半截输出" },
          ],
          diff: "+旧liveStore_diff",
          plan: [{ step: "旧liveStore_plan", status: "in_progress" }],
        },
      ],
      sessionPlan: [{ step: "旧liveStore_sessionPlan", status: "in_progress" }],
      syncState: "live",
    },
    { touchTurns: ["t-199"], touchItems: ["t-199:a-199"], touchFields: ["$session:plan", "t-199:diff", "t-199:plan"] },
  );
  const storeBefore = threadLiveStore.getState().byThreadId[dualId];
  await dualController.jumpToTurn(dualId, { turnId: "t-50" });
  const retPromise = dualController.returnToLiveTail(dualId);
  await Promise.resolve();
  // 挂起期间兄弟面板常规 putLiveSnapshot 替换对象（无新 touch）
  threadLiveStore.getState().putLiveSnapshot(dualId, {
    thread: storeBefore.thread,
    turns: [...storeBefore.turns],
    sessionPlan: storeBefore.sessionPlan,
    syncState: "live",
  });
  const storeMid = threadLiveStore.getState().byThreadId[dualId];
  assert.notEqual(storeMid, storeBefore);
  assert.equal(storeMid.touchEpoch, storeBefore.touchEpoch);
  assert.equal(storeMid.touchRevision, storeBefore.touchRevision);

  resolveHistory({
    data: [
      {
        id: "t-199",
        turnSeq: 199,
        status: "completed",
        items: [
          { id: "u-199", type: "userMessage", text: "问题199" },
          { id: "a-199", type: "agentMessage", text: "服务端权威完成正文" },
        ],
        diff: "+服务端最新diff",
        plan: [{ step: "服务端最新plan", status: "completed" }],
      },
      makeUserTurn("t-198", "问题198", { turnSeq: 198 }),
    ],
    sessionPlan: [{ step: "服务端最新sessionPlan", status: "completed" }],
  });
  const retDual = await retPromise;
  assert.equal(retDual.ok, true);
  const t199 = threadLiveStore.getState().byThreadId[dualId].turns.find(t => t.id === "t-199");
  assert.equal(t199?.status, "completed");
  assert.equal(t199?.items.find(it => it.id === "a-199")?.text, "服务端权威完成正文");
  assert.equal(t199?.diff, "+服务端最新diff");
  assert.deepEqual(t199?.plan, [{ step: "服务端最新plan", status: "completed" }]);
  assert.deepEqual(threadLiveStore.getState().byThreadId[dualId].sessionPlan, [{ step: "服务端最新sessionPlan", status: "completed" }]);

  // resetTouches: true 必须递增分配新的 touchEpoch 谱系
  threadLiveStore.getState().putLiveSnapshot(dualId, { thread: storeMid.thread, turns: [...storeMid.turns], syncState: "live" }, { resetTouches: true });
  const storeReset = threadLiveStore.getState().byThreadId[dualId];
  assert.ok(storeReset.touchEpoch > storeMid.touchEpoch, "resetTouches: true 必须递增分配新的 touchEpoch 谱系");

  controller.dispose();
  dualController.dispose();
  sidebarStore.getState().dispose();
});

/* ============================================================================
 * LPK-runtime-b3-01（LP-0013、LP-0289、LP-0037、LP-0038、LP-0066、LP-0319、LP-0582）
 * ========================================================================== */

function createDeferredPromise() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMemoryWebStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key(index) {
      return [...map.keys()][index] ?? null;
    },
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
    keys() {
      return [...map.keys()];
    },
  };
}

test("[LP-0013] 410 永久删除会话附带 readThreadId 触发 clearMissingThreadSelection 清 hash 与提示，手机整页侧边关闭自动退回父会话并释放 sidePresence", async () => {
  const relatedMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/related.ts");
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const runtimeAst = loadPhase4Ast("apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts").program;

  const prevSession = coreState.session;
  const restoreWinHistory = saveGlobalProps("window", "history");
  const prevRelatedView = relatedStateMod.relatedSessionView;
  const prevBackPending = relatedStateMod.relatedBackPending;

  const historyCalls = [];
  let fakeHash = "#thread=antigravity-missing-lp0013";
  let fakeHistoryState = {};
  const fakeHistory = {
    length: 1,
    get state() {
      return fakeHistoryState;
    },
    replaceState(state, _title, url) {
      fakeHistoryState = state ?? {};
      const hashIdx = String(url).indexOf("#");
      fakeHash = hashIdx >= 0 ? String(url).slice(hashIdx) : "";
      historyCalls.push({ op: "replace", url: String(url), state: fakeHistoryState });
    },
    pushState(state, _title, url) {
      fakeHistoryState = state ?? {};
      const hashIdx = String(url).indexOf("#");
      fakeHash = hashIdx >= 0 ? String(url).slice(hashIdx) : "";
      fakeHistory.length += 1;
      historyCalls.push({ op: "push", url: String(url), state: fakeHistoryState });
    },
    back() {
      historyCalls.push({ op: "back" });
    },
  };
  globalThis.window = {
    location: {
      origin: "http://127.0.0.1:46223",
      pathname: "/",
      search: "",
      get hash() {
        return fakeHash;
      },
      set hash(v) {
        fakeHash = v;
      },
    },
    history: fakeHistory,
  };
  globalThis.history = fakeHistory;

  const sessionStore = sessionStoreMod.useSessionStore;
  sessionStore.getState().syncFromCoreState({ sidebar: null, selectedThreadId: null, readOnly: false });
  const threadLiveStore = threadLiveStoreMod.createThreadLiveStore();
  const receiptStore = receiptStoreMod.createReceiptStore({ storage: null });
  const sidebarStore = sidebarStoreMod.createSidebarStore();
  const notices = [];
  const selectedIds = [];
  let welcomedWith = null;

  try {
    coreState.setSession({ device: { id: "dev-lp13", createdAtMs: 100 }, capabilities: { sideIdleRelease: true } });
    sessionStore.getState().syncFromCoreState({ selectedThreadId: "antigravity-missing-lp0013" });
    const hooks = relatedMod.createWorkspaceRelatedSessionHostHooks({
      getSelectedThreadId: () => sessionStore.getState().selectedThreadId,
      getThread: tid => threadLiveStore.getState().byThreadId[tid]?.thread ?? null,
      selectThread: async (id, opts) => {
        selectedIds.push({ id, opts });
        if (opts && "relatedView" in opts && opts.relatedView === null) {
          relatedStateMod.setRelatedSessionView(null);
        }
        relatedStateMod.setRelatedBackPending(false);
        sessionStore.getState().syncFromCoreState({ selectedThreadId: id });
        convMod.syncThreadHash(id, { replace: opts?.replaceHistory === true });
      },
      showWelcome: opts => {
        welcomedWith = opts ?? {};
        sessionStore.getState().syncFromCoreState({ selectedThreadId: null });
        if (opts?.clearHash) convMod.syncNewChatHash({ replace: true });
      },
      onNotice: (message, isError) => notices.push({ message, isError: Boolean(isError) }),
    });
    relatedMod.registerRelatedSessionHooks(hooks);

    const controller = convMod.createConversationController({
      paneId: "main-lp13",
      paneKind: "main",
      initialThreadId: "antigravity-missing-lp0013",
      transport: {
        requestJson: async apiPath => {
          if (apiPath === "/api/read/thread") {
            throw Object.assign(new Error("会话已永久删除"), { code: 410, status: 410 });
          }
          return { data: [] };
        },
        getAuthScope: () => '["dev-lp13",100]',
      },
      sessionStore,
      sidebarStore,
      threadLiveStore,
      receiptStore,
    });

    await assert.rejects(() => controller.reloadThread("antigravity-missing-lp0013"), /会话已永久删除/);
    assert.deepEqual(
      welcomedWith,
      { startNew: false, clearHash: true },
      "410 永久删除会话必须触发 clearMissingThreadSelection -> showWelcome({ clearHash: true })",
    );
    assert.equal(fakeHash, "", "410 缺失主会话必须清空地址栏 #thread hash");
    assert.ok(
      notices.some(n => /已不存在/.test(n.message) && n.isError),
      "410 缺失主会话必须弹错误提示",
    );

    // 分支 2：手机整页侧边在仅剩 1 条历史或退回父会话时，不得因 relatedBackPending 锁死或找不到 relatedSessionView 静默跳过
    const sideId = "antigravity-side-lp0013";
    const parentId = "parent-main-lp0013";
    sessionStore.getState().syncFromCoreState({ selectedThreadId: sideId });
    threadLiveStore.getState().ingestThreadMeta(sideId, {
      id: sideId,
      viewKind: "side",
      parentThreadId: parentId,
      ephemeral: true,
      serviceSide: true,
    });
    fakeHash = `#thread=${sideId}`;
    fakeHistoryState = {
      elvesConversationPosition: 1,
      elvesRelatedSession: {
        scope: '["dev-lp13",100]',
        threadId: sideId,
        parentThreadId: parentId,
        openedFromThreadId: parentId,
        kind: "side",
        ephemeral: true,
        returnToParent: true,
        owner: relatedStateMod.relatedNavigationOwner,
      },
    };
    // 即使 relatedSessionView 为空（例如仅由 history.state / thread 元数据还原），returnToParentSession 仍必须可靠退回父会话
    relatedStateMod.setRelatedSessionView(null);
    relatedStateMod.setRelatedBackPending(false);
    fakeHistory.length = 1;
    await relatedMod.returnToParentSession();
    assert.equal(selectedIds.at(-1)?.id, parentId, "单条历史栈下关闭侧边必须直返父会话，不空等 history.back()");
    assert.equal(fakeHash, `#thread=${parentId}`, "退回父会话后 hash 必须切回父会话");
    assert.equal(relatedStateMod.relatedBackPending, false, "退回完成后不得残留 relatedBackPending=true");

    // 生产总装 useWorkspaceRuntime 必须将 showWelcome({ clearHash: true })、getSelectedThreadId 与 sidePresence.syncMainSidePresence 统一接通（AST 校验）
    let relatedWelcomeClearsHash = false;
    let relatedSyncsSidePresence = false;
    let runtimeShowWelcomeRoutes = false;
    walkAst(runtimeAst, node => {
      if (node.type === "CallExpression" && getMemberChain(node.callee)?.join(".") === "createWorkspaceRelatedSessionHostHooks") {
        const arg = node.arguments?.[0];
        const welcomeProp = getObjectProp(arg, "showWelcome");
        if (welcomeProp && hasAstCall(welcomeProp.value, "syncNewChatHash")) relatedWelcomeClearsHash = true;
        const presenceProp = getObjectProp(arg, "syncSideThreadPresence");
        if (presenceProp && getMemberChain(presenceProp.value)?.join(".") === "syncMainSidePresenceFromHooks") relatedSyncsSidePresence = true;
      }
      if (node.type === "Property" && node.key?.name === "showWelcome" && hasAstCall(node.value, "setSuppressAutomaticNewChat")) {
        if (hasAstCall(node.value, "uiBridgeHandlers.showWelcome") && hasAstIdentifier(node.value, "readOnly") && hasAstIdentifier(node.value, "startNew")) {
          runtimeShowWelcomeRoutes = true;
        }
      }
    });
    assert.equal(relatedWelcomeClearsHash, true, "useWorkspaceRuntime.ts 的 relatedHooks.showWelcome 须在 clearHash=true 时调用 syncNewChatHash");
    assert.equal(
      relatedSyncsSidePresence && hasAstCall(runtimeAst, "sidePresence.syncMainSidePresence"),
      true,
      "useWorkspaceRuntime.ts 须将 relatedHooks.syncSideThreadPresence 与 sidePresence.syncMainSidePresence 单源接通",
    );
    assert.equal(runtimeShowWelcomeRoutes, true, "useWorkspaceRuntime.ts 的 showWelcome 必须按 readOnly 与 opts.startNew 路由至 uiBridgeHandlers.showWelcome");

    const rootAppAst = loadPhase4Ast("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx").program;
    let rootWelcomeWired = false;
    walkAst(rootAppAst, node => {
      if (node.type === "Property" && node.key?.name === "showWelcome" && node.value?.type === "ArrowFunctionExpression") {
        let switchesNew = false;
        walkAst(node.value.body, inner => {
          if (inner.type === "CallExpression" && getMemberChain(inner.callee)?.join(".") === "switchSessionView") {
            const arg = inner.arguments?.[0];
            if (
              getObjectProp(arg, "projectId")?.value?.value === null &&
              getObjectProp(arg, "focus")?.value?.value === false &&
              getObjectProp(arg, "replaceHistory")
            ) {
              switchesNew = true;
            }
          }
        });
        if (switchesNew && hasAstCall(node.value.body, "setCreating")) rootWelcomeWired = true;
      }
    });
    assert.equal(
      rootWelcomeWired,
      true,
      "WorkspaceRootApp.tsx 必须将 showWelcome(startNew=true) 接入新建会话态（projectId:null, focus:false），startNew=false 时重置 creating=false",
    );
    controller.dispose();
  } finally {
    coreState.setSession(prevSession);
    relatedStateMod.setRelatedSessionView(prevRelatedView);
    relatedStateMod.setRelatedBackPending(prevBackPending);
    restoreWinHistory();
    sidebarStore.getState().dispose();
  }
});

test("[LP-0289] 历史消息编辑提交返回 500 失败后写入失败恢复记录并立即通知订阅者刷新横幅，不覆盖原有普通草稿（搬运 06-sidebar-prompt-queue-receipts.case.mjs:5620）", async () => {
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const runtimeSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  const backing = new Map();
  const draftBacking = {
    get: async key => backing.get(key) ?? null,
    set: async (key, value) => {
      backing.set(key, value);
    },
    delete: async key => {
      backing.delete(key);
    },
  };
  const sessionStore = sessionStoreMod.useSessionStore;
  sessionStore.getState().syncFromCoreState({ sidebar: null, selectedThreadId: null, readOnly: false });
  const threadLiveStore = threadLiveStoreMod.createThreadLiveStore();
  const receiptStore = receiptStoreMod.createReceiptStore({ storage: null, scope: '["dev-289",1]' });
  const sidebarStore = sidebarStoreMod.createSidebarStore();

  const threadId = "thread-lp289";
  const scope = '["dev-289",1]';
  threadLiveStore.getState().putLiveSnapshot(threadId, {
    thread: { id: threadId, backend: "codex", status: { type: "idle" } },
    turns: [{ id: "turn-1", status: "completed", items: [{ id: "msg-1", type: "userMessage", text: "原文" }] }],
    syncState: "live",
  });

  // 先写入主输入框原有普通草稿
  const composer = composerControllerMod.createComposerController({
    transport: { requestJson: async () => ({}), getAuthScope: () => scope, getAuthEpoch: () => 1 },
    draftBacking,
    sessionStore,
    threadLiveStore,
    receiptStore,
  });
  await composer.saveDraft(threadId, {
    text: "普通输入框原有草稿",
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [],
    goalMode: false,
    scheduledAtMs: null,
  });

  let savedCallbackCount = 0;
  let capturedPendingDuringRequest = null;
  const controller = convMod.createConversationController({
    paneId: "main-lp289",
    paneKind: "main",
    initialThreadId: threadId,
    draftBacking,
    onFailedRecoverySaved: () => {
      savedCallbackCount += 1;
    },
    transport: {
      requestJson: async apiPath => {
        if (apiPath === "/api/action/editMessage") {
          capturedPendingDuringRequest = receiptStore
            .getState()
            .getPendingForTarget(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, receiptStoreMod.buildReceiptTargetKey({ threadId }));
          throw Object.assign(new Error("服务器内部错误"), { status: 500, code: 500, notSent: true });
        }
        return {};
      },
      getAuthScope: () => scope,
      getAuthEpoch: () => 1,
    },
    sessionStore,
    sidebarStore,
    threadLiveStore,
    receiptStore,
  });

  const outcome = await controller.submitMessageEdit({
    threadId,
    turnId: "turn-1",
    messageId: "msg-1",
    prompt: "历史消息编辑修改后的新正文",
    clientUserMessageId: "edit-client-289",
  });

  assert.equal(capturedPendingDuringRequest?.action, "editMessage");
  assert.equal(capturedPendingDuringRequest?.clientMessageId, "edit-client-289");
  assert.equal(capturedPendingDuringRequest?.draft?.text, "历史消息编辑修改后的新正文", "提交前待确认记录必须保存编辑后的正文而非普通草稿");
  assert.equal(outcome.status, "failed");
  assert.ok(outcome.recoveryId, "直接失败后必须生成失败恢复记录 ID");
  assert.equal(savedCallbackCount, 1, "写完 saveFailedRecovery 后必须立即触发 onFailedRecoverySaved 通知刷新 .pending-area 横幅");

  const loadedDraft = await composer.loadDraft(threadId);
  assert.equal(loadedDraft?.text, "普通输入框原有草稿", "编辑提交全程不得覆盖普通输入框原有草稿");
  const recoveries = await composer.listFailedRecoveries(threadId);
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0].draft.text, "历史消息编辑修改后的新正文");

  assert.match(runtimeSrc, /onFailedRecoverySaved/, "useWorkspaceRuntime.ts 必须把 onFailedRecoverySaved 接线到 composer 失败恢复订阅广播");
  controller.dispose();
  composer.dispose();
  sidebarStore.getState().dispose();
});

test("[LP-0037] 侧栏并发读合并与置顶补读、后台刷新退役放行前台不覆盖所有权、后台仅取消显示读取保写请求/回执/草稿、失败回执不回退 unknown（搬运 06-sidebar:6031,6281,6294,6440,6456）", async () => {
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const runtimeAst = loadPhase4Ast("apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts").program;
  const sessionStore = sessionStoreMod.useSessionStore;
  sessionStore.getState().syncFromCoreState({ sidebar: null, selectedThreadId: null, readOnly: false });
  const sidebarStore = sidebarStoreMod.createSidebarStore();
  const threadLiveStore = threadLiveStoreMod.createThreadLiveStore();
  const receiptStore = receiptStoreMod.createReceiptStore({ storage: null, scope: '["dev-37",1]' });

  const reads = [];
  const makeSnap = pinned => ({
    recent: pinned ? [] : [{ id: "main", title: "主会话", updatedAt: 1 }],
    pinnedThreads: pinned ? [{ id: "main", title: "主会话", updatedAt: 2 }] : [],
    projects: [],
  });
  const sidebarCtrl = sidebarControllerMod.createSidebarController({
    transport: {
      request: async (apiPath, reqOpts) => {
        if (apiPath === "/api/read/sidebar") {
          const d = createDeferredPromise();
          reads.push({ ...d, signal: reqOpts?.signal });
          return d.promise;
        }
        return { ok: true };
      },
      action: async () => ({ ok: true }),
      readReceipt: async () => ({ state: "completed", result: {} }),
      getDeviceId: () => "dev-37",
      getAuthScope: () => '["dev-37",1]',
    },
    sidebarStore,
    sessionStore,
    threadLiveStore,
    receiptStore,
  });

  // 1) C2-0610：并发普通读取共享原请求，不重复读
  const r1 = sidebarCtrl.loadSidebar();
  const r2 = sidebarCtrl.loadSidebar();
  const r3 = sidebarCtrl.loadSidebar({ resourcePriority: "background" });
  assert.equal(reads.length, 1);
  reads[0].resolve(makeSnap(false));
  await Promise.all([r1, r2, r3]);
  assert.equal(reads.length, 1);
  assert.equal(sessionStore.getState().sidebar.threads[0].id, "main");

  // 2) C2-0611：置顶完成时已有旧读取，旧读结束后自动补读第 2 次并展示新置顶结果
  reads.length = 0;
  const oldRead = sidebarCtrl.loadSidebar();
  const pinTask = sidebarCtrl.togglePinThread("main", true);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(reads.length, 1);
  reads[0].resolve(makeSnap(false));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(reads.length, 2);
  reads[1].resolve(makeSnap(true));
  await Promise.all([oldRead, pinTask]);
  assert.equal(sessionStore.getState().sidebar.pinned[0].id, "main");
  assert.equal(sessionStore.getState().sidebar.threads.length, 0);

  // 3) C2-0613：后台刷新任务退役后不阻挡前台刷新，旧任务收尾既不补发旧 again 也不覆盖新刷新所有权
  reads.length = 0;
  const bgLoad = sidebarCtrl.loadSidebar({ resourcePriority: "background" });
  const queuedFresh = sidebarCtrl.loadSidebar({ fresh: true });
  assert.equal(reads.length, 1, "在途刷新期间收到 fresh 请求应复用原任务并排入 again");
  sidebarCtrl.retireForegroundReads("页面退入后台");
  assert.equal(reads[0].signal.aborted, true, "退役必须中止旧侧栏读取信号");
  const fgLoad = sidebarCtrl.loadSidebar({ fresh: true, resourcePriority: "foreground" });
  assert.equal(reads.length, 2, "退役后前台刷新必须立即启动第 2 次读取，不被旧任务阻挡");
  reads[0].resolve(makeSnap(false));
  await Promise.all([bgLoad, queuedFresh]);
  const coalesced = sidebarCtrl.loadSidebar();
  assert.equal(reads.length, 2, "退役旧任务结束后既不得触发旧 again，也不得清空新刷新所有权");
  reads[1].resolve(makeSnap(true));
  await Promise.all([fgLoad, coalesced]);

  // 4) C2-0614：后台仅取消显示读取，保留原写请求、未知回执、草稿与已显示 turns
  const transportMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/runtimeTransport.ts");
  let threadReadSignal = null;
  let pendingWriteSignal = null;
  let convWriteSignal = null;
  const pendingWriteDeferred = createDeferredPromise();
  const cancelProbeDeferred = createDeferredPromise();
  let sendWriteCallCount = 0;
  const convWriteDeferred = createDeferredPromise();
  const makeJsonResponse = body => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const sharedBgTransport = transportMod.createFetchRuntimeTransport({
    getDeviceId: () => "dev-37",
    getAuthScope: () => '["dev-37",1]',
    fetchImpl: (url, init = {}) => {
      const target = String(url);
      if (target.endsWith("/api/read/thread")) {
        threadReadSignal = init.signal ?? null;
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      if (target.endsWith("/api/action/send")) {
        sendWriteCallCount += 1;
        const deferred = sendWriteCallCount === 1 ? pendingWriteDeferred : cancelProbeDeferred;
        pendingWriteSignal = init.signal ?? null;
        return new Promise((resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
          void deferred.promise.then(resolve, reject);
        });
      }
      if (target.endsWith("/api/action/markUnread")) {
        convWriteSignal = init.signal ?? null;
        return new Promise((resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
          void convWriteDeferred.promise.then(resolve, reject);
        });
      }
      return Promise.resolve(makeJsonResponse({ data: [] }));
    },
  });
  const convTransport = {
    ...sharedBgTransport,
    requestJson: (apiPath, body, reqOpts) => sharedBgTransport.request(apiPath, { method: body === undefined ? "GET" : "POST", body, ...reqOpts }),
  };
  const convCtrl = convMod.createConversationController({
    paneId: "main-lp37",
    paneKind: "main",
    initialThreadId: "thread-a",
    transport: convTransport,
    sessionStore,
    sidebarStore,
    threadLiveStore,
    receiptStore,
  });
  threadLiveStore.getState().putLiveSnapshot("thread-a", {
    thread: { id: "thread-a", backend: "codex", status: { type: "idle" } },
    turns: [{ id: "turn-a", status: "completed", items: [{ id: "m-a", type: "agentMessage", text: "保留已显示内容" }] }],
    syncState: "live",
  });
  receiptStore.getState().setPending(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, {
    clientMessageId: "c-unknown-37",
    receiptId: "r-unknown-37",
    threadId: "thread-a",
    action: "send",
    state: "unknown",
    scope: '["dev-37",1]',
  });
  const pendingWrite = new AbortController();
  let pendingWriteSettled = false;
  const pendingWriteTask = sharedBgTransport
    .request("/api/action/send", {
      method: "POST",
      body: { threadId: "thread-a", text: "后台在途写请求" },
      signal: pendingWrite.signal,
    })
    .finally(() => {
      pendingWriteSettled = true;
    });
  let convWriteSettled = false;
  const convWriteTask = convCtrl.markThreadUnread("thread-a").finally(() => {
    convWriteSettled = true;
  });
  const reloadTask = convCtrl.reloadThread("thread-a").catch(() => null);
  try {
    await Promise.resolve();
    assert.ok(threadReadSignal, "必须真实捕获到 /api/read/thread 显示读取信号");
    assert.ok(pendingWriteSignal, "必须将 pendingWrite.signal 真实传入在途 /api/action/send 写请求");
    const abortedCount = convCtrl.abortDisplayReads("页面退入后台");
    await Promise.resolve();
    assert.ok(abortedCount >= 1, "退后台必须中止在途会话显示读取");
    assert.equal(threadReadSignal?.aborted, true);
    assert.equal(pendingWrite.signal.aborted, false, "退后台不得误中止在途写请求的 pendingWrite 信号");
    assert.equal(pendingWriteSignal?.aborted, false, "退后台不得误中止在途 /api/action/send 底层写信号");
    assert.equal(convWriteSignal?.aborted ?? false, false, "退后台不得误中止控制器自身的在途 /api/action/markUnread 写请求");
    assert.equal(pendingWriteSettled, false, "退后台不得令在途写请求提前失败或结束");
    assert.equal(convWriteSettled, false, "退后台不得令控制器自身写请求提前失败或结束");
    pendingWriteDeferred.resolve(makeJsonResponse({ state: "completed", result: { ok: true, deliveryState: "accepted" } }));
    convWriteDeferred.resolve(makeJsonResponse({ ok: true }));
    const writeResult = await pendingWriteTask;
    assert.equal(writeResult?.state, "completed", "退后台后在途写请求仍须正常完成");
    assert.equal(await convWriteTask, true, "退后台后控制器自身写请求仍须正常完成");
    await reloadTask;

    // 反证对照：调用方主动 abort pendingWrite 时，runtimeTransport 必须立即穿透中止底层 /api/action/send fetch signal
    pendingWriteSignal = null;
    const cancelProbe = new AbortController();
    const cancelProbeTask = sharedBgTransport.request("/api/action/send", {
      method: "POST",
      body: { threadId: "thread-a", text: "调用方主动中止验证" },
      signal: cancelProbe.signal,
    });
    await Promise.resolve();
    assert.ok(pendingWriteSignal, "对照写请求必须捕获到底层 fetch signal");
    cancelProbe.abort("caller-cancel");
    await assert.rejects(() => cancelProbeTask);
    assert.equal(pendingWriteSignal.aborted, true, "caller AbortController 必须真实绑定至底层在途写请求信号");
  } finally {
    convCtrl.abortDisplayReads("cleanup");
    pendingWriteDeferred.resolve(makeJsonResponse({ state: "completed", result: { ok: true } }));
    convWriteDeferred.resolve(makeJsonResponse({ ok: true }));
    await Promise.allSettled([pendingWriteTask, convWriteTask, reloadTask]);
  }
  assert.equal(
    receiptStore.getState().getPendingForTarget(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, receiptStoreMod.buildReceiptTargetKey({ threadId: "thread-a" }))?.state,
    "unknown",
  );
  assert.equal(threadLiveStore.getState().byThreadId["thread-a"]?.turns.length, 1);

  // 5) C2-0603：pending 一旦进入 failed 态后，恢复草稿出错不得将其回退为 unknown
  receiptStore.getState().updatePendingState(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, "c-unknown-37", { state: "failed", error: "原生明确拒绝" });
  assert.equal(
    receiptStore.getState().getPendingForTarget(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, receiptStoreMod.buildReceiptTargetKey({ threadId: "thread-a" }))?.state,
    "failed",
  );
  const downgraded = receiptStore
    .getState()
    .updatePendingState(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, "c-unknown-37", { state: "unknown", error: "存储暂时不可用" });
  assert.equal(downgraded, false, "明确失败后的回执不得被再次改成 unknown");
  assert.equal(
    receiptStore.getState().getPendingForTarget(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, receiptStoreMod.buildReceiptTargetKey({ threadId: "thread-a" }))?.state,
    "failed",
  );

  assert.equal(
    hasAstCall(runtimeAst, "deps.sidebar.retireForegroundReads"),
    true,
    "useWorkspaceRuntime.ts 退后台可见性回调必须调用 sidebar.retireForegroundReads",
  );
  assert.equal(
    hasAstCall(runtimeAst, "deps.conversation.abortDisplayReads"),
    true,
    "useWorkspaceRuntime.ts 退后台可见性回调必须调用 conversation.abortDisplayReads",
  );

  // 6) fix4 G1-E：runtimeTransport 去重请求须按调用方引用计数透传 callerAbort 至底层 fetch signal，且单调用方 abort 立即中止底层请求；多调用方仅在全部 abort 后才中止底层请求
  const capturedSignals = [];
  const transport = transportMod.createFetchRuntimeTransport({
    fetchImpl: (_url, init = {}) => {
      capturedSignals.push(init.signal);
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
      });
    },
  });
  const ac1 = new AbortController();
  const req1 = transport.request("/api/read/sidebar", { body: { fresh: false }, signal: ac1.signal });
  await Promise.resolve();
  assert.equal(capturedSignals.length, 1);
  ac1.abort("页面退入后台");
  await assert.rejects(() => req1);
  assert.equal(capturedSignals[0]?.aborted, true, "单调用方去重 /api/read/* 中止时必须中止底层 fetch signal");

  const acA = new AbortController();
  const acB = new AbortController();
  const reqA = transport.request("/api/read/history", { body: { threadId: "t-dedupe" }, signal: acA.signal });
  const reqB = transport.request("/api/read/history", { body: { threadId: "t-dedupe" }, signal: acB.signal });
  await Promise.resolve();
  assert.equal(capturedSignals.length, 2, "同键并发只读请求仍应合并为单次底层 fetch");
  acA.abort("caller-a");
  await assert.rejects(() => reqA);
  assert.equal(capturedSignals[1]?.aborted, false, "尚有其他活跃调用方时不得中止共享底层 fetch");
  acB.abort("caller-b");
  await assert.rejects(() => reqB);
  assert.equal(capturedSignals[1]?.aborted, true, "全部调用方都已中止后必须立即中止共享底层 fetch");

  // 7) fix4 G1-E：真实调用 composerController.pollPendingReceipt，收到明确 failed 回执但恢复草稿抛错时，须将 pending.state 更新为 failed（防止 UI 残留送达未知横幅）
  const failReceiptStore = receiptStoreMod.createReceiptStore({ storage: null, scope: '["dev-37",1]' });
  const failLiveStore = threadLiveStoreMod.createThreadLiveStore();
  failReceiptStore.getState().setPending(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, {
    clientMessageId: "c-restore-err-37",
    receiptId: "rcpt-restore-err-37",
    threadId: "thread-restore-37",
    action: "send",
    state: "unknown",
    scope: '["dev-37",1]',
    draft: createTextDraft("失败待恢复文本"),
  });
  const failComposerCtrl = composerControllerMod.createComposerController({
    transport: {
      requestJson: async apiPath => {
        if (apiPath.startsWith("/api/receipts/")) {
          return { state: "failed", result: { message: "原生明确拒绝" } };
        }
        return {};
      },
      getAuthScope: () => '["dev-37",1]',
      getAuthEpoch: () => 1,
    },
    draftBacking: {
      get: async () => createTextDraft("现有其他草稿"),
      set: async () => {
        throw new Error("模拟存储写入失败");
      },
      delete: async () => {},
    },
    sessionStore,
    threadLiveStore: failLiveStore,
    receiptStore: failReceiptStore,
  });
  try {
    const polledFail = await failComposerCtrl.pollPendingReceipt(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, "rcpt-restore-err-37", {
      threadId: "thread-restore-37",
      clientUserMessageId: "c-restore-err-37",
      text: "失败待恢复文本",
    });
    assert.equal(polledFail.state, "failed");
    assert.equal(
      failReceiptStore
        .getState()
        .getPendingForTarget(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, receiptStoreMod.buildReceiptTargetKey({ threadId: "thread-restore-37" }))?.state,
      "failed",
      "明确失败回执恢复草稿抛错时必须将 receiptStore pending.state 更新为 failed，避免 UI 残留送达未知横幅",
    );
  } finally {
    failComposerCtrl.dispose();
  }

  convCtrl.dispose();
  sidebarCtrl.dispose();
  sidebarStore.getState().dispose();
});

test("[LP-0038] 显式打开主会话即使历史仍在读取且不在底部也提交已读 + 服务模式删除回执立即清理并中止在途读取防迟到 409 复活（搬运 07-ownership:2337,2546,2745,2844）", async () => {
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const runtimeSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  const sessionStore = sessionStoreMod.useSessionStore;
  sessionStore.getState().syncFromCoreState({ sidebar: null, selectedThreadId: null, readOnly: false });
  const sidebarStore = sidebarStoreMod.createSidebarStore();
  const threadLiveStore = threadLiveStoreMod.createThreadLiveStore();
  const receiptStore = receiptStoreMod.createReceiptStore({ storage: null, scope: '["dev-38",1]' });

  const markReads = [];
  let inFlightThreadRead = null;
  let inFlightReadSignal = null;
  const convCtrl = convMod.createConversationController({
    paneId: "main-lp38",
    paneKind: "main",
    initialThreadId: "main",
    transport: {
      requestJson: async (apiPath, body, reqOpts) => {
        if (apiPath === "/api/action/markRead") {
          markReads.push(body);
          return { ok: true };
        }
        if (apiPath === "/api/read/thread") {
          inFlightReadSignal = reqOpts?.signal ?? null;
          inFlightThreadRead = createDeferredPromise();
          return inFlightThreadRead.promise;
        }
        return { data: [] };
      },
      getAuthScope: () => '["dev-38",1]',
    },
    sessionStore,
    sidebarStore,
    threadLiveStore,
    receiptStore,
  });

  // 1) C2-0632：显式打开未读主会话，即使 history 未完成（transcriptChecking=true, historyError 非空）且阅读位置不在底部（followMessages=false），仍立即提交 markRead 并清 hasUnreadTurn
  sessionStore.getState().syncFromCoreState({
    selectedThreadId: "main",
    sidebar: { threads: [{ id: "main", title: "主会话", hasUnreadTurn: true }], pinned: [], projects: [] },
  });
  threadLiveStore.getState().putLiveSnapshot("main", {
    thread: { id: "main", backend: "codex", status: { type: "idle" }, hasUnreadTurn: true },
    turns: [],
    syncState: "stale",
    transcriptChecking: true,
    historyError: "最新历史仍在读取",
  });
  // 非显式打开且不在底部时必须抑制
  const passiveRes = await convCtrl.reportThreadRead("main", { followMessages: false });
  assert.equal(passiveRes.reported, false, "非显式打开且不在底部时应抑制被动已读");
  assert.equal(markReads.length, 0);
  // 显式打开（opened: true）即使历史仍在读取且不在底部也立即提交已读
  const openRes = await convCtrl.reportThreadRead("main", { opened: true, followMessages: false });
  assert.equal(openRes.reported, true, "显式打开未读主会话必须立即提交 markRead");
  assert.equal(markReads.length, 1);
  assert.equal(markReads[0].threadId, "main");
  assert.equal(threadLiveStore.getState().byThreadId["main"]?.thread?.hasUnreadTurn, false);

  // 2) C2-0638 + C2-0643：服务模式返回明确删除回执后立即清理并中止在途 /api/read/thread，迟到 409 不复活会话或重发删除
  const delNotices = [];
  const delCalls = [];
  let sidebarRefreshCount = 0;
  const delSidebarCtrl = sidebarControllerMod.createSidebarController({
    transport: {
      getConnected: () => true,
      getDeviceId: () => "device-a",
      getScope: () => "device-a",
      getReadOnly: () => false,
      request: async apiPath => {
        if (apiPath === "/api/read/sidebar") {
          sidebarRefreshCount += 1;
          return { recent: [], pinnedThreads: [], projects: [] };
        }
        return { ok: true };
      },
      action: async (name, body) => {
        delCalls.push({ name, body });
        return { ok: true, threadId: "del-target", deleted: true, status: "local_deleted", executionTransport: "app-server-stdio" };
      },
      readReceipt: async () => ({ state: "completed", result: {} }),
      getDeviceId: () => "dev-38",
      getAuthScope: () => '["dev-38",1]',
    },
    sidebarStore,
    sessionStore,
    threadLiveStore,
    receiptStore,
    onThreadDeleted: tid => {
      convCtrl.abortThreadReads(tid, "会话已永久删除");
    },
    onNotice: (message, isError) => delNotices.push({ message, isError: Boolean(isError) }),
  });
  delSidebarCtrl.applyCachedSidebarSnapshot({
    recent: [{ id: "del-target", title: "待删会话", updatedAt: 1 }],
    pinnedThreads: [],
    projects: [],
  });
  const pendingDetailRead = convCtrl.reloadThread("del-target").catch(err => err);
  await Promise.resolve();
  assert.equal(inFlightReadSignal?.aborted, false);
  const delDecision = await delSidebarCtrl.deleteThread({ id: "del-target", title: "待删会话" }, { requireStorage: false });
  assert.equal(delDecision.nextState, "deleted");
  assert.equal(sidebarStore.getState().isThreadDeleted("del-target", "dev-38"), true);
  assert.equal(inFlightReadSignal?.aborted, true, "删除成功回执必须立即中止在途 /api/read/thread 详情读取");
  inFlightThreadRead.reject(Object.assign(new Error("会话已删除"), { status: 409, code: 409 }));
  await pendingDetailRead;
  assert.equal(threadLiveStore.getState().byThreadId["del-target"], undefined, "迟到 409 不得复活已删会话");
  assert.equal(delCalls.length, 1);
  assert.equal(sidebarRefreshCount, 1);
  assert.deepEqual(delNotices, [{ message: "会话已永久删除", isError: false }]);
  assert.match(runtimeSrc, /abortThreadReads/, "useWorkspaceRuntime.ts clearDeleted 必须中止已删会话的在途详情读取");

  convCtrl.dispose();
  delSidebarCtrl.dispose();
  sidebarStore.getState().dispose();
});

test("[LP-0066] 侧栏旧请求失败后仍完成已排队的 fresh 读取且普通并发读不发第 3 次 + settleFailedPendingReceipt 表驱动 4 组分支（搬运 06-sidebar:6311,6480）", async () => {
  const pendingProtoMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/pending.ts");
  const pendingStoreMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/pending-store.ts");
  const receiptRegMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/receipt-registry.ts");
  const pendingStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/pending-state.ts");
  const messageEditMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/messages/message-edit.ts");

  // 1) C2-0612：侧栏旧请求失败后仍完成已要求的新读取，普通并发读不增加第三次请求
  const sessionStore = sessionStoreMod.useSessionStore;
  sessionStore.getState().syncFromCoreState({ sidebar: null, selectedThreadId: null, readOnly: false });
  const sidebarStore = sidebarStoreMod.createSidebarStore();
  const threadLiveStore = threadLiveStoreMod.createThreadLiveStore();
  const receiptStore = receiptStoreMod.createReceiptStore({ storage: null });
  const reads = [];
  const sidebarCtrl = sidebarControllerMod.createSidebarController({
    transport: {
      getConnected: () => true,
      getDeviceId: () => "device-a",
      getScope: () => "device-a",
      getReadOnly: () => false,
      request: async apiPath => {
        if (apiPath === "/api/read/sidebar") {
          const d = createDeferredPromise();
          reads.push(d);
          return d.promise;
        }
        return {};
      },
      action: async () => ({}),
      readReceipt: async () => ({ state: "completed", result: {} }),
      getDeviceId: () => "dev-66",
      getAuthScope: () => '["dev-66",1]',
    },
    sidebarStore,
    sessionStore,
    threadLiveStore,
    receiptStore,
  });

  const first = sidebarCtrl.loadSidebar();
  const fresh = sidebarCtrl.loadSidebar({ fresh: true });
  reads[0].reject(new Error("旧读取失败"));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(reads.length, 2, "旧请求失败后必须继续执行已排队的第 2 次新鲜读取");
  const poll = sidebarCtrl.loadSidebar();
  reads[1].resolve({ recent: [], pinnedThreads: [{ id: "main", title: "置顶会话", updatedAt: 2 }], projects: [] });
  await Promise.all([first, fresh, poll]);
  assert.equal(reads.length, 2, "第 2 次读取期间的普通并发读应合并复用，不发出第 3 次请求");
  assert.equal(sessionStore.getState().sidebar.pinned[0].id, "main");
  sidebarCtrl.dispose();
  sidebarStore.getState().dispose();

  // 2) C2-0615：settleFailedPendingReceipt 表驱动 4 组分支
  const cases = [
    {
      name: "常规失败且恢复成功、own() 引用未变：清 pending 并返回 true",
      action: "send",
      payload: { threadId: "t-1" },
      errorCode: null,
      replaceOwn: false,
      failRecover: false,
      expectRecover: 1,
      expectCleared: true,
      expectRetry: 0,
      expectNotice: 0,
      expectReturn: true,
    },
    {
      name: "await recoverFailedInput 期间 own() 被同 id 新引用替换：不误清 pending",
      action: "send",
      payload: { threadId: "t-1" },
      errorCode: null,
      replaceOwn: true,
      failRecover: false,
      expectRecover: 1,
      expectCleared: false,
      expectRetry: 0,
      expectNotice: 0,
      expectReturn: true,
    },
    {
      name: "AGY 引导内联编辑错误码：跳过草稿恢复但仍清除 pending",
      action: "editMessage",
      payload: { threadId: "t-1" },
      errorCode: "agyOnboardingRequired",
      replaceOwn: false,
      failRecover: false,
      expectRecover: 0,
      expectCleared: true,
      expectRetry: 0,
      expectNotice: 0,
      expectReturn: true,
    },
    {
      name: "草稿恢复抛错：不清除 pending，弹回执提示并预约 5 秒重试，返回 false",
      action: "send",
      payload: { threadId: "t-1" },
      errorCode: null,
      replaceOwn: false,
      failRecover: true,
      expectRecover: 1,
      expectCleared: false,
      expectRetry: 1,
      expectNotice: 1,
      expectReturn: false,
    },
  ];

  const paneRegistryMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/pane-registry.ts");
  const prevHooks = pendingProtoMod.getPendingHostHooks();
  const prevEdit = messageEditMod.editingMessage;
  const prevSession = coreState.session;
  const prevMainPane = paneRegistryMod.getMainConversationPane();
  const restoreTimerAndStorage66 = saveGlobalProps("setTimeout", "clearTimeout", "sessionStorage");
  const memSession66 = new Map();
  const fakeMainPane = { id: "main-lp66", state: { threadId: "t-1", creating: false } };
  try {
    globalThis.sessionStorage = {
      getItem: k => (memSession66.has(k) ? memSession66.get(k) : null),
      setItem: (k, v) => memSession66.set(k, String(v)),
      removeItem: k => memSession66.delete(k),
      clear: () => memSession66.clear(),
      get length() {
        return memSession66.size;
      },
      key: idx => [...memSession66.keys()][idx] ?? null,
    };
    coreState.setSession({ device: { id: "dev-66", createdAtMs: 1 } });
    paneRegistryMod.registerMainConversationPane(fakeMainPane);
    for (const c of cases) {
      memSession66.clear();
      let recoverCalls = 0;
      const notices = [];
      const scheduledRetryTimers = [];
      const clearedRetryTimers = [];
      let nextFakeTimerId = 1000;
      globalThis.setTimeout = (fn, delay) => {
        const handle = ++nextFakeTimerId;
        scheduledRetryTimers.push({ handle, fn, delay });
        return handle;
      };
      globalThis.clearTimeout = handle => {
        if (handle !== undefined && handle !== null) clearedRetryTimers.push(handle);
      };
      messageEditMod.setEditingMessage({ threadId: "t-1" });
      protocolUiHooksMod.registerProtocolUiHooks({
        notice: (msg, isErr) => notices.push({ msg, isErr }),
      });
      const rec = {
        id: `rec-66-${c.action}-${c.replaceOwn}-${c.failRecover}`,
        action: c.action,
        deviceId: "dev-66",
        operationScope: '["dev-66",1]',
        payload: c.payload,
        receiptState: "pending",
      };
      receiptRegMod.installReceipt(rec);
      pendingStateMod.setPending(rec);
      let activeRec = rec;
      pendingProtoMod.registerPendingHostHooks({
        recoverFailedInput: async () => {
          recoverCalls += 1;
          if (c.failRecover) throw new Error("恢复失败");
          if (c.replaceOwn) activeRec = { ...rec, replaced: true };
        },
      });
      const ok = await pendingProtoMod.settleFailedPendingReceipt(rec, {
        own: () => activeRec,
        action: c.action,
        payload: c.payload,
        feedbackResult: { ok: false, message: "失败" },
        errorCode: c.errorCode,
      });
      assert.equal(ok, c.expectReturn, c.name);
      assert.equal(rec.receiptState, "failed", c.name);
      assert.equal(recoverCalls, c.expectRecover, c.name);
      const stillPending = receiptRegMod.receiptById(rec.id) === rec;
      assert.equal(!stillPending, c.expectCleared, c.name);
      assert.equal(notices.length, c.expectNotice, `${c.name}：notices 数量必须严格匹配 expectNotice`);
      if (c.expectNotice > 0) {
        assert.equal(notices[0].isErr, true, `${c.name}：恢复失败提示须为错误级别`);
        assert.match(notices[0].msg, /恢复失败/, `${c.name}：恢复失败提示须包含错误原因`);
      }
      assert.equal(scheduledRetryTimers.length, c.expectRetry, `${c.name}：预约重试定时器数量必须严格匹配 expectRetry`);
      if (c.expectRetry > 0) {
        assert.equal(stillPending, true, `${c.name}：预约重试时原回执必须独立保持 pending`);
        assert.equal(scheduledRetryTimers[0].delay, 5000, `${c.name}：必须预约精确 5000ms 重试定时器`);
      }
      pendingStoreMod.savePending(null, rec);
      pendingStateMod.setPending(null);
      pendingProtoMod.stopReceiptChecks?.();
      if (c.expectRetry > 0) {
        assert.equal(clearedRetryTimers.includes(scheduledRetryTimers[0].handle), true, `${c.name}：stopReceiptChecks 须清理已预约的 5000ms 重试定时器`);
      }
    }
  } finally {
    restoreTimerAndStorage66();
    paneRegistryMod.unregisterMainConversationPane(fakeMainPane);
    if (prevMainPane) paneRegistryMod.registerMainConversationPane(prevMainPane);
    pendingProtoMod.registerPendingHostHooks(prevHooks);
    messageEditMod.setEditingMessage(prevEdit);
    coreState.setSession(prevSession);
  }
});

test("[LP-0319] 原生添加文件夹切会话取消并消费/换授权保留 + fork 跨刷新回执核对与切走不强跳 + elves-pending 恢复与 :side:* 清理 + isReceiptSending（搬运 11-compaction:1145,2036,2838,2871,2890）", async () => {
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const authMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/authController.ts");
  const runtimeSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");

  // 1) C2-0925：文件夹读取期间用户切换会话取消旧跳转并消费确认，授权变化取消跳转但保留原待处理请求
  assert.equal(
    typeof sidebarControllerMod.consumeNativeProjectBridge,
    "function",
    "sidebarController 必须导出 consumeNativeProjectBridge 供校验文件夹跳转守卫",
  );
  const validProjectId = `elves-project-${"a".repeat(64)}`;
  for (const changed of ["selection", "authorization"]) {
    let pendingNav = { projectId: validProjectId, requestId: "req-nav-1" };
    const readyProjects = [];
    const sidebarDeferred = createDeferredPromise();
    let currentScope = '["desktop-a",1]';
    let currentSelectionVersion = 1;
    const restoreBridge = saveGlobalProps("__ELVES_CLIENT__");
    globalThis.__ELVES_CLIENT__ = {
      projectNavigation: async ackId => {
        if (ackId && pendingNav?.requestId === ackId) pendingNav = null;
        return pendingNav;
      },
    };
    try {
      const fakeAuth = {
        getState: () => ({ authenticated: true, readOnly: false, authScope: currentScope, authEpoch: currentScope === '["desktop-a",1]' ? 1 : 2 }),
      };
      const fakeSidebar = {
        loadSidebar: () => sidebarDeferred.promise,
        getLatestSnapshot: () => ({ projects: [{ id: validProjectId, threads: [] }] }),
      };
      const task = sidebarControllerMod.consumeNativeProjectBridge(fakeAuth, fakeSidebar, false, pid => readyProjects.push(pid), {
        getSelectionVersion: () => currentSelectionVersion,
      });
      await Promise.resolve();
      await Promise.resolve();
      if (changed === "selection") currentSelectionVersion += 1;
      else currentScope = '["desktop-b",2]';
      sidebarDeferred.resolve({ projects: [{ id: validProjectId, threads: [] }] });
      await task;
      assert.deepEqual(readyProjects, [], `${changed} 变化后绝不得跳转新文件夹`);
      assert.equal(
        pendingNav === null,
        changed === "selection",
        changed === "selection" ? "切换会话必须消费确认请求" : "授权变化必须保留原待处理请求供新授权处理",
      );
    } finally {
      restoreBridge();
    }
  }
  assert.match(runtimeSrc, /consumeNativeProjectBridge/, "useWorkspaceRuntime.ts 必须调用 consumeNativeProjectBridge");

  // 2) C2-0931：fork 返回 unknown 持久化到 receiptStore，刷新后只查原 /api/receipts/<id>，切到他会话或换授权仅清理记录不强制跳转
  const sharedStorage = createMemoryWebStorage();
  const scopeA = '["dev-319",1]';
  const sessionStore1 = sessionStoreMod.useSessionStore;
  sessionStore1.getState().syncFromCoreState({ sidebar: null, selectedThreadId: "src-thread", readOnly: false });
  const threadLiveStore1 = threadLiveStoreMod.createThreadLiveStore();
  const receiptStore1 = receiptStoreMod.createReceiptStore({ storage: sharedStorage, scope: scopeA });
  const sidebarStore1 = sidebarStoreMod.createSidebarStore();
  threadLiveStore1
    .getState()
    .putLiveSnapshot("src-thread", { thread: { id: "src-thread", backend: "codex", status: { type: "idle" } }, turns: [], syncState: "live" });

  const conv1 = convMod.createConversationController({
    paneId: "main-fork-1",
    paneKind: "main",
    initialThreadId: "src-thread",
    transport: {
      requestJson: async apiPath => {
        if (apiPath === "/api/action/forkThread") {
          return { requestId: "fork-req-1", state: "unknown", result: { outcomeUnknown: true, message: "创建结果待核对" } };
        }
        return {};
      },
      randomId: () => "fork-req-1",
      getAuthScope: () => scopeA,
      getAuthEpoch: () => 1,
    },
    sessionStore: sessionStore1,
    sidebarStore: sidebarStore1,
    threadLiveStore: threadLiveStore1,
    receiptStore: receiptStore1,
  });
  const forkOut = await conv1.forkThreadAtTurn("src-thread", "turn-1");
  assert.equal(forkOut.status, "unknown");
  assert.equal(
    receiptStore1.getState().getPendingForTarget(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, receiptStoreMod.buildReceiptTargetKey({ threadId: "src-thread" }))
      ?.action,
    "forkThread",
    "fork unknown 必须持久化 pending 回执",
  );

  // 模拟页面刷新：新 receiptStore 从 storage 恢复后，用户已切到 another 会话，核对仅查原回执，收到 completed 只清理不强制跳转
  const receiptStore2 = receiptStoreMod.createReceiptStore({ storage: sharedStorage, scope: scopeA });
  assert.equal(receiptStore2.getState().hydratePersistedPending(scopeA), 1);
  assert.equal(
    receiptStore2.getState().getPendingForTarget(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, receiptStoreMod.buildReceiptTargetKey({ threadId: "src-thread" }))
      ?.action,
    "forkThread",
  );
  const sessionStore2 = sessionStoreMod.useSessionStore;
  sessionStore2.getState().syncFromCoreState({ selectedThreadId: "another" });
  const threadLiveStore2 = threadLiveStoreMod.createThreadLiveStore();
  const sidebarStore2 = sidebarStoreMod.createSidebarStore();
  const receiptReadPaths = [];
  const navigatedIds = [];
  const conv2 = convMod.createConversationController({
    paneId: "main-fork-2",
    paneKind: "main",
    initialThreadId: "another",
    transport: {
      requestJson: async apiPath => {
        receiptReadPaths.push(apiPath);
        return {
          requestId: "fork-req-1",
          state: "completed",
          result: { ok: true, status: "created", sourceThreadId: "src-thread", threadId: "forked-thread", conversationId: "forked-thread" },
        };
      },
      getAuthScope: () => scopeA,
      getAuthEpoch: () => 1,
    },
    sessionStore: sessionStore2,
    sidebarStore: sidebarStore2,
    threadLiveStore: threadLiveStore2,
    receiptStore: receiptStore2,
  });
  await conv2.recoverPendingForkReceipts({
    onForkCompleted: id => navigatedIds.push(id),
  });
  assert.deepEqual(receiptReadPaths, ["/api/receipts/fork-req-1"], "刷新后只查原 /api/receipts/<id>");
  assert.equal(
    receiptStore2.getState().getPendingForTarget(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, receiptStoreMod.buildReceiptTargetKey({ threadId: "src-thread" })),
    null,
    "完成后必须清理待确认记录",
  );
  assert.deepEqual(navigatedIds, [], "已切到其他会话后收到分支完成回执绝不得强制跳转");
  assert.equal(sessionStore2.getState().selectedThreadId, "another");

  // 3) C2-0949：同文档存储恢复 elves-pending（主会话 + 全部侧边回执），显式清理授权同步移除 elves-pending 与历史 elves-pending:side:* 残留键
  const legacyDisk = createMemoryWebStorage({
    "elves-pending": JSON.stringify([
      { id: "r-main", action: "removeQueued", deviceId: "device-a", operationScope: '["device-a",1]', time: 1, payload: { threadId: "main", messageId: "q" } },
      {
        id: "r-side-a",
        action: "removeQueued",
        deviceId: "device-a",
        operationScope: '["device-a",1]',
        time: 1,
        payload: { threadId: "side-a", messageId: "q" },
      },
      {
        id: "r-side-b",
        action: "removeQueued",
        deviceId: "device-a",
        operationScope: '["device-a",1]',
        time: 1,
        payload: { threadId: "side-b", messageId: "q" },
      },
    ]),
    "elves-pending:side:legacy-a": JSON.stringify({
      id: "r-legacy",
      action: "removeQueued",
      deviceId: "device-a",
      operationScope: '["device-a",1]',
      payload: { threadId: "legacy-a" },
    }),
  });
  const legacyReceiptStore = receiptStoreMod.createReceiptStore({ storage: legacyDisk, scope: '["device-a",1]' });
  const restoredLegacyCount = legacyReceiptStore.getState().hydratePersistedPending('["device-a",1]', { mainThreadId: "main" });
  assert.equal(restoredLegacyCount, 3, "必须从旧 elves-pending 恢复主会话与全部侧边回执");
  assert.equal(
    legacyReceiptStore.getState().getPendingForTarget(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, receiptStoreMod.buildReceiptTargetKey({ threadId: "main" }))
      ?.receiptId,
    "r-main",
  );
  assert.equal(
    legacyReceiptStore
      .getState()
      .getPendingForTarget(receiptStoreMod.sideReceiptOwnerKey("side-a"), receiptStoreMod.buildReceiptTargetKey({ threadId: "side-a" }))?.receiptId,
    "r-side-a",
  );
  assert.equal(
    legacyReceiptStore
      .getState()
      .getPendingForTarget(receiptStoreMod.sideReceiptOwnerKey("side-b"), receiptStoreMod.buildReceiptTargetKey({ threadId: "side-b" }))?.receiptId,
    "r-side-b",
  );
  receiptStoreMod.clearStoredPendingReceipts('["device-a",1]', legacyDisk);
  assert.equal(legacyDisk.getItem("elves-pending"), null);
  assert.equal(legacyDisk.getItem("elves-pending:side:legacy-a"), null, "显式清理授权必须连带清除历史 :side: 残留键");

  // 3b) 第二轮回归（LP-0319）：fork 等单条回执结案调用 clearPending 时，必须同步移除历史 elves-pending:side:* 中的同 ID 记录
  const settleLegacyDisk = createMemoryWebStorage({
    "elves-pending": JSON.stringify([
      { id: "lpv-fork-rec-319", action: "forkThread", deviceId: "device-a", operationScope: '["device-a",1]', payload: { threadId: "src-a" } },
    ]),
    "elves-pending:side:lpv-old-319": JSON.stringify([
      { id: "lpv-fork-rec-319", action: "forkThread", deviceId: "device-a", operationScope: '["device-a",1]', payload: { threadId: "src-a" } },
    ]),
  });
  const settleReceiptStore = receiptStoreMod.createReceiptStore({ storage: settleLegacyDisk, scope: '["device-a",1]' });
  settleReceiptStore.getState().hydratePersistedPending('["device-a",1]');
  settleReceiptStore.getState().clearPending(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, "lpv-fork-rec-319");
  assert.equal(settleLegacyDisk.getItem("elves-pending"), null, "结案 clearPending 必须移除 elves-pending");
  assert.equal(settleLegacyDisk.getItem("elves-pending:side:lpv-old-319"), null, "结案 clearPending 必须同步移除历史 elves-pending:side:* 中同 ID 记录");

  // 4) C2-0948 + C2-0950：新建首条按项目/实例/授权隔离 + 三种实例 isReceiptSending 判定
  assert.equal(typeof receiptStoreMod.isReceiptSending, "function", "receiptStore 必须导出 isReceiptSending");
  for (const tid of ["codex-a", "claude-a", "antigravity-a"]) {
    for (const st of ["sending", "unknown"]) {
      const pendingEntry = {
        clientMessageId: "c1",
        createdAt: 1,
        state: st,
        abandonableAfterMs: null,
        error: null,
        action: "send",
        threadId: tid,
        scope: '["device",1]',
      };
      assert.equal(
        receiptStoreMod.isReceiptSending(pendingEntry, { active: false, selectedThreadId: tid, scope: '["device",1]', creating: false }),
        st === "sending",
        `${tid} 在 ${st} 态下 isReceiptSending 判定须一致`,
      );
    }
    const sendingEntry = {
      clientMessageId: "c1",
      createdAt: 1,
      state: "sending",
      abandonableAfterMs: null,
      error: null,
      action: "send",
      threadId: tid,
      scope: '["device",1]',
    };
    assert.equal(
      receiptStoreMod.isReceiptSending(sendingEntry, { active: true, selectedThreadId: tid, scope: '["device",1]', creating: false }),
      false,
      "会话已在执行不得覆盖停止入口",
    );
    assert.equal(
      receiptStoreMod.isReceiptSending(sendingEntry, { active: false, selectedThreadId: "other", scope: '["device",1]', creating: false }),
      false,
      "切到他会话返回 false",
    );
    assert.equal(
      receiptStoreMod.isReceiptSending(sendingEntry, { active: false, selectedThreadId: tid, scope: '["device",2]', creating: false }),
      false,
      "更换授权返回 false",
    );
    // steerQueued / editMessage 等非主输入发送动作，即使会话空闲且 state="sending" 也不得触发主编辑器发送按钮转圈
    for (const nonComposerAction of ["steerQueued", "editMessage", "reorderQueued", "pauseQueued", "resumeQueued", "removeQueued", "forkThread"]) {
      assert.equal(
        receiptStoreMod.isReceiptSending(
          { ...sendingEntry, action: nonComposerAction },
          { active: false, selectedThreadId: tid, scope: '["device",1]', creating: false },
        ),
        false,
        `${tid} 下 ${nonComposerAction} 不得触发主编辑器发送按钮转圈`,
      );
    }
  }
  const createEntry = {
    clientMessageId: "c-create",
    createdAt: 1,
    state: "sending",
    abandonableAfterMs: null,
    error: null,
    action: "create",
    threadId: null,
    projectId: "p1",
    instanceId: "wsl:a",
    scope: '["device",1]',
  };
  assert.equal(receiptStoreMod.isPendingOwnerMatch(createEntry, { creating: true, projectId: "p1", instanceId: "wsl:a", scope: '["device",1]' }), true);
  assert.equal(receiptStoreMod.isPendingOwnerMatch(createEntry, { creating: true, projectId: "p2", instanceId: "wsl:a", scope: '["device",1]' }), false);
  assert.equal(receiptStoreMod.isPendingOwnerMatch(createEntry, { creating: true, projectId: "p1", instanceId: "wsl:b", scope: '["device",1]' }), false);
  assert.equal(receiptStoreMod.isPendingOwnerMatch(createEntry, { creating: true, projectId: "p1", instanceId: "wsl:a", scope: '["device",2]' }), false);

  // authController 授权重置须同步清除 sessionStorage 中的 elves-pending 与 elves-pending:side:* 残留键
  const authSessionStorage = createMemoryWebStorage({
    "elves-pending": JSON.stringify([{ id: "r1", operationScope: '["dev-auth",1]', payload: { threadId: "t1" } }]),
    "elves-pending:side:s1": JSON.stringify({ id: "r2", operationScope: '["dev-auth",1]', payload: { threadId: "s1" } }),
  });
  const authCtrl = authMod.createAuthController({
    transport: { requestJson: async () => ({}), getAuthScope: () => '["dev-auth",1]' },
    sessionStorage: authSessionStorage,
  });
  await authCtrl.resetAllStoresForAuthChange("logout", { preserveDrafts: false });
  assert.equal(authSessionStorage.getItem("elves-pending"), null);
  assert.equal(authSessionStorage.getItem("elves-pending:side:s1"), null);

  conv1.dispose();
  conv2.dispose();
  sidebarStore1.getState().dispose();
  sidebarStore2.getState().dispose();
});

test("[LP-0582] 切会话与挂起 rememberTranscript 写入终态轮次展示缓存、live-store>1 延迟 60ms 写盘、flushPendingTranscriptPersists 立即冲刷并记录阅读位置（搬运 transcript.js:250-300）", async () => {
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const sessionStore = sessionStoreMod.useSessionStore;
  sessionStore.getState().syncFromCoreState({ sidebar: null, selectedThreadId: "thread-old", readOnly: false });
  const threadLiveStore = threadLiveStoreMod.createThreadLiveStore();
  const receiptStore = receiptStoreMod.createReceiptStore({ storage: null, scope: '["dev-582",1]' });
  const sidebarStore = sidebarStoreMod.createSidebarStore();

  const persistedWrites = [];
  const readingPositions = [];
  const timers = [];
  const clearedTimers = [];

  const convCtrl = convMod.createConversationController({
    paneId: "main-lp582",
    paneKind: "main",
    initialThreadId: "thread-old",
    transport: {
      requestJson: async apiPath => {
        if (apiPath === "/api/read/thread") return { thread: { id: "thread-new", backend: "codex", status: { type: "idle" } } };
        if (apiPath === "/api/read/history") return { data: [] };
        return {};
      },
      getAuthScope: () => '["dev-582",1]',
    },
    sessionStore,
    sidebarStore,
    threadLiveStore,
    receiptStore,
    persistTranscriptSnapshot: (threadId, snapshot) => {
      persistedWrites.push({ threadId, snapshot });
    },
    rememberReadingPosition: pos => {
      readingPositions.push(pos);
    },
    liveThreadLimit: () => 4,
    setTimer: (fn, delayMs) => {
      const token = { id: timers.length + 1, fn, delayMs, cleared: false };
      timers.push(token);
      return token;
    },
    clearTimer: token => {
      if (token) {
        token.cleared = true;
        clearedTimers.push(token);
      }
    },
  });

  // 1) 混有终态（completed）与进行中（inProgress）轮次时，延迟 60ms 写盘且只落盘终态轮次并重置 followMessages/scrollTop/anchor
  threadLiveStore.getState().putLiveSnapshot("thread-old", {
    thread: { id: "thread-old", backend: "codex", status: { type: "active" } },
    turns: [
      { id: "t-done", status: "completed", items: [{ id: "m1", type: "agentMessage", text: "已完成" }] },
      { id: "t-running", status: "inProgress", items: [{ id: "m2", type: "agentMessage", text: "流式中" }] },
    ],
    syncState: "live",
  });

  await convCtrl.selectAndLoadThread("thread-new");
  assert.equal(timers.length, 1, "切走 live-store 容量 > 1 的长会话时应预约 60ms 延迟写盘，不阻塞新会话首读");
  assert.equal(timers[0].delayMs, 60);
  assert.equal(persistedWrites.length, 0, "延迟 60ms 到期前不应同步写盘");
  assert.equal(readingPositions.length, 1, "切走会话必须立即调用 rememberReadingPosition");

  // 2) 页面挂起/离页调用 flushPendingTranscriptPersists 立即取消定时器并同步冲刷写盘
  convCtrl.flushPendingTranscriptPersists();
  assert.equal(clearedTimers.length, 1, "冲刷时必须取消挂起的 60ms 定时器");
  assert.equal(persistedWrites.length, 1);
  assert.equal(persistedWrites[0].threadId, "thread-old");
  assert.deepEqual(
    persistedWrites[0].snapshot.turns.map(t => t.id),
    ["t-done"],
    "混有未定稿轮次时只允许把 completed/failed/interrupted 终态轮次写入展示缓存",
  );
  assert.equal(persistedWrites[0].snapshot.followMessages, true);
  assert.equal(persistedWrites[0].snapshot.scrollTop, 0);
  assert.equal(persistedWrites[0].snapshot.anchor, null);

  // 3) 全部轮次均已定稿且 deferPersist=false（挂起直接落盘）时立即写盘保留全部终态轮次
  threadLiveStore.getState().putLiveSnapshot("thread-new", {
    thread: { id: "thread-new", backend: "codex", status: { type: "idle" } },
    turns: [
      { id: "t-a", status: "completed", items: [] },
      { id: "t-b", status: "failed", items: [] },
      { id: "t-c", status: "interrupted", items: [] },
    ],
    syncState: "live",
  });
  convCtrl.rememberTranscriptSnapshot("thread-new", { deferPersist: false });
  assert.equal(persistedWrites.length, 2);
  assert.deepEqual(
    persistedWrites[1].snapshot.turns.map(t => t.id),
    ["t-a", "t-b", "t-c"],
  );

  convCtrl.dispose();
  sidebarStore.getState().dispose();
});

/* ============================================================================
 * LP-0064 & LP-0176：队列恢复/压缩停止/取回409/rewind双阶段文案 & 侧栏只读离线保护/可靠权限409释放
 * （按包 LPK-aux-recovery-01 要求统一写入已租用 CI 清单文件 scripts/phase4-shell-sidebar.test.mjs）
 * ========================================================================== */

// 搬自 05-goal-queue-compaction.case.mjs:2916,2980,3059,3128（LP-0064 分支 1）
test("[LP-0064] 服务端编辑完成后清理 queuedEdits 保留待确认回执，重启自动清理旧 queue-edit 与 queue-edit-ended", async () => {
  const recoveryMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/workspaceRecovery.ts");
  const pendingMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/pending.ts");
  const queueStateLocal = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/state.ts");

  assert.equal(typeof recoveryMod.reconcileQueuedEditRecoveryRecords, "function", "workspaceRecovery 须导出 reconcileQueuedEditRecoveryRecords");
  assert.equal(typeof recoveryMod.cleanupLegacyQueuedEditStorage, "function", "workspaceRecovery 须导出 cleanupLegacyQueuedEditStorage");

  // 1) C2-0488：服务端返回空 edits 后清理已完成 queuedEdits，但保留存在待确认回执的编辑记录
  const queuedEdits = new Map();
  const removedDraftEdits = [];
  const edit = {
    threadId: "main",
    editId: "finished-edit",
    deviceId: "device-a",
    state: "editing",
    message: { id: "original" },
    originalText: "原文",
    text: "已修改",
    backup: { text: "" },
  };
  queuedEdits.set("main", edit);
  recoveryMod.reconcileQueuedEditRecoveryRecords({
    threadId: "main",
    edits: [],
    queuedEdits,
    pendingReceipt: null,
    currentDeviceId: "device-a",
    onFinishEdit: target => {
      queuedEdits.delete(target.threadId);
      removedDraftEdits.push(target.editId);
    },
  });
  assert.equal(queuedEdits.size, 0, "服务端已完成的旧编辑记录必须从 queuedEdits 清理");
  assert.deepEqual(removedDraftEdits, ["finished-edit"]);

  const waiting = { ...edit, editId: "pending-edit" };
  queuedEdits.set("main", waiting);
  recoveryMod.reconcileQueuedEditRecoveryRecords({
    threadId: "main",
    edits: [],
    queuedEdits,
    pendingReceipt: { action: "editQueued", deviceId: "device-a", payload: { threadId: "main", editId: "pending-edit" } },
    currentDeviceId: "device-a",
    onFinishEdit: target => {
      queuedEdits.delete(target.threadId);
      removedDraftEdits.push(target.editId);
    },
  });
  assert.equal(queuedEdits.get("main"), waiting, "待确认编辑回执不得被清理");
  assert.deepEqual(removedDraftEdits, ["finished-edit"], "待确认编辑不得触发持久化删除");

  // 2) C2-0489 & C2-0491：重启恢复仅保留普通草稿，自动清理 IndexedDB 旧 queue-edit 与 queue-edit-ended，
  //    并从 sessionStorage 剔除 queue-edit-ended 同时保留其他授权作用域的有效失败恢复记录
  const legacyFailed = {
    id: "queue-old",
    action: "send",
    payload: { threadId: "main" },
    deviceId: "dev",
    recoveryScope: '["dev",1]',
    recoveryReason: "queue-edit-ended",
    draft: { text: "旧冲突稿", skills: [], attachments: [] },
  };
  const realFailed = {
    id: "send-fail",
    action: "send",
    payload: { threadId: "main" },
    deviceId: "dev",
    recoveryScope: '["dev",1]',
    draft: { text: "真发送失败", skills: [], attachments: [] },
  };
  const otherScopeFailed = {
    id: "other-fail",
    action: "send",
    payload: { threadId: "main" },
    deviceId: "other-dev",
    recoveryScope: '["other-dev",2]',
    sessionRecovery: true,
    draft: { text: "其他授权失败稿", skills: [], attachments: [] },
  };
  const sessionMap = new Map([
    ["elves-failed-inputs", JSON.stringify([legacyFailed, { ...realFailed, sessionRecovery: true }, otherScopeFailed])],
    ["elves-queue-edits", JSON.stringify([{ threadId: "main", editId: "legacy-edit", deviceId: "dev", state: "editing", text: "旧 sessionStorage 残留" }])],
  ]);
  const mockSessionStorage = {
    getItem: key => (sessionMap.has(key) ? sessionMap.get(key) : null),
    setItem: (key, val) => {
      sessionMap.set(key, String(val));
    },
    removeItem: key => {
      sessionMap.delete(key);
    },
  };
  const removedLegacyQueueEdits = [];
  const removedLegacyFailed = [];
  const recoveryBuckets = new Map([
    ["queue-edit", new Map([["legacy-edit", { threadId: "main", editId: "legacy-edit", deviceId: "dev", state: "editing", text: "旧取回内容" }]])],
    [
      "failed",
      new Map([
        [legacyFailed.id, structuredClone(legacyFailed)],
        [realFailed.id, structuredClone(realFailed)],
      ]),
    ],
    ["draft", new Map([["main", { text: "普通草稿保留", skills: [], attachments: [] }]])],
    ["pending", new Map()],
  ]);
  const mockRecoveryStore = {
    list: async (_scope, kind) => {
      const bucket = recoveryBuckets.get(kind);
      return bucket ? [...bucket.entries()].map(([id, value]) => ({ id, value: structuredClone(value) })) : [];
    },
    remove: async (_scope, kind, id) => {
      recoveryBuckets.get(kind)?.delete(id);
      if (kind === "queue-edit") removedLegacyQueueEdits.push(id);
      if (kind === "failed") removedLegacyFailed.push(id);
    },
  };
  const protocolStoresMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/stores.ts");
  const restoreGlobalSessionStorage = saveGlobalProps("sessionStorage");
  const prevQueuedEditsEntries = [...queueStateLocal.queuedEdits.entries()];
  const prevEditingQueuedMessage = queueStateLocal.editingQueuedMessage;
  const prevProtocolRecoveryMethods = {
    activate: protocolStoresMod.recoveryStore.activate,
    list: protocolStoresMod.recoveryStore.list,
    listMany: protocolStoresMod.recoveryStore.listMany,
    remove: protocolStoresMod.recoveryStore.remove,
  };
  try {
    globalThis.sessionStorage = mockSessionStorage;
    queueStateLocal.queuedEdits.clear();
    queueStateLocal.setEditingQueuedMessage(null);

    const cleanupResult = await recoveryMod.cleanupLegacyQueuedEditStorage({
      scope: '["dev",1]',
      deviceId: "dev",
      recoveryStore: mockRecoveryStore,
      sessionStorage: mockSessionStorage,
    });
    assert.deepEqual(removedLegacyQueueEdits, ["legacy-edit"], "旧版 IndexedDB queue-edit 必须自动清理");
    assert.deepEqual(cleanupResult.removedQueueEditIds, ["legacy-edit"], "返回值必须报告已删除的旧 queue-edit id");
    assert.equal((await mockRecoveryStore.list('["dev",1]', "queue-edit")).length, 0, "真实存储中的旧 queue-edit 记录必须已清空");
    assert.deepEqual(removedLegacyFailed, [legacyFailed.id], "IndexedDB 中的历史 queue-edit-ended 记录应自动清理");
    assert.deepEqual(
      (await mockRecoveryStore.list('["dev",1]', "failed")).map(entry => entry.id),
      [realFailed.id],
      "真实存储中仅保留真发送失败记录",
    );
    assert.deepEqual(
      (await mockRecoveryStore.list('["dev",1]', "draft")).map(entry => entry.id),
      ["main"],
      "清理旧 queue-edit 时不得误删普通草稿",
    );
    assert.deepEqual(
      cleanupResult.validFailedRecoveries.map(item => item.id),
      [realFailed.id],
      "返回的有效失败恢复记录应仅含当前作用域真发送失败记录",
    );

    // 模拟重启后走真实 restorePrivateInputs 恢复路径：即使再放入一条旧 queue-edit，也不得复活进全局 queueState.queuedEdits 并自动清理 elves-queue-edits
    recoveryBuckets
      .get("queue-edit")
      .set("legacy-edit-restart", { threadId: "main", editId: "legacy-edit-restart", deviceId: "dev", state: "editing", text: "重启前残留" });
    Object.assign(protocolStoresMod.recoveryStore, {
      activate: async scope => ({ owner: scope, generation: "gen-1" }),
      list: (scope, kind) => mockRecoveryStore.list(scope, kind),
      listMany: async (scope, kinds) => Promise.all(kinds.map(kind => mockRecoveryStore.list(scope, kind))),
      remove: (scope, kind, id) => mockRecoveryStore.remove(scope, kind, id),
    });
    const restartHooks = createPendingHostHooksFixture(pendingMod, { deviceId: "dev", threadId: "main" });
    await restartHooks.restorePrivateInputs({ device: { id: "dev", createdAtMs: 1 } });
    await Promise.resolve();
    assert.equal(queueStateLocal.queuedEdits.size, 0, "重启恢复后旧版 queue-edit 绝不得复活到真实 queueState.queuedEdits");
    assert.equal(queueStateLocal.editingQueuedMessage, null, "重启恢复后不得进入 editingQueuedMessage 态");
    assert.equal(mockSessionStorage.getItem("elves-queue-edits"), null, "重启恢复必须自动清理 sessionStorage 旧 elves-queue-edits");
    assert.equal((await mockRecoveryStore.list('["dev",1]', "queue-edit")).length, 0, "重启恢复后残留 queue-edit 也必须从存储删除");

    const storedAfterRestore = JSON.parse(mockSessionStorage.getItem("elves-failed-inputs"));
    assert.deepEqual(
      storedAfterRestore.map(item => item.id),
      [realFailed.id, otherScopeFailed.id],
      "清理旧 queue-edit-ended 时不得误删其他授权作用域的有效恢复记录",
    );
  } finally {
    Object.assign(protocolStoresMod.recoveryStore, prevProtocolRecoveryMethods);
    restoreGlobalSessionStorage();
    queueStateLocal.queuedEdits.clear();
    for (const [k, v] of prevQueuedEditsEntries) queueStateLocal.queuedEdits.set(k, v);
    queueStateLocal.setEditingQueuedMessage(prevEditingQueuedMessage);
  }

  // 3) C2-0491 渲染层忽略 queue-edit-ended 且不遮挡后续真实发送失败记录
  assert.equal(composerControllerMod.describeFailedRecoveryBanner(legacyFailed, true), null, "queue-edit-ended 不得生成横幅文案");
  assert.match(composerControllerMod.describeFailedRecoveryBanner(realFailed, true), /上次发送失败/);

  // 4) C2-0490：另一窗口结束队列编辑时直接清理编辑记录，不生成冲突恢复且不把旧 backup 写回普通草稿
  const ordinaryDraftWrites = [];
  const conflictNotices = [];
  const finishEdit = {
    threadId: "main-c490",
    editId: "edit-c490",
    deviceId: "device-a",
    state: "editing",
    text: "本页修改",
    backup: { text: "过期备份" },
  };
  queueStateLocal.queuedEdits.set("main-c490", finishEdit);
  queueStateLocal.setEditingQueuedMessage(finishEdit);
  const pendingHooks = createPendingHostHooksFixture(pendingMod, {
    deviceId: "device-a",
    threadId: "main-c490",
    saveDraft: async (...args) => ordinaryDraftWrites.push(args),
    showNotice: msg => conflictNotices.push(msg),
  });
  pendingHooks.finishQueuedMessageEdit(finishEdit);
  assert.equal(queueStateLocal.queuedEdits.has("main-c490"), false, "跨窗口结束后必须立即清除 queuedEdits");
  assert.equal(queueStateLocal.editingQueuedMessage, null, "跨窗口结束后必须退出 editingQueuedMessage");
  assert.deepEqual(ordinaryDraftWrites, [], "不得把旧 backup 写回普通草稿表");
  assert.deepEqual(conflictNotices, [], "不得弹出 queue-edit-ended 冲突提示");
});

// 搬自 05-goal-queue-compaction.case.mjs:3285,3299,3548,3574,3658,4615（LP-0064 分支 2/3/4）
test("[LP-0064] 压缩期间队列编辑与停止按钮、取回409刷新队列与starting禁发、Claude rewind双阶段文案", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getSharedShellSsrServer();
  {
    const composerMod = await server.ssrLoadModule("/src/workspace/conversation/PromptComposer.tsx");
    const ssrCoreState = await server.ssrLoadModule("/src/protocol/core/state.ts");
    const { PromptComposer, resolvePromptComposerSendControls } = composerMod;
    assert.equal(typeof resolvePromptComposerSendControls, "function", "PromptComposer 须导出 resolvePromptComposerSendControls");
    assert.equal(typeof auxMod.executeQueuedMessageWithdrawToDraft, "function", "useWorkspaceRootAux 须导出 executeQueuedMessageWithdrawToDraft");

    const fullCaps = {
      canSend: true,
      canApprove: true,
      canSwitchModel: true,
      canSwitchReasoningEffort: true,
      canSwitchPermissionMode: true,
      canManageAttachments: true,
      canUseSkills: true,
      canUseGoalAndSchedule: true,
      readOnly: false,
    };

    // 1) C2-0492：压缩期间的队列编辑保留发送按钮、输入框和附件操作
    const compactEditingControls = resolvePromptComposerSendControls({
      isDisabled: false,
      isPromptDisabled: false,
      sending: false,
      showStopButton: false,
      hasSubmittableContent: true,
      compacting: true,
      compactionQueueSendSupported: false,
      editingQueued: true,
      queuedEditState: "editing",
    });
    assert.equal(compactEditingControls.sendDisabled, false, "压缩期间队列编辑不得禁用发送按钮");
    assert.equal(compactEditingControls.attachmentsLocked, false, "压缩期间队列编辑不得锁定附件操作");
    assert.equal(compactEditingControls.promptDisabled, false, "压缩期间队列编辑不得禁用输入框");
    assert.equal(compactEditingControls.queuedEditState, "editing");
    const compactEditingHtml = renderToStaticMarkup(
      React.createElement(PromptComposer, {
        paneId: "main-pane",
        backend: "codex",
        capabilities: fullCaps,
        text: "压缩中编辑的队列消息",
        onTextChange: () => {},
        compacting: true,
        editingQueued: true,
        queuedEditState: "editing",
      }),
    );
    assert.match(compactEditingHtml, /data-role="composer-send-button"[^>]*data-action="send"/);
    assert.match(compactEditingHtml, /data-role="composer-send-button"[^>]*data-queued-edit-state="editing"/);
    assert.doesNotMatch(compactEditingHtml, /data-role="composer-send-button"[^>]*disabled=""/);
    assert.doesNotMatch(compactEditingHtml, /type="file"[^>]*disabled=""/, "压缩期间队列编辑不得禁用附件文件选择");

    // 2) C2-0493：已确认压缩先于线程执行状态到达时，空输入显示可用停止按钮（即使 Fast 保存或无排队能力），有内容仍可排队发送
    const prevSession = ssrCoreState.session;
    try {
      ssrCoreState.setSession({ device: { id: "device-a" }, capabilities: { fastMode: true, serviceFastMode: true, compactionQueueSend: false } });
      const stopWhileCompactingHtml = renderToStaticMarkup(
        React.createElement(PromptComposer, {
          paneId: "main-pane",
          backend: "codex",
          capabilities: fullCaps,
          text: "",
          onTextChange: () => {},
          confirmedRunning: false,
          compacting: true,
          fastMode: { enabled: true, loading: true, saving: true, disabled: false, visible: true },
        }),
      );
      assert.match(stopWhileCompactingHtml, /data-role="composer-send-button"[^>]*data-action="stop"/);
      assert.match(stopWhileCompactingHtml, /data-role="composer-send-button"[^>]*aria-label="停止压缩"/);
      assert.match(stopWhileCompactingHtml, /data-role="composer-send-button"[^>]*title="停止压缩"/);
      assert.doesNotMatch(stopWhileCompactingHtml, /data-role="composer-send-button"[^>]*disabled=""/, "Fast 保存和排队能力缺失均不能禁用停止压缩");

      ssrCoreState.setSession({ device: { id: "device-a" }, capabilities: { compactionQueueSend: true } });
      for (const [textVal, atts] of [
        ["补充消息", []],
        ["", [{ id: "img-1", kind: "image", name: "a.png" }]],
      ]) {
        const queuedSendHtml = renderToStaticMarkup(
          React.createElement(PromptComposer, {
            paneId: "main-pane",
            backend: "codex",
            capabilities: fullCaps,
            text: textVal,
            attachments: atts,
            onTextChange: () => {},
            confirmedRunning: false,
            compacting: true,
          }),
        );
        assert.match(queuedSendHtml, /data-role="composer-send-button"[^>]*data-action="send"/);
        assert.match(queuedSendHtml, /data-role="composer-send-button"[^>]*aria-label="发送到原生消息队列"/);
        assert.doesNotMatch(queuedSendHtml, /data-role="composer-send-button"[^>]*disabled=""/);
      }

      const afterCompactionHtml = renderToStaticMarkup(
        React.createElement(PromptComposer, {
          paneId: "main-pane",
          backend: "codex",
          capabilities: fullCaps,
          text: "",
          onTextChange: () => {},
          confirmedRunning: false,
          compacting: false,
        }),
      );
      assert.match(afterCompactionHtml, /data-role="composer-send-button"[^>]*data-action="send"/);
      assert.match(afterCompactionHtml, /data-role="composer-send-button"[^>]*disabled=""/, "压缩结束后恢复空输入禁用态");
    } finally {
      ssrCoreState.setSession(prevSession);
    }

    // 3) C2-0499：取回排队消息后沿用普通输入和发送入口，空内容禁用发送但不切 stop
    for (const active of [false, true]) {
      for (const value of ["继续修改的排队消息", ""]) {
        const html = renderToStaticMarkup(
          React.createElement(PromptComposer, {
            paneId: "main-pane",
            backend: "codex",
            capabilities: fullCaps,
            text: value,
            onTextChange: () => {},
            confirmedRunning: active,
            editingQueued: true,
            queuedEditState: "editing",
          }),
        );
        assert.match(html, /data-role="composer-send-button"[^>]*data-action="send"/);
        assert.match(html, /data-role="composer-send-button"[^>]*data-queued-edit-state="editing"/);
        assert.match(html, /data-role="composer-send-button"[^>]*aria-label="发送消息"/);
        if (value) assert.doesNotMatch(html, /data-role="composer-send-button"[^>]*disabled=""/);
        else assert.match(html, /data-role="composer-send-button"[^>]*disabled=""/);
      }
    }

    // 4) C2-0501：其他编辑身份的请求不显示发送进度；取回期间（starting）禁用发送但保持 data-action="send" 且无旋转图标
    const otherEditControls = resolvePromptComposerSendControls({
      isDisabled: false,
      isPromptDisabled: false,
      sending: false,
      showStopButton: false,
      hasSubmittableContent: true,
      editingQueued: true,
      queuedEditState: "editing",
      activeEditId: "edit-current",
      pendingEditRequest: { action: "cancelQueuedEdit", threadId: "t-1", editId: "other-edit" },
    });
    assert.equal(otherEditControls.showSendingSpinner, false, "非当前编辑身份请求不得显示发送旋转图标");
    assert.equal(otherEditControls.effectiveSendStatusText, "", "非当前编辑身份请求不得显示发送状态文案");

    const startingHtml = renderToStaticMarkup(
      React.createElement(PromptComposer, {
        paneId: "main-pane",
        backend: "codex",
        capabilities: fullCaps,
        text: "取回中草稿",
        onTextChange: () => {},
        editingQueued: true,
        queuedEditState: "starting",
        activeEditId: "edit-current",
        pendingEditRequest: { action: "cancelQueuedEdit", threadId: "t-1", editId: "edit-current" },
      }),
    );
    assert.match(startingHtml, /data-role="composer-send-button"[^>]*data-action="send"/);
    assert.match(startingHtml, /data-role="composer-send-button"[^>]*data-queued-edit-state="starting"/);
    assert.match(startingHtml, /data-role="composer-send-button"[^>]*disabled=""/, "取回期间必须禁用发送按钮");
    assert.doesNotMatch(startingHtml, /data-icon="sessionActive"/, "取回期间不得展示发送中旋转图标");

    // 5) C2-0500：排队消息取回失败（409 / 网络错误）不改动普通草稿并刷新队列；侧边面板对等取回为普通草稿
    let mainDraftText = "原草稿";
    let sideDraftText = "";
    const withdrawNotices = [];
    let mainReloads = 0;
    const stateTrace = [];
    const msg = { id: "q-side-1", text: "侧边排队内容", prompt: "侧边排队内容", clientUserMessageId: "cs-1", createdAt: 300 };

    const fail409 = await auxMod.executeQueuedMessageWithdrawToDraft({
      threadId: "t-main",
      message: msg,
      supportsQueuedWithdrawDraft: true,
      withdrawFromServer: async () => ({ status: "failed", error: "队列消息已变化", code: 409 }),
      reloadQueue: async () => {
        mainReloads += 1;
      },
      isOnline: () => true,
      hasActiveReceipt: () => false,
      isCurrentThread: () => true,
      showNotice: m => withdrawNotices.push(m),
      onStateChange: s => stateTrace.push(s),
      onApplyDraft: draft => {
        mainDraftText = draft.text || "";
      },
    });
    assert.equal(fail409.ok, false);
    assert.equal(mainDraftText, "原草稿", "409 失败时不得改动原普通草稿");
    assert.equal(withdrawNotices[0], "队列消息已变化");
    assert.equal(mainReloads, 1, "409 取回失败后必须刷新队列");
    assert.deepEqual(stateTrace, ["starting", ""], "取回期间置 starting，结束后复位");

    // 侧边面板经真实 approvalController.withdrawQueuedMessageToDraft 取回为普通草稿，绝不进入受限编辑态；
    // 并以同一控制器的 getQueuedEditRecoveryState / pane 编辑态字段做正反对照（进入编辑态为真、切走其他会话与取消后为假）
    const approvalMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/approvalController.ts");
    const queueStateSide = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/state.ts");
    const sideSessionStore = sessionStoreMod.useSessionStore;
    const prevSideSession = coreState.session;
    const prevSideSelected = sideSessionStore.getState().selectedThreadId;
    const prevSideQueuedEdits = [...queueStateSide.queuedEdits.entries()];
    const prevSideChecks = [...queueStateSide.queuedEditChecks.entries()];
    const prevSideEditing = queueStateSide.editingQueuedMessage;
    const sideLiveStore = threadLiveStoreMod.createThreadLiveStore();
    const sideReceiptStore = receiptStoreMod.createReceiptStore({ initialAuthEpoch: 1, scope: '["dev-side-64",1]' });
    sideLiveStore.getState().putLiveSnapshot("t-side", {
      thread: { id: "t-side", backend: "codex", status: { type: "running" } },
      turns: [],
      queue: { messages: [msg], paused: false },
    });
    const withdrawDeferred = createDeferredPromise();
    const sideApprovalCtrl = approvalMod.createApprovalController({
      transport: {
        requestJson: async (apiPath, body) => {
          if (apiPath === "/api/action/removeQueued") {
            assert.equal(body?.returnDraft, true, "侧边取回必须携带 returnDraft: true");
            return withdrawDeferred.promise;
          }
          if (apiPath === "/api/read/queueEdit") {
            return {
              ok: true,
              threadId: body?.threadId,
              editId: body?.editId,
              canResume: true,
              canDismiss: true,
              editState: "editing",
              draftText: "旧受限编辑",
            };
          }
          if (apiPath === "/api/action/dismissQueuedEdit") {
            return { state: "completed", result: { ok: true, queuedMessages: [] } };
          }
          if (apiPath === "/api/read/queue") {
            return { queuedMessages: [], paused: false };
          }
          return { ok: true };
        },
        getAuthScope: () => '["dev-side-64",1]',
        getDeviceId: () => "dev-side-64",
        randomId: () => "rcpt-side-64",
        now: () => 1_000_000,
      },
      threadLiveStore: sideLiveStore,
      receiptStore: sideReceiptStore,
      sessionStore: sideSessionStore,
    });
    sideApprovalCtrl.setQueueRuntimeHooks({
      confirmAction: async () => true,
      supportsQueueEditRecovery: () => true,
      isBackendOnline: () => true,
      isThreadReadOnly: () => false,
    });
    const sidePane = { id: "side-pane-t-side", primaryMain: false };
    const otherSidePane = { id: "side-pane-t-other", primaryMain: false };
    const sideStateTrace = [];
    try {
      coreState.setSession({
        connected: true,
        device: { id: "dev-side-64", createdAtMs: 1 },
        capabilities: { queuedWithdrawDraft: true, queueEditRecovery: true },
      });
      sideSessionStore.getState().syncFromCoreState({ selectedThreadId: "t-main", connected: true, readOnly: false, deviceId: "dev-side-64" });
      queueStateSide.queuedEdits.clear();
      queueStateSide.queuedEditChecks.clear();
      queueStateSide.clearPaneEditingQueuedMessages();
      queueStateSide.setEditingQueuedMessage(null);

      const sideTask = auxMod.executeQueuedMessageWithdrawToDraft({
        threadId: "t-side",
        message: msg,
        supportsQueuedWithdrawDraft: true,
        withdrawFromServer: () => sideApprovalCtrl.withdrawQueuedMessageToDraft("side:t-side", "t-side", msg.id),
        reloadQueue: async () => {},
        isOnline: () => true,
        hasActiveReceipt: () => false,
        isCurrentThread: () => true,
        showNotice: m => withdrawNotices.push(m),
        onStateChange: s => sideStateTrace.push(s),
        onApplyDraft: draft => {
          sideDraftText = draft.text || "";
        },
      });
      await Promise.resolve();
      assert.deepEqual(sideStateTrace, ["starting"], "侧边取回在途须进入 starting 过渡态");
      withdrawDeferred.resolve({ state: "completed", result: { ok: true, draft: { prompt: "侧边排队内容" }, queueInsertBeforeIds: [] } });
      const sideOk = await sideTask;
      assert.equal(sideOk.ok, true);
      assert.equal(sideDraftText, "侧边排队内容", "侧边面板应直接写入普通草稿");
      assert.deepEqual(sideStateTrace, ["starting", ""], "侧边取回完成后须退出 starting 且不进入 editing");
      assert.equal(sideApprovalCtrl.getQueuedEditRecoveryState("t-side"), null, "侧边取回为普通草稿后控制器不得进入排队编辑恢复态");
      assert.equal(queueStateSide.queuedEdits.has("t-side"), false, "侧边取回为普通草稿不得写入 queuedEdits");
      assert.equal(queueStateSide.getPaneEditingQueuedMessage(sidePane), null, "侧边取回为普通草稿不得占用侧边面板受限编辑态");

      // 正反对照：真实进入旧排队编辑态时控制器字段为真，切走其他会话与取消编辑后回到假
      const legacySideEdit = {
        threadId: "t-side",
        editId: "edit-side-64",
        deviceId: "dev-side-64",
        state: "editing",
        message: { id: msg.id },
        originalText: "原文",
        text: "旧受限编辑",
        backup: { text: "" },
      };
      queueStateSide.queuedEdits.set("t-side", legacySideEdit);
      queueStateSide.setPaneEditingQueuedMessage(sidePane, legacySideEdit);
      sideReceiptStore.getState().setPending("side:t-side", {
        clientMessageId: "cid-side-edit-64",
        receiptId: "rid-side-edit-64",
        threadId: "t-side",
        action: "editQueued",
        editId: "edit-side-64",
        deviceId: "dev-side-64",
        state: "unknown",
        scope: '["dev-side-64",1]',
      });
      await sideApprovalCtrl.checkQueuedMessageEdit("t-side", "edit-side-64");
      const activeRecoveryState = sideApprovalCtrl.getQueuedEditRecoveryState("t-side");
      assert.equal(activeRecoveryState?.editState, "editing", "正对照：进入编辑态时控制器真实返回 editState=editing");
      assert.equal(activeRecoveryState?.canDismiss, true, "正对照：进入编辑态时控制器真实返回可结束编辑");
      assert.equal(Boolean(queueStateSide.getPaneEditingQueuedMessage(sidePane)), true, "正对照：侧边面板真实进入排队编辑态");
      assert.equal(sideApprovalCtrl.getQueuedEditRecoveryState("t-other"), null, "切走对照：切换到其他会话时编辑态必须为 null");
      assert.equal(Boolean(queueStateSide.getPaneEditingQueuedMessage(otherSidePane)), false, "切走对照：其他侧边面板编辑态必须为假");

      const dismissed = await sideApprovalCtrl.dismissQueuedMessageEdit("side:t-side", "t-side", "edit-side-64");
      queueStateSide.setPaneEditingQueuedMessage(sidePane, null);
      assert.equal(dismissed, true, "取消/结束排队编辑须成功");
      assert.equal(sideApprovalCtrl.getQueuedEditRecoveryState("t-side"), null, "反对照：取消编辑后控制器真实编辑态必须归零");
      assert.equal(queueStateSide.queuedEdits.has("t-side"), false, "反对照：取消编辑后 queuedEdits 必须清空");
      assert.equal(Boolean(queueStateSide.getPaneEditingQueuedMessage(sidePane)), false, "反对照：取消编辑后侧边面板编辑态必须为假");
    } finally {
      sideApprovalCtrl.dispose();
      queueStateSide.queuedEdits.clear();
      for (const [k, v] of prevSideQueuedEdits) queueStateSide.queuedEdits.set(k, v);
      queueStateSide.queuedEditChecks.clear();
      for (const [k, v] of prevSideChecks) queueStateSide.queuedEditChecks.set(k, v);
      queueStateSide.clearPaneEditingQueuedMessages();
      queueStateSide.setEditingQueuedMessage(prevSideEditing);
      coreState.setSession(prevSideSession);
      sideSessionStore.getState().syncFromCoreState({ selectedThreadId: prevSideSelected });
    }

    // 6) C2-0526：Claude 终端回退菜单选择/确认双阶段提示与缺原文回退说明
    const queuedLine = "此时发送的消息会先排队，等终端完成或取消回退后再执行；如果终端确认回退，这些消息会接在回退点之后执行。";
    const selectRewind = viewProjectors.projectClaudeNativeNotices({ rewindDialog: { kind: "rewind", step: "select", description: "" } });
    assert.deepEqual([...selectRewind.rewindNoticeLines], ["终端正在选择要回退到哪条消息之前。", queuedLine]);
    const confirmRewind = viewProjectors.projectClaudeNativeNotices({
      rewindDialog: { kind: "rewind", step: "confirm", description: "只回复\n  R2-OK" },
    });
    assert.deepEqual([...confirmRewind.rewindNoticeLines], ["终端正在确认回退到这条消息之前：只回复 R2-OK", queuedLine]);
    const missingDescRewind = viewProjectors.projectClaudeNativeNotices({ rewindDialog: { step: "confirm" } });
    assert.equal(missingDescRewind.rewindNoticeLines[0], "终端正在确认回退到这条消息之前：（未读到消息原文）");
  }
});

// 搬自 06-sidebar-prompt-queue-receipts.case.mjs:794,840,6022（LP-0176 分支 1/2/3）
test("[LP-0176] 侧栏视图与最近置顶分组只读离线保护及失败回滚，可靠权限提交409直接释放原回执不查回执", async () => {
  const { createSidebarController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const { createComposerCatalogController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts");
  const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");

  const makeSidebarClient = ({
    deviceId = "device-a",
    readOnly = false,
    connected = true,
    sharedSaveError = null,
    serverSettings = { sidebar: { mode: "list", showPinned: false } },
  } = {}) => {
    const state = { deviceId, readOnly, connected, sharedSaveError };
    const notices = [];
    let bridgeCalls = 0;
    let sharedWrites = 0;
    let revision = 1;
    const store = sidebarStoreMod.createSidebarStore();
    store.getState().setScope(deviceId);
    const ctrl = createSidebarController({
      sidebarStore: store,
      sessionStore: useSessionStore,
      onNotice: (msg, isErr) => notices.push({ msg, isErr }),
      transport: {
        getDeviceId: () => state.deviceId,
        getScope: () => state.deviceId,
        getConnected: () => state.connected,
        getReadOnly: () => state.readOnly,
        request: async (reqPath, opts) => {
          if (reqPath !== "/api/settings/shared") {
            bridgeCalls += 1;
            return {};
          }
          if (opts?.method === "POST") {
            sharedWrites += 1;
            if (state.sharedSaveError) throw new Error(state.sharedSaveError);
            const patch = opts?.body?.patch?.sidebar || {};
            serverSettings.sidebar = { ...serverSettings.sidebar, ...patch };
            revision += 1;
          }
          return { ok: true, snapshot: { epoch: "ep-1", revision, settings: structuredClone(serverSettings) } };
        },
        action: async () => {
          bridgeCalls += 1;
          return { ok: true };
        },
        readReceipt: async () => ({ state: "completed", result: { ok: true } }),
      },
    });
    return {
      ctrl,
      store,
      state,
      notices,
      getBridgeCalls: () => bridgeCalls,
      getSharedWrites: () => sharedWrites,
    };
  };

  // 1) C2-0535：只读授权与离线均不得改写共享侧栏视图，且不调用会话引擎或发共享写请求
  const roView = makeSidebarClient({ readOnly: true, serverSettings: { sidebar: { mode: "list", showPinned: false } } });
  await roView.ctrl.syncSharedPreferences();
  assert.equal(roView.store.getState().viewMode, "recent");
  await roView.ctrl.setViewMode("projects");
  await roView.ctrl.setViewMode("recent");
  assert.equal(roView.store.getState().viewMode, "recent", "只读授权不得改写侧栏视图");
  assert.equal(roView.getBridgeCalls(), 0);
  assert.equal(roView.getSharedWrites(), 0);
  assert.equal(roView.notices.length, 2, "两次只读切换应给出 2 条提示");

  roView.state.readOnly = false;
  roView.state.connected = false;
  await roView.ctrl.setViewMode("projects");
  assert.equal(roView.store.getState().viewMode, "recent", "离线时不得改写本地侧栏视图");
  assert.equal(roView.getSharedWrites(), 0, "离线时不得发送共享设置写请求");

  // 2) C2-0539：最近置顶分组开关可写时跨端共享，只读/离线/保存失败均不产生本地覆盖
  const sharedServer = { sidebar: { mode: "list", showPinned: false } };
  const current = makeSidebarClient({ deviceId: "device-a", serverSettings: sharedServer });
  await current.ctrl.syncSharedPreferences();
  assert.equal(current.store.getState().showPinned, false);
  await current.ctrl.setShowPinned(true);
  assert.equal(current.store.getState().showPinned, true);
  assert.equal(current.notices.length, 0);

  const reopened = makeSidebarClient({ deviceId: "device-a", serverSettings: sharedServer });
  await reopened.ctrl.syncSharedPreferences();
  assert.equal(reopened.store.getState().showPinned, true, "重开后应恢复共享 showPinned=true");

  const deviceB = makeSidebarClient({ deviceId: "device-b", serverSettings: sharedServer });
  await deviceB.ctrl.syncSharedPreferences();
  assert.equal(deviceB.store.getState().showPinned, true, "同 Harness 另一设备应共享 showPinned=true");

  reopened.state.readOnly = true;
  await reopened.ctrl.setShowPinned(false);
  assert.equal(reopened.store.getState().showPinned, true, "只读下切换 showPinned 不得产生本地覆盖");
  assert.equal(reopened.getSharedWrites(), 0);

  reopened.state.readOnly = false;
  reopened.state.connected = false;
  await reopened.ctrl.setShowPinned(false);
  assert.equal(reopened.store.getState().showPinned, true, "离线切换 showPinned 不得产生本地覆盖");
  assert.equal(reopened.getSharedWrites(), 0);
  assert.equal(current.getBridgeCalls() + reopened.getBridgeCalls() + deviceB.getBridgeCalls(), 0);

  // 保存失败时回滚本地 showPinned，不保留未确认的本地覆盖
  const failSave = makeSidebarClient({ deviceId: "device-c", sharedSaveError: "共享设置写入拒绝", serverSettings: sharedServer });
  await failSave.ctrl.syncSharedPreferences();
  assert.equal(failSave.store.getState().showPinned, true);
  await failSave.ctrl.setShowPinned(false);
  assert.equal(failSave.store.getState().showPinned, true, "保存失败后必须回滚 showPinned，不得遗留本地覆盖");

  for (const c of [roView, current, reopened, deviceB, failSave]) {
    c.ctrl.dispose();
    c.store.getState().dispose();
  }

  // 3) C2-0602：可靠权限提交明确 409 失败直接释放原回执且仅发 1 次请求不查回执；未知网络错则保留待核对回执
  const receiptStore = createReceiptStore();
  const liveStore = threadLiveStoreMod.createThreadLiveStore();
  const requests = [];
  let pendingDuring409 = null;
  const catalog409 = createComposerCatalogController({
    transport: {
      requestJson: async (apiPath, body, opts) => {
        requests.push({ apiPath, body, opts });
        pendingDuring409 = receiptStore.getState().getPendingForTarget("main", receiptStoreMod.buildReceiptTargetKey({ threadId: "main" }));
        throw Object.assign(new Error("权限配置已变化"), { code: 409 });
      },
      randomId: () => "perm-req-409",
    },
    receiptStore,
    threadLiveStore: liveStore,
    sessionStore: useSessionStore,
  });

  await assert.rejects(() => catalog409.setThreadPermissionMode("main", "codex:local", "default"), /权限配置已变化/);
  assert.ok(pendingDuring409 && pendingDuring409.action === "setPermissions", "提交权限期间应登记可靠原回执");
  assert.equal(
    receiptStore.getState().getPendingForTarget("main", receiptStoreMod.buildReceiptTargetKey({ threadId: "main" })),
    null,
    "明确 409 失败必须立即释放原回执，不留查回执横幅",
  );
  assert.equal(requests.length, 1, "明确失败不需要查询原回执");

  // 对比：非明确失败（如 500/断线未知错误）须保留 unknown 回执等待核对
  const catalogUnknown = createComposerCatalogController({
    transport: {
      requestJson: async (apiPath, body, opts) => {
        requests.push({ apiPath, body, opts });
        throw Object.assign(new Error("连接中断"), { code: 503 });
      },
      randomId: () => "perm-req-unknown",
    },
    receiptStore,
    threadLiveStore: liveStore,
    sessionStore: useSessionStore,
  });
  await assert.rejects(
    () => catalogUnknown.setThreadPermissionMode("main", "codex:local", "full-access"),
    err => err?.pendingFeedback === true && err?.operationState === "unknown",
  );
  assert.equal(
    receiptStore.getState().getPendingForTarget("main", receiptStoreMod.buildReceiptTargetKey({ threadId: "main" }))?.state,
    "unknown",
    "断线/未知失败必须保留 unknown 原回执阻止后续误发",
  );

  // 4) fix4 G1-E：AST 校验保留本机回环 window.offline 防断网保护，同时非回环断网进入 4500ms 宽限，
  // 且 connection.ts 在 grace-expired 遇到真实探活失败+浏览器离线时置 setConnection(false)
  const lifecycleAst = loadPhase4Ast("apps/elves-workspace/src/protocol/session/page-lifecycle.ts").program;
  let offlineLoopbackGuarded = false;
  let offlineStartsGrace = false;
  walkAst(lifecycleAst, node => {
    if (
      node.type === "CallExpression" &&
      getMemberChain(node.callee)?.join(".") === "bindLifecycleListener" &&
      getMemberChain(node.arguments?.[0])?.join(".") === "window" &&
      node.arguments?.[1]?.value === "offline"
    ) {
      const handler = node.arguments?.[2];
      walkAst(handler?.body, inner => {
        if (inner.type === "IfStatement" && hasAstCall(inner.test, "usesLoopbackTransport") && inner.consequent?.type === "ReturnStatement") {
          offlineLoopbackGuarded = true;
        }
        if (
          inner.type === "CallExpression" &&
          getMemberChain(inner.callee)?.join(".") === "beginOfflineConnectionGrace" &&
          getObjectProp(inner.arguments?.[0], "explicit")?.value?.value === false
        ) {
          offlineStartsGrace = true;
        }
      });
    }
  });
  assert.equal(offlineLoopbackGuarded, true, "page-lifecycle.ts 在 loopback 下收到 window.offline 时须保持本机回环在线保护，避免断 Wi-Fi 锁死本地客户端");
  assert.equal(offlineStartsGrace, true, "page-lifecycle.ts 在非回环下收到 window.offline 时须进入 4500ms 软重连宽限期");

  const connAst = loadPhase4Ast("apps/elves-workspace/src/protocol/session/connection.ts").program;
  let graceChecksBrowserOffline = false;
  walkAst(connAst, node => {
    if (node.type === "FunctionDeclaration" && node.id?.name === "handleSessionProbeFailure") {
      let hasGraceCmp = false;
      let hasOnlineFalse = false;
      walkAst(node.body, inner => {
        if (inner.type === "BinaryExpression" && inner.operator === "===") {
          if (
            (inner.left?.name === "reason" && inner.right?.value === "grace-expired") ||
            (inner.right?.name === "reason" && inner.left?.value === "grace-expired")
          ) {
            hasGraceCmp = true;
          }
          if (getMemberChain(inner.left)?.at(-1) === "onLine" && inner.right?.value === false) {
            hasOnlineFalse = true;
          }
        }
      });
      if (hasGraceCmp && hasOnlineFalse) graceChecksBrowserOffline = true;
    }
  });
  assert.equal(
    graceChecksBrowserOffline,
    true,
    "connection.ts handleSessionProbeFailure 在 grace-expired 且真实探活失败并伴随 navigator.onLine===false 时须切入离线而非被 hasRecentStreamActivity 拦截",
  );

  // 5) fix4 G1-E（LP-0037）：真实调用 channels.js requestRemote，验证 503 冷却后 GET /api/receipts/* 仍突破冷却探测同源路由
  const channelsMod = await import("../assets/harness/channels.js");
  const restoreFetchAndLocation = saveGlobalProps("fetch", "location");
  const fetchedUrls = [];
  let sessionProbeCount = 0;
  try {
    globalThis.location = { origin: "http://127.0.0.1:46223", pathname: "/", search: "", hash: "" };
    globalThis.fetch = async url => {
      const target = String(url);
      fetchedUrls.push(target);
      if (target.includes("/api/session")) {
        sessionProbeCount += 1;
        return new Response(JSON.stringify({ message: "暂时不可用" }), { status: 503, headers: { "content-type": "application/json" } });
      }
      if (target.includes("/api/receipts/rcpt-176")) {
        return new Response(JSON.stringify({ state: "completed", result: { ok: true } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    };
    channelsMod.applyChannelConfiguration({
      serverId: "srv-lp176",
      version: 1,
      routes: [
        { origin: "http://127.0.0.1:46223", token: null },
        { origin: "https://alt-lp176.example", token: "tok-176" },
      ],
    });
    const consumeJson = async r => {
      const body = await r.json();
      if (!r.ok) throw Object.assign(new Error(body?.message || String(r.status)), { code: r.status });
      return body;
    };
    const excludedAlt = [{ origin: "https://alt-lp176.example", status: "unavailable" }];
    await assert.rejects(
      () => channelsMod.requestRemote("/api/session", { method: "GET" }, consumeJson, excludedAlt),
      err => err?.code === 503,
    );
    assert.equal(sessionProbeCount, 1, "前置 503 应命中主路由并记入冷却");
    const receiptRes = await channelsMod.requestRemote("/api/receipts/rcpt-176", { method: "GET" }, consumeJson, excludedAlt);
    assert.equal(receiptRes?.state, "completed", "503 冷却后 GET /api/receipts/* 须放行同源路由完成查回执");
    assert.ok(
      fetchedUrls.some(u => u.includes("/api/receipts/rcpt-176")),
      "须真实发出 GET /api/receipts/rcpt-176 请求",
    );
  } finally {
    channelsMod.clearRemoteChannels();
    restoreFetchAndLocation();
  }
});

// 搬自 06-sidebar-prompt-queue-receipts.case.mjs:2136（LP-0197：最近会话优先事项分组右键菜单「移出分组」）
test("[LP-0197] 最近会话优先事项分组右键菜单在删除上方提供带分割线的移出分组，仅空闲且已读会话可移出", async () => {
  const { createSidebarController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const iconSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Icon.tsx"), "utf8");
  assert.match(iconSrc, /removeFromGroup/, "移出分组须在 Icon.tsx 登记独立线框图标");

  const desktopPriority = buildThreadContextMenuItems({
    thread: { id: "t-1", cwd: "E:\\repo", hasUnreadTurn: false },
    status: { state: "idle", label: "空闲", ariaLabel: "空闲" },
    platform: "desktop",
    isPinned: false,
    canOpenInWindow: true,
    canOpenInLocalApp: true,
    readOnly: false,
    backendConnected: true,
    inPrioritySection: true,
    canRemoveFromPriority: true,
    removeFromPriorityDisabledReason: "",
  });
  assert.deepEqual(
    desktopPriority.map(o => o.label),
    ["重命名", "置顶", "标记为未读", "独立窗口打开", "复制", "打开方式", "移出分组", "删除会话"],
  );
  const desktopRemove = desktopPriority.find(o => o.id === "remove-from-priority");
  const desktopDelete = desktopPriority.find(o => o.id === "delete");
  assert.equal(desktopRemove.icon, "removeFromGroup");
  assert.equal(desktopRemove.separatorBefore, true, "移出分组上方须有分割线");
  assert.equal(desktopDelete.separatorBefore, true, "移出分组下方（删除会话上方）须有分割线");
  assert.equal(desktopRemove.disabled, false);

  const remotePriority = buildThreadContextMenuItems({
    thread: { id: "t-1", hasUnreadTurn: true },
    status: { state: "unread", label: "未读", ariaLabel: "未读" },
    platform: "web",
    isPinned: false,
    canOpenInWindow: false,
    canOpenInLocalApp: false,
    readOnly: false,
    backendConnected: true,
    inPrioritySection: true,
    canRemoveFromPriority: false,
    removeFromPriorityDisabledReason: "仅空闲且已读或异常状态的会话可移出分组",
  });
  assert.deepEqual(
    remotePriority.map(o => o.label),
    ["重命名", "置顶", "标记为已读", "复制", "移出分组", "删除会话"],
  );
  const remoteRemove = remotePriority.find(o => o.id === "remove-from-priority");
  assert.equal(remoteRemove.separatorBefore, true);
  assert.equal(remotePriority.find(o => o.id === "delete").separatorBefore, true);
  assert.equal(remoteRemove.disabled, true);
  assert.equal(remoteRemove.accessibleLabel, "移出分组：仅空闲且已读或异常状态的会话可移出分组");
  // LP-0197：ContextMenu 必须透传 item.ariaLabel 至 aria-label，WorkspaceSidebar 须向 ContextMenu 传 ariaLabel: desc.accessibleLabel
  const ctxMenuSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/components/ContextMenu.tsx"), "utf8");
  assert.match(ctxMenuSrc, /aria-label=\{item\.ariaLabel\}/, "LP-0197：ContextMenu 菜单项必须渲染 aria-label={item.ariaLabel}");
  const wsSidebarSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  assert.match(
    wsSidebarSrc,
    /title:\s*desc\.accessibleLabel,\s*\n\s*ariaLabel:\s*desc\.accessibleLabel,/,
    "LP-0197：侧栏右键菜单须同时透传 title 与 ariaLabel",
  );

  const deletingPriority = buildThreadContextMenuItems({
    thread: { id: "t-1" },
    status: { state: "idle", label: "空闲", ariaLabel: "空闲" },
    platform: "web",
    isPinned: false,
    canOpenInWindow: false,
    canOpenInLocalApp: false,
    readOnly: false,
    backendConnected: true,
    inPrioritySection: true,
    canRemoveFromPriority: true,
    deletion: { id: "del-1", threadId: "t-1", deviceId: "dev", title: "t-1", state: "confirming", time: 1 },
  });
  assert.equal(deletingPriority.find(o => o.id === "remove-from-priority").disabled, true, "删除确认/删除中时须禁用移出分组");

  // 置顶分组、日期分组与项目视图不显示移出分组
  const nonPriorityMenu = buildThreadContextMenuItems({
    thread: { id: "pinned-unread", pinned: true, hasUnreadTurn: true },
    status: { state: "unread", label: "未读", ariaLabel: "未读" },
    platform: "desktop",
    isPinned: true,
    canOpenInWindow: true,
    canOpenInLocalApp: true,
    readOnly: false,
    backendConnected: true,
    inPrioritySection: false,
  });
  assert.equal(
    nonPriorityMenu.some(o => o.id === "remove-from-priority"),
    false,
    "非优先事项分组不得显示移出分组",
  );

  // WorkspaceSidebar 必须将 desc.accessibleLabel 透传至 ContextMenuItem.title，避免禁用原因在菜单项上丢失
  const sidebarSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  assert.match(
    sidebarSrc,
    /id:\s*desc\.id,\s*label:\s*desc\.label,\s*title:\s*desc\.accessibleLabel/,
    "WorkspaceSidebar 映射会话右键菜单项时必须透传 desc.accessibleLabel 至 title",
  );

  // clearRecentPriority 仅提交单条 ID、在途锁住同范围入口、不切当前会话，removed===0 提示拒绝
  const store = sidebarStoreMod.createSidebarStore();
  store.getState().setScope("device-a");
  useSessionStore.setState({ selectedThreadId: "running", transportConnected: true });
  const notices = [];
  const mutations = [];
  let resolveMutate;
  let removedResponse = { ok: true, removed: 1 };
  const ctrl = createSidebarController({
    sidebarStore: store,
    sessionStore: useSessionStore,
    getDeviceId: () => "device-a",
    isReadOnly: () => false,
    isBackendConnected: () => true,
    onNotice: (message, error) => notices.push({ message, error }),
    transport: {
      getConnected: () => true,
      getDeviceId: () => "device-a",
      getScope: () => "device-a",
      getReadOnly: () => false,
      request: async apiPath => {
        if (apiPath.includes("/api/read/sidebar")) {
          return {
            recent: [{ id: "running" }, { id: "idle-second" }, { id: "pinned-unread", hasUnreadTurn: true }],
            pinnedThreads: [],
            projects: [],
            recentPriorityIds: ["idle-second", "pinned-unread"],
            recentPriorityClearableIds: ["idle-second"],
          };
        }
        return {};
      },
      action: async (actionName, payload) => {
        mutations.push({ action: actionName, payload });
        if (resolveMutate === "pending") {
          return new Promise(resolve => {
            resolveMutate = resolve;
          });
        }
        return removedResponse;
      },
      readReceipt: async () => ({ state: "completed", result: { ok: true } }),
    },
  });
  resolveMutate = "pending";
  const pending = ctrl.clearRecentPriority(["running"], { single: true });
  assert.equal(mutations.length, 1);
  assert.equal(mutations[0].action, "clearRecentPriority");
  assert.deepEqual(mutations[0].payload.threadIds, ["running"], "单条移出只能提交当前右键会话 ID");
  assert.equal(store.getState().priorityClearingScope, "device-a", "移出请求在途时须锁住同范围移出入口");
  resolveMutate({ ok: true, removed: 1 });
  await pending;
  assert.equal(useSessionStore.getState().selectedThreadId, "running", "移出分组不得切换当前会话");

  resolveMutate = null;
  removedResponse = { ok: true, removed: 0 };
  await ctrl.clearRecentPriority(["idle-second"], { single: true });
  assert.equal(notices.at(-1)?.message, "该会话当前非空闲或存在未读，未移出分组。");
  ctrl.dispose();
  store.getState().dispose();
});

// 搬自 07-ownership-deletion-send-recovery.case.mjs:1839,2004,2275,2456,2489,3807,4040,4172,4427（LP-0067）
test("[LP-0067] 外部占用切上下文四维守卫、删会话冲突默认拦截与清理及 confirmedMessages 确认顺序与原生接替", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const { createSidebarController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const threadDelMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/sidebar/thread-deletion.ts");
  const queueStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/state.ts");
  const paneRegMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/pane-registry.ts");

  // 1) C2-0619 / C2-0630：释放后以 preventScroll:true 聚焦；切 selectedId/selectionToken/scope/nativeConnectionVersion 后迟到重试不抢焦、无通知
  assert.equal(typeof auxMod.isSameExternalOwnershipTarget, "function", "useWorkspaceRootAux 须导出 isSameExternalOwnershipTarget");
  assert.equal(typeof auxMod.runExternalOwnershipRetry, "function", "useWorkspaceRootAux 须导出 runExternalOwnershipRetry");
  const focusCalls = [];
  const notices = [];
  const okTarget = { creating: false, threadId: "owned", selectionToken: "tok-1", authScope: "scope-a", nativeConnectionVersion: 1 };
  let released = false;
  await auxMod.runExternalOwnershipRetry({
    startTarget: okTarget,
    getCurrentTarget: () => okTarget,
    connected: true,
    reloadThread: async () => {
      released = true;
    },
    getLatestThread: () => ({ id: "owned", externalWriter: !released }),
    isReadOnly: () => false,
    showNotice: (msg, err) => notices.push({ msg, err }),
    onReleasedFocus: opts => focusCalls.push(opts),
  });
  assert.deepEqual(focusCalls, [{ preventScroll: true }], "外部锁释放后须以 preventScroll:true 聚焦输入框");
  assert.deepEqual(notices, []);

  for (const change of ["threadId", "selectionToken", "authScope", "nativeConnectionVersion"]) {
    const lateFocus = [];
    const lateNotices = [];
    let current = { ...okTarget };
    let finishReload;
    const task = auxMod.runExternalOwnershipRetry({
      startTarget: okTarget,
      getCurrentTarget: () => current,
      connected: true,
      reloadThread: () =>
        new Promise(resolve => {
          finishReload = resolve;
        }),
      getLatestThread: () => ({ id: "owned", externalWriter: false }),
      isReadOnly: () => false,
      showNotice: (msg, err) => lateNotices.push({ msg, err }),
      onReleasedFocus: opts => lateFocus.push(opts),
    });
    current = { ...okTarget, [change]: change === "nativeConnectionVersion" ? 5 : "changed" };
    finishReload();
    await task;
    assert.deepEqual(lateFocus, [], `切换 ${change} 后迟到重试不得抢焦点`);
    assert.deepEqual(lateNotices, [], `切换 ${change} 后迟到重试不得弹通知`);
  }

  // 2) C2-0637：sidebarController.deleteThread 未注入 hasDeletionConflict 时默认按 threadDeletionConflict 保护（不误阻空闲会话，拦截自身运行/starting/排队编辑提交）
  const prevPane = paneRegMod.getMainConversationPane();
  const prevBusy = coreState.getBusy();
  const prevStopping = coreState.getStopping();
  const prevSession = coreState.session;
  const mockPane = { id: "main-lp0067", primaryMain: true, disposed: false, state: { threadId: "running", creating: false } };
  paneRegMod.registerMainConversationPane(mockPane);
  coreState.setSession({ device: { id: "device-a" }, readOnly: false, capabilities: { nativePermanentDeletion: true } });
  const store = sidebarStoreMod.createSidebarStore();
  store.getState().setScope("device-a");
  const deleteCalls = [];
  const ctrl = createSidebarController({
    sidebarStore: store,
    sessionStore: useSessionStore,
    getDeviceId: () => "device-a",
    isReadOnly: () => false,
    isBackendConnected: () => true,
    transport: {
      getConnected: () => true,
      getDeviceId: () => "device-a",
      getReadOnly: () => false,
      request: async () => ({}),
      action: async (name, body) => {
        deleteCalls.push({ name, body });
        return { ok: true, deleted: true, threadId: body.threadId };
      },
      readReceipt: async () => ({ state: "completed", result: { ok: true } }),
    },
  });
  try {
    coreState.setBusy(true);
    coreState.setStopping(false);
    assert.equal(threadDelMod.threadDeletionConflict("idle"), false);
    assert.equal(threadDelMod.threadDeletionConflict("running"), true);
    // 自身 busy 时应拦截
    const blockedRunning = await ctrl.deleteThread({ id: "running", title: "运行中" }, { requireStorage: false });
    assert.equal(blockedRunning, null, "自身 busy 时 deleteThread 须默认拦截");
    assert.equal(deleteCalls.length, 0);
    // starting 取回在途应拦截
    queueStateMod.queuedEdits.set("idle", { state: "starting" });
    const blockedStarting = await ctrl.deleteThread({ id: "idle", title: "取回中" }, { requireStorage: false });
    assert.equal(blockedStarting, null, "取回在途(starting)须拦截删除");
    // 仅普通编辑草稿允许删除（且不受另一会话 running busy 误阻）
    queueStateMod.queuedEdits.set("idle", { state: "editing" });
    const okIdle = await ctrl.deleteThread({ id: "idle", title: "空闲目标" }, { requireStorage: false });
    assert.equal(okIdle?.nextState, "deleted", "另一会话 busy 不得阻止删除空闲会话");
    assert.equal(deleteCalls.length, 1);
  } finally {
    queueStateMod.queuedEdits.delete("idle");
    coreState.setBusy(prevBusy);
    coreState.setStopping(prevStopping);
    coreState.setSession(prevSession);
    if (prevPane) paneRegMod.registerMainConversationPane(prevPane);
    else paneRegMod.unregisterMainConversationPane(mockPane);
    ctrl.dispose();
    store.getState().dispose();
  }

  // 3) C2-0665 / C2-0672 / C2-0675 / C2-0680：confirmedMessages 合并到 projectTurnsToTranscript（确认顺序、禁止未确认提前显示、不复插已接替旧消息）
  const unconfirmedTurns = viewProjectors.projectTurnsToTranscript([], {
    threadId: "t-msg",
    confirmedMessages: [
      { clientMessageId: "c-queued", threadId: "t-msg", text: "仍在队列", status: "queued", confirmationOrder: 1 },
      { clientMessageId: "c-unknown", threadId: "t-msg", text: "结果未知", status: "unknown", confirmationOrder: 2 },
    ],
  });
  assert.deepEqual(
    unconfirmedTurns.filter(i => i.role === "user"),
    [],
    "仅入队/未知/暂停/他设备抢先执行的消息不得提前产生正文气泡",
  );

  const orderedItems = viewProjectors.projectTurnsToTranscript([], {
    threadId: "t-msg",
    confirmedMessages: [
      { clientMessageId: "c-first", threadId: "t-msg", text: "first", status: "confirmed", confirmationOrder: 2 },
      { clientMessageId: "c-second", threadId: "t-msg", text: "second", status: "confirmed", confirmationOrder: 1 },
    ],
  });
  assert.deepEqual(
    orderedItems.filter(i => i.role === "user").map(i => i.text),
    ["second", "first"],
    "历史同步空档内连续成功消息必须按实际确认顺序显示，不被登记顺序倒排",
  );

  const windowItems = viewProjectors.projectTurnsToTranscript(
    [{ id: "turn-latest", status: "inProgress", items: [{ id: "u-latest", type: "userMessage", text: "立即发送消息" }] }],
    {
      threadId: "t-msg",
      knownTurnIds: ["turn-early", "turn-latest"],
      confirmedMessages: [
        {
          clientMessageId: "c-early",
          threadId: "t-msg",
          text: "早期消息",
          turnId: "turn-early",
          status: "confirmed",
          settled: true,
          nativeMatched: true,
          confirmationOrder: 1,
        },
        { clientMessageId: "c-unseen", threadId: "t-msg", text: "未同步新消息", status: "confirmed", confirmationOrder: 2 },
      ],
    },
  );
  assert.deepEqual(
    windowItems.filter(i => i.role === "user").map(i => i.text),
    ["立即发送消息", "未同步新消息"],
    "切回仅读最新几轮时，已被原生接替的更早消息不得强行补插，未见原生正文的确认消息继续显示",
  );
});

// 搬自 07-ownership-deletion-send-recovery.case.mjs:1984,2042,2061,2112,2134,2154,2167,2259,2793,2898,2931,2959,3005,3095（LP-0198）
test("[LP-0198] 外部占用离线禁用与弹窗切上下文拦截、后台删除核对切走静默与串回执专属文案及前台确认文案", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const { createSidebarController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  // 1) C2-0629：离线时 ExternalOwnershipBanner 重试与关闭其他占用按钮必须 disabled=true
  const server = await getSharedShellSsrServer();
  {
    const bodyPartsMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerBodyParts.tsx");
    const renderOwnershipBanner = connected =>
      renderToStaticMarkup(
        React.createElement(bodyPartsMod.ComposerBlockedFallback, {
          props: {
            backend: "claude",
            capabilities: { canSend: true, readOnly: false },
            text: "",
            onTextChange: () => {},
            externalWriter: true,
            canReleaseExternalWriter: true,
            connected,
            semanticIds: true,
            onRetryExternalWriter: () => {},
            onReleaseExternalWriter: () => {},
          },
        }),
      );
    const offlineHtml = renderOwnershipBanner(false);
    assert.match(offlineHtml, /<button[^>]*disabled=""[^>]*id="thread-ownership-retry"/, "离线时外部占用重试按钮必须置 disabled");
    assert.match(offlineHtml, /<button[^>]*disabled=""[^>]*id="thread-ownership-release"/, "离线时关闭其他占用按钮必须置 disabled");
    const onlineHtml = renderOwnershipBanner(true);
    assert.doesNotMatch(onlineHtml, /<button[^>]*disabled=""[^>]*id="thread-ownership-retry"/, "在线时外部占用重试按钮应可点击");
  }

  // 2) C2-0626：确认弹窗期间切换 selectedId/selectionToken/scope/nativeConnectionVersion 后确认绝不发释放请求
  assert.equal(typeof auxMod.runExternalOwnershipRelease, "function", "useWorkspaceRootAux 须导出 runExternalOwnershipRelease");
  const baseTarget = { creating: false, threadId: "claude:1", selectionToken: "sel-1", authScope: "scope-1", nativeConnectionVersion: 1 };
  for (const change of ["threadId", "selectionToken", "authScope", "nativeConnectionVersion"]) {
    const calls = [];
    const current = { ...baseTarget, [change]: change === "nativeConnectionVersion" ? 9 : "changed" };
    await auxMod.runExternalOwnershipRelease({
      startTarget: baseTarget,
      getCurrentTarget: () => current,
      connected: true,
      sessionSnapshot: { readOnly: false, capabilities: { releaseExternalHolders: true } },
      getLatestThread: () => ({ id: "claude:1", externalWriter: true, externalHolders: [{ pid: 101, name: "claude" }] }),
      reloadThread: async () => {},
      transport: {
        request: async (p, o) => {
          calls.push({ p, o });
          return { state: "completed", result: { ok: true } };
        },
      },
      showNotice: () => {},
      onReleasedFocus: () => {},
    });
    assert.deepEqual(calls, [], `弹窗期间切换 ${change} 后不得提交释放请求`);
  }

  // 3) C2-0645 / C2-0646 / C2-0647 / C2-0650：checkThreadDeletion 前台文案、后台切走守卫与串回执文案
  const store = sidebarStoreMod.createSidebarStore();
  store.getState().setScope("device-a");
  let activeSelectedId = "delete-target";
  const notices = [];
  const deletedCallbacks = [];
  let nextReceipt = null;
  let lastReadOpts = null;
  const ctrl = createSidebarController({
    sidebarStore: store,
    sessionStore: useSessionStore,
    getDeviceId: () => "device-a",
    isReadOnly: () => false,
    isBackendConnected: () => true,
    getActiveThreadState: () => ({ selectedId: activeSelectedId, thread: { id: activeSelectedId }, active: false }),
    onNotice: (message, error) => notices.push({ message, error }),
    onThreadDeleted: id => deletedCallbacks.push(id),
    transport: {
      getConnected: () => true,
      getDeviceId: () => "device-a",
      getReadOnly: () => false,
      request: async () => ({}),
      action: async () => ({ ok: true }),
      readReceipt: async (rid, opts) => {
        lastReadOpts = { rid, opts };
        if (typeof nextReceipt === "function") return nextReceipt(rid, opts);
        return nextReceipt;
      },
    },
  });
  try {
    // 3a) C2-0645：后台核对传 background、pending 静默、切走会话后迟到报错不弹提示且不改原 pending 态
    store.getState().beginDeletionConfirm("delete-target", "目标", "orig-rec", "device-a");
    store.getState().resolveDeletionOutcome("delete-target", { operationState: "pending", receiptState: "pending" }, "device-a");
    const recBg = store.getState().getThreadDeletion("delete-target", "device-a");
    nextReceipt = async () => ({ requestId: "orig-rec", state: "pending", result: {} });
    await ctrl.checkThreadDeletion(recBg, { background: true });
    assert.equal(lastReadOpts.opts.resourcePriority, "background");
    assert.equal(store.getState().getThreadDeletion("delete-target", "device-a").state, "pending");
    assert.deepEqual(notices, [], "后台核对返回 pending 必须静默");

    nextReceipt = async () => {
      activeSelectedId = "other-thread";
      throw new Error("旧页读取失败");
    };
    await ctrl.checkThreadDeletion(store.getState().getThreadDeletion("delete-target", "device-a"), { background: true });
    assert.equal(store.getState().getThreadDeletion("delete-target", "device-a").state, "pending", "切走会话后迟到后台失败不得改写 pending 状态");
    assert.deepEqual(notices, [], "切走会话后迟到后台失败不得弹出提示");

    // 3b) C2-0646：串回执（requestId 不匹配）保留原记录与未删态并弹专属中文提示
    activeSelectedId = "delete-target";
    nextReceipt = async () => ({ requestId: "different-request", state: "completed", result: { ok: true, deleted: true, threadId: "delete-target" } });
    await ctrl.checkThreadDeletion(store.getState().getThreadDeletion("delete-target", "device-a"));
    assert.equal(store.getState().isThreadDeleted("delete-target", "device-a"), false);
    assert.equal(store.getState().getThreadDeletion("delete-target", "device-a").id, "orig-rec");
    assert.equal(notices.at(-1)?.message, "删除回执与原请求不匹配，原记录已保留；不会重复删除。");

    // 3c) C2-0645 前台手动核对成功提示「已确认会话永久删除」
    nextReceipt = async () => ({ requestId: "orig-rec", state: "completed", result: { ok: true, deleted: true, threadId: "delete-target" } });
    await ctrl.checkThreadDeletion(store.getState().getThreadDeletion("delete-target", "device-a"));
    assert.equal(store.getState().isThreadDeleted("delete-target", "device-a"), true);
    assert.equal(notices.at(-1)?.message, "已确认会话永久删除");
    assert.deepEqual(deletedCallbacks, ["delete-target"]);

    // 3d) C2-0647：explicit failed 解锁，partial 视为已删除并触发清理回调
    store.getState().beginDeletionConfirm("del-fail", "失败目标", "rec-fail", "device-a");
    store.getState().resolveDeletionOutcome("del-fail", { operationState: "unknown", receiptState: "unknown" }, "device-a");
    nextReceipt = async () => ({ requestId: "rec-fail", state: "failed", result: { ok: false, notSent: true, message: "本次未删除" } });
    await ctrl.checkThreadDeletion(store.getState().getThreadDeletion("del-fail", "device-a"));
    assert.equal(store.getState().isThreadDeleted("del-fail", "device-a"), false);
    assert.equal(store.getState().getThreadDeletion("del-fail", "device-a"), null, "明确删除失败核对须解除锁定");

    store.getState().beginDeletionConfirm("del-partial", "部分目标", "rec-partial", "device-a");
    store.getState().resolveDeletionOutcome("del-partial", { operationState: "unknown", receiptState: "unknown" }, "device-a");
    nextReceipt = async () => ({
      requestId: "rec-partial",
      state: "completed",
      result: { ok: true, deleted: true, threadId: "del-partial", status: "partial", message: "已删除，清理待完成" },
    });
    await ctrl.checkThreadDeletion(store.getState().getThreadDeletion("del-partial", "device-a"));
    assert.equal(store.getState().isThreadDeleted("del-partial", "device-a"), true);
    assert.equal(deletedCallbacks.includes("del-partial"), true, "partial 删除须触发清理回调");
  } finally {
    ctrl.dispose();
    store.getState().dispose();
  }
});

// 对齐 6072e9be6 assets/harness/features/composer/session-aux-controller.js:396-474（LP-0518）
test("[LP-0518] 待确认回执区未启用实例横幅、pendingFeedbackReady 防闪现门槛及各类回执精确文案与按钮门控", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  // 1) pendingFeedbackReady 门槛：普通在途 pending / agySending / 命中 sendingPayload 均不闪现横幅
  assert.deepEqual(
    viewProjectors.projectPendingReceipts({ clientMessageId: "c1", state: "pending", action: "send", createdAt: Date.now() }),
    [],
    "正常在途 pending 未达异常门槛不得闪现回执横幅",
  );
  assert.deepEqual(
    viewProjectors.projectPendingReceipts({ clientMessageId: "c2", state: "unknown", action: "send", agySending: true, createdAt: Date.now() }),
    [],
    "agySending 正常在途不得闪现回执横幅",
  );

  // 2) 精确文案矩阵（不含已随 W1 删除的定时消息撤回分支）
  const matrix = [
    [
      { clientMessageId: "m-invalid", state: "unknown", invalid: true, action: "send", createdAt: 1 },
      "回执损坏或属于旧授权。请检查原生会话后人工解除锁定，不会自动重发。",
      { currentDeviceId: "dev-a" },
    ],
    [
      { clientMessageId: "m-old-dev", state: "pending", deviceId: "dev-old", action: "send", createdAt: 1 },
      "回执损坏或属于旧授权。请检查原生会话后人工解除锁定，不会自动重发。",
      { currentDeviceId: "dev-new" },
    ],
    [{ clientMessageId: "m-claude", state: "unknown", action: "send", backend: "claude", createdAt: 1 }, "正在确认消息送达，确认后会自动更新，无需操作。", {}],
    [
      { clientMessageId: "m-agy", state: "unknown", action: "editMessage", threadId: "antigravity-1", createdAt: 1 },
      "正在确认消息送达，确认后会自动更新，无需操作。",
      {},
    ],
    [{ clientMessageId: "m-reorder", state: "unknown", action: "reorderQueued", createdAt: 1 }, "正在确认队列排序结果。", {}],
    [{ clientMessageId: "m-fork", state: "unknown", action: "forkThread", createdAt: 1 }, "正在确认新聊天分支创建结果；不会重复创建。", {}],
    [{ clientMessageId: "m-goal", state: "unknown", action: "send", goalMode: true, createdAt: 1 }, "正在确认目标提交结果。", {}],
    [
      { clientMessageId: "m-qmiss", state: "unknown", action: "steerQueued", receiptMissing: true, createdAt: 1 },
      "未找到队列操作回执，请核对原生会话；不会自动重发。",
      {},
    ],
    [{ clientMessageId: "m-steer", state: "unknown", action: "steerQueued", createdAt: 1 }, "正在确认队列引导结果。", {}],
    [{ clientMessageId: "m-pause", state: "unknown", action: "pauseQueued", createdAt: 1 }, "正在确认队列暂停结果。", {}],
    [{ clientMessageId: "m-resume", state: "unknown", action: "resumeQueued", createdAt: 1 }, "正在确认队列恢复结果。", {}],
    [{ clientMessageId: "m-remove", state: "unknown", action: "removeQueued", createdAt: 1 }, "正在确认队列删除结果。", {}],
    [{ clientMessageId: "m-qedit", state: "unknown", action: "editQueued", createdAt: 1 }, "正在确认队列编辑结果。", {}],
    [{ clientMessageId: "m-default", state: "unknown", action: "send", backend: "codex", createdAt: 1 }, "正在确认消息送达结果。", {}],
  ];
  for (const [entry, expectedText, opts] of matrix) {
    const projected = viewProjectors.projectPendingReceipts(entry, opts);
    assert.equal(projected.length, 1, `${entry.clientMessageId} 应投影出 1 条横幅`);
    assert.equal(projected[0].bannerText, expectedText, `${entry.clientMessageId} 文案必须对齐 6072e9be6`);
  }

  // 3) PendingReceiptsBanner 渲染未启用实例横幅、unavailable 隐藏查回执、Claude/AGY 隐藏查回执与人工确认
  const server = await getSharedShellSsrServer();
  {
    const bannersMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerBanners.tsx");
    const disabledHtml = renderToStaticMarkup(
      React.createElement(bannersMod.PendingReceiptsBanner, {
        receipts: [],
        instanceDisabled: true,
      }),
    );
    assert.match(disabledHtml, /此会话实例尚未启用。可在「设置 → 会话实例」中启用对应运行环境。/);

    const claudeHtml = renderToStaticMarkup(
      React.createElement(bannersMod.PendingReceiptsBanner, {
        receipts: viewProjectors.projectPendingReceipts({ clientMessageId: "c-cl", state: "unknown", action: "send", backend: "claude", createdAt: 1 }),
        backend: "claude",
        onCheckReceipt: () => {},
        onManualConfirm: () => {},
      }),
    );
    assert.match(claudeHtml, /正在确认消息送达，确认后会自动更新，无需操作。/);
    assert.doesNotMatch(claudeHtml, /查回执|核对状态|已人工确认/, "Claude/AGY 不得显示查回执或已人工确认按钮");

    const unavailHtml = renderToStaticMarkup(
      React.createElement(bannersMod.PendingReceiptsBanner, {
        receipts: viewProjectors.projectPendingReceipts({ clientMessageId: "c-bad", state: "unknown", invalid: true, action: "send", createdAt: 1 }),
        backend: "codex",
        onCheckReceipt: () => {},
        onManualConfirm: () => {},
      }),
    );
    assert.match(unavailHtml, /回执损坏或属于旧授权。请检查原生会话后人工解除锁定，不会自动重发。/);
    assert.doesNotMatch(unavailHtml, /查回执|核对状态/, "unavailable 回执不显示查回执");
    assert.match(unavailHtml, /已人工确认/, "unavailable 回执须保留人工解除锁定入口");

    // 4) 生产 composerController 收到 /api/action/send 202 pending 时必须保持 sending 态（不得误改为 unknown 致正常在途闪现横幅）
    const composerMod = await server.ssrLoadModule("/src/workspace/runtime/composerController.ts");
    const receiptMod = await server.ssrLoadModule("/src/stores/receiptStore.ts");
    const liveMod = await server.ssrLoadModule("/src/stores/threadLiveStore.ts");
    const sessionMod = await server.ssrLoadModule("/src/stores/sessionStore.ts");
    const rStore = receiptMod.createReceiptStore();
    const ctrl = composerMod.createComposerController({
      transport: {
        requestJson: async () => ({ state: "pending", result: null }),
        getAuthScope: () => "scope-518",
        randomId: () => "rcpt-518-pending",
      },
      receiptStore: rStore,
      liveStore: liveMod.createThreadLiveStore(),
      sessionStore: sessionMod.useSessionStore,
    });
    try {
      await ctrl.submitMessage({ creating: false, threadId: "t-518", backend: "codex", draft: { text: "在途测试" } });
      const pending = rStore.getState().getPendingForTarget("main", receiptStoreMod.buildReceiptTargetKey({ threadId: "t-518" }));
      assert.equal(pending?.state, "sending", "收到 202 pending 时回执必须保持 sending 态，绝不可提前置为 unknown");
      assert.deepEqual(viewProjectors.projectPendingReceipts(pending), [], "正常在途 pending 经 projectPendingReceipts 后不得闪现回执横幅");
    } finally {
      ctrl.dispose();
    }
  }
});

// 搬运旧用例：scripts/conversation-pane.test.mjs:1452（[B4] 行为契约：global-input 经单一 overlay-coordinator 仲裁 Esc/pointerdown/失焦收起，且同级焦点面板优先）
test("[LP-0032] [B4] global-input 经单一 overlay-coordinator 仲裁 Esc/pointerdown/失焦收起，且同级焦点面板优先", async () => {
  const server = await getSharedShellSsrServer();
  {
    const useShellGlobalInputMod = await server.ssrLoadModule("/src/workspace/shell/useShellGlobalInput.ts");
    const overlayMod = await server.ssrLoadModule("/src/protocol/core/overlay-coordinator.ts");
    const paneRegistryMod = await server.ssrLoadModule("/src/protocol/core/pane-registry.ts");

    const useShellGlobalInputSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/useShellGlobalInput.ts"), "utf8");
    assert.match(useShellGlobalInputSrc, /addEventListener\("blur"/, "useShellGlobalInput 必须注册 window blur 监听器经 overlay-coordinator 收起失焦模型菜单");
    assert.match(useShellGlobalInputSrc, /addEventListener\("focusout"/, "useShellGlobalInput 必须注册 document focusout 监听器收起失焦模型菜单");
    assert.equal(typeof useShellGlobalInputMod.installShellGlobalInputListeners, "function", "useShellGlobalInput 必须导出 installShellGlobalInputListeners");

    // 1) 真实挂接全局监听器：验证 pointerdown(含 model-menu 与 skill-menu)、capture Esc(popup)、bubble Esc(同级焦点面板优先)、focusout 与 window blur(失焦仅收起 model-menu)
    const docListeners = new Map();
    const winListeners = new Map();
    const pushListener = (map, type, fn, opts) => {
      const cap = Boolean(typeof opts === "boolean" ? opts : opts?.capture);
      const key = `${type}:${cap ? "cap" : "bub"}`;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(fn);
    };
    const fakeDoc = {
      hidden: false,
      documentElement: { dataset: {}, style: {} },
      activeElement: null,
      hasFocus: () => true,
      addEventListener: (type, fn, opts) => pushListener(docListeners, type, fn, opts),
      removeEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
    };
    const fakeWin = {
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener: (type, fn, opts) => pushListener(winListeners, type, fn, opts),
      removeEventListener() {},
    };
    const restoreGlobalInputEnv = saveGlobalProps("document", "window");
    globalThis.document = fakeDoc;
    globalThis.window = fakeWin;

    const closedEvents = [];
    let popupOpen = true;
    let tipOpen = true;
    let mainModelOpen = true;
    let sideModelOpen = true;
    let skillOpen = true;
    const unregOverlays = [
      overlayMod.registerOverlay({
        id: "lp0032-popup",
        ownerPaneId: "main-b4",
        kind: "popup",
        escPriority: 20,
        isOpen: () => popupOpen,
        containsPath: () => false,
        close: (reason, _ev, opts) => {
          popupOpen = false;
          closedEvents.push(`popup:${reason}:${opts?.capture ? "cap" : "bub"}`);
          return true;
        },
      }),
      overlayMod.registerOverlay({
        id: "lp0032-skill",
        ownerPaneId: "main-b4",
        kind: "skill-menu",
        escPriority: 45,
        isOpen: () => skillOpen,
        containsPath: () => false,
        close: reason => {
          skillOpen = false;
          closedEvents.push(`skill:${reason}`);
          return true;
        },
      }),
      overlayMod.registerOverlay({
        id: "lp0032-main-model",
        ownerPaneId: "main-b4",
        kind: "model-menu",
        escPriority: 40,
        isOpen: () => mainModelOpen,
        isFocused: () => false,
        containsPath: () => false,
        close: reason => {
          mainModelOpen = false;
          closedEvents.push(`main-model:${reason}`);
          return true;
        },
      }),
    ];
    const dispose = useShellGlobalInputMod.installShellGlobalInputListeners(fakeWin, fakeDoc, () => ({
      isSessionsRoute: true,
      mobileSidebarOpen: false,
      closeMobileSidebar: () => {},
    }));
    try {
      // pointerdown 必须经 overlay-coordinator.dismissOverlaysOutside 统一收起 model-menu 与 skill-menu
      const pdEvent = { target: { closest: () => null }, composedPath: () => [] };
      for (const fn of [...(docListeners.get("pointerdown:cap") || []), ...(docListeners.get("pointerdown:bub") || [])]) fn(pdEvent);
      assert.equal(mainModelOpen, false, "pointerdown 必须经 overlay-coordinator 收起 model-menu");
      assert.equal(skillOpen, false, "pointerdown 必须经 overlay-coordinator 一并收起 skill-menu");

      // 重新打开 popup 后，capture 阶段 Esc 必须经 overlay-coordinator 仲裁 popup
      popupOpen = true;
      const escCap = { key: "Escape", isComposing: false, target: {}, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} };
      for (const fn of winListeners.get("keydown:cap") || []) fn(escCap);
      assert.equal(popupOpen, false, "capture 阶段 Esc 必须经 overlay-coordinator 仲裁 popup");
      assert.ok(closedEvents.includes("popup:escape:cap"));

      // window blur 与 focusout(.model-button/.model-settings) 必须经 dismissUnfocusedOverlays 仅收起失焦的 model-menu，不误关 skill-menu
      mainModelOpen = true;
      skillOpen = true;
      assert.ok((winListeners.get("blur:bub") || []).length > 0, "useShellGlobalInput 必须注册 window blur 监听器");
      assert.ok((docListeners.get("focusout:bub") || []).length > 0, "useShellGlobalInput 必须注册 document focusout 监听器");
      for (const fn of winListeners.get("blur:bub") || []) fn({});
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(mainModelOpen, false, "window blur 失焦检查必须经 overlay-coordinator.dismissUnfocusedOverlays 收起模型菜单");
      assert.equal(skillOpen, true, "window blur 不得误关非 model-menu 浮层");

      mainModelOpen = true;
      const focusOutEv = {
        target: { closest: sel => (sel === ".model-button,.model-settings" ? {} : null) },
        relatedTarget: { closest: () => null },
      };
      for (const fn of docListeners.get("focusout:bub") || []) fn(focusOutEv);
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(mainModelOpen, false, "focusout 离开模型菜单区域必须经 overlay-coordinator.dismissUnfocusedOverlays 收起模型菜单");
    } finally {
      dispose();
      for (const u of unregOverlays) u();
      restoreGlobalInputEnv();
    }

    // 2) overlay-coordinator 行为验证（1:1 搬运旧用例后半段）：优先级 10 -> 40(preferredOwner 优先) -> 45 与 dismissUnfocusedOverlays 精准收起
    const closed = [];
    tipOpen = true;
    mainModelOpen = true;
    sideModelOpen = true;
    skillOpen = true;
    const prevFocused = paneRegistryMod.getFocusedConversationPane();
    const unregs = [
      overlayMod.registerOverlay({
        id: "b4-test-tip",
        ownerPaneId: "main-b4",
        kind: "tooltip",
        escPriority: 10,
        isOpen: () => tipOpen,
        containsPath: () => false,
        close: reason => {
          tipOpen = false;
          closed.push(`tip:${reason}`);
          return true;
        },
      }),
      overlayMod.registerOverlay({
        id: "b4-test-main-model",
        ownerPaneId: "main-b4",
        kind: "model-menu",
        escPriority: 40,
        isOpen: () => mainModelOpen,
        isFocused: () => false,
        containsPath: () => false,
        close: reason => {
          mainModelOpen = false;
          closed.push(`main-model:${reason}`);
          return true;
        },
      }),
      overlayMod.registerOverlay({
        id: "b4-test-side-model",
        ownerPaneId: "side-b4",
        kind: "model-menu",
        escPriority: 40,
        isOpen: () => sideModelOpen,
        isFocused: () => true,
        containsPath: () => false,
        close: reason => {
          sideModelOpen = false;
          closed.push(`side-model:${reason}`);
          return true;
        },
      }),
      overlayMod.registerOverlay({
        id: "b4-test-skill",
        ownerPaneId: "main-b4",
        kind: "skill-menu",
        escPriority: 45,
        isOpen: () => skillOpen,
        containsPath: () => false,
        close: reason => {
          skillOpen = false;
          closed.push(`skill:${reason}`);
          return true;
        },
      }),
    ];
    try {
      assert.equal(overlayMod.handleOverlayEscape({}, { preferredOwnerPaneId: "side-b4" }), true);
      assert.deepEqual(closed, ["tip:escape"], "优先级 10 的 tooltip 必须最先消费 Esc");

      assert.equal(overlayMod.handleOverlayEscape({}, { preferredOwnerPaneId: "side-b4" }), true);
      assert.deepEqual(closed, ["tip:escape", "side-model:escape"], "同为优先级 40 时必须优先关闭当前焦点面板的模型菜单");

      overlayMod.dismissUnfocusedOverlays({ kinds: ["model-menu"], hasDocumentFocus: () => true, activeElement: () => ({}) });
      assert.equal(mainModelOpen, false, "未聚焦的模型菜单必须由 dismissUnfocusedOverlays 收起");
      assert.equal(skillOpen, true, "非 model-menu 浮层不受 dismissUnfocusedOverlays(model-menu) 影响");

      assert.equal(overlayMod.handleOverlayEscape({}), true);
      assert.deepEqual(closed, ["tip:escape", "side-model:escape", "main-model:blur", "skill:escape"]);
      assert.equal(overlayMod.handleOverlayEscape({}), false, "无打开浮层时返回 false");
    } finally {
      paneRegistryMod.setFocusedConversationPane(prevFocused);
      for (const u of unregs) u();
    }
  }
});

// ============================================================================
// LPK-root-sweep-p0-01：LP-0176 / LP-0088 / LP-0251 / LP-0042 / LP-0651 / LP-0652
// ============================================================================

async function withWorkspaceSsr(fn) {
  const server = await getSharedShellSsrServer();
  return fn(server);
}

// 搬自 06-sidebar-prompt-queue-receipts.case.mjs:794（LP-0176 实机回归：WorkspaceSidebar 组件视图切换不得绕过控制器改写 store）
test("[LP-0176] WorkspaceSidebar 点击视图切换在提供 onViewModeChange 或只读态时不得绕过控制器改写 sidebarStore", async () => {
  const sidebarSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  const blockMatch = sidebarSrc.match(/const handleToggleViewMode = useCallback\(\(\) => \{[\s\S]*?\}, \[[^\]]*\]\);/);
  assert.ok(blockMatch, "WorkspaceSidebar 必须定义 handleToggleViewMode");

  await withWorkspaceSsr(async server => {
    const sidebarMod = await server.ssrLoadModule("/src/workspace/shell/WorkspaceSidebar.tsx");
    assert.equal(typeof sidebarMod.applySidebarViewModeToggle, "function", "LP-0176 须导出 applySidebarViewModeToggle 供组件与单测共用");

    const store = sidebarStoreMod.createSidebarStore();
    store.getState().setViewMode("recent");
    const delegated = [];
    // 1) 外部提供 onViewModeChange（如 WorkspaceRootApp -> sidebar.setViewMode）时，只读授权下不得提前修改本地 store
    sidebarMod.applySidebarViewModeToggle({
      effectiveViewMode: "recent",
      controlledViewMode: undefined,
      readOnly: true,
      onViewModeChange: next => delegated.push(next),
      sidebarStore: store,
    });
    assert.deepEqual(delegated, ["projects"], "应将目标视图委托给 onViewModeChange");
    assert.equal(store.getState().viewMode, "recent", "提供 onViewModeChange 时不得绕过 sidebarController 提前覆写本地 viewMode");

    // 2) 未提供 onViewModeChange 但 readOnly=true 时，不得修改本地 store
    sidebarMod.applySidebarViewModeToggle({
      effectiveViewMode: "recent",
      controlledViewMode: undefined,
      readOnly: true,
      onViewModeChange: undefined,
      sidebarStore: store,
    });
    assert.equal(store.getState().viewMode, "recent", "只读模式下未提供回调也不得覆写本地 viewMode");

    // 3) 未提供 onViewModeChange 且非只读、非受控时，允许直接切换本地 store
    sidebarMod.applySidebarViewModeToggle({
      effectiveViewMode: "recent",
      controlledViewMode: undefined,
      readOnly: false,
      onViewModeChange: undefined,
      sidebarStore: store,
    });
    assert.equal(store.getState().viewMode, "projects", "非只读且非受控无外部回调时应切换本地 viewMode");
    store.getState().dispose();
  });
});

// 搬自 scripts/conversation-pane-parity-lifecycle.test.mjs:484（LP-0088 手机整页临时侧边过期透传 sideExpiredMode）
test("[LP-0088] WorkspaceRootApp 主面板查看临时侧边过期/空闲释放透传 sideExpiredMode，持久侧边不误判过期", async () => {
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /sideExpiredMode\s*:/, "WorkspaceRootApp 必须向主面板 ConversationPane 透传 sideExpiredMode");

  await withWorkspaceSsr(async server => {
    const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
    assert.equal(typeof rootMod.resolveMainSideExpiredMode, "function", "WorkspaceRootApp 须导出 resolveMainSideExpiredMode");
    assert.equal(
      rootMod.resolveMainSideExpiredMode({ isViewingSideThread: true, thread: { id: "s-1", viewKind: "side", ephemeral: true, sideThreadExpired: true } }),
      "expired",
      "手机整页临时侧边 404/410 过期必须输出 expired 隐藏表单并展示过期横幅",
    );
    assert.equal(
      rootMod.resolveMainSideExpiredMode({ isViewingSideThread: true, thread: { id: "s-2", viewKind: "side", ephemeral: true, sideIdleReleased: true } }),
      "idle_released",
      "手机整页临时侧边空闲释放必须输出 idle_released",
    );
    assert.equal(
      rootMod.resolveMainSideExpiredMode({
        isViewingSideThread: true,
        thread: { id: "s-persist", viewKind: "side", ephemeral: false, sideThreadExpired: true, sideIdleReleased: true, status: { type: "notLoaded" } },
      }),
      null,
      "持久侧边（ephemeral===false）即使 503 notLoaded 或空闲也不得误判为临时过期",
    );
    assert.equal(
      rootMod.resolveMainSideExpiredMode({ isViewingSideThread: false, thread: { id: "main-1", sideThreadExpired: true } }),
      null,
      "普通主会话不得展示侧边过期横幅",
    );
  });
});

// 搬自 scripts/harness-ui-state/02-attachments-fast-usage.case.mjs:3827（LP-0251 WorkspaceRootApp 补传 onReloadThread）
test("[LP-0251] WorkspaceRootApp 向 useWorkspaceRootAux 补传 onReloadThread 并在 Fast 保存失败时核对会话详情", async () => {
  const rootAst = loadPhase4Ast("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx").program;
  let auxCallArg = null;
  walkAst(rootAst, node => {
    if (!auxCallArg && node.type === "CallExpression" && getMemberChain(node.callee)?.join(".") === "useWorkspaceRootAux") {
      auxCallArg = node.arguments?.[0] ?? null;
    }
  });
  assert.ok(auxCallArg, "WorkspaceRootApp 必须调用 useWorkspaceRootAux");
  const onReloadProp = getObjectProp(auxCallArg, "onReloadThread");
  assert.ok(onReloadProp, "LP-0251：WorkspaceRootApp 必须向 useWorkspaceRootAux 透传 onReloadThread");
  assert.equal(hasAstCall(onReloadProp.value, "conversation.reloadThread"), true, "LP-0251：onReloadThread 必须连接到 conversation.reloadThread");
});

// 搬自 scripts/harness-ui-state/11-compaction-fork-scheduled.case.mjs:1137-1174（LP-0042 全部 3 条旧用例同输入同断言）
test("[LP-0042] 原生添加文件夹先刷新并选择项目保留草稿再确认请求，不发送消息；切会话取消并消费、换授权保留、只读与独立窗口跳过", async () => {
  await withWorkspaceSsr(async server => {
    const runtimeMod = await server.ssrLoadModule("/src/workspace/runtime/useWorkspaceRuntime.ts");
    const runtimeSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
    const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");

    assert.equal(
      typeof runtimeMod.createNativeProjectReadyHandler,
      "function",
      "LP-0042：useWorkspaceRuntime 须导出 createNativeProjectReadyHandler 等待 UI 完成后再确认",
    );
    assert.match(runtimeSrc, /openNativeProject/, "LP-0042：useWorkspaceRuntime 必须经 runtimeUiBridge.openNativeProject 等待 UI 打开目标项目后再确认消费");
    assert.match(runtimeSrc, /getSelectionVersion/, "LP-0042：useWorkspaceRuntime 必须读取 UI 侧实时 selectionVersion 防止加载期间切会话误跳");
    assert.match(rootSrc, /openNativeProject\s*:/, "LP-0042：WorkspaceRootApp 必须向 runtimeUiBridge 注册 openNativeProject");
    assert.match(rootSrc, /retainDraft/, "LP-0042：WorkspaceRootApp 打开原生添加文件夹项目时必须保留草稿");

    const projectId = `elves-project-${"a".repeat(64)}`;
    const restoreClient = saveGlobalProps("__ELVES_CLIENT__");

    const makeFixture = () => {
      const calls = [];
      const notices = [];
      let pending = { projectId, requestId: "req-1" };
      let selectionVersion = 1;
      let authState = { authenticated: true, readOnly: false, authScope: "desktop-a", authEpoch: 1 };
      let loadSidebarImpl = async () => {
        calls.push("sidebar");
        return { projects: [{ id: projectId, name: "P" }] };
      };
      const bridge = {
        projectNavigation: async ackId => {
          if (ackId) {
            calls.push("acknowledge");
            if (pending?.requestId === ackId) pending = null;
            return pending;
          }
          calls.push("read");
          return pending;
        },
      };
      globalThis.__ELVES_CLIENT__ = bridge;
      return {
        calls,
        notices,
        id: projectId,
        pending: () => pending,
        getSelectionVersion: () => selectionVersion,
        bumpSelection: () => {
          selectionVersion += 1;
        },
        setAuth: next => {
          authState = { ...authState, ...next };
        },
        setLoadSidebar: fn => {
          loadSidebarImpl = fn;
        },
        run: ({ isSessionWindow = false } = {}) =>
          runtimeMod.runWorkspaceNativeProjectBridge({
            auth: { getState: () => authState },
            sidebar: {
              loadSidebar: () => loadSidebarImpl(),
              getLatestSnapshot: () => ({ projects: [{ id: projectId, name: "P" }] }),
            },
            isSessionWindow,
            getSelectionVersion: () => selectionVersion,
            showConversationPage: async () => {
              calls.push("conversation");
              return true;
            },
            onReady: runtimeMod.createNativeProjectReadyHandler({
              openNativeProject: async pid => {
                calls.push("retain-draft");
                await Promise.resolve();
                selectionVersion += 1;
                calls.push(pid);
              },
            }),
            showNotice: (msg, isErr) => notices.push({ msg, isErr }),
          }),
      };
    };

    try {
      // 1) 原生添加文件夹先刷新并选择项目，再确认请求；不发送消息（原样对应 11-compaction:1137）
      {
        const h = makeFixture();
        await h.run();
        assert.deepEqual(h.calls, ["read", "sidebar", "conversation", "retain-draft", h.id, "acknowledge"]);
        assert.equal(h.pending(), null);
        assert.deepEqual(h.notices, []);
      }

      // 2) 文件夹读取期间用户切换会话取消旧跳转，授权变化保留待处理请求（原样对应 11-compaction:1145）
      for (const changed of ["selection", "authorization"]) {
        const h = makeFixture();
        let release;
        const held = new Promise(resolve => {
          release = resolve;
        });
        h.setLoadSidebar(async () => {
          h.calls.push("sidebar");
          await held;
          return { projects: [{ id: h.id, name: "P" }] };
        });
        const pendingTask = h.run();
        await new Promise(resolve => setTimeout(resolve, 0));
        if (changed === "selection") h.bumpSelection();
        else h.setAuth({ authScope: "desktop-b", authEpoch: 2 });
        release();
        await pendingTask;
        assert.ok(!h.calls.includes("conversation"));
        assert.equal(h.pending() === null, changed === "selection");
        assert.deepEqual(h.notices, []);
      }

      // 3) 只读及独立会话窗口（含 dataset.sessionWindow="true" 与单源解析器）不消费主窗口菜单选择，且 Tauri 字符串错误保留原样
      for (const disabled of ["readonly", "session-window"]) {
        const h = makeFixture();
        if (disabled === "readonly") h.setAuth({ readOnly: true });
        await h.run({ isSessionWindow: disabled === "session-window" });
        assert.deepEqual(h.calls, []);
        assert.ok(h.pending());
      }
      const restoreSessionWinDoc = saveGlobalProps("document");
      try {
        globalThis.document = { documentElement: { dataset: { sessionWindow: "true" } } };
        assert.equal(runtimeMod.resolveWorkspaceIsSessionWindow("desktop", false), true, "桌面端 dataset.sessionWindow=true 须单源识别为独立会话窗口");
        assert.equal(runtimeMod.resolveWorkspaceIsSessionWindow("remote", true), false, "远程端强制退出独立会话窗口模式");
        const hDataset = makeFixture();
        await hDataset.run({ isSessionWindow: false });
        assert.deepEqual(hDataset.calls, [], "dataset.sessionWindow=true 时即使调用方传 false 也不得触发 projectNavigation");
        assert.deepEqual(hDataset.notices, []);
      } finally {
        restoreSessionWinDoc();
      }
      {
        const hStrErr = makeFixture();
        globalThis.__ELVES_CLIENT__ = {
          projectNavigation: async () => Promise.reject("只有 Elves 本机主工作区可以接收菜单项目。"),
        };
        await hStrErr.run({ isSessionWindow: false });
        assert.deepEqual(hStrErr.notices, [{ msg: "只有 Elves 本机主工作区可以接收菜单项目。", isErr: true }]);
      }
    } finally {
      restoreClient();
    }
  });
});

// 搬自 assets/harness/features/queue/queued-edit.js:254-530（LP-0651 合并上限校验、安全合并草稿/内联偏移/锚点、空框按↑过滤）
test("[LP-0651] 排队消息取回前校验合并上限与目标引用互斥，安全合并草稿/内联偏移/锚点，空框按↑跳过压缩与已投递项", async () => {
  const withdrawMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/queuedWithdrawModel.ts");
  assert.equal(typeof withdrawMod.validateMergeBeforeWithdraw, "function", "LP-0651 必须导出 validateMergeBeforeWithdraw");
  assert.equal(typeof withdrawMod.mergeOrdinaryDrafts, "function", "LP-0651 必须导出 mergeOrdinaryDrafts");
  assert.equal(typeof withdrawMod.selectRecallableLastQueuedMessage, "function", "LP-0651 必须导出 selectRecallableLastQueuedMessage");
  assert.equal(typeof withdrawMod.restoreUnfinishedQueuedMessageEdit, "function", "LP-0651 必须导出 restoreUnfinishedQueuedMessageEdit");
  assert.equal(withdrawMod.restoreUnfinishedQueuedMessageEdit(), false, "C3-0204：不再跨端自动拉回未提交排队编辑");

  // 1) 7 条上限与目标模式互斥校验精确文案，且超限时绝不删队列
  const makeAtt = (kind, n) => Array.from({ length: n }, (_, i) => ({ id: `${kind}-${i}`, kind, name: `${kind}-${i}` }));
  const makeList = (prefix, n) => Array.from({ length: n }, (_, i) => ({ id: `${prefix}-${i}`, text: `${prefix}-${i}` }));
  assert.equal(
    withdrawMod.validateMergeBeforeWithdraw(
      { text: "草稿", attachments: makeAtt("image", 8) },
      { imageCount: 1, fileCount: 0, quotes: [], inlineQuoteCount: 0, fileMentionCount: 0, skillCount: 0 },
    ),
    "当前草稿与待取回消息的图片总数超过 8 张上限，请先调整草稿后再取回",
  );
  assert.equal(
    withdrawMod.validateMergeBeforeWithdraw(
      { text: "草稿", attachments: makeAtt("file", 16) },
      { imageCount: 0, fileCount: 1, quotes: [], inlineQuoteCount: 0, fileMentionCount: 0, skillCount: 0 },
    ),
    "当前草稿与待取回消息的文件总数超过 16 个上限，请先调整草稿后再取回",
  );
  assert.equal(
    withdrawMod.validateMergeBeforeWithdraw(
      { text: "草稿", quotes: makeList("q", 5) },
      { imageCount: 0, fileCount: 0, quotes: [{ id: "q-new", text: "new" }], inlineQuoteCount: 0, fileMentionCount: 0, skillCount: 0 },
    ),
    "当前草稿与待取回消息的引用数量超过 5 处上限，请先调整草稿后再取回",
  );
  // 去重后未超过 5 处引用时放行
  assert.equal(
    withdrawMod.validateMergeBeforeWithdraw(
      { text: "草稿", quotes: makeList("q", 5) },
      { imageCount: 0, fileCount: 0, quotes: [{ id: "q-0", text: "q-0" }], inlineQuoteCount: 0, fileMentionCount: 0, skillCount: 0 },
    ),
    "",
  );
  assert.equal(
    withdrawMod.validateMergeBeforeWithdraw(
      { text: "草稿", inlineQuotes: makeList("iq", 10) },
      { imageCount: 0, fileCount: 0, quotes: [], inlineQuoteCount: 1, fileMentionCount: 0, skillCount: 0 },
    ),
    "当前草稿与待取回消息的行内引用数量超过 10 处上限，请先调整草稿后再取回",
  );
  assert.equal(
    withdrawMod.validateMergeBeforeWithdraw(
      { text: "草稿", fileMentions: makeList("fm", 32) },
      { imageCount: 0, fileCount: 0, quotes: [], inlineQuoteCount: 0, fileMentionCount: 1, skillCount: 0 },
    ),
    "当前草稿与待取回消息的文件提及数量超过 32 处上限，请先调整草稿后再取回",
  );
  assert.equal(
    withdrawMod.validateMergeBeforeWithdraw(
      { text: "草稿", skills: makeList("sk", 16) },
      { imageCount: 0, fileCount: 0, quotes: [], inlineQuoteCount: 0, fileMentionCount: 0, skillCount: 1 },
    ),
    "当前草稿与待取回消息的 Skill 数量超过 16 项上限，请先调整草稿后再取回",
  );
  assert.equal(
    withdrawMod.validateMergeBeforeWithdraw(
      { text: "草稿", goalMode: true },
      { imageCount: 0, fileCount: 0, quotes: [{ id: "q-1", text: "hi" }], inlineQuoteCount: 0, fileMentionCount: 0, skillCount: 0 },
    ),
    "当前草稿已开启目标模式，不支持合并带引用的排队消息，请先关闭目标模式后再取回",
  );

  let serverCalls = 0;
  const notices = [];
  const blockedRes = await withdrawMod.withdrawQueuedMessageToOrdinaryDraft({
    supportsQueuedWithdrawDraft: true,
    currentDraft: { text: "已有草稿", goalMode: true },
    message: { id: "q-1", prompt: "待取回", quotes: [{ id: "q-1", text: "引用内容" }] },
    withdrawFromServer: async () => {
      serverCalls += 1;
      return { status: "completed", withdrawnDraft: { prompt: "待取回" } };
    },
    showNotice: (msg, isErr) => notices.push({ msg, isErr }),
  });
  assert.equal(blockedRes.ok, false);
  assert.equal(serverCalls, 0, "合并校验未通过时绝不可调用 removeQueued 删原队列项");
  assert.match(notices[0].msg, /目标模式，不支持合并带引用的排队消息/);

  // 2) mergeOrdinaryDrafts：安全换行拼接、平移重编 _offset/_order、引用去重、拼接附件、按最新队列顺序选最靠前锚点、保留 goalMode/permissionMode
  const merged = withdrawMod.mergeOrdinaryDrafts(
    {
      text: "旧草稿",
      skills: [{ id: "sk-1", name: "s1", _offset: 1, _order: 0 }],
      fileMentions: [],
      inlineQuotes: [],
      quotes: [{ id: "q-dup", kind: "message", text: "同引用" }],
      attachments: [{ id: "a1", kind: "file", name: "a.txt" }],
      goalMode: true,
      permissionMode: "full-access",
      queueInsertBeforeIds: ["q-3", "q-4"],
    },
    {
      text: "取回文本",
      skills: [],
      fileMentions: [{ path: "src/a.ts", _offset: 2, _order: 0 }],
      inlineQuotes: [{ id: "iq-1", kind: "message", text: "短引", _offset: 0, _order: 0 }],
      quotes: [
        { id: "q-dup", kind: "message", text: "同引用" },
        { id: "q-2", kind: "message", text: "新引用" },
      ],
      attachments: [{ id: "a2", kind: "image", name: "b.png" }],
      queueInsertBeforeIds: ["q-2", "q-3"],
    },
    { removedId: "q-1", currentQueueIds: ["q-2", "q-3", "q-4"] },
  );
  assert.equal(merged.text, "旧草稿\n取回文本");
  assert.equal(merged.skills[0]._offset, 1);
  assert.equal(merged.skills[0]._order, 0);
  assert.equal(merged.inlineQuotes[0]._offset, 4, "取回内联引用偏移须平移 base.length + 1");
  assert.equal(merged.fileMentions[0]._offset, 6, "取回文件提及偏移须平移 base.length + 1");
  assert.ok(merged.inlineQuotes[0]._order > merged.skills[0]._order && merged.fileMentions[0]._order > merged.inlineQuotes[0]._order);
  assert.equal(merged.quotes.length, 2, "重复引用须去重合并");
  assert.equal(merged.attachments.length, 2, "附件须保留原草稿并拼接取回附件");
  assert.deepEqual(merged.queueInsertBeforeIds, ["q-2", "q-3", "q-4"], "锚点须按最新队列顺序选最靠前的插入锚点");
  assert.equal(merged.goalMode, true, "保留原草稿 goalMode");
  assert.equal(merged.permissionMode, "full-access", "保留原草稿 permissionMode");

  // 3) 空框按 ↑ 跳过压缩项、已投递 accepted 项及非 queued 项
  const picked = withdrawMod.selectRecallableLastQueuedMessage([
    { id: "q-ok-1", prompt: "第一条", status: "queued" },
    { id: "q-ok-2", prompt: "可取回", status: "queued" },
    { id: "q-compact", prompt: "压缩", action: "compact", status: "queued" },
    { id: "q-accepted", prompt: "已投递", remoteDeliveryState: "accepted", status: "queued" },
    { id: "q-sent", prompt: "已确认", submission: { status: "sent" } },
  ]);
  assert.equal(picked?.id, "q-ok-2", "空框按↑必须跳过压缩项、已投递 accepted 项及非 queued 项");

  // 4) WorkspaceRootApp 接线与 useWorkspaceRuntime 延迟回执合并校验
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /selectRecallableLastQueuedMessage/, "WorkspaceRootApp 空框按↑必须通过 selectRecallableLastQueuedMessage 过滤不可取回项");
  assert.match(rootSrc, /withdrawQueuedMessageToOrdinaryDraft/, "WorkspaceRootApp 排队取回必须走 queuedWithdrawModel 完整校验与安全合并链路");
});

// 搬自 assets/harness/features/queue/queued-edit.js:531-687（LP-0652 queuedWithdrawDraft 能力门控、14 项前置门禁、await 后并发复核、recoveryDraft 与失败重载队列）
test("[LP-0652] beginQueuedMessageEdit 按 queuedWithdrawDraft 能力分流、执行完整前置门禁、await后并发锁复核、传预期ID/时间戳与recoveryDraft及失败重载队列", async () => {
  const withdrawMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/queuedWithdrawModel.ts");
  const { createApprovalController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/approvalController.ts");
  const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const threadLiveMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");

  assert.equal(typeof withdrawMod.canWithdrawQueuedMessage, "function", "LP-0652 必须导出 canWithdrawQueuedMessage 校验全部前置门禁");

  // 1) 前置门禁表驱动校验
  const baseGuard = {
    threadId: "t-1",
    activeThreadId: "t-1",
    message: { id: "q-1", prompt: "hello", submission: { status: "queued" } },
    readOnly: false,
    online: true,
    busy: false,
    stopping: false,
    hasActiveReceipt: false,
    threadQueuedBusy: false,
    attachmentsLoading: false,
    deletionLocked: false,
    instanceDisabled: false,
    inlineEditing: false,
    confirmedSendDisplay: false,
  };
  assert.equal(withdrawMod.canWithdrawQueuedMessage(baseGuard).ok, true);
  for (const [label, patch] of [
    ["压缩项", { message: { id: "q-1", action: "compact" } }],
    ["accepted 项", { message: { id: "q-1", remoteDeliveryState: "accepted" } }],
    ["已确认发送展示", { confirmedSendDisplay: true }],
    ["submission 非 queued", { message: { id: "q-1", submission: { status: "running" } } }],
    ["只读", { readOnly: true }],
    ["离线", { online: false }],
    ["忙锁", { busy: true }],
    ["停止中", { stopping: true }],
    ["存在回执", { hasActiveReceipt: true }],
    ["队列操作忙", { threadQueuedBusy: true }],
    ["附件加载中", { attachmentsLoading: true }],
    ["删除锁定", { deletionLocked: true }],
    ["实例禁用", { instanceDisabled: true }],
    ["行内消息编辑中", { inlineEditing: true }],
  ]) {
    assert.equal(withdrawMod.canWithdrawQueuedMessage({ ...baseGuard, ...patch }).ok, false, `前置门禁必须拦截：${label}`);
  }

  // 2) await fallback 期间发生并发版本/会话变化时中止，绝不发 removeQueued
  let removeCalled = 0;
  let versionNow = 1;
  const abortedAfterAwait = await withdrawMod.withdrawQueuedMessageToOrdinaryDraft({
    supportsQueuedWithdrawDraft: false,
    message: {
      id: "q-race",
      prompt: "old",
      remoteImages: [{ url: "http://127.0.0.1/img.png", name: "a.png", mime: "image/png" }],
    },
    fetchImpl: async () => {
      versionNow = 2; // 模拟 await 期间切换会话/版本变化
      return { ok: true, headers: { get: () => "image/png" }, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
    },
    isStillCurrent: () => versionNow === 1,
    withdrawFromServer: async () => {
      removeCalled += 1;
      return { status: "completed", withdrawnDraft: { prompt: "old" } };
    },
    showNotice: () => {},
  });
  assert.equal(abortedAfterAwait.ok, false);
  assert.equal(removeCalled, 0, "await 后版本或并发锁失效时不得继续提交 removeQueued");

  // 3) approvalController.withdrawQueuedMessageToDraft 携带 returnDraft/expectedClientUserMessageId/expectedCreatedAt/recoveryDraft，失败时重载队列
  const liveStore = threadLiveMod.createThreadLiveStore();
  const receiptStore = createReceiptStore();
  liveStore.getState().ingestThreadMeta("t-q", { id: "t-q", title: "Q" });
  liveStore.getState().ingestQueueSnapshot("t-q", {
    queuedMessages: [{ id: "q-9", prompt: "queued", clientUserMessageId: "cmsg-9", createdAt: 1700000000000 }],
    authoritative: true,
    updatedAt: 1,
  });

  const calls = [];
  let pendingSnapshotDuringCall = null;
  let reloadQueueCount = 0;
  const approval = createApprovalController({
    threadLiveStore: liveStore,
    receiptStore,
    queueHooks: { isBackendOnline: () => true },
    transport: {
      randomId: () => "req-withdraw-1",
      getDeviceId: () => "dev-1",
      getScope: () => "scope-1",
      getConnected: () => true,
      requestJson: async (apiPath, body) => {
        calls.push({ apiPath, body });
        if (apiPath === "/api/action/removeQueued") {
          pendingSnapshotDuringCall = receiptStore.getState().getPendingForTarget("main", receiptStoreMod.buildReceiptTargetKey({ threadId: "t-q" }));
          throw Object.assign(new Error("队列项已变化"), { code: 409 });
        }
        if (apiPath === "/api/read/queue") {
          reloadQueueCount += 1;
          return { threadId: "t-q", queuedMessages: [] };
        }
        return {};
      },
    },
    now: () => 100,
  });

  const recoveryDraft = { text: "queued", queueInsertBeforeIds: [] };
  const outcome = await approval.withdrawQueuedMessageToDraft("main", "t-q", "q-9", { recoveryDraft });
  assert.equal(outcome.status, "failed");
  const removeCall = calls.find(c => c.apiPath === "/api/action/removeQueued");
  assert.equal(removeCall.body.returnDraft, true);
  assert.equal(removeCall.body.expectedClientUserMessageId, "cmsg-9");
  assert.equal(removeCall.body.expectedCreatedAt, 1700000000000);
  assert.equal(pendingSnapshotDuringCall?.returnDraft, true, "LP-0652：撤回请求期间必须在 receiptStore 标记 returnDraft=true");
  assert.deepEqual(pendingSnapshotDuringCall?.draft, recoveryDraft, "LP-0652：撤回请求期间必须在 receiptStore 持久化 recoveryDraft 供断网延迟回执恢复");
  assert.equal(reloadQueueCount, 1, "LP-0652：撤回明确失败（非 notSubmitted/401）后必须重载队列");

  // 第二轮回归（LP-0652）：离线时排队行「编辑消息」菜单项必须置 unavailable=true（禁用）
  await withShellBodySsrServer(async server => {
    const queuePartsMod = await server.ssrLoadModule("/src/workspace/conversation/QueueSectionParts.tsx");
    const offlineState = queuePartsMod.resolveQueuedRowStates({
      item: { id: "q-off-1", prompt: "离线排队项", status: "queued" },
      index: 0,
      backend: "codex",
      supportsRemoteQueue: true,
      supportsQueueSendNow: false,
      active: true,
      compacting: false,
      waitingForForm: false,
      readOnly: false,
      busy: false,
      connected: false,
    });
    assert.equal(offlineState.unavailable, true, "LP-0652：离线状态必须将排队行标记为 unavailable 禁用编辑/操作菜单");
  });

  // 第二轮回归（LP-0652）：await withdrawFromServer 期间切会话后返回迟到回执，须标记 stale=true 且不混入原会话草稿快照
  let lateVersion = 1;
  const lateSwitchRes = await withdrawMod.withdrawQueuedMessageToOrdinaryDraft({
    supportsQueuedWithdrawDraft: true,
    currentDraft: { text: "A原草稿" },
    message: { id: "q-late", prompt: "迟到取回项", submission: { status: "queued" } },
    isStillCurrent: () => lateVersion === 1,
    withdrawFromServer: async () => {
      lateVersion = 2;
      return { status: "completed", withdrawnDraft: { prompt: "迟到取回项" } };
    },
    showNotice: () => {},
  });
  assert.equal(lateSwitchRes.ok, true);
  assert.equal(lateSwitchRes.stale, true, "LP-0652：removeQueued 在途期间切会话后必须标记 stale=true，交由调用方仅写入原会话磁盘草稿");
  assert.equal(lateSwitchRes.draft?.text, "迟到取回项", "LP-0652：stale 迟到回执不得混入发起时的旧草稿快照");
});

// ==================== LPK-shell-body-p1-01：LP-0143 / LP-0599 / LP-0681 ====================

async function withShellBodySsrServer(fn) {
  const server = await getSharedShellSsrServer();
  return fn(server);
}

test("[LP-0143] 切回前台经 page-lifecycle 与 pane-registry 恢复编辑框焦点选区，且编辑器被动刷新保留手动滚动位（搬运 10-workspace-metrics-prosemirror.case.mjs:3695,3725,3799）", async () => {
  await withShellBodySsrServer(async server => {
    const paneRegistry = await server.ssrLoadModule("/src/protocol/core/pane-registry.ts");
    const pageLifecycle = await server.ssrLoadModule("/src/protocol/session/page-lifecycle.ts");
    const sessionLifecycle = await server.ssrLoadModule("/src/protocol/session/lifecycle.ts");
    const lifecycleHooks = await server.ssrLoadModule("/src/protocol/session/session-lifecycle-hooks.ts");
    const ssrCoreState = await server.ssrLoadModule("/src/protocol/core/state.ts");
    const bodyParts = await server.ssrLoadModule("/src/workspace/conversation/ComposerBodyParts.tsx");

    const restoreLifecycleGlobals = saveGlobalProps("document", "window", "navigator", "getComputedStyle", "EventSource");
    const prevSession = ssrCoreState.session;

    const docListeners = new Map();
    const winListeners = new Map();
    const restores = [];
    const body = { tagName: "BODY" };
    const documentElement = { tagName: "HTML", dataset: {}, style: {} };
    let focusEffective = true;
    let initialSelection = { start: 4, end: 4, startTokens: new Set(), endTokens: new Set() };
    let domFallbackNode = null;

    const prompt = {
      tagName: "TEXTAREA",
      isConnected: true,
      disabled: false,
      focusCalls: 0,
      focusOptions: null,
      closest: () => null,
      focus(opts) {
        this.focusCalls += 1;
        this.focusOptions = opts;
        if (focusEffective) documentMock.activeElement = this;
      },
    };

    const documentMock = {
      hidden: false,
      focused: true,
      body,
      documentElement,
      activeElement: prompt,
      hasFocus: () => documentMock.focused,
      querySelector: sel => (sel === "#prompt, .prompt-editor" ? domFallbackNode : null),
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn);
      },
    };
    const windowMock = {
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        winListeners.get(type)?.delete(fn);
      },
      location: { hash: "" },
    };
    const emit = (map, type, event = {}) => {
      for (const fn of [...(map.get(type) ?? [])]) fn(event);
    };

    const mainPaneAdapter = {
      id: "main-pane",
      primaryMain: true,
      disposed: false,
      state: { threadId: "t-1", bindingToken: "tok-1" },
      refs: { prompt },
    };

    let stopLifecycle = () => {};
    try {
      globalThis.document = documentMock;
      globalThis.window = windowMock;
      if (typeof globalThis.EventSource === "undefined") {
        globalThis.EventSource = { CONNECTING: 0, OPEN: 1, CLOSED: 2 };
      }
      Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
      ssrCoreState.setSession({ device: { id: "dev-1", createdAtMs: 1 } });
      paneRegistry.notifyAllPanesWorkspaceVisibility(true);
      paneRegistry.registerMainConversationPane(mainPaneAdapter);
      const productionHooks = lifecycleHooks.createWorkspaceSessionLifecycleHostHooks();
      lifecycleHooks.registerSessionLifecycleHooks({
        promptSelection: () => initialSelection,
        focusPromptEditor: (el, options = {}) => {
          if (!productionHooks.focusPromptEditor(el, options)) return false;
          if (options.selection) restores.push([el, options.selection.start, options.selection.end, options.selection]);
          return true;
        },
        finishQueueDrag: () => {},
        flushDeferredSidebarRender: () => {},
        syncSessionActiveAnimations: () => {},
      });

      // 1) React 主面板适配器（未显式传 visible/root）必须通过 canMainPaneTakeFocus，且后台工作区或显式不可见时拦截
      assert.equal(paneRegistry.canMainPaneTakeFocus(prompt), true, "已注册的 React 主面板适配器（聚焦于主编辑框）须允许恢复焦点");
      documentMock.activeElement = body;
      assert.equal(paneRegistry.canMainPaneTakeFocus(prompt), true, "焦点在 body 时 React 主面板适配器须允许恢复焦点");
      paneRegistry.notifyAllPanesWorkspaceVisibility(false);
      assert.equal(paneRegistry.canMainPaneTakeFocus(prompt), false, "工作区不可见时主面板不得接管焦点");
      paneRegistry.notifyAllPanesWorkspaceVisibility(true);
      mainPaneAdapter.visible = false;
      assert.equal(paneRegistry.canMainPaneTakeFocus(prompt), false, "显式 visible=false 时主面板不得接管焦点");
      delete mainPaneAdapter.visible;

      // 2) 搬运 C2-0897（10-workspace-metrics-prosemirror.case.mjs:3695）：独立客户端切回前台恢复焦点与选区，其他控件不抢焦
      documentMock.activeElement = prompt;
      stopLifecycle = pageLifecycle.installPageLifecycle();
      assert.ok((winListeners.get("focus")?.size ?? 0) >= 1, "installPageLifecycle 须在 window 上注册 focus 事件以恢复编辑框焦点");
      emit(winListeners, "blur");
      documentMock.activeElement = null;
      emit(winListeners, "focus");
      assert.equal(prompt.focusCalls, 1);
      assert.equal(prompt.focusOptions?.preventScroll, true);
      assert.equal(restores.length, 1);
      assert.equal(restores[0][0], prompt);
      assert.equal(restores[0][1], 4);
      assert.equal(restores[0][2], 4);
      emit(winListeners, "focus");
      assert.equal(prompt.focusCalls, 1, "focus 与 visible 连续触发不能重复恢复");
      documentMock.activeElement = {};
      emit(winListeners, "blur");
      emit(winListeners, "focus");
      assert.equal(prompt.focusCalls, 1, "后台前使用其他控件时不能抢走焦点");
      documentMock.activeElement = prompt;
      emit(winListeners, "blur");
      documentMock.focused = false;
      emit(winListeners, "focus");
      assert.equal(prompt.focusCalls, 1, "窗口尚未取得前台焦点时保留快照等待");
      documentMock.focused = true;
      emit(winListeners, "focus");
      assert.equal(prompt.focusCalls, 2);

      // 3) 搬运 C2-0898（10-workspace-metrics-prosemirror.case.mjs:3725）：编辑框先于窗口失焦时仍保存原选区
      initialSelection = { start: 4, end: 9, startTokens: new Set(), endTokens: new Set() };
      prompt.focusCalls = 0;
      restores.length = 0;
      documentMock.activeElement = body;
      emit(docListeners, "focusout", { target: prompt, relatedTarget: null });
      emit(winListeners, "blur");
      emit(winListeners, "focus");
      assert.equal(documentMock.activeElement, prompt);
      assert.equal(prompt.focusCalls, 1);
      assert.equal(restores[0][1], 4);
      assert.equal(restores[0][2], 9);
      emit(winListeners, "focus");
      assert.equal(prompt.focusCalls, 1, "多个前台事件不能重复改写选区");

      // WebView2 切回时页面可能比编辑器先获得焦点，不能因为调用过 focus() 就丢失选区。
      emit(winListeners, "blur");
      documentMock.activeElement = body;
      focusEffective = false;
      emit(winListeners, "focus");
      assert.equal(restores.length, 1, "编辑器没有真正获焦，不可消费快照");
      focusEffective = true;
      emit(winListeners, "focus");
      assert.equal(documentMock.activeElement, prompt);
      assert.equal(restores.length, 2);
      assert.deepEqual(restores.at(-1).slice(1, 3), [4, 9]);

      // 4) refs.prompt 为 null 时 resolveMainPromptElement 须回退查询 DOM #prompt/.prompt-editor
      domFallbackNode = {
        tagName: "TEXTAREA",
        isConnected: true,
        disabled: false,
        focusCalls: 0,
        closest: () => null,
        contains: n => n === domFallbackNode,
        focus() {
          this.focusCalls += 1;
          documentMock.activeElement = this;
        },
      };
      mainPaneAdapter.refs.prompt = null;
      documentMock.activeElement = domFallbackNode;
      emit(winListeners, "blur");
      documentMock.activeElement = body;
      emit(winListeners, "focus");
      assert.equal(domFallbackNode.focusCalls, 1, "refs.prompt 为空时须经 DOM 回退节点恢复焦点");

      // 4.5) 手机端锁屏再亮屏防误抢焦与空悬空选区清理回归（page-lifecycle 真实入口）：
      // ① 真实浏览器点击非聚焦空白区时 pointerdown 先于 focusout(relatedTarget=null) 到达，不得写回快照并在切回时抢焦；
      mainPaneAdapter.refs.prompt = prompt;
      prompt.focusCalls = 0;
      documentMock.activeElement = prompt;
      emit(docListeners, "pointerdown", { target: { nodeName: "HEADER" } });
      documentMock.activeElement = body;
      emit(docListeners, "focusout", { target: prompt, relatedTarget: null });
      emit(winListeners, "blur");
      documentMock.hidden = true;
      emit(docListeners, "visibilitychange");
      documentMock.hidden = false;
      emit(docListeners, "visibilitychange");
      emit(winListeners, "focus");
      assert.equal(prompt.focusCalls, 0, "外部空白处 pointerdown 先于 focusout(relatedTarget=null) 时，回前台不得误抢编辑框焦点");

      // ② Android 容器与触屏移动网页下，即使收起键盘触发 focusout(relatedTarget=null)，锁屏再亮屏亦不得抢回编辑框焦点，
      //    且焦点不在编辑框时切后台（hidden=true）必须清空折叠/纯空白悬空选区、保留真实非空划词选区。
      let mockSelState = { rangeCount: 1, isCollapsed: true, text: "", removeCalls: 0 };
      windowMock.getSelection = () => ({
        get rangeCount() {
          return mockSelState.rangeCount;
        },
        get isCollapsed() {
          return mockSelState.isCollapsed;
        },
        toString: () => mockSelState.text,
        removeAllRanges() {
          mockSelState.removeCalls += 1;
          mockSelState.rangeCount = 0;
          mockSelState.isCollapsed = true;
          mockSelState.text = "";
        },
      });
      for (const mode of ["android", "mobile-web"]) {
        delete windowMock.ElvesAndroid;
        delete windowMock.matchMedia;
        delete windowMock.navigator;
        delete windowMock.innerWidth;
        if (mode === "android") {
          windowMock.ElvesAndroid = { postMessage() {} };
        } else {
          windowMock.navigator = { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile" };
          windowMock.innerWidth = 390;
        }
        prompt.focusCalls = 0;
        mockSelState = { rangeCount: 1, isCollapsed: true, text: "", removeCalls: 0 };
        documentMock.activeElement = body;
        emit(docListeners, "focusout", { target: prompt, relatedTarget: null });
        emit(winListeners, "blur");
        documentMock.hidden = true;
        emit(docListeners, "visibilitychange");
        assert.equal(mockSelState.rangeCount, 0, `${mode} 焦点不在编辑框切后台时必须清空折叠悬空选区`);
        assert.equal(mockSelState.removeCalls, 1);

        // 真实非空划词选区不得被误清
        mockSelState = { rangeCount: 1, isCollapsed: false, text: "已选文字", removeCalls: 0 };
        emit(docListeners, "visibilitychange");
        assert.equal(mockSelState.rangeCount, 1, `${mode} 切后台不得误删用户真实非空划词选区`);
        assert.equal(mockSelState.removeCalls, 0);

        documentMock.hidden = false;
        emit(docListeners, "visibilitychange");
        emit(winListeners, "focus");
        assert.equal(prompt.focusCalls, 0, `${mode} 锁屏再亮屏不得被动抢回编辑框焦点`);
      }
      delete windowMock.ElvesAndroid;
      delete windowMock.matchMedia;
      delete windowMock.navigator;
      delete windowMock.innerWidth;
      delete windowMock.getSelection;

      // 5) 搬运 C2-0901（10-workspace-metrics-prosemirror.case.mjs:3799）：编辑器被动刷新保留手动滚动位置，仅实际末尾输入跟随底部
      const input = {
        isConnected: true,
        style: {},
        value: "line\n",
        selectionStart: 5,
        selectionEnd: 5,
        scrollHeight: 240,
        scrollTop: 0,
      };
      let height = "";
      let autoSetCount = 0;
      Object.defineProperty(input.style, "height", {
        get: () => height,
        set(value) {
          height = value;
          if (value === "auto") {
            autoSetCount += 1;
            input.scrollTop = 0;
          }
        },
      });
      documentMock.activeElement = input;
      globalThis.getComputedStyle = () => ({ minHeight: "80", maxHeight: "180" });

      bodyParts.syncPromptEditorHeight(input, false);
      assert.equal(autoSetCount, 1, "测量内容高度前须设置 height=auto 对齐 6072e9be6");
      assert.equal(input.style.height, "180px");
      assert.equal(input.style.overflowY, "auto");
      assert.equal(input.scrollTop, 0, "光标仍在末尾，手动滚到顶部后普通刷新不能拉回底部");
      input.scrollTop = 72;
      bodyParts.syncPromptEditorHeight(input, false);
      assert.equal(input.scrollTop, 72, "重算高度临时重置滚动位置后，普通刷新须恢复原位置");
      bodyParts.syncPromptEditorHeight(input, false, { followEnd: true });
      assert.equal(input.scrollTop, 240, "末尾回车后跟随到最新内容底部");
      input.selectionStart = input.selectionEnd = 1;
      input.scrollTop = 72;
      bodyParts.syncPromptEditorHeight(input, false, { followEnd: true });
      assert.equal(input.scrollTop, 72, "编辑中间内容不能强制跳到底部");
      input.selectionEnd = 5;
      bodyParts.syncPromptEditorHeight(input, false, { followEnd: true });
      assert.equal(input.scrollTop, 72, "存在选区时不强制跳到底部");
      input.selectionStart = 5;
      documentMock.activeElement = null;
      bodyParts.syncPromptEditorHeight(input, false, { followEnd: true });
      assert.equal(input.scrollTop, 72, "非当前编辑框不能因迟到输入回调跳到底部");
      input.selectionStart = input.selectionEnd = 5;
      input.scrollHeight = 181;
      input.scrollTop = 30;
      bodyParts.syncPromptEditorHeight(input, false);
      assert.equal(input.style.overflowY, "auto", "scrollHeight 刚超出 maxHeight 1px 时即应开启滚动");
      assert.equal(input.scrollTop, 30, "scrollHeight 刚超出 maxHeight 1px 时被动刷新须保留 scrollTop");
      input.scrollHeight = 80;
      bodyParts.syncPromptEditorHeight(input, false);
      assert.equal(input.scrollTop, 0, "内容无需滚动时沿用原顶部位置");
      // 断连节点与自定义 minHeight/maxHeight
      globalThis.getComputedStyle = () => ({ minHeight: "64", maxHeight: "140" });
      input.scrollHeight = 100;
      bodyParts.syncPromptEditorHeight(input, false);
      assert.equal(input.style.height, "100px");
      input.scrollHeight = 50;
      bodyParts.syncPromptEditorHeight(input, false);
      assert.equal(input.style.height, "64px", "须读取 getComputedStyle minHeight");
      input.isConnected = false;
      input.scrollHeight = 120;
      bodyParts.syncPromptEditorHeight(input, false);
      assert.equal(input.style.height, "64px", "断连编辑器节点不得写样式");
    } finally {
      stopLifecycle();
      sessionLifecycle.stopConnectionPoll();
      paneRegistry.unregisterMainConversationPane(mainPaneAdapter);
      ssrCoreState.setSession(prevSession);
      restoreLifecycleGlobals();
    }
  });
});

test("[LP-0681] 关联会话整页布局：工作区类名、隐藏侧栏/连接按钮、返回按钮无障碍名与禁用态及手机阅读器返回主会话", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  await withShellBodySsrServer(async server => {
    const headerControls = await server.ssrLoadModule("/src/workspace/shell/WorkspaceHeaderControls.tsx");
    const mobileOverlay = await server.ssrLoadModule("/src/workspace/reader/MobileReaderOverlay.tsx");
    const workspaceAppMod = await server.ssrLoadModule("/src/workspace/WorkspaceApp.tsx");

    // 1) RelatedSessionHeaderExtras：区分「返回子智能体列表」/「返回主会话」、backPending 禁用、双端已移除 #related-session-readonly-badge 与「只读子智能体」文案
    const subagentFromListHtml = renderToStaticMarkup(
      React.createElement(headerControls.RelatedSessionHeaderExtras, {
        state: { kind: "subagent", readOnly: true, returnsToSubagentList: true, backPending: true, onBack: () => {} },
      }),
    );
    assert.ok(subagentFromListHtml.includes('id="related-session-back"'));
    assert.ok(subagentFromListHtml.includes('aria-label="返回子智能体列表"'), "从子智能体列表进入关联整页时返回按钮 aria-label 须为「返回子智能体列表」");
    assert.match(subagentFromListHtml, /id="related-session-back"[^>]*disabled=""|disabled=""[^>]*id="related-session-back"/, "退出期间返回按钮须置 disabled");
    assert.equal(subagentFromListHtml.includes('id="related-session-readonly-badge"'), false, "双端已移除只读子智能体徽章");
    assert.equal(subagentFromListHtml.includes("只读子智能体"), false, "双端已移除「只读子智能体」文案");

    assert.equal(typeof headerControls.resolveRelatedSessionBackAriaLabel, "function", "WorkspaceHeaderControls 须导出 resolveRelatedSessionBackAriaLabel");
    assert.equal(headerControls.resolveRelatedSessionBackAriaLabel({ kind: "subagent", returnsToSubagentList: true }), "返回子智能体列表");
    assert.equal(headerControls.resolveRelatedSessionBackAriaLabel({ kind: "subagent", returnsToSubagentList: false }), "返回主会话");
    assert.equal(headerControls.resolveRelatedSessionBackAriaLabel({ kind: "side" }), "返回主会话");

    const subagentWithModelHtml = renderToStaticMarkup(
      React.createElement(headerControls.RelatedSessionHeaderExtras, {
        state: { kind: "subagent", modelLabel: "gpt-6.2-sol", effortLabel: "极高", readOnly: true, onBack: () => {} },
      }),
    );
    assert.ok(subagentWithModelHtml.includes('id="related-session-model"'), "只读子智能体整页顶栏应继续展示模型与思考深度标签");
    assert.ok(subagentWithModelHtml.includes("gpt-6.2-sol"), "只读子智能体顶栏应显示模型名");
    assert.ok(subagentWithModelHtml.includes("思考深度 极高"), "只读子智能体顶栏应显示思考深度");

    const sideHtml = renderToStaticMarkup(
      React.createElement(headerControls.RelatedSessionHeaderExtras, {
        state: { kind: "side", modelLabel: "gpt-6.2-sol", effortLabel: "极高", onBack: () => {} },
      }),
    );
    assert.ok(sideHtml.includes('aria-label="返回主会话"'), "侧边/直连关联整页返回按钮 aria-label 须为「返回主会话」");
    assert.equal(sideHtml.includes('id="related-session-model"'), false, "侧边会话整页顶栏不得渲染模型与思考深度标签");
    assert.equal(sideHtml.includes("思考深度"), false, "侧边会话整页顶栏不得输出思考深度文案");
    // 对齐 6072e9be6 layout.css:75：#related-session-back 采用 text 变体、无边框、--control-menu-height（桌面 36 / 手机 44）与 --ui-control-pad-x（5~10px）
    assert.ok(sideHtml.includes('data-variant="text"'), "#related-session-back 须使用 variant='text'");
    assert.ok(sideHtml.includes("min-h-[var(--control-menu-height,36px)]"), "#related-session-back 须按 --control-menu-height 对齐基线高度");
    assert.ok(sideHtml.includes("px-[var(--ui-control-pad-x,10px)]"), "#related-session-back 须按 --ui-control-pad-x 对齐基线水平内边距");
    assert.equal(sideHtml.includes("h-7"), false, "#related-session-back 不得硬编码 h-7 (28px)");
    // 关联整页菜单与阅读器开关均隐藏时，WorkspaceSessionToolsTrigger 必须返回 null，避免空 div 触发 gap-2 把返回按钮推偏 8px
    const hiddenToolsHtml = renderToStaticMarkup(
      React.createElement(headerControls.WorkspaceSessionToolsTrigger, {
        state: { hidden: true },
        showReaderToggle: false,
        showEmptyTrigger: false,
      }),
    );
    assert.equal(hiddenToolsHtml, "", "WorkspaceSessionToolsTrigger 全隐藏时须返回 null，不得留下空 workspace-header-tools 占位 div");
    const rootAst = loadPhase4Ast("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx").program;
    const headingEls = findJsxOpenings(rootAst, el => getJsxClassTokens(el).has("session-tools-heading"));
    assert.ok(headingEls.length > 0, "WorkspaceRootApp 须渲染手机侧边创建整页顶栏 .session-tools-heading");
    const headingTokens = getJsxClassTokens(headingEls[0]);
    for (const tok of [
      "flex",
      "min-h-[48px]",
      "shrink-0",
      "items-center",
      "justify-between",
      "gap-[6px]",
      "border-b",
      "border-line",
      "py-[3px]",
      "pr-2",
      "pl-3",
    ]) {
      assert.equal(headingTokens.has(tok), true, `手机侧边创建整页顶栏须包含基线类名 ${tok}（features.css:838）`);
    }
    const rootBackBtns = findJsxOpenings(rootAst, el => getJsxClassTokens(el).has("session-tools-back"));
    assert.ok(rootBackBtns.length > 0, "WorkspaceRootApp 须渲染返回按钮 .session-tools-back");
    assert.equal(getJsxAttrString(rootBackBtns[0], "variant"), "text", "WorkspaceRootApp 返回按钮须使用 variant='text'");
    for (const tok of ["h-8", "min-h-8", "min-w-[48px]", "border-0", "px-[5px]"]) {
      assert.equal(getJsxClassTokens(rootBackBtns[0]).has(tok), true, `WorkspaceRootApp 返回按钮须包含类名 ${tok}`);
    }

    // 2) WorkspaceApp：关联整页挂载 .related-session-view / .related-session-readonly 并隐藏 #open-sidebar 与 #connection-state
    const renderWorkspaceShell = (threadId, relatedHeader) =>
      renderToStaticMarkup(
        React.createElement(workspaceAppMod.WorkspaceApp, {
          activeRoute: "sessions",
          navigation: { platform: "web", osPlatform: "windows", isSessionWindow: false },
          sidebar: { groups: [] },
          conversation: { pane: { capabilities: { canQuote: true }, threadId }, items: [] },
          connectionIndicator: { status: "online", rttMs: 12 },
          ...(relatedHeader ? { relatedHeader } : {}),
        }),
      );
    const relatedAppHtml = renderWorkspaceShell("sub-1", { kind: "subagent", readOnly: true, onBack: () => {} });
    assert.match(
      relatedAppHtml,
      /class="[^"]*\bworkspace\b[^"]*\brelated-session-view\b[^"]*\brelated-session-readonly\b/,
      "只读子智能体关联整页须在 .workspace 挂 related-session-view 与 related-session-readonly",
    );
    assert.equal(relatedAppHtml.includes('id="open-sidebar"'), false, "关联整页须隐藏 #open-sidebar");
    assert.equal(relatedAppHtml.includes('id="connection-state"'), false, "关联整页须隐藏 #connection-state");

    const sideAppHtml = renderWorkspaceShell("side-1", { kind: "side", onBack: () => {} });
    assert.match(sideAppHtml, /class="[^"]*\bworkspace\b[^"]*\brelated-session-view\b/, "侧边会话整页须挂 related-session-view");
    assert.equal(sideAppHtml.includes("related-session-readonly"), false, "侧边会话整页不得挂 related-session-readonly");
    assert.equal(sideAppHtml.includes('id="open-sidebar"'), false, "侧边会话整页须隐藏 #open-sidebar");
    assert.equal(sideAppHtml.includes('id="connection-state"'), false, "侧边会话整页须隐藏 #connection-state");

    const normalAppHtml = renderWorkspaceShell("main-1");
    assert.equal(normalAppHtml.includes("related-session-view"), false);
    assert.ok(normalAppHtml.includes('id="open-sidebar"'), "非关联主会话须正常渲染 #open-sidebar");
    assert.ok(normalAppHtml.includes('id="connection-state"'), "非关联主会话须正常渲染 #connection-state");

    // 3) MobileReaderOverlay：单层直接打开子智能体/侧边会话返回主会话，双层从子智能体列表进入返回子智能体列表
    const singleSubagentHtml = renderToStaticMarkup(
      React.createElement(mobileOverlay.MobileReaderOverlay, {
        open: true,
        scopeKey: "main-1",
        activeTab: { id: "tab-sub", kind: "subagent", title: "子代理" },
        parentListTab: null,
        onBack: () => {},
        renderTab: () => null,
        renderHtmlPreview: () => null,
      }),
    );
    assert.ok(singleSubagentHtml.includes('aria-label="返回主会话"'), "手机单层直达只读子智能体整页返回按钮 aria-label 须为「返回主会话」");
    const mobileBackTag = singleSubagentHtml.match(/<button\b[^>]*class="[^"]*\bsession-tools-back\b[^"]*"[^>]*>/)?.[0] ?? "";
    assert.ok(mobileBackTag, "MobileReaderOverlay 渲染 DOM 须包含 .session-tools-back 返回按钮");
    assert.ok(mobileBackTag.includes('data-variant="text"'), "MobileReaderOverlay 返回按钮须使用 variant='text'");
    const mobileBackClasses = new Set((mobileBackTag.match(/class="([^"]*)"/)?.[1] ?? "").split(/\s+/));
    for (const tok of ["h-8", "min-h-8", "min-w-[48px]", "border-0", "px-[5px]"]) {
      assert.equal(mobileBackClasses.has(tok), true, `MobileReaderOverlay 返回按钮 DOM 须包含类名 ${tok}`);
    }

    const singleSideHtml = renderToStaticMarkup(
      React.createElement(mobileOverlay.MobileReaderOverlay, {
        open: true,
        scopeKey: "main-1",
        activeTab: { id: "tab-side", kind: "side", title: "侧边会话" },
        parentListTab: null,
        onBack: () => {},
        renderTab: () => null,
        renderHtmlPreview: () => null,
      }),
    );
    assert.ok(singleSideHtml.includes('aria-label="返回主会话"'), "手机单层侧边会话整页返回按钮 aria-label 须为「返回主会话」");

    const detailFromSubagentListHtml = renderToStaticMarkup(
      React.createElement(mobileOverlay.MobileReaderOverlay, {
        open: true,
        scopeKey: "main-1",
        activeTab: { id: "tab-sub", kind: "subagent", title: "子代理" },
        parentListTab: { id: "tab-list", kind: "subagents", title: "子智能体" },
        backPending: true,
        onBack: () => {},
        renderTab: () => null,
        renderHtmlPreview: () => null,
      }),
    );
    assert.ok(
      detailFromSubagentListHtml.includes('aria-label="返回子智能体列表"'),
      "手机从子智能体列表进入子智能体详情返回按钮 aria-label 须为「返回子智能体列表」",
    );
  });
});

/* ---------- LPK-p0-pane-runtime-01 行为恢复测试（LP-0731 / LP-0735 / LP-0836） ---------- */

// 旧用例对照：ref/scripts/harness-ui-state/03-files-subagents-filters.case.mjs:1306 & ref/assets/harness/features/sidebar/actions.js:596-607
test("[LP-0731] openWorkspaceThreadWindow 校验合法会话 ID、非桌面端静默忽略与失败兜底提示「无法打开独立窗口」", async () => {
  const runtimeSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  await withShellBodySsrServer(async server => {
    const runtimeMod = await server.ssrLoadModule("/src/workspace/runtime/useWorkspaceRuntime.ts");
    assert.equal(typeof runtimeMod.openWorkspaceThreadWindow, "function", "useWorkspaceRuntime 须导出 openWorkspaceThreadWindow");

    const opened = [];
    const notices = [];
    const client = { open: async id => opened.push(id) };

    // 合法会话 ID（桌面端）
    const ok = await runtimeMod.openWorkspaceThreadWindow("thread-a", {
      isDesktopClient: true,
      client,
      onNotice: (msg, isError) => notices.push({ msg, isError }),
    });
    assert.equal(ok, true, "合法会话 ID 在桌面端应成功打开独立窗口");
    assert.deepEqual(opened, ["thread-a"]);
    assert.deepEqual(notices, []);

    // 非桌面端（远程 PC / 手机 / Android）静默返回
    const nonDesktop = await runtimeMod.openWorkspaceThreadWindow("thread-a", {
      isDesktopClient: false,
      client,
      onNotice: (msg, isError) => notices.push({ msg, isError }),
    });
    assert.equal(nonDesktop, false, "非桌面端不得调用独立窗口桥");
    assert.deepEqual(opened, ["thread-a"]);

    // 非法会话 ID（空串、路径穿越、空格、超 120 字符）拦截
    for (const badId of ["", "../escape", "bad id", "x".repeat(121), null]) {
      const res = await runtimeMod.openWorkspaceThreadWindow(badId, {
        isDesktopClient: true,
        client,
        onNotice: (msg, isError) => notices.push({ msg, isError }),
      });
      assert.equal(res, false, `非法会话 ID(${String(badId)})不得调用独立窗口桥`);
    }
    assert.deepEqual(opened, ["thread-a"]);
    assert.deepEqual(notices, []);

    // 失败带自定义错误消息与空消息兜底文案「无法打开独立窗口」
    await runtimeMod.openWorkspaceThreadWindow("thread-a", {
      isDesktopClient: true,
      client: {
        open: async () => {
          throw new Error("窗口句柄失效");
        },
      },
      onNotice: (msg, isError) => notices.push({ msg, isError }),
    });
    await runtimeMod.openWorkspaceThreadWindow("thread-a", {
      isDesktopClient: true,
      client: {
        open: async () => {
          throw new Error("");
        },
      },
      onNotice: (msg, isError) => notices.push({ msg, isError }),
    });
    assert.deepEqual(notices, [
      { msg: "窗口句柄失效", isError: true },
      { msg: "无法打开独立窗口", isError: true },
    ]);
    assert.match(
      runtimeSrc,
      /openThreadInWindow\s*:\s*async[\s\S]{0,160}openWorkspaceThreadWindow\s*\(/,
      "nativeActions.openThreadInWindow 须委托 openWorkspaceThreadWindow",
    );
  });
});

// 旧行为对照：ref/assets/harness/features/sidebar/list.js:92-108
test("[LP-0735] useWorkspaceRuntime getActiveThreadState 透传 creating/active/busy（含 selectionController 与 hasInFlightRead）守护 reconcileSelectedThread", async () => {
  const runtimeSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  const convCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const sidebarCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const threadLiveMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const sessionMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");

  await withShellBodySsrServer(async server => {
    const runtimeMod = await server.ssrLoadModule("/src/workspace/runtime/useWorkspaceRuntime.ts");
    assert.equal(typeof runtimeMod.resolveActiveThreadReconcileState, "function", "useWorkspaceRuntime 须导出 resolveActiveThreadReconcileState");

    const agyId = "antigravity-lp0735-session";
    const live = threadLiveMod.createThreadLiveStore();
    const receipt = receiptMod.createReceiptStore();
    const sbStore = createSidebarStore();
    const sessStore = sessionMod.useSessionStore;
    sessStore.getState().syncFromCoreState({ deviceId: "dev-735", selectedThreadId: agyId });
    live.getState().ingestThreadMeta(agyId, { id: agyId, externalWriter: false, status: { type: "idle" }, updatedAt: 1000 });

    let releaseRead = null;
    const conv = convCtrlMod.createConversationController({
      paneId: "main-pane",
      paneKind: "main",
      initialThreadId: agyId,
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sbStore,
      sessionStore: sessStore,
      transport: {
        requestJson: (_apiPath, _body, opts) =>
          new Promise((resolve, reject) => {
            if (opts?.signal?.aborted) {
              reject(opts.signal.reason);
              return;
            }
            opts?.signal?.addEventListener("abort", () => reject(opts.signal.reason), { once: true });
            releaseRead = () => resolve({ thread: { id: agyId, status: { type: "idle" } }, data: [] });
          }),
        randomId: () => "id-735",
        isReadOnly: () => false,
      },
    });
    assert.equal(typeof conv.hasInFlightRead, "function", "ConversationController 须提供 hasInFlightRead");

    let creating = false;
    let selectionInFlight = false;
    let reloads = 0;
    const diagnostics = [];
    const sidebarCtrl = sidebarCtrlMod.createSidebarController({
      transport: { request: async () => ({ recent: [], projects: [], pinnedThreads: [] }), getDeviceId: () => "dev-735" },
      sidebarStore: sbStore,
      sessionStore: sessStore,
      threadLiveStore: live,
      receiptStore: receipt,
      getActiveThreadState: () =>
        runtimeMod.resolveActiveThreadReconcileState({
          selectedId: agyId,
          slice: live.getState().byThreadId[agyId],
          creating,
          selectionInFlight,
          conversationInFlightRead: conv.hasInFlightRead(),
          mainPaneInFlightRead: false,
        }),
      onReloadSelectedThread: () => {
        reloads += 1;
      },
      recordDiagnostic: (name, fields) => diagnostics.push({ name, fields }),
    });

    const mkSnap = updatedAt => ({
      recent: [{ id: agyId, externalWriter: false, updatedAt }],
      projects: [],
      pinnedThreads: [],
    });

    // 首次建立基线
    sidebarCtrl.reconcileSelectedThread(mkSnap(1000));
    assert.equal(reloads, 0);

    // 1) creating=true 时不得触发 reconcile 重载
    creating = true;
    const creatingCtx = runtimeMod.resolveActiveThreadReconcileState({
      selectedId: agyId,
      slice: live.getState().byThreadId[agyId],
      creating: true,
      selectionInFlight: false,
      conversationInFlightRead: false,
      mainPaneInFlightRead: false,
    });
    assert.equal(creatingCtx?.creating, true, "creating=true 须透传给 reconcileSelectedThread");
    assert.equal(sidebarCtrl.reconcileSelectedThread(mkSnap(2000)), null, "新建态不得重载旧选中会话");
    assert.equal(reloads, 0);
    creating = false;

    // 2) 在途读取（hasInFlightRead=true）时 busy=true 抑制重载
    const readP = conv.reloadThread(agyId);
    assert.equal(conv.hasInFlightRead(), true, "reloadThread 在途时 hasInFlightRead 应为 true");
    const busyCtx = runtimeMod.resolveActiveThreadReconcileState({
      selectedId: agyId,
      slice: live.getState().byThreadId[agyId],
      creating: false,
      selectionInFlight: false,
      conversationInFlightRead: conv.hasInFlightRead(),
      mainPaneInFlightRead: false,
    });
    assert.equal(busyCtx?.busy, true, "在途读取时 busy 须为 true");
    sidebarCtrl.reconcileSelectedThread(mkSnap(2000));
    assert.equal(reloads, 0, "busy=true 期间不得触发重复重载");
    releaseRead?.();
    conv.abortDisplayReads("测试结束");
    await readP.catch(() => {});

    // 3) selectionInFlight=true 时 busy=true 同样抑制重载
    selectionInFlight = true;
    sidebarCtrl.reconcileSelectedThread(mkSnap(3000));
    assert.equal(reloads, 0, "selectionController 切会话在途期间不得触发 reconcile 重载");
    selectionInFlight = false;

    // 4) 空闲非创建非忙碌时 AGY 外部更新触发内容重载并写诊断日志
    sidebarCtrl.reconcileSelectedThread(mkSnap(4000));
    assert.equal(reloads, 1, "空闲非忙碌时 AGY updatedAt 推进须触发静默重读");
    assert.ok(
      diagnostics.some(d => d.name === "sidebar.reconcileSelectedThread"),
      "重载须记录 sidebar.reconcileSelectedThread 诊断",
    );

    // 5) 生产总装接线校验
    assert.match(runtimeSrc, /resolveActiveThreadReconcileState\s*\(/, "useWorkspaceRuntime.ts getActiveThreadState 须接入 resolveActiveThreadReconcileState");
    assert.match(runtimeSrc, /hasInFlightRead\s*\(\)/, "useWorkspaceRuntime.ts getActiveThreadState 须传入 hasInFlightRead()");
    conv.dispose();
  });
});

// 旧用例对照：ref/scripts/harness-ui-state/03-files-subagents-filters.case.mjs:1377 & 19-scroll-install-focus-catalog.case.mjs:2851-2867
test("[LP-0836] openWorkspacePreviewWindow 经 normalizeWorkspacePreview 前置校验、错误提示与 MutationObserver 持续同步主题字号", async () => {
  const runtimeSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  await withShellBodySsrServer(async server => {
    const runtimeMod = await server.ssrLoadModule("/src/workspace/runtime/useWorkspaceRuntime.ts");
    assert.equal(typeof runtimeMod.openWorkspacePreviewWindow, "function", "useWorkspaceRuntime 须导出 openWorkspacePreviewWindow");

    const restorePreviewGlobals = saveGlobalProps("document", "localStorage", "getComputedStyle", "MutationObserver");

    const storage = new Map();
    let currentTheme = "dark";
    let currentFontSize = "14px";
    const observedCalls = [];
    let observerCallback = null;
    class FakeMutationObserver {
      constructor(cb) {
        observerCallback = cb;
      }
      observe(target, opts) {
        observedCalls.push({ target, opts });
      }
      disconnect() {}
    }

    const fakeRoot = {
      dataset: {
        get theme() {
          return currentTheme;
        },
        set theme(v) {
          currentTheme = v;
        },
      },
      style: {},
    };

    globalThis.document = { documentElement: fakeRoot };
    globalThis.localStorage = {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    };
    globalThis.getComputedStyle = () => ({
      getPropertyValue: prop => (prop === "--font-size" ? currentFontSize : prop === "--bg" ? (currentTheme === "dark" ? "#222222" : "#ffffff") : "#123456"),
    });
    globalThis.MutationObserver = FakeMutationObserver;

    try {
      runtimeMod.resetPreviewAppearanceObserverForTest?.();
      const previews = [];
      const notices = [];
      const client = { openPreview: async target => previews.push(target) };

      // 1) 非桌面端静默忽略，不弹错也不调用原生桥（对照 03-files-subagents-filters.case.mjs:1377-1380）
      const nonDesktop = await runtimeMod.openWorkspacePreviewWindow(
        { kind: "change", path: "src/main.rs", repository: "nested", section: "staged", threadId: "thread-a" },
        { isDesktopClient: false, client, onNotice: (msg, isError) => notices.push({ msg, isError }) },
      );
      assert.equal(nonDesktop, false);
      assert.deepEqual(previews, []);
      assert.deepEqual(notices, []);

      // 2) 非法目标前置校验拦下并提示「文件预览目标无效。」
      for (const badTarget of [
        { kind: "file", path: "README.md" },
        { kind: "file", path: "README.md", threadId: "t1", projectId: "p1" },
        { kind: "change", path: "src/main.rs", repository: "../.git", section: "staged", threadId: "t1" },
        { kind: "file", path: "README.md", threadId: "t1", section: "staged" },
      ]) {
        const res = await runtimeMod.openWorkspacePreviewWindow(badTarget, {
          isDesktopClient: true,
          client,
          onNotice: (msg, isError) => notices.push({ msg, isError }),
        });
        assert.equal(res, false, "非法预览目标不得发往原生桥");
      }
      assert.deepEqual(previews, []);
      assert.equal(notices.length, 4);
      assert.ok(
        notices.every(n => n.msg === "文件预览目标无效。" && n.isError === true),
        `非法目标须统一提示「文件预览目标无效。」，实际: ${JSON.stringify(notices)}`,
      );

      // 3) 合法 file / change 目标通过归一化发往原生桥，写入 elves-preview-appearance 并挂 MutationObserver 持续同步主题与字号
      notices.length = 0;
      const okFile = await runtimeMod.openWorkspacePreviewWindow(
        { kind: "file", path: "README.md", threadId: "t1" },
        { isDesktopClient: true, client, onNotice: (msg, isError) => notices.push({ msg, isError }) },
      );
      const okChange = await runtimeMod.openWorkspacePreviewWindow(
        { kind: "change", path: "src/main.rs", repository: "nested", section: "staged", threadId: "thread-a" },
        { isDesktopClient: true, client, onNotice: (msg, isError) => notices.push({ msg, isError }) },
      );
      assert.equal(okFile, true);
      assert.equal(okChange, true);
      assert.deepEqual(previews, [
        { kind: "file", path: "README.md", threadId: "t1" },
        { kind: "change", path: "src/main.rs", threadId: "thread-a", section: "staged", repository: "nested" },
      ]);
      const snap1 = JSON.parse(storage.get("elves-preview-appearance") || "null");
      assert.equal(snap1?.theme, "dark");
      assert.equal(snap1?.values?.["font-size"], "14px");
      assert.equal(observedCalls.length, 1, "首次打开预览窗须注册单次 MutationObserver 持续监听");
      assert.deepEqual(observedCalls[0].opts, { attributes: true, attributeFilter: ["style", "data-theme"] });

      // 切换主题与字号后触发 MutationObserver，预览外观快照实时同步更新
      currentTheme = "light";
      currentFontSize = "16px";
      observerCallback?.([]);
      const snap2 = JSON.parse(storage.get("elves-preview-appearance") || "null");
      assert.equal(snap2?.theme, "light", "主窗切换主题后 MutationObserver 须实时同步至 elves-preview-appearance");
      assert.equal(snap2?.values?.["font-size"], "16px", "主窗调整字号后 MutationObserver 须实时同步至 elves-preview-appearance");

      // 4) 原生桥抛空异常时兜底文案「无法打开文件预览窗口。」
      await runtimeMod.openWorkspacePreviewWindow(
        { kind: "file", path: "README.md", threadId: "t1" },
        {
          isDesktopClient: true,
          client: {
            openPreview: async () => {
              throw new Error("");
            },
          },
          onNotice: (msg, isError) => notices.push({ msg, isError }),
        },
      );
      assert.deepEqual(notices, [{ msg: "无法打开文件预览窗口。", isError: true }]);
      assert.match(
        runtimeSrc,
        /openPreviewInWindow\s*:\s*async[\s\S]{0,160}openWorkspacePreviewWindow\s*\(/,
        "nativeActions.openPreviewInWindow 须委托 openWorkspacePreviewWindow",
      );
    } finally {
      runtimeMod.resetPreviewAppearanceObserverForTest?.();
      restorePreviewGlobals();
    }
  });
});

test("[LP-0599] Goal 草稿恢复判等忽略 quotes[].id 与 goalMode 归一化，且恢复写回保留 scheduledAtMs / queueInsertBeforeIds / permissionMode / permissionBackend", async () => {
  await withShellBodySsrServer(async server => {
    const modelHelpers = await server.ssrLoadModule("/src/workspace/conversation/composerModelHelpers.ts");
    const a = {
      text: "LPV_GOAL_599",
      fileMentions: [],
      skills: [],
      inlineQuotes: [],
      quotes: [{ id: "q-cur-599", text: "引用正文599", label: "引用1" }],
      attachments: [],
      goalMode: true,
      scheduledAtMs: 1800000000000,
      queueInsertBeforeIds: ["qmsg-599"],
    };
    const b = {
      ...a,
      goalMode: "auto",
      quotes: [{ id: "q-rec-599", text: "引用正文599", label: "引用1" }],
    };
    assert.equal(modelHelpers.areDraftContentsEqual(a, b), true, "LP-0599：语义相同仅 quotes[].id 不同时 areDraftContentsEqual 必须返回 true，不误报草稿冲突");
    const rootAst = loadPhase4Ast("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx").program;
    let restoreNextDraftInit = null;
    walkAst(rootAst, node => {
      if (!restoreNextDraftInit && node.type === "Property" && node.key?.name === "onRestoreDraft") {
        restoreNextDraftInit = getVarInit(node.value, "nextDraft");
      }
    });
    assert.ok(restoreNextDraftInit && restoreNextDraftInit.type === "ObjectExpression", "LP-0599：onRestoreDraft 须构造 nextDraft 对象");
    const hasDraftField = fieldName =>
      (restoreNextDraftInit.properties ?? []).some(prop => {
        if (prop.type === "Property" && !prop.computed && (prop.key?.name === fieldName || prop.key?.value === fieldName)) return true;
        if (prop.type === "SpreadElement") {
          const unwrapped = unwrapTsExpr(prop.argument);
          if (unwrapped?.type === "ConditionalExpression") return Boolean(getObjectProp(unwrapped.consequent, fieldName));
        }
        return false;
      });
    assert.equal(hasDraftField("scheduledAtMs"), true, "LP-0599：onRestoreDraft 须保留 record.draft.scheduledAtMs");
    assert.equal(hasDraftField("queueInsertBeforeIds"), true, "LP-0599：onRestoreDraft 须保留 record.draft.queueInsertBeforeIds");
    assert.equal(hasDraftField("permissionMode"), true, "LP-0599：onRestoreDraft 须保留 record.draft.permissionMode");
    assert.equal(hasDraftField("permissionBackend"), true, "LP-0599：onRestoreDraft 须保留 record.draft.permissionBackend");
  });
});

test("侧栏右键菜单定位回归：最近视图统一接入长按手势控制器与行内相对偏移刷新/滚动跟随", async () => {
  const { importWorkspaceModule } = await import("./workspace-ts-test-loader.mjs");
  const anchorMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/sidebarContextMenuAnchor.ts");

  // 1) 行内相对偏移纯几何评估：保持原位、随列表重排/滚动平移、滚出侧栏可视区或行移除时自动关闭
  const baseRow = { left: 12, top: 140, right: 268, bottom: 188, width: 256, height: 48 };
  const scroller = { left: 0, top: 96, right: 280, bottom: 720, width: 280, height: 624 };
  const pointerSnap = {
    kind: "thread",
    targetId: "t-anchor-1",
    rowKey: "priority:t-anchor-1",
    hadInitialDom: true,
    initialPoint: { x: 92, y: 162 },
    hasRowOffset: true,
    offsetX: 92 - baseRow.left,
    offsetY: 162 - baseRow.top,
    offsetFromRight: 92 - baseRow.right,
    alignRightEdge: false,
  };

  assert.deepEqual(
    anchorMod.evaluateSidebarMenuRowAnchor({
      snapshot: pointerSnap,
      rowRect: baseRow,
      scrollerRect: scroller,
      currentPoint: { x: 92, y: 162 },
    }),
    { action: "keep" },
  );

  // 列表上方插入新会话使目标行下移 49px：保留同一弹层并按行内相对偏移重算 point
  assert.deepEqual(
    anchorMod.evaluateSidebarMenuRowAnchor({
      snapshot: pointerSnap,
      rowRect: { ...baseRow, top: 189, bottom: 237 },
      scrollerRect: scroller,
      currentPoint: { x: 92, y: 162 },
    }),
    { action: "move", point: { x: 92, y: 211 } },
  );

  // 点击行尾「…」按钮（alignRightEdge: true）后拖拽拉宽侧栏 40px：水平坐标随行右缘同步平移
  const buttonSnap = {
    ...pointerSnap,
    initialPoint: { x: 266, y: 182 },
    offsetX: 266 - baseRow.left,
    offsetY: 182 - baseRow.top,
    offsetFromRight: -2,
    alignRightEdge: true,
  };
  assert.deepEqual(
    anchorMod.evaluateSidebarMenuRowAnchor({
      snapshot: buttonSnap,
      rowRect: { ...baseRow, right: 308, width: 296 },
      scrollerRect: { ...scroller, right: 320, width: 320 },
      currentPoint: { x: 266, y: 182 },
    }),
    { action: "move", point: { x: 306, y: 182 } },
  );

  // 目标行滚出 .sidebar-content 顶边或底边、或刷新后从 DOM 消失时必须立即关闭菜单
  assert.deepEqual(
    anchorMod.evaluateSidebarMenuRowAnchor({
      snapshot: pointerSnap,
      rowRect: { ...baseRow, top: 44, bottom: 92 },
      scrollerRect: scroller,
      currentPoint: { x: 92, y: 162 },
    }),
    { action: "close" },
  );
  assert.deepEqual(
    anchorMod.evaluateSidebarMenuRowAnchor({
      snapshot: pointerSnap,
      rowRect: null,
      scrollerRect: scroller,
      currentPoint: { x: 92, y: 162 },
    }),
    { action: "close" },
  );

  // 2) 最近视图 SidebarRecentView 与 WorkspaceSidebar 长按手势和 rowKey 接线一致性守卫
  const recentSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/SidebarRecentView.tsx"), "utf8");
  const sidebarSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  assert.match(recentSrc, /data-sidebar-row-key=\{rowKey\}/, "最近视图会话行须挂载 data-sidebar-row-key 供行内偏移重算与长按衔接");
  assert.match(recentSrc, /onRowContextMenu\(event,\s*openMenuAt,\s*rowKey\)/, "最近视图 onContextMenu 须统一经过 onRowContextMenu 手势控制器");
  assert.match(sidebarSrc, /onRowContextMenu=\{handleRowContextMenu\}/, "WorkspaceSidebar 须向 SidebarRecentView 注入 handleRowContextMenu");
  assert.match(sidebarSrc, /useSidebarContextMenuAnchorSync\(/, "WorkspaceSidebar 须挂载侧栏右键菜单锚点跟随与越界关闭同步器");
});

test("全局 Tooltip 原生 title 抑制回归：@elves/ui Tooltip 底座统一剥离/恢复子树 title，顶栏 #connection-state 不挂冗余 title", async () => {
  await withShellBodySsrServer(async server => {
    const uiMod = await server.ssrLoadModule("@elves/ui");
    assert.equal(typeof uiMod.suppressNativeTitlesInSubtree, "function", "@elves/ui 须导出 suppressNativeTitlesInSubtree");
    assert.equal(typeof uiMod.restoreSuppressedNativeTitles, "function", "@elves/ui 须导出 restoreSuppressedNativeTitles");

    const makeFakeNode = initialTitle => {
      const attrs = new Map(initialTitle !== undefined ? [["title", initialTitle]] : []);
      const children = [];
      return {
        children,
        hasAttribute: k => attrs.has(k),
        getAttribute: k => attrs.get(k) ?? null,
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: k => attrs.delete(k),
        querySelectorAll: selector => (selector === "[title]" ? children.filter(c => c.hasAttribute("title")) : []),
      };
    };

    const root = makeFakeNode("顶栏主按钮提示");
    const innerBtn = makeFakeNode("内嵌操作按钮提示");
    root.children.push(innerBtn);
    const records = new Map();

    // 1) 悬停进入：根节点与后代 [title] 节点同步剥离 title，防止浏览器/WebView2 弹出第二个系统级气泡
    uiMod.suppressNativeTitlesInSubtree(root, records);
    assert.equal(root.hasAttribute("title"), false);
    assert.equal(innerBtn.hasAttribute("title"), false);

    // 2) 悬停期间子组件重渲染更新了状态 title：再次抑制时同步捕获最新文案并继续保持 DOM 无 title
    innerBtn.setAttribute("title", "内嵌操作按钮新状态");
    uiMod.suppressNativeTitlesInSubtree(root, records);
    assert.equal(innerBtn.hasAttribute("title"), false);

    // 3) 离开/收起后恢复最新文案，不回退到旧状态
    uiMod.restoreSuppressedNativeTitles(records);
    assert.equal(root.getAttribute("title"), "顶栏主按钮提示");
    assert.equal(innerBtn.getAttribute("title"), "内嵌操作按钮新状态");
    assert.equal(records.size, 0);
  });

  const tooltipSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Tooltip.tsx"), "utf8");
  const headerSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceHeaderControls.tsx"), "utf8");
  assert.match(tooltipSrc, /useTooltipNativeTitleSuppression\(/, "Tooltip hover 分支须统一接入 useTooltipNativeTitleSuppression");
  assert.doesNotMatch(
    headerSrc,
    /id="connection-state"[\s\S]{0,260}title=\{connectionRttDescription\}/,
    "#connection-state 已包裹 Tooltip 与 aria-label，不得再挂载冗余静态 title",
  );
});

// 必须置于文件末尾（所有顶层 await 与 test() 之后），防止 --test-name-pattern 过滤时提前触发关闭钩子。
test.after(async () => {
  sharedShellSsrPromise = null;
  await sharedShellSsrLoader.closeSsr();
});
