import { stripGoalSentinelForDisplay } from "../engines/markdown/markdown";
import { hasVisibleStreamingAnswerText } from "../workspace/conversation/activityStreamModel";
import type { ThreadLiveSlice, ThreadTurnItem, ThreadTurnRecord } from "./threadLiveStore";

const VOLATILE_SLICE_KEYS = new Set([
  "turns",
  "updatedAt",
  "turnsRev",
  "touchEpoch",
  "touchRevision",
  "touchedTurns",
  "touchedTurnSeq",
  "touchedItems",
  "touchedItemSeq",
  "touchedFields",
  "touchedFieldSeq",
  "revisions",
]);

function sameRecordKeysExcept(left: Readonly<Record<string, unknown>>, right: Readonly<Record<string, unknown>>, skipKey: (key: string) => boolean): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  for (let i = 0; i < leftKeys.length; i += 1) {
    const key = leftKeys[i]!;
    if (skipKey(key)) continue;
    if (!Object.hasOwn(right, key) || !Object.is(left[key], right[key])) return false;
  }
  for (let i = 0; i < rightKeys.length; i += 1) {
    const key = rightKeys[i]!;
    if (skipKey(key)) continue;
    if (!Object.hasOwn(left, key)) return false;
  }
  return true;
}

export function extractRawLiveItemText(item: ThreadTurnItem | null | undefined): string {
  if (!item) return "";
  if (typeof item.text === "string" && item.text.length > 0) return item.text;
  const rec = item as Readonly<Record<string, unknown>>;
  if (typeof rec.prompt === "string" && rec.prompt.length > 0) return rec.prompt;
  if (typeof rec.message === "string" && rec.message.length > 0) return rec.message;
  if (Array.isArray(item.content)) {
    const parts: string[] = [];
    for (const part of item.content) {
      if (typeof part === "string" && part) parts.push(part);
      else if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
        const text = (part as { text: string }).text;
        if (text) parts.push(text);
      }
    }
    return parts.join("\n");
  }
  return "";
}

/** 判定条目是否为仍在流式增量中的助手正文（未完成且非终态），仅此类条目的纯 text 增长可不触发整页结构重渲。 */
export function isStreamingAgentTextItem(item: ThreadTurnItem | null | undefined): boolean {
  if (!item) return false;
  return (item.type === "agentMessage" || item.type === "assistantMessage") && item.status === "inProgress" && item.remoteItemCompleted !== true;
}

export interface PureStreamingTextCheckResult {
  readonly pure: boolean;
  readonly changedItemIds: readonly string[];
}

const NOT_PURE_STREAMING: PureStreamingTextCheckResult = Object.freeze({ pure: false, changedItemIds: Object.freeze([]) });

function sameStreamingAgentItemExceptText(prev: ThreadTurnItem, next: ThreadTurnItem): boolean {
  if (prev.id !== next.id || prev.type !== next.type) return false;
  if (!isStreamingAgentTextItem(prev) || !isStreamingAgentTextItem(next)) return false;
  if (typeof prev.text !== "string" || typeof next.text !== "string") return false;
  if (!sameRecordKeysExcept(prev as Readonly<Record<string, unknown>>, next as Readonly<Record<string, unknown>>, key => key === "text")) {
    return false;
  }
  const prevVisible = stripGoalSentinelForDisplay(prev.text, { streaming: true }).trim();
  const nextVisible = stripGoalSentinelForDisplay(next.text, { streaming: true }).trim();
  if (Boolean(prevVisible) !== Boolean(nextVisible)) return false;
  return hasVisibleStreamingAnswerText(prevVisible) === hasVisibleStreamingAnswerText(nextVisible);
}

function collectTurnStreamingTextChanges(prevTurn: ThreadTurnRecord, nextTurn: ThreadTurnRecord, changedItemIds: string[]): boolean {
  if (prevTurn.error || nextTurn.error) return false;
  if (!sameRecordKeysExcept(prevTurn as Readonly<Record<string, unknown>>, nextTurn as Readonly<Record<string, unknown>>, key => key === "items")) {
    return false;
  }
  if (prevTurn.items.length !== nextTurn.items.length) return false;
  for (let j = 0; j < prevTurn.items.length; j += 1) {
    const prevItem = prevTurn.items[j]!;
    const nextItem = nextTurn.items[j]!;
    if (Object.is(prevItem, nextItem)) continue;
    if (!sameStreamingAgentItemExceptText(prevItem, nextItem)) return false;
    if (prevItem.text !== nextItem.text) changedItemIds.push(nextItem.id);
  }
  return true;
}

