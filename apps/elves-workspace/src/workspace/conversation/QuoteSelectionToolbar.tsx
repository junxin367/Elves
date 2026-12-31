import type { ClipboardHtml } from "@elves/ui/lib/clipboard";
import { Icon, cn, isMobileUiSurface, useDeviceSurface, useOverlayLayer } from "@elves/ui";
import { type RefObject, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { handleOverlayEscape, pathContainsNode, registerOverlay } from "../../protocol/core/overlay-coordinator";
import {
  type ExtractedSelectionQuoteCandidate,
  extractSelectionQuoteCandidate,
  quoteDisplayLabel,
  resolveContextMenuQuoteAction,
} from "./composerFileMentions";
import type { TopQuoteCard } from "./conversationCoreModel";
import {
  DesktopSelectionToolbarView,
  type FloatingBarPosition,
  type FloatingSelectionQuotePayload,
  type MessageQuotePillClickEventLike,
  clearBrowserSelection,
  createQuoteSelectionOverlayDescriptor,
  executeMobileQuoteDockReturn,
  executeQuoteToolbarCopy,
  handleMessageQuotePillClick,
  notifyQuoteAdded,
  toSelectionQuotePayload,
  useDesktopSelectionBarTransition,
} from "./QuoteSelectionToolbarParts";
import { resolveQuoteIconMeta } from "./UserMessageLayers";

export {
  type FloatingSelectionQuotePayload,
  type MessageQuotePillClickEventLike,
  createQuoteSelectionOverlayDescriptor,
  executeMobileQuoteDockReturn,
  executeQuoteToolbarCopy,
  handleMessageQuotePillClick,
  notifyQuoteAdded,
  resolveContextMenuQuoteAction,
};

export interface QuoteSelectionToolbarProps {
  readonly containerRef: RefObject<HTMLElement | null>;
  /** 会话或视图切换键：变化时立即收起残留划词引用条与浏览器选区（对齐 6072e9be6 selection.js:142,266,598）。 */
  readonly sessionKey?: string | null;
  readonly enabled?: boolean;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  /** 移动端全屏文件/变更页留页连续收集态：当前已收集引用总数与「返回会话」回调 */
  readonly inMobileFullScreen?: boolean;
  readonly collectedQuoteCount?: number;
  readonly onReturnToConversationFromMobileScreen?: () => void;
  readonly onQuoteSelection: (payload: FloatingSelectionQuotePayload) => boolean | { readonly ok?: boolean; readonly count?: number } | void;
  readonly onCopySelection?: (text: string, richHtml?: ClipboardHtml) => void;
}

const MOBILE_DEBOUNCE_MS = 220;

/**
 * 计算 PC 划词浮动条坐标（D-Quote：支持传入 `getBoundingClientRect()` 真实测量宽高，首次挂载前以兜底初值入场并在 `useLayoutEffect` 中按真实尺寸精准对齐）。
 */
function computeDesktopBarCoords(
  range: Range,
  measuredSize?: { readonly width: number; readonly height: number } | null,
): { readonly left: number; readonly top: number } | null {
  if (!range || typeof range.getBoundingClientRect !== "function") return null;
  const rects = typeof range.getClientRects === "function" ? [...range.getClientRects()].filter(r => r.width > 0 || r.height > 0) : [];
  const box = range.getBoundingClientRect();
  const firstRect = rects[0] || box;
  const lastRect = rects.at(-1) || box;
  if (!firstRect || (firstRect.width === 0 && firstRect.height === 0 && lastRect.width === 0 && lastRect.height === 0)) {
    return null;
  }
  const vw = window.innerWidth || 1200;
  const vh = window.innerHeight || 800;
  if (lastRect.bottom < 0 || firstRect.top > vh) return null;
  const barWidth = measuredSize && measuredSize.width > 0 ? measuredSize.width : 148;
  const barHeight = measuredSize && measuredSize.height > 0 ? measuredSize.height : 36;
  const margin = 8;
  const centerX = firstRect.left + firstRect.width / 2;
  const left = Math.max(margin, Math.min(vw - margin - barWidth, centerX - barWidth / 2));
  let top = firstRect.top - barHeight - 8;
  // 顶部触顶或压盖顶部栏（约 56px）时自动翻转至选区末行下方 8px
  if (top < 56) {
    top = Math.min(vh - margin - barHeight, lastRect.bottom + 8);
  }
  return { left: Math.round(left), top: Math.round(Math.max(margin, top)) };
}

interface QuoteSelectionListenersOptions {
  readonly enabled: boolean;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly overlayInstanceId: string;
  readonly desktopBarRef: RefObject<FloatingBarPosition | null>;
  readonly desktopClosingRef: RefObject<boolean>;
  readonly desktopToolbarRef: RefObject<HTMLDivElement | null>;
  readonly mobileCandidateRef: RefObject<ExtractedSelectionQuoteCandidate | null>;
  readonly mobileBarRef: RefObject<HTMLDivElement | null>;
  readonly activeCandidateRef: { current: ExtractedSelectionQuoteCandidate | null };
  readonly desktopTimerRef: { current: ReturnType<typeof setTimeout> | null };
  readonly mobileTimerRef: { current: ReturnType<typeof setTimeout> | null };
  readonly lastPointerTypeRef: { current: string | null };
  readonly dismissAllSelectionBars: () => void;
  readonly updateMobileCandidate: (next: ExtractedSelectionQuoteCandidate | null) => void;
  readonly closeDesktopBar: () => void;
  readonly openDesktopBar: (next: FloatingBarPosition) => void;
  readonly readToolbarSize: () => { readonly width: number; readonly height: number } | null;
  readonly refreshSelection: (forTouch: boolean) => void;
}

function useQuoteSelectionListeners({
  enabled,
  isDesktopClient,
  isAndroidContainer,
  overlayInstanceId,
  desktopBarRef,
  desktopClosingRef,
  desktopToolbarRef,
  mobileCandidateRef,
  mobileBarRef,
  activeCandidateRef,
  desktopTimerRef,
  mobileTimerRef,
  lastPointerTypeRef,
  dismissAllSelectionBars,
  updateMobileCandidate,
  closeDesktopBar,
  openDesktopBar,
  readToolbarSize,
  refreshSelection,
}: QuoteSelectionListenersOptions): void {
  // 按 6072e9be6 恢复（LP-0657）：旧位置 assets/harness/features/quotes/toolbar.js:349-381；
  // 注册到 core/overlay-coordinator，支持 Esc / Android 返回键单层消费且仅取消当前划词条、保留全屏留页收集 dock。
  useEffect(() => {
    if (!enabled) return undefined;
    const isToolbarOpen = () => Boolean((desktopBarRef.current && !desktopClosingRef.current) || mobileCandidateRef.current);
    const descriptor = createQuoteSelectionOverlayDescriptor({
      id: `quote-selection-toolbar:${overlayInstanceId}`,
      isOpen: isToolbarOpen,
      containsPath: path =>
        Boolean(
          (desktopBarRef.current && !desktopClosingRef.current && pathContainsNode(path, desktopToolbarRef.current)) ||
            (mobileCandidateRef.current && pathContainsNode(path, mobileBarRef.current)),
        ),
      onEscapeCloseSelectionOnly: () => {
        dismissAllSelectionBars();
        clearBrowserSelection();
      },
      onDismissAll: () => {
        dismissAllSelectionBars();
      },
    });
    return registerOverlay(descriptor);
  }, [desktopBarRef, desktopClosingRef, desktopToolbarRef, dismissAllSelectionBars, enabled, mobileBarRef, mobileCandidateRef, overlayInstanceId]);

  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;
    let scrollRaf = 0;

    const cancelDesktopTimer = () => {
      if (desktopTimerRef.current !== null) {
        clearTimeout(desktopTimerRef.current);
        desktopTimerRef.current = null;
      }
    };
    const cancelMobileTimer = () => {
      if (mobileTimerRef.current !== null) {
        clearTimeout(mobileTimerRef.current);
        mobileTimerRef.current = null;
      }
    };

    const scheduleDesktopRefresh = () => {
      cancelDesktopTimer();
      desktopTimerRef.current = setTimeout(() => {
        desktopTimerRef.current = null;
        refreshSelection(false);
      }, 0);
    };

    const scheduleTouchRefresh = (forMobileSurface: boolean) => {
      cancelMobileTimer();
      mobileTimerRef.current = setTimeout(() => {
        mobileTimerRef.current = null;
        refreshSelection(forMobileSurface);
      }, MOBILE_DEBOUNCE_MS);
    };

    const handlePointerUp = (event: PointerEvent) => {
      if (event.button !== 0 && event.pointerType === "mouse") return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-role='quote-selection-toolbar'], [data-role='quote-mobile-bar'], [data-role='quote-mobile-dock']")) return;
      lastPointerTypeRef.current = event.pointerType || null;
      // 触屏交由 220ms 防抖处理不干扰系统原生长按选字气泡；桌面表面（含 Windows 二合一触屏）走 PC 浮动条，手机表面走吸底条
      if (event.pointerType === "touch") {
        if (!isMobileUiSurface({ isDesktopClient, isAndroidContainer })) {
          scheduleTouchRefresh(false);
        }
        return;
      }
      scheduleDesktopRefresh();
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-role='quote-selection-toolbar'], [data-role='quote-mobile-bar'], [data-role='quote-mobile-dock']")) return;
      lastPointerTypeRef.current = event.pointerType || null;
      cancelDesktopTimer();
      cancelMobileTimer();
      activeCandidateRef.current = null;
      closeDesktopBar();
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (!event.shiftKey && !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
      lastPointerTypeRef.current = null;
      cancelMobileTimer();
      queueMicrotask(() => refreshSelection(isMobileUiSurface({ isDesktopClient, isAndroidContainer })));
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      cancelDesktopTimer();
      cancelMobileTimer();
      // 按 6072e9be6 恢复（LP-0657）：通过 overlay-coordinator 单层消费 Esc（preventDefault + stopPropagation），不穿透关闭外层弹层。
      if (handleOverlayEscape(event, { kinds: ["quote-toolbar"] })) return;
      if (activeCandidateRef.current || desktopBarRef.current || mobileCandidateRef.current) {
        event.preventDefault();
        event.stopPropagation();
        dismissAllSelectionBars();
        clearBrowserSelection();
      }
    };

    const handleSelectionChange = () => {
      const sel = window.getSelection?.();
      const empty =
        !sel ||
        sel.isCollapsed ||
        !String(sel.toString() || "")
          .replace(/\u200b/g, "")
          .trim();
      if (empty) {
        cancelDesktopTimer();
        cancelMobileTimer();
        activeCandidateRef.current = null;
        updateMobileCandidate(null);
        closeDesktopBar();
        return;
      }
      if (isMobileUiSurface({ isDesktopClient, isAndroidContainer })) {
        scheduleTouchRefresh(true);
      } else if (lastPointerTypeRef.current === "touch") {
        // 桌面表面触屏长按或拖动系统选区手柄（无新 pointerup）时经 220ms 防抖弹出 PC 浮动划词条，绝不弹手机吸底条
        scheduleTouchRefresh(false);
      }
    };

    const scheduleScrollReposition = () => {
      if (!activeCandidateRef.current || isMobileUiSurface({ isDesktopClient, isAndroidContainer })) return;
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        const current = activeCandidateRef.current;
        if (!current) {
          closeDesktopBar();
          return;
        }
        const coords = computeDesktopBarCoords(current.range, readToolbarSize());
        if (!coords) closeDesktopBar();
        else openDesktopBar({ left: coords.left, top: coords.top, candidate: current });
      });
    };

    document.addEventListener("pointerup", handlePointerUp);
    document.addEventListener("pointerdown", handlePointerDown, { capture: true });
    document.addEventListener("keyup", handleKeyUp);
    document.addEventListener("keydown", handleKeyDown, { capture: true });
    document.addEventListener("selectionchange", handleSelectionChange);
    document.addEventListener("scroll", scheduleScrollReposition, { capture: true, passive: true });
    window.addEventListener("resize", scheduleScrollReposition, { passive: true });
    return () => {
      cancelDesktopTimer();
      cancelMobileTimer();
      if (scrollRaf) cancelAnimationFrame(scrollRaf);
      document.removeEventListener("pointerup", handlePointerUp);
      document.removeEventListener("pointerdown", handlePointerDown, { capture: true });
      document.removeEventListener("keyup", handleKeyUp);
      document.removeEventListener("keydown", handleKeyDown, { capture: true });
      document.removeEventListener("selectionchange", handleSelectionChange);
      document.removeEventListener("scroll", scheduleScrollReposition, { capture: true });
      window.removeEventListener("resize", scheduleScrollReposition);
    };
  }, [
    activeCandidateRef,
    closeDesktopBar,
    desktopBarRef,
    desktopTimerRef,
    dismissAllSelectionBars,
    enabled,
    isAndroidContainer,
    isDesktopClient,
    lastPointerTypeRef,
    mobileCandidateRef,
    mobileTimerRef,
    openDesktopBar,
    readToolbarSize,
    refreshSelection,
    updateMobileCandidate,
  ]);
}

