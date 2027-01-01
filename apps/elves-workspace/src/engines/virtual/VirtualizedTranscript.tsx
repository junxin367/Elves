import { cn } from "@elves/ui";
import {
  Virtualizer,
  type VirtualItem,
  type VirtualizerOptions,
  defaultRangeExtractor,
  observeElementOffset,
  observeElementRect,
} from "@tanstack/react-virtual";
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { createPortal, flushSync } from "react-dom";
import {
  LAYOUT_MOTION_FREEZE_CLASS,
  LAYOUT_MOTION_FROZEN_ATTR,
  LAYOUT_MOTION_VISIBLE_CLASS,
  isElementOffscreenFrozen,
  registerTranscriptScrollAnchorController,
} from "../panel/offscreenFreeze";
import { useThemeStore } from "../../stores/themeStore";
import { mountTaskPlanScroll, taskPlanScrollHandled } from "../../workspace/conversation/taskPlanScroll";
import { registerDockReserveSync, registerTranscriptDockReconciler, syncDockReserveForScrollElement } from "./dockReserve";
import {
  BOTTOM_SNAP_THRESHOLD_PX,
  PROGRAMMATIC_SCROLL_ECHO_EPSILON_PX,
  canNestedVerticalScrollConsume,
  createScrollAnchorController,
  createWheelScrollLayerTracker,
  installTranscriptVisibilityWakeListener,
  type ScrollAnchorController,
  type ScrollAnchorState,
} from "./scrollAnchor";

export { installTranscriptVisibilityWakeListener };
import { type TranscriptAnchorExecutor, computeCenteredScrollTopForElement, createTranscriptAnchorExecutor } from "./transcriptAnchorExecutor";
import { type TranscriptFollowGlide, createTranscriptFollowGlide } from "./transcriptFollowGlide";
import {
  type TranscriptFollowController,
  anchorVirtualizerToEstimatedBottom,
  buildTranscriptFollowOptions,
  createTranscriptFollowController,
  createTranscriptVirtualizerScrollToFn,
} from "./transcriptFollowVirtualizer";
import { measureUserScrollDelta, writeTranscriptScrollTop } from "./transcriptScrollWriter";
import { useKeepAliveSlotActivationEffects, useProgressiveOverscan } from "./useTranscriptKeepAliveSlot";
import { createUserScrollInteractionTracker, isEditableEventTarget, shouldClearUpwardMomentum } from "./userScrollInteraction";

export interface TranscriptRowItem {
  readonly id: string;
  readonly key?: string;
  readonly turnId?: string | null;
  readonly role?: string;
  readonly estimatedHeight?: number;
}

/**
 * 用户要求（OPT-035 缺陷 1 修复）：
 * 虚拟滚动列表按目标标识查找行索引，优先精确匹配条目 id；未命中时按 turnId 匹配且优先落在该轮首条用户消息，
 * 确保屏外已加载消息与远端 turnsAround 补载写回后的轮次均可准确滚入视口并挂载。
 */
export function findTranscriptRowIndexForScroll<T extends TranscriptRowItem>(items: readonly T[], targetId: string): number {
  if (!targetId) return -1;
  const exactIdx = items.findIndex(entry => entry.id === targetId);
  if (exactIdx >= 0) return exactIdx;
  const userTurnIdx = items.findIndex(entry => entry.turnId === targetId && entry.role === "user");
  if (userTurnIdx >= 0) return userTurnIdx;
  return items.findIndex(entry => entry.turnId === targetId);
}

/**
 * 按会话隔离保存的正文阅读位置快照（UIP-0273、UIP-0124、UIP-0125）：
 * - 切出会话时记录离底 scrollTop、autoFollow 以及仅属于该会话自身的条目实测高度；
 * - 切回同一会话时首帧精确恢复原阅读位置与「回到底部」按钮状态，绝不跨会话串用测量缓存。
 */
export interface TranscriptScrollSnapshot {
  readonly scrollTop: number;
  readonly autoFollow: boolean;
  readonly itemSizes?: ReadonlyMap<string, number>;
}

export interface TranscriptScrollSnapshotStore {
  readonly get: (key: string) => TranscriptScrollSnapshot | null;
  readonly set: (key: string, snapshot: TranscriptScrollSnapshot) => void;
  readonly delete: (key: string) => void;
  readonly clear: () => void;
}

const MAX_INTERNAL_SAVED_SCROLL_SNAPSHOTS = 64;

/** 归一化 sessionKey（去除末尾 :bindingEpoch 并跳过 $new 新建页），用于按面板+会话持久恢复阅读位置（UIP-0273）。 */
export function normalizeTranscriptScrollSnapshotKey(sessionKey: string | null | undefined): string | null {
  if (!sessionKey) return null;
  const trimmed = sessionKey.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(":");
  const withoutEpoch = parts.length >= 3 && /^\d+$/.test(parts[parts.length - 1] ?? "") ? parts.slice(0, -1).join(":") : trimmed;
  if (withoutEpoch.endsWith(":$new") || withoutEpoch === "$new") return null;
  return withoutEpoch;
}

/** 创建按会话隔离、带 LRU 容量上限的阅读位置快照存储（默认全局单实例，单测亦可按需传入独立实例）。 */
export function createTranscriptScrollSnapshotStore(maxEntries: number = MAX_INTERNAL_SAVED_SCROLL_SNAPSHOTS): TranscriptScrollSnapshotStore {
  const map = new Map<string, TranscriptScrollSnapshot>();
  return {
    get(key: string): TranscriptScrollSnapshot | null {
      return map.get(key) ?? null;
    },
    set(key: string, snapshot: TranscriptScrollSnapshot): void {
      if (map.has(key)) map.delete(key);
      map.set(key, snapshot);
      while (map.size > maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    },
    delete(key: string): void {
      map.delete(key);
    },
    clear(): void {
      map.clear();
    },
  };
}

const DEFAULT_TRANSCRIPT_SCROLL_SNAPSHOT_STORE = createTranscriptScrollSnapshotStore();

export interface VirtualizedTranscriptProps<T extends TranscriptRowItem = TranscriptRowItem> {
  /** 会话正文条目列表（按时间先后正序排列） */
  readonly items: readonly T[];
  /** 渲染单条会话正文项 */
  readonly renderItem: (item: T, index: number) => ReactNode;
  /** 动态条目初始高度估算函数，默认优先取 `item.estimatedHeight` 否则 120px */
  readonly estimateSize?: (index: number, item: T) => number;
  /** 视口外预渲染行数，默认 6 */
  readonly overscan?: number;
  /** 池外新会话首次挂载的首帧限流 overscan（待首帧定位与锚点基线锁定后下一帧自动恢复至 overscan） */
  readonly initialOverscan?: number;
  /** 保活池槽位是否处于前台激活态（默认 true；false 时冻结全局句柄注册、选区监听与 log 语义角色） */
  readonly active?: boolean;
  /** 当前会话是否正在流式吐字 */
  readonly isStreaming?: boolean;
  /** 当前会话是否正在执行（驱动底部按钮切换为三个 3.5px 流体波浪圆点） */
  readonly isRunning?: boolean;
  /** 会话唯一键；变化时隔离虚拟列表缓存并按快照恢复阅读位置或贴底 */
  readonly sessionKey?: string | null;
  /** 切回同一会话时要恢复的阅读位置快照（按会话隔离） */
  readonly initialScrollSnapshot?: TranscriptScrollSnapshot | null;
  /** 可选外部阅读位置快照存储（未传时使用按 sessionKey 隔离的默认 LRU 存储） */
  readonly scrollSnapshotStore?: TranscriptScrollSnapshotStore;
  /** 当前会话滚动位置或卸载快照变化通知（用于外部按会话持久化阅读位置） */
  readonly onScrollSnapshotChange?: (sessionKey: string, snapshot: TranscriptScrollSnapshot) => void;
  /** 滚动至顶部附近时触发加载更早历史分页，并在前置插入后自动保持阅读位置稳定 */
  readonly onAtTopLoadOlder?: () => void | Promise<void>;
  /** 是否仍有更早的历史分页可加载 */
  readonly hasOlderItems?: boolean;
  /** 是否正在加载更早历史分页 */
  readonly isLoadingOlder?: boolean;
  /** 触发顶部加载更早历史的距离阈值（px），按 6072e9be6 恢复为 120（LP-0561） */
  readonly topLoadThresholdPx?: number;
  /** 无消息时的空态内容 */
  readonly emptyState?: ReactNode;
  /** 滚动内容顶部附加区域（如加载更早历史提示） */
  readonly header?: ReactNode;
  /** 滚动内容底部附加区域 */
  readonly footer?: ReactNode;
  /** 外层定位壳类名 */
  readonly className?: string;
  /** 滚动容器类名 */
  readonly scrollContainerClassName?: string;
  /** 虚拟画布内容区类名 */
  readonly contentClassName?: string;
  /** 外部透传获取底层 `ScrollAnchorController` 引用 */
  readonly scrollAnchorRef?: RefObject<ScrollAnchorController | null> | ((controller: ScrollAnchorController | null) => void);
  /** 自动贴底状态变化通知 */
  readonly onAutoFollowChange?: (autoFollow: boolean) => void;
  /**
   * 外部禁止吸收底部收缩缓冲的变更令牌：
   * 如活动分组自动折叠、手动切换 Mermaid 源码/图表时递增此令牌，立即清零 `--messages-shrink-buffer`。
   */
  readonly nonAbsorbingResizeToken?: number | string;
  /**
   * 展开/收起第 2 层命令组或第 3 层工具明细时递增：对齐基线 6072e9be6，清零收缩缓冲并跳过该次贴底滚动，避免跳转到页面最底部。
   */
  readonly preserveScrollResizeToken?: number | string;
  /** 外部递增信号，表示用户刚发送或编辑提交了消息（立即恢复贴底跟随并清零缓冲） */
  readonly userSendSignal?: number;
  /** 按 6072e9be6 恢复（LP-0824）：是否因输入区折叠或 DETACHED 阻止重附着 */
  readonly isBlockedFromReengage?: () => boolean;
  /** 按 6072e9be6 恢复（LP-0824）：处于 blocked 状态且用户主动触底下滑时的解锁回调 */
  readonly onBottomScrollWhileBlocked?: () => void;
  /** 按 6072e9be6 恢复（LP-0559）：当前正在加载过程记录的轮次 ID，用于顶部与轮次断层按钮禁用态联动 */
  readonly historyLoadingTurnId?: string | null;
  /** 按 6072e9be6 恢复（LP-0592）：需要钉住防虚拟卸载的条目 ID 列表（编辑中、流式活跃、跳转锚点） */
  readonly pinnedItemIds?: readonly string[];
  /** 按 6072e9be6 恢复（LP-0294）：历史终态且无流式、无编辑、无活跃审批的条目 ID 集合，用于精准标注 .is-settled-turn */
  readonly settledItemIds?: ReadonlySet<string>;
  /** OPT-042 5.3：向宿主透传真实用户滚动位移（统一由 scroll 事件测得，触底继续上推或任务清单触底余量补充） */
  readonly onUserScrollDelta?: (
    deltaY: number,
    meta: {
      readonly scrollTop: number;
      readonly scrollHeight: number;
      readonly clientHeight: number;
      readonly source: "scroll" | "wheel" | "touch" | "taskPlan";
    },
  ) => { readonly expandedNow?: boolean } | void;
  /** OPT-042 5.2：在恢复阅读位置与贴底写入前主动刷新本滚动容器的叠层留白（--composer-dock-reserve） */
  readonly onSyncDockReserve?: (scrollEl: HTMLElement | null) => void;
  /** OPT-042 5.7：回到底部按钮的停靠区 Portal 宿主（仅当前显示且带停靠区的面板传入；子智能体不传，留在原处） */
  readonly floatingButtonPortalTarget?: HTMLElement | null;
  /** 对齐基线 6072e9be6（conversation-pane.js:1812）：任意非程序真实滚动（滚轮、触摸、滚动条拖拽、键盘翻页）后触发阅读位置防抖保存 */
  readonly onUserScroll?: () => void;
  /** 按 6072e9be6 恢复（LP-0523）：点击「回到底部」前通知宿主先展开折叠输入区 */
  readonly onBeforeJumpToBottom?: () => void;
  /** 按 6072e9be6 恢复（LP-0554）：是否处于 DETACHED 历史分离窗口（悬浮回底按钮始终可达并直接回归实时尾端） */
  readonly isDetached?: boolean;
  /** 按 6072e9be6 恢复（LP-0554）：DETACHED 模式下点击悬浮回底按钮时调用的 returnToLiveTail 回调 */
  readonly onReturnToLatest?: () => void;
  /** 按 6072e9be6 恢复（LP-0554）：LIVE_TAIL 模式下点击悬浮回底按钮滚底完成后触发的到达底部已读上报回调 */
  readonly onReachedBottomRead?: () => void;
  /** 按 6072e9be6 恢复（LP-0656）：注册按条目 ID 滚动进虚拟视口的回调，支撑静态引用胶囊定位虚拟窗口外历史消息 */
  readonly onRegisterScrollToItem?: (fn: ((itemId: string) => boolean) | null) => void;
  /** 屏外目标经虚拟列表收敛挂载并居中到位时的回调，供上层触发 1400ms 高亮脉冲（避免固定延时重试漏掉高亮） */
  readonly onVirtualScrollTargetMounted?: (itemId: string, element: HTMLElement) => void;
  /** 回到底部按钮常规无障碍文案 */
  readonly jumpToBottomLabel?: string;
  /** 回到底部按钮执行中无障碍文案 */
  readonly runningJumpToBottomLabel?: string;
  /** 滚动容器无障碍名称 */
  readonly "aria-label"?: string;
}

// 按 6072e9be6 恢复（LP-0554）：旧位置 assets/harness/features/conversation/conversation-pane.js:1106-1109
// 只要处于 DETACHED 分离历史窗口（无论 hasNewer 布尔值如何），悬浮回底按钮始终保持可达，杜绝无出口 DETACHED 死锁。
export function shouldShowJumpToBottomButton(input: {
  readonly isDetached?: boolean;
  readonly showJumpToBottom: boolean;
  readonly itemsLength: number;
}): boolean {
  return (input.isDetached === true || input.showJumpToBottom) && input.itemsLength > 0;
}

const DEFAULT_OVERSCAN = 6;
const DEFAULT_ESTIMATED_ITEM_HEIGHT_PX = 120;
// 按 6072e9be6 恢复（LP-0161）：单帧基础视口窗口软上限 80 轮，超矮轮次或超高视口围绕中心对称裁剪，避免一次挂载数百条 DOM。
export const DEFAULT_MAX_RENDER_TURNS = 80;
// 按 6072e9be6 恢复（LP-0561）：旧位置 assets/harness/features/conversation/history-view.js:538-544 & display-cache-and-recovery.md:20；顶部触发加载更早历史阈值为 120px。
const DEFAULT_TOP_LOAD_THRESHOLD_PX = 120;

/** 按 LP-0161 对虚拟列表基础视口索引施加 maxRenderTurns 软上限（围绕窗口中心对称保留）。 */
export function clampTranscriptVisibleIndices(indices: readonly number[], maxRenderTurns: number = DEFAULT_MAX_RENDER_TURNS): number[] {
  if (!Number.isFinite(maxRenderTurns) || maxRenderTurns <= 0 || indices.length <= maxRenderTurns) {
    return [...indices];
  }
  const limit = Math.max(1, Math.floor(maxRenderTurns));
  const excess = indices.length - limit;
  const trimStart = Math.floor(excess / 2);
  return indices.slice(trimStart, trimStart + limit);
}

export interface SelectionPinnedIndexRange {
  readonly start: number;
  readonly end: number;
  readonly startKey?: string;
  readonly endKey?: string;
}

/**
 * 将记录的划词选区范围按当前会话唯一行键（含 turnId 作用域）动态解析为最新数组下标：
 * 避免顶部「加载更早的消息」prepend 旧轮次后仍沿用旧数字下标，误卸载选区所在行导致选区蒸发归零。
 */
export function resolveSelectionPinnedIndexRange(range: SelectionPinnedIndexRange | null, scopedItemKeys: readonly string[]): SelectionPinnedIndexRange | null {
  if (!range) return null;
  if (range.startKey && range.endKey) {
    const startIdx = scopedItemKeys.indexOf(range.startKey);
    const endIdx = scopedItemKeys.indexOf(range.endKey);
    if (startIdx >= 0 && endIdx >= 0) {
      return { start: Math.min(startIdx, endIdx), end: Math.max(startIdx, endIdx) };
    }
    if (startIdx >= 0) return { start: startIdx, end: startIdx };
    if (endIdx >= 0) return { start: endIdx, end: endIdx };
    return null;
  }
  return range;
}

interface SelectionNodeLike {
  readonly nodeType?: number;
  readonly parentElement?: SelectionNodeLike | null;
  readonly dataset?: Record<string, string | undefined>;
  readonly getAttribute?: (name: string) => string | null;
}

interface SelectionLike {
  readonly isCollapsed?: boolean;
  readonly anchorNode?: SelectionNodeLike | null;
  readonly focusNode?: SelectionNodeLike | null;
  readonly rangeCount?: number;
  readonly getRangeAt?: (index: number) => {
    readonly startContainer?: SelectionNodeLike | null;
    readonly endContainer?: SelectionNodeLike | null;
  };
}

interface SelectionRootLike {
  readonly contains?: (node: never) => boolean;
}

function rootContainsNode(rootEl: SelectionRootLike, node: unknown): boolean {
  if (typeof rootEl.contains !== "function") return true;
  return (rootEl.contains as (n: unknown) => boolean)(node);
}

function findRowIndexForSelectionNode<T extends TranscriptRowItem>(
  rawNode: SelectionNodeLike | null | undefined,
  rootEl: SelectionRootLike,
  items: readonly T[],
): number {
  let cur: SelectionNodeLike | null | undefined = rawNode;
  while (cur) {
    if (cur === (rootEl as unknown)) return -1;
    const rawIdx = cur.dataset?.index ?? cur.getAttribute?.("data-index");
    if (rawIdx !== undefined && rawIdx !== null && rawIdx !== "") {
      const parsed = Number(rawIdx);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed < items.length) return parsed;
    }
    const rowId = cur.dataset?.rowId ?? cur.getAttribute?.("data-row-id") ?? cur.dataset?.messageId ?? cur.getAttribute?.("data-message-id");
    if (rowId) {
      const idx = items.findIndex(item => item.id === rowId);
      if (idx >= 0) return idx;
    }
    cur = cur.parentElement;
  }
  return -1;
}

/**
 * 按 6072e9be6 恢复（LP-0160）：旧位置 assets/harness/features/conversation/conversation-pane.js:1075-1091,1819 & windowed-transcript.test.mjs:2033
 * 收集当前位于滚动容器内的跨多轮划词选区起止及全部中间行索引区间，防止滚离视口后被虚拟列表卸载。
 */
export function collectSelectionPinnedIndexRange<T extends TranscriptRowItem>(
  selection: SelectionLike | null | undefined,
  rootEl: SelectionRootLike | null | undefined,
  items: readonly T[],
  scopedItemKeys?: readonly string[],
): SelectionPinnedIndexRange | null {
  if (!selection || selection.isCollapsed || !rootEl || items.length === 0) return null;
  const endpoints: Array<SelectionNodeLike | null | undefined> = [selection.anchorNode, selection.focusNode];
  if (typeof selection.rangeCount === "number" && selection.rangeCount > 0 && typeof selection.getRangeAt === "function") {
    const range = selection.getRangeAt(0);
    if (range) endpoints.push(range.startContainer, range.endContainer);
  }
  let minIdx = Infinity;
  let maxIdx = -1;
  for (const node of endpoints) {
    if (!node) continue;
    if (!rootContainsNode(rootEl, node)) continue;
    const idx = findRowIndexForSelectionNode(node, rootEl, items);
    if (idx >= 0) {
      if (idx < minIdx) minIdx = idx;
      if (idx > maxIdx) maxIdx = idx;
    }
  }
  if (!Number.isFinite(minIdx) || maxIdx < 0) return null;
  const startKey = scopedItemKeys?.[minIdx];
  const endKey = scopedItemKeys?.[maxIdx];
  return {
    start: minIdx,
    end: maxIdx,
    ...(startKey ? { startKey } : {}),
    ...(endKey ? { endKey } : {}),
  };
}

