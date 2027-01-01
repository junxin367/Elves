// 60fps 流式吐字外部 Store（零高频 Zustand 树级状态写入）：
// 1. 按 itemKey（`${threadId}:${itemId}:${field}`）分桶管理监听者，单帧推进只唤醒对应条目组件；
// 2. 后台会话与非流式条目通过 useOnDemandStreamPacedText(..., streaming=false) 走常量空订阅，零订阅、零定时器、零重渲染；
// 3. 兼容宿主 assets/harness/features/conversation/stream-pacer.js::registerStreamPacerListener 单向投影。

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  armStreamPacerReconnectCatchup,
  clearStreamPacerForThread,
  disarmStreamPacerReconnectCatchup,
  dropStreamPacerKey,
  flushStreamPacer,
  hasPreservedStreamPacerCatchup,
  hasStreamPacerListeners,
  installStreamPacer,
  isStreamPacerReconnectArmed,
  peekPreservedStreamPacerPrefix,
  registerMainStreamPacerListener,
  registerStreamPacerListener,
  streamPacerRenderState,
  syncStreamText,
  unregisterMainStreamPacerListener,
  unregisterStreamPacerListener,
} from "../protocol/conversation/stream-pacer";

export {
  armStreamPacerReconnectCatchup,
  disarmStreamPacerReconnectCatchup,
  hasPreservedStreamPacerCatchup,
  isStreamPacerReconnectArmed,
  peekPreservedStreamPacerPrefix,
};

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export type StreamPacerListener = () => void;

export interface StreamPacerSnapshot {
  /** 当前展示到的字符游标；-1 表示未进入平滑调度器，视图应直接展示完整原文 */
  readonly displayedLength: number;
  /** 该条目是否仍处于活跃流式吐字或收尾排空期 */
  readonly isStreaming: boolean;
}

export interface HostStreamPacerRenderState {
  readonly displayedLength: number;
  readonly active?: boolean;
  readonly isStreaming?: boolean;
}

export interface HostStreamPacerDirtyPayload {
  readonly itemKey: string;
  readonly displayedLength: number;
  readonly isStreaming?: boolean;
  readonly active?: boolean;
}

export type HostStreamPacerTickEntry = string | HostStreamPacerDirtyPayload;
export type HostStreamPacerTickCallback = (dirtyKeys?: readonly HostStreamPacerTickEntry[]) => void;

/**
 * 兼容宿主 `stream-pacer.js::registerStreamPacerListener(id, onTick)`
 * 以及已经绑定 ID 的单参注册器 `(onTick) => unsubscribe`。
 */
export type HostStreamPacerRegisterFn =
  ((id: string, onTick: HostStreamPacerTickCallback) => void | (() => void)) | ((onTick: HostStreamPacerTickCallback) => void | (() => void));

export interface BindHostStreamPacerOptions {
  /** 注册到宿主 stream-pacer.js 的监听器 ID */
  readonly listenerId?: string;
  /** 宿主对应的反注册函数（stream-pacer.js::unregisterStreamPacerListener） */
  readonly unregisterListener?: (id: string) => void;
  /** 宿主单条渲染状态读取器（stream-pacer.js::streamPacerRenderState） */
  readonly readHostRenderState?: (hostKey: string) => HostStreamPacerRenderState | null | undefined;
  /** 将宿主 key 映射为外部 Store itemKey；返回 null/空串时忽略该条目 */
  readonly mapKey?: (hostKey: string) => string | null | undefined;
  /** 绑定的目标外部 Store，默认绑定全局单例 streamPacerExternalStore */
  readonly store?: StreamPacerExternalStore;
}

export interface StreamPacerExternalStore {
  readonly publishDisplayedLength: (itemKey: string, length: number, isStreaming: boolean) => boolean;
  readonly clearThreadPacerEntries: (threadId: string, options?: { readonly force?: boolean; readonly preserveReconnectCatchup?: boolean }) => number;
  readonly clearAllPacerEntries: (options?: { readonly force?: boolean; readonly preserveReconnectCatchup?: boolean }) => number;
  readonly getDisplayedLengthSnapshot: (itemKey: string) => StreamPacerSnapshot;
  readonly subscribeItemPacer: (itemKey: string, listener: StreamPacerListener) => () => void;
  readonly getTrackedKeys: () => readonly string[];
  readonly getTrackedEntryCount: () => number;
  readonly getListenerCount: (itemKey?: string) => number;
}

/** 未进入平滑调度器时的稳定只读快照引用（满足 useSyncExternalStore 引用稳定性要求） */
export const IDLE_STREAM_PACER_SNAPSHOT: StreamPacerSnapshot = Object.freeze({
  displayedLength: -1,
  isStreaming: false,
});

const NOOP_UNSUBSCRIBE = () => {};
const NOOP_SUBSCRIBE = (_listener: StreamPacerListener) => NOOP_UNSUBSCRIBE;
const GET_IDLE_SNAPSHOT = () => IDLE_STREAM_PACER_SNAPSHOT;
const GET_TRUE_SNAPSHOT = () => true;

