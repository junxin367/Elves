import { type ContextMenuItem, type ContextMenuPoint, showToast } from "@elves/ui";
import { type KeyboardEvent, type MouseEvent, type PointerEvent, type RefObject, useCallback, useRef, useState } from "react";
import { type RemoteVideoAssetLike, createInlineChipSvgIcon } from "../../engines/markdown";
import { getTranscriptScrollAnchorController } from "../../engines/panel/offscreenFreeze";
import { type ScrollAnchorController, readDockReservePx, scrollTranscriptElementIntoView } from "../../engines/virtual";
import { useReaderStore } from "../reader/readerStore";
import type { ConversationPaneIdentity, InlineQuoteChip, TopQuoteCard, TranscriptItem, transitionApprovalDockMode } from "./conversationModel";
import type { MessageQuoteSelectionPayload, VideoPreviewTarget } from "./conversationPaneTypes";
import { type FloatingSelectionQuotePayload, MessageQuotesBar } from "./QuoteSelectionToolbar";
import { type ExtendedTranscriptItem, evaluateMessageContextMenuEvent, resolveMarkdownVideoTarget } from "./UserMessageLayers";

export interface LocateQuoteDomElement {
  readonly tagName?: string;
  open?: boolean;
  scrollTop?: number;
  readonly scrollHeight?: number;
  readonly clientHeight?: number;
  readonly parentElement?: LocateQuoteDomElement | null;
  readonly offsetWidth?: number;
  readonly dataset?: Record<string, string | undefined>;
  readonly classList?: {
    add?: (...tokens: string[]) => void;
    remove?: (...tokens: string[]) => void;
  };
  readonly contains?: (node: unknown) => boolean;
  readonly querySelector?: (selector: string) => LocateQuoteDomElement | null;
  readonly querySelectorAll?: (selector: string) => Iterable<LocateQuoteDomElement>;
  readonly getBoundingClientRect?: () => { readonly top: number; readonly height: number };
}

export interface LocateQuotePaneLike {
  readonly threadId?: string | null;
  readonly visible?: boolean;
  readonly disposed?: boolean;
  readonly container?: LocateQuoteDomElement | null;
  readonly controller?: ScrollAnchorController | null;
  readonly isVisible?: () => boolean;
  readonly hasActivityForItem?: (messageId: string) => boolean;
  readonly revealActivityItem?: (messageId: string, existingEl?: LocateQuoteDomElement | null) => boolean;
  readonly scrollToItem?: (messageId: string) => boolean | Promise<boolean>;
  readonly onBeforeLocateScroll?: (info: { readonly targetEl: LocateQuoteDomElement; readonly container: LocateQuoteDomElement }) => void;
}

export interface LocateQuoteTargetInput extends Omit<Partial<TopQuoteCard>, "section"> {
  readonly path?: string;
  readonly section?: string;
  readonly repository?: string;
}

export interface LocateQuoteTargetOptions {
  readonly pane?: LocateQuotePaneLike | null;
  readonly mainPane?: LocateQuotePaneLike | null;
  readonly getPanesForThread?: (threadId: string) => readonly LocateQuotePaneLike[];
  readonly activateThreadTab?: (threadId: string) => boolean | void;
  readonly openChange?: (
    path: string,
    options: { readonly section?: string; readonly repository?: string; readonly line?: number; readonly projectId?: string | null },
  ) => boolean | Promise<boolean>;
  readonly openFile?: (
    path: string,
    line?: number,
    options?: { readonly threadId?: string | null; readonly projectId?: string | null },
  ) => void | Promise<void>;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}

const INLINE_QUOTE_CLICK_MAX_MOVE_PX = 6;

interface InlineQuoteNodeLike {
  readonly dataset?: Record<string, string | undefined>;
  readonly classList?: { contains?: (cls: string) => boolean };
  tabIndex?: number;
  title?: string;
  readonly setAttribute?: (k: string, v: string) => void;
  readonly querySelectorAll?: (
    sel: string,
  ) => Iterable<{ readonly dataset?: Record<string, string | undefined>; remove?: () => void; replaceWith?: (node: unknown) => void }>;
  readonly prepend?: (node: unknown) => void;
}