/**
 * 按 6072e9be6 恢复（LP-0160）：将活跃划词选区起止及中间轮次 [start..end] 并入虚拟渲染切片（跨断层交由 gap spacer 占位，不盲目补齐无关中间轮次）；选区折叠后自动回收离屏行。
 */
export function mergeSelectionPinnedRange(baseIndices: readonly number[], pinnedRange: SelectionPinnedIndexRange | null, totalCount: number): number[] {
  if (!pinnedRange || totalCount <= 0) return [...baseIndices];
  const clampedStart = Math.max(0, Math.min(totalCount - 1, pinnedRange.start));
  const clampedEnd = Math.max(clampedStart, Math.min(totalCount - 1, pinnedRange.end));
  const indexSet = new Set<number>(baseIndices);
  const prevSize = indexSet.size;
  for (let i = clampedStart; i <= clampedEnd; i += 1) {
    indexSet.add(i);
  }
  if (indexSet.size === prevSize && baseIndices.length === prevSize) {
    return [...baseIndices];
  }
  return [...indexSet].sort((a, b) => a - b);
}

export interface VirtualizerScrollOffsetSyncTarget {
  scrollOffset: number | null;
  readonly range: { readonly startIndex: number; readonly endIndex: number } | null;
  readonly calculateRange: () => { readonly startIndex: number; readonly endIndex: number } | null;
  readonly options: { readonly onChange?: (instance: never, sync: boolean) => void };
}

/**
 * 程序化直写 DOM scrollEl.scrollTop 后同帧对齐 TanStack Virtual 的内部 scrollOffset：
 * 防止同帧后续元素 ResizeObserver 以补偿前旧 scrollOffset 重算可见区间而误卸载底部当前行或级联挂载上方未测高行。
 */
export function syncVirtualizerScrollOffset(virtualizer: VirtualizerScrollOffsetSyncTarget | null | undefined, nextScrollTop: number): void {
  if (!virtualizer || !Number.isFinite(nextScrollTop)) return;
  const clamped = Math.max(0, nextScrollTop);
  if (virtualizer.scrollOffset === clamped) return;
  const prevStart = virtualizer.range?.startIndex ?? null;
  const prevEnd = virtualizer.range?.endIndex ?? null;
  virtualizer.scrollOffset = clamped;
  const nextRange = virtualizer.calculateRange();
  const nextStart = nextRange?.startIndex ?? null;
  const nextEnd = nextRange?.endIndex ?? null;
  if (prevStart !== nextStart || prevEnd !== nextEnd) {
    virtualizer.options.onChange?.(virtualizer as never, false);
  }
}

/**
 * 按 6072e9be6 恢复（LP-0592）：旧位置 assets/harness/features/conversation/windowed-transcript.js:738-780 & history-view.js:454-522
 * 合并视口窗口、跨轮划词连续选区与受保护 Pin 行（编辑中、流式活跃、跳转/阅读锚点），任意距离均不卸载且不盲目挂载中间无关轮次。
 */
export function mergePinnedTranscriptIndices(
  baseIndices: readonly number[],
  {
    pinnedIndices,
    selectionRange,
    totalCount,
  }: {
    readonly pinnedIndices: readonly number[];
    readonly selectionRange: SelectionPinnedIndexRange | null;
    readonly totalCount: number;
  },
): number[] {
  const withSelection = mergeSelectionPinnedRange(baseIndices, selectionRange, totalCount);
  if (pinnedIndices.length === 0 || totalCount <= 0) return withSelection;
  const indexSet = new Set<number>(withSelection);
  for (const idx of pinnedIndices) {
    if (Number.isInteger(idx) && idx >= 0 && idx < totalCount) {
      indexSet.add(idx);
    }
  }
  if (indexSet.size === withSelection.length) return withSelection;
  return [...indexSet].sort((a, b) => a - b);
}

/**
 * 按 6072e9be6 恢复（LP-0559）：旧位置 assets/harness/features/conversation/history-state.js:94-129
 * 统一裁决顶部历史分页、失败重试与轮次断层加载按钮的禁用态、加载中文字切换与无冗余 title 约束。
 */
export function resolveHistoryLoadButtonState(
  button: {
    readonly label: string;
    readonly historyPage?: "older" | "newer" | "";
    readonly turnId?: string;
  },
  state: {
    readonly loading?: boolean;
    readonly loadingTurnId?: string | null;
    readonly loadingOlder?: boolean;
  },
): { readonly disabled: boolean; readonly text: string; readonly ariaLabel: string } {
  const loading = Boolean(state.loading);
  const loadingTurnId = state.loadingTurnId || "";
  const turnId = button.turnId || "";
  const historyPage = button.historyPage || "";
  const requested = loadingTurnId
    ? turnId === loadingTurnId
    : state.loadingOlder
      ? historyPage === "older" && !turnId
      : historyPage === "newer"
        ? false
        : !historyPage;
  return {
    disabled: loading,
    text: loading && requested ? "加载中…" : button.label,
    ariaLabel: button.label,
  };
}

/**
 * 按 6072e9be6 恢复（LP-0160）：旧位置 assets/harness/features/conversation/conversation-pane.js:1819,3063
 * 监听 document selectionchange 同步活跃跨轮划词选区 Pin 范围，dispose 时彻底移除监听。
 */
export function installTranscriptSelectionPinListener<T extends TranscriptRowItem>(
  doc:
    | {
        readonly getSelection?: () => SelectionLike | null;
        readonly addEventListener?: (type: string, listener: () => void) => void;
        readonly removeEventListener?: (type: string, listener: () => void) => void;
      }
    | null
    | undefined,
  getScrollEl: () => SelectionRootLike | null,
  getItems: () => readonly T[],
  onRangeChange: (next: SelectionPinnedIndexRange | null) => void,
  getScopedItemKeys?: () => readonly string[],
): () => void {
  if (!doc || typeof doc.addEventListener !== "function") return () => {};
  let prev: SelectionPinnedIndexRange | null = null;
  const handleSelectionChange = () => {
    const sel = typeof doc.getSelection === "function" ? doc.getSelection() : typeof globalThis.getSelection === "function" ? globalThis.getSelection() : null;
    const next = collectSelectionPinnedIndexRange(sel, getScrollEl(), getItems(), getScopedItemKeys?.());
    if (
      (prev?.start ?? -1) === (next?.start ?? -1) &&
      (prev?.end ?? -1) === (next?.end ?? -1) &&
      (prev?.startKey ?? "") === (next?.startKey ?? "") &&
      (prev?.endKey ?? "") === (next?.endKey ?? "")
    ) {
      return;
    }
    prev = next;
    onRangeChange(next);
  };
  doc.addEventListener("selectionchange", handleSelectionChange);
  return () => {
    doc.removeEventListener?.("selectionchange", handleSelectionChange);
  };
}

function applyShrinkBufferCssVar(el: HTMLElement | null, bufferPx: number): void {
  if (!el) return;
  if (bufferPx > 0) {
    el.style.setProperty("--messages-shrink-buffer", `${bufferPx}px`);
  } else {
    el.style.removeProperty("--messages-shrink-buffer");
  }
}

/**
 * 为会话条目生成按 sessionKey 隔离且会话内无碰撞的稳定行键（UIP-0124、UIP-0125）：
 * 防止不同会话（如多条 Antigravity 本地会话复用 agy-local-msg-N）共享 itemSizeCache 或复用 React 节点造成坐标错乱与重影叠画；
 * 同时并入 turnId 作用域，避免同一会话多轮复用轮内序号（如 agy-msg-5）在锚定查询或高度缓存中互覆，
 * 以及顶部 prepend「加载更早的消息」时重名序号发生漂移引发单格滚轮万像素跳变。
 */
function buildScopedTranscriptItemKeys<T extends TranscriptRowItem>(items: readonly T[], sessionKey: string | null): readonly string[] {
  const prefix = sessionKey ? `${sessionKey}\u0000` : "";
  const seen = new Map<string, number>();
  return items.map((item, index) => {
    const rawIdOrKey = String(item?.key ?? item?.id ?? index);
    const turnId =
      typeof (item as { readonly turnId?: string | null })?.turnId === "string" ? ((item as { readonly turnId?: string | null }).turnId ?? "").trim() : "";
    const rawKey = turnId ? `${turnId}\u0000${rawIdOrKey}` : rawIdOrKey;
    const count = seen.get(rawKey) ?? 0;
    seen.set(rawKey, count + 1);
    return count === 0 ? `${prefix}${rawKey}` : `${prefix}${rawKey}#${count}`;
  });
}

function findRowIndexByAnchorKey<T extends TranscriptRowItem>(items: readonly T[], scopedItemKeys: readonly string[], anchorKey: string): number {
  const keyIdx = scopedItemKeys.indexOf(anchorKey);
  if (keyIdx >= 0) return keyIdx;
  // 生产 DOM 捕获的锚点键含 \u0000 作用域前缀；未命中说明该行已不在列表，禁止回退匹配原始 item.id 撞到其他轮次的同名行。
  if (anchorKey.includes("\u0000")) return -1;
  return items.findIndex(item => item.id === anchorKey);
}

function captureTranscriptScrollSnapshot<T extends TranscriptRowItem>(
  el: HTMLElement,
  controller: ScrollAnchorController,
  items: readonly T[],
  scopedItemKeys: readonly string[],
  virtualizer: {
    readonly itemSizeCache: Map<unknown, number>;
    readonly isAtEnd: (threshold?: number) => boolean;
  },
  cachedItemSizes?: ReadonlyMap<string, number>,
  scrollTopOverride?: number,
  atEndOverride?: boolean,
): TranscriptScrollSnapshot {
  const state = controller.getState();
  const currentScrollTop = Math.max(0, typeof scrollTopOverride === "number" ? scrollTopOverride : el.scrollTop);
  const lastSyncedTop = controller.getLastScrollTop?.() ?? null;
  const uncompensatedGrowthOnly = lastSyncedTop !== null && currentScrollTop >= lastSyncedTop - PROGRAMMATIC_SCROLL_ECHO_EPSILON_PX;
  // 对齐 v0.1.3 基线 readingPosition（UIP-0273）并由库自带 isAtEnd() 判定距底：真实上滑离底超过 24px 时记录为非跟底；
  // 若处于贴底态且 scrollTop 并未上移（仅切离前流式吐字或列宽重排尚未经 ResizeObserver 补偿），保持 autoFollow=true 不被误污染。
  const atEnd = typeof atEndOverride === "boolean" ? atEndOverride : virtualizer.isAtEnd(BOTTOM_SNAP_THRESHOLD_PX + state.shrinkBufferPx);
  const autoFollow = state.autoFollow && (atEnd || uncompensatedGrowthOnly);
  if (cachedItemSizes) {
    return {
      scrollTop: currentScrollTop,
      autoFollow,
      ...(cachedItemSizes.size > 0 ? { itemSizes: cachedItemSizes } : {}),
    };
  }
  const itemSizes = new Map<string, number>();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const scopedKey = scopedItemKeys[i];
    if (!item || !scopedKey) continue;
    const measured = virtualizer.itemSizeCache.get(scopedKey);
    if (typeof measured === "number" && Number.isFinite(measured) && measured > 0) {
      itemSizes.set(scopedKey, measured);
    }
  }
  return {
    scrollTop: currentScrollTop,
    autoFollow,
    ...(itemSizes.size > 0 ? { itemSizes } : {}),
  };
}

function applyDetachedScrollRestore(
  el: HTMLElement,
  controller: ScrollAnchorController,
  targetScrollTop: number,
  onScrollTopWritten?: (scrollTop: number) => void,
): boolean {
  syncDockReserveForScrollElement(el);
  const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
  const writeRes = writeTranscriptScrollTop(el, targetScrollTop, {
    controller,
    source: "session-restore",
    onWritten: onScrollTopWritten,
  });
  if (!writeRes.wrote) {
    controller.markProgrammaticScroll();
    controller.syncScrollTop(el.scrollTop);
    onScrollTopWritten?.(el.scrollTop);
  }
  controller.onScroll({
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  });
  return maxScrollTop >= targetScrollTop - 1 && Math.abs(el.scrollTop - targetScrollTop) < 1;
}

/** 用户主动接管滚动意图：在从贴底跟随态切入上滑阅读的同一时刻同步捕获首帧阅读锚点，消除首帧 scroll 前的锚点真空期 */
function applyUserScrollIntentWithAnchor(controller: ScrollAnchorController, anchorExecutor: TranscriptAnchorExecutor, direction: "up" | "down"): void {
  const wasFollowing = controller.getState().autoFollow;
  anchorExecutor.onUserScrollIntent();
  const nextState = controller.onUserScrollIntent(direction);
  if (direction === "up" && wasFollowing && !nextState.autoFollow) {
    anchorExecutor.onUserScrollSettled();
  }
}

// 触屏与滚动方向反转消抖滞回阈值（px）：滤除减速停住时肉垫形变产生的 ±2~3px 反向微抖，同向拖动 0px 死区直通。
const TOUCH_REVERSAL_HYSTERESIS_PX = 4;

interface TouchGestureTrackingState {
  dir: -1 | 0 | 1;
  reversalAccumPx: number;
}

/** 计算经过方向反转滞回消抖（4px）后的有效滚动增量；返回 0 表示仍在微抖死区内，同向连续拖动 0px 死区直通。 */
function filterTouchReversalDelta(track: TouchGestureTrackingState, rawDelta: number): number {
  if (!Number.isFinite(rawDelta) || rawDelta === 0) return 0;
  const nextDir: -1 | 1 = rawDelta < 0 ? -1 : 1;
  if (track.dir === nextDir) {
    track.reversalAccumPx = 0;
    return rawDelta;
  }
  track.reversalAccumPx += rawDelta;
  if (Math.abs(track.reversalAccumPx) < TOUCH_REVERSAL_HYSTERESIS_PX) {
    return 0;
  }
  const effective = track.reversalAccumPx;
  track.dir = Math.sign(effective) < 0 ? -1 : 1;
  track.reversalAccumPx = 0;
  return effective;
}

/** 绑定原生滚轮/触控/滚动条/滚动事件与任务清单嵌套交接（从 VirtualizedTranscript 拆出，保持主组件紧凑可读） */
function createTaskPlanConversationScrollHandler(params: {
  readonly el: HTMLElement;
  readonly controller: ScrollAnchorController;
  readonly anchorExecutor: TranscriptAnchorExecutor;
  readonly onDirectGesture: () => void;
  readonly onCancelPending: () => void;
  readonly notifyUserScrollDelta: (
    deltaY: number,
    meta: {
      readonly scrollTop: number;
      readonly scrollHeight: number;
      readonly clientHeight: number;
      readonly source: "scroll" | "wheel" | "touch" | "taskPlan";
    },
  ) => unknown;
  readonly isBlocked: () => boolean;
  readonly onBottomBlocked: () => void;
}) {
  const { el, controller, anchorExecutor, onDirectGesture, onCancelPending, notifyUserScrollDelta, isBlocked, onBottomBlocked } = params;
  return (used: number, meta: { readonly atBottomDown?: boolean; readonly remaining?: number; readonly totalDelta: number }) => {
    onDirectGesture();
    if (used < 0) {
      onCancelPending();
      applyUserScrollIntentWithAnchor(controller, anchorExecutor, "up");
      // OPT-042 5.3 + 阶段 3.5 第 1 节：taskPlanScroll.ts 已通过 writeTranscriptScrollTop(..., { userInitiated: true }) 改写 scrollTop，
      // 紧随其后的 scroll 事件经 measureUserScrollDelta 自动计入一次用户位移，此处不重复通知。
      return;
    }
    if (used > 0 || meta.atBottomDown) {
      onCancelPending();
      applyUserScrollIntentWithAnchor(controller, anchorExecutor, "down");
      // 仅当会话本身也已到底、存在未消费的向下余量（无 scroll 事件）时补充通知收放控制器。
      const remaining = meta.atBottomDown ? Math.max(0, meta.remaining ?? 0) : 0;
      if (remaining > 0) {
        notifyUserScrollDelta(remaining, {
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          source: "taskPlan",
        });
      }
      if (meta.atBottomDown && isBlocked()) {
        onBottomBlocked();
      }
    }
  };
}