/**
 * 构造标准 itemKey（`${threadId}:${itemId}:${field}`）。
 */
export function buildStreamPacerItemKey(threadId: string, itemId: string, field: string = "text"): string {
  const safeThread = threadId.trim();
  const safeItem = itemId.trim();
  const safeField = field.trim() || "text";
  if (!safeThread || !safeItem) return "";
  return `${safeThread}:${safeItem}:${safeField}`;
}

/**
 * 安全截取流式展示文本：
 * 与宿主 stream-pacer.js::safeAdvanceLength 保持一致，绝不在 UTF-16 代理对（Emoji 等增补平面字符）中间切分。
 */
export function sliceStreamTextSafely(fullText: string, displayedLength: number): string {
  if (!Number.isFinite(displayedLength) || displayedLength < 0 || displayedLength >= fullText.length) {
    return fullText;
  }
  let end = Math.floor(displayedLength);
  if (end <= 0) return "";
  const prevCode = fullText.charCodeAt(end - 1);
  if (prevCode >= 0xd800 && prevCode <= 0xdbff && end < fullText.length) {
    end += 1;
  }
  return fullText.slice(0, end);
}

/**
 * 纯函数解析展示文本（供非 React 单测或纯渲染计算复用）。
 */
export function resolveStreamPacedText(fullText: string, snapshot: StreamPacerSnapshot | null | undefined, enabled: boolean = true): string {
  if (!enabled || !snapshot || snapshot.displayedLength < 0) {
    return fullText;
  }
  return sliceStreamTextSafely(fullText, snapshot.displayedLength);
}

function keyMatchesThread(itemKey: string, threadId: string): boolean {
  if (!threadId) return false;
  // 标准格式 `${threadId}:${itemId}:${field}` 以及带面板前缀 `pane:<paneId>:${threadId}:...`
  // 两侧冒号定界可避免 `thread-1` 误命中 `thread-10`。
  return itemKey.startsWith(`${threadId}:`) || itemKey.includes(`:${threadId}:`);
}

function notifyBucket(bucket: ReadonlySet<StreamPacerListener> | undefined): void {
  if (!bucket || bucket.size === 0) return;
  for (const listener of [...bucket]) {
    try {
      listener();
    } catch {
      // 单个条目监听异常不得阻断同桶其余组件帧同步
    }
  }
}

/**
 * 创建按 itemKey 分桶订阅的轻量外部 Store（兼容 React useSyncExternalStore）：
 * 60fps 吐字长度更新绝不进入全局 Zustand 状态树，从根源消除跨组件与跨会话重渲染。
 */
