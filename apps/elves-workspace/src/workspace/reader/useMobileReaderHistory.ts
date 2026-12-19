import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { closeActiveMediaPreviews } from "../media";
import {
  type MobileReaderHistoryController,
  type MobileReaderRelatedSubagentState,
  type MobileReaderRouteItemPayload,
  createMobileReaderHistoryController,
  resolveMobileReaderRouteKey,
} from "./readerInteractionModels";
import type { ReaderStoreHook, ReaderTab } from "./readerStore";

function readHashThreadIdFromLocation(): string {
  if (typeof window === "undefined") return "";
  try {
    const rawHash = typeof window.location?.hash === "string" ? window.location.hash : "";
    return new URLSearchParams(rawHash.slice(1)).get("thread") || "";
  } catch {
    return "";
  }
}

function hasBlockingTopDialogForMobileBack(): boolean {
  if (typeof document === "undefined") return false;
  const dialogs = document.querySelectorAll("dialog[open]");
  for (const dialog of Array.from(dialogs)) {
    if (dialog.id === "image-preview-dialog" || dialog.id === "video-preview-dialog") continue;
    return true;
  }
  return false;
}

/**
 * 移动端整页与双层详情栈系统返回集成（T-12 / D-Read ④）：
 * - 用户要求（2026-12-09）：从子代理列表退回主会话时统一播放 165ms（220ms 弹入的 75%，不低于 150ms）右滑退出动画；（LP-0795 按 6072e9be6 恢复）
 * - 用户要求（2026-12-09）：手机端后台任务与文件/变更等整页统一 220ms 右滑进入 / 165ms（75%，不低于 150ms）右滑退出动效，列表进入任务详情采用双层独立 .session-tools-screen 滑入/滑出并保留底层列表滚动位置；仅针对手机端，不影响 PC 多标签页。（LP-0800 按 6072e9be6 恢复）
 * - 打开整页或深入详情层时同步压入带 owner/depth/item 的互斥路由记录；
 * - 响应主动返回、Escape、浏览器 popstate（前进/后退/跳层/窄转宽）与 Android elves-native-back，具备 backPending 防连点锁并按需归还焦点。
 */