function useTranscriptScrollListeners({
  scrollContainerRef,
  listContainerRef,
  sessionKey,
  controller,
  anchorExecutor,
  followGlide,
  touchPointRef,
  isTouchActiveRef,
  pendingRestoreRef,
  pendingScrollTargetRef,
  isBlockedRef,
  onBottomBlockedRef,
  onUserScrollDeltaRef,
  onUserScrollRef,
  syncVirtualizerOffsetRef,
  onUserCancelPendingJump,
  scrollFollowToEnd,
  isAtEndWithBuffer,
  peekPreFlushScrollMetrics,
  clearPreFlushScrollMetrics,
  pendingUserScrollProbeRef,
  maybeTriggerTopLoadOlder,
  onAfterScroll,
  onHoldingFollowPressChange,
  restorePendingFollowHoldBeforeDeactivateRef,
}: {
  readonly scrollContainerRef: RefObject<HTMLDivElement | null>;
  readonly listContainerRef: RefObject<HTMLDivElement | null>;
  readonly sessionKey: string | null;
  readonly controller: ScrollAnchorController;
  readonly anchorExecutor: TranscriptAnchorExecutor;
  readonly followGlide: TranscriptFollowGlide;
  readonly touchPointRef: RefObject<{ x: number; y: number } | null>;
  readonly isTouchActiveRef: RefObject<boolean>;
  readonly pendingRestoreRef: RefObject<TranscriptScrollSnapshot | null>;
  readonly pendingScrollTargetRef: RefObject<PendingVirtualScrollTarget | null>;
  readonly isBlockedRef: RefObject<(() => boolean) | undefined>;
  readonly onBottomBlockedRef: RefObject<(() => void) | undefined>;
  readonly onUserScrollDeltaRef: RefObject<
    | ((
        deltaY: number,
        meta: {
          readonly scrollTop: number;
          readonly scrollHeight: number;
          readonly clientHeight: number;
          readonly source: "scroll" | "wheel" | "touch" | "taskPlan";
        },
      ) => { readonly expandedNow?: boolean } | void)
    | undefined
  >;
  readonly onUserScrollRef: RefObject<(() => void) | undefined>;
  readonly syncVirtualizerOffsetRef: RefObject<(scrollTop: number) => void>;
  readonly onUserCancelPendingJump: () => void;
  readonly scrollFollowToEnd: () => void;
  readonly isAtEndWithBuffer: (thresholdPx?: number) => boolean;
  readonly peekPreFlushScrollMetrics: () => PreFlushScrollMetrics | null;
  readonly clearPreFlushScrollMetrics: () => void;
  readonly pendingUserScrollProbeRef: RefObject<() => boolean>;
  readonly maybeTriggerTopLoadOlder: (scrollEl: HTMLElement, isProgrammatic: boolean, scrollingUp: boolean) => void;
  readonly onAfterScroll: (el: HTMLElement) => void;
  readonly onHoldingFollowPressChange: (holding: boolean) => void;
  readonly restorePendingFollowHoldBeforeDeactivateRef: RefObject<() => void>;
}): void {
  // 输出期间这两个回调每次更新都会换新引用。放进依赖会让监听每秒重建约 6 次，
  // “正在拖滚动条 / 正在划词 / 触屏惯性方向”这些写在闭包里的状态跟着丢失，用户上翻会被拉回底部；改为经 ref 读取最新回调。
  const latestScrollCallbacksRef = useRef({ maybeTriggerTopLoadOlder, onAfterScroll });
  useLayoutEffect(() => {
    latestScrollCallbacksRef.current = { maybeTriggerTopLoadOlder, onAfterScroll };
  }, [maybeTriggerTopLoadOlder, onAfterScroll]);

  // 用户要求流式输出期间手动滚动（尤其鼠标滚轮上滚）立即接管阅读位置，不再被自动拉回最新内容：（LP-0554 按 6072e9be6 恢复）
  // 统一在同一手势管线内先联动移动端输入区折叠/展开并施加展开容差，再做 24px 方向感知贴底复核与 250ms 滚轮连续性分层。
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;

    const scrollTrack: TouchGestureTrackingState = { dir: 0, reversalAccumPx: 0 };
    const wheelLayerTracker = createWheelScrollLayerTracker();
    const touchTrack: TouchGestureTrackingState = { dir: 0, reversalAccumPx: 0 };
    let touchMovedVertically = false;
    let touchDir: -1 | 0 | 1 = 0;
    // 左键在正文里按住时先停在原处，不跟着新内容往下滚：浏览器在“按下”到“第一次移动”之间只要页面滚动过，
    // 这次拖选就整个作废（之后每移动一下选区都归零）。平滑出字时页面几乎一直在滚，按真人手速拖选有六成选不中。
    // 阶段 3（第 5 条）：按下瞬间同步暂停平滑上移合成层位移而非直接取消，避免文字在 pointerdown→mousedown 之间跳走导致落点偏离；
    // 松手时没有选中文字、也没有往上翻，就取消过渡并立刻接着贴底；选中了就取消过渡并按冻结偏移无感落定阅读位。
    let pressedScrollTop: number | null = null;
    let userScrolledUpWhilePressed = false;
    const holdFollowWhilePressed = () => {
      if (!controller.getState().autoFollow) return;
      pressedScrollTop = el.scrollTop;
      userScrolledUpWhilePressed = false;
      onHoldingFollowPressChange(true);
      followGlide.pause(listContainerRef.current);
      applyUserScrollIntentWithAnchor(controller, anchorExecutor, "up");
    };
    const resumeFollowAfterPress = () => {
      const heldAt = pressedScrollTop;
      const scrolledUpByUser = userScrolledUpWhilePressed;
      pressedScrollTop = null;
      userScrolledUpWhilePressed = false;
      onHoldingFollowPressChange(false);
      const frozenOffset = followGlide.releasePaused();
      if (heldAt === null || controller.getState().autoFollow || el.clientHeight <= 0) return;
      const scrolledUp = scrolledUpByUser;
      const selection = window.getSelection();
      const hasSelectionInEl = Boolean(selection && !selection.isCollapsed && (el.contains(selection.anchorNode) || el.contains(selection.focusNode)));
      if (scrolledUp || hasSelectionInEl) {
        if (frozenOffset > 0.5) {
          writeTranscriptScrollTop(el, el.scrollTop - frozenOffset, {
            controller,
            source: "reading-anchor",
            onWritten: scrollTop => syncVirtualizerOffsetRef.current(scrollTop),
          });
          anchorExecutor.syncBaseline();
        }
        return;
      }
      controller.jumpToBottom();
      scrollFollowToEnd();
    };
    const interruptFollowPressHold = () => {
      const heldAt = pressedScrollTop;
      pressedScrollTop = null;
      userScrolledUpWhilePressed = false;
      onHoldingFollowPressChange(false);
      const frozenOffset = followGlide.releasePaused();
      if (heldAt === null || controller.getState().autoFollow || el.clientHeight <= 0) return;
      if (frozenOffset > 0.5) {
        writeTranscriptScrollTop(el, el.scrollTop - frozenOffset, {
          controller,
          source: "reading-anchor",
          onWritten: scrollTop => syncVirtualizerOffsetRef.current(scrollTop),
        });
        anchorExecutor.syncBaseline();
      }
    };
    // 阶段 3 返工（S3）：保活槽切出保存快照前，若左键正按住正文暂挂跟随且未上滚、未拖选出非空选区，先同步恢复按住前的 autoFollow，避免切回丢失贴底态。
    const restorePendingFollowHoldBeforeDeactivate = () => {
      const heldAt = pressedScrollTop;
      const scrolledUpByUser = userScrolledUpWhilePressed;
      pressedScrollTop = null;
      userScrolledUpWhilePressed = false;
      onHoldingFollowPressChange(false);
      const frozenOffset = followGlide.releasePaused();
      if (heldAt === null || controller.getState().autoFollow) return;
      const selection = typeof window !== "undefined" ? window.getSelection() : null;
      const hasSelectionInEl = Boolean(selection && !selection.isCollapsed && (el.contains(selection.anchorNode) || el.contains(selection.focusNode)));
      if (scrolledUpByUser || hasSelectionInEl) {
        if (frozenOffset > 0.5 && el.clientHeight > 0) {
          writeTranscriptScrollTop(el, el.scrollTop - frozenOffset, {
            controller,
            source: "reading-anchor",
            onWritten: scrollTop => syncVirtualizerOffsetRef.current(scrollTop),
          });
          anchorExecutor.syncBaseline();
        }
        return;
      }
      controller.jumpToBottom();
    };
    restorePendingFollowHoldBeforeDeactivateRef.current = restorePendingFollowHoldBeforeDeactivate;
    const interactionTracker = createUserScrollInteractionTracker({
      el,
      onContentPointerEnd: resumeFollowAfterPress,
      onContentPointerInterrupted: interruptFollowPressHold,
      getLastScrollTop: () => controller.getLastScrollTop?.() ?? null,
      onKeyboardFocusScrollUp: () => {
        pendingRestoreRef.current = null;
        onUserCancelPendingJump();
        followGlide.cancel();
        applyUserScrollIntentWithAnchor(controller, anchorExecutor, "up");
      },
    });
    pendingUserScrollProbeRef.current = () =>
      interactionTracker.isUserInitiatedOnScroll({
        isTouchActive: isTouchActiveRef.current,
        touchMovedVertically,
        touchDir,
      });
    // 监听状态机恢复跟随（点击“回到底部”、发送消息、切回 LIVE_TAIL 或回底重附着），
    // 在任何后续 scroll 到达前同步清掉向上的触屏方向与陈旧触屏残态：若流式拆包或虚拟行卸载导致 touchstart.target 脱离 DOM，
    // touchend 不会冒泡到滚动容器，不清理会导致 isTouchActiveRef && touchMovedVertically && touchDir<=0 永久阻断 scrollFollowToEnd。
    let prevAutoFollow = controller.getState().autoFollow;
    const unsubscribeFollow = controller.subscribe(nextState => {
      if (!prevAutoFollow && nextState.autoFollow) {
        if (touchDir <= 0) {
          touchDir = 0;
          isTouchActiveRef.current = false;
          touchMovedVertically = false;
          touchPointRef.current = null;
          touchTrack.dir = 0;
          touchTrack.reversalAccumPx = 0;
        }
        interactionTracker.clearOnAutoFollowResumed();
      }
      prevAutoFollow = nextState.autoFollow;
    });

    const notifyUserScrollDelta = (
      deltaY: number,
      meta: {
        readonly scrollTop: number;
        readonly scrollHeight: number;
        readonly clientHeight: number;
        readonly source: "scroll" | "wheel" | "touch" | "taskPlan";
      },
    ) => onUserScrollDeltaRef.current?.(deltaY, meta);

    // 按 6072e9be6 恢复（LP-0581）：挂载任务清单与所属会话之间的滚轮（250ms 同轮锁定）及触屏惯性交接控制器
    const taskPlanScrollHandle = mountTaskPlanScroll(el, {
      getScope: () => sessionKey ?? "",
      onConversationScroll: createTaskPlanConversationScrollHandler({
        el,
        controller,
        anchorExecutor,
        onDirectGesture: () => {
          touchDir = 0;
          interactionTracker.clearDirectGesture();
        },
        onCancelPending: () => {
          pendingRestoreRef.current = null;
          onUserCancelPendingJump();
        },
        notifyUserScrollDelta,
        isBlocked: () => isBlockedRef.current?.() === true,
        onBottomBlocked: () => {
          onBottomBlockedRef.current?.();
        },
      }),
    });

    const handleWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || taskPlanScrollHandled(event) || event.ctrlKey || event.metaKey) return;
      if (!Number.isFinite(event.deltaY) || event.deltaY === 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        return;
      }
      if (el.scrollHeight <= el.clientHeight + 1 && !(event.deltaY > 0 && isBlockedRef.current?.())) return;
      // 用户要求（task-plan-scroll.js:10 & conversation-pane.js:1766）：
      // 悬停在代码块 <pre>、.tool-body、任务清单等仍可内部滚动的子容器时由内层消费滚轮不误解锁外层跟底，
      // 且同一轮连续滚动（<= 250ms 间隔）不因清单经过鼠标而中途换层。
      const nestedCanConsume = canNestedVerticalScrollConsume(event.target, el, event.deltaY);
      if (wheelLayerTracker.resolveLayer(nestedCanConsume) === "nested") return;
      touchDir = 0;
      followGlide.cancel();
      interactionTracker.clearDirectGesture();
      pendingRestoreRef.current = null;
      onUserCancelPendingJump();
      applyUserScrollIntentWithAnchor(controller, anchorExecutor, event.deltaY < 0 ? "up" : "down");
      // OPT-042 5.3：滚轮引起的滚动统一由 scroll 事件 + measureUserScrollDelta 驱动收放，不在 wheel 里单独通知。
    };

    const handleTouchStart = (event: TouchEvent) => {
      const touch = event.touches.length === 1 ? event.touches[0] : null;
      touchPointRef.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
      isTouchActiveRef.current = Boolean(touch);
      scrollTrack.dir = 0;
      scrollTrack.reversalAccumPx = 0;
      touchTrack.dir = 0;
      touchTrack.reversalAccumPx = 0;
      touchMovedVertically = false;
      touchDir = 0;
      followGlide.cancel();
      interactionTracker.clearDirectGesture({ clearPointerDrag: true });
    };

    const reengageAtBottomWithVirtualizer = () => {
      controller.reengageAtBottomIfUnblocked?.({
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        isAtEnd: el.clientWidth > 0 ? thresholdPx => isAtEndWithBuffer(thresholdPx) : undefined,
      });
    };

    const handleTouchMove = (event: TouchEvent) => {
      if (event.defaultPrevented || taskPlanScrollHandled(event) || event.touches.length !== 1 || !touchPointRef.current) return;
      const touch = event.touches[0];
      if (!touch) return;
      const dx = touch.clientX - touchPointRef.current.x;
      const dy = touch.clientY - touchPointRef.current.y;
      if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
      touchPointRef.current = { x: touch.clientX, y: touch.clientY };
      if (Math.abs(dx) > Math.abs(dy)) return;
      const rawScrollDelta = -dy;
      if (el.scrollHeight <= el.clientHeight + 1 && !(rawScrollDelta > 0 && isBlockedRef.current?.())) return;
      if (canNestedVerticalScrollConsume(event.target, el, rawScrollDelta)) return;
      touchMovedVertically = true;
      const scrollDelta = filterTouchReversalDelta(touchTrack, rawScrollDelta);
      if (scrollDelta === 0) return;
      touchDir = scrollDelta < 0 ? -1 : 1;
      const shrinkBuf = controller.getState().shrinkBufferPx;
      const wasAtBottomEdge = scrollDelta > 0 && el.scrollHeight - shrinkBuf - el.clientHeight - el.scrollTop <= 2;
      pendingRestoreRef.current = null;
      onUserCancelPendingJump();
      applyUserScrollIntentWithAnchor(controller, anchorExecutor, scrollDelta < 0 ? "up" : "down");
      // OPT-042 5.3 & 5.8：正文滚动过程由 scroll 事件驱动收放；仅当已经到底还继续上推（没有 scroll 事件）时补充触摸位移，
      // 叠层后不再改写 scrollTop，仅保留完全展开后恢复跟底的调用。
      if (wasAtBottomEdge) {
        const gestureRes = notifyUserScrollDelta(scrollDelta, {
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          source: "touch",
        });
        if (gestureRes?.expandedNow) {
          reengageAtBottomWithVirtualizer();
        }
      }
    };

    const clearTouch = () => {
      const endedDir = touchTrack.dir;
      touchPointRef.current = null;
      isTouchActiveRef.current = false;
      touchTrack.dir = 0;
      touchTrack.reversalAccumPx = 0;
      touchMovedVertically = false;
      // 手指在会话底部（<= 24px）停止并松开时，若编辑框尚未展满且本轮手势非向上离底，从当前真实高度平滑补完展开并恢复贴底跟随。
      if (endedDir >= 0 && el.clientHeight > 0 && isBlockedRef.current?.()) {
        const atBottom =
          el.clientWidth > 0
            ? isAtEndWithBuffer(BOTTOM_SNAP_THRESHOLD_PX)
            : Math.max(0, el.scrollHeight - controller.getState().shrinkBufferPx - el.clientHeight - el.scrollTop) <= BOTTOM_SNAP_THRESHOLD_PX;
        if (endedDir > 0 && atBottom) {
          onBottomBlockedRef.current?.();
          reengageAtBottomWithVirtualizer();
        }
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      // 点击或拖拽滚动条时记录滚动条交互并解除程序滚动抑制，交由紧随其后的真实 scroll 方向判定上滑解除或下滑贴底，不再无条件强制按上滑解锁；
      // 正文主按键按下时同步追踪划词拖边滚动（阶段 1 1-5）。
      const kind = interactionTracker.onPointerDown(event);
      if (kind === "scrollbar") {
        pendingRestoreRef.current = null;
        onUserCancelPendingJump();
        controller.clearProgrammaticScroll();
        touchDir = 0;
        followGlide.cancel();
        anchorExecutor.onUserScrollIntent();
      } else if (kind === "content") {
        holdFollowWhilePressed();
      }
    };

    const handleScroll = () => {
      runWithFinallyCleanup(clearPreFlushScrollMetrics, () => {
        // 阶段 4（MUST-7）：优先复用同一次 scroll 事件中 observeElementOffset 在 flushSync(rerender) 脏化 DOM 前已采好的干净几何快照，
        // 避免新挂载数百 Shiki span 后 handleScroll 立即读 el.clientHeight/scrollHeight 触发强制同步重排。
        const preFlush = peekPreFlushScrollMetrics();
        if (!preFlush) {
          // 按 LP-0149：非切页容器高度缩至 0 时浏览器可能把 scrollTop 归零并触发 scroll，忽略零高度事件防误切 autoFollow 或清零 lastScrollTop。
          if (el.clientHeight <= 0) return;
        }
        const clientHeight = preFlush ? preFlush.clientHeight : el.clientHeight;
        const clientWidth = preFlush ? preFlush.clientWidth : el.clientWidth;
        const scrollHeight = preFlush ? preFlush.scrollHeight : el.scrollHeight;
        const scrollTop = preFlush ? preFlush.scrollTop : el.scrollTop;
        const maxTopBefore = Math.max(0, scrollHeight - clientHeight);
        const clampedTopBefore = Math.max(0, Math.min(maxTopBefore, scrollTop));
        const metrics = {
          scrollTop,
          scrollHeight,
          clientHeight,
        };
        const userInitiated = interactionTracker.isUserInitiatedOnScroll({
          isTouchActive: isTouchActiveRef.current,
          touchMovedVertically,
          touchDir,
        });
        const wasFollowingBeforeScroll = controller.getState().autoFollow;
        // OPT-042 5.3 & 坑点 4：用户位移必须在 controller.onScroll 更新 lastScrollTop 之前计算，
        // 统一覆盖手指滑动、松手惯性、拖滚动条、键盘翻页与任务清单交接，程序写入与浏览器往回夹均算 0；
        // 同时遵守阶段 1/3 原则：跟底态下非用户操作导致的排版骤缩（如元素隐藏/重排把 scrollTop 夹到 0）不得误触发编辑框收起，
        // 否则收起瞬间 isBlockedFromReengage() 变真会令紧随其后的 controller.onScroll 误退跟底。
        const rawUserDelta = measureUserScrollDelta(el, {
          ...metrics,
          lastScrollTop: controller.getLastScrollTop?.() ?? null,
          programmaticNavActive: controller.isProgrammaticNavigationActive(),
        });
        const isNonUserFollowClamp = wasFollowingBeforeScroll && !userInitiated && rawUserDelta < 0;
        const filteredUserDelta = isNonUserFollowClamp ? 0 : filterTouchReversalDelta(scrollTrack, rawUserDelta);
        if (filteredUserDelta !== 0) {
          notifyUserScrollDelta(filteredUserDelta, { ...metrics, source: "scroll" });
        }

        // 读取 notifyUserScrollDelta 之后的实时 autoFollow 状态（防止手机端展开复核已切回跟底），
        // 仅在同帧未 flushSync 或 flushSync 未改总高、未触及尾行且远离底边时零重排复用 preFlush.maxScrollOffset；
        // 否则回退实时 isAtEndWithBuffer，杜绝长尾行挂载误吸回或矮尾行漏贴底。
        const followingAfterDelta = controller.getState().autoFollow;
        const result = controller.onScroll({
          ...metrics,
          userInitiated,
          isAtEnd:
            clientWidth > 0
              ? thresholdPx => {
                  const shrinkBufferPx = controller.getState().shrinkBufferPx;
                  const resolvedThreshold = thresholdPx ?? BOTTOM_SNAP_THRESHOLD_PX;
                  return canReusePreFlushAtEndMetrics(preFlush, followingAfterDelta, shrinkBufferPx, resolvedThreshold)
                    ? Math.max(0, preFlush.maxScrollOffset - preFlush.scrollTop) <= resolvedThreshold + shrinkBufferPx
                    : isAtEndWithBuffer(thresholdPx);
                }
              : undefined,
        });
        interactionTracker.settleScrollEvent(result);
        if (!result.isProgrammatic && pressedScrollTop !== null && scrollTop < pressedScrollTop - 1) {
          userScrolledUpWhilePressed = true;
          onHoldingFollowPressChange(false);
        }
        // 已经恢复跟随（点了“回到底部”、发了消息）就说明上一次向上手势结束了；不清掉的话，之后排版把位置挤小会被当成用户上翻。
        if (
          shouldClearUpwardMomentum({
            isTouchActive: isTouchActiveRef.current,
            touchDir,
            clampedTop: clampedTopBefore,
            scrollingDown: result.scrollingDown,
            autoFollow: result.state.autoFollow,
          })
        ) {
          touchDir = 0;
        }
        if (result.trimmedBufferPx > 0) {
          applyShrinkBufferCssVar(el, result.state.shrinkBufferPx);
        }
        // 阶段 3 第 1 条：仅用户操作能解除跟随；非用户原因导致位置被排版挤小偏离底边时，继续由库自带 scrollToEnd 贴底。
        if (
          !result.isProgrammatic &&
          !userInitiated &&
          result.state.autoFollow &&
          !anchorExecutor.isInLayoutMotion() &&
          !anchorExecutor.isSkipFollowAlignActive() &&
          result.distanceFromBottom >= 1
        ) {
          scrollFollowToEnd();
        }
        if (!result.isProgrammatic) {
          pendingRestoreRef.current = null;
          anchorExecutor.onUserScrollSettled(preFlush ?? undefined);
          if (userInitiated || !result.state.autoFollow) {
            onUserScrollRef.current?.();
          }
        }
        const transientProgrammaticFollowGap = result.isProgrammatic && result.state.autoFollow && result.distanceFromBottom > BOTTOM_SNAP_THRESHOLD_PX;
        if (!transientProgrammaticFollowGap) {
          latestScrollCallbacksRef.current.onAfterScroll(el);
        }
        latestScrollCallbacksRef.current.maybeTriggerTopLoadOlder(el, result.isProgrammatic, result.scrollingUp);
      });
    };

    const handleScrollEnd = () => {
      if (!pendingScrollTargetRef.current) {
        controller.clearProgrammaticNavigation();
      }
    };

    el.addEventListener("wheel", handleWheel, { passive: true });
    el.addEventListener("touchstart", handleTouchStart, { passive: true });
    el.addEventListener("touchmove", handleTouchMove, { passive: true });
    el.addEventListener("touchend", clearTouch, { passive: true });
    el.addEventListener("touchcancel", clearTouch, { passive: true });
    el.addEventListener("pointerdown", handlePointerDown, { passive: true });
    el.addEventListener("scroll", handleScroll, { passive: true });
    el.addEventListener("scrollend", handleScrollEnd, { passive: true });

    return () => {
      pendingUserScrollProbeRef.current = () => false;
      restorePendingFollowHoldBeforeDeactivateRef.current = () => {};
      onHoldingFollowPressChange(false);
      followGlide.cancel();
      unsubscribeFollow();
      interactionTracker.dispose();
      taskPlanScrollHandle.dispose();
      el.removeEventListener("wheel", handleWheel);
      el.removeEventListener("touchstart", handleTouchStart);
      el.removeEventListener("touchmove", handleTouchMove);
      el.removeEventListener("touchend", clearTouch);
      el.removeEventListener("touchcancel", clearTouch);
      el.removeEventListener("pointerdown", handlePointerDown);
      el.removeEventListener("scroll", handleScroll);
      el.removeEventListener("scrollend", handleScrollEnd);
      clearPreFlushScrollMetrics();
    };
  }, [
    anchorExecutor,
    controller,
    peekPreFlushScrollMetrics,
    clearPreFlushScrollMetrics,
    followGlide,
    isAtEndWithBuffer,
    isBlockedRef,
    isTouchActiveRef,
    listContainerRef,
    onBottomBlockedRef,
    onHoldingFollowPressChange,
    onUserCancelPendingJump,
    onUserScrollDeltaRef,
    onUserScrollRef,
    pendingRestoreRef,
    pendingScrollTargetRef,
    pendingUserScrollProbeRef,
    restorePendingFollowHoldBeforeDeactivateRef,
    scrollContainerRef,
    scrollFollowToEnd,
    sessionKey,
    syncVirtualizerOffsetRef,
    touchPointRef,
  ]);
}