export function createStreamPacerExternalStore(): StreamPacerExternalStore {
  const entries = new Map<string, StreamPacerSnapshot>();
  const listenersByKey = new Map<string, Set<StreamPacerListener>>();

  const publishDisplayedLength = (itemKey: string, length: number, isStreaming: boolean): boolean => {
    if (typeof itemKey !== "string" || itemKey.length === 0) return false;
    const normalizedStreaming = Boolean(isStreaming);
    const normalizedLength = Number.isFinite(length) ? Math.floor(length) : -1;

    // 非流式且长度 < 0 代表条目已退出调度器，清理内部条目并恢复 IDLE_STREAM_PACER_SNAPSHOT
    if (normalizedLength < 0 && !normalizedStreaming) {
      if (!entries.has(itemKey)) return false;
      entries.delete(itemKey);
      notifyBucket(listenersByKey.get(itemKey));
      return true;
    }

    const clampedLength = normalizedLength < 0 ? -1 : normalizedLength;
    const previous = entries.get(itemKey);
    if (previous && previous.displayedLength === clampedLength && previous.isStreaming === normalizedStreaming) {
      return false;
    }

    const nextSnapshot: StreamPacerSnapshot = Object.freeze({
      displayedLength: clampedLength,
      isStreaming: normalizedStreaming,
    });
    entries.set(itemKey, nextSnapshot);
    notifyBucket(listenersByKey.get(itemKey));
    return true;
  };

  const clearThreadPacerEntries = (threadId: string, options?: { readonly force?: boolean; readonly preserveReconnectCatchup?: boolean }): number => {
    const normalizedThreadId = typeof threadId === "string" ? threadId.trim() : "";
    if (!normalizedThreadId) return 0;
    // 默认彻底清空（换授权/回退/切会话/侧边关闭安全）；仅显式 preserveReconnectCatchup: true 且处于武装态时保留游标。
    if (options?.preserveReconnectCatchup === true && options?.force !== true && isStreamPacerReconnectArmed(normalizedThreadId)) {
      return 0;
    }
    disarmStreamPacerReconnectCatchup(normalizedThreadId);
    if (entries.size === 0) return 0;

    const removedKeys: string[] = [];
    for (const key of [...entries.keys()]) {
      if (keyMatchesThread(key, normalizedThreadId)) {
        entries.delete(key);
        removedKeys.push(key);
      }
    }
    for (const key of removedKeys) {
      notifyBucket(listenersByKey.get(key));
    }
    return removedKeys.length;
  };

  const clearAllPacerEntries = (options?: { readonly force?: boolean; readonly preserveReconnectCatchup?: boolean }): number => {
    if (options?.preserveReconnectCatchup === true && options?.force !== true) {
      if (entries.size === 0) return 0;
      const removedKeys: string[] = [];
      for (const key of [...entries.keys()]) {
        if (!isStreamPacerReconnectArmed(key)) {
          entries.delete(key);
          removedKeys.push(key);
        }
      }
      for (const key of removedKeys) {
        notifyBucket(listenersByKey.get(key));
      }
      return removedKeys.length;
    }
    // 默认全站彻底清空（含换授权/登出），同步清除协议层重连武装与旧前缀快照，杜绝跨授权泄露。
    disarmStreamPacerReconnectCatchup("*");
    if (entries.size === 0) return 0;
    const removedKeys = [...entries.keys()];
    entries.clear();
    for (const key of removedKeys) {
      notifyBucket(listenersByKey.get(key));
    }
    return removedKeys.length;
  };

  const getDisplayedLengthSnapshot = (itemKey: string): StreamPacerSnapshot => {
    if (typeof itemKey !== "string" || itemKey.length === 0) {
      return IDLE_STREAM_PACER_SNAPSHOT;
    }
    return entries.get(itemKey) ?? IDLE_STREAM_PACER_SNAPSHOT;
  };

  const subscribeItemPacer = (itemKey: string, listener: StreamPacerListener): (() => void) => {
    if (typeof itemKey !== "string" || itemKey.length === 0 || typeof listener !== "function") {
      return NOOP_UNSUBSCRIBE;
    }
    let bucket = listenersByKey.get(itemKey);
    if (!bucket) {
      bucket = new Set<StreamPacerListener>();
      listenersByKey.set(itemKey, bucket);
    }
    bucket.add(listener);

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const currentBucket = listenersByKey.get(itemKey);
      if (!currentBucket) return;
      currentBucket.delete(listener);
      if (currentBucket.size === 0) {
        listenersByKey.delete(itemKey);
      }
    };
  };

  const getTrackedKeys = (): readonly string[] => [...entries.keys()];

  const getTrackedEntryCount = (): number => entries.size;

  const getListenerCount = (itemKey?: string): number => {
    if (typeof itemKey === "string") {
      return listenersByKey.get(itemKey)?.size ?? 0;
    }
    let total = 0;
    for (const bucket of listenersByKey.values()) {
      total += bucket.size;
    }
    return total;
  };

  return {
    publishDisplayedLength,
    clearThreadPacerEntries,
    clearAllPacerEntries,
    getDisplayedLengthSnapshot,
    subscribeItemPacer,
    getTrackedKeys,
    getTrackedEntryCount,
    getListenerCount,
  };
}

/** 全局单例流式吐字外部 Store */
export const streamPacerExternalStore: StreamPacerExternalStore = createStreamPacerExternalStore();

export function publishDisplayedLength(itemKey: string, length: number, isStreaming: boolean): boolean {
  return streamPacerExternalStore.publishDisplayedLength(itemKey, length, isStreaming);
}

export function clearThreadPacerEntries(threadId: string): number {
  return streamPacerExternalStore.clearThreadPacerEntries(threadId);
}

export function getDisplayedLengthSnapshot(itemKey: string): StreamPacerSnapshot {
  return streamPacerExternalStore.getDisplayedLengthSnapshot(itemKey);
}

export function subscribeItemPacer(itemKey: string, listener: StreamPacerListener): () => void {
  return streamPacerExternalStore.subscribeItemPacer(itemKey, listener);
}

/**
 * 阶段 1 返工（F3 & 整页刷新回归）：判断会话槽位首读历史是否已就绪，可用于区分“挂载/刷新时已有条目”与“前台就绪后新到达的流式回复”。
 * 历史未初始化（historyInitialized === false）或仍在加载首屏历史（historyLoading === true）期间绝不得提前开启 liveReadyForNewStream，
 * 否则冷打开或刷新正在输出的会话时，/api/read/history 返回的已有长正文会被误判为新回复并从第 0 字重打。
 */
export function isSlotHistoryReadyForNewStream(historyInitialized: boolean | undefined, historyLoading: boolean | undefined): boolean {
  return historyInitialized !== false && historyLoading !== true;
}

/**
 * 计算主会话面板首读历史是否已完成初始化（LP-0566 & 阶段 1 返工 F3）：
 * - 新建会话刚切入且持有 currentCreatedHandover 时视作已就绪（首条用户消息已落位，紧随其后的首轮助手回复正常平滑出字与渐显）；
 * - 冷打开或整页刷新已有会话在 /api/read/thread + /api/read/history 同步完成前（loading / transcriptChecking / stale / 无匹配 thread）返回 false，
 *   防止空页首帧提前开启 liveReadyForNewStream 导致刷新后正在输出的已有正文从第 0 字重打。
 */
