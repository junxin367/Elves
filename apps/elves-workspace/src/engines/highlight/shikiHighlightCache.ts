// 全站共享 Shiki 分词结果字节封顶 LRU 缓存（供文件代码详情与阶段 4 定态代码块同源复用）：
// - 严格按 12 MiB 字节上限与 512 槽上限淘汰，防止跨文件切换造成无界内存增长；
// - 所有读取、写入与统计入口均先执行 syncAuthEpoch(workerRuntime.authEpoch)，切授权或测试重置时立即清空。

import { workerRuntime } from "../../workers/runtime/workerRuntime";
import { type ShikiCodeHighlightState, registerShikiHighlightCacheBridge } from "./sharedHighlighter";

export const MAX_SHIKI_HIGHLIGHT_CACHE_BYTES = 12 * 1024 * 1024;
const MAX_SHIKI_HIGHLIGHT_CACHE_ENTRIES = 512;
const SHIKI_LINE_BASE_BYTES = 96;
const SHIKI_TOKEN_BASE_BYTES = 48;

export interface ShikiHighlightCacheStats {
  readonly entries: number;
  readonly totalBytes: number;
  readonly maxBytes: number;
  readonly authEpoch: number;
}

interface ShikiHighlightCacheEntry {
  readonly state: ShikiCodeHighlightState;
  readonly bytes: number;
}

const highlightCache = new Map<string, ShikiHighlightCacheEntry>();
let totalCachedBytes = 0;
let cachedAuthEpoch = workerRuntime.authEpoch;

function syncAuthEpoch(epoch: number): void {
  if (epoch === cachedAuthEpoch) return;
  cachedAuthEpoch = epoch;
  highlightCache.clear();
  totalCachedBytes = 0;
}

export function buildShikiHighlightCacheKey(lang: string, sourceText: string): string {
  return lang ? `${lang}\0${sourceText}` : "";
}

export function estimateShikiHighlightStateBytes(cacheKey: string, state: ShikiCodeHighlightState): number {
  let bytes = 128 + cacheKey.length * 2 + state.lang.length * 2;
  for (let i = 0; i < state.lines.length; i += 1) {
    const line = state.lines[i]!;
    bytes += SHIKI_LINE_BASE_BYTES + line.raw.length * 2;
    for (let t = 0; t < line.tokens.length; t += 1) {
      const tok = line.tokens[t]!;
      bytes += SHIKI_TOKEN_BASE_BYTES + (tok.text.length + tok.className.length) * 2;
    }
  }
  return bytes;
}

function shouldKeepExistingState(existing: ShikiCodeHighlightState, incoming: ShikiCodeHighlightState): boolean {
  if (existing === incoming) return true;
  if (existing.lang !== incoming.lang) return false;
  if (existing.highlightedCount > incoming.highlightedCount) return true;
  return existing.highlightedCount === incoming.highlightedCount && (!incoming.complete || existing.complete);
}

export function peekCachedShikiHighlightState(cacheKey: string): ShikiCodeHighlightState | null {
  syncAuthEpoch(workerRuntime.authEpoch);
  if (!cacheKey) return null;
  const hit = highlightCache.get(cacheKey);
  if (!hit) return null;
  highlightCache.delete(cacheKey);
  highlightCache.set(cacheKey, hit);
  return hit.state;
}

export function storeCachedShikiHighlightState(cacheKey: string, state: ShikiCodeHighlightState): void {
  syncAuthEpoch(workerRuntime.authEpoch);
  if (!cacheKey || !state || state.highlightedCount <= 0 || state.lines.length === 0) return;

  const existing = highlightCache.get(cacheKey);
  if (existing && shouldKeepExistingState(existing.state, state)) {
    highlightCache.delete(cacheKey);
    highlightCache.set(cacheKey, existing);
    return;
  }

  const bytes = estimateShikiHighlightStateBytes(cacheKey, state);
  if (bytes > MAX_SHIKI_HIGHLIGHT_CACHE_BYTES) {
    if (existing) {
      highlightCache.delete(cacheKey);
      totalCachedBytes = Math.max(0, totalCachedBytes - existing.bytes);
    }
    return;
  }

  if (existing) {
    highlightCache.delete(cacheKey);
    totalCachedBytes = Math.max(0, totalCachedBytes - existing.bytes);
  }
  highlightCache.set(cacheKey, { state, bytes });
  totalCachedBytes += bytes;

  while ((totalCachedBytes > MAX_SHIKI_HIGHLIGHT_CACHE_BYTES || highlightCache.size > MAX_SHIKI_HIGHLIGHT_CACHE_ENTRIES) && highlightCache.size > 0) {
    const oldest = highlightCache.entries().next().value;
    if (!oldest) break;
    highlightCache.delete(oldest[0]);
    totalCachedBytes = Math.max(0, totalCachedBytes - oldest[1].bytes);
  }
}

export function clearCachedShikiHighlightStates(): void {
  cachedAuthEpoch = workerRuntime.authEpoch;
  highlightCache.clear();
  totalCachedBytes = 0;
}

export function getCachedShikiHighlightStats(): ShikiHighlightCacheStats {
  syncAuthEpoch(workerRuntime.authEpoch);
  return {
    entries: highlightCache.size,
    totalBytes: totalCachedBytes,
    maxBytes: MAX_SHIKI_HIGHLIGHT_CACHE_BYTES,
    authEpoch: cachedAuthEpoch,
  };
}

// 注册至 sharedHighlighter 的无环桥接槽：主线程导入即生效，同时避免 highlight-worker 经 highlight-core 静态拖入 workspace-core。
registerShikiHighlightCacheBridge({
  peek: peekCachedShikiHighlightState,
  store: storeCachedShikiHighlightState,
  clear: clearCachedShikiHighlightStates,
  tokenizeOffThread: (lines, lang, target, signal) => {
    if (typeof Worker !== "function" || workerRuntime.signal.aborted) return Promise.resolve(null);
    return workerRuntime
      .run<ShikiCodeHighlightState>(
        "highlight",
        {
          authEpoch: workerRuntime.authEpoch,
          scopeKey: target.scopeKey,
          targetId: target.targetId,
          revision: target.revision,
        },
        1,
        { lines, language: lang },
        signal,
      )
      .catch(() => null);
  },
});