const MAX_LIVE_MEASURED_SIZES = 512;

function resolveTranscriptHeightSlotKey(item: TranscriptRowItem | null | undefined): string | null {
  if (!item || typeof item !== "object") return null;
  const rec = item as unknown as Record<string, unknown>;
  const id = typeof item.id === "string" ? item.id : "";
  if (rec.role === "user") {
    const rawCid =
      (typeof rec.clientId === "string" && rec.clientId) ||
      (typeof rec.clientUserMessageId === "string" && rec.clientUserMessageId) ||
      (typeof rec.serverClientUserMessageId === "string" && rec.serverClientUserMessageId) ||
      (id.startsWith("remote-confirmed-input:") ? id.slice("remote-confirmed-input:".length) : id);
    return rawCid ? `user:${rawCid}` : null;
  }
  return null;
}

function recordBoundedMapSize(map: Map<string, number>, key: string, size: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, size);
  while (map.size > MAX_LIVE_MEASURED_SIZES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

interface TranscriptVirtualizerSnapshot {
  readonly virtualItems: readonly VirtualItem[];
  readonly totalSize: number;
  readonly virtualizer: Virtualizer<HTMLDivElement, HTMLDivElement>;
}

interface PreFlushScrollMetrics {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly clientWidth: number;
  readonly maxScrollOffset: number;
  didFlushScrollRender: boolean;
  scrollHeightChanged: boolean;
  touchedTailRow: boolean;
}

const PRE_FLUSH_AT_END_SAFE_MARGIN_PX = 240;

function canReusePreFlushAtEndMetrics(
  preFlush: PreFlushScrollMetrics | null,
  autoFollow: boolean,
  shrinkBufferPx: number,
  thresholdPx: number = BOTTOM_SNAP_THRESHOLD_PX,
): preFlush is PreFlushScrollMetrics {
  if (!preFlush || autoFollow) return false;
  if (!preFlush.didFlushScrollRender) return true;
  if (preFlush.scrollHeightChanged || preFlush.touchedTailRow) return false;
  return preFlush.maxScrollOffset - preFlush.scrollTop > thresholdPx + shrinkBufferPx + PRE_FLUSH_AT_END_SAFE_MARGIN_PX;
}

/** 非 Hook 工具封装：确保 handleScroll 内回调抛错时仍必清 preFlushScrollMetrics，且不触发 React Compiler 对 Hook 内 try/finally 的 bailout。 */
function runWithFinallyCleanup(cleanup: () => void, fn: () => void): void {
  try {
    fn();
  } finally {
    cleanup();
  }
}

class TranscriptVirtualizerDriver {
  readonly instance: Virtualizer<HTMLDivElement, HTMLDivElement>;
  readonly follow: TranscriptFollowController;
  private measuringFromRef = false;
  private notifyingFromScrollOffset = false;
  private awaitingInitialBottomAnchor = false;
  preFlushScrollMetrics: PreFlushScrollMetrics | null = null;
  private liveMeasuredSessionKey: string | null;
  readonly liveMeasuredById = new Map<string, number>();
  readonly liveMeasuredBySlot = new Map<string, number>();
  savedItemSizes: ReadonlyMap<string, number> | null;
  scrollElement: HTMLDivElement | null = null;
  active = true;
  private readonly controller: ScrollAnchorController;
  private readonly anchorExecutor: TranscriptAnchorExecutor;
  isPendingUserScroll: () => boolean = () => false;

  constructor(
    initialSessionKey: string | null,
    initialSavedItemSizes: ReadonlyMap<string, number> | null,
    controller: ScrollAnchorController,
    anchorExecutor: TranscriptAnchorExecutor,
    initialOptions: Omit<VirtualizerOptions<HTMLDivElement, HTMLDivElement>, "getScrollElement" | "observeElementRect" | "observeElementOffset">,
    rerender: () => void,
    startRenderingFromBottom: boolean,
  ) {
    this.liveMeasuredSessionKey = initialSessionKey;
    this.savedItemSizes = initialSavedItemSizes;
    this.controller = controller;
    this.anchorExecutor = anchorExecutor;
    this.awaitingInitialBottomAnchor = startRenderingFromBottom && initialOptions.count === 0;
    const v = new Virtualizer<HTMLDivElement, HTMLDivElement>(this.buildResolvedOptions(initialOptions, rerender));
    // 阅读态由锚定执行器在 ResizeObserver 内对齐 readingAnchor，跟底态由 @tanstack/virtual-core 3.21 内置 anchorTo:"end" 接管
    v.shouldAdjustScrollPositionOnItemSizeChange = () => false;
    const baseMeasureElement = v.measureElement;
    v.measureElement = (node: HTMLDivElement | null) => {
      this.measuringFromRef = true;
      try {
        baseMeasureElement(node);
      } finally {
        this.measuringFromRef = false;
      }
    };
    this.instance = v;
    this.follow = createTranscriptFollowController({
      virtualizer: v,
      controller,
      anchorExecutor,
      getScrollElement: () => this.scrollElement,
      isActive: () => this.active,
      isPendingUserScroll: () => this.isPendingUserScroll(),
    });
  }

  private buildResolvedOptions(
    options: Omit<VirtualizerOptions<HTMLDivElement, HTMLDivElement>, "getScrollElement" | "observeElementRect" | "observeElementOffset">,
    rerender: () => void,
  ): VirtualizerOptions<HTMLDivElement, HTMLDivElement> {
    return {
      ...options,
      ...buildTranscriptFollowOptions(this.controller.getState().autoFollow && !this.anchorExecutor.isInLayoutMotion()),
      getScrollElement: () => this.scrollElement,
      // 阶段 1（1-7 ⑤ 跨组联动）：后台保活槽改为 display: none 后，浏览器会上报 0×0 尺寸并归零 scrollTop；
      // 隐藏态忽略 0×0 尺寸与偏移回调，保持隐藏前 scrollRect 与已挂载 DOM 行，消除切回首帧闪白与 E10 切回塌缩。
      observeElementRect: (instance, cb) =>
        observeElementRect(instance, rect => {
          if (!this.active || rect.width <= 0 || rect.height <= 0) return;
          cb(rect);
          this.follow.reconcileFollowToEndIfNeeded();
        }),
      observeElementOffset: (instance, cb) =>
        observeElementOffset(instance, (offset, isScrolling) => {
          const el = instance.scrollElement;
          if (!this.active || !el || el.clientWidth <= 0 || el.clientHeight <= 0) {
            this.preFlushScrollMetrics = null;
            return;
          }
          // 阶段 4（MUST-7）：仅在 scroll 事件（isScrolling=true）且 cb -> flushSync(rerender) 脏化 DOM 前采样本帧干净滚动几何，
          // 供同一 scroll 事件紧随其后的 handleScroll 在 finally 清空前零重排复用；并对比前后 totalSize 与未缓存行首测标记 scrollHeightChanged。
          const totalSizeBefore = instance.getTotalSize();
          if (isScrolling) {
            const clientHeight = el.clientHeight;
            const scrollHeight = el.scrollHeight;
            this.preFlushScrollMetrics = {
              scrollTop: el.scrollTop,
              scrollHeight,
              clientHeight,
              clientWidth: el.clientWidth,
              maxScrollOffset: Math.max(0, scrollHeight - clientHeight),
              didFlushScrollRender: false,
              scrollHeightChanged: false,
              touchedTailRow: false,
            };
          } else {
            this.preFlushScrollMetrics = null;
          }
          if (offset > 0) this.awaitingInitialBottomAnchor = false;
          this.notifyingFromScrollOffset = true;
          try {
            cb(offset, isScrolling);
            if (this.preFlushScrollMetrics) {
              if (Math.abs(instance.getTotalSize() - totalSizeBefore) >= 0.5) {
                this.preFlushScrollMetrics.scrollHeightChanged = true;
              }
              if (this.preFlushScrollMetrics.didFlushScrollRender) {
                const vItems = instance.getVirtualItems();
                const lastIdx = vItems.length > 0 ? vItems[vItems.length - 1]!.index : -1;
                if (lastIdx >= instance.options.count - 1) {
                  this.preFlushScrollMetrics.touchedTailRow = true;
                }
              }
            }
          } catch (error) {
            this.preFlushScrollMetrics = null;
            throw error;
          } finally {
            this.notifyingFromScrollOffset = false;
          }
        }),
      onChange: (inst, sync) => {
        // 正常文档流下仅在滚动事件同步换页时使用 flushSync 防止闪白；
        // ResizeObserver（anchorTo:"end" 的 resizeItem）回调内禁止 flushSync，否则会把待处理的下一段流式文本提前在写完 scrollTop 后同帧刷入 DOM 造成 1 帧错位。
        if (sync && this.notifyingFromScrollOffset && !this.measuringFromRef) {
          if (this.preFlushScrollMetrics) {
            this.preFlushScrollMetrics.didFlushScrollRender = true;
          }
          flushSync(rerender);
        } else {
          rerender();
        }
        options.onChange?.(inst, sync);
      },
    };
  }

  syncOptionsAndSnapshot(
    sessionKey: string | null,
    nextOptions: Omit<VirtualizerOptions<HTMLDivElement, HTMLDivElement>, "getScrollElement" | "observeElementRect" | "observeElementOffset">,
    rerender: () => void,
    startRenderingFromBottom: boolean,
  ): TranscriptVirtualizerSnapshot {
    if (this.liveMeasuredSessionKey !== sessionKey) {
      this.liveMeasuredSessionKey = sessionKey;
      this.liveMeasuredById.clear();
      this.liveMeasuredBySlot.clear();
      this.awaitingInitialBottomAnchor = startRenderingFromBottom;
    } else if (!startRenderingFromBottom) {
      this.awaitingInitialBottomAnchor = false;
    }
    this.instance.setOptions(this.buildResolvedOptions(nextOptions, rerender));
    if (this.awaitingInitialBottomAnchor && nextOptions.count > 0) {
      anchorVirtualizerToEstimatedBottom(this.instance);
      this.awaitingInitialBottomAnchor = false;
    }
    return {
      virtualItems: this.instance.getVirtualItems(),
      totalSize: this.instance.getTotalSize(),
      virtualizer: this.instance,
    };
  }

  pruneOffscreenMeasuredSizes<T extends TranscriptRowItem>(curItems: readonly T[], getItemKey: (index: number) => string | number): void {
    this.liveMeasuredBySlot.clear();
    const mountedKeys = new Set<string>();
    for (let i = 0; i < curItems.length; i += 1) {
      const key = getItemKey(i);
      if (this.instance.elementsCache.has(key)) {
        mountedKeys.add(String(key));
      } else {
        this.instance.itemSizeCache.delete(key);
      }
    }
    for (const key of [...this.liveMeasuredById.keys()]) {
      if (!mountedKeys.has(key)) {
        this.liveMeasuredById.delete(key);
      }
    }
  }
}

const VIRTUALIZER_DRIVERS_BY_TOKEN = new WeakMap<object, TranscriptVirtualizerDriver>();

function lookupVirtualizerMeasuredSize(driverToken: object, scopedKey: string, slotKey: string | null): number | null {
  const driver = VIRTUALIZER_DRIVERS_BY_TOKEN.get(driverToken);
  if (!driver) return null;
  const liveSize = driver.liveMeasuredById.get(scopedKey);
  if (typeof liveSize === "number" && Number.isFinite(liveSize) && liveSize > 0) return liveSize;
  const savedSize = driver.savedItemSizes?.get(scopedKey);
  if (typeof savedSize === "number" && Number.isFinite(savedSize) && savedSize > 0) return savedSize;
  const slotSize = slotKey ? driver.liveMeasuredBySlot.get(slotKey) : undefined;
  if (typeof slotSize === "number" && Number.isFinite(slotSize) && slotSize > 0) return slotSize;
  return null;
}

function recordVirtualizerMeasuredSize(driverToken: object, scopedKey: string | undefined, slotKey: string | null, measured: number): void {
  const driver = VIRTUALIZER_DRIVERS_BY_TOKEN.get(driverToken);
  if (!driver) return;
  if (scopedKey) recordBoundedMapSize(driver.liveMeasuredById, scopedKey, measured);
  if (slotKey) recordBoundedMapSize(driver.liveMeasuredBySlot, slotKey, measured);
}

/** 测量虚拟列表行高：离屏冻结项复用缓存防 0px 塌缩；ref 同步首测（!entry）命中历史实测缓存直接复用避免强制同步回流 */
function measureTranscriptVirtualRowElement<T extends TranscriptRowItem>(
  driverToken: object,
  items: readonly T[],
  scopedItemKeys: readonly string[],
  element: Element,
  entry: ResizeObserverEntry | undefined,
  instance: Virtualizer<HTMLDivElement, HTMLDivElement>,
): number {
  const indexAttr = element.getAttribute("data-index");
  const idx = indexAttr !== null ? Number(indexAttr) : NaN;
  const cachedSize = Number.isInteger(idx) ? instance.measurementsCache[idx]?.size : undefined;
  if (isElementOffscreenFrozen(element) && typeof cachedSize === "number" && cachedSize > 0) {
    return cachedSize;
  }
  const currentItem = Number.isInteger(idx) ? items[idx] : undefined;
  const scopedKey = Number.isInteger(idx) ? scopedItemKeys[idx] : undefined;
  const slotKey = currentItem?.id ? resolveTranscriptHeightSlotKey(currentItem) : null;
  if (!entry && scopedKey) {
    const knownMeasured = lookupVirtualizerMeasuredSize(driverToken, scopedKey, slotKey);
    if (knownMeasured !== null) return knownMeasured;
    // ref 同步首测未命中已知尺寸缓存时标记本帧总高可能改变，促使 handleScroll 回退实时 isAtEndWithBuffer。
    const driver = VIRTUALIZER_DRIVERS_BY_TOKEN.get(driverToken);
    if (driver?.preFlushScrollMetrics) {
      driver.preFlushScrollMetrics.scrollHeightChanged = true;
    }
  }
  const measured = entry?.borderBoxSize?.[0]?.blockSize ?? (typeof element.getBoundingClientRect === "function" ? element.getBoundingClientRect().height : 0);
  if (measured <= 0 && typeof cachedSize === "number" && cachedSize > 0) {
    return cachedSize;
  }
  if (measured > 0 && Number.isInteger(idx)) {
    recordVirtualizerMeasuredSize(driverToken, scopedKey, slotKey, measured);
  }
  return measured;
}

function syncVirtualizerDriverSnapshot(
  driverToken: object,
  _renderVersion: number,
  sessionKey: string | null,
  initialSavedItemSizes: ReadonlyMap<string, number> | null,
  controller: ScrollAnchorController,
  anchorExecutor: TranscriptAnchorExecutor,
  options: Omit<VirtualizerOptions<HTMLDivElement, HTMLDivElement>, "getScrollElement" | "observeElementRect" | "observeElementOffset">,
  rerender: () => void,
  startRenderingFromBottom: boolean,
): TranscriptVirtualizerSnapshot {
  let driver = VIRTUALIZER_DRIVERS_BY_TOKEN.get(driverToken);
  if (!driver) {
    driver = new TranscriptVirtualizerDriver(sessionKey, initialSavedItemSizes, controller, anchorExecutor, options, rerender, startRenderingFromBottom);
    VIRTUALIZER_DRIVERS_BY_TOKEN.set(driverToken, driver);
    return {
      virtualItems: driver.instance.getVirtualItems(),
      totalSize: driver.instance.getTotalSize(),
      virtualizer: driver.instance,
    };
  }
  return driver.syncOptionsAndSnapshot(sessionKey, options, rerender, startRenderingFromBottom);
}

/** 创建并配置会话正文虚拟列表实例（A2：关闭 TanStack 滚动补偿，并在阅读态保活锚点行连续区间） */
function useTranscriptVirtualizer<T extends TranscriptRowItem>({
  active,
  items,
  sessionKey,
  estimateSize,
  overscan,
  hasInitialDetachedRestore,
  resolvedInitialSnapshot,
  savedItemSizesRef,
  scrollContainerRef,
  runtimeItemsRef,
  pinnedItemIdSet,
  selectionPinnedRange,
  selectionPinTick,
  controller,
  anchorExecutor,
  followGlide,
  getReducedMotion,
  getListElement,
  pendingUserScrollProbeRef,
}: {
  readonly active: boolean;
  readonly items: readonly T[];
  readonly sessionKey: string | null;
  readonly estimateSize?: (index: number, item: T) => number;
  readonly overscan: number;
  readonly hasInitialDetachedRestore: boolean;
  readonly resolvedInitialSnapshot: TranscriptScrollSnapshot | null;
  readonly savedItemSizesRef: RefObject<ReadonlyMap<string, number> | null>;
  readonly scrollContainerRef: RefObject<HTMLDivElement | null>;
  readonly runtimeItemsRef: RefObject<readonly T[]>;
  readonly pinnedItemIdSet: ReadonlySet<string>;
  readonly selectionPinnedRange: SelectionPinnedIndexRange | null;
  readonly selectionPinTick: number;
  readonly controller: ScrollAnchorController;
  readonly anchorExecutor: TranscriptAnchorExecutor;
  readonly followGlide: TranscriptFollowGlide;
  readonly getReducedMotion: () => boolean;
  readonly getListElement: () => HTMLDivElement | null;
  readonly pendingUserScrollProbeRef: RefObject<() => boolean>;
}) {
  const [driverToken] = useState<object>(() => ({}));
  const [renderVersion, bumpRenderVersion] = useReducer((v: number) => v + 1, 0);
  const initialSavedItemSizes = resolvedInitialSnapshot?.itemSizes ?? null;

  const scopedItemKeys = useMemo(() => buildScopedTranscriptItemKeys(items, sessionKey), [items, sessionKey]);

  const estimateItemSize = useCallback(
    (index: number) => {
      const item = items[index];
      if (!item) return DEFAULT_ESTIMATED_ITEM_HEIGHT_PX;
      const scopedKey = scopedItemKeys[index] ?? String(index);
      const slotKey = resolveTranscriptHeightSlotKey(item);
      const cached = lookupVirtualizerMeasuredSize(driverToken, scopedKey, slotKey);
      if (cached !== null) return cached;
      const initialSaved = initialSavedItemSizes?.get(scopedKey);
      if (typeof initialSaved === "number" && Number.isFinite(initialSaved) && initialSaved > 0) {
        return initialSaved;
      }
      if (estimateSize) {
        const estimated = estimateSize(index, item);
        if (Number.isFinite(estimated) && estimated > 0) return estimated;
      }
      if (typeof item.estimatedHeight === "number" && Number.isFinite(item.estimatedHeight) && item.estimatedHeight > 0) {
        return item.estimatedHeight;
      }
      return DEFAULT_ESTIMATED_ITEM_HEIGHT_PX;
    },
    [driverToken, estimateSize, initialSavedItemSizes, items, scopedItemKeys],
  );

  const getItemKey = useCallback((index: number) => scopedItemKeys[index] ?? index, [scopedItemKeys]);

  // 阶段 3 第 1/4/5 条：TanStack 虚拟器的 scrollToFn 统一指向唯一写入函数 writeTranscriptScrollTop，
  // 跟底写完后同帧触发合成层平滑上移（非跟底写入则立即取消在途平滑过渡）。
  const handleVirtualizerScrollTo = useMemo(
    () =>
      createTranscriptVirtualizerScrollToFn({
        controller,
        anchorExecutor,
        getScrollElement: () => VIRTUALIZER_DRIVERS_BY_TOKEN.get(driverToken)?.scrollElement ?? null,
        isPendingUserScroll: () => VIRTUALIZER_DRIVERS_BY_TOKEN.get(driverToken)?.isPendingUserScroll() ?? false,
        onFollowScrollWritten: scrollEl => {
          followGlide.update(scrollEl, getListElement(), {
            following: controller.getState().autoFollow,
            reducedMotion: getReducedMotion(),
            inLayoutMotion: anchorExecutor.isInLayoutMotion(),
          });
        },
        onNonFollowScrollWritten: () => {
          followGlide.cancel();
        },
      }),
    [anchorExecutor, controller, driverToken, followGlide, getListElement, getReducedMotion],
  );

  const activePinSignature = useMemo(() => {
    const parts: string[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i] as (T & { readonly streaming?: boolean }) | undefined;
      if (!item) continue;
      if (pinnedItemIdSet.has(item.id) || item.streaming === true) {
        parts.push(`${i}:${item.id}`);
      }
    }
    return parts.join("|");
  }, [items, pinnedItemIdSet]);

  // 按 6072e9be6 恢复（LP-0592 / LP-0160）：保活当前阅读锚点、正在行内编辑、流式活跃、跳转锚点与跨轮划词选区行；
  // 依赖 selectionPinTick、selectionPinnedRange 与 activePinSignature 更新 rangeExtractor 引用，确保流式结束、编辑退出或选区释放后当帧立即回收离屏轮次。
  const rangeExtractor = useCallback(
    (range: Parameters<typeof defaultRangeExtractor>[0]) => {
      void selectionPinTick;
      void activePinSignature;
      const indices = clampTranscriptVisibleIndices(defaultRangeExtractor(range), DEFAULT_MAX_RENDER_TURNS);
      const pinnedIndices: number[] = [];
      if (indices.length > 0 && !controller.getState().autoFollow) {
        const anchor = anchorExecutor.getReadingAnchor();
        if (anchor) {
          const anchorIdx = findRowIndexByAnchorKey(items, scopedItemKeys, anchor.rowId);
          if (anchorIdx >= 0) pinnedIndices.push(anchorIdx);
        }
      }
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i] as (T & { readonly streaming?: boolean }) | undefined;
        if (!item) continue;
        if (pinnedItemIdSet.has(item.id) || item.streaming === true) {
          pinnedIndices.push(i);
        }
      }
      return mergePinnedTranscriptIndices(indices, {
        pinnedIndices,
        selectionRange: resolveSelectionPinnedIndexRange(selectionPinnedRange, scopedItemKeys),
        totalCount: items.length,
      });
    },
    [activePinSignature, anchorExecutor, controller, items, pinnedItemIdSet, scopedItemKeys, selectionPinnedRange, selectionPinTick],
  );

  const [initialFollowOffset] = useState(() => {
    if (hasInitialDetachedRestore) return Math.max(0, resolvedInitialSnapshot?.scrollTop ?? 0);
    if (items.length <= overscan * 2) return 0;
    let total = 0;
    for (let i = 0; i < items.length; i += 1) {
      total += estimateItemSize(i);
    }
    return Math.max(0, total);
  });

  const { virtualItems, totalSize, virtualizer } = syncVirtualizerDriverSnapshot(
    driverToken,
    renderVersion,
    sessionKey,
    initialSavedItemSizes,
    controller,
    anchorExecutor,
    {
      count: items.length,
      estimateSize: estimateItemSize,
      getItemKey,
      rangeExtractor,
      initialOffset: initialFollowOffset,
      scrollToFn: handleVirtualizerScrollTo,
      // 用户要求（OPT-025 / 2026-12-18 补充 Bug 3）：
      // 离屏冻结项启用 content-visibility: hidden 时沿用冻结前实测尺寸，严禁回写 0px 引发 totalSize 与 scrollTop 塌缩闪烁。
      measureElement: (element, entry, instance) => measureTranscriptVirtualRowElement(driverToken, items, scopedItemKeys, element, entry, instance),
      overscan,
    },
    bumpRenderVersion,
    !hasInitialDetachedRestore && controller.getState().autoFollow,
  );

  useLayoutEffect(() => {
    const driver = VIRTUALIZER_DRIVERS_BY_TOKEN.get(driverToken);
    if (!driver) return undefined;
    driver.scrollElement = scrollContainerRef.current;
    driver.active = active;
    return driver.instance._didMount();
  }, [driverToken, scrollContainerRef]);

  useLayoutEffect(() => {
    const driver = VIRTUALIZER_DRIVERS_BY_TOKEN.get(driverToken);
    if (!driver) return;
    driver.scrollElement = scrollContainerRef.current;
    driver.active = active;
    driver.savedItemSizes = savedItemSizesRef.current;
    driver.isPendingUserScroll = () => pendingUserScrollProbeRef.current();
    driver.instance._willUpdate();
  });

  // 仅在条目总数不变但末尾条目键原位替换时（如 pending-thinking 原位替换为 assistant，库自带 followOnAppend 仅在追加时触发）补齐贴底；
  // 普通同条流式更新交由库自带 ResizeObserver(resizeItem + anchorTo:"end") 同帧推进，避免提前建 scrollState 与后续 resizeItem 冲突。
  const prevTailSigRef = useRef<{ readonly count: number; readonly lastKey: string | null }>({
    count: items.length,
    lastKey: scopedItemKeys[items.length - 1] ?? null,
  });
  useLayoutEffect(() => {
    const nextCount = items.length;
    const nextLastKey = scopedItemKeys[nextCount - 1] ?? null;
    const prev = prevTailSigRef.current;
    prevTailSigRef.current = { count: nextCount, lastKey: nextLastKey };
    if (!active) return;
    if (nextCount > 0 && nextCount === prev.count && nextLastKey !== prev.lastKey) {
      VIRTUALIZER_DRIVERS_BY_TOKEN.get(driverToken)?.follow.reconcileFollowToEndIfNeeded();
    }
  }, [active, driverToken, items.length, scopedItemKeys]);

  const pruneOffscreenMeasuredSizes = useCallback(() => {
    const driver = VIRTUALIZER_DRIVERS_BY_TOKEN.get(driverToken);
    if (!driver) return;
    driver.savedItemSizes = null;
    driver.pruneOffscreenMeasuredSizes(runtimeItemsRef.current, getItemKey);
  }, [driverToken, getItemKey, runtimeItemsRef]);

  const scrollFollowToEnd = useCallback(() => {
    VIRTUALIZER_DRIVERS_BY_TOKEN.get(driverToken)?.follow.scrollToEndNow();
  }, [driverToken]);

  const syncFollowActive = useCallback(
    (nextFollow: boolean) => {
      VIRTUALIZER_DRIVERS_BY_TOKEN.get(driverToken)?.follow.syncFollowOptions(nextFollow);
    },
    [driverToken],
  );

  const pauseFollowForLayoutMotion = useCallback(() => {
    VIRTUALIZER_DRIVERS_BY_TOKEN.get(driverToken)?.follow.pauseForLayoutMotion();
  }, [driverToken]);

  const resumeFollowAfterLayoutMotion = useCallback(() => {
    VIRTUALIZER_DRIVERS_BY_TOKEN.get(driverToken)?.follow.resumeAfterLayoutMotion();
  }, [driverToken]);

  const isAtEndWithBuffer = useCallback(
    (thresholdPx?: number) => VIRTUALIZER_DRIVERS_BY_TOKEN.get(driverToken)?.follow.isAtEndWithBuffer(thresholdPx) ?? false,
    [driverToken],
  );

  const peekPreFlushScrollMetrics = useCallback(() => VIRTUALIZER_DRIVERS_BY_TOKEN.get(driverToken)?.preFlushScrollMetrics ?? null, [driverToken]);
  const clearPreFlushScrollMetrics = useCallback(() => {
    const driver = VIRTUALIZER_DRIVERS_BY_TOKEN.get(driverToken);
    if (driver) driver.preFlushScrollMetrics = null;
  }, [driverToken]);

  const handleMeasureVirtualRow = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      const listEl = node.parentElement;
      // 过渡冻结期间若虚拟列表新挂载行进入视口，立即标记 .layout-motion-visible 避免瞬隐闪白（解冻时由 offscreenFreeze 统一清除）。
      if (listEl?.classList.contains(LAYOUT_MOTION_FREEZE_CLASS) && node.getAttribute(LAYOUT_MOTION_FROZEN_ATTR) !== "true") {
        node.classList.add(LAYOUT_MOTION_VISIBLE_CLASS);
      }
      // 先交由锚定执行器注册观察，再注册至虚拟器，确保 W1 ResizeObserver 补偿始终先于虚拟器切片重算执行。
      anchorExecutor.observeRow(node);
      virtualizer.measureElement(node);
      return () => {
        anchorExecutor.unobserveRow(node);
      };
    },
    [anchorExecutor, virtualizer],
  );

  return {
    scopedItemKeys,
    virtualizer,
    virtualItems,
    totalSize,
    handleMeasureVirtualRow,
    pruneOffscreenMeasuredSizes,
    scrollFollowToEnd,
    syncFollowActive,
    pauseFollowForLayoutMotion,
    resumeFollowAfterLayoutMotion,
    isAtEndWithBuffer,
    peekPreFlushScrollMetrics,
    clearPreFlushScrollMetrics,
  };
}