export function resolveMainPaneHistoryInitialized(input: {
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly hasCreatedHandover: boolean;
  readonly loadingThreadId: string | null;
  readonly threadIdInSlice: string | null | undefined;
  readonly syncState: string | null | undefined;
  readonly turnsRev: number | undefined;
  readonly transcriptChecking: boolean | undefined;
  readonly hasHistoryError: boolean;
}): boolean {
  if (input.creating || !input.selectedThreadId || input.hasHistoryError) return false;
  if (input.hasCreatedHandover) return true;
  if (input.loadingThreadId === input.selectedThreadId || input.transcriptChecking === true) return false;
  return input.threadIdInSlice === input.selectedThreadId && input.syncState !== "stale" && (input.turnsRev ?? 0) > 0;
}

/**
 * 阶段 1 返工 F3：判断组件首次为该条目挂载（或从后台保活切回前台）时的出字起步策略：
 * - 判断依据是“挂载时有没有字”，不看历史写没写完；
 * - 挂载时已有字（fullTextLength > 0）：直接以已有全文打底一次全显，只平滑放出挂载以后新到的字；
 * - 挂载时没有字（fullTextLength === 0，如 Codex item/started 空消息）：不种入空条目，等首批文字到达时从第 0 字零延迟平滑出。
 */
export function resolveStreamPacerInitialSyncAction({
  isFirstForKey,
  fullTextLength,
  seedIfNewOverride,
}: {
  readonly isFirstForKey: boolean;
  readonly fullTextLength: number;
  readonly seedIfNewOverride?: boolean;
}): "skip_empty_mount" | "seed_existing" | "pace_normal" {
  if (!isFirstForKey) return "pace_normal";
  if (fullTextLength <= 0) return "skip_empty_mount";
  return seedIfNewOverride === false ? "pace_normal" : "seed_existing";
}

/**
 * 阶段 1 补修 G2 + 验收修复（Neon P6）：
 * 停止、报错、重载历史会清掉该会话的出字进度（displayedLength < 0），`immediateFinish` 也会在收到 interrupted 后先复位追踪态。
 * 只要该条目仍在跟踪或此前已向界面展示过非空正文（everDisplayedForKey=true），后续 0.1s 迟到补读若仍返回 inProgress，
 * 必须以 seedIfNew=true 从已有全文续接，严禁退回第 0 字清空重打。
 */
export function shouldSeedStreamPacerOnSync({
  action,
  tracked,
  everDisplayedForKey,
  currentDisplayedLength,
}: {
  readonly action: ReturnType<typeof resolveStreamPacerInitialSyncAction>;
  readonly tracked: boolean;
  readonly everDisplayedForKey: boolean;
  readonly currentDisplayedLength: number;
}): boolean {
  if (action === "seed_existing") return true;
  return (tracked || everDisplayedForKey) && currentDisplayedLength < 0;
}

/**
 * 阶段 1 返工 F4：判定流式助手正文气泡是否应暂藏以原地维持“正在思考”行：
 * - 仅条目刚出现且尚未画出任何可见文字时允许暂藏；
 * - 已有可见文字的气泡（hasRevealedCurrentItem=true）任何情况都不能再收成 0 高度。
 */
export function shouldHideStreamingAssistantBubble({
  isStreamingAssistant,
  hasSourceVisibleContent,
  hasRevealedCurrentItem,
  domEmptyForCurrentItem,
}: {
  readonly isStreamingAssistant: boolean;
  readonly hasSourceVisibleContent: boolean;
  readonly hasRevealedCurrentItem: boolean;
  readonly domEmptyForCurrentItem: boolean;
}): boolean {
  if (!isStreamingAssistant || hasRevealedCurrentItem) return false;
  return !hasSourceVisibleContent || domEmptyForCurrentItem;
}

/**
 * 判断流式正文是否已放出首个可见字符（阶段 1 返工 F4）：
 * - 有进度记录（displayedLength >= 0）时，按当前已放出的前缀判定；
 * - 没有进度记录（displayedLength < 0，如切到后台冲刷、非流式或刚退出调度器）表示“已全部显示”，按全文判定，绝不误判为“还没开始”。
 */
export function hasStreamPacerVisibleContent(
  itemKey: string | null | undefined,
  fullText: string,
  hasVisibleFn: (text: string) => boolean,
  store: StreamPacerExternalStore = streamPacerExternalStore,
): boolean {
  const activeKey = typeof itemKey === "string" && itemKey.length > 0 ? itemKey : "";
  if (!activeKey) return true;
  const snap = store.getDisplayedLengthSnapshot(activeKey);
  if (snap.displayedLength >= 0) {
    return hasVisibleFn(sliceStreamTextSafely(fullText, snap.displayedLength));
  }
  return hasVisibleFn(fullText);
}

