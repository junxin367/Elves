// 60fps 流式吐字外部 Store（零高频 Zustand 树级状态写入）：
// 1. 按 itemKey（`${threadId}:${itemId}:${field}`）分桶管理监听者，单帧推进只唤醒对应条目组件；
// 2. 后台会话与非流式条目通过 useStreamPacedText(..., enabled=false) 走常量空订阅，零订阅、零定时器、零重渲染；
// 3. 兼容宿主 assets/harness/features/conversation/stream-pacer.js::registerStreamPacerListener 单向投影。

import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import {
  clearStreamPacerForThread,
  dropStreamPacerKey,
  flushStreamPacer,
  hasStreamPacerListeners,
  installStreamPacer,
  registerMainStreamPacerListener,
  registerStreamPacerListener,
  streamPacerRenderState,
  syncStreamText,
  unregisterMainStreamPacerListener,
  unregisterStreamPacerListener,
} from "../protocol/conversation/stream-pacer";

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
  readonly clearThreadPacerEntries: (threadId: string) => number;
  readonly clearAllPacerEntries: () => number;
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

  const clearThreadPacerEntries = (threadId: string): number => {
    const normalizedThreadId = typeof threadId === "string" ? threadId.trim() : "";
    if (!normalizedThreadId || entries.size === 0) return 0;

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

  const clearAllPacerEntries = (): number => {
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
 * React 细粒度流式吐字 Hook（60fps 性能红线）：
 * - 当 enabled 为 false（后台会话或非流式历史条目）或 itemKey 为空时，挂接常量空订阅，零订阅、零定时器、零重渲染；
 * - 仅在 enabled=true 时订阅对应 itemKey 分桶，单条推进绝不牵连同会话或其他会话任意其他消息。
 */
export function useStreamPacedText(
  itemKey: string | null | undefined,
  fullText: string,
  enabled: boolean = true,
  store: StreamPacerExternalStore = streamPacerExternalStore,
): string {
  const activeKey = enabled && typeof itemKey === "string" && itemKey.length > 0 ? itemKey : "";

  const subscribe = useCallback(
    (listener: StreamPacerListener) => {
      if (!activeKey) return NOOP_UNSUBSCRIBE;
      return store.subscribeItemPacer(activeKey, listener);
    },
    [activeKey, store],
  );

  const getSnapshot = useCallback(() => (activeKey ? store.getDisplayedLengthSnapshot(activeKey) : IDLE_STREAM_PACER_SNAPSHOT), [activeKey, store]);

  const snapshot = useSyncExternalStore(activeKey ? subscribe : NOOP_SUBSCRIBE, activeKey ? getSnapshot : GET_IDLE_SNAPSHOT, GET_IDLE_SNAPSHOT);

  return resolveStreamPacedText(fullText, snapshot, Boolean(activeKey));
}

/**
 * 按需流式平滑吐字 Hook（对齐 6072e9be6 tool-output.js:369-370 展开态思考 `seedIfNew` 语义）：
 * - 折叠期组件未挂载，零订阅、零定时器、零游标滞留；
 * - 首次挂载展开时以当前累计全文打底（seedIfNew: true），不从第 0 字重播历史打字机；
 * - 展开期间新增块以已展示长度为界平滑缓释（首帧零全量突跳），流式结束 <=8 帧快排收尾，卸载时自动清理游标。
 */
export function useOnDemandStreamPacedText(
  itemKey: string | null | undefined,
  fullText: string,
  streaming: boolean = false,
  store: StreamPacerExternalStore = streamPacerExternalStore,
): string {
  const activeKey = typeof itemKey === "string" && itemKey.length > 0 ? itemKey : "";
  const seededKeyRef = useRef<string>("");

  useIsomorphicLayoutEffect(() => {
    return () => {
      if (seededKeyRef.current === activeKey) {
        seededKeyRef.current = "";
      }
      if (activeKey) {
        dropStreamPacerKey(activeKey);
        store.publishDisplayedLength(activeKey, -1, false);
      }
    };
  }, [activeKey, store]);

  useIsomorphicLayoutEffect(() => {
    if (!activeKey) return;
    if (!hasStreamPacerListeners()) {
      if (store.getDisplayedLengthSnapshot(activeKey).displayedLength >= 0) {
        store.publishDisplayedLength(activeKey, -1, false);
      }
      return;
    }
    const isFirstForKey = seededKeyRef.current !== activeKey;
    if (isFirstForKey) seededKeyRef.current = activeKey;
    const paced = syncStreamText(activeKey, fullText, { running: streaming, seedIfNew: isFirstForKey });
    const keepPinnedLength = streaming || Boolean(paced?.active);
    const nextLength = keepPinnedLength ? (typeof paced?.text === "string" ? paced.text.length : fullText.length) : -1;
    store.publishDisplayedLength(activeKey, nextLength, Boolean(paced?.active));
  }, [activeKey, fullText, store, streaming]);

  return useStreamPacedText(activeKey, fullText, Boolean(activeKey), store);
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

/** 同步清理协议层与投影层指定会话的流式平滑条目。 */
export function clearProtocolStreamPacerForThread(threadId: string, store: StreamPacerExternalStore = streamPacerExternalStore): number {
  const normalized = typeof threadId === "string" ? threadId.trim() : "";
  const removedProtocol = normalized ? clearStreamPacerForThread(normalized) : 0;
  const removedStore = store.clearThreadPacerEntries(normalized);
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
    flushStreamPacer();
    store.clearAllPacerEntries();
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
