import { USER_MSG_NAV_MIN_GUTTER_PX, USER_MSG_NAV_TICK_STEP_PX, createTurnIndexCache } from "../../protocol/conversation/user-message-nav";
import { formatNavJumpFailureMessage } from "../../protocol/conversation/user-message-nav-status";
import { groupNavigationEntries } from "../../protocol/conversation/windowed-transcript";
import { notice as protocolNotice } from "../../protocol/ui/host-hooks";
import { type TranscriptItem, USER_MSG_NAV_GROUP_SIZE, type UserMessageNavEntry } from "./conversationModel";
import type { NavRemoteEntry, NavRemoteJumpResult, ResolvedNavEntry } from "./UserMessageNavPreview";

const IDLE_SCHEDULE_TIMEOUT_MS = 240;

/**
 * 按 6072e9be6 恢复（LP-0083）：旧位置 assets/harness/features/conversation/user-message-nav.js:800-821,1875-1889
 * 用户消息导览首屏零阻塞空闲调度原语：优先使用 requestIdleCallback({ timeout: 240 })，不可用时回退 setTimeout(cb, 0)，返回幂等取消函数。
 */
export function scheduleNavIdleTask(callback: () => void, timeoutMs: number = IDLE_SCHEDULE_TIMEOUT_MS): () => void {
  let cancelled = false;
  const run = () => {
    if (cancelled) return;
    callback();
  };
  if (typeof globalThis.requestIdleCallback === "function") {
    const idleId = globalThis.requestIdleCallback(run, { timeout: timeoutMs });
    return () => {
      if (cancelled) return;
      cancelled = true;
      if (typeof globalThis.cancelIdleCallback === "function") {
        globalThis.cancelIdleCallback(idleId);
      }
    };
  }
  const timerId = setTimeout(run, 0);
  return () => {
    if (cancelled) return;
    cancelled = true;
    clearTimeout(timerId);
  };
}

export interface NavTurnIndexResponseLike {
  readonly ok?: boolean;
  readonly turns?: readonly Readonly<Record<string, unknown>>[];
  readonly entries?: readonly Readonly<Record<string, unknown>>[];
}

export interface NavRailTurnIndexTarget {
  readonly isDesktopMain: boolean;
  readonly enabled: boolean;
  readonly leftGutterPx: number;
  readonly ownerScope: string;
  readonly threadId: string | null;
}

export interface NavRailTurnIndexDriverState {
  readonly eligible: boolean;
  readonly entries: readonly NavRemoteEntry[];
  readonly loading: boolean;
}

export interface NavRailTurnIndexDriverOptions {
  readonly readTurnIndex: (threadId: string, signal: AbortSignal) => Promise<NavTurnIndexResponseLike>;
  readonly scheduleIdle?: (cb: () => void) => () => void;
  readonly onStateChange?: (state: NavRailTurnIndexDriverState) => void;
  readonly onEligibilityChange?: (eligible: boolean) => void;
  readonly now?: () => number;
}

function normalizeTurnIndexResponseEntries(response: NavTurnIndexResponseLike | null | undefined): readonly NavRemoteEntry[] {
  const rawList = Array.isArray(response?.turns) ? response.turns : Array.isArray(response?.entries) ? response.entries : [];
  const usable = rawList
    .filter(item => {
      if (!item || typeof item !== "object") return false;
      const role = typeof item.role === "string" ? item.role.trim() : "";
      const preview = typeof item.userPreview === "string" ? item.userPreview.trim() : "";
      if (role && role !== "user" && !preview) return false;
      const tid = typeof item.turnId === "string" ? item.turnId.trim() : typeof item.id === "string" ? item.id.trim() : "";
      const seq = typeof item.turnSeq === "number" && Number.isInteger(item.turnSeq) && item.turnSeq >= 0 ? item.turnSeq : null;
      return Boolean(tid || seq !== null);
    })
    .slice()
    .sort((a, b) => {
      const seqA = typeof a.turnSeq === "number" && Number.isInteger(a.turnSeq) ? a.turnSeq : null;
      const seqB = typeof b.turnSeq === "number" && Number.isInteger(b.turnSeq) ? b.turnSeq : null;
      return seqA !== null && seqB !== null ? seqA - seqB : 0;
    });
  return usable.map((raw, idx) => {
    const turnId = (typeof raw.turnId === "string" ? raw.turnId.trim() : typeof raw.id === "string" ? raw.id.trim() : "") || null;
    const turnSeq = typeof raw.turnSeq === "number" && Number.isInteger(raw.turnSeq) && raw.turnSeq >= 0 ? raw.turnSeq : null;
    const key = turnId || (turnSeq !== null ? `seq:${turnSeq}` : `remote:${idx}`);
    const userPreview = (typeof raw.userPreview === "string" ? raw.userPreview.replace(/\s+/g, " ").trim() : "") || "（历史消息）";
    const replyPreview = typeof raw.replyPreview === "string" ? raw.replyPreview.replace(/\s+/g, " ").trim() : "";
    return {
      id: key,
      ordinal: idx + 1,
      turnId,
      turnSeq,
      userPreview,
      replyPreview,
      loaded: false,
      bookmarkKey: turnId || (turnSeq !== null ? `seq:${turnSeq}` : null),
    };
  });
}

