// 从 6072e9be6:assets/harness/markdown-renderer.js 原样迁为 TypeScript（只加类型、只改 import/export 写法与路径）：
// 用户要求：对齐线上效果；解析、渲染与安全过滤沿用线上同一套 marked@18.1.1 + dompurify@3.4.17 与 createMarkdownRenderer
// （完整保留全部扩展、渲染覆盖、DOMPurify 净化白名单及全部用户需求注释）；高亮只用 shiki，Diff 只用 @pierre/diffs，
// 增量解析按 NSH 算法，不加公式；Mermaid 仍由本模块 renderDiagram 按需动态加载 /vendor/mermaid.esm.js。

import createDefaultDOMPurify from "dompurify";
import { Marked as DefaultMarked, Renderer as DefaultRenderer, marked as defaultMarked, type Token, type Tokens, type TokensList } from "marked";
import {
  localFileReference,
  normalizeAbsoluteMentionPath,
  normalizeWorkspaceRelativePath,
  scanQuotedStringEnd,
} from "../../../../../assets/harness/file-reference.js";
import { countChar, escapeHtml } from "../../../../../assets/harness/format.js";
import { isLocalSkillReferenceHref } from "../../../../../assets/harness/skill-path.js";
import { type RemoteImageAssetLike, type RemoteVideoAssetLike, videoPreviewMarkup } from "./attachments";

export interface SkillDescriptorLike {
  readonly name?: string;
  readonly command?: string;
  readonly displayName?: string;
  readonly path?: string;
}

export interface InlineQuoteInputLike {
  readonly id?: string;
  readonly placement?: string;
  readonly promptRange?: readonly [number, number];
  readonly kind?: string;
  readonly role?: string;
  readonly preview?: string;
  readonly text?: string;
  readonly sourceMessageId?: string;
  readonly sourceThreadId?: string;
  readonly language?: string;
}

export interface InlineQuoteSlot {
  readonly index: number;
  readonly kind: "code" | "message";
  readonly role: string;
  readonly displayText: string;
  readonly rawToken: string;
}

export interface InlineQuoteSlotTable {
  readonly open: string;
  readonly close: string;
  readonly slots: readonly InlineQuoteSlot[];
}

export type ImplicitFileVerdict = boolean | { readonly exists?: boolean; readonly kind?: "file" | "directory" | string } | null | undefined;

export interface MarkdownRenderOptions {
  readonly userMessage?: boolean;
  readonly skills?: readonly SkillDescriptorLike[];
  readonly slashSkills?: readonly SkillDescriptorLike[];
  readonly skillLink?: ((href: string, text: string) => SkillDescriptorLike | null | undefined) | undefined;
  readonly remoteVideos?: readonly RemoteVideoAssetLike[];
  readonly inline?: boolean;
  readonly fileDocument?: boolean;
  readonly fileDocumentPath?: string;
  readonly fileDocumentThreadId?: string;
  readonly verifyImplicitFileRefs?: boolean;
  readonly resolveImplicitFileRef?: ((path: string, opts?: { includeDirectories?: boolean }) => ImplicitFileVerdict) | null;
  readonly inlineQuotes?: readonly InlineQuoteInputLike[];
  /** UI-043 内部透传：流式活跃尾反引号未闭合时，仅跳过本次渲染最后一个匹配该文本的 codespan 的隐式文件链接升级 */
  readonly deferredTailCodespanText?: string | null;
}

export interface DOMPurifyHookData {
  attrName: string;
  attrValue: string;
  keepAttr: boolean;
}

export interface DOMPurifyLike {
  readonly isSupported?: boolean;
  addHook?: (entryPoint: string, hookFunction: (node: Element, data: DOMPurifyHookData) => void) => void;
  setConfig?: (config?: Record<string, unknown>) => void;
  sanitize: (dirty: string, config?: Record<string, unknown>) => string;
}

export type CreateDOMPurifyFn = (windowLike?: Window | typeof globalThis | undefined) => DOMPurifyLike;

export type ImageContextMenuBinder = (
  trigger: HTMLElement,
  image: HTMLImageElement | (() => HTMLImageElement | null),
  options?: { host?: HTMLElement | null },
) => void;

export interface MermaidModuleLike {
  default: {
    initialize: (config: Record<string, unknown>) => void;
    mermaidAPI: {
      defaultConfig: Record<string, unknown>;
      render: (id: string, source: string, stage?: HTMLElement) => Promise<{ svg: string }>;
    };
  };
}

export interface CreateMarkdownRendererDeps {
  readonly marked?: typeof defaultMarked;
  readonly Marked?: typeof DefaultMarked;
  readonly Renderer?: typeof DefaultRenderer;
  readonly createDOMPurify?: CreateDOMPurifyFn;
  readonly bindImageContextMenu?: ImageContextMenuBinder;
  readonly mermaidModuleUrl?: string;
  readonly loadMermaid?: () => Promise<MermaidModuleLike>;
}

export interface RenderedMarkdownBlockEntry {
  readonly raw: string;
  readonly type: string;
  readonly renderHtml: () => string;
}

export interface MarkdownBlocksPlan {
  readonly linksKey: string;
  readonly blocks: RenderedMarkdownBlockEntry[];
}

export interface PreparedMarkdownInput {
  readonly cleaned: string;
  readonly inlineQuoteSlots: InlineQuoteSlotTable | null;
}

export interface MarkdownRendererInstance {
  readonly markdown: (text: unknown, remoteImages?: readonly RemoteImageAssetLike[], options?: MarkdownRenderOptions) => string;
  readonly markdownBlocks: (text: unknown, remoteImages?: readonly RemoteImageAssetLike[], options?: MarkdownRenderOptions) => MarkdownBlocksPlan;
  readonly renderMermaidBlocks: (
    node: HTMLElement,
    onRender?: () => void,
    withLayout?: (change: () => void, options?: { allowShrinkAbsorb?: boolean }) => void,
    onPreview?: ((trigger: HTMLElement, image: HTMLImageElement) => void) | null,
  ) => void;
  readonly releaseMermaidBlocks: (node: HTMLElement) => void;
  readonly prepareInput: (text: unknown, options?: Pick<MarkdownRenderOptions, "userMessage" | "fileDocument" | "inlineQuotes">) => PreparedMarkdownInput;
  readonly lexTokens: (cleaned: string, options?: MarkdownRenderOptions, inlineQuoteSlots?: InlineQuoteSlotTable | null) => TokensList;
  readonly renderTokenListRawHtml: (
    tokens: Token[],
    links: Record<string, { href: string | null; title: string | null }>,
    remoteImages?: readonly RemoteImageAssetLike[],
    options?: MarkdownRenderOptions,
    inlineQuoteSlots?: InlineQuoteSlotTable | null,
  ) => string;
  readonly sanitizeHtml: (html: string) => string;
}

interface InlineFileMentionToken {
  type: "inlineFileMention";
  raw: string;
  path: string;
  isDirHint: boolean;
  isAbsolute: boolean;
}

interface MermaidBlockElement extends HTMLElement {
  mermaidLayout?: (change: () => void, options?: { allowShrinkAbsorb?: boolean }) => void;
  mermaidRoot?: HTMLElement;
  mermaidPreview?: ((trigger: HTMLElement, image: HTMLImageElement) => void) | null;
  mermaidKey?: string | null;
}

interface MermaidImageElement extends HTMLImageElement {
  isDiagram?: boolean;
  originalImageSource?: string;
}

const DEFAULT_MERMAID_MODULE_URL = "/vendor/mermaid.esm.js";

function createFallbackPassthroughPurifier(): DOMPurifyLike {
  // 仅在无 DOM 的 Node 纯逻辑测试且未显式注入 DOMPurify 时启用；浏览器环境必走真实 DOMPurify。
  return {
    isSupported: false,
    addHook() {},
    sanitize(html: string) {
      return html;
    },
  };
}

function resolvePurifier(createDOMPurifyFn: CreateDOMPurifyFn): DOMPurifyLike {
  const candidate = createDOMPurifyFn(globalThis.window);
  if (candidate && typeof candidate.sanitize === "function") return candidate;
  if (typeof globalThis.window === "undefined") return createFallbackPassthroughPurifier();
  throw new Error("DOMPurify is not supported in the current window environment");
}

const USER_MSG_BLOCK_TAGS = new Set([
  "blockquote",
  "div",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "li",
  "ol",
  "p",
  "pre",
  "table",
  "tbody",
  "td",
  "th",
  "thead",
  "tr",
  "ul",
]);

function findHtmlTagEnd(html: string, startIndex: number): number {
  let quote = "";
  for (let i = startIndex + 1; i < html.length; i++) {
    const ch = html[i]!;
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function parseHtmlTagMeta(rawTag: string): { readonly name: string; readonly closing: boolean; readonly selfClosing: boolean } | null {
  const match = rawTag.match(/^<(\/)?([a-z][a-z0-9]*)(?=[\s/>])/iu);
  if (!match) return null;
  const closing = Boolean(match[1]);
  const name = match[2]!.toLowerCase();
  const selfClosing = !closing && /\/\s*>$/u.test(rawTag);
  return { name, closing, selfClosing };
}

/**
 * 用户要求（2026-12-29）：保留 .user-bubble .markdown 的 white-space: pre-wrap 以显示连续普通空格，
 * 同时仅在 userMessage HTML 输出中剔除块级标签旁由 marked / 渲染器产生的纯换行排版符（严格跳过 <pre> 与 <code> 内部），
 * 避免列表、引用、表格等块标签间的 `\n` 被渲染为多余空行；纯换行段不碰普通空格，复制语义保持原生 0x20。
 */
export function stripUserMessageInterBlockNewlines(html: string): string {
  if (!html || (!html.includes("\n") && !html.includes("\r"))) return html;
  const parts: string[] = [];
  let preDepth = 0;
  let codeDepth = 0;
  let prevBlockTag = false;
  let cursor = 0;

  while (cursor < html.length) {
    const lt = html.indexOf("<", cursor);
    if (lt < 0) {
      const tail = html.slice(cursor);
      const dropTail = preDepth === 0 && codeDepth === 0 && prevBlockTag && /^[\r\n]+$/u.test(tail);
      if (!dropTail) parts.push(tail);
      break;
    }
    const gt = findHtmlTagEnd(html, lt);
    if (gt < 0) {
      parts.push(html.slice(cursor));
      break;
    }
    const rawTag = html.slice(lt, gt + 1);
    const meta = parseHtmlTagMeta(rawTag);
    const nextIsBlockTag = Boolean(meta && USER_MSG_BLOCK_TAGS.has(meta.name));

    if (lt > cursor) {
      const text = html.slice(cursor, lt);
      const dropText = preDepth === 0 && codeDepth === 0 && (prevBlockTag || nextIsBlockTag) && /^[\r\n]+$/u.test(text);
      if (!dropText) parts.push(text);
    }

    parts.push(rawTag);
    if (meta) {
      if (meta.name === "pre") {
        if (meta.closing) preDepth = Math.max(0, preDepth - 1);
        else if (!meta.selfClosing) preDepth++;
      } else if (meta.name === "code") {
        if (meta.closing) codeDepth = Math.max(0, codeDepth - 1);
        else if (!meta.selfClosing) codeDepth++;
      }
      prevBlockTag = nextIsBlockTag;
    } else {
      prevBlockTag = false;
    }
    cursor = gt + 1;
  }

  return parts.join("");
}

function countCodespanTokens(tokens: readonly Token[] | undefined, registeredVideos?: ReadonlyMap<string, RemoteVideoAssetLike>, linkDepth = 0): number {
  if (!Array.isArray(tokens) || tokens.length === 0) return 0;
  let total = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i] as Token & {
      readonly href?: string;
      readonly text?: string;
      readonly tokens?: readonly Token[];
      readonly items?: ReadonlyArray<{ readonly tokens?: readonly Token[] }>;
      readonly header?: ReadonlyArray<{ readonly tokens?: readonly Token[] }>;
      readonly rows?: ReadonlyArray<ReadonlyArray<{ readonly tokens?: readonly Token[] }>>;
    };
    if (!tok) continue;
    // 验收修复（C-P3）：renderer.image 直接读取 token.text 不进入 parseInline/renderer.codespan，必须跳过 image.tokens 防止 alt 含反引号虚增计数
    if (tok.type === "image") continue;
    if (tok.type === "codespan") {
      total += 1;
      continue;
    }
    if (tok.type === "link") {
      // S36-3：仅顶层（linkDepth === 0）且命中 videoPreviewMarkup 的已注册视频链接不会进入 inlineContent/renderer.codespan，必须跳过其 tokens。
      if (linkDepth === 0 && registeredVideos && typeof tok.href === "string" && videoPreviewMarkup(registeredVideos.get(tok.href), tok.text)) {
        continue;
      }
      if (Array.isArray(tok.tokens)) total += countCodespanTokens(tok.tokens, registeredVideos, linkDepth + 1);
      continue;
    }
    if (Array.isArray(tok.tokens)) total += countCodespanTokens(tok.tokens, registeredVideos, linkDepth);
    if (Array.isArray(tok.items)) {
      for (let j = 0; j < tok.items.length; j += 1) {
        total += countCodespanTokens(tok.items[j]?.tokens, registeredVideos, linkDepth);
      }
    }
    if (Array.isArray(tok.header)) {
      for (let j = 0; j < tok.header.length; j += 1) {
        total += countCodespanTokens(tok.header[j]?.tokens, registeredVideos, linkDepth);
      }
    }
    if (Array.isArray(tok.rows)) {
      for (let r = 0; r < tok.rows.length; r += 1) {
        const row = tok.rows[r];
        if (!Array.isArray(row)) continue;
        for (let c = 0; c < row.length; c += 1) {
          total += countCodespanTokens(row[c]?.tokens, registeredVideos, linkDepth);
        }
      }
    }
  }
  return total;
}

