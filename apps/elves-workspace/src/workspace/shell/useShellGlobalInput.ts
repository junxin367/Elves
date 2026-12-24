import {
  MOBILE_SCREEN_ROUTE_KEYS,
  clearMobileScreenRoutes,
  installHoverIntentGate,
  installSessionActiveAnimationSync,
  stripRelatedReturnToParent,
} from "@elves/ui";
import { useEffect, useRef } from "react";
import { notifyAllPanesWorkspaceVisibility } from "../../protocol/core/pane-registry";
import {
  dispatchShellBubbleKeydown,
  dispatchShellCaptureKeydown,
  dispatchShellFocusIn,
  dispatchShellFocusOut,
  dispatchShellNativeBack,
  dispatchShellPointerDown,
  dispatchShellWindowBlur,
  hasSuspendedSubagentScreenInDom,
  isCreateSideThreadShortcut,
  resolveCaptureKeyModality,
  resolveSessionWindowDocumentTitle,
  shouldInterceptF5Refresh,
  type ShellGlobalInputOptions,
  type ShellInputModality,
  type ShellNativeBackOutcome,
} from "./shellGlobalInputModel";

export {
  MOBILE_SCREEN_ROUTE_KEYS,
  dispatchShellBubbleKeydown,
  dispatchShellCaptureKeydown,
  dispatchShellFocusIn,
  dispatchShellFocusOut,
  dispatchShellNativeBack,
  dispatchShellPointerDown,
  dispatchShellWindowBlur,
  hasSuspendedSubagentScreenInDom,
  isCreateSideThreadShortcut,
  resolveCaptureKeyModality,
  resolveSessionWindowDocumentTitle,
  shouldInterceptF5Refresh,
  type ShellGlobalInputOptions,
  type ShellInputModality,
  type ShellNativeBackOutcome,
};

/**
 * 按 6072e9be6 恢复（LP-0032）：旧位置 assets/harness/features/global-input.js:46-124。
 * 安装壳层全局输入监听（捕获/冒泡 Esc、pointerdown 含 skill-menu/file-mention-menu、focusin、focusout、window blur、native-back、popstate、focus），
 * 返回对称卸载函数。
 */
export function installShellGlobalInputListeners(
  win: Pick<Window, "addEventListener" | "removeEventListener"> & { __ELVES_HANDLE_NATIVE_BACK__?: () => boolean },
  doc: Pick<Document, "addEventListener" | "removeEventListener" | "documentElement"> & Partial<Document>,
  getOptions: () => ShellGlobalInputOptions,
): () => void {
  const handleCaptureKeydown = (event: KeyboardEvent) => {
    dispatchShellCaptureKeydown(event, getOptions(), doc as Document);
  };

  const handleBubbleKeydown = (event: KeyboardEvent) => {
    dispatchShellBubbleKeydown(event, getOptions());
  };

  const handlePointerDown = (event: PointerEvent) => {
    dispatchShellPointerDown(event, doc as Document);
  };

  const handleFocusIn = (event: FocusEvent) => {
    dispatchShellFocusIn(event);
  };

  const handleFocusOut = (event: FocusEvent) => {
    dispatchShellFocusOut(event);
  };

  const handleWindowBlur = () => {
    dispatchShellWindowBlur();
  };

  const handleNativeBackEvent = (event: Event) => {
    dispatchShellNativeBack(event, getOptions(), doc as Document);
  };

  // 用户要求（UI-008）：popstate 在 window 上按注册顺序触发，先同步手机子智能体列表整页的挂起/恢复状态，
  // 再由 selectThread 切换会话与触发 sessionTools.updateContext()，避免返回 H1 或前进 H2 时误销毁列表页。
  const handlePopState = (event: PopStateEvent) => {
    getOptions().onSyncMobileSubagentPopstate?.(event.state);
  };

  // 用户要求独立客户端切回前台后继续编辑；经单一焦点门面以 passive-restore 恢复焦点与选区，
  // WebView 尚未拿到原生键盘焦点时 requireActiveAfterFocus 返回 false，保留快照等待后续真实聚焦。
  const handleWindowFocus = () => {
    getOptions().onPassiveRestoreFocus?.();
  };

  const previousBackHandler = win.__ELVES_HANDLE_NATIVE_BACK__;
  const nativeBackBridge = () => {
    const event = new CustomEvent("elves-native-back", { cancelable: true });
    const res = dispatchShellNativeBack(event, getOptions(), doc as Document);
    if (res.handled) return true;
    return typeof previousBackHandler === "function" ? Boolean(previousBackHandler()) : false;
  };
  win.__ELVES_HANDLE_NATIVE_BACK__ = nativeBackBridge;
  const disposeHoverIntentGate = installHoverIntentGate({ win: win as unknown as EventTarget, doc: doc as Document });

  win.addEventListener("keydown", handleCaptureKeydown as EventListener, { capture: true });
  win.addEventListener("keydown", handleBubbleKeydown as EventListener);
  doc.addEventListener("pointerdown", handlePointerDown as EventListener, { capture: true, passive: true });
  doc.addEventListener("focusin", handleFocusIn as EventListener, { capture: true });
  doc.addEventListener("focusout", handleFocusOut as EventListener);
  win.addEventListener("blur", handleWindowBlur);
  win.addEventListener("elves-native-back", handleNativeBackEvent);
  win.addEventListener("popstate", handlePopState as EventListener);
  win.addEventListener("focus", handleWindowFocus);

  return () => {
    disposeHoverIntentGate();
    win.removeEventListener("keydown", handleCaptureKeydown as EventListener, { capture: true });
    win.removeEventListener("keydown", handleBubbleKeydown as EventListener);
    doc.removeEventListener("pointerdown", handlePointerDown as EventListener, { capture: true });
    doc.removeEventListener("focusin", handleFocusIn as EventListener, { capture: true });
    doc.removeEventListener("focusout", handleFocusOut as EventListener);
    win.removeEventListener("blur", handleWindowBlur);
    win.removeEventListener("elves-native-back", handleNativeBackEvent);
    win.removeEventListener("popstate", handlePopState as EventListener);
    win.removeEventListener("focus", handleWindowFocus);
    if (win.__ELVES_HANDLE_NATIVE_BACK__ === nativeBackBridge) {
      if (previousBackHandler) {
        win.__ELVES_HANDLE_NATIVE_BACK__ = previousBackHandler;
      } else {
        delete win.__ELVES_HANDLE_NATIVE_BACK__;
      }
    }
  };
}