function createInlineQuoteIconNode(kind: string): unknown {
  const iconKind = kind === "code" ? "code" : "quote";
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    return createInlineChipSvgIcon(iconKind, "inline-quote-icon", ["quoteIcon", iconKind]);
  }
  return {
    nodeType: 1,
    tagName: "SPAN",
    dataset: { quoteIcon: iconKind, chipIconSpec: "1.6" },
    children: [],
    classList: { contains: (c: string) => c === "inline-quote-icon" },
  };
}

/**
 * 用户要求（2026-12-09）：已发送用户消息中的行内短引用芯片与编辑区保持同款视觉，
 * 前置 14×14px 语义图标并支持点击或键盘 Enter/Space 跳转定位原消息（含 6px 位移与划词选区防误触守卫）。（LP-0305 按 6072e9be6 恢复）
 */
export function enhanceInlineQuoteElements(
  container: { readonly querySelectorAll?: (sel: string) => Iterable<InlineQuoteNodeLike> } | null | undefined,
  inlineQuotes: readonly InlineQuoteChip[] | undefined,
): void {
  if (!container?.querySelectorAll || !inlineQuotes?.length) return;
  for (const node of container.querySelectorAll(".message-inline-quote[data-inline-quote-index]")) {
    const idx = Number(node.dataset?.inlineQuoteIndex);
    const quote = Number.isInteger(idx) && idx >= 0 ? inlineQuotes[idx] : null;
    if (!quote) continue;
    const kind = quote.kind === "code" ? "code" : "message";
    const text = (typeof quote.text === "string" && quote.text.trim()) || "";
    if (node.dataset) {
      node.dataset.kind = kind;
      if (quote.role) node.dataset.role = quote.role;
      if (text) node.dataset.inlineQuoteText = text;
      if (quote.sourceMessageId) node.dataset.inlineQuoteSourceMessageId = quote.sourceMessageId;
      if (quote.sourceThreadId) node.dataset.inlineQuoteSourceThreadId = quote.sourceThreadId;
      if (quote.language) node.dataset.inlineQuoteLanguage = quote.language;
    }
    node.setAttribute?.("role", "button");
    node.tabIndex = 0;
    node.setAttribute?.("aria-label", `定位引用 ${text || "内容"}`);
    if (text) node.title = text;

    const existingIcons = [...(node.querySelectorAll?.(".inline-quote-icon") || [])];
    const primaryIcon = existingIcons[0] ?? null;
    for (let i = 1; i < existingIcons.length; i += 1) existingIcons[i]?.remove?.();
    if (!primaryIcon) {
      node.prepend?.(createInlineQuoteIconNode(kind));
    } else if (primaryIcon.dataset?.quoteIcon !== kind || primaryIcon.dataset?.chipIconSpec !== "1.6") {
      primaryIcon.replaceWith?.(createInlineQuoteIconNode(kind));
    }
  }
}

/**
 * 按 6072e9be6 恢复（LP-0305）：旧位置 assets/harness/features/messages/media.js:738-748
 * 校验气泡内 .message-inline-quote 点击/键盘激活条件（位移 <= 6px 且无非折叠选区），返回对应的 TopQuoteCard。
 */
export function resolveInlineQuoteActivation(
  chipEl: { readonly dataset?: Record<string, string | undefined> } | null | undefined,
  inlineQuotes: readonly InlineQuoteChip[] | undefined,
  guard: { readonly movedPx?: number; readonly hasSelection?: boolean } = {},
): TopQuoteCard | null {
  if (!chipEl || !inlineQuotes?.length) return null;
  if (typeof guard.movedPx === "number" && guard.movedPx > INLINE_QUOTE_CLICK_MAX_MOVE_PX) return null;
  if (guard.hasSelection) return null;
  const idx = Number(chipEl.dataset?.inlineQuoteIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx >= inlineQuotes.length) return null;
  const quote = inlineQuotes[idx];
  if (!quote) return null;
  return {
    id: quote.id,
    kind: quote.kind === "code" ? "code" : "message",
    role: quote.role,
    text: quote.text,
    sourceMessageId: quote.sourceMessageId,
    sourceThreadId: quote.sourceThreadId,
    language: quote.language,
  };
}

/**
 * 按 6072e9be6 恢复（LP-0305）：旧位置 assets/harness/features/quotes/toolbar.js & scripts/quote-references.test.mjs:2599
 * 划词引用入框前若存在审批/问答紧凑态（且非手机全屏留页收集），先展开输入区再回调上层插入与聚焦。
 */
