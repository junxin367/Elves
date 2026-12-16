import { Icon, type IconName, cn } from "@elves/ui";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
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

function computeDesktopBarCoords(range: Range): { readonly left: number; readonly top: number } | null {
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
  const estimatedWidth = 148;
  const estimatedHeight = 36;
  const margin = 8;
  const centerX = firstRect.left + firstRect.width / 2;
  const left = Math.max(margin, Math.min(vw - margin - estimatedWidth, centerX - estimatedWidth / 2));
  let top = firstRect.top - estimatedHeight - 8;
  // 顶部触顶或压盖顶部栏（约 56px）时自动翻转至选区末行下方 8px
  if (top < 56) {
    top = Math.min(vh - margin - estimatedHeight, lastRect.bottom + 8);
  }
  return { left: Math.round(left), top: Math.round(Math.max(margin, top)) };
}

function mapQuoteIconName(quote: TopQuoteCard): IconName {
  const raw = quoteIconName({
    kind: quote.kind,
    path: quote.sourcePath,
    fileKind: quote.fileKind,
  });
  if (raw === "folder") return "folder";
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

/**
 * OPT-011 划词引用工具条（PC 浮动条 + 触屏/Android 220ms 防抖固定底栏 + 全屏留页连续收集 dock，
 * 严格对齐 features/quotes/toolbar.js）：
 * - 用户要求（2026-12-08）：引用完成后焦点自动返回编辑区且光标立即可见可用；必须先收起选区浮层并清空原只读区/消息区浏览器选区，
 *   再回调上层执行 addQuote 聚焦编辑框，防止先聚焦再清选区陷入无光标僵尸焦点态；
 * - PC 端使用 `setTimeout(..., 0)` 等待点击选区内部默认折叠落地后再判读选区，支持 `keyup` 键盘划词、滚屏 `requestAnimationFrame` 重定位与 `Escape` 关闭；
 * - 手机/PWA/Android 绝不挂载 PC 浮动条、绝不屏蔽系统原生长按选字与复制气泡；经 220ms 防抖 `selectionchange` 展示脱离文档流 `fixed z-[360]` 吸底条；
 * - 手机全屏文件/变更页支持留页连续收集（`quote-mobile-dock` 显示 `已引用 N 处` 与「返回会话」按钮）；划词确认条展示时自动隐藏 dock 防遮挡。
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
  const [desktopBar, setDesktopBar] = useState<FloatingBarPosition | null>(null);
  const [mobileCandidate, setMobileCandidate] = useState<ExtractedSelectionQuoteCandidate | null>(null);
  const activeCandidateRef = useRef<ExtractedSelectionQuoteCandidate | null>(null);

  const dismissAllSelectionBars = useCallback(() => {
    activeCandidateRef.current = null;
    setDesktopBar(null);
    setMobileCandidate(null);
  }, []);

  const refreshSelection = useCallback(
    (forTouch: boolean) => {
      if (!enabled) {
        dismissAllSelectionBars();
        return;
      }
      const candidate = extractSelectionQuoteCandidate(containerRef.current, { inMobileFullScreen });
      activeCandidateRef.current = candidate;
      if (!candidate) {
        setDesktopBar(null);
        setMobileCandidate(null);
        return;
      }
      if (forTouch || isTouchOrMobileEnvironment(isAndroidContainer)) {
        setDesktopBar(null);
        setMobileCandidate(candidate);
        return;
      }
      setMobileCandidate(null);
      const coords = computeDesktopBarCoords(candidate.range);
      if (!coords) {
        setDesktopBar(null);
        return;
      }
      setDesktopBar({ left: coords.left, top: coords.top, candidate });
    },
    [containerRef, dismissAllSelectionBars, enabled, inMobileFullScreen, isAndroidContainer],
  );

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
      setDesktopBar(null);
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (!event.shiftKey && !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
      queueMicrotask(() => refreshSelection(isTouchOrMobileEnvironment(isAndroidContainer)));
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      cancelDesktopTimer();
      cancelMobileTimer();
      if (activeCandidateRef.current) {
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
        dismissAllSelectionBars();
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
          setDesktopBar(null);
          return;
        }
        const coords = computeDesktopBarCoords(current.range);
        if (!coords) setDesktopBar(null);
        else setDesktopBar({ left: coords.left, top: coords.top, candidate: current });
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
  }, [dismissAllSelectionBars, enabled, isAndroidContainer, refreshSelection]);

  const showMobileDock = Boolean(
    enabled && isTouchOrMobileEnvironment(isAndroidContainer) && inMobileFullScreen && !mobileCandidate && collectedQuoteCount > 0,
  );

  return (
    <>
      {desktopBar ? (
        <div
          role="toolbar"
          aria-label="划词操作"
          data-role="quote-selection-toolbar"
          style={{ left: `${desktopBar.left}px`, top: `${desktopBar.top}px` }}
          className="quote-selection-toolbar fixed z-[360] inline-flex items-center gap-1 rounded-[8px] border border-line bg-bg p-1 shadow-md select-none"
        >
          <button
            type="button"
            data-role="quote-selection-quote-btn"
            onPointerDown={event => event.preventDefault()}
            onClick={event => {
              event.preventDefault();
              event.stopPropagation();
              applyCandidate(desktopBar.candidate);
            }}
            className="elves-focus-ring inline-flex h-7 cursor-pointer items-center gap-1 rounded-[6px] border-0 bg-primary-bg px-2 text-[length:var(--control-font-size-sm,12px)] font-medium text-primary-fg hover:bg-primary-hover active:bg-primary-active"
          >
            <Icon name="quote" size={12} />
            <span>引用</span>
          </button>

          <button
            type="button"
            data-role="quote-selection-copy-btn"
            onPointerDown={event => event.preventDefault()}
            onClick={event => {
              event.preventDefault();
              event.stopPropagation();
              const raw = desktopBar.candidate.rawText;
              dismissAllSelectionBars();
              if (onCopySelection) {
                onCopySelection(raw);
              } else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
                void navigator.clipboard.writeText(raw);
              }
            }}
            className="elves-focus-ring inline-flex h-7 cursor-pointer items-center gap-1 rounded-[6px] border-0 bg-transparent px-2 text-[length:var(--control-font-size-sm,12px)] text-fg hover:bg-hover"
          >
            <Icon name="copy" size={12} />
            <span>复制</span>
          </button>
        </div>
      ) : null}

      {mobileCandidate ? (
        <div
          role="region"
          aria-label="引用所选内容"
          data-role="quote-mobile-bar"
          className={cn(
            "quote-mobile-bar fixed bottom-3 left-1/2 z-[360] -translate-x-1/2 rounded-full border border-line bg-bg p-1 shadow-lg select-none",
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
            className="elves-focus-ring inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border-0 bg-primary-bg px-3.5 text-[length:var(--control-font-size-sm,12px)] font-medium text-primary-fg"
          >
            <Icon name="quote" size={13} />
            <span>引用所选内容</span>
          </button>
        </div>
      ) : null}

      {showMobileDock ? (
        <div
          data-role="quote-mobile-dock"
          className="quote-mobile-dock fixed bottom-3 left-1/2 z-[360] inline-flex -translate-x-1/2 items-center gap-2 rounded-full border border-line bg-bg px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-fg shadow-lg select-none"
        >
          <span>已引用 {collectedQuoteCount} 处</span>
          <button
            type="button"
            data-role="quote-mobile-dock-back"
            onClick={() => onReturnToConversationFromMobileScreen?.()}
            className="elves-focus-ring inline-flex h-7 cursor-pointer items-center rounded-full border-0 bg-primary-bg px-2.5 text-[length:var(--control-font-size-sm,12px)] font-medium text-primary-fg"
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
            <Icon name={iconName} size={12} className="shrink-0 text-accent-text" />
            <span className={cn("min-w-0 truncate", isMono && "font-mono text-[length:var(--menu-description-font-size,11px)]")}>{displayText}</span>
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
