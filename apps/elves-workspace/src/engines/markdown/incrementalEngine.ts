// Elves NSH 5 算法流式增量 Markdown 引擎（建于 marked@18.1.1 + dompurify@3.4.17 迁移渲染器之上）：
// 用户要求：对齐线上效果；解析与安全过滤沿用 marked@18.1.1 + dompurify@3.4.17 与旧 markdown-renderer.js；
// 高亮只用 shiki，Diff 只用 @pierre/diffs，不自己实现；增量解析严格按 NSH 5 项算法实现；不加公式。
//
// ① IncrementalPrefix：安全前沿边界切分（5 条不变量 + mayDefine 窄范围定义嗅探，边界前块按 === 引用复用）；
// ② CodePrefix（NSH PR #4216）：顶层围栏代码行级检查点（只固化已收到换行的完整行，Tab/BOM/闭合后非空块保守回退）；
// ③ TablePrefix：顶层 GFM 管道表行级增量（复用表头与已完成行 === 引用，懒惰行/空行/表后新块退回通用解析）；
// ④ StreamingRepair：仅对尾部活跃块执行，无未闭合标记零拷贝直通，修复规则 100% 沿用旧 markdown.js；
// ⑤ CodeParts + parseLong：256/16/tail 代码行分桶 + 大 Markdown 文件（OPT-029 fileDocument:true）分段前缀解析。

import type { Token, Tokens } from "marked";
import { escapeHtml } from "../../../../../assets/harness/format.js";
import type { RemoteImageAssetLike } from "./attachments";
import { type CodePrefixCheckpoint, advanceCodePrefixCheckpoint, bucketCodeLines, resolveSafeDataCodeLang, tryCreateCodePrefixCheckpoint } from "./codeFence";
import { stabilizeStreamingMarkdown, stripGoalSentinelForDisplay } from "./markdown";
import { type InlineQuoteSlotTable, type MarkdownRenderOptions, type MarkdownRendererInstance, createMarkdownRenderer } from "./markdownRenderer";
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
const UNCLOSED_MULTILINE_HTML_OPEN_RE = /<(pre|script|style|textarea|details)(?:\s|>|$)|<!--|<\?|<!\[CDATA\[/giu;
const DEFAULT_LONG_CHUNK_CHARS = 24 * 1024;

function defaultNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

/**
 * 窄范围引用式链接定义嗅探（mayDefine）：
 * 仅扫描围栏代码块之外、位于行首 0~3 空格处的 `[label]:` 候选行，避免代码内 `if seen[key]:` 误伤；
 * 仅用于阻止 boundary 越过尚未接收完整目标 URL 的定义候选行；真正触发全文重算仍以 marked.lexer 的 tokens.links 为准。
 */
export function mayDefineLinkReference(segment: string): boolean {
  if (!segment || !segment.includes("]:")) return false;
  let openMarker = "";
  let openLen = 0;
  const lines = segment.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})(.*)$/u.exec(trimmed);
    if (fenceMatch) {
      const m = fenceMatch[1]![0]!;
      const len = fenceMatch[1]!.length;
      const info = fenceMatch[2] ?? "";
      if (!openMarker) {
        if (!(m === "`" && info.includes("`"))) {
          openMarker = m;
          openLen = len;
        }
        continue;
      }
      if (m === openMarker && len >= openLen && !info.trim()) {
        openMarker = "";
        openLen = 0;
      }
      continue;
    }
    if (openMarker) continue;
    if (LINK_DEF_LINE_RE.test(line)) return true;
  }
  return false;
}

/**
 * Algorithm ④ 零拷贝直通判定：
 * 当尾部不含任何可能触发 markdown.js 流式修复或 Goal 哨兵的标记字符时，零拷贝直通，不扫描整段文本。
 */
function tailNeedsStreamingRepair(tail: string): boolean {
  if (!tail) return false;
  return (
    tail.includes("<!") ||
    tail.includes("\uE200") ||
    tail.includes("[") ||
    tail.includes("**") ||
    tail.includes("~~") ||
    tail.includes(":") ||
    tail.includes("#")
  );
}

/**
 * 校验前缀切片是否满足 Invariant 1（围栏与行内反引号归零）与 Invariant 5（无未闭合跨行 HTML 标签/注释）。
 */
