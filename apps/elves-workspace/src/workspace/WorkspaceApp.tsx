import { Button, GlobalTextContextMenu, Icon, SkeletonLine, Tooltip, cn, showToast, useDeviceSurface } from "@elves/ui";
import { type ClipboardHtml, copyRichContent, copyText } from "@elves/ui/lib/clipboard";
import { type AnimationEvent, type CSSProperties, type TransitionEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DiffSelectionQuotePayload } from "../engines/diff/diffQuoteSelection";
import { DEFAULT_LEFT_PANEL_WIDTH_PX, createPanelMotionAnchorOrchestrator } from "../engines/panel/index";
import { createPanelPushController } from "../engines/panel/panelPushController";
import type { ScrollAnchorController } from "../engines/virtual/index";
import type { RemoteAccessPageProps } from "../pages/remote-access/index";
import type { SettingsPageProps } from "../pages/settings/index";
import {
  getActiveStreamPacerCount,
  registerMainStreamPacerListener,
  registerStreamPacerListener,
  unregisterMainStreamPacerListener,
  unregisterStreamPacerListener,
} from "../protocol/conversation/stream-pacer";
import { setActiveRoute as setCoreActiveRoute } from "../protocol/core/state";
import { type SidebarState, useSessionStore } from "../stores/sessionStore";
import { streamPacerExternalStore } from "../stores/streamPacerStore";
import { useMainConnectionIndicator, useMainSideMenuState } from "../stores/workspaceAuxStore";
import { createFrameMetricsReporter } from "./runtime/frameMetricsReporter";
import { resolveContextMenuQuoteAction } from "./conversation/composerFileMentions";
import type { TranscriptItem } from "./conversation/conversationModel";
import type { MessageQuoteSelectionPayload } from "./conversation/conversationPaneTypes";
import { ConversationPane, type ConversationPaneProps } from "./conversation/index";
import { notifyQuoteAdded } from "./conversation/QuoteSelectionToolbar";
import { installQuoteOverflowObserver } from "./conversation/quoteOverflowObserver";
import type { ReaderCodeQuotePayload } from "./reader/ReaderContentViews";
import { focusWorkspaceReaderToggle } from "./reader/readerInteractionModels";
import { SideSessionMenu, type SideSessionMenuProps, WorkspaceReader, type WorkspaceReaderProps, useReaderStore } from "./reader/index";
import {
  ConnectedHeaderSessionToolsTrigger,
  ConnectedPinnedReaderToggle,
  WorkspaceStageMotionSync,
  computeWorkspaceStageMotionAttrs,
  selectSuspendedSubagentsTab,
  selectWorkspaceAppMobileReaderOpen,
} from "./WorkspaceReaderStageBridge";
import {
  ConnectionStateButton,
  InstanceBackendIcon,
  MainNavigation,
  RelatedSessionHeaderExtras,
  WorkspaceOpenInControl,
  WorkspaceSidebar,
  resolveSafeNavRoute,
  useShellGlobalInput,
  type MainNavRouteId,
  type MainNavigationProps,
  type RelatedSessionHeaderState,
  type ShellGlobalInputOptions,
  type WorkspaceConnectionIndicatorState,
  type WorkspaceOpenInState,
  type WorkspaceSessionToolsState,
  type WorkspaceSidebarProps,
} from "./shell/index";
import { DeferredPageHost, loadDeferredModule, peekDeferredModule } from "./lazyModuleLoader";
import { RemoteBackgroundMirrorLayer } from "./shell/RemoteBackgroundMirrorLayer";
import { SettingsStage, useSettingsStageTransition } from "./shell/SettingsStage";

// 用户要求（2026-12-16 动效对齐）：手机端打开侧栏抽屉时提前预加载并同步缓存 SettingsPage 组件，
// 消除首次挂载挂起一帧导致的 220ms 滑入白屏骨架闪现。
// 按 6072e9be6 恢复（LP-0408）：统一复用 lazyModuleLoader 的 loadDeferredModule("settings", ...)，共享 3 次重试上限与模块缓存。
function preloadSettingsModule(): void {
  if (peekDeferredModule("settings") !== undefined) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  void loadDeferredModule("settings", () => import("../pages/settings/index")).then(
    () => undefined,
    () => undefined,
  );
}

// 数值框失焦时保存有效值；主动切页时先失焦，再卸载设置，不能吞掉最后一次编辑。（LP-0203 按 6072e9be6 恢复：旧位置 assets/harness/features/main-navigation.js:107-110）
export function blurSettingsActiveElementBeforeLeave(
  appRoot: { readonly querySelector?: (selector: string) => { readonly contains?: (node: unknown) => boolean } | null } | null | undefined,
): boolean {
  if (typeof document === "undefined" || !appRoot || typeof appRoot.querySelector !== "function") return false;
  const stage = appRoot.querySelector('[data-slot="workspace-feature-stage"]');
  const activeEl = document.activeElement as (HTMLElement & { blur?: () => void }) | null;
  if (!stage || typeof stage.contains !== "function" || !activeEl || !stage.contains(activeEl)) return false;
  if (typeof activeEl.blur !== "function") return false;
  activeEl.blur();
  return true;
}

// 按 6072e9be6 恢复（LP-0203）：旧位置 assets/harness/features/main-navigation.js:185-189；
// 从设置页返回后，手机网页与 Android 将焦点归还至侧栏底部的设置按钮，桌面端归还至返回目标对应的左侧主导航按钮。
export function focusSettingsBackTarget({
  mobileNavigation,
  destination,
  mobileSettingsButton,
  appRoot,
}: {
  readonly mobileNavigation: boolean;
  readonly destination: MainNavRouteId;
  readonly mobileSettingsButton: { readonly focus?: (options?: { readonly preventScroll?: boolean }) => void } | null;
  readonly appRoot: { readonly querySelector?: (selector: string) => unknown } | null;
}): unknown {
  const query = appRoot && typeof appRoot.querySelector === "function" ? appRoot.querySelector.bind(appRoot) : null;
  const target = mobileNavigation
    ? (mobileSettingsButton ?? (query ? (query('[data-mobile-bottom-nav="true"] button[aria-label="设置"]') as typeof mobileSettingsButton) : null))
    : query
      ? (query(`nav[aria-label="主导航"] button[data-nav-route="${destination}"]`) as typeof mobileSettingsButton)
      : null;
  if (target && typeof target.focus === "function") {
    target.focus({ preventScroll: true });
    return target;
  }
  return null;
}

// 用户要求遮罩在展开 100ms 后即可关闭，不再等待完整滑入动画；
// 仍只接受保护期后在遮罩开始并结束的独立手势，避免展开时的同一次触摸误关。
// 使用单调时钟 performance.now() 计算保护期，避免系统时钟回调或确定性测试冻结 Date.now() 导致遮罩无法关闭。
export const MOBILE_SIDEBAR_BACKDROP_GUARD_MS = 100;

export interface MobileSidebarBackdropPointerEventLike {
  readonly target?: unknown;
  readonly currentTarget?: unknown;
  readonly isPrimary?: boolean;
  readonly button?: number;
  readonly pointerId?: number;
  readonly timeStamp?: number;
  readonly nativeEvent?: { readonly pointerId?: number; readonly timeStamp?: number };
  readonly preventDefault?: () => void;
  readonly stopPropagation?: () => void;
}

// 按 6072e9be6 恢复（LP-0727）：旧位置 assets/harness/features/shell.js:460-462,500-533；
// 窄屏/手机端侧栏抽屉遮罩层完整指针配对与防穿透：
// - 用事件发生时间 event.timeStamp 校验 100ms 保护期，慢设备排队后才派发的早期触摸也不能越过保护期；
// - pointerdown 校验抽屉模式、展开态、target===currentTarget、主指针与左键并记录 pointerId；
// - pointerup 仅标记同 pointerId 释放，不提前关抽屉以防后续 click 点透底层；
// - pointercancel 清空按压；click 阻止默认与冒泡且仅在完整配对后关闭抽屉并归还焦点。
export function createMobileSidebarBackdropController(config: {
  readonly isDrawerMode: () => boolean;
  readonly isOpen: () => boolean;
  readonly onClose: (opts?: { focus?: boolean }) => void;
  readonly now?: () => number;
  readonly guardMs?: number;
}) {
  const getNow = config.now ?? readMonotonicNowMs;
  const guardMs = config.guardMs ?? MOBILE_SIDEBAR_BACKDROP_GUARD_MS;
  let readyAt = 0;
  let press: { readonly pointerId: number | undefined; released: boolean } | null = null;

  const resolvePointerId = (event: MobileSidebarBackdropPointerEventLike): number | undefined => {
    const nativeId = event.nativeEvent?.pointerId;
    if (nativeId != null) return nativeId;
    return event.pointerId != null ? event.pointerId : undefined;
  };

  const resolveEventTimeStamp = (event: MobileSidebarBackdropPointerEventLike): number => {
    const nativeTs = event.nativeEvent?.timeStamp;
    if (typeof nativeTs === "number" && Number.isFinite(nativeTs)) return nativeTs;
    if (typeof event.timeStamp === "number" && Number.isFinite(event.timeStamp)) return event.timeStamp;
    return getNow();
  };

  return {
    markOpened() {
      press = null;
      readyAt = getNow() + guardMs;
    },
    reset() {
      press = null;
    },
    onPointerDown(event: MobileSidebarBackdropPointerEventLike) {
      // 用事件发生时间判定，慢设备排队后才派发的早期触摸也不能越过保护期。（LP-0727 按 6072e9be6 恢复）
      const eventTimeStamp = resolveEventTimeStamp(event);
      press =
        config.isDrawerMode() &&
        config.isOpen() &&
        event.target === event.currentTarget &&
        event.isPrimary !== false &&
        event.button === 0 &&
        eventTimeStamp >= readyAt
          ? { pointerId: resolvePointerId(event), released: false }
          : null;
    },
    onPointerUp(event: MobileSidebarBackdropPointerEventLike) {
      const pointerId = resolvePointerId(event);
      if (!press || press.pointerId !== pointerId) return;
      press.released = event.target === event.currentTarget;
    },
    onPointerCancel() {
      press = null;
    },
    onClick(event: MobileSidebarBackdropPointerEventLike) {
      const currentPress = press;
      press = null;
      event.preventDefault?.();
      event.stopPropagation?.();
      const pointerId = resolvePointerId(event);
      if (
        !config.isDrawerMode() ||
        !config.isOpen() ||
        event.target !== event.currentTarget ||
        !currentPress?.released ||
        (pointerId != null && pointerId !== currentPress.pointerId)
      ) {
        return;
      }
      config.onClose({ focus: true });
    },
  };
}

function readMonotonicNowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

export interface WorkspaceContextMenuQuoteResolverConfig {
  readonly getContainer: () => HTMLElement | null;
  readonly isSessionsActive: () => boolean;
  readonly canQuote: () => boolean;
  readonly getVisibleItems: () => readonly TranscriptItem[];
  readonly getThreadId: () => string | null;
  readonly getCollectedQuoteCount?: () => number;
  readonly onNotifyQuoteAdded?: (message: string, isError?: boolean) => void;
  readonly onQuoteMessage?: (payload: MessageQuoteSelectionPayload) => void;
  readonly onQuoteFileCode?: (quote: ReaderCodeQuotePayload) => void;
  readonly onQuoteDiffSelection?: (quote: DiffSelectionQuotePayload | null) => void;
}

function formatContextMenuQuoteLineRange(lineStart?: number, lineEnd?: number): string {
  if (!lineStart || !Number.isSafeInteger(lineStart) || lineStart <= 0) return "";
  if (lineEnd && Number.isSafeInteger(lineEnd) && lineEnd > lineStart) return `L${lineStart}-L${lineEnd}`;
  return `L${lineStart}`;
}

function isSelectionInDiffScope(range: Range | null | undefined): boolean {
  const ancestor = range?.commonAncestorContainer;
  const el = ancestor && ancestor.nodeType === 1 ? (ancestor as Element) : (ancestor?.parentElement ?? null);
  return Boolean(el && typeof el.closest === "function" && el.closest("[data-quote-diff-path], [data-quote-diff-section]"));
}