/**
 * OPT-011 划词引用工具条（D-Quote，PC 实测浮动条 + 触屏/Android 220ms 防抖全宽吸底操作条 + 全屏留页连续收集 dock，
 * 严格对齐 6072e9be6 features/quotes/toolbar.js 与 conversation.css:1701-1720）：
 * - 用户要求（2026-12-08）：引用完成后焦点自动返回编辑区且光标立即可见可用；必须先收起选区浮层并清空原只读区/消息区浏览器选区，
 *   再回调上层执行 addQuote 聚焦编辑框，防止先聚焦再清选区陷入无光标僵尸焦点态；
 * - PC 端使用真实 `getBoundingClientRect()` 测量浮层宽高精准居中定位，并保留 `setTimeout(..., 0)` 防点击折叠闪现与 rAF 滚屏重定位；
 * - 手机/PWA/Android 改回全宽吸底操作条（`left-3 right-3 bottom-[calc(12px+var(--safe-area-bottom,0px))] z-[345]`），不再居中窄药丸遮挡底部 `GPT-5.4` 按钮；
 * - 手机全屏文件/变更页支持留页连续收集（全宽 `quote-mobile-dock` 显示 `已引用 N 处` 与「返回会话」按钮）；划词确认条展示时自动隐藏 dock 防遮挡。
 */