/**
 * 阶段 2-1：比较结构基准切片与新切片，判断是否仅有“仍在流式输出中的助手正文”发生纯文本变化。
 * 轮次与条目优先按对象引用 O(1) 跳过，60 轮长会话只检查末尾变动轮。
 */
export function isPureStreamingTextSliceUpdate(prev: ThreadLiveSlice | undefined, next: ThreadLiveSlice): PureStreamingTextCheckResult {
  if (!prev) return NOT_PURE_STREAMING;
  if (Object.is(prev, next)) return NOT_PURE_STREAMING;
  if (
    !sameRecordKeysExcept(prev as unknown as Readonly<Record<string, unknown>>, next as unknown as Readonly<Record<string, unknown>>, key =>
      VOLATILE_SLICE_KEYS.has(key),
    )
  ) {
    return NOT_PURE_STREAMING;
  }
  if (Object.is(prev.turns, next.turns) || prev.turns.length !== next.turns.length) {
    return NOT_PURE_STREAMING;
  }
  const changedItemIds: string[] = [];
  for (let i = 0; i < prev.turns.length; i += 1) {
    const prevTurn = prev.turns[i]!;
    const nextTurn = next.turns[i]!;
    if (Object.is(prevTurn, nextTurn)) continue;
    if (!collectTurnStreamingTextChanges(prevTurn, nextTurn, changedItemIds)) {
      return NOT_PURE_STREAMING;
    }
  }
  return changedItemIds.length > 0 ? { pure: true, changedItemIds } : NOT_PURE_STREAMING;
}

export function readLiveTurnItemDisplayText(
  slice: ThreadLiveSlice | null | undefined,
  itemId: string,
  fallbackText: string,
  streaming: boolean,
  turnId?: string | null,
): string {
  if (!slice || !itemId) return fallbackText;
  const scopedTurnId = typeof turnId === "string" && turnId.trim() ? turnId.trim() : "";
  const turns = slice.turns;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    if (scopedTurnId && turn?.id !== scopedTurnId) continue;
    const items = turn?.items;
    if (!items) continue;
    for (let j = items.length - 1; j >= 0; j -= 1) {
      const item = items[j];
      if (item && item.id === itemId) {
        return stripGoalSentinelForDisplay(extractRawLiveItemText(item), { streaming });
      }
    }
  }
  return fallbackText;
}

export interface LiveItemTextBus {
  readonly subscribe: (threadId: string, itemId: string, listener: () => void) => () => void;
  readonly notifyItems: (threadId: string, itemIds: readonly string[]) => void;
  readonly notifyThread: (threadId: string) => void;
  readonly notifyAll: () => void;
}

export function createLiveItemTextBus(): LiveItemTextBus {
  const listenersByThread = new Map<string, Map<string, Set<() => void>>>();

  const notifyBucket = (bucket: Set<() => void> | undefined) => {
    if (!bucket || bucket.size === 0) return;
    for (const listener of [...bucket]) listener();
  };

  return {
    subscribe: (threadId, itemId, listener) => {
      if (!threadId || !itemId) return () => {};
      let byItem = listenersByThread.get(threadId);
      if (!byItem) {
        byItem = new Map<string, Set<() => void>>();
        listenersByThread.set(threadId, byItem);
      }
      let bucket = byItem.get(itemId);
      if (!bucket) {
        bucket = new Set<() => void>();
        byItem.set(itemId, bucket);
      }
      bucket.add(listener);
      return () => {
        const curByItem = listenersByThread.get(threadId);
        const curBucket = curByItem?.get(itemId);
        if (!curBucket) return;
        curBucket.delete(listener);
        if (curBucket.size === 0) curByItem!.delete(itemId);
        if (curByItem!.size === 0) listenersByThread.delete(threadId);
      };
    },
    notifyItems: (threadId, itemIds) => {
      const byItem = listenersByThread.get(threadId);
      if (!byItem || byItem.size === 0) return;
      for (const itemId of itemIds) {
        notifyBucket(byItem.get(itemId));
      }
    },
    notifyThread: threadId => {
      const byItem = listenersByThread.get(threadId);
      if (!byItem || byItem.size === 0) return;
      for (const bucket of [...byItem.values()]) notifyBucket(bucket);
    },
    notifyAll: () => {
      if (listenersByThread.size === 0) return;
      for (const byItem of [...listenersByThread.values()]) {
        for (const bucket of [...byItem.values()]) notifyBucket(bucket);
      }
    },
  };
}