export function dispatchQuoteSelectionInPane(params: {
  readonly payload: FloatingSelectionQuotePayload;
  readonly visibleItems: readonly TranscriptItem[];
  readonly threadId: string | null;
  readonly hasActiveDock: boolean;
  readonly dispatchDockEvent: (event: Parameters<typeof transitionApprovalDockMode>[1]) => void;
  readonly onQuoteMessage?: (payload: MessageQuoteSelectionPayload) => void;
}): void {
  const { payload, visibleItems, threadId, hasActiveDock, dispatchDockEvent, onQuoteMessage } = params;
  const targetItem = visibleItems.find(entry => entry.id === payload.messageId) ?? visibleItems.at(-1);
  if (!targetItem) return;
  if (hasActiveDock && !payload.inMobileFullScreen) {
    dispatchDockEvent("composer-focus");
  }
  onQuoteMessage?.({
    message: targetItem,
    selectedText: payload.text,
    kind: payload.kind,
    role: payload.role,
    sourcePath: payload.sourcePath,
    sourceProjectId: payload.sourceProjectId,
    sourceThreadId: payload.sourceThreadId ?? threadId ?? undefined,
    lineStart: payload.lineStart,
    lineEnd: payload.lineEnd,
    language: payload.language,
    inMobileFullScreen: payload.inMobileFullScreen,
  });
}

function isDomElementVisible(el: HTMLElement | null): boolean {
  if (!el || !el.isConnected) return false;
  let cur: HTMLElement | null = el;
  while (cur) {
    if (cur.hidden) return false;
    if (typeof getComputedStyle === "function") {
      const style = getComputedStyle(cur);
      if (style.display === "none" || style.visibility === "hidden") return false;
    }
    cur = cur.parentElement;
  }
  const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
  return !rect || rect.width > 0 || rect.height > 0;
}

/**
 * 按 6072e9be6 恢复（LP-0825）：旧位置 assets/harness/features/conversation/conversation-pane.js:846-921
 * 在向消息节点滚动定位前计算目标 scrollTop 并开启 ScrollAnchorController.beginProgrammaticNavigation 保护锁，
 * 杜绝近底消息跳转（<=24px）误触发贴底自动跟随与已读上报。
 */
export function beginPaneProgrammaticNavigationToMessage(
  controller: ScrollAnchorController | null,
  hostEl: HTMLElement | null,
  targetEl: LocateQuoteDomElement | null,
  options: { readonly smooth?: boolean } = {},
): void {
  if (!controller) return;
  const smooth = options.smooth !== false;
  let targetTop: number | null = null;
  const scrollEl = hostEl ? (resolveLocateScrollContainer(hostEl as unknown as LocateQuoteDomElement) as unknown as HTMLElement | null) : null;
  if (scrollEl && targetEl?.getBoundingClientRect && typeof scrollEl.getBoundingClientRect === "function") {
    const nodeRect = targetEl.getBoundingClientRect();
    const boxRect = scrollEl.getBoundingClientRect();
    const maxTop = Math.max(0, (scrollEl.scrollHeight || 0) - (scrollEl.clientHeight || 0));
    if (Number.isFinite(nodeRect.top) && Number.isFinite(boxRect.top)) {
      const visibleHeight = Math.max(0, (scrollEl.clientHeight || 0) - readDockReservePx(scrollEl));
      const rawTop = scrollEl.scrollTop + (nodeRect.top - boxRect.top) - Math.max(0, (visibleHeight - (nodeRect.height || 0)) / 2);
      targetTop = Math.max(0, Math.min(maxTop, rawTop));
    }
  }
  controller.beginProgrammaticNavigation({
    smooth,
    targetTop,
  });
}

function findCollapsedActivityDetailsForItem(container: HTMLElement, itemId: string): HTMLDetailsElement[] {
  const matched: HTMLDetailsElement[] = [];
  for (const details of container.querySelectorAll<HTMLDetailsElement>("details[data-activity-item-ids]")) {
    const tokens = (details.getAttribute("data-activity-item-ids") || "").split(/\s+/u);
    if (tokens.includes(itemId)) matched.push(details);
  }
  return matched;
}