/**
 * 订阅流式正文“是否已放出首个可见字符”的布尔态（阶段 1 跨组联动 E2a & 返工 F4）：
 * - 布尔值仅在首个可见字真正放出时从 false -> true 翻转一次，其余上千字流式推进零重渲染；
 * - 防止父行在首个可见字尚未经平滑出字放出前提前撤掉“正在思考”占位行而露出 0px 空壳导致 10~12px 下移；
 * - 切到后台冲刷清空进度后（displayedLength < 0）按全文已显示判定，绝不把已有正文误判为空。
 */
export function useStreamPacerHasVisibleContent(
  itemKey: string | null | undefined,
  fullText: string,
  enabled: boolean,
  hasVisibleFn: (text: string) => boolean,
  store: StreamPacerExternalStore = streamPacerExternalStore,
): boolean {
  const activeKey = enabled && typeof itemKey === "string" && itemKey.length > 0 ? itemKey : "";
  const subscribe = useCallback(
    (listener: StreamPacerListener) => (activeKey ? store.subscribeItemPacer(activeKey, listener) : NOOP_UNSUBSCRIBE),
    [activeKey, store],
  );
  const getSnapshot = useCallback(() => hasStreamPacerVisibleContent(activeKey, fullText, hasVisibleFn, store), [activeKey, fullText, hasVisibleFn, store]);
  return useSyncExternalStore(activeKey ? subscribe : NOOP_SUBSCRIBE, activeKey ? getSnapshot : GET_TRUE_SNAPSHOT, GET_TRUE_SNAPSHOT);
}

export interface UseOnDemandStreamPacedTextOptions {
  readonly store?: StreamPacerExternalStore;
  /** 所属面板当前是否前台可见；后台保活槽传 false 时零定时器直出当前全文，切回前台时以当前全文打底续接 */
  readonly active?: boolean;
  /** 可选覆盖：默认按“挂载时有没有字”自动打底（仅显式传 false 时跳过打底） */
  readonly seedIfNew?: boolean;
  /** 停止或报错终态时立即落定全文，不走 8 帧收尾排空 */
  readonly immediateFinish?: boolean;
}

function isStreamPacerExternalStoreLike(value: unknown): value is StreamPacerExternalStore {
  return Boolean(value && typeof value === "object" && typeof (value as StreamPacerExternalStore).subscribeItemPacer === "function");
}

/**
 * 显示环节统一平滑出字 Hook（阶段 1-1：正文与展开态思考共用，不按后端或推送方式各写一份）：
 * - 历史静态条目（streaming=false 且未曾流式追踪）走常量空订阅，零订阅、零定时器、零开销；
 * - 正常结束（streaming: true -> false）保持订阅并在 <= 8 帧内平滑补完尾字，放完才切回定态；
 * - 停止、报错、页面切到后台、切走会话再切回、开启“减少动态效果”时立即显示到当前为止的全部文字。
 */
