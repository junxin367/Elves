import { WORKSPACE_READER_SELECTOR } from "../../protocol/core/overlay-coordinator";
import {
  POINTERDOWN_EXTRA_DISMISS_OVERLAY_KINDS,
  arbitrateBubbleEscape,
  arbitrateCaptureEscape,
  arbitrateNativeBack,
  checkModelMenuFocus,
  shouldCheckModelMenuFocusOnFocusOut,
  syncFocusedPaneAndDismissOutsideOverlays,
} from "../../protocol/global-input";

// ============================================================================
// 壳层全局键盘、返回键与独立窗口生命周期纯仲裁模型（零 React / 零 UI 依赖）
// 严格对齐 6072e9be6 features/global-input.js、session/page-lifecycle.js、session/side-panel.js：
// G-1: 捕获阶段先更新键盘导航模态并由 overlay-coordinator 仲裁通用弹出菜单（展开二级子菜单时放行）；
// G-2: 冒泡阶段单一 Esc 优先级：queueDrag -> overlay-coordinator -> 移动侧栏 -> 右侧侧边/子智能体保护 -> computer-use 中断 -> 关联会话/侧边创建返回；
// G-3: 用户要求右侧侧边会话与子智能体标签不再响应 Esc 关闭/隐藏，也不能借机触发主会话中断或返回；菜单关闭和弹窗原生取消保持原样；
// G-4: Codex computer-use 活跃态下按 Esc 中断当前 computer-use 轮次，不停止普通会话轮次；
// G-5: Android 原生返回键（elves-native-back）优先关闭媒体预览、引用预览 Popover/划词工具条与 React 浮层，再退出侧边创建页和关联会话；
// G-6: 挂起垫底中的移动端子智能体列表（inert / .subagents-mobile-suspended）仅作 220ms 入场底衬，不得拦截子代理详情原生返回键。
// ============================================================================

export type ShellInputModality = "pointer" | "keyboard";

export interface ShellGlobalInputOptions {
  /** 是否处于主会话路由（非设置/远程会话整页）。 */
  isSessionsRoute: boolean;
  /** 移动端/窄屏侧栏抽屉当前是否展开。 */
  mobileSidebarOpen: boolean;
  /** 关闭移动端侧栏抽屉。 */
  closeMobileSidebar: (options?: { focus?: boolean }) => void;
  /** 是否正在拖拽排队消息（G-2 最高 Esc 优先级）。 */
  isQueueDragging?: () => boolean;
  /** 取消拖拽排队消息。 */
  finishQueueDrag?: () => void;
  /** 是否有顶部独立页面（设置/远程会话）可经返回键退回会话页。 */
  canReturnToSessions?: boolean;
  /** 从子页返回会话页。 */
  returnToSessions?: () => void;
  /** 当前是否打开关联会话整页（侧边或只读子智能体）。 */
  isRelatedSessionOpen?: () => boolean;
  /** 从关联会话返回父会话。 */
  returnToParentSession?: () => Promise<unknown> | void;
  /** 当前是否处于手机端新建侧边等待页。 */
  isSideCreationOpen?: () => boolean;
  /** 退出手机端新建侧边等待页。 */
  requestSideCreationBack?: () => void;
  /** 当前是否正在执行 computer-use 任务（G-4）。 */
  isComputerUseRunning?: () => boolean;
  /** Esc 触发中断 computer-use（G-4）。 */
  stopComputerUse?: () => Promise<unknown> | void;
  /** 当前是否允许通过快捷键新建侧边会话（Windows/Linux Ctrl+Alt+S，macOS Cmd+Option+S）。 */
  canCreateSideThread?: () => boolean;
  /** 快捷键触发新建侧边会话。 */
  onCreateSideThread?: () => void;
  /** 关闭顶层 React 弹出层（如侧栏菜单、Open in 菜单、引用浮层等）。 */
  closeTopReactOverlay?: (reason: string) => boolean;
  /** 关闭手机选区引用浮层（G-5：Android 返回键优先关引用浮层）。 */
  dismissQuoteSelectionToolbar?: () => boolean;
  /** 异常通知回调。 */
  onError?: (message: string) => void;
  /** popstate 时先同步手机子智能体列表整页的挂起/恢复状态，再由外层切会话（UI-008）。 */
  onSyncMobileSubagentPopstate?: (state: unknown) => void;
  /** 桌面端切回前台时经单一焦点门面以 passive-restore 恢复焦点与选区。 */
  onPassiveRestoreFocus?: () => void;
  /** 独立会话窗口模式（隐藏左侧栏，仅保留完整会话与右侧多标签，并同步窗口标题）。 */
  isSessionWindow?: boolean;
  /** 当前展示的会话标题（用于独立窗口任务栏标题同步）。 */
  sessionTitle?: string;
  /** 独立窗口默认回退标题（默认“远程会话”/“Elves”）。 */
  defaultWindowTitle?: string;
  /** Android / 原生返回键触发时同步清理手机历史状态路由键（W-19）。 */
  syncMobileHistoryOnBack?: boolean;
  /** 可选 W-19 历史状态清理回调（默认在 React 壳层中注入 @elves/ui clearMobileScreenRoutes / stripRelatedReturnToParent）。 */
  cleanMobileHistoryOnRouteReturn?: () => void;
  cleanMobileHistoryOnRelatedReturn?: () => void;
}

