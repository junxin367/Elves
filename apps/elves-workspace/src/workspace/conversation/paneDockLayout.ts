/**
 * 全端会话输入区同构叠层布局判定与几何测量（OPT-042 / 阶段 3.5）。
 *
 * 用户要求（2026-12-24～2026-12-26 确认）：
 * 1. 所有端共用同一套叠层结构（`data-dock-overlay="true"`），输入区叠在正文区上方，输入框增高/收放不改变正文区高度；
 * 2. 电脑端、平板、横屏手机与所有侧边会话锁定编辑框高度（`data-scroll-collapse="locked"`），仅手机竖屏主会话开放滚动收放（`enabled`）；
 * 3. 审批/问答、五种临时横幅、“外部占用”/“已过期”替代卡片，以及锁定端存在附属条时切回上下排列（`data-dock-overlay="false"`），确保零遮挡、零露字；
 * 4. 裁切线固定落在输入卡片底边上方 24px（按实际位置计算，兼容系统安全区与侧边多行统计栏）；
 * 5. 留白按编辑框完整展开高度计算并写入滚动容器自身的 `--composer-dock-reserve`（收放期间留白不变）；
 *    监听 `.composer-area` 必须使用 `border-box` 以捕获安全区变化。
 */

import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { reconcileTranscriptDockChange, writeDockReservePx } from "../../engines/virtual/dockReserve";
import type { ScrollAnchorController } from "../../engines/virtual/scrollAnchor";
import { writeTranscriptScrollTop } from "../../engines/virtual/transcriptScrollWriter";
import { isTouchOnlyShortcutEnvironment } from "../../protocol/composer/composer-rules";
import type { ConversationPaneProps } from "./ConversationPaneParts";
import { resolveCompactionBannerState } from "./transcriptFeaturesModel";
import { resolveComposerInputNaturalHeight } from "./useMobileComposerScroll";

export const COMPOSER_DOCK_CUTLINE_OFFSET_PX = 24;
export const MOBILE_COLLAPSE_BREAKPOINT_QUERY = "(max-width: 760px)";
export const TOUCH_COARSE_MEDIA_QUERY = "(hover: none) and (pointer: coarse)";

export interface PaneDockLayoutInput {
  readonly paneKind: "main" | "side" | "subagent" | string;
  /** 手机/Android 整页通过主面板承载侧边会话（viewKind="side"）时为 true；按 OPT-042 5.5/A8 锁定收放且有附属条时切回上下排列。 */
  readonly isSideThreadView?: boolean;
  readonly isNarrowViewport: boolean;
  readonly isTouchDevice: boolean;
  readonly isDesktopClient: boolean;
  readonly isAndroidContainer: boolean;
  readonly hasThread: boolean;
  readonly creating: boolean;
  readonly editingMessage: boolean;
  readonly editingQueued: boolean;
  readonly hasActiveDock: boolean;
  readonly hasTemporaryBanner: boolean;
  readonly isCardReplaced: boolean;
  readonly hasAuxBars: boolean;
}

export interface PaneDockLayoutResult {
  readonly isPhonePortraitMain: boolean;
  readonly overlay: boolean;
  readonly collapse: boolean;
  readonly dockOverlayAttr: "true" | "false";
  readonly scrollCollapseAttr: "enabled" | "locked";
}

/**
 * 纯函数单源裁决会话面板的叠层与滚动收放模式（方案 5.5、5.6）：
 * - 只有手机竖屏主会话（非桌面客户端、Android 或粗指针无悬停触屏设备、宽度 <= 760px）允许随滚动收放；
 * - 存在审批/问答、五种临时横幅或输入卡片被替换时，所有端切回上下排列；
 * - 存在附属条（排队/定时/目标状态/目标卡）时，手机竖屏主会话保持叠层，其余锁定端切回上下排列。
 */
