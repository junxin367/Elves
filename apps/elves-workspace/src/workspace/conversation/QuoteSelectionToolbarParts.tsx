import { Icon, cn, showToast } from "@elves/ui";
import { type ClipboardHtml, copyRichContent, copyText, serializeRichSkillSelection } from "@elves/ui/lib/clipboard";
import { type RefObject, type TransitionEvent, useCallback, useEffect, useRef, useState } from "react";
import { prefersReducedMotion } from "../../../../../packages/elves-ui/src/lib/motion";
import type { ExtractedSelectionQuoteCandidate } from "./composerFileMentions";
import type { TopQuoteCard } from "./conversationCoreModel";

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

export interface FloatingBarPosition {
  readonly left: number;
  readonly top: number;
  readonly candidate: ExtractedSelectionQuoteCandidate;
}

// 按 v0.1.3 基线还原（UIP-0163 / style.css:4987-4989）：PC 划词浮动工具条关闭淡出时长 120ms ease。
const DESKTOP_EXIT_MS = 120;

// 用户第 7 项拍板：手机全屏文件/变更页点击「引用」后留在当前页方便连续收集，提供计数与一键返回会话。（LP-0657 按 6072e9be6 恢复）
export function notifyQuoteAdded(options: {
  readonly inMobileFullScreen?: boolean;
  readonly totalCount?: number;
  readonly notify?: (message: string, isError?: boolean) => void;
  readonly expandComposer?: () => void;
}): void {
  if (options.inMobileFullScreen) {
    const total = Number.isSafeInteger(options.totalCount) && (options.totalCount ?? 0) > 0 ? (options.totalCount as number) : 1;
    const emit = options.notify ?? ((message: string, isError?: boolean) => showToast(message, { variant: isError ? "danger" : "default" }));
    emit(`已加入引用（共 ${total} 处）`, false);
  } else {
    options.expandComposer?.();
  }
}

// 按 6072e9be6 恢复（LP-0657 / LP-0848）：旧位置 assets/harness/features/quotes/toolbar.js:239-246；
// 桌面划词浮动条点击「复制」时若当前选区包含完整行内引用/@文件/Skill 芯片，优先写入富文本剪贴板以保证粘贴回编辑框保留标签效果。
export async function executeQuoteToolbarCopy(
  rawText: string,
  options: { readonly onCopySelection?: (text: string, richHtml?: ClipboardHtml) => void | Promise<unknown> } = {},
): Promise<boolean> {
  if (!rawText) return false;
  const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
  const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
  const rich = range && !range.collapsed ? serializeRichSkillSelection(range) : null;
  if (typeof options.onCopySelection === "function") {
    const result = await options.onCopySelection(rich ? rich.plain : rawText, rich?.html);
    return result === undefined ? true : Boolean(result);
  }
  if (rich) {
    return copyRichContent(rich);
  }
  return copyText(rawText);
}

// 必须调用 closeAllMobileScreens 同步关闭文件页与变更页并立即解除主会话 .conversation.inert，
// 随后再展开折叠输入区并聚焦编辑框。（LP-0657 / LP-0848 按 6072e9be6 恢复：旧位置 assets/harness/features/quotes/toolbar.js:151-164）
export function executeMobileQuoteDockReturn(actions: {
  readonly dismissSelectionBars?: () => void;
  readonly clearSelection?: () => void;
  readonly closeMobileScreens?: () => void;
  readonly expandComposer?: () => void;
  readonly focusComposer?: () => void;
}): void {
  actions.dismissSelectionBars?.();
  actions.clearSelection?.();
  actions.closeMobileScreens?.();
  actions.expandComposer?.();
  actions.focusComposer?.();
}