/**
 * 统一构造围栏代码块静态 HTML（OPT-047：非 Mermaid 围栏代码块在复制按钮紧左侧输出单块「换行」按钮）：
 * - 由 `markdownRenderer.ts` 与 `incrementalEngine.ts` 共同复用，确保逐字节自洽且零重复实现；
 * - 静态 HTML 仅携带 DOMPurify 白名单允许的 `class`、`type`、`title`，无障碍属性与 SVG 图标在挂载后由 DOM 增强写入。
 */
export function buildCodeBlockHtml({
  language,
  dataCodeLang,
  isMermaid,
  isMermaidFence,
  codeText,
}: {
  readonly language: string;
  readonly dataCodeLang: string;
  readonly isMermaid: boolean;
  readonly isMermaidFence: boolean;
  readonly codeText: string;
}): string {
  const langAttr = dataCodeLang ? ` data-code-lang="${escapeHtml(dataCodeLang)}"` : "";
  const actionsHtml = isMermaidFence
    ? '<button class="copy-code" type="button">复制</button>'
    : '<div class="code-header-actions"><button class="code-wrap-toggle" type="button" title="自动换行">换行</button><button class="copy-code" type="button">复制</button></div>';
  return `<div class="code-block${isMermaid ? " mermaid-block" : ""}"${langAttr}><div class="code-header"><span>${escapeHtml(language)}</span>${actionsHtml}</div><pre><code>${escapeHtml(codeText)}</code></pre></div>\n`;
}

interface PrecompiledPurifiers {
  readonly sanitizeChat: (html: string) => string;
  readonly sanitizeFileDocument: (html: string) => string;
  readonly sanitizeInline: (html: string) => string;
}

/**
 * 预编译聊天/文件文档/行内三套独立 DOMPurify 白名单（阶段 3.9 / OPT-052）：
 * - 当 `createDOMPurify` 产出的独立实例支持 `setConfig` 时，仅初始化执行一次 `setConfig`，后续调用无第二参数 `sanitize(html)` 跳过每块 `_parseConfig`；
 * - 极简测试桩（无 `setConfig` 或同引用单例）自动回退双参数 `sanitize(html, opts)` 保持兼容。
 */
function createPrecompiledPurifiers(
  createDOMPurify: CreateDOMPurifyFn,
  sanitizeOptions: Record<string, unknown>,
  fileDocumentSanitizeOptions: Record<string, unknown>,
  inlineSanitizeOptions: Record<string, unknown>,
  onSanitizeAttribute: (node: Element, data: DOMPurifyHookData) => void,
): PrecompiledPurifiers {
  const chatPurifier = resolvePurifier(createDOMPurify);
  let fileDocPurifier: DOMPurifyLike = chatPurifier;
  let usePrecompiled = false;
  if (typeof chatPurifier.setConfig === "function") {
    const fileDocCandidate = resolvePurifier(createDOMPurify);
    if (fileDocCandidate !== chatPurifier && typeof fileDocCandidate.setConfig === "function") {
      chatPurifier.setConfig(sanitizeOptions);
      fileDocCandidate.setConfig(fileDocumentSanitizeOptions);
      fileDocPurifier = fileDocCandidate;
      usePrecompiled = true;
    }
  }
  chatPurifier.addHook?.("uponSanitizeAttribute", onSanitizeAttribute);
  if (fileDocPurifier !== chatPurifier) {
    fileDocPurifier.addHook?.("uponSanitizeAttribute", onSanitizeAttribute);
  }
  let inlinePurifier: DOMPurifyLike | null = null;
  return {
    sanitizeChat: html => (usePrecompiled ? chatPurifier.sanitize(html) : chatPurifier.sanitize(html, sanitizeOptions)),
    sanitizeFileDocument: html => (usePrecompiled ? fileDocPurifier.sanitize(html) : fileDocPurifier.sanitize(html, fileDocumentSanitizeOptions)),
    sanitizeInline: html => {
      if (!usePrecompiled) return chatPurifier.sanitize(html, inlineSanitizeOptions);
      if (!inlinePurifier) {
        const candidate = resolvePurifier(createDOMPurify);
        if (candidate !== chatPurifier && candidate !== fileDocPurifier && typeof candidate.setConfig === "function") {
          candidate.setConfig(inlineSanitizeOptions);
          inlinePurifier = candidate;
        } else if (candidate === chatPurifier || candidate === fileDocPurifier) {
          // DOMPurify 在 SET_CONFIG=true 时会忽略 sanitize(html, cfg) 的第二参数，须先切换配置再执行单参 sanitize（Helium R-4）。
          candidate.setConfig?.(inlineSanitizeOptions);
          try {
            return candidate.sanitize(html);
          } finally {
            candidate.setConfig?.(candidate === chatPurifier ? sanitizeOptions : fileDocumentSanitizeOptions);
          }
        } else {
          return candidate.sanitize(html, inlineSanitizeOptions);
        }
      }
      return inlinePurifier.sanitize(html);
    },
  };
}

const noopImageContextMenuBinder: ImageContextMenuBinder = () => {};

