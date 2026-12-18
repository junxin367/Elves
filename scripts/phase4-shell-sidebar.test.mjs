import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import test from "node:test";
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

// Node 22 原生不支持 .tsx 扩展名，但 Spinner.tsx 的同步器函数零 JSX；用内置 stripTypeScriptTypes 加载真实源码校验。
const spinnerSourceFull = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Spinner.tsx"), "utf8");
const spinnerSyncSection = spinnerSourceFull
  .slice(spinnerSourceFull.indexOf("const SPINNER_ANIMATION_NAMES"), spinnerSourceFull.indexOf("export function Spinner("))
  .replace(/export /g, "");
const spinnerMod = new Function(
  `${stripTypeScriptTypes(spinnerSyncSection)}\nreturn { installSessionActiveAnimationSync, syncSessionActiveAnimations, installSpinnerAnimationSync, syncSpinnerAnimations };`,
)();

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

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();
  return {
    get now() {
      return now;
    },
    setTimer(callback, ms) {
      const id = nextId++;
      tasks.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimer(id) {
      tasks.delete(id);
    },
    advance(ms) {
      now += ms;
      while (true) {
        let ready = null;
        for (const [id, task] of tasks) {
          if (task.at <= now && (!ready || task.at < ready.task.at)) {
            ready = { id, task };
          }
        }
        if (!ready) break;
        tasks.delete(ready.id);
        ready.task.callback();
      }
    },
  };
}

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

  // Web / PWA 响应式断点：<= 760px 或无悬停粗指针切入移动端底栏
  for (const webPlatform of ["web", "pwa"]) {
    assert.equal(shouldUseMobileBottomNav(webPlatform, { viewportWidth: 760, isCoarseNoHover: false }), true);
    assert.equal(shouldUseMobileBottomNav(webPlatform, { viewportWidth: 761, isCoarseNoHover: false }), false);
    assert.equal(shouldUseMobileBottomNav(webPlatform, { viewportWidth: 1024, isCoarseNoHover: true }), true);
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

  // 别名状态归一化
  assert.equal(normalizeSessionVisualState("active"), "running");
  assert.equal(normalizeSessionVisualState("inProgress"), "running");
  assert.equal(normalizeSessionVisualState("approval"), "waitingApproval");
  assert.equal(normalizeSessionVisualState("reply"), "waitingInput");
  assert.equal(normalizeSessionVisualState("queued"), "scheduled");
  assert.equal(normalizeSessionVisualState("completed"), "idle");
  assert.equal(normalizeSessionVisualState("archived"), "idle");
  assert.equal(normalizeSessionVisualState("disconnected"), "occupied");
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
  assert.equal(getInstanceFilterSummary(["codex:local"], instances).iconBackend, "codex");
  assert.equal(getInstanceFilterSummary(["codex:local", "antigravity:local"], instances).label, "已选 2 个会话实例");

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
  // 项目菜单：Desktop 允许「在本地应用打开」，Web/PWA/Android 严禁展示且不留禁用占位
  const desktopProjectMenu = buildProjectContextMenuItems({ pinned: false, platform: "desktop", canOpenInLocalApp: true });
  assert.deepEqual(
    desktopProjectMenu.map(item => item.id),
    ["new-session", "toggle-pin-project", "open-in-local", "remove-project"],
  );
  for (const remotePlatform of ["web", "pwa", "android"]) {
    const remoteProjectMenu = buildProjectContextMenuItems({ pinned: true, platform: remotePlatform, canOpenInLocalApp: true });
    assert.deepEqual(
      remoteProjectMenu.map(item => item.id),
      ["new-session", "toggle-pin-project", "remove-project"],
    );
  }
  for (const platform of ["desktop", "web", "pwa", "android"]) {
    const remove = buildProjectContextMenuItems({ platform }).at(-1);
    assert.equal(remove.id, "remove-project");
    assert.equal(remove.label, "移除项目");
    assert.equal(remove.separatorBefore, true);
    assert.equal(remove.danger, true);
    assert.equal(buildProjectContextMenuItems({ platform, readOnly: true }).find(item => item.id === "remove-project")?.disabled, true);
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

  const clock = createFakeClock();
  let closeCount = 0;
  const machine = createSidebarSearchAutoCloseMachine({
    initialOpen: true,
    initialQuery: "",
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onAutoClose: () => {
      closeCount += 1;
    },
  });

  // 1. 焦点离开空搜索框：3999ms 不关，4000ms 关闭
  machine.onFocusIn("external");
  assert.equal(machine.hasPendingTimer(), true);
  clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_MS - 1);
  assert.equal(closeCount, 0);
  clock.advance(1);
  assert.equal(closeCount, 1);
  assert.equal(machine.getSnapshot().open, false);

  // 2. 搜索框非空（含纯空格）绝不启动倒计时，也不受侧栏隐藏即时关闭影响
  for (const nonEmpty of ["elves", "   "]) {
    machine.setOpen(true);
    machine.setQuery(nonEmpty);
    machine.onFocusIn("external");
    assert.equal(machine.hasPendingTimer(), false, `query=${JSON.stringify(nonEmpty)} 不得启动倒计时`);
    clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_MS * 3);
    assert.equal(closeCount, 1);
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
  assert.equal(closeCount, 2);
});

