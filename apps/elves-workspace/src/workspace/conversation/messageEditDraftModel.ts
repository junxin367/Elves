// 已发送用户消息行内编辑的富标签反解析与无损往返序列化纯模型（零 DOM、零 React 依赖）：
// - 将已发送消息中的 3 类正文行内标签（行内短引用 .inline-quote、工作区/跨项目文件提及 .inline-file、
//   三后端 Skill .inline-skill）与顶部引用 .composer-context-bar 拆分为 ProseMirror 文档快照；
// - 词法扫描与 markdownRenderer.ts、file-mentions.js 及 workspaceViewProjectors.ts 保持单源同构，
//   严格跳过围栏代码块与普通行内反引号，避免误将代码示例中的 @/$// 拆成标签；
// - 序列化复用 prompt-serializer.ts::serializeComposerPromptParts，保证编辑后提交产出精确 prompt、
//   最新 Unicode 码点 promptRange 与 Codex skills 载荷。

import {
  MAX_FILE_MENTIONS,
  formatInlineQuoteToken,
  isCodexPayloadSkill,
  isCommandSkillPath,
  normalizeMentionPathForCompare,
  normalizeQuoteNewlines,
  parseEditableFileMentionPath,
  scanQuotedFileMention,
} from "./composerFileMentions";
import { matchesWorkspaceRelativeMentionPath } from "../../../../../assets/harness/features/quotes/model.js";
import { countChar } from "../../../../../assets/harness/format.js";
import { canonicalSkillPathKey, skillIdentity } from "../../../../../assets/harness/skill-path.js";
import { serializeComposerPromptParts } from "../../protocol/composer/prompt-serializer";
import { type ResolvedMessageSkillDescriptor, type ResolvedUserMessageSkillOptions, resolveUserMessageSkillOptions } from "../workspaceViewProjectors";
import type { ConversationBackend, FileMentionChip, InlineQuoteChip, SkillChip, TopQuoteCard, TranscriptItem } from "./conversationCoreModel";
import type { ExtendedTranscriptItem } from "./UserMessageLayerParts";

const PATH_BLOCK_PREFIX = "\n\n附加的本地文件和文件夹：\n";
const MAX_EDIT_INLINE_QUOTES = 10;
const MAX_EDIT_SKILLS = 16;

const ALLOWED_AT_DELIMITERS = new Set([..."([{\uFF08\u3010，。、；：！？“‘「『《,;:!?"]);
const UNQUOTED_TOKEN_STOP_RE = /[\s`<>'",;!?\uFF08\uFF09\u3010\u3011，。、；：！？《》「」『』“”‘’]/;
const TRAILING_PUNCT_RE = /[.,;:!?]$/;

export interface EditableMessageDraft {
  /** 原始剥离尾部路径块后的纯文本（供降级 textarea 与变更基线比对） */
  readonly promptText: string;
  /** 剥离正文内联原子 Token 后的纯文本（供 ProseMirror buildDocFromParts） */
  readonly docText: string;
  /** 顶部块级/长/文件路径/Diff/整文件引用（由 ComposerQuotesStrip 承载） */
  readonly topQuotes: readonly TopQuoteCard[];
  /** ProseMirror 正文内联短引用（携带 _offset / _order，不含过期 promptRange） */
  readonly inlineQuotes: readonly InlineQuoteChip[];
  /** 原始带 promptRange 的行内短引用（供无 ProseMirror 时的降级 textarea 路径使用） */
  readonly originalInlineQuotes: readonly InlineQuoteChip[];
  /** ProseMirror 正文内联工作区/跨项目文件提及（携带 _offset / _order） */
  readonly fileMentions: readonly FileMentionChip[];
  /** ProseMirror 正文内联 Skill（携带 _offset / _order） */
  readonly skills: readonly SkillChip[];
}

export interface ExtractEditableMessageDraftOptions {
  readonly backend?: ConversationBackend;
  readonly threadId?: string | null;
  readonly threadCwd?: string;
  readonly thread?: Readonly<Record<string, unknown>> | null;
  readonly instanceId?: string | null;
  readonly catalogRevision?: number;
  readonly skillOptions?: ResolvedUserMessageSkillOptions;
}

export interface SerializedEditableMessageDraft {
  readonly prompt: string;
  readonly inlineQuotes: readonly InlineQuoteChip[];
  /** 仅 Codex 后端透传有效文件型 Skill 载荷；Claude/Antigravity 为 undefined（以正文 /command 承载） */
  readonly codexSkills?: readonly { readonly name: string; readonly path: string }[];
}

export function stripTrailingInputFilesBlock(raw: string): string {
  const text = normalizeQuoteNewlines(raw).replace(/\n$/, "");
  const index = text.lastIndexOf(PATH_BLOCK_PREFIX);
  if (index < 0) return text;
  const tail = text.slice(index + PATH_BLOCK_PREFIX.length);
  const lines = tail.split("\n");
  if (lines.length === 0 || lines.length > 16) return text;
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (typeof parsed !== "string" || !parsed) return text;
    } catch {
      return text;
    }
  }
  return text.slice(0, index);
}

interface TextSpan {
  readonly start: number;
  readonly end: number;
}

type MatchedEditAtom =
  | { readonly kind: "inlineQuote"; readonly quote: InlineQuoteChip }
  | { readonly kind: "fileMention"; readonly mention: FileMentionChip }
  | { readonly kind: "skill"; readonly skill: SkillChip };

interface MatchedEditSpan extends TextSpan {
  readonly atom: MatchedEditAtom;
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

function overlapsAny(ranges: readonly TextSpan[], start: number, end: number): boolean {
  return ranges.some(span => start < span.end && end > span.start);
}

function parseFenceOpen(source: string, lineStart: number): number {
  let idx = lineStart;
  let leadSpaces = 0;
  while (idx < source.length && source[idx] === " " && leadSpaces < 3) {
    idx++;
    leadSpaces++;
  }
  if (idx >= source.length || source[idx] !== "`") return 0;
  let ticks = 0;
  while (idx < source.length && source[idx] === "`") {
    idx++;
    ticks++;
  }
  if (ticks < 3) return 0;
  let infoIdx = idx;
  while (infoIdx < source.length && source[infoIdx] !== "\n") {
    if (source[infoIdx] === "`") return 0;
    infoIdx++;
  }
  return ticks;
}

