import { Icon, type IconName, cn } from "@elves/ui";
import { type RefObject, type TransitionEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { prefersReducedMotion } from "../../../../../packages/elves-ui/src/lib/motion";
import {
  type ExtractedSelectionQuoteCandidate,
  extractSelectionQuoteCandidate,
  quoteDisplayLabel,
  quoteIconName,
  resolveContextMenuQuoteAction,
} from "./composerFileMentions";
import type { TopQuoteCard } from "./conversationCoreModel";

export { resolveContextMenuQuoteAction };

export interface FloatingSelectionQuotePayload {
  readonly text: string;
  readonly messageId?: string;
  readonly kind: TopQuoteCard["kind"];
  readonly role?: string;
  readonly sourcePath?: string;
  readonly sourceProjectId?: string;
  readonly sourceThreadId?: string;
  readonly lineStart?: number;
  readonly lineEnd?: number;
  readonly language?: string;
  readonly inMobileFullScreen?: boolean;
}

export interface QuoteSelectionToolbarProps {
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly enabled?: boolean;
  readonly isAndroidContainer?: boolean;
  /** 移动端全屏文件/变更页留页连续收集态：当前已收集引用总数与「返回会话」回调 */
  readonly inMobileFullScreen?: boolean;
  readonly collectedQuoteCount?: number;
  readonly onReturnToConversationFromMobileScreen?: () => void;
  readonly onQuoteSelection: (payload: FloatingSelectionQuotePayload) => void;
  readonly onCopySelection?: (text: string) => void;
}

interface FloatingBarPosition {
  readonly left: number;
  readonly top: number;
  readonly candidate: ExtractedSelectionQuoteCandidate;
}

const MOBILE_DEBOUNCE_MS = 220;
// 按 v0.1.3 基线还原（UIP-0163 / style.css:4987-4989）：PC 划词浮动工具条关闭淡出时长 120ms ease。
const DESKTOP_EXIT_MS = 120;

function findActiveToolbarTransition(el: HTMLElement | null): Animation | null {
  if (!el || typeof el.getAnimations !== "function") return null;
  try {
    return (
      el.getAnimations().find(anim => {
        const prop = (anim as CSSTransition).transitionProperty;
        return (prop === "opacity" || prop === "transform") && (anim.playState === "running" || anim.playState === "paused");
      }) ?? null
    );
  } catch {
    return null;
  }
}

function isTouchOrMobileEnvironment(isAndroidContainer: boolean): boolean {
  if (isAndroidContainer) return true;
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  if (window.matchMedia("(hover: none) and (pointer: coarse)").matches) return true;
  if (window.matchMedia("(max-width: 760px)").matches && window.matchMedia("(pointer: coarse)").matches) return true;
  return false;
}

function clearBrowserSelection(): void {
  try {
    window.getSelection?.()?.removeAllRanges?.();
  } catch {
    // 忽略清理选区异常
  }
}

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

function mapQuoteIconName(quote: TopQuoteCard): IconName {
  const raw = quoteIconName({
    kind: quote.kind,
    path: quote.sourcePath,
    fileKind: quote.fileKind,
  });
  if (raw === "folder") return "folderClosed";
  if (raw === "document" || raw === "fileChange") return "file";
  if (raw === "code") return "terminal";
  return "quote";
}

function toPayload(candidate: ExtractedSelectionQuoteCandidate): FloatingSelectionQuotePayload {
  const q = candidate.quote;
  return {
    text: q.text,
    kind: q.kind ?? "message",
    ...(q.sourceMessageId ? { messageId: q.sourceMessageId } : {}),
    ...(q.role ? { role: q.role } : {}),
    ...(q.sourcePath ? { sourcePath: q.sourcePath } : {}),
    ...(q.sourceProjectId ? { sourceProjectId: q.sourceProjectId } : {}),
    ...(q.sourceThreadId ? { sourceThreadId: q.sourceThreadId } : {}),
    ...(q.lineStart ? { lineStart: q.lineStart } : {}),
    ...(q.lineEnd ? { lineEnd: q.lineEnd } : {}),
    ...(q.language ? { language: q.language } : {}),
    inMobileFullScreen: candidate.inMobileFullScreen,
  };
}

// 按 v0.1.3 基线还原（UIP-0163 / features/quotes/toolbar.js & style.css:4987-4989）：
// 管理 PC 划词浮动条的显示、立即收起与 .is-closing 120ms ease（opacity 1→0、translateY 0→4px）退场过渡。
function useDesktopSelectionBarTransition() {
  const [desktopBar, setDesktopBar] = useState<FloatingBarPosition | null>(null);
  const [desktopClosing, setDesktopClosing] = useState(false);
  const desktopToolbarRef = useRef<HTMLDivElement | null>(null);
  const desktopBarRef = useRef<FloatingBarPosition | null>(null);
  const desktopClosingRef = useRef(false);
  const closingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closingSeqRef = useRef(0);

  const cancelClosingTimer = useCallback(() => {
    if (closingTimerRef.current !== null) {
      clearTimeout(closingTimerRef.current);
      closingTimerRef.current = null;
    }
  }, []);

  const hideDesktopBarImmediate = useCallback(() => {
    closingSeqRef.current += 1;
    cancelClosingTimer();
    desktopBarRef.current = null;
    desktopClosingRef.current = false;
    setDesktopClosing(false);
    setDesktopBar(null);
  }, [cancelClosingTimer]);

  const openDesktopBar = useCallback(
    (next: FloatingBarPosition) => {
      closingSeqRef.current += 1;
      cancelClosingTimer();
      desktopClosingRef.current = false;
      desktopBarRef.current = next;
      setDesktopClosing(false);
      setDesktopBar(next);
    },
    [cancelClosingTimer],
  );

  const finishCloseDesktopBar = useCallback(
    (expectedSeq: number) => {
      if (closingSeqRef.current !== expectedSeq) return;
      cancelClosingTimer();
      desktopClosingRef.current = false;
      desktopBarRef.current = null;
      setDesktopClosing(false);
      setDesktopBar(null);
    },
    [cancelClosingTimer],
  );

  const closeDesktopBar = useCallback(() => {
    if (!desktopBarRef.current || desktopClosingRef.current) return;
    if (prefersReducedMotion()) {
      hideDesktopBarImmediate();
      return;
    }
    const seq = closingSeqRef.current + 1;
    closingSeqRef.current = seq;
    cancelClosingTimer();
    desktopClosingRef.current = true;
    setDesktopClosing(true);
    closingTimerRef.current = setTimeout(() => {
      closingTimerRef.current = null;
      if (closingSeqRef.current !== seq) return;
      const activeAnim = findActiveToolbarTransition(desktopToolbarRef.current);
      if (activeAnim?.finished) {
        void activeAnim.finished.then(
          () => finishCloseDesktopBar(seq),
          () => finishCloseDesktopBar(seq),
        );
        return;
      }
      finishCloseDesktopBar(seq);
    }, DESKTOP_EXIT_MS);
  }, [cancelClosingTimer, finishCloseDesktopBar, hideDesktopBarImmediate]);

  const handleDesktopToolbarTransitionEnd = useCallback(
    (event: TransitionEvent<HTMLDivElement>) => {
      if (!desktopClosingRef.current) return;
      if (event.target !== event.currentTarget) return;
      if (event.propertyName !== "opacity" && event.propertyName !== "transform") return;
      finishCloseDesktopBar(closingSeqRef.current);
    },
    [finishCloseDesktopBar],
  );

  useEffect(() => () => cancelClosingTimer(), [cancelClosingTimer]);

  return {
    desktopBar,
    desktopClosing,
    desktopToolbarRef,
    desktopBarRef,
    openDesktopBar,
    closeDesktopBar,
    hideDesktopBarImmediate,
    handleDesktopToolbarTransitionEnd,
  };
}

function DesktopSelectionToolbarView({
  desktopBar,
  desktopClosing,
  desktopToolbarRef,
  onTransitionEnd,
  onQuote,
  onCopy,
}: {
  readonly desktopBar: FloatingBarPosition;
  readonly desktopClosing: boolean;
  readonly desktopToolbarRef: RefObject<HTMLDivElement | null>;
  readonly onTransitionEnd: (event: TransitionEvent<HTMLDivElement>) => void;
  readonly onQuote: (candidate: ExtractedSelectionQuoteCandidate) => void;
  readonly onCopy: (rawText: string) => void;
}) {
  return (
    <div
      ref={desktopToolbarRef}
      role="toolbar"
      aria-label="划词操作"
      data-role="quote-selection-toolbar"
      style={{ left: `${desktopBar.left}px`, top: `${desktopBar.top}px` }}
      onTransitionEnd={onTransitionEnd}
      className={cn(
        "quote-selection-toolbar fixed z-[345] inline-flex items-center gap-0.5 rounded-[10px] border border-line bg-control p-[3px] shadow-[0_8px_24px_rgba(0,0,0,0.14)] select-none",
        desktopClosing && "is-closing",
      )}
    >
      <button
        type="button"
        data-role="quote-selection-quote-btn"
        onPointerDown={event => event.preventDefault()}
        onClick={event => {
          event.preventDefault();
          event.stopPropagation();
          onQuote(desktopBar.candidate);
        }}
        className="quote-toolbar-btn is-primary elves-focus-ring inline-flex min-h-[28px] cursor-pointer items-center gap-[5px] rounded-[7px] border-0 bg-primary-bg px-2.5 text-[length:var(--control-font-size-sm,12px)] font-medium whitespace-nowrap text-primary-fg hover:bg-primary-hover active:bg-primary-active"
      >
        <Icon name="quote" size={14} />
        <span>引用</span>
      </button>

      <button
        type="button"
        data-role="quote-selection-copy-btn"
        onPointerDown={event => event.preventDefault()}
        onClick={event => {
          event.preventDefault();
          event.stopPropagation();
          onCopy(desktopBar.candidate.rawText);
        }}
        className="quote-toolbar-btn elves-focus-ring inline-flex min-h-[28px] cursor-pointer items-center gap-[5px] rounded-[7px] border-0 bg-transparent px-2.5 text-[length:var(--control-font-size-sm,12px)] font-medium whitespace-nowrap text-fg hover:bg-hover"
      >
        <Icon name="copy" size={14} />
        <span>复制</span>
      </button>
    </div>
  );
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
  enabled = true,
  isAndroidContainer = false,
  inMobileFullScreen = false,
  collectedQuoteCount = 0,
  onReturnToConversationFromMobileScreen,
  onQuoteSelection,
  onCopySelection,
}: QuoteSelectionToolbarProps) {
  const {
    desktopBar,
    desktopClosing,
    desktopToolbarRef,
    desktopBarRef,
    openDesktopBar,
    closeDesktopBar,
    hideDesktopBarImmediate,
    handleDesktopToolbarTransitionEnd,
  } = useDesktopSelectionBarTransition();
  const [mobileCandidate, setMobileCandidate] = useState<ExtractedSelectionQuoteCandidate | null>(null);
  const activeCandidateRef = useRef<ExtractedSelectionQuoteCandidate | null>(null);

  const dismissAllSelectionBars = useCallback(() => {
    activeCandidateRef.current = null;
    hideDesktopBarImmediate();
    setMobileCandidate(null);
  }, [hideDesktopBarImmediate]);

  useEffect(() => {
    if (!enabled) dismissAllSelectionBars();
  }, [dismissAllSelectionBars, enabled]);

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
        setMobileCandidate(null);
        closeDesktopBar();
        return;
      }
      if (forTouch || isTouchOrMobileEnvironment(isAndroidContainer)) {
        closeDesktopBar();
        setMobileCandidate(candidate);
        return;
      }
      setMobileCandidate(null);
      const coords = computeDesktopBarCoords(candidate.range, readToolbarSize());
      if (!coords) {
        closeDesktopBar();
        return;
      }
      openDesktopBar({ left: coords.left, top: coords.top, candidate });
    },
    [closeDesktopBar, containerRef, dismissAllSelectionBars, enabled, inMobileFullScreen, isAndroidContainer, openDesktopBar, readToolbarSize],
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
      const payload = toPayload(candidate);
      // 严格顺序：先收起选区浮层 → 清空浏览器旧选区 → 再回调上层入框并回焦，杜绝无光标僵尸焦点态
      dismissAllSelectionBars();
      clearBrowserSelection();
      onQuoteSelection(payload);
    },
    [dismissAllSelectionBars, onQuoteSelection],
  );

  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;
    let desktopTimer: ReturnType<typeof setTimeout> | null = null;
    let mobileTimer: ReturnType<typeof setTimeout> | null = null;
    let scrollRaf = 0;

    const cancelDesktopTimer = () => {
      if (desktopTimer !== null) {
        clearTimeout(desktopTimer);
        desktopTimer = null;
      }
    };
    const cancelMobileTimer = () => {
      if (mobileTimer !== null) {
        clearTimeout(mobileTimer);
        mobileTimer = null;
      }
    };

    const scheduleDesktopRefresh = () => {
      cancelDesktopTimer();
      desktopTimer = setTimeout(() => {
        desktopTimer = null;
        refreshSelection(false);
      }, 0);
    };

    const handlePointerUp = (event: PointerEvent) => {
      if (event.button !== 0 && event.pointerType === "mouse") return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-role='quote-selection-toolbar'], [data-role='quote-mobile-bar'], [data-role='quote-mobile-dock']")) return;
      // 触屏交由 220ms 防抖 selectionchange 统一处理，不干扰系统原生长按选字气泡
      if (event.pointerType === "touch") return;
      scheduleDesktopRefresh();
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-role='quote-selection-toolbar'], [data-role='quote-mobile-bar'], [data-role='quote-mobile-dock']")) return;
      cancelDesktopTimer();
      activeCandidateRef.current = null;
      closeDesktopBar();
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (!event.shiftKey && !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
      queueMicrotask(() => refreshSelection(isTouchOrMobileEnvironment(isAndroidContainer)));
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      cancelDesktopTimer();
      cancelMobileTimer();
      if (activeCandidateRef.current || desktopBarRef.current) {
        activeCandidateRef.current = null;
        setMobileCandidate(null);
        closeDesktopBar();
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
        setMobileCandidate(null);
        closeDesktopBar();
        return;
      }
      if (isTouchOrMobileEnvironment(isAndroidContainer)) {
        cancelMobileTimer();
        mobileTimer = setTimeout(() => {
          mobileTimer = null;
          refreshSelection(true);
        }, MOBILE_DEBOUNCE_MS);
      }
    };

    const scheduleScrollReposition = () => {
      if (!activeCandidateRef.current || isTouchOrMobileEnvironment(isAndroidContainer)) return;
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
    document.addEventListener("keydown", handleKeyDown);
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
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("selectionchange", handleSelectionChange);
      document.removeEventListener("scroll", scheduleScrollReposition, { capture: true });
      window.removeEventListener("resize", scheduleScrollReposition);
    };
  }, [closeDesktopBar, enabled, isAndroidContainer, openDesktopBar, readToolbarSize, refreshSelection]);

  const showMobileDock = Boolean(
    enabled && isTouchOrMobileEnvironment(isAndroidContainer) && inMobileFullScreen && !mobileCandidate && collectedQuoteCount > 0,
  );

  return (
    <>
      {desktopBar ? (
        <DesktopSelectionToolbarView
          desktopBar={desktopBar}
          desktopClosing={desktopClosing}
          desktopToolbarRef={desktopToolbarRef}
          onTransitionEnd={handleDesktopToolbarTransitionEnd}
          onQuote={applyCandidate}
          onCopy={raw => {
            activeCandidateRef.current = null;
            setMobileCandidate(null);
            closeDesktopBar();
            if (onCopySelection) {
              onCopySelection(raw);
            } else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
              void navigator.clipboard.writeText(raw);
            }
          }}
        />
      ) : null}

      {/* D-Quote：手机端全宽吸底操作条（left-3 right-3），避免居中悬浮窄条遮挡底部模型按钮 */}
      {mobileCandidate ? (
        <div
          role="region"
          aria-label="引用所选内容"
          data-role="quote-mobile-bar"
          className={cn(
            "quote-mobile-bar fixed right-3 bottom-[calc(12px+var(--safe-area-bottom,0px))] left-3 z-[345] flex items-center justify-center rounded-[12px] border border-line bg-control px-3 py-2 shadow-[0_10px_28px_rgba(0,0,0,0.18)] select-none",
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
          className="quote-mobile-dock fixed right-3 bottom-[calc(12px+var(--safe-area-bottom,0px))] left-3 z-[340] flex items-center justify-between gap-2.5 rounded-[12px] border border-line bg-control px-3 py-2 text-[length:var(--control-font-size-sm,12px)] text-fg shadow-[0_10px_28px_rgba(0,0,0,0.18)] select-none"
        >
          <span className="quote-mobile-dock-count font-medium text-fg">已引用 {collectedQuoteCount} 处</span>
          <button
            type="button"
            data-role="quote-mobile-dock-back"
            onClick={() => onReturnToConversationFromMobileScreen?.()}
            className="quote-mobile-dock-back elves-focus-ring inline-flex min-h-[32px] cursor-pointer items-center rounded-[8px] border-0 bg-primary-bg px-3 text-[length:var(--control-font-size-sm,12px)] font-medium text-primary-fg hover:bg-primary-hover active:bg-primary-active"
          >
            返回会话
          </button>
        </div>
      ) : null}
    </>
  );
}

