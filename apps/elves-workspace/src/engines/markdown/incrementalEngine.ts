// Elves NSH 5 算法流式增量 Markdown 引擎（建于 marked@18.1.1 + dompurify@3.4.17 迁移渲染器之上）：
// 用户要求：对齐线上效果；解析与安全过滤沿用 marked@18.1.1 + dompurify@3.4.17 与旧 markdown-renderer.js；
// 高亮只用 shiki，Diff 只用 @pierre/diffs，不自己实现；增量解析严格按 NSH 5 项算法实现；不加公式。
//
// ① IncrementalPrefix：安全前沿边界切分（5 条不变量 + mayDefine 窄范围定义嗅探，边界前块按 === 引用复用）；
// ② CodePrefix（NSH PR #4216）：顶层围栏代码行级检查点（只固化已收到换行的完整行，Tab/BOM/闭合后非空块保守回退）；
// ③ TablePrefix：顶层 GFM 管道表行级增量（复用表头与已完成行 === 引用，懒惰行/空行/表后新块退回通用解析）；
// ③-B ListPrefix（阶段 1 / 1-2）：顶层长列表逐项增量（已完成顶层项冻结进 settledBlocks 按 === 复用，只重算最后一项；项间出现空行转松散列表时为前置项补段落标签，与一次性解析逐字节一致）；
// ④ StreamingRepair：仅对尾部活跃块执行，无未闭合标记零拷贝直通；规则沿用旧 markdown.js，行内代码和表格的补全是 2026-12-26 新增；
// ⑤ CodeParts + parseLong：256/16/tail 代码行分桶 + 大 Markdown 文件（OPT-029 fileDocument:true）分段前缀解析。

import type { Token, Tokens } from "marked";
import type { RemoteImageAssetLike } from "./attachments";
import { type CodePrefixCheckpoint, advanceCodePrefixCheckpoint, bucketCodeLines, resolveSafeDataCodeLang, tryCreateCodePrefixCheckpoint } from "./codeFence";
import { extractUnclosedTailInlineCode, stabilizeStreamingMarkdown, stripGoalSentinelForDisplay } from "./markdown";
import {
  type InlineQuoteSlotTable,
  type MarkdownRenderOptions,
  type MarkdownRendererInstance,
  buildCodeBlockHtml,
  createMarkdownRenderer,
  getSharedDefaultMarkdownRenderer,
} from "./markdownRenderer";
import { type TablePrefixCheckpoint, advanceTablePrefixCheckpoint, buildTableRawHtml, tryCreateTablePrefixCheckpoint } from "./tablePrefix";
import type {
  CodeFenceState,
  CodeMarkdownBlock,
  HtmlMarkdownBlock,
  IncrementalMarkdownEngine,
  IncrementalMarkdownEngineOptions,
  IncrementalMarkdownSnapshot,
  IncrementalMarkdownStats,
  IncrementalUpdateOptions,
  LongDocumentParseProgress,
  MarkdownBlock,
  TableMarkdownBlock,
  TablePrefixState,
} from "./types";

