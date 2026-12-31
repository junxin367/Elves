import type { FileDiffMetadata } from "@pierre/diffs";
import { workerRuntime } from "../../workers/runtime/workerRuntime";
import type { PierreUnifiedDiffView } from "./pierreDiff";

/** Diff 解析与行表共享 LRU 缓存槽位上限（控制多标签关签重开复用同时防止内存膨胀）。 */
export const PIERRE_DIFF_CACHE_MAX_ENTRIES = 16;
/** Diff 解析与行表共享 LRU 缓存字节上限（8 MiB）。 */
export const PIERRE_DIFF_CACHE_MAX_BYTES = 8 * 1024 * 1024;

interface CachedPierrePatchEntry {
  readonly key: string;
  readonly files: readonly FileDiffMetadata[];
  readonly fileCacheKeys: readonly string[];
  readonly views: Map<string, PierreUnifiedDiffView>;
  bytes: number;
}

export interface PierreDiffCacheStats {
  readonly entries: number;
  readonly bytes: number;
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly authEpoch: number;
}

const patchEntries = new Map<string, CachedPierrePatchEntry>();
const fileKeyToPatchKey = new Map<string, string>();
let totalBytes = 0;
let cachedAuthEpoch = workerRuntime.authEpoch;

function resetCacheState(nextEpoch: number): void {
  patchEntries.clear();
  fileKeyToPatchKey.clear();
  totalBytes = 0;
  cachedAuthEpoch = nextEpoch;
}

function syncAuthEpoch(epoch: number): void {
  if (epoch !== cachedAuthEpoch) {
    resetCacheState(epoch);
  }
}

function hashPatchContent(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`;
}

function removeEntry(key: string): void {
  const existing = patchEntries.get(key);
  if (!existing) return;
  patchEntries.delete(key);
  totalBytes = Math.max(0, totalBytes - existing.bytes);
  for (const fileCacheKey of existing.fileCacheKeys) {
    if (fileKeyToPatchKey.get(fileCacheKey) === key) {
      fileKeyToPatchKey.delete(fileCacheKey);
    }
  }
}

function touchEntry(key: string, entry: CachedPierrePatchEntry): void {
  patchEntries.delete(key);
  patchEntries.set(key, entry);
}

function evictOverflow(protectedKey?: string): void {
  for (const key of [...patchEntries.keys()]) {
    if (patchEntries.size <= PIERRE_DIFF_CACHE_MAX_ENTRIES && totalBytes <= PIERRE_DIFF_CACHE_MAX_BYTES) {
      break;
    }
    if (key === protectedKey && patchEntries.size === 1) {
      break;
    }
    if (key === protectedKey) continue;
    removeEntry(key);
  }
  if (totalBytes > PIERRE_DIFF_CACHE_MAX_BYTES && protectedKey) {
    removeEntry(protectedKey);
  }
}

/** 估算补丁解析结果的近似内存占用（UTF-16 文本字节下界）。 */
export function estimatePierrePatchBytes(preparedLength: number): number {
  return Math.max(512, preparedLength * 2);
}

/** 计算确定性 @pierre/diffs cacheKeyPrefix（授权代次 + 规范化路径 + 长度 + 双 32 位内容哈希）。 */
export function buildPierreDiffCacheKeyPrefix(preparedPatchText: string, normalizedPath: string): string {
  syncAuthEpoch(workerRuntime.authEpoch);
  return `elves-diff:e${cachedAuthEpoch}:${normalizedPath}:${preparedPatchText.length}:${hashPatchContent(preparedPatchText)}`;
}

export function peekCachedPierrePatchFiles(cacheKeyPrefix: string): readonly FileDiffMetadata[] | null {
  syncAuthEpoch(workerRuntime.authEpoch);
  if (!cacheKeyPrefix) return null;
  const hit = patchEntries.get(cacheKeyPrefix);
  if (!hit) return null;
  touchEntry(cacheKeyPrefix, hit);
  return hit.files;
}

export function storeCachedPierrePatchFiles(cacheKeyPrefix: string, files: readonly FileDiffMetadata[], estimatedBytes: number): void {
  syncAuthEpoch(workerRuntime.authEpoch);
  if (!cacheKeyPrefix || files.length === 0) return;
  const safeBytes = Math.max(256, Math.trunc(estimatedBytes));
  if (safeBytes > PIERRE_DIFF_CACHE_MAX_BYTES) return;

  removeEntry(cacheKeyPrefix);
  const fileCacheKeys: string[] = [];
  for (const file of files) {
    if (file.cacheKey) {
      fileCacheKeys.push(file.cacheKey);
      fileKeyToPatchKey.set(file.cacheKey, cacheKeyPrefix);
    }
  }
  const entry: CachedPierrePatchEntry = {
    key: cacheKeyPrefix,
    files,
    fileCacheKeys,
    views: new Map(),
    bytes: safeBytes,
  };
  patchEntries.set(cacheKeyPrefix, entry);
  totalBytes += safeBytes;
  evictOverflow(cacheKeyPrefix);
}

export function peekCachedPierreUnifiedDiffView(fileDiff: FileDiffMetadata): PierreUnifiedDiffView | null {
  syncAuthEpoch(workerRuntime.authEpoch);
  const fileCacheKey = fileDiff.cacheKey;
  if (!fileCacheKey) return null;
  const patchKey = fileKeyToPatchKey.get(fileCacheKey);
  if (!patchKey) return null;
  const entry = patchEntries.get(patchKey);
  if (!entry) return null;
  const view = entry.views.get(fileCacheKey) ?? null;
  if (view) touchEntry(patchKey, entry);
  return view;
}

export function storeCachedPierreUnifiedDiffView(fileDiff: FileDiffMetadata, view: PierreUnifiedDiffView): void {
  syncAuthEpoch(workerRuntime.authEpoch);
  const fileCacheKey = fileDiff.cacheKey;
  if (!fileCacheKey) return;
  const patchKey = fileKeyToPatchKey.get(fileCacheKey);
  if (!patchKey) return;
  const entry = patchEntries.get(patchKey);
  if (!entry) return;

  if (!entry.views.has(fileCacheKey)) {
    const viewBytes = Math.max(256, view.lines.length * 64);
    if (entry.bytes + viewBytes > PIERRE_DIFF_CACHE_MAX_BYTES) return;
    entry.bytes += viewBytes;
    totalBytes += viewBytes;
  }
  entry.views.set(fileCacheKey, view);
  touchEntry(patchKey, entry);
  evictOverflow(patchKey);
}

export function getPierreDiffCacheStats(): PierreDiffCacheStats {
  syncAuthEpoch(workerRuntime.authEpoch);
  return {
    entries: patchEntries.size,
    bytes: totalBytes,
    maxEntries: PIERRE_DIFF_CACHE_MAX_ENTRIES,
    maxBytes: PIERRE_DIFF_CACHE_MAX_BYTES,
    authEpoch: cachedAuthEpoch,
  };
}

export function clearPierreDiffCache(): void {
  resetCacheState(workerRuntime.authEpoch);
}