export interface MessageQuotesBarProps {
  readonly quotes: readonly TopQuoteCard[];
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly className?: string;
}

/**
 * 渲染已发送消息气泡内的静态紧凑引用胶囊（对齐 features/quotes/render.js:23,617）：
 * - 用户第 3 项拍板：彻底去除展开效果，不允许展开；单条渲染 1 行紧凑微引用条，多条渲染单行紧凑横排微胶囊（单条/多条上限 240px）；
 * - 用户要求（2026-12-08）去除所有引用内容里的来源/角色信息描述（如“AI 回复”“我的消息”）：
 *   带 `sourcePath` 的文件/目录/代码片段/Diff 引用展示 `[语义色图标] + [等宽文件名/行号/位置]`（完整路径放 `title` 与 `aria-label`）；
 *   无路径消息/代码引用直接展示 `[语义色图标] + [单行省略摘录]`，不前置来源描述；
 * - 整块带 `data-no-quote="true"` 禁止递归划词套娃，点击直接跳转定位原内容（无移除按钮、无展开态）。
 */
export function MessageQuotesBar({ quotes, onJumpToQuoteSource, className }: MessageQuotesBarProps) {
  if (quotes.length === 0) return null;
  const isSingle = quotes.length === 1;

  return (
    <div
      data-role="message-quotes-list"
      data-no-quote="true"
      className={cn("message-quotes-bar mb-2 flex flex-wrap items-center gap-1.5 select-none", isSingle ? "is-single" : "is-multi", className)}
    >
      {quotes.map(quote => {
        const displayText = quoteDisplayLabel(quote);
        const hasPath = Boolean(quote.sourcePath);
        const isMono = hasPath || quote.kind === "code";
        const iconName = mapQuoteIconName(quote);
        const ariaSuffix = hasPath && quote.sourcePath && quote.sourcePath !== displayText ? `：${quote.sourcePath}` : "";
        const ariaLabel = `定位引用 ${displayText}${ariaSuffix}`;
        const hoverTitle = hasPath && quote.sourcePath ? quote.sourcePath : displayText;
        const clickable = Boolean(onJumpToQuoteSource && (quote.sourceMessageId || quote.sourcePath));
        const sharedClass = cn(
          isSingle ? "message-quote-line" : "message-quote-chip",
          "inline-flex max-w-[240px] items-center gap-1.5 rounded-[8px] border border-line bg-side px-2 py-1 text-left text-[length:var(--control-font-size-sm,12px)] text-fg-secondary",
          clickable && "elves-focus-ring cursor-pointer hover:bg-hover hover:text-fg",
        );

        const content = (
          <>
            {/* 对齐 6072e9be6 conversation.css:1686：已发送静态引用胶囊图标固定 14px。 */}
            <Icon name={iconName} size={14} className="shrink-0 text-accent-text" />
            {/* 用户要求（2026-12-18 15:30）：已发送静态引用胶囊取消 "..." 省略号，统一复用 .message-quote-label 20px 右侧透明度渐隐（短文案实色）。 */}
            <span
              className={cn(
                "message-quote-label min-w-0 overflow-hidden whitespace-nowrap",
                isMono && "font-mono text-[length:var(--menu-description-font-size,11px)]",
              )}
            >
              {displayText}
            </span>
          </>
        );

        if (clickable) {
          return (
            <button
              key={quote.id}
              type="button"
              data-role="message-quote-card"
              data-quote-kind={quote.kind}
              aria-label={ariaLabel}
              title={hoverTitle}
              onClick={event => {
                event.stopPropagation();
                onJumpToQuoteSource?.(quote);
              }}
              className={sharedClass}
            >
              {content}
            </button>
          );
        }

        return (
          <div key={quote.id} data-role="message-quote-card" data-quote-kind={quote.kind} aria-label={ariaLabel} title={hoverTitle} className={sharedClass}>
            {content}
          </div>
        );
      })}
    </div>
  );
}
