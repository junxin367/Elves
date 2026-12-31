import { createMarkdownRenderer } from "../../engines/markdown/markdownRenderer";
import { indexMarkdown, indexText } from "./documentModel";

export const DOCUMENT_WORKER_LRU_CAPACITY = 4;

interface CachedDocumentEntry {
  readonly length: number;
  readonly read: ReturnType<typeof indexMarkdown>;
}

export function computeDocumentFingerprint(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + (i & 255)), 0x85ebca6b);
  }
  return `${text.length}:${((h1 ^ (h1 >>> 16)) >>> 0).toString(36)}:${((h2 ^ (h2 >>> 15)) >>> 0).toString(36)}`;
}

export function createDocumentWorkerHandler(post: (payload: unknown, options?: { transfer?: Transferable[] }) => void) {
  const renderer = createMarkdownRenderer();
  // 最多驻留最近 4 份文档（长度+内容指纹 LRU），卸载标签保留供二次重开秒命，authEpoch 变化时整池清空。
  const cache = new Map<string, CachedDocumentEntry>();
  let activeAuthEpoch: string | number | null = null;

  return ({ data }: { readonly data: { readonly taskId?: string; readonly input?: Record<string, unknown> } }) => {
    const { taskId, input } = data;
    try {
      if (!input) {
        post({ taskId, result: null });
        return;
      }
      const nextAuthEpoch = input.authEpoch;
      if (typeof nextAuthEpoch === "number" || typeof nextAuthEpoch === "string") {
        if (activeAuthEpoch !== null && activeAuthEpoch !== nextAuthEpoch) {
          cache.clear();
        }
        activeAuthEpoch = nextAuthEpoch;
      }
      if (input.kind === "clear") {
        cache.clear();
        return;
      }
      if (input.kind === "discard") {
        if (typeof input.key === "string" && input.key) cache.delete(input.key);
        else if (typeof input.id === "number") cache.delete(`id:${input.id}`);
        return;
      }
      if (input.kind === "text") {
        const result = indexText(String(input.text ?? ""));
        post({ taskId, result }, { transfer: [result.offsets.buffer, result.lineNumbers.buffer] });
        return;
      }
      const text = typeof input.text === "string" ? input.text : undefined;
      const start = Number(input.start ?? 0);
      const size = Number(input.size ?? 0);
      const cacheKey =
        typeof input.key === "string" && input.key
          ? input.key
          : text !== undefined
            ? computeDocumentFingerprint(text)
            : typeof input.id === "number"
              ? `id:${input.id}`
              : "";
      let entry = cacheKey ? cache.get(cacheKey) : undefined;
      if (entry && text !== undefined && entry.length !== text.length) {
        cache.delete(cacheKey);
        entry = undefined;
      }
      if (entry) {
        cache.delete(cacheKey);
        cache.set(cacheKey, entry);
      } else if (cacheKey && text !== undefined) {
        entry = { length: text.length, read: indexMarkdown(renderer, text) };
        cache.set(cacheKey, entry);
        while (cache.size > DOCUMENT_WORKER_LRU_CAPACITY) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey === undefined) break;
          cache.delete(oldestKey);
        }
      }
      const result = entry ? entry.read(start, size) : null;
      post({ taskId, result });
    } catch {
      post({ taskId, error: true });
    }
  };
}

if (typeof self !== "undefined" && typeof self.postMessage === "function" && typeof window === "undefined") {
  self.onmessage = createDocumentWorkerHandler((payload, options) => {
    if (options?.transfer) self.postMessage(payload, options);
    else self.postMessage(payload);
  });
}