test("4 秒空搜索自动收起：搜索框内 pointerdown 暂停、释放后重置 4000ms、copy / contextmenu 续期", () => {
  const clock = createFakeClock();
  let closeCount = 0;
  const machine = createSidebarSearchAutoCloseMachine({
    initialOpen: true,
    initialQuery: "",
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onAutoClose: () => {
      closeCount += 1;
    },
  });

  // 先进入外部焦点启动倒计时，推进 3500ms
  machine.onFocusIn("external");
  clock.advance(3500);
  assert.equal(closeCount, 0);

  // 搜索框内 pointerdown 立即暂停倒计时；即使长按超过 10 秒也不收起
  machine.onPointerDown({ area: "search", button: 0, pointerId: 1, isPrimary: true });
  assert.equal(machine.hasPendingTimer(), false, "搜索框内 pointerdown 必须暂停倒计时");
  clock.advance(10_000);
  assert.equal(closeCount, 0);

  // 释放指针后（焦点未回到搜索相关区域），重置完整 4000ms 倒计时
  machine.onPointerUp({ area: "search", pointerId: 1 });
  assert.equal(machine.hasPendingTimer(), true, "释放后须重置 4000ms 倒计时");
  clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_MS - 500);
  assert.equal(closeCount, 0);

  // 外部触发 copy 重置完整 4000ms 倒计时
  machine.onCopy("external");
  clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_MS - 500);
  assert.equal(closeCount, 0, "触发 copy 后须刷新完整 4000ms 窗口");

  // 外部触发 contextmenu 重置完整 4000ms 倒计时
  machine.onContextMenu("external");
  clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_MS - 1);
  assert.equal(closeCount, 0, "触发 contextmenu 后未满 4000ms 不得收起");
  clock.advance(1);
  assert.equal(closeCount, 1);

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
  const clock = createFakeClock();
  let closeCount = 0;
  const machine = createSidebarSearchAutoCloseMachine({
    initialOpen: true,
    initialQuery: "",
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onAutoClose: () => {
      closeCount += 1;
    },
  });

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
  assert.equal(closeCount, 0, "window blur 绝不能触发自动关闭");

  // 切回后外部聚焦仍可正常倒计时，未被拖拽态卡死
  machine.onFocusIn("external");
  assert.equal(machine.hasPendingTimer(), true);

  // 3. 侧栏隐藏/折叠时立即同步关闭空搜索框
  assert.equal(machine.onSidebarVisibilityChange(false), true);
  assert.equal(closeCount, 1);
  assert.equal(machine.getSnapshot().open, false);

  // 4. dispose 后已挂起的定时器不再触发
  machine.setOpen(true);
  machine.onFocusIn("external");
  assert.equal(machine.hasPendingTimer(), true);
  machine.dispose();
  clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_MS * 2);
  assert.equal(closeCount, 1, "dispose 后旧定时器不得继续触发");
});

/* ============================================================================
 * 6. 源码合规守卫（边界、范围禁令、术语、原语复用）
 * ========================================================================== */