/** 键盘方向键/翻页键意图识别（尊重内部可滚动容器与表单输入框） */
function handleTranscriptKeyDownEvent(
  event: KeyboardEvent<HTMLDivElement>,
  el: HTMLDivElement | null,
  pendingRestoreRef: { current: TranscriptScrollSnapshot | null },
  controller: ScrollAnchorController,
  anchorExecutor: TranscriptAnchorExecutor,
  onUserCancelPendingJump: () => void,
): void {
  if (!el || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
  if (isEditableEventTarget(event.target)) return;
  if (el.scrollHeight <= el.clientHeight + 1) return;

  const isUpKey = event.key === "ArrowUp" || event.key === "PageUp" || event.key === "Home" || (event.key === " " && event.shiftKey);
  const isDownKey = event.key === "ArrowDown" || event.key === "PageDown" || event.key === "End" || (event.key === " " && !event.shiftKey);
  if (!isUpKey && !isDownKey) return;

  const deltaY = isUpKey ? -1 : 1;
  if (canNestedVerticalScrollConsume(event.target, el, deltaY)) return;
  pendingRestoreRef.current = null;
  onUserCancelPendingJump();
  applyUserScrollIntentWithAnchor(controller, anchorExecutor, isUpKey ? "up" : "down");
}

function JumpToBottomButton({
  isRunning,
  reducedMotion,
  label,
  title,
  onClick,
}: {
  readonly isRunning: boolean;
  readonly reducedMotion: boolean;
  readonly label: string;
  readonly title: string;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-role="scroll-to-bottom"
      data-state={isRunning ? "working" : "latest"}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      aria-label={label}
      title={title}
      onClick={onClick}
      className={cn(
        // 按 v0.1.3 基线还原（UIP-0273 手机连带）：<=760px 统一收紧底距 10px（原 max-sm 为 640px 断点）
        // 按 v0.1.3 基线还原（UIP-0161）：按下态恢复 opacity: 0.65，配合 button 150ms ease 过渡提供点击反馈（桌面与手机共用）
        "scroll-to-bottom elves-focus-ring absolute bottom-3 left-1/2 z-[2] grid h-[var(--control-icon-size,32px)] w-[var(--control-icon-size,32px)] cursor-pointer select-none [-webkit-user-select:none] place-items-center rounded-full border-[1.5px] border-line bg-bg p-0 text-muted shadow-[0_2px_8px_rgba(0,0,0,0.13)] [transform:translateX(-50%)] active:enabled:opacity-65 max-[760px]:bottom-[10px]",
      )}
    >
      {isRunning ? (
        <span
          aria-hidden="true"
          className={cn(
            "scroll-working-dots pointer-events-none inline-flex items-center gap-[3.5px] text-fg-secondary",
            reducedMotion && "[&>span]:!animate-none",
          )}
        >
          <span className="h-[3.5px] w-[3.5px] rounded-full bg-current motion-reduce:!animate-none" />
          <span className="h-[3.5px] w-[3.5px] rounded-full bg-current motion-reduce:!animate-none" />
          <span className="h-[3.5px] w-[3.5px] rounded-full bg-current motion-reduce:!animate-none" />
        </span>
      ) : (
        <JumpBottomArrowIcon />
      )}
    </button>
  );
}

/**
 * 向下跳转箭头（与 `assets/harness/ui/icons.js` 线条规格一致）。
 * 不附加 `.ui-icon` 类名，避免命中旧 `conversation.css` `.scroll-to-bottom[data-state=latest]>.ui-icon` 的 180° 翻转规则导致箭头倒置。
 */
function JumpBottomArrowIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width={16}
      height={16}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="pointer-events-none shrink-0"
    >
      <path d="M12 5v14m6-6-6 6-6-6" />
    </svg>
  );
}

/** 顶部加载更早历史分页触发辅助（保持 VirtualizedTranscriptCore 紧凑 < 300 行） */
function triggerTopLoadOlderIfEligible(
  scrollEl: HTMLElement,
  isProgrammatic: boolean,
  scrollingUp: boolean,
  opts: {
    readonly onAtTopLoadOlder?: () => void | Promise<void>;
    readonly hasOlderItems: boolean;
    readonly isLoadingOlder: boolean;
    readonly olderLoadInFlightRef: { current: boolean };
    readonly itemCount: number;
    readonly topLoadThresholdPx: number;
    readonly controller: ScrollAnchorController;
  },
): void {
  if (
    isProgrammatic ||
    !opts.onAtTopLoadOlder ||
    !opts.hasOlderItems ||
    opts.isLoadingOlder ||
    opts.olderLoadInFlightRef.current ||
    opts.itemCount === 0 ||
    scrollEl.scrollHeight <= scrollEl.clientHeight + 1
  ) {
    return;
  }
  if (scrollEl.scrollTop <= opts.topLoadThresholdPx && (scrollingUp || !opts.controller.getState().autoFollow)) {
    opts.olderLoadInFlightRef.current = true;
    Promise.resolve(opts.onAtTopLoadOlder()).finally(() => {
      opts.olderLoadInFlightRef.current = false;
    });
  }
}

interface PendingVirtualScrollTarget {
  readonly targetId: string;
  readonly resolvedItemId: string;
  attempts: number;
  readonly maxAttempts: number;
}

const MAX_PENDING_VIRTUAL_SCROLL_ATTEMPTS = 16;