// 按 6072e9be6 恢复（LP-0657 / LP-0848）：旧位置 assets/harness/features/quotes/toolbar.js:151-164；
// 手机全屏引用 dock 点击「返回会话」先同步关闭全屏覆盖层解除 .conversation.inert，再展开输入区并等待 inert 解除后聚焦编辑框。
export function createMobileQuoteReturnHandler(deps: {
  readonly closeMobileScreens?: () => void;
  readonly expandComposer?: () => void;
  readonly focusComposer?: () => void;
  readonly isComposerStillInert?: () => boolean;
  readonly scheduleFocus?: (fn: () => void) => void;
}): () => void {
  const defaultCheckInert = () => {
    if (typeof document === "undefined") return false;
    const pm = document.querySelector<HTMLElement>('.ProseMirror, [data-role="prompt-textarea"]');
    if (!pm) return true;
    return Boolean(pm.closest("[inert], [hidden]"));
  };
  return () => {
    deps.closeMobileScreens?.();
    deps.expandComposer?.();
    if (typeof deps.scheduleFocus === "function") {
      deps.scheduleFocus(() => {
        deps.focusComposer?.();
      });
      return;
    }
    const checkInert = deps.isComposerStillInert ?? defaultCheckInert;
    const attemptFocus = (remainingFrames: number) => {
      if (remainingFrames > 0 && checkInert()) {
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => attemptFocus(remainingFrames - 1));
          return;
        }
      }
      deps.focusComposer?.();
    };
    if (typeof requestAnimationFrame === "function") {
      // 手机全屏覆盖层退场动效约 165~220ms，期间主面板保持 inert；持续轮询至 inert 解除后聚焦，最多 45 帧（~750ms）。（LP-0848）
      requestAnimationFrame(() => attemptFocus(45));
    } else {
      deps.focusComposer?.();
    }
  };
}

/**
 * 按 6072e9be6 恢复（LP-0830 / LP-0831 / LP-0657）：旧位置 assets/harness/app.js:106 & assets/harness/features/quotes/toolbar.js:321-331。
 * 为 GlobalTextContextMenu 提供全局「引用到输入框」菜单动作解析器，覆盖正文消息、代码块、文件源码、Diff（含 VirtualizedDiffView）与 Portal 全屏阅读器选区。
 */
export function createWorkspaceContextMenuQuoteResolver(config: WorkspaceContextMenuQuoteResolverConfig) {
  return () => {
    if (!config.isSessionsActive() || !config.canQuote()) return null;
    const primaryContainer = config.getContainer();
    const containers: HTMLElement[] = [];
    if (primaryContainer) containers.push(primaryContainer);
    if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
      for (const el of document.querySelectorAll<HTMLElement>(
        '.session-tools-screen:not([hidden]):not([inert]):not(.subagents-mobile-suspended), .mobile-screen:not([hidden]), [data-mobile-fullscreen="true"]',
      )) {
        if (!containers.includes(el)) containers.push(el);
      }
    }
    if (containers.length === 0) return null;
    let resolved: ReturnType<typeof resolveContextMenuQuoteAction> = null;
    for (const container of containers) {
      resolved = resolveContextMenuQuoteAction(container, candidate => {
        const q = candidate.quote;
        const isDiffQuote = q.kind === "diff" || (Boolean(q.sourcePath) && isSelectionInDiffScope(candidate.range));
        // 严格对齐旧版顺序：先清空浏览器旧选区，再回调上层入框并回焦，避免残留僵尸选区。
        if (typeof window !== "undefined" && typeof window.getSelection === "function") {
          const sel = window.getSelection();
          if (sel && typeof sel.removeAllRanges === "function") sel.removeAllRanges();
        }
        const lineRangeLabel = formatContextMenuQuoteLineRange(q.lineStart, q.lineEnd);
        let handled = false;
        if (isDiffQuote && q.sourcePath && typeof config.onQuoteDiffSelection === "function") {
          config.onQuoteDiffSelection({
            id: `ctx-diff-${Date.now()}`,
            kind: "diff",
            path: q.sourcePath,
            filePath: q.sourcePath,
            sourceThreadId: q.sourceThreadId ?? config.getThreadId() ?? undefined,
            language: "diff",
            side: "new",
            lineStart: q.lineStart,
            lineEnd: q.lineEnd,
            startLine: q.lineStart ?? null,
            endLine: q.lineEnd ?? null,
            startColumn: 0,
            endColumn: q.text.length,
            text: q.text,
            label: lineRangeLabel ? `${q.sourcePath}:${lineRangeLabel}` : q.sourcePath,
            preview: q.text.slice(0, 120),
            lineRangeLabel,
          });
          handled = true;
        } else if ((q.kind === "file" || q.kind === "doc") && q.sourcePath && typeof config.onQuoteFileCode === "function") {
          const startLine = q.lineStart ?? 1;
          const endLine = q.lineEnd ?? startLine;
          config.onQuoteFileCode({
            kind: "file",
            filePath: q.sourcePath,
            startLine,
            endLine,
            text: q.text,
            lineRangeLabel: lineRangeLabel || `L${startLine}`,
          });
          handled = true;
        } else if (typeof config.onQuoteMessage === "function") {
          const matched = q.sourceMessageId ? config.getVisibleItems().find(item => item.id === q.sourceMessageId) : undefined;
          const fallbackRole: TranscriptItem["role"] = q.role === "user" ? "user" : "assistant";
          const message: TranscriptItem = matched ?? {
            id: q.sourceMessageId || `ctx-quote-${Date.now()}`,
            kind: "message",
            role: fallbackRole,
            text: q.text,
          };
          config.onQuoteMessage({
            message,
            selectedText: q.text,
            kind: q.kind,
            role: q.role,
            sourcePath: q.sourcePath,
            sourceProjectId: q.sourceProjectId,
            sourceThreadId: q.sourceThreadId ?? config.getThreadId() ?? undefined,
            lineStart: q.lineStart,
            lineEnd: q.lineEnd,
            language: q.language,
            inMobileFullScreen: candidate.inMobileFullScreen,
          });
          handled = true;
        }
        if (handled && candidate.inMobileFullScreen) {
          const nextTotal = Math.max(1, (config.getCollectedQuoteCount?.() ?? 0) + 1);
          notifyQuoteAdded({
            inMobileFullScreen: true,
            totalCount: nextTotal,
            notify: config.onNotifyQuoteAdded,
          });
        }
      });
      if (resolved) break;
    }
    if (!resolved) return null;
    const q = resolved.candidate.quote;
    const isDiffQuote = q.kind === "diff" || (Boolean(q.sourcePath) && isSelectionInDiffScope(resolved.candidate.range));
    const hasHandler =
      (isDiffQuote && Boolean(q.sourcePath) && typeof config.onQuoteDiffSelection === "function") ||
      ((q.kind === "file" || q.kind === "doc") && Boolean(q.sourcePath) && typeof config.onQuoteFileCode === "function") ||
      typeof config.onQuoteMessage === "function";
    if (!hasHandler) return null;
    return {
      label: resolved.label,
      action: resolved.action,
    };
  };
}

function WorkspaceRouteSkeleton() {
  return (
    <div
      aria-busy="true"
      className="mx-auto flex w-full max-w-[1000px] flex-col gap-3 px-6 pt-[calc(32px+var(--safe-area-top,0px))] pb-[calc(32px+var(--safe-area-bottom,0px))]"
      data-slot="workspace-route-skeleton"
    >
      <SkeletonLine className="w-[30%]" variant="h2" />
      <SkeletonLine className="w-[85%]" />
      <SkeletonLine className="w-[62%]" variant="sub" />
    </div>
  );
}

export interface WorkspaceAppProps {
  /** 主导航配置（不含受控路由时由 WorkspaceApp 自动维护安全路由） */
  readonly navigation: Omit<MainNavigationProps, "activeRoute" | "onSelectRoute">;
  /** 受控激活路由（未传时使用内部状态，默认 sessions） */
  readonly activeRoute?: MainNavRouteId;
  readonly onSelectRoute?: (routeId: MainNavRouteId) => void;
  /** 侧栏属性 */
  readonly sidebar: Omit<WorkspaceSidebarProps, "platform" | "activeRoute" | "panelPushController"> & {
    /** 阶段 2-3：由侧栏直接订阅 useSessionStore(s => s.sidebar)，避免侧栏变化触发根组件与正文整页重算。 */
    readonly subscribeSessionSidebar?: boolean;
    readonly projectSessionSidebar?: (raw: SidebarState | null) => {
      readonly groups: WorkspaceSidebarProps["groups"];
      readonly recentThreads: WorkspaceSidebarProps["recentThreads"];
      readonly pinnedThreads: WorkspaceSidebarProps["pinnedThreads"];
    };
  };
  /** 主对话面板属性 */
  readonly conversation: ConversationPaneProps;
  /** 右侧多标签工作区阅读器属性（可选） */
  readonly reader?: Omit<WorkspaceReaderProps, "panelPushController">;
  /** 三个独立功能页的外部数据适配 Props */
  readonly remoteAccessProps?: RemoteAccessPageProps;
  readonly settingsProps?: SettingsPageProps;
  /** 侧栏折叠开关 */
  readonly sidebarCollapsed?: boolean;
  /** 当前会话标题（显示在顶部会话栏与独立会话窗口标题同步） */
  readonly conversationTitle?: string;
  /** 当前会话副标题路径或新建会话环境说明（#thread-path） */
  readonly conversationSubtitle?: string;
  /** 已选会话所属实例后端（用于 #thread-backend-icon；新建/欢迎页传空不渲染旧品牌） */
  readonly conversationBackend?: string | null;
  /** 已选会话是否运行在 WSL 实例下（用于 #thread-backend-icon 切换方案 3 全彩融合标识） */
  readonly conversationIsWsl?: boolean;
  /** 是否处于新建会话态（新建态不渲染旧会话品牌图标，仅展示环境说明） */
  readonly creatingConversation?: boolean;
  /** 新建会话发送已受理刚切入时的会话 ID（驱动顶栏图标、过渡标题与路径 260ms 纯原地透明度淡入） */
  readonly handoverEnteringThreadId?: string | null;
  /** 顶栏网络延迟探测指示器状态（#connection-state） */
  readonly connectionIndicator?: WorkspaceConnectionIndicatorState & {
    /** 阶段 2-3：顶栏延迟按钮直连 useWorkspaceAuxStore，RTT/probing 变更不再触发根组件重算。 */
    readonly subscribeMainAuxStore?: boolean;
  };
  /** 顶栏 Open in 拆分按钮组状态（位于会话菜单左侧，仅本机桌面非只读且外部占用不隐藏） */
  readonly openIn?: WorkspaceOpenInState;
  /** 顶栏会话菜单状态（#open-session-tools） */
  readonly sessionTools?: WorkspaceSessionToolsState;
  /** 顶栏完整会话主菜单（SideSessionMenu，对齐 6072e9be6 session-menu.js） */
  readonly sideSessionMenu?: SideSessionMenuProps & {
    /** 阶段 2-3：会话菜单直接订阅 useWorkspaceAuxStore 关联会话快照，避免关联会话/后台任务返回触发根组件重算。 */
    readonly subscribeMainAuxStore?: boolean;
  };
  /** 关联会话整页顶栏附加项（思考深度 UI-004 / 只读子智能体徽章 / 返回） */
  readonly relatedHeader?: RelatedSessionHeaderState | null;
  /** 关联整页由全屏侧边创建等待页原地接替时标记 prepared，抑制二次重复滑入（对齐 6072e9be6 layout.css:68） */
  readonly relatedPrepared?: boolean;
  /** 全局键盘/返回键仲裁扩展钩子（G-1～G-6 / computer-use / 引用浮层 / UI-008 popstate / 前台聚焦） */
  readonly globalInputHooks?: Partial<
    Omit<ShellGlobalInputOptions, "isSessionsRoute" | "mobileSidebarOpen" | "closeMobileSidebar" | "isSessionWindow" | "sessionTitle">
  >;
  readonly className?: string;
}

interface WorkspaceResponsiveModes {
  readonly useMobileBottomNav: boolean;
  readonly useSidebarDrawer: boolean;
}

export interface WorkspaceSideMenuRenderState {
  readonly mountSideSessionMenu: boolean;
  readonly covered: boolean;
  readonly hideTriggerButton: boolean;
}

