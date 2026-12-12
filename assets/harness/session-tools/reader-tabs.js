import { displayWorkspaceName, displayWorkspacePath, mountSessionFiles } from "../session-files.js";
import { createButton } from "../ui/button.js";
import { icon } from "../ui/icons.js";
import { applyWorkspaceFileIcon } from "../ui/file-icons.js";
import { activeDateTimePicker } from "../ui/datetime.js";
import { activePopup, cancelPendingPopup, closePopup, openPopup, pendingPopup } from "../ui/popup.js";
import { normalizeSessionStatus, sessionStatusPresentation } from "../session-status.js";
import { mountTaskLauncher, mountTaskView } from "../task-views.js";
import { mountSubagentsView } from "../subagent-views.js";
import { control, detailKey, displayedPath, node, sections } from "./changes-protocol.js";
import { mountSessionToolPages } from "./changes-pages.js";

export function tabKey(item) {
  if (item.kind === "launcher") return JSON.stringify(["launcher", item.nonce]);
  if (item.kind === "task") return JSON.stringify(["task", item.taskId]);
  if (item.kind === "side" || item.kind === "subagent") return JSON.stringify([item.kind, item.threadId]);
  if (item.kind === "side-creation") return JSON.stringify(["side-creation", item.requestId]);
  if (item.kind === "file")
    return JSON.stringify(["file", item.sourceThreadId || "", item.sourceProjectId || "", item.path.replaceAll("\\", "/")]);
  if (item.kind === "change") return JSON.stringify(["change", item.sourceProjectId || "", detailKey(item.file)]);
  if ((item.kind === "files" || item.kind === "changes") && item.sourceProjectId) {
    return JSON.stringify([item.kind, item.sourceProjectId]);
  }
  return item.kind;
}

export function mountWorkspaceSideCreation(workspace) {
  const status = node("div", "side-creation-status");
  status.setAttribute("role", "status");
  const spinner = node("span", "spinner"),
    message = node("p", "", "正在创建侧边会话…");
  spinner.setAttribute("aria-hidden", "true");
  spinner.append(icon("sessionActive"));
  let clearAction = null;
  const clearBtn = createButton({
    label: "已核对，解除锁定",
    ariaLabel: "确认已核对关联会话列表并解除新建锁定",
    variant: "secondary",
    size: "sm",
    onClick: () => clearAction?.(),
  });
  clearBtn.hidden = true;
  status.append(spinner, message, clearBtn);
  workspace.append(status);
  return {
    open() {},
    update(unknown, detail = {}) {
      const customMessage = typeof detail?.message === "string" ? detail.message.trim() : "";
      message.textContent = unknown ? customMessage || "正在确认创建结果，可继续使用主会话。" : "正在创建侧边会话…";
      spinner.hidden = unknown;
      clearAction =
        unknown && detail?.terminalUnknown === true && typeof detail?.onConfirmClear === "function" ? detail.onConfirmClear : null;
      clearBtn.hidden = !clearAction;
    },
    dispose() {
      status.remove();
    },
  };
}