function findMountedRowElById(listEl: HTMLElement | null, itemId: string, itemKey?: string | null): HTMLElement | null {
  if (!listEl) return null;
  if (itemKey) {
    const escapedKey = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(itemKey) : itemKey.replace(/["\\]/g, "\\$&");
    const byKey = listEl.querySelector<HTMLElement>(`:scope > [data-index][data-row-key="${escapedKey}"]`);
    if (byKey) return byKey;
  }
  if (!itemId) return null;
  const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(itemId) : itemId.replace(/["\\]/g, "\\$&");
  const rowEl = listEl.querySelector<HTMLElement>(`:scope > [data-index][data-row-id="${escaped}"]`);
  return rowEl ?? null;
}

/**
 * 在 ResizeObserver 回调（W1）或 useLayoutEffect 内同步收敛待定位的虚拟列表目标：
 * - 目标行已挂载：计算居中钳位 scrollTop 并同步对齐，收敛完成（误差 < 1.5px 或达到钳位边界/重试上限）后
 *   取消 TanStack 残余 scrollState、捕获新视口阅读锚点并回调触发 1400ms 高亮脉冲；
 * - 目标行仍未挂载（前序行实测高度远超估算值）：按最新偏移重算并再次触发 scrollToIndex，零 setTimeout / 零 rAF 追帧。
 */
function reconcilePendingVirtualScrollTarget<T extends TranscriptRowItem>(params: {
  readonly scrollEl: HTMLElement | null;
  readonly listEl: HTMLElement | null;
  readonly items: readonly T[];
  readonly scopedItemKeys?: readonly string[];
  readonly pendingRef: { current: PendingVirtualScrollTarget | null };
  readonly controller: ScrollAnchorController;
  readonly anchorExecutor: TranscriptAnchorExecutor;
  readonly virtualizer: VirtualizerScrollOffsetSyncTarget & {
    readonly getOffsetForIndex: (index: number, align?: "auto" | "start" | "center" | "end") => readonly [number, string] | undefined;
    readonly scrollToIndex: (index: number, options?: { readonly align?: "auto" | "start" | "center" | "end" }) => void;
    readonly cancelScroll?: () => void;
  };
  readonly onTargetMounted?: (itemId: string, element: HTMLElement) => void;
}): boolean {
  const { scrollEl, listEl, items, scopedItemKeys, pendingRef, controller, anchorExecutor, virtualizer, onTargetMounted } = params;
  const pending = pendingRef.current;
  if (!pending || !scrollEl) return false;

  let idx = findTranscriptRowIndexForScroll(items, pending.resolvedItemId);
  if (idx < 0 && pending.targetId !== pending.resolvedItemId) {
    idx = findTranscriptRowIndexForScroll(items, pending.targetId);
  }
  if (idx < 0) {
    pendingRef.current = null;
    controller.clearProgrammaticNavigation();
    anchorExecutor.syncBaseline();
    return false;
  }

  const matchedItem = items[idx]!;
  const matchedKey = scopedItemKeys?.[idx] ?? null;
  const rowEl = findMountedRowElById(listEl, matchedItem.id, matchedKey);
  if (rowEl) {
    const targetEl = rowEl.querySelector<HTMLElement>("article[data-message-id]") ?? rowEl;
    const clampedTarget = computeCenteredScrollTopForElement(scrollEl, targetEl);
    if (Math.abs(clampedTarget - scrollEl.scrollTop) >= 1 && pending.attempts < pending.maxAttempts) {
      pending.attempts += 1;
      virtualizer.cancelScroll?.();
      writeTranscriptScrollTop(scrollEl, clampedTarget, {
        controller,
        source: "virtual-nav",
        onWritten: scrollTop => syncVirtualizerScrollOffset(virtualizer, scrollTop),
      });
    }
    const settledTarget = computeCenteredScrollTopForElement(scrollEl, targetEl);
    if (Math.abs(settledTarget - scrollEl.scrollTop) < 1.5 || pending.attempts >= pending.maxAttempts) {
      pendingRef.current = null;
      virtualizer.cancelScroll?.();
      controller.clearProgrammaticNavigation();
      // 优先锚定刚居中的目标行本身（使用唯一行键），防止同名 item.id 撞车或上方刚挂载的 overscan 行在后续测量变高时把目标顶离视口中心。
      anchorExecutor.syncBaseline(matchedKey ?? matchedItem.id);
      onTargetMounted?.(matchedItem.id, targetEl);
    }
    return true;
  }

  if (pending.attempts >= pending.maxAttempts) {
    pendingRef.current = null;
    controller.clearProgrammaticNavigation();
    anchorExecutor.syncBaseline();
    return false;
  }
  const offsetInfo = virtualizer.getOffsetForIndex(idx, "center");
  if (offsetInfo && Math.abs(offsetInfo[0] - scrollEl.scrollTop) >= 1) {
    pending.attempts += 1;
    controller.beginProgrammaticNavigation({ smooth: false });
    anchorExecutor.clearReadingAnchor();
    virtualizer.scrollToIndex(idx, { align: "center" });
  } else {
    pendingRef.current = null;
    controller.clearProgrammaticNavigation();
    anchorExecutor.syncBaseline();
  }
  return true;
}

/**
 * 基于 `@tanstack/react-virtual` 的动态高度会话正文虚拟滚动引擎。
 *
 * 严格集成 `createScrollAnchorController()`：
 * - 用户滚轮/触控/按键/滚动条拖拽上滑瞬间解除跟底；
 * - 悬停在 `<pre>`、`.tool-body`、`.tool-output`、`.turn-plan` 等仍可内滚的子容器时不误解锁外层跟底；
 * - ResponseSpacer `--messages-shrink-buffer` 吸收局部高度回缩并在禁止吸收交互与空态立即清零；
 * - 同行流式吐字位移 `< 1px` 抑制写 `scrollTop`，绝不打断平滑滚轮动画；
 * - 顶部加载更早历史时由锚定执行器通过阅读锚点在 ResizeObserver 回调中保持视口位置纹丝不动；
 * - 底部提供 Elves 同款 1.5px 外边框圆形「回到底部」按钮（执行中显示三个 3.5px 流体波浪圆点，严格遵守 `prefers-reduced-motion`）。
 */
interface TranscriptCoreRuntimeBridge {
  isBlocked?: () => boolean;
  onBottomBlocked?: () => void;
  isTouchActive: () => boolean;
  getScrollEl: () => HTMLDivElement | null;
  getListEl: () => HTMLDivElement | null;
  itemCount: number;
  isStreamingOrRunning: boolean;
  reducedMotion: boolean;
  onWidthChanged: () => void;
  onScrollTopWritten: (scrollTop: number) => void;
  onProgrammaticNavResize: (scrollEl: HTMLElement) => boolean;
  onEnterLayoutMotion: () => void;
  onExitLayoutMotion: () => void;
  onFollowReconcile: () => void;
}

const TRANSCRIPT_CORE_BRIDGES = new WeakMap<object, TranscriptCoreRuntimeBridge>();

function createTranscriptCoreEngines(
  bridgeToken: object,
  initialAutoFollow: boolean,
  initialItemCount: number,
  initialStreamingOrRunning: boolean,
  initialReducedMotion: boolean,
): {
  readonly controller: ScrollAnchorController;
  readonly anchorExecutor: TranscriptAnchorExecutor;
  readonly followGlide: TranscriptFollowGlide;
} {
  const bridge: TranscriptCoreRuntimeBridge = {
    isTouchActive: () => false,
    getScrollEl: () => null,
    getListEl: () => null,
    itemCount: initialItemCount,
    isStreamingOrRunning: initialStreamingOrRunning,
    reducedMotion: initialReducedMotion,
    onWidthChanged: () => {},
    onScrollTopWritten: () => {},
    onProgrammaticNavResize: () => false,
    onEnterLayoutMotion: () => {},
    onExitLayoutMotion: () => {},
    onFollowReconcile: () => {},
  };
  TRANSCRIPT_CORE_BRIDGES.set(bridgeToken, bridge);
  const followGlide = createTranscriptFollowGlide();
  const isReducedMotionNow = () =>
    bridge.reducedMotion ||
    (typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const controller = createScrollAnchorController({
    initialAutoFollow,
    isBlockedFromReengage: () => bridge.isBlocked?.() === true,
    onBottomScrollWhileBlocked: () => {
      // 手指仍按在屏幕上拖动时严禁越过手指跟手插值抢跑弹开编辑框，待松手（touchend）或松手后惯性滑到底部时再平滑补完。
      if (bridge.isTouchActive()) return;
      bridge.onBottomBlocked?.();
    },
  });
  const anchorExecutor = createTranscriptAnchorExecutor({
    controller,
    getScrollEl: () => bridge.getScrollEl(),
    getListEl: () => bridge.getListEl(),
    getRuntimeContext: () => ({
      itemCount: bridge.itemCount,
      isStreamingOrRunning: bridge.isStreamingOrRunning,
    }),
    onWidthChanged: () => bridge.onWidthChanged(),
    onScrollTopWritten: scrollTop => bridge.onScrollTopWritten(scrollTop),
    onApplyShrinkBuffer: (el, bufferPx) => applyShrinkBufferCssVar(el, bufferPx),
    onProgrammaticNavResize: scrollEl => bridge.onProgrammaticNavResize(scrollEl),
    onEnterLayoutMotion: () => bridge.onEnterLayoutMotion(),
    onExitLayoutMotion: () => bridge.onExitLayoutMotion(),
    onFollowReconcile: () => bridge.onFollowReconcile(),
    onLayoutSettled: (scrollEl, listEl, info) => {
      followGlide.update(scrollEl, listEl, {
        following: controller.getState().autoFollow,
        reducedMotion: isReducedMotionNow(),
        inLayoutMotion: info.inLayoutMotion,
        skipCollapseTransition: info.isManualNonAbsorb,
        skipListGlide: info.absorbedShrink === true,
      });
    },
    onCancelFollowGlide: shouldReset => {
      if (shouldReset) followGlide.reset();
      else if (!followGlide.isPaused()) followGlide.cancel();
    },
  });
  // 将推栏运动执行器桥接挂到 controller 上，供推栏协调器通过既有 scrollAnchorRef 或 DOM WeakMap 同步调用（无自定义事件、无 rAF 循环）
  controller.layoutMotion = anchorExecutor;
  return { controller, anchorExecutor, followGlide };
}

function bindScrollAnchorRefHandle(
  scrollAnchorRef: RefObject<ScrollAnchorController | null> | ((controller: ScrollAnchorController | null) => void),
  controller: ScrollAnchorController,
): () => void {
  if (typeof scrollAnchorRef === "function") {
    scrollAnchorRef(controller);
    return () => scrollAnchorRef(null);
  }
  const target = scrollAnchorRef as { current: ScrollAnchorController | null };
  target.current = controller;
  return () => {
    if (target.current === controller) {
      target.current = null;
    }
  };
}

function VirtualizedTranscriptCore<T extends TranscriptRowItem = TranscriptRowItem>({
  items,
  renderItem,
  estimateSize,
  overscan = DEFAULT_OVERSCAN,
  initialOverscan,
  active = true,
  isStreaming = false,
  isRunning = false,
  sessionKey = null,
  initialScrollSnapshot = null,
  scrollSnapshotStore = DEFAULT_TRANSCRIPT_SCROLL_SNAPSHOT_STORE,
  onScrollSnapshotChange,
  onAtTopLoadOlder,
  hasOlderItems = false,
  isLoadingOlder = false,
  topLoadThresholdPx = DEFAULT_TOP_LOAD_THRESHOLD_PX,
  emptyState,
  header,
  footer,
  className,
  scrollContainerClassName,
  contentClassName,
  scrollAnchorRef,
  onAutoFollowChange,
  nonAbsorbingResizeToken,
  preserveScrollResizeToken,
  userSendSignal,
  isBlockedFromReengage,
  onBottomScrollWhileBlocked,
  historyLoadingTurnId = null,
  pinnedItemIds,
  settledItemIds,
  onUserScrollDelta,
  onSyncDockReserve,
  floatingButtonPortalTarget = null,
  onUserScroll,
  onBeforeJumpToBottom,
  isDetached = false,
  onReturnToLatest,
  onReachedBottomRead,
  onRegisterScrollToItem,
  onVirtualScrollTargetMounted,
  jumpToBottomLabel = "跳转到最新消息",
  runningJumpToBottomLabel = "会话正在执行，跳转到最新消息",
  // 按 v0.1.3 基线还原（UIP-0138）：正文滚动容器默认无障碍名称恢复为「会话消息」（桌面与手机共用）
  "aria-label": ariaLabel = "会话消息",
}: VirtualizedTranscriptProps<T>) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const reducedMotion = useThemeStore(state => state.reducedMotion);

  const snapshotStorageKey = normalizeTranscriptScrollSnapshotKey(sessionKey);
  const resolvedInitialSnapshot = initialScrollSnapshot ?? (snapshotStorageKey ? scrollSnapshotStore.get(snapshotStorageKey) : null);
  const hasInitialDetachedRestore = Boolean(resolvedInitialSnapshot && !resolvedInitialSnapshot.autoFollow);
  const isBlockedRef = useRef(isBlockedFromReengage);
  const onBottomBlockedRef = useRef(onBottomScrollWhileBlocked);
  const onUserScrollDeltaRef = useRef(onUserScrollDelta);
  const onSyncDockReserveRef = useRef(onSyncDockReserve);
  const onUserScrollRef = useRef(onUserScroll);
  const onBeforeJumpToBottomRef = useRef(onBeforeJumpToBottom);
  const isDetachedRef = useRef(isDetached);
  const onReturnToLatestRef = useRef(onReturnToLatest);
  const onReachedBottomReadRef = useRef(onReachedBottomRead);
  const onVirtualScrollTargetMountedRef = useRef(onVirtualScrollTargetMounted);
  const pendingScrollTargetRef = useRef<PendingVirtualScrollTarget | null>(null);
  const cancelPendingJumpRef = useRef<(() => void) | null>(null);
  const pinnedItemIdSet = useMemo(() => new Set<string>(pinnedItemIds ?? []), [pinnedItemIds]);
  const [localLoadingOlder, setLocalLoadingOlder] = useState(false);
  const [bridgeToken] = useState<object>(() => ({}));
  const [{ controller, anchorExecutor, followGlide }] = useState(() =>
    createTranscriptCoreEngines(bridgeToken, !hasInitialDetachedRestore, items.length, isStreaming || isRunning, reducedMotion),
  );
  const getReducedMotionNow = useCallback(
    () =>
      Boolean(TRANSCRIPT_CORE_BRIDGES.get(bridgeToken)?.reducedMotion) ||
      (typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches),
    [bridgeToken],
  );
  const getListElementNow = useCallback(() => TRANSCRIPT_CORE_BRIDGES.get(bridgeToken)?.getListEl() ?? null, [bridgeToken]);
  const [anchorState, setAnchorState] = useState<ScrollAnchorState>(() => controller.getState());
  const selectionPinnedRangeRef = useRef<SelectionPinnedIndexRange | null>(null);
  const [selectionPinnedRange, setSelectionPinnedRange] = useState<SelectionPinnedIndexRange | null>(null);
  const latestScopedItemKeysRef = useRef<readonly string[]>([]);
  const [selectionPinTick, setSelectionPinTick] = useState(0);

  const prevAutoFollowRef = useRef<boolean>(anchorState.autoFollow);
  const prevSessionKeyRef = useRef<string | null>(sessionKey);
  const prevIsDetachedRef = useRef<boolean>(isDetached);
  const prevNonAbsorbingTokenRef = useRef<number | string | undefined>(nonAbsorbingResizeToken);
  const prevPreserveScrollTokenRef = useRef<number | string | undefined>(preserveScrollResizeToken);
  const prevUserSendSignalRef = useRef<number | undefined>(userSendSignal);
  const olderLoadInFlightRef = useRef<boolean>(false);
  const touchPointRef = useRef<{ x: number; y: number } | null>(null);
  const isTouchActiveRef = useRef<boolean>(false);
  const pendingRestoreRef = useRef<TranscriptScrollSnapshot | null>(hasInitialDetachedRestore ? resolvedInitialSnapshot : null);
  const reactivatedRestorePendingRef = useRef<boolean>(false);
  const savedItemSizesRef = useRef<ReadonlyMap<string, number> | null>(resolvedInitialSnapshot?.itemSizes ?? null);
  const didInitialPositionRef = useRef<boolean>(false);
  const onScrollSnapshotChangeRef = useRef(onScrollSnapshotChange);
  const runtimeItemsRef = useRef<readonly T[]>(items);
  const syncVirtualizerOffsetRef = useRef<(scrollTop: number) => void>(() => {});
  const mountedRowIndicesRef = useRef<ReadonlySet<number>>(new Set());
  const pendingUserScrollProbeRef = useRef<() => boolean>(() => false);
  const activeRef = useRef(active);
  const onAutoFollowChangeRef = useRef(onAutoFollowChange);

  const effectiveOverscan = useProgressiveOverscan({
    overscan,
    initialOverscan,
    active,
    itemsCount: items.length,
    sessionKey,
    didInitialPositionRef,
    pendingRestoreRef,
    anchorExecutor,
  });

  const {
    scopedItemKeys,
    virtualizer,
    virtualItems,
    totalSize,
    handleMeasureVirtualRow,
    pruneOffscreenMeasuredSizes,
    scrollFollowToEnd,
    syncFollowActive,
    pauseFollowForLayoutMotion,
    resumeFollowAfterLayoutMotion,
    isAtEndWithBuffer,
    peekPreFlushScrollMetrics,
    clearPreFlushScrollMetrics,
  } = useTranscriptVirtualizer({
    active,
    items,
    sessionKey,
    estimateSize,
    overscan: effectiveOverscan,
    hasInitialDetachedRestore,
    resolvedInitialSnapshot,
    savedItemSizesRef,
    scrollContainerRef,
    runtimeItemsRef,
    pinnedItemIdSet,
    selectionPinnedRange,
    selectionPinTick,
    controller,
    anchorExecutor,
    followGlide,
    getReducedMotion: getReducedMotionNow,
    getListElement: getListElementNow,
    pendingUserScrollProbeRef,
  });

  const mountedRowIndices = useMemo(() => new Set(virtualItems.map(row => row.index)), [virtualItems]);
  const topSpacerPx = virtualItems[0]?.start ?? 0;
  const bottomSpacerPx = Math.max(0, totalSize - (virtualItems[virtualItems.length - 1]?.end ?? 0));

  const latestSnapshotCtxRef = useRef({ sessionKey, items, scopedItemKeys, virtualizer, scrollSnapshotStore });

  const reconcilePendingJump = useCallback(
    (scrollEl: HTMLElement | null) =>
      reconcilePendingVirtualScrollTarget({
        scrollEl,
        listEl: listContainerRef.current,
        items: latestSnapshotCtxRef.current.items,
        scopedItemKeys: latestSnapshotCtxRef.current.scopedItemKeys,
        pendingRef: pendingScrollTargetRef,
        controller,
        anchorExecutor,
        virtualizer: latestSnapshotCtxRef.current.virtualizer,
        onTargetMounted: (itemId, el) => onVirtualScrollTargetMountedRef.current?.(itemId, el),
      }),
    [anchorExecutor, controller],
  );

  const handleUserCancelPendingJump = useCallback(() => {
    if (pendingScrollTargetRef.current) {
      pendingScrollTargetRef.current = null;
      latestSnapshotCtxRef.current.virtualizer.cancelScroll?.();
    }
  }, []);

  const handleSelectionPinChange = useCallback((next: SelectionPinnedIndexRange | null) => {
    const prev = selectionPinnedRangeRef.current;
    selectionPinnedRangeRef.current = next;
    setSelectionPinnedRange(next);
    const releasingOrShrinking = prev !== null && (next === null || next.start > prev.start || next.end < prev.end);
    if (releasingOrShrinking || !isSelectionRangeFullyMounted(next, mountedRowIndicesRef.current)) {
      setSelectionPinTick(tick => tick + 1);
    }
  }, []);

  // 绘制前集中同步运行期回调/上下文 ref 与核心引擎桥接（早于所有业务 useLayoutEffect，避免 render 期读写 ref）
  useLayoutEffect(() => {
    isBlockedRef.current = isBlockedFromReengage;
    onBottomBlockedRef.current = onBottomScrollWhileBlocked;
    onUserScrollDeltaRef.current = onUserScrollDelta;
    onSyncDockReserveRef.current = onSyncDockReserve;
    onUserScrollRef.current = onUserScroll;
    onBeforeJumpToBottomRef.current = onBeforeJumpToBottom;
    isDetachedRef.current = isDetached;
    onReturnToLatestRef.current = onReturnToLatest;
    onReachedBottomReadRef.current = onReachedBottomRead;
    onVirtualScrollTargetMountedRef.current = onVirtualScrollTargetMounted;
    onScrollSnapshotChangeRef.current = onScrollSnapshotChange;
    runtimeItemsRef.current = items;
    activeRef.current = active;
    onAutoFollowChangeRef.current = onAutoFollowChange;
    latestScopedItemKeysRef.current = scopedItemKeys;
    syncVirtualizerOffsetRef.current = scrollTop => syncVirtualizerScrollOffset(virtualizer, scrollTop);
    mountedRowIndicesRef.current = mountedRowIndices;
    latestSnapshotCtxRef.current = { sessionKey, items, scopedItemKeys, virtualizer, scrollSnapshotStore };
    cancelPendingJumpRef.current = handleUserCancelPendingJump;
    const bridge = TRANSCRIPT_CORE_BRIDGES.get(bridgeToken);
    if (bridge) {
      bridge.isBlocked = isBlockedFromReengage;
      bridge.onBottomBlocked = onBottomScrollWhileBlocked;
      bridge.isTouchActive = () => isTouchActiveRef.current;
      bridge.getScrollEl = () => scrollContainerRef.current;
      bridge.getListEl = () => listContainerRef.current;
      bridge.itemCount = items.length;
      bridge.isStreamingOrRunning = isStreaming || isRunning;
      bridge.reducedMotion = reducedMotion;
      bridge.onWidthChanged = () => {
        savedItemSizesRef.current = null;
        pruneOffscreenMeasuredSizes();
      };
      bridge.onScrollTopWritten = scrollTop => syncVirtualizerOffsetRef.current(scrollTop);
      bridge.onProgrammaticNavResize = scrollEl => reconcilePendingJump(scrollEl);
      bridge.onEnterLayoutMotion = () => {
        followGlide.cancel();
        pauseFollowForLayoutMotion();
      };
      bridge.onExitLayoutMotion = () => resumeFollowAfterLayoutMotion();
      bridge.onFollowReconcile = () => scrollFollowToEnd();
    }
  });

  useTranscriptAnchorRefAndObserverEffects({
    active,
    scrollContainerRef,
    scrollAnchorRef,
    controller,
    anchorExecutor,
    itemsLength: items.length,
    runtimeItemsRef,
    scopedItemKeysRef: latestScopedItemKeysRef,
    onSelectionPinChange: handleSelectionPinChange,
    scrollFollowToEnd,
  });

  // 订阅纯状态机变更（使用 useLayoutEffect 确保早于下方会话切回恢复钩子与 dock reconciler 注册，防止首帧 restore 触发的 showJumpToBottom 更新被订阅前丢失）
  useLayoutEffect(() => {
    const syncState = (nextState: ScrollAnchorState) => {
      syncFollowActive(nextState.autoFollow);
      if (!nextState.autoFollow && !followGlide.isPaused()) {
        followGlide.cancel();
      }
      applyShrinkBufferCssVar(scrollContainerRef.current, nextState.shrinkBufferPx);
      setAnchorState(prev =>
        prev.autoFollow === nextState.autoFollow && prev.showJumpToBottom === nextState.showJumpToBottom && prev.shrinkBufferPx === nextState.shrinkBufferPx
          ? prev
          : nextState,
      );
      if (prevAutoFollowRef.current !== nextState.autoFollow) {
        prevAutoFollowRef.current = nextState.autoFollow;
        if (activeRef.current) {
          onAutoFollowChangeRef.current?.(nextState.autoFollow);
        }
      }
    };
    const unsubscribe = controller.subscribe(syncState);
    syncState(controller.getState());
    return unsubscribe;
  }, [controller, syncFollowActive]);

  // R35-1：dock reconciler 必须位于 controller.subscribe(syncState) 之后；跨草稿切回离底会话时在最终留白写完的同帧重试恢复原 scrollTop，防前序小留白钳低偏移。
  useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return undefined;
    const unregSync = registerDockReserveSync(el, () => onSyncDockReserveRef.current?.(el));
    const unregReconcile = registerTranscriptDockReconciler(el, info => {
      if (anchorExecutor.isInLayoutMotion()) return;
      followGlide.cancel();
      if (controller.getState().autoFollow) {
        if (info.cutChanged) {
          applyShrinkBufferCssVar(el, 0);
        }
        scrollFollowToEnd();
        anchorExecutor.syncBaseline();
      } else {
        if (pendingRestoreRef.current && runtimeItemsRef.current.length > 0) {
          const settled = applyDetachedScrollRestore(el, controller, pendingRestoreRef.current.scrollTop, top => syncVirtualizerOffsetRef.current(top));
          if (settled || reactivatedRestorePendingRef.current) {
            pendingRestoreRef.current = null;
            reactivatedRestorePendingRef.current = false;
          }
        } else if (reactivatedRestorePendingRef.current) {
          reactivatedRestorePendingRef.current = false;
        }
        controller.syncJumpToBottomVisibility({
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
        });
        anchorExecutor.syncBaseline();
      }
    });
    return () => {
      unregSync();
      unregReconcile();
    };
  }, [anchorExecutor, controller, followGlide, scrollFollowToEnd]);

  useTranscriptScrollTargetEffects({
    active,
    scrollContainerRef,
    listContainerRef,
    items,
    virtualItems,
    pendingScrollTargetRef,
    latestSnapshotCtxRef,
    controller,
    anchorExecutor,
    onRegisterScrollToItem,
    reconcilePendingJump,
  });

  const persistCurrentSnapshot = useCallback(
    (
      targetSessionKey: string | null,
      el: HTMLElement | null,
      options?: { readonly lightweightScroll?: boolean; readonly scrollTop?: number; readonly clientHeight?: number; readonly atEnd?: boolean },
    ) => {
      const storageKey = normalizeTranscriptScrollSnapshotKey(targetSessionKey);
      const lightweightScroll = options?.lightweightScroll === true;
      const effectiveClientHeight = typeof options?.clientHeight === "number" ? options.clientHeight : (el?.clientHeight ?? 0);
      if (
        !targetSessionKey ||
        !storageKey ||
        !el ||
        !el.isConnected ||
        effectiveClientHeight <= 0 ||
        (!lightweightScroll && typeof el.closest === "function" && el.closest("[hidden]") !== null) ||
        pendingRestoreRef.current ||
        !didInitialPositionRef.current
      ) {
        return;
      }
      const ctx = latestSnapshotCtxRef.current;
      if (ctx.items.length === 0) return;
      const existingSizes = lightweightScroll ? ctx.scrollSnapshotStore.get(storageKey)?.itemSizes : undefined;
      const reuseSizes = lightweightScroll && existingSizes && existingSizes.size >= ctx.virtualizer.itemSizeCache.size ? existingSizes : undefined;
      const snapshot = captureTranscriptScrollSnapshot(
        el,
        controller,
        ctx.items,
        ctx.scopedItemKeys,
        ctx.virtualizer,
        reuseSizes,
        options?.scrollTop,
        options?.atEnd,
      );
      ctx.scrollSnapshotStore.set(storageKey, snapshot);
      onScrollSnapshotChangeRef.current?.(targetSessionKey, snapshot);
    },
    [controller],
  );

  const clearShrinkBuffer = useCallback((el: HTMLElement | null) => applyShrinkBufferCssVar(el, 0), []);
  const handleReactivatedAutoFollowSync = useCallback((nextFollow: boolean) => {
    if (!nextFollow) {
      onAutoFollowChangeRef.current?.(false);
    }
  }, []);

  useTranscriptSessionEffects({
    scrollContainerRef,
    sessionKey,
    initialScrollSnapshot,
    scrollSnapshotStore,
    itemsCount: items.length,
    totalSize,
    isDetached,
    userSendSignal,
    nonAbsorbingResizeToken,
    preserveScrollResizeToken,
    controller,
    anchorExecutor,
    virtualizer,
    prevSessionKeyRef,
    prevIsDetachedRef,
    prevUserSendSignalRef,
    prevNonAbsorbingTokenRef,
    prevPreserveScrollTokenRef,
    olderLoadInFlightRef,
    didInitialPositionRef,
    pendingRestoreRef,
    reactivatedRestorePendingRef,
    cancelPendingJumpRef,
    savedItemSizesRef,
    latestSnapshotCtxRef,
    persistCurrentSnapshot,
    scrollFollowToEnd,
  });

  const restorePendingFollowHoldBeforeDeactivateRef = useRef<() => void>(() => {});
  const persistSnapshotBeforeDeactivate = useCallback(
    (targetSessionKey: string | null, el: HTMLElement | null) => {
      clearPreFlushScrollMetrics();
      restorePendingFollowHoldBeforeDeactivateRef.current?.();
      persistCurrentSnapshot(targetSessionKey, el);
    },
    [clearPreFlushScrollMetrics, persistCurrentSnapshot],
  );
  const clearReactivatedRestore = useCallback(() => {
    reactivatedRestorePendingRef.current = false;
  }, []);
  const restoreDetachedOnReactivate = useCallback(
    (targetSessionKey: string | null, el: HTMLElement) => {
      const storageKey = normalizeTranscriptScrollSnapshotKey(targetSessionKey);
      const snap = storageKey ? latestSnapshotCtxRef.current.scrollSnapshotStore.get(storageKey) : null;
      if (!snap || snap.autoFollow) {
        reactivatedRestorePendingRef.current = false;
        return;
      }
      pendingRestoreRef.current = snap;
      reactivatedRestorePendingRef.current = true;
      if (runtimeItemsRef.current.length > 0) {
        const settled = applyDetachedScrollRestore(el, controller, snap.scrollTop, top => syncVirtualizerOffsetRef.current(top));
        if (settled) {
          pendingRestoreRef.current = null;
          reactivatedRestorePendingRef.current = false;
        }
      }
    },
    [controller],
  );

  useKeepAliveSlotActivationEffects({
    active,
    sessionKey,
    itemsCount: items.length,
    totalSize,
    scrollContainerRef,
    controller,
    anchorExecutor,
    persistCurrentSnapshot: persistSnapshotBeforeDeactivate,
    scrollFollowToEnd,
    clearShrinkBuffer,
    onDeactivateClearReactivatedRestore: clearReactivatedRestore,
    onReactivateRestoreDetached: restoreDetachedOnReactivate,
    onReactivatedAutoFollowSync: handleReactivatedAutoFollowSync,
  });

  const maybeTriggerTopLoadOlder = useCallback(
    (scrollEl: HTMLElement, isProgrammatic: boolean, scrollingUp: boolean) => {
      if (!activeRef.current) return;
      triggerTopLoadOlderIfEligible(scrollEl, isProgrammatic, scrollingUp, {
        onAtTopLoadOlder,
        hasOlderItems,
        isLoadingOlder,
        olderLoadInFlightRef,
        itemCount: items.length,
        topLoadThresholdPx,
        controller,
      });
    },
    [controller, hasOlderItems, isLoadingOlder, items.length, onAtTopLoadOlder, topLoadThresholdPx],
  );

  const handleAfterScroll = useCallback(
    (el: HTMLElement) => {
      if (!activeRef.current) return;
      const preFlush = peekPreFlushScrollMetrics();
      const state = controller.getState();
      const atEnd = canReusePreFlushAtEndMetrics(preFlush, state.autoFollow, state.shrinkBufferPx)
        ? Math.max(0, preFlush.maxScrollOffset - preFlush.scrollTop) <= BOTTOM_SNAP_THRESHOLD_PX + state.shrinkBufferPx
        : undefined;
      persistCurrentSnapshot(latestSnapshotCtxRef.current.sessionKey, el, {
        lightweightScroll: true,
        scrollTop: preFlush?.scrollTop,
        clientHeight: preFlush?.clientHeight,
        atEnd,
      });
    },
    [controller, peekPreFlushScrollMetrics, persistCurrentSnapshot],
  );

  const [holdingFollowPress, setHoldingFollowPress] = useState(false);

  useTranscriptScrollListeners({
    scrollContainerRef,
    listContainerRef,
    sessionKey,
    controller,
    anchorExecutor,
    followGlide,
    touchPointRef,
    isTouchActiveRef,
    pendingRestoreRef,
    pendingScrollTargetRef,
    isBlockedRef,
    onBottomBlockedRef,
    onUserScrollDeltaRef,
    onUserScrollRef,
    syncVirtualizerOffsetRef,
    onUserCancelPendingJump: handleUserCancelPendingJump,
    scrollFollowToEnd,
    isAtEndWithBuffer,
    peekPreFlushScrollMetrics,
    clearPreFlushScrollMetrics,
    pendingUserScrollProbeRef,
    maybeTriggerTopLoadOlder,
    onAfterScroll: handleAfterScroll,
    onHoldingFollowPressChange: setHoldingFollowPress,
    restorePendingFollowHoldBeforeDeactivateRef,
  });

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      followGlide.cancel();
      handleTranscriptKeyDownEvent(event, scrollContainerRef.current, pendingRestoreRef, controller, anchorExecutor, handleUserCancelPendingJump);
    },
    [anchorExecutor, controller, followGlide, handleUserCancelPendingJump],
  );

  const handleJumpToBottomClick = useCallback(() => {
    // 按 6072e9be6 恢复（LP-0554）：旧位置 assets/harness/features/conversation/conversation-pane.js:1823-1840
    // DETACHED 模式点击回底按钮直接走 returnToLiveTail 回归实时尾端，不走本地滚底也不上报已读；
    // LIVE_TAIL 模式展开折叠输入区、恢复 autoFollow、清收缩缓冲并经库自带 scrollToEnd 滚底后触发 triggerReachedBottomRead。
    handleUserCancelPendingJump();
    if (isDetachedRef.current && typeof onReturnToLatestRef.current === "function") {
      onReturnToLatestRef.current();
      return;
    }
    onBeforeJumpToBottomRef.current?.();
    pendingRestoreRef.current = null;
    controller.jumpToBottom();
    const el = scrollContainerRef.current;
    applyShrinkBufferCssVar(el, 0);
    scrollFollowToEnd();
    anchorExecutor.syncBaseline();
    persistCurrentSnapshot(sessionKey, el);
    onReachedBottomReadRef.current?.();
  }, [anchorExecutor, controller, handleUserCancelPendingJump, persistCurrentSnapshot, scrollFollowToEnd, sessionKey]);

  const effectiveOlderLoading = isLoadingOlder || localLoadingOlder;
  // 按 6072e9be6 恢复（LP-0559）：拆分会话顶部翻页与单轮过程记录补载锁，单轮 itemCursor 在途时不锁死顶部「加载更早的消息」按钮。
  const olderButtonState = resolveHistoryLoadButtonState(
    { label: "加载更早的消息", historyPage: "older", turnId: "" },
    { loading: effectiveOlderLoading, loadingOlder: effectiveOlderLoading, loadingTurnId: "" },
  );
  const handleManualLoadOlderClick = useCallback(() => {
    if (!activeRef.current || !onAtTopLoadOlder || effectiveOlderLoading || olderLoadInFlightRef.current) return;
    olderLoadInFlightRef.current = true;
    setLocalLoadingOlder(true);
    Promise.resolve(onAtTopLoadOlder()).finally(() => {
      olderLoadInFlightRef.current = false;
      setLocalLoadingOlder(false);
    });
  }, [effectiveOlderLoading, onAtTopLoadOlder]);

  // 直接消费容器上的 CSS 变量 --messages-shrink-buffer，与 applyShrinkBufferCssVar 同帧生效，消除 1 帧渲染脱节
  const spacerStyle: CSSProperties = {
    height: "var(--messages-shrink-buffer, 0px)",
  };

  const showButton = shouldShowJumpToBottomButton({
    isDetached,
    showJumpToBottom: anchorState.showJumpToBottom && !holdingFollowPress,
    itemsLength: items.length,
  });
  const buttonLabel = isRunning ? runningJumpToBottomLabel : jumpToBottomLabel;
  const buttonTitle = isRunning ? "会话正在执行，回到最新消息" : "回到最新消息";

  return (
    <div
      data-engine="virtual-transcript"
      data-keepalive-active={active ? "true" : "false"}
      data-auto-follow={anchorState.autoFollow ? "true" : "false"}
      data-streaming={isStreaming ? "true" : "false"}
      // 按 v0.1.3 基线还原（UIP-0136）：.messages-shell 恢复默认 flex-direction: row（桌面与手机共用）
      className={cn("messages-shell relative flex min-h-0 min-w-0 flex-1", className)}
    >
      <div
        ref={scrollContainerRef}
        role={active ? "log" : "presentation"}
        aria-label={active ? ariaLabel : undefined}
        aria-live="off"
        tabIndex={active ? 0 : -1}
        onKeyDown={active ? handleKeyDown : undefined}
        className={cn(
          // 按 v0.1.3 基线还原（UIP-0137）：[role="log"] 恢复 overflow: auto（overflow-x: auto）与默认 position: static（桌面与手机共用）
          "min-h-0 flex-1 overflow-auto [overflow-anchor:none] [scrollbar-width:thin] outline-none",
          scrollContainerClassName,
        )}
      >
        {header}

        {/* 按 6072e9be6 恢复（LP-0559）：顶部可见历史分页加载按钮，带可见文字不重复弹出原生 title 提示，仅保留 aria-label */}
        {hasOlderItems && items.length > 0 && onAtTopLoadOlder ? (
          <button
            type="button"
            data-role="history-load-older"
            data-history-load="true"
            data-history-page="older"
            data-turn-id=""
            data-label="加载更早的消息"
            aria-label={olderButtonState.ariaLabel}
            tabIndex={active ? 0 : -1}
            disabled={olderButtonState.disabled}
            onClick={handleManualLoadOlderClick}
            className="load-more history-load elves-focus-ring mx-auto my-2 flex min-w-[128px] cursor-pointer items-center justify-center rounded-full border border-line bg-surface px-3.5 py-1.5 text-[length:var(--control-font-size-sm,12px)] font-medium text-fg-secondary hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-55"
          >
            {olderButtonState.text}
          </button>
        ) : null}

        {items.length === 0 ? (
          (emptyState ?? null)
        ) : (
          // 阶段 3 第 5 条（平滑上移示例.ts 避坑 1）：列表外层必须包一层 overflow-y: clip，否则平滑上移的合成层 translateY 会撑高滚动区域导致写底冲过头。
          <div data-role="virtual-transcript-clip" className="w-full shrink-0 [overflow-y:clip]">
            <TranscriptRowsList
              listContainerRef={listContainerRef}
              contentClassName={contentClassName}
              topSpacerPx={topSpacerPx}
              bottomSpacerPx={bottomSpacerPx}
              virtualItems={virtualItems}
              items={items}
              pinnedItemIdSet={pinnedItemIdSet}
              settledItemIds={settledItemIds}
              handleMeasureVirtualRow={handleMeasureVirtualRow}
              renderItem={renderItem}
            />
          </div>
        )}

        {footer}

        {/* ResponseSpacer 底部收缩缓冲占位（与容器 --messages-shrink-buffer 同步，消除局部回缩引起的整页跳动） */}
        <div data-role="response-spacer" aria-hidden="true" className="pointer-events-none w-full shrink-0" style={spacerStyle} />
      </div>

      {/* 用户要求（docs/product-standards/sessions/conversation.md#消息区跳转按钮 & OPT-042 5.7）：
          消息区底部圆形跳转按钮对齐消息列/输入框内容中轴、外边框统一 1.5px；执行中显示三个 3.5px 流体波浪圆点（柔和前景色），
          其余状态显示向下箭头，严格遵守 prefers-reduced-motion 降级静止，显现阈值 > 100px 且与 autoFollow 解耦；
          带停靠区的激活会话通过 Portal 挂到 [data-role="composer-dock-stage"] 随停靠区上移，子智能体与无停靠区单测留在原处。 */}
      {showButton ? (
        floatingButtonPortalTarget && active ? (
          createPortal(
            <JumpToBottomButton
              isRunning={isRunning}
              reducedMotion={reducedMotion}
              label={buttonLabel}
              title={buttonTitle}
              onClick={handleJumpToBottomClick}
            />,
            floatingButtonPortalTarget,
          )
        ) : !floatingButtonPortalTarget ? (
          <JumpToBottomButton isRunning={isRunning} reducedMotion={reducedMotion} label={buttonLabel} title={buttonTitle} onClick={handleJumpToBottomClick} />
        ) : null
      ) : null}
    </div>
  );
}