export function createMarkdownRenderer(deps: CreateMarkdownRendererDeps = {}): MarkdownRendererInstance {
  const marked = deps.marked ?? defaultMarked;
  const Marked = deps.Marked ?? DefaultMarked;
  const Renderer = deps.Renderer ?? DefaultRenderer;
  const createDOMPurify: CreateDOMPurifyFn = deps.createDOMPurify ?? (createDefaultDOMPurify as unknown as CreateDOMPurifyFn);
  const bindImageContextMenu: ImageContextMenuBinder = deps.bindImageContextMenu ?? noopImageContextMenuBinder;
  const mermaidModuleUrl = deps.mermaidModuleUrl ?? DEFAULT_MERMAID_MODULE_URL;
  const loadMermaid = deps.loadMermaid;

  // 用户确认纳入静态中文 ** / *** / ~~ 渲染修复（D6），并严格避免误渲染纯文字 **：
  // 严格采用官方 cjk-friendly 最小语义——仅在紧邻定界符外侧为 CJK 非标点字符、而内侧紧贴标点/符号
  // （导致 CommonMark flanking 失败）时接管解析；绝不检查 inner 内部是否含中文，也不放宽 ASCII 字母/数字外侧
  // （保证 2**(n) 和 2**(m)、x**(a+b)**的导数、fn(**a) 和 fn(**b) 等数学/代码纯文字 100% 保持原样）。
  const PUNCT_OR_SYM_RE = /[\p{P}\p{S}]/u;
  const CJK_NON_PUNCT_CLASS = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\u30FC\\u3005-\\u3007\\uFF66-\\uFF9F";
  const CJK_NON_PUNCT_RE = new RegExp(`[${CJK_NON_PUNCT_CLASS}]`, "u");
  const isCjkFriendlyFlankOuter = (ch: string) => !ch || /\s/u.test(ch) || PUNCT_OR_SYM_RE.test(ch) || CJK_NON_PUNCT_RE.test(ch);
  const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lastCodePoint = (str: string) => {
    if (!str) return "";
    const last = str.charCodeAt(str.length - 1);
    if (last >= 0xdc00 && last <= 0xdfff && str.length >= 2) {
      const prev = str.charCodeAt(str.length - 2);
      if (prev >= 0xd800 && prev <= 0xdbff) return str.slice(-2);
    }
    return str.slice(-1);
  };
  const firstCodePoint = (str: string, index: number) => {
    if (index >= str.length) return "";
    const cp = str.codePointAt(index) ?? 0;
    return cp > 0xffff ? str.slice(index, index + 2) : (str[index] ?? "");
  };
  const INLINE_AUTOLINK_OR_TAG_RE =
    /^<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|!--[\s\S]*?--|\/?[A-Za-z][A-Za-z0-9-]*(?:\s+[^\s"'=<>`]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?)>/;

  const findExactCodeSpanEnd = (src: string, start: number, limit: number) => {
    let end = start + 1;
    while (end < limit && src[end] === "`") end++;
    const tickLen = end - start;
    let scan = end;
    while (scan < limit) {
      if (src[scan] === "`") {
        let closeEnd = scan + 1;
        while (closeEnd < limit && src[closeEnd] === "`") closeEnd++;
        if (closeEnd - scan === tickLen) return closeEnd;
        scan = closeEnd;
        continue;
      }
      scan++;
    }
    return end;
  };

  // 跳过完整的 Markdown 链接/图片 [label](dest) 与 [label][ref]，避免链接文本或目标中的 ** / ~~ 撕裂外层强调。
  const skipInlineLink = (src: string, start: number, limit: number) => {
    let bracketStart = start;
    if (src[bracketStart] === "!") bracketStart++;
    if (src[bracketStart] !== "[") return -1;
    let depth = 0;
    let closeBracket = -1;
    for (let j = bracketStart; j < limit; j++) {
      const c = src[j];
      if (c === "\\") {
        j++;
        continue;
      }
      if (c === "`") {
        j = findExactCodeSpanEnd(src, j, limit) - 1;
        continue;
      }
      if (c === "[") depth++;
      else if (c === "]" && --depth === 0) {
        closeBracket = j;
        break;
      }
    }
    if (closeBracket < 0 || closeBracket + 1 >= limit) return -1;
    const follow = src[closeBracket + 1];
    if (follow === "(") {
      let parenDepth = 1;
      let quote: string | null = null;
      for (let j = closeBracket + 2; j < limit; j++) {
        const c = src[j];
        if (c === "\\") {
          j++;
          continue;
        }
        if (quote != null) {
          if (c === quote) quote = null;
          continue;
        }
        if ((c === "<" || c === '"' || c === "'") && (j === closeBracket + 2 || /\s/u.test(src[j - 1] || ""))) {
          quote = c === "<" ? ">" : c;
          continue;
        }
        if (c === "(") parenDepth++;
        else if (c === ")" && --parenDepth === 0) return j + 1;
      }
      return -1;
    }
    if (follow === "[") {
      for (let j = closeBracket + 2; j < limit; j++) {
        if (src[j] === "\\") {
          j++;
          continue;
        }
        if (src[j] === "]") return j + 1;
        if (src[j] === "[") return -1;
      }
    }
    return -1;
  };

  const MAX_CJK_DELIM_SCAN = 2048;
  const hasCjkCodeUnitInRange = (src: string, start: number, end: number) => {
    for (let k = start; k < end; k++) {
      if (src.charCodeAt(k) >= 0x1100) return true;
    }
    return false;
  };

  const makeCjkDelimiterExtension = (name: string, delim: string, tokenType: string, isTriple = false) => {
    const ch0 = delim[0]!;
    const len = delim.length;
    const escapedDelim = escapeRegExp(delim);
    const escapedCh0 = escapeRegExp(ch0);
    const rightHintRe = new RegExp(`[\\p{P}\\p{S}]${escapedDelim}(?!${escapedCh0})[${CJK_NON_PUNCT_CLASS}]`, "u");
    return {
      name,
      level: "inline" as const,
      start(src: string) {
        const idx = src.indexOf(delim);
        return idx >= 0 ? idx : undefined;
      },
      tokenizer(this: { lexer: { inlineTokens: (src: string) => Token[] } }, src: string, tokens: Token[]) {
        if (!src.startsWith(delim) || src[len] === ch0) return;
        const first = firstCodePoint(src, len);
        if (!first || /\s/u.test(first)) return;
        const prevChar = lastCodePoint(tokens?.at?.(-1)?.raw || "");
        const startsPunct = PUNCT_OR_SYM_RE.test(first);
        // 开定界符左端必须满足 cjk-friendly left-flanking：若内侧起首为标点，外侧只允许空白/标点/CJK 非标点，拒绝 2**( 或 x**(。
        if (startsPunct && !isCjkFriendlyFlankOuter(prevChar)) return;
        const rescuedLeft = startsPunct && CJK_NON_PUNCT_RE.test(prevChar);
        const paraSep = src.indexOf("\n\n", len);
        const rawParaEnd = paraSep >= 0 ? paraSep : src.length;
        // 限制单次未闭合定界符前向扫描窗口，并使用纯字符码快速排除无 CJK 片段，避免超长未闭合段落 O(n²) 退化。
        const paraEnd = Math.min(rawParaEnd, len + MAX_CJK_DELIM_SCAN);
        if (!rescuedLeft) {
          if (!hasCjkCodeUnitInRange(src, len, paraEnd)) return;
          if (!rightHintRe.test(src.slice(len, paraEnd))) return;
        }

        let i = len;
        let closeAt = -1;
        let nestedDepth = 0;
        while (i < paraEnd) {
          const ch = src[i];
          if (ch === "\\") {
            i += 2;
            continue;
          }
          if (ch === "`") {
            i = findExactCodeSpanEnd(src, i, paraEnd);
            continue;
          }
          // 跳过 <scheme:...> 自动链接与行内 HTML 标签，避免其 URL/属性中的 ** 或 ~~ 误触发闭合。
          if (ch === "<") {
            const tagMatch = INLINE_AUTOLINK_OR_TAG_RE.exec(src.slice(i, paraEnd));
            if (tagMatch) {
              i += tagMatch[0].length;
              continue;
            }
          }
          // 跳过完整的 Markdown 链接/图片 [label](url) / [label][ref]，避免链接文本或 URL 中的星号撕裂外层强调。
          if (ch === "[" || (ch === "!" && src[i + 1] === "[")) {
            const linkEnd = skipInlineLink(src, i, paraEnd);
            if (linkEnd > i) {
              i = linkEnd;
              continue;
            }
          }
          if (src.startsWith(delim, i) && src[i + len] !== ch0 && src[i - 1] !== ch0) {
            const beforeClose = lastCodePoint(src.slice(0, i));
            const afterClose = firstCodePoint(src, i + len);
            const beforeIsSpace = !beforeClose || /\s/u.test(beforeClose);
            const afterIsSpace = !afterClose || /\s/u.test(afterClose);
            const beforeIsPunct = !!beforeClose && PUNCT_OR_SYM_RE.test(beforeClose);
            const afterIsPunct = !!afterClose && PUNCT_OR_SYM_RE.test(afterClose);
            const canCloseHere = i > len && !beforeIsSpace && (!beforeIsPunct || isCjkFriendlyFlankOuter(afterClose));
            const canOpenHere = !afterIsSpace && (!afterIsPunct || isCjkFriendlyFlankOuter(beforeClose));
            // 仅能开不能闭的内层定界符（含标点后置如 **(**a**)**）统一压入 nestedDepth，防止内层闭合提前截断外层。
            if (!canCloseHere && canOpenHere) {
              nestedDepth++;
              i += len;
              continue;
            }
            if (canCloseHere) {
              if (nestedDepth > 0) {
                nestedDepth--;
                i += len;
                continue;
              }
              closeAt = i;
              break;
            }
          }
          i++;
        }
        if (closeAt < 0) return;
        const inner = src.slice(len, closeAt);
        if (!inner) return;
        const endsPunct = PUNCT_OR_SYM_RE.test(lastCodePoint(inner));
        const afterChar = firstCodePoint(src, closeAt + len);
        const rescuedRight = endsPunct && CJK_NON_PUNCT_RE.test(afterChar);
        // 仅接管标准 CommonMark 因 CJK 外侧贴边而失败的片段，其余 100% 交还标准解析器，绝不越权误伤纯文字 **。
        if (!rescuedLeft && !rescuedRight) return;
        const raw = src.slice(0, closeAt + len);
        const childTokens = this.lexer.inlineTokens(inner);
        if (isTriple) {
          return {
            type: "strong",
            raw,
            text: inner,
            tokens: [{ type: "em", raw: inner, text: inner, tokens: childTokens }],
          };
        }
        return { type: tokenType, raw, text: inner, tokens: childTokens };
      },
    };
  };

  const MarkedCtor = typeof Marked === "function" ? Marked : (marked as unknown as { Marked?: typeof DefaultMarked })?.Marked;
  const cjkExtensions = [
    makeCjkDelimiterExtension("cjkTripleStrongEm", "***", "strong", true),
    makeCjkDelimiterExtension("cjkStrong", "**", "strong", false),
    makeCjkDelimiterExtension("cjkDel", "~~", "del", false),
  ];

  // 行内 `@` 工作区文件/目录提及的纯规则（原 markdown-renderer.js 位于 root 层，严禁跨层依赖 features/）：
  // 规范化与边界口径与 features/composer/file-mentions.js、quotes/model.js 及后端 quote_refs.rs 保持 100% 同构。
  const ALLOWED_FILE_MENTION_AT_DELIMITERS = new Set([..."([{\uFF08\u3010，。、；：！？“‘「『《,;:!?"]);
  const DISALLOWED_FILE_MENTION_AT_PREV_RE = /[\p{L}\p{N}._%+-]/u;
  // 必须包含行内短引用私用区占位符 \uE210 / \uE211，防止 `@src/app.js「short」` 紧邻时 `@path` 吞并短引用占位符。
  const FILE_MENTION_UNQUOTED_STOP_RE = /[\s`<>'",;!?\uFF08\uFF09\u3010\u3011，。、；：！？《》「」『』“”‘’\uE210\uE211]/;
  const FILE_MENTION_TRAILING_PUNCT_RE = /[.,;:!?]$/;
  let activeInlineQuoteSlots: InlineQuoteSlotTable | null = null;

  const isAllowedFileMentionPrevText = (prevText: string, slots: InlineQuoteSlotTable | null = activeInlineQuoteSlots) => {
    if (!prevText) return true;
    let prevChar = lastCodePoint(prevText);
    if (!prevChar) return true;
    // 前方紧邻行内短引用占位符 `\uE210<idx>\uE211` 时，按原始包裹串尾字符参与左边界判定，
    // 确保渲染层与 file-mentions.js 及后端 quote_refs.rs::is_inline_mention_left_boundary 保持 100% 三端同构。
    if (prevChar === "\uE211" && slots?.slots?.length) {
      const m = prevText.match(/\uE210(\d+)\uE211$/);
      const slot = m ? slots.slots[Number(m[1])] : null;
      if (slot?.rawToken) {
        prevChar = lastCodePoint(slot.rawToken);
      }
    }
    return !DISALLOWED_FILE_MENTION_AT_PREV_RE.test(prevChar) && (/\s/u.test(prevChar) || ALLOWED_FILE_MENTION_AT_DELIMITERS.has(prevChar));
  };

  // 复用 file-reference.js 单源路径规范化函数，保证气泡渲染、DOMPurify 与点击/右键/去重口径 100% 一致。
  const parseFileMentionCandidate = (raw: unknown) => {
    const value = String(raw ?? "");
    const isDirHint = /[\\/]+$/.test(value);
    const stripped = value.replace(/[\\/]+$/, "");
    const relPath = stripped ? normalizeWorkspaceRelativePath(stripped) : "";
    if (relPath) return { path: relPath, isDirHint: Boolean(isDirHint), isAbsolute: false };
    const absPath = stripped ? normalizeAbsoluteMentionPath(stripped) : "";
    if (absPath) return { path: absPath, isDirHint: Boolean(isDirHint), isAbsolute: true };
    return { path: "", isDirHint: false, isAbsolute: false };
  };

  // 剥离无引号 @path 末尾句末标点与不配对闭合括号，并精确计算消费长度以保留原文标点不丢失。
  const stripTrailingFileMentionPunctuation = (rawToken: string) => {
    let result = rawToken;
    let consumedLen = rawToken.length;
    let sawTrailingSlash = false;
    while (result.length > 0) {
      if (result.endsWith("/") || result.endsWith("\\")) {
        sawTrailingSlash = true;
        result = result.slice(0, -1);
        continue;
      }
      if (FILE_MENTION_TRAILING_PUNCT_RE.test(result)) {
        result = result.slice(0, -1);
        sawTrailingSlash = false;
        consumedLen = result.length;
        continue;
      }
      const last = result[result.length - 1];
      if (last === ")" && countChar(result, ")") > countChar(result, "(")) {
        result = result.slice(0, -1);
        sawTrailingSlash = false;
        consumedLen = result.length;
        continue;
      }
      if (last === "]" && countChar(result, "]") > countChar(result, "[")) {
        result = result.slice(0, -1);
        sawTrailingSlash = false;
        consumedLen = result.length;
        continue;
      }
      if (last === "}" && countChar(result, "}") > countChar(result, "{")) {
        result = result.slice(0, -1);
        sawTrailingSlash = false;
        consumedLen = result.length;
        continue;
      }
      break;
    }
    return {
      cleaned: result,
      isDirHint: Boolean(result && sawTrailingSlash),
      consumedLen: result ? consumedLen : 0,
    };
  };

  // 用户消息专用行内 `@path` / `@"..."` Marked 扩展：在 Marked 解析转义/强调/删除线前整体捕获提及原子，
  // 防止 `@"a \"b\" *c*.md"` 中的 `\"`、`\\`、`*`、`_`、`~` 被 Marked 提前拆词；代码块/行内代码/链接仍按 Marked 优先级不受影响。
  const inlineFileMentionExtension = {
    name: "inlineFileMention",
    level: "inline" as const,
    start(src: string) {
      const idx = src.indexOf("@");
      return idx >= 0 ? idx : undefined;
    },
    tokenizer(src: string, tokens: Token[]): InlineFileMentionToken | undefined {
      if (!src || src[0] !== "@") return;
      const prevRaw = tokens?.at?.(-1)?.raw || "";
      const prevOk = isAllowedFileMentionPrevText(prevRaw);
      if (!prevOk || src.length < 2) return;
      if (src[1] === '"') {
        const quoted = scanQuotedStringEnd(src, 2);
        if (!quoted.closed) return;
        const parsed = parseFileMentionCandidate(quoted.value);
        if (!parsed.path) return;
        return {
          type: "inlineFileMention",
          raw: src.slice(0, quoted.nextIndex),
          path: parsed.path,
          isDirHint: parsed.isDirHint,
          isAbsolute: parsed.isAbsolute,
        };
      }
      let j = 1;
      while (j < src.length && !FILE_MENTION_UNQUOTED_STOP_RE.test(src[j] || "")) j++;
      const rawToken = src.slice(1, j);
      const { cleaned, isDirHint, consumedLen } = stripTrailingFileMentionPunctuation(rawToken);
      if (!cleaned || consumedLen <= 0) return;
      const parsed = parseFileMentionCandidate(cleaned);
      if (!parsed.path) return;
      return {
        type: "inlineFileMention",
        raw: src.slice(0, 1 + consumedLen),
        path: parsed.path,
        isDirHint: Boolean(isDirHint || parsed.isDirHint),
        isAbsolute: parsed.isAbsolute,
      };
    },
    renderer(this: { parser?: { renderer?: { inlineFileMention?: (token: InlineFileMentionToken) => string } } }, token: InlineFileMentionToken) {
      const activeRenderer = this?.parser?.renderer;
      if (typeof activeRenderer?.inlineFileMention === "function") {
        return activeRenderer.inlineFileMention(token);
      }
      return escapeHtml(token.raw);
    },
  };

  const createMarkedEngine = ({ disableSetextHeading = false, enableInlineFileMentions = false } = {}) => {
    const engine = typeof MarkedCtor === "function" ? new MarkedCtor() : marked;
    if (typeof MarkedCtor === "function") {
      engine.use({
        extensions: [...cjkExtensions, ...(enableInlineFileMentions ? [inlineFileMentionExtension] : [])] as never,
        // 用户要求参考 Codex App 消除流式 2 行变 1 行回跳：会话正文禁用 Setext 标题（lheading），
        // 防止段落下一行刚吐出 `-` / `---` 时被瞬间吞并成单行标题再裂开；独立 Markdown 文件预览保留标准语法。
        // 注意：marked 中 tokenizer 返回 false 表示回落内置规则，必须返回 undefined 才真正禁用 lheading。
        ...(disableSetextHeading
          ? {
              tokenizer: {
                lheading() {
                  return undefined;
                },
              },
            }
          : {}),
      });
    }
    return engine;
  };
  const chatMarkedEngine = createMarkedEngine({ disableSetextHeading: true });
  const userChatMarkedEngine = createMarkedEngine({ disableSetextHeading: true, enableInlineFileMentions: true });
  const fileMarkedEngine = createMarkedEngine({ disableSetextHeading: false });

  const safeHref = (href: unknown) => {
    const value = String(href ?? "").trim();
    if (!value || /[\u0000-\u001f\u007f\s<>"'`]/u.test(value)) return null;
    if (value.startsWith("#")) return value;
    if (!/^https?:\/\//iu.test(value)) return null;
    try {
      const url = new URL(value);
      return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
    } catch {
      return null;
    }
  };

  const imagePathPattern = /^\/api\/images\/[A-Za-z0-9_-]{20,128}$/u;
  const safeImagePath = (url: unknown) => (typeof url === "string" && imagePathPattern.test(url) ? url : null);
  const safeVideoPoster = (url: unknown) => (typeof url === "string" && /^\/api\/videos\/[a-f0-9]{64}\/poster$/u.test(url) ? url : null);

  // 用户要求（2026-12-20）：仅在文件预览（fileDocument === true）下安全渲染常见 GFM 排版 HTML（如 README 居中头部、<picture>、徽章）
  // 与项目内相对路径图片，同时保持聊天消息全转义不变；严格拦截 XSS、DOM Clobbering 与 ../ 路径越界。
  const FILE_DOC_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/iu;
  const FILE_DOC_SAFE_THREAD_ID_RE = /^[A-Za-z0-9_-]{1,120}$/u;
  const FILE_DOC_SAFE_DIM_RE = /^(?:[1-9]\d{0,3}%?|0)$/u;
  const FILE_DOC_SAFE_ALIGN_RE = /^(?:left|center|right|justify)$/iu;
  const FILE_DOC_SAFE_MEDIA_RE = /^\(\s*prefers-color-scheme\s*:\s*(?:light|dark)\s*\)$/iu;
  const FILE_DOC_WORKSPACE_VIEW_IMAGE_RE = /^\/api\/workspace\/view\/[A-Za-z0-9_-]{1,120}\/[^?#]+$/u;
  const FILE_DOC_ALLOWED_INTERNAL_CLASSES = new Set([
    "code-block",
    "mermaid-block",
    "code-header",
    "code-header-actions",
    "code-wrap-toggle",
    "copy-code",
    "table-scroll",
    "local-file-reference",
    "message-file-reference",
    "message-file-reference--code",
    "message-image-link",
    "message-image",
    "markdown-file-image",
    "attachment-placeholder",
    "pending-file-reference",
    "markdown-plain-text",
    "markdown-deferred",
    "markdown-deferred-status",
  ]);

  const resolveWorkspaceRelativePath = (rawRef: unknown, basePath?: string): string | null => {
    const trimmed = String(rawRef ?? "").trim();
    if (!trimmed || /[\u0000-\u001f\u007f<>"'`\\]/u.test(trimmed)) return null;
    if (trimmed.startsWith("#") || trimmed.startsWith("//") || trimmed.startsWith("/") || /^[a-z][a-z\d+.-]*:/iu.test(trimmed)) return null;
    const withoutSuffix = trimmed.split(/[?#]/u, 1)[0]?.trim() ?? "";
    if (!withoutSuffix) return null;
    const baseSegments = String(basePath ?? "")
      .replace(/\\/gu, "/")
      .replace(/^\.?\//u, "")
      .split("/")
      .filter(Boolean);
    if (baseSegments.length > 0) baseSegments.pop();
    const resolved = [...baseSegments];
    for (const rawSeg of withoutSuffix.split("/")) {
      if (!rawSeg || rawSeg === ".") continue;
      if (rawSeg === "..") {
        if (resolved.length === 0) return null;
        resolved.pop();
        continue;
      }
      let decoded = rawSeg;
      try {
        decoded = decodeURIComponent(rawSeg);
      } catch {
        return null;
      }
      if (!decoded || decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) return null;
      resolved.push(decoded);
    }
    return resolved.length > 0 ? resolved.join("/") : null;
  };

  const safeHttpsImageUrl = (rawUrl: unknown): string | null => {
    const value = String(rawUrl ?? "").trim();
    if (!value || /[\u0000-\u001f\u007f\s<>"'`]/u.test(value) || !/^https:\/\//iu.test(value)) return null;
    try {
      const parsed = new URL(value);
      return parsed.protocol === "https:" ? parsed.href : null;
    } catch {
      return null;
    }
  };

  const safeWorkspaceViewImageUrl = (rawUrl: unknown): string | null => {
    const value = String(rawUrl ?? "").trim();
    if (!value || !FILE_DOC_WORKSPACE_VIEW_IMAGE_RE.test(value)) return null;
    return FILE_DOC_IMAGE_EXT_RE.test(value) ? value : null;
  };

  const resolveFileDocumentImageUrl = (rawSrc: unknown, basePath?: string, threadId?: string): string | null => {
    const directSafe = safeImagePath(rawSrc) ?? safeWorkspaceViewImageUrl(rawSrc) ?? safeHttpsImageUrl(rawSrc);
    if (directSafe) return directSafe;
    const cleanThreadId = String(threadId ?? "").trim();
    if (!FILE_DOC_SAFE_THREAD_ID_RE.test(cleanThreadId)) return null;
    const relPath = resolveWorkspaceRelativePath(rawSrc, basePath);
    if (!relPath || !FILE_DOC_IMAGE_EXT_RE.test(relPath)) return null;
    const encodedPath = relPath
      .split("/")
      .map(segment => encodeURIComponent(segment))
      .join("/");
    return `/api/workspace/view/${encodeURIComponent(cleanThreadId)}/${encodedPath}`;
  };

  const isLocalReference = (href: unknown) => {
    const value = String(href ?? "").trim();
    if (/^file:/iu.test(value) || /^[a-z]:[\\/]/iu.test(value) || /^\\\\/u.test(value)) return true;
    // 复用根目录单一真源 skill-path.js：仅放行 WSL 正斜杠 UNC 与 Windows 扩展路径前缀，继续拒绝任意 `//host/...` 协议相对链接。
    if (isLocalSkillReferenceHref(value)) return true;
    return !/^[a-z][a-z\d+.-]*:/iu.test(value) && !value.startsWith("//") && !value.startsWith("#");
  };

  const inlineContent = (renderer: DefaultRenderer, token: { tokens?: Token[]; text: string }) =>
    token.tokens ? renderer.parser.parseInline(token.tokens) : escapeHtml(token.text);

  const createRenderer = (
    remoteImages: readonly RemoteImageAssetLike[] | undefined,
    {
      userMessage = false,
      skills = [],
      slashSkills = [],
      skillLink,
      remoteVideos = [],
      fileDocument = false,
      fileDocumentPath,
      fileDocumentThreadId,
      verifyImplicitFileRefs = false,
      resolveImplicitFileRef = null,
      inlineQuoteSlots = null,
      deferredTailCodespanText = null,
      deferredTailCodespanTargetIndex = 0,
    }: MarkdownRenderOptions & {
      readonly inlineQuoteSlots?: InlineQuoteSlotTable | null;
      readonly deferredTailCodespanTargetIndex?: number;
    } = {},
  ) => {
    const registeredVideos = new Map<string, RemoteVideoAssetLike>(
      (Array.isArray(remoteVideos) ? remoteVideos : [])
        .filter((video): video is RemoteVideoAssetLike & { source: string } => typeof video?.source === "string")
        .map(video => [video.source, video]),
    );
    const registeredImages = new Map<string, string>();
    if (Array.isArray(remoteImages)) {
      for (const image of remoteImages) {
        if (typeof image?.source !== "string" || registeredImages.has(image.source)) continue;
        const url = safeImagePath(image.url);
        if (url) registeredImages.set(image.source, url);
      }
    }

    const renderer = new Renderer() as DefaultRenderer & {
      inlineFileMention?: (token: InlineFileMentionToken) => string;
    };
    const skillNames = new Map<string, SkillDescriptorLike>();
    for (const skill of skills) {
      if (typeof skill?.name === "string" && /^[\p{L}_][\p{L}\p{N}_.:/-]*$/u.test(skill.name)) skillNames.set(skill.name, skill);
    }
    const skillPattern =
      userMessage && skillNames.size
        ? new RegExp(
            `(^|[^\\p{L}\\p{N}_$])\\$(${[...skillNames.keys()]
              .sort((left, right) => right.length - left.length)
              .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
              .join("|")})(?![\\p{L}\\p{N}_:./-])`,
            "gu",
          )
        : null;
    // 用户要求将无底框行内 Skill 标签统一覆盖到 Claude / Antigravity 会话气泡：
    // 仅匹配当前实例权威目录内真实存在的 /command，左侧排除路径与 URL 斜杠，右侧排除路径延续字符，防误伤普通路径。
    const slashSkillNames = new Map<string, SkillDescriptorLike>();
    for (const skill of slashSkills) {
      const cmd = typeof skill?.command === "string" ? skill.command : skill?.name;
      if (typeof cmd === "string" && /^[\p{L}\p{N}\p{M}_.:-]{1,256}$/u.test(cmd)) slashSkillNames.set(cmd, skill);
    }
    const slashSkillPattern =
      userMessage && slashSkillNames.size
        ? new RegExp(
            `(^|[^\\p{L}\\p{N}_$\\\\/])\\/(${[...slashSkillNames.keys()]
              .sort((left, right) => right.length - left.length)
              .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
              .join("|")})(?![\\p{L}\\p{N}_:./-])`,
            "gu",
          )
        : null;
    const skillPlaceholder = (skill: SkillDescriptorLike | undefined) => {
      const rawName = typeof skill?.command === "string" && skill.command ? skill.command : skill?.name;
      const nameAttr = typeof rawName === "string" && /^[\p{L}\p{N}\p{M}_.:/-]{1,256}$/u.test(rawName) ? ` data-skill-name="${escapeHtml(rawName)}"` : "";
      return `<span class="message-skill-reference"${nameAttr} title="${escapeHtml(skill?.path)}">${escapeHtml(skill?.displayName || rawName)}</span>`;
    };
    let linkDepth = 0,
      inFileLabel = false,
      tableDepth = 0;
    const plainBreakHtml = /^(?:\s*<br\s*\/?>\s*)+$/iu;
    const plainBreakTag = /<br\s*\/?>/giu;
    // 正文显式 Markdown 链接保留作者标签（空标签用文件名）；隐式路径引用保留原完整路径文本与行内流，
    // 避免异步存在性校验返回后长路径缩短成基名导致 2 行坍缩为 1 行并引发整页跳动（真实路径与行号仍交给文件操作）。
    const fileLink = (reference: { path: string; name: string; line: number | null }, label = "", { implicit = false, isCode = false } = {}) => {
      const text = label.trim() || escapeHtml(reference.name);
      const content = fileDocument ? text : `<span class="message-file-label">${text}</span>`;
      const classes = fileDocument
        ? "local-file-reference"
        : `local-file-reference message-file-reference${implicit ? " message-file-reference--implicit" : ""}${implicit && isCode ? " message-file-reference--code" : ""}`;
      return `<a class="${classes}" href="#project-file" data-local-file-path="${escapeHtml(reference.path)}"${reference.line ? ` data-local-file-line="${reference.line}"` : ""} title="${escapeHtml(reference.path)}">${content}</a>`;
    };
    // 用户确认方案 A（结合原存在性校验）：正文隐式路径（纯文本与行内代码）在确认存在前保持原文本/原代码展示，
    // 确认存在后原位升级为可点击文件链接并保留原完整路径文字（不缩短为基名），消除 2 行变 1 行的布局坍缩；
    // 命中已存在缓存则直接一步渲染隐式文件链接，未命中则标记待批量探测节点。
    const implicitFileLink = (
      reference: { path: string; name: string; line: number | null },
      rawText: string,
      isCode = false,
      fallbackHtml: (() => string) | null = null,
    ) => {
      if (fileDocument) return fileLink(reference);
      if (!verifyImplicitFileRefs) return fileLink(reference, escapeHtml(rawText), { implicit: true, isCode });
      const verdict = typeof resolveImplicitFileRef === "function" ? resolveImplicitFileRef(reference.path) : null;
      if (verdict === true) return fileLink(reference, escapeHtml(rawText), { implicit: true, isCode });
      if (verdict === false) return fallbackHtml ? fallbackHtml() : escapeHtml(rawText);
      const tag = isCode ? "code" : "span";
      return `<${tag} class="pending-file-reference" data-pending-file-path="${escapeHtml(reference.path)}"${reference.line ? ` data-pending-file-line="${reference.line}"` : ""}>${escapeHtml(rawText)}</${tag}>`;
    };
    // 仅对未命中文件路径的纯文本片段处理 $skill / /skill，绝不在已生成的 <a>/<span> HTML 上二次跑正则，
    // 防止 /a、/span、/app、/code 等命令名破坏标签闭合或属性值；同时单次扫描交替匹配两类技能防止后正则改写前正则的 <span>。
    const renderPlainTextWithSkills = (rawSegment: string, precedingChar = "") => {
      if (!rawSegment) return "";
      if (!skillPattern && !slashSkillPattern) return escapeHtml(rawSegment);
      const findEarliestSkill = (pattern: RegExp | null, map: Map<string, SkillDescriptorLike>, disallowedPrevRe: RegExp, fromIndex: number) => {
        if (!pattern) return null;
        let searchFrom = fromIndex;
        while (searchFrom < rawSegment.length) {
          pattern.lastIndex = searchFrom;
          const match = pattern.exec(rawSegment);
          if (!match) return null;
          const prefix = match[1] ?? "";
          const tokenStart = match.index + prefix.length;
          const tokenEnd = match.index + match[0].length;
          if (match.index === 0 && !prefix && precedingChar && disallowedPrevRe.test(precedingChar)) {
            searchFrom = Math.max(tokenStart + 1, searchFrom + 1);
            continue;
          }
          return { tokenStart, tokenEnd, html: skillPlaceholder(map.get(match[2] ?? "")) };
        }
        return null;
      };
      let result = "",
        cursor = 0;
      while (cursor < rawSegment.length) {
        const nextSkill = findEarliestSkill(skillPattern, skillNames, /[\p{L}\p{N}_$]/u, cursor);
        const nextSlash = findEarliestSkill(slashSkillPattern, slashSkillNames, /[\p{L}\p{N}_$\\/]/u, cursor);
        const best = !nextSlash || (nextSkill && nextSkill.tokenStart <= nextSlash.tokenStart) ? nextSkill : nextSlash;
        if (!best) break;
        result += escapeHtml(rawSegment.slice(cursor, best.tokenStart)) + best.html;
        cursor = best.tokenEnd;
      }
      return result + escapeHtml(rawSegment.slice(cursor));
    };
    // 用户拍板方案 A1（2026-12-08）：已发送用户气泡内的行内 `@path` / `@"path with spaces"`
    // 渲染为青绿无底框芯片（.inline-file.message-file-mention），与编辑区 100% 同款；
    // 确认存在输出可点击 <a>，不存在输出温和灰字删除线降级态，待探活初始即带同款青绿态避免定态布局跳动。
    const inlineFileMentionHtml = (normPath: string, isDir: boolean, isAbsolute = false) => {
      const verdict =
        !isAbsolute && verifyImplicitFileRefs && typeof resolveImplicitFileRef === "function"
          ? resolveImplicitFileRef(normPath, { includeDirectories: true })
          : null;
      const verdictObj = verdict && typeof verdict === "object" ? verdict : null;
      const effectiveIsDir = verdictObj ? (verdictObj.kind === "directory" ? true : verdictObj.kind === "file" ? false : Boolean(isDir)) : Boolean(isDir);
      const displayPath = effectiveIsDir ? `${normPath}/` : normPath;
      const baseName = `${normPath.split("/").at(-1) || normPath}${effectiveIsDir ? "/" : ""}`;
      const escapedPath = escapeHtml(normPath);
      const escapedDisplayPath = escapeHtml(displayPath);
      const escapedBaseName = escapeHtml(baseName);
      const dirAttr = effectiveIsDir ? "true" : "false";
      const makeLink = () =>
        `<a class="inline-file message-file-mention" href="#project-file" data-elves-file-mention="1" data-file-mention-path="${escapedPath}" data-file-mention-dir="${dirAttr}" data-local-file-path="${escapedPath}" title="${escapedDisplayPath}"><span class="inline-file-name">${escapedBaseName}</span></a>`;
      // 跨项目绝对路径由服务端基于受信任来源项目根解析生成，直接渲染青绿文件芯片，不走当前工作区相对路径探活以免误标不存在。
      if (isAbsolute || !verifyImplicitFileRefs) return makeLink();
      if (verdict === true || verdictObj?.exists === true) return makeLink();
      if (verdict === false || verdictObj?.exists === false) {
        return `<span class="inline-file message-file-mention" data-elves-file-mention="1" data-file-mention-path="${escapedPath}" data-file-mention-dir="${dirAttr}" data-file-mention-unresolved="true" title="文件当前不存在于工作区：${escapedDisplayPath}"><span class="inline-file-name">${escapedBaseName}</span></span>`;
      }
      return `<span class="inline-file message-file-mention pending-file-mention" data-elves-file-mention="1" data-file-mention-path="${escapedPath}" data-file-mention-dir="${dirAttr}" data-pending-file-path="${escapedPath}" data-pending-file-mention="true" title="${escapedDisplayPath}"><span class="inline-file-name">${escapedBaseName}</span></span>`;
    };
    const renderPaths = (text: string, precedingChar = "") => {
      if (!text) return "";
      const pattern =
        /(?:file:\/\/\/|\/?[a-z]:[\\/]|\.{1,2}[\\/]|\/)?[\p{L}\p{N}_.@+~-]+(?:[\\/][\p{L}\p{N}_.@+~-]+)*(?::[1-9]\d*(?::[1-9]\d*)?|#L[1-9]\d*(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)?/giu;
      let result = "",
        start = 0;
      for (const match of text.matchAll(pattern)) {
        const candidate = match[0].replace(/[.,;!?]+$/u, "");
        const reference = localFileReference(candidate, false, fileDocument);
        const idx = match.index ?? 0;
        const prev = idx > 0 ? (text[idx - 1] ?? "") : precedingChar;
        if (!reference || (prev && /[\p{L}\p{N}_@:/\\.-]/u.test(prev))) continue;
        result +=
          renderPlainTextWithSkills(text.slice(start, idx), start > 0 ? (text[start - 1] ?? "") : precedingChar) +
          implicitFileLink(reference, candidate, false);
        start = idx + candidate.length;
      }
      return result + renderPlainTextWithSkills(text.slice(start), start > 0 ? (text[start - 1] ?? "") : precedingChar);
    };
    const inlineQuoteSlotHtml = (slot: InlineQuoteSlot | null | undefined) => {
      if (!slot) return "";
      const kind = slot.kind === "code" ? "code" : "message";
      const roleAttr = slot.role && /^(?:assistant|user|tool|thinking|error)$/u.test(slot.role) ? ` data-role="${slot.role}"` : "";
      const label = escapeHtml(slot.displayText || "");
      return `<span class="inline-quote message-inline-quote" data-elves-inline-quote="1" data-inline-quote-index="${slot.index}" data-kind="${kind}"${roleAttr} data-no-quote="true" title="${label}"><span class="inline-quote-label${kind === "code" ? " is-mono" : ""}">${label}</span></span>`;
    };
    const renderPathsWithInlineQuotes = (text: string, precedingChar = "") => {
      if (!text) return "";
      if (!inlineQuoteSlots?.slots?.length || !text.includes(inlineQuoteSlots.open)) {
        return renderPaths(text, precedingChar);
      }
      const { open, close, slots } = inlineQuoteSlots;
      let out = "";
      let cursor = 0;
      while (cursor < text.length) {
        const start = text.indexOf(open, cursor);
        if (start < 0) break;
        const end = text.indexOf(close, start + open.length);
        if (end < 0) break;
        const idxStr = text.slice(start + open.length, end);
        const slotIndex = /^\d+$/u.test(idxStr) ? Number(idxStr) : -1;
        const slot = slotIndex >= 0 && slotIndex < slots.length ? slots[slotIndex] : null;
        if (!slot) {
          out += renderPaths(text.slice(cursor, end + close.length), cursor > 0 ? (text[cursor - 1] ?? "") : precedingChar);
          cursor = end + close.length;
          continue;
        }
        if (start > cursor) {
          out += renderPaths(text.slice(cursor, start), cursor > 0 ? (text[cursor - 1] ?? "") : precedingChar);
        }
        out += inlineQuoteSlotHtml(slot);
        cursor = end + close.length;
      }
      if (cursor < text.length) {
        out += renderPaths(text.slice(cursor), cursor > 0 ? (text[cursor - 1] ?? "") : precedingChar);
      }
      return out;
    };
    // 行内 `@path` 必须在 renderPaths 之前识别，防止 `@crates/elves-harness/src/quote_refs.rs` 的路径段被隐式路径扫描提前吞并。
    // 仅在 userMessage === true 且非 fileDocument 的纯文本 token 内运行，天然免疫行内反引号、围栏代码块、链接与 HTML。
    const renderInlineFileMentionsAndPaths = (text: string) => {
      if (!userMessage || fileDocument || !text || !text.includes("@")) return renderPathsWithInlineQuotes(text);
      let result = "",
        start = 0,
        i = 0;
      while (i < text.length) {
        if (text[i] !== "@") {
          i++;
          continue;
        }
        const prevOk = i === 0 || isAllowedFileMentionPrevText(text.slice(0, i), inlineQuoteSlots);
        if (!prevOk) {
          i++;
          continue;
        }

        if (i + 1 < text.length && text[i + 1] === '"') {
          const quoted = scanQuotedStringEnd(text, i + 2);
          if (quoted.closed) {
            const parsed = parseFileMentionCandidate(quoted.value);
            if (parsed.path) {
              result +=
                renderPathsWithInlineQuotes(text.slice(start, i), start > 0 ? (text[start - 1] ?? "") : "") +
                inlineFileMentionHtml(parsed.path, parsed.isDirHint, parsed.isAbsolute);
              start = quoted.nextIndex;
            }
            i = quoted.nextIndex;
          } else {
            // 未闭合引号不吞掉同行后续 @path，仅跳过当前 `@` 继续扫描。
            i = i + 1;
          }
          continue;
        }

        let j = i + 1;
        while (j < text.length && !FILE_MENTION_UNQUOTED_STOP_RE.test(text[j] || "")) j++;
        const rawToken = text.slice(i + 1, j);
        const { cleaned, isDirHint, consumedLen } = stripTrailingFileMentionPunctuation(rawToken);
        if (cleaned && consumedLen > 0) {
          const parsed = parseFileMentionCandidate(cleaned);
          if (parsed.path) {
            const tokenEnd = i + 1 + consumedLen;
            result +=
              renderPathsWithInlineQuotes(text.slice(start, i), start > 0 ? (text[start - 1] ?? "") : "") +
              inlineFileMentionHtml(parsed.path, Boolean(isDirHint || parsed.isDirHint), parsed.isAbsolute);
            start = tokenEnd;
            i = tokenEnd;
            continue;
          }
        }
        i = j;
      }
      return result + renderPathsWithInlineQuotes(text.slice(start), start > 0 ? (text[start - 1] ?? "") : "");
    };
    renderer.inlineFileMention = (token: InlineFileMentionToken) => {
      if (linkDepth > 0 || !userMessage || fileDocument) return escapeHtml(token.raw);
      return inlineFileMentionHtml(token.path, token.isDirHint, token.isAbsolute === true);
    };
    const renderText = renderer.text;
    renderer.text = function (token: Tokens.Text | Tokens.Escape) {
      const html = renderText.call(this, token);
      if (linkDepth || token.type !== "text" || ("tokens" in token && token.tokens)) return html;
      // 当 MarkedCtor 可用时，userChatMarkedEngine 已挂载 inlineFileMentionExtension 在词法阶段统一处理 @path 边界；
      // 此处仅保留普通隐式路径与行内短引用占位替换，避免 `` `code`@src/a.rs `` 等绕过词法边界检查。
      // 仅在 MarkedCtor 不可用的降级路径下保留 renderInlineFileMentionsAndPaths(token.text)。
      return typeof MarkedCtor === "function" ? renderPathsWithInlineQuotes(token.text) : renderInlineFileMentionsAndPaths(token.text);
    };
    let seenCodespans = 0;
    const renderCodespan = renderer.codespan;
    renderer.codespan = function (token: Tokens.Codespan) {
      seenCodespans += 1;
      if (
        deferredTailCodespanText != null &&
        deferredTailCodespanTargetIndex > 0 &&
        seenCodespans === deferredTailCodespanTargetIndex &&
        token.text === deferredTailCodespanText
      ) {
        return renderCodespan.call(this, token);
      }
      const reference = !linkDepth && localFileReference(token.text, false, fileDocument);
      if (!reference) return renderCodespan.call(this, token);
      return implicitFileLink(reference, token.text, true, () => renderCodespan.call(this, token));
    };

    renderer.code = ({ text, lang, raw }: Tokens.Code) => {
      const rawLanguage =
        String(lang ?? "")
          .trim()
          .split(/\s+/u, 1)[0] || "";
      const language = rawLanguage || "代码";
      const fence = raw?.match(/^ {0,3}(`{3,}|~{3,})/u)?.[1];
      const closed = Boolean(fence && new RegExp(`\\n {0,3}${fence[0]}{${fence.length},}[ \\t]*(?:\\n)?$`, "u").test(raw));
      const isMermaidFence = language.toLowerCase() === "mermaid";
      return buildCodeBlockHtml({
        language,
        dataCodeLang: rawLanguage,
        isMermaid: isMermaidFence && closed,
        isMermaidFence,
        codeText: text,
      });
    };

    // 用户要求会话表格等内容中的标准 GFM <br>/<br/> 正常渲染为换行而非原样文本；
    // 会话消息继续严格转义除纯 <br> 外的一切原始 HTML 防注入；
    // 文件预览模式（fileDocument === true）放行原始 HTML 交由下方 DOMPurify 文件专用白名单与属性钩子统一净化。
    renderer.html = ({ text }: Tokens.HTML | Tokens.Tag) => {
      const raw = String(text ?? "");
      if (!inFileLabel && (!userMessage || tableDepth > 0) && plainBreakHtml.test(raw)) {
        return "<br>".repeat(raw.match(plainBreakTag)?.length ?? 0);
      }
      if (!inFileLabel && fileDocument && !userMessage) {
        return raw.replace(plainBreakTag, "<br>");
      }
      return escapeHtml(text);
    };

    renderer.link = function (token: Tokens.Link) {
      // 标签是同一个文件入口的行内内容，不能再生成内层链接或媒体控件。
      if (inFileLabel) return inlineContent(this, token);
      const video = registeredVideos.get(token.href);
      const preview = videoPreviewMarkup(video, token.text);
      if (preview && linkDepth === 0) return preview;
      const local = isLocalReference(token.href);
      const reference = local && localFileReference(token.href, true, fileDocument);
      let label: string;
      linkDepth++;
      inFileLabel = !!reference && !fileDocument;
      try {
        label = inlineContent(this, token);
      } finally {
        inFileLabel = false;
        linkDepth--;
      }
      if (userMessage && local) {
        const text = token.tokens ? this.parser.parseInline(token.tokens, this.parser.textRenderer) : token.text;
        const skill = skillLink?.(token.href, text);
        if (skill) return skillPlaceholder(skill);
      }
      const href = safeHref(token.href);
      if (href?.startsWith("#")) return `<a href="${escapeHtml(href)}">${label}</a>`;
      if (href) {
        const title = token.title ? ` title="${escapeHtml(token.title)}"` : "";
        return `<a href="${escapeHtml(href)}"${title} target="_blank" rel="noopener noreferrer">${label}</a>`;
      }
      if (reference) return fileLink(reference, fileDocument ? "" : label);
      return label;
    };

    renderer.image = (token: Tokens.Image) => {
      const alt = String(token.text ?? "");
      if (inFileLabel) return escapeHtml(alt);
      const source = String(token.href ?? "");
      const video = videoPreviewMarkup(registeredVideos.get(source), alt);
      if (video) return video;
      const url = registeredImages.get(source);
      if (url) {
        const safeUrl = escapeHtml(url);
        return `<a class="message-image-link" href="${safeUrl}" target="_blank" rel="noopener noreferrer"><img class="message-image" data-remote-media="${safeUrl}" alt="${escapeHtml(alt)}" loading="lazy" decoding="async"></a>`;
      }
      if (fileDocument && !userMessage) {
        const resolvedUrl = resolveFileDocumentImageUrl(source, fileDocumentPath, fileDocumentThreadId);
        if (resolvedUrl) {
          const safeUrl = escapeHtml(resolvedUrl);
          const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : "";
          return `<img class="markdown-file-image" src="${safeUrl}" alt="${escapeHtml(alt)}"${titleAttr} referrerpolicy="no-referrer" loading="lazy" decoding="async">`;
        }
      }
      const label = alt.trim() || "图片";
      const title = source ? ` title="${escapeHtml(source)}"` : "";
      return `<span class="attachment-placeholder"${title}>[附件：${escapeHtml(label)}]</span>`;
    };

    const renderTable = renderer.table;
    renderer.table = function (token: Tokens.Table) {
      tableDepth++;
      try {
        return `<div class="table-scroll">${renderTable.call(this, token)}</div>\n`;
      } finally {
        tableDepth--;
      }
    };

    return renderer;
  };

  const sanitizeOptions: Record<string, unknown> = {
    ALLOWED_TAGS: [
      "a",
      "blockquote",
      "br",
      "button",
      "code",
      "del",
      "div",
      "em",
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
      "hr",
      "img",
      "input",
      "li",
      "ol",
      "p",
      "pre",
      "span",
      "strong",
      "table",
      "tbody",
      "td",
      "th",
      "thead",
      "tr",
      "ul",
    ],
    ALLOWED_ATTR: [
      "align",
      "alt",
      "checked",
      "class",
      "decoding",
      "disabled",
      "href",
      "loading",
      "rel",
      "src",
      "start",
      "target",
      "title",
      "type",
      "data-remote-media",
      "data-local-file-path",
      "data-local-file-line",
      "data-pending-file-path",
      "data-pending-file-line",
      "data-skill-name",
      "data-code-lang",
      "data-elves-file-mention",
      "data-file-mention-path",
      "data-file-mention-dir",
      "data-file-mention-unresolved",
      "data-pending-file-mention",
      "data-elves-inline-quote",
      "data-inline-quote-index",
      "data-kind",
      "data-role",
      "data-no-quote",
    ],
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
    // These attributes are inert metadata, never navigable URIs. Windows
    // drive letters and namespaced skill names (e.g. `git:commit`) must survive
    // the sanitizer's generic URI check.
    ADD_URI_SAFE_ATTR: ["data-local-file-path", "data-pending-file-path", "data-skill-name", "data-code-lang", "data-file-mention-path"],
    ALLOW_UNKNOWN_PROTOCOLS: false,
    FORBID_ATTR: ["style"],
    FORBID_TAGS: ["audio", "embed", "form", "iframe", "math", "object", "script", "source", "style", "svg", "video"],
    RETURN_TRUSTED_TYPE: false,
  };

  // 文件预览专用 DOMPurify 白名单：放行 GFM 常见排版 HTML（<picture>/<source>/<details>/<summary>/width/height/align），
  // 严禁 <script>/<iframe>/<svg>/<style>/<form>/<object>/<embed> 与任何事件/内联样式属性。
  const fileDocumentSanitizeOptions: Record<string, unknown> = {
    ...sanitizeOptions,
    ALLOWED_TAGS: [
      ...(sanitizeOptions.ALLOWED_TAGS as readonly string[]),
      "center",
      "details",
      "figcaption",
      "figure",
      "kbd",
      "mark",
      "picture",
      "small",
      "source",
      "sub",
      "summary",
      "sup",
    ],
    ALLOWED_ATTR: [...(sanitizeOptions.ALLOWED_ATTR as readonly string[]), "height", "media", "open", "referrerpolicy", "srcset", "width"],
    FORBID_TAGS: ["audio", "embed", "form", "iframe", "math", "object", "script", "style", "svg", "video"],
  };

  const inlineSanitizeOptions: Record<string, unknown> = {
    ...sanitizeOptions,
    ALLOWED_TAGS: ["code", "del", "em", "strong"],
    ALLOWED_ATTR: [],
  };

  let activeFileDocumentSanitize: { readonly basePath?: string; readonly threadId?: string } | null = null;

  const handleUponSanitizeAttribute = (node: Element, data: DOMPurifyHookData): void => {
    const fileDocCtx = activeFileDocumentSanitize;
    const tagName = typeof node?.tagName === "string" ? node.tagName.toUpperCase() : "";
    const isPictureSource = tagName === "SOURCE" && node?.parentElement?.tagName?.toUpperCase?.() === "PICTURE";
    const isFileMentionNode = Boolean(node?.classList?.contains?.("message-file-mention"));
    const isInlineQuoteNode = Boolean(node?.classList?.contains?.("message-inline-quote"));
    if (fileDocCtx && data.attrName === "class") {
      const filtered = String(data.attrValue ?? "")
        .split(/\s+/u)
        .filter(token => Boolean(token) && (FILE_DOC_ALLOWED_INTERNAL_CLASSES.has(token) || token.startsWith("elves-hl-") || token.startsWith("language-")));
      if (filtered.length === 0) {
        data.keepAttr = false;
      } else {
        data.attrValue = filtered.join(" ");
      }
      return;
    }
    if (data.attrName === "data-elves-inline-quote" && (!isInlineQuoteNode || data.attrValue !== "1")) {
      data.keepAttr = false;
    }
    if (data.attrName === "data-inline-quote-index" && (!isInlineQuoteNode || !/^\d{1,3}$/u.test(data.attrValue))) {
      data.keepAttr = false;
    }
    if (data.attrName === "data-kind" && (!isInlineQuoteNode || (data.attrValue !== "message" && data.attrValue !== "code"))) {
      data.keepAttr = false;
    }
    if (data.attrName === "data-role" && (!isInlineQuoteNode || !/^(?:assistant|user|tool|thinking|error)$/u.test(data.attrValue))) {
      data.keepAttr = false;
    }
    if (data.attrName === "data-no-quote" && (!isInlineQuoteNode || data.attrValue !== "true")) {
      data.keepAttr = false;
    }
    if (data.attrName === "data-local-file-path" || data.attrName === "data-pending-file-path") {
      const validMentionPath = isFileMentionNode && Boolean(normalizeWorkspaceRelativePath(data.attrValue) || normalizeAbsoluteMentionPath(data.attrValue));
      if (!validMentionPath && !localFileReference(data.attrValue, true, true, { decode: false })) {
        data.keepAttr = false;
      }
    }
    if ((data.attrName === "data-local-file-line" || data.attrName === "data-pending-file-line") && !/^[1-9]\d*$/u.test(data.attrValue)) {
      data.keepAttr = false;
    }
    if (data.attrName === "data-elves-file-mention" && (!isFileMentionNode || data.attrValue !== "1")) {
      data.keepAttr = false;
    }
    if (
      data.attrName === "data-file-mention-path" &&
      (!isFileMentionNode || (!normalizeWorkspaceRelativePath(data.attrValue) && !normalizeAbsoluteMentionPath(data.attrValue)))
    ) {
      data.keepAttr = false;
    }
    if (
      (data.attrName === "data-file-mention-dir" || data.attrName === "data-file-mention-unresolved" || data.attrName === "data-pending-file-mention") &&
      (!isFileMentionNode || (data.attrValue !== "true" && data.attrValue !== "false"))
    ) {
      data.keepAttr = false;
    }
    if (
      data.attrName === "data-skill-name" &&
      (!node?.classList?.contains?.("message-skill-reference") || !/^[\p{L}\p{N}\p{M}_.:/-]{1,256}$/u.test(data.attrValue))
    ) {
      data.keepAttr = false;
    }
    if (data.attrName === "data-code-lang" && (!node?.classList?.contains?.("code-block") || !/^[a-zA-Z0-9_+#.-]{1,48}$/u.test(data.attrValue))) {
      data.keepAttr = false;
    }
    if (data.attrName === "align" && !FILE_DOC_SAFE_ALIGN_RE.test(String(data.attrValue ?? "").trim())) {
      data.keepAttr = false;
    }
    if ((data.attrName === "width" || data.attrName === "height") && (!fileDocCtx || !FILE_DOC_SAFE_DIM_RE.test(String(data.attrValue ?? "").trim()))) {
      data.keepAttr = false;
    }
    if (data.attrName === "media" && (!fileDocCtx || !isPictureSource || !FILE_DOC_SAFE_MEDIA_RE.test(String(data.attrValue ?? "").trim()))) {
      data.keepAttr = false;
    }
    if (data.attrName === "referrerpolicy" && (!fileDocCtx || data.attrValue !== "no-referrer")) {
      data.keepAttr = false;
    }
    if (data.attrName === "href") {
      if (safeHref(data.attrValue) !== null || safeImagePath(data.attrValue) !== null) {
        if (fileDocCtx && tagName === "A" && /^https?:\/\//iu.test(String(data.attrValue ?? "").trim())) {
          node?.setAttribute?.("target", "_blank");
          node?.setAttribute?.("rel", "noopener noreferrer");
        }
      } else if (fileDocCtx && tagName === "A") {
        const relTarget = resolveWorkspaceRelativePath(data.attrValue, fileDocCtx.basePath);
        if (relTarget) {
          data.attrValue = "#project-file";
          node?.setAttribute?.("data-local-file-path", relTarget);
          node?.classList?.add?.("local-file-reference");
        } else {
          data.keepAttr = false;
        }
      } else {
        data.keepAttr = false;
      }
    }
    if (data.attrName === "src") {
      if (safeImagePath(data.attrValue) !== null || safeVideoPoster(data.attrValue) !== null) {
        // 已通过会话安全媒体路径校验
      } else if (fileDocCtx && tagName === "IMG") {
        const resolved = resolveFileDocumentImageUrl(data.attrValue, fileDocCtx.basePath, fileDocCtx.threadId);
        if (resolved) {
          data.attrValue = resolved;
          node?.setAttribute?.("referrerpolicy", "no-referrer");
          node?.setAttribute?.("loading", "lazy");
          node?.setAttribute?.("decoding", "async");
        } else {
          data.keepAttr = false;
        }
      } else {
        data.keepAttr = false;
      }
    }
    if (data.attrName === "data-remote-media" && safeImagePath(data.attrValue) === null && safeVideoPoster(data.attrValue) === null) data.keepAttr = false;
    if (data.attrName === "srcset") {
      if (fileDocCtx && isPictureSource) {
        const resolved = resolveFileDocumentImageUrl(data.attrValue, fileDocCtx.basePath, fileDocCtx.threadId);
        if (resolved) {
          data.attrValue = resolved;
        } else {
          data.keepAttr = false;
        }
      } else {
        data.keepAttr = false;
      }
    }
    if (data.attrName === "xlink:href") {
      data.keepAttr = false;
    }
  };

  const purifiers = createPrecompiledPurifiers(
    createDOMPurify,
    sanitizeOptions,
    fileDocumentSanitizeOptions,
    inlineSanitizeOptions,
    handleUponSanitizeAttribute,
  );

  const sanitizeWithOptions = (
    html: string,
    options?: Pick<MarkdownRenderOptions, "userMessage" | "fileDocument" | "fileDocumentPath" | "fileDocumentThreadId">,
  ): string => {
    let sanitized: string;
    if (!options?.fileDocument) {
      sanitized = purifiers.sanitizeChat(html);
    } else {
      const prev = activeFileDocumentSanitize;
      activeFileDocumentSanitize = { basePath: options.fileDocumentPath, threadId: options.fileDocumentThreadId };
      try {
        sanitized = purifiers.sanitizeFileDocument(html);
      } finally {
        activeFileDocumentSanitize = prev;
      }
    }
    return options?.userMessage && !options.fileDocument ? stripUserMessageInterBlockNewlines(sanitized) : sanitized;
  };

  // 将用户消息中经后端旁路索引核验的行内短引用按精确 Unicode 码点 promptRange 替换为私用区占位符，
  // 防止被 Markdown 语法、隐式路径或 Skill 正则误拆，并在最终输出阶段将遗留于代码块等位置的占位符无损还原为原始文本。
  const prepareInlineQuoteSlots = (source: string, inlineQuotes: readonly InlineQuoteInputLike[] | undefined) => {
    if (!source || !Array.isArray(inlineQuotes) || !inlineQuotes.length) {
      return { text: source, inlineQuoteSlots: null as InlineQuoteSlotTable | null };
    }
    const open = "\uE210";
    const close = "\uE211";
    if (source.includes(open) || source.includes(close)) {
      return { text: source, inlineQuoteSlots: null as InlineQuoteSlotTable | null };
    }
    const chars = [...source];
    const ordered = inlineQuotes
      .map((quote, index) => ({ quote, index }))
      .filter(
        ({ quote }) =>
          quote?.placement === "inline" &&
          Array.isArray(quote.promptRange) &&
          quote.promptRange.length === 2 &&
          Number.isInteger(quote.promptRange[0]) &&
          Number.isInteger(quote.promptRange[1]) &&
          quote.promptRange[0] >= 0 &&
          quote.promptRange[1] > quote.promptRange[0] &&
          quote.promptRange[1] <= chars.length,
      )
      .sort((left, right) => left.quote.promptRange![0] - right.quote.promptRange![0]);
    if (!ordered.length) return { text: source, inlineQuoteSlots: null as InlineQuoteSlotTable | null };
    const slots: InlineQuoteSlot[] = [];
    let prevEnd = 0;
    let out = "";
    for (const { quote, index } of ordered) {
      const [start, end] = quote.promptRange!;
      if (start < prevEnd) continue;
      if (start > prevEnd) out += chars.slice(prevEnd, start).join("");
      const rawToken = chars.slice(start, end).join("");
      const displayText =
        typeof quote.preview === "string" && quote.preview.trim()
          ? quote.preview.trim()
          : typeof quote.text === "string" && quote.text.trim()
            ? quote.text.trim()
            : rawToken;
      const slotIndex = slots.length;
      slots.push({
        index,
        kind: quote.kind === "code" ? "code" : "message",
        role: typeof quote.role === "string" ? quote.role : "",
        displayText,
        rawToken,
      });
      out += `${open}${slotIndex}${close}`;
      prevEnd = end;
    }
    if (!slots.length) return { text: source, inlineQuoteSlots: null as InlineQuoteSlotTable | null };
    if (prevEnd < chars.length) out += chars.slice(prevEnd).join("");
    return { text: out, inlineQuoteSlots: { open, close, slots } as InlineQuoteSlotTable };
  };

  const restoreUnconsumedInlineQuoteSlots = (html: string, inlineQuoteSlots: InlineQuoteSlotTable | null) => {
    if (!inlineQuoteSlots?.slots?.length || !html || !html.includes(inlineQuoteSlots.open)) return html;
    const { open, close, slots } = inlineQuoteSlots;
    const pattern = new RegExp(`${open}(\\d+)${close}`, "g");
    return html.replace(pattern, (match, idxStr: string) => {
      const slot = slots[Number(idxStr)];
      return slot ? escapeHtml(slot.rawToken) : match;
    });
  };

  const selectEngine = (options: Pick<MarkdownRenderOptions, "userMessage" | "fileDocument"> = {}) =>
    options.fileDocument ? fileMarkedEngine : options.userMessage ? userChatMarkedEngine : chatMarkedEngine;

  function prepareInput(
    text: unknown,
    { userMessage = false, fileDocument = false, inlineQuotes = [] }: Pick<MarkdownRenderOptions, "userMessage" | "fileDocument" | "inlineQuotes"> = {},
  ): PreparedMarkdownInput {
    const source = String(text ?? "");
    const baseInput = userMessage ? source : source.replace(/\uE200[^\uE201]*\uE201/g, "");
    const prepared = userMessage && !fileDocument ? prepareInlineQuoteSlots(baseInput, inlineQuotes) : { text: baseInput, inlineQuoteSlots: null };
    return { cleaned: prepared.text, inlineQuoteSlots: prepared.inlineQuoteSlots };
  }

  function lexTokens(cleaned: string, options: MarkdownRenderOptions = {}, inlineQuoteSlots: InlineQuoteSlotTable | null = null): TokensList {
    const userMessage = Boolean(options.userMessage);
    const engine = selectEngine(options);
    const lexOptions = { ...(engine.defaults || {}), async: false as const, breaks: userMessage, gfm: true, pedantic: false };
    const prevSlots = activeInlineQuoteSlots;
    activeInlineQuoteSlots = inlineQuoteSlots;
    try {
      return engine.lexer(cleaned, lexOptions);
    } finally {
      activeInlineQuoteSlots = prevSlots;
    }
  }

  function renderTokenListRawHtml(
    tokens: Token[],
    links: Record<string, { href: string | null; title: string | null }>,
    remoteImages: readonly RemoteImageAssetLike[] = [],
    options: MarkdownRenderOptions = {},
    inlineQuoteSlots: InlineQuoteSlotTable | null = null,
  ): string {
    const userMessage = Boolean(options.userMessage);
    const engine = selectEngine(options);
    const registeredVideos =
      options.deferredTailCodespanText != null && Array.isArray(options.remoteVideos) && options.remoteVideos.length > 0
        ? new Map<string, RemoteVideoAssetLike>(
            options.remoteVideos
              .filter((video): video is RemoteVideoAssetLike & { source: string } => typeof video?.source === "string")
              .map(video => [video.source, video]),
          )
        : undefined;
    const deferredTailCodespanTargetIndex = options.deferredTailCodespanText != null ? countCodespanTokens(tokens, registeredVideos) : 0;
    const parseOptions = {
      ...(engine.defaults || {}),
      async: false as const,
      breaks: userMessage,
      gfm: true,
      pedantic: false,
      renderer: createRenderer(remoteImages, {
        ...options,
        inlineQuoteSlots,
        deferredTailCodespanTargetIndex,
      }),
    };
    const slice = tokens.slice() as Token[] & { links?: Record<string, { href: string | null; title: string | null }> };
    slice.links = links;
    const prevSlots = activeInlineQuoteSlots;
    activeInlineQuoteSlots = inlineQuoteSlots;
    let html: string;
    try {
      html = engine.parser(slice, parseOptions);
    } finally {
      activeInlineQuoteSlots = prevSlots;
    }
    return sanitizeWithOptions(restoreUnconsumedInlineQuoteSlots(html, inlineQuoteSlots), options);
  }

  function sanitizeHtml(html: string): string {
    return purifiers.sanitizeChat(html);
  }

  function markdown(
    text: unknown,
    remoteImages: readonly RemoteImageAssetLike[] = [],
    {
      userMessage = false,
      skills = [],
      slashSkills = [],
      skillLink,
      remoteVideos = [],
      inline = false,
      fileDocument = false,
      fileDocumentPath,
      fileDocumentThreadId,
      verifyImplicitFileRefs = false,
      resolveImplicitFileRef = null,
      inlineQuotes = [],
    }: MarkdownRenderOptions = {},
  ): string {
    const source = String(text ?? "");
    const engine = selectEngine({ userMessage, fileDocument });
    if (inline) {
      const renderer = new Renderer();
      renderer.html = ({ text: htmlText }: Tokens.HTML | Tokens.Tag) => escapeHtml(htmlText);
      renderer.link = function (token: Tokens.Link) {
        return inlineContent(this, token);
      };
      renderer.image = ({ text: altText }: Tokens.Image) => escapeHtml(altText);
      renderer.br = () => " ";
      return purifiers.sanitizeInline(
        engine.parseInline(source.replace(/\uE200[^\uE201]*\uE201/g, ""), {
          async: false,
          gfm: true,
          renderer,
        }) as string,
      );
    }
    const baseInput = userMessage ? source : source.replace(/\uE200[^\uE201]*\uE201/g, "");
    const prepared = userMessage && !fileDocument ? prepareInlineQuoteSlots(baseInput, inlineQuotes) : { text: baseInput, inlineQuoteSlots: null };
    const prevSlots = activeInlineQuoteSlots;
    activeInlineQuoteSlots = prepared.inlineQuoteSlots;
    let html: string;
    try {
      html = engine.parse(prepared.text, {
        async: false,
        breaks: userMessage,
        gfm: true,
        pedantic: false,
        renderer: createRenderer(remoteImages, {
          userMessage,
          skills,
          slashSkills,
          skillLink,
          remoteVideos,
          fileDocument,
          fileDocumentPath,
          fileDocumentThreadId,
          verifyImplicitFileRefs,
          resolveImplicitFileRef,
          inlineQuoteSlots: prepared.inlineQuoteSlots,
        }),
      }) as string;
    } finally {
      activeInlineQuoteSlots = prevSlots;
    }
    return sanitizeWithOptions(restoreUnconsumedInlineQuoteSlots(html, prepared.inlineQuoteSlots), {
      userMessage,
      fileDocument,
      fileDocumentPath,
      fileDocumentThreadId,
    });
  }

  // 顶层分块延迟渲染：仅对未命中前缀缓存的活动块调用 renderHtml() 与 DOMPurify，
  // 将长回复流式期的单帧 Markdown 复杂度从 O(N) 降至 O(1)，同时保留引用式链接 tokens.links 一致性。
  function markdownBlocks(
    text: unknown,
    remoteImages: readonly RemoteImageAssetLike[] = [],
    {
      userMessage = false,
      skills = [],
      slashSkills = [],
      skillLink,
      remoteVideos = [],
      fileDocument = false,
      fileDocumentPath,
      fileDocumentThreadId,
      verifyImplicitFileRefs = false,
      resolveImplicitFileRef = null,
      inlineQuotes = [],
    }: MarkdownRenderOptions = {},
  ): MarkdownBlocksPlan {
    const source = String(text ?? "");
    const baseInput = userMessage ? source : source.replace(/\uE200[^\uE201]*\uE201/g, "");
    const prepared = userMessage && !fileDocument ? prepareInlineQuoteSlots(baseInput, inlineQuotes) : { text: baseInput, inlineQuoteSlots: null };
    const cleaned = prepared.text;
    const engine = selectEngine({ userMessage, fileDocument });
    const options = { ...(engine.defaults || {}), async: false as const, breaks: userMessage, gfm: true, pedantic: false };
    const prevSlots = activeInlineQuoteSlots;
    activeInlineQuoteSlots = prepared.inlineQuoteSlots;
    let tokens: TokensList;
    try {
      tokens = engine.lexer(cleaned, options);
    } finally {
      activeInlineQuoteSlots = prevSlots;
    }
    const links = tokens.links || {};
    const linksKey = Object.keys(links).length ? JSON.stringify(links) : "";
    let renderer: DefaultRenderer | null = null;
    const ensureRenderer = () =>
      (renderer ||= createRenderer(remoteImages, {
        userMessage,
        skills,
        slashSkills,
        skillLink,
        remoteVideos,
        fileDocument,
        fileDocumentPath,
        fileDocumentThreadId,
        verifyImplicitFileRefs,
        resolveImplicitFileRef,
        inlineQuoteSlots: prepared.inlineQuoteSlots,
      }));
    const blocks: RenderedMarkdownBlockEntry[] = [];
    for (const token of tokens) {
      if (token.type === "space" || token.type === "def") continue;
      blocks.push({
        raw: token.raw,
        type: token.type,
        renderHtml: () => {
          const slice = [token] as Token[] & { links?: typeof links };
          slice.links = links;
          const html = engine.parser(slice, { ...options, renderer: ensureRenderer() });
          return sanitizeWithOptions(restoreUnconsumedInlineQuoteSlots(html, prepared.inlineQuoteSlots), {
            userMessage,
            fileDocument,
            fileDocumentPath,
            fileDocumentThreadId,
          }).trim();
        },
      });
    }
    return { linksKey, blocks };
  }

  const diagramPurifier = resolvePurifier(createDOMPurify);
  const diagrams = new Map<string, Promise<{ src: string; width: number; height: number }>>();
  const settledDiagrams = new Map<string, { src: string; width: number; height: number }>();
  let mermaidModule: Promise<MermaidModuleLike> | null = null,
    diagramSequence = 0,
    diagramQueue: Promise<unknown> = Promise.resolve();

  async function renderDiagram(source: string, theme: string) {
    mermaidModule ||= (typeof loadMermaid === "function" ? loadMermaid() : (import(/* @vite-ignore */ mermaidModuleUrl) as Promise<MermaidModuleLike>)).catch(
      error => {
        mermaidModule = null;
        throw error;
      },
    );
    const { default: mermaid } = await mermaidModule;
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      logLevel: 5,
      theme: theme === "dark" ? "dark" : "default",
      fontFamily: 'Inter, "Segoe UI", "Microsoft YaHei", sans-serif',
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      secure: [...Object.keys(mermaid.mermaidAPI.defaultConfig), "htmlLabels"],
    });
    const stage = document.createElement("div");
    stage.className = "mermaid-render-stage";
    stage.setAttribute("aria-hidden", "true");
    document.body.append(stage);
    try {
      const { svg } = await mermaid.mermaidAPI.render(`remote-mermaid-${++diagramSequence}`, source, stage);
      const clean = diagramPurifier.sanitize(svg, {
        USE_PROFILES: { svg: true, svgFilters: true },
        ADD_TAGS: ["style"],
        FORBID_TAGS: ["a", "foreignObject", "image", "script"],
        FORBID_ATTR: ["href", "xlink:href", "src"],
        ALLOW_DATA_ATTR: false,
      });
      const svgDocument = new DOMParser().parseFromString(clean, "image/svg+xml");
      const image = svgDocument.documentElement;
      if (image.localName !== "svg") throw new Error("图表格式无效");
      const [, , width, height] = (image.getAttribute("viewBox") || "").split(/[\s,]+/u).map(Number);
      if (!(width! > 0 && height! > 0)) throw new Error("图表尺寸无效");
      image.setAttribute("width", String(width));
      image.setAttribute("height", String(height));
      image.removeAttribute("style");
      return { src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(image))}`, width: width!, height: height! };
    } finally {
      stage.remove();
    }
  }

  // 用户要求文件预览复用会话 Mermaid；各滚动容器独立观察，共享解析队列和图表缓存，不能互相退役。
  const diagramRoots = new Map<
    HTMLElement,
    {
      pending: Map<MermaidBlockElement, { onRender?: () => void }>;
      observer: IntersectionObserver | null;
    }
  >();
  const diagramTheme = () =>
    document.documentElement.dataset.theme || (typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");

  function releaseMermaidBlocks(node: HTMLElement) {
    const state = diagramRoots.get(node);
    state?.observer?.disconnect();
    state?.pending.clear();
    diagramRoots.delete(node);
  }
  function observeDiagramRoot(node: HTMLElement) {
    for (const root of diagramRoots.keys()) if (!root.isConnected) releaseMermaidBlocks(root);
    if (diagramRoots.has(node)) return diagramRoots.get(node)!;
    const state: { pending: Map<MermaidBlockElement, { onRender?: () => void }>; observer: IntersectionObserver | null } = {
      pending: new Map(),
      observer: null,
    };
    diagramRoots.set(node, state);
    const observer =
      typeof IntersectionObserver === "function"
        ? new IntersectionObserver(
            entries => {
              if (diagramRoots.get(node) !== state) return;
              for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                const target = entry.target as MermaidBlockElement;
                const pending = state.pending.get(target);
                state.pending.delete(target);
                observer?.unobserve(target);
                if (pending && target.isConnected && node.contains(target)) renderMermaidBlock(target, pending.onRender);
              }
            },
            // 当 MarkdownView 传入单个 .mermaid-block 自身作为 node 时，不能把它同时设为 IntersectionObserver 的 root（规范要求 target 必须是 root 的严格后代），否则回调永不触发；此时退回视口 root=null。
            { root: node.matches?.(".mermaid-block") ? null : node, rootMargin: "200px" },
          )
        : null;
    state.observer = observer;
    return state;
  }

  function renderMermaidBlocks(
    node: HTMLElement,
    onRender?: () => void,
    withLayout: (change: () => void, options?: { allowShrinkAbsorb?: boolean }) => void = change => change(),
    onPreview: ((trigger: HTMLElement, image: HTMLImageElement) => void) | null = null,
  ) {
    const { pending, observer } = observeDiagramRoot(node);
    // 只清理当前容器中已移除的图表，消息和文件预览的离屏观察互不影响。
    for (const [block] of pending) {
      if (block.isConnected && node.contains(block)) continue;
      observer?.unobserve(block);
      pending.delete(block);
    }
    const mermaidBlocks = node.matches?.(".mermaid-block") ? [node] : [...node.querySelectorAll(".mermaid-block")];
    for (const rawBlock of mermaidBlocks) {
      const block = rawBlock as MermaidBlockElement;
      if (!block.isConnected) continue;
      block.mermaidLayout = withLayout;
      block.mermaidRoot = node;
      if (typeof onPreview === "function") block.mermaidPreview = onPreview;
      const key = JSON.stringify([diagramTheme(), block.querySelector("pre code")?.textContent || ""]);
      if (block.mermaidKey === key) continue;
      // 已解码完成的 Mermaid 图表命中同步快照时直接原位输出固定宽高终态 img，跳过 IntersectionObserver 与 <pre> 二次撑高重排。
      if (observer && !settledDiagrams.has(key)) {
        pending.set(block, { onRender });
        observer.observe(block);
      } else renderMermaidBlock(block, onRender);
    }
  }

  function currentDiagramBlock(block: MermaidBlockElement, key: string) {
    if (block.mermaidKey !== key) return false;
    if (block.isConnected && block.mermaidRoot && diagramRoots.has(block.mermaidRoot) && block.mermaidRoot.contains(block)) return true;
    // 生成或解码期间切走或更换消息根，重新挂载时仍能使用已完成缓存。
    block.mermaidKey = null;
    return false;
  }

  function mermaidDiagramLabel(source: string) {
    let text = String(source ?? "").trim();
    if (text.startsWith("---")) {
      const end = text.indexOf("\n---", 3);
      if (end >= 0) text = text.slice(end + 4).trim();
    }
    for (const rawLine of text.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("%%")) continue;
      if (/^(?:flowchart|graph)\b/iu.test(line)) return "流程图";
      break;
    }
    return "Mermaid 图表";
  }

  function renderMermaidBlock(block: MermaidBlockElement, onRender?: () => void) {
    const withLayout = (change: () => void, options?: { allowShrinkAbsorb?: boolean }) => (block.mermaidLayout || (fn => fn()))(change, options);
    const theme = diagramTheme();
    const source = block.querySelector("pre code")?.textContent || "";
    const label = mermaidDiagramLabel(source);
    const key = JSON.stringify([theme, source]);
    if (block.mermaidKey === key) return;
    block.mermaidKey = key;
    const pre = block.querySelector("pre") as HTMLPreElement | null;
    const header = block.querySelector(".code-header") as HTMLElement | null;
    if (!pre || !header) return;
    let trigger = block.querySelector(".mermaid-diagram-trigger") as HTMLButtonElement | null;
    let image = block.querySelector(".mermaid-diagram") as MermaidImageElement | null;
    let status: HTMLSpanElement | null = null;
    withLayout(() => {
      if (!image) {
        // 用户要求会话中的 flowchart 渲染图支持点击放大查看，并与图片、视频查看共用同一个媒体预览容器（#image-preview-dialog）；
        // 使用原生 button 包裹 img 提供键盘访问、焦点归还与右键复制，主题换图时仅替换内部 img 保持触发器稳定。
        trigger = document.createElement("button");
        trigger.type = "button";
        trigger.className = "mermaid-diagram-trigger";
        trigger.hidden = true;
        trigger.setAttribute("aria-haspopup", "dialog");
        // 用户要求减少会话正文非必要默认 hover，流程图触发器仅保留 aria-label，悬停看图时不弹浏览器原生提示。
        trigger.setAttribute("aria-label", `放大查看${label}`);
        trigger.onclick = event => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          const current = trigger?.querySelector(".mermaid-diagram") as HTMLImageElement | null;
          if (!block.classList.contains("mermaid-ready") || !current?.getAttribute?.("src") || typeof block.mermaidPreview !== "function") return;
          event.preventDefault();
          block.mermaidPreview(trigger!, current);
        };
        bindImageContextMenu(trigger, () => trigger?.querySelector(".mermaid-diagram") as HTMLImageElement | null);
        image = document.createElement("img") as MermaidImageElement;
        image.className = "mermaid-diagram";
        image.alt = label;
        image.draggable = false;
        image.isDiagram = true;
        image.hidden = true;
        trigger.append(image);
        const toggle = document.createElement("button");
        toggle.className = "mermaid-source-toggle";
        toggle.type = "button";
        toggle.textContent = "源码";
        toggle.setAttribute("aria-label", "查看 Mermaid 源码");
        toggle.hidden = true;
        toggle.onclick = () => {
          withLayout(
            () => {
              const showSource = pre.hidden;
              pre.hidden = !showSource;
              const diagramTrigger = block.querySelector(".mermaid-diagram-trigger") as HTMLElement | null;
              if (diagramTrigger) diagramTrigger.hidden = showSource;
              const diagramImage = block.querySelector(".mermaid-diagram") as HTMLElement | null;
              if (diagramImage) diagramImage.hidden = showSource;
              toggle.textContent = showSource ? "图表" : "源码";
              toggle.setAttribute("aria-label", showSource ? "查看 Mermaid 图表" : "查看 Mermaid 源码");
            },
            { allowShrinkAbsorb: false },
          );
          onRender?.();
        };
        header.insertBefore(toggle, header.querySelector(".copy-code"));
        block.insertBefore(trigger, pre);
      } else if (trigger) {
        trigger.setAttribute("aria-label", `放大查看${label}`);
      }
      const settledHit = settledDiagrams.get(key);
      if (settledHit && image) {
        image.alt = label;
        image.width = Math.ceil(settledHit.width);
        image.height = Math.ceil(settledHit.height);
        image.originalImageSource = settledHit.src;
        image.src = settledHit.src;
        const toggle = block.querySelector(".mermaid-source-toggle") as HTMLButtonElement | null;
        if (toggle) toggle.hidden = false;
        pre.hidden = toggle?.textContent !== "图表";
        const diagramHidden = !pre.hidden;
        if (trigger) trigger.hidden = diagramHidden;
        image.hidden = diagramHidden;
        block.classList.add("mermaid-ready");
        block.classList.remove("mermaid-loading");
        block.querySelector(".mermaid-status")?.remove();
        return;
      }
      status = block.querySelector(".mermaid-status") as HTMLSpanElement | null;
      if (!status) {
        status = document.createElement("span");
        status.className = "mermaid-status";
        status.setAttribute("role", "status");
        header.firstElementChild?.after(status);
      }
      status.textContent = "正在生成图表…";
      // 源码或上一次的图表保持可读，直到完整新图解码；不猜测图表高度。
      block.classList.add("mermaid-loading");
    });
    const refreshedSettled = settledDiagrams.get(key);
    if (refreshedSettled) {
      settledDiagrams.delete(key);
      settledDiagrams.set(key, refreshedSettled);
      onRender?.();
      return;
    }
    if (!diagrams.has(key)) {
      const result = source.length > 50_000 ? Promise.reject(new Error("图表内容过长")) : diagramQueue.then(() => renderDiagram(source, theme));
      diagramQueue = result.catch(() => {});
      diagrams.set(key, result);
      if (diagrams.size > 32) {
        const oldest = diagrams.keys().next().value;
        if (oldest !== undefined) {
          diagrams.delete(oldest);
          settledDiagrams.delete(oldest);
        }
      }
    }
    diagrams
      .get(key)!
      .then(async result => {
        const next = document.createElement("img") as MermaidImageElement;
        next.className = image?.className || "mermaid-diagram";
        next.alt = label;
        next.draggable = false;
        next.isDiagram = true;
        next.width = Math.ceil(result.width);
        next.height = Math.ceil(result.height);
        next.originalImageSource = result.src;
        next.src = result.src;
        await next.decode();
        if (settledDiagrams.has(key)) settledDiagrams.delete(key);
        settledDiagrams.set(key, { src: result.src, width: result.width, height: result.height });
        while (settledDiagrams.size > 32) {
          const oldestSettled = settledDiagrams.keys().next().value;
          if (oldestSettled === undefined) break;
          settledDiagrams.delete(oldestSettled);
        }
        if (!currentDiagramBlock(block, key)) return;
        withLayout(() => {
          image?.replaceWith(next);
          image = next;
          const toggle = block.querySelector(".mermaid-source-toggle") as HTMLButtonElement | null;
          if (toggle) toggle.hidden = false;
          pre.hidden = toggle?.textContent !== "图表";
          const diagramHidden = !pre.hidden;
          if (trigger) trigger.hidden = diagramHidden;
          image.hidden = diagramHidden;
          block.classList.add("mermaid-ready");
          block.classList.remove("mermaid-loading");
          status?.remove();
        });
        onRender?.();
      })
      .catch(() => {
        settledDiagrams.delete(key);
        if (!currentDiagramBlock(block, key)) return;
        diagrams.delete(key);
        withLayout(() => {
          if (status) status.textContent = "图表暂时无法渲染，可查看或复制源码";
          if (!block.classList.contains("mermaid-ready")) {
            pre.hidden = false;
            if (trigger) trigger.hidden = true;
            if (image) image.hidden = true;
            const toggle = block.querySelector(".mermaid-source-toggle") as HTMLButtonElement | null;
            if (toggle) toggle.hidden = true;
          }
          block.classList.remove("mermaid-loading");
        });
        onRender?.();
      });
  }

  return {
    markdown,
    markdownBlocks,
    renderMermaidBlocks,
    releaseMermaidBlocks,
    prepareInput,
    lexTokens,
    renderTokenListRawHtml,
    sanitizeHtml,
  };
}

let sharedDefaultMarkdownRenderer: MarkdownRendererInstance | null = null;
let sharedDefaultMarkdownRendererWindow: unknown = undefined;

/**
 * 模块级共享默认 MarkdownRenderer 单例（阶段 3.9 / OPT-052）：
 * 由 `markdown.ts` 与 `incrementalEngine.ts` 共用，避免每次 `MarkdownView` 挂载重建 `Marked + DOMPurify` 实例；
 * 按 `globalThis.window` 引用隔离，浏览器全程稳定单实例，Node 测试切换模拟窗口时自动重建。
 */
export function getSharedDefaultMarkdownRenderer(): MarkdownRendererInstance {
  const currentWindow = globalThis.window;
  if (!sharedDefaultMarkdownRenderer || sharedDefaultMarkdownRendererWindow !== currentWindow) {
    sharedDefaultMarkdownRenderer = createMarkdownRenderer();
    sharedDefaultMarkdownRendererWindow = currentWindow;
  }
  return sharedDefaultMarkdownRenderer;
}
