// 阶段 3.7（空载热点 #1）：将右侧推栏开关/调宽/过渡态订阅从 WorkspaceApp 外壳下沉至最小叶子与直写 DOM 同步器，
// 避免每次开关标签页或推进推栏阶段时触发 WorkspaceApp + WorkspaceSidebar + ConversationPane 465～561 组件同步重渲染。

import { Button, Icon, Tooltip } from "@elves/ui";
import { type MutableRefObject, type RefObject, memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PanelPushController } from "../engines/panel/panelPushController";
import { focusWorkspaceReaderToggle } from "./reader/readerInteractionModels";
import type { ReaderStoreHook } from "./reader/index";
import { WorkspaceSessionToolsTrigger, type WorkspaceSessionToolsState } from "./shell/index";
import { applyWorkspaceStageMotionDom, computeWorkspaceStageMotionAttrs } from "./workspaceStageMotion";

export {
  type ComputeWorkspaceStageMotionInput,
  type WorkspaceStageDomLike,
  type WorkspaceStageMotionAttrs,
  applyWorkspaceStageMotionDom,
  computeWorkspaceStageMotionAttrs,
  selectSuspendedSubagentsTab,
  selectWorkspaceAppMobileReaderOpen,
} from "./workspaceStageMotion";

// 阶段 3.7（#311 根修）：React Compiler 会将非 use* 命名的 prop 调用（如 readerStoreHook(selector)）误判为普通纯函数并包进 memo 缓存分支，
// 导致二次渲染跳过内部 useSyncExternalStore 抛出 Minified React error #311；统一经 React 原生 useSyncExternalStore 订阅原始布尔快照。
function useReaderPanelOpen(readerStoreHook: ReaderStoreHook, activeScopeKey: string | null): boolean {
  const readOpen = () => Boolean(activeScopeKey && readerStoreHook.getState().sessions[activeScopeKey]?.open === true);
  return useSyncExternalStore(readerStoreHook.subscribe, readOpen, readOpen);
}

function useRightPanelTransitioning(panelPushController: PanelPushController): boolean {
  const [transitioning, setTransitioning] = useState<boolean>(() => panelPushController.getSideState("right").isTransitioning);
  useEffect(() => {
    setTransitioning(panelPushController.getSideState("right").isTransitioning);
    return panelPushController.subscribe(nextState => {
      const next = nextState.right.isTransitioning;
      setTransitioning(prev => (prev === next ? prev : next));
    });
  }, [panelPushController]);
  return transitioning;
}

/**
 * 零 DOM 叶子同步器：直接订阅 readerStore 与 panelPushController 同步 .workspace 容器的推栏类、属性与宽变量，
 * 并在任意外壳渲染后同步对齐，防止 React reconciliation 回滚命令式写入。
 */
export const WorkspaceStageMotionSync = memo(function WorkspaceStageMotionSync({
  stageRef,
  resizingRef,
  readerStoreHook,
  panelPushController,
  activeScopeKey,
  isDesktopGrid,
  isDesktopReaderMode,
  isSessionWindow,
  maxAvailableWidth,
}: {
  readonly stageRef: RefObject<HTMLDivElement | null>;
  readonly resizingRef: MutableRefObject<boolean>;
  readonly readerStoreHook: ReaderStoreHook;
  readonly panelPushController: PanelPushController;
  readonly activeScopeKey: string | null;
  readonly isDesktopGrid: boolean;
  readonly isDesktopReaderMode: boolean;
  readonly isSessionWindow: boolean;
  readonly maxAvailableWidth?: number;
}) {
  const syncedScopeRef = useRef<string | null>(activeScopeKey);

  useLayoutEffect(() => {
    const scopeChanged = syncedScopeRef.current !== activeScopeKey;
    syncedScopeRef.current = activeScopeKey;
    const sync = (isScopeSwitching: boolean) => {
      applyWorkspaceStageMotionDom(
        stageRef.current,
        computeWorkspaceStageMotionAttrs({
          readerState: readerStoreHook.getState(),
          pushState: panelPushController.getState(),
          activeScopeKey,
          isReaderScopeSwitching: isScopeSwitching,
          isDesktopGrid,
          isDesktopReaderMode,
          isSessionWindow,
          maxAvailableWidth,
          resizing: resizingRef.current,
        }),
        isDesktopGrid,
      );
    };
    sync(scopeChanged);
    const unsubPush = panelPushController.subscribe(() => sync(false));
    const unsubReader = readerStoreHook.subscribe(() => sync(false));
    return () => {
      unsubPush();
      unsubReader();
    };
  }, [activeScopeKey, isDesktopGrid, isDesktopReaderMode, isSessionWindow, maxAvailableWidth, panelPushController, readerStoreHook, resizingRef, stageRef]);

  return null;
});