/**
 * A1 正常文档流消息行列表：上下两个占位块夹持连续已挂载消息行。
 *
 * 用户要求（UI-021 / OPT-025，详见 docs/architecture/transcript-layout-and-scroll-anchor.md）：
 * 已挂载消息在上下两个占位块之间按正常文档流排列，由浏览器当帧决定上下位置；
 * 列表容器不设固定 height，行上禁止 position:absolute / transform / 纵向外边距，禁止以时间窗口或 rAF 追帧弥补定位。
 * 需同步核对：transcriptAnchorExecutor.ts、panelMotionAnchorOrchestrator.ts、offscreenFreeze.ts、workspace-app.css。
 */
function TranscriptRowsList<T extends TranscriptRowItem>({
  listContainerRef,
  contentClassName,
  topSpacerPx,
  bottomSpacerPx,
  virtualItems,
  items,
  pinnedItemIdSet,
  settledItemIds,
  handleMeasureVirtualRow,
  renderItem,
}: {
  readonly listContainerRef: RefObject<HTMLDivElement | null>;
  readonly contentClassName?: string;
  readonly topSpacerPx: number;
  readonly bottomSpacerPx: number;
  readonly virtualItems: ReadonlyArray<{ readonly key: string | number | bigint; readonly index: number; readonly start: number; readonly end: number }>;
  readonly items: readonly T[];
  readonly pinnedItemIdSet: ReadonlySet<string>;
  readonly settledItemIds?: ReadonlySet<string>;
  readonly handleMeasureVirtualRow: (node: HTMLDivElement | null) => (() => void) | undefined;
  readonly renderItem: (item: T, index: number) => ReactNode;
}) {
  const renderedNodes: ReactNode[] = [];
  for (let i = 0; i < virtualItems.length; i += 1) {
    const virtualRow = virtualItems[i]!;
    const prevRow = i > 0 ? virtualItems[i - 1]! : null;
    if (prevRow && virtualRow.index > prevRow.index + 1) {
      const gapHeight = Math.max(0, virtualRow.start - prevRow.end);
      if (gapHeight > 0) {
        renderedNodes.push(
          <div
            key={`gap:${prevRow.index}:${virtualRow.index}`}
            data-role="transcript-spacer"
            data-edge="gap"
            aria-hidden="true"
            className="pointer-events-none w-full shrink-0"
            style={{ height: `${gapHeight}px` }}
          />,
        );
      }
    }
    const item = items[virtualRow.index];
    if (!item) continue;
    const itemMeta = item as T & { readonly turnId?: string | null; readonly streaming?: boolean };
    const isPinned = pinnedItemIdSet.has(item.id) || itemMeta.streaming === true;
    // 按 6072e9be6 恢复（LP-0294）：旧位置 assets/harness/features/conversation/history-view.js:952-967；仅给历史终态非活跃非编辑无审批条目加 .is-settled-turn。
    const isSettled = Boolean(settledItemIds?.has(item.id)) && !isPinned;
    renderedNodes.push(
      <div
        key={String(virtualRow.key)}
        data-index={virtualRow.index}
        data-row-id={item.id}
        data-row-key={String(virtualRow.key)}
        data-row-role={itemMeta.role ?? undefined}
        data-row-streaming={itemMeta.streaming === true ? "true" : undefined}
        data-turn-id={itemMeta.turnId ?? undefined}
        data-pinned={isPinned ? "true" : undefined}
        ref={handleMeasureVirtualRow}
        className={cn("message-turn-item w-full shrink-0", isSettled && "is-settled-turn")}
      >
        {renderItem(item, virtualRow.index)}
      </div>,
    );
  }
  return (
    <div ref={listContainerRef} data-role="virtual-transcript-list" className={cn("messages-virtual-list flex w-full flex-col", contentClassName)}>
      <div
        data-role="transcript-spacer"
        data-edge="top"
        aria-hidden="true"
        className="pointer-events-none w-full shrink-0"
        style={{ height: `${topSpacerPx}px` }}
      />
      {renderedNodes}
      <div
        data-role="transcript-spacer"
        data-edge="bottom"
        aria-hidden="true"
        className="pointer-events-none w-full shrink-0"
        style={{ height: `${bottomSpacerPx}px` }}
      />
    </div>
  );
}