// 按 6072e9be6 恢复（LP-0280）：旧位置 scripts/user-message-nav.test.mjs:1330-1388,1528-1555；
// 导航轨远端 turnIndex 驱动按 scope+threadId 隔离，切换会话、变更授权或留白 <48px 隐藏时立即 abort 在途请求并丢弃晚到结果。
export function createNavRailTurnIndexDriver(options: NavRailTurnIndexDriverOptions) {
  const scheduleIdle = options.scheduleIdle ?? (cb => scheduleNavIdleTask(cb));
  const cache = createTurnIndexCache(options.now ? { now: options.now } : {});

  let disposed = false;
  let epoch = 0;
  let lastScope = "";
  let lastThreadId: string | null = null;
  let lastEligible: boolean | null = null;
  let activeAbort: AbortController | null = null;
  let cancelIdle: (() => void) | null = null;
  let state: NavRailTurnIndexDriverState = { eligible: false, entries: [], loading: false };

  const emit = (next: NavRailTurnIndexDriverState) => {
    state = next;
    options.onStateChange?.(state);
  };

  const abortInFlight = () => {
    if (cancelIdle) {
      cancelIdle();
      cancelIdle = null;
    }
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
  };

  const sync = (target: NavRailTurnIndexTarget) => {
    if (disposed) return;
    const nextThreadId = target.threadId?.trim() || null;
    const nextScope = target.ownerScope || "";
    const eligible = target.isDesktopMain && target.enabled && Number.isFinite(target.leftGutterPx) && target.leftGutterPx >= USER_MSG_NAV_MIN_GUTTER_PX;

    if (lastEligible !== eligible) {
      lastEligible = eligible;
      options.onEligibilityChange?.(eligible);
    }

    const identityChanged = nextScope !== lastScope || nextThreadId !== lastThreadId;
    if (!eligible || !nextThreadId) {
      if (identityChanged || activeAbort || cancelIdle || state.loading || state.eligible || (identityChanged && state.entries.length > 0)) {
        epoch += 1;
        abortInFlight();
        lastScope = nextScope;
        lastThreadId = nextThreadId;
        emit({ eligible, entries: identityChanged ? [] : state.entries, loading: false });
      }
      return;
    }

    if (!identityChanged && (activeAbort || cancelIdle || state.entries.length > 0)) {
      if (state.eligible !== eligible) emit({ ...state, eligible });
      return;
    }

    lastScope = nextScope;
    lastThreadId = nextThreadId;
    epoch += 1;
    const reqEpoch = epoch;
    abortInFlight();

    const cached = cache.get(nextScope, nextThreadId) as readonly NavRemoteEntry[] | null;
    if (cached) {
      emit({ eligible, entries: cached, loading: false });
      return;
    }

    const controller = new AbortController();
    activeAbort = controller;
    emit({ eligible, entries: [], loading: true });

    cancelIdle = scheduleIdle(() => {
      cancelIdle = null;
      if (disposed || reqEpoch !== epoch || controller.signal.aborted) return;
      void options
        .readTurnIndex(nextThreadId, controller.signal)
        .then(resp => {
          if (disposed || reqEpoch !== epoch || controller.signal.aborted) return;
          activeAbort = null;
          const entries = normalizeTurnIndexResponseEntries(resp);
          cache.set(nextScope, nextThreadId, entries);
          emit({ eligible: lastEligible === true, entries, loading: false });
        })
        .catch(() => {
          if (disposed || reqEpoch !== epoch || controller.signal.aborted) return;
          activeAbort = null;
          emit({ eligible: lastEligible === true, entries: [], loading: false });
        });
    });
  };

  const dispose = () => {
    disposed = true;
    epoch += 1;
    abortInFlight();
    cache.clear();
  };

  return {
    getState: (): NavRailTurnIndexDriverState => state,
    sync,
    dispose,
  };
}

