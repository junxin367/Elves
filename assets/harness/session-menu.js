import { isAndroidContainer } from "./platform.js";
import { menuHorizontalLeft } from "./ui/position.js";
import { icon } from "./ui/icons.js";
import { formatDurationMs } from "./format.js";
import { normalizeSessionStatus, sessionStatusPresentation } from "./session-status.js";
import { backgroundTaskCount, normalizeBackgroundTasks, updateSessionMenuAria } from "./background-tasks.js";

let menuSequence = 0;

function element(tag, className = "", text = "") {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}
const nonempty = value => typeof value === "string" && value.trim().length > 0;
const finiteTime = value => Number.isFinite(value) && value >= 0;
// 用户要求全站耗时统一为紧凑英文 d/h/m/s，子智能体与后台任务执行时间复用 formatDurationMs 整秒模式。
function duration(ms) {
  return formatDurationMs(Math.max(0, Number(ms) || 0), { precision: "seconds", fallback: "0s" });
}
function menuResponse(value, threadId) {
  const validItem = item => item && nonempty(item.id);
  if (
    !value ||
    value.ok !== true ||
    value.threadId !== threadId ||
    !Array.isArray(value.subagents) ||
    !value.subagents.every(validItem) ||
    (value.completedSubagents != null &&
      (!Array.isArray(value.completedSubagents) ||
        !value.completedSubagents.every(validItem) ||
        value.completedSubagents.length !== value.completedSubagentCount)) ||
    !Array.isArray(value.sideThreads) ||
    !value.sideThreads.every(validItem) ||
    (value.subagentsComplete != null && typeof value.subagentsComplete !== "boolean") ||
    (value.subagentsLoading != null && typeof value.subagentsLoading !== "boolean") ||
    (value.subagentsError != null && typeof value.subagentsError !== "string") ||
    (value.sideThreadsComplete != null && typeof value.sideThreadsComplete !== "boolean") ||
    (value.sideThreadsError != null && typeof value.sideThreadsError !== "string") ||
    !Number.isInteger(value.completedSubagentCount) ||
    value.completedSubagentCount < 0
  ) {
    throw new Error("会话菜单数据格式无效，请重试。");
  }
  return {
    ...value,
    subagents: [...value.subagents],
    completedSubagents: [...(value.completedSubagents || [])],
    sideThreads: [...value.sideThreads],
  };
}
function menuSignature(data) {
  return JSON.stringify({ ...data, subagents: data.subagents.map(({ elapsedMs, ...item }) => item) });
}