export function useOnDemandStreamPacedText(
  itemKey: string | null | undefined,
  fullText: string,
  streaming: boolean = false,
  storeOrOptions: StreamPacerExternalStore | UseOnDemandStreamPacedTextOptions = streamPacerExternalStore,
): string {
  const opts: UseOnDemandStreamPacedTextOptions = isStreamPacerExternalStoreLike(storeOrOptions) ? { store: storeOrOptions } : (storeOrOptions ?? {});
  const store = opts.store ?? streamPacerExternalStore;
  const active = opts.active !== false;
  const seedIfNewOverride = opts.seedIfNew;
  const immediateFinish = opts.immediateFinish === true;
  const activeKey = typeof itemKey === "string" && itemKey.length > 0 ? itemKey : "";
  const [tracking, setTracking] = useState<boolean>(false);
  const [everDisplayedKey, setEverDisplayedKey] = useState<string>("");
  const seededKeyRef = useRef<string>("");
  const trackedRef = useRef<boolean>(false);
  const everDisplayedKeyRef = useRef<string>("");

  const preservedCatchup = Boolean(activeKey) && !immediateFinish && hasPreservedStreamPacerCatchup(activeKey, fullText);
  const shouldSubscribe = Boolean(activeKey) && active && !immediateFinish && (streaming || tracking || preservedCatchup);
  const snapshot = useSyncExternalStore(
    useCallback(
      (listener: StreamPacerListener) => {
        if (!shouldSubscribe) return NOOP_UNSUBSCRIBE;
        return store.subscribeItemPacer(activeKey, listener);
      },
      [activeKey, shouldSubscribe, store],
    ),
    useCallback(() => (shouldSubscribe ? store.getDisplayedLengthSnapshot(activeKey) : IDLE_STREAM_PACER_SNAPSHOT), [activeKey, shouldSubscribe, store]),
    GET_IDLE_SNAPSHOT,
  );

  useIsomorphicLayoutEffect(() => {
    return () => {
      if (seededKeyRef.current === activeKey) {
        seededKeyRef.current = "";
      }
      if (everDisplayedKeyRef.current === activeKey) {
        everDisplayedKeyRef.current = "";
      }
      trackedRef.current = false;
      if (activeKey) {
        dropStreamPacerKey(activeKey);
        store.publishDisplayedLength(activeKey, -1, false);
      }
    };
  }, [activeKey, store]);

  useIsomorphicLayoutEffect(() => {
    if (!activeKey) {
      if (trackedRef.current) {
        trackedRef.current = false;
        setTracking(false);
      }
      return;
    }

    const resetActiveKeyTracking = () => {
      if (seededKeyRef.current === activeKey || trackedRef.current || store.getDisplayedLengthSnapshot(activeKey).displayedLength >= 0) {
        seededKeyRef.current = "";
        trackedRef.current = false;
        dropStreamPacerKey(activeKey);
        store.publishDisplayedLength(activeKey, -1, false);
        setTracking(false);
      }
    };

    if (fullText.length > 0 && (trackedRef.current || !streaming || !active || immediateFinish)) {
      everDisplayedKeyRef.current = activeKey;
      setEverDisplayedKey(prev => (prev === activeKey ? prev : activeKey));
    }

    if (!active || (!streaming && !preservedCatchup && (immediateFinish || !trackedRef.current))) {
      resetActiveKeyTracking();
      return;
    }

    if (!hasStreamPacerListeners()) {
      if (store.getDisplayedLengthSnapshot(activeKey).displayedLength >= 0) {
        store.publishDisplayedLength(activeKey, -1, false);
      }
      if (!streaming && trackedRef.current) {
        trackedRef.current = false;
        seededKeyRef.current = "";
        setTracking(false);
      }
      return;
    }

    const isFirstForKey = seededKeyRef.current !== activeKey;
    // 阶段 1 返工 F3：挂载时还是空串（且尚未开始追踪）时先记住“挂载时无字”，绝不提前种入空条目，
    // 确保随后首批文字到达时按新到内容零延迟平滑吐字。
    if (fullText.length === 0 && !trackedRef.current) {
      if (isFirstForKey) {
        seededKeyRef.current = activeKey;
      }
      return;
    }

    // 停止、报错、重新载入历史都会把这个会话的出字进度整个清掉；先收到 interrupted + immediateFinish 复位后再到迟到 inProgress 快照亦然。
    // 只要这一行原来在跟踪或此前已展示过非空正文、现在进度没了，说明字早已显示过：从已显示的全文接着写，不能重建成从第 0 字开始。
    const currentDisplayedLength = store.getDisplayedLengthSnapshot(activeKey).displayedLength;
    const action = resolveStreamPacerInitialSyncAction({
      isFirstForKey,
      fullTextLength: fullText.length,
      seedIfNewOverride,
    });
    if (isFirstForKey) {
      seededKeyRef.current = activeKey;
    }
    if (action === "skip_empty_mount") {
      return;
    }

    const seedIfNew = preservedCatchup
      ? false
      : shouldSeedStreamPacerOnSync({
          action,
          tracked: trackedRef.current,
          everDisplayedForKey: everDisplayedKeyRef.current === activeKey,
          currentDisplayedLength,
        });
    const paced = syncStreamText(activeKey, fullText, { running: streaming, seedIfNew, catchup: preservedCatchup });
    if (fullText.length > 0) {
      everDisplayedKeyRef.current = activeKey;
      setEverDisplayedKey(prev => (prev === activeKey ? prev : activeKey));
    }
    const keepPinnedLength = streaming || Boolean(paced?.active);
    const nextLength = keepPinnedLength ? (typeof paced?.text === "string" ? paced.text.length : fullText.length) : -1;
    store.publishDisplayedLength(activeKey, nextLength, Boolean(paced?.active));

    if (keepPinnedLength) {
      if (!trackedRef.current) {
        trackedRef.current = true;
        setTracking(true);
      }
    } else if (trackedRef.current) {
      trackedRef.current = false;
      seededKeyRef.current = "";
      setTracking(false);
    }
  }, [active, activeKey, fullText, immediateFinish, preservedCatchup, seedIfNewOverride, store, streaming]);

  // 8 帧排空结束后由外部 Store 推送 (-1, false) 唤醒组件，顺势关闭追踪态回到零订阅。
  useIsomorphicLayoutEffect(() => {
    if (!streaming && tracking && snapshot.displayedLength < 0 && !snapshot.isStreaming) {
      trackedRef.current = false;
      seededKeyRef.current = "";
      setTracking(false);
    }
  }, [snapshot.displayedLength, snapshot.isStreaming, streaming, tracking]);

  // 阶段 1 返工（E16）：会话前台就绪后新到达的流式回复（seedIfNew: false）在首次挂载且尚未进入 pacer 时，
  // 若宿主 pacer 已注册，首渲暂返回空串等待紧接着同步执行的 useLayoutEffect 吐出首帧步长，
  // 避免未分步的首批字整批直出 DOM 而跳过平滑出字与 0.35s 渐显（绘制前同步完成，无闪空）。
  if (preservedCatchup && shouldSubscribe && snapshot.displayedLength < 0) {
    const preservedPrefix = peekPreservedStreamPacerPrefix(activeKey, fullText);
    if (preservedPrefix !== null) return preservedPrefix;
  }
  const awaitInitialPacedCommit =
    shouldSubscribe &&
    seedIfNewOverride === false &&
    everDisplayedKey !== activeKey &&
    !tracking &&
    snapshot.displayedLength < 0 &&
    fullText.length > 0 &&
    hasStreamPacerListeners();
  return awaitInitialPacedCommit ? "" : resolveStreamPacedText(fullText, snapshot, shouldSubscribe);
}