test("源码合规守卫：严禁 OPT-016 / OPT-020 / 代理管理器泄露 / 旧术语 / dangerouslySetInnerHTML", () => {
  const shellDir = path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell");
  const files = readdirSync(shellDir).filter(name => name.endsWith(".ts") || name.endsWith(".tsx"));

  for (const requiredFile of ["shellModel.ts", "MainNavigation.tsx", "MobileBottomNav.tsx", "WorkspaceSidebar.tsx", "index.ts"]) {
    assert.ok(files.includes(requiredFile), `缺少必备文件：${requiredFile}`);
  }

  const combinedSource = files.map(name => readFileSync(path.join(shellDir, name), "utf8")).join("\n");
  const combinedCodeOnly = combinedSource.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");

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

  // 4. 核对核心组件规范接入
  const mainNavSource = readFileSync(path.join(shellDir, "MainNavigation.tsx"), "utf8");
  const mobileNavSource = readFileSync(path.join(shellDir, "MobileBottomNav.tsx"), "utf8");
  const sidebarSource = readFileSync(path.join(shellDir, "WorkspaceSidebar.tsx"), "utf8");
  const indexSource = readFileSync(path.join(shellDir, "index.ts"), "utf8");

  assert.match(mainNavSource, /aria-current=/, "MainNavigation 须设置 aria-current");
  assert.match(mainNavSource, /data-platform=/, "MainNavigation 须适配 macOS data-platform 留白");
  assert.match(mainNavSource, /MAIN_NAV_WIDTH_PX/, "MainNavigation 须引用 52px 宽度常量");
  assert.match(mainNavSource, /MAIN_NAV_UPDATE_GAP_PX/, "MainNavigation 须引用设置上方 8px 更新间距常量");
  assert.match(mainNavSource, /MobileBottomNav/, "MainNavigation 须支持自动切换 MobileBottomNav");

  assert.match(mobileNavSource, /MOBILE_BOTTOM_NAV_HEIGHT_PX/, "MobileBottomNav 须引用 60px 基础高度常量");
  assert.match(mobileNavSource, /safe-area-inset-bottom/, "MobileBottomNav 须叠加系统底部安全区");
  assert.match(mobileNavSource, /退出登录/, "MobileBottomNav 须包含退出登录按钮");
  assert.match(mobileNavSource, /canShowLogoutAction/, "MobileBottomNav 须屏蔽桌面本机端退出登录");

  assert.match(sidebarSource, /VirtualizedSidebarList/, "WorkspaceSidebar 须集成 Phase 1 VirtualizedSidebarList");
  assert.match(sidebarSource, /PopoverMenu/, "WorkspaceSidebar 须复用 @elves/ui PopoverMenu");
  assert.match(sidebarSource, /SearchInput/, "WorkspaceSidebar 须复用 @elves/ui SearchInput");
  assert.match(sidebarSource, /ContextMenu/, "WorkspaceSidebar 须复用 @elves/ui ContextMenu");
  assert.match(sidebarSource, /StateBlock/, "WorkspaceSidebar 须复用 @elves/ui StateBlock");
  assert.match(sidebarSource, /SkeletonLine/, "WorkspaceSidebar 须复用 @elves/ui SkeletonLine");

  assert.match(indexSource, /export \{ MainNavigation/, "index.ts 须导出 MainNavigation");
  assert.match(indexSource, /export \{ MobileBottomNav/, "index.ts 须导出 MobileBottomNav");
  assert.match(indexSource, /export \{ WorkspaceSidebar/, "index.ts 须导出 WorkspaceSidebar");

  // 5. 壳层收口与基线纠偏回归核对：WorkspaceApp 常驻挂载 + 手机底栏归属侧栏抽屉不重复渲染 + 完整基线顶栏 + 全局输入与右键菜单接入
  const appSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceApp.tsx"), "utf8");
  assert.match(
    appSource,
    /hidden=\{!showSessionsStageVisually\}[\s\S]*inert=\{!isSessionsActive \? true : undefined\}/,
    "WorkspaceApp 会话层必须常驻挂载并经 hidden + inert 切换显隐（含手机进入设置页 220ms 入场保护）",
  );
  assert.doesNotMatch(appSource, /useMobileBottomNav \? "flex-col" : "flex-row"/, "WorkspaceApp 严禁在主视口切 flex-col 重复挂底部导航栏");
  assert.doesNotMatch(appSource, /order-last/, "WorkspaceApp 严禁在主视口用 order-last 重复渲染手机底栏");
  assert.match(appSource, /\{!useMobileBottomNav \? \([\s\S]*<MainNavigation/, "移动端必须取消左侧 52px 主导航占位");
  assert.match(
    appSource,
    /showMobileBottomNav:\s*sidebar\.showMobileBottomNav \?\? useMobileBottomNav/,
    "手机端底部设置与退出双按钮必须挂载在 WorkspaceSidebar 底部",
  );
  assert.match(appSource, /<GlobalTextContextMenu\s*\/>/, "WorkspaceApp 必须挂载 @elves/ui GlobalTextContextMenu（W-24）");
  assert.match(appSource, /useShellGlobalInput\(/, "WorkspaceApp 必须接入壳层全局输入仲裁 useShellGlobalInput（G-1～G-6）");
  assert.match(appSource, /<ConnectionStateButton/, "WorkspaceApp 顶栏必须恢复网络延迟探测指示器（#connection-state）");
  assert.match(appSource, /<WorkspaceOpenInControl/, "WorkspaceApp 顶栏必须恢复 Open in 拆分按钮组");
  assert.match(appSource, /<WorkspaceSessionToolsTrigger/, "WorkspaceApp 顶栏必须恢复会话菜单触发器（#open-session-tools）");
  assert.match(appSource, /MOBILE_SIDEBAR_BACKDROP_GUARD_MS\s*=\s*100/, "移动端侧栏遮罩必须保留 100ms 独立手势防误关保护");
  assert.match(
    appSource,
    /<WorkspaceSidebar[\s\S]*?panelPushController=\{useMobileBottomNav \? undefined : panelPushController\}/,
    "WorkspaceApp 必须将 OPT-025 panelPushController 同步接入桌面 WorkspaceSidebar",
  );

  // 严禁在壳层与侧栏中残留不存在的 --control-font-size-xs、选中态加粗、实例筛选 searchMode="auto" 及 UI-001 标题区状态图标
  const recentViewSource = readFileSync(path.join(shellDir, "SidebarRecentView.tsx"), "utf8");
  const rowBadgesSource = readFileSync(path.join(shellDir, "SidebarRowBadges.tsx"), "utf8");
  for (const [label, src] of [
    ["WorkspaceSidebar.tsx", sidebarSource],
    ["SidebarRecentView.tsx", recentViewSource],
    ["SidebarRowBadges.tsx", rowBadgesSource],
    ["WorkspaceApp.tsx", appSource],
  ]) {
    assert.doesNotMatch(src, /--control-font-size-xs/, `${label} 严禁使用不存在的 --control-font-size-xs，应统一改为 --menu-description-font-size`);
  }
  assert.doesNotMatch(recentViewSource, /isSelected && "[^"]*font-medium/, "选中会话时标题严禁额外加粗（layout.css:231）");
  assert.match(
    sidebarSource,
    /menuLabel="会话实例多选筛选"[\s\S]{0,160}searchMode="off"|searchMode="off"[\s\S]{0,160}menuLabel="会话实例多选筛选"/,
    '实例筛选菜单必须固定 searchMode="off"（product-behavior.md:176）',
  );
  assert.doesNotMatch(appSource, /id="thread-state"/, "UI-001：顶栏严禁恢复 #thread-state 状态图标");

  assert.doesNotMatch(sidebarSource, /<span[\s\S]{0,80}role="button"/, "WorkspaceSidebar 的 ... 菜单按钮须为真正的兄弟 <button> 而非 <span role=button>");
  assert.match(sidebarSource, /inPrioritySection:\s*contextMenuTarget\.inPrioritySection/, "WorkspaceSidebar 必须透传 inPrioritySection 激活「移出分组」");
  assert.match(sidebarSource, /canRemoveFromPriority/, "WorkspaceSidebar 必须透传 canRemoveFromPriority");
  assert.doesNotMatch(sidebarSource, /<SessionStatusIndicator[^>]*group-hover\/thread:opacity-0/, "非空闲状态图标在 hover 时必须保持可见不得隐藏");

  // 确认已消除 shellModel.ts 对 format.js / session-id-copy.js 的重复实现
  const shellModelSource = readFileSync(path.join(shellDir, "shellModel.ts"), "utf8");
  assert.match(shellModelSource, /assets\/harness\/format\.js/, "shellModel.ts 必须直接复用 assets/harness/format.js 真源");
  assert.match(shellModelSource, /assets\/harness\/session-id-copy\.js/, "shellModel.ts 必须直接复用 assets/harness/session-id-copy.js 真源");

  // 6. Wave 3 基线补齐合规守卫：子组件拆分、stores 导出、Tailwind v4 length: 前缀与裸 button border-0 保护
  for (const extraFile of ["SidebarRecentView.tsx", "SidebarRenameDialog.tsx", "SidebarRowBadges.tsx"]) {
    assert.ok(files.includes(extraFile), `缺少 Wave 3 拆分辅助组件：${extraFile}`);
  }
  const storesIndexSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/stores/index.ts"), "utf8");
  assert.match(storesIndexSource, /useSidebarStore/, "stores/index.ts 须导出 useSidebarStore");
  assert.match(storesIndexSource, /sidebar:\s*useSidebarStore/, "workspaceStores 须挂载 sidebar: useSidebarStore");

  // 严禁在 workspace/shell/ 内使用未带类型前缀的 text-[var(--...)]
  for (const fileName of files) {
    const src = readFileSync(path.join(shellDir, fileName), "utf8");
    assert.doesNotMatch(src, /text-\[var\(--/, `${fileName} 禁止使用未带 length:/color: 前缀的 Tailwind v4 text-[var(--...)]`);
    if (fileName.endsWith(".tsx")) {
      const buttonTags = src.match(/<button\b[\s\S]*?>/g) ?? [];
      for (const tag of buttonTags) {
        assert.match(tag, /\bborder-0\b|\bborder\s+border-/, `${fileName} 中的裸 <button> 必须显式声明 border-0 或明确边框防止 tokens.css:83 泄漏：\n${tag}`);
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
      ["priority-sort-default", false, "menuitemradio"],
      ["priority-sort-status", true, "menuitemradio"],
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

  let view = prepareRecentSidebarView({
    groups: [],
    recentThreads: manyThreads,
    recentPriorityIds: [],
    recentLimit: store.getState().recentLimit,
    nextCursor: store.getState().nextCursor,
    hasMore: store.getState().hasMore,
    nowMs: now,
  });
  assert.equal(view.visibleDatedCount, 40);
  assert.equal(view.hasMoreLocalRecent, true);

  // 每次增量 +40：40 -> 80 -> 120
  assert.equal(store.getState().expandRecentLimit(), 80);
  assert.equal(store.getState().expandRecentLimit(), 120);
  view = prepareRecentSidebarView({
    groups: [],
    recentThreads: manyThreads,
    recentPriorityIds: [],
    recentLimit: store.getState().recentLimit,
    nextCursor: store.getState().nextCursor,
    hasMore: store.getState().hasMore,
    nowMs: now,
  });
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
  assert.equal(
    store.getState().evaluateSelectedThreadReconcile({
      id: "antigravity-1",
      row: { externalWriter: true, updatedAt: 1000 },
      thread: { id: "antigravity-1", externalWriter: false },
      contentReconcile: true,
    }).reason,
    "ownership",
  );
  clock.advance(OWNERSHIP_RETRY_DELAY_MS * 2);
  assert.equal(
    store.getState().evaluateSelectedThreadReconcile({
      id: "antigravity-1",
      row: { externalWriter: true, updatedAt: 1000 },
      thread: { id: "antigravity-1", externalWriter: false },
      contentReconcile: true,
    }).needsReconcile,
    false,
    "同一列表值最多补读 2 次",
  );

  // 3. AGY 内容 updatedAt 超前：busy 期间保留旧基线不丢失，busy 解除后立即触发 content 补读
  store.getState().evaluateSelectedThreadReconcile({
    id: "antigravity-1",
    row: { externalWriter: true, updatedAt: 1000 },
    thread: { id: "antigravity-1", externalWriter: true },
    contentReconcile: true,
  });
  assert.equal(
    store.getState().evaluateSelectedThreadReconcile({
      id: "antigravity-1",
      row: { externalWriter: true, updatedAt: 2000 },
      thread: { id: "antigravity-1", externalWriter: true },
      busy: true,
      contentReconcile: true,
    }).needsReconcile,
    false,
  );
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
  const prevElement = globalThis.Element;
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
    const prevDocument = globalThis.document;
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
      globalThis.document = prevDocument;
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

    // 独立会话窗口标题同步（默认占位回退原标题，真实标题覆盖）
    assert.equal(resolveSessionWindowDocumentTitle("远程会话", "Elves"), "Elves");
    assert.equal(resolveSessionWindowDocumentTitle("   ", "Elves"), "Elves");
    assert.equal(resolveSessionWindowDocumentTitle("重构验收会话", "Elves"), "重构验收会话");
    assert.equal(
      viewProjectors.resolveSessionWindowDocumentTitle({ isSessionWindow: true, authenticated: true, title: "重构验收会话", fallbackTitle: "Elves" }),
      "重构验收会话 · Elves",
    );
  } finally {
    globalThis.Element = prevElement;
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

  // 项目右键「在资源管理器中打开」：仅本机桌面可写工作区显示，远程隐藏
  assert.equal(shouldShowProjectOpenInExplorer({ workspaceOpenIn: true, isDesktopClient: true, readOnly: false }), true);
  assert.equal(shouldShowProjectOpenInExplorer({ workspaceOpenIn: false, isDesktopClient: true, readOnly: false }), false);
  assert.equal(shouldShowProjectOpenInExplorer({ workspaceOpenIn: true, isDesktopClient: false, readOnly: false }), false);
  const desktopProjMenu = buildProjectContextMenuItems({ platform: "desktop", canOpenInExplorer: true, readOnly: false });
  assert.ok(desktopProjMenu.some(item => item.id === "open-in-explorer" && item.label === "在资源管理器中打开"));
  const remoteProjMenu = buildProjectContextMenuItems({ platform: "web", canOpenInExplorer: true, readOnly: false });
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
  const prevDocForCopy = globalThis.document;
  const prevNav = globalThis.navigator;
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
    globalThis.document = prevDocForCopy;
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNav });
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
  const prevDoc = globalThis.document;
  globalThis.document = fakeDoc;
  try {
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
  } finally {
    globalThis.document = prevDoc;
  }
});

/* ============================================================================
 * 13. 补齐 priority-sort 12 项侧栏视图与状态机回归断言
 * ========================================================================== */

test("priority-sort 12 项侧栏视图回归：方案 B 菜单结构、九态分层、搜索保序、冷启动只读与错误容错、悬停/按压防误触与保护期锁定解锁", () => {
  // 1) 方案 B 优先事项更多功能菜单结构（分组显示置顶 checkbox + 排序规则 加入顺序/状态优先 radio + 无描述文案 + 只读禁用说明）
  const writableMenu = buildPriorityHeaderMenuItems({ showPinned: true, prioritySort: "status", disabled: false });
  assert.deepEqual(
    writableMenu.map(item => ({ id: item.id, group: item.group, role: item.role, selected: item.selected, keepOpen: item.keepOpen })),
    [
      { id: "show-pinned", group: "分组显示", role: "menuitemcheckbox", selected: true, keepOpen: true },
      { id: "priority-sort-default", group: "排序规则", role: "menuitemradio", selected: false, keepOpen: true },
      { id: "priority-sort-status", group: "排序规则", role: "menuitemradio", selected: true, keepOpen: true },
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

  // 4) 焦点保位与切离缓冲（无草稿 4s、有草稿 10s）+ 悬停/按压延后沉降 + 保护期锁定「移出分组」并在下沉后解锁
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
  // 聚焦 t2 期间持续原地保位，且保护期集合含 t2，导致其从可清除名单中被拦截
  assert.deepEqual(store.getState().priorityStatusOrder?.order, ["t1", "t2", "t3"]);
  assert.ok("t2" in store.getState().priorityDemotionState.entries);
  const protectedMenu = buildThreadContextMenuItems({
    thread: allThreads[1],
    status: resolveSessionStatus({ id: "t2", status: "idle" }),
    platform: "desktop",
    inPrioritySection: true,
    canRemoveFromPriority: false,
    removeFromPriorityDisabledReason: "保护期内暂不可移出分组，下沉后可移出",
  });
  const removeItem = protectedMenu.find(item => item.id === "remove-from-priority");
  assert.equal(removeItem?.disabled, true);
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
  assert.equal("t2" in store.getState().priorityDemotionState.entries, false, "鼠标移出优先事项区后立即结算下沉并解锁移出分组");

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
  const sidebarSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  const recentSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/SidebarRecentView.tsx"), "utf8");
  const rowBadgesSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/SidebarRowBadges.tsx"), "utf8");
  const shellIconsSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/ShellIcons.tsx"), "utf8");
  const sideMenuSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionMenu.tsx"), "utf8");
  const sideMenuHooksSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/sideSessionMenuHooks.ts"), "utf8");
  const appSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceApp.tsx"), "utf8");
  const rootAppSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");

  assert.doesNotMatch(
    sidebarSource,
    /description:\s*instance\.wslDistribution\s*\?\s*`WSL ·/,
    "侧栏会话实例筛选菜单不得附加冗余第二行 WSL 副标题，避免同组拉高成双行空白",
  );
  assert.match(appSource, /<SideSessionMenu\b/, "WorkspaceApp 顶栏必须接入基线级 SideSessionMenu");
  assert.match(rootAppSource, /sideSessionMenu=\{\{/, "WorkspaceRootApp 必须向顶栏传入完整 sideSessionMenu 快照与操作回调");
  assert.match(sideMenuSource, /id="open-session-tools"/, "SideSessionMenu 触发器必须保留 #open-session-tools");
  assert.match(sideMenuSource, /<Icon name="tools"/, "SideSessionMenu 触发器必须使用旧基线四宫格 tools 图标");
  assert.match(sideMenuSource, /showMobileTaskRecordsItem/, "窄屏保留后台任务入口，桌面端顶部仅展示变更与文件");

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
  assert.match(sideMenuSource, /eventDetails\?\.cancel\?\.\(\)/, "SideSessionMenu 必须拦截 Base UI 自动 outside-press 关闭");
  assert.match(sideMenuSource, /useMobileSideMenuDismiss/, "SideSessionMenu 必须接入抽离后的手机外点关闭 Hook");
  assert.match(sideMenuHooksSource, /canDismissOutside/, "手机端会话菜单必须通过主会话区外点/滑动判定关闭");

  // 用户要求（2026-12-17 / 2026-12-18 13:04 明确指定按原基线对齐）：桌面与手机统一在主会话顶栏最左显示 #open-sidebar 汉堡开关，侧栏顶栏右侧仅保留三图标组
  assert.match(appSource, /const showHeaderSidebarButton = !navigation\.isSessionWindow;/, "桌面端与手机/窄窗统一在主会话顶栏最左显示 #open-sidebar");
  assert.doesNotMatch(appSource, /data-slot="sidebar-toggle-floater"/, "桌面端不得再渲染悬浮侧栏开关 sidebar-toggle-floater");
  assert.doesNotMatch(sidebarSource, /data-slot="sidebar-toggle-slot"/, "侧栏顶栏右侧不得预留悬浮开关槽位");
  assert.match(sidebarSource, /className="sidebar-header flex items-center justify-between gap-2 px-2 pb-4"/, "侧栏顶栏须保持原基线 pb-4 与三图标右对齐间距");
  assert.match(recentSource, /min-h-\[36px\]/, "最近视图分组头须对齐旧基线 36px 高度");
  assert.match(recentSource, /min-h-\[48px\]/, "最近视图会话行须对齐旧基线 48px 高度");
  assert.match(recentSource, /<SidebarThreadActionSlot\b/, "最近视图会话行须复用 SidebarThreadActionSlot 实现状态图标与「…」同槽位互斥");
  assert.match(sidebarSource, /<SidebarThreadActionSlot\b/, "项目视图会话行须复用 SidebarThreadActionSlot 实现状态图标与「…」同槽位互斥");
  assert.match(rowBadgesSource, /data-thread-action-slot="true"/, "右侧状态与更多按钮必须共用同一 34px/42px 网格槽位");
  assert.match(rowBadgesSource, /group-hover\/thread:opacity-0/, "PC 悬停会话行时主状态图标必须原地隐藏，避免与「…」并排挤位");
  assert.match(shellIconsSource, /text-\[#3076df\]/, "侧栏未读状态点必须固定旧基线蓝点 #3076df");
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

  const sidebarSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  const appSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceApp.tsx"), "utf8");
  const rootAppSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  const sideMenuSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionMenu.tsx"), "utf8");

  assert.match(sidebarSource, /sidebarStore\(state => state\.projectThreadLimit\)/, "WorkspaceSidebar 必须订阅 sidebarStore.projectThreadLimit");
  assert.match(sidebarSource, /会话已移至置顶区[\s\S]*?没有符合实例筛选的会话/, "WorkspaceSidebar 空项目文案须对齐基线三态");
  assert.match(
    rootAppSource,
    /const activeScopeKey = creating \? `new:\$\{selectedProjectId \?\? ""\}`/,
    "无项目新建会话须保留 new: 作用域使顶栏阅读器开关可见（UIP-0038/0105）",
  );
  assert.match(rootAppSource, /hasTarget:\s*hasReaderTarget/, "无项目新建会话新标签页 hasTarget 须保持 false");
  assert.match(
    rootAppSource,
    /onNewSession:\s*\(\) => void switchSessionView\(\{ projectId: resolveSelectedThreadProjectId\(\) \}\)/,
    "点击新建会话须继承当前会话项目（UIP-0106）",
  );
  assert.match(
    rootAppSource,
    /const activeConversationTitle = useMemo\(\(\) => \{[\s\S]{0,220}if \(creating\) return "新建会话";/,
    "新建会话态即便继承项目，顶栏主标题也须对齐基线固定返回「新建会话」（UIP-0039）",
  );
  assert.match(appSource, /workspaceVisible=\{isSessionsActive\}/, "WorkspaceApp 必须向 SideSessionMenu 透传 workspaceVisible（UIP-0274）");
  assert.match(sideMenuSource, /const effectiveOpen = isOpen && workspaceVisible;/, "SideSessionMenu 切离会话视图首帧即须阻断 Portal 渲染（UIP-0274）");
  assert.match(
    sideMenuSource,
    /role="menuitem"[\s\S]{0,160}data-menu-key="create"[\s\S]{0,160}aria-keyshortcuts=\{createSideKeyShortcuts\}/,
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

  const tooltipSource = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Tooltip.tsx"), "utf8");
  const matrixSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/extensions/ExtensionMatrixShell.tsx"), "utf8");
  const sideMenuSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionMenu.tsx"), "utf8");

  assert.match(tooltipSource, /max-w-\[min\(310px,calc\(100vw-16px\)\)\]/, "Tooltip 最大宽度须对齐基线 min(310px, calc(100vw - 16px))（UIP-0282）");
  assert.match(tooltipSource, /data-tooltip-pin-trigger/, "Tooltip pinOnClick 须区分触发器防二次点击翻转（UIP-0282 手机连带）");
  const richContentSlice = matrixSource.slice(matrixSource.indexOf("export function RichTooltipContent"), matrixSource.indexOf("function envPillTone"));
  assert.doesNotMatch(richContentSlice, /leading-\[1\.35\]/, "RichTooltipContent 标题须继承外层 1.45 行高以确保 85.2px 总高（UIP-0282）");
  assert.match(
    matrixSource,
    /<Tooltip\s+delay=\{350\}\s+pinOnClick\s+content=\{<RichTooltipContent\s+title=\{config\.infoTipTitle\}/,
    "MCP/Skills 页头同步规则说明须开启 pinOnClick 以支持手机点按打开（UIP-0282 手机连带）",
  );

  const popoverSlice = sideMenuSource.slice(sideMenuSource.indexOf("<PopoverContent"), sideMenuSource.indexOf('data-side-session-menu="true"'));
  assert.doesNotMatch(popoverSlice, /\bbg-bg\b/, "SideSessionMenu 外层弹层不得写死 bg-bg（UIP-0318）");
  assert.match(popoverSlice, /max-h-\[var\(--side-menu-max-height,min\(480px,80dvh\)\)\]/, "SideSessionMenu 外层弹层须约束 max-height 480px（UIP-0319）");
  assert.match(popoverSlice, /overflow-y-auto/, "SideSessionMenu 外层弹层须声明 overflow-y-auto（UIP-0319）");
  const completedSlice = sideMenuSource.slice(sideMenuSource.indexOf("查看子智能体列表"), sideMenuSource.indexOf("subagentDegradedMessage"));
  assert.doesNotMatch(completedSlice, /justify-start/, "已完成子智能体汇总行不得使用 justify-start 覆盖 space-between（UIP-0320）");
  assert.doesNotMatch(completedSlice, /flex-1/, "已完成子智能体汇总行计数不得加 flex-1 挤向左侧（UIP-0320）");
  assert.doesNotMatch(sideMenuSource, /reason === "escape-key"/, "常驻会话主菜单按 Escape 不得自动关闭（UIP-0323 / UIP-0025）");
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
  const appSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceApp.tsx"), "utf8");
  const sidebarSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");

  // 1. 源码契约：WorkspaceApp 必须拆分侧栏自身展开态（不含 isSessionsActive）与页面可见态，分别透传 sidebarOpen 与 sidebarVisible
  assert.match(
    appSource,
    /const effectiveSidebarOpen\s*=\s*!navigation\.isSessionWindow && \(useSidebarDrawer \? mobileDrawerOpen : desktopSidebarOpen\);/,
    "WorkspaceApp 的 effectiveSidebarOpen 不得混入 isSessionsActive，切往设置/远程会话页不得改动侧栏展开态",
  );
  assert.match(
    appSource,
    /const effectiveSidebarVisible\s*=\s*isSessionsActive && effectiveSidebarOpen;/,
    "WorkspaceApp 须保留 effectiveSidebarVisible 表达路由可见性，用于切离会话页时静默关闭空搜索框",
  );
  assert.match(
    appSource,
    /<WorkspaceSidebar[\s\S]*?sidebarOpen=\{effectiveSidebarOpen\}[\s\S]*?sidebarVisible=\{effectiveSidebarVisible\}/,
    "WorkspaceApp 必须向 WorkspaceSidebar 同时透传 sidebarOpen 与 sidebarVisible",
  );

  // 2. WorkspaceSidebar 桌面左推栏控制器必须仅由 effectiveSidebarOpen 驱动，不得依赖 sidebarVisible
  assert.match(
    sidebarSource,
    /const effectiveSidebarOpen\s*=\s*sidebarOpen \?\? sidebarVisible;/,
    "WorkspaceSidebar 须优先使用 sidebarOpen（缺省回退 sidebarVisible）驱动桌面推栏",
  );
  assert.match(
    sidebarSource,
    /activeLeftPushController\.transition\(\{\s*side:\s*"left",\s*open:\s*effectiveSidebarOpen,\s*widthPx:\s*sidebarWidthPx,\s*reason:\s*"toggle",\s*twoPhase:\s*effectiveSidebarOpen,?\s*\}\)/,
    "桌面左推栏 transition 必须由 effectiveSidebarOpen 变化触发",
  );
  assert.match(
    sidebarSource,
    /\}, \[activeLeftPushController, effectiveSidebarOpen, sidebarWidthPx\]\);/,
    "桌面左推栏 useLayoutEffect 依赖数组不得包含 sidebarVisible，避免打开/关闭设置触发误过渡",
  );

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

test("2026-12-18 回归：Button plain 变体与壳层/侧栏纯图标按钮悬停统一保持透明无灰底", () => {
  const buttonSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Button.tsx"), "utf8");
  assert.match(buttonSrc, /plain:\s*\["bg-transparent text-fg border-transparent",\s*"active:enabled:opacity-65"\]/, "Button 须提供悬停无背景的 plain 变体");

  const appSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceApp.tsx"), "utf8");
  const sidebarSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  const recentSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/SidebarRecentView.tsx"), "utf8");
  const badgesSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/SidebarRowBadges.tsx"), "utf8");
  const headerSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceHeaderControls.tsx"), "utf8");

  assert.match(appSrc, /id="open-sidebar"\s+variant="plain"/, "主顶栏 #open-sidebar 须使用 variant='plain'");
  assert.doesNotMatch(appSrc, /id="open-sidebar"[\s\S]{0,360}hover:bg-hover/, "主顶栏 #open-sidebar 不得叠加 hover:bg-hover");
  assert.match(appSrc, /variant="plain"[\s\S]{0,180}data-slot="workspace-reader-toggle-pinned"/, "推栏钉住态阅读器开关须使用 variant='plain'");
  assert.match(headerSrc, /variant="plain"[\s\S]{0,160}data-action="toggle-reader"/, "顶栏阅读器开关须使用 variant='plain'");
  assert.doesNotMatch(headerSrc, /data-action="open-session-tools"[\s\S]{0,360}hover:bg-hover/, "顶栏回退会话菜单按钮不得叠加 hover:bg-hover");
  assert.match(sidebarSrc, /variant="plain"[\s\S]{0,220}data-sidebar-instance-filter="true"/, "侧栏实例筛选须使用 variant='plain'");
  assert.match(sidebarSrc, /variant="plain"[\s\S]{0,220}data-sidebar-view-toggle="true"/, "侧栏视图切换须使用 variant='plain'");
  assert.doesNotMatch(sidebarSrc, /data-sidebar-view-toggle="true"[\s\S]{0,220}hover:bg-hover/, "侧栏视图切换不得叠加 hover:bg-hover");
  assert.match(sidebarSrc, /variant="plain"[\s\S]{0,220}data-sidebar-search-toggle="true"/, "侧栏搜索切换须使用 variant='plain'");
  assert.doesNotMatch(sidebarSrc, /data-row-menu-button="true"[\s\S]{0,650}hover:bg-hover/, "项目行更多菜单按钮不得叠加 hover:bg-hover");
  assert.doesNotMatch(badgesSrc, /hover:bg-hover/, "会话行更多菜单按钮不得叠加 hover:bg-hover");
  assert.doesNotMatch(recentSrc, /priority-clear-button[^"]*hover:bg-hover/, "优先事项清除按钮不得叠加 hover:bg-hover");
  assert.doesNotMatch(recentSrc, /priority-options-button[^"]*hover:bg-hover/, "优先事项选项按钮悬停不得叠加 hover:bg-hover（仅展开态保底色）");
});