/**
 * 管理会话切换恢复、卸载快照保存、用户发送贴底与非吸收令牌通知（位于 VirtualizedTranscriptCore 之后保持订阅先后顺序，UIP-0124/UIP-0125/UIP-0273）。
 */
function useTranscriptSessionEffects({
  scrollContainerRef,
  sessionKey,
  initialScrollSnapshot,
  scrollSnapshotStore,
  itemsCount,
  totalSize,
  isDetached,
  userSendSignal,
  nonAbsorbingResizeToken,
  preserveScrollResizeToken,
  controller,
  anchorExecutor,
  virtualizer,
  prevSessionKeyRef,
  prevIsDetachedRef,
  prevUserSendSignalRef,
  prevNonAbsorbingTokenRef,
  prevPreserveScrollTokenRef,
  olderLoadInFlightRef,
  didInitialPositionRef,
  pendingRestoreRef,
  reactivatedRestorePendingRef,
  cancelPendingJumpRef,
  savedItemSizesRef,
  latestSnapshotCtxRef,
  persistCurrentSnapshot,
  scrollFollowToEnd,
}: {
  readonly scrollContainerRef: RefObject<HTMLDivElement | null>;
  readonly sessionKey: string | null;
  readonly initialScrollSnapshot: TranscriptScrollSnapshot | null;
  readonly scrollSnapshotStore: TranscriptScrollSnapshotStore;
  readonly itemsCount: number;
  readonly totalSize: number;
  readonly isDetached: boolean;
  readonly userSendSignal: number | undefined;
  readonly nonAbsorbingResizeToken: number | string | undefined;
  readonly preserveScrollResizeToken: number | string | undefined;
  readonly controller: ScrollAnchorController;
  readonly anchorExecutor: TranscriptAnchorExecutor;
  readonly virtualizer: VirtualizerScrollOffsetSyncTarget & { readonly measure: () => void; readonly cancelScroll: () => void };
  readonly prevSessionKeyRef: { current: string | null };
  readonly prevIsDetachedRef: { current: boolean };
  readonly prevUserSendSignalRef: { current: number | undefined };
  readonly prevNonAbsorbingTokenRef: { current: number | string | undefined };
  readonly prevPreserveScrollTokenRef: { current: number | string | undefined };
  readonly olderLoadInFlightRef: { current: boolean };
  readonly didInitialPositionRef: { current: boolean };
  readonly pendingRestoreRef: { current: TranscriptScrollSnapshot | null };
  readonly reactivatedRestorePendingRef: { current: boolean };
  // 用户要求修复发送消息后整页卸载白屏：顶层副作用钩子必须显式接收 cancelPendingJumpRef，避免 userSendSignal 递增触发 ReferenceError 卸载 #root
  readonly cancelPendingJumpRef: { readonly current: (() => void) | null };
  readonly savedItemSizesRef: { current: ReadonlyMap<string, number> | null };
  readonly latestSnapshotCtxRef: { readonly current: { readonly sessionKey: string | null } };
  readonly persistCurrentSnapshot: (targetSessionKey: string | null, el: HTMLElement | null) => void;
  readonly scrollFollowToEnd: () => void;
}): void {
  // 组件卸载（如 ConversationPane 切 sessionKey 销毁旧虚拟列表）前保存最终阅读位置快照（UIP-0273）
  useLayoutEffect(() => {
    return () => {
      persistCurrentSnapshot(latestSnapshotCtxRef.current.sessionKey, scrollContainerRef.current);
    };
  }, [latestSnapshotCtxRef, persistCurrentSnapshot, scrollContainerRef]);

  // 会话切换（UIP-0124、UIP-0125、UIP-0273）：
  // 1) 未销毁重建时先保存旧会话阅读位置并调用 virtualizer.measure() 清除旧测量缓存，防止 scrollHeight 滞留前序会话；
  // 2) 切回曾离底阅读的会话时恢复保存的 scrollTop 与「回到底部」按钮，其余新会话重置贴底跟随。
  useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    const sessionChanged = prevSessionKeyRef.current !== sessionKey;
    if (sessionChanged) {
      persistCurrentSnapshot(prevSessionKeyRef.current, el);
      prevSessionKeyRef.current = sessionKey;
      prevIsDetachedRef.current = isDetached;
      olderLoadInFlightRef.current = false;
      didInitialPositionRef.current = false;
      reactivatedRestorePendingRef.current = false;
      cancelPendingJumpRef.current?.();
      const nextStorageKey = normalizeTranscriptScrollSnapshotKey(sessionKey);
      const incoming = initialScrollSnapshot ?? (nextStorageKey ? scrollSnapshotStore.get(nextStorageKey) : null);
      savedItemSizesRef.current = incoming?.itemSizes ?? null;
      pendingRestoreRef.current = incoming && !incoming.autoFollow ? incoming : null;
      virtualizer.measure();
      controller.reset({ autoFollow: !pendingRestoreRef.current });
      applyShrinkBufferCssVar(el, 0);
    }

    if (!el || itemsCount === 0) return;

    if (pendingRestoreRef.current) {
      didInitialPositionRef.current = true;
      const settled = applyDetachedScrollRestore(el, controller, pendingRestoreRef.current.scrollTop, top => syncVirtualizerScrollOffset(virtualizer, top));
      if (settled) {
        pendingRestoreRef.current = null;
        reactivatedRestorePendingRef.current = false;
        anchorExecutor.syncBaseline();
      } else if ((savedItemSizesRef.current?.size ?? 0) > 0) {
        reactivatedRestorePendingRef.current = true;
      }
      return;
    }

    if (!didInitialPositionRef.current || sessionChanged) {
      didInitialPositionRef.current = true;
      scrollFollowToEnd();
      anchorExecutor.syncBaseline();
    }
  }, [
    anchorExecutor,
    cancelPendingJumpRef,
    controller,
    didInitialPositionRef,
    initialScrollSnapshot,
    itemsCount,
    olderLoadInFlightRef,
    pendingRestoreRef,
    reactivatedRestorePendingRef,
    persistCurrentSnapshot,
    scrollFollowToEnd,
    prevSessionKeyRef,
    prevIsDetachedRef,
    isDetached,
    savedItemSizesRef,
    scrollContainerRef,
    scrollSnapshotStore,
    sessionKey,
    totalSize,
    virtualizer,
  ]);

  // 外部通知用户发送新消息：立即恢复贴底自动跟随、清零缓冲并经库自带 scrollToEnd 滚动到底部（W3）
  const commitPinToBottomIntent = (action: () => void) => {
    pendingRestoreRef.current = null;
    cancelPendingJumpRef.current?.();
    action();
    const el = scrollContainerRef.current;
    applyShrinkBufferCssVar(el, 0);
    scrollFollowToEnd();
    anchorExecutor.syncBaseline();
    persistCurrentSnapshot(sessionKey, el);
  };

  useLayoutEffect(() => {
    if (userSendSignal === undefined || prevUserSendSignalRef.current === userSendSignal) return;
    prevUserSendSignalRef.current = userSendSignal;
    commitPinToBottomIntent(() => controller.onUserSendMessage());
  }, [
    anchorExecutor,
    cancelPendingJumpRef,
    controller,
    pendingRestoreRef,
    persistCurrentSnapshot,
    scrollFollowToEnd,
    prevUserSendSignalRef,
    scrollContainerRef,
    sessionKey,
    userSendSignal,
  ]);

  // 同会话从 DETACHED 历史分离窗口原子切回 LIVE_TAIL（覆盖「返回最新消息」浮条、悬浮回底按钮与发送/重试三出口）：
  // 恢复 autoFollow、清零收缩缓冲并强制贴底收起回底按钮；切会话已在上方同步 prevIsDetachedRef，绝不误覆盖新会话离底恢复。
  useLayoutEffect(() => {
    const wasDetached = prevIsDetachedRef.current;
    prevIsDetachedRef.current = isDetached;
    if (!wasDetached || isDetached) return;
    commitPinToBottomIntent(() => controller.jumpToBottom());
  }, [
    anchorExecutor,
    cancelPendingJumpRef,
    controller,
    isDetached,
    pendingRestoreRef,
    persistCurrentSnapshot,
    scrollFollowToEnd,
    prevIsDetachedRef,
    scrollContainerRef,
    sessionKey,
  ]);

  // 通知锚定执行器处理非吸收交互令牌（活动分组、任务清单、已编辑文件、Mermaid 源码/图表切换）；
  // 第 2/3 层过程明细展开/收起同步传入 preserveScroll，对齐基线 6072e9be6 不强制滚到底部。
  useLayoutEffect(() => {
    const tokenChanged = prevNonAbsorbingTokenRef.current !== nonAbsorbingResizeToken;
    const preserveChanged = prevPreserveScrollTokenRef.current !== preserveScrollResizeToken;
    if (!tokenChanged && !preserveChanged) return;
    prevNonAbsorbingTokenRef.current = nonAbsorbingResizeToken;
    prevPreserveScrollTokenRef.current = preserveScrollResizeToken;
    if (preserveChanged) {
      virtualizer.cancelScroll();
    }
    anchorExecutor.markNonAbsorbingChange(preserveChanged ? { preserveScroll: true } : undefined);
  }, [anchorExecutor, nonAbsorbingResizeToken, preserveScrollResizeToken, prevNonAbsorbingTokenRef, prevPreserveScrollTokenRef, virtualizer]);
}

function isSelectionRangeFullyMounted(range: SelectionPinnedIndexRange | null, mounted: ReadonlySet<number>): boolean {
  if (!range) return true;
  for (let i = range.start; i <= range.end; i += 1) {
    if (!mounted.has(i)) return false;
  }
  return true;
}

function useTranscriptAnchorRefAndObserverEffects<T extends TranscriptRowItem>(params: {
  readonly active: boolean;
  readonly scrollContainerRef: RefObject<HTMLDivElement | null>;
  readonly scrollAnchorRef?: RefObject<ScrollAnchorController | null> | ((controller: ScrollAnchorController | null) => void);
  readonly controller: ScrollAnchorController;
  readonly anchorExecutor: TranscriptAnchorExecutor;
  readonly itemsLength: number;
  readonly runtimeItemsRef: RefObject<readonly T[]>;
  readonly scopedItemKeysRef: RefObject<readonly string[]>;
  readonly onSelectionPinChange: (next: SelectionPinnedIndexRange | null) => void;
  readonly scrollFollowToEnd: () => void;
}): void {
  const {
    active,
    scrollContainerRef,
    scrollAnchorRef,
    controller,
    anchorExecutor,
    itemsLength,
    runtimeItemsRef,
    scopedItemKeysRef,
    onSelectionPinChange,
    scrollFollowToEnd,
  } = params;

  useLayoutEffect(() => registerTranscriptScrollAnchorController(scrollContainerRef.current, controller), [controller, scrollContainerRef]);

  // 保活池槽位切换时必须在绘制前（useLayoutEffect）原子移交前台 scrollAnchorRef，确保推栏运动协调器与滚底锁当帧命中新激活槽位。
  useLayoutEffect(() => {
    if (!active || !scrollAnchorRef) return;
    return bindScrollAnchorRefHandle(scrollAnchorRef, controller);
  }, [active, controller, scrollAnchorRef]);

  useLayoutEffect(() => {
    if (!active) return;
    anchorExecutor.attach();
  }, [active, anchorExecutor, itemsLength]);

  useEffect(() => () => anchorExecutor.dispose(), [anchorExecutor]);

  // 按 6072e9be6 恢复（LP-0160）：仅激活槽监听 document selectionchange 自动 Pin 跨轮划词选区，避免后台冻结槽重复挂载全局监听。
  useEffect(() => {
    if (!active || typeof document === "undefined") return;
    return installTranscriptSelectionPinListener(
      document,
      () => scrollContainerRef.current,
      () => runtimeItemsRef.current,
      onSelectionPinChange,
      () => scopedItemKeysRef.current,
    );
  }, [active, onSelectionPinChange, runtimeItemsRef, scopedItemKeysRef, scrollContainerRef]);

  // 4-9（OPT-049 P-2）：仅激活保活槽监听 document visibilitychange，从后台唤醒且处于 autoFollow 时同帧重贴底并同步回底圆钮。
  useEffect(() => {
    if (!active || typeof document === "undefined") return;
    return installTranscriptVisibilityWakeListener(
      document,
      () => active,
      () => scrollContainerRef.current,
      controller,
      scrollFollowToEnd,
    );
  }, [active, controller, scrollContainerRef, scrollFollowToEnd]);
}

function useTranscriptScrollTargetEffects<T extends TranscriptRowItem>(params: {
  readonly active: boolean;
  readonly scrollContainerRef: RefObject<HTMLDivElement | null>;
  readonly listContainerRef: RefObject<HTMLDivElement | null>;
  readonly items: readonly T[];
  readonly virtualItems: readonly unknown[];
  readonly pendingScrollTargetRef: { current: PendingVirtualScrollTarget | null };
  readonly latestSnapshotCtxRef: {
    readonly current: {
      readonly items: readonly T[];
      readonly virtualizer: {
        readonly scrollToIndex: (index: number, options?: { readonly align?: "auto" | "start" | "center" | "end" }) => void;
      };
    };
  };
  readonly controller: ScrollAnchorController;
  readonly anchorExecutor: TranscriptAnchorExecutor;
  readonly onRegisterScrollToItem?: (fn: ((itemId: string) => boolean) | null) => void;
  readonly reconcilePendingJump: (scrollEl: HTMLElement | null) => boolean;
}): void {
  const {
    active,
    scrollContainerRef,
    listContainerRef,
    items,
    virtualItems,
    pendingScrollTargetRef,
    latestSnapshotCtxRef,
    controller,
    anchorExecutor,
    onRegisterScrollToItem,
    reconcilePendingJump,
  } = params;

  useLayoutEffect(() => {
    if (!active || !pendingScrollTargetRef.current) return;
    reconcilePendingJump(scrollContainerRef.current);
  }, [active, items, pendingScrollTargetRef, reconcilePendingJump, scrollContainerRef, virtualItems]);

  useLayoutEffect(() => {
    if (!active || !onRegisterScrollToItem) return;
    const scrollToItem = (targetId: string): boolean => {
      if (!targetId) {
        pendingScrollTargetRef.current = null;
        controller.clearProgrammaticNavigation();
        return false;
      }
      const cur = latestSnapshotCtxRef.current;
      const idx = findTranscriptRowIndexForScroll(cur.items, targetId);
      if (idx < 0) {
        pendingScrollTargetRef.current = null;
        controller.clearProgrammaticNavigation();
        return false;
      }
      const resolvedItemId = cur.items[idx]!.id;
      controller.beginProgrammaticNavigation({ smooth: false });
      anchorExecutor.clearReadingAnchor();
      pendingScrollTargetRef.current = {
        targetId,
        resolvedItemId,
        attempts: 0,
        maxAttempts: MAX_PENDING_VIRTUAL_SCROLL_ATTEMPTS,
      };
      if (findMountedRowElById(listContainerRef.current, resolvedItemId)) {
        reconcilePendingJump(scrollContainerRef.current);
        return true;
      }
      cur.virtualizer.scrollToIndex(idx, { align: "center" });
      return true;
    };
    onRegisterScrollToItem(scrollToItem);
    return () => onRegisterScrollToItem(null);
  }, [
    active,
    anchorExecutor,
    controller,
    latestSnapshotCtxRef,
    listContainerRef,
    onRegisterScrollToItem,
    pendingScrollTargetRef,
    reconcilePendingJump,
    scrollContainerRef,
  ]);
}

/**
 * 基于 `@tanstack/react-virtual` 的动态高度会话正文虚拟滚动引擎。
 *
 * 用户要求（UIP-0124、UIP-0125：先修切会话正文重影与 scrollHeight 滞留 bug）+ 按 v0.1.3 基线还原（UIP-0273）：
 * - 按 sessionKey 以 React key 隔离挂载内部 VirtualizedTranscriptCore，切会话彻底销毁前序会话 DOM、ResizeObserver 与 itemSizeCache；
 * - 切出会话时按面板与线程隔离保存离底 scrollTop 与该会话自身的实测高度，切回时首帧恢复阅读位置并显示「回到底部」按钮（桌面与手机共用）。
 */
export function VirtualizedTranscript<T extends TranscriptRowItem = TranscriptRowItem>(props: VirtualizedTranscriptProps<T>) {
  return <VirtualizedTranscriptCore key={props.sessionKey ?? "__default__"} {...props} />;
}
