// 用户要求（第 3.1 节第 3 条）：协议与交互仲裁规则以 6072e9be6 旧模块为准；
// 本文件原样迁移自 6072e9be6 assets/harness/features/global-input.js 的 6 处核心键盘与原生返回键仲裁规则：
// 1. 捕获阶段先更新键盘导航模态并由 overlay-coordinator 仲裁通用弹出菜单（展开二级子菜单时放行）；
// 2. 冒泡阶段单一 Esc 优先级：queueDrag -> overlay-coordinator -> 移动侧栏 -> 右侧侧边/子智能体保护 -> computer-use 中断 -> 关联会话/侧边创建返回；
// 3. 用户要求右侧侧边会话与子智能体标签不再响应 Esc 关闭/隐藏，也不能借机触发主会话中断或返回；
// 4. Codex computer-use 活跃态下按 Esc 中断当前 computer-use 轮次，不停止普通会话轮次；
// 5. Android 原生返回键（elves-native-back）依次关闭媒体预览、弹层、引用预览/划词工具条、日期选择器、侧边创建页和关联会话；
// 6. 挂起垫底中的移动端子智能体列表（inert / .subagents-mobile-suspended）仅作 220ms 入场底衬，不得拦截子代理详情原生返回键。

import {
  WORKSPACE_READER_SELECTOR,
  dismissOverlaysOutside,
  dismissUnfocusedOverlays,
  eventPathNodes,
  handleOverlayEscape,
  pathMatchesSelector,
  resolvePaneFromEvent,
} from "./core/overlay-coordinator";
import { getFocusedConversationPane, getMainConversationPane, setFocusedConversationPane } from "./core/pane-registry";
import { isComputerUseActive } from "./session/capabilities";
import { relatedSessionView, sideCreationView } from "./session/related-state";
import { $ } from "./ui/host-hooks";

export const BASE_OUTSIDE_DISMISS_OVERLAY_KINDS = ["popup", "datetime", "tooltip", "model-menu"] as const;
// 按 6072e9be6 恢复（LP-0032）：旧位置 assets/harness/features/global-input.js:51,54-57,120-124
export const POINTERDOWN_EXTRA_DISMISS_OVERLAY_KINDS = ["skill-menu", "file-mention-menu"] as const;
export const MODEL_MENU_FOCUS_SELECTOR = ".model-button,.model-settings";

export function syncFocusedPaneAndDismissOutsideOverlays(event: any, extraKinds: readonly string[] = []): void {
  const targetPane = resolvePaneFromEvent(event);
  setFocusedConversationPane(targetPane);
  const kinds =
    Array.isArray(extraKinds) && extraKinds.length ? [...BASE_OUTSIDE_DISMISS_OVERLAY_KINDS, ...extraKinds] : [...BASE_OUTSIDE_DISMISS_OVERLAY_KINDS];
  dismissOverlaysOutside(event, { kinds });
  dismissOverlaysOutside(event, { kinds: ["quote-preview"] });
}

export function shouldCheckModelMenuFocusOnFocusOut(event: { readonly target?: any; readonly relatedTarget?: any } | null | undefined): boolean {
  return Boolean(event?.target?.closest?.(MODEL_MENU_FOCUS_SELECTOR) && !event?.relatedTarget?.closest?.(MODEL_MENU_FOCUS_SELECTOR));
}

/**
 * 按 6072e9be6 恢复（LP-0032）：旧位置 assets/harness/features/global-input.js:54-57,120-124。
 * 窗口失焦或焦点离开模型菜单区域时，在微任务中仅收起失焦的 model-menu，不误关常驻或非模型浮层。
 */
export function checkModelMenuFocus(options?: Parameters<typeof dismissUnfocusedOverlays>[0]): void {
  queueMicrotask(() => {
    dismissUnfocusedOverlays({ ...options, kinds: ["model-menu"] });
  });
}

export interface EscapeArbitrationHooks {
  readonly isQueueDragging?: () => boolean;
  readonly finishQueueDrag?: () => void;
  readonly closeTopReactOverlay?: (reason: string) => boolean;
  readonly closeMobileSidebar?: () => void;
  readonly isComputerUseRunning?: () => boolean;
  readonly stopComputerUse?: () => Promise<unknown> | void;
  readonly isRelatedSessionOpen?: () => boolean;
  readonly returnToParentSession?: () => Promise<unknown> | void;
  readonly isSideCreationOpen?: () => boolean;
  readonly requestSideCreationBack?: () => void;
  readonly onError?: (message: string) => void;
}

/**
 * 捕获阶段 Escape 仲裁：先收起顶层 popup/React 弹层，防止编辑器或搜索框先消费 Esc 导致弹层悬空。
 */
export function arbitrateCaptureEscape(event: KeyboardEvent, hooks: Pick<EscapeArbitrationHooks, "closeTopReactOverlay"> = {}): boolean {
  if (event.isComposing || event.key !== "Escape") return false;
  if (handleOverlayEscape(event, { kinds: ["popup"], capture: true })) return true;
  if (hooks.closeTopReactOverlay?.("escape")) {
    event.preventDefault();
    event.stopImmediatePropagation();
    return true;
  }
  return false;
}

/**
 * 冒泡阶段单一 Escape 仲裁（1:1 保留 6072e9be6 features/global-input.js L75-117 顺序与全部约束）。
 */