export function resolvePaneDockLayout(input: PaneDockLayoutInput): PaneDockLayoutResult {
  const isPhonePortraitMain =
    input.paneKind === "main" &&
    input.isSideThreadView !== true &&
    input.isDesktopClient !== true &&
    (input.isAndroidContainer === true || input.isTouchDevice === true) &&
    input.isNarrowViewport === true;

  const overlay =
    input.paneKind !== "subagent" && !input.hasActiveDock && !input.hasTemporaryBanner && !input.isCardReplaced && (isPhonePortraitMain || !input.hasAuxBars);

  const collapse = overlay && isPhonePortraitMain && input.hasThread && !input.creating && !input.editingMessage && !input.editingQueued;

  return {
    isPhonePortraitMain,
    overlay,
    collapse,
    dockOverlayAttr: overlay ? "true" : "false",
    scrollCollapseAttr: collapse ? "enabled" : "locked",
  };
}

export interface PaneDockContentFlags {
  readonly hasComposerContextContent: boolean;
  readonly hasAuxBars: boolean;
  readonly hasTemporaryBanner: boolean;
  readonly isCardReplaced: boolean;
}

/** 单源计算停靠区附属条、五种临时横幅与卡片替换状态，供 ConversationPane 与 ConversationDockStage 共用避免各算一遍（方案 5.8）。 */
export function resolvePaneDockContentFlags(params: {
  readonly props: ConversationPaneProps;
  readonly scheduledCount: number;
  readonly hasGoalBannerSlot: boolean;
}): PaneDockContentFlags {
  const { props, scheduledCount, hasGoalBannerSlot } = params;
  const { pane } = props;
  const queuedCount = props.queuedMessages?.length ?? 0;
  const showRecovery = Boolean(props.queuedEditRecovery);
  // 验收修复（C-P1）：侧边面板顶部独立渲染紧凑目标条且 goalBannerSlot=null，此处必须以 hasGoalBannerSlot 而非 activeGoal 判定底部 .composer-context 显隐；
  // 同时 hasAuxBars 保留 activeGoal（OPT-042 A9/A13），确保 pc/side 存在目标条时按契约切回上下排列（data-dock-overlay="false"）。
  const hasComposerContextContent = queuedCount > 0 || showRecovery || scheduledCount > 0 || hasGoalBannerSlot;
  const hasAuxBars = hasComposerContextContent || Boolean(props.activeGoal);

  const compactionModel = resolveCompactionBannerState(props.compactionState, {
    showInProgressBanner: props.showCompactionInProgressBanner === true,
    isClaude: props.compactionIsClaude ?? pane.backend === "claude",
    nativeCommands: props.compactionNativeCommands,
  });
  const hasTemporaryBanner = Boolean(
    compactionModel.visible ||
      props.claudeGoalNotice ||
      props.goalComposerRecovery?.model ||
      (props.relatedOperationBanners && props.relatedOperationBanners.length > 0) ||
      (props.pendingReceipts && props.pendingReceipts.length > 0) ||
      props.instanceDisabled,
  );
  const isCardReplaced = Boolean(props.externalWriter || props.sideExpiredMode);

  return {
    hasComposerContextContent,
    hasAuxBars,
    hasTemporaryBanner,
    isCardReplaced,
  };
}

function readNarrowViewportMatch(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia(MOBILE_COLLAPSE_BREAKPOINT_QUERY).matches;
  } catch {
    return false;
  }
}

function readViewportMediaKey(): string {
  const narrow = readNarrowViewportMatch() ? "1" : "0";
  const touch = isTouchOnlyShortcutEnvironment() ? "1" : "0";
  return `${narrow}:${touch}`;
}

function subscribeViewportMedia(notify: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const queries = [window.matchMedia(MOBILE_COLLAPSE_BREAKPOINT_QUERY), window.matchMedia(TOUCH_COARSE_MEDIA_QUERY)];
  const onChange = () => notify();
  for (const mq of queries) {
    mq.addEventListener?.("change", onChange);
  }
  window.addEventListener("resize", onChange);
  return () => {
    for (const mq of queries) {
      mq.removeEventListener?.("change", onChange);
    }
    window.removeEventListener("resize", onChange);
  };
}