export function QuoteSelectionToolbar({
  containerRef,
  sessionKey,
  enabled = true,
  isDesktopClient,
  isAndroidContainer,
  inMobileFullScreen = false,
  collectedQuoteCount = 0,
  onReturnToConversationFromMobileScreen,
  onQuoteSelection,
  onCopySelection,
}: QuoteSelectionToolbarProps) {
  // 接入单一真源订阅，确保表面形态随宿主与视口变更幂等同步至 :root
  useDeviceSurface({ isDesktopClient, isAndroidContainer });
  const {
    desktopBar,
    desktopClosing,
    desktopToolbarRef,
    desktopBarRef,
    desktopClosingRef,
    openDesktopBar,
    closeDesktopBar,
    hideDesktopBarImmediate,
    handleDesktopToolbarTransitionEnd,
  } = useDesktopSelectionBarTransition();
  const [mobileCandidate, setMobileCandidate] = useState<ExtractedSelectionQuoteCandidate | null>(null);
  const mobileCandidateRef = useRef<ExtractedSelectionQuoteCandidate | null>(null);
  const mobileBarRef = useRef<HTMLDivElement | null>(null);
  const activeCandidateRef = useRef<ExtractedSelectionQuoteCandidate | null>(null);
  const desktopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mobileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastPointerTypeRef = useRef<string | null>(null);
  const overlayInstanceId = useId();

  const updateMobileCandidate = useCallback((next: ExtractedSelectionQuoteCandidate | null) => {
    mobileCandidateRef.current = next;
    setMobileCandidate(next);
  }, []);

  const cancelPendingTimers = useCallback(() => {
    if (desktopTimerRef.current !== null) {
      clearTimeout(desktopTimerRef.current);
      desktopTimerRef.current = null;
    }
    if (mobileTimerRef.current !== null) {
      clearTimeout(mobileTimerRef.current);
      mobileTimerRef.current = null;
    }
  }, []);

  const dismissAllSelectionBars = useCallback(() => {
    cancelPendingTimers();
    lastPointerTypeRef.current = null;
    activeCandidateRef.current = null;
    hideDesktopBarImmediate();
    updateMobileCandidate(null);
  }, [cancelPendingTimers, hideDesktopBarImmediate, updateMobileCandidate]);

  const prevSessionKeyRef = useRef(sessionKey);

  useEffect(() => {
    if (!enabled) dismissAllSelectionBars();
  }, [dismissAllSelectionBars, enabled]);

  // 用户要求切换会话时立即清除底部「引用所选内容」条及桌面浮动选区条（对齐 6072e9be6 selection.js:142,266,598）；
  // 仅在 sessionKey 实际变化时清理，保留全屏留页已收集计数 collectedQuoteCount。
  useEffect(() => {
    if (prevSessionKeyRef.current === sessionKey) return;
    prevSessionKeyRef.current = sessionKey;
    dismissAllSelectionBars();
    clearBrowserSelection();
  }, [dismissAllSelectionBars, sessionKey]);

  const readToolbarSize = useCallback((): { readonly width: number; readonly height: number } | null => {
    const el = desktopToolbarRef.current;
    if (!el || typeof el.getBoundingClientRect !== "function") return null;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 ? { width: rect.width, height: rect.height } : null;
  }, [desktopToolbarRef]);

  const refreshSelection = useCallback(
    (forTouch: boolean) => {
      if (!enabled) {
        dismissAllSelectionBars();
        return;
      }
      const candidate = extractSelectionQuoteCandidate(containerRef.current, { inMobileFullScreen });
      activeCandidateRef.current = candidate;
      if (!candidate) {
        updateMobileCandidate(null);
        closeDesktopBar();
        return;
      }
      if (forTouch || isMobileUiSurface({ isDesktopClient, isAndroidContainer })) {
        closeDesktopBar();
        updateMobileCandidate(candidate);
        return;
      }
      updateMobileCandidate(null);
      const coords = computeDesktopBarCoords(candidate.range, readToolbarSize());
      if (!coords) {
        closeDesktopBar();
        return;
      }
      openDesktopBar({ left: coords.left, top: coords.top, candidate });
    },
    [
      closeDesktopBar,
      containerRef,
      dismissAllSelectionBars,
      enabled,
      inMobileFullScreen,
      isAndroidContainer,
      isDesktopClient,
      openDesktopBar,
      readToolbarSize,
      updateMobileCandidate,
    ],
  );

  // D-Quote：PC 浮动条首次挂载或候选项变化后，用真实 DOM `getBoundingClientRect()` 二次校正位置，消除估算尺寸偏移
  useLayoutEffect(() => {
    if (!desktopBar || desktopClosing) return;
    const measured = readToolbarSize();
    if (!measured) return;
    const next = computeDesktopBarCoords(desktopBar.candidate.range, measured);
    if (!next) return;
    if (Math.abs(next.left - desktopBar.left) >= 1 || Math.abs(next.top - desktopBar.top) >= 1) {
      openDesktopBar({ ...desktopBar, left: next.left, top: next.top });
    }
  }, [desktopBar, desktopClosing, openDesktopBar, readToolbarSize]);

  const applyCandidate = useCallback(
    (candidate: ExtractedSelectionQuoteCandidate) => {
      const payload = toSelectionQuotePayload(candidate);
      // 严格顺序：先收起选区浮层 → 清空浏览器旧选区 → 再回调上层入框并回焦，杜绝无光标僵尸焦点态
      dismissAllSelectionBars();
      clearBrowserSelection();
      const result = onQuoteSelection(payload);
      const succeeded = result !== false && (typeof result !== "object" || result === null || result.ok !== false);
      if (succeeded && payload.inMobileFullScreen) {
        const nextTotal =
          typeof result === "object" && result !== null && typeof result.count === "number" ? result.count : Math.max(1, collectedQuoteCount + 1);
        notifyQuoteAdded({ inMobileFullScreen: true, totalCount: nextTotal });
      }
    },
    [collectedQuoteCount, dismissAllSelectionBars, onQuoteSelection],
  );

  useQuoteSelectionListeners({
    enabled,
    isDesktopClient,
    isAndroidContainer,
    overlayInstanceId,
    desktopBarRef,
    desktopClosingRef,
    desktopToolbarRef,
    mobileCandidateRef,
    mobileBarRef,
    activeCandidateRef,
    desktopTimerRef,
    mobileTimerRef,
    lastPointerTypeRef,
    dismissAllSelectionBars,
    updateMobileCandidate,
    closeDesktopBar,
    openDesktopBar,
    readToolbarSize,
    refreshSelection,
  });

  const { inModal } = useOverlayLayer();
  const elevatedLayer = inModal || inMobileFullScreen;
  // 全屏覆盖阅读器留页连续收集 Dock 与 inMobileFullScreen 统一门控（含桌面客户端 <=760px 窄窗全屏态），且在浮动/吸底划词确认条展示时自动避让防遮挡
  const showMobileDock = Boolean(enabled && inMobileFullScreen && !mobileCandidate && !desktopBar && collectedQuoteCount > 0);

  if (!desktopBar && !mobileCandidate && !showMobileDock) return null;

  const overlay = (
    <>
      {desktopBar ? (
        <DesktopSelectionToolbarView
          desktopBar={desktopBar}
          desktopClosing={desktopClosing}
          desktopToolbarRef={desktopToolbarRef}
          elevatedLayer={elevatedLayer}
          onTransitionEnd={handleDesktopToolbarTransitionEnd}
          onQuote={applyCandidate}
          onCopy={raw => {
            cancelPendingTimers();
            lastPointerTypeRef.current = null;
            activeCandidateRef.current = null;
            updateMobileCandidate(null);
            closeDesktopBar();
            void executeQuoteToolbarCopy(raw, { onCopySelection });
          }}
        />
      ) : null}

      {/* D-Quote：手机端全宽吸底操作条（left-3 right-3），避免居中悬浮窄条遮挡底部模型按钮；处于 MobileScreen/Dialog 模态层内时提层高于 --z-modal(500/501) 防遮挡 */}
      {mobileCandidate ? (
        <div
          ref={mobileBarRef}
          role="region"
          aria-label="引用所选内容"
          data-role="quote-mobile-bar"
          className={cn(
            "quote-mobile-bar fixed right-3 bottom-[calc(12px+var(--safe-area-bottom,0px))] left-3 flex items-center justify-center rounded-[12px] border border-line bg-control px-3 py-2 shadow-[0_10px_28px_rgba(0,0,0,0.18)] select-none",
            elevatedLayer ? "z-[calc(var(--z-modal,500)+35)]" : "z-[345]",
            mobileCandidate.inMobileFullScreen && "in-fullscreen-screen",
          )}
        >
          <button
            type="button"
            data-role="quote-mobile-bar-btn"
            onPointerDown={event => event.preventDefault()}
            onClick={event => {
              event.preventDefault();
              event.stopPropagation();
              applyCandidate(mobileCandidate);
            }}
            className="quote-mobile-bar-btn elves-focus-ring inline-flex min-h-[36px] w-full cursor-pointer items-center justify-center gap-1.5 rounded-[9px] border-0 bg-primary-bg px-3.5 text-[length:var(--control-font-size-md,13px)] font-medium text-primary-fg hover:bg-primary-hover active:bg-primary-active"
          >
            <Icon name="quote" size={15} />
            <span>引用所选内容</span>
          </button>
        </div>
      ) : null}

      {showMobileDock ? (
        <div
          data-role="quote-mobile-dock"
          className={cn(
            "quote-mobile-dock fixed right-3 bottom-[calc(12px+var(--safe-area-bottom,0px))] left-3 flex items-center justify-between gap-2.5 rounded-[12px] border border-line bg-control px-3 py-2 text-[length:var(--control-font-size-sm,12px)] text-fg shadow-[0_10px_28px_rgba(0,0,0,0.18)] select-none",
            elevatedLayer ? "z-[calc(var(--z-modal,500)+30)]" : "z-[340]",
          )}
        >
          <span className="quote-mobile-dock-count font-medium text-fg">已引用 {collectedQuoteCount} 处</span>
          <button
            type="button"
            data-role="quote-mobile-dock-back"
            onClick={() =>
              executeMobileQuoteDockReturn({
                dismissSelectionBars: dismissAllSelectionBars,
                clearSelection: clearBrowserSelection,
                closeMobileScreens: onReturnToConversationFromMobileScreen,
              })
            }
            className="quote-mobile-dock-back elves-focus-ring inline-flex min-h-[32px] cursor-pointer items-center rounded-[8px] border-0 bg-primary-bg px-3 text-[length:var(--control-font-size-sm,12px)] font-medium text-primary-fg hover:bg-primary-hover active:bg-primary-active"
          >
            返回会话
          </button>
        </div>
      ) : null}
    </>
  );

  // 阶段 3.7 [MUST-1]：.workspace-reader-view 启用 contain: strict 会形成 position: fixed 包含块，
  // 浏览器环境统一经 createPortal(..., document.body) 挂出防侧边/子智能体划词条二次偏移与裁切；无 document.body 的假 DOM 单测安全回退原地渲染。
  return typeof document !== "undefined" && document.body ? createPortal(overlay, document.body) : overlay;
}