const DEFAULT_FALLBACK_WINDOW_TITLES = new Set(["", "远程会话", "新会话", "新建会话", "Elves"]);

/**
 * 判断按键事件是否为 Ctrl+Alt+S（Windows/Linux）或 Cmd+Option+S（macOS）新建侧边快捷键。
 * 用户要求沿用 Codex 新建侧边快捷键：Windows/Linux Ctrl+Alt+S，macOS Cmd+Option+S。
 * 用物理 KeyS 兼容 Option 产生特殊字符；输入法、AltGr 和长按重复不触发创建。
 */
export function isCreateSideThreadShortcut(
  event: Pick<KeyboardEvent, "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "repeat" | "isComposing" | "getModifierState">,
  isMacPlatform: boolean,
): boolean {
  if (event.repeat || event.isComposing) return false;
  if (event.code !== "KeyS") return false;
  if (event.shiftKey) return false;
  if (typeof event.getModifierState === "function" && event.getModifierState("AltGraph")) {
    return false;
  }
  if (isMacPlatform) {
    return event.metaKey && event.altKey && !event.ctrlKey;
  }
  return event.ctrlKey && event.altKey && !event.metaKey;
}

/**
 * 判断按键事件是否为纯 F5（需要拦截，避免桌面端/工作区误刷），而 Ctrl+F5 / Cmd+R 放行硬刷新。
 */
export function shouldInterceptF5Refresh(event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">): boolean {
  return event.key === "F5" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
}

/**
 * 计算独立会话窗口应同步的页面/任务栏标题。
 * 用户要求独立会话窗口在任务栏显示会话标题（如会话窗口显示会话标题、文件预览窗口显示文件标题）：
 * 页面标题跟随顶部会话标题，Windows 客户端监听页面标题变化后更新原生窗口标题，不向网页开放窗口命令。
 * 顶部标题在多处更新，且 shell() 会重建整个 #app，因此只监听 #app 子节点替换并重新绑定标题元素；
 * 默认标题“远程会话”及无标题时回退页面原标题。文件预览页由 workspace-preview.js 自行设置文件标题。
 */
export function resolveSessionWindowDocumentTitle(sessionTitle: string | null | undefined, originalTitle: string): string {
  const trimmed = typeof sessionTitle === "string" ? sessionTitle.trim() : "";
  if (!trimmed || DEFAULT_FALLBACK_WINDOW_TITLES.has(trimmed)) {
    return originalTitle;
  }
  // 对齐 6072e9be6 side-panel.js:34 与 WorkspaceRootApp：统一带「 · Elves」后缀，避免父子双写竞态覆写掉后缀。（LP-0016 / LP-0685）
  return trimmed.endsWith(" · Elves") ? trimmed : `${trimmed} · Elves`;
}

/**
 * G-1：判定捕获阶段按键是否应切换到键盘导航模态（含展开二级子菜单导航放行）。
 */
export function resolveCaptureKeyModality(event: Pick<KeyboardEvent, "key" | "target">): {
  nextModality: ShellInputModality | null;
  allowSubmenuNavigation: boolean;
} {
  const key = event.key;
  const target = typeof Element !== "undefined" && event.target instanceof Element ? event.target : null;
  const inOpenSubmenu = Boolean(target?.closest?.('[role="menu"], [data-slot="popover-menu"], .ui-menu-submenu, .workspace-open-in-menu'));
  const isNavKey = key === "Tab" || key === "ArrowUp" || key === "ArrowDown" || key === "ArrowLeft" || key === "ArrowRight" || key === "Home" || key === "End";
  return {
    nextModality: isNavKey || key === "Escape" ? "keyboard" : null,
    allowSubmenuNavigation: inOpenSubmenu && isNavKey,
  };
}

/**
 * 检查 DOM 中当前是否存在挂起垫底的子智能体列表整页（G-6）。
 */
export function hasSuspendedSubagentScreenInDom(root: ParentNode | null | undefined): boolean {
  if (!root || typeof root.querySelector !== "function") return false;
  return Boolean(
    root.querySelector(
      '.subagents-mobile-suspended, [data-mobile-screen="subagents"][data-mobile-suspended="true"], .session-tools-screen.subagents-mobile-suspended',
    ),
  );
}

/**
 * 壳层全局捕获阶段键盘事件仲裁（G-1 / F5 拦截 / 新建侧边快捷键）。
 */
export function dispatchShellCaptureKeydown(
  event: KeyboardEvent,
  options: ShellGlobalInputOptions,
  doc: Document | null = typeof document !== "undefined" ? document : null,
): boolean {
  const modality = resolveCaptureKeyModality(event);
  if (modality.nextModality && doc?.documentElement) {
    doc.documentElement.dataset.inputModality = modality.nextModality;
  }
  if (modality.allowSubmenuNavigation) {
    return false;
  }

  if (shouldInterceptF5Refresh(event)) {
    event.preventDefault();
    return true;
  }

  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
  if (isCreateSideThreadShortcut(event, isMac) && options.canCreateSideThread?.()) {
    event.preventDefault();
    options.onCreateSideThread?.();
    return true;
  }

  return arbitrateCaptureEscape(event, {
    closeTopReactOverlay: options.closeTopReactOverlay,
  });
}