export interface UserMessageNavRailProps {
  readonly items: readonly TranscriptItem[];
  readonly leftGutterPx: number;
  readonly isDesktopMain: boolean;
  readonly enabled?: boolean;
  readonly ownerScope?: string;
  readonly threadId?: string | null;
  readonly activeMessageId?: string | null;
  readonly hoverDelayMs?: number;
  readonly remoteEntries?: readonly NavRemoteEntry[];
  /** 按 6072e9be6 恢复（LP-0280）：可选内置 /api/read/turnIndex 读取器，当外部未接管 remoteEntries 时随留白/会话/授权变化自动 abort 与加载。 */
  readonly readTurnIndex?: (threadId: string, signal: AbortSignal) => Promise<NavTurnIndexResponseLike>;
  /** 按 6072e9be6 恢复（LP-0280）：通知外层导轨留白是否满足 >=48px，用于在窗口缩窄隐藏时立即中止外部在途 turnIndex 请求。 */
  readonly onNavGutterEligibleChange?: (eligible: boolean) => void;
  readonly syncErrorMessage?: string | null;
  readonly syncLoading?: boolean;
  readonly onRetrySync?: () => void;
  readonly onBeforeScrollNavigate?: () => void;
  readonly onJumpToMessage: (messageId: string, entry: UserMessageNavEntry) => boolean | void;
  readonly onJumpToRemoteTurn?: (entry: ResolvedNavEntry, options: { readonly signal: AbortSignal }) => Promise<NavRemoteJumpResult>;
  readonly verifyRemoteTarget?: (target: {
    readonly messageId: string;
    readonly turnId: string | null;
    readonly entry: ResolvedNavEntry;
    readonly result: NavRemoteJumpResult;
  }) => boolean;
  readonly onScrollToVirtualTurn?: (entry: ResolvedNavEntry) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly storage?: Storage;
  readonly className?: string;
}

export interface StableNavEntryGroup<T = ResolvedNavEntry> {
  readonly key: string;
  readonly groupIndex: number;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly count: number;
  readonly label: string;
  readonly entries: readonly T[];
}

/**
 * 按 6072e9be6 恢复（LP-0306）：旧位置 assets/harness/features/conversation/user-message-nav.js:1619-1664
 * 按 64 项稳定分组并在尾部追加时复用未变更分组引用，配合 React.memo 实现第 0 组 DOM 原位复用零重建。
 */
export function computeStableNavGroups<T>(
  entries: readonly T[],
  prevGroups: readonly StableNavEntryGroup<T>[] | null | undefined,
): readonly StableNavEntryGroup<T>[] {
  return groupNavigationEntries(entries, {
    groupSize: USER_MSG_NAV_GROUP_SIZE,
    prevGroups: prevGroups ?? [],
  }) as readonly StableNavEntryGroup<T>[];
}

/**
 * 按 6072e9be6 恢复（LP-0306）：旧位置 assets/harness/features/conversation/user-message-nav.js:1906-1912
 * 在独立可滚轨道内按 `scrollTop + relY` 与固定步高 `USER_MSG_NAV_TICK_STEP_PX(12px)` 映射全局刻度索引。
 */
export function resolveNavEntryIndexFromTrackY(clientY: number, trackTop: number, trackScrollTop: number, totalEntries: number): number {
  if (totalEntries <= 0) return -1;
  const relY = clientY - trackTop + Math.max(0, Number.isFinite(trackScrollTop) ? trackScrollTop : 0);
  return Math.max(0, Math.min(totalEntries - 1, Math.floor(relY / USER_MSG_NAV_TICK_STEP_PX)));
}