/** 最小叶子组件：仅主会话顶栏右侧会话菜单与显隐开关订阅 readerOpen 与推栏过渡布尔态。 */
export const ConnectedHeaderSessionToolsTrigger = memo(function ConnectedHeaderSessionToolsTrigger({
  readerStoreHook,
  panelPushController,
  activeScopeKey,
  isReaderScopeSwitching,
  hasReader,
  isDesktopReaderMode,
  state,
  onOpenReaderFiles,
  onOpenReaderChanges,
  showEmptyTrigger,
  onToggleReader,
}: {
  readonly readerStoreHook: ReaderStoreHook;
  readonly panelPushController: PanelPushController;
  readonly activeScopeKey: string | null;
  readonly isReaderScopeSwitching: boolean;
  readonly hasReader: boolean;
  readonly isDesktopReaderMode: boolean;
  readonly state?: WorkspaceSessionToolsState;
  readonly onOpenReaderFiles?: () => void;
  readonly onOpenReaderChanges?: () => void;
  readonly showEmptyTrigger?: boolean;
  readonly onToggleReader?: () => void;
}) {
  const readerOpen = useReaderPanelOpen(readerStoreHook, activeScopeKey);
  const rightTransitioning = useRightPanelTransitioning(panelPushController);
  const showPinnedReaderToggle = hasReader && Boolean(activeScopeKey) && isDesktopReaderMode && !isReaderScopeSwitching && rightTransitioning;
  const showHeaderReaderToggle = hasReader && Boolean(activeScopeKey) && isDesktopReaderMode && !readerOpen && !showPinnedReaderToggle;

  return (
    <WorkspaceSessionToolsTrigger
      state={state}
      onOpenReaderFiles={onOpenReaderFiles}
      onOpenReaderChanges={onOpenReaderChanges}
      readerOpen={readerOpen}
      showReaderToggle={showHeaderReaderToggle}
      showEmptyTrigger={showEmptyTrigger}
      onToggleReader={onToggleReader}
    />
  );
});

/** OPT-025 推栏过渡期右上角唯一显隐开关（含 rAF 焦点安全移交），独立订阅布尔态不带动外壳重渲染。 */
export const ConnectedPinnedReaderToggle = memo(function ConnectedPinnedReaderToggle({
  readerStoreHook,
  panelPushController,
  activeScopeKey,
  isReaderScopeSwitching,
  hasReader,
  isDesktopReaderMode,
  focusHandoffUntilRef,
  onToggleReader,
}: {
  readonly readerStoreHook: ReaderStoreHook;
  readonly panelPushController: PanelPushController;
  readonly activeScopeKey: string | null;
  readonly isReaderScopeSwitching: boolean;
  readonly hasReader: boolean;
  readonly isDesktopReaderMode: boolean;
  readonly focusHandoffUntilRef: MutableRefObject<number>;
  readonly onToggleReader: () => void;
}) {
  const readerOpen = useReaderPanelOpen(readerStoreHook, activeScopeKey);
  const rightTransitioning = useRightPanelTransitioning(panelPushController);
  const showPinnedReaderToggle = hasReader && Boolean(activeScopeKey) && isDesktopReaderMode && !isReaderScopeSwitching && rightTransitioning;
  const showHeaderReaderToggle = hasReader && Boolean(activeScopeKey) && isDesktopReaderMode && !readerOpen && !showPinnedReaderToggle;

  const prevShowPinnedRef = useRef(showPinnedReaderToggle);
  // 阶段 3.7（A-06）：改由 useEffect + rAF 移交焦点，避免在推栏切换的 commitLayoutEffects 同步调 focus() 触发整页强制重排。
  useEffect(() => {
    const wasPinned = prevShowPinnedRef.current;
    prevShowPinnedRef.current = showPinnedReaderToggle;
    const escCloseSettled = wasPinned && !showPinnedReaderToggle && showHeaderReaderToggle;
    const toggleHandoffActive = focusHandoffUntilRef.current > Date.now();
    if (!escCloseSettled && !toggleHandoffActive) return undefined;
    if (typeof document === "undefined") return undefined;
    const runHandoff = () => {
      const active = document.activeElement;
      const lostToBody = !active || active === document.body || active === document.documentElement;
      const onToggle = active instanceof HTMLElement && active.classList.contains("workspace-reader-toggle");
      if (lostToBody || (toggleHandoffActive && onToggle)) {
        focusWorkspaceReaderToggle(document);
      }
      if (toggleHandoffActive && wasPinned && !showPinnedReaderToggle) {
        focusHandoffUntilRef.current = 0;
      }
    };
    if (typeof requestAnimationFrame !== "function") {
      runHandoff();
      return undefined;
    }
    const rafId = requestAnimationFrame(runHandoff);
    return () => cancelAnimationFrame(rafId);
  }, [focusHandoffUntilRef, readerOpen, showHeaderReaderToggle, showPinnedReaderToggle]);

  if (!showPinnedReaderToggle) return null;

  return (
    <Tooltip content={readerOpen ? "隐藏标签页" : "打开标签页"} delay={300}>
      <Button
        type="button"
        variant="plain"
        size="sm"
        iconOnly
        data-action="toggle-reader"
        data-slot="workspace-reader-toggle-pinned"
        aria-label={readerOpen ? "隐藏标签页" : "打开标签页"}
        aria-expanded={readerOpen}
        onClick={onToggleReader}
        className="workspace-reader-toggle workspace-reader-toggle-pinned size-8 shrink-0 border-0 text-muted hover:text-fg"
      >
        <Icon name={readerOpen ? "readerToggleExpanded" : "readerToggle"} size={18} />
      </Button>
    </Tooltip>
  );
});