export function useMobileReaderHistoryBack({
  enabled,
  depth,
  routeKind = null,
  parentThreadId = "",
  routeItem = null,
  isSuspended = false,
  canResume = true,
  onBack,
  onForwardToItem,
  onForwardToRelatedSubagent,
  onResumeSubagentList,
  isRelatedSubagentActive,
}: {
  readonly enabled: boolean;
  readonly depth: number;
  readonly routeKind?: string | null;
  readonly parentThreadId?: string;
  readonly routeItem?: MobileReaderRouteItemPayload | null;
  readonly isSuspended?: boolean;
  readonly canResume?: boolean;
  readonly onBack: (options?: { readonly targetDepth?: number; readonly restoreFocus?: boolean }) => void;
  readonly onForwardToItem?: (item: MobileReaderRouteItemPayload) => void;
  readonly onForwardToRelatedSubagent?: (related: MobileReaderRelatedSubagentState) => void;
  readonly onResumeSubagentList?: () => void;
  readonly isRelatedSubagentActive?: (threadId: string) => boolean;
}): { readonly backPending: boolean; readonly requestBack: () => void } {
  const [backPending, setBackPending] = useState(false);
  const controllerRef = useRef<MobileReaderHistoryController | null>(null);
  const onBackRef = useRef(onBack);
  const onForwardToItemRef = useRef(onForwardToItem);
  const onForwardToRelatedSubagentRef = useRef(onForwardToRelatedSubagent);
  const onResumeSubagentListRef = useRef(onResumeSubagentList);
  const isRelatedSubagentActiveRef = useRef(isRelatedSubagentActive);
  const depthRef = useRef(depth);
  const isSuspendedRef = useRef(isSuspended);
  const canResumeRef = useRef(canResume);

  onBackRef.current = onBack;
  onForwardToItemRef.current = onForwardToItem;
  onForwardToRelatedSubagentRef.current = onForwardToRelatedSubagent;
  onResumeSubagentListRef.current = onResumeSubagentList;
  isRelatedSubagentActiveRef.current = isRelatedSubagentActive;
  depthRef.current = depth;
  isSuspendedRef.current = isSuspended;
  canResumeRef.current = canResume;

  const routeKey = resolveMobileReaderRouteKey(routeKind);

  useEffect(() => {
    if (!enabled || depth <= 0 || typeof window === "undefined" || !window.history || typeof window.history.pushState !== "function") {
      controllerRef.current?.dispose();
      controllerRef.current = null;
      setBackPending(false);
      return;
    }

    const ctrl = createMobileReaderHistoryController({
      routeKey,
      parentThreadId,
      history: window.history as unknown as {
        readonly state: Record<string, unknown> | null;
        pushState: (data: unknown, unused: string, url?: string | URL | null) => void;
        replaceState: (data: unknown, unused: string, url?: string | URL | null) => void;
        back: () => void;
      },
      getHref: () => (typeof window.location?.href === "string" ? window.location.href : ""),
      getHashThreadId: readHashThreadIdFromLocation,
      getCurrentDepth: () => depthRef.current,
      isSuspended: () => isSuspendedRef.current,
      canResume: () => canResumeRef.current,
      hasTopOverlay: hasBlockingTopDialogForMobileBack,
      hasMediaLightbox: () =>
        typeof document !== "undefined" && Boolean(document.querySelector("dialog#image-preview-dialog[open], dialog#video-preview-dialog[open]")),
      closeMediaLightbox: closeActiveMediaPreviews,
      onBackPendingChange: setBackPending,
      onPopToDepth: (targetDepth, opts) => {
        onBackRef.current({ targetDepth, restoreFocus: opts.restoreFocus });
      },
      onForwardToItem: item => onForwardToItemRef.current?.(item),
      onForwardToRelatedSubagent: related => onForwardToRelatedSubagentRef.current?.(related),
      onResumeSubagentList: () => onResumeSubagentListRef.current?.(),
      isRelatedSubagentActive: threadId => Boolean(isRelatedSubagentActiveRef.current?.(threadId)),
    });
    controllerRef.current = ctrl;

    const handleNativeBack = (event: Event) => ctrl.handleNativeBack(event);
    const handlePopState = (event: PopStateEvent) => ctrl.handlePopState(event as unknown as { readonly state?: Record<string, unknown> | null });

    document.addEventListener("elves-native-back", handleNativeBack);
    window.addEventListener("elves-native-back", handleNativeBack);
    window.addEventListener("popstate", handlePopState, true);
    return () => {
      document.removeEventListener("elves-native-back", handleNativeBack);
      window.removeEventListener("elves-native-back", handleNativeBack);
      window.removeEventListener("popstate", handlePopState, true);
      ctrl.dispose();
      if (controllerRef.current === ctrl) controllerRef.current = null;
      setBackPending(false);
    };
  }, [enabled, routeKey, parentThreadId]);

  useEffect(() => {
    if (!enabled || depth <= 0) return;
    controllerRef.current?.syncDepth(depth, routeItem);
  }, [enabled, depth, routeKey, parentThreadId, routeItem]);

  const requestBack = useCallback(() => {
    const ctrl = controllerRef.current;
    if (ctrl) {
      ctrl.requestBack();
      return;
    }
    onBackRef.current({ targetDepth: Math.max(0, depthRef.current - 1), restoreFocus: depthRef.current <= 1 });
  }, []);

  return { backPending, requestBack };
}

/**
 * 桥接 WorkspaceReader 的移动端整页焦点归还、双层退栈与浏览器前进恢复（LP-0795 / LP-0800 按 6072e9be6 恢复）：
 * - 打开前捕获主会话触发元素，主动返回关闭时归还焦点，被动销毁/切会话/窄转宽不抢焦。
 */
