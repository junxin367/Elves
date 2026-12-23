// 行内富标签分段与剪贴板富文本 HTML 统一真源模块（零 DOM、零 React 依赖）：
// 1. 供排队消息列表（QueueSection）将行内短引用（.inline-quote）、工作区 @文件/目录（.inline-file）与 Skill（.inline-skill）
//    还原为与会话编辑框、已发送用户气泡一致的视觉标签；
// 2. 供已发送用户消息全文复制（executeCopyTranscriptItem / 消息操作栏「复制」/ 右键「复制全文」）生成带 data-elves-* 元数据的
//    text/html 剪贴板载荷，使复制后粘贴回编辑框无损恢复行内引用与标签。

import { compareInlineAtoms } from "../../protocol/composer/composer-rules";
import {
  formatFileMentionToken,
  formatInlineQuoteToken,
  formatQuotesForCopy,
  isCommandSkillPath,
  parseFileMentionPath,
  quotePreviewText,
  sanitizeSingleLine,
} from "./composerFileMentions";
import type { FileMentionChip, InlineQuoteChip, SkillChip, TopQuoteCard } from "./conversationCoreModel";

export type InlineRichSegment =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "inlineQuote"; readonly quote: InlineQuoteChip; readonly label: string }
  | { readonly kind: "fileMention"; readonly mention: FileMentionChip; readonly label: string }
  | { readonly kind: "skill"; readonly skill: SkillChip; readonly label: string };

export interface BuildInlineSegmentsOptions {
  readonly inlineQuotes?: readonly InlineQuoteChip[];
  readonly fileMentions?: readonly FileMentionChip[];
  readonly skills?: readonly SkillChip[];
  readonly singleLine?: boolean;
  readonly trimOuterWhitespace?: boolean;
}