/** 实时订阅视口 <=760px 与粗指针无悬停特性（方案 5.5 坑点 6：不能只在渲染时读一次，也不能依赖真实应用未传入的 isMobileViewport）。 */
export function usePaneViewportMedia(): { readonly isNarrowViewport: boolean; readonly isTouchDevice: boolean } {
  const key = useSyncExternalStore(subscribeViewportMedia, readViewportMediaKey, () => "0:0");
  return {
    isNarrowViewport: key[0] === "1",
    isTouchDevice: key[2] === "1",
  };
}

const EMPTY_SCHEDULED_ITEMS: NonNullable<ConversationPaneProps["scheduledMessages"]> = Object.freeze([]);
const NOOP_UNSUBSCRIBE = () => {};
const NOOP_SUBSCRIBE = () => NOOP_UNSUBSCRIBE;

function sameScheduledItemsList(
  prev: NonNullable<ConversationPaneProps["scheduledMessages"]>,
  next: NonNullable<ConversationPaneProps["scheduledMessages"]>,
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i] !== next[i]) return false;
  }
  return true;
}

/** 订阅当前会话的定时消息列表，供 ConversationPane（叠层判定）与 ConversationDockStage 共用同一份结果。 */
export function usePaneScheduledMessages(
  explicitItems: ConversationPaneProps["scheduledMessages"],
  controller: ConversationPaneProps["scheduledMessagesController"],
  threadId: string | null | undefined,
  creating: boolean,
): NonNullable<ConversationPaneProps["scheduledMessages"]> {
  const activeCtrl = !creating && controller ? controller : null;
  const cachedRef = useRef<NonNullable<ConversationPaneProps["scheduledMessages"]>>(EMPTY_SCHEDULED_ITEMS);
  const subscribe = useCallback((listener: () => void) => (activeCtrl ? activeCtrl.subscribe(listener) : NOOP_UNSUBSCRIBE), [activeCtrl]);
  const getSnapshot = useCallback(() => {
    if (!activeCtrl) return EMPTY_SCHEDULED_ITEMS;
    const raw = activeCtrl.getItemsForThread(threadId ?? null);
    const next = raw.length === 0 ? EMPTY_SCHEDULED_ITEMS : raw;
    if (sameScheduledItemsList(cachedRef.current, next)) return cachedRef.current;
    cachedRef.current = next;
    return next;
  }, [activeCtrl, threadId]);
  const subscribed = useSyncExternalStore(activeCtrl ? subscribe : NOOP_SUBSCRIBE, getSnapshot, () => EMPTY_SCHEDULED_ITEMS);
  return activeCtrl ? subscribed : (explicitItems ?? EMPTY_SCHEDULED_ITEMS);
}

const lastCutPxByMessagesEl = new WeakMap<HTMLElement, number>();

function resolveActiveScrollContainer(transcriptHostEl: HTMLElement | null): HTMLElement | null {
  if (!transcriptHostEl) return null;
  const activeSlot = transcriptHostEl.querySelector<HTMLElement>('[data-keepalive-active="true"]:not([hidden]) [role="log"]');
  if (activeSlot && activeSlot.clientHeight > 0) return activeSlot;
  const direct = transcriptHostEl.querySelector<HTMLElement>('[role="log"]');
  return direct && direct.clientHeight > 0 ? direct : null;
}

export interface SyncPaneDockOverlayResult {
  readonly cutChanged: boolean;
  readonly reserveChanged: boolean;
  readonly scrollEl: HTMLElement | null;
}

/**
 * 同步正文区底边裁切线（`.messages` `margin-bottom`）与当前可见滚动容器留白（`--composer-dock-reserve`）：
 * - 裁切线 = `Math.round(paneRect.bottom - cardRect.bottom) + 24px`（落在输入卡片底边上方 24px）；
 * - 留白 = `scrollerRect.bottom - areaRect.top + (编辑框完整高 - 当前高) + (6px - 工具栏当前间距)`，收放期间保持不变；
 * - 非叠层时清除内联 `margin-bottom` 并将留白归零；后台隐藏滚动容器（`clientHeight <= 0`）不写入以免写错。
 */