// 按 6072e9be6 恢复（LP-0657）：旧位置 assets/harness/features/quotes/toolbar.js:349-381；
// 接入 protocol/core/overlay-coordinator（kind: "quote-toolbar", escPriority: 18），Esc 单层消费并保留全屏留页收集 dock。
export function createQuoteSelectionOverlayDescriptor(options: {
  readonly id: string;
  readonly ownerPaneId?: string | null;
  readonly isOpen: () => boolean;
  readonly containsPath: (path: ReadonlyArray<EventTarget>) => boolean;
  readonly onEscapeCloseSelectionOnly: () => void;
  readonly onDismissAll: () => void;
}) {
  return {
    id: options.id,
    kind: "quote-toolbar",
    escPriority: 18,
    getOwnerPaneId: () => options.ownerPaneId ?? null,
    isOpen: options.isOpen,
    containsPath: options.containsPath,
    close: (reason?: string, event?: { readonly preventDefault?: () => void; readonly stopPropagation?: () => void }) => {
      if (!options.isOpen()) return false;
      if (reason === "escape" && event) {
        event.preventDefault?.();
        event.stopPropagation?.();
      }
      if (reason === "escape") {
        // Esc / Android 返回键仅取消当前划词选区条并恢复全屏留页收集条（quote-mobile-dock），绝不清除已收集计数与返回入口。（LP-0657 按 6072e9be6 恢复）
        options.onEscapeCloseSelectionOnly();
        return true;
      }
      options.onDismissAll();
      return true;
    },
  };
}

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

export function isTouchOrMobileEnvironment(isAndroidContainer: boolean): boolean {
  if (isAndroidContainer) return true;
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  if (window.matchMedia("(hover: none) and (pointer: coarse)").matches) return true;
  if (window.matchMedia("(max-width: 760px)").matches && window.matchMedia("(pointer: coarse)").matches) return true;
  return false;
}

export function clearBrowserSelection(): void {
  try {
    window.getSelection?.()?.removeAllRanges?.();
  } catch {
    // 忽略清理选区异常
  }
}

export function toSelectionQuotePayload(candidate: ExtractedSelectionQuoteCandidate): FloatingSelectionQuotePayload {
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
export function useDesktopSelectionBarTransition() {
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
    desktopClosingRef,
    openDesktopBar,
    closeDesktopBar,
    hideDesktopBarImmediate,
    handleDesktopToolbarTransitionEnd,
  };
}

export function DesktopSelectionToolbarView({
  desktopBar,
  desktopClosing,
  desktopToolbarRef,
  elevatedLayer = false,
  onTransitionEnd,
  onQuote,
  onCopy,
}: {
  readonly desktopBar: FloatingBarPosition;
  readonly desktopClosing: boolean;
  readonly desktopToolbarRef: RefObject<HTMLDivElement | null>;
  readonly elevatedLayer?: boolean;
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
        "quote-selection-toolbar fixed inline-flex items-center gap-0.5 rounded-[10px] border border-line bg-control p-[3px] shadow-[0_8px_24px_rgba(0,0,0,0.14)] select-none",
        elevatedLayer ? "z-[calc(var(--z-modal,500)+35)]" : "z-[345]",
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

export interface MessageQuotePillClickEventLike {
  readonly stopPropagation: () => void;
  readonly currentTarget?: { readonly closest?: (selector: string) => Element | null } | EventTarget | null;
}

/**
 * 按 6072e9be6 恢复（LP-0656）：旧位置 assets/harness/features/quotes/render.js:653-656
 * 点击已发送静态引用胶囊时始终先阻止事件冒泡；有上层跳转回调时委托上层，否则在最近会话面板中执行 locateQuoteFromConversationPane 默认定位。
 */
export function handleMessageQuotePillClick(
  event: MessageQuotePillClickEventLike,
  quote: TopQuoteCard,
  options: {
    readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
    readonly fallbackLocate?: (quote: TopQuoteCard, hostEl: HTMLElement | null) => unknown;
  } = {},
): Promise<void> | void {
  event.stopPropagation();
  if (options.onJumpToQuoteSource) {
    options.onJumpToQuoteSource(quote);
    return;
  }
  const target = event.currentTarget as { readonly closest?: (selector: string) => Element | null } | null | undefined;
  const hostEl = (typeof target?.closest === "function" ? target.closest('[data-role="conversation-pane"]') : null) as HTMLElement | null;
  if (options.fallbackLocate) {
    const result = options.fallbackLocate(quote, hostEl);
    if (result && typeof (result as Promise<unknown>).then === "function") {
      return (result as Promise<unknown>).then(() => undefined);
    }
    return;
  }
  return import("./StaticUserQuotesBar").then(mod => mod.locateQuoteFromConversationPane(quote, { hostEl, controller: null })).then(() => undefined);
}