function buildDomLocatePane(
  paneEl: HTMLElement,
  controller: ScrollAnchorController | null,
  hostOverride?: HTMLElement | null,
  scrollToItem?: ((messageId: string) => boolean) | null,
): LocateQuotePaneLike {
  const rawContainer = hostOverride ?? paneEl;
  // 阶段 3 返工（R8 / 验收 M3）：主面板多保活槽（MainTranscriptKeepAlivePool）按固定槽序保留后台隐藏槽，
  // 必须先收敛至当前激活保活槽（data-keepalive-active="true"），再反查目标滚动容器的 ScrollAnchorController 及查找消息/活动组，
  // 避免跨面板或兜底点击误命中排在前面的隐藏旧会话槽。
  const activeScope = resolveActiveLocateScope(rawContainer as unknown as LocateQuoteDomElement) as unknown as HTMLElement;
  const resolvedScroller = resolveLocateScrollContainer(activeScope as unknown as LocateQuoteDomElement) as unknown as HTMLElement | null;
  const effectiveController = controller ?? getTranscriptScrollAnchorController(resolvedScroller);
  return {
    threadId: paneEl.dataset.threadId || null,
    isVisible: () => isDomElementVisible(paneEl),
    container: activeScope as unknown as LocateQuoteDomElement,
    controller: effectiveController,
    scrollToItem: scrollToItem ?? undefined,
    // 按 6072e9be6 恢复（LP-0653）：支持折叠态活动组与命令组内命令引用自动展开定位并高亮 quote-locate-pulse。
    hasActivityForItem: itemId => findCollapsedActivityDetailsForItem(activeScope, itemId).length > 0,
    revealActivityItem: itemId => {
      let touched = false;
      for (const details of findCollapsedActivityDetailsForItem(activeScope, itemId)) {
        if (!details.open) {
          const summary = details.querySelector<HTMLElement>(":scope > summary");
          if (summary) summary.click();
          else details.open = true;
          touched = true;
        }
      }
      return touched;
    },
    onBeforeLocateScroll: ({ targetEl }) => {
      beginPaneProgrammaticNavigationToMessage(effectiveController, activeScope, targetEl, { smooth: true });
    },
  };
}

export function locateQuoteFromConversationPane(
  quote: TopQuoteCard,
  ctx: {
    readonly hostEl: HTMLElement | null;
    readonly controller: ScrollAnchorController | null;
    readonly scrollToItem?: ((messageId: string) => boolean) | null;
    readonly openChange?: LocateQuoteTargetOptions["openChange"];
    readonly openFile?: (
      path: string,
      line?: number | null,
      options?: { readonly threadId?: string | null; readonly projectId?: string | null },
    ) => void | Promise<void>;
    readonly onNotice?: (message: string, isError?: boolean) => void;
  },
): Promise<boolean> {
  const paneEl = ctx.hostEl?.closest<HTMLElement>('[data-role="conversation-pane"]') ?? null;
  const allPaneEls = typeof document !== "undefined" ? [...document.querySelectorAll<HTMLElement>('[data-role="conversation-pane"]')] : [];
  const currentPaneLike = paneEl ? buildDomLocatePane(paneEl, ctx.controller, ctx.hostEl, ctx.scrollToItem) : null;
  const mainPaneEl = allPaneEls.find(el => el.dataset.paneKind === "main") ?? null;
  const mainPaneLike = mainPaneEl ? (mainPaneEl === paneEl ? currentPaneLike : buildDomLocatePane(mainPaneEl, null)) : null;
  return locateQuoteTarget(quote, {
    pane: currentPaneLike,
    mainPane: mainPaneLike,
    getPanesForThread: threadId =>
      allPaneEls
        .filter(el => (el.dataset.threadId || "") === threadId)
        .map(el => (el === paneEl && currentPaneLike ? currentPaneLike : buildDomLocatePane(el, null))),
    activateThreadTab: threadId => useReaderStore.getState().activateThreadTab(threadId),
    openChange: ctx.openChange,
    openFile: ctx.openFile
      ? async (filePath, line, scope) => {
          await ctx.openFile?.(filePath, line, scope);
        }
      : undefined,
    onNotice: ctx.onNotice,
  });
}

function defaultNotifyQuoteLocate(message: string, isError = false): void {
  showToast(message, { variant: isError ? "danger" : "default" });
}