export interface MessageQuotesBarProps {
  readonly quotes: readonly TopQuoteCard[];
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly fallbackLocate?: (quote: TopQuoteCard, hostEl: HTMLElement | null) => unknown;
  readonly className?: string;
  readonly containerRole?: string;
  readonly pillRole?: string;
}

/**
 * 渲染已发送消息气泡内的静态紧凑引用胶囊（单一真源，供 StaticUserQuotesBar 与 MessageQuotesBar 共用；LP-0305、LP-0655、LP-0656 按 6072e9be6 恢复）：
 * - 用户第 3 项拍板：彻底去除展开效果，不允许展开；单条渲染 .message-quote-line，多条渲染 .message-quote-chip；
 * - 用户要求 2026-12-08：会话中的引用呈现与编辑区 `.quote-pill` 保持视觉与结构一致，单条/多条上限以 6072e9be6 实测 CSS 与单测为准（桌面 200px / 窄屏 <=760px 140px，min-h 28px，rounded 8px），
 *   并去除所有引用内容里的来源/角色信息描述（如“AI 回复”“我的消息”）（LP-0655、LP-0656 按 6072e9be6 恢复）：
 *   带 `sourcePath` / `path` 的文件/目录/代码片段/Diff 引用展示 `[语义色图标] + [等宽文件名/行号/位置]`（完整路径放 `title` 与 `aria-label`）；
 *   无路径消息/代码引用直接展示 `[语义色图标] + [单行摘录]`，`title` 放摘录文本（绝不拼接“来源：摘录”）；
 * - 整块带 `data-no-quote="true"` 禁止递归划词套娃；每条始终渲染可点击 `<button type="button">`（不降级为静态 `<span>`），点击先 `stopPropagation()` 并直接跳转定位原内容（无移除按钮、无展开态）。
 */