/**
 * 按 6072e9be6 恢复（LP-0588）：旧位置 assets/harness/features/conversation/user-message-nav.js:2040-2048,2264
 * 焦点移出导航根节点且指针不在轨道或预览卡内时立即关闭预览卡并重置键盘聚焦态。
 */
export function shouldCloseNavPreviewOnBlur({
  relatedTarget,
  rootEl,
  pointerInsideRail,
  pointerInsidePreview,
}: {
  readonly relatedTarget: unknown;
  readonly rootEl: { readonly contains?: (node: never) => boolean } | null | undefined;
  readonly pointerInsideRail: boolean;
  readonly pointerInsidePreview: boolean;
}): boolean {
  if (relatedTarget && typeof rootEl?.contains === "function" && (rootEl.contains as (node: unknown) => boolean)(relatedTarget)) {
    return false;
  }
  return !pointerInsideRail && !pointerInsidePreview;
}

/**
 * 按 6072e9be6 恢复（LP-0588）：旧位置 assets/harness/features/conversation/user-message-nav.js:1995-2003,2252-2254
 * 统一处理 pointerup / pointercancel / lostpointercapture，按 pointerId 匹配并清理 scrubbing 防止失焦卡死。
 */
export function resolveTrackPointerEndAction({
  activePointerId,
  eventPointerId,
  scrubbing,
  didScrubMove,
}: {
  readonly activePointerId: number | null;
  readonly eventPointerId: number | null | undefined;
  readonly scrubbing: boolean;
  readonly didScrubMove: boolean;
  readonly isCancelOrLost?: boolean;
}): { readonly shouldEnd: boolean; readonly suppressNextClick: boolean } {
  if (!scrubbing) return { shouldEnd: false, suppressNextClick: false };
  if (activePointerId !== null && eventPointerId != null && eventPointerId !== activePointerId) {
    return { shouldEnd: false, suppressNextClick: false };
  }
  return { shouldEnd: true, suppressNextClick: Boolean(didScrubMove) };
}

/**
 * 按 6072e9be6 恢复（LP-0585）：旧位置 assets/harness/features/conversation/user-message-nav.js:461-547
 * 双源合并本地已加载用户消息与 /api/read/turnIndex 远端轻目录：
 * - 同一轮内多条已确认用户消息按本地原序完整保留，绝不单值覆盖；
 * - 支持按 turnId / messageId / turnSeq 匹配本地轮次，命中时继承远端 turnSeq 并优先本地内容；
 * - 远端未加载条目保留为 loaded=false 占位；远端为空时无缝降级为纯本地条目。
 */