/** 阶段 2-3：侧栏直连 useSessionStore(s => s.sidebar)，流式/后台 remote/sidebarChanged 仅更新侧栏自身。 */
function ConnectedWorkspaceSidebar(
  props: WorkspaceSidebarProps & {
    readonly subscribeSessionSidebar?: boolean;
    readonly projectSessionSidebar?: (raw: SidebarState | null) => {
      readonly groups: WorkspaceSidebarProps["groups"];
      readonly recentThreads: WorkspaceSidebarProps["recentThreads"];
      readonly pinnedThreads: WorkspaceSidebarProps["pinnedThreads"];
    };
  },
) {
  const { subscribeSessionSidebar, projectSessionSidebar, ...rest } = props;
  const useLiveSidebar = subscribeSessionSidebar === true && typeof projectSessionSidebar === "function";
  const rawSidebar = useSessionStore(state => (useLiveSidebar ? state.sidebar : null));
  const projected = useMemo(() => (useLiveSidebar ? projectSessionSidebar(rawSidebar) : null), [projectSessionSidebar, rawSidebar, useLiveSidebar]);
  if (projected) {
    return <WorkspaceSidebar {...rest} groups={projected.groups} recentThreads={projected.recentThreads} pinnedThreads={projected.pinnedThreads} />;
  }
  return <WorkspaceSidebar {...rest} />;
}

/** 阶段 2-3：顶栏会话菜单直连 useWorkspaceAuxStore，关联会话与后台任务更新不再触发根组件整页重算。 */
function ConnectedSideSessionMenu(props: SideSessionMenuProps & { readonly subscribeMainAuxStore?: boolean }) {
  const { subscribeMainAuxStore, ...rest } = props;
  const useAux = subscribeMainAuxStore === true;
  const auxMenu = useMainSideMenuState(useAux);
  if (!useAux) return <SideSessionMenu {...rest} />;
  const ownerId = rest.ownerThreadId ?? null;
  const matchedSnapshot = ownerId && auxMenu.snapshot?.threadId === ownerId ? auxMenu.snapshot : (rest.snapshot ?? null);
  const matchedPrevSnapshot = ownerId && auxMenu.prevSnapshot?.threadId === ownerId ? auxMenu.prevSnapshot : (matchedSnapshot ?? rest.previousSnapshot ?? null);
  const matchedError = ownerId && auxMenu.ownerThreadId === ownerId ? auxMenu.backgroundListError : (rest.backgroundListError ?? "");
  return <SideSessionMenu {...rest} snapshot={matchedSnapshot} previousSnapshot={matchedPrevSnapshot} backgroundListError={matchedError} />;
}

/** 阶段 2-3：顶栏网络延迟按钮直连 useWorkspaceAuxStore，避免每次请求 RTT 探测引发根组件整页重算。 */
function ConnectedConnectionStateButton({ state }: { readonly state: WorkspaceConnectionIndicatorState & { readonly subscribeMainAuxStore?: boolean } }) {
  const useAux = state.subscribeMainAuxStore === true;
  const live = useMainConnectionIndicator(useAux);
  if (!useAux || !live) return <ConnectionStateButton state={state} />;
  return (
    <ConnectionStateButton
      state={{
        ...state,
        connected: live.connected,
        connecting: live.connecting,
        reconnecting: live.reconnecting,
        rttMs: live.rttMs,
        probing: live.probing,
        ...(live.channels ? { channels: live.channels } : {}),
      }}
    />
  );
}

/**
 * 按 6072e9be6 恢复（LP-0168）：旧位置 scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:1486-1567 & session-menu.js:1102；
 * 手机/Android 关联会话整页（relatedHeader）或移动端全屏阅读器覆盖原菜单时，必须保持 SideSessionMenu 挂载并透传 covered=true，
 * 隐藏顶栏触发按钮而不卸载下层菜单节点，保留父会话归属、冻结快照与阅读滚动位置。
 */
export function resolveWorkspaceSideMenuRenderState(params: {
  readonly hasSideSessionMenu: boolean;
  readonly relatedHeader: unknown;
  readonly sideMenuCovered?: boolean;
  readonly isMobileMenuMode: boolean;
  readonly readerOpen: boolean;
}): WorkspaceSideMenuRenderState {
  if (!params.hasSideSessionMenu) {
    return { mountSideSessionMenu: false, covered: false, hideTriggerButton: false };
  }
  const hasRelatedHeader = Boolean(params.relatedHeader);
  const covered = Boolean(params.sideMenuCovered || hasRelatedHeader || (params.isMobileMenuMode && params.readerOpen));
  return {
    mountSideSessionMenu: true,
    covered,
    hideTriggerButton: hasRelatedHeader,
  };
}

/**
 * 响应式壳层模式检测（UI-045 单一真源收口，严格解耦移动端底部导航与窄窗侧栏抽屉）：
 * - `useMobileBottomNav`：仅非桌面端在 Android / 移动 OS 网页 / 桌面网页 <= 760px 时隐藏 52px 左主导航并在侧栏底栏渲染设置/退出；
 * - `useSidebarDrawer`：所有平台（含 desktop 窄窗 <= 760px）均切入侧栏抽屉模式，防止窄窗桌面正文被挤成窄竖条。
 */
function useWorkspaceResponsiveModes(navigation: WorkspaceAppProps["navigation"]): WorkspaceResponsiveModes {
  const autoSwitch = navigation.autoSwitchMobile !== false;
  const surface = useDeviceSurface({
    isDesktopClient: navigation.platform === "desktop",
    isAndroidContainer: navigation.platform === "android",
    viewportWidth: navigation.viewportWidth,
    ...(typeof navigation.isMobileOs === "boolean" ? { userAgentDataMobile: navigation.isMobileOs } : {}),
  });

  if (!autoSwitch) return { useMobileBottomNav: false, useSidebarDrawer: false };
  return {
    useMobileBottomNav: surface.useMobileBottomNav,
    useSidebarDrawer: surface.useSidebarDrawer,
  };
}

export interface SideComposerFocusElementLike {
  readonly disabled?: boolean;
  readonly getAttribute?: (name: string) => string | null;
  readonly closest?: (selector: string) => unknown;
  readonly focus?: (options?: { readonly preventScroll?: boolean }) => void;
}

export interface SideComposerFocusDocumentLike {
  readonly querySelector?: (selector: string) => {
    readonly hidden?: boolean;
    readonly inert?: boolean;
    readonly getAttribute?: (name: string) => string | null;
    readonly querySelector?: (selector: string) => SideComposerFocusElementLike | null;
  } | null;
}

// 按 6072e9be6 恢复（LP-0772）：旧位置 assets/harness/session-tools.js:88 & features/conversation/conversation-pane.js:2969-2973；
// 展开已有侧边会话标签时聚焦该侧边会话的可写输入框，只读/禁用/隐藏或处于审批紧凑态时不强抢焦点。
export function focusActiveSideTabComposer(doc: SideComposerFocusDocumentLike | null | undefined, scopeKey: string, tabId: string): boolean {
  if (!doc || typeof doc.querySelector !== "function" || !scopeKey || !tabId) return false;
  const esc = (value: string) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const slot = doc.querySelector(`[data-session-keepalive-scope="${esc(scopeKey)}"][data-session-keepalive-tab="${esc(tabId)}"]`);
  if (!slot || slot.hidden || slot.inert || slot.getAttribute?.("aria-hidden") === "true") return false;
  const selectors = [
    '[data-role="prosemirror-host"][contenteditable="true"]',
    '[data-role="prosemirror-host"] [contenteditable="true"]',
    '[data-role="prompt-textarea"]',
  ];
  for (const selector of selectors) {
    const target = slot.querySelector?.(selector);
    if (!target || typeof target.focus !== "function") continue;
    if (target.disabled || target.getAttribute?.("aria-disabled") === "true") continue;
    if (target.closest?.(".composer.is-compact-for-approval, [hidden], [inert]")) continue;
    target.focus({ preventScroll: true });
    return true;
  }
  return false;
}

// 按 6072e9be6 恢复（LP-0772）：旧位置 assets/harness/session-tools.js:71-89；
// 桌面端显隐开关：空面板直开 launcher 工具选择页；展开已有标签时归还开关焦点，若当前活动标签为侧边会话则同步聚焦其输入区。
export function toggleWorkspaceReaderPanel(params: {
  readonly isDesktopReaderMode: boolean;
  readonly activeScopeKey: string | null;
  readonly store: Pick<typeof useReaderStore, "getState">;
  readonly launcherCapabilities?: WorkspaceReaderProps["launcherCapabilities"];
  readonly beforeOpen?: () => void;
  readonly doc?: (SideComposerFocusDocumentLike & Document) | SideComposerFocusDocumentLike | null;
  readonly scheduleFrame?: (fn: () => void) => unknown;
}): { readonly action: "noop" | "collapse" | "open-launcher" | "expand"; readonly focusedSideTabId?: string | null } {
  const { isDesktopReaderMode, activeScopeKey, store, launcherCapabilities = null, beforeOpen } = params;
  if (!isDesktopReaderMode || !activeScopeKey) return { action: "noop" };
  const doc = params.doc !== undefined ? params.doc : typeof document !== "undefined" ? document : null;
  const state = store.getState();
  const session = state.sessions[activeScopeKey];
  const scheduleToggleFocus = () => {
    focusWorkspaceReaderToggle(doc as Document | null);
    const refocus = () => focusWorkspaceReaderToggle(doc as Document | null);
    if (typeof params.scheduleFrame === "function") {
      params.scheduleFrame(refocus);
    } else if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => requestAnimationFrame(refocus));
    }
  };
  if (!session?.open && (!session || session.tabs.length === 0)) {
    // 用户要求打开空标签面板时默认展示“新建标签”功能入口，不再显示“暂无打开的标签页”空占位；（LP-0772 按 6072e9be6 恢复）
    state.openTab({ kind: "launcher", launcherData: launcherCapabilities }, activeScopeKey);
    scheduleToggleFocus();
    return { action: "open-launcher" };
  }
  if (session?.open) {
    state.setPanelOpen(false, activeScopeKey);
    scheduleToggleFocus();
    return { action: "collapse" };
  }
  beforeOpen?.();
  state.setPanelOpen(true, activeScopeKey);
  const activeTab = session.tabs.find(tab => tab.id === session.activeTabId) ?? session.tabs[0] ?? null;
  if (activeTab?.kind === "side") {
    focusWorkspaceReaderToggle(doc as Document | null);
    const runFocus = () => {
      focusActiveSideTabComposer(doc, activeScopeKey, activeTab.id);
    };
    if (typeof params.scheduleFrame === "function") {
      params.scheduleFrame(runFocus);
    } else if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => requestAnimationFrame(runFocus));
    } else {
      runFocus();
    }
    return { action: "expand", focusedSideTabId: activeTab.id };
  }
  scheduleToggleFocus();
  return { action: "expand", focusedSideTabId: null };
}

/** 实测容器实时宽度，供桌面三列 Grid 按 `Math.max(320, Math.floor(available - 360))` 约束右侧阅读器最大宽度（T-07）。 */
function useElementClientWidth(ref: { readonly current: HTMLElement | null }): number {
  const [width, setWidth] = useState<number>(0);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const syncWidth = () => {
      const measured = el.clientWidth;
      if (measured > 0) {
        setWidth(prev => (prev === measured ? prev : measured));
      }
    };
    syncWidth();
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(syncWidth);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, [ref]);

  return width;
}