/**
 * 适配宿主 `assets/harness/features/conversation/stream-pacer.js::registerStreamPacerListener`：
 * 将宿主 rAF 帧回调中的脏键增量单向投影到外部 Store 对应 itemKey 分桶。
 */
export function bindHostStreamPacer(registerListener: HostStreamPacerRegisterFn, options: BindHostStreamPacerOptions = {}): () => void {
  if (typeof registerListener !== "function") {
    return NOOP_UNSUBSCRIBE;
  }

  const listenerId = options.listenerId?.trim() || "elves-workspace-stream-pacer";
  const store = options.store ?? streamPacerExternalStore;
  const mapKey = options.mapKey ?? ((hostKey: string) => hostKey);
  const readHostRenderState = options.readHostRenderState;
  const hostKeyToStoreKey = new Map<string, string>();
  const storeKeyToHostKey = new Map<string, string>();
  let disposed = false;

  const syncSingleHostKey = (hostKey: string): void => {
    const mapped = mapKey(hostKey);
    if (typeof mapped !== "string" || mapped.length === 0) return;
    hostKeyToStoreKey.set(hostKey, mapped);
    storeKeyToHostKey.set(mapped, hostKey);

    if (typeof readHostRenderState === "function") {
      const state = readHostRenderState(hostKey);
      if (!state || state.displayedLength < 0) {
        store.publishDisplayedLength(mapped, -1, false);
        hostKeyToStoreKey.delete(hostKey);
        storeKeyToHostKey.delete(mapped);
        return;
      }
      const streaming = typeof state.isStreaming === "boolean" ? state.isStreaming : Boolean(state.active);
      store.publishDisplayedLength(mapped, state.displayedLength, streaming);
      return;
    }

    // 未传入宿主状态读取器时，将已追踪条目按冲刷收尾处理，确保绝不卡住尾字
    if (store.getDisplayedLengthSnapshot(mapped).displayedLength >= 0) {
      store.publishDisplayedLength(mapped, -1, false);
    }
  };

  const onHostTick: HostStreamPacerTickCallback = dirtyKeys => {
    if (disposed) return;

    // 宿主全局 flushStreamPacer() 会无参触发 onTick(undefined)：重同步所有已追踪条目，确保绝不吞尾字
    if (!Array.isArray(dirtyKeys)) {
      const tracked = store.getTrackedKeys();
      for (const storeKey of tracked) {
        const hostKey = storeKeyToHostKey.get(storeKey) ?? storeKey;
        if (typeof readHostRenderState === "function") {
          const state = readHostRenderState(hostKey);
          if (!state || state.displayedLength < 0) {
            store.publishDisplayedLength(storeKey, -1, false);
            hostKeyToStoreKey.delete(hostKey);
            storeKeyToHostKey.delete(storeKey);
          } else {
            const streaming = typeof state.isStreaming === "boolean" ? state.isStreaming : Boolean(state.active);
            store.publishDisplayedLength(storeKey, state.displayedLength, streaming);
          }
        } else {
          store.publishDisplayedLength(storeKey, -1, false);
          hostKeyToStoreKey.delete(hostKey);
          storeKeyToHostKey.delete(storeKey);
        }
      }
      return;
    }

    for (const entry of dirtyKeys) {
      if (typeof entry === "string") {
        if (entry) syncSingleHostKey(entry);
      } else if (entry && typeof entry === "object" && typeof entry.itemKey === "string" && entry.itemKey) {
        const mapped = mapKey(entry.itemKey);
        if (typeof mapped === "string" && mapped.length > 0) {
          const streaming = typeof entry.isStreaming === "boolean" ? entry.isStreaming : Boolean(entry.active);
          store.publishDisplayedLength(mapped, entry.displayedLength, streaming);
        }
      }
    }
  };

  let returnedUnsubscribe: (() => void) | void;
  if (registerListener.length >= 2) {
    returnedUnsubscribe = (registerListener as (id: string, cb: HostStreamPacerTickCallback) => void | (() => void))(listenerId, onHostTick);
  } else {
    returnedUnsubscribe = (registerListener as (cb: HostStreamPacerTickCallback) => void | (() => void))(onHostTick);
  }

  return () => {
    if (disposed) return;
    disposed = true;
    hostKeyToStoreKey.clear();
    storeKeyToHostKey.clear();
    if (typeof returnedUnsubscribe === "function") {
      returnedUnsubscribe();
    }
    if (typeof options.unregisterListener === "function") {
      options.unregisterListener(listenerId);
    }
  };
}