export function mergeLocalAndRemoteNavEntries(
  localEntries: readonly ResolvedNavEntry[],
  remoteEntries?: readonly NavRemoteEntry[] | null,
): readonly ResolvedNavEntry[] {
  if (!remoteEntries || remoteEntries.length === 0) {
    return localEntries.map((entry, idx) => ({ ...entry, ordinal: idx + 1 }));
  }

  interface LocalGroupRecord {
    readonly entries: ResolvedNavEntry[];
    consumed: boolean;
  }

  const localGroups: LocalGroupRecord[] = [];
  const localByTurnId = new Map<string, LocalGroupRecord>();
  const localByMessageId = new Map<string, LocalGroupRecord>();
  const localByTurnSeq = new Map<number, LocalGroupRecord>();

  for (const entry of localEntries) {
    const existingGroup =
      (entry.turnId ? localByTurnId.get(entry.turnId) : undefined) ??
      (typeof entry.turnSeq === "number" && Number.isInteger(entry.turnSeq) ? localByTurnSeq.get(entry.turnSeq) : undefined);
    if (existingGroup) {
      existingGroup.entries.push(entry);
      if (entry.messageId && !localByMessageId.has(entry.messageId)) localByMessageId.set(entry.messageId, existingGroup);
      continue;
    }
    const group: LocalGroupRecord = { entries: [entry], consumed: false };
    localGroups.push(group);
    if (entry.turnId && !localByTurnId.has(entry.turnId)) localByTurnId.set(entry.turnId, group);
    if (entry.messageId && !localByMessageId.has(entry.messageId)) localByMessageId.set(entry.messageId, group);
    if (typeof entry.turnSeq === "number" && Number.isInteger(entry.turnSeq) && !localByTurnSeq.has(entry.turnSeq)) {
      localByTurnSeq.set(entry.turnSeq, group);
    }
  }

  const sortedRemote = remoteEntries.slice().sort((a, b) => {
    const seqA = typeof a.turnSeq === "number" && Number.isInteger(a.turnSeq) ? a.turnSeq : null;
    const seqB = typeof b.turnSeq === "number" && Number.isInteger(b.turnSeq) ? b.turnSeq : null;
    if (seqA !== null && seqB !== null && seqA !== seqB) return seqA - seqB;
    return 0;
  });

  const merged: ResolvedNavEntry[] = [];
  for (const remote of sortedRemote) {
    const matchedGroup =
      (remote.turnId ? localByTurnId.get(remote.turnId) : undefined) ??
      (remote.messageId ? localByMessageId.get(remote.messageId) : undefined) ??
      (typeof remote.turnSeq === "number" && Number.isInteger(remote.turnSeq) ? localByTurnSeq.get(remote.turnSeq) : undefined) ??
      null;
    if (matchedGroup) {
      if (!matchedGroup.consumed) {
        matchedGroup.consumed = true;
        const remoteSeq = typeof remote.turnSeq === "number" && Number.isInteger(remote.turnSeq) ? remote.turnSeq : null;
        for (const item of matchedGroup.entries) {
          merged.push({
            ...item,
            ordinal: merged.length + 1,
            turnSeq: item.turnSeq ?? remoteSeq,
            artifacts: item.artifacts.length > 0 ? item.artifacts : (remote.artifacts ?? []),
          });
        }
      }
      continue;
    }

    const stableKey =
      remote.bookmarkKey !== undefined ? remote.bookmarkKey : remote.turnId || remote.messageId || (remote.turnSeq != null ? `seq:${remote.turnSeq}` : null);
    merged.push({
      id: remote.id,
      ordinal: merged.length + 1,
      messageId: remote.messageId || remote.id,
      turnId: remote.turnId ?? null,
      turnSeq: remote.turnSeq ?? null,
      userPreview: remote.userPreview,
      replyPreview: remote.replyPreview ?? "",
      loaded: remote.loaded === true,
      artifacts: remote.artifacts ?? [],
      bookmarkKey: stableKey,
    });
  }

  for (const group of localGroups) {
    if (group.consumed) continue;
    group.consumed = true;
    for (const item of group.entries) {
      merged.push({ ...item, ordinal: merged.length + 1 });
    }
  }

  return merged;
}

export type RemoteNavJumpOutcome =
  | { readonly ok: true; readonly messageId: string; readonly turnId: string | null }
  | { readonly ok: false; readonly aborted: true; readonly errorMessage?: undefined }
  | { readonly ok: false; readonly aborted?: false; readonly errorMessage: string };

/**
 * 按 6072e9be6 恢复（LP-0111 / C2-1409）：旧位置 assets/harness/features/conversation/user-message-nav.js:1505-1547
 * 在远端轮次补载完成后原地把已打开预览卡绑定到最新 entries 中对应条目，避免预览卡停留在陈旧的 is-remote 快照。
 */
export function resolveLiveNavPreviewEntry(entries: readonly ResolvedNavEntry[], previewEntry: ResolvedNavEntry): ResolvedNavEntry {
  const byId = entries.find(item => item.id === previewEntry.id);
  if (byId) return byId;
  if (previewEntry.turnId) {
    const byTurn = entries.find(item => item.turnId === previewEntry.turnId);
    if (byTurn) return byTurn;
  }
  if (typeof previewEntry.turnSeq === "number" && Number.isInteger(previewEntry.turnSeq)) {
    const bySeq = entries.find(item => item.turnSeq === previewEntry.turnSeq);
    if (bySeq) return bySeq;
  }
  return previewEntry;
}