/**
 * Elves 完整现代声明式工作区顶层壳组件：
 * - 用户要求会话、远程会话和设置页共享主导航右侧内容列；固定到第 1 行第 2 列，手机隐藏主导航后改回第 1 列；
 * - 用户要求手机不出现主导航：会话区用满宽度，抽屉和遮罩从屏幕左缘开始；窄 PC 客户端仍保留原生主导航；
 * - 用户要求手机端设置与退出双按钮栏固定在侧栏抽屉底部（60px + --safe-area-bottom），不在主视口底部重复渲染；
 * - 隐藏而不销毁会话 DOM（hidden + inert），实时消息和会话操作继续使用原来的实例与授权；
 *   用户要求（2026-12-09）：手机端进入设置页 220ms 滑入期间保留底层原工作区可见（置 inert 禁交互），避免左侧露出空白区域；入场动画结束后再隐藏底层工作区；
 * - 用户要求（2026-12-09）：手机端全部独立整页（含关联会话、设置页、文件、变更、后台任务、子智能体列表、侧边创建页）统一引用 --motion-* 动效 Token（220ms 弹入 / 165ms 弹出）；
 * - 用户要求手机子页与主会话菜单按层级叠放：菜单保留在 18 层，关联正文 201 层、退出快照 299 层覆盖它；子页不提供主会话菜单入口；
 * - 用户要求 PC 网页与独立 EXE 的文件/变更在右侧多标签阅读，聊天仍可操作（OPT-025 共享单一 PanelPushController 离屏冻结真宽过渡）；
 *   用户要求标签内容与主会话共用全窗口底色/底图：面板及嵌入页不再额外铺不透明底色或重复混合图片透明度；
 *   用户要求标签按可用空间收缩，100px 为最小宽度、220px 沿用原上限；全部缩到下限后才横向溢出滚动；
 *   用户要求去除标签页 hover 高亮效果，仅保留选中态边框底色与悬停显示关闭按钮；通用按钮 hover 规则也已排除标签按钮；
 *   用户要求侧边执行时替换标签图标并保持原 14px 占位；保留 .spinner 类名兼容既有状态契约；
 *   用户要求侧边未读以 6px 蓝点替换原图标；保留 14px 占位避免标题跳动，颜色与会话栏未读蓝点一致；
 *   用户要求关闭按钮仅在对应标签悬停时显示；保留原 24px 占位，避免悬停时标题宽度跳动；键盘仍可用 Delete 关闭；
 *   用户要求工作区阅读器空标签缺省态置于面板高度 4/6 线，窄矮面板下两端留白自动归零并允许安全滚动；
 * - 用户要求独立窗口只去除左侧列表；完整标题、编辑区、会话菜单和右侧多标签保持普通页面行为；
 * - 用户要求先按右侧实际可用宽度保留正文上限，空间不足才收窄；有足够留白才以整个窗口居中；
 * - 统一挂载 G-1～G-6 全局键盘与返回键仲裁、W-15 星轨彗星相位同步、W-24 GlobalTextContextMenu 文本右键菜单。
 */