export function mountSessionMenu({
  trigger,
  getContext,
  getBackgroundTasks,
  load,
  openChanges,
  openBrowser,
  openFiles,
  openSubagent,
  openSubagents,
  createSideThread,
  openSideThread,
  closeSideThread,
  renameSideThread,
  beforeOpen,
  onError,
  onData,
  cache,
  renderSubagentIcon,
  openTask,
  openTaskRecords,
  disposeTasks,
  observeTaskEvent,
}) {
  let disposed = false,
    opened = false,
    owner = "",
    authorization = "",
    context = null,
    cached = null;
  let suspended = false,
    covered = false,
    renderPending = false;
  let ticker = null,
    press = null,
    suppressedClick = null,
    blockedContext = null;
  let positionFrame = null,
    positionSignature = "";
  let backgroundSource = null,
    backgroundScope = "",
    backgroundSummary = "",
    backgroundConnected = false;
  let backgroundItems = [],
    backgroundSampledAtMs = 0,
    backgroundSignature = "",
    backgroundGroup = null;
  const backgroundTimes = [];
  const retiredBackgroundSources = new WeakSet();
  const backgroundClock = () => globalThis.performance?.now?.() ?? Date.now();
  const entries = new Map(),
    maxEntries = 32,
    refreshAgeMs = 30000;
  let contextSource = null,
    contextItem = null,
    contextPosition = null,
    message = "";
  const times = [],
    mutationButtons = new Map(),
    listeners = [];
  const originalAria = new Map(["aria-haspopup", "aria-expanded", "aria-controls"].map(name => [name, trigger.getAttribute(name)]));
  const layer = element("div", "session-related-menu-layer");
  const menu = element("div", "session-related-menu");
  // 方案 B 收口：侧边会话右键并入公共 .ui-menu.thread-row-popup 视觉体系，复用公共菜单项 DOM 结构、图标列与危险语义色。
  const actionMenu = element("div", "ui-menu session-related-menu session-related-menu-context thread-row-popup");
  const actionList = element("div", "menu-group popup-list");
  const contextActionButton = (label, iconName, danger = false) => {
    const node = element(
      "button",
      `menu-item popup-option${danger ? " menu-item-danger popup-option-danger session-related-menu-danger" : ""}`,
    );
    node.type = "button";
    node.tabIndex = -1;
    node.setAttribute("role", "menuitem");
    node.setAttribute("aria-label", label);
    const glyph = icon(iconName);
    glyph.classList?.add("menu-icon");
    const labelWrap = element("span", "menu-item-label popup-option-label");
    labelWrap.append(element("span", "menu-item-name", label));
    node.append(glyph, labelWrap);
    return node;
  };
  const renameAction = contextActionButton("重命名", "edit", false);
  const closeAction = contextActionButton("关闭会话", "closeCircle", true);
  const id = `session-related-menu-${++menuSequence}`;
  layer.hidden = true;
  layer.inert = true;
  menu.id = id;
  menu.tabIndex = -1;
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "会话菜单");
  actionMenu.hidden = true;
  actionMenu.inert = true;
  actionMenu.setAttribute("aria-label", "侧边会话操作");
  actionList.setAttribute("role", "menu");
  actionList.setAttribute("aria-label", "侧边会话操作");
  // 侧边复用同一重命名弹窗，旧命名保护通过显式“恢复自动命名”解除，不在读取列表时自动清除。
  renameAction.hidden = typeof renameSideThread !== "function";
  actionList.append(renameAction, closeAction);
  actionMenu.append(actionList);
  layer.append(menu, actionMenu);
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-controls", id);
  const androidContainer = () => isAndroidContainer();
  // 与 session-tools.js 保持一致：Android 容器（含横屏/平板宽屏）无桌面标签栏，会话菜单按移动端模式展示。
  const desktop = () => !globalThis.matchMedia?.("(max-width: 760px)").matches && !androidContainer();
  // 用户要求 PC 保持常驻展开；手机端从菜单进入子页面及返回同样保持展开，但点击、滑动或滚动主会话区域中菜单以外的位置应关闭。
  const pinned = () => true;

  function listen(target, name, handler, options) {
    target.addEventListener(name, handler, options);
    listeners.push(() => target.removeEventListener(name, handler, options));
  }
  function report(error) {
    if (typeof onError === "function") {
      try {
        onError(error instanceof Error ? error : new Error(String(error)));
      } catch {}
    }
  }
  function readContext() {
    let value;
    try {
      value = getContext?.() || {};
    } catch (error) {
      report(error);
      value = {};
    }
    const deviceId = nonempty(value.deviceId) ? value.deviceId : "";
    const cacheScope = nonempty(value.cacheScope) ? value.cacheScope : "";
    const threadId = nonempty(value.threadId) ? value.threadId : "";
    return {
      deviceId,
      cacheScope,
      threadId,
      readOnly: value.readOnly === true,
      relatedEnabled: value.relatedEnabled !== false,
      subagentsEnabled: value.subagentsEnabled ?? value.relatedEnabled !== false,
      subagentsPending: value.subagentsPending === true,
      sideThreadsEnabled: value.sideThreadsEnabled ?? value.relatedEnabled !== false,
      sideThreadView: value.sideThreadView === true,
      taskRecordsAvailable: value.taskRecordsAvailable !== false,
      createPending: value.createPending === true,
      relatedScope: nonempty(value.relatedScope) ? value.relatedScope : "",
      authorization: JSON.stringify([deviceId, cacheScope]),
      connected: value.connected === true,
      owner: JSON.stringify([
        deviceId,
        cacheScope,
        threadId,
        value.subagentsEnabled ?? value.relatedEnabled !== false,
        value.sideThreadsEnabled ?? value.relatedEnabled !== false,
        value.relatedScope || "",
      ]),
    };
  }
  function syncContext() {
    if (suspended) return context;
    const rawNext = readContext();
    const authorizationChanged = rawNext.authorization !== authorization;
    // 用户要求关联整页叠在原菜单上；被覆盖时保留主会话身份，不能改成子页菜单，授权变化仍立即清理。
    if (covered && !authorizationChanged && context) return context;
    // 同一会话返回或切回后等待 /api/read/thread 返回能力声明期间，保留已确认开启的 subagentsEnabled，
    // 防止短暂回落为禁用态导致菜单子智能体列表闪现置灰/清空（UI-007）。
    const keepPendingSubagents = Boolean(
      !authorizationChanged &&
        context &&
        context.threadId &&
        context.threadId === rawNext.threadId &&
        context.subagentsEnabled === true &&
        rawNext.subagentsEnabled === false &&
        rawNext.subagentsPending === true,
    );
    const next = keepPendingSubagents
      ? {
          ...rawNext,
          subagentsEnabled: true,
          owner: JSON.stringify([
            rawNext.deviceId,
            rawNext.cacheScope,
            rawNext.threadId,
            true,
            rawNext.sideThreadsEnabled,
            rawNext.relatedScope,
          ]),
        }
      : rawNext;
    const changed = next.owner !== owner;
    if (authorizationChanged) {
      authorization = next.authorization;
      entries.clear();
    }
    if (next.owner !== owner) {
      const previous = entries.get(owner);
      if (previous && opened) previous.scrollTop = menu.scrollTop;
      owner = next.owner;
      cached = entries.get(owner)?.snapshot || null;
      message = "";
      times.length = 0;
      mutationButtons.clear();
      if (opened) close(false, authorizationChanged, { immediate: authorizationChanged });
      menu.replaceChildren();
      const domCache = menu._sessionMenuCache;
      if (domCache) {
        domCache.toolsGroup = null;
        domCache.toolButtons.clear();
        domCache.backgroundList = null;
        domCache.backgroundCountNode = null;
        domCache.backgroundRows.clear();
      }
      if (typeof backgroundGroup !== "undefined") backgroundGroup = null;
      if (typeof backgroundTimes !== "undefined") backgroundTimes.length = 0;
      if (menu.dataset) delete menu.dataset.renderSignature;
    }
    context = next;
    if (changed && opened && pinned()) render({ restoreScroll: true });
    if (changed && cached) onData?.(cached.data, cached.loadedAtMs);
    return next;
  }
  const canRead = value =>
    !!(value?.deviceId && value.cacheScope && value.threadId && (value.subagentsEnabled || value.sideThreadsEnabled));
  const canMutate = value => canRead(value) && value.sideThreadsEnabled && value.connected && !value.readOnly;
  function entryFor(value = syncContext()) {
    if (!canRead(value)) return null;
    let entry = entries.get(value.owner);
    if (!entry)
      entry = {
        context: value,
        snapshot: null,
        revision: 0,
        subagentsExpanded: true,
        completedSubagentsExpanded: false,
        dirty: true,
        request: null,
        restoring: null,
        restored: false,
        again: false,
      };
    entries.delete(value.owner);
    entries.set(value.owner, entry);
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      entries.delete(oldest);
    }
    return entry;
  }
  function accepts(entry, revision = entry.revision) {
    return (
      !disposed &&
      entry.revision === revision &&
      readContext().authorization === entry.context.authorization &&
      entries.get(entry.context.owner) === entry
    );
  }
  function save(entry) {
    const data = entry.snapshot.data;
    const completedSubagents = data.completedSubagents.filter(item => item.ephemeral === false);
    try {
      Promise.resolve(
        cache?.put?.(entry.context.cacheScope, entry.context.threadId, {
          version: 3,
          ...entry.snapshot,
          data: {
            ...data,
            subagents: data.subagents.filter(item => item.ephemeral === false),
            completedSubagents,
            completedSubagentCount: completedSubagents.length,
            sideThreads: [],
            subagentsComplete: false,
            subagentsLoading: false,
            subagentsError: null,
            subagentsStale: true,
            sideThreadsComplete: false,
            sideThreadsError: null,
          },
        }),
      ).catch(() => {});
    } catch {}
  }
  function applySnapshot(entry, snapshot, persist = false) {
    const previous = entry.snapshot;
    if (snapshot.data.sideThreadsComplete === false && previous) {
      // 读取失败时保留上次明确为持久的侧边行；成功的完整列表才可移除，不让失败快照清空标签关系。
      const current = new Set(snapshot.data.sideThreads.map(item => item.id));
      snapshot = {
        ...snapshot,
        data: {
          ...snapshot.data,
          sideThreads: [
            ...snapshot.data.sideThreads,
            ...previous.data.sideThreads.filter(item => item.ephemeral === false && !current.has(item.id)),
          ],
        },
      };
    }
    if (
      snapshot.data.subagentsError &&
      previous &&
      (previous.data.subagents.length > 0 || previous.data.completedSubagentCount > 0) &&
      !snapshot.data.subagents.length &&
      !snapshot.data.completedSubagentCount
    ) {
      // 保留上次有条目的子智能体快照时同步保留 previous.loadedAtMs，防止运行耗时回退或反超覆写列表页更新鲜快照。
      snapshot = {
        ...snapshot,
        loadedAtMs: previous.loadedAtMs,
        data: {
          ...snapshot.data,
          subagents: previous.data.subagents,
          completedSubagents: previous.data.completedSubagents,
          completedSubagentCount: previous.data.completedSubagentCount,
          subagentsStale: true,
        },
      };
    }
    const changed = !previous || menuSignature(previous.data) !== menuSignature(snapshot.data);
    entry.snapshot = snapshot;
    if (persist) save(entry);
    if (!owns(entry.context.owner)) return;
    const previousMessage = message;
    cached = snapshot;
    message = "";
    if (changed) onData?.(snapshot.data, snapshot.loadedAtMs);
    if (opened && !changed) {
      for (const time of times) {
        time.item = snapshot.data.subagents.find(item => item.id === time.item.id) || time.item;
        time.loadedAtMs = snapshot.loadedAtMs;
      }
    }
    if (opened && (changed || previousMessage || menu.querySelector(".session-related-menu-status"))) render();
    else if (opened) {
      updatePermissions();
      updateTimes();
    }
  }
  function restore(entry) {
    if (!entry || entry.snapshot || entry.restored || typeof cache?.get !== "function") return null;
    if (entry.restoring) return entry.restoring;
    const revision = entry.revision;
    entry.restoring = Promise.resolve()
      .then(() => cache.get(entry.context.cacheScope, entry.context.threadId))
      .then(saved => {
        if (!accepts(entry, revision) || entry.snapshot || saved?.version !== 3 || !finiteTime(saved.loadedAtMs)) return;
        applySnapshot(entry, { data: menuResponse(saved.data, entry.context.threadId), loadedAtMs: saved.loadedAtMs });
      })
      .catch(() => {})
      .finally(() => {
        entry.restoring = null;
        entry.restored = true;
      });
    return entry.restoring;
  }
  function owns(expected) {
    return !disposed && syncContext().owner === expected;
  }
  function cancelPress({ suppress = false, blockContext = false } = {}) {
    if (!press) return;
    if (suppress) suppressedClick = { button: press.button, until: Date.now() + 2000 };
    if (blockContext) blockedContext = { button: press.button, until: Date.now() + 2000 };
    clearTimeout(press.timer);
    press = null;
  }
  function hideContext(restoreFocus = false) {
    const source = contextSource;
    const focusedInAction = !!actionMenu.contains?.(document.activeElement);
    actionMenu.hidden = true;
    actionMenu.inert = true;
    contextSource = null;
    contextItem = null;
    contextPosition = null;
    source?.setAttribute("aria-expanded", "false");
    if (restoreFocus && source?.isConnected && opened) source.focus();
    else if (focusedInAction && typeof document.activeElement?.blur === "function") document.activeElement.blur();
  }
  function close(restoreFocus = false, force = false, { immediate = false } = {}) {
    // 两端普通工具操作、页面点击、切换会话和返回不自动关闭；图标及生命周期清理显式关闭。
    if (!force && pinned()) return;
    stopPositionTracking();
    if (!opened) {
      cancelPress();
      return;
    }
    opened = false;
    suspended = false;
    renderPending = false;
    clearInterval(ticker);
    ticker = null;
    cancelPress();
    hideContext();
    trigger.setAttribute("aria-expanded", "false");
    // 鉴权/设备切换强关须立刻清屏防旧鉴权数据残留或淡出期间内容塌陷空白；普通关闭走 120ms 淡出且立即置 inert 防误点。
    if (immediate) layer.classList?.add("ui-menu-no-exit");
    else layer.classList?.remove("ui-menu-no-exit");
    layer.inert = true;
    if (layer.hasAttribute("popover")) {
      try {
        layer.hidePopover();
      } catch {}
    }
    layer.classList.remove("session-related-menu-suspended");
    layer.hidden = true;
    if (restoreFocus && trigger.isConnected && !trigger.disabled) trigger.focus();
  }
  function suspend() {
    if (!opened || suspended) return;
    stopPositionTracking();
    suspended = true;
    cancelPress();
    hideContext();
    trigger.setAttribute("aria-expanded", "false");
    if (layer.hasAttribute("popover")) {
      try {
        layer.hidePopover();
      } catch {}
    }
    layer.classList.add("session-related-menu-suspended");
    layer.hidden = true;
    layer.inert = true;
  }
  function resume({ focus = true } = {}) {
    if (!opened || !suspended) return;
    suspended = false;
    layer.classList.remove("session-related-menu-suspended", "ui-menu-no-exit");
    layer.inert = covered;
    layer.hidden = false;
    (trigger.closest("dialog") || document.body).append(layer);
    if (layer.hasAttribute("popover")) {
      try {
        layer.showPopover();
      } catch {
        layer.removeAttribute("popover");
      }
    }
    trigger.setAttribute("aria-expanded", "true");
    startPositionTracking();
    (window.requestAnimationFrame || (cb => setTimeout(cb, 16)))(() => {
      if (opened && !suspended) {
        fit();
        // 打开侧边时菜单保留原状态，但不能把焦点从侧边输入框移回菜单。
        if (focus && opened && !suspended && !covered) focusEdge(false);
      }
    });
  }
  function updatePermissions() {
    for (const [button, kind] of mutationButtons) {
      button.disabled =
        !canMutate(context) ||
        (kind === "create" &&
          (context.createPending || cached?.data.canCreateSideThread === false || typeof createSideThread !== "function"));
    }
    renameAction.disabled = !canMutate(context) || typeof renameSideThread !== "function";
    closeAction.disabled = !canMutate(context) || typeof closeSideThread !== "function";
    if (closeAction.disabled) hideContext();
  }
  function updateTimes() {
    const now = Date.now();
    for (const { node, item, loadedAtMs } of times) {
      const elapsed = finiteTime(item.elapsedMs)
        ? item.elapsedMs + Math.max(0, now - loadedAtMs)
        : finiteTime(item.startedAtMs)
          ? Math.max(0, now - item.startedAtMs)
          : 0;
      const text =
        item.status === "unknown" ? "状态暂不可用" : item.status === "waiting" ? `等待 · ${duration(elapsed)}` : duration(elapsed);
      if (node.textContent !== text) node.textContent = text;
    }
    updateBackgroundTimes();
  }
  function updateBackgroundTimes() {
    const delta = Math.max(0, backgroundClock() - backgroundSampledAtMs);
    const byId = new Map(backgroundItems.map(item => [item.id, item]));
    for (const { node, id } of backgroundTimes) {
      const item = byId.get(id);
      const known = item && finiteTime(item.elapsedMs);
      const text = known ? duration(item.elapsedMs + delta) : "—";
      const title = known ? "执行时间" : "未获取到任务开始时间";
      if (node.textContent !== text) node.textContent = text;
      if (node.title !== title) node.title = title;
    }
  }
  function syncBackgroundTasks(renderChanges = true) {
    let value = null;
    try {
      value = getBackgroundTasks?.() || null;
    } catch {}
    const scope = typeof value?.scope === "string" ? value.scope : "";
    const live = !!scope && value?.connected === true;
    const source = live ? (Array.isArray(value.items) ? value.items : value.snapshot || null) : null;
    const summary = live ? value.summary : "";
    const reason = live && typeof value.reason === "string" ? value.reason : "";
    if ((trigger.getAttribute("data-background-list-error") || "") !== reason) {
      if (reason) trigger.setAttribute("data-background-list-error", reason);
      else trigger.removeAttribute("data-background-list-error");
      updateSessionMenuAria(trigger);
    }
    if ((!live || backgroundScope !== scope) && backgroundSource && typeof backgroundSource === "object")
      retiredBackgroundSources.add(backgroundSource);
    if (backgroundSource === source && backgroundScope === scope && backgroundSummary === summary && backgroundConnected === live) return;
    backgroundSource = source;
    backgroundScope = scope;
    backgroundSummary = summary;
    backgroundConnected = live;
    // 重新连上事件通道不等于已取得新快照；断线/会话切换前的同一份记录不得重新点亮运行提示。
    const fresh = !source || typeof source !== "object" || !retiredBackgroundSources.has(source);
    backgroundItems = live && fresh ? normalizeBackgroundTasks(value.items, summary) : [];
    backgroundSampledAtMs = backgroundClock();
    const count = backgroundTaskCount(backgroundItems);
    trigger.classList.toggle("has-background-tasks", backgroundItems.length > 0);
    if (count == null) trigger.removeAttribute("data-background-task-count");
    else trigger.setAttribute("data-background-task-count", String(count));
    updateSessionMenuAria(trigger);
    const signature = JSON.stringify(backgroundItems.map(({ elapsedMs, ...item }) => item));
    const changed = backgroundSignature !== signature;
    backgroundSignature = signature;
    // 任务快照不进入关联会话持久缓存；更新执行时间不重建菜单，保留焦点与阅读位置。
    if (opened && renderChanges && changed) renderBackgroundTasks();
    else if (opened) updateBackgroundTimes();
  }
  function renderBackgroundTasks({ attach = true } = {}) {
    backgroundTimes.length = 0;
    const domCache =
      menu._sessionMenuCache ||
      (menu._sessionMenuCache = {
        toolsGroup: null,
        toolButtons: new Map(),
        backgroundList: null,
        backgroundCountNode: null,
        backgroundRows: new Map(),
      });
    // 没有运行任务时隐藏整个分组。点真实任务直接看详情；旧数量摘要没有任务身份，不作为按钮。
    if (!backgroundItems.length) {
      backgroundGroup?.remove();
      backgroundGroup = null;
      domCache.backgroundList = null;
      domCache.backgroundCountNode = null;
      domCache.backgroundRows.clear();
      if (attach && opened) fit();
      return null;
    }
    if (!backgroundGroup) {
      backgroundGroup = section("后台任务", null, null);
      backgroundGroup.classList.add("session-related-menu-background");
      domCache.backgroundList = element("div", "session-related-menu-background-list");
      domCache.backgroundList.setAttribute("role", "list");
      domCache.backgroundList.setAttribute("aria-label", "后台任务");
      backgroundGroup.append(domCache.backgroundList);
    }
    const backgroundList = domCache.backgroundList;
    const backgroundRows = domCache.backgroundRows;
    const count = backgroundTaskCount(backgroundItems);
    const header = backgroundGroup.querySelector(".session-related-menu-group-header");
    if (count != null) {
      if (!domCache.backgroundCountNode)
        domCache.backgroundCountNode = element("span", "session-related-menu-background-count", String(count));
      else if (domCache.backgroundCountNode.textContent !== String(count)) domCache.backgroundCountNode.textContent = String(count);
      if (header && !header.contains(domCache.backgroundCountNode)) header.append(domCache.backgroundCountNode);
    } else if (domCache.backgroundCountNode) {
      domCache.backgroundCountNode.remove();
      domCache.backgroundCountNode = null;
    }
    // 后台任务列表增删时按任务 id 原位复用未变化的行按钮，避免悬停其他后台任务时 hover 高亮闪烁。
    const interactive = typeof openTask === "function" && Array.isArray(backgroundSource);
    const desiredRows = [];
    const seenKeys = new Set();
    for (const item of backgroundItems) {
      const rowKey = `${interactive ? "btn" : "div"}:${backgroundScope}:${item.id}`;
      seenKeys.add(rowKey);
      let entry = backgroundRows.get(rowKey);
      if (!entry) {
        const row = element(interactive ? "button" : "div", "session-related-menu-item session-related-menu-background-task");
        const state = { item };
        if (interactive) {
          const expected = backgroundScope;
          row.type = "button";
          row.tabIndex = -1;
          row.setAttribute("role", "menuitem");
          row.dataset.menuKey = `task:${item.id}`;
          row.addEventListener("click", event => {
            event.preventDefault();
            event.stopPropagation();
            syncBackgroundTasks();
            const current = state.item;
            if (!row.isConnected || expected !== backgroundScope || !backgroundItems.some(r => r.id === current.id)) return;
            openTask({ id: current.id, name: current.name });
          });
        } else row.setAttribute("role", "listitem");
        const iconNode = icon(item.icon);
        const name = element("span", "session-related-menu-name", item.name);
        name.title = item.name;
        const time = element("span", "session-related-menu-time");
        time.title = finiteTime(item.elapsedMs) ? "执行时间" : "未获取到任务开始时间";
        row.append(iconNode, name, time);
        entry = { row, iconNode, iconName: item.icon, name, time, state };
        backgroundRows.set(rowKey, entry);
      } else {
        entry.state.item = item;
        if (entry.iconName !== item.icon) {
          const nextIcon = icon(item.icon);
          entry.row.replaceChildren(nextIcon, entry.name, entry.time);
          entry.iconNode = nextIcon;
          entry.iconName = item.icon;
        }
        if (entry.name.textContent !== item.name) entry.name.textContent = item.name;
        if (entry.name.title !== item.name) entry.name.title = item.name;
        const nextTimeTitle = finiteTime(item.elapsedMs) ? "执行时间" : "未获取到任务开始时间";
        if (entry.time.title !== nextTimeTitle) entry.time.title = nextTimeTitle;
      }
      desiredRows.push(entry.row);
      backgroundTimes.push({ node: entry.time, id: item.id });
    }
    for (const key of backgroundRows.keys()) if (!seenKeys.has(key)) backgroundRows.delete(key);
    if (typeof backgroundList.insertBefore === "function" && typeof backgroundList.removeChild === "function") {
      const keep = new Set(desiredRows);
      for (const child of [...backgroundList.children]) if (!keep.has(child)) backgroundList.removeChild(child);
      for (let index = 0; index < desiredRows.length; index++) {
        const next = desiredRows[index],
          current = backgroundList.children[index] || null;
        if (current !== next) backgroundList.insertBefore(next, current);
      }
    } else {
      backgroundList.replaceChildren(...desiredRows);
    }
    if (attach) {
      if (backgroundGroup.parentElement !== menu) {
        if (typeof menu.insertBefore === "function") menu.insertBefore(backgroundGroup, menu.children[1] || null);
        else menu.append(backgroundGroup);
      }
      updateBackgroundTimes();
      if (opened) fit();
    } else {
      updateBackgroundTimes();
    }
    return backgroundGroup;
  }
  function invoke(callback, args, expected, mutation = false, onSuccess, { keepMenu = false } = {}) {
    if (!opened || suspended || !owns(expected) || (mutation && !canMutate(context)) || typeof callback !== "function") return;
    if (keepMenu && !pinned()) suspend();
    else close();
    try {
      Promise.resolve(callback(...args))
        .then(() => {
          if (onSuccess && owns(expected)) onSuccess();
        })
        .catch(report);
    } catch (error) {
      report(error);
    }
  }
  function itemButton(label, callback, args, kind = "", item = null, { keepMenu = false, leadingIcon = null } = {}) {
    const node = element("button", "session-related-menu-item");
    node.type = "button";
    node.tabIndex = -1;
    node.setAttribute("role", "menuitem");
    if (leadingIcon) node.append(leadingIcon);
    node.append(element("span", "session-related-menu-name", label));
    node.disabled = typeof callback !== "function";
    const expected = owner;
    node.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      if (node.disabled) return;
      if (kind === "create" && (context.createPending || cached?.data.canCreateSideThread === false)) return;
      invoke(callback, args, expected, !!kind, undefined, { keepMenu });
    });
    if (kind) mutationButtons.set(node, kind);
    if (item) bindSideThread(node, item, expected);
    return node;
  }
  function section(label, action = null, target = menu) {
    const group = element("section", "session-related-menu-group");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", label);
    const heading = element("div", "session-related-menu-heading", label);
    heading.setAttribute("role", "presentation");
    const header = element("div", "session-related-menu-group-header");
    header.append(heading);
    if (action) header.append(action);
    group.append(header);
    if (Array.isArray(target)) target.push(group);
    else if (target) target.append(group);
    return group;
  }
  function menuButtons(root = menu) {
    return [...root.querySelectorAll("button:not(:disabled)")].filter(node => !node.closest("[hidden]"));
  }
  function render({ restoreScroll = false, force = false } = {}) {
    if (covered) {
      renderPending = true;
      return;
    }
    renderPending = false;
    const entry = entries.get(owner),
      scrollTop = restoreScroll ? entry?.scrollTop || 0 : menu.scrollTop;
    const snapshotKey = cached?.data
      ? JSON.stringify({ ...cached.data, subagents: (cached.data.subagents || []).map(({ elapsedMs, ...item }) => item) })
      : null;
    const renderSignature = JSON.stringify([
      owner,
      desktop(),
      pinned(),
      !!context?.connected,
      context?.threadId || "",
      context?.subagentsEnabled !== false,
      context?.sideThreadsEnabled !== false,
      context?.taskRecordsAvailable !== false,
      !!context?.sideThreadView,
      canRead(context),
      entry?.subagentsExpanded !== false,
      message,
      snapshotKey,
    ]);
    // 用户要求鼠标悬停会话菜单项时 hover 高亮保持稳定、不闪烁：
    // 内容签名未变化且菜单已有节点时，禁止调用 menu.replaceChildren() 销毁重建按钮，只原位刷新权限、计时和位置。
    if (!force && menu.childElementCount > 0 && menu.dataset?.renderSignature === renderSignature) {
      updatePermissions();
      updateTimes();
      if (opened) fit();
      return;
    }
    // 用户要求进入关联页再返回仍保留菜单；按所属会话保存阅读位置，重绘和切回不能把原列表拉回顶部。
    if (entry && !restoreScroll) entry.scrollTop = scrollTop;
    const previousKey = menu.contains(document.activeElement) ? document.activeElement.dataset.menuKey : null;
    // 手机转为 PC 布局时，浏览器入口会移除；原焦点回到相邻的文件入口，避免键盘焦点落到页面外。
    const focusedKey = previousKey === "browser" && desktop() ? "files" : previousKey;
    cancelPress();
    hideContext();
    times.length = 0;
    mutationButtons.clear();
    if (menu.dataset) menu.dataset.renderSignature = renderSignature;
    syncBackgroundTasks(false);
    // 顶部固定工具按钮组（变更/文件/浏览器/后台任务）按 menuKey 原位复用，
    // 即使下方子智能体或侧边列表变化触发重绘，也不会销毁正在悬停的固定入口按钮。
    const reconcileChildren = (parent, desired) => {
      if (typeof parent.insertBefore !== "function" || typeof parent.removeChild !== "function") {
        parent.replaceChildren(...desired);
        return;
      }
      const keep = new Set(desired);
      for (const child of [...parent.children]) if (!keep.has(child)) parent.removeChild(child);
      for (let index = 0; index < desired.length; index++) {
        const next = desired[index],
          current = parent.children[index] || null;
        if (current !== next) parent.insertBefore(next, current);
      }
    };
    const domCache =
      menu._sessionMenuCache ||
      (menu._sessionMenuCache = {
        toolsGroup: null,
        toolButtons: new Map(),
        backgroundList: null,
        backgroundCountNode: null,
        backgroundRows: new Map(),
      });
    if (!domCache.toolsGroup) domCache.toolsGroup = element("div", "session-related-menu-group");
    const toolsGroup = domCache.toolsGroup;
    const reuseTool = (key, label, callback) => {
      let node = domCache.toolButtons.get(key);
      if (!node) {
        node = itemButton(label, callback, []);
        node.dataset.menuKey = key;
        domCache.toolButtons.set(key, node);
      }
      return node;
    };
    const desiredTools = [reuseTool("changes", "变更", openChanges), reuseTool("files", "文件", openFiles)];
    // 用户要求 PC 布局（宽于 760px）不显示浏览器；手机保留，跨断点缩放时由现有 resize 重渲染同步。
    if (!desktop()) desiredTools.push(reuseTool("browser", "浏览器", openBrowser));
    // 用户要求窄屏会话菜单的原“任务记录”统一改名为“后台任务”，紧随“浏览器”并保留原有会话与能力条件（menuKey 保留兼容）。
    if (!desktop() && typeof openTaskRecords === "function" && context?.threadId && context.taskRecordsAvailable !== false)
      desiredTools.push(reuseTool("task-records", "后台任务", openTaskRecords));
    reconcileChildren(toolsGroup, desiredTools);
    const menuChildren = [toolsGroup];
    layer.classList.toggle("session-menu-pinned", pinned());
    const bgGroup = renderBackgroundTasks({ attach: false });
    if (bgGroup) menuChildren.push(bgGroup);
    // 旧后台未声明独立能力时继续置灰；新后台的子智能体和侧边会话分别受控，不展示禁用能力的旧缓存。
    if (context?.subagentsEnabled === false && context?.sideThreadsEnabled === false) {
      const subagents = section("子智能体", null, menuChildren);
      subagents.classList.add("session-related-menu-disabled");
      subagents.setAttribute("aria-disabled", "true");
      const create = itemButton("新建侧边会话", null, []);
      create.dataset.menuKey = "create";
      create.classList.add("session-related-menu-heading-action");
      create.setAttribute("aria-label", "新建侧边会话");
      create.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
      const sides = section("侧边会话", create, menuChildren);
      sides.classList.add("session-related-menu-disabled");
      sides.setAttribute("aria-disabled", "true");
      reconcileChildren(menu, menuChildren);
      if (focusedKey && !menu.contains(document.activeElement))
        menuButtons()
          .find(node => node.dataset.menuKey === focusedKey)
          ?.focus();
      if (opened) fit();
      menu.scrollTop = scrollTop;
      return;
    }
    const data = cached?.data,
      expected = owner;
    if (context?.subagentsEnabled !== false) {
      const toggleSubagents = element(
        "button",
        "session-related-menu-item session-related-menu-heading-action session-related-menu-heading-toggle",
      );
      toggleSubagents.type = "button";
      toggleSubagents.tabIndex = -1;
      toggleSubagents.setAttribute("role", "menuitem");
      toggleSubagents.dataset.menuKey = "toggle-subagents";
      toggleSubagents.disabled = !entry;
      toggleSubagents.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 8.5 7 7 7-7"/></svg>';
      const subagents = section("子智能体", toggleSubagents, menuChildren);
      const subagentHeader = subagents.querySelector(".session-related-menu-group-header");
      subagentHeader.classList.add("session-related-menu-collapsible-header");
      const subagentContents = element("div", "session-related-menu-subagents");
      subagentContents.id = `${id}-subagents`;
      toggleSubagents.setAttribute("aria-controls", subagentContents.id);
      const updateExpanded = () => {
        const expanded = entry?.subagentsExpanded !== false;
        subagentContents.hidden = !expanded;
        toggleSubagents.setAttribute("aria-expanded", String(expanded));
        const label = `${expanded ? "收起" : "展开"}子智能体`;
        toggleSubagents.setAttribute("aria-label", label);
        toggleSubagents.title = label;
        if (!expanded && subagentContents.contains(document.activeElement)) toggleSubagents.focus();
      };
      subagentHeader.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        if (!entry || !owns(expected)) return;
        entry.subagentsExpanded = !entry.subagentsExpanded;
        updateExpanded();
        fit();
      });
      updateExpanded();
      subagents.append(subagentContents);
      for (const item of data?.subagents || []) {
        // 用户要求在会话菜单运行中子智能体行前显示与正文同源的彩色图标。
        const agentIcon = renderSubagentIcon?.(item) || null;
        if (agentIcon) agentIcon.classList?.add("session-related-menu-agent-icon");
        const button = itemButton(nonempty(item.name) ? item.name : "子智能体", openSubagent, [item], "", null, { leadingIcon: agentIcon });
        button.classList.add("session-related-menu-thread");
        button.dataset.menuKey = `subagent:${item.id}`;
        const time = element("span", "session-related-menu-time");
        time.setAttribute("title", "执行时间");
        button.append(time);
        subagentContents.append(button);
        times.push({ node: time, item, loadedAtMs: cached.loadedAtMs });
      }
      if (data?.completedSubagentCount > 0) {
        // 用户要求“xxx 完成”行不加右箭头图标，点击不再在会话菜单原地展开，改为打开子智能体列表标签页（手机为独立列表整页）。
        const completed = element("button", "session-related-menu-item session-related-menu-completed");
        completed.type = "button";
        completed.tabIndex = -1;
        completed.setAttribute("role", "menuitem");
        completed.dataset.menuKey = "open-subagents-list";
        completed.setAttribute("aria-label", `查看子智能体列表（${data.completedSubagentCount} 完成）`);
        // 手机/Android 侧边会话整页中不嵌套打开子智能体列表，避免层级遮挡与会话身份错配。
        completed.disabled = typeof openSubagents !== "function" || context?.sideThreadView === true;
        const icons = element("span", "session-related-menu-completed-icons");
        icons.setAttribute("aria-hidden", "true");
        for (const item of data.completedSubagents.slice(0, 4)) {
          const iconNode = renderSubagentIcon?.(item);
          if (iconNode) {
            iconNode.classList.add("session-related-menu-agent-icon");
            icons.append(iconNode);
          }
        }
        icons.hidden = !icons.childElementCount;
        completed.append(icons, element("span", "session-related-menu-completed-count", `${data.completedSubagentCount} 完成`));
        subagentContents.append(completed);
        completed.onclick = event => {
          event.preventDefault();
          event.stopPropagation();
          if (completed.disabled || !entry || !owns(expected)) return;
          invoke(openSubagents, [], expected, false, undefined, { keepMenu: true });
        };
      }
      if (data?.subagentsError || data?.subagentsStale || data?.subagentsLoading || data?.subagentsComplete === false) {
        const status = element(
          "div",
          "session-related-menu-status",
          data.subagentsError
            ? `子智能体读取失败${data.subagentsStale ? "，当前显示上次结果" : ""}：${data.subagentsError}`
            : data.subagentsStale
              ? "当前显示上次子智能体记录，等待同步…"
              : data.subagentsLoading
                ? "正在读取子智能体…"
                : "子智能体列表尚未完整，正在同步…",
        );
        status.setAttribute("role", "status");
        subagentContents.append(status);
      }
    } else {
      const disabled = section("子智能体", null, menuChildren);
      disabled.classList.add("session-related-menu-disabled");
      disabled.setAttribute("aria-disabled", "true");
    }
    const create = itemButton("新建侧边会话", createSideThread, [], "create", null, { keepMenu: true });
    create.dataset.menuKey = "create";
    create.classList.add("session-related-menu-heading-action");
    create.setAttribute("aria-label", "新建侧边会话");
    create.title = "新建侧边会话";
    if (desktop()) {
      // PC 新建侧边会话沿用 Codex 快捷键；手机不新增键盘提示，按钮与快捷键共用创建权限。
      const mac = /Mac/i.test(globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || "");
      create.title += mac ? "（⌘⌥S）" : "（Ctrl+Alt+S）";
      create.setAttribute("aria-keyshortcuts", mac ? "Meta+Alt+S" : "Control+Alt+S");
    }
    create.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
    const sides = section("侧边会话", create, menuChildren);
    // 只展示当前运行方式明确支持的侧边会话；旧后台或切换模式后的旧缓存不能开放写操作。
    if (context?.sideThreadsEnabled === false) {
      sides.classList.add("session-related-menu-disabled");
      sides.setAttribute("aria-disabled", "true");
    }
    for (const item of context?.sideThreadsEnabled === false ? [] : data?.sideThreads || []) {
      const button = itemButton(nonempty(item.title) ? item.title : "新建侧边会话", openSideThread, [item], "", item, { keepMenu: true });
      button.classList.add("session-related-menu-thread");
      const status = sessionStatusPresentation(item);
      // 用户确认侧边列表与主列表共用状态优先级；审批、回复及后台任务各用独立图形和主题配色。
      if (status.state !== "idle") {
        const mark = status.icon ? icon(status.icon) : element("span");
        mark.classList.add("session-related-menu-state", status.state);
        if (status.state === "active") mark.classList.add("session-related-menu-running");
        if (status.state === "unread") mark.classList.add("session-related-menu-unread");
        mark.removeAttribute("aria-hidden");
        mark.setAttribute("role", "img");
        mark.setAttribute("aria-label", status.label);
        mark.title = status.label;
        button.title = `${item.title || "侧边会话"}，${status.label}`;
        button.setAttribute("aria-label", button.title);
        button.append(mark);
      }
      button.dataset.menuKey = `side:${item.id}`;
      sides.append(button);
    }
    if (context?.sideThreadsEnabled !== false && data?.sideThreadsComplete === false) {
      const status = element(
        "p",
        "session-related-menu-status",
        data.sideThreadsError ? `持久侧边读取不完整，保留已知记录：${data.sideThreadsError}` : "持久侧边列表尚未完整，请重新读取。",
      );
      status.setAttribute("role", "status");
      sides.append(status);
    }
    let status = message;
    // 用户要求新建会话时不显示选会话提示；已有会话仍保留授权异常说明。
    if (!canRead(context)) status = context?.threadId ? "当前授权不可用" : "";
    else if (!context.connected) status = data ? "当前离线，显示上次记录" : "当前离线，连接后读取相关会话";
    if (status) {
      const note = element("p", "session-related-menu-status", status);
      note.setAttribute("role", "status");
      menuChildren.push(note);
    }
    reconcileChildren(menu, menuChildren);
    updatePermissions();
    updateTimes();
    if (focusedKey && !menu.contains(document.activeElement)) {
      menuButtons()
        .find(node => node.dataset.menuKey === focusedKey)
        ?.focus();
    }
    if (opened) fit();
    menu.scrollTop = scrollTop;
  }
  function stopPositionTracking() {
    if (positionFrame != null) {
      if (window.cancelAnimationFrame) window.cancelAnimationFrame(positionFrame);
      else clearTimeout(positionFrame);
    }
    positionFrame = null;
    positionSignature = "";
  }
  function menuBounds(view) {
    const conversation = trigger.closest(".conversation")?.getBoundingClientRect();
    const header = trigger.closest(".conversation-header")?.getBoundingClientRect();
    // 用户要求菜单在主会话区域内，与标题栏底部、会话右边缘统一各距 12px；
    // 侧边标签开关只改变会话实际边界，不能改用整个窗口或按钮右边缘定位。
    return {
      left: Math.max(view.left, conversation?.left ?? view.left),
      right: Math.min(view.left + view.width, conversation?.right ?? view.left + view.width),
      top: Math.max(view.top, header?.bottom ?? conversation?.top ?? view.top),
      bottom: Math.min(view.top + view.height, conversation?.bottom ?? view.top + view.height),
    };
  }
  function anchorPositionSignature(box, view, bounds) {
    return [
      box.left,
      box.top,
      box.right,
      box.bottom,
      box.width,
      box.height,
      view.left,
      view.top,
      view.width,
      view.height,
      bounds.left,
      bounds.top,
      bounds.right,
      bounds.bottom,
    ].join(",");
  }
  function startPositionTracking() {
    if (positionFrame != null || disposed || !opened || suspended || covered || document.hidden) return;
    // 用户要求主会话区域变化后仍保持 12px 间距；分栏、标题换行及动画不一定产生窗口 resize，
    // 因此可见时同时跟踪按钮、主会话和标题栏边界；静止不写样式，关闭、挂起及后台时取消跟踪。
    const requestFrame = callback => (window.requestAnimationFrame ? window.requestAnimationFrame(callback) : setTimeout(callback, 16));
    const follow = () => {
      positionFrame = null;
      if (disposed || !opened || suspended || covered || document.hidden) return;
      const view = viewport();
      if (
        !trigger.isConnected ||
        trigger.disabled ||
        trigger.hidden ||
        anchorPositionSignature(trigger.getBoundingClientRect(), view, menuBounds(view)) !== positionSignature
      )
        fit();
      if (!disposed && opened && !suspended && !covered && !document.hidden) positionFrame = requestFrame(follow);
    };
    positionFrame = requestFrame(follow);
  }
  function viewport() {
    const view = window.visualViewport;
    return {
      top: view?.offsetTop || 0,
      left: view?.offsetLeft || 0,
      width: view?.width || window.innerWidth,
      height: view?.height || window.innerHeight,
    };
  }
  function fit() {
    if (!opened || suspended) return;
    if (!trigger.isConnected || trigger.disabled) {
      close(false, true);
      return;
    }
    // 子页隐藏入口并播放位移动画时，原菜单留在下层原位；返回后再按主会话边界定位。
    if (covered) return;
    if (trigger.hidden) {
      close(false, true);
      return;
    }
    const view = viewport(),
      box = trigger.getBoundingClientRect(),
      bounds = menuBounds(view),
      padding = 8;
    if (box.width === 0 && box.height === 0) {
      close(false, true);
      return;
    }
    if (box.bottom <= view.top || box.top >= view.top + view.height || box.right <= view.left || box.left >= view.left + view.width) {
      close(false, true);
      return;
    }
    positionSignature = anchorPositionSignature(box, view, bounds);
    // PC 沿用 300px 宽度，不能因窗口高度低于 600px 而改用手机比例；
    // 手机短边低于 600px 时仍取视口宽度的 65%，两端均受主会话内侧 12px 留白约束。
    const inset = 12,
      availableWidth = Math.max(0, bounds.right - bounds.left - inset * 2);
    const phoneViewport = !desktop() && Math.min(view.width, view.height) < 600;
    const width = phoneViewport ? Math.min(view.width * 0.65, availableWidth) : Math.min(300, availableWidth);
    // 12px 从标题栏底边计算，右坐标从主会话右边缘减 12px；需与 menuBounds 和位置跟踪同步核对。
    // 窄屏只缩小宽度，低窗口只缩小可滚动高度，不通过翻转或贴边破坏这两个间距。
    const top = bounds.top + inset;
    menu.style.width = `${width}px`;
    menu.style.left = `${bounds.right - inset - width}px`;
    menu.style.top = `${top}px`;
    menu.style.maxHeight = `${Math.max(0, Math.min(480, view.height * 0.8, bounds.bottom - top - inset))}px`;
    if (!actionMenu.hidden) {
      const source = contextSource.getBoundingClientRect();
      const x = contextPosition ? source.left + contextPosition.x : source.right;
      const y = contextPosition ? source.top + contextPosition.y : source.bottom;
      const availableActionWidth = Math.max(0, view.width - padding * 2);
      // 方案 B 收口：侧边会话右键改为 112px（COMPACT_CONTEXT_MENU_MIN_WIDTH）起按内容紧凑自适应，不再固定 180px。
      actionMenu.style.width = "max-content";
      actionMenu.style.minWidth = `${Math.min(112, availableActionWidth)}px`;
      actionMenu.style.maxWidth = `${availableActionWidth}px`;
      const rect = actionMenu.getBoundingClientRect();
      // 右键/长按继续以实际点击坐标定位；键盘打开的按钮菜单沿用统一的左右展开规则。
      actionMenu.style.left = `${
        contextPosition
          ? Math.max(view.left + padding, Math.min(x, view.left + view.width - rect.width - padding))
          : menuHorizontalLeft(source, rect.width, view, padding)
      }px`;
      actionMenu.style.top = `${Math.max(view.top + padding, Math.min(y, view.top + view.height - rect.height - padding))}px`;
    }
  }
  function setCovered(value) {
    const next = value === true;
    if (covered === next) return;
    covered = next;
    // 层级覆盖不关闭或隐藏菜单节点；inert 只阻止下层菜单（及已关闭淡出态菜单）接收点击、键盘及辅助技术焦点。
    layer.inert = covered || !opened;
    if (covered) {
      const entry = entries.get(owner);
      if (entry && opened) entry.scrollTop = menu.scrollTop;
      stopPositionTracking();
      cancelPress();
      hideContext();
      if (layer.contains(document.activeElement)) document.activeElement?.blur();
      return;
    }
    syncContext();
    if (opened && !suspended) {
      if (renderPending) render({ restoreScroll: true });
      fit();
      startPositionTracking();
    }
  }
  function showContext(button, item, expected, position = null) {
    if (!opened || !owns(expected) || !canMutate(context) || typeof closeSideThread !== "function") return;
    hideContext();
    contextSource = button;
    contextItem = item;
    const box = button.getBoundingClientRect();
    // 操作子菜单也按行内偏移跟随，不能在主菜单移动后停留于旧的屏幕坐标。
    contextPosition = position ? { x: position.x - box.left, y: position.y - box.top } : null;
    button.setAttribute("aria-expanded", "true");
    actionMenu.hidden = false;
    actionMenu.inert = false;
    closeAction.disabled = false;
    renameAction.disabled = typeof renameSideThread !== "function";
    fit();
    if (opened && !actionMenu.hidden) (renameAction.hidden ? closeAction : renameAction).focus();
  }
  function bindSideThread(button, item, expected) {
    button.setAttribute("aria-haspopup", "menu");
    button.setAttribute("aria-expanded", "false");
    button.addEventListener("pointerdown", event => {
      if (event.isPrimary === false || event.button !== 0 || !canMutate(syncContext())) return;
      cancelPress();
      blockedContext = null;
      const current = (press = { button, pointerId: event.pointerId, x: event.clientX, y: event.clientY, opened: false, timer: null });
      current.timer = setTimeout(() => {
        if (press !== current || !opened || !button.isConnected) return;
        current.opened = true;
        suppressedClick = { button, until: Date.now() + 2000 };
        showContext(button, item, expected, { x: current.x, y: current.y });
      }, 500);
    });
    button.addEventListener("contextmenu", event => {
      event.preventDefault();
      event.stopPropagation();
      if (blockedContext?.button === button && Date.now() < blockedContext.until) return;
      if (press && !press.opened) {
        clearTimeout(press.timer);
        suppressedClick = { button, until: Date.now() + 2000 };
      }
      cancelPress();
      const hasPoint =
        Number.isFinite(event.clientX) &&
        Number.isFinite(event.clientY) &&
        event.clientX >= 0 &&
        event.clientY >= 0 &&
        (event.clientX > 0 || event.clientY > 0);
      const touchOrPen = (event.pointerType === "touch" || event.pointerType === "pen") && hasPoint;
      const keyboardTrigger = !touchOrPen && (event.button === -1 || event.pointerType === "" || event.pointerId === -1 || !hasPoint);
      showContext(button, item, expected, keyboardTrigger ? null : { x: event.clientX, y: event.clientY });
    });
    button.addEventListener("keydown", event => {
      if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
      event.preventDefault();
      event.stopPropagation();
      cancelPress();
      showContext(button, item, expected);
    });
  }
  function focusEdge(last = false) {
    const buttons = menuButtons();
    (last ? buttons.at(-1) : buttons[0] || menu)?.focus();
  }
  function refresh({ background = false } = {}) {
    if (disposed) return Promise.resolve(null);
    const value = syncContext();
    if (covered) return Promise.resolve(cached?.data || null);
    // 等待 /api/read/thread 确认 Claude/Antigravity 子智能体能力期间暂停主动拉取，
    // 防止 loadRelatedThreads() 按尚未就绪的 subagentsEnabled() 返回空列表覆写原有菜单与缓存。
    if (value.subagentsPending) return Promise.resolve(cached?.data || null);
    if (!opened && !background) return Promise.resolve(null);
    const entry = entryFor(value);
    restore(entry);
    updatePermissions();
    if (!entry || !value.connected) {
      const hadMessage = !!message;
      message = "";
      // 无关联读取能力（如 Antigravity 或新建会话）时轮询不得反复整棵重建菜单 DOM，避免鼠标 hover 高亮每秒闪烁。
      if (opened && (hadMessage || !value.connected)) render();
      return Promise.resolve(cached?.data || null);
    }
    if (entry.request) return entry.request.promise;
    // 用户要求 Codex 仅使用服务模式：每秒检查一次，快照最多复用 2 秒，与正文补读同步覆盖状态变化。
    if (entry.snapshot && !entry.dirty && Date.now() - entry.snapshot.loadedAtMs < 2000) return Promise.resolve(entry.snapshot.data);
    const version = entry.revision;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const job = { promise: null, controller, entry, version };
    entry.dirty = false;
    entry.again = false;
    if (!background && message) {
      message = "";
      if (opened && !cached) render();
    }
    job.promise = Promise.resolve()
      .then(() => (accepts(job.entry, job.version) ? load(value.threadId, controller?.signal) : null))
      .then(result => {
        if (controller?.signal?.aborted || !accepts(job.entry, job.version)) return null;
        const data = menuResponse(result, value.threadId);
        applySnapshot(job.entry, { data, loadedAtMs: Date.now() }, true);
        return data;
      })
      .catch(error => {
        if (controller?.signal?.aborted || error?.name === "AbortError") {
          if (accepts(job.entry, job.version)) job.entry.dirty = true;
          return null;
        }
        if (accepts(job.entry, job.version)) {
          job.entry.dirty = true;
          if (owns(job.entry.context.owner)) {
            if (cached) {
              // 子智能体查询失败时保留可查看的旧结果，但必须标明未同步，不能继续显示为完整的最新列表。
              applySnapshot(job.entry, {
                ...cached,
                data: {
                  ...cached.data,
                  subagentsComplete: false,
                  subagentsLoading: false,
                  subagentsStale: true,
                  subagentsError: error?.message || "暂时无法读取，请稍后重试",
                },
              });
            } else {
              message = cached ? "" : "相关会话读取失败，请重新打开菜单";
              if (opened && !cached) render();
            }
            if (!background && !cached) report(error);
          }
        }
        return null;
      })
      .finally(() => {
        if (job.entry.request !== job) return;
        job.entry.request = null;
        if (accepts(job.entry) && job.entry.again && owns(job.entry.context.owner) && context.connected) void refresh({ background: true });
      });
    entry.request = job;
    return job.promise;
  }
  function open(options = {}) {
    if (disposed || covered || trigger.disabled || !trigger.isConnected) return Promise.resolve(null);
    if (suspended) {
      resume();
      return Promise.resolve(cached?.data || null);
    }
    if (opened) return refresh();
    try {
      beforeOpen?.();
    } catch (error) {
      report(error);
      return Promise.resolve(null);
    }
    const value = syncContext();
    restore(entryFor(value));
    opened = true;
    layer.classList?.remove("ui-menu-no-exit");
    layer.inert = covered;
    layer.hidden = false;
    (trigger.closest("dialog") || document.body).append(layer);
    render();
    if (!opened) return Promise.resolve(null);
    if (layer.hasAttribute("popover")) {
      try {
        layer.showPopover();
      } catch {
        layer.removeAttribute("popover");
      }
    }
    trigger.setAttribute("aria-expanded", "true");
    fit();
    if (opened && options?.focus !== false) focusEdge(options?.edge === "last");
    if (!opened) return Promise.resolve(null);
    startPositionTracking();
    ticker = setInterval(() => {
      syncContext();
      if (opened && !covered) {
        syncBackgroundTasks();
        updatePermissions();
        updateTimes();
        if (
          context?.connected &&
          !document.hidden &&
          !suspended &&
          !context.subagentsPending &&
          (typeof canRead !== "function" || canRead(context))
        )
          void refresh({ background: true });
      }
    }, 1000);
    return refresh();
  }
  function toggle() {
    if (covered) return Promise.resolve(cached?.data || null);
    if (opened) {
      close(true, true);
      return Promise.resolve(null);
    }
    return open();
  }
  listen(trigger, "click", toggle);
  listen(trigger, "keydown", event => {
    if (!["ArrowDown", "ArrowUp"].includes(event.key) || event.isComposing) return;
    event.preventDefault();
    void open({ edge: event.key === "ArrowUp" ? "last" : "first" });
  });
  listen(layer, "pointerdown", event => {
    if (event.target !== layer) return;
    event.preventDefault();
    event.stopPropagation();
  });
  listen(layer, "click", event => {
    if (event.target !== layer) return;
    event.preventDefault();
    event.stopPropagation();
    close(true);
  });
  listen(layer, "contextmenu", event => {
    if (event.target === layer) event.preventDefault();
  });
  const isPointerActionClick = event => (typeof event?.pointerType === "string" && event.pointerType !== "") || (event?.detail || 0) > 0;
  listen(renameAction, "click", event => {
    event.preventDefault();
    event.stopPropagation();
    const item = contextItem,
      expected = owner;
    if (actionMenu.hidden || !item || renameAction.disabled) return;
    // 指针点击动作项不把焦点回推给侧边会话行；键盘激活（detail===0 且无 pointerType）保留回焦，与 ui/popup.js 一致。
    hideContext(!isPointerActionClick(event));
    invoke(renameSideThread, [item], expected, true);
  });
  listen(closeAction, "click", event => {
    event.preventDefault();
    event.stopPropagation();
    const item = contextItem,
      expected = owner;
    if (actionMenu.hidden || !item || closeAction.disabled) return;
    // PC 固定展开态下 close() 会直接短路，必须在弹出关闭确认框前收起右键操作菜单并复位 aria-expanded。
    hideContext(!isPointerActionClick(event));
    invoke(closeSideThread, [item], expected, true);
  });
  listen(
    window,
    "keydown",
    event => {
      if (!opened || covered || event.isComposing) return;
      if (trigger.closest?.(".related-session-view")) return;
      if (event.key === "Escape") {
        if (pinned() && !layer.contains(event.target) && event.target !== trigger) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!actionMenu.hidden) hideContext(true);
        else close(true);
        return;
      }
      if (!layer.contains(event.target) && event.target !== trigger) return;
      if (event.key === "Tab") {
        close();
        return;
      }
      const currentMenu = actionMenu.hidden ? menu : actionMenu;
      const buttons = menuButtons(currentMenu);
      if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        event.stopPropagation();
        // 本监听位于 window 捕获阶段且阻断冒泡，先同步切入 keyboard 模态，防止鼠标打开会话菜单后键盘导航失去焦点框与高亮。
        if (document.documentElement?.dataset) document.documentElement.dataset.inputModality = "keyboard";
        const index = buttons.indexOf(document.activeElement);
        const next =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? buttons.length - 1
              : index < 0
                ? event.key === "ArrowDown"
                  ? 0
                  : buttons.length - 1
                : (index + (event.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length;
        buttons[next]?.focus();
        buttons[next]?.scrollIntoView({ block: "nearest" });
      } else if (event.key === "Enter" && buttons.includes(document.activeElement)) {
        event.preventDefault();
        event.stopPropagation();
        document.activeElement.click();
      }
    },
    true,
  );
  // 用户要求（2026-12-09）：手机端打开会话菜单后，点击、滑动或滚动主会话区域中菜单以外的位置均关闭会话菜单，
  // 且不得影响从会话菜单进入子页面后返回时的原有行为，也不得因流式自动滚动、长按、双指缩放或菜单内滚动误关；
  // PC（含缩窄的 Windows 独立客户端）保持原固定展开行为。
  // 手机端判定与主导航一致：非独立客户端，且为 <=760px 窄屏、粗指针无悬停（兼顾手机横屏）或 Android 容器。
  let outsideDismiss = null;
  let touchDismiss = null;
  let outsideScrollDismissUntil = 0;
  const resetOutsideDismiss = () => {
    outsideDismiss = null;
    touchDismiss = null;
    outsideScrollDismissUntil = 0;
  };
  const dismissOutsideNow = () => {
    resetOutsideDismiss();
    close(false, true);
  };
  const isMobileOutsideDismiss = () => {
    if (typeof globalThis.__ELVES_CLIENT__?.open === "function") return false;
    const android = isAndroidContainer();
    if (android) return true;
    if (!desktop()) return true;
    return globalThis.matchMedia?.("(hover: none) and (pointer: coarse)")?.matches === true;
  };
  const canDismissOutside = rawTarget => {
    if (!opened || suspended || covered || !isMobileOutsideDismiss()) return false;
    const target = rawTarget?.nodeType === 1 ? rawTarget : rawTarget?.parentElement || rawTarget;
    if (!target) return false;
    if (layer.contains?.(target) || trigger.contains?.(target) || target === trigger) return false;
    if (target.closest?.("#related-session-back, .session-tools-screen")) return false;
    if (trigger.closest?.(".related-session-view") || readContext?.()?.sideThreadView) return false;
    const conversation = trigger.closest?.(".conversation");
    if (!conversation || conversation.inert || conversation.closest?.("[inert], .related-session-view")) return false;
    if (typeof document !== "undefined" && typeof document.querySelector === "function") {
      // 变更、文件、后台任务、新建侧边等待页等手机全屏子页或模态弹窗覆盖期间，不关闭下层会话菜单。
      const screens =
        document.querySelectorAll?.(".session-tools-screen:not([hidden]):not([inert]):not(.subagents-mobile-suspended)") || [];
      for (const screen of screens) {
        if (!screen.closest?.(".workspace-reader-view")) return false;
      }
      if (document.querySelector("dialog[open]")) return false;
    }
    return conversation.contains?.(target) === true;
  };
  listen(
    window,
    "pointerdown",
    event => {
      if (!press && event.isPrimary !== false) {
        suppressedClick = null;
        blockedContext = null;
      }
      if (press && event.pointerId !== press.pointerId) cancelPress({ suppress: true, blockContext: true });
      const primary = event.isPrimary !== false && (event.button == null || event.button === 0);
      if (outsideDismiss && !outsideDismiss.completedAt && outsideDismiss.pointerId !== event.pointerId) {
        outsideDismiss.eligible = false;
        outsideScrollDismissUntil = 0;
      } else {
        // 按下时记录是否属于主会话区菜单外单指交互，供轻点或滑动（>10px / 触发原生滚动）关闭菜单，同时排除长按、右键与双指手势。
        outsideScrollDismissUntil = 0;
        outsideDismiss = {
          pointerId: event.pointerId,
          startTarget: event.target,
          x: Number(event.clientX) || 0,
          y: Number(event.clientY) || 0,
          startedAt: Date.now(),
          completedAt: 0,
          eligible: primary && canDismissOutside(event.target),
        };
      }
      if (opened && !actionMenu.hidden && !actionMenu.contains(event.target)) hideContext();
    },
    true,
  );
  listen(
    window,
    "pointermove",
    event => {
      if (
        outsideDismiss &&
        outsideDismiss.pointerId === event.pointerId &&
        outsideDismiss.eligible &&
        Math.hypot((Number(event.clientX) || 0) - outsideDismiss.x, (Number(event.clientY) || 0) - outsideDismiss.y) > 10
      ) {
        // 手机端在主会话菜单外拖动/滑屏超过 10px 时立即关闭会话菜单，不拦截原滑动手势且不抢回焦点。
        // 校验起始目标（startTarget），避免手指从下方主会话区上滑经过菜单浮层时漏判。
        if (canDismissOutside(outsideDismiss.startTarget)) {
          dismissOutsideNow();
        } else {
          outsideDismiss.eligible = false;
        }
      }
      if (press && event.pointerId === press.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) {
        cancelPress({ suppress: true, blockContext: true });
      }
    },
    true,
  );
  listen(
    window,
    "touchstart",
    event => {
      const touches = event.touches;
      if (!touches || touches.length !== 1) {
        touchDismiss = null;
        outsideScrollDismissUntil = 0;
        if (outsideDismiss) outsideDismiss.eligible = false;
        return;
      }
      const touch = touches[0];
      touchDismiss = {
        startTarget: event.target,
        x: Number(touch?.clientX) || 0,
        y: Number(touch?.clientY) || 0,
        eligible: canDismissOutside(event.target),
      };
    },
    { capture: true, passive: true },
  );
  listen(
    window,
    "touchmove",
    event => {
      const touches = event.touches;
      if (!touchDismiss || !touches || touches.length !== 1) {
        touchDismiss = null;
        return;
      }
      const touch = touches[0];
      if (
        touchDismiss.eligible &&
        Math.hypot((Number(touch?.clientX) || 0) - touchDismiss.x, (Number(touch?.clientY) || 0) - touchDismiss.y) > 10
      ) {
        if (canDismissOutside(touchDismiss.startTarget)) {
          dismissOutsideNow();
        } else {
          touchDismiss.eligible = false;
        }
      }
    },
    { capture: true, passive: true },
  );
  const clearTouchDismiss = () => {
    touchDismiss = null;
  };
  listen(window, "touchend", clearTouchDismiss, { capture: true, passive: true });
  listen(window, "touchcancel", clearTouchDismiss, { capture: true, passive: true });
  const finishPress = event => {
    if (outsideDismiss && outsideDismiss.pointerId === event.pointerId) {
      const current = outsideDismiss;
      const moved = Math.hypot((Number(event.clientX) || 0) - current.x, (Number(event.clientY) || 0) - current.y) > 10;
      if (event.type === "pointercancel") {
        // Android WebView / iOS Safari 启动原生触控滚动时会派发 pointercancel；
        // 保留短暂滚动归属窗口，确保紧随其后的主会话 scroll 事件能识别为本次用户滑动并关闭菜单，同时避免流式自动滚动误关。
        outsideScrollDismissUntil = current.eligible ? Date.now() + 600 : 0;
        outsideDismiss = null;
      } else {
        if (moved || Date.now() - current.startedAt >= 500) {
          current.eligible = false;
        }
        if (event.type === "pointerup" && current.eligible && canDismissOutside(event.target)) {
          // 触控轻点在 pointerup 立即关闭（兼顾 iOS Safari 点击普通空白区不派发 click 的行为），
          // 不拦截原事件且不将焦点抢回菜单入口，避免打断主会话输入框或按钮操作。
          dismissOutsideNow();
        } else {
          current.completedAt = Date.now();
        }
      }
    }
    if (!press || event.pointerId !== press.pointerId) return;
    if (press.opened) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    cancelPress({ suppress: press.opened || event.type === "pointercancel" });
  };
  listen(window, "pointerup", finishPress, true);
  listen(window, "pointercancel", finishPress, true);
  listen(
    window,
    "contextmenu",
    () => {
      if (outsideDismiss) outsideDismiss.eligible = false;
      if (touchDismiss) touchDismiss.eligible = false;
      outsideScrollDismissUntil = 0;
    },
    true,
  );
  listen(
    window,
    "click",
    event => {
      if (suppressedClick) {
        const suppressed = suppressedClick;
        if (Date.now() > suppressed.until) {
          suppressedClick = null;
        } else if (suppressed.button.contains(event.target)) {
          suppressedClick = null;
          event.preventDefault();
          event.stopImmediatePropagation();
          resetOutsideDismiss();
          return;
        }
      }
      const pointer = outsideDismiss;
      outsideDismiss = null;
      if (pointer && !pointer.eligible && (!pointer.completedAt || Date.now() - pointer.completedAt < 1000)) return;
      if (canDismissOutside(event.target)) dismissOutsideNow();
    },
    true,
  );
  listen(
    window,
    "wheel",
    event => {
      if (canDismissOutside(event.target)) {
        dismissOutsideNow();
      }
    },
    { capture: true, passive: true },
  );
  listen(
    window,
    "scroll",
    event => {
      const userScrollingConversation = Boolean(
        outsideDismiss?.eligible || touchDismiss?.eligible || (outsideScrollDismissUntil && Date.now() <= outsideScrollDismissUntil),
      );
      cancelPress({ suppress: true, blockContext: true });
      if (userScrollingConversation && canDismissOutside(event.target)) {
        dismissOutsideNow();
        return;
      }
      if (outsideDismiss) outsideDismiss.eligible = false;
      if (opened && !layer.contains(event.target)) fit();
    },
    true,
  );
  listen(window, "resize", () => {
    // 已由图标关闭的菜单在窗口缩放后继续关闭，不能因 PC 固定显示规则自动重开。
    if (opened) render();
    fit();
  });
  if (window.visualViewport) {
    listen(window.visualViewport, "resize", fit);
    listen(window.visualViewport, "scroll", fit);
  }
  listen(window, "blur", () => {
    resetOutsideDismiss();
    cancelPress({ suppress: true, blockContext: true });
  });
  listen(document, "visibilitychange", () => {
    if (document.hidden) {
      stopPositionTracking();
      close();
    } else if (opened && !suspended && !covered) {
      fit();
      startPositionTracking();
    }
  });
  // 关联整页或 PC 侧边 iframe 处于 covered 状态时，主菜单节点须冻结保留原父会话内容；
  // 此时输入框仍归属当前可见会话，需独立跟踪当前会话的实时后台任务并防止断线/切换前的旧快照复燃。
  let activeBackgroundSource = null,
    activeBackgroundScope = "",
    activeBackgroundSummary = "",
    activeBackgroundConnected = false,
    activeBackgroundHasTasks = false;
  const retiredActiveBackgroundSources = new WeakSet();
  function syncActiveBackgroundTasks() {
    let value = null;
    try {
      value = getBackgroundTasks?.() || null;
    } catch {}
    const scope = typeof value?.scope === "string" ? value.scope : "";
    const live = !!scope && value?.connected === true;
    const source = live ? (Array.isArray(value.items) ? value.items : value.snapshot || null) : null;
    const summary = live ? value.summary : "";
    if ((!live || activeBackgroundScope !== scope) && activeBackgroundSource && typeof activeBackgroundSource === "object")
      retiredActiveBackgroundSources.add(activeBackgroundSource);
    if (
      activeBackgroundSource === source &&
      activeBackgroundScope === scope &&
      activeBackgroundSummary === summary &&
      activeBackgroundConnected === live
    )
      return;
    activeBackgroundSource = source;
    activeBackgroundScope = scope;
    activeBackgroundSummary = summary;
    activeBackgroundConnected = live;
    const fresh = !source || typeof source !== "object" || !retiredActiveBackgroundSources.has(source);
    activeBackgroundHasTasks = live && fresh && normalizeBackgroundTasks(value.items, summary).length > 0;
  }
  syncContext();
  syncBackgroundTasks();
  syncActiveBackgroundTasks();
  return {
    toggle,
    open,
    close,
    suspend,
    resume,
    setCovered,
    refresh,
    reposition: fit,
    isOpen: () => opened && !suspended,
    isSuspended: () => opened && suspended,
    // 提供当前授权下对应主会话的只读关联快照，供新打开的“子智能体”标签页或手机列表整页复用首屏，避免多余骨架闪烁。
    // 优先命中当前上下文 owner，其次按当前连接/能力作用域筛选 loadedAtMs 最新条目，防止命中重连前的旧 LRU 头部缓存。
    getSubagentsSnapshot(threadId) {
      if (disposed || !nonempty(threadId)) return null;
      const current = readContext();
      if (current.subagentsEnabled === false) return null;
      if (current.threadId === threadId) {
        const direct = entries.get(current.owner);
        if (direct?.snapshot?.data) {
          return { data: direct.snapshot.data, loadedAtMs: direct.snapshot.loadedAtMs };
        }
      }
      let latest = null;
      for (const entry of entries.values()) {
        if (
          entry.context.authorization !== current.authorization ||
          entry.context.threadId !== threadId ||
          entry.context.subagentsEnabled === false ||
          entry.context.relatedScope !== current.relatedScope ||
          !entry.snapshot?.data
        )
          continue;
        if (!latest || (entry.snapshot.loadedAtMs || 0) >= (latest.loadedAtMs || 0)) {
          latest = { data: entry.snapshot.data, loadedAtMs: entry.snapshot.loadedAtMs };
        }
      }
      return latest;
    },
    // 用户要求编辑框发光描边及提示前缀与会话实时后台任务严格同步：主视图直接复用菜单同源列表，covered 侧边视图读取当前可见会话。
    hasBackgroundTasks: () => !disposed && (covered ? activeBackgroundHasTasks : backgroundItems.length > 0),
    observeTaskEvent,
    canCreateSideThread() {
      return !disposed && canMutate(syncContext()) && cached?.data.canCreateSideThread !== false;
    },
    updateContext() {
      const value = syncContext();
      if (covered) {
        syncActiveBackgroundTasks();
        return;
      }
      const entry = entryFor(value);
      // 同一主会话且同授权下仅能力位收敛（owner 变化但 threadId 相同）时，无缝过户在途 /api/read/relatedThreads 请求，
      // 避免 5~30ms 内先 abort 再重发同一请求；切换至其他主会话时仍立即取消旧会话挂起请求，防止占满 HTTP/1.1 连接池。
      for (const candidate of entries.values()) {
        if (candidate.context.owner !== value.owner && candidate.request) {
          const sameThread = Boolean(
            entry &&
              !entry.request &&
              !candidate.request.controller?.signal?.aborted &&
              candidate.context.deviceId === value.deviceId &&
              candidate.context.cacheScope === value.cacheScope &&
              candidate.context.threadId === value.threadId,
          );
          if (sameThread) {
            const adopted = candidate.request;
            candidate.request = null;
            candidate.dirty = true;
            adopted.entry = entry;
            adopted.version = entry.revision;
            entry.request = adopted;
            entry.dirty = false;
            entry.again = false;
          } else {
            candidate.request.controller?.abort();
            candidate.request = null;
            candidate.dirty = true;
          }
        }
      }
      syncBackgroundTasks();
      syncActiveBackgroundTasks();
      restore(entry);
      if (
        entry &&
        value.connected &&
        !value.subagentsPending &&
        (!entry.snapshot || entry.dirty || Date.now() - entry.snapshot.loadedAtMs >= refreshAgeMs)
      )
        void refresh({ background: true });
    },
    invalidate(threadId = null, parentThreadId = null) {
      const value = syncContext();
      for (const entry of entries.values()) {
        const data = entry.snapshot?.data;
        if (
          threadId &&
          entry.context.threadId !== threadId &&
          entry.context.threadId !== parentThreadId &&
          !data?.subagents.some(item => item.id === threadId) &&
          !data?.completedSubagents.some(item => item.id === threadId) &&
          !data?.sideThreads.some(item => item.id === threadId)
        )
          continue;
        entry.dirty = true;
        if (entry.request) entry.again = true;
      }
      return entries.get(value.owner)?.dirty === true;
    },
    updateSideThread(parentThreadId, item, { remove = false } = {}) {
      for (const entry of entries.values()) {
        if (entry.context.threadId !== parentThreadId || !entry.snapshot || !accepts(entry)) continue;
        ++entry.revision;
        entry.request?.controller?.abort();
        entry.request = null;
        entry.dirty = true;
        const sideThreads = entry.snapshot.data.sideThreads.filter(value => value.id !== item.id);
        if (!remove) sideThreads.push(item);
        applySnapshot(entry, { data: { ...entry.snapshot.data, sideThreads }, loadedAtMs: entry.snapshot.loadedAtMs }, true);
      }
    },
    updateSideThreadState(threadId, snapshot) {
      if (!normalizeSessionStatus(snapshot?.displayStatus)) return;
      for (const entry of entries.values()) {
        if (!accepts(entry) || !entry.snapshot?.data.sideThreads.some(item => item.id === threadId)) continue;
        // iframe 的实时状态先于在途目录读取；推进本页代次，迟到旧快照不能把新图标回退。
        ++entry.revision;
        entry.request?.controller?.abort();
        entry.request = null;
        entry.dirty = true;
        const sideThreads = entry.snapshot.data.sideThreads.map(item =>
          item.id === threadId ? { ...item, ...snapshot, id: item.id } : item,
        );
        applySnapshot(entry, { ...entry.snapshot, data: { ...entry.snapshot.data, sideThreads } }, false);
      }
    },
    markSideThreadRead(threadId) {
      for (const entry of entries.values()) {
        if (!accepts(entry) || !entry.snapshot?.data.sideThreads.some(item => item.id === threadId && item.hasUnreadTurn === true))
          continue;
        ++entry.revision;
        entry.request?.controller?.abort();
        entry.request = null;
        entry.dirty = true;
        applySnapshot(
          entry,
          {
            ...entry.snapshot,
            data: {
              ...entry.snapshot.data,
              sideThreads: entry.snapshot.data.sideThreads.map(item => {
                if (item.id !== threadId) return item;
                const next = { ...item, hasUnreadTurn: false, unread: false };
                if (next.displayStatus?.state === "unread") delete next.displayStatus;
                if (next.priority?.attentionState === "unread")
                  next.priority = { ...next.priority, attentionState: next.priority.active ? "active" : "idle" };
                return next;
              }),
            },
          },
          true,
        );
      }
    },
    removeThread(threadId) {
      for (const [key, entry] of entries) {
        if (entry.context.threadId !== threadId) continue;
        entry.request?.controller?.abort();
        entry.request = null;
        entries.delete(key);
        try {
          Promise.resolve(cache?.remove?.(entry.context.cacheScope, threadId)).catch(() => {});
        } catch {}
      }
      for (const entry of entries.values())
        if (entry.snapshot?.data.sideThreads.some(item => item.id === threadId))
          this.updateSideThread(entry.context.threadId, { id: threadId }, { remove: true });
    },
    dispose() {
      if (disposed) return;
      disposeTasks?.();
      for (const entry of entries.values()) {
        entry.request?.controller?.abort();
        entry.request = null;
      }
      close(false, true);
      disposed = true;
      entries.clear();
      cached = null;
      suppressedClick = null;
      blockedContext = null;
      for (const remove of listeners) remove();
      for (const [name, value] of originalAria) {
        if (value == null) trigger.removeAttribute(name);
        else trigger.setAttribute(name, value);
      }
      times.length = 0;
      backgroundTimes.length = 0;
      activeBackgroundHasTasks = false;
      mutationButtons.clear();
      layer.remove();
      trigger.classList.remove("has-background-tasks");
      trigger.removeAttribute("data-background-list-error");
      trigger.removeAttribute("data-background-task-count");
      updateSessionMenuAria(trigger);
    },
  };
}