/**
 * 按 6072e9be6 恢复（LP-0587 / LP-0111）：旧位置 assets/harness/features/conversation/user-message-nav.js:1440-1565
 * 统一执行未加载远端轮次跳转与失败反馈：
 * - 不支持远端跳转时提示「当前会话暂不支持加载该轮历史消息」；
 * - 目标缺失/被删除回退、或接口仅返回 ok:true 但缺少有效目标定位/DOM 节点时提示「目标消息已被删除或回退，无法定位」且绝不误跳相邻消息；
 * - 其余异常经 formatNavJumpFailureMessage 映射为可读中文（兜底「定位目标历史消息失败」）并通知 onNotice。
 */
export async function runRemoteNavEntryJump({
  entry,
  signal,
  onJumpToRemoteTurn,
  verifyTarget,
  // 按 6072e9be6 恢复（LP-0593）：旧位置 assets/harness/features/conversation/user-message-nav.js:11,14,786；
  // 未显式传入 onNotice 时默认回落全局 protocolNotice，防止远端跳转失败静默吞错。
  onNotice = protocolNotice,
}: {
  readonly entry: ResolvedNavEntry;
  readonly signal: AbortSignal;
  readonly onJumpToRemoteTurn?: (entry: ResolvedNavEntry, options: { readonly signal: AbortSignal }) => Promise<NavRemoteJumpResult>;
  readonly verifyTarget?: (target: {
    readonly messageId: string;
    readonly turnId: string | null;
    readonly entry: ResolvedNavEntry;
    readonly result: NavRemoteJumpResult;
  }) => boolean;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}): Promise<RemoteNavJumpOutcome> {
  if (signal.aborted) return { ok: false, aborted: true };
  if (!onJumpToRemoteTurn) {
    const msg = "当前会话暂不支持加载该轮历史消息";
    onNotice?.(msg, true);
    return { ok: false, errorMessage: msg };
  }
  try {
    const result = await onJumpToRemoteTurn(entry, { signal });
    if (signal.aborted) return { ok: false, aborted: true };
    if (!result?.ok) {
      if (result?.reason === "aborted" || result?.reason === "aborted_or_stale") {
        return { ok: false, aborted: true };
      }
      const msg = formatNavJumpFailureMessage(result, "定位目标历史消息失败") || "定位目标历史消息失败";
      onNotice?.(msg, true);
      return { ok: false, errorMessage: msg };
    }
    const hasResultTarget = Boolean(result.node || result.messageId || result.turnId || result.found === true);
    const resolvedTurnId = result.turnId ?? entry.turnId ?? null;
    const resolvedMsgId = result.messageId || result.turnId || (result.found === false ? "" : entry.messageId);
    const finalMessageId = resolvedMsgId || resolvedTurnId || entry.messageId;
    if (result.found === false || !hasResultTarget || (!resolvedMsgId && !resolvedTurnId)) {
      const msg = "目标消息已被删除或回退，无法定位";
      onNotice?.(msg, true);
      return { ok: false, errorMessage: msg };
    }
    if (verifyTarget && !verifyTarget({ messageId: finalMessageId, turnId: resolvedTurnId, entry, result })) {
      const msg = "目标消息已被删除或回退，无法定位";
      onNotice?.(msg, true);
      return { ok: false, errorMessage: msg };
    }
    return { ok: true, messageId: finalMessageId, turnId: resolvedTurnId };
  } catch (error) {
    if (signal.aborted || (error && typeof error === "object" && (error as { readonly name?: string }).name === "AbortError")) {
      return { ok: false, aborted: true };
    }
    const msg = formatNavJumpFailureMessage(error, "定位目标历史消息失败") || "定位目标历史消息失败";
    onNotice?.(msg, true);
    return { ok: false, errorMessage: msg };
  }
}

/**
 * 按 6072e9be6 恢复（LP-0587）：旧位置 assets/harness/features/conversation/user-message-nav.js:2191-2197
 * 计算全局 Alt+ArrowUp / Alt+ArrowDown 在本地 + 远端全量条目上的步进落点，支持跨到远端未加载轮次。
 */