export function WorkspaceApp({
  navigation,
  activeRoute: controlledRoute,
  onSelectRoute,
  sidebar,
  conversation,
  reader,
  remoteAccessProps,
  settingsProps,
  sidebarCollapsed = false,
  conversationTitle,
  conversationSubtitle,
  conversationBackend,
  conversationIsWsl = false,
  creatingConversation = false,
  handoverEnteringThreadId = null,
  connectionIndicator,
  openIn,
  sessionTools,
  sideSessionMenu,
  relatedHeader,
  relatedPrepared = false,
  globalInputHooks,
  className,
}: WorkspaceAppProps) {
  const [internalRoute, setInternalRoute] = useState<MainNavRouteId>("sessions");
  const [desktopSidebarOpen, setDesktopSidebarOpen] = useState(!sidebarCollapsed);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const readerResizingRef = useRef(false);
  const [initialRelatedPrepared, setInitialRelatedPrepared] = useState(() => Boolean(relatedHeader));
  const [relatedEntered, setRelatedEntered] = useState(() => Boolean(relatedHeader));
  const settingsStage = useSettingsStageTransition();
  const openSidebarBtnRef = useRef<HTMLButtonElement | null>(null);
  const mobileSettingsButtonRef = useRef<HTMLButtonElement | null>(null);
  const settingsFromRef = useRef<MainNavRouteId>("sessions");
  const settingsBackHandlerRef = useRef<(() => boolean) | null>(null);
  const pendingSettingsBackFocusRef = useRef<{ readonly mobile: boolean; readonly destination: MainNavRouteId } | null>(null);
  const appRootRef = useRef<HTMLDivElement | null>(null);
  const workspaceStageRef = useRef<HTMLDivElement | null>(null);
  const conversationScrollAnchorRef = useRef<ScrollAnchorController | null>(null);
  const readerLockAnchorRef = useRef(reader?.onLockScrollAnchor);
  const readerUnlockAnchorRef = useRef(reader?.onUnlockScrollAnchor);

  useEffect(() => {
    readerLockAnchorRef.current = reader?.onLockScrollAnchor;
    readerUnlockAnchorRef.current = reader?.onUnlockScrollAnchor;
  }, [reader?.onLockScrollAnchor, reader?.onUnlockScrollAnchor]);

  const workspaceStageWidth = useElementClientWidth(workspaceStageRef);

  // OPT-025：将 O(log N) 离屏冻结与视口正中心阅读锚定协调器接入共享 panelPushController。
  const panelMotionBundle = useMemo(() => {
    const orchestrator = createPanelMotionAnchorOrchestrator({
      workspaceStageRef,
      conversationScrollAnchorRef,
      readerLockAnchorRef,
      readerUnlockAnchorRef,
    });
    const controller = createPanelPushController({
      initialLeftOpen: !sidebarCollapsed,
      onLockAnchor: orchestrator.onLockAnchor,
      onUnlockAnchor: orchestrator.onUnlockAnchor,
    });
    return { controller, orchestrator };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const panelPushController = panelMotionBundle.controller;

  const externalConversationAnchorRef = conversation.scrollAnchorRef;
  const handleConversationScrollAnchorRef = useCallback(
    (controller: ScrollAnchorController | null) => {
      conversationScrollAnchorRef.current = controller;
      if (typeof externalConversationAnchorRef === "function") {
        externalConversationAnchorRef(controller);
      } else if (externalConversationAnchorRef && "current" in externalConversationAnchorRef) {
        (externalConversationAnchorRef as { current: ScrollAnchorController | null }).current = controller;
      }
    },
    [externalConversationAnchorRef],
  );

  useEffect(() => {
    setDesktopSidebarOpen(!sidebarCollapsed);
  }, [sidebarCollapsed]);

  useEffect(() => {
    const root = appRootRef.current;
    if (!root) return undefined;
    return installQuoteOverflowObserver(root);
  }, []);

  useEffect(() => {
    return () => {
      panelMotionBundle.orchestrator.dispose();
      panelPushController.dispose();
    };
  }, [panelMotionBundle, panelPushController]);

  // 阶段 4 · 4-5：仅在 useEffect 内以命令式外部订阅接入只读帧率诊断采样（零 React state、零外壳重渲染，严格遵守下方 3.7 空载防线）。
  const conversationBackendRef = useRef<string>(typeof conversationBackend === "string" ? conversationBackend : "");
  useEffect(() => {
    conversationBackendRef.current = typeof conversationBackend === "string" ? conversationBackend : "";
  }, [conversationBackend]);

  useEffect(() => {
    const normalizeBackend = (raw: string | null | undefined): string => {
      const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
      if (value.startsWith("claude")) return "claude";
      if (value.startsWith("antigravity") || value.startsWith("agy")) return "antigravity";
      if (value.startsWith("codex")) return "codex";
      return "";
    };
    const readActiveBackend = (): string => {
      const s = useSessionStore.getState();
      const tid = s.selectedThreadId;
      if (tid && s.sidebar) {
        const findInList = (list?: ReadonlyArray<{ readonly id: string; readonly backend?: string; readonly instanceId?: string }>) =>
          list?.find(item => item.id === tid);
        let matched = findInList(s.sidebar.threads) ?? findInList(s.sidebar.pinned);
        if (!matched && Array.isArray(s.sidebar.projects)) {
          for (const project of s.sidebar.projects) {
            matched = findInList(project.threads);
            if (matched) break;
          }
        }
        const fromMatched = normalizeBackend(matched?.backend) || normalizeBackend(matched?.instanceId);
        if (fromMatched) return fromMatched;
      }
      const fromProp = normalizeBackend(conversationBackendRef.current);
      if (fromProp) return fromProp;
      const fromTid = normalizeBackend(tid);
      if (fromTid) return fromTid;
      return "unknown";
    };
    const readAppVersion = (): string => {
      const s = useSessionStore.getState();
      return (s.appVersion || s.serverVersion || "").trim();
    };
    const reporter = createFrameMetricsReporter({
      getBackend: readActiveBackend,
      getVersion: readAppVersion,
      isReadOnly: () => useSessionStore.getState().readOnly === true,
    });
    let prevRightPhase = panelPushController.getSideState("right").phase;
    const unsubPanel = panelPushController.subscribe(state => {
      const nextPhase = state.right.phase;
      if (nextPhase !== prevRightPhase) {
        prevRightPhase = nextPhase;
        reporter.notifyPanelTogglePhase(nextPhase);
      }
    });
    let prevSelectedThreadId = useSessionStore.getState().selectedThreadId;
    const unsubSession = useSessionStore.subscribe(state => {
      const nextId = state.selectedThreadId;
      if (nextId !== prevSelectedThreadId) {
        prevSelectedThreadId = nextId;
        if (nextId) reporter.notifyThreadSwitched();
      }
    });
    const pacerListenerId = "frame-metrics";
    const onStreamTick = () => {
      const activeCount = Math.max(getActiveStreamPacerCount(), streamPacerExternalStore.getTrackedEntryCount());
      reporter.notifyStreamActivity(activeCount);
    };
    // 同时订阅主会话（mainTickListeners）与侧边面板（tickListeners）流式节拍，确保主/侧流式场景都能真实采样上报。
    registerMainStreamPacerListener(pacerListenerId, onStreamTick);
    registerStreamPacerListener(pacerListenerId, onStreamTick);
    return () => {
      unregisterMainStreamPacerListener(pacerListenerId);
      unregisterStreamPacerListener(pacerListenerId);
      unsubSession();
      unsubPanel();
      reporter.dispose();
    };
  }, [panelPushController]);

  const { useMobileBottomNav, useSidebarDrawer } = useWorkspaceResponsiveModes(navigation);
  const isDesktopGrid = !useSidebarDrawer && !useMobileBottomNav;
  const sidebarExpandedWidthPx = sidebar.sidebarWidthPx ?? DEFAULT_LEFT_PANEL_WIDTH_PX;
  const readerStoreHook = reader?.store ?? useReaderStore;
  const activeScopeKey = reader?.sessionScopeKey ?? null;
  const isMobileMenuMode = useMobileBottomNav || useSidebarDrawer || navigation.platform === "android";
  // 阶段 3.7（空载热点 #1）：桌面端不再在 WorkspaceApp 外壳订阅 readerOpen / rawReaderWidth / pushState，
  // 仅移动端菜单遮罩门控订阅 mobileReaderOpen，避免开关推栏带动外壳、侧栏与主会话 465～561 组件同步重渲染。
  const mobileReaderOpen = readerStoreHook(s => selectWorkspaceAppMobileReaderOpen(s, activeScopeKey, isMobileMenuMode));
  const isDesktopReaderMode = !useSidebarDrawer && !useMobileBottomNav && navigation.platform !== "android" && reader?.isMobile !== true;
  const availableMainAndReaderWidth =
    workspaceStageWidth > 0
      ? Math.max(0, workspaceStageWidth - (isDesktopGrid && !navigation.isSessionWindow && desktopSidebarOpen ? sidebarExpandedWidthPx : 0))
      : 0;
  const computedReaderMaxWidth = availableMainAndReaderWidth > 0 ? Math.max(320, Math.floor(availableMainAndReaderWidth - 360)) : undefined;
  const resolvedReaderMaxWidth = reader?.maxAvailableWidth ?? computedReaderMaxWidth;
  const handleReaderResizingChange = useCallback((next: boolean) => {
    readerResizingRef.current = next;
    workspaceStageRef.current?.setAttribute("data-reader-resizing", next ? "true" : "false");
  }, []);

  useEffect(() => {
    if (!useSidebarDrawer) {
      setMobileDrawerOpen(false);
      settingsStage.settle();
    }
  }, [settingsStage.settle, useSidebarDrawer]);

  const rawRoute = controlledRoute ?? internalRoute;
  const safeRoute = resolveSafeNavRoute(navigation.platform, rawRoute, {
    desktopRemoteAccess: navigation.desktopRemoteAccess,
  });
  // 外部受控路由（如提示词优化缺模型跳转设置页）直接将 safeRoute 从 sessions 切入 settings 时，同步补齐手机滑入阶段标记；
  // 真实切离 settings 落地后再统一 settle，避免异步离开守卫等待期间提前把 transition 置空而引起底层工作区单帧 hidden 闪烁。
  const prevSafeRouteForStageRef = useRef<MainNavRouteId>(safeRoute);
  if (prevSafeRouteForStageRef.current !== safeRoute) {
    const prevSafe = prevSafeRouteForStageRef.current;
    prevSafeRouteForStageRef.current = safeRoute;
    const reducedMotion = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
    if (useMobileBottomNav && prevSafe === "sessions" && safeRoute === "settings" && !reducedMotion) {
      if (settingsStage.transition !== "entering") {
        settingsStage.beginEnter();
      }
    } else if (safeRoute !== "settings" && settingsStage.transition !== null) {
      settingsStage.settle();
    }
  }
  // 按 6072e9be6 恢复（LP-0613）：旧位置 assets/harness/features/main-navigation.js:67；同步当前有效路由至 protocol/core/state 单一真相源。
  useEffect(() => {
    setCoreActiveRoute(safeRoute, "main-navigation");
    if (safeRoute !== "settings") {
      settingsFromRef.current = safeRoute;
      if (settingsStage.transition !== null) {
        settingsStage.settle();
      }
    }
  }, [safeRoute, settingsStage.settle, settingsStage.transition]);

  // 按 6072e9be6 恢复（LP-0203）：旧位置 assets/harness/features/main-navigation.js:185-189；
  // 等待 React 提交解除 workspace-sessions-stage 的 hidden/inert 后再回焦目标按钮，避免聚焦被 inert 静默忽略。
  useLayoutEffect(() => {
    if (safeRoute === "settings") return;
    const pending = pendingSettingsBackFocusRef.current;
    if (!pending) return;
    pendingSettingsBackFocusRef.current = null;
    focusSettingsBackTarget({
      mobileNavigation: pending.mobile,
      destination: pending.destination,
      mobileSettingsButton: mobileSettingsButtonRef.current,
      appRoot: appRootRef.current,
    });
  }, [safeRoute, useMobileBottomNav]);
  const isSessionsActive = safeRoute === "sessions";
  // 用户要求（2026-12-18 15:09，对齐旧基线 main-navigation.js）：打开设置或切往远程会话再返回会话页时，
  // 仅切换外层工作区显隐，不得改变侧栏自身展开态或触发左侧推栏「收起再弹出」动画；
  // 故将侧栏自身展开态（effectiveSidebarOpen，驱动桌面左推栏控制器）与路由可见态（effectiveSidebarVisible，控制空搜索框收起与滚动条测量）严格拆分。
  const effectiveSidebarOpen = !navigation.isSessionWindow && (useSidebarDrawer ? mobileDrawerOpen : desktopSidebarOpen);
  const effectiveSidebarVisible = isSessionsActive && effectiveSidebarOpen;

  const useSidebarDrawerRef = useRef(useSidebarDrawer);
  useSidebarDrawerRef.current = useSidebarDrawer;
  const mobileDrawerOpenRef = useRef(mobileDrawerOpen);
  mobileDrawerOpenRef.current = mobileDrawerOpen;
  const backdropControllerRef = useRef<ReturnType<typeof createMobileSidebarBackdropController> | null>(null);

  const closeMobileDrawer = useCallback((opts?: { focus?: boolean }) => {
    backdropControllerRef.current?.reset();
    setMobileDrawerOpen(false);
    if (opts?.focus) {
      openSidebarBtnRef.current?.focus?.();
    }
  }, []);

  if (!backdropControllerRef.current) {
    backdropControllerRef.current = createMobileSidebarBackdropController({
      isDrawerMode: () => useSidebarDrawerRef.current,
      isOpen: () => mobileDrawerOpenRef.current,
      onClose: closeMobileDrawer,
    });
  }

  const openMobileDrawer = useCallback(() => {
    backdropControllerRef.current?.markOpened();
    preloadSettingsModule();
    setMobileDrawerOpen(true);
  }, []);

  const handleSelectRoute = useCallback(
    (nextRoute: MainNavRouteId) => {
      const resolved = resolveSafeNavRoute(navigation.platform, nextRoute, {
        desktopRemoteAccess: navigation.desktopRemoteAccess,
      });
      // 数值框失焦时保存有效值；主动切页时先失焦，再卸载设置，不能吞掉最后一次编辑。（LP-0203 按 6072e9be6 恢复）
      if (safeRoute === "settings" && resolved !== "settings") {
        blurSettingsActiveElementBeforeLeave(appRootRef.current);
      }
      // 用户要求（2026-12-09）：手机端进入设置页 220ms 滑入期间保留底层原工作区可见（置 inert 禁交互），避免左侧露出空白区域；
      // 入场动画结束（SettingsStage animationend 或 280ms 兜底）后再隐藏底层工作区。
      const reducedMotion = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
      if (useMobileBottomNav && resolved === "settings" && isSessionsActive && !reducedMotion) {
        settingsStage.beginEnter();
      } else if (controlledRoute === undefined || resolved === "settings") {
        settingsStage.settle();
      }

      if (controlledRoute === undefined) {
        setInternalRoute(resolved);
      }
      // 用户要求：切进设置页时不要清空移动端抽屉状态，避免 220ms 滑入期间及返回会话页时露出正文；切往其他非会话页时再收起抽屉。
      if (resolved !== "settings" && resolved !== "sessions") {
        setMobileDrawerOpen(false);
      }
      onSelectRoute?.(resolved);
    },
    [
      controlledRoute,
      isSessionsActive,
      navigation.desktopRemoteAccess,
      navigation.platform,
      onSelectRoute,
      safeRoute,
      settingsStage.beginEnter,
      settingsStage.settle,
      useMobileBottomNav,
    ],
  );

  // 按 6072e9be6 恢复（LP-0203）：旧位置 assets/harness/features/main-navigation.js:185-189；
  // 设置页返回时切回原来源路由，并登记回焦目标（手机/Android 回焦侧栏底栏设置按钮，桌面回焦目标主导航按钮）。
  const handleSettingsBack = useCallback(() => {
    const resolvedDestination = resolveSafeNavRoute(navigation.platform, settingsFromRef.current, {
      desktopRemoteAccess: navigation.desktopRemoteAccess,
    });
    const destination: MainNavRouteId = resolvedDestination === "settings" ? "sessions" : resolvedDestination;
    pendingSettingsBackFocusRef.current = { mobile: useMobileBottomNav, destination };
    if (typeof settingsProps?.onBack === "function") {
      settingsProps.onBack();
    }
    handleSelectRoute(destination);
  }, [handleSelectRoute, navigation.desktopRemoteAccess, navigation.platform, settingsProps, useMobileBottomNav]);

  const handleToggleSidebar = useCallback(() => {
    if (useSidebarDrawer) {
      if (mobileDrawerOpen) closeMobileDrawer({ focus: false });
      else openMobileDrawer();
    } else {
      setDesktopSidebarOpen(prev => !prev);
    }
  }, [closeMobileDrawer, mobileDrawerOpen, openMobileDrawer, useSidebarDrawer]);

  const handleOpenReaderKind = useCallback(
    (kind: "files" | "changes") => {
      if (!activeScopeKey) return;
      readerStoreHook.getState().openTab({ kind }, activeScopeKey);
    },
    [activeScopeKey, readerStoreHook],
  );

  const readerToggleFocusHandoffUntilRef = useRef(0);

  const handleToggleReader = useCallback(() => {
    toggleWorkspaceReaderPanel({
      isDesktopReaderMode,
      activeScopeKey,
      store: readerStoreHook,
      launcherCapabilities: reader?.launcherCapabilities ?? null,
    });
    // 按 6072e9be6 恢复（LP-0772）：点击显隐开关打开空面板（自动开 launcher）或收起面板时，
    // 开关按钮会在主顶栏/过渡期 pinned/面板顶栏三态间卸载移交；设置覆盖 165ms 推栏过渡的焦点移交时间窗，避免焦点跌回 BODY；
    // 展开已有侧边/子智能体会话标签时不抢焦，交由 SideSessionView 自动聚焦输入框。
    if (isDesktopReaderMode && activeScopeKey) {
      const nextSession = readerStoreHook.getState().sessions[activeScopeKey];
      const activeTab = nextSession?.tabs.find(t => t.id === nextSession.activeTabId) ?? null;
      const openingSessionTab =
        nextSession?.open === true && (activeTab?.kind === "side" || activeTab?.kind === "subagent" || activeTab?.kind === "side-creation");
      readerToggleFocusHandoffUntilRef.current = openingSessionTab ? 0 : Date.now() + 400;
    }
  }, [activeScopeKey, isDesktopReaderMode, reader?.launcherCapabilities, readerStoreHook]);

  // 挂载壳层全局输入仲裁（G-1～G-6 / W-15 / W-19 / UI-008 / 独立窗口标题同步 / F5 拦截 / Ctrl+Alt+S 新建侧边）
  // 切进设置页时会刻意保留 mobileDrawerOpen 以避免滑入与返回会话期间露出正文，
  // 因此仅在会话页激活时才把移动侧栏抽屉视作可被全局返回键关闭的打开状态。
  useShellGlobalInput({
    ...globalInputHooks,
    isSessionsRoute: isSessionsActive,
    mobileSidebarOpen: isSessionsActive && useSidebarDrawer && mobileDrawerOpen,
    closeMobileSidebar: closeMobileDrawer,
    canReturnToSessions: globalInputHooks?.canReturnToSessions ?? !isSessionsActive,
    returnToSessions:
      globalInputHooks?.returnToSessions ??
      (() => {
        // Android MainActivity 在 window 上直接派发 elves-native-back（AT_TARGET 阶段按监听注册顺序触发）：
        // 早挂载的 useShellGlobalInput 先于延迟挂载的 SettingsPage 收到事件，必须优先委托已挂载的 SettingsPage 执行二级 API 子页分层返回与 165ms 右滑退场动画，
        // 仅在设置模块尚未挂载（加载中/错误态）时回退 handleSettingsBack。
        if (safeRoute === "settings") {
          if (settingsBackHandlerRef.current) {
            settingsBackHandlerRef.current();
          } else {
            handleSettingsBack();
          }
          return;
        }
        handleSelectRoute("sessions");
      }),
    isSessionWindow: navigation.isSessionWindow === true,
    sessionTitle: conversationTitle,
    syncMobileHistoryOnBack: useMobileBottomNav || navigation.platform === "android",
  });

  // 侧栏右键「打开方式 >」二级子菜单桥接：若宿主未显式注入按会话加载器，仅在目标会话匹配当前 openIn 绑定会话时安全复用（严禁借用他会话身份）。
  const bridgedLoadThreadOpenInTargets = useMemo(() => {
    if (sidebar.onLoadThreadOpenInTargets) return sidebar.onLoadThreadOpenInTargets;
    const fetchTargets = openIn?.onFetchTargets;
    const boundThreadId = openIn?.thread?.id ?? openIn?.fallbackThreadMeta?.id ?? null;
    if (!fetchTargets || !boundThreadId) return undefined;
    return async (targetThread: { readonly id: string }, signal?: AbortSignal) => {
      if (targetThread.id !== boundThreadId) return [];
      const res = await fetchTargets(signal);
      if (res && typeof res === "object" && "targets" in res) return res.targets;
      return Array.isArray(res) ? res : [];
    };
  }, [openIn?.fallbackThreadMeta?.id, openIn?.onFetchTargets, openIn?.thread?.id, sidebar.onLoadThreadOpenInTargets]);

  const bridgedOpenThreadInTarget = useMemo(() => {
    if (sidebar.onOpenThreadInTarget) return sidebar.onOpenThreadInTarget;
    const openTarget = openIn?.onOpenTarget;
    const boundThreadId = openIn?.thread?.id ?? openIn?.fallbackThreadMeta?.id ?? null;
    if (!openTarget || !boundThreadId) return undefined;
    return async (targetThread: { readonly id: string }, target: Parameters<NonNullable<WorkspaceOpenInState["onOpenTarget"]>>[0]) => {
      if (targetThread.id !== boundThreadId) return;
      await openTarget(target);
    };
  }, [openIn?.fallbackThreadMeta?.id, openIn?.onOpenTarget, openIn?.thread?.id, sidebar.onOpenThreadInTarget]);

  const wrappedSidebarProps = useMemo(
    () => ({
      ...sidebar,
      // 用户要求手机端设置与退出双按钮固定在侧栏抽屉底部（60px + --safe-area-bottom），不在主视口重复渲染。
      showMobileBottomNav: sidebar.showMobileBottomNav ?? useMobileBottomNav,
      drawerMode: useSidebarDrawer,
      isWideViewport: !useSidebarDrawer,
      threadOpenInTargets: sidebar.threadOpenInTargets ?? openIn?.targets,
      onLoadThreadOpenInTargets: bridgedLoadThreadOpenInTargets,
      onOpenThreadInTarget: bridgedOpenThreadInTarget,
      onOpenSettings: () => {
        const reducedMotion = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
        if (useMobileBottomNav && isSessionsActive && !reducedMotion) {
          settingsStage.beginEnter();
        }
        if (sidebar.onOpenSettings) {
          sidebar.onOpenSettings();
        } else {
          handleSelectRoute("settings");
        }
      },
      onLogout: sidebar.onLogout ?? navigation.onLogout,
      loggingOut: sidebar.loggingOut ?? navigation.loggingOut,
      onSelectThread: (thread: Parameters<NonNullable<WorkspaceSidebarProps["onSelectThread"]>>[0]) => {
        setMobileDrawerOpen(false);
        sidebar.onSelectThread?.(thread);
      },
      onNewSession: sidebar.onNewSession
        ? () => {
            setMobileDrawerOpen(false);
            sidebar.onNewSession?.();
          }
        : undefined,
      onNewSessionInProject: sidebar.onNewSessionInProject
        ? (project: Parameters<NonNullable<WorkspaceSidebarProps["onNewSessionInProject"]>>[0]) => {
            setMobileDrawerOpen(false);
            sidebar.onNewSessionInProject?.(project);
          }
        : undefined,
    }),
    [
      bridgedLoadThreadOpenInTargets,
      bridgedOpenThreadInTarget,
      handleSelectRoute,
      isSessionsActive,
      navigation.loggingOut,
      navigation.onLogout,
      openIn?.targets,
      settingsStage.beginEnter,
      sidebar,
      useMobileBottomNav,
      useSidebarDrawer,
    ],
  );

  // 用户要求当前会话存在后台任务时同步更新编辑框强调色发光描边、提示文字前缀与侧栏后台终端图标（shell.js:782）。
  const hasActiveBackgroundTasks = Boolean(sessionTools?.hasActiveBackgroundTasks || (sessionTools?.backgroundTasks?.length ?? 0) > 0);
  // 手机设置覆盖层滑入 / 滑出期间底层会话工作区保持可见（inert），静止后再隐藏。
  const showSessionsStageVisually = isSessionsActive || settingsStage.transition !== null;
  const mobileSettingsOverlay = useMobileBottomNav && safeRoute === "settings";
  // 同一次打开固定组件身份，首次启用实例触发工作区刷新时不能卸载重建设置子页（DeferredPageHost 内部按 cacheKey 保持已加载模块稳定）。
  const showConversationHeader = Boolean(
    reader || conversationTitle || connectionIndicator || openIn || sessionTools || relatedHeader || !navigation.isSessionWindow,
  );
  // 用户要求（2026-12-17 / 2026-12-18 13:04 明确指定按原基线对齐，对照 6072e9be6 shell.js:161,167 与 layout.css:334-336）：
  // 桌面端与手机/窄窗统一在主会话顶栏最左侧渲染 #open-sidebar 汉堡图标（18px menu）控制会话栏收起/展开，
  // 侧栏顶栏右侧仅保留实例筛选、视图切换与搜索 3 枚图标（不再渲染悬浮开关 sidebar-toggle-floater）；独立会话窗口隐藏侧栏开关入口。
  const showHeaderSidebarButton = !navigation.isSessionWindow;

  const syncedReaderScopeRef = useRef<string | null>(activeScopeKey);
  useLayoutEffect(() => {
    syncedReaderScopeRef.current = activeScopeKey;
  }, [activeScopeKey]);
  const isReaderScopeSwitching = syncedReaderScopeRef.current !== activeScopeKey;

  const stageMotionAttrs = computeWorkspaceStageMotionAttrs({
    readerState: readerStoreHook.getState(),
    pushState: panelPushController.getState(),
    activeScopeKey,
    isReaderScopeSwitching,
    isDesktopGrid,
    isDesktopReaderMode,
    isSessionWindow: navigation.isSessionWindow === true,
    maxAvailableWidth: resolvedReaderMaxWidth,
    resizing: false,
  });

  const handleWorkspaceGridTransitionEnd = useCallback(
    (event: TransitionEvent<HTMLDivElement>) => {
      if (!isDesktopGrid || event.target !== event.currentTarget) return;
      if (event.propertyName === "--workspace-reader-track") {
        const right = panelPushController.getSideState("right");
        if (right.isTransitioning && !right.isPreparing) {
          panelPushController.completeTransition("right", right.anchorToken);
        }
      } else if (event.propertyName === "--sidebar-layout-width") {
        const left = panelPushController.getSideState("left");
        if (left.isTransitioning && !left.isPreparing) {
          panelPushController.completeTransition("left", left.anchorToken);
        }
      }
    },
    [isDesktopGrid, panelPushController],
  );

  // 用户要求（UIP-0240 / A27）：--main-nav-width（桌面 52px / 手机 0px）已上提至顶层 [data-slot="elves-workspace-app"] 统一声明，
  // 供会话工作区与设置页（1000px 整窗居中）共同继承，此处不再在兄弟层 .workspace 局部覆写。
  const desktopWorkspaceStyle = useMemo<CSSProperties | undefined>(() => {
    if (!isDesktopGrid) return undefined;
    return {
      "--workspace-reader-width": `${stageMotionAttrs.effectiveReaderWidth}px`,
      "--sidebar-expanded-width": `${sidebarExpandedWidthPx}px`,
    } as CSSProperties;
  }, [isDesktopGrid, sidebarExpandedWidthPx, stageMotionAttrs.effectiveReaderWidth]);

  // 合并会话菜单回调：欢迎页按旧基线 shell.js:164 保持 #open-session-tools 可见，仅在关联会话整页（relatedHeader）隐藏。
  const effectiveSessionTools: WorkspaceSessionToolsState | undefined = useMemo(() => {
    if (relatedHeader) return { ...sessionTools, hidden: true };
    if (!sessionTools && !(reader && activeScopeKey)) return { hidden: false };
    return {
      ...sessionTools,
      hidden: false,
      onOpenFiles: sessionTools?.onOpenFiles ?? (reader && activeScopeKey ? () => handleOpenReaderKind("files") : undefined),
      onOpenChanges: sessionTools?.onOpenChanges ?? (reader && activeScopeKey ? () => handleOpenReaderKind("changes") : undefined),
      onBeforeOpen: () => {
        if (useSidebarDrawer && mobileDrawerOpen) closeMobileDrawer({ focus: false });
        sessionTools?.onBeforeOpen?.();
      },
    };
  }, [activeScopeKey, closeMobileDrawer, handleOpenReaderKind, mobileDrawerOpen, reader, relatedHeader, sessionTools, useSidebarDrawer]);

  const derivedCollectedQuoteCount =
    conversation.collectedQuoteCount ?? reader?.collectedQuoteCount ?? (conversation.quotes?.length ?? 0) + (conversation.inlineQuotes?.length ?? 0);

  // 解构所需回调与 ref，避免常驻闭包捕获整包 conversation（含 items）钉死已淘汰会话堆内存（OPT-052）。
  const {
    onCopySelection: conversationCopySelection,
    onExpandComposerAtBottom: conversationExpandComposerAtBottom,
    composerEditorHandleRef: conversationComposerEditorHandleRef,
  } = conversation;

  const handleQuoteCopySelection = useCallback(
    (text: string, richHtml?: ClipboardHtml) => {
      if (conversationCopySelection) {
        conversationCopySelection(text, richHtml);
      } else if (richHtml) {
        void copyRichContent({ plain: text, html: richHtml });
      } else {
        void copyText(text);
      }
    },
    [conversationCopySelection],
  );

  const handleReturnFromMobileQuoteScreen = useMemo(
    () =>
      createMobileQuoteReturnHandler({
        closeMobileScreens: () => {
          if (reader?.onReturnToConversation) {
            reader.onReturnToConversation();
          } else if (activeScopeKey) {
            readerStoreHook.getState().setPanelOpen(false, activeScopeKey);
          }
        },
        expandComposer: () => {
          conversationExpandComposerAtBottom?.();
        },
        focusComposer: () => {
          conversationComposerEditorHandleRef?.current?.focus?.();
        },
      }),
    [activeScopeKey, conversationComposerEditorHandleRef, conversationExpandComposerAtBottom, reader, readerStoreHook],
  );

  const quoteContextRef = useRef({
    isSessionsActive,
    canQuote: Boolean(conversation.pane.capabilities.canQuote),
    items: conversation.items,
    threadId: conversation.pane.threadId ?? null,
    collectedQuoteCount: derivedCollectedQuoteCount,
    onQuoteNotice: conversation.onQuoteNotice,
    onQuoteMessage: conversation.onQuoteMessage,
    onQuoteFileCode: reader?.onQuoteFileCode,
    onQuoteDiffSelection: reader?.onQuoteDiffSelection,
    platform: navigation.platform,
  });
  quoteContextRef.current = {
    isSessionsActive,
    canQuote: Boolean(conversation.pane.capabilities.canQuote),
    items: conversation.items,
    threadId: conversation.pane.threadId ?? null,
    collectedQuoteCount: derivedCollectedQuoteCount,
    onQuoteNotice: conversation.onQuoteNotice,
    onQuoteMessage: conversation.onQuoteMessage,
    onQuoteFileCode: reader?.onQuoteFileCode,
    onQuoteDiffSelection: reader?.onQuoteDiffSelection,
    platform: navigation.platform,
  };

  const [relatedBackPending, setRelatedBackPending] = useState(false);
  const relatedSessionKey = relatedHeader ? `${relatedHeader.kind}:${conversation.pane.threadId ?? ""}` : "";
  const prevRelatedSessionKeyRef = useRef(relatedSessionKey);
  if (prevRelatedSessionKeyRef.current !== relatedSessionKey) {
    prevRelatedSessionKeyRef.current = relatedSessionKey;
    const skipEnterAnim =
      !relatedHeader ||
      relatedPrepared ||
      initialRelatedPrepared ||
      (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true);
    if (relatedEntered !== skipEnterAnim) {
      setRelatedEntered(skipEnterAnim);
    }
  }

  // 关联整页首次 220ms 右滑入场完成（animationend 或 280ms 兜底）后收敛为 .related-session-entered，
  // 防止后续从设置页/远程会话页切回（.workspace 从 hidden 恢复可见）时再次重播入场滑入动画。
  useEffect(() => {
    if (!relatedHeader || relatedEntered) return;
    const timer = setTimeout(() => setRelatedEntered(true), 280);
    return () => clearTimeout(timer);
  }, [relatedEntered, relatedHeader, relatedSessionKey]);

  const handleConversationAnimationEnd = useCallback(
    (event: AnimationEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget || event.animationName !== "related-session-enter") return;
      if (relatedHeader && !relatedEntered) {
        setRelatedEntered(true);
      }
    },
    [relatedEntered, relatedHeader],
  );

  // 按 6072e9be6 恢复（LP-0681）：旧位置 assets/harness/features/session/related.js:160，进入关联会话整页时收起移动端侧栏抽屉。
  useEffect(() => {
    if (!relatedHeader && initialRelatedPrepared) {
      setInitialRelatedPrepared(false);
    }
    if (relatedHeader && useSidebarDrawer && mobileDrawerOpen) {
      closeMobileDrawer({ focus: false });
    }
  }, [closeMobileDrawer, initialRelatedPrepared, mobileDrawerOpen, relatedHeader, useSidebarDrawer]);

  // 按 6072e9be6 恢复（LP-0726 / LP-0681）：旧位置 assets/harness/features/shell.js:181 与 features/session/related.js:176-185；
  // 关联会话顶栏返回按钮异步期间置 disabled 防连点，异步失败时统一捕获并弹出危险提示；子智能体整页自动推导是否返回挂起的子智能体列表。
  const hasSuspendedSubagentsTab = readerStoreHook(s => selectSuspendedSubagentsTab(s, activeScopeKey, relatedHeader?.kind));
  const effectiveRelatedHeader = useMemo<RelatedSessionHeaderState | null | undefined>(() => {
    if (!relatedHeader) return relatedHeader;
    const returnsToSubagentList = relatedHeader.returnsToSubagentList ?? (relatedHeader.kind === "subagent" && hasSuspendedSubagentsTab);
    const backPending = Boolean(relatedHeader.backPending || relatedBackPending);
    if (!relatedHeader.onBack) {
      return { ...relatedHeader, returnsToSubagentList, backPending };
    }
    const rawOnBack = relatedHeader.onBack;
    return {
      ...relatedHeader,
      returnsToSubagentList,
      backPending,
      onBack: () => {
        if (backPending) return;
        const result = rawOnBack() as unknown;
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          setRelatedBackPending(true);
          return Promise.resolve(result)
            .catch((error: unknown) => {
              const msg = error instanceof Error ? error.message : typeof error === "string" ? error : "返回主会话失败";
              showToast(msg || "返回主会话失败", { variant: "danger" });
            })
            .finally(() => {
              setRelatedBackPending(false);
            });
        }
        return result;
      },
    };
  }, [hasSuspendedSubagentsTab, relatedBackPending, relatedHeader]);

  // 按 6072e9be6 恢复（LP-0830 / LP-0831 / LP-0657）：旧位置 assets/harness/app.js:106；向全局文本右键菜单注入 getQuoteAction 与平台识别。
  const resolveGlobalQuoteAction = useCallback(() => {
    const cur = quoteContextRef.current;
    return createWorkspaceContextMenuQuoteResolver({
      getContainer: () => workspaceStageRef.current,
      isSessionsActive: () => cur.isSessionsActive,
      canQuote: () => cur.canQuote,
      getVisibleItems: () => cur.items ?? [],
      getThreadId: () => cur.threadId,
      getCollectedQuoteCount: () => cur.collectedQuoteCount,
      onNotifyQuoteAdded: cur.onQuoteNotice,
      onQuoteMessage: cur.onQuoteMessage,
      onQuoteFileCode: cur.onQuoteFileCode,
      onQuoteDiffSelection: cur.onQuoteDiffSelection,
    })();
  }, []);
  const resolveContextIsDesktopClient = useCallback(() => quoteContextRef.current.platform === "desktop", []);
  const resolveContextIsAndroidContainer = useCallback(() => quoteContextRef.current.platform === "android", []);

  const sideMenuRender = resolveWorkspaceSideMenuRenderState({
    hasSideSessionMenu: Boolean(sideSessionMenu),
    relatedHeader,
    sideMenuCovered: sideSessionMenu?.covered,
    isMobileMenuMode,
    readerOpen: mobileReaderOpen,
  });

  // 按 6072e9be6 恢复（LP-0168）：关联整页覆盖下层会话菜单时同步置 inert=true，禁止点击与键盘焦点穿透，返回后恢复可交互。
  useEffect(() => {
    if (!sideMenuRender.mountSideSessionMenu || typeof document === "undefined") return;
    const panels = document.querySelectorAll<HTMLElement>('[data-side-session-menu-panel="true"]');
    for (const panel of panels) {
      panel.inert = sideMenuRender.covered;
    }
    return () => {
      if (!sideMenuRender.covered) return;
      for (const panel of document.querySelectorAll<HTMLElement>('[data-side-session-menu-panel="true"]')) {
        panel.inert = false;
      }
    };
  }, [sideMenuRender.covered, sideMenuRender.mountSideSessionMenu]);

  // Windows 已有 36px 原生应用顶栏负责拖动与双击最大化/还原，会话页及标题区禁止触发拖动整个窗口；
  // 仅 macOS Overlay 标题栏桌面客户端保留 data-tauri-drag-region，与 capabilities/macos-window-drag.json 联动。
  const isMacDesktop = navigation.platform === "desktop" && navigation.osPlatform === "macos";
  const macDragRegion = isMacDesktop ? "" : undefined;

  return (
    <div
      ref={appRootRef}
      className={cn("relative flex h-full min-h-0 w-full flex-row overflow-hidden bg-[var(--bg)] text-[var(--text)]", className)}
      data-platform={navigation.osPlatform}
      data-mobile-nav={useMobileBottomNav ? "true" : "false"}
      data-mobile-navigation={useMobileBottomNav ? "true" : "false"}
      data-has-background-tasks={hasActiveBackgroundTasks ? "true" : "false"}
      data-slot="elves-workspace-app"
    >
      {/* W-24 + LP-0831：全工作区挂载自定义文本右键菜单（方案 B），接入 getQuoteAction 与平台分流 */}
      <GlobalTextContextMenu
        isDesktopClient={resolveContextIsDesktopClient}
        isAndroidContainer={resolveContextIsAndroidContainer}
        getQuoteAction={resolveGlobalQuoteAction}
      />

      {/* 非移动端保留固定 52px 左侧主导航；手机网页与 Android 取消整列占位，设置与退出统一归入侧栏抽屉底部 */}
      {!useMobileBottomNav ? (
        <MainNavigation {...navigation} autoSwitchMobile={false} activeRoute={safeRoute} onSelectRoute={handleSelectRoute} className={navigation.className} />
      ) : null}

      {/* macOS 原生桌面壳在设置页与远程会话页顶部提供固定拖拽热区：
          left-[52px] 避开左侧固定主导航（已自带拖拽区），h-7（28px）对齐远程会话页 pt-7 与设置页 pt-8 顶部留白，
          z-[15] 位于滚动内容之上、弹窗/浮层（>=200）之下；仅 macOS Tauri 桌面壳且非会话页渲染，对 Windows / Web / Android 零 DOM 扰动。 */}
      {isMacDesktop && !isSessionsActive ? (
        <div
          aria-hidden="true"
          data-slot="macos-stage-drag-region"
          data-tauri-drag-region=""
          className="fixed top-0 right-0 left-[52px] z-[15] h-7 select-none"
        />
      ) : null}

      {/* 会话工作区层常驻挂载：切往远程会话/设置时仅 hidden + inert 隐藏，严禁卸载草稿与保活 HTML iframe */}
      <div
        ref={workspaceStageRef}
        hidden={!showSessionsStageVisually}
        inert={!isSessionsActive ? true : undefined}
        aria-hidden={!isSessionsActive ? "true" : undefined}
        style={desktopWorkspaceStyle}
        onTransitionEnd={handleWorkspaceGridTransitionEnd}
        className={cn(
          "workspace relative min-h-0 min-w-0 flex-1 overflow-hidden",
          // 按 6072e9be6 恢复（LP-0681）：旧位置 assets/harness/features/session/related.js:156-160，同步关联整页、原地预备与只读子智能体工作区类名。
          Boolean(relatedHeader) && "related-session-view",
          Boolean(relatedHeader) && (relatedPrepared || initialRelatedPrepared) && "related-session-prepared",
          Boolean(relatedHeader) && relatedEntered && "related-session-entered",
          relatedHeader?.kind === "subagent" && "related-session-readonly",
          isDesktopGrid && "workspace-desktop-grid",
          isDesktopGrid && stageMotionAttrs.isLeftVisuallyCollapsed && "sidebar-collapsed",
          stageMotionAttrs.isLeftEntering && "sidebar-entering",
          stageMotionAttrs.isLeftClosing && "sidebar-closing",
          useSidebarDrawer && mobileDrawerOpen && !relatedHeader && "sidebar-open",
          stageMotionAttrs.isRightVisuallyOpen && "workspace-reader-open",
          stageMotionAttrs.isRightEntering && "workspace-reader-entering",
          stageMotionAttrs.isRightClosingActive && "workspace-reader-closing",
          showSessionsStageVisually ? "flex" : "hidden",
        )}
        data-slot="workspace-sessions-stage"
        data-session-window={navigation.isSessionWindow ? "true" : undefined}
        data-sidebar-open={useSidebarDrawer ? (mobileDrawerOpen ? "true" : "false") : desktopSidebarOpen ? "true" : "false"}
        data-reader-open={stageMotionAttrs.dataReaderOpen}
        data-reader-resizing={stageMotionAttrs.dataReaderResizing}
      >
        <WorkspaceStageMotionSync
          stageRef={workspaceStageRef}
          resizingRef={readerResizingRef}
          readerStoreHook={readerStoreHook}
          panelPushController={panelPushController}
          activeScopeKey={activeScopeKey}
          isDesktopGrid={isDesktopGrid}
          isDesktopReaderMode={isDesktopReaderMode}
          isSessionWindow={navigation.isSessionWindow === true}
          maxAvailableWidth={resolvedReaderMaxWidth}
        />
        {useSidebarDrawer ? (
          <div
            role="presentation"
            aria-hidden="true"
            data-slot="mobile-sidebar-backdrop"
            data-open={mobileDrawerOpen ? "true" : "false"}
            onPointerDown={backdropControllerRef.current.onPointerDown}
            onPointerUp={backdropControllerRef.current.onPointerUp}
            onPointerCancel={backdropControllerRef.current.onPointerCancel}
            onClick={backdropControllerRef.current.onClick}
            // 对齐 6072e9be6 layout.css:161：移动端侧栏遮罩统一使用 #0007 半透明黑底。
            className={cn("mobile-sidebar-backdrop fixed inset-y-0 right-0 z-[19] bg-[#0007]", useMobileBottomNav ? "left-0" : "left-[52px]")}
          />
        ) : null}

        {!navigation.isSessionWindow ? (
          <div
            data-slot={useSidebarDrawer ? "mobile-sidebar-drawer" : "desktop-sidebar-column"}
            data-open={useSidebarDrawer && mobileDrawerOpen ? "true" : "false"}
            className={cn(
              // 用户要求 <= 760px 全平台（含窄窗桌面端）切入抽屉模式，宽 w-[min(80vw,320px)] 并接入 motion-shell.css 220ms/165ms 非对称动效；
              // 抽屉覆盖聊天正文与遮罩，开启背景图时由 isolate + var(--bg) 阻隔底层文字并在内部镜像整窗底图；
              // 桌面宽屏使用三列 Grid 第 1 列（--sidebar-layout-width）真实列宽过渡，全程留在文档流内。
              useSidebarDrawer
                ? cn(
                    "mobile-sidebar-drawer fixed inset-y-0 z-[20] isolate flex w-[min(80vw,320px)] overflow-hidden shadow-xl",
                    useMobileBottomNav ? "left-0" : "left-[52px] max-w-[calc(100vw-52px)]",
                  )
                : "flex h-full min-h-0 min-w-0 overflow-hidden",
            )}
          >
            {useSidebarDrawer ? (
              <RemoteBackgroundMirrorLayer
                dataSlot="mobile-sidebar-background"
                className={useMobileBottomNav ? "inset-y-0 left-0 right-auto w-[100vw] max-w-none" : "inset-y-0 left-[-52px] right-auto w-[100vw] max-w-none"}
              />
            ) : null}
            {(() => {
              const SidebarComponent = wrappedSidebarProps.subscribeSessionSidebar ? ConnectedWorkspaceSidebar : WorkspaceSidebar;
              return (
                <SidebarComponent
                  {...wrappedSidebarProps}
                  mobileSettingsButtonRef={mobileSettingsButtonRef}
                  activeRoute={safeRoute}
                  platform={navigation.platform}
                  sidebarOpen={effectiveSidebarOpen}
                  sidebarVisible={effectiveSidebarVisible}
                  panelPushController={useMobileBottomNav ? undefined : panelPushController}
                />
              );
            })()}
          </div>
        ) : null}

        <div
          className="conversation flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          onAnimationEnd={relatedHeader ? handleConversationAnimationEnd : undefined}
        >
          {/* 用户要求（2026-12-20 & 基线 features.css:2237）：手机/Android 关联会话整页覆盖在下层会话菜单（18 层）之上，
              由 workspace-app.css 保留不透明 var(--bg) 与 isolation: isolate 阻隔下层菜单透出，开启背景图片时同步镜像整窗底图。 */}
          {Boolean(relatedHeader) ? (
            <RemoteBackgroundMirrorLayer
              dataSlot="related-session-background"
              className={useMobileBottomNav ? undefined : "inset-y-0 left-[-52px] right-auto w-[100vw] max-w-none"}
            />
          ) : null}
          {showConversationHeader ? (
            // 用户要求（2026-12-24）：会话标题栏（含 #thread-title 与 #thread-path）划词后仅允许复制，禁止「引用到输入框」及划词浮动条；
            // 复用 [data-no-quote="true"] 接入 extractSelectionQuoteCandidate / diffQuoteSelection，不添加 user-select: none 以保留拖选复制。
            <header
              data-slot="workspace-conversation-header"
              data-no-quote="true"
              data-tauri-drag-region={macDragRegion}
              className={cn(
                // 对齐旧基线 layout.css:90,161,334-336,480-489：桌面 52px 最小高度、左 8px（无侧栏按钮的独立窗口 24px）右 24px 留白与 12px 间距。
                // 无背景图态使用 72% sRGB 半透明 --bg；开启背景图态时由 workspace-app.css 切换为 36% 轻度半透明 --bg + 10px 毛玻璃（桌面与手机共用）。
                "conversation-header flex min-h-[calc(52px+var(--safe-area-top,0px))] shrink-0 items-center justify-between gap-3 border-b border-line bg-[color-mix(in_srgb,var(--bg)_72%,transparent)] pt-[calc(6px+var(--safe-area-top,0px))] pr-[calc(24px+var(--safe-area-right,0px))] pb-[6px]",
                showHeaderSidebarButton && !relatedHeader ? "pl-[calc(8px+var(--safe-area-left,0px))]" : "pl-[calc(24px+var(--safe-area-left,0px))]",
                "max-[760px]:min-h-[calc(48px+var(--safe-area-top,0px))] max-[760px]:gap-2 max-[760px]:pt-[calc(3px+var(--safe-area-top,0px))] max-[760px]:pr-[calc(12px+var(--safe-area-right,0px))] max-[760px]:pb-[3px] max-[760px]:pl-[calc(4px+var(--safe-area-left,0px))]",
              )}
            >
              <div data-tauri-drag-region={macDragRegion} className="flex min-w-0 flex-1 items-center gap-3 max-[760px]:gap-2">
                {/* 按 6072e9be6 恢复（LP-0681）：旧位置 assets/harness/features/session/related.js:161-164，关联会话整页隐藏 #open-sidebar 与 #connection-state。 */}
                {showHeaderSidebarButton && !relatedHeader ? (
                  // 按 v0.1.3 基线还原（UIP-0008 / UIP-0011 / UIP-0077，style.css:534-536 & shell.js:327）：
                  // #open-sidebar 常态沿用主前景色 text-fg（桌面与手机共用），展开态无障碍文案为「收起侧边栏」。
                  <Tooltip content={effectiveSidebarVisible ? "收起侧边栏" : "打开侧边栏"}>
                    <Button
                      ref={openSidebarBtnRef}
                      id="open-sidebar"
                      variant="plain"
                      size="sm"
                      iconOnly
                      aria-label={effectiveSidebarVisible ? "收起侧边栏" : "打开侧边栏"}
                      aria-controls="session-sidebar"
                      aria-expanded={effectiveSidebarVisible}
                      data-action="toggle-sidebar"
                      onClick={handleToggleSidebar}
                      className="size-8 min-h-8 min-w-8 shrink-0 border-0 text-fg max-[760px]:size-9 max-[760px]:min-h-9 max-[760px]:min-w-9"
                    >
                      {/* 对齐旧基线 shell.js:167：桌面与移动端统一使用主会话顶栏最左侧 18px menu 汉堡图标控制会话栏收起/展开。 */}
                      <Icon name="menu" size={18} />
                    </Button>
                  </Tooltip>
                ) : null}

                {/* 用户要求移除顶部 CLI 连接按钮，不再创建或按会话类型恢复该入口。（LP-0726 按 6072e9be6 恢复）
                    用户要求（UI-001）：去除会话标题区状态图标（原 #thread-state 圆圈感叹号）；
                    用户要求已选会话顶部显示对应品牌；图标独立于标题文字，新建/欢迎页不残留旧品牌；
                    用户要求新建会话顶部说明按所选实例的本机/WSL 环境动态切换。 */}
                <div
                  data-handover-enter={!creatingConversation && handoverEnteringThreadId ? "true" : undefined}
                  data-tauri-drag-region={macDragRegion}
                  className="thread-heading flex min-w-0 flex-1 flex-col justify-center gap-[5px]"
                >
                  <div data-tauri-drag-region={macDragRegion} className="flex min-w-0 items-center gap-[3px]">
                    {!creatingConversation && conversationBackend ? (
                      // 对齐 6072e9be6 conversation.css:421-422：标题栏品牌图标按 1em 与标题字号联动（PC 14px / Mobile 12px，随 --font-size 缩放）。
                      <span
                        id="thread-backend-icon"
                        data-backend={conversationBackend}
                        data-tauri-drag-region={macDragRegion}
                        className="inline-flex shrink-0 items-center justify-center text-[1rem] leading-none max-[760px]:text-[0.85714rem]"
                      >
                        <InstanceBackendIcon backend={conversationBackend} isWsl={conversationIsWsl} size="1em" />
                      </span>
                    ) : null}
                    <h2
                      id="thread-title"
                      data-tauri-drag-region={macDragRegion}
                      className="m-0 min-w-0 truncate text-[1rem] font-semibold [line-height:normal] text-fg max-[760px]:text-[0.85714rem]"
                    >
                      {conversationTitle || "Elves"}
                    </h2>
                  </div>
                  {conversationSubtitle ? (
                    <span
                      id="thread-path"
                      data-tauri-drag-region={macDragRegion}
                      title={conversationSubtitle}
                      className="truncate text-[0.71429rem] [line-height:normal] text-muted max-[760px]:text-[0.64286rem]"
                    >
                      {conversationSubtitle}
                    </span>
                  ) : null}
                </div>
              </div>

              {/* 用户要求 Open in 位于会话菜单左侧；独立客户端内创建，右侧标签页开关保持原有位置。（LP-0726 按 6072e9be6 恢复） */}
              {/* 顶栏右侧完整基线排列：关联会话附加项 -> 网络延迟探测指示 -> Open in 拆分按钮组 -> 会话菜单 -> 右上角唯一阅读器开关 */}
              <div className="flex shrink-0 items-center gap-3 max-[760px]:gap-2" data-slot="workspace-header-right">
                {effectiveRelatedHeader ? <RelatedSessionHeaderExtras state={effectiveRelatedHeader} /> : null}
                {connectionIndicator && !relatedHeader ? (
                  connectionIndicator.subscribeMainAuxStore ? (
                    <ConnectedConnectionStateButton state={connectionIndicator} />
                  ) : (
                    <ConnectionStateButton state={connectionIndicator} />
                  )
                ) : null}
                {openIn ? <WorkspaceOpenInControl state={openIn} /> : null}
                {sideMenuRender.mountSideSessionMenu && sideSessionMenu
                  ? (() => {
                      const SideMenuComponent = sideSessionMenu.subscribeMainAuxStore ? ConnectedSideSessionMenu : SideSessionMenu;
                      return (
                        <SideMenuComponent
                          {...sideSessionMenu}
                          // 按 6072e9be6 恢复（LP-0168）：旧位置 session-menu.js:1102；关联整页覆盖时保持挂载并透传 covered=true，不销毁父菜单与滚动位置。
                          covered={sideMenuRender.covered}
                          // 按 v0.1.3 基线还原（UIP-0274 / dialog.js:360）：切离会话视图（设置页/远程会话）时同步关闭菜单，避免隐藏锚点后 Portal 错位残留左上角（含手机设置页滑入）。
                          workspaceVisible={isSessionsActive}
                          isMobileLayout={useMobileBottomNav || useSidebarDrawer}
                          triggerClassName={cn(sideSessionMenu.triggerClassName, sideMenuRender.hideTriggerButton && "hidden")}
                          onOpenFiles={sideSessionMenu.onOpenFiles ?? (reader && activeScopeKey ? () => handleOpenReaderKind("files") : undefined)}
                          onOpenChanges={sideSessionMenu.onOpenChanges ?? (reader && activeScopeKey ? () => handleOpenReaderKind("changes") : undefined)}
                          onOpenChange={next => {
                            if (next && useSidebarDrawer && mobileDrawerOpen) closeMobileDrawer({ focus: false });
                            sideSessionMenu.onOpenChange?.(next);
                          }}
                        />
                      );
                    })()
                  : null}
                <ConnectedHeaderSessionToolsTrigger
                  readerStoreHook={readerStoreHook}
                  panelPushController={panelPushController}
                  activeScopeKey={activeScopeKey}
                  isReaderScopeSwitching={isReaderScopeSwitching}
                  hasReader={Boolean(reader)}
                  isDesktopReaderMode={isDesktopReaderMode}
                  state={sideMenuRender.mountSideSessionMenu ? { ...effectiveSessionTools, hidden: true } : effectiveSessionTools}
                  onOpenReaderFiles={reader && activeScopeKey ? () => handleOpenReaderKind("files") : undefined}
                  onOpenReaderChanges={reader && activeScopeKey ? () => handleOpenReaderKind("changes") : undefined}
                  showEmptyTrigger={!relatedHeader}
                  onToggleReader={handleToggleReader}
                />
              </div>
            </header>
          ) : null}

          <ConversationPane
            {...conversation}
            collectedQuoteCount={derivedCollectedQuoteCount}
            onCopySelection={handleQuoteCopySelection}
            onReturnToConversationFromMobileScreen={conversation.onReturnToConversationFromMobileScreen ?? handleReturnFromMobileQuoteScreen}
            scrollAnchorRef={handleConversationScrollAnchorRef}
            className={cn("min-h-0 min-w-0 flex-1", conversation.className)}
          />
        </div>

        {/* T-07 + OPT-025：桌面三列 Grid 第 3 列直接挂载单一 WorkspaceReader，全程留在文档流内与原生垂直滚动条 0px 紧贴 */}
        {reader ? (
          <WorkspaceReader
            {...reader}
            collectedQuoteCount={reader.collectedQuoteCount ?? derivedCollectedQuoteCount}
            onCopySelection={reader.onCopySelection ?? handleQuoteCopySelection}
            onReturnToConversation={handleReturnFromMobileQuoteScreen}
            isMobile={reader.isMobile ?? !isDesktopReaderMode}
            desktopGridManaged={isDesktopGrid && isDesktopReaderMode}
            onResizingChange={handleReaderResizingChange}
            maxAvailableWidth={resolvedReaderMaxWidth}
            isAndroidContainer={reader.isAndroidContainer ?? navigation.platform === "android"}
            isDesktopClient={reader.isDesktopClient ?? navigation.platform === "desktop"}
            panelPushController={panelPushController}
          />
        ) : null}

        {/* OPT-025：右侧标签页推栏过渡期将唯一显隐开关固定钉在窗口右上角（right:24px, top:10px），避免随轨道漂移或出现双按钮 */}
        <ConnectedPinnedReaderToggle
          readerStoreHook={readerStoreHook}
          panelPushController={panelPushController}
          activeScopeKey={activeScopeKey}
          isReaderScopeSwitching={isReaderScopeSwitching}
          hasReader={Boolean(reader)}
          isDesktopReaderMode={isDesktopReaderMode}
          focusHandoffUntilRef={readerToggleFocusHandoffUntilRef}
          onToggleReader={handleToggleReader}
        />
      </div>

      {!isSessionsActive ? (
        <SettingsStage
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg)]"
          data-slot="workspace-feature-stage"
          mobile={mobileSettingsOverlay}
          entering={settingsStage.transition === "entering"}
          onEnterSettled={settingsStage.settle}
        >
          {isMacDesktop ? (
            <div
              aria-hidden="true"
              data-slot="macos-stage-drag-region"
              data-tauri-drag-region=""
              className="fixed top-0 right-0 left-[52px] z-[15] h-7 select-none [-webkit-user-select:none]"
            />
          ) : null}
          {/* 按 6072e9be6 恢复（LP-0408）：旧位置 assets/harness/core/lazy-page.js:130-228；经 DeferredPageHost 承载有限重试上限、错误恢复与加载期返回监听 */}
          {safeRoute === "remote-access" ? (
            <DeferredPageHost
              cacheKey="remote-access"
              loadModule={() => import("../pages/remote-access/index")}
              loadingFallback={<WorkspaceRouteSkeleton />}
              onBack={() => handleSelectRoute("sessions")}
              renderModule={mod => <mod.RemoteAccessPage {...remoteAccessProps} />}
            />
          ) : null}
          {safeRoute === "settings" ? (
            <DeferredPageHost
              cacheKey="settings"
              loadModule={() => import("../pages/settings/index")}
              loadingFallback={<WorkspaceRouteSkeleton />}
              onBack={handleSettingsBack}
              renderModule={mod => (
                <mod.SettingsPage
                  {...settingsProps}
                  // 用户要求手机网页 / Android 设置页顶部保留关闭按钮：与基线 main-navigation.js:288 同口径，复用 useMobileBottomNav 判定。
                  mobileOverlay={settingsProps?.mobileOverlay ?? useMobileBottomNav}
                  onRegisterBackHandler={handler => {
                    settingsBackHandlerRef.current = handler;
                    settingsProps?.onRegisterBackHandler?.(handler);
                  }}
                  onBeforeBack={() => {
                    settingsProps?.onBeforeBack?.();
                    if (mobileSettingsOverlay) settingsStage.beginLeave();
                  }}
                  onBack={handleSettingsBack}
                />
              )}
            />
          ) : null}
        </SettingsStage>
      ) : null}
    </div>
  );
}
