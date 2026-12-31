import { useEffect, useMemo, useState } from "react";
import { type ComputeTarget, workerRuntime } from "../runtime/workerRuntime";
import { type TextIndex, indexText, lineAt } from "./documentModel";

export const MAX_TEXT_INDEX_CACHE_ENTRIES = 16;
export const MAX_TEXT_INDEX_CACHE_BYTES = 4 * 1024 * 1024;
const SYNC_TEXT_INDEX_MAX_CHARS = 128 * 1024;

export interface TextIndexCacheStats {
  readonly entries: number;
  readonly totalBytes: number;
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly authEpoch: number;
}

interface CachedTextIndexRecord {
  readonly index: TextIndex;
  readonly bytes: number;
}

// 为 <128 KiB 文件源码提供跨卸载 16 槽 / 4 MiB 行索引 LRU，消除关签重开时的重复同步扫描；
// 全部查询与写入入口统一先同步 workerRuntime.authEpoch，切授权或测试重置时立即清空。
const syncTextIndexCache = new Map<string, CachedTextIndexRecord>();
let syncTextIndexBytes = 0;
let syncTextIndexAuthEpoch = workerRuntime.authEpoch;

function syncAuthEpoch(epoch: number): void {
  if (epoch === syncTextIndexAuthEpoch) return;
  syncTextIndexAuthEpoch = epoch;
  syncTextIndexCache.clear();
  syncTextIndexBytes = 0;
}

function measureTextIndexBytes(text: string, index: TextIndex): number {
  return 128 + text.length * 2 + index.offsets.byteLength + index.lineNumbers.byteLength;
}

export function peekCachedTextIndex(text: string): TextIndex | null {
  syncAuthEpoch(workerRuntime.authEpoch);
  if (text.length >= SYNC_TEXT_INDEX_MAX_CHARS) return null;
  const record = syncTextIndexCache.get(text);
  if (!record) return null;
  syncTextIndexCache.delete(text);
  syncTextIndexCache.set(text, record);
  return record.index;
}

export function storeCachedTextIndex(text: string, index: TextIndex): void {
  syncAuthEpoch(workerRuntime.authEpoch);
  if (text.length >= SYNC_TEXT_INDEX_MAX_CHARS) return;
  const bytes = measureTextIndexBytes(text, index);
  const existing = syncTextIndexCache.get(text);
  if (existing) {
    syncTextIndexCache.delete(text);
    syncTextIndexBytes = Math.max(0, syncTextIndexBytes - existing.bytes);
  }
  if (bytes > MAX_TEXT_INDEX_CACHE_BYTES) return;
  syncTextIndexCache.set(text, { index, bytes });
  syncTextIndexBytes += bytes;
  while ((syncTextIndexCache.size > MAX_TEXT_INDEX_CACHE_ENTRIES || syncTextIndexBytes > MAX_TEXT_INDEX_CACHE_BYTES) && syncTextIndexCache.size > 0) {
    const oldest = syncTextIndexCache.entries().next().value;
    if (!oldest) break;
    syncTextIndexCache.delete(oldest[0]);
    syncTextIndexBytes = Math.max(0, syncTextIndexBytes - oldest[1].bytes);
  }
}

export function clearCachedTextIndexes(): void {
  syncTextIndexAuthEpoch = workerRuntime.authEpoch;
  syncTextIndexCache.clear();
  syncTextIndexBytes = 0;
}

export function getCachedTextIndexStats(): TextIndexCacheStats {
  syncAuthEpoch(workerRuntime.authEpoch);
  return {
    entries: syncTextIndexCache.size,
    totalBytes: syncTextIndexBytes,
    maxEntries: MAX_TEXT_INDEX_CACHE_ENTRIES,
    maxBytes: MAX_TEXT_INDEX_CACHE_BYTES,
    authEpoch: syncTextIndexAuthEpoch,
  };
}

export function getOrCreateCachedTextIndex(text: string): TextIndex {
  syncAuthEpoch(workerRuntime.authEpoch);
  if (text.length >= SYNC_TEXT_INDEX_MAX_CHARS) return indexText(text);
  const cached = peekCachedTextIndex(text);
  if (cached) return cached;
  const created = indexText(text);
  storeCachedTextIndex(text, created);
  return created;
}

// 普通短文本保持同步（<128 KiB 走 16 槽 / 4 MiB LRU），窗口级大文本才启用线程；只处理服务端已返回的内容。
export function useTextIndex(text: string | undefined, target: ComputeTarget, visible: boolean) {
  const [loaded, setLoaded] = useState<{ text: string; index: TextIndex; target: ComputeTarget }>();
  const asyncIndex = text !== undefined && text.length >= SYNC_TEXT_INDEX_MAX_CHARS && typeof Worker === "function";
  const index = useMemo(() => {
    if (text === undefined) return undefined;
    if (!asyncIndex) return getOrCreateCachedTextIndex(text);
    return loaded?.text === text && loaded.target === target ? loaded.index : undefined;
  }, [text, asyncIndex, loaded, target]);
  useEffect(() => {
    if (!asyncIndex) {
      setLoaded(undefined);
      return;
    }
    if (index || !visible) return;
    const controller = new AbortController();
    void workerRuntime.run<TextIndex>("document", target, 0, { kind: "text", text }, controller.signal).then(
      result => {
        if (!controller.signal.aborted) setLoaded({ text, index: result, target });
      },
      error => {
        if (!controller.signal.aborted && error.name !== "AbortError") setLoaded({ text, index: indexText(text), target });
      },
    );
    return () => controller.abort();
  }, [asyncIndex, index, target, text, visible]);
  // 同一目标静默刷新时保留旧索引和对应原文，避免新索引未到就把虚拟列表高度清零。
  const retained =
    !index &&
    asyncIndex &&
    loaded?.target.authEpoch === target.authEpoch &&
    loaded.target.scopeKey === target.scopeKey &&
    loaded.target.targetId === target.targetId
      ? loaded
      : undefined;
  const displayedIndex = index ?? retained?.index;
  const displayedText = retained?.text ?? text;
  return {
    pending: asyncIndex && !index,
    length: displayedIndex?.offsets.length ?? 0,
    maxLineNumber: displayedIndex?.maxLineNumber ?? displayedIndex?.offsets.length ?? 0,
    get: (row: number) => (displayedIndex && displayedText !== undefined ? lineAt(displayedText, displayedIndex.offsets, row) : ""),
    lineNumber: (row: number) => displayedIndex?.lineNumbers?.[row] ?? row + 1,
    rowForLine: (targetLine: number): number => {
      const nums = displayedIndex?.lineNumbers;
      if (!nums || nums.length === 0) return Math.max(0, targetLine - 1);
      let lo = 0;
      let hi = nums.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if ((nums[mid] ?? 0) < targetLine) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    },
    widest: displayedIndex?.widest ?? 0,
  };
}