/**
 * 冒泡阶段单一 Esc 分级优先级仲裁（G-2 / G-3 / G-4）。
 */
export function dispatchShellBubbleKeydown(event: KeyboardEvent, options: ShellGlobalInputOptions): boolean {
  if (event.isComposing || event.key !== "Escape" || event.defaultPrevented) return false;

  const target = typeof Element !== "undefined" && event.target instanceof Element ? event.target : null;
  const inWorkspaceReader = Boolean(target?.closest?.(WORKSPACE_READER_SELECTOR));

  const handled = arbitrateBubbleEscape(event, {
    isQueueDragging: options.isQueueDragging,
    finishQueueDrag: options.finishQueueDrag,
    closeTopReactOverlay: options.closeTopReactOverlay,
    closeMobileSidebar: () => {
      options.closeMobileSidebar({ focus: true });
    },
    isComputerUseRunning: options.isComputerUseRunning,
    stopComputerUse: options.stopComputerUse,
    isRelatedSessionOpen: options.isRelatedSessionOpen,
    returnToParentSession: options.returnToParentSession,
    isSideCreationOpen: options.isSideCreationOpen,
    requestSideCreationBack: options.requestSideCreationBack,
    onError: options.onError,
  });

  if (handled) {
    return !inWorkspaceReader || event.defaultPrevented;
  }

  const hasOpenDialog = typeof document !== "undefined" && Boolean(document.querySelector("dialog[open]"));
  if (!hasOpenDialog && !inWorkspaceReader && options.mobileSidebarOpen) {
    event.preventDefault();
    options.closeMobileSidebar({ focus: true });
    return true;
  }

  return false;
}

export interface ShellNativeBackOutcome {
  handled: boolean;
  reason: string;
}

/**
 * Android 原生返回键（elves-native-back）统一仲裁入口（G-5 / G-6 / W-19）。
 */
export function dispatchShellNativeBack(
  event: Event,
  options: ShellGlobalInputOptions,
  doc: Document | null = typeof document !== "undefined" ? document : null,
): ShellNativeBackOutcome {
  if (event.defaultPrevented) {
    return { handled: true, reason: "already-prevented" };
  }

  if (options.dismissQuoteSelectionToolbar?.()) {
    event.preventDefault();
    return { handled: true, reason: "quote-selection-toolbar" };
  }

  const handledByProtocol = arbitrateNativeBack(event, {
    closeTopReactOverlay: options.closeTopReactOverlay,
    isSideCreationOpen: options.isSideCreationOpen,
    requestSideCreationBack: options.requestSideCreationBack,
    isRelatedSessionOpen: options.isRelatedSessionOpen,
    returnToParentSession: () => {
      if (options.syncMobileHistoryOnBack) {
        options.cleanMobileHistoryOnRelatedReturn?.();
      }
      return options.returnToParentSession?.();
    },
    onError: options.onError,
  });
  if (handledByProtocol) {
    return { handled: true, reason: "protocol-native-back" };
  }

  if (options.mobileSidebarOpen) {
    event.preventDefault();
    options.closeMobileSidebar({ focus: false });
    return { handled: true, reason: "mobile-sidebar" };
  }

  if (options.canReturnToSessions && options.returnToSessions) {
    event.preventDefault();
    if (options.syncMobileHistoryOnBack) {
      options.cleanMobileHistoryOnRouteReturn?.();
    }
    options.returnToSessions();
    return { handled: true, reason: "return-to-sessions" };
  }

  return {
    handled: false,
    reason: hasSuspendedSubagentScreenInDom(doc) ? "suspended-subagent-passthrough" : "none",
  };
}

/**
 * 按 6072e9be6 恢复（LP-0032）：旧位置 assets/harness/features/global-input.js:49-57,120-124。
 * 统一指针外部点击（含 skill-menu / file-mention-menu）、focusin、模型区 focusout 与窗口 blur 失焦收起。
 */
export function dispatchShellPointerDown(event: Event, doc: Document | null = typeof document !== "undefined" ? document : null): void {
  if (doc?.documentElement) {
    doc.documentElement.dataset.inputModality = "pointer";
  }
  syncFocusedPaneAndDismissOutsideOverlays(event, POINTERDOWN_EXTRA_DISMISS_OVERLAY_KINDS);
}

export function dispatchShellFocusIn(event: Event): void {
  syncFocusedPaneAndDismissOutsideOverlays(event);
}

export function dispatchShellFocusOut(event: { readonly target?: unknown; readonly relatedTarget?: unknown }): void {
  if (shouldCheckModelMenuFocusOnFocusOut(event)) {
    checkModelMenuFocus();
  }
}

export function dispatchShellWindowBlur(): void {
  checkModelMenuFocus();
}