export function syncPaneDockOverlayMetrics(params: {
  readonly paneEl: HTMLElement | null;
  readonly messagesEl: HTMLElement | null;
  readonly dockEl: HTMLElement | null;
  readonly scrollEl?: HTMLElement | null;
  readonly overlay: boolean;
}): SyncPaneDockOverlayResult {
  const { paneEl, messagesEl, dockEl, overlay } = params;
  const scrollEl = params.scrollEl ?? resolveActiveScrollContainer(messagesEl);
  if (!paneEl || !messagesEl) {
    return { cutChanged: false, reserveChanged: false, scrollEl };
  }

  let cutChanged = false;
  if (overlay && dockEl) {
    const cardEl = dockEl.querySelector<HTMLElement>('form.composer, [data-role="prompt-composer"]');
    if (cardEl) {
      const paneRect = paneEl.getBoundingClientRect();
      const cardRect = cardEl.getBoundingClientRect();
      if (paneRect.height > 0 && cardRect.height > 0) {
        const nextCutPx = Math.max(0, Math.round(paneRect.bottom - cardRect.bottom) + COMPOSER_DOCK_CUTLINE_OFFSET_PX);
        const prevCutPx = lastCutPxByMessagesEl.get(messagesEl);
        if (prevCutPx !== nextCutPx) {
          lastCutPxByMessagesEl.set(messagesEl, nextCutPx);
          messagesEl.style.marginBottom = `${nextCutPx}px`;
          cutChanged = true;
        }
      }
    }
  } else {
    const prevCutPx = lastCutPxByMessagesEl.get(messagesEl);
    if (prevCutPx !== undefined || messagesEl.style.marginBottom) {
      lastCutPxByMessagesEl.delete(messagesEl);
      messagesEl.style.marginBottom = "";
      cutChanged = true;
    }
  }

  if (!scrollEl || !scrollEl.isConnected || scrollEl.clientHeight <= 0) {
    return { cutChanged, reserveChanged: false, scrollEl };
  }

  let rawReserve = 0;
  if (overlay && dockEl) {
    const areaEl = dockEl.querySelector<HTMLElement>('[data-role="composer-area"]') ?? dockEl;
    const scrollerRect = scrollEl.getBoundingClientRect();
    const areaRect = areaEl.getBoundingClientRect();
    if (scrollerRect.height > 0 && areaRect.height > 0) {
      const inputEl = areaEl.querySelector<HTMLElement>(".composer-input");
      const editorEl = areaEl.querySelector<HTMLElement>('.prompt-editor, [data-role="prompt-textarea"]');
      const toolbarEl = areaEl.querySelector<HTMLElement>(".composer-toolbar");
      const naturalHeight = resolveComposerInputNaturalHeight(inputEl) || (editorEl?.offsetHeight ?? 0);
      const currentInputHeight = inputEl ? inputEl.getBoundingClientRect().height : naturalHeight;
      const hiddenHeight = inputEl && naturalHeight > 0 ? Math.max(0, naturalHeight - currentInputHeight) : 0;
      const toolbarMarginTop = toolbarEl && typeof getComputedStyle === "function" ? Number.parseFloat(getComputedStyle(toolbarEl).marginTop) || 0 : 6;
      const hiddenGap = hiddenHeight > 0 && toolbarEl ? Math.max(0, 6 - toolbarMarginTop) : 0;
      rawReserve = Math.max(0, scrollerRect.bottom - areaRect.top + hiddenHeight + hiddenGap);
    }
  }
  const reserveChanged = writeDockReservePx(scrollEl, rawReserve);
  return { cutChanged, reserveChanged, scrollEl };
}