function isFenceClose(source: string, lineStart: number, fenceLen: number): boolean {
  let idx = lineStart;
  let leadSpaces = 0;
  while (idx < source.length && source[idx] === " " && leadSpaces < 3) {
    idx++;
    leadSpaces++;
  }
  let ticks = 0;
  while (idx < source.length && source[idx] === "`") {
    idx++;
    ticks++;
  }
  if (ticks < fenceLen) return false;
  while (idx < source.length && source[idx] !== "\n") {
    if (source[idx] !== " " && source[idx] !== "\t") return false;
    idx++;
  }
  return true;
}

function findInlineCodeClose(source: string, startAfterOpen: number, tickCount: number, blocked: readonly TextSpan[]): number {
  let i = startAfterOpen;
  while (i < source.length) {
    const blockedHit = blocked.find(span => i >= span.start && i < span.end);
    if (blockedHit) {
      i = blockedHit.end;
      continue;
    }
    if (source[i] === "`") {
      let run = 0;
      while (i + run < source.length && source[i + run] === "`") run++;
      if (run === tickCount) return i + run;
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

/** 扫描 Markdown 围栏代码块与行内反引号保护区间，避开已命中的行内短引用区间（代码短引用自带反引号）。 */
function collectProtectedCodeSpans(source: string, reserved: readonly TextSpan[]): TextSpan[] {
  const spans: TextSpan[] = [];
  let i = 0;
  let atLineStart = true;
  let activeFenceLen = 0;
  let fenceStart = -1;

  while (i < source.length) {
    if (activeFenceLen > 0) {
      if (atLineStart && isFenceClose(source, i, activeFenceLen)) {
        const nextNl = source.indexOf("\n", i);
        const end = nextNl < 0 ? source.length : nextNl + 1;
        spans.push({ start: fenceStart, end });
        activeFenceLen = 0;
        fenceStart = -1;
        i = end;
        atLineStart = true;
        continue;
      }
      const nextNl = source.indexOf("\n", i);
      if (nextNl < 0) {
        spans.push({ start: fenceStart, end: source.length });
        break;
      }
      i = nextNl + 1;
      atLineStart = true;
      continue;
    }

    const reservedHit = reserved.find(span => i >= span.start && i < span.end);
    if (reservedHit) {
      atLineStart = reservedHit.end > 0 && source[reservedHit.end - 1] === "\n";
      i = reservedHit.end;
      continue;
    }

    if (atLineStart) {
      const fenceLen = parseFenceOpen(source, i);
      if (fenceLen >= 3 && !overlapsAny(reserved, i, i + fenceLen)) {
        activeFenceLen = fenceLen;
        fenceStart = i;
        const nextNl = source.indexOf("\n", i);
        if (nextNl < 0) {
          spans.push({ start: fenceStart, end: source.length });
          break;
        }
        i = nextNl + 1;
        atLineStart = true;
        continue;
      }
    }

    const ch = source[i];
    if (ch === "\n") {
      i++;
      atLineStart = true;
      continue;
    }
    atLineStart = false;

    if (ch === "`") {
      let tickCount = 0;
      while (i + tickCount < source.length && source[i + tickCount] === "`") tickCount++;
      const closeAfter = findInlineCodeClose(source, i + tickCount, tickCount, reserved);
      if (closeAfter > 0) {
        spans.push({ start: i, end: closeAfter });
        atLineStart = source[closeAfter - 1] === "\n";
        i = closeAfter;
        continue;
      }
      i += tickCount;
      continue;
    }
    i++;
  }
  return spans;
}

function stripTrailingMentionPunctuationWithLen(token: string): { readonly cleaned: string; readonly isDirHint: boolean; readonly consumedLen: number } {
  let result = token;
  let sawTrailingSlash = false;
  let consumedLen = token.length;
  while (result.length > 0) {
    if (result.endsWith("/") || result.endsWith("\\")) {
      sawTrailingSlash = true;
      result = result.slice(0, -1);
      continue;
    }
    if (TRAILING_PUNCT_RE.test(result)) {
      result = result.slice(0, -1);
      consumedLen = Math.min(consumedLen, result.length);
      continue;
    }
    const last = result[result.length - 1];
    if (last === ")" && countChar(result, ")") > countChar(result, "(")) {
      result = result.slice(0, -1);
      consumedLen = Math.min(consumedLen, result.length);
      continue;
    }
    if (last === "]" && countChar(result, "]") > countChar(result, "[")) {
      result = result.slice(0, -1);
      consumedLen = Math.min(consumedLen, result.length);
      continue;
    }
    if (last === "}" && countChar(result, "}") > countChar(result, "{")) {
      result = result.slice(0, -1);
      consumedLen = Math.min(consumedLen, result.length);
      continue;
    }
    break;
  }
  return { cleaned: result, isDirHint: Boolean(result && sawTrailingSlash), consumedLen };
}

function collectInlineQuoteSpans(source: string, inlineQuotes: readonly InlineQuoteChip[]): MatchedEditSpan[] {
  if (!source || inlineQuotes.length === 0) return [];
  const spans: MatchedEditSpan[] = [];
  const cpOffsets = inlineQuotes.some(q => Array.isArray(q?.promptRange)) ? buildCodePointUtf16Offsets(source) : null;
  const unmatched: InlineQuoteChip[] = [];

  for (const quote of inlineQuotes) {
    if (spans.length >= MAX_EDIT_INLINE_QUOTES) break;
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
      if (!overlapsAny(spans, start, end)) {
        const { promptRange: _dropRange, ...rest } = quote;
        spans.push({ start, end, atom: { kind: "inlineQuote", quote: { ...rest, placement: "inline" } } });
        continue;
      }
    }
    unmatched.push(quote);
  }

  let searchFrom = 0;
  for (const quote of unmatched) {
    if (spans.length >= MAX_EDIT_INLINE_QUOTES) break;
    const candidates = [
      formatInlineQuoteToken({ kind: quote.kind ?? "message", text: quote.text }),
      quote.preview ? formatInlineQuoteToken({ kind: quote.kind ?? "message", text: quote.preview }) : "",
    ].filter(Boolean);
    let matched = false;
    for (const token of candidates) {
      let from = searchFrom;
      while (from < source.length) {
        const idx = source.indexOf(token, from);
        if (idx < 0) break;
        const end = idx + token.length;
        if (!overlapsAny(spans, idx, end)) {
          const { promptRange: _dropRange, ...rest } = quote;
          spans.push({ start: idx, end, atom: { kind: "inlineQuote", quote: { ...rest, placement: "inline" } } });
          searchFrom = end;
          matched = true;
          break;
        }
        from = idx + 1;
      }
      if (matched) break;
    }
  }
  return spans;
}

function collectInlineFileMentionSpans(
  source: string,
  blocked: readonly TextSpan[],
  existingMentions: readonly FileMentionChip[] | undefined,
  threadCwd = "",
): MatchedEditSpan[] {
  if (!source || !source.includes("@")) return [];
  const metaByPath = new Map<string, FileMentionChip>();
  const rawMetaEntries: Array<{ readonly normPath: string; readonly chip: FileMentionChip }> = [];
  for (const m of existingMentions ?? []) {
    if (!m?.path) continue;
    const parsed = parseEditableFileMentionPath(m.path, { allowAbsolute: true });
    if (parsed.path && !metaByPath.has(parsed.path)) {
      metaByPath.set(parsed.path, m);
    }
    const normPath = normalizeMentionPathForCompare(m.path);
    if (normPath) {
      rawMetaEntries.push({ normPath, chip: m });
    }
  }
  const normCwd = normalizeMentionPathForCompare(threadCwd);
  // Codex 原生 content.mention 可能携带绝对路径，而正文为工作区相对路径 `@src/dir`（无尾斜杠）：
  // 精确键未命中时用单源 matchesWorkspaceRelativeMentionPath 匹配以继承 `isDir` / `projectId` / `unresolved`。
  const findMentionMeta = (parsedPath: string, isAbsolute: boolean): FileMentionChip | undefined => {
    const direct = metaByPath.get(parsedPath);
    if (direct || isAbsolute || rawMetaEntries.length === 0) return direct;
    for (const entry of rawMetaEntries) {
      const isCaseInsensitive = /^[a-z]:(?:\/|$)/.test(entry.normPath) || entry.normPath.startsWith("//");
      const cmpRel = isCaseInsensitive ? parsedPath.toLowerCase() : parsedPath;
      if (matchesWorkspaceRelativeMentionPath(entry.normPath, normCwd, cmpRel)) {
        return entry.chip;
      }
    }
    return undefined;
  };

  const spans: MatchedEditSpan[] = [];
  let i = 0;
  while (i < source.length && spans.length < MAX_FILE_MENTIONS) {
    const blockedHit = blocked.find(span => i >= span.start && i < span.end);
    if (blockedHit) {
      i = blockedHit.end;
      continue;
    }
    if (source[i] !== "@") {
      i++;
      continue;
    }
    const prevOk = i === 0 || /\s/.test(source[i - 1] ?? "") || ALLOWED_AT_DELIMITERS.has(source[i - 1] ?? "");
    if (!prevOk) {
      i++;
      continue;
    }

    if (i + 1 < source.length && source[i + 1] === '"') {
      const quoted = scanQuotedFileMention(source, i);
      if (quoted.closed && quoted.nextIndex > i + 2) {
        const parsed = parseEditableFileMentionPath(quoted.value, { allowAbsolute: true });
        if (parsed.path && !overlapsAny(blocked, i, quoted.nextIndex) && !overlapsAny(spans, i, quoted.nextIndex)) {
          const meta = findMentionMeta(parsed.path, parsed.isAbsolute);
          spans.push({
            start: i,
            end: quoted.nextIndex,
            atom: {
              kind: "fileMention",
              mention: {
                path: parsed.path,
                ...(parsed.isDirHint || meta?.isDir === true ? { isDir: true } : {}),
                ...(parsed.isAbsolute ? { isAbsolute: true } : {}),
                ...(meta?.projectId ? { projectId: meta.projectId } : {}),
                ...(meta?.unresolved === true ? { unresolved: true } : {}),
              },
            },
          });
          i = quoted.nextIndex;
          continue;
        }
      }
      i = quoted.nextIndex > i ? quoted.nextIndex : i + 1;
      continue;
    }

    let j = i + 1;
    while (j < source.length && !UNQUOTED_TOKEN_STOP_RE.test(source[j] ?? "")) {
      j++;
    }
    const rawToken = source.slice(i + 1, j);
    const { cleaned, isDirHint, consumedLen } = stripTrailingMentionPunctuationWithLen(rawToken);
    if (cleaned && consumedLen > 0) {
      const end = i + 1 + consumedLen;
      const parsed = parseEditableFileMentionPath(cleaned, { allowAbsolute: true });
      if (parsed.path && !overlapsAny(blocked, i, end) && !overlapsAny(spans, i, end)) {
        const meta = findMentionMeta(parsed.path, parsed.isAbsolute);
        spans.push({
          start: i,
          end,
          atom: {
            kind: "fileMention",
            mention: {
              path: parsed.path,
              ...(isDirHint || parsed.isDirHint || meta?.isDir === true ? { isDir: true } : {}),
              ...(parsed.isAbsolute ? { isAbsolute: true } : {}),
              ...(meta?.projectId ? { projectId: meta.projectId } : {}),
              ...(meta?.unresolved === true ? { unresolved: true } : {}),
            },
          },
        });
        i = end;
        continue;
      }
    }
    i = j > i ? j : i + 1;
  }
  return spans;
}

function toSkillChip(descriptor: ResolvedMessageSkillDescriptor): SkillChip {
  const cmdBackend =
    descriptor.backend === "claude" || descriptor.backend === "antigravity"
      ? descriptor.backend
      : descriptor.path.startsWith("claude-skill:")
        ? "claude"
        : descriptor.path.startsWith("antigravity-skill:")
          ? "antigravity"
          : undefined;
  return {
    name: descriptor.command || descriptor.name,
    path: descriptor.path,
    ...(descriptor.displayName && descriptor.displayName !== (descriptor.command || descriptor.name) ? { displayName: descriptor.displayName } : {}),
    ...(cmdBackend ? { backend: cmdBackend } : {}),
  };
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectInlineSkillSpans(
  source: string,
  blocked: readonly TextSpan[],
  skillOpts: ResolvedUserMessageSkillOptions,
): { readonly spans: MatchedEditSpan[]; readonly seenSkillIds: Set<string> } {
  const spans: MatchedEditSpan[] = [];
  const seenSkillIds = new Set<string>();
  if (!source) return { spans, seenSkillIds };

  const isOccupied = (start: number, end: number) => overlapsAny(blocked, start, end) || overlapsAny(spans, start, end);
  const tryPushSkill = (start: number, end: number, descriptor: ResolvedMessageSkillDescriptor | null | undefined) => {
    if (!descriptor?.name || !descriptor?.path) return;
    if (spans.length >= MAX_EDIT_SKILLS) return;
    if (isOccupied(start, end)) return;
    const chip = toSkillChip(descriptor);
    const id = skillIdentity(chip);
    if (!id || seenSkillIds.has(id)) return;
    seenSkillIds.add(id);
    spans.push({ start, end, atom: { kind: "skill", skill: chip } });
  };

  // 1) Codex Markdown 链接形态 `[$name](path/SKILL.md)` / `[$name](<path with spaces/SKILL.md>)` / `[label](path with spaces/SKILL.md)`
  if (typeof skillOpts.skillLink === "function" && source.includes("](")) {
    const linkPattern = /\[([^\]\n]+)\]\((?:<([^>\n]+)>|([^)\n]+))\)/gu;
    for (const match of source.matchAll(linkPattern)) {
      const start = match.index ?? 0;
      if (start > 0 && source[start - 1] === "!") continue;
      const end = start + match[0].length;
      const label = match[1] ?? "";
      const href = (match[2] ?? match[3] ?? "").trim();
      if (!href) continue;
      const resolved = skillOpts.skillLink(href, label);
      if (resolved) tryPushSkill(start, end, resolved);
    }
  }

  // 2) Codex `$name` 与 Claude / Antigravity `/command`（边界正则与 markdownRenderer.ts 100% 同构）
  const codexMap = new Map<string, ResolvedMessageSkillDescriptor>();
  for (const s of skillOpts.skills ?? []) {
    if (typeof s?.name === "string" && /^[\p{L}_][\p{L}\p{N}_.:/-]*$/u.test(s.name)) {
      codexMap.set(s.name, s);
    }
  }
  const slashMap = new Map<string, ResolvedMessageSkillDescriptor>();
  for (const s of skillOpts.slashSkills ?? []) {
    const cmd = typeof s?.command === "string" ? s.command : s?.name;
    if (typeof cmd === "string" && /^[\p{L}\p{N}\p{M}_.:-]{1,256}$/u.test(cmd)) {
      slashMap.set(cmd, s);
    }
  }

  const codexRe =
    codexMap.size > 0
      ? new RegExp(
          `(^|[^\\p{L}\\p{N}_$])\\$(${[...codexMap.keys()]
            .sort((a, b) => b.length - a.length)
            .map(escapeRegExp)
            .join("|")})(?![\\p{L}\\p{N}_:./-])`,
          "gu",
        )
      : null;
  const slashRe =
    slashMap.size > 0
      ? new RegExp(
          `(^|[^\\p{L}\\p{N}_$\\\\/])\\/(${[...slashMap.keys()]
            .sort((a, b) => b.length - a.length)
            .map(escapeRegExp)
            .join("|")})(?![\\p{L}\\p{N}_:./-])`,
          "gu",
        )
      : null;

  if (codexRe) {
    for (const match of source.matchAll(codexRe)) {
      const prefix = match[1] ?? "";
      const start = (match.index ?? 0) + prefix.length;
      const end = (match.index ?? 0) + match[0].length;
      const descriptor = codexMap.get(match[2] ?? "");
      if (descriptor) tryPushSkill(start, end, descriptor);
    }
  }
  if (slashRe) {
    for (const match of source.matchAll(slashRe)) {
      const prefix = match[1] ?? "";
      const start = (match.index ?? 0) + prefix.length;
      const end = (match.index ?? 0) + match[0].length;
      const descriptor = slashMap.get(match[2] ?? "");
      if (descriptor) tryPushSkill(start, end, descriptor);
    }
  }

  return { spans, seenSkillIds };
}

/**
 * 将已发送用户消息无损反解析为行内编辑器文档模型：
 * 1. 顶部块级引用保留在 `topQuotes`（由 `ComposerQuotesStrip` 渲染）；
 * 2. 正文内的行内短引用、工作区/跨项目 `@file` 与三后端 Skill 拆为带精确 `_offset` / `_order` 的原子标签；
 * 3. 未在正文中显式书写的声明式 Codex `item.skills` 补置于文档开头，确保编辑时不丢失原气泡顶部的技能标签。
 */
export function extractEditableMessageDraft(item: TranscriptItem, options: ExtractEditableMessageDraftOptions = {}): EditableMessageDraft {
  const promptText = stripTrailingInputFilesBlock(item.text ?? "").trim();
  const topQuotes = item.quotes ?? [];
  const originalInlineQuotes = item.inlineQuotes ?? [];
  const extItem = item as ExtendedTranscriptItem;
  if (extItem.questionReplies && extItem.questionReplies.length > 0) {
    return {
      promptText,
      docText: promptText,
      topQuotes,
      inlineQuotes: [],
      originalInlineQuotes,
      fileMentions: [],
      skills: [],
    };
  }

  const quoteSpans = collectInlineQuoteSpans(promptText, originalInlineQuotes);
  const codeSpans = collectProtectedCodeSpans(promptText, quoteSpans);
  const fileBlocked = [...quoteSpans, ...codeSpans];
  const effectiveThreadCwd =
    (typeof options.threadCwd === "string" && options.threadCwd.trim()) ||
    (typeof options.thread?.cwd === "string" && options.thread.cwd.trim()) ||
    (typeof extItem.threadCwd === "string" && extItem.threadCwd.trim()) ||
    "";
  const fileSpans = collectInlineFileMentionSpans(promptText, fileBlocked, item.fileMentions, effectiveThreadCwd);

  const skillOpts =
    options.skillOptions ??
    resolveUserMessageSkillOptions(item, options.threadId, {
      backend: options.backend,
      thread: options.thread ?? null,
      instanceId: options.instanceId ?? null,
      catalogRevision: options.catalogRevision,
    });
  const skillBlocked = [...fileBlocked, ...fileSpans];
  const { spans: skillSpans, seenSkillIds } = collectInlineSkillSpans(promptText, skillBlocked, skillOpts);

  // 兜底：若原消息携带 Codex 声明式 `item.skills` 且正文中未出现 `$name` / `SKILL.md` 链接（原气泡以 UserInlineSkillsStrip 展示），
  // 补置于编辑文档开头，避免进入编辑后该技能标签凭空消失。
  const leadingSkills: SkillChip[] = [];
  if ((options.backend ?? "codex") === "codex" && Array.isArray(item.skills) && item.skills.length > 0) {
    const knownByPath = new Map<string, ResolvedMessageSkillDescriptor>();
    for (const s of skillOpts.skills ?? []) {
      if (s?.path) knownByPath.set(canonicalSkillPathKey(s.path), s);
    }
    for (const declared of item.skills) {
      if (!declared?.name || !declared?.path) continue;
      if (isCommandSkillPath(declared.path)) continue;
      if (skillSpans.length + leadingSkills.length >= MAX_EDIT_SKILLS) break;
      const known = knownByPath.get(canonicalSkillPathKey(declared.path));
      const chip: SkillChip = {
        name: declared.name,
        path: declared.path,
        ...(known?.displayName && known.displayName !== declared.name
          ? { displayName: known.displayName }
          : declared.displayName && declared.displayName !== declared.name
            ? { displayName: declared.displayName }
            : {}),
      };
      const id = skillIdentity(chip);
      if (!id || seenSkillIds.has(id)) continue;
      seenSkillIds.add(id);
      leadingSkills.push(chip);
    }
  }

  const allSpans = [...quoteSpans, ...fileSpans, ...skillSpans].sort((a, b) => a.start - b.start);
  let docText = "";
  let cursor = 0;
  let nextOrder = 0;
  const inlineQuotes: InlineQuoteChip[] = [];
  const fileMentions: FileMentionChip[] = [];
  const skills: SkillChip[] = [];

  for (let i = 0; i < leadingSkills.length; i++) {
    if (i > 0) docText += " ";
    skills.push({ ...leadingSkills[i]!, _offset: docText.length, _order: nextOrder++ });
  }
  const needsLeadingSpace = leadingSkills.length > 0 && promptText.length > 0 && !/^\s/.test(promptText);
  if (needsLeadingSpace) {
    docText += " ";
  }

  for (const span of allSpans) {
    if (span.start < cursor) continue;
    if (span.start > cursor) {
      docText += promptText.slice(cursor, span.start);
    }
    const offset = docText.length;
    const order = nextOrder++;
    if (span.atom.kind === "inlineQuote") {
      inlineQuotes.push({ ...span.atom.quote, _offset: offset, _order: order });
    } else if (span.atom.kind === "fileMention") {
      fileMentions.push({ ...span.atom.mention, _offset: offset, _order: order });
    } else {
      skills.push({ ...span.atom.skill, _offset: offset, _order: order });
    }
    cursor = span.end;
  }
  if (cursor < promptText.length) {
    docText += promptText.slice(cursor);
  }

  return {
    promptText,
    docText,
    topQuotes,
    inlineQuotes,
    originalInlineQuotes,
    fileMentions,
    skills,
  };
}

/**
 * 将历史消息行内编辑的 ProseMirror 文档快照序列化为提交载荷：
 * - 支持跨项目绝对路径 `@path`（`allowAbsoluteFileMentions: true`）；
 * - 产出带精确 Unicode 码点 `promptRange` 的 `inlineQuotes`；
 * - Codex 后端同步产出有效文件型 `codexSkills`（含删除全部技能后的空数组 `[]`），供服务端同步更新原生 `type: "skill"` 输入项。
 */
export function serializeEditableMessageDraft(input: {
  readonly docText: string;
  readonly skills: readonly SkillChip[];
  readonly fileMentions: readonly FileMentionChip[];
  readonly inlineQuotes: readonly InlineQuoteChip[];
  readonly backend?: ConversationBackend;
}): SerializedEditableMessageDraft {
  const validSkills = input.skills.filter(s => Boolean(s?.name && s?.path && !s.unresolved));
  const serialized = serializeComposerPromptParts(input.docText, validSkills, false, input.fileMentions, input.inlineQuotes, {
    allowAbsoluteFileMentions: true,
  }) as {
    readonly prompt: string;
    readonly inlineQuotesWithRanges: readonly InlineQuoteChip[];
  };

  if (input.backend === "codex") {
    const seen = new Set<string>();
    const codexSkills: Array<{ readonly name: string; readonly path: string }> = [];
    for (const s of validSkills) {
      if (!isCodexPayloadSkill(s)) continue;
      const id = skillIdentity(s);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      codexSkills.push({ name: s.name, path: s.path });
    }
    return {
      prompt: serialized.prompt,
      inlineQuotes: serialized.inlineQuotesWithRanges,
      codexSkills,
    };
  }

  return {
    prompt: serialized.prompt,
    inlineQuotes: serialized.inlineQuotesWithRanges,
  };
}