export function resolveGlobalNavShortcutTarget({
  entries,
  activeMessageId,
  fallbackEntryId,
  key,
}: {
  readonly entries: readonly ResolvedNavEntry[];
  readonly activeMessageId: string | null;
  readonly fallbackEntryId: string | null;
  readonly key: "ArrowUp" | "ArrowDown";
}): ResolvedNavEntry | null {
  if (entries.length === 0) return null;
  const findIdx = (id: string | null) => (id ? entries.findIndex(e => e.messageId === id || e.id === id || (e.turnId !== null && e.turnId === id)) : -1);
  let currentIdx = findIdx(activeMessageId);
  if (currentIdx < 0) currentIdx = findIdx(fallbackEntryId);
  const baseIdx = currentIdx >= 0 ? currentIdx : key === "ArrowUp" ? entries.length - 1 : 0;
  const delta = key === "ArrowDown" ? 1 : -1;
  const nextIdx = Math.max(0, Math.min(entries.length - 1, baseIdx + delta));
  return entries[nextIdx] ?? null;
}

export type NavRailKeyAction =
  | {
      readonly kind: "noop";
      readonly preventDefault: false;
      readonly stopPropagation: false;
    }
  | {
      readonly kind: "focus-tick";
      readonly targetIndex: number;
      readonly preventDefault: true;
      readonly stopPropagation: false;
    }
  | {
      readonly kind: "open-and-focus-bookmark";
      readonly openPreview: boolean;
      readonly focusBookmark: boolean;
      readonly preventDefault: boolean;
      readonly stopPropagation: false;
    }
  | {
      readonly kind: "close-preview";
      readonly targetIndex: number;
      readonly preventDefault: true;
      readonly stopPropagation: true;
      readonly suppressFocusOpen: true;
    };

/**
 * 按 6072e9be6 恢复（LP-0589）：旧位置 assets/harness/features/conversation/user-message-nav.js:2050-2106,2265
 * 统一键盘无障碍漫游与快捷键避让：
 * - ArrowUp/ArrowDown 仅在 !altKey 时漫游刻度，放行全局 Alt+ArrowUp/Down；
 * - ArrowRight 先确保预览打开，仅当书签按钮非禁用时聚焦并 preventDefault；
 * - 书签按钮按 ArrowLeft 回焦当前预览对应刻度；
 * - Escape 仅预览打开时 preventDefault + stopPropagation 并抑制本次程序化 focusin 重开预览。
 */
export function evaluateNavRailKeyAction({
  key,
  altKey,
  source,
  index,
  totalEntries,
  previewOpen,
  canBookmark,
}: {
  readonly key: string;
  readonly altKey: boolean;
  readonly source: "tick" | "bookmark" | "preview";
  readonly index: number;
  readonly totalEntries: number;
  readonly previewOpen: boolean;
  readonly canBookmark: boolean;
}): NavRailKeyAction {
  if (key === "Escape") {
    if (previewOpen) {
      return {
        kind: "close-preview",
        targetIndex: index,
        preventDefault: true,
        stopPropagation: true,
        suppressFocusOpen: true,
      };
    }
    return { kind: "noop", preventDefault: false, stopPropagation: false };
  }
  if (source === "tick") {
    if (key === "ArrowRight") {
      return {
        kind: "open-and-focus-bookmark",
        openPreview: !previewOpen,
        focusBookmark: canBookmark,
        preventDefault: canBookmark,
        stopPropagation: false,
      };
    }
    if (key === "ArrowDown" && !altKey) {
      const nextIdx = Math.min(totalEntries - 1, index + 1);
      if (nextIdx !== index && nextIdx >= 0) {
        return { kind: "focus-tick", targetIndex: nextIdx, preventDefault: true, stopPropagation: false };
      }
      return { kind: "noop", preventDefault: false, stopPropagation: false };
    }
    if (key === "ArrowUp" && !altKey) {
      const prevIdx = Math.max(0, index - 1);
      if (prevIdx !== index && prevIdx >= 0) {
        return { kind: "focus-tick", targetIndex: prevIdx, preventDefault: true, stopPropagation: false };
      }
      return { kind: "noop", preventDefault: false, stopPropagation: false };
    }
  } else if (source === "bookmark" && key === "ArrowLeft" && index >= 0 && index < totalEntries) {
    return { kind: "focus-tick", targetIndex: index, preventDefault: true, stopPropagation: false };
  }
  return { kind: "noop", preventDefault: false, stopPropagation: false };
}
