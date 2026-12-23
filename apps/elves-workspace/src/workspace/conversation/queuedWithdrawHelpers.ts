// 排队消息取回兜底与水合辅助（从 queuedWithdrawModel.ts 拆分）：
// 承载旧版后端附件本地化拉取、原始排队输入解析与服务端 authoritative draft 水合。
// 旧位置：assets/harness/features/queue/queued-edit.js:1-2,62-253

import { encodeBase64Bytes } from "../../../../../assets/harness/format.js";
import { isLocalInput } from "../../../../../assets/harness/local-inputs.js";
import { canonicalImageMime } from "../../engines/markdown/attachments";
import type { ComposerDraftPayload } from "../runtime/composerController";
import { queuedMessageInputDraft } from "./composerFileMentions";
import type { ComposerAttachmentRef, FileMentionChip, InlineQuoteChip, SkillChip, TopQuoteCard } from "./conversationModel";
import { type RawDesktopLocalInput, buildStagedImageUrl } from "./localInputsBridge";

const MAX_FALLBACK_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
const SUPPORTED_FALLBACK_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export interface FallbackAttachmentEntry {
  readonly id?: string;
  readonly kind: string;
  readonly name: string;
  readonly size?: number;
  readonly mime?: string;
  readonly dataUrl?: string;
  readonly previewUrl?: string;
  readonly url?: string;
  readonly path?: string;
  readonly source?: string;
  readonly staged?: Readonly<Record<string, unknown>>;
}

export interface FallbackOrdinaryDraft {
  readonly text: string;
  readonly skills: readonly SkillChip[];
  readonly fileMentions: readonly FileMentionChip[];
  readonly inlineQuotes: readonly InlineQuoteChip[];
  readonly quotes: readonly TopQuoteCard[];
  readonly attachments: readonly FallbackAttachmentEntry[];
}

export interface FallbackFetchResponseLike {
  readonly ok: boolean;
  readonly headers?: { readonly get?: (name: string) => string | null } | null;
  readonly arrayBuffer?: () => Promise<ArrayBuffer>;
}