function findMessageElementById(container: LocateQuoteDomElement | null | undefined, messageId: string): LocateQuoteDomElement | null {
  if (!container || !messageId) return null;
  if (typeof container.querySelector === "function") {
    const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(messageId) : messageId.replace(/"/g, '\\"');
    const hit = container.querySelector(`[data-item-id="${escaped}"], [data-message-id="${escaped}"]`);
    if (hit) return hit;
  }
  if (typeof container.querySelectorAll === "function") {
    for (const el of container.querySelectorAll("[data-item-id],[data-message-id]")) {
      if (el.dataset?.itemId === messageId || el.dataset?.messageId === messageId) return el;
    }
  }
  return null;
}

function isPaneVisibleNow(targetPane: LocateQuotePaneLike): boolean {
  if (typeof targetPane.isVisible === "function") return Boolean(targetPane.isVisible());
  return targetPane.visible !== false;
}

function resolveActiveLocateScope(container: LocateQuoteDomElement): LocateQuoteDomElement {
  const activeSlot =
    container.querySelector?.('[data-keepalive-active="true"]:not([hidden])') ?? container.querySelector?.('[data-keepalive-active="true"]') ?? null;
  if (activeSlot && !(activeSlot as unknown as { readonly hidden?: boolean }).hidden) {
    return activeSlot;
  }
  return container;
}

function isScrollableLocateContainer(el: LocateQuoteDomElement | null | undefined): el is LocateQuoteDomElement {
  return Boolean(el && typeof el.scrollTop === "number" && typeof el.scrollHeight === "number" && typeof el.clientHeight === "number");
}

function resolveLocateScrollContainer(container: LocateQuoteDomElement): LocateQuoteDomElement | null {
  const scope = resolveActiveLocateScope(container);
  const activeLog = scope.querySelector?.('[role="log"]') ?? null;
  if (isScrollableLocateContainer(activeLog)) return activeLog;
  if (typeof container.querySelectorAll === "function") {
    for (const candidate of container.querySelectorAll('[role="log"]')) {
      const closest = (candidate as unknown as { readonly closest?: (sel: string) => unknown }).closest;
      if (typeof closest === "function" && (closest.call(candidate, "[hidden]") || closest.call(candidate, '[data-keepalive-active="false"]'))) {
        continue;
      }
      if (isScrollableLocateContainer(candidate)) return candidate;
    }
  }
  const fallbackLog = container.querySelector?.('[role="log"]') ?? null;
  if (isScrollableLocateContainer(fallbackLog)) return fallbackLog;
  if (isScrollableLocateContainer(container)) return container;
  return null;
}

function revealAndPulseQuoteTarget(
  container: LocateQuoteDomElement,
  targetEl: LocateQuoteDomElement,
  onBeforeLocateScroll?: LocateQuotePaneLike["onBeforeLocateScroll"],
  controller?: ScrollAnchorController | null,
): void {
  let ancestor = targetEl.parentElement;
  while (ancestor && (!container.contains || container.contains(ancestor))) {
    if (ancestor.tagName === "DETAILS" && !ancestor.open) ancestor.open = true;
    ancestor = ancestor.parentElement;
  }
  if (targetEl.tagName === "DETAILS" && !targetEl.open) targetEl.open = true;
  onBeforeLocateScroll?.({ targetEl, container });
  // 阶段 3 第 4 条（Carbon #2 / #4 验收修复）：经唯一写入函数居中定位并记录实际落点，同步清理 programmaticNavActive。
  const scroller = resolveLocateScrollContainer(container);
  scrollTranscriptElementIntoView(scroller as unknown as Parameters<typeof scrollTranscriptElementIntoView>[0], targetEl, {
    block: "center",
    controller,
    source: "quote-locate",
  });
  targetEl.classList?.remove?.("quote-locate-pulse");
  void targetEl.offsetWidth;
  targetEl.classList?.add?.("quote-locate-pulse");
  setTimeout(() => targetEl.classList?.remove?.("quote-locate-pulse"), 1600);
}

/**
 * 按 6072e9be6 恢复（LP-0653）：旧位置 assets/harness/features/quotes/render.js:170-284
 * 定位引用原内容（含完整降级策略与全部 10 条友好提示文案）：
 * 1) 会话消息：按来源面板 → 当前面板 → 主面板查找，隐藏侧边/子智能体先 activateThreadTab 并严格核验 visible === true，
 *    展开折叠活动组/命令组后开启编程式导航锁平滑滚动并添加 1600ms .quote-locate-pulse；
 * 2) 变更 Diff：先打开对应变更详情，消失时自动降级打开当前工作区同名文件；
 * 3) 工作区文件/文档/整文件：打开文件并定位行号，失败时精准提示。
 */
export async function locateQuoteTarget(quote: LocateQuoteTargetInput | null | undefined, options: LocateQuoteTargetOptions = {}): Promise<boolean> {
  if (!quote || typeof quote !== "object") return false;
  const notify = options.onNotice ?? defaultNotifyQuoteLocate;
  const quotePath = quote.sourcePath || quote.path || "";

  // 1. 会话消息 / 代码片段定位
  if (quote.sourceMessageId || quote.kind === "message" || quote.kind === "code") {
    const candidatePanes: LocateQuotePaneLike[] = [];
    const sourceThreadId = quote.sourceThreadId || "";
    const threadPanes = sourceThreadId && options.getPanesForThread ? options.getPanesForThread(sourceThreadId) : [];
    for (const p of threadPanes) {
      if (p && !p.disposed && !candidatePanes.includes(p)) candidatePanes.push(p);
    }
    if (options.pane && !options.pane.disposed && !candidatePanes.includes(options.pane)) candidatePanes.push(options.pane);
    if (options.mainPane && !options.mainPane.disposed && !candidatePanes.includes(options.mainPane)) candidatePanes.push(options.mainPane);

    let hiddenPaneBlocked = false;
    for (const targetPane of candidatePanes) {
      const container = targetPane.container;
      if (!container) continue;
      let targetEl = quote.sourceMessageId ? findMessageElementById(container, quote.sourceMessageId) : null;
      const hasCollapsedMatch = Boolean(!targetEl && quote.sourceMessageId && targetPane.hasActivityForItem?.(quote.sourceMessageId));
      // 按 6072e9be6 恢复（LP-0656）：目标消息位于虚拟滚动窗口外时，先通过 scrollToItem 将其滚入视口等待挂载再定位。
      let scrolledVirtual = false;
      if (!targetEl && !hasCollapsedMatch && quote.sourceMessageId && typeof targetPane.scrollToItem === "function") {
        scrolledVirtual = Boolean(await targetPane.scrollToItem(quote.sourceMessageId));
        if (scrolledVirtual) {
          if (typeof requestAnimationFrame === "function") {
            await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
          }
          targetEl = findMessageElementById(container, quote.sourceMessageId);
        }
      }
      if (!targetEl && !hasCollapsedMatch) continue;

      // 若命中的来源面板处于隐藏态右侧标签页，必须先尝试激活并严格核验 visible === true；
      // 窗口缩窄至移动断点时 activateThreadTab 返回 false，严禁对不可见 DOM 静默返回 true。（LP-0653 按 6072e9be6 恢复）
      if (!isPaneVisibleNow(targetPane)) {
        if (targetPane.threadId) options.activateThreadTab?.(targetPane.threadId);
        if (!isPaneVisibleNow(targetPane)) {
          hiddenPaneBlocked = true;
          continue;
        }
        targetEl = quote.sourceMessageId ? findMessageElementById(container, quote.sourceMessageId) : null;
      }

      if (quote.sourceMessageId && typeof targetPane.revealActivityItem === "function") {
        // 活动组与内层命令组可能存在两层折叠 <details>，逐层展开并等待 React 提交后查找目标命令节点（LP-0653）
        for (let pass = 0; pass < 3; pass++) {
          const touched = targetPane.revealActivityItem(quote.sourceMessageId, targetEl);
          targetEl = findMessageElementById(container, quote.sourceMessageId);
          if (targetEl || !touched) break;
          if (typeof requestAnimationFrame === "function") {
            await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
          }
          targetEl = findMessageElementById(container, quote.sourceMessageId);
          if (targetEl) break;
        }
      }

      if (targetEl) {
        revealAndPulseQuoteTarget(container, targetEl, targetPane.onBeforeLocateScroll, targetPane.controller);
        return true;
      }
    }

    const crossThreadClosed = Boolean(sourceThreadId && options.getPanesForThread && options.getPanesForThread(sourceThreadId).length === 0);
    notify(
      !quote.sourceMessageId
        ? "该引用为纯文本片段，无原文锚点"
        : hiddenPaneBlocked
          ? "来源侧边或子智能体面板当前未显示，请切回宽屏或重新打开对应面板后查看"
          : crossThreadClosed
            ? "来源会话面板已关闭，请重新打开对应侧边或子智能体后查看"
            : "原消息位于更早历史中，请向上加载更早消息后查看",
    );
    return false;
  }

  // 2. 工作区变更 Diff 定位（消失时自动降级打开当前工作区同名文件）
  if (quote.kind === "diff" && quotePath) {
    if (!options.openChange && !options.openFile) {
      notify("当前视图暂不可打开变更详情");
      return false;
    }
    if (typeof options.openChange === "function") {
      try {
        const opened = await options.openChange(quotePath, {
          section: quote.section || undefined,
          repository: quote.repository || undefined,
          line: quote.lineStart || undefined,
          projectId: quote.sourceProjectId || null,
        });
        if (opened !== false) return true;
      } catch {
        // 变更不存在或获取失败时自动降级尝试打开当前文件
      }
    }
    if (typeof options.openFile === "function") {
      try {
        await options.openFile(quotePath, quote.lineStart || undefined, {
          threadId: quote.sourceThreadId || null,
          projectId: quote.sourceProjectId || null,
        });
        notify("该变更已提交或撤销，已打开当前文件");
        return true;
      } catch (error) {
        const msg = error instanceof Error && error.message ? error.message : "无法打开对应变更或文件";
        notify(msg, true);
        return false;
      }
    }
    notify("该变更已不可用");
    return false;
  }

  // 3. 工作区文件 / 文档 / 整文件定位
  if (quotePath && typeof options.openFile === "function") {
    try {
      await options.openFile(quotePath, quote.lineStart || undefined, {
        threadId: quote.sourceThreadId || null,
        projectId: quote.sourceProjectId || null,
      });
      return true;
    } catch (error) {
      const msg = error instanceof Error && error.message ? error.message : "无法打开引用文件（文件可能已删除或超出访问范围）";
      notify(msg, true);
      return false;
    }
  }

  notify("无法定位该引用来源");
  return false;
}

export interface StaticUserQuotesBarProps {
  readonly quotes: readonly TopQuoteCard[];
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
}

/**
 * 用户消息第 3 层：静态引用胶囊条（.message-quotes-bar，单一真源委托至 MessageQuotesBar；LP-0305、LP-0656 按 6072e9be6 恢复）：
 * - 严格静态、无任何展开交互；保留 data-role="message-quotes-strip" 与 data-no-quote="true"；
 * - 8px 圆角、28px 高度、单条 .message-quote-line、多条 .message-quote-chip、桌面 200px / 窄屏 140px、完整 title 与去除来源角色描述；
 * - 无论上层是否传入 onJumpToQuoteSource，始终渲染可点击 <button type="button">，点击阻止冒泡并默认走 locateQuoteFromConversationPane 定位原内容。
 */
export function StaticUserQuotesBar({ quotes, onJumpToQuoteSource }: StaticUserQuotesBarProps) {
  const handleFallbackLocate = useCallback((quote: TopQuoteCard, hostEl: HTMLElement | null) => {
    return locateQuoteFromConversationPane(quote, { hostEl, controller: null });
  }, []);
  return (
    <MessageQuotesBar
      quotes={quotes}
      onJumpToQuoteSource={onJumpToQuoteSource}
      fallbackLocate={handleFallbackLocate}
      containerRole="message-quotes-strip"
      pillRole="static-quote-pill"
    />
  );
}

/**
 * 托管消息气泡兜底点击/键盘委托（正文内 .message-inline-quote 与 .message-video-preview 的 DOM 增强与直绑由 MarkdownView 单源完成，
 * 此处不再二次执行 useLayoutEffect DOM 改写，并通过 event.defaultPrevented 守卫避免与 HtmlBlockView 重复触发）。
 */
export function useMessageBubbleInteractiveHandlers({
  isUser,
  inlineQuotes,
  remoteVideos,
  onJumpToQuoteSource,
  onPreviewVideo,
}: {
  readonly bubbleRef?: RefObject<HTMLDivElement | null>;
  readonly isUser: boolean;
  readonly inlineQuotes: readonly InlineQuoteChip[] | undefined;
  readonly text?: string;
  readonly remoteVideos: readonly RemoteVideoAssetLike[] | undefined;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly onPreviewVideo: (target: VideoPreviewTarget) => void;
}) {
  const pointerDownPosRef = useRef<{ x: number; y: number } | null>(null);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    pointerDownPosRef.current = { x: event.clientX, y: event.clientY };
  };

  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || !(event.target instanceof Element)) return;
    const inlineQuoteChip = isUser ? event.target.closest(".message-inline-quote[data-inline-quote-index]") : null;
    if (inlineQuoteChip instanceof HTMLElement) {
      const start = pointerDownPosRef.current;
      const movedPx = start ? Math.hypot(event.clientX - start.x, event.clientY - start.y) : 0;
      const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
      const hasSelection = Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0);
      const quote = resolveInlineQuoteActivation(inlineQuoteChip, inlineQuotes, { movedPx, hasSelection });
      if (quote) {
        event.preventDefault();
        event.stopPropagation();
        onJumpToQuoteSource?.(quote);
      }
      return;
    }
    const previewBtn = event.target.closest("button.message-video-preview");
    if (!(previewBtn instanceof HTMLElement)) return;
    const videoTarget = resolveMarkdownVideoTarget(previewBtn, remoteVideos);
    if (!videoTarget) return;
    event.preventDefault();
    onPreviewVideo(videoTarget);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || !isUser || (event.key !== "Enter" && event.key !== " ") || !(event.target instanceof Element)) return;
    const inlineQuoteChip = event.target.closest(".message-inline-quote[data-inline-quote-index]");
    if (!(inlineQuoteChip instanceof HTMLElement)) return;
    const quote = resolveInlineQuoteActivation(inlineQuoteChip, inlineQuotes);
    if (!quote) return;
    event.preventDefault();
    event.stopPropagation();
    onJumpToQuoteSource?.(quote);
  };

  return { onPointerDown, onClick, onKeyDown };
}

