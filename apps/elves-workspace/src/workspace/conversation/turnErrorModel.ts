// 会话内统一无边框双级语义错误解析、安全外链分段与 Codex 重试链收敛薄适配层。
// 规则真源已原样迁移至 src/protocol/conversation/turn-error.ts（来自基线 6072e9be6 features/conversation/turn-error.js）；
// 本文件仅提供 React 强类型壳与纯数据外链分段投影，不再重复实现错误分类/解包/重试链规则。

import {
  computeRetryChainState as protocolComputeRetryChainState,
  isRetryableTurnError as protocolIsRetryableTurnError,
  parseTurnError as protocolParseTurnError,
} from "../../protocol/conversation/turn-error";
import type { ConversationBackend, TranscriptErrorPayload } from "./conversationCoreModel";

export type ErrorSemanticTone = "warning" | "danger";

export interface ParsedTurnError {
  readonly message: string;
  readonly details: readonly string[];
  readonly httpCode: number | null;
  readonly displayCode: string;
  readonly errorType: string;
  readonly tone: ErrorSemanticTone;
  readonly verbatim: boolean;
}

export interface ErrorLinkedSegment {
  readonly type: "text" | "link" | "tail-link";
  readonly text: string;
  readonly href?: string;
  readonly trailing?: string;
}

export interface RetryChainTurnLike {
  readonly id: string;
  readonly status?: string;
  readonly error?: TranscriptErrorPayload | string | null;
  readonly items?: readonly { readonly type?: string; readonly role?: string }[];
  readonly itemsComplete?: boolean;
  readonly remoteSentDisplayOnly?: boolean;
}

export interface RetryChainResult {
  readonly suppressedErrorTurnIds: ReadonlySet<string>;
  readonly hiddenTurnIds: ReadonlySet<string>;
  readonly continuationTurnIds: ReadonlySet<string>;
}

/** 委托协议真源 `protocol/conversation/turn-error.ts::parseTurnError`。 */
export function parseTurnError(error: TranscriptErrorPayload | string | null | undefined): ParsedTurnError {
  const parsed = protocolParseTurnError(error);
  const details =
    Array.isArray(parsed.details) && parsed.details.length > 0
      ? parsed.details
      : error && typeof error === "object" && Array.isArray(error.details)
        ? error.details.filter((d): d is string => typeof d === "string" && d.length > 0)
        : [];
  return {
    message: parsed.message,
    details,
    httpCode: parsed.httpCode ?? null,
    displayCode: parsed.displayCode ?? "",
    errorType: parsed.errorType ?? "",
    tone: parsed.tone === "warning" ? "warning" : "danger",
    verbatim: Boolean(parsed.verbatim),
  };
}

/** 委托协议真源 `protocol/conversation/turn-error.ts::isRetryableTurnError`。 */
export function isRetryableTurnError(error: TranscriptErrorPayload | string | null | undefined, parsed?: ParsedTurnError): boolean {
  if (!error) return false;
  const normalized = typeof error === "string" ? { message: error } : error;
  return Boolean(protocolIsRetryableTurnError(normalized, parsed ?? null));
}

const HTTP_URL_RE = /https?:\/\/[^\s<>"'`]+/giu;
const TRAILING_PUNCT_RE = /[.,;:!?。，；：！？)\]）】》〉」』"']$/u;

function isBalanced(text: string, open: string, close: string): boolean {
  let depth = 0;
  for (const ch of text) {
    if (ch === open) depth += 1;
    else if (ch === close) depth -= 1;
  }
  return depth >= 0;
}

function splitUrlToken(raw: string): { url: string; trailing: string } {
  let url = raw;
  let trailing = "";
  while (url.length > 0 && TRAILING_PUNCT_RE.test(url)) {
    const last = url[url.length - 1] ?? "";
    if (last === ")" && isBalanced(url, "(", ")")) break;
    if (last === "]" && isBalanced(url, "[", "]")) break;
    if (last === "}" && isBalanced(url, "{", "}")) break;
    trailing = last + trailing;
    url = url.slice(0, -1);
  }
  return { url, trailing };
}