// PC 工作区标签页管理器：负责标签生命周期（打开/选中/单关/批量关/清空）、112px 右键菜单、
// 侧边/子智能体防闪烁状态同步、各类型视图渲染器装配以及 tablist/dock 交互导航。
export function createReaderTabs({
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
  isDisposed,
  getCurrentContext,
  setCurrentContext,
  getAuthorizationKey,
  identity,
  authorizationIdentity,
  updateContext,
  openTask,
  syncLayout,
  finishDrag,
  isPanelSteadyOpen,
  pulseTransientClass,
}) {
  const { getContext, beforeOpen } = options;
  let sequence = 0,
    activeSequence = 0;

  function closePanelPopup(target = null) {
    const isOwnedTrigger = trigger => !!trigger && (trigger.workspaceReaderTabMenu === owner || dock.contains?.(trigger) === true);
    const pendingTrigger = typeof pendingPopup !== "undefined" ? pendingPopup?.trigger : null;
    const pendingOwned = isOwnedTrigger(pendingTrigger) && (!target || pendingTrigger === target);
    if (pendingOwned) {
      cancelPendingPopup();
    }
    const popupTrigger = typeof activePopup !== "undefined" ? activePopup?.trigger : null;
    if (!isOwnedTrigger(popupTrigger)) return;
    if (!target || popupTrigger === target) {
      closePopup(false, pendingOwned || !pendingTrigger ? undefined : { exceptTrigger: pendingTrigger });
    }
  }

  // 仅关闭归属正在移除的标签（tab 或其 view 子树）的弹层与待展开探测，避免后台标签关闭越权打断当前激活标签的菜单操作。
  function closeRecordsPopup(records) {
    const ownsTrigger = trigger =>
      !!trigger &&
      records.some(
        record => record.tab === trigger || record.tab?.contains?.(trigger) === true || record.view?.contains?.(trigger) === true,
      );
    const pendingTrigger = typeof pendingPopup !== "undefined" ? pendingPopup?.trigger : null;
    const pendingOwned = ownsTrigger(pendingTrigger);
    if (pendingOwned) cancelPendingPopup();
    const popupTrigger = typeof activePopup !== "undefined" ? activePopup?.trigger : null;
    if (ownsTrigger(popupTrigger)) {
      closePopup(false, pendingOwned || !pendingTrigger ? undefined : { exceptTrigger: pendingTrigger });
    }
  }

  function hidePanel() {
    // 用户要求隐藏后恢复原页面：只收起容器，保留标签 DOM、iframe、滚动和草稿，不调用 dispose 或重载。
    closePanelPopup();
    const currentContext = getCurrentContext();
    if (currentContext) currentContext.expanded = false;
    syncLayout();
    toggle.focus({ preventScroll: true });
  }

  function selectTab(record, focus = false, context = getCurrentContext()) {
    if (!record || isDisposed() || !context) return;
    const currentContext = getCurrentContext();
    const previousActive = context.active;
    const panelAlreadyVisible = isPanelSteadyOpen();
    if (context === currentContext) closePanelPopup();
    record.lastActiveAt = ++activeSequence;
    context.active = record.key;
    for (const candidate of context.tabs.values()) {
      const selected = candidate === record;
      candidate.button.setAttribute("aria-selected", String(selected));
      candidate.button.tabIndex = selected ? 0 : -1;
      candidate.tab.classList.toggle("selected", selected);
    }
    syncLayout();
    if (context === getCurrentContext()) {
      if (panelAlreadyVisible && previousActive && previousActive !== record.key) {
        pulseTransientClass(record.view, "workspace-reader-view-entering", 180);
      }
      if (!dock.hidden) record.tab.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      if (focus) record.button.focus({ preventScroll: true });
    }
  }

  function closeTab(key, focus = true, context = getCurrentContext()) {
    const currentContext = getCurrentContext();
    const tabs = context?.tabs,
      record = tabs?.get(key);
    if (!record) return;
    if (context === currentContext) closeRecordsPopup([record]);
    const order = [...tabs.keys()],
      index = order.indexOf(key);
    record.renderer.dispose();
    record.tab.remove();
    record.view.remove();
    tabs.delete(key);
    if (!tabs.size) context.expanded = false;
    if (context.active === key) {
      context.active = null;
      selectTab(tabs.get(order[index + 1]) || tabs.get(order[index - 1]), focus, context);
    }
    syncLayout();
    if (!tabs.size && focus && context === getCurrentContext()) trigger?.focus({ preventScroll: true });
    record.item.onClose?.();
  }

  function closeTabs(keys, { context = getCurrentContext(), fallbackRecord = null, focus = true } = {}) {
    const currentContext = getCurrentContext();
    const tabs = context?.tabs;
    if (!tabs || !keys.length) return;
    const targets = [];
    for (const key of keys) {
      const record = tabs.get(key);
      if (record) targets.push(record);
    }
    if (!targets.length) return;
    if (context === currentContext) closeRecordsPopup(targets);
    const activeClosed = targets.some(record => record.key === context.active);
    for (const record of targets) {
      record.renderer.dispose();
      record.tab.remove();
      record.view.remove();
      tabs.delete(record.key);
    }
    if (!tabs.size) {
      context.active = null;
      context.expanded = false;
      syncLayout();
      if (focus && context === getCurrentContext()) trigger?.focus({ preventScroll: true });
    } else if (activeClosed) {
      context.active = null;
      const next = fallbackRecord && tabs.get(fallbackRecord.key) === fallbackRecord ? fallbackRecord : tabs.values().next().value;
      selectTab(next, focus, context);
    } else {
      syncLayout();
    }
    for (const record of targets) record.item.onClose?.();
  }

  function clearContexts(disposeOptions = undefined) {
    closePanelPopup();
    finishDrag(false);
    // 批量清空全部上下文时直接销毁并移除节点，禁止逐个走 closeTab -> selectTab，
    // 避免销毁过程中间把隐藏标签瞬时切为 setVisible(true) 触发多余拉取与租约续期。
    const closed = [];
    for (const context of contexts.values()) {
      context.active = null;
      context.expanded = false;
      for (const record of context.tabs.values()) {
        record.renderer.dispose(disposeOptions);
        record.tab.remove();
        record.view.remove();
        closed.push(record);
      }
      context.tabs.clear();
    }
    contexts.clear();
    setCurrentContext(null);
    syncLayout();
    for (const record of closed) record.item.onClose?.();
  }

  function openTab(item, { reveal = true, replace = null } = {}) {
    if (isDisposed()) return;
    updateContext();
    beforeOpen?.({ keepMenu: item.kind === "task" || item.kind === "subagents" });
    const context = getCurrentContext(),
      tabs = context.tabs;
    if (reveal) context.expanded = true;
    const key = tabKey(item),
      existing = tabs.get(key);
    const replaced = replace?.item.kind === "launcher" && tabs.get(replace.key) === replace ? replace : null;
    if (existing) {
      if (item.kind === "side") existing.updateState?.(item, "related");
      selectTab(existing);
      if (item.kind === "file") void existing.renderer.openFile(item.path, item.line);
      else if (item.kind === "change") {
        if (!item.deferOpen) {
          existing.provisionalChange = false;
          existing.openChangeEpoch = (existing.openChangeEpoch || 0) + 1;
          void existing.renderer.openChange(item.file, item.list);
        }
      } else if (item.kind === "changes") existing.renderer.open("changes");
      else void existing.renderer.open();
      if (reveal) existing.renderer.focusComposer?.();
      if (replaced && replaced !== existing) closeTab(replaced.key, false, context);
      return existing;
    }
    const id = `${owner}-${++sequence}`;
    const threadTab = item.kind === "side" || item.kind === "subagent";
    const side = threadTab || item.kind === "side-creation";
    const taskPage = ["records", "task", "launcher"].includes(item.kind);
    const subagentsPage = item.kind === "subagents";
    // 用户要求 PC 只在外层标签显示“任务详情”，原生长名称保留在详情和标签提示，不挤压关闭按钮；
    // 原“任务记录”统一改名为“后台任务”，并新增“子智能体”列表标签页。
    const label = subagentsPage
      ? "子智能体"
      : taskPage
        ? { records: "后台任务", task: "任务详情", launcher: "新标签页" }[item.kind]
        : side
          ? item.title
          : item.kind === "changes"
            ? "变更"
            : item.kind === "files"
              ? "打开文件"
              : `${displayWorkspaceName((item.path || item.file.path).split(/[\\/]/).at(-1))}${item.kind === "change" ? " · 变更" : ""}`;
    let title =
      item.kind === "change"
        ? `${sections.find(([name]) => name === item.file.section)?.[1] || "变更"}：${displayedPath(item.file)}`
        : item.path
          ? displayWorkspacePath(item.path)
          : item.kind === "task"
            ? item.title || label
            : label;
    const tab = node("div", "workspace-reader-tab");
    tab.setAttribute("role", "presentation");
    if (desktop() && getCurrentContext()?.expanded && !dock.hidden) {
      pulseTransientClass(tab, "workspace-reader-tab-entering", 200);
    }
    const button = control(
      "",
      title,
      () => {
        if (!ownsTab()) return;
        selectTab(record);
        record.renderer.focusComposer?.();
      },
      "workspace-reader-tab-select",
    );
    button.id = `${id}-tab`;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", id);
    const symbol = node("span", "workspace-reader-tab-icon");
    symbol.innerHTML = `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">${
      item.kind === "subagents"
        ? '<circle cx="10" cy="4.2" r="2.1"/><circle cx="5" cy="15" r="2.1"/><circle cx="15" cy="15" r="2.1"/><path d="M10 6.3V10M10 10H7A2 2 0 0 0 5 12v.9M10 10h3a2 2 0 0 1 2 2v.9"/>'
        : item.kind === "records"
          ? '<circle cx="10" cy="10" r="7"/><path d="M10 5v5l3 2"/>'
          : item.kind === "task"
            ? '<rect x="2" y="3" width="16" height="14" rx="2"/><path d="m5 7 3 3-3 3m6 0h3"/>'
            : item.kind === "launcher"
              ? '<path d="M5 10h10M10 5v10"/>'
              : side
                ? '<path d="M3 3.5h14v10H8l-4 3v-3H3z"/><path d="M6 7h8M6 10h5"/>'
                : item.kind === "changes" || item.kind === "change"
                  ? '<rect x="4" y="2.5" width="12" height="15" rx="2"/><path d="M7 7h6M10 4v6M7 13h6"/>'
                  : '<path d="M11.5 2.5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V7z"/><path d="M11 2.5V7h5"/>'
    }</svg>`;
    symbol.setAttribute("aria-hidden", "true");
    // 用户要求普通文件标签与文件树同形同色；文件导航、变更、任务与会话状态仍使用各自图标。
    if (item.kind === "file") applyWorkspaceFileIcon(symbol, item.path, { tab: true });
    const originalSymbol = symbol.innerHTML;
    let renderedSymbolMarkup = originalSymbol;
    let threadRunning = item.running === true,
      threadUnread = item.unread === true;
    let presentation = sessionStatusPresentation(item);
    let scheduledSummary = item.scheduledMessageSummary,
      scheduledRevision = item.scheduledMessageRevision ?? -1;
    const observedStates = new Map([["related", JSON.stringify(presentation)]]);
    const observedTitles = new Map([
      ["pane", title],
      ["related", title],
    ]);
    const updateThreadState = (state, source = "pane") => {
      const previous = JSON.stringify([presentation, threadRunning, threadUnread, scheduledSummary, scheduledRevision]);
      if (typeof state.running === "boolean") threadRunning = state.running;
      if (typeof state.unread === "boolean") threadUnread = state.unread;
      else if (typeof state.hasUnreadTurn === "boolean") threadUnread = state.hasUnreadTurn;
      if (Number.isSafeInteger(state.scheduledMessageRevision) && state.scheduledMessageRevision >= scheduledRevision) {
        scheduledRevision = state.scheduledMessageRevision;
        scheduledSummary = state.scheduledMessageSummary;
      }
      let next = normalizeSessionStatus(state.displayStatus);
      if (!next && (typeof state.running === "boolean" || typeof state.unread === "boolean"))
        next = sessionStatusPresentation({ running: threadRunning, hasUnreadTurn: threadUnread });
      if (next && ["idle", "scheduled"].includes(next.state) && scheduledRevision >= 0)
        next = sessionStatusPresentation({ scheduledMessageSummary: scheduledSummary });
      if (next) {
        const signature = JSON.stringify(next);
        // 目录重复返回旧状态时不覆盖同文档侧边面板的新状态；新读取还会由菜单的请求代次校验保护。
        if (observedStates.get(source) !== signature) {
          observedStates.set(source, signature);
          presentation = next;
        }
      }
      // 用户确认标签共用九种状态优先级；保留等待类型未知的兼容状态，低优先级信息不因显示被清除。
      const nextSymbolMarkup = presentation.icon ? icon(presentation.icon).innerHTML : originalSymbol;
      if (renderedSymbolMarkup !== nextSymbolMarkup) {
        renderedSymbolMarkup = nextSymbolMarkup;
        symbol.innerHTML = nextSymbolMarkup;
      }
      for (const name of ["occupied", "waiting", "approval", "reply", "active", "error", "background", "scheduled", "unread"])
        symbol.classList.toggle(name, presentation.state === name);
      symbol.classList.toggle("spinner", presentation.state === "active");
      symbol.setAttribute("data-state", presentation.state);
      button.title = presentation.state === "idle" ? title : `${title}，${presentation.label}`;
      button.setAttribute("aria-label", button.title);
      return previous !== JSON.stringify([presentation, threadRunning, threadUnread, scheduledSummary, scheduledRevision]);
    };
    if (threadTab) updateThreadState(item, "initial");
    const labelNode = node("span", "workspace-reader-tab-label", label);
    button.append(symbol, labelNode);
    const remove = control(
      "×",
      `关闭${label}`,
      () => {
        if (ownsTab()) closeTab(key);
      },
      "workspace-reader-tab-close",
    );
    tab.append(button, remove);
    const view = node("section", "workspace-reader-view");
    view.id = id;
    view.setAttribute("role", "tabpanel");
    view.setAttribute("aria-labelledby", button.id);
    if (replaced) tablist.insertBefore(tab, replaced.tab);
    else tablist.append(tab);
    views.append(view);
    let record = null;
    const retainsTab = () =>
      !isDisposed() &&
      !!record &&
      tabs.get(key) === record &&
      contexts.get(context.key) === context &&
      getAuthorizationKey() === authorizationIdentity();
    const ownsTab = () => retainsTab() && getCurrentContext() === context && context.key === identity();
    // 用户要求 PC 中键点击关闭标签；按下时阻止浏览器自动滚屏，松开后复用正常关闭，不关闭服务端会话。
    tab.addEventListener("mousedown", event => {
      if (event.button === 1 && ownsTab()) event.preventDefault();
    });
    tab.addEventListener("auxclick", event => {
      if (event.button !== 1 || !ownsTab()) return;
      event.preventDefault();
      event.stopPropagation();
      closeTab(key);
    });
    // 用户要求标签页支持右键菜单（关闭其他、关闭左侧、关闭右侧、关闭全部标签页）；复用公共 ui/popup.js，
    // 触发器挂在 tab 容器而非 role="tab" 按钮以免覆盖 aria-controls，关闭菜单时焦点仍回到标签按钮。
    tab.focus = focusOptions => {
      if (button.isConnected && !tab.hidden) button.focus(focusOptions);
    };
    function openTabContextMenu(position = null) {
      if (!ownsTab() || !desktop()) return;
      const order = [...context.tabs.keys()],
        index = order.indexOf(key);
      if (index < 0) return;
      tab.workspaceReaderTabMenu = owner;
      tab.popupClassName = "workspace-reader-tab-popup thread-row-popup";
      // 按方案 B 统一紧凑右键下限 112px（COMPACT_CONTEXT_MENU_MIN_WIDTH），随文案自适应撑开。
      tab.popupWidth = 112;
      tab.popupAutoWidth = true;
      tab.setAttribute("aria-label", `${labelNode.textContent || label}标签页操作`);
      tab.menuOptions = [
        {
          value: "closeOthers",
          label: "关闭其他标签页",
          icon: "closeOthers",
          disabled: order.length <= 1,
          action: () => {
            if (!ownsTab()) return;
            const others = [...context.tabs.keys()].filter(tabKey => tabKey !== key);
            if (others.length) closeTabs(others, { context, fallbackRecord: record });
          },
        },
        {
          value: "closeLeft",
          label: "关闭左侧标签页",
          icon: "closeLeft",
          disabled: index <= 0,
          action: () => {
            if (!ownsTab()) return;
            const currentOrder = [...context.tabs.keys()],
              currentIndex = currentOrder.indexOf(key);
            if (currentIndex > 0) closeTabs(currentOrder.slice(0, currentIndex), { context, fallbackRecord: record });
          },
        },
        {
          value: "closeRight",
          label: "关闭右侧标签页",
          icon: "closeRight",
          disabled: index >= order.length - 1,
          action: () => {
            if (!ownsTab()) return;
            const currentOrder = [...context.tabs.keys()],
              currentIndex = currentOrder.indexOf(key);
            if (currentIndex >= 0 && currentIndex < currentOrder.length - 1)
              closeTabs(currentOrder.slice(currentIndex + 1), { context, fallbackRecord: record });
          },
        },
        {
          value: "closeAll",
          label: "关闭全部标签页",
          icon: "closeCircle",
          separatorBefore: true,
          disabled: order.length === 0,
          action: () => {
            if (!ownsTab()) return;
            closeTabs([...context.tabs.keys()], { context });
          },
        },
      ];
      openPopup(tab, { position });
    }
    tab.addEventListener("contextmenu", event => {
      if (!ownsTab() || !desktop()) return;
      event.preventDefault();
      event.stopPropagation();
      const hasPoint =
        Number.isFinite(event.clientX) &&
        Number.isFinite(event.clientY) &&
        event.clientX >= 0 &&
        event.clientY >= 0 &&
        (event.clientX > 0 || event.clientY > 0);
      const touchOrPen = (event.pointerType === "touch" || event.pointerType === "pen") && hasPoint;
      const keyboardTrigger = !touchOrPen && (event.button === -1 || event.pointerType === "" || event.pointerId === -1 || !hasPoint);
      const position = keyboardTrigger ? null : { x: event.clientX, y: event.clientY };
      openTabContextMenu(position);
    });
    const embedded = {
      id,
      onClose: () => {
        if (ownsTab()) closeTab(key);
      },
      onOpenFile: (path, line) => {
        if (ownsTab()) openTab({ kind: "file", path, line, sourceThreadId: item.sourceThreadId, sourceProjectId: item.sourceProjectId });
      },
      onOpenChange: (file, list) => {
        if (ownsTab()) openTab({ kind: "change", file, list, sourceProjectId: item.sourceProjectId });
      },
    };
    // 后台标签的迟到读取只更新所属会话，不能从当前主会话借用 threadId/projectId；授权变化立即失效。
    const rendererOptions = {
      ...options,
      workspace: view,
      beforeOpen: undefined,
      embedded,
      // 侧边正文文件与跨项目引用文件固定使用原来源身份；切换主会话、新建项目或同名路径不能改借另一实例/项目。
      getContext: () =>
        authorizationIdentity(context.value) !== authorizationIdentity()
          ? {}
          : item.sourceThreadId
            ? { ...context.value, threadId: item.sourceThreadId, creating: false, projectId: null }
            : item.sourceProjectId
              ? { ...context.value, threadId: null, creating: true, projectId: item.sourceProjectId }
              : context.value,
    };
    // 每个标签保留自己的阅读 DOM、滚动和请求；详情不重复写变更列表的持久缓存。
    // 用户要求统一同文档多实例架构：PC 右侧子智能体与可写侧边会话统一挂载同文档 ConversationPane（零 iframe 冷启动、共享 WS 与 live-store）。
    const renderer = threadTab
      ? typeof options.mountConversationPane === "function"
        ? options.mountConversationPane({
            container: view,
            mode: item.kind,
            threadId: item.threadId,
            parentThreadId: context.value.threadId || null,
            initialTitle: item.title,
            initialState: item,
            callbacks: {
              onStateChange: state => {
                if (!retainsTab()) return;
                if (state.displayStatus !== undefined && normalizeSessionStatus(state.displayStatus) === null) return;
                // 用户要求侧边或子智能体确认关闭/删除后移除对应标签；后台标签也释放，保留其他会话、文件及当前焦点。
                if (threadTab && state.closed === true) {
                  closeTab(key, false, context);
                  return;
                }
                if (item.kind === "side") record.updateTitle(state.title, "pane");
                const changed = updateThreadState(state);
                if (changed && item.kind === "side")
                  options.onSideThreadState?.(item.threadId, {
                    displayStatus: presentation,
                    running: threadRunning,
                    hasUnreadTurn: threadUnread,
                    ...(scheduledRevision >= 0
                      ? { scheduledMessageSummary: scheduledSummary, scheduledMessageRevision: scheduledRevision }
                      : {}),
                  });
              },
              onOpenFile: (path, line, targetOptions = null) => {
                // 用户要求侧边正文文件打开在外层同级标签，保留原侧边面板、输入草稿和阅读位置；
                // 侧边输入区点击跨项目 `@file` 芯片时优先按来源 projectId 打开，否则沿用侧边线程上下文。
                if (ownsTab() && desktop() && context.active === key) {
                  const crossProjectId =
                    typeof targetOptions?.projectId === "string" && targetOptions.projectId.trim() ? targetOptions.projectId.trim() : "";
                  openTab(
                    crossProjectId
                      ? { kind: "file", path, line, sourceProjectId: crossProjectId }
                      : { kind: "file", path, line, sourceThreadId: item.threadId },
                  );
                }
              },
              onThreadRead: threadId => {
                // 隐藏标签或可见侧边面板确认已读后，只要标签还保留就同步外层菜单和侧栏。
                if (retainsTab() && item.kind === "side") options.onSideThreadRead?.(threadId);
              },
            },
          })
        : { open() {}, updateTitle() {}, focusComposer() {}, setVisible() {}, dispose() {} }
      : item.kind === "side-creation"
        ? mountWorkspaceSideCreation(view)
        : item.kind === "launcher"
          ? mountTaskLauncher(view, rendererOptions.getContext, kind => {
              if (!ownsTab() || context.active !== key) return;
              if (kind === "side") {
                if (options.createSideThread?.()) closeTab(key, false, context);
              } else if (["records", "subagents", "files", "changes"].includes(kind)) openTab({ kind }, { replace: record });
            })
          : subagentsPage
            ? mountSubagentsView(view, {
                getContext: rendererOptions.getContext,
                read: options.readSubagents,
                getCachedSnapshot: options.getCachedSubagents,
                renderSubagentIcon: options.renderSubagentIcon,
                openSubagent: (agent, parentThreadId) => {
                  if (ownsTab()) Promise.resolve(options.openSubagent?.(agent, parentThreadId)).catch(() => {});
                },
              })
            : taskPage
              ? mountTaskView(view, {
                  item,
                  getContext: rendererOptions.getContext,
                  read: options.readTasks,
                  stop: options.stopTask,
                  pending: stopRequests,
                  openTask: task => {
                    if (ownsTab()) openTask(task);
                  },
                  describeTask: options.describeTask,
                  buildTaskActions: options.buildTaskActions,
                })
              : item.kind === "changes" || item.kind === "change"
                ? mountSessionToolPages({ ...rendererOptions, cache: item.kind === "changes" ? options.cache : null })
                : mountSessionFiles(rendererOptions);
    record = {
      key,
      item,
      tab,
      button,
      view,
      renderer,
      lastActiveAt: ++activeSequence,
      openContextMenu: openTabContextMenu,
      updateState(value, source = "related") {
        if (item.kind === "side" && retainsTab()) updateThreadState({ ...value, displayStatus: sessionStatusPresentation(value) }, source);
      },
      updateTitle(value, source) {
        if (item.kind !== "side" || !retainsTab() || typeof value !== "string") return false;
        const next = value.trim();
        if (!next || Array.from(next).length > 200) return false;
        if (observedTitles.has(source)) {
          // 只同步该来源自身变化的名称；重复的面板状态或菜单缓存不能回退另一来源已确认的新名称。
          if (observedTitles.get(source) === next) return false;
          observedTitles.set(source, next);
        }
        if (next === title) return false;
        // 命名只更新原标签及其辅助说明，不重建同文档面板，保留侧边草稿、阅读位置和执行/未读标记。
        title = item.title = next;
        labelNode.textContent = next;
        remove.title = `关闭${next}`;
        remove.setAttribute("aria-label", remove.title);
        renderer.updateTitle?.(next);
        updateThreadState({});
        return true;
      },
    };
    if (replaced) {
      // 选择入口后在原位置替换新标签；其余标签的 DOM、顺序、滚动和草稿都不能重建。
      const ordered = [...tabs];
      tabs.clear();
      for (const [k, v] of ordered) {
        if (k === replaced.key) tabs.set(key, record);
        tabs.set(k, v);
      }
    } else tabs.set(key, record);
    selectTab(record);
    if (replaced) closeTab(replaced.key, false, context);
    if (side) {
      renderer.open();
      if (reveal) renderer.focusComposer?.();
    } else if (item.kind === "changes") renderer.open("changes");
    else if (item.kind === "change") {
      if (!item.deferOpen) {
        record.openChangeEpoch = (record.openChangeEpoch || 0) + 1;
        void renderer.openChange(item.file, item.list);
      }
    } else if (item.kind === "files" || taskPage || subagentsPage) void renderer.open();
    else void renderer.openFile(item.path, item.line);
    return record;
  }

  function openLauncherTab() {
    return openTab({ kind: "launcher", nonce: ++sequence });
  }

  // OPT-011：定位隐藏中的右侧侧边/子智能体标签页并展开面板，便于跨面板引用跳转。
  function activateThreadTab(threadId) {
    const currentContext = getCurrentContext();
    if (isDisposed() || !desktop() || typeof threadId !== "string" || !threadId || !currentContext) return false;
    for (const record of currentContext.tabs.values()) {
      if ((record.item.kind === "side" || record.item.kind === "subagent") && record.item.threadId === threadId) {
        currentContext.expanded = true;
        selectTab(record);
        return true;
      }
    }
    return false;
  }

  function openThreadTab(item, kind, { reveal = true } = {}) {
    if (!desktop() || isDisposed() || typeof item?.id !== "string" || !/^[A-Za-z0-9_-]{1,120}$/.test(item.id)) return false;
    const parentThreadId = getContext()?.threadId;
    if (!parentThreadId || item.id === parentThreadId) return false;
    // 用户要求 PC 子会话与侧边会话一样和主聊天并排，共用文件/变更标签栏；
    // 按会话类型和 ID 复用已有标签，不切换主会话、不重载或重发，手机和 Android 继续走整页。
    const title = kind === "subagent" ? item.name || item.title || "子智能体" : item.title || item.name || "侧边会话";
    openTab(
      {
        kind,
        threadId: item.id,
        title: String(title),
        ...(typeof item.ephemeral === "boolean" ? { ephemeral: item.ephemeral } : {}),
        unread: item.hasUnreadTurn === true || item.unread === true,
        running: item.running === true || (kind === "subagent" && item.status === "active"),
        displayStatus: sessionStatusPresentation(item),
        scheduledMessageSummary: item.scheduledMessageSummary,
        scheduledMessageRevision: item.scheduledMessageRevision,
      },
      { reveal },
    );
    return true;
  }

  const onTablistWheel = event => {
    if (event.ctrlKey || event.metaKey || tablist.scrollWidth <= tablist.clientWidth) return;
    // 用户要求标签栏滚轮横向浏览：保留触控板主滚动方向，普通竖向滚轮映射到横向。
    // deltaMode 为行时按 16px/行转换，为页时按标签栏可见宽度转换；缩放手势仍交给浏览器。
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (!delta) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? tablist.clientWidth : 1;
    event.preventDefault();
    tablist.scrollLeft = Math.max(0, Math.min(tablist.scrollWidth - tablist.clientWidth, tablist.scrollLeft + delta * unit));
  };

  const onTablistKeyDown = event => {
    const records = [...(getCurrentContext()?.tabs.values() || [])],
      index = records.findIndex(record => record.button === event.target);
    if (index < 0 || event.altKey || event.ctrlKey || event.metaKey) return;
    const next = {
      ArrowLeft: (index - 1 + records.length) % records.length,
      ArrowRight: (index + 1) % records.length,
      Home: 0,
      End: records.length - 1,
    }[event.key];
    if (next != null) {
      event.preventDefault();
      selectTab(records[next], true);
    } else if (event.key === "Delete") {
      event.preventDefault();
      closeTab(records[index].key);
    } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      records[index].openContextMenu?.(null);
    }
  };

  const onDockKeyDown = event => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]")) return;
    if (activePopup?.trigger && (activePopup.trigger.workspaceReaderTabMenu === owner || dock.contains?.(activePopup.trigger) === true)) {
      event.preventDefault();
      event.stopPropagation();
      closePopup(true);
      return;
    }
    const currentContext = getCurrentContext();
    const activeRecord = currentContext?.tabs.get(currentContext.active);
    // 优先经由宿主注入的单一 overlay-coordinator 仲裁当前面板及全局浮层（tooltip 10 -> popup 20 -> datetime 30 -> model 40 -> skill 45），
    // 不再保留平行的 renderer Esc 分支，同时遵守 root 模块不直接依赖 core/ 的分层边界。
    if (
      typeof options.handleOverlayEscape === "function" &&
      options.handleOverlayEscape(event, { preferredOwnerPaneId: activeRecord?.renderer?.id || null })
    ) {
      event.stopPropagation();
      return;
    }
    // 存在日期时间选择器或全局用量提示等外层浮层时，放行冒泡交由 global-input.js 先关闭浮层，不提前收起标签栏。
    if (
      (typeof activeDateTimePicker !== "undefined" && activeDateTimePicker) ||
      document.querySelector?.(".context-usage-tooltip, .claude-usage-tooltip")
    )
      return;
    // 用户取消会话标签的 Esc 收起；标签栏聚焦时也保持原页面，并阻止冒泡误操作主会话。
    if (["side", "subagent"].includes(activeRecord?.item.kind)) {
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    hidePanel();
  };

  tablist.addEventListener("wheel", onTablistWheel, { passive: false });
  tablist.addEventListener("keydown", onTablistKeyDown);
  dock.addEventListener("keydown", onDockKeyDown);

  return {
    closePanelPopup,
    closeRecordsPopup,
    hidePanel,
    selectTab,
    closeTab,
    closeTabs,
    clearContexts,
    openTab,
    openLauncherTab,
    activateThreadTab,
    openThreadTab,
    disposeListeners() {
      tablist.removeEventListener("wheel", onTablistWheel);
      tablist.removeEventListener("keydown", onTablistKeyDown);
      dock.removeEventListener("keydown", onDockKeyDown);
    },
  };
}
