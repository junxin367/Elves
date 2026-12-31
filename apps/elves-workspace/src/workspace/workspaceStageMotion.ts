// 阶段 3.7（空载热点 #1）：.workspace 推栏类名、属性与宽变量的纯计算与直写 DOM 工具函数。

import type { PanelPushControllerState } from "../engines/panel/panelPushController";
import { READER_DEFAULT_WIDTH, type ReaderStoreState, resolveEffectiveReaderWidth } from "./reader/index";

/** 仅在移动端菜单遮罩场景才订阅 readerOpen；桌面端恒返 false 杜绝外壳重渲染。 */
export function selectWorkspaceAppMobileReaderOpen(
  state: Pick<ReaderStoreState, "sessions">,
  activeScopeKey: string | null,
  isMobileMenuMode: boolean,
): boolean {
  return Boolean(isMobileMenuMode && activeScopeKey && state.sessions[activeScopeKey]?.open === true);
}

/** 仅在子智能体关联整页才需检测挂起的子智能体列表标签；普通会话与侧边整页恒返 false。 */
export function selectSuspendedSubagentsTab(
  state: Pick<ReaderStoreState, "sessions">,
  activeScopeKey: string | null,
  relatedHeaderKind: string | undefined,
): boolean {
  return Boolean(relatedHeaderKind === "subagent" && activeScopeKey && state.sessions?.[activeScopeKey]?.tabs?.some(tab => tab.kind === "subagents"));
}

export interface WorkspaceStageMotionAttrs {
  readonly isLeftVisuallyCollapsed: boolean;
  readonly isLeftEntering: boolean;
  readonly isLeftClosing: boolean;
  readonly isRightVisuallyOpen: boolean;
  readonly isRightEntering: boolean;
  readonly isRightClosingActive: boolean;
  readonly dataReaderOpen: "true" | "false";
  readonly dataReaderResizing: "true" | "false";
  readonly effectiveReaderWidth: number;
}

export interface ComputeWorkspaceStageMotionInput {
  readonly readerState: Pick<ReaderStoreState, "sessions" | "preferredWidth">;
  readonly pushState: PanelPushControllerState;
  readonly activeScopeKey: string | null;
  readonly isReaderScopeSwitching: boolean;
  readonly isDesktopGrid: boolean;
  readonly isDesktopReaderMode: boolean;
  readonly isSessionWindow: boolean;
  readonly maxAvailableWidth?: number;
  readonly resizing: boolean;
}

export function computeWorkspaceStageMotionAttrs(input: ComputeWorkspaceStageMotionInput): WorkspaceStageMotionAttrs {
  const { readerState, pushState, activeScopeKey, isReaderScopeSwitching, isDesktopGrid, isDesktopReaderMode, isSessionWindow, maxAvailableWidth, resizing } =
    input;
  const activeSession = activeScopeKey ? readerState.sessions?.[activeScopeKey] : undefined;
  const readerOpen = activeSession?.open === true;
  const rawWidth = activeSession?.width ?? readerState.preferredWidth ?? READER_DEFAULT_WIDTH;
  const effectiveReaderWidth = resolveEffectiveReaderWidth(rawWidth, maxAvailableWidth);

  const leftSnap = pushState.left;
  const rightSnap = pushState.right;

  const isLeftVisuallyCollapsed = isSessionWindow ? true : isDesktopGrid ? (leftSnap.isPreparing ? leftSnap.open : !leftSnap.open) : false;
  const isLeftEntering = isDesktopGrid && !isSessionWindow && leftSnap.phase === "entering";
  const isLeftClosing = isDesktopGrid && !isSessionWindow && leftSnap.phase === "closing";

  const isRightEntering = isDesktopReaderMode && !isReaderScopeSwitching && rightSnap.phase === "entering";
  const isRightClosingActive = isDesktopReaderMode && !isReaderScopeSwitching && rightSnap.phase === "closing" && !rightSnap.isPreparing;
  const isRightVisuallyOpen = isDesktopReaderMode && (isReaderScopeSwitching ? readerOpen : rightSnap.isPreparing ? !rightSnap.open : rightSnap.open);

  return {
    isLeftVisuallyCollapsed,
    isLeftEntering,
    isLeftClosing,
    isRightVisuallyOpen,
    isRightEntering,
    isRightClosingActive,
    dataReaderOpen: isDesktopReaderMode && readerOpen ? "true" : "false",
    dataReaderResizing: resizing ? "true" : "false",
    effectiveReaderWidth,
  };
}

export interface WorkspaceStageDomLike {
  readonly classList: {
    toggle: (token: string, force?: boolean) => unknown;
    contains?: (token: string) => boolean;
  };
  readonly getAttribute?: (name: string) => string | null;
  readonly setAttribute: (name: string, value: string) => void;
  readonly style: {
    getPropertyValue?: (prop: string) => string;
    setProperty: (prop: string, value: string) => void;
    removeProperty?: (prop: string) => void;
  };
}

export function applyWorkspaceStageMotionDom(stageEl: WorkspaceStageDomLike | null, attrs: WorkspaceStageMotionAttrs, isDesktopGrid = true): void {
  if (!stageEl) return;
  const syncClass = (cls: string, active: boolean) => {
    if (stageEl.classList.contains?.(cls) === active) return;
    stageEl.classList.toggle(cls, active);
  };
  syncClass("sidebar-collapsed", isDesktopGrid && attrs.isLeftVisuallyCollapsed);
  syncClass("sidebar-entering", attrs.isLeftEntering);
  syncClass("sidebar-closing", attrs.isLeftClosing);
  syncClass("workspace-reader-open", attrs.isRightVisuallyOpen);
  syncClass("workspace-reader-entering", attrs.isRightEntering);
  syncClass("workspace-reader-closing", attrs.isRightClosingActive);

  if (stageEl.getAttribute?.("data-reader-open") !== attrs.dataReaderOpen) {
    stageEl.setAttribute("data-reader-open", attrs.dataReaderOpen);
  }
  if (stageEl.getAttribute?.("data-reader-resizing") !== attrs.dataReaderResizing) {
    stageEl.setAttribute("data-reader-resizing", attrs.dataReaderResizing);
  }
  if (isDesktopGrid) {
    const widthVal = `${attrs.effectiveReaderWidth}px`;
    if (stageEl.style.getPropertyValue?.("--workspace-reader-width") !== widthVal) {
      stageEl.style.setProperty("--workspace-reader-width", widthVal);
    }
  }
}