export interface FallbackOrdinaryDraftDeps {
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<FallbackFetchResponseLike>;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function notSubmittedError(message: string): Error & { readonly notSubmitted: true } {
  return Object.assign(new Error(message), { notSubmitted: true as const });
}

function dataUrlByteSize(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return 0;
  const b64 = dataUrl.slice(comma + 1);
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

function normalizeQuoteRecord(raw: unknown, index: number): { readonly inline?: InlineQuoteChip; readonly top?: TopQuoteCard } | null {
  if (!raw || typeof raw !== "object") return null;
  const q = raw as Record<string, unknown>;
  const id = readNonEmptyString(q.id) ?? `withdrawn-q-${index}`;
  const text = readNonEmptyString(q.text) ?? readNonEmptyString(q.preview) ?? "";
  if (q.placement === "inline") {
    return {
      inline: {
        id,
        kind: q.kind === "code" ? "code" : "message",
        text,
        role: readNonEmptyString(q.role),
      },
    };
  }
  const kind: TopQuoteCard["kind"] =
    q.kind === "diff" || q.kind === "file" || q.kind === "code" || q.kind === "doc" || q.kind === "workspaceFile" ? q.kind : "message";
  return {
    top: {
      id,
      kind,
      text,
      title: readNonEmptyString(q.title),
      sourcePath: readNonEmptyString(q.sourcePath) ?? readNonEmptyString(q.path),
      lineRange: readNonEmptyString(q.lineRange),
    },
  };
}

function collectRawQueuedAttachments(message: Readonly<Record<string, unknown>>): FallbackAttachmentEntry[] {
  const ctx = (message.context && typeof message.context === "object" ? message.context : null) as Record<string, unknown> | null;
  const result: FallbackAttachmentEntry[] = [];

  const fileAttachments = Array.isArray(ctx?.fileAttachments) ? ctx.fileAttachments : [];
  for (const raw of fileAttachments) {
    if (!raw || typeof raw !== "object") continue;
    const file = raw as Record<string, unknown>;
    const kind = file.kind === "folder" ? "folder" : file.kind === "file" ? "file" : null;
    if (!kind || (!file.source && !file.staged)) continue;
    const staged = file.staged && typeof file.staged === "object" ? { ...(file.staged as Record<string, unknown>) } : undefined;
    if (file.source) {
      result.push({
        kind: `remote-${kind}`,
        name: readNonEmptyString(file.name) ?? "附件",
        size: Number.isSafeInteger(file.size) ? (file.size as number) : 0,
        source: String(file.source),
        ...(staged ? { staged } : {}),
      });
    } else if (staged) {
      result.push({
        kind,
        name: readNonEmptyString(file.name) ?? "附件",
        size: Number.isSafeInteger(file.size) ? (file.size as number) : 0,
        staged,
      });
    }
  }

  const remoteImages = Array.isArray(message.remoteImages) ? message.remoteImages : [];
  const registeredImages: FallbackAttachmentEntry[] = [];
  for (const raw of remoteImages) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    registeredImages.push({
      kind: "remote",
      name: readNonEmptyString(entry.name) ?? "image.png",
      source: typeof entry.source === "string" ? entry.source : undefined,
      url: typeof entry.url === "string" ? entry.url : "",
      mime: typeof entry.mime === "string" ? entry.mime : undefined,
    });
  }

  const ctxImages = Array.isArray(ctx?.imageAttachments) ? ctx.imageAttachments : null;
  if (ctxImages) {
    for (const raw of ctxImages) {
      if (!raw || typeof raw !== "object") continue;
      const image = raw as Record<string, unknown>;
      const src = typeof image.src === "string" ? image.src : "";
      const registered = registeredImages.find(entry => entry.source && entry.source === src);
      if (registered) {
        result.push({ ...registered, name: readNonEmptyString(image.filename) ?? readNonEmptyString(image.name) ?? registered.name });
        continue;
      }
      if (src) {
        result.push({
          kind: "remote",
          name: readNonEmptyString(image.filename) ?? readNonEmptyString(image.name) ?? "image.png",
          url: src,
          mime: typeof image.mime === "string" ? image.mime : undefined,
        });
      }
    }
  } else {
    result.push(...registeredImages);
  }

  if (Array.isArray(message.attachments)) {
    for (const raw of message.attachments) {
      if (!raw || typeof raw !== "object") continue;
      const entry = raw as Record<string, unknown>;
      if (typeof entry.kind === "string") {
        result.push({
          ...(entry as unknown as FallbackAttachmentEntry),
          name: readNonEmptyString(entry.name) ?? "附件",
        });
      }
    }
  }
  return result;
}

export function extractQueuedInputParts(message: Readonly<Record<string, unknown>>): Omit<FallbackOrdinaryDraft, "attachments"> {
  const ctx = (message.context && typeof message.context === "object" ? message.context : null) as Record<string, unknown> | null;
  const composerDraft = (ctx?.composerDraft && typeof ctx.composerDraft === "object" ? ctx.composerDraft : null) as Record<string, unknown> | null;
  const fallbackText =
    readNonEmptyString(composerDraft?.text) ??
    (typeof composerDraft?.text === "string" ? composerDraft.text : undefined) ??
    (typeof message.prompt === "string" ? message.prompt : typeof message.text === "string" ? message.text : "");

  const rawSkills = Array.isArray(composerDraft?.skills) ? composerDraft.skills : Array.isArray(ctx?.skills) ? ctx.skills : [];
  const skills = rawSkills.filter(item => item && typeof item === "object").map(item => ({ ...(item as SkillChip) }));

  const rawFileMentions = Array.isArray(composerDraft?.fileMentions) ? composerDraft.fileMentions : [];
  const fileMentions = rawFileMentions.filter(item => item && typeof item === "object").map(item => ({ ...(item as FileMentionChip) }));

  const quotes: TopQuoteCard[] = [];
  const inlineQuotes: InlineQuoteChip[] = [];

  if (Array.isArray(composerDraft?.inlineQuotes)) {
    composerDraft.inlineQuotes.forEach((raw, index) => {
      if (!raw || typeof raw !== "object") return;
      const q = raw as Record<string, unknown>;
      inlineQuotes.push({
        id: readNonEmptyString(q.id) ?? `withdrawn-iq-${index}`,
        kind: q.kind === "code" ? "code" : "message",
        text: readNonEmptyString(q.text) ?? readNonEmptyString(q.preview) ?? "",
        ...(readNonEmptyString(q.role) ? { role: readNonEmptyString(q.role) } : {}),
        ...(readNonEmptyString(q.sourceMessageId) ? { sourceMessageId: readNonEmptyString(q.sourceMessageId) } : {}),
        ...(readNonEmptyString(q.sourceThreadId) ? { sourceThreadId: readNonEmptyString(q.sourceThreadId) } : {}),
        ...(readNonEmptyString(q.language) ? { language: readNonEmptyString(q.language) } : {}),
        ...(typeof q._offset === "number" && Number.isFinite(q._offset) ? { _offset: q._offset } : {}),
        ...(typeof q._order === "number" && Number.isSafeInteger(q._order) && q._order >= 0 ? { _order: q._order } : {}),
      });
    });
  }

  const hasDraftInlineQuotes = Array.isArray(composerDraft?.inlineQuotes) && inlineQuotes.length > 0;
  const rawQuotes = Array.isArray(composerDraft?.quotes)
    ? composerDraft.quotes
    : Array.isArray(ctx?.quotes)
      ? ctx.quotes
      : Array.isArray(message.quotes)
        ? message.quotes
        : [];
  rawQuotes.forEach((raw, index) => {
    const normalized = normalizeQuoteRecord(raw, index);
    if (!normalized) return;
    if (normalized.inline) {
      if (!hasDraftInlineQuotes) inlineQuotes.push(normalized.inline);
    } else if (normalized.top) {
      quotes.push(normalized.top);
    }
  });

  return { text: fallbackText, skills, fileMentions, inlineQuotes, quotes };
}

/**
 * 兼容连接旧版后端（尚不支持 queuedWithdrawDraft）时，在移除队列前先由前端本地化图片与本设备暂存文件，绝不静默丢附件。
 * 按 6072e9be6 恢复（LP-0650）：旧位置 assets/harness/features/queue/queued-edit.js:161-231
 */
export async function fallbackOrdinaryDraftFromMessage(
  message: Readonly<Record<string, unknown>>,
  deps: FallbackOrdinaryDraftDeps = {},
): Promise<FallbackOrdinaryDraft> {
  const input = extractQueuedInputParts(message);
  const rawAttachments = collectRawQueuedAttachments(message);
  const fetchFn = deps.fetchImpl ?? (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : undefined);
  const attachments: FallbackAttachmentEntry[] = [];

  for (const entry of rawAttachments) {
    if (isLocalInput(entry) || entry.kind === "inline" || entry.kind === "staged-image") {
      attachments.push({ ...entry });
      continue;
    }
    if (entry.kind === "remote-file" || entry.kind === "remote-folder") {
      if (entry.staged) {
        attachments.push({
          kind: entry.kind === "remote-folder" ? "folder" : "file",
          name: entry.name,
          size: Number.isSafeInteger(entry.size) ? entry.size : 0,
          staged: { ...entry.staged },
        });
        continue;
      }
      throw notSubmittedError("当前运行的服务版本暂不支持将该文件附件取回为普通草稿，请更新服务后重试");
    }
    if (entry.kind === "remote") {
      if (typeof entry.url !== "string" || !entry.url) {
        throw notSubmittedError("原排队图片地址缺失，尚未取回，请刷新后重试");
      }
      if (entry.url.startsWith("data:image/")) {
        const size = dataUrlByteSize(entry.url);
        if (!size || size > MAX_FALLBACK_INLINE_IMAGE_BYTES) {
          throw notSubmittedError("原排队图片体积超过内联限制，请更新服务后重试");
        }
        const comma = entry.url.indexOf(",");
        const semi = entry.url.indexOf(";");
        const headerMime = semi > 5 && semi < comma ? entry.url.slice(5, semi) : "";
        const mime = canonicalImageMime(entry.mime || headerMime || "image/png");
        if (!SUPPORTED_FALLBACK_IMAGE_MIMES.has(mime)) {
          throw notSubmittedError("原排队图片格式不支持本地内联取回，请更新服务后重试");
        }
        attachments.push({ kind: "inline", name: entry.name || "image.png", mime, dataUrl: entry.url, previewUrl: entry.url, size });
        continue;
      }
      if (!fetchFn) {
        throw notSubmittedError("无法读取原排队图片，尚未取回，请刷新后重试");
      }
      const response = await fetchFn(entry.url, { credentials: "same-origin" });
      if (!response?.ok || typeof response.arrayBuffer !== "function") {
        throw notSubmittedError("无法读取原排队图片，尚未取回，请刷新后重试");
      }
      const buffer = await response.arrayBuffer();
      if (!buffer.byteLength || buffer.byteLength > MAX_FALLBACK_INLINE_IMAGE_BYTES) {
        throw notSubmittedError("原排队图片体积超过内联限制，请更新服务后重试");
      }
      const mime = canonicalImageMime(entry.mime || response.headers?.get?.("content-type") || "");
      if (!SUPPORTED_FALLBACK_IMAGE_MIMES.has(mime)) {
        throw notSubmittedError("原排队图片格式不支持本地内联取回，请更新服务后重试");
      }
      const dataUrl = `data:${mime};base64,${encodeBase64Bytes(new Uint8Array(buffer))}`;
      attachments.push({
        kind: "inline",
        name: entry.name || "image.png",
        mime,
        dataUrl,
        previewUrl: dataUrl,
        size: buffer.byteLength,
      });
    }
  }

  return {
    text: input.text || "",
    skills: input.skills,
    fileMentions: input.fileMentions,
    inlineQuotes: input.inlineQuotes,
    quotes: input.quotes,
    attachments,
  };
}

function toComposerAttachmentRef(raw: Record<string, unknown>, index: number, defaultKind: ComposerAttachmentRef["kind"] = "file"): ComposerAttachmentRef {
  const hasStaged = Boolean(raw.staged && typeof raw.staged === "object");
  const rawKind = typeof raw.kind === "string" ? raw.kind : defaultKind;
  // 按 6072e9be6 恢复（LP-0076）：旧位置 assets/harness/features/queue/queued-edit.js & 17-history-edit-handoff.case.mjs:3138-3172；
  // 服务端 removeQueued(returnDraft: true) 返回的 raw.images 不带 kind 且含 staged 元信息，须无损还原为 staged-image，不得降级为 file。
  const kind: ComposerAttachmentRef["kind"] =
    rawKind === "staged-image" || ((rawKind === "inline" || rawKind === "image") && hasStaged)
      ? "staged-image"
      : rawKind === "inline" || rawKind === "image"
        ? "image"
        : rawKind === "video"
          ? "video"
          : rawKind === "folder"
            ? "folder"
            : "file";
  const legacyDesktop = raw.legacyDesktop === true;
  const stagedSlot = hasStaged ? (raw.staged as RawDesktopLocalInput["staged"]) : undefined;
  const dataUrl = readNonEmptyString(raw.dataUrl);
  // 用户要求（2026-12-22）：队列取回的 staged-image 须补齐原图 previewUrl（服务端 restage_queued_image 仅返回 staged 槽位），
  // 保持与正常添加图片一致，确保放大预览与重新排队缩略图均可用。
  const stagedPreviewUrl = kind === "staged-image" && stagedSlot ? (buildStagedImageUrl({ staged: stagedSlot, legacyDesktop }) ?? undefined) : undefined;
  const previewUrl = readNonEmptyString(raw.previewUrl) ?? readNonEmptyString(raw.url) ?? stagedPreviewUrl ?? dataUrl;
  return {
    id: readNonEmptyString(raw.id) ?? `withdrawn-att-${index}`,
    kind,
    name: readNonEmptyString(raw.name) ?? (kind === "image" || kind === "staged-image" ? "image.png" : "附件"),
    path: readNonEmptyString(raw.path),
    previewUrl,
    mime: readNonEmptyString(raw.mime),
    ...(Number.isSafeInteger(raw.size) ? { size: raw.size as number } : {}),
    ...(dataUrl ? { dataUrl } : {}),
    ...(hasStaged ? { staged: { ...(raw.staged as Record<string, unknown>) } } : {}),
    ...(hasStaged && legacyDesktop ? { legacyDesktop: true } : {}),
  } as ComposerAttachmentRef;
}

/** 将服务端 removeQueued(returnDraft: true) 返回的权威 draft 或前端兜底草稿统一还原为 ComposerDraftPayload 片段。 */
export function hydrateWithdrawnOrdinaryDraft(raw: Readonly<Record<string, unknown>>): Partial<ComposerDraftPayload> {
  const prompt = readNonEmptyString(raw.prompt) ?? (typeof raw.text === "string" ? raw.text : "");
  const rawComposerDraft = raw.composerDraft && typeof raw.composerDraft === "object" ? (raw.composerDraft as Record<string, unknown>) : null;
  const hasTopFileMentions = Array.isArray(raw.fileMentions) && raw.fileMentions.length > 0;
  const hasTopInlineQuotes = Array.isArray(raw.inlineQuotes) && raw.inlineQuotes.length > 0;
  // Rust restage_queued_draft 返回嵌套 draft.composerDraft（不平铺 fileMentions / inlineQuotes）；
  // 顶层缺失时复用 queuedMessageInputDraft 校验结构一致性后还原正文与芯片偏移。
  const fromComposerDraft =
    rawComposerDraft && !hasTopFileMentions && !hasTopInlineQuotes
      ? queuedMessageInputDraft({
          text: prompt,
          prompt,
          context: {
            prompt,
            skills: Array.isArray(raw.skills) ? raw.skills : [],
            quotes: Array.isArray(raw.quotedReferences) ? raw.quotedReferences : Array.isArray(raw.quotes) ? raw.quotes : [],
            composerDraft: rawComposerDraft,
          },
        })
      : null;
  const fileMentions = hasTopFileMentions
    ? (raw.fileMentions as FileMentionChip[])
    : fromComposerDraft
      ? (fromComposerDraft.fileMentions as unknown as FileMentionChip[])
      : Array.isArray(raw.fileMentions)
        ? (raw.fileMentions as FileMentionChip[])
        : [];
  const skills =
    fromComposerDraft && fromComposerDraft.skills.length > 0
      ? (fromComposerDraft.skills as unknown as SkillChip[])
      : Array.isArray(raw.skills)
        ? (raw.skills as SkillChip[])
        : [];
  const rawQuotes = Array.isArray(raw.quotedReferences) ? raw.quotedReferences : Array.isArray(raw.quotes) ? raw.quotes : [];
  const quotes: TopQuoteCard[] = [];
  const inlineQuotes: InlineQuoteChip[] = [];

  if (Array.isArray(raw.inlineQuotes) && raw.inlineQuotes.length > 0) {
    for (const item of raw.inlineQuotes) {
      if (item && typeof item === "object") inlineQuotes.push(item as InlineQuoteChip);
    }
  } else if (fromComposerDraft) {
    for (const item of fromComposerDraft.inlineQuotes) {
      if (item && typeof item === "object") inlineQuotes.push(item as unknown as InlineQuoteChip);
    }
  }
  rawQuotes.forEach((entry, index) => {
    const normalized = normalizeQuoteRecord(entry, index);
    if (!normalized) return;
    if (normalized.inline) {
      if (!inlineQuotes.some(existing => existing.id === normalized.inline!.id)) inlineQuotes.push(normalized.inline);
    } else if (normalized.top) {
      quotes.push(normalized.top);
    }
  });
  if (quotes.length === 0 && fromComposerDraft && fromComposerDraft.quotes.length > 0) {
    fromComposerDraft.quotes.forEach((entry, index) => {
      const normalized = normalizeQuoteRecord(entry, index);
      if (normalized?.top) quotes.push(normalized.top);
    });
  }

  // 按 6072e9be6 恢复（LP-0076）：区分 raw.images（默认 staged-image / image）与 raw.videos（默认 video），避免无 kind 字段时误落为 file。
  const typedEntries: Array<{ readonly entry: unknown; readonly defaultKind: ComposerAttachmentRef["kind"] }> = [];
  if (Array.isArray(raw.images)) {
    for (const entry of raw.images) {
      const hasStaged = Boolean(entry && typeof entry === "object" && (entry as Record<string, unknown>).staged);
      typedEntries.push({ entry, defaultKind: hasStaged ? "staged-image" : "image" });
    }
  }
  if (Array.isArray(raw.videos)) {
    for (const entry of raw.videos) {
      typedEntries.push({ entry, defaultKind: "video" });
    }
  }
  for (const list of [raw.files, raw.attachments, raw.fileAttachments]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      typedEntries.push({ entry, defaultKind: "file" });
    }
  }
  const attachments: ComposerAttachmentRef[] = [];
  typedEntries.forEach(({ entry, defaultKind }, index) => {
    if (!entry || typeof entry !== "object") return;
    attachments.push(toComposerAttachmentRef(entry as Record<string, unknown>, index, defaultKind));
  });

  const resolvedText = fromComposerDraft && typeof fromComposerDraft.text === "string" ? fromComposerDraft.text : prompt;
  return { text: resolvedText, fileMentions, skills, quotes, inlineQuotes, attachments };
}