export function usePaneDockLayout(params: {
  readonly props: ConversationPaneProps;
  readonly hasActiveDock: boolean;
  readonly hasGoalBannerSlot: boolean;
  readonly isDesktopClient: boolean;
  readonly isAndroidContainer: boolean;
}) {
  const { props, hasActiveDock, hasGoalBannerSlot, isDesktopClient, isAndroidContainer } = params;
  const { pane } = props;
  const resolvedScheduledMessages = usePaneScheduledMessages(
    props.scheduledMessages,
    props.scheduledMessagesController,
    pane.threadId,
    props.creating === true,
  );
  const { isNarrowViewport, isTouchDevice } = usePaneViewportMedia();
  const dockContentFlags = useMemo(
    () =>
      resolvePaneDockContentFlags({
        props,
        scheduledCount: resolvedScheduledMessages.length,
        hasGoalBannerSlot,
      }),
    [hasGoalBannerSlot, props, resolvedScheduledMessages.length],
  );
  const dockLayout = useMemo(
    () =>
      resolvePaneDockLayout({
        paneKind: pane.paneKind,
        isSideThreadView: props.isSideThreadView === true,
        isNarrowViewport,
        isTouchDevice,
        isDesktopClient,
        isAndroidContainer,
        hasThread: Boolean(pane.threadId),
        creating: props.creating === true,
        editingMessage: Boolean(props.editingMessageId),
        editingQueued: props.editingQueued === true,
        hasActiveDock,
        hasTemporaryBanner: dockContentFlags.hasTemporaryBanner,
        isCardReplaced: dockContentFlags.isCardReplaced,
        hasAuxBars: dockContentFlags.hasAuxBars,
      }),
    [
      dockContentFlags.hasAuxBars,
      dockContentFlags.hasTemporaryBanner,
      dockContentFlags.isCardReplaced,
      hasActiveDock,
      isAndroidContainer,
      isDesktopClient,
      isNarrowViewport,
      isTouchDevice,
      pane.paneKind,
      pane.threadId,
      props.creating,
      props.editingMessageId,
      props.editingQueued,
      props.isSideThreadView,
    ],
  );
  return { resolvedScheduledMessages, dockContentFlags, dockLayout };
}

/**
 * 验收修复（Carbon #3）：React commit DOM 阶段早于所有子/父组件 useLayoutEffect，
 * 子组件 VirtualizedTranscript 在保活槽切回或恢复位置时先于父组件触发留白同步，
 * 直接读取已提交到 `<section data-dock-overlay>` 的实时属性可避免读到陈旧 overlayRef 误写 0px 留白截断 scrollTop。
 */
export function resolveCommittedOverlay(
  paneEl: { readonly dataset?: { readonly dockOverlay?: string } } | null | undefined,
  fallbackOverlay: boolean,
): boolean {
  const attr = paneEl?.dataset?.dockOverlay;
  if (attr === "true") return true;
  if (attr === "false") return false;
  return fallbackOverlay;
}

/**
 * 面板级叠层几何同步钩子：
 * - 在 `useLayoutEffect` 与 `.composer-area` `border-box` ResizeObserver 内同步裁切线和留白；
 * - 留白变化且当前处于贴底跟随时，当帧经唯一写入函数 `writeTranscriptScrollTop` 对齐到底部（不新增 `scrollTop` 写入处）；
 * - 暴露 `syncForScrollElement` 回调供 `VirtualizedTranscript` 注册到 `dockReserve.ts`，在恢复位置/贴底写入前先行同步。
 */