export function useWorkspaceMobileReaderBridge({
  store,
  effectiveIsMobile,
  isMobileScreenOpen,
  activeScopeKey,
  activeTab,
  mobileParentListTab,
  sessionTabs,
  openFileInScope,
}: {
  readonly store: ReaderStoreHook;
  readonly effectiveIsMobile: boolean;
  readonly isMobileScreenOpen: boolean;
  readonly activeScopeKey: string | null;
  readonly activeTab: ReaderTab | null;
  readonly mobileParentListTab: ReaderTab | null;
  readonly sessionTabs: ReadonlyArray<ReaderTab>;
  readonly openFileInScope: (scopeKey: string, path: string) => void;
}): {
  readonly mobileBackPending: boolean;
  readonly requestMobileBack: () => void;
  readonly mobileRestoreFocusTarget: HTMLElement | null;
} {
  const mobileStackDepth = isMobileScreenOpen ? (mobileParentListTab ? 2 : 1) : 0;
  const returnFocusTargetRef = useRef<HTMLElement | null>(null);
  const restoreFocusOnCloseRef = useRef(false);
  const prevOpenRef = useRef(false);

  if (isMobileScreenOpen && !prevOpenRef.current) {
    restoreFocusOnCloseRef.current = false;
    if (typeof document !== "undefined") {
      const currentActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      returnFocusTargetRef.current =
        currentActive && !currentActive.closest(".session-tools-screen") ? currentActive : document.querySelector<HTMLElement>("#open-session-tools");
    }
  }
  prevOpenRef.current = isMobileScreenOpen;

  const parentThreadId = useMemo(() => {
    if (!activeScopeKey || !activeScopeKey.startsWith("thread:")) return "";
    return activeScopeKey.slice("thread:".length);
  }, [activeScopeKey]);

  const routeItem = useMemo<MobileReaderRouteItemPayload | null>(() => {
    if (!activeTab) return null;
    return {
      kind: activeTab.kind,
      tabId: activeTab.id,
      ...(activeTab.taskId ? { taskId: activeTab.taskId } : {}),
      ...(activeTab.threadId ? { threadId: activeTab.threadId } : {}),
      ...(activeTab.path ? { path: activeTab.path } : {}),
      ...(activeTab.title ? { title: activeTab.title } : {}),
    };
  }, [activeTab]);

  const handleMobileClose = useCallback(
    (options?: { readonly targetDepth?: number; readonly restoreFocus?: boolean }) => {
      if (!activeScopeKey || !activeTab) {
        restoreFocusOnCloseRef.current = Boolean(options?.restoreFocus);
        if (activeScopeKey) store.getState().setPanelOpen(false, activeScopeKey);
        return;
      }
      const targetDepth = options?.targetDepth;
      if ((targetDepth === undefined || targetDepth > 0) && mobileParentListTab) {
        store.getState().selectTab(mobileParentListTab.id, activeScopeKey);
        return;
      }
      restoreFocusOnCloseRef.current = Boolean(options?.restoreFocus);
      store.getState().setPanelOpen(false, activeScopeKey);
    },
    [activeScopeKey, activeTab, mobileParentListTab, store],
  );

  const handleMobileForwardToItem = useCallback(
    (item: MobileReaderRouteItemPayload) => {
      if (!activeScopeKey) return;
      const existing = item.tabId ? sessionTabs.find(tab => tab.id === item.tabId) : null;
      if (existing) {
        store.getState().selectTab(existing.id, activeScopeKey);
        return;
      }
      if (item.kind === "task" && item.taskId) {
        store.getState().openTab({ kind: "task", taskId: item.taskId, title: item.title || "任务详情" }, activeScopeKey);
      } else if (item.kind === "subagent" && item.threadId) {
        store.getState().openTab({ kind: "subagent", threadId: item.threadId, title: item.title || "子智能体" }, activeScopeKey);
      } else if ((item.kind === "file" || item.kind === "html-preview") && item.path) {
        openFileInScope(activeScopeKey, item.path);
      }
    },
    [activeScopeKey, openFileInScope, sessionTabs, store],
  );

  const { backPending: mobileBackPending, requestBack: requestMobileBack } = useMobileReaderHistoryBack({
    enabled: effectiveIsMobile && isMobileScreenOpen,
    depth: mobileStackDepth,
    routeKind: activeTab?.kind ?? null,
    parentThreadId,
    routeItem,
    isSuspended: Boolean(mobileParentListTab),
    canResume: effectiveIsMobile,
    onBack: handleMobileClose,
    onForwardToItem: handleMobileForwardToItem,
  });

  return {
    mobileBackPending,
    requestMobileBack,
    mobileRestoreFocusTarget: restoreFocusOnCloseRef.current ? returnFocusTargetRef.current : null,
  };
}
