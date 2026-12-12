import { mountSessionFiles } from "./session-files.js";
import { isAndroidContainer } from "./platform.js";
import { icon } from "./ui/icons.js";
import { mountMobileTaskView } from "./task-views.js";
import { mountMobileSubagentsView } from "./subagent-views.js";
import { control, node } from "./session-tools/changes-protocol.js";
import { mountSessionToolPages } from "./session-tools/changes-pages.js";
import { createReaderLayout } from "./session-tools/reader-layout.js";
import { createReaderTabs, tabKey } from "./session-tools/reader-tabs.js";

// 工作区工具薄门面：装配 PC 推栏布局（reader-layout）、标签管理（reader-tabs）与移动端全屏覆盖层编排，
// 对外暴露 100% 兼容的 mountSessionTools（27 项接口）与 mountWorkspacePreview。
export function mountSessionTools(options) {
  const {
    workspace,
    trigger,
    getContext,
    beforeOpen,
    preserveHostWidth = change => change(),
    beginHostWidthDrag = () => {},
    endHostWidthDrag = () => {},
  } = options;
  const desktopMedia = window.matchMedia("(min-width:761px)");
  const desktop = () => desktopMedia.matches && !isAndroidContainer();
  const contexts = new Map();
  const owner = `workspace-reader-${Math.random().toString(36).slice(2)}`;
  let disposed = false,
    mobile = null,
    mobileOpenChangeEpoch = 0,
    contextKey = "",
    authorizationKey = "";
  let currentContext = null,
    displayedContext = null,
    mobileTasks = null,
    mobileSubagents = null;
  // 统一追踪手机全屏覆盖层（子智能体列表、后台任务、变更/文件），保证覆盖期间主会话菜单冻结、退出后精确恢复。
  let mobileSubagentsOverlayActive = false,
    mobileTasksOverlayActive = false,
    mobileToolsOverlayActive = false;
  const hasActiveMobileOverlay = () => !disposed && (mobileSubagentsOverlayActive || mobileTasksOverlayActive || mobileToolsOverlayActive);
  const stopRequests = new Map();

  let readerTabs = null;
  let readerLayout = null;
  const closePanelPopup = (target = null) => readerTabs?.closePanelPopup(target);

  const dock = node("aside", "workspace-reader");
  dock.id = `${owner}-panel`;
  dock.hidden = true;
  dock.inert = true;
  dock.setAttribute("aria-label", "工作区标签面板");
  const separator = node("div", "workspace-reader-resize");
  separator.tabIndex = 0;
  separator.setAttribute("role", "separator");
  separator.setAttribute("aria-label", "调整右侧标签面板宽度");
  separator.setAttribute("aria-orientation", "vertical");
  const toolbar = node("header", "workspace-reader-toolbar");
  const tablist = node("div", "workspace-reader-tabs");
  tablist.setAttribute("role", "tablist");
  tablist.setAttribute("aria-label", "工作区标签页");
  // 用户要求加号只新开工具选择页；与最右侧的显隐开关分开，不直接创建会话或终端。
  const add = control(
    "",
    "新建标签页",
    () => {
      if (desktop() && !disposed) readerTabs.openLauncherTab();
    },
    "icon-button workspace-reader-new",
  );
  add.append(icon("plus"));
  const toggle = control(
    "",
    "打开标签页",
    () => {
      if (disposed || !desktop()) return;
      updateContext();
      if (!currentContext.expanded && !currentContext.tabs.size) {
        // 用户要求打开空标签面板时默认展示“新建标签”功能入口，不再显示“暂无打开的标签页”空占位；
        // 复用既有 launcher 标签页，选择入口时自动原位替换，不触发读取、终端或会话创建。
        readerTabs.openLauncherTab();
        toggle.focus({ preventScroll: true });
        return;
      }
      beforeOpen?.();
      currentContext.expanded = !currentContext.expanded;
      readerLayout.syncLayout();
      toggle.focus({ preventScroll: true });
      if (currentContext.expanded) currentContext.tabs.get(currentContext.active)?.renderer.focusComposer?.();
    },
    "icon-button workspace-reader-toggle",
  );
  toggle.hidden = true;
  toggle.setAttribute("aria-controls", dock.id);
  toggle.innerHTML =
    '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/><path class="workspace-reader-toggle-pane" d="M14 4h3a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3h-3z"/><path d="M14 4v16"/></svg>';
  const views = node("div", "workspace-reader-views");
  const empty = node("div", "workspace-reader-empty", "暂无打开的标签页");
  toolbar.append(tablist, add);
  dock.append(separator, toolbar, views, empty);
  workspace.append(dock);
  trigger.after(toggle);

  function identity(context = getContext() || {}) {
    return JSON.stringify([
      context.deviceId || "",
      context.cacheScope || "",
      context.threadId ? ["thread", context.threadId] : context.creating ? ["project", context.projectId || ""] : null,
    ]);
  }
  function authorizationIdentity(context = getContext() || {}) {
    return JSON.stringify([context.deviceId || "", context.cacheScope || ""]);
  }

  let mobileOverride = null;
  // 移动端在文件页与变更页之间直接切换跨项目目标时，旧页关闭会先触发一次瞬时 onOverlayChange(false)；
  // 通过切换保护计数避免该中间态误清刚写入的 mobileOverride。
  let mobileSwitchDepth = 0;
  function applyMobileOverride(override) {
    mobileOverride = override && (override.threadId || override.projectId) ? override : null;
    mobilePages().updateContext();
  }
  function clearStaleMobileOverride() {
    if (!mobileOverride) return;
    mobileOverride = null;
    mobile?.updateContext?.();
  }
  function mobilePages() {
    mobile ||= mountSessionToolPages({
      ...options,
      // 移动端打开跨项目 @file/目录芯片或跨会话引用时临时覆写查询上下文，退出浮层后自动恢复主会话上下文。
      getContext: () => {
        const base = options.getContext?.() || {};
        if (!mobileOverride) return base;
        if (mobileOverride.threadId) {
          return { ...base, threadId: mobileOverride.threadId, projectId: "", creating: false };
        }
        if (mobileOverride.projectId) {
          return { ...base, threadId: "", projectId: mobileOverride.projectId, creating: true };
        }
        return base;
      },
      isAvailable: () => !desktop(),
      beforeOverlayOpen: () => {
        disposeActiveMobileSubagents();
        mobileTasks?.dispose();
        mobileTasks = null;
      },
      onOverlayExitStart: () => {
        if (!mobileSwitchDepth) {
          // 回归防护（StructFix-3）：逻辑关闭（hidePage 置 pageState="exiting"）与 165ms 视觉退场结束（onOverlayChange(false)）解耦；
          // 在 abort() 与 exitMobileScreen() 之前同步推进打开代次，避免 AbortError 微任务进入 openEpoch === mobileOpenChangeEpoch
          // 误调 mobile.hide() 强刷砍断 165ms 退场动画与主会话回焦，同时阻断 165ms 动画期内 popstate 重进后被旧请求反杀。
          ++mobileOpenChangeEpoch;
        }
      },
      onOverlayReenter: matchBaseContext => {
        if (!mobileOverride || mobileSwitchDepth) return "none";
        const base = options.getContext?.() || {};
        // 165ms 退场动画尚未完成时经 popstate 重进：仅当目标历史路由匹配基础主会话上下文时清零过期跨项目覆写并放行；
        // 若指向已过期的跨项目路由则拒绝复活，保持退场动画自然结束再清理，防止旧跨项目上下文泄漏或退场画面闪白。
        if (typeof matchBaseContext === "function" && !matchBaseContext(base)) {
          return "rejected";
        }
        mobileOverride = null;
        ++mobileOpenChangeEpoch;
        return "cleared";
      },
      onOverlayChange: active => {
        mobileToolsOverlayActive = active === true;
        if (!active && !mobileSwitchDepth) {
          // 回归防护（P2-7 / StructFix-3）：视觉退场彻底完成后再清零 mobileOverride 并兜底推进代次（兼顾文件页退出路径），
          // 确保 165ms 退场播放期间不提前改写页面标题/内容，动画收尾后上下文完全恢复主会话。
          ++mobileOpenChangeEpoch;
          clearStaleMobileOverride();
        }
        options.onMobileOverlayChange?.(hasActiveMobileOverlay());
      },
    });
    return mobile;
  }

  readerLayout = createReaderLayout({
    workspace,
    trigger,
    dock,
    separator,
    toolbar,
    tablist,
    toggle,
    views,
    empty,
    desktopMedia,
    desktop,
    contexts,
    getCurrentContext: () => currentContext,
    getDisplayedContext: () => displayedContext,
    setDisplayedContext: next => {
      displayedContext = next;
    },
    closePanelPopup,
    beforeDesktopLayout: () => {
      // 先在切换桌面面板可见性前释放非挂起的移动端全屏整页，避免 unlockWorkspace 回写旧 inert 锁死桌面面板。
      if (desktop() && mobileSubagents && !mobileSubagents.isSuspended?.()) {
        mobileSubagents.dispose();
        mobileSubagents = null;
      }
      if (desktop() && mobileTasks) {
        mobileTasks.dispose();
        mobileTasks = null;
      }
      if (desktop() && mobile && mobileToolsOverlayActive) {
        mobile.hide();
      }
      // 窄屏停留在子智能体详情 H2 并跨断点缩放时，同步刷新相关返回按钮无障碍文案（返回子智能体列表 <-> 返回主会话）。
      if (mobileSubagents?.isSuspended?.()) options.onMobileOverlayChange?.(hasActiveMobileOverlay());
    },
    hideMobileOverlay: () => mobile?.hide(),
    preserveHostWidth,
    beginHostWidthDrag,
    endHostWidthDrag,
  });

  readerTabs = createReaderTabs({
    options,
    owner,
    dock,
    tablist,
    views,
    toggle,
    trigger,
    desktop,
    contexts,
    stopRequests,
    isDisposed: () => disposed,
    getCurrentContext: () => currentContext,
    setCurrentContext: next => {
      currentContext = next;
    },
    getAuthorizationKey: () => authorizationKey,
    identity,
    authorizationIdentity,
    updateContext,
    openTask,
    syncLayout: layoutOptions => readerLayout.syncLayout(layoutOptions),
    finishDrag: persist => readerLayout.finishDrag(persist),
    isPanelSteadyOpen: () => readerLayout.isSteadyOpen(),
    pulseTransientClass: (element, className, fallbackMs) => readerLayout.pulseTransientClass(element, className, fallbackMs),
  });

  function updateContext() {
    if (disposed) return;
    const value = { ...(getContext() || {}) },
      nextAuthorization = authorizationIdentity(value);
    // 会话/新建项目分别保留标签、内容、选中项、显隐、宽度及标签滚动；注销或更换授权才释放全部页面与请求。
    if (nextAuthorization !== authorizationKey) {
      ++mobileOpenChangeEpoch;
      mobileTasks?.dispose();
      mobileTasks = null;
      mobileSubagents?.dispose();
      mobileSubagents = null;
      // 授权变更时同步清空覆写、收起移动端变更/文件整页并推进代次，确保 inertState 恢复、内部 lastOverlayActive 归零且迟到 openChange 不误关新页。
      mobileOverride = null;
      mobile?.hide?.();
      mobileSubagentsOverlayActive = false;
      mobileTasksOverlayActive = false;
      mobileToolsOverlayActive = false;
      stopRequests.clear();
      readerTabs.clearContexts({ sync: false });
      authorizationKey = nextAuthorization;
    }
    const next = identity(value);
    if (next !== contextKey || !currentContext) {
      closePanelPopup();
      mobileTasks?.dispose();
      mobileTasks = null;
      // 主会话或新建项目切换时递增移动端打开代次并收起跨项目/跨会话覆写页，防止旧浮层滞留或迟到 openChange 回包反杀新上下文页面。
      ++mobileOpenChangeEpoch;
      if (mobileOverride || (!desktop() && mobileToolsOverlayActive)) {
        mobileOverride = null;
        mobile?.hide?.();
      }
      // 手机端保留列表整页的两种合法过渡：
      // 1) 挂起进入所属只读子智能体详情整页（H1 -> H2）；
      // 2) 非桌面端经捕获期 popstate 恢复回所属父会话列表整页（H2 -> H1，注意 Claude/AGY 切回瞬间 thread 可能暂为 null，不在此处按 subagentsEnabled 误杀）。
      // 若绕过 popstate 直接回主会话，isSuspended() 仍为 true，会落入销毁分支防止泄漏。
      const keepMobileSubagents = Boolean(
        mobileSubagents &&
          ((mobileSubagents.isSuspended?.() &&
            value.relatedViewKind === "subagent" &&
            value.relatedParentThreadId &&
            value.relatedParentThreadId === mobileSubagents.parentThreadId) ||
            (!desktop() &&
              !mobileSubagents.isSuspended?.() &&
              !value.relatedViewKind &&
              !value.creating &&
              value.threadId &&
              value.threadId === mobileSubagents.parentThreadId)),
      );
      if (!keepMobileSubagents) {
        mobileSubagents?.dispose();
        mobileSubagents = null;
      }
      readerLayout.finishDrag(false);
      contextKey = next;
      if (!contexts.has(next))
        contexts.set(next, {
          key: next,
          value,
          tabs: new Map(),
          active: null,
          expanded: false,
          width: readerLayout.getPreferredWidth(),
          scrollLeft: 0,
        });
      currentContext = contexts.get(next);
      currentContext.value = value;
      readerLayout.syncLayout();
    } else {
      currentContext.value = value;
      if (mobileSubagents?.isSuspended?.() && !value.relatedViewKind) {
        mobileSubagents.dispose();
        mobileSubagents = null;
      }
    }
    for (const context of contexts.values())
      for (const record of context.tabs.values()) record.renderer.setConnection?.(value.connected !== false);
    const active = currentContext.tabs.get(currentContext.active);
    if (active && ["launcher", "records", "task", "subagents"].includes(active.item.kind)) active.renderer.updateContext?.();
    mobileTasks?.updateContext();
    mobileSubagents?.updateContext();
    mobile?.updateContext();
  }

  function disposeActiveMobileSubagents() {
    // 仅销毁非挂起的移动端列表整页，避免与文件/变更/后台任务整页互相覆盖及 inert 互锁；
    // 挂起态（isSuspended=true）代表已进入只读子智能体详情 H2，保留以便从详情打开文件返回后仍可退回 H1。
    if (mobileSubagents && !mobileSubagents.isSuspended?.()) {
      mobileSubagents.dispose();
      mobileSubagents = null;
      mobileSubagentsOverlayActive = false;
    }
  }

  function open(name, { projectId = null } = {}) {
    if (!["files", "changes"].includes(name)) return;
    updateContext();
    const crossProjectId =
      typeof projectId === "string" &&
      projectId &&
      (currentContext?.value?.threadId || projectId !== (currentContext?.value?.projectId || ""))
        ? projectId
        : "";
    if (desktop()) {
      readerTabs.openTab({ kind: name, ...(crossProjectId ? { sourceProjectId: crossProjectId } : {}) });
    } else {
      ++mobileOpenChangeEpoch;
      disposeActiveMobileSubagents();
      mobileTasks?.dispose();
      mobileTasks = null;
      mobileSwitchDepth++;
      try {
        applyMobileOverride(crossProjectId ? { projectId: crossProjectId } : null);
        mobilePages().open(name);
      } finally {
        mobileSwitchDepth--;
        if (!mobileToolsOverlayActive && !mobileSwitchDepth) clearStaleMobileOverride();
      }
    }
  }

  function taskPageFor(item) {
    if (disposed) return;
    updateContext();
    if (!currentContext?.value.threadId || currentContext.value.creating) return;
    if (desktop()) return readerTabs.openTab(item);
    // 先推进移动端打开代次、释放互斥覆盖层并经 beforeOpen 关闭侧栏/弹层，再挂载后台任务页并锁工作区，避免迟到 openChange 反杀或备份脏 inert。
    ++mobileOpenChangeEpoch;
    disposeActiveMobileSubagents();
    mobile?.hide?.();
    beforeOpen?.();
    if (mobileTasks?.isClosing?.()) {
      mobileTasks.dispose();
      mobileTasks = null;
    }
    mobileTasks ||= mountMobileTaskView(workspace, {
      getContext: () => getContext() || {},
      read: options.readTasks,
      stop: options.stopTask,
      describeTask: options.describeTask,
      buildTaskActions: options.buildTaskActions,
      pending: stopRequests,
      onOverlayChange: active => {
        mobileTasksOverlayActive = active === true;
        options.onMobileOverlayChange?.(hasActiveMobileOverlay());
      },
      onClose: ({ restoreFocus = false } = {}) => {
        mobileTasks = null;
        mobileTasksOverlayActive = false;
        if (restoreFocus && !desktop() && !disposed) trigger.focus?.();
      },
    });
    mobileTasks.open(item);
  }

  function openTask(task) {
    if (typeof task?.id === "string" && task.id) return taskPageFor({ kind: "task", taskId: task.id, title: task.name || "后台任务" });
  }

  function openSubagents() {
    if (disposed) return;
    updateContext();
    // 关联会话整页（侧边/只读子智能体）中不嵌套打开子智能体列表，防止层级遮挡或会话身份错配。
    if (
      !currentContext?.value.threadId ||
      currentContext.value.creating ||
      currentContext.value.subagentsEnabled === false ||
      currentContext.value.relatedViewKind
    )
      return;
    if (desktop()) return readerTabs.openTab({ kind: "subagents" });
    if (mobileSubagents) {
      if (mobileSubagents.isClosing?.()) {
        mobileSubagents.dispose();
        mobileSubagents = null;
      } else {
        return;
      }
    }
    // 打开移动端列表整页（z-index:200）前先推进移动端打开代次并收起更高层级的后台任务或文件/变更整页，防止迟到 openChange 反杀与 inert 互锁。
    ++mobileOpenChangeEpoch;
    mobileTasks?.dispose();
    mobileTasks = null;
    mobile?.hide?.();
    beforeOpen?.({ keepMenu: true });
    mobileSubagents = mountMobileSubagentsView(workspace, {
      getContext: () => getContext() || {},
      read: options.readSubagents,
      getCachedSnapshot: options.getCachedSubagents,
      renderSubagentIcon: options.renderSubagentIcon,
      openSubagent: (agent, parentThreadId) => options.openSubagent?.(agent, parentThreadId),
      canResume: () => !desktop(),
      beforeResume: () => {
        // 从只读详情恢复列表整页前同步推进打开代次并冲刷残留的后台任务/文件/变更退出定时器，防止迟到 openChange 或退场兜底误还原 inert。
        ++mobileOpenChangeEpoch;
        mobileTasks?.dispose();
        mobileTasks = null;
        mobile?.hide?.();
      },
      onOverlayChange: (active, { notify = true } = {}) => {
        mobileSubagentsOverlayActive = active === true;
        if (notify) options.onMobileOverlayChange?.(hasActiveMobileOverlay());
      },
      onClose: ({ restoreFocus = false } = {}) => {
        mobileSubagents = null;
        mobileSubagentsOverlayActive = false;
        if (restoreFocus && !desktop() && !disposed) trigger.focus?.();
      },
    });
  }

  function openFile(path, line, { threadId = null, projectId = null } = {}) {
    if (disposed || typeof path !== "string" || !path) return;
    updateContext();
    // 仅跨会话（侧边/子智能体）或跨项目引用定位时写入 sourceThreadId / sourceProjectId；同上下文保持原 tabKey 不重复建标签。
    const crossThreadId = typeof threadId === "string" && threadId && threadId !== currentContext?.value?.threadId ? threadId : "";
    const crossProjectId =
      !crossThreadId &&
      typeof projectId === "string" &&
      projectId &&
      (currentContext?.value?.threadId || projectId !== (currentContext?.value?.projectId || ""))
        ? projectId
        : "";
    if (desktop()) {
      readerTabs.openTab({
        kind: "file",
        path,
        line,
        ...(crossThreadId ? { sourceThreadId: crossThreadId } : {}),
        ...(crossProjectId ? { sourceProjectId: crossProjectId } : {}),
      });
    } else {
      ++mobileOpenChangeEpoch;
      disposeActiveMobileSubagents();
      mobileTasks?.dispose();
      mobileTasks = null;
      mobileSwitchDepth++;
      try {
        applyMobileOverride(crossThreadId ? { threadId: crossThreadId } : crossProjectId ? { projectId: crossProjectId } : null);
        mobilePages().openFile(path, line);
      } finally {
        mobileSwitchDepth--;
        if (!mobileToolsOverlayActive && !mobileSwitchDepth) clearStaleMobileOverride();
      }
    }
  }

  // OPT-011：供引用「定位原内容」直接打开对应变更 Diff 标签或手机详情页；
  // 多仓场景自动剥离 repository/ 前缀，并真实校验差异是否存在，不存在时自动关闭空标签并返回 false 供降级打开文件。
  async function openChange(path, { section = "", repository = "", line = null, projectId = null } = {}) {
    if (disposed || typeof path !== "string" || !path) return false;
    updateContext();
    const repo = typeof repository === "string" ? repository.replace(/\/+$/u, "") : "";
    let repoPath = path.replaceAll("\\", "/");
    if (repo && repoPath.startsWith(`${repo}/`)) {
      repoPath = repoPath.slice(repo.length + 1);
    }
    const target = {
      path: repoPath,
      section: section || "unstaged",
      repository: repo,
      ...(Number.isSafeInteger(line) && line > 0 ? { line } : {}),
    };
    const crossProjectId =
      typeof projectId === "string" &&
      projectId &&
      (currentContext?.value?.threadId || projectId !== (currentContext?.value?.projectId || ""))
        ? projectId
        : "";
    if (desktop()) {
      const ctx = currentContext;
      const itemSpec = { kind: "change", file: target, ...(crossProjectId ? { sourceProjectId: crossProjectId } : {}) };
      const key = tabKey(itemSpec);
      const hadExisting = Boolean(ctx?.tabs?.has(key));
      const record = readerTabs.openTab({ ...itemSpec, deferOpen: true });
      if (!record?.renderer?.openChange) return false;
      // 回归防护（P1-3）：新建临时变更标签在 record 上标记 provisionalChange，
      // 避免并发双击“已无差异”新变更文件时后发请求因 hadExisting=true 跳过关标签而残留空标签；
      // 任一次 openChange 确认命中真实差异后立即清除该标记。
      if (!hadExisting) record.provisionalChange = true;
      // 回归防护（Fix-2 / P1-6）：为桌面端每个变更标签维护 per-record openChangeEpoch，
      // 双击同一变更文件触发并发 openChange 时，旧请求中止返回 false 不得反杀新请求正在加载的标签。
      const openEpoch = (record.openChangeEpoch || 0) + 1;
      record.openChangeEpoch = openEpoch;
      const loaded = await record.renderer.openChange(target);
      if (!loaded) {
        if (openEpoch === record.openChangeEpoch && record.provisionalChange && ctx?.tabs?.get(record.key) === record) {
          readerTabs.closeTab(record.key, false, ctx);
        }
        return false;
      }
      record.provisionalChange = false;
      return true;
    }
    const openEpoch = ++mobileOpenChangeEpoch;
    disposeActiveMobileSubagents();
    mobileTasks?.dispose();
    mobileTasks = null;
    // 回归防护（P1-4）：mobileSwitchDepth 仅包裹同步写入 mobileOverride 与同步切页前缀，绝不跨越 await，
    // 确保异步加载期间用户按返回/Esc/Android 返回退出覆盖层时 onOverlayChange(false) 正常清零 mobileOverride；
    // 并在 finally 兜底：若同步切页未激活覆盖层，立即清理 mobileOverride 防止跨项目上下文泄漏。
    let openPromise;
    mobileSwitchDepth++;
    try {
      applyMobileOverride(crossProjectId ? { projectId: crossProjectId } : null);
      openPromise = mobilePages().openChange(target);
    } finally {
      mobileSwitchDepth--;
      if (!mobileToolsOverlayActive && !mobileSwitchDepth) clearStaleMobileOverride();
    }
    const loaded = await openPromise;
    if (!loaded) {
      // 回归防护（W5-4）：仅当本次仍为移动端最新打开意图时才隐藏变更页并清理覆盖上下文，
      // 防止异步刷新期间用户已切换到另一变更/文件后被旧请求的 false 返回反杀关闭新页面。
      if (openEpoch === mobileOpenChangeEpoch) {
        mobile?.hide?.();
        clearStaleMobileOverride();
      }
      return false;
    }
    return true;
  }

  // OPT-011：手机端吸底「返回会话」按钮一键同步关闭全屏文件/变更/后台任务整页，立即解除主会话 inert 并同步浮层回调。
  function closeAllMobileScreens() {
    if (disposed) return;
    ++mobileOpenChangeEpoch;
    disposeActiveMobileSubagents();
    mobileTasks?.dispose();
    mobileTasks = null;
    mobile?.hide?.();
    clearStaleMobileOverride();
    options.onMobileOverlayChange?.(hasActiveMobileOverlay());
  }

  function activateThreadTab(threadId) {
    return readerTabs.activateThreadTab(threadId);
  }
  function openSideThread(item, openOptions) {
    return readerTabs.openThreadTab(item, "side", openOptions);
  }
  function openSubagent(item, openOptions) {
    return readerTabs.openThreadTab(item, "subagent", openOptions);
  }

  function openSideCreation({ requestId, onClose }) {
    if (!desktop() || disposed || !getContext()?.threadId) return null;
    // 用户要求 PC 新建也直接进入右侧标签：这里只展示原操作的等待状态，不另发创建请求、不禁用主聊天。
    const record = readerTabs.openTab({ kind: "side-creation", requestId, title: "新建侧边会话", onClose });
    const context = currentContext,
      tabs = context.tabs;
    return {
      isVisible: () => !disposed && currentContext === context && context.key === identity() && desktop() && context.expanded,
      update(unknown, detail = {}) {
        if (tabs.get(record.key) === record) record.renderer.update(unknown, detail);
      },
      close() {
        if (tabs.get(record.key) === record) readerTabs.closeTab(record.key, false, context);
      },
    };
  }

  function findContextForTarget(target = null) {
    if (disposed) return null;
    if (!target || (!target.threadId && !target.projectId)) return currentContext;
    const targetThreadId = typeof target.threadId === "string" ? target.threadId : "";
    const targetProjectId = !targetThreadId && typeof target.projectId === "string" ? target.projectId : "";
    const auth = authorizationKey || authorizationIdentity();
    for (const ctx of contexts.values()) {
      if (authorizationIdentity(ctx.value) !== auth) continue;
      if (targetThreadId && ctx.value?.threadId === targetThreadId) return ctx;
      if (targetProjectId && ctx.value?.creating && ctx.value?.projectId === targetProjectId) return ctx;
    }
    if (currentContext && authorizationIdentity(currentContext.value) === auth) {
      if (targetThreadId && currentContext.value?.threadId === targetThreadId) return currentContext;
      if (targetProjectId && currentContext.value?.creating && currentContext.value?.projectId === targetProjectId) return currentContext;
    }
    return null;
  }

  function getOpenFilePaths(target = null) {
    const context = findContextForTarget(target);
    if (!context?.tabs?.size) return [];
    const records = [...context.tabs.values()]
      .filter(record => record?.item?.kind === "file" || record?.item?.kind === "change")
      .sort((left, right) => {
        const leftActive = left.key === context.active ? 1 : 0;
        const rightActive = right.key === context.active ? 1 : 0;
        if (leftActive !== rightActive) return rightActive - leftActive;
        return (right.lastActiveAt || 0) - (left.lastActiveAt || 0);
      });
    const seen = new Set();
    const paths = [];
    for (const record of records) {
      const rawPath =
        record.item.kind === "file"
          ? record.item.path
          : record.item.file?.repository
            ? `${record.item.file.repository}/${record.item.file.path}`
            : record.item.file?.path;
      const normalized = typeof rawPath === "string" ? rawPath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "") : "";
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      paths.push(normalized);
    }
    return paths;
  }

  function getCachedChanges(target = null) {
    if (disposed) return [];
    const context = findContextForTarget(target);
    const seen = new Set();
    const list = [];
    const appendFrom = entries => {
      if (!Array.isArray(entries)) return;
      for (const entry of entries) {
        const path = typeof entry?.path === "string" ? entry.path.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "") : "";
        if (!path || seen.has(path)) continue;
        seen.add(path);
        list.push({ path, status: typeof entry?.status === "string" && entry.status ? entry.status : "M" });
      }
    };
    if (context?.tabs?.size) {
      const changesTab = context.tabs.get(tabKey({ kind: "changes" }));
      appendFrom(changesTab?.renderer?.getCachedChanges?.(target));
    }
    if (!list.length) {
      appendFrom(mobile?.getCachedChanges?.(target));
    }
    return list;
  }

  updateContext();

  return {
    open,
    openFile,
    openChange,
    closeAllMobileScreens,
    activateThreadTab,
    openSideThread,
    openSubagent,
    openSubagents,
    openSideCreation,
    updateContext,
    getOpenFilePaths,
    getCachedChanges,
    syncReaderBounds: syncOptions => (disposed ? null : readerLayout.syncBoundsForSidebarChange(syncOptions)),
    openTask,
    openTaskRecords: () => taskPageFor({ kind: "records" }),
    hasMobileOverlay: hasActiveMobileOverlay,
    hasSuspendedMobileSubagents: (parentThreadId = null) =>
      !disposed &&
      !desktop() &&
      Boolean(mobileSubagents?.isSuspended?.() && (!parentThreadId || mobileSubagents.parentThreadId === parentThreadId)),
    hideMobileOverlays() {
      if (disposed) return;
      ++mobileOpenChangeEpoch;
      mobileTasks?.dispose();
      mobileTasks = null;
      mobile?.hide?.();
      clearStaleMobileOverride();
    },
    preparePopState(event) {
      if (!disposed) mobileSubagents?.handlePopState?.(event);
    },
    onRelatedExitFinished() {
      if (!disposed) mobileSubagents?.onExitTransitionFinished?.();
    },
    updateSubagents(data, loadedAtMs = Date.now()) {
      if (disposed || !data?.threadId || authorizationKey !== authorizationIdentity()) return;
      for (const context of contexts.values()) {
        if (authorizationIdentity(context.value) !== authorizationKey || context.value.threadId !== data.threadId) continue;
        context.tabs.get(tabKey({ kind: "subagents" }))?.renderer.applySnapshot?.(data, loadedAtMs);
      }
      if (mobileSubagents?.parentThreadId === data.threadId) {
        mobileSubagents.applySnapshot(data, loadedAtMs);
      }
    },
    workspaceChanged(watchId) {
      if (disposed) return;
      for (const context of contexts.values()) for (const record of context.tabs.values()) record.renderer.workspaceChanged?.(watchId);
      mobile?.workspaceChanged?.(watchId);
    },
    updateThreadTitle(threadId, title, source) {
      if (disposed || authorizationKey !== authorizationIdentity()) return false;
      let changed = false;
      for (const context of contexts.values()) {
        if (authorizationIdentity(context.value) !== authorizationKey) continue;
        changed = context.tabs.get(tabKey({ kind: "side", threadId }))?.updateTitle(title, source) || changed;
      }
      return changed;
    },
    updateThreadStatus(threadId, snapshot) {
      if (disposed || authorizationKey !== authorizationIdentity()) return;
      for (const context of contexts.values()) {
        if (authorizationIdentity(context.value) !== authorizationKey) continue;
        context.tabs.get(tabKey({ kind: "side", threadId }))?.updateState(snapshot, "related");
      }
    },
    closeThread(threadId, kind = "side", parentThreadId = getContext()?.threadId) {
      if (disposed || authorizationKey !== authorizationIdentity()) return;
      // 关闭回执可能在用户切换主会话后到达，只释放原所属主会话的标签，不能借用当前上下文。
      // 原生确认关闭传 null，按会话 ID 清理当前授权下所有保留标签，不依赖菜单是否已登记父关联。
      for (const context of contexts.values())
        if (
          (parentThreadId === null || context.value.threadId === parentThreadId) &&
          authorizationIdentity(context.value) === authorizationKey
        )
          readerTabs.closeTab(tabKey({ kind, threadId }), parentThreadId !== null && context === currentContext, context);
    },
    removeThreadContext(threadId) {
      if (disposed || !threadId || authorizationKey !== authorizationIdentity()) return;
      const closed = [];
      let affectedCurrent = false;
      for (const [key, context] of [...contexts.entries()]) {
        if (authorizationIdentity(context.value) !== authorizationKey) continue;
        if (context.value.threadId === threadId) {
          if (currentContext === context) closePanelPopup();
          context.active = null;
          context.expanded = false;
          for (const record of context.tabs.values()) {
            record.renderer.dispose();
            record.tab.remove();
            record.view.remove();
            closed.push(record);
          }
          context.tabs.clear();
          contexts.delete(key);
          if (currentContext === context) {
            currentContext = null;
            affectedCurrent = true;
          }
        } else {
          for (const kind of ["side", "subagent"]) {
            readerTabs.closeTab(tabKey({ kind, threadId }), false, context);
          }
        }
      }
      if (mobileSubagents && (mobileSubagents.parentThreadId === threadId || affectedCurrent)) {
        mobileSubagents.dispose();
        mobileSubagents = null;
        mobileSubagentsOverlayActive = false;
      }
      if (affectedCurrent) {
        ++mobileOpenChangeEpoch;
        mobileTasks?.dispose();
        mobileTasks = null;
        mobile?.hide?.();
        clearStaleMobileOverride();
        readerLayout.syncLayout();
      }
      for (const record of closed) record.item.onClose?.();
    },
    close: () =>
      desktop() ? readerTabs.hidePanel() : mobileSubagents ? mobileSubagents.back() : mobileTasks ? mobileTasks.back() : mobile?.close(),
    dispose(disposeOptions = undefined) {
      if (disposed) return;
      readerLayout.finishReaderMotion({ completeExit: false });
      readerLayout.finishDrag(false);
      mobileTasks?.dispose();
      mobileTasks = null;
      mobileSubagents?.dispose();
      mobileSubagents = null;
      mobileSubagentsOverlayActive = false;
      mobileTasksOverlayActive = false;
      mobileToolsOverlayActive = false;
      stopRequests.clear();
      readerTabs.clearContexts(disposeOptions);
      mobile?.dispose();
      disposed = true;
      readerTabs.disposeListeners();
      readerLayout.dispose();
      toggle.remove();
      dock.remove();
    },
  };
}

export function mountWorkspacePreview(options, target) {
  // 独立预览复用原有文件/差异渲染器，只接收固定来源；不加载聊天，不创建新的原生会话。
  const embedded = { id: "independent-preview", onClose() {} };
  const renderer = target.kind === "change" ? mountSessionToolPages({ ...options, embedded }) : mountSessionFiles({ ...options, embedded });
  const open = () =>
    target.kind === "change"
      ? renderer.openChange({ path: target.path, section: target.section, repository: target.repository || "" })
      : renderer.openFile(target.path, target.line);
  renderer.setVisible?.(true);
  void open();
  return { dispose: () => renderer.dispose(), refresh: open };
}