const EMPTY_BLOCKS: readonly MarkdownBlock[] = Object.freeze([]);
const LINK_DEF_LINE_RE = /^ {0,3}\[(?!\s*\])(?:\\[\[\]]|[^\[\]\n]){1,999}\]:/u;
const LIST_OR_INDENT_START_RE = /^(?:[ \t]| {0,3}(?:[-+*](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)))/u;
const THEMATIC_BREAK_LINE_RE = /^ {0,3}(?:([-*_])(?:[ \t]*\1){2,})[ \t]*$/u;
const COL0_UNORDERED_LIST_START_RE = /^([-+*]) /u;
const COL0_ORDERED_LIST_START_RE = /^(\d{1,9})([.)]) /u;
const COL0_ORDERED_MARKER_RE = /^(\d{1,9})([.)])(?:[ \t]|$)/u;
const UNCLOSED_MULTILINE_HTML_OPEN_RE = /<(pre|script|style|textarea|details)(?:\s|>|$)|<!--|<\?|<!\[CDATA\[/giu;
const DEFAULT_LONG_CHUNK_CHARS = 24 * 1024;

type ListItemPosition = "only" | "first" | "middle" | "last";

interface ListCommittedItem {
  readonly id: string;
  readonly raw: string;
  readonly block: HtmlMarkdownBlock;
}

interface ListPrefixCheckpoint {
  readonly entryBoundary: number;
  readonly startOffset: number;
  readonly settledStartIndex: number;
  readonly ordered: boolean;
  readonly startNum: number;
  /** 无序列表为 "-" | "+" | "*"，有序列表为 "." | ")" */
  readonly marker: string;
  readonly loose: boolean;
  readonly activeItemStartOffset: number;
  readonly committedItems: readonly ListCommittedItem[];
}

function listPositionForIndex(itemIndex: number, totalItems: number): ListItemPosition {
  if (totalItems <= 1) return "only";
  if (itemIndex === 0) return "first";
  if (itemIndex === totalItems - 1) return "last";
  return "middle";
}

function extractSingleListItemLiHtml(singleListHtml: string, ordered: boolean): string | null {
  const openRe = ordered ? /^<ol(?: start="\d+")?>\n/u : /^<ul>\n/u;
  const closeSuffix = ordered ? "</ol>\n" : "</ul>\n";
  const openMatch = openRe.exec(singleListHtml);
  if (!openMatch || !singleListHtml.endsWith(closeSuffix)) return null;
  return singleListHtml.slice(openMatch[0].length, singleListHtml.length - closeSuffix.length);
}

/**
 * 构造顶层列表单项块（阶段 1 / 1-2）：
 * - rawHtml 按项在列表中的位置拼接出与 marked 一次性解析逐字节一致的完整 <ul>/<ol> HTML；
 * - html 使用独立列表容器配合 Tailwind 间距工具类（mb-0 / my-0 / mt-0）消除相邻块间额外纵距，
 *   让每项可独立进入 settledBlocks 按 === 复用，同时视觉排版与单列表完全一致。
 */
function buildListItemHtmlBlock(
  id: string,
  raw: string,
  liHtml: string,
  ordered: boolean,
  startNum: number,
  itemIndex: number,
  position: ListItemPosition,
): HtmlMarkdownBlock {
  const tag = ordered ? "ol" : "ul";
  const closeTag = ordered ? "</ol>" : "</ul>";
  const listOpenTag = ordered && startNum !== 1 ? `<ol start="${startNum}">` : `<${tag}>`;
  const rawHtml =
    position === "only"
      ? `${listOpenTag}\n${liHtml}${closeTag}\n`
      : position === "first"
        ? `${listOpenTag}\n${liHtml}`
        : position === "middle"
          ? liHtml
          : `${liHtml}${closeTag}\n`;
  const itemNum = ordered ? startNum + itemIndex : 1;
  const startAttr = ordered && itemNum !== 1 ? ` start="${itemNum}"` : "";
  const classAttr = position === "only" ? "" : position === "first" ? ' class="mb-0"' : position === "middle" ? ' class="my-0"' : ' class="mt-0"';
  const html = `<${tag}${startAttr}${classAttr}>\n${liHtml}${closeTag}`;
  return Object.freeze({
    id,
    kind: "html",
    tokenType: "list",
    raw,
    rawHtml,
    html,
  });
}

function isUnambiguousNextListItemRaw(raw: string, ordered: boolean, marker: string): boolean {
  if (ordered) {
    const match = COL0_ORDERED_LIST_START_RE.exec(raw);
    return Boolean(match && match[2] === marker);
  }
  if (!raw.startsWith(`${marker} `)) return false;
  const nl = raw.indexOf("\n");
  const firstLine = nl >= 0 ? raw.slice(0, nl) : raw;
  if (THEMATIC_BREAK_LINE_RE.test(firstLine)) return false;
  if (nl >= 0) return true;
  // 尚未换行时，若标记后仅有同类标点与空白（如 "- "、"- -"），后续追加仍可能构成水平分隔线 "- - -"。
  for (let i = 2; i < firstLine.length; i++) {
    const ch = firstLine[i];
    if (ch !== marker && ch !== " " && ch !== "\t") return true;
  }
  return false;
}

function isSafeBarrierAfterList(nextTok: Token): boolean {
  return (
    nextTok.type === "heading" ||
    nextTok.type === "hr" ||
    nextTok.type === "blockquote" ||
    nextTok.type === "table" ||
    nextTok.type === "list" ||
    (nextTok.type === "code" && (nextTok as Tokens.Code).codeBlockStyle !== "indented") ||
    (nextTok.type === "paragraph" && nextTok.raw.includes("\n") && !LIST_OR_INDENT_START_RE.test(nextTok.raw))
  );
}

function detectCol0ListSeed(
  sourceText: string,
  boundaryOffset: number,
): { readonly startOffset: number; readonly ordered: boolean; readonly startNum: number; readonly marker: string } | null {
  let pos = boundaryOffset;
  if (pos < sourceText.length && sourceText.charCodeAt(pos) === 0xfeff) return null;
  while (pos < sourceText.length) {
    const nl = sourceText.indexOf("\n", pos);
    const lineEnd = nl >= 0 ? nl : sourceText.length;
    const line = sourceText.slice(pos, lineEnd);
    if (line.includes("\t")) return null;
    if (line.trim() === "" && nl >= 0) {
      pos = nl + 1;
      continue;
    }
    break;
  }
  if (pos >= sourceText.length) return null;
  const nl = sourceText.indexOf("\n", pos);
  const firstLine = nl >= 0 ? sourceText.slice(pos, nl) : sourceText.slice(pos);
  if (THEMATIC_BREAK_LINE_RE.test(firstLine) || firstLine.includes("<!") || firstLine.includes("\uE200")) return null;

  const unordered = COL0_UNORDERED_LIST_START_RE.exec(firstLine);
  if (unordered) {
    const marker = unordered[1]!;
    const sample = nl >= 0 ? `${firstLine}\n` : firstLine;
    if (!isUnambiguousNextListItemRaw(sample, false, marker)) return null;
    return { startOffset: pos, ordered: false, startNum: 1, marker };
  }
  const ordered = COL0_ORDERED_LIST_START_RE.exec(firstLine);
  if (ordered) {
    return { startOffset: pos, ordered: true, startNum: Number(ordered[1]!), marker: ordered[2]! };
  }
  return null;
}

function listDummyLoosePrefix(ordered: boolean, marker: string): string {
  return ordered ? `1${marker} x\n\n` : `${marker} x\n\n`;
}

function defaultNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

interface FenceTrackerState {
  marker: string;
  len: number;
}

const FENCE_LINE_RE = /^(`{3,}|~{3,})(.*)$/u;

/** 推进单行围栏代码块开关状态；返回该行是否匹配围栏开/闭标记。 */
function stepFenceTrackerState(trimmedLine: string, state: FenceTrackerState): boolean {
  const fenceMatch = FENCE_LINE_RE.exec(trimmedLine);
  if (!fenceMatch) return false;
  const marker = fenceMatch[1]![0]!;
  const len = fenceMatch[1]!.length;
  const info = fenceMatch[2] ?? "";
  if (!state.marker) {
    if (!(marker === "`" && info.includes("`"))) {
      state.marker = marker;
      state.len = len;
    }
  } else if (marker === state.marker && len >= state.len && !info.trim()) {
    state.marker = "";
    state.len = 0;
  }
  return true;
}

/**
 * 窄范围引用式链接定义嗅探（mayDefine）：
 * 仅扫描围栏代码块之外、位于行首 0~3 空格处的 `[label]:` 候选行，避免代码内 `if seen[key]:` 误伤；
 * 仅用于阻止 boundary 越过尚未接收完整目标 URL 的定义候选行；真正触发全文重算仍以 marked.lexer 的 tokens.links 为准。
 */
export function mayDefineLinkReference(segment: string): boolean {
  if (!segment || !segment.includes("]:")) return false;
  const fence: FenceTrackerState = { marker: "", len: 0 };
  const lines = segment.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (stepFenceTrackerState(line.trimStart(), fence)) continue;
    if (fence.marker) continue;
    if (LINK_DEF_LINE_RE.test(line)) return true;
  }
  return false;
}

const STREAM_TRAILING_MARKER_ONLY_TAIL_RE = /(?:^|\n)[ \t]*[-*+_][-*+_ \t]*$/u;

/**
 * Algorithm ④ 零拷贝直通判定：
 * 当尾部不含任何可能触发 markdown.js 流式修复或 Goal 哨兵的标记字符时，零拷贝直通，不扫描整段文本。
 */
function tailNeedsStreamingRepair(tail: string): boolean {
  if (!tail) return false;
  if (
    tail.includes("<!") ||
    tail.includes("\uE200") ||
    tail.includes("[") ||
    tail.includes("**") ||
    tail.includes("~~") ||
    tail.includes("`") ||
    tail.includes("|") ||
    tail.includes(":") ||
    tail.includes("#")
  ) {
    return true;
  }
  const lastCh = tail[tail.length - 1];
  return (
    (lastCh === "-" || lastCh === "*" || lastCh === "+" || lastCh === "_" || lastCh === " " || lastCh === "\t") &&
    STREAM_TRAILING_MARKER_ONLY_TAIL_RE.test(tail)
  );
}

/**
 * 校验前缀切片是否满足 Invariant 1（围栏与行内反引号归零）与 Invariant 5（无未闭合跨行 HTML 标签/注释）。
 */
function isPrefixCodeAndHtmlClosed(slice: string): boolean {
  const fence: FenceTrackerState = { marker: "", len: 0 };
  let inlineCodeLen = 0;

  const lines = slice.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx] ?? "";
    const wasFenced = fence.marker !== "";
    stepFenceTrackerState(rawLine.trimStart(), fence);
    if ((!wasFenced && fence.marker !== "") || (fence.marker === "" && !rawLine.trim())) {
      inlineCodeLen = 0;
    }
    if (!wasFenced && fence.marker === "") {
      let i = rawLine.indexOf("`");
      while (i >= 0) {
        let slashes = 0;
        for (let s = i - 1; s >= 0 && rawLine[s] === "\\"; s--) slashes++;
        if (inlineCodeLen === 0 && slashes % 2 === 1) {
          i = rawLine.indexOf("`", i + 1);
          continue;
        }
        let end = i + 1;
        while (end < rawLine.length && rawLine[end] === "`") end++;
        const len = end - i;
        if (inlineCodeLen > 0) {
          if (len === inlineCodeLen) inlineCodeLen = 0;
        } else {
          inlineCodeLen = len;
        }
        i = rawLine.indexOf("`", end);
      }
    }
  }
  if (fence.marker !== "" || inlineCodeLen !== 0) return false;

  // Invariant 5：无未闭合跨行 HTML 标签/注释（<details>/<pre>/<script>/<style>/<textarea>/<!--/<?/<![CDATA[）
  if (slice.includes("<")) {
    UNCLOSED_MULTILINE_HTML_OPEN_RE.lastIndex = 0;
    for (let match: RegExpExecArray | null; (match = UNCLOSED_MULTILINE_HTML_OPEN_RE.exec(slice)); ) {
      const token = match[0].toLowerCase();
      const afterPos = match.index + match[0].length;
      if (token === "<!--") {
        if (slice.indexOf("-->", afterPos) < 0) return false;
      } else if (token === "<?") {
        if (slice.indexOf("?>", afterPos) < 0) return false;
      } else if (token === "<![cdata[") {
        if (slice.indexOf("]]>", afterPos) < 0) return false;
      } else if (match[1]) {
        const closeTag = `</${match[1].toLowerCase()}>`;
        if (slice.toLowerCase().indexOf(closeTag, afterPos) < 0) return false;
      }
    }
  }

  return true;
}