export function usePaneDockOverlaySync(params: {
  readonly paneRootRef: React.RefObject<HTMLElement | null>;
  readonly transcriptHostRef: React.RefObject<HTMLDivElement | null>;
  readonly composerDockRef: React.RefObject<HTMLDivElement | null>;
  readonly localScrollAnchorRef: React.RefObject<ScrollAnchorController | null>;
  readonly overlay: boolean;
  readonly dockStageEl: HTMLDivElement | null;
  readonly sessionKey: string;
}) {
  const { paneRootRef, transcriptHostRef, composerDockRef, localScrollAnchorRef, overlay, dockStageEl, sessionKey } = params;
  const overlayRef = useRef(overlay);
  const prevSessionKeyRef = useRef(sessionKey);

  const syncForScrollElement = useCallback(
    (targetScrollEl?: HTMLElement | null) => {
      syncPaneDockOverlayMetrics({
        paneEl: paneRootRef.current,
        messagesEl: transcriptHostRef.current,
        dockEl: composerDockRef.current,
        scrollEl: targetScrollEl ?? undefined,
        overlay: resolveCommittedOverlay(paneRootRef.current, overlayRef.current),
      });
    },
    [composerDockRef, paneRootRef, transcriptHostRef],
  );

  const syncAndReconcileFollow = useCallback(
    (targetScrollEl?: HTMLElement | null, forceReconcile = false) => {
      const res = syncPaneDockOverlayMetrics({
        paneEl: paneRootRef.current,
        messagesEl: transcriptHostRef.current,
        dockEl: composerDockRef.current,
        scrollEl: targetScrollEl ?? undefined,
        overlay: resolveCommittedOverlay(paneRootRef.current, overlayRef.current),
      });
      const scrollEl = res.scrollEl;
      if (!scrollEl || (!forceReconcile && !res.cutChanged && !res.reserveChanged)) return;
      if (reconcileTranscriptDockChange(scrollEl, { cutChanged: res.cutChanged, reserveChanged: res.reserveChanged })) {
        return;
      }
      if (!res.cutChanged && !res.reserveChanged) return;
      const controller = localScrollAnchorRef.current;
      if (!controller) return;
      if (controller.getState().autoFollow) {
        const maxTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
        writeTranscriptScrollTop(scrollEl, maxTop, {
          controller,
          force: true,
          recordLandingWhenUnchanged: true,
          source: "follow",
        });
      } else {
        controller.syncJumpToBottomVisibility({
          scrollTop: scrollEl.scrollTop,
          scrollHeight: scrollEl.scrollHeight,
          clientHeight: scrollEl.clientHeight,
        });
      }
    },
    [composerDockRef, localScrollAnchorRef, paneRootRef, transcriptHostRef],
  );

  useLayoutEffect(() => {
    overlayRef.current = overlay;
    const sessionChanged = prevSessionKeyRef.current !== sessionKey;
    prevSessionKeyRef.current = sessionKey;
    // R35-1：切换 sessionKey 当帧即使草稿同高（!cutChanged && !reserveChanged），也必调 reconcileTranscriptDockChange 防止残留 pendingRestoreRef。
    syncAndReconcileFollow(undefined, sessionChanged);
  }, [overlay, dockStageEl, sessionKey, syncAndReconcileFollow]);

  useLayoutEffect(() => {
    if (!dockStageEl || typeof ResizeObserver === "undefined") return;
    const areaEl = dockStageEl.querySelector<HTMLElement>('[data-role="composer-area"]') ?? dockStageEl;
    const paneEl = paneRootRef.current;
    const observer = new ResizeObserver(() => {
      syncAndReconcileFollow();
    });
    // 方案 5.2 / 坑点 2：必须用 border-box，安卓弹/收键盘改变安全区仅改内边距，默认 content-box 收不到。
    observer.observe(areaEl, { box: "border-box" });
    if (paneEl && paneEl !== areaEl) {
      observer.observe(paneEl, { box: "border-box" });
    }
    return () => observer.disconnect();
  }, [dockStageEl, paneRootRef, syncAndReconcileFollow]);

  return { syncForScrollElement, syncAndReconcileFollow };
}

/**
 * OPT-042 5.5 & 坑点 5：收放归位唯一入口——切会话或从收放切到锁定（弹审批、出横幅、转屏、编辑等）
 * 在同一提交的 useLayoutEffect 瞬时归位并清空三变量。
 */
export function usePaneCollapseReset(params: {
  readonly sessionKey: string;
  readonly collapseEnabled: boolean;
  readonly expand: (options?: { readonly recheckFollow?: boolean; readonly animated?: boolean }) => boolean;
}): void {
  const { sessionKey, collapseEnabled, expand } = params;
  const prevSessionKeyRef = useRef<string>(sessionKey);
  useLayoutEffect(() => {
    const sessionChanged = prevSessionKeyRef.current !== sessionKey;
    prevSessionKeyRef.current = sessionKey;
    if (sessionChanged || !collapseEnabled) {
      expand({ recheckFollow: false, animated: false });
    }
  }, [collapseEnabled, expand, sessionKey]);
}