/** 将错误文本分段为纯文本与安全 http(s) 外链（对应旧 turn-error.js::appendLinkedText 的 React 纯数据分段投影，不注入原始 HTML）。 */
export function splitErrorLinkedSegments(text: string): ErrorLinkedSegment[] {
  if (!text) return [];
  const matches: Array<{ start: number; fullEnd: number; url: string; trailing: string }> = [];
  for (const match of text.matchAll(HTTP_URL_RE)) {
    if (match.index === undefined) continue;
    const { url, trailing } = splitUrlToken(match[0]);
    try {
      const parsed = new URL(url);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) continue;
    } catch {
      continue;
    }
    matches.push({ start: match.index, fullEnd: match.index + match[0].length, url, trailing });
  }
  if (matches.length === 0) return [{ type: "text", text }];

  const segments: ErrorLinkedSegment[] = [];
  let cursor = 0;
  for (let i = 0; i < matches.length; i += 1) {
    const item = matches[i];
    if (!item) continue;
    const isLast = i === matches.length - 1;
    const afterFull = text.slice(item.fullEnd);
    const beforeRaw = text.slice(cursor, item.start);
    const beforeAll = text.slice(0, item.start);
    const isTailStandalone = isLast && /^\s*$/u.test(afterFull) && beforeAll.trim().length > 0 && !/[(\[（【「『"']$/u.test(beforeAll);

    if (isTailStandalone) {
      const trimmedBefore = beforeRaw.replace(/[ \t]+$/u, "");
      if (trimmedBefore) segments.push({ type: "text", text: trimmedBefore });
      segments.push({ type: "tail-link", text: item.url, href: item.url, ...(item.trailing ? { trailing: item.trailing } : {}) });
      if (afterFull.includes("\n")) segments.push({ type: "text", text: afterFull });
      cursor = text.length;
    } else {
      if (beforeRaw) segments.push({ type: "text", text: beforeRaw });
      segments.push({ type: "link", text: item.url, href: item.url });
      if (item.trailing) segments.push({ type: "text", text: item.trailing });
      cursor = item.fullEnd;
    }
  }
  if (cursor < text.length) segments.push({ type: "text", text: text.slice(cursor) });
  return segments;
}

/** 委托协议真源 `protocol/conversation/turn-error.ts::computeRetryChainState`。 */
export function computeRetryChainState(sortedTurns: readonly RetryChainTurnLike[], backend: ConversationBackend = "codex"): RetryChainResult {
  const normalizedTurns = sortedTurns.map(turn => ({
    ...turn,
    error: typeof turn.error === "string" ? { message: turn.error } : turn.error,
    items: (turn.items ?? []).map(item => ({
      ...item,
      type: item.type ?? (item.role === "user" ? "userMessage" : item.role === "error" ? "error" : item.role),
    })),
  }));
  return protocolComputeRetryChainState(normalizedTurns, backend);
}

export interface TranscriptRetryChainCollapseResult {
  readonly suppressedErrorItemIds: ReadonlySet<string>;
  readonly latestErrorItemId: string | null;
  readonly collapsedCount: number;
}

/** 基于消息流 `TranscriptItem[]` 聚合轮次后委托 `computeRetryChainState`。 */
export function collapseTranscriptRetryErrorItems(
  items: readonly {
    readonly id: string;
    readonly role: string;
    readonly turnId?: string | null;
    readonly errorMessage?: string;
    readonly errorPayload?: TranscriptErrorPayload;
    readonly text?: string;
  }[],
  backend: ConversationBackend = "codex",
): TranscriptRetryChainCollapseResult {
  const suppressedErrorItemIds = new Set<string>();
  if (backend !== "codex" || items.length < 2) {
    return { suppressedErrorItemIds, latestErrorItemId: null, collapsedCount: 0 };
  }

  const turnsByOrder: Array<{
    id: string;
    status?: string;
    error?: TranscriptErrorPayload | string | null;
    items: Array<{ role: string; id: string }>;
  }> = [];
  const turnMap = new Map<string, (typeof turnsByOrder)[number]>();

  for (const item of items) {
    const turnId = item.turnId || "";
    if (!turnId) continue;
    let bucket = turnMap.get(turnId);
    if (!bucket) {
      bucket = { id: turnId, items: [] };
      turnMap.set(turnId, bucket);
      turnsByOrder.push(bucket);
    }
    bucket.items.push({ role: item.role, id: item.id });
    if (item.role === "error") {
      bucket.status = "failed";
      bucket.error = item.errorPayload ?? item.errorMessage ?? item.text ?? "执行出错";
    }
  }

  const chain = computeRetryChainState(turnsByOrder, backend);
  if (chain.suppressedErrorTurnIds.size === 0) {
    return { suppressedErrorItemIds, latestErrorItemId: null, collapsedCount: 0 };
  }

  let latestErrorItemId: string | null = null;
  for (const item of items) {
    if (item.role !== "error") continue;
    if (item.turnId && (chain.suppressedErrorTurnIds.has(item.turnId) || chain.hiddenTurnIds.has(item.turnId))) {
      suppressedErrorItemIds.add(item.id);
    } else {
      latestErrorItemId = item.id;
    }
  }
  return {
    suppressedErrorItemIds,
    latestErrorItemId,
    collapsedCount: suppressedErrorItemIds.size,
  };
}