export function arbitrateBubbleEscape(event: KeyboardEvent, hooks: EscapeArbitrationHooks = {}): boolean {
  if (event.isComposing || event.key !== "Escape") return false;
  const path = eventPathNodes(event);
  if (hooks.isQueueDragging?.()) {
    event.preventDefault();
    hooks.finishQueueDrag?.();
    return true;
  }
  const focusedPane = resolvePaneFromEvent(event) || getFocusedConversationPane();
  // 单一 Esc 仲裁入口：按 overlay-coordinator 注册优先级（tooltip 10 -> popup 20 -> datetime 30 -> model 40 -> skill 45）
  // 逐层消费，同级优先当前焦点所属面板，彻底消除主/侧两套重复 Esc 顺序。
  if (handleOverlayEscape(event, { preferredOwnerPaneId: focusedPane?.id || null })) return true;
  if (hooks.closeTopReactOverlay?.("escape")) {
    event.preventDefault();
    event.stopPropagation();
    return true;
  }
  const hasOpenDialog = typeof document !== "undefined" && Boolean(document.querySelector("dialog[open]"));
  if (!hasOpenDialog && $(".workspace")?.classList?.contains?.("sidebar-open")) {
    event.preventDefault();
    hooks.closeMobileSidebar?.();
    return true;
  }
  // 用户要求右侧侧边会话与子智能体标签不再响应 Esc 关闭/隐藏，也不能借机触发主会话中断或返回；菜单关闭和弹窗原生取消保持原样。
  if ((focusedPane && focusedPane.mode !== "main") || pathMatchesSelector(path, WORKSPACE_READER_SELECTOR, event.target)) return true;
  const mainPane = getMainConversationPane();
  const relatedOpen = typeof hooks.isRelatedSessionOpen === "function" ? hooks.isRelatedSessionOpen() : Boolean(relatedSessionView);
  const computerUseActive = typeof hooks.isComputerUseRunning === "function" ? hooks.isComputerUseRunning() : isComputerUseActive();
  if (!event.defaultPrevented && !relatedOpen && (!mainPane || mainPane.capabilities?.escComputerUseStop !== false) && computerUseActive && !hasOpenDialog) {
    // Codex App 的 Escape 会中断当前 computer-use 轮次；已有 stop action 会发送 turn/interrupt，
    // 由 bundled computer-use 的 Interrupt/Stop hook 结束其控制层，不停止普通会话轮次。
    event.preventDefault();
    const stop = hooks.stopComputerUse ?? mainPane?.stopGeneration;
    if (stop) {
      void Promise.resolve(stop()).catch((error: any) => hooks.onError?.(error?.message || String(error)));
    }
    return true;
  }
  if (!event.defaultPrevented && relatedOpen && !hasOpenDialog && hooks.returnToParentSession) {
    event.preventDefault();
    void Promise.resolve(hooks.returnToParentSession()).catch((error: any) => hooks.onError?.(error?.message || String(error)));
    return true;
  }
  const sideCreationOpen = typeof hooks.isSideCreationOpen === "function" ? hooks.isSideCreationOpen() : Boolean(sideCreationView);
  if (!event.defaultPrevented && sideCreationOpen && !hasOpenDialog && hooks.requestSideCreationBack) {
    event.preventDefault();
    hooks.requestSideCreationBack();
    return true;
  }
  return false;
}

export interface NativeBackArbitrationHooks {
  readonly closeTopReactOverlay?: (reason: string) => boolean;
  readonly isSideCreationOpen?: () => boolean;
  readonly requestSideCreationBack?: () => void;
  readonly isRelatedSessionOpen?: () => boolean;
  readonly returnToParentSession?: () => Promise<unknown> | void;
  readonly onError?: (message: string) => void;
}

/**
 * Android 原生返回键（elves-native-back）分层仲裁（1:1 保留 6072e9be6 features/global-input.js L127-160 顺序与约束）。
 */
export function arbitrateNativeBack(event: Event, hooks: NativeBackArbitrationHooks = {}): boolean {
  if (event.defaultPrevented) return false;
  if (typeof document !== "undefined") {
    const preview = document.querySelector<HTMLDialogElement>("#image-preview-dialog[open], #video-preview-dialog[open]");
    if (preview) {
      event.preventDefault();
      preview.close();
      return true;
    }
  }
  // Android 原生返回键优先关闭引用预览 Popover、划词工具条与 React 浮层，避免穿透退页。
  if (handleOverlayEscape(event, { kinds: ["quote-preview", "quote-toolbar"] })) return true;
  if (hooks.closeTopReactOverlay?.("native-back")) {
    event.preventDefault();
    return true;
  }
  const hasOpenDialog = typeof document !== "undefined" && Boolean(document.querySelector("dialog[open]"));
  const sideCreationOpen = typeof hooks.isSideCreationOpen === "function" ? hooks.isSideCreationOpen() : Boolean(sideCreationView);
  if (sideCreationOpen && !hasOpenDialog && hooks.requestSideCreationBack) {
    event.preventDefault();
    hooks.requestSideCreationBack();
    return true;
  }
  // 挂起垫底中的移动端子智能体列表（inert / .subagents-mobile-suspended）仅作 220ms 入场底衬，不得拦截子代理详情原生返回键。
  const blockingToolsScreen =
    typeof document !== "undefined" &&
    Boolean(document.querySelector("dialog[open], .session-tools-screen.session-tools-visible:not([inert]):not(.subagents-mobile-suspended)"));
  const relatedOpen = typeof hooks.isRelatedSessionOpen === "function" ? hooks.isRelatedSessionOpen() : Boolean(relatedSessionView);
  if (relatedOpen && !blockingToolsScreen && hooks.returnToParentSession) {
    event.preventDefault();
    void Promise.resolve(hooks.returnToParentSession()).catch((error: any) => hooks.onError?.(error?.message || String(error)));
    return true;
  }
  return false;
}