function isFencedCodeTokenClosed(token: Tokens.Code): boolean {
  if (token.codeBlockStyle === "indented") return true;
  const fence = token.raw?.match(/^ {0,3}(`{3,}|~{3,})/u)?.[1];
  if (!fence) return false;
  return new RegExp(`\\n {0,3}${fence[0]}{${fence.length},}[ \\t]*(?:\\n)?$`, "u").test(token.raw);
}

function buildCodeBlockFromFenceState(id: string, state: CodeFenceState): CodeMarkdownBlock {
  const isMermaidFence = state.language.toLowerCase() === "mermaid";
  const rawHtml = buildCodeBlockHtml({
    language: state.language,
    dataCodeLang: state.safeDataCodeLang,
    isMermaid: state.isMermaid,
    isMermaidFence,
    codeText: state.codeText,
  });
  return Object.freeze({
    id,
    kind: "code",
    tokenType: "code",
    raw: state.raw,
    rawHtml,
    html: rawHtml.trim(),
    rawLanguage: state.rawLanguage,
    safeDataCodeLang: state.safeDataCodeLang,
    language: state.language,
    closed: state.closed,
    isMermaid: state.isMermaid,
    codeText: state.codeText,
    committedLines: state.committedLines,
    partialTailLine: state.partialTailLine,
    codeParts: state.codeParts,
  });
}

function buildTableBlockFromPrefixState(id: string, state: TablePrefixState, closed: boolean, compactBlockNewlines = false): TableMarkdownBlock {
  const rawHtml = buildTableRawHtml(state.theadHtml, state.committedRows, state.activeRow, compactBlockNewlines);
  return Object.freeze({
    id,
    kind: "table",
    tokenType: "table",
    raw: state.raw,
    rawHtml,
    html: rawHtml.trim(),
    theadInnerHtml: state.theadInnerHtml,
    committedRows: state.committedRows,
    activeRow: state.activeRow,
    closed,
  });
}

function buildBlockFromMarkedToken(
  id: string,
  token: Token,
  links: Record<string, { href: string | null; title: string | null }>,
  renderer: MarkdownRendererInstance,
  remoteImages: readonly RemoteImageAssetLike[],
  renderOptions: MarkdownRenderOptions,
  inlineQuoteSlots: InlineQuoteSlotTable | null,
): MarkdownBlock {
  const rawHtml = renderer.renderTokenListRawHtml([token], links, remoteImages, renderOptions, inlineQuoteSlots);
  if (token.type === "code") {
    const codeTok = token as Tokens.Code;
    const rawLanguage =
      String(codeTok.lang ?? "")
        .trim()
        .split(/\s+/u, 1)[0] || "";
    const language = rawLanguage || "代码";
    const closed = isFencedCodeTokenClosed(codeTok);
    const isMermaid = language.toLowerCase() === "mermaid" && closed;
    const codeText = String(codeTok.text ?? "");
    const lines = codeText.length > 0 ? codeText.split("\n") : [];
    const safeDataCodeLang = resolveSafeDataCodeLang(rawLanguage);
    return Object.freeze({
      id,
      kind: "code",
      tokenType: "code",
      raw: codeTok.raw,
      rawHtml,
      html: rawHtml.trim(),
      rawLanguage,
      safeDataCodeLang,
      language,
      closed,
      isMermaid,
      codeText,
      committedLines: Object.freeze(lines),
      partialTailLine: null,
      codeParts: bucketCodeLines(lines),
    });
  }

  return Object.freeze({
    id,
    kind: "html",
    tokenType: token.type,
    raw: token.raw,
    rawHtml,
    html: rawHtml.trim(),
  } satisfies HtmlMarkdownBlock);
}

/**
 * 寻找大 Markdown 文件中距离 targetPos 最近的安全空行切分点（绝不在围栏代码块中间切分）。
 */
function findSafeLongChunkSplit(text: string, startOffset: number, targetEnd: number): number {
  if (targetEnd >= text.length) return text.length;
  const fence: FenceTrackerState = { marker: "", len: 0 };
  let pos = startOffset;
  let lastSafe = -1;
  let prevWasBlank = false;

  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const hasNl = nl >= 0;
    const lineEnd = hasNl ? nl : text.length;
    const line = text.slice(pos, lineEnd);

    if (stepFenceTrackerState(line.trimStart(), fence)) {
      prevWasBlank = false;
    } else if (!fence.marker) {
      const isBlank = line.trim() === "";
      if (isBlank && hasNl) {
        prevWasBlank = true;
      } else {
        if (prevWasBlank && !LIST_OR_INDENT_START_RE.test(line) && !LINK_DEF_LINE_RE.test(line)) {
          lastSafe = pos;
          if (pos >= targetEnd) return pos;
        }
        prevWasBlank = false;
      }
    }

    if (!hasNl) break;
    pos = nl + 1;
  }

  return lastSafe > startOffset ? lastSafe : text.length;
}

/**
 * 将引擎快照合并为完整 DOMPurify 净化 HTML（去壳比较基准）：
 * 直接拼接每块未裁剪的 rawHtml，与 6072e9be6:markdown-renderer.js::markdown() 输出（含末尾换行）逐字节一致。
 */
export function renderDocumentHtml(snapshot: IncrementalMarkdownSnapshot): string {
  let out = "";
  for (let i = 0; i < snapshot.blocks.length; i++) {
    out += snapshot.blocks[i]!.rawHtml;
  }
  return out;
}

export function renderBlockHtml(block: MarkdownBlock): string {
  return block.html;
}

/**
 * 去除新视图 HTML 中的高亮 <span> 与分桶 <span>（仅保留其包含的文本）用于第 6.1 节第 3 条逐字节对照。
 */
export function stripHighlightAndBucketSpans(html: string): string {
  return html
    .replace(/<span\b[^>]*\b(?:data-code-bucket(?:-[a-z]+)?|class="[^"]*elves-hl-[^"]*")[^>]*>/giu, "")
    .replace(/<\/span>(?=[^<]*(?:<\/code>|<span\b[^>]*\b(?:data-code-bucket|class="[^"]*elves-hl-)|<\/span>))/giu, "");
}

export function createIncrementalMarkdownEngine(options: IncrementalMarkdownEngineOptions = {}): IncrementalMarkdownEngine {
  const renderer =
    options.renderer ?? (options.createDOMPurify ? createMarkdownRenderer({ createDOMPurify: options.createDOMPurify }) : getSharedDefaultMarkdownRenderer());
  const remoteImages = options.remoteImages ?? [];
  const renderOptions: MarkdownRenderOptions = {
    userMessage: options.userMessage,
    skills: options.skills,
    slashSkills: options.slashSkills,
    skillLink: options.skillLink,
    remoteVideos: options.remoteVideos,
    inline: options.inline,
    fileDocument: options.fileDocument,
    fileDocumentPath: options.fileDocumentPath,
    fileDocumentThreadId: options.fileDocumentThreadId,
    verifyImplicitFileRefs: options.verifyImplicitFileRefs,
    resolveImplicitFileRef: options.resolveImplicitFileRef,
    inlineQuotes: options.inlineQuotes,
  };
  const userMessage = Boolean(options.userMessage);
  const fileDocument = Boolean(options.fileDocument);
  const allowGoalStrip = !userMessage && !fileDocument;
  const deferUnclosedCodeFileLink = Boolean(options.deferUnclosedCodeFileLink) && allowGoalStrip;
  const hasInlineQuotes = userMessage && !fileDocument && Array.isArray(options.inlineQuotes) && options.inlineQuotes.length > 0;

  let prevSource = "";
  let prevStreaming = false;
  let prevTailDeferredText: string | null = null;
  let initialized = false;
  let boundary = 0;
  let settledBlocks: readonly MarkdownBlock[] = EMPTY_BLOCKS;
  let tailBlocks: readonly MarkdownBlock[] = EMPTY_BLOCKS;
  let hasDefinitions = false;
  let codePrefixCheckpoint: CodePrefixCheckpoint | null = null;
  let tablePrefixCheckpoint: TablePrefixCheckpoint | null = null;
  let listPrefixCheckpoint: ListPrefixCheckpoint | null = null;
  let blockSeq = 0;

  // 统计指标
  let totalLexedChars = 0;
  let lastUpdateLexedChars = 0;
  let fullReparseCount = 0;
  let codePrefixHits = 0;
  let tablePrefixHits = 0;
  let prefixReuseHits = 0;

  // 大文件分片解析状态（OPT-029）
  let longParseText = "";
  let longParseCursor = 0;
  let longParseChunkChars = DEFAULT_LONG_CHUNK_CHARS;
  let longParseActive = false;

  const makeStats = (): IncrementalMarkdownStats =>
    Object.freeze({
      totalLexedChars,
      lastUpdateLexedChars,
      fullReparseCount,
      codePrefixHits,
      tablePrefixHits,
      prefixReuseHits,
    });

  let currentSnapshot: IncrementalMarkdownSnapshot = Object.freeze({
    settledBlocks: EMPTY_BLOCKS,
    tailBlocks: EMPTY_BLOCKS,
    blocks: EMPTY_BLOCKS,
    boundary: 0,
    hasDefinitions: false,
    source: "",
    effectiveText: "",
    streaming: false,
    stats: makeStats(),
  });

  const nextBlockId = (prefix: string) => `${prefix}:${++blockSeq}`;

  const resolveAuthoritativeFenceLang = (openLineWithNewline: string): { readonly rawLanguage: string; readonly safeDataCodeLang: string } | null => {
    const tokens = renderer.lexTokens(openLineWithNewline, renderOptions, null);
    totalLexedChars += openLineWithNewline.length;
    lastUpdateLexedChars += openLineWithNewline.length;
    const tok = tokens.find(t => t.type === "code") as Tokens.Code | undefined;
    if (!tok || tok.codeBlockStyle === "indented") return null;
    const rawLanguage =
      String(tok.lang ?? "")
        .trim()
        .split(/\s+/u, 1)[0] || "";
    return {
      rawLanguage,
      safeDataCodeLang: resolveSafeDataCodeLang(rawLanguage),
    };
  };

  function computeEffectiveTail(rawTail: string, streaming: boolean): string {
    if (!rawTail) return "";
    if (!allowGoalStrip) return rawTail;
    if (streaming) {
      if (!tailNeedsStreamingRepair(rawTail)) return rawTail;
      return stabilizeStreamingMarkdown(rawTail);
    }
    if (!rawTail.includes("<!")) return rawTail;
    return stripGoalSentinelForDisplay(rawTail, { streaming: false });
  }

  function resolveDeferredTailCodespan(rawSegment: string, streaming: boolean): string | null {
    if (!deferUnclosedCodeFileLink || !streaming || !rawSegment || !rawSegment.includes("`")) return null;
    return extractUnclosedTailInlineCode(rawSegment);
  }

  function renderOptionsWithDeferred(deferredText: string | null): MarkdownRenderOptions {
    return deferredText != null ? { ...renderOptions, deferredTailCodespanText: deferredText } : renderOptions;
  }

  /**
   * UI-043（陷阱 P1 防护）：仅当原始文本在表头与分隔行处均已收到真实 `\n` 时才允许持久锁存 `tablePrefixCheckpoint`，
   * 避免合成分隔行阶段提前锁存导致真实 `\n` 到达时误判表后空行并提前冻结空表头。
   */
  function hasRealTableDelimNewline(rawText: string, checkpoint: TablePrefixCheckpoint): boolean {
    const firstNl = rawText.indexOf("\n", checkpoint.startOffset);
    if (firstNl < 0) return false;
    const secondNl = rawText.indexOf("\n", firstNl + 1);
    if (secondNl < 0) return false;
    return rawText.slice(checkpoint.startOffset, secondNl + 1) === `${checkpoint.headerLine}\n${checkpoint.delimLine}\n`;
  }

  const allowListItemSplit = !userMessage && !fileDocument;

  function renderSingleListItemLiHtml(
    listTok: Tokens.List,
    item: Tokens.ListItem,
    links: Record<string, { href: string | null; title: string | null }>,
    inlineQuoteSlots: InlineQuoteSlotTable | null,
    deferredText: string | null = null,
  ): string | null {
    const singleToken: Tokens.List = { ...listTok, items: [item] };
    const html = renderer.renderTokenListRawHtml([singleToken], links, remoteImages, renderOptionsWithDeferred(deferredText), inlineQuoteSlots);
    return extractSingleListItemLiHtml(html, Boolean(listTok.ordered));
  }

  function buildOrReuseTokenBlocks(
    tokens: readonly Token[],
    prevPool: readonly MarkdownBlock[],
    allowObjectReuse: boolean,
    links: Record<string, { href: string | null; title: string | null }>,
    inlineQuoteSlots: InlineQuoteSlotTable | null,
    deferredTailText: string | null = null,
  ): { readonly blocks: MarkdownBlock[]; readonly tokenBlockCounts: readonly number[] } {
    const built: MarkdownBlock[] = [];
    const tokenBlockCounts: number[] = new Array(tokens.length).fill(0);
    let lastContentTokenIdx = -1;
    for (let i = tokens.length - 1; i >= 0; i -= 1) {
      const t = tokens[i]!;
      if (t.type !== "space" && t.type !== "def") {
        lastContentTokenIdx = i;
        break;
      }
    }
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.type === "space" || tok.type === "def") continue;
      const isLastContentToken = i === lastContentTokenIdx;
      const tokenDeferred = isLastContentToken ? deferredTailText : null;
      const deferredChanged = isLastContentToken && prevTailDeferredText !== deferredTailText;
      if (allowListItemSplit && tok.type === "list") {
        const listTok = tok as Tokens.List;
        if (Array.isArray(listTok.items) && listTok.items.length > 0) {
          const ordered = Boolean(listTok.ordered);
          const startNum = ordered && typeof listTok.start === "number" ? listTok.start : 1;
          const totalItems = listTok.items.length;
          const expanded: HtmlMarkdownBlock[] = [];
          let failed = false;
          for (let itemIdx = 0; itemIdx < totalItems; itemIdx++) {
            const item = listTok.items[itemIdx]!;
            const isLastItem = isLastContentToken && itemIdx === totalItems - 1;
            const liHtml = renderSingleListItemLiHtml(listTok, item, links, inlineQuoteSlots, isLastItem ? tokenDeferred : null);
            if (liHtml === null) {
              failed = true;
              break;
            }
            const prev = prevPool[built.length + itemIdx];
            const sameSlot = Boolean(prev && prev.kind === "html" && prev.tokenType === "list");
            const blockId = sameSlot ? prev!.id : nextBlockId("list");
            const nextBlock = buildListItemHtmlBlock(blockId, item.raw, liHtml, ordered, startNum, itemIdx, listPositionForIndex(itemIdx, totalItems));
            if (
              allowObjectReuse &&
              !(isLastItem && deferredChanged) &&
              sameSlot &&
              prev!.raw === nextBlock.raw &&
              prev!.rawHtml === nextBlock.rawHtml &&
              prev!.html === nextBlock.html
            ) {
              expanded.push(prev as HtmlMarkdownBlock);
            } else {
              expanded.push(nextBlock);
            }
          }
          if (!failed) {
            for (let k = 0; k < expanded.length; k++) built.push(expanded[k]!);
            tokenBlockCounts[i] = expanded.length;
            continue;
          }
        }
      }
      // 同索引旧块 raw 完全未变时复用对象引用；流式追加改写时复用稳定 block.id 避免每帧卸载重建 DOM 容器
      const prev = prevPool[built.length];
      const targetKind = tok.type === "code" ? "code" : "html";
      const sameSlot = Boolean(prev && prev.kind === targetKind && prev.tokenType === tok.type);
      if (allowObjectReuse && !deferredChanged && sameSlot && prev!.raw === tok.raw) {
        built.push(prev!);
      } else {
        const blockId = sameSlot ? prev!.id : nextBlockId(tok.type);
        built.push(buildBlockFromMarkedToken(blockId, tok, links, renderer, remoteImages, renderOptionsWithDeferred(tokenDeferred), inlineQuoteSlots));
      }
      tokenBlockCounts[i] = 1;
    }
    return { blocks: built, tokenBlockCounts };
  }

  /**
   * UI-043（陷阱 P1 收口）：当通用分词并推进 boundary 后尾部仅剩单个顶层严格管道表时，
   * 当帧立即升级为 TableMarkdownBlock（复用同一 block.id），确保表格从第一个字起直出 TableBlockView 零换壳。
   */
  function tryPromoteSingleTailTableBlock(rawText: string, streaming: boolean): void {
    if (hasDefinitions || hasInlineQuotes || rawText.includes("\r") || rawText.includes("\uE200")) return;
    if (tailBlocks.length !== 1) return;
    const onlyTail = tailBlocks[0]!;
    if (onlyTail.tokenType !== "table" || onlyTail.kind === "table") return;
    const rawTailAfter = rawText.slice(boundary);
    const effectiveTailAfter = computeEffectiveTail(rawTailAfter, streaming);
    if (!effectiveTailAfter.trimStart().startsWith("|")) return;

    const effectiveForTable = `${rawText.slice(0, boundary)}${effectiveTailAfter}`;
    // 验收修复（C-P4）：跳过表头前的前导空白/空行后再判断表头行本身是否已换行，避免前导 \n 误判导致表头未闭合路径挂起失效
    const rawHasHeaderNl = rawTailAfter.trimStart().includes("\n");
    const headerDeferred = !rawHasHeaderNl ? resolveDeferredTailCodespan(rawTailAfter, streaming) : null;
    const seeded = tryCreateTablePrefixCheckpoint(effectiveForTable, boundary, renderer, remoteImages, renderOptionsWithDeferred(headerDeferred), null);
    totalLexedChars += seeded.lexedChars;
    lastUpdateLexedChars += seeded.lexedChars;
    if (!seeded.checkpoint) return;

    const persistCheckpoint = hasRealTableDelimNewline(rawText, seeded.checkpoint);
    const activeDeferred = persistCheckpoint ? resolveTableActiveLineDeferred(rawText, seeded.checkpoint.committedEndOffset, streaming) : null;
    const res = advanceTablePrefixCheckpoint(effectiveForTable, seeded.checkpoint, renderer, remoteImages, renderOptions, null, streaming, activeDeferred);
    totalLexedChars += res.lexedChars;
    lastUpdateLexedChars += res.lexedChars;
    if (res.kind === "matched" && res.checkpoint && res.state) {
      tablePrefixCheckpoint = persistCheckpoint ? res.checkpoint : null;
      tablePrefixHits += 1;
      tailBlocks = Object.freeze([buildTableBlockFromPrefixState(onlyTail.id, res.state, !streaming, userMessage)]);
    }
  }

  function resolveTableActiveLineDeferred(rawText: string, committedEndOffset: number, streaming: boolean): string | null {
    if (!deferUnclosedCodeFileLink || !streaming || committedEndOffset >= rawText.length) return null;
    const rest = rawText.slice(committedEndOffset);
    const lastNl = rest.lastIndexOf("\n");
    const rawActiveLine = lastNl >= 0 ? rest.slice(lastNl + 1) : rest;
    if (!rawActiveLine) return null;
    return resolveDeferredTailCodespan(rawActiveLine, streaming);
  }

  function fullReparse(rawText: string, streaming: boolean): IncrementalMarkdownSnapshot {
    const prevBlocks = currentSnapshot.blocks;
    fullReparseCount++;
    boundary = 0;
    settledBlocks = EMPTY_BLOCKS;
    codePrefixCheckpoint = null;
    tablePrefixCheckpoint = null;
    listPrefixCheckpoint = null;

    const effective = computeEffectiveTail(rawText, streaming);
    const deferredTailText = resolveDeferredTailCodespan(rawText, streaming);
    const prepared = renderer.prepareInput(effective, renderOptions);
    const tokens = renderer.lexTokens(prepared.cleaned, renderOptions, prepared.inlineQuoteSlots);
    totalLexedChars += prepared.cleaned.length;
    lastUpdateLexedChars += prepared.cleaned.length;

    const links = (tokens.links || {}) as Record<string, { href: string | null; title: string | null }>;
    hasDefinitions = Object.keys(links).length > 0;
    const allowObjectReuse = !hasDefinitions && !hasInlineQuotes && !rawText.includes("\uE200");
    const { blocks: built, tokenBlockCounts } = buildOrReuseTokenBlocks(
      tokens,
      prevBlocks,
      allowObjectReuse,
      links,
      prepared.inlineQuoteSlots,
      deferredTailText,
    );

    // 若本次不含链接定义、无 \r 且无行内短引用，则尝试推进安全前沿边界供后续增量复用
    if (!hasDefinitions && !hasInlineQuotes && !rawText.includes("\r") && !rawText.includes("\uE200")) {
      tryAdvanceBoundaryFromTokens(rawText, effective, tokens, built, tokenBlockCounts);
      tryPromoteSingleTailTableBlock(rawText, streaming);
    } else {
      tailBlocks = Object.freeze(built);
    }

    prevSource = rawText;
    prevStreaming = streaming;
    prevTailDeferredText = deferredTailText;
    initialized = true;
    const allBlocks = settledBlocks.length === 0 ? tailBlocks : tailBlocks.length === 0 ? settledBlocks : Object.freeze([...settledBlocks, ...tailBlocks]);
    currentSnapshot = Object.freeze({
      settledBlocks,
      tailBlocks,
      blocks: allBlocks,
      boundary,
      hasDefinitions,
      source: rawText,
      effectiveText: effective,
      streaming,
      stats: makeStats(),
    });
    return currentSnapshot;
  }

  /**
   * NSH Algorithm ①: 在满足 5 条严格不变量的最后安全切分点推进 boundary，将前置块冻结进 settledBlocks。
   */
  function tryAdvanceBoundaryFromTokens(
    rawTail: string,
    effectiveTail: string,
    tokens: Token[],
    builtBlocks: MarkdownBlock[],
    tokenBlockCounts: readonly number[],
  ): void {
    // 计算每个 token 在 tail 中的起止偏移，同时记录最后一个非 space/def 块索引
    const tokenEnds: number[] = new Array(tokens.length);
    let offset = 0;
    let lastNonSpaceTokenIdx = -1;

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      offset += tok.raw.length;
      tokenEnds[i] = offset;
      if (tok.type !== "space" && tok.type !== "def") {
        lastNonSpaceTokenIdx = i;
      }
    }

    // 若 token.raw 拼接与 effectiveTail 不一致，保守不推进边界
    if (offset !== effectiveTail.length) {
      tailBlocks = Object.freeze(builtBlocks);
      return;
    }

    let bestSplitTokenIdx = -1;
    let bestSplitPos = 0;
    let bestSettledBlockCount = 0;

    let lastContentTok: Token | null = null;
    let blocksSeenSoFar = 0;

    for (let i = 0; i < lastNonSpaceTokenIdx; i++) {
      const tok = tokens[i]!;
      if (tok.type !== "space" && tok.type !== "def") {
        lastContentTok = tok;
        blocksSeenSoFar += tokenBlockCounts[i] ?? 1;
      }

      const nextTok = tokens[i + 1];
      if (!nextTok || nextTok.type === "space" || nextTok.type === "def") continue;
      if (!lastContentTok) continue;

      const splitPos = tokenEnds[i]!;
      if (splitPos <= 0 || splitPos > rawTail.length) continue;

      // Invariant 2: 切分点前以 \n 结束、流式修复未改动到切分点内、且不含 Goal 哨兵 / 引文 / 待决链接定义
      const rawSlice = rawTail.slice(0, splitPos);
      if (!rawSlice.endsWith("\n")) continue;
      if (rawSlice !== effectiveTail.slice(0, splitPos)) continue;
      if (rawSlice.includes("<!") || rawSlice.includes("\uE200")) continue;
      if (mayDefineLinkReference(rawSlice)) continue;

      // Invariant 1: 前一行为空行（\n[ \t]*\n）且围栏代码 / 行内代码归零
      if (!/\n[ \t]*\n$/u.test(rawSlice)) continue;

      // Invariant 3 & 4: 检查前一块类型，确保后续追加不可能反噬前一块
      if (lastContentTok.type === "code") {
        const codeTok = lastContentTok as Tokens.Code;
        if (codeTok.codeBlockStyle === "indented") {
          // 缩进代码块后必须已有非缩进且首行已换行的明确新块，防止后续继续缩进合并
          if (!nextTok.raw.includes("\n") || LIST_OR_INDENT_START_RE.test(nextTok.raw)) continue;
        } else if (!isFencedCodeTokenClosed(codeTok)) {
          continue;
        }
      } else if (lastContentTok.type === "list") {
        // 列表后必须已有非列表、非缩进、且非孤立标记的后续块（防止 "- a\n\n-" + " " 合并为松散列表）
        const nextIsSafeBarrier =
          nextTok.type === "heading" ||
          nextTok.type === "hr" ||
          nextTok.type === "blockquote" ||
          nextTok.type === "table" ||
          (nextTok.type === "code" && (nextTok as Tokens.Code).codeBlockStyle !== "indented") ||
          (nextTok.type === "paragraph" && nextTok.raw.includes("\n") && !LIST_OR_INDENT_START_RE.test(nextTok.raw));
        if (!nextIsSafeBarrier) continue;
      }

      // Invariant 1 & 5 最终状态核验（围栏/行内反引号归零 + 无未闭合跨行 HTML 标签）
      if (!isPrefixCodeAndHtmlClosed(rawSlice)) continue;

      bestSplitTokenIdx = i;
      bestSplitPos = splitPos;
      bestSettledBlockCount = blocksSeenSoFar;
    }

    if (bestSplitTokenIdx >= 0 && bestSettledBlockCount > 0) {
      const newlySettled = builtBlocks.slice(0, bestSettledBlockCount);
      settledBlocks = settledBlocks.length === 0 ? Object.freeze(newlySettled) : Object.freeze([...settledBlocks, ...newlySettled]);
      tailBlocks = Object.freeze(builtBlocks.slice(bestSettledBlockCount));
      boundary += bestSplitPos;
    } else {
      tailBlocks = Object.freeze(builtBlocks);
    }
  }

  function resolveSingleTailBlockId(kind: "code" | "table"): string {
    const prevBlock =
      tailBlocks.length === 1 && (tailBlocks[0]?.kind === kind || (kind === "table" && tailBlocks[0]?.tokenType === "table")) ? tailBlocks[0] : null;
    return prevBlock ? prevBlock.id : nextBlockId(kind);
  }

  function commitSingleTailBlockSnapshot(nextBlock: MarkdownBlock, nextText: string, effectiveText: string, streaming: boolean): IncrementalMarkdownSnapshot {
    tailBlocks = Object.freeze([nextBlock]);
    prevSource = nextText;
    prevStreaming = streaming;
    const allBlocks = settledBlocks.length === 0 ? tailBlocks : Object.freeze([...settledBlocks, nextBlock]);
    currentSnapshot = Object.freeze({
      settledBlocks,
      tailBlocks,
      blocks: allBlocks,
      boundary,
      hasDefinitions: false,
      source: nextText,
      effectiveText,
      streaming,
      stats: makeStats(),
    });
    return currentSnapshot;
  }

  function freezeSettledSingleBlock(frozenBlock: MarkdownBlock, nextNonBlankOffset: number): void {
    settledBlocks = settledBlocks.length === 0 ? Object.freeze([frozenBlock]) : Object.freeze([...settledBlocks, frozenBlock]);
    boundary = nextNonBlankOffset;
    tailBlocks = EMPTY_BLOCKS;
  }

  function tryAdvanceCodeCheckpoint(nextText: string, checkpoint: CodePrefixCheckpoint, streaming: boolean) {
    const res = advanceCodePrefixCheckpoint(nextText, checkpoint);
    if (res.kind === "matched" && res.checkpoint && res.state) {
      codePrefixCheckpoint = res.checkpoint;
      codePrefixHits++;
      const nextBlock = buildCodeBlockFromFenceState(resolveSingleTailBlockId("code"), res.state);
      return { snapshot: commitSingleTailBlockSnapshot(nextBlock, nextText, nextText, streaming), res };
    }
    return { snapshot: null, res };
  }

  function tryAdvanceTableCheckpoint(effectiveForTable: string, nextText: string, checkpoint: TablePrefixCheckpoint, streaming: boolean) {
    const persistCheckpoint = hasRealTableDelimNewline(nextText, checkpoint);
    const activeDeferred = persistCheckpoint ? resolveTableActiveLineDeferred(nextText, checkpoint.committedEndOffset, streaming) : null;
    const res = advanceTablePrefixCheckpoint(effectiveForTable, checkpoint, renderer, remoteImages, renderOptions, null, streaming, activeDeferred);
    totalLexedChars += res.lexedChars;
    lastUpdateLexedChars += res.lexedChars;
    if (res.kind === "matched" && res.checkpoint && res.state) {
      tablePrefixCheckpoint = persistCheckpoint ? res.checkpoint : null;
      tablePrefixHits++;
      prevTailDeferredText = activeDeferred;
      const nextBlock = buildTableBlockFromPrefixState(resolveSingleTailBlockId("table"), res.state, !streaming, userMessage);
      return { snapshot: commitSingleTailBlockSnapshot(nextBlock, nextText, effectiveForTable, streaming), res };
    }
    return { snapshot: null, res };
  }

  function upgradeCommittedListItemsToLoose(
    checkpoint: ListPrefixCheckpoint,
  ): { readonly committedItems: readonly ListCommittedItem[]; readonly settled: readonly MarkdownBlock[] } | null {
    if (checkpoint.committedItems.length === 0) {
      return { committedItems: checkpoint.committedItems, settled: settledBlocks };
    }
    const dummyPrefix = listDummyLoosePrefix(checkpoint.ordered, checkpoint.marker);
    const upgradedItems: ListCommittedItem[] = new Array(checkpoint.committedItems.length);
    const nextSettled = settledBlocks.slice();

    for (let i = 0; i < checkpoint.committedItems.length; i++) {
      const ci = checkpoint.committedItems[i]!;
      const snippet = `${dummyPrefix}${ci.raw}`;
      const tokens = renderer.lexTokens(snippet, renderOptions, null);
      totalLexedChars += snippet.length;
      lastUpdateLexedChars += snippet.length;
      if (tokens.links && Object.keys(tokens.links).length > 0) return null;
      const listTok = tokens[0];
      if (!listTok || listTok.type !== "list") return null;
      const typedList = listTok as Tokens.List;
      if (!Array.isArray(typedList.items) || typedList.items.length < 2 || typedList.items[0]?.raw !== dummyPrefix) return null;
      const liHtml = renderSingleListItemLiHtml(typedList, typedList.items[1]!, {}, null);
      if (liHtml === null) return null;
      const position: ListItemPosition = i === 0 ? "first" : "middle";
      const nextBlock = buildListItemHtmlBlock(ci.id, ci.raw, liHtml, checkpoint.ordered, checkpoint.startNum, i, position);
      upgradedItems[i] = Object.freeze({ id: ci.id, raw: ci.raw, block: nextBlock });
      nextSettled[checkpoint.settledStartIndex + i] = nextBlock;
    }

    return {
      committedItems: Object.freeze(upgradedItems),
      settled: Object.freeze(nextSettled),
    };
  }

  function rollbackListCheckpoint(checkpoint: ListPrefixCheckpoint): void {
    const rolledBack = checkpoint.settledStartIndex < settledBlocks.length ? settledBlocks.slice(checkpoint.settledStartIndex) : [];
    settledBlocks = checkpoint.settledStartIndex === 0 ? EMPTY_BLOCKS : Object.freeze(settledBlocks.slice(0, checkpoint.settledStartIndex));
    boundary = checkpoint.entryBoundary;
    if (rolledBack.length > 0) {
      tailBlocks = Object.freeze([...rolledBack, ...tailBlocks]);
    }
    listPrefixCheckpoint = null;
  }

  function tryAdvanceListCheckpoint(
    nextText: string,
    checkpoint: ListPrefixCheckpoint,
    streaming: boolean,
  ): { readonly kind: "matched" | "closed" | "fallback" | "fullReparse"; readonly snapshot?: IncrementalMarkdownSnapshot } {
    const rawActive = nextText.slice(checkpoint.activeItemStartOffset);
    if (!rawActive) return { kind: "fallback" };
    const effectiveActive = computeEffectiveTail(rawActive, streaming);
    if (!effectiveActive) return { kind: "fallback" };
    const deferredActiveText = resolveDeferredTailCodespan(rawActive, streaming);

    const dummyPrefix = checkpoint.loose ? listDummyLoosePrefix(checkpoint.ordered, checkpoint.marker) : "";
    const lexInput = dummyPrefix ? `${dummyPrefix}${effectiveActive}` : effectiveActive;
    const prepared = renderer.prepareInput(lexInput, renderOptions);
    const tokens = renderer.lexTokens(prepared.cleaned, renderOptions, prepared.inlineQuoteSlots);
    totalLexedChars += prepared.cleaned.length;
    lastUpdateLexedChars += prepared.cleaned.length;

    const links = (tokens.links || {}) as Record<string, { href: string | null; title: string | null }>;
    if (Object.keys(links).length > 0) return { kind: "fullReparse" };

    let listTokIdx = -1;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i]!.type !== "space" && tokens[i]!.type !== "def") {
        listTokIdx = i;
        break;
      }
    }
    if (listTokIdx < 0 || tokens[listTokIdx]!.type !== "list") return { kind: "fallback" };
    const listTok = tokens[listTokIdx] as Tokens.List;
    if (Boolean(listTok.ordered) !== checkpoint.ordered || !Array.isArray(listTok.items)) return { kind: "fallback" };

    let activeItems: readonly Tokens.ListItem[];
    if (checkpoint.loose) {
      if (listTok.items.length < 2 || listTok.items[0]?.raw !== dummyPrefix) return { kind: "fallback" };
      activeItems = listTok.items.slice(1);
    } else {
      if (listTok.items.length < 1) return { kind: "fallback" };
      activeItems = listTok.items;
    }

    // 校验首个活跃项仍属于当前列表（未因异常改写变成不同标记）
    const firstActiveRaw = activeItems[0]?.raw ?? "";
    const firstMatchesMarker = checkpoint.ordered
      ? COL0_ORDERED_MARKER_RE.exec(firstActiveRaw)?.[2] === checkpoint.marker
      : firstActiveRaw.startsWith(checkpoint.marker);
    if (!firstMatchesMarker) return { kind: "fallback" };

    let nextLoose = checkpoint.loose;
    let nextCommitted = checkpoint.committedItems;
    let nextSettled = settledBlocks;
    if (!checkpoint.loose && listTok.loose) {
      const upgraded = upgradeCommittedListItemsToLoose(checkpoint);
      if (!upgraded) return { kind: "fallback" };
      nextLoose = true;
      nextCommitted = upgraded.committedItems;
      nextSettled = upgraded.settled;
    }

    // 查找列表之后的首个非空块（判断列表是否已结束）
    let nextNonSpaceIdx = -1;
    for (let i = listTokIdx + 1; i < tokens.length; i++) {
      if (tokens[i]!.type !== "space" && tokens[i]!.type !== "def") {
        nextNonSpaceIdx = i;
        break;
      }
    }

    const totalListItems = nextCommitted.length + activeItems.length;
    const renderActiveBlock = (
      item: Tokens.ListItem,
      localIdx: number,
      globalIdx: number,
      total: number,
      deferredText: string | null = null,
    ): HtmlMarkdownBlock | null => {
      const liHtml = renderSingleListItemLiHtml(listTok, item, {}, prepared.inlineQuoteSlots, deferredText);
      if (liHtml === null) return null;
      const prev = tailBlocks[localIdx];
      const sameSlot = Boolean(prev && prev.kind === "html" && prev.tokenType === "list");
      const blockId = sameSlot ? prev!.id : nextBlockId("list");
      const built = buildListItemHtmlBlock(
        blockId,
        item.raw,
        liHtml,
        checkpoint.ordered,
        checkpoint.startNum,
        globalIdx,
        listPositionForIndex(globalIdx, total),
      );
      if (sameSlot && prev!.raw === built.raw && prev!.rawHtml === built.rawHtml && prev!.html === built.html) {
        return prev as HtmlMarkdownBlock;
      }
      return built;
    };

    const commitListPrefixSnapshot = (
      nextSettledBlocks: readonly MarkdownBlock[],
      nextTailBlocks: readonly MarkdownBlock[],
      nextCheckpoint: ListPrefixCheckpoint,
    ): { readonly kind: "matched"; readonly snapshot: IncrementalMarkdownSnapshot } => {
      settledBlocks = nextSettledBlocks;
      tailBlocks = nextTailBlocks;
      listPrefixCheckpoint = nextCheckpoint;
      prevSource = nextText;
      prevStreaming = streaming;
      const allBlocks = settledBlocks.length === 0 ? tailBlocks : Object.freeze([...settledBlocks, ...tailBlocks]);
      currentSnapshot = Object.freeze({
        settledBlocks,
        tailBlocks,
        blocks: allBlocks,
        boundary,
        hasDefinitions: false,
        source: nextText,
        effectiveText: `${nextText.slice(0, checkpoint.activeItemStartOffset)}${effectiveActive}`,
        streaming,
        stats: makeStats(),
      });
      return { kind: "matched", snapshot: currentSnapshot };
    };

    if (nextNonSpaceIdx >= 0) {
      const nextTok = tokens[nextNonSpaceIdx]!;
      let consumedLen = 0;
      for (let i = 0; i < nextNonSpaceIdx; i++) consumedLen += tokens[i]!.raw.length;
      const realConsumedLen = consumedLen - dummyPrefix.length;
      const consumedRaw = realConsumedLen > 0 ? rawActive.slice(0, realConsumedLen) : "";
      const canCloseList =
        realConsumedLen > 0 &&
        isSafeBarrierAfterList(nextTok) &&
        consumedRaw.endsWith("\n") &&
        consumedRaw === effectiveActive.slice(0, realConsumedLen) &&
        !consumedRaw.includes("<!") &&
        !consumedRaw.includes("\uE200") &&
        !mayDefineLinkReference(consumedRaw) &&
        isPrefixCodeAndHtmlClosed(consumedRaw);

      const finalActiveBlocks: HtmlMarkdownBlock[] = [];
      for (let i = 0; i < activeItems.length; i++) {
        const blk = renderActiveBlock(activeItems[i]!, i, nextCommitted.length + i, totalListItems);
        if (!blk) return { kind: "fallback" };
        finalActiveBlocks.push(blk);
      }

      if (canCloseList) {
        settledBlocks = nextSettled.length === 0 ? Object.freeze(finalActiveBlocks) : Object.freeze([...nextSettled, ...finalActiveBlocks]);
        boundary = checkpoint.activeItemStartOffset + realConsumedLen;
        tailBlocks = EMPTY_BLOCKS;
        listPrefixCheckpoint = null;
        return { kind: "closed" };
      }

      // 列表后的块尚未构成安全屏障（如 "1. a\n\n2" 后续可能补 ". " 合并回列表）：保留检查点与已冻结项，尾部连同后续块一起渲染
      const trailingTokens = tokens.slice(nextNonSpaceIdx);
      const prevTrailing = tailBlocks.slice(activeItems.length);
      const { blocks: trailingBlocks } = buildOrReuseTokenBlocks(trailingTokens, prevTrailing, true, {}, prepared.inlineQuoteSlots, deferredActiveText);
      prevTailDeferredText = deferredActiveText;
      return commitListPrefixSnapshot(
        nextSettled,
        Object.freeze([...finalActiveBlocks, ...trailingBlocks]),
        Object.freeze({ ...checkpoint, loose: nextLoose, committedItems: nextCommitted }),
      );
    }

    // 仍在列表内部：计算可安全冻结的前置已完成项数（后续项标记必须明确，且本项闭合、未被流式修复改写）
    let commitCount = 0;
    let relOffset = 0;
    for (let k = 0; k < activeItems.length - 1; k++) {
      const itemRaw = activeItems[k]!.raw;
      const nextItemRaw = activeItems[k + 1]!.raw;
      if (
        !itemRaw.endsWith("\n") ||
        !isUnambiguousNextListItemRaw(nextItemRaw, checkpoint.ordered, checkpoint.marker) ||
        !rawActive.startsWith(itemRaw, relOffset) ||
        !effectiveActive.startsWith(itemRaw, relOffset) ||
        itemRaw.includes("<!") ||
        itemRaw.includes("\uE200") ||
        mayDefineLinkReference(itemRaw) ||
        !isPrefixCodeAndHtmlClosed(itemRaw)
      ) {
        break;
      }
      relOffset += itemRaw.length;
      commitCount++;
    }

    const newlyCommittedItems: ListCommittedItem[] = [];
    const newlySettledBlocks: HtmlMarkdownBlock[] = [];
    for (let c = 0; c < commitCount; c++) {
      const globalIdx = nextCommitted.length + c;
      const blk = renderActiveBlock(activeItems[c]!, c, globalIdx, totalListItems);
      if (!blk) return { kind: "fallback" };
      newlyCommittedItems.push(Object.freeze({ id: blk.id, raw: activeItems[c]!.raw, block: blk }));
      newlySettledBlocks.push(blk);
    }

    const nextActiveBlocks: HtmlMarkdownBlock[] = [];
    for (let r = commitCount; r < activeItems.length; r++) {
      const globalIdx = nextCommitted.length + r;
      const isLastActiveItem = r === activeItems.length - 1;
      const blk = renderActiveBlock(activeItems[r]!, r, globalIdx, totalListItems, isLastActiveItem ? deferredActiveText : null);
      if (!blk) return { kind: "fallback" };
      nextActiveBlocks.push(blk);
    }
    prevTailDeferredText = deferredActiveText;

    const mergedCommitted = newlyCommittedItems.length === 0 ? nextCommitted : Object.freeze([...nextCommitted, ...newlyCommittedItems]);
    const mergedSettled =
      newlySettledBlocks.length === 0
        ? nextSettled
        : nextSettled.length === 0
          ? Object.freeze(newlySettledBlocks)
          : Object.freeze([...nextSettled, ...newlySettledBlocks]);

    return commitListPrefixSnapshot(
      mergedSettled,
      Object.freeze(nextActiveBlocks),
      Object.freeze({
        ...checkpoint,
        loose: nextLoose,
        activeItemStartOffset: checkpoint.activeItemStartOffset + relOffset,
        committedItems: mergedCommitted,
      }),
    );
  }

  function update(nextTextInput: string, updateOptions: IncrementalUpdateOptions = {}): IncrementalMarkdownSnapshot {
    const nextText = String(nextTextInput ?? "");
    const streaming = Boolean(updateOptions.streaming);
    lastUpdateLexedChars = 0;

    if (initialized && nextText === prevSource && streaming === prevStreaming) {
      return currentSnapshot;
    }

    // 首次解析、非追加改写、已含引用式链接定义、含 \r 或含用户消息行内短引用：走全文解析
    const isAppend = initialized && nextText.startsWith(prevSource);
    if (!initialized || !isAppend || hasDefinitions || hasInlineQuotes || nextText.includes("\r") || nextText.includes("\uE200")) {
      return fullReparse(nextText, streaming);
    }

    // 检查增量路径上的快路径（Algorithm ② CodePrefix & Algorithm ③ TablePrefix）
    // ------------------------------------------------------------------------
    // A. Algorithm ②: CodePrefix（顶层围栏代码块行级检查点，NSH PR #4216）
    // ------------------------------------------------------------------------
    if (codePrefixCheckpoint) {
      const { snapshot, res } = tryAdvanceCodeCheckpoint(nextText, codePrefixCheckpoint, streaming);
      if (snapshot) return snapshot;

      // 围栏闭合后出现空行 + 新块：直接冻结该闭合代码块进 settledBlocks 并推进 boundary，避免重分词整块代码
      if (res.hasTrailingBlankLineAfterClose && res.state && typeof res.nextNonBlankOffset === "number") {
        freezeSettledSingleBlock(buildCodeBlockFromFenceState(resolveSingleTailBlockId("code"), res.state), res.nextNonBlankOffset);
        codePrefixCheckpoint = null;
      } else {
        // 遇到 Tab 缩进、紧邻闭合后无空行新块或混合围栏字符：锁存并回退到边界后通用 marked 解析
        codePrefixCheckpoint = null;
      }
    }

    // ------------------------------------------------------------------------
    // B. Algorithm ③: TablePrefix（顶层 GFM 管道表行级增量）
    // ------------------------------------------------------------------------
    if (tablePrefixCheckpoint) {
      const rawTail = nextText.slice(boundary);
      const effectiveTail = computeEffectiveTail(rawTail, streaming);
      const effectiveForTable = `${nextText.slice(0, boundary)}${effectiveTail}`;
      // 确保 StreamingRepair 未改写到已提交行之前
      const prefixUntouched =
        effectiveForTable.length >= tablePrefixCheckpoint.committedEndOffset &&
        nextText.slice(boundary, tablePrefixCheckpoint.committedEndOffset) === effectiveForTable.slice(boundary, tablePrefixCheckpoint.committedEndOffset);
      if (prefixUntouched) {
        const { snapshot, res } = tryAdvanceTableCheckpoint(effectiveForTable, nextText, tablePrefixCheckpoint, streaming);
        if (snapshot) return snapshot;
        if (res.hasTrailingBlankLineAfterClose && res.state && typeof res.nextNonBlankOffset === "number") {
          freezeSettledSingleBlock(buildTableBlockFromPrefixState(resolveSingleTailBlockId("table"), res.state, true, userMessage), res.nextNonBlankOffset);
          tablePrefixCheckpoint = null;
        } else {
          tablePrefixCheckpoint = null;
        }
      } else {
        tablePrefixCheckpoint = null;
      }
    }

    // ------------------------------------------------------------------------
    // B-2. Algorithm ③-B: ListPrefix（顶层长列表逐项增量，阶段 1 / 1-2）
    // ------------------------------------------------------------------------
    if (listPrefixCheckpoint) {
      const res = tryAdvanceListCheckpoint(nextText, listPrefixCheckpoint, streaming);
      if (res.kind === "matched" && res.snapshot) return res.snapshot;
      if (res.kind === "fullReparse") return fullReparse(nextText, streaming);
      if (res.kind === "fallback") {
        rollbackListCheckpoint(listPrefixCheckpoint);
      }
      // kind === "closed" 时 boundary 已推进到后续块起点，继续落入 C / D 处理后续块
    }

    // ------------------------------------------------------------------------
    // C. 尝试在当前 boundary 处新启动 CodePrefix、TablePrefix 或 ListPrefix 快路径
    // ------------------------------------------------------------------------
    const rawTail = nextText.slice(boundary);
    const effectiveTail = computeEffectiveTail(rawTail, streaming);

    // 1) 尝试进入 CodePrefix（仅当尾部从顶层围栏开头且不含目标哨兵）
    if (!codePrefixCheckpoint && !tablePrefixCheckpoint && !listPrefixCheckpoint) {
      const codeSeed = tryCreateCodePrefixCheckpoint(nextText, boundary, resolveAuthoritativeFenceLang);
      if (codeSeed) {
        const { snapshot } = tryAdvanceCodeCheckpoint(nextText, codeSeed, streaming);
        if (snapshot) return snapshot;
      }
    }

    // 2) 尝试进入 TablePrefix（仅当尾部从无缩进 `|` 表头 + 分隔行开头，含预补全合成无 \n 分隔行）
    if (!codePrefixCheckpoint && !tablePrefixCheckpoint && !listPrefixCheckpoint && effectiveTail.trimStart().startsWith("|")) {
      const effectiveForTable = `${nextText.slice(0, boundary)}${effectiveTail}`;
      const rawHasHeaderNl = rawTail.trimStart().includes("\n");
      const headerDeferred = !rawHasHeaderNl ? resolveDeferredTailCodespan(rawTail, streaming) : null;
      const seeded = tryCreateTablePrefixCheckpoint(effectiveForTable, boundary, renderer, remoteImages, renderOptionsWithDeferred(headerDeferred), null);
      totalLexedChars += seeded.lexedChars;
      lastUpdateLexedChars += seeded.lexedChars;
      if (seeded.checkpoint) {
        const { snapshot } = tryAdvanceTableCheckpoint(effectiveForTable, nextText, seeded.checkpoint, streaming);
        if (snapshot) return snapshot;
      }
    }

    // 3) 尝试进入 ListPrefix（仅当非用户消息/非文件预览且尾部从顶层 0 缩进列表项开头）
    if (allowListItemSplit && !codePrefixCheckpoint && !tablePrefixCheckpoint && !listPrefixCheckpoint) {
      const listSeed = detectCol0ListSeed(nextText, boundary);
      if (listSeed) {
        const seedCheckpoint: ListPrefixCheckpoint = Object.freeze({
          entryBoundary: boundary,
          startOffset: listSeed.startOffset,
          settledStartIndex: settledBlocks.length,
          ordered: listSeed.ordered,
          startNum: listSeed.startNum,
          marker: listSeed.marker,
          loose: false,
          activeItemStartOffset: listSeed.startOffset,
          committedItems: Object.freeze([]),
        });
        const res = tryAdvanceListCheckpoint(nextText, seedCheckpoint, streaming);
        if (res.kind === "matched" && res.snapshot) return res.snapshot;
        if (res.kind === "fullReparse") return fullReparse(nextText, streaming);
        if (res.kind === "fallback") {
          rollbackListCheckpoint(seedCheckpoint);
        }
        // kind === "closed" 时列表已完整冻结并推进 boundary，需重新切分 rawTail / effectiveTail 处理后续块
        if (res.kind === "closed") {
          return update(nextText, updateOptions);
        }
      }
    }

    // ------------------------------------------------------------------------
    // D. Algorithm ①: IncrementalPrefix 通用尾部 marked 分词与安全边界推进
    // ------------------------------------------------------------------------
    if (boundary > 0) prefixReuseHits++;
    const preparedTail = renderer.prepareInput(effectiveTail, renderOptions);
    const tailTokens = renderer.lexTokens(preparedTail.cleaned, renderOptions, preparedTail.inlineQuoteSlots);
    totalLexedChars += preparedTail.cleaned.length;
    lastUpdateLexedChars += preparedTail.cleaned.length;

    const tailLinks = (tailTokens.links || {}) as Record<string, { href: string | null; title: string | null }>;
    // 尾部新出现真实引用式链接定义 -> 立即退回全文重算，确保前文所有 [text][ref] 正确解析
    if (Object.keys(tailLinks).length > 0) {
      return fullReparse(nextText, streaming);
    }

    const deferredTailText = resolveDeferredTailCodespan(rawTail, streaming);
    const { blocks: builtTail, tokenBlockCounts: tailBlockCounts } = buildOrReuseTokenBlocks(
      tailTokens,
      tailBlocks,
      true,
      tailLinks,
      preparedTail.inlineQuoteSlots,
      deferredTailText,
    );

    tryAdvanceBoundaryFromTokens(rawTail, effectiveTail, tailTokens, builtTail, tailBlockCounts);
    tryPromoteSingleTailTableBlock(nextText, streaming);

    prevSource = nextText;
    prevStreaming = streaming;
    prevTailDeferredText = deferredTailText;
    initialized = true;
    const allBlocks = settledBlocks.length === 0 ? tailBlocks : tailBlocks.length === 0 ? settledBlocks : Object.freeze([...settledBlocks, ...tailBlocks]);
    const effectiveFull = boundary > 0 ? `${nextText.slice(0, boundary)}${effectiveTail}` : effectiveTail;
    currentSnapshot = Object.freeze({
      settledBlocks,
      tailBlocks,
      blocks: allBlocks,
      boundary,
      hasDefinitions: false,
      source: nextText,
      effectiveText: effectiveFull,
      streaming,
      stats: makeStats(),
    });
    return currentSnapshot;
  }

  /**
   * OPT-029 大 Markdown 文件首屏分段前缀解析：
   * 复用同一套 IncrementalPrefix 边界切分，先解析首屏片段即可立即渲染，剩余片段经 stepLongParse 按帧推进。
   */
  function beginLongParse(fullTextInput: string, chunkSizeChars = DEFAULT_LONG_CHUNK_CHARS): LongDocumentParseProgress {
    const fullText = String(fullTextInput ?? "");
    reset();
    longParseText = fullText;
    longParseChunkChars = Math.max(1024, chunkSizeChars);
    if (fullText.length <= longParseChunkChars) {
      const snapshot = update(fullText, { streaming: false });
      longParseCursor = fullText.length;
      longParseActive = false;
      return { snapshot, cursor: longParseCursor, totalLength: fullText.length, done: true };
    }
    const firstEnd = findSafeLongChunkSplit(fullText, 0, longParseChunkChars);
    longParseCursor = firstEnd;
    longParseActive = firstEnd < fullText.length;
    const snapshot = update(fullText.slice(0, firstEnd), { streaming: false });
    return {
      snapshot,
      cursor: longParseCursor,
      totalLength: fullText.length,
      done: !longParseActive,
    };
  }

  function stepLongParse(budgetMs = 4, now: () => number = defaultNow): LongDocumentParseProgress {
    if (!longParseActive || longParseCursor >= longParseText.length) {
      longParseActive = false;
      return {
        snapshot: currentSnapshot,
        cursor: longParseText.length,
        totalLength: longParseText.length,
        done: true,
      };
    }
    const startTime = now();
    let snapshot = currentSnapshot;
    let steps = 0;
    while (longParseCursor < longParseText.length) {
      if (steps > 0 && Number.isFinite(budgetMs) && now() - startTime >= budgetMs) {
        break;
      }
      const nextEnd = findSafeLongChunkSplit(longParseText, longParseCursor, longParseCursor + longParseChunkChars);
      longParseCursor = nextEnd;
      snapshot = update(longParseText.slice(0, nextEnd), { streaming: false });
      steps++;
    }
    longParseActive = longParseCursor < longParseText.length;
    return {
      snapshot,
      cursor: longParseCursor,
      totalLength: longParseText.length,
      done: !longParseActive,
    };
  }

  function getSnapshot(): IncrementalMarkdownSnapshot {
    return currentSnapshot;
  }

  function getStats(): IncrementalMarkdownStats {
    return makeStats();
  }

  function reset(): void {
    prevSource = "";
    prevStreaming = false;
    prevTailDeferredText = null;
    initialized = false;
    boundary = 0;
    settledBlocks = EMPTY_BLOCKS;
    tailBlocks = EMPTY_BLOCKS;
    hasDefinitions = false;
    codePrefixCheckpoint = null;
    tablePrefixCheckpoint = null;
    listPrefixCheckpoint = null;
    totalLexedChars = 0;
    lastUpdateLexedChars = 0;
    fullReparseCount = 0;
    codePrefixHits = 0;
    tablePrefixHits = 0;
    prefixReuseHits = 0;
    longParseText = "";
    longParseCursor = 0;
    longParseActive = false;
    currentSnapshot = Object.freeze({
      settledBlocks: EMPTY_BLOCKS,
      tailBlocks: EMPTY_BLOCKS,
      blocks: EMPTY_BLOCKS,
      boundary: 0,
      hasDefinitions: false,
      source: "",
      effectiveText: "",
      streaming: false,
      stats: makeStats(),
    });
  }

  return {
    renderFileToken: (id, token, links) => buildBlockFromMarkedToken(id, token, links, renderer, remoteImages, renderOptions, null),
    update,
    beginLongParse,
    stepLongParse,
    getSnapshot,
    getStats,
    reset,
  };
}