function escapeRichHtml(raw: unknown): string {
  return String(raw ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function normalizeSegmentText(raw: string, singleLine: boolean): string {
  const unix = raw.replace(/\r\n?/g, "\n");
  return singleLine ? unix.replace(/\s*\n+\s*/g, " ") : unix;
}

function resolveInlineQuoteDisplayLabel(quote: InlineQuoteChip): string {
  const raw = (typeof quote.text === "string" && quote.text.trim()) || (typeof quote.preview === "string" && quote.preview.trim()) || "";
  return sanitizeSingleLine(raw) || quotePreviewText(quote) || "引用内容";
}

function resolveFileMentionDisplayLabel(mention: FileMentionChip): string {
  const parsed = parseFileMentionPath(mention.path || "");
  const cleanPath = parsed.path || String(mention.path || "").replace(/[\\/]+$/, "");
  const isDir = Boolean(mention.isDir || parsed.isDirHint);
  const base = cleanPath.split(/[\\/]/).at(-1) || cleanPath;
  return `${base}${isDir ? "/" : ""}`;
}

function resolveSkillDisplayLabel(skill: SkillChip): string {
  const display = typeof skill.displayName === "string" ? skill.displayName.trim() : "";
  return display || skill.name;
}

function pushMergedTextSegment(out: InlineRichSegment[], rawText: string, singleLine: boolean): void {
  const normalized = normalizeSegmentText(rawText, singleLine);
  if (!normalized) return;
  const last = out.at(-1);
  if (last && last.kind === "text") {
    out[out.length - 1] = { kind: "text", text: last.text + normalized };
    return;
  }
  out.push({ kind: "text", text: normalized });
}

function trimEdgeTextSegments(segments: InlineRichSegment[]): InlineRichSegment[] {
  if (segments.length === 0) return segments;
  const out = [...segments];
  while (out.length > 0 && out[0]?.kind === "text") {
    const trimmed = out[0].text.replace(/^[ \t\n]+/, "");
    if (!trimmed) {
      out.shift();
      continue;
    }
    out[0] = { kind: "text", text: trimmed };
    break;
  }
  while (out.length > 0 && out[out.length - 1]?.kind === "text") {
    const lastIdx = out.length - 1;
    const trimmed = (out[lastIdx] as { readonly kind: "text"; readonly text: string }).text.replace(/[ \t\n]+$/, "");
    if (!trimmed) {
      out.pop();
      continue;
    }
    out[lastIdx] = { kind: "text", text: trimmed };
    break;
  }
  return out;
}

interface PositionedDraftAtom {
  readonly _offset: number;
  readonly _order: number;
  readonly segment: Exclude<InlineRichSegment, { readonly kind: "text" }>;
}

/**
 * 从携带精确 `_offset` / `_order` 的 `composerDraft` 纯文本与原子列表还原有序分段。
 * 与 `composerPrompt` / `prosemirror-prompt.js::buildDocFromParts` 共用 `compareInlineAtoms` 排序真源。
 */
export function buildInlineSegmentsFromDraft(draftText: string, options: BuildInlineSegmentsOptions = {}): InlineRichSegment[] {
  const source = String(draftText ?? "").replace(/\r\n?/g, "\n");
  const singleLine = options.singleLine === true;
  const atoms: PositionedDraftAtom[] = [];
  let fallbackOrder = 0;

  const readClampedOffset = (rawOffset: unknown): number | null => {
    if (typeof rawOffset !== "number" || !Number.isFinite(rawOffset)) return null;
    return Math.max(0, Math.min(source.length, Math.trunc(rawOffset)));
  };
  const readOrder = (rawOrder: unknown): number => {
    if (typeof rawOrder === "number" && Number.isSafeInteger(rawOrder) && rawOrder >= 0) return rawOrder;
    return 100_000 + fallbackOrder++;
  };

  for (const quote of options.inlineQuotes ?? []) {
    const offset = readClampedOffset(quote?._offset);
    if (offset === null || !quote?.text) continue;
    atoms.push({
      _offset: offset,
      _order: readOrder(quote._order),
      segment: { kind: "inlineQuote", quote, label: resolveInlineQuoteDisplayLabel(quote) },
    });
  }
  for (const mention of options.fileMentions ?? []) {
    const offset = readClampedOffset(mention?._offset);
    if (offset === null || !mention?.path) continue;
    atoms.push({
      _offset: offset,
      _order: readOrder(mention._order),
      segment: { kind: "fileMention", mention, label: resolveFileMentionDisplayLabel(mention) },
    });
  }
  for (const skill of options.skills ?? []) {
    const offset = readClampedOffset(skill?._offset);
    if (offset === null || !skill?.name) continue;
    // 对齐 composerPrompt：已失效的空 path Skill 静默跳过，避免生成残缺剪贴板芯片。
    if (typeof skill.path === "string" && !skill.path.trim() && skill.unresolved === true) continue;
    atoms.push({
      _offset: offset,
      _order: readOrder(skill._order),
      segment: { kind: "skill", skill, label: resolveSkillDisplayLabel(skill) },
    });
  }

  if (atoms.length === 0) {
    const out: InlineRichSegment[] = [];
    pushMergedTextSegment(out, source, singleLine);
    return options.trimOuterWhitespace ? trimEdgeTextSegments(out) : out;
  }

  atoms.sort((a, b) => compareInlineAtoms(a, b));
  const out: InlineRichSegment[] = [];
  let cursor = 0;
  for (let i = 0; i < atoms.length; i++) {
    const atom = atoms[i]!;
    if (atom._offset > cursor) {
      pushMergedTextSegment(out, source.slice(cursor, atom._offset), singleLine);
      cursor = atom._offset;
    } else if (i > 0 && atoms[i - 1]!._offset === atom._offset) {
      // 同一偏移处连续多枚行内芯片之间补 1 个空格，与 composerPrompt 序列化间距保持一致。
      pushMergedTextSegment(out, " ", singleLine);
    }
    out.push(atom.segment);
  }
  if (cursor < source.length) {
    pushMergedTextSegment(out, source.slice(cursor), singleLine);
  }
  return options.trimOuterWhitespace ? trimEdgeTextSegments(out) : out;
}

interface MatchedPromptSpan {
  readonly start: number;
  readonly end: number;
  readonly segment: Exclude<InlineRichSegment, { readonly kind: "text" }>;
}

function buildCodePointUtf16Offsets(source: string): number[] {
  const offsets: number[] = [0];
  let u16 = 0;
  for (const ch of source) {
    u16 += ch.length;
    offsets.push(u16);
  }
  return offsets;
}

function overlapsExistingSpan(spans: readonly MatchedPromptSpan[], start: number, end: number): boolean {
  return spans.some(span => start < span.end && end > span.start);
}

function isSkillBoundaryValid(source: string, start: number, end: number, isSlashCommand: boolean): boolean {
  const prev = start > 0 ? (source[start - 1] ?? "") : "";
  const next = end < source.length ? (source[end] ?? "") : "";
  const disallowedPrev = isSlashCommand ? /[\p{L}\p{N}_$\\/]/u : /[\p{L}\p{N}_$]/u;
  if (prev && disallowedPrev.test(prev)) return false;
  if (next && /[\p{L}\p{N}_:./-]/u.test(next)) return false;
  return true;
}

/**
 * 从序列化后的消息正文（如已发送用户气泡 `item.text` 或无 `composerDraft` 的排队项 `prompt`）与旁路结构化元数据还原有序分段：
 * 1. 优先按 Unicode 码点 `promptRange` 精确命中行内短引用（对齐 `markdownRenderer.ts::prepareInlineQuoteSlots`），
 *    无 `promptRange` 时按 `formatInlineQuoteToken` 在未占用区间做左起非重叠匹配；
 * 2. 在剩余纯文本区间匹配结构化 `@file` 文件提及与 `$skill` / `/command` 技能标签。
 */
export function buildInlineSegmentsFromPrompt(promptText: string, options: BuildInlineSegmentsOptions = {}): InlineRichSegment[] {
  const source = String(promptText ?? "").replace(/\r\n?/g, "\n");
  const singleLine = options.singleLine === true;
  if (!source) return [];

  const spans: MatchedPromptSpan[] = [];
  const inlineQuotes = options.inlineQuotes ?? [];
  const cpOffsets = inlineQuotes.some(q => Array.isArray(q?.promptRange)) ? buildCodePointUtf16Offsets(source) : null;
  const unmatchedQuotes: InlineQuoteChip[] = [];

  for (const quote of inlineQuotes) {
    if (!quote || (!quote.text && !quote.preview)) continue;
    const range = quote.promptRange;
    if (
      cpOffsets &&
      Array.isArray(range) &&
      range.length === 2 &&
      Number.isInteger(range[0]) &&
      Number.isInteger(range[1]) &&
      range[0] >= 0 &&
      range[1] > range[0] &&
      range[1] < cpOffsets.length
    ) {
      const start = cpOffsets[range[0]]!;
      const end = cpOffsets[range[1]]!;
      if (!overlapsExistingSpan(spans, start, end)) {
        spans.push({
          start,
          end,
          segment: { kind: "inlineQuote", quote, label: resolveInlineQuoteDisplayLabel(quote) },
        });
        continue;
      }
    }
    unmatchedQuotes.push(quote);
  }

  let quoteSearchFrom = 0;
  for (const quote of unmatchedQuotes) {
    const candidates = [
      formatInlineQuoteToken({ kind: quote.kind ?? "message", text: quote.text }),
      quote.preview ? formatInlineQuoteToken({ kind: quote.kind ?? "message", text: quote.preview }) : "",
    ].filter(Boolean);
    let matched = false;
    for (const token of candidates) {
      let from = quoteSearchFrom;
      while (from < source.length) {
        const idx = source.indexOf(token, from);
        if (idx < 0) break;
        const end = idx + token.length;
        if (!overlapsExistingSpan(spans, idx, end)) {
          spans.push({
            start: idx,
            end,
            segment: { kind: "inlineQuote", quote, label: resolveInlineQuoteDisplayLabel(quote) },
          });
          quoteSearchFrom = end;
          matched = true;
          break;
        }
        from = idx + 1;
      }
      if (matched) break;
    }
  }

  let fileSearchFrom = 0;
  for (const mention of options.fileMentions ?? []) {
    if (!mention?.path) continue;
    const parsed = parseFileMentionPath(mention.path);
    const cleanPath = parsed.path || mention.path;
    const isDir = Boolean(mention.isDir || parsed.isDirHint);
    const token = formatFileMentionToken(cleanPath, isDir);
    if (!token) continue;
    let from = fileSearchFrom;
    while (from < source.length) {
      const idx = source.indexOf(token, from);
      if (idx < 0) break;
      const end = idx + token.length;
      const prevOk = idx === 0 || /[\s([{'"`<>，。、；：！？（【「『“‘]/u.test(source[idx - 1] ?? "");
      if (prevOk && !overlapsExistingSpan(spans, idx, end)) {
        spans.push({
          start: idx,
          end,
          segment: { kind: "fileMention", mention: { ...mention, path: cleanPath, isDir }, label: resolveFileMentionDisplayLabel(mention) },
        });
        fileSearchFrom = end;
        break;
      }
      from = idx + 1;
    }
  }

  for (const skill of options.skills ?? []) {
    if (!skill?.name || !skill?.path) continue;
    const isSlash = isCommandSkillPath(skill.path);
    const token = isSlash ? `/${skill.name}` : `$${skill.name}`;
    let from = 0;
    while (from < source.length) {
      const idx = source.indexOf(token, from);
      if (idx < 0) break;
      const end = idx + token.length;
      if (isSkillBoundaryValid(source, idx, end, isSlash) && !overlapsExistingSpan(spans, idx, end)) {
        spans.push({
          start: idx,
          end,
          segment: { kind: "skill", skill, label: resolveSkillDisplayLabel(skill) },
        });
        break;
      }
      from = idx + 1;
    }
  }

  if (spans.length === 0) {
    const out: InlineRichSegment[] = [];
    pushMergedTextSegment(out, source, singleLine);
    return options.trimOuterWhitespace ? trimEdgeTextSegments(out) : out;
  }

  spans.sort((a, b) => a.start - b.start);
  const out: InlineRichSegment[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    if (span.start > cursor) {
      pushMergedTextSegment(out, source.slice(cursor, span.start), singleLine);
    }
    out.push(span.segment);
    cursor = span.end;
  }
  if (cursor < source.length) {
    pushMergedTextSegment(out, source.slice(cursor), singleLine);
  }
  return options.trimOuterWhitespace ? trimEdgeTextSegments(out) : out;
}

export function hasRichChipSegment(segments: readonly InlineRichSegment[]): boolean {
  return segments.some(seg => seg.kind !== "text");
}

/**
 * 将结构化行内分段序列化为与 `serializeRichSkillSelection`（`@elves/ui`）及
 * `parsePastedInlineMentionsFromHtml`（`protocol/composer/composer-rules.ts`）100% 同构的剪贴板 HTML。
 * 若不存在任何行内富标签则返回 `null`，由调用方走轻量纯文本复制。
 */
export function buildRichClipboardHtmlFromSegments(
  segments: readonly InlineRichSegment[],
  options: { readonly topQuotes?: readonly TopQuoteCard[] } = {},
): string | null {
  if (!hasRichChipSegment(segments)) return null;
  let bodyHtml = "";
  for (const seg of segments) {
    if (seg.kind === "text") {
      bodyHtml += escapeRichHtml(seg.text).replaceAll("\n", "<br>");
      continue;
    }
    if (seg.kind === "inlineQuote") {
      const q = seg.quote;
      const rawText = String(q.text || q.preview || seg.label).trim();
      const kind = q.kind === "code" ? "code" : "message";
      const attrs = [
        `data-kind="${kind}"`,
        q.role ? `data-role="${escapeRichHtml(q.role)}"` : "",
        q.sourceMessageId ? `data-inline-quote-source-message-id="${escapeRichHtml(q.sourceMessageId)}"` : "",
        q.sourceThreadId ? `data-inline-quote-source-thread-id="${escapeRichHtml(q.sourceThreadId)}"` : "",
        q.language ? `data-inline-quote-language="${escapeRichHtml(q.language)}"` : "",
      ]
        .filter(Boolean)
        .join(" ");
      bodyHtml += `<span class="inline-quote" data-elves-inline-quote="1" ${attrs} data-inline-quote-text="${escapeRichHtml(rawText)}">${escapeRichHtml(rawText)}</span>`;
      continue;
    }
    if (seg.kind === "fileMention") {
      const m = seg.mention;
      const parsed = parseFileMentionPath(m.path || "");
      const cleanPath = parsed.path || m.path;
      const isDir = Boolean(m.isDir || parsed.isDirHint);
      const token = formatFileMentionToken(cleanPath, isDir);
      const projectAttr = m.projectId ? ` data-file-mention-project-id="${escapeRichHtml(m.projectId)}"` : "";
      const unresolvedAttr = m.unresolved ? ` data-file-mention-unresolved="true"` : "";
      bodyHtml += `<span class="inline-file" data-elves-file-mention="1" data-file-mention-path="${escapeRichHtml(cleanPath)}" data-file-mention-dir="${isDir ? "true" : "false"}"${projectAttr}${unresolvedAttr} data-file-mention-token="${escapeRichHtml(token)}">${escapeRichHtml(seg.label)}</span>`;
      continue;
    }
    if (seg.kind === "skill") {
      const s = seg.skill;
      const rawPath = String(s.path || "").trim();
      if (!rawPath) {
        bodyHtml += escapeRichHtml(seg.label);
        continue;
      }
      const cmdBackend = rawPath.startsWith("claude-skill:")
        ? "claude"
        : rawPath.startsWith("antigravity-skill:")
          ? "antigravity"
          : s.backend === "claude" || s.backend === "antigravity"
            ? s.backend
            : "";
      const backendAttr = cmdBackend ? ` data-skill-backend="${escapeRichHtml(cmdBackend)}"` : "";
      bodyHtml += `<span class="inline-skill" data-elves-skill="1" data-skill-name="${escapeRichHtml(s.name)}" data-skill-path="${escapeRichHtml(rawPath)}" data-skill-display-name="${escapeRichHtml(seg.label)}"${backendAttr}>${escapeRichHtml(seg.label)}</span>`;
    }
  }

  const topQuotes = options.topQuotes;
  if (topQuotes && topQuotes.length > 0) {
    const topBlock = formatQuotesForCopy(
      topQuotes.map(quote => ({
        id: quote.id,
        kind: quote.kind,
        text: quote.text,
        preview: quote.preview,
        title: quote.title,
        role: quote.role,
        path: quote.sourcePath,
        lineRange: quote.lineRange,
        lineStart: quote.lineStart,
        lineEnd: quote.lineEnd,
        location: quote.location,
        fileKind: quote.fileKind,
      })),
    );
    if (topBlock) {
      const escapedTop = escapeRichHtml(topBlock).replaceAll("\n", "<br>");
      return bodyHtml ? `${escapedTop}<br><br>${bodyHtml}` : escapedTop;
    }
  }
  return bodyHtml;
}