export function MessageQuotesBar({
  quotes,
  onJumpToQuoteSource,
  fallbackLocate,
  className,
  containerRole = "message-quotes-list",
  pillRole = "message-quote-card",
}: MessageQuotesBarProps) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const latestClickCtxRef = useRef({ quotes, onJumpToQuoteSource, fallbackLocate });
  latestClickCtxRef.current = { quotes, onJumpToQuoteSource, fallbackLocate };

  // 按 6072e9be6 恢复（LP-0656）：旧位置 assets/harness/features/quotes/render.js:653-656；
  // 在原生 DOM 节点监听 click 并同步 stopPropagation()，防止 React 18 根委派晚于 bar.parentElement 原生冒泡监听触发。
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const onNativeClick = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-quote-index]") : null;
      if (!target || !bar.contains(target)) return;
      const idx = Number(target.dataset.quoteIndex);
      const { quotes: list, onJumpToQuoteSource: onJump, fallbackLocate: fallback } = latestClickCtxRef.current;
      const quote = Number.isInteger(idx) && idx >= 0 ? list[idx] : undefined;
      if (!quote) return;
      void handleMessageQuotePillClick(
        {
          stopPropagation: () => event.stopPropagation(),
          currentTarget: target,
        },
        quote,
        { onJumpToQuoteSource: onJump, fallbackLocate: fallback },
      );
    };
    bar.addEventListener("click", onNativeClick);
    return () => bar.removeEventListener("click", onNativeClick);
  }, []);

  if (quotes.length === 0) return null;
  const isSingle = quotes.length === 1;

  return (
    <div
      ref={barRef}
      data-role={containerRole}
      data-quote-count={quotes.length}
      data-no-quote="true"
      className={cn(
        "message-quotes-bar flex max-w-full items-center gap-1.5 select-none",
        isSingle ? "is-single max-w-[200px] max-[760px]:max-w-[140px]!" : "is-multi flex-wrap justify-end max-w-[520px]",
        className,
      )}
    >
      {quotes.map((quote, index) => {
        const displayText = quoteDisplayLabel(quote);
        const quotePath = quote.sourcePath || (quote as { readonly path?: string }).path || "";
        const hasPath = Boolean(quotePath);
        const isMono = hasPath || quote.kind === "code";
        const iconMeta = resolveQuoteIconMeta(quote);
        const ariaSuffix = hasPath && quotePath !== displayText ? `：${quotePath}` : "";
        const ariaLabel = `定位引用 ${displayText}${ariaSuffix}`;
        const hoverTitle = hasPath ? quotePath : displayText || undefined;
        // 窄屏 <=760px 使用 Tailwind v4 尾置 `!`（max-[760px]:max-w-[140px]!）覆盖未分层 workspace-app.css 的 min(100%, 140px)，保持 140px 上限并输出确定像素 maxWidth。
        const buttonClass = cn(
          isSingle ? "message-quote-line" : "message-quote-chip",
          // 用户要求（2026-12-22）：已发送消息的引用胶囊去除 hover 边框与底色高亮，仅保留手型光标与键盘焦点环。
          "message-quote-pill elves-focus-ring inline-flex min-h-[28px] max-w-[min(100%,200px)] max-[760px]:max-w-[140px]! cursor-pointer items-center gap-1.5 rounded-[8px] border border-line bg-[color-mix(in_srgb,var(--text)_4%,var(--composer-bg,var(--side)))] px-2 py-1 text-left text-[length:var(--control-font-size-sm,12px)] leading-[1.35] text-fg select-none [-webkit-user-select:none]",
        );

        return (
          <button
            key={quote.id}
            type="button"
            data-role={pillRole}
            data-quote-index={index}
            data-kind={quote.kind || "message"}
            data-quote-kind={quote.kind}
            data-quote-role={quote.role || undefined}
            aria-label={ariaLabel}
            title={hoverTitle}
            className={buttonClass}
          >
            {/* 对齐 6072e9be6 conversation.css:1686：已发送静态引用胶囊图标固定 14px。 */}
            <Icon name={iconMeta.name} size={14} className={cn("message-quote-icon shrink-0", iconMeta.colorClass)} />
            {/* 用户要求（2026-12-22）：已发送静态引用胶囊取消 "..." 省略号，统一复用 .message-quote-label 12px → 35% 右侧透明度渐隐（短文案实色）。 */}
            <span className={cn("message-quote-label min-w-0 overflow-hidden whitespace-nowrap font-medium text-fg", isMono && "is-mono font-mono")}>
              {displayText}
            </span>
          </button>
        );
      })}
    </div>
  );
}