/**
 * 直接绑定原样迁移的协议层 `protocol/conversation/stream-pacer.ts` 帧调度器，
 * 将其 rAF 推进游标单向投影到外部 Store（并同步提供按会话清理入口）。
 */
export function bindProtocolStreamPacer(options: Omit<BindHostStreamPacerOptions, "unregisterListener" | "readHostRenderState"> = {}): () => void {
  return bindHostStreamPacer(
    (id, onTick) => {
      registerMainStreamPacerListener(id, onTick);
      registerStreamPacerListener(id, onTick);
    },
    {
      ...options,
      unregisterListener: id => {
        unregisterMainStreamPacerListener(id);
        unregisterStreamPacerListener(id);
      },
      readHostRenderState: hostKey => {
        const state = streamPacerRenderState(hostKey);
        if (!state) return null;
        return { displayedLength: state.displayedLength, active: state.active, isStreaming: state.active };
      },
    },
  );
}

/** 同步清理协议层与投影层指定会话的流式平滑条目（默认强制彻底清空；仅显式 `preserveReconnectCatchup: true` 且处于重连武装态时保留前缀基准）。 */
export function clearProtocolStreamPacerForThread(
  threadId: string,
  store: StreamPacerExternalStore = streamPacerExternalStore,
  options: { readonly force?: boolean; readonly preserveReconnectCatchup?: boolean } = {},
): number {
  const normalized = typeof threadId === "string" ? threadId.trim() : "";
  if (!normalized) return 0;
  if (options?.preserveReconnectCatchup === true && options?.force !== true && isStreamPacerReconnectArmed(normalized)) {
    armStreamPacerReconnectCatchup(normalized);
    return 0;
  }
  disarmStreamPacerReconnectCatchup(normalized);
  const removedProtocol = clearStreamPacerForThread(normalized, options);
  const removedStore = store.clearThreadPacerEntries(normalized, options);
  return Math.max(removedProtocol, removedStore);
}

export interface InstallWorkspaceStreamPacerOptions {
  readonly store?: StreamPacerExternalStore;
  readonly document?: Pick<Document, "hidden" | "addEventListener" | "removeEventListener"> | null;
  readonly matchMedia?:
    | ((query: string) => {
        readonly matches: boolean;
        readonly addEventListener?: (type: string, listener: () => void) => void;
        readonly removeEventListener?: (type: string, listener: () => void) => void;
        readonly addListener?: (listener: () => void) => void;
        readonly removeListener?: (listener: () => void) => void;
      })
    | null;
}

// 按 6072e9be6 恢复（LP-0580）：旧位置 assets/harness/features/conversation/stream-pacer.js:149-166
// 页面切到后台（visibilitychange -> hidden）或系统动态切换 prefers-reduced-motion: reduce 时立即落定全部流式尾字。
export function installWorkspaceStreamPacer(options: InstallWorkspaceStreamPacerOptions = {}): () => void {
  const store = options.store ?? streamPacerExternalStore;
  const doc = options.document !== undefined ? options.document : typeof document !== "undefined" ? document : null;
  const matchMediaFn =
    options.matchMedia !== undefined ? options.matchMedia : typeof globalThis.matchMedia === "function" ? globalThis.matchMedia.bind(globalThis) : null;

  installStreamPacer();
  const unbindProtocol = bindProtocolStreamPacer({ store });
  const flushAll = () => {
    disarmStreamPacerReconnectCatchup("*");
    flushStreamPacer();
    store.clearAllPacerEntries({ force: true });
  };

  let disposed = false;
  const onVisibilityChange = () => {
    if (!disposed && doc?.hidden) flushAll();
  };
  if (doc && typeof doc.addEventListener === "function") {
    doc.addEventListener("visibilitychange", onVisibilityChange);
  }

  let query: ReturnType<NonNullable<InstallWorkspaceStreamPacerOptions["matchMedia"]>> | null = null;
  let motionCleanup: (() => void) | null = null;
  if (typeof matchMediaFn === "function") {
    query = matchMediaFn("(prefers-reduced-motion: reduce)");
    if (query) {
      const onMotionChange = () => {
        if (!disposed && query?.matches) flushAll();
      };
      if (typeof query.addEventListener === "function") {
        query.addEventListener("change", onMotionChange);
        motionCleanup = () => query?.removeEventListener?.("change", onMotionChange);
      } else if (typeof query.addListener === "function") {
        query.addListener(onMotionChange);
        motionCleanup = () => query?.removeListener?.(onMotionChange);
      }
    }
  }

  return () => {
    if (disposed) return;
    disposed = true;
    unbindProtocol();
    if (doc && typeof doc.removeEventListener === "function") {
      doc.removeEventListener("visibilitychange", onVisibilityChange);
    }
    motionCleanup?.();
    motionCleanup = null;
  };
}