/**
 * 壳层全局交互 Hook：挂载 G-1～G-6 键盘/返回键仲裁、focusin/pointerdown 面板同步、W-15 彗星相位同步、
 * W-19 手机历史状态清理、主导航工作区可见性通知、UI-008 popstate 同步、独立窗口标题同步与桌面端前台 passive-restore 聚焦钩子。
 */
export function useShellGlobalInput(options: ShellGlobalInputOptions): void {
  const optionsRef = useRef(options);
  optionsRef.current = {
    ...options,
    cleanMobileHistoryOnRelatedReturn: () => {
      if (typeof history === "undefined") return;
      const nextState = stripRelatedReturnToParent(history.state);
      try {
        history.replaceState(nextState, "");
      } catch {}
    },
    cleanMobileHistoryOnRouteReturn: () => {
      if (typeof history === "undefined") return;
      const cleaned = clearMobileScreenRoutes(history.state);
      try {
        history.replaceState(cleaned, "");
      } catch {}
    },
  };
  const originalTitleRef = useRef<string>(options.defaultWindowTitle || (typeof document !== "undefined" ? document.title || "Elves" : "Elves"));

  // W-15（layout.css:262）：安装全站星轨彗星同步器，保证侧栏列表、右侧侧边标签、相关会话菜单、发送中与正文进行中彗星相位一致。
  // 用户确认方案 B（星轨彗星）：统一侧栏列表、右侧侧边标签、相关会话菜单、发送中与正文进行中动效；
  // 用户要求全站彗星保持一致相位：session-active-orbit / session-active-halo 关键帧名与 installSessionActiveAnimationSync 联动。
  useEffect(() => {
    const cleanup = installSessionActiveAnimationSync();
    return () => {
      cleanup?.();
    };
  }, []);

  // 主导航切离/切回会话页时显式通知全部注册会话面板工作区可见性变更（main-navigation.js:145）。
  useEffect(() => {
    notifyAllPanesWorkspaceVisibility(options.isSessionsRoute);
  }, [options.isSessionsRoute]);

  // G-1～G-6 全局键盘、指针模态、focusin/focusout/blur 面板与失焦菜单同步、elves-native-back 与 Android 返回键桥接。
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    return installShellGlobalInputListeners(window as Window & { __ELVES_HANDLE_NATIVE_BACK__?: () => boolean }, document, () => optionsRef.current);
  }, []);

  // 独立会话窗口标题同步（session/side-panel.js:13,19）：
  // 用户要求独立窗口保留完整会话/标签页，仅隐藏左侧列表。远程旧链接仍可进入原会话，但 sessionWindow 参数不再让网页进入独立窗口布局。
  useEffect(() => {
    if (!options.isSessionWindow || typeof document === "undefined") return;
    document.title = resolveSessionWindowDocumentTitle(options.sessionTitle, originalTitleRef.current);
  }, [options.isSessionWindow, options.sessionTitle]);
}
