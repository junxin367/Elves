// 已发送消息图片本地预览桥接缓存（零 React 依赖，供输入栏附件与会话消息流缩略图无缝移交已解码预览）。
// 目标：消除输入栏已就绪图片在发送落入消息流（S2/S3 -> S4）时因 URL 切换为 /api/images/<hash> 或探测 /thumbnail 404 而闪现「正在加载图片…」。

const MAX_PREVIEW_ENTRIES = 48;
const PREVIEW_TTL_MS = 5 * 60 * 1000;
const THREAD_FALLBACK_WINDOW_MS = 20 * 1000;

interface SubmittedPreviewBatch {
  readonly clientMessageId: string;
  threadId: string | null;
  readonly urls: readonly string[];
  readonly createdAtMs: number;
}

interface DecodedSourceEntry {
  readonly previewUrl: string;
  readonly updatedAtMs: number;
}

const batchesByClientId = new Map<string, SubmittedPreviewBatch>();
const decodedBySource = new Map<string, DecodedSourceEntry>();

function isUsablePreviewUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  return (
    /^data:image\/(?:png|jpeg|gif|webp);base64,/iu.test(trimmed) ||
    /^blob:/iu.test(trimmed) ||
    /^\/api\/(?:images|input-files|desktop\/input-files)\//u.test(trimmed) ||
    /^https?:\/\//iu.test(trimmed)
  );
}

function pruneExpired(nowMs: number): void {
  for (const [key, entry] of decodedBySource) {
    if (nowMs - entry.updatedAtMs > PREVIEW_TTL_MS) {
      decodedBySource.delete(key);
    }
  }
  while (decodedBySource.size > MAX_PREVIEW_ENTRIES * 2) {
    const oldest = decodedBySource.keys().next().value;
    if (oldest === undefined) break;
    decodedBySource.delete(oldest);
  }
  for (const [key, batch] of batchesByClientId) {
    if (nowMs - batch.createdAtMs > PREVIEW_TTL_MS) {
      batchesByClientId.delete(key);
    }
  }
  while (batchesByClientId.size > MAX_PREVIEW_ENTRIES) {
    const oldest = batchesByClientId.keys().next().value;
    if (oldest === undefined) break;
    batchesByClientId.delete(oldest);
  }
}

/** 记录输入栏缩略图实际成功解码的 URL（如 data: 或已就绪的暂存缩略图/原图），避免消息流首帧盲试 404 线路。 */
export function rememberDecodedAttachmentPreview(originalSource: string | null | undefined, decodedUrl: string | null | undefined, nowMs = Date.now()): void {
  const srcKey = typeof originalSource === "string" ? originalSource.trim() : "";
  if (!srcKey || !isUsablePreviewUrl(decodedUrl)) return;
  pruneExpired(nowMs);
  const resolved = decodedUrl.trim();
  if (decodedBySource.has(srcKey)) decodedBySource.delete(srcKey);
  decodedBySource.set(srcKey, { previewUrl: resolved, updatedAtMs: nowMs });
  if (resolved !== srcKey) {
    if (decodedBySource.has(resolved)) decodedBySource.delete(resolved);
    decodedBySource.set(resolved, { previewUrl: resolved, updatedAtMs: nowMs });
  }
}

/** 提交发送时按 clientMessageId（及可选 threadId）登记本条消息附带的有序本地预览图列表。 */
export function registerSubmittedMediaPreviews(params: {
  readonly clientMessageId: string | null | undefined;
  readonly threadId?: string | null;
  readonly previewUrls: readonly (string | null | undefined)[];
  readonly nowMs?: number;
}): void {
  const cid = typeof params.clientMessageId === "string" ? params.clientMessageId.trim() : "";
  if (!cid) return;
  const nowMs = params.nowMs ?? Date.now();
  pruneExpired(nowMs);
  const urls = params.previewUrls.map(url => {
    if (!isUsablePreviewUrl(url)) return "";
    const trimmed = url.trim();
    return decodedBySource.get(trimmed)?.previewUrl ?? trimmed;
  });
  if (!urls.some(Boolean)) return;
  const tid = typeof params.threadId === "string" && params.threadId.trim() ? params.threadId.trim() : null;
  if (batchesByClientId.has(cid)) batchesByClientId.delete(cid);
  batchesByClientId.set(cid, {
    clientMessageId: cid,
    threadId: tid,
    urls,
    createdAtMs: nowMs,
  });
}

/** 新建会话在服务端返回 createdThreadId 后将已登记预览批次绑定到正式会话 ID。 */
export function bindSubmittedMediaPreviewThread(clientMessageId: string | null | undefined, threadId: string | null | undefined): void {
  const cid = typeof clientMessageId === "string" ? clientMessageId.trim() : "";
  const tid = typeof threadId === "string" ? threadId.trim() : "";
  if (!cid || !tid) return;
  const existing = batchesByClientId.get(cid);
  if (existing) {
    existing.threadId = tid;
  }
}

/** 查找已发送消息第 imageIndex 张图片是否有可直接复用的已解码本地预览地址。 */
export function lookupSentMediaPreview(query: {
  readonly threadId?: string | null;
  readonly clientMessageId?: string | null;
  readonly imageIndex?: number;
  readonly totalImages?: number;
  readonly url?: string | null;
  readonly source?: string | null;
  readonly nowMs?: number;
}): string | null {
  const nowMs = query.nowMs ?? Date.now();
  pruneExpired(nowMs);

  for (const candidate of [query.url, query.source]) {
    const key = typeof candidate === "string" ? candidate.trim() : "";
    if (!key) continue;
    const decoded = decodedBySource.get(key);
    if (decoded) return decoded.previewUrl;
    if (/^data:image\/(?:png|jpeg|gif|webp);base64,/iu.test(key) || /^blob:/iu.test(key)) {
      return key;
    }
  }

  const idx = typeof query.imageIndex === "number" && query.imageIndex >= 0 ? query.imageIndex : -1;
  const cid = typeof query.clientMessageId === "string" ? query.clientMessageId.trim() : "";
  if (cid && idx >= 0) {
    const batch = batchesByClientId.get(cid);
    const hit = batch?.urls[idx];
    if (hit) return hit;
  }

  const tid = typeof query.threadId === "string" ? query.threadId.trim() : "";
  if (tid && idx >= 0) {
    let newestMatch: SubmittedPreviewBatch | null = null;
    for (const batch of batchesByClientId.values()) {
      if (batch.threadId !== tid) continue;
      if (nowMs - batch.createdAtMs > THREAD_FALLBACK_WINDOW_MS) continue;
      if (typeof query.totalImages === "number" && query.totalImages > 0 && batch.urls.length !== query.totalImages) continue;
      if (!newestMatch || batch.createdAtMs >= newestMatch.createdAtMs) {
        newestMatch = batch;
      }
    }
    const hit = newestMatch?.urls[idx];
    if (hit) return hit;
  }

  return null;
}

export function clearSentMediaPreviewCacheForTest(): void {
  batchesByClientId.clear();
  decodedBySource.clear();
}