/** 受控消息右键菜单弹出态托管（配对 ConversationPane 构建的菜单条目） */
export function useControlledMessageContextMenu({
  rowRef,
  capturedSelectionRef,
  item,
  pane,
  isAndroidContainer,
  isDesktopClient,
  onQuoteMessage,
  messageMenuItems,
}: {
  readonly rowRef: RefObject<HTMLDivElement | null>;
  readonly capturedSelectionRef: { current: string };
  readonly item: ExtendedTranscriptItem;
  readonly pane: ConversationPaneIdentity;
  readonly isAndroidContainer?: boolean;
  readonly isDesktopClient?: boolean;
  readonly onQuoteMessage?: (payload: MessageQuoteSelectionPayload) => void;
  readonly messageMenuItems: readonly ContextMenuItem[];
}) {
  const [menuState, setMenuState] = useState<{
    readonly open: boolean;
    readonly point: ContextMenuPoint;
    readonly items: readonly ContextMenuItem[];
    readonly ariaLabel: string;
    readonly minWidth?: number;
  }>({ open: false, point: { x: 0, y: 0 }, items: [], ariaLabel: "消息操作菜单" });

  const handleArticleContextMenu = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      const evaluated = evaluateMessageContextMenuEvent({
        event,
        container: rowRef.current,
        item,
        threadId: pane.threadId,
        canQuote: pane.capabilities.canQuote,
        isAndroidContainer,
        isDesktopClient,
        onQuoteMessage,
        messageMenuItems,
      });
      if (!evaluated) return;
      capturedSelectionRef.current = evaluated.selectedText;
      setMenuState({
        open: true,
        point: evaluated.point,
        items: evaluated.items,
        ariaLabel: evaluated.ariaLabel,
        minWidth: evaluated.minWidth,
      });
    },
    [capturedSelectionRef, isAndroidContainer, isDesktopClient, item, messageMenuItems, onQuoteMessage, pane.capabilities.canQuote, pane.threadId, rowRef],
  );

  const handleMenuOpenChange = useCallback((nextOpen: boolean) => {
    setMenuState(prev => ({ ...prev, open: nextOpen }));
  }, []);

  return { menuState, handleArticleContextMenu, handleMenuOpenChange };
}