function isPrefixCodeAndHtmlClosed(slice: string): boolean {
  let openMarker = "";
  let openLen = 0;
  let inlineCodeLen = 0;

  const lines = slice.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx] ?? "";
    const wasFenced = openMarker !== "";
    const trimmed = rawLine.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})(.*)$/u.exec(trimmed);
    if (fenceMatch) {
      const m = fenceMatch[1]![0]!;
      const len = fenceMatch[1]!.length;
      const info = fenceMatch[2] ?? "";
      if (!openMarker) {
        if (!(m === "`" && info.includes("`"))) {
          openMarker = m;
          openLen = len;
        }
      } else if (m === openMarker && len >= openLen && !info.trim()) {
        openMarker = "";
        openLen = 0;
      }
    }
    if ((!wasFenced && openMarker !== "") || (openMarker === "" && !rawLine.trim())) {
      inlineCodeLen = 0;
    }
    if (!wasFenced && openMarker === "") {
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
  if (openMarker !== "" || inlineCodeLen !== 0) return false;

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
  const langAttr = state.safeDataCodeLang ? ` data-code-lang="${escapeHtml(state.safeDataCodeLang)}"` : "";
  const rawHtml = `<div class="code-block${state.isMermaid ? " mermaid-block" : ""}"${langAttr}><div class="code-header"><span>${escapeHtml(state.language)}</span><button class="copy-code" type="button">复制</button></div><pre><code>${escapeHtml(state.codeText)}</code></pre></div>\n`;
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

function buildTableBlockFromPrefixState(id: string, state: TablePrefixState, closed: boolean): TableMarkdownBlock {
  const rawHtml = buildTableRawHtml(state.theadHtml, state.committedRows, state.activeRow);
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
  let openMarker = "";
  let openLen = 0;
  let pos = startOffset;
  let lastSafe = -1;
  let prevWasBlank = false;

  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const hasNl = nl >= 0;
    const lineEnd = hasNl ? nl : text.length;
    const line = text.slice(pos, lineEnd);
    const trimmed = line.trimStart();

    const fenceMatch = /^(`{3,}|~{3,})(.*)$/u.exec(trimmed);
    if (fenceMatch) {
      const m = fenceMatch[1]![0]!;
      const len = fenceMatch[1]!.length;
      const info = fenceMatch[2] ?? "";
      if (!openMarker) {
        if (!(m === "`" && info.includes("`"))) {
          openMarker = m;
          openLen = len;
        }
      } else if (m === openMarker && len >= openLen && !info.trim()) {
        openMarker = "";
        openLen = 0;
      }
      prevWasBlank = false;
    } else if (!openMarker) {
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
  const renderer = options.renderer ?? createMarkdownRenderer(options.createDOMPurify ? { createDOMPurify: options.createDOMPurify } : {});
  const remoteImages = options.remoteImages ?? [];
  const renderOptions: MarkdownRenderOptions = {
    userMessage: options.userMessage,
    skills: options.skills,
    slashSkills: options.slashSkills,
    skillLink: options.skillLink,
    remoteVideos: options.remoteVideos,
    inline: options.inline,
    fileDocument: options.fileDocument,
    verifyImplicitFileRefs: options.verifyImplicitFileRefs,
    resolveImplicitFileRef: options.resolveImplicitFileRef,
    inlineQuotes: options.inlineQuotes,
  };
  const userMessage = Boolean(options.userMessage);
  const fileDocument = Boolean(options.fileDocument);
  const allowGoalStrip = !userMessage && !fileDocument;
  const hasInlineQuotes = userMessage && !fileDocument && Array.isArray(options.inlineQuotes) && options.inlineQuotes.length > 0;

  let prevSource = "";
  let prevStreaming = false;
  let initialized = false;
  let boundary = 0;
  let settledBlocks: readonly MarkdownBlock[] = EMPTY_BLOCKS;
  let tailBlocks: readonly MarkdownBlock[] = EMPTY_BLOCKS;
  let hasDefinitions = false;
  let codePrefixCheckpoint: CodePrefixCheckpoint | null = null;
  let tablePrefixCheckpoint: TablePrefixCheckpoint | null = null;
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

  function fullReparse(rawText: string, streaming: boolean): IncrementalMarkdownSnapshot {
    fullReparseCount++;
    boundary = 0;
    settledBlocks = EMPTY_BLOCKS;
    codePrefixCheckpoint = null;
    tablePrefixCheckpoint = null;

    const effective = computeEffectiveTail(rawText, streaming);
    const prepared = renderer.prepareInput(effective, renderOptions);
    const tokens = renderer.lexTokens(prepared.cleaned, renderOptions, prepared.inlineQuoteSlots);
    totalLexedChars += prepared.cleaned.length;
    lastUpdateLexedChars += prepared.cleaned.length;

    const links = (tokens.links || {}) as Record<string, { href: string | null; title: string | null }>;
    hasDefinitions = Object.keys(links).length > 0;

    const built: MarkdownBlock[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.type === "space" || tok.type === "def") continue;
      built.push(buildBlockFromMarkedToken(nextBlockId(tok.type), tok, links, renderer, remoteImages, renderOptions, prepared.inlineQuoteSlots));
    }

    // 若本次不含链接定义、无 \r 且无行内短引用，则尝试推进安全前沿边界供后续增量复用
    if (!hasDefinitions && !hasInlineQuotes && !rawText.includes("\r") && !rawText.includes("\uE200")) {
      tryAdvanceBoundaryFromTokens(rawText, effective, tokens, built);
    } else {
      tailBlocks = Object.freeze(built);
    }

    prevSource = rawText;
    prevStreaming = streaming;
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
  function tryAdvanceBoundaryFromTokens(rawTail: string, effectiveTail: string, tokens: Token[], builtBlocks: MarkdownBlock[]): void {
    // 计算每个 token 在 tail 中的起止偏移，同时映射非 space/def 块索引
    const tokenEnds: number[] = new Array(tokens.length);
    const tokenBlockIdx: number[] = new Array(tokens.length);
    let offset = 0;
    let blockIdx = 0;
    let lastNonSpaceTokenIdx = -1;

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      offset += tok.raw.length;
      tokenEnds[i] = offset;
      if (tok.type === "space" || tok.type === "def") {
        tokenBlockIdx[i] = -1;
      } else {
        tokenBlockIdx[i] = blockIdx++;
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
        blocksSeenSoFar++;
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
      const res = advanceCodePrefixCheckpoint(nextText, codePrefixCheckpoint);
      if (res.kind === "matched" && res.checkpoint && res.state) {
        codePrefixCheckpoint = res.checkpoint;
        codePrefixHits++;
        const prevCodeBlock = tailBlocks.length === 1 && tailBlocks[0]?.kind === "code" ? tailBlocks[0] : null;
        const blockId = prevCodeBlock ? prevCodeBlock.id : nextBlockId("code");
        const nextBlock = buildCodeBlockFromFenceState(blockId, res.state);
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
          effectiveText: `${nextText.slice(0, boundary)}${nextText.slice(boundary)}`,
          streaming,
          stats: makeStats(),
        });
        return currentSnapshot;
      }

      // 围栏闭合后出现空行 + 新块：直接冻结该闭合代码块进 settledBlocks 并推进 boundary，避免重分词整块代码
      if (res.hasTrailingBlankLineAfterClose && res.state && typeof res.nextNonBlankOffset === "number") {
        const prevCodeBlock = tailBlocks.length === 1 && tailBlocks[0]?.kind === "code" ? tailBlocks[0] : null;
        const blockId = prevCodeBlock ? prevCodeBlock.id : nextBlockId("code");
        const frozenCode = buildCodeBlockFromFenceState(blockId, res.state);
        settledBlocks = settledBlocks.length === 0 ? Object.freeze([frozenCode]) : Object.freeze([...settledBlocks, frozenCode]);
        boundary = res.nextNonBlankOffset;
        codePrefixCheckpoint = null;
        tailBlocks = EMPTY_BLOCKS;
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
        const res = advanceTablePrefixCheckpoint(effectiveForTable, tablePrefixCheckpoint, renderer, remoteImages, renderOptions, null, streaming);
        totalLexedChars += res.lexedChars;
        lastUpdateLexedChars += res.lexedChars;
        if (res.kind === "matched" && res.checkpoint && res.state) {
          tablePrefixCheckpoint = res.checkpoint;
          tablePrefixHits++;
          const prevTable = tailBlocks.length === 1 && tailBlocks[0]?.kind === "table" ? tailBlocks[0] : null;
          const blockId = prevTable ? prevTable.id : nextBlockId("table");
          const nextBlock = buildTableBlockFromPrefixState(blockId, res.state, !streaming);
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
            effectiveText: effectiveForTable,
            streaming,
            stats: makeStats(),
          });
          return currentSnapshot;
        }
        if (res.hasTrailingBlankLineAfterClose && res.state && typeof res.nextNonBlankOffset === "number") {
          const prevTable = tailBlocks.length === 1 && tailBlocks[0]?.kind === "table" ? tailBlocks[0] : null;
          const blockId = prevTable ? prevTable.id : nextBlockId("table");
          const frozenTable = buildTableBlockFromPrefixState(blockId, res.state, true);
          settledBlocks = settledBlocks.length === 0 ? Object.freeze([frozenTable]) : Object.freeze([...settledBlocks, frozenTable]);
          boundary = res.nextNonBlankOffset;
          tablePrefixCheckpoint = null;
          tailBlocks = EMPTY_BLOCKS;
        } else {
          tablePrefixCheckpoint = null;
        }
      } else {
        tablePrefixCheckpoint = null;
      }
    }

    // ------------------------------------------------------------------------
    // C. 尝试在当前 boundary 处新启动 CodePrefix 或 TablePrefix 快路径
    // ------------------------------------------------------------------------
    const rawTail = nextText.slice(boundary);
    const effectiveTail = computeEffectiveTail(rawTail, streaming);

    // 1) 尝试进入 CodePrefix（仅当尾部从顶层围栏开头且不含目标哨兵）
    if (!codePrefixCheckpoint && !tablePrefixCheckpoint) {
      const codeSeed = tryCreateCodePrefixCheckpoint(nextText, boundary, resolveAuthoritativeFenceLang);
      if (codeSeed) {
        const res = advanceCodePrefixCheckpoint(nextText, codeSeed);
        if (res.kind === "matched" && res.checkpoint && res.state) {
          codePrefixCheckpoint = res.checkpoint;
          codePrefixHits++;
          const prevCodeBlock = tailBlocks.length === 1 && tailBlocks[0]?.kind === "code" ? tailBlocks[0] : null;
          const blockId = prevCodeBlock ? prevCodeBlock.id : nextBlockId("code");
          const nextBlock = buildCodeBlockFromFenceState(blockId, res.state);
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
            effectiveText: `${nextText.slice(0, boundary)}${rawTail}`,
            streaming,
            stats: makeStats(),
          });
          return currentSnapshot;
        }
      }
    }

    // 2) 尝试进入 TablePrefix（仅当尾部从无缩进 `|` 表头 + 分隔行开头）
    if (!codePrefixCheckpoint && !tablePrefixCheckpoint && effectiveTail.trimStart().startsWith("|")) {
      const effectiveForTable = `${nextText.slice(0, boundary)}${effectiveTail}`;
      const seeded = tryCreateTablePrefixCheckpoint(effectiveForTable, boundary, renderer, remoteImages, renderOptions, null);
      totalLexedChars += seeded.lexedChars;
      lastUpdateLexedChars += seeded.lexedChars;
      if (seeded.checkpoint) {
        const res = advanceTablePrefixCheckpoint(effectiveForTable, seeded.checkpoint, renderer, remoteImages, renderOptions, null, streaming);
        totalLexedChars += res.lexedChars;
        lastUpdateLexedChars += res.lexedChars;
        if (res.kind === "matched" && res.checkpoint && res.state) {
          tablePrefixCheckpoint = res.checkpoint;
          tablePrefixHits++;
          const prevTable = tailBlocks.length === 1 && tailBlocks[0]?.kind === "table" ? tailBlocks[0] : null;
          const blockId = prevTable ? prevTable.id : nextBlockId("table");
          const nextBlock = buildTableBlockFromPrefixState(blockId, res.state, !streaming);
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
            effectiveText: effectiveForTable,
            streaming,
            stats: makeStats(),
          });
          return currentSnapshot;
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

    const builtTail: MarkdownBlock[] = [];
    for (let i = 0; i < tailTokens.length; i++) {
      const tok = tailTokens[i]!;
      if (tok.type === "space" || tok.type === "def") continue;
      // 若同索引旧尾部块 raw 完全未变，直接复用其对象引用（保留 Mermaid / 选区 / 滚动位置）
      const prevCandidate = tailBlocks[builtTail.length];
      if (prevCandidate && prevCandidate.tokenType === tok.type && prevCandidate.raw === tok.raw) {
        builtTail.push(prevCandidate);
      } else {
        builtTail.push(buildBlockFromMarkedToken(nextBlockId(tok.type), tok, tailLinks, renderer, remoteImages, renderOptions, preparedTail.inlineQuoteSlots));
      }
    }

    tryAdvanceBoundaryFromTokens(rawTail, effectiveTail, tailTokens, builtTail);

    prevSource = nextText;
    prevStreaming = streaming;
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
    longParseChunkChars = Math.max(4096, chunkSizeChars);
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
    initialized = false;
    boundary = 0;
    settledBlocks = EMPTY_BLOCKS;
    tailBlocks = EMPTY_BLOCKS;
    hasDefinitions = false;
    codePrefixCheckpoint = null;
    tablePrefixCheckpoint = null;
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
