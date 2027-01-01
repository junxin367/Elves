// 从 6072e9be6:assets/harness/markdown.js 原样迁为 TypeScript（只加类型、只改 import/export 写法与路径）：
// 完整保留 L1 流式防跳变、Goal 哨兵剥离、阅读锚点、ResponseSpacer 收缩缓冲、宽度锚点、本地文件链接预热与待校验定态规则；
// 视图弹层绑定经注入回调交由 @elves/ui ContextMenu 承接，不再依赖已删除的旧 assets/harness/ui/* 体系。

import { localFileReference, normalizeWorkspaceRelativePath, resolveActionableFileReference } from "../../../../../assets/harness/file-reference.js";
import { escapeHtml } from "../../../../../assets/harness/format.js";
import { stageNextLayoutMotionTarget } from "../panel/layoutMotionTarget";
import type { RemoteImageAssetLike } from "./attachments";
import { getSettledMarkdownPathsEpoch } from "./settledSnapshotCache";
import {
  type CreateMarkdownRendererDeps,
  type ImplicitFileVerdict,
  type MarkdownBlocksPlan,
  type MarkdownRenderOptions,
  type MarkdownRendererInstance,
  createMarkdownRenderer,
  getSharedDefaultMarkdownRenderer,
} from "./markdownRenderer";

// 格式增强不属于登录和会话请求的启动依赖；未就绪时只显示安全的纯文本。
const stateEvent = "elves-markdown-state";
const maximumRetries = 2;
let renderer: MarkdownRendererInstance | null = null;
let loading: Promise<MarkdownRendererInstance | null> | null = null;
let status: "deferred" | "loading" | "ready" | "failed" = "deferred";
let attempt = 0;

function ensureSyncRenderer(deps?: CreateMarkdownRendererDeps): MarkdownRendererInstance {
  if (deps) return createMarkdownRenderer(deps);
  const shared = getSharedDefaultMarkdownRenderer();
  if (renderer !== shared) {
    renderer = shared;
    status = "ready";
  }
  return renderer;
}

function updateFallbackStatus(): void {
  if (typeof document !== "undefined") {
    for (const node of document.querySelectorAll(".markdown-deferred-status")) {
      node.textContent = status === "failed" ? "格式加载失败，正文仍可阅读" : "正在加载正文格式…";
    }
    for (const button of document.querySelectorAll<HTMLButtonElement>(".markdown-load-retry")) {
      button.hidden = status !== "failed";
      button.disabled = status === "loading";
      button.textContent = attempt >= maximumRetries ? "刷新后重试格式加载" : "重试格式加载";
    }
  }
  if (typeof window !== "undefined" && typeof CustomEvent === "function") {
    window.dispatchEvent(new CustomEvent(stateEvent, { detail: { status } }));
  }
}

function loadRenderer({ retry = false }: { retry?: boolean } = {}): Promise<MarkdownRendererInstance | null> {
  if (renderer) return Promise.resolve(renderer);
  if (loading) return loading;
  if (status === "failed" && !retry) return Promise.resolve(null);
  if (retry && attempt >= maximumRetries) return Promise.resolve(null);
  if (retry) attempt++;
  status = "loading";
  updateFallbackStatus();
  // npm 精确版本 marked@18.1.1 与 dompurify@3.4.17 已随模块图直接就绪，保持原异步预热契约与事件派发。
  loading = Promise.resolve()
    .then(() => {
      renderer = getSharedDefaultMarkdownRenderer();
      status = "ready";
      updateFallbackStatus();
      if (typeof window !== "undefined" && typeof Event === "function") {
        window.dispatchEvent(new Event("elves-markdown-ready"));
      }
      return renderer;
    })
    .catch(() => {
      status = "failed";
      updateFallbackStatus();
      return null;
    })
    .finally(() => {
      loading = null;
    });
  return loading;
}

export function isMarkdownRendererReady(): boolean {
  return !!renderer;
}

// 用户要求消除冷启动“先渲染纯文本占位再瞬间重绘正式 Markdown”的闪烁：
// 鉴权进入工作区及发起首屏历史请求时并行预热渲染器（不阻塞登录与 /api/session），
// 首次历史页极快返回时最多短等 80ms 汇合，超时或失败自动降级原纯文本占位。
export function warmMarkdownRenderer(): Promise<MarkdownRendererInstance | null> {
  return loadRenderer();
}

export async function waitForMarkdownRenderer(timeoutMs = 80): Promise<boolean> {
  if (renderer) return true;
  if (status === "failed") return false;
  const pending = loadRenderer();
  if (!(timeoutMs > 0)) return Boolean(await pending);
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      pending.then(loaded => Boolean(loaded)),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export function getSharedMarkdownRenderer(deps?: CreateMarkdownRendererDeps): MarkdownRendererInstance {
  return deps ? createMarkdownRenderer(deps) : ensureSyncRenderer();
}

export function markdown(text: unknown, remoteImages: readonly RemoteImageAssetLike[] = [], options: MarkdownRenderOptions = {}): string {
  const activeRenderer = ensureSyncRenderer();
  if (activeRenderer) return activeRenderer.markdown(text, remoteImages, options);
  const source = String(text ?? "");
  if (!source) return "";
  void loadRenderer();
  const plain = options.userMessage ? source : source.replace(/\uE200[^\uE201]*\uE201/g, "");
  if (options.inline) return escapeHtml(plain);
  const message = status === "failed" ? "格式加载失败，正文仍可阅读" : "正在加载正文格式…";
  const retryLabel = attempt >= maximumRetries ? "刷新后重试格式加载" : "重试格式加载";
  return (
    `<div class="markdown-plain-text">${escapeHtml(plain)}</div>` +
    `<div class="markdown-deferred"><span class="markdown-deferred-status">${message}</span>` +
    `<button class="ui-button ui-button--text ui-button--sm ui-button--compact markdown-load-retry text-button" type="button"${status === "failed" ? "" : " hidden"}>${retryLabel}</button></div>`
  );
}

export function markdownBlocks(
  text: unknown,
  remoteImages: readonly RemoteImageAssetLike[] = [],
  options: MarkdownRenderOptions = {},
): MarkdownBlocksPlan | null {
  const activeRenderer = ensureSyncRenderer();
  if (activeRenderer?.markdownBlocks) return activeRenderer.markdownBlocks(text, remoteImages, options);
  void loadRenderer();
  return null;
}

// 用户确认采用 Codex App 原版 L1 链接流式防跳变策略（D5=L1）并同步补齐未闭合 ** / ~~ / 裸路径行号护栏：
// 1. 仅在流式渲染展示层调用，绝不修改 turns / live-store 中的真实原始文本；
// 2. 未闭合的 [标签](URL... 与 ![alt](... 在 ) 到达前暂隐，消除 GFM 半截蓝链暴涨、renderPaths 重影与长路径坍缩；
// 3. 裸本地文件路径尾部不完整的 : / # / #L 在数字到达前暂隐，消除行号微闪；
// 4. 最后一行未闭合的 ** / ~~ 在已有非空白正文时临时补全，避免流式期间裸露星号。
// 5. 用户要求（2026-12-26）：行内代码和表格写完前就按写完后的样子显示，不先露出反引号和竖线；
//    最后一行未闭合的行内代码补上结尾，写到一半的表头和分隔行补成完整的分隔行；
// 6. 阶段 1 返工（F6）：最后一行只有 -、*、+、_ 和空格且还没有字时先不解析不显示，
//    防止列表后空一行写 --- 时先露出单个 - 被误判成空列表项而把紧列表错转成松散列表。
const STREAM_TRAILING_IMAGE_RE = /(^|\n)[^\S\n]*!\[[^\]\n]*(?:\](?:\([^)\n]*)?)?\s*$/u;
const STREAM_INCOMPLETE_CITATION_RE = /\uE200[^\uE201]*$/u;
const STREAM_TRAIL_LINE_SUFFIX_RE = /((?:file:\/\/\/|\/?[a-z]:[\\/]|\.{1,2}[\\/]|\/)?[\p{L}\p{N}_.@+~-]+(?:[\\/][\p{L}\p{N}_.@+~-]+)*)(:|#L?)$/iu;
const STREAM_PUNCT_OR_SYM_RE = /[\p{P}\p{S}]/u;
const STREAM_CJK_NON_PUNCT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC\u3005-\u3007\uFF66-\uFF9F]/u;
// 排除顿号、逗号、句号、分号、闭合引号/括号等绝不作为加粗开头的字符，防止“如 **、~~ 等符号”在流式态被误补成加粗。
const STREAM_NON_OPEN_AFTER_DELIM_RE = /[、，。；：！？,.;!?/\\\]\)>}”’」』】）》]/u;
const STREAM_ASCII_IDENT_RE = /[A-Za-z0-9_]/;
const STREAM_URL_PREFIX_RE = /^https?:\/\/[^\s<>\])"'，。！？；：、（）【】「」『』《》]+/iu;

interface OpenFenceMarker {
  readonly marker: string;
  readonly length: number;
}

function advanceFenceState(openFence: OpenFenceMarker | null, trimmedLine: string): OpenFenceMarker | null {
  const match = trimmedLine.match(/^(`{3,}|~{3,})(.*)$/u);
  if (!match) return openFence;
  const marker = match[1]![0]!;
  const length = match[1]!.length;
  const info = match[2] ?? "";
  if (!openFence) {
    if (marker === "`" && info.includes("`")) return null;
    return { marker, length };
  }
  if (openFence.marker === marker && length >= openFence.length && !info.trim()) return null;
  return openFence;
}

function advanceInlineCode(line: string, start: number, openLength: number | null): { end: number; openLength: number | null } {
  let end = start + 1;
  while (line[end] === "`") end++;
  const len = end - start;
  if (openLength != null) return { end, openLength: len === openLength ? null : openLength };
  return { end, openLength: len };
}

function scanCodeState(text: string): {
  openFence: OpenFenceMarker | null;
  inlineLength: number | null;
  /** 未闭合的行内代码从全文第几个字符开始；没有时为 -1 */
  inlineOpenAt: number;
  lastLineInitialInlineLength: number | null;
} {
  let openFence: OpenFenceMarker | null = null;
  let inlineLength: number | null = null;
  let inlineOpenAt = -1;
  let lineStart = 0;
  let lastLineInitialInlineLength: number | null = null;
  const lines = text.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx] ?? "";
    const wasFenced = openFence != null;
    openFence = advanceFenceState(openFence, rawLine.trimStart());
    // 行内代码跨度不得跨越空行（段落分隔）或进入围栏代码块，避免前序孤立反引号拖死后续段落的流式稳定器。
    if ((!wasFenced && openFence != null) || (openFence == null && !rawLine.trim())) {
      inlineLength = null;
    }
    if (idx === lines.length - 1) lastLineInitialInlineLength = inlineLength;
    if (!wasFenced && openFence == null) {
      let i = rawLine.indexOf("`");
      while (i >= 0) {
        if (inlineLength == null && isEscapedAt(rawLine, i)) {
          i = rawLine.indexOf("`", i + 1);
          continue;
        }
        if (inlineLength == null) inlineOpenAt = lineStart + i;
        const next = advanceInlineCode(rawLine, i, inlineLength);
        inlineLength = next.openLength;
        i = rawLine.indexOf("`", next.end);
      }
    }
    lineStart += rawLine.length + 1;
  }
  return { openFence, inlineLength, inlineOpenAt: inlineLength == null ? -1 : inlineOpenAt, lastLineInitialInlineLength };
}

function isEscapedAt(str: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && str[i] === "\\"; i--) slashes++;
  return slashes % 2 === 1;
}

/** lineStart 是某一行的开头；返回它上面那一行，没有时内容为空。 */
function lineAbove(text: string, lineStart: number): { readonly start: number; readonly line: string } {
  if (!lineStart) return { start: 0, line: "" };
  const start = lineStart > 1 ? text.lastIndexOf("\n", lineStart - 2) + 1 : 0;
  return { start, line: text.slice(start, lineStart - 1) };
}

/** 最后一行是不是缩进代码块。缩进 4 格以上的行，往上先遇到列表项就是列表的下级内容，先遇到顶格的普通文字才是代码块。 */
function isIndentedCodeTail(text: string): boolean {
  let start = text.lastIndexOf("\n") + 1;
  if (!/^(?: {4}|\t)/u.test(text.slice(start))) return false;
  while (start > 0) {
    const above = lineAbove(text, start);
    if (/^\s*(?:[-+*]|\d{1,9}[.)])\s/u.test(above.line)) return false;
    if (/^\S/u.test(above.line)) return true;
    start = above.start;
  }
  return true;
}

function findMatchingDelim(str: string, start: number, openCh: string, closeCh: string): number {
  let depth = 0;
  let inlineLength: number | null = null;
  let quote: string | null = null;
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (openCh === "[" && ch === "`") {
      const next = advanceInlineCode(str, i, inlineLength);
      inlineLength = next.openLength;
      i = next.end - 1;
      continue;
    }
    if (inlineLength != null) continue;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (quote != null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (openCh === "(" && (ch === "<" || ch === '"' || ch === "'") && (i === start + 1 || /\s/u.test(str[i - 1] || ""))) {
      quote = ch === "<" ? ">" : ch;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh && --depth === 0) return i;
  }
  return -1;
}

function trimUnclosedLinkTail(text: string, initialInlineLength: number | null = null): string {
  const lineStart = text.lastIndexOf("\n") + 1;
  const line = text.slice(lineStart);
  if (!line.includes("[")) return text;
  const taskPrefix = line.match(/^\s*(?:[-+*]|\d+[.)])\s+/u)?.[0] || null;
  let inlineLength = initialInlineLength;
  let tickPos = line.indexOf("`");
  for (let i = line.indexOf("["); i >= 0; i = line.indexOf("[", i + 1)) {
    while (tickPos >= 0 && tickPos < i) {
      if (inlineLength == null && isEscapedAt(line, tickPos)) {
        tickPos = line.indexOf("`", tickPos + 1);
        continue;
      }
      const next = advanceInlineCode(line, tickPos, inlineLength);
      inlineLength = next.openLength;
      tickPos = line.indexOf("`", next.end);
    }
    if (inlineLength != null || isEscapedAt(line, i)) continue;
    const isImage = i > 0 && line[i - 1] === "!" && !isEscapedAt(line, i - 1);
    const cutStart = isImage ? i - 1 : i;
    const closeBracket = findMatchingDelim(line, i, "[", "]");
    // 放行任务列表勾选框 `- [ ]` / `- [x]`
    if (!isImage && closeBracket >= 0 && taskPrefix && i === taskPrefix.length && /^\[[ xX]\]$/u.test(line.slice(i, closeBracket + 1))) {
      i = closeBracket;
      continue;
    }
    // 参考 Codex App vNuC：未闭合 `[`、行内未闭合图片 `![...`，以及紧贴流式末尾的 `]` 均暂隐，
    // 防止 `[标签]` 在下一帧收到 `(` 时从 2 行闪退回 1 行再重现；紧跟 ASCII 标识符后的数组下标（如 `JSON[0]`）直接放行。
    if (closeBracket < 0) {
      return text.slice(0, lineStart + cutStart);
    }
    const isSubscriptAtTail = !isImage && closeBracket === line.length - 1 && i > 0 && /[A-Za-z0-9_$)]/.test(line[i - 1] || "");
    if (closeBracket === line.length - 1 && !isSubscriptAtTail) {
      return text.slice(0, lineStart + cutStart);
    }
    const follow = line[closeBracket + 1];
    if (follow === "(" || follow === "[") {
      const closeTarget = findMatchingDelim(line, closeBracket + 1, follow, follow === "(" ? ")" : "]");
      if (closeTarget < 0) return text.slice(0, lineStart + cutStart);
      i = closeTarget;
    } else {
      i = closeBracket;
    }
  }
  return text;
}

function trimTrailingIncompletePathLineSuffix(text: string): string {
  const lineStart = text.lastIndexOf("\n") + 1;
  const line = text.slice(lineStart);
  const match = line.match(STREAM_TRAIL_LINE_SUFFIX_RE);
  if (!match) return text;
  const matchIndex = match.index ?? 0;
  // 排除 https://example.com/foo/bar.js: 等网络 URL 尾部被误当作相对路径截断。
  if (matchIndex > 0 && /[\p{L}\p{N}_@:/\\.-]/u.test(line[matchIndex - 1] || "")) return text;
  const candidate = match[1] ?? "";
  if (!localFileReference(candidate, false, false)) return text;
  return text.slice(0, text.length - (match[2]?.length ?? 0));
}

const STREAM_C_POINTER_TYPE_RE =
  /(?:^|[\s(,;:[{：:])(?:(?:void|char|short|int|long|float|double|signed|unsigned|bool|_Bool|const|volatile|restrict|static|extern|auto|struct|union|enum|class|typename|size_t|ssize_t|ptrdiff_t|intptr_t|uintptr_t|u?int(?:8|16|32|64)_t|wchar_t|char(?:8|16|32)_t|FILE|HANDLE|PVOID|LPVOID|T)|[a-z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*|[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+)\s+$/u;
const STREAM_CODE_POINTER_TAIL_RE = /^[A-Za-z_][A-Za-z0-9_]*\s*(?:=|;|,|\)|\]|\+\+|--|->|\.)/u;

function isInsideFunctionCallParens(line: string, pos: number): boolean {
  let depth = 0;
  for (let i = pos - 1; i >= 0; i--) {
    const ch = line[i];
    if (ch === ")") depth++;
    else if (ch === "(") {
      if (depth === 0) {
        return i > 0 && /[A-Za-z0-9_.\])]/.test(line[i - 1] || "");
      }
      depth--;
    }
  }
  return false;
}

function isPureAsciiParenExponentBase(line: string, closeParenPos: number): boolean {
  let depth = 0;
  for (let i = closeParenPos; i >= 0; i--) {
    const ch = line[i];
    if (ch === ")") depth++;
    else if (ch === "(" && --depth === 0) {
      const inner = line.slice(i + 1, closeParenPos);
      return inner.length > 0 && !STREAM_CJK_NON_PUNCT_RE.test(inner);
    }
  }
  return false;
}

function isStreamDelimiterLeftFlanking(prevChar: string, nextChar: string, line: string, openPos: number, delim: string): boolean {
  if (!nextChar || /\s/u.test(nextChar)) return false;
  const delimLen = delim.length;
  const afterRest = line.slice(openPos + delimLen);
  const beforeSlice = line.slice(0, openPos);
  // 排除 Glob 路径（src/**/*.ts、**/*.js、assets/**/media.js）、数学幂（10**6、a**2、2**(n)、x**(a+b)**2）、
  // 函数参数解包（fn(**args)、fn(a, **k)、**kwargs_extra）、C/C++ 二级指针（int **ptr = NULL;）
  // 以及纯文字符号列举（如 **、~~ 等符号）与近似数值区间（约 ~~100）。
  if (prevChar === "/" || prevChar === "\\" || STREAM_NON_OPEN_AFTER_DELIM_RE.test(nextChar)) return false;
  if (prevChar && STREAM_ASCII_IDENT_RE.test(prevChar)) return false;
  if (prevChar === "(" && STREAM_ASCII_IDENT_RE.test(nextChar)) return false;
  if (delim === "**") {
    if (prevChar === ")" && /^[A-Za-z0-9_(]/.test(nextChar) && isPureAsciiParenExponentBase(line, openPos - 1)) return false;
    if (/^[A-Za-z_]/.test(afterRest) && isInsideFunctionCallParens(line, openPos)) return false;
    if (/^(?:kwargs|args)(?:_[A-Za-z0-9_]*)?\b/iu.test(afterRest)) return false;
    if (/^[A-Za-z_]/.test(afterRest) && (STREAM_C_POINTER_TYPE_RE.test(beforeSlice) || STREAM_CODE_POINTER_TAIL_RE.test(afterRest))) {
      return false;
    }
  } else if (delim === "~~") {
    if (/^\d[\d.,%\s~-]*$/u.test(afterRest.trim())) return false;
  }
  const nextIsPunct = STREAM_PUNCT_OR_SYM_RE.test(nextChar);
  if (!nextIsPunct) return true;
  return !prevChar || /\s/u.test(prevChar) || STREAM_PUNCT_OR_SYM_RE.test(prevChar) || STREAM_CJK_NON_PUNCT_RE.test(prevChar);
}

function isStreamDelimiterRightFlanking(prevChar: string, nextChar: string): boolean {
  if (!prevChar || /\s/u.test(prevChar)) return false;
  const prevIsPunct = STREAM_PUNCT_OR_SYM_RE.test(prevChar);
  if (!prevIsPunct) return true;
  return !nextChar || /\s/u.test(nextChar) || STREAM_PUNCT_OR_SYM_RE.test(nextChar) || STREAM_CJK_NON_PUNCT_RE.test(nextChar);
}

function countStandaloneSingleStars(segment: string): number {
  let count = 0;
  let inlineLength: number | null = null;
  for (let i = 0; i < segment.length; i++) {
    if (segment[i] === "`") {
      if (inlineLength == null && isEscapedAt(segment, i)) continue;
      const next = advanceInlineCode(segment, i, inlineLength);
      inlineLength = next.openLength;
      i = next.end - 1;
      continue;
    }
    if (inlineLength != null) continue;
    if (segment[i] === "*" && !isEscapedAt(segment, i) && (segment[i - 1] !== "*" || isEscapedAt(segment, i - 1)) && segment[i + 1] !== "*") {
      count++;
    }
  }
  return count;
}

function stepLineInlineCode(line: string, index: number, inlineLength: number | null): { readonly nextIndex: number; readonly inlineLength: number | null } {
  if (inlineLength == null && isEscapedAt(line, index)) {
    return { nextIndex: index, inlineLength };
  }
  const next = advanceInlineCode(line, index, inlineLength);
  return { nextIndex: next.end - 1, inlineLength: next.openLength };
}

function autoCloseLineDelimiter(text: string, delim: string, initialInlineLength: number | null = null): string {
  const lineStart = text.lastIndexOf("\n") + 1;
  const line = text.slice(lineStart);
  if (!line.includes(delim)) return text;
  const ch0 = delim[0]!;
  let inlineLength = initialInlineLength;
  let openAt = -1;
  let multipleUnclosed = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "`") {
      const stepped = stepLineInlineCode(line, i, inlineLength);
      inlineLength = stepped.inlineLength;
      i = stepped.nextIndex;
      continue;
    }
    if (inlineLength != null) continue;
    // 跳过 Markdown 链接目标 ](...) 与裸 URL，防止 https://example.com/** 触发错误补全。
    if (line[i] === "]" && line[i + 1] === "(") {
      const closeParen = findMatchingDelim(line, i + 1, "(", ")");
      if (closeParen >= 0) {
        i = closeParen;
        continue;
      }
    }
    if ((line[i] === "h" || line[i] === "H") && STREAM_URL_PREFIX_RE.test(line.slice(i))) {
      const urlMatch = line.slice(i).match(STREAM_URL_PREFIX_RE);
      if (urlMatch) {
        let skipLen = urlMatch[0].length;
        if (openAt >= 0) {
          // 已打开 ** / ~~ 时，允许在裸 URL 内部/末尾识别合法闭合定界符（如 **https://example.com/**），
          // 防止把闭合定界符连同 URL 吞掉导致行尾多补重复定界符。
          for (let j = 0; j + delim.length <= urlMatch[0].length; j++) {
            const abs = i + j;
            if (
              line.startsWith(delim, abs) &&
              !isEscapedAt(line, abs) &&
              (line[abs - 1] !== ch0 || isEscapedAt(line, abs - 1)) &&
              line[abs + delim.length] !== ch0
            ) {
              const prevC = abs > 0 ? (line[abs - 1] ?? "") : "";
              const nextC = abs + delim.length < line.length ? (line[abs + delim.length] ?? "") : "";
              if (isStreamDelimiterRightFlanking(prevC, nextC)) {
                skipLen = j;
                break;
              }
            }
          }
        }
        if (skipLen > 0) {
          i += skipLen - 1;
          continue;
        }
      }
    }
    if (line.startsWith(delim, i) && !isEscapedAt(line, i) && (line[i - 1] !== ch0 || isEscapedAt(line, i - 1)) && line[i + delim.length] !== ch0) {
      const prevChar = i > 0 ? (line[i - 1] ?? "") : "";
      const nextChar = i + delim.length < line.length ? (line[i + delim.length] ?? "") : "";
      const canClose = openAt >= 0 && isStreamDelimiterRightFlanking(prevChar, nextChar);
      const canOpen = isStreamDelimiterLeftFlanking(prevChar, nextChar, line, i, delim);
      if (canClose) {
        openAt = -1;
        multipleUnclosed = false;
      } else if (canOpen) {
        // 同行连续出现多个未闭合左定界符（如“常见指针 **p、**q”）时放弃自动补全，防止错配跳变。
        if (openAt >= 0) multipleUnclosed = true;
        else openAt = i;
      }
      i += delim.length - 1;
    }
  }
  if (openAt < 0 || multipleUnclosed || inlineLength != null) return text;
  const tail = line.slice(openAt + delim.length);
  if (!tail.length || /^\s/u.test(tail)) return text;
  const trimmed = text.trimEnd();
  // 末尾已有 *** 时不再额外拼接 **（防止生成 ***** 破坏三重强调或分隔线）。
  if (delim === "**" && trimmed.endsWith("***")) return text;
  const singleStarCount = delim === "**" ? countStandaloneSingleStars(tail) : 0;
  // 仅当末尾单 * 紧邻非空白且开 ** 之后独立单 * 数量为奇数（说明是半个闭合 **，而非内部 *斜体* 的闭合星号）时补单 *。
  const canMergeHalfStar =
    delim === "**" &&
    trimmed.length >= 2 &&
    trimmed.endsWith("*") &&
    (!trimmed.endsWith("**") || isEscapedAt(trimmed, trimmed.length - 2)) &&
    !/\s/u.test(trimmed[trimmed.length - 2] || "") &&
    !isEscapedAt(trimmed, trimmed.length - 1) &&
    singleStarCount % 2 === 1;
  // 若尾段内部存在未闭合的独立单 *（如“这里有 **ptr 和 *r”）且非末尾半星，禁止强行补 ** 以防错配出 *<em>...</em>*。
  if (delim === "**" && !canMergeHalfStar && singleStarCount % 2 === 1) return text;
  const canMergeHalfTilde =
    delim === "~~" &&
    trimmed.length >= 2 &&
    trimmed.endsWith("~") &&
    (!trimmed.endsWith("~~") || isEscapedAt(trimmed, trimmed.length - 2)) &&
    !/\s/u.test(trimmed[trimmed.length - 2] || "") &&
    !isEscapedAt(trimmed, trimmed.length - 1);
  const suffix = canMergeHalfStar ? "*" : canMergeHalfTilde ? "~" : delim;
  return `${trimmed}${suffix}${text.slice(trimmed.length)}`;
}

/**
 * 最后一行写到一半的行内代码：反引号后面还没有内容时先不显示，有内容后补上结尾的反引号，写完前后一个样子。
 * 单个反引号后面紧跟空格，多半不是代码（“按 ` 键”），原样显示。
 */
function closeStreamingInlineCode(text: string, openAt: number, openLength: number): string {
  const body = text.slice(openAt + openLength);
  if (!body.trim()) return text.slice(0, openAt);
  if (openLength === 1 && /^\s/u.test(body)) return text;
  const closing = body.length - body.replace(/`+$/u, "").length;
  // 结尾的反引号只到了一部分时补齐剩下的；比开头多就闭合不了，原样显示。
  return closing > openLength ? text : text + "`".repeat(openLength - closing);
}

const STREAM_TABLE_ROW_RE = /^ *\|/u;
const STREAM_TABLE_HEADER_RE = /^ *\|(?:\s|$)/u;
const STREAM_TABLE_DELIMITER_PART_RE = /^ *\|?[\s:|-]*$/u;

/** 和 marked 的 splitCells 数法相同：转义的竖线不分格，首尾的空格子不算。 */
function splitStreamingTableCells(line: string): string[] {
  const cells: string[] = [];
  let start = 0;
  for (let i = line.indexOf("|"); i >= 0; i = line.indexOf("|", i + 1)) {
    if (isEscapedAt(line, i)) continue;
    cells.push(line.slice(start, i).trim());
    start = i + 1;
  }
  cells.push(line.slice(start).trim());
  if (!cells[0]) cells.shift();
  if (cells.length && !cells[cells.length - 1]) cells.pop();
  return cells;
}

/**
 * 表头或分隔行写到一半时，补一行列数相同的分隔行，从第一个字起就按表格显示；还没有字的一行先不显示，免得先出现一条扁的空行。
 * 只处理以竖线开头的行；竖线后面没有空格的（“|x| 表示…”）要等第二行出现短横线才算表格。
 */
function completeStreamingTableHead(text: string): string {
  const lineStart = text.lastIndexOf("\n") + 1;
  const line = text.slice(lineStart);
  const above = lineAbove(text, lineStart);
  if (!STREAM_TABLE_ROW_RE.test(above.line)) {
    if (!STREAM_TABLE_HEADER_RE.test(line)) return text;
    const columns = splitStreamingTableCells(line).length;
    return columns ? `${text}\n${line.match(/^ */u)![0]}|${" --- |".repeat(columns)}` : text.slice(0, lineStart);
  }
  if (STREAM_TABLE_ROW_RE.test(lineAbove(text, above.start).line)) return /^ *\|\s*$/u.test(line) ? text.slice(0, lineStart) : text;
  if (!STREAM_TABLE_DELIMITER_PART_RE.test(line)) return text;
  if (!STREAM_TABLE_HEADER_RE.test(above.line) && !line.includes("-")) return text;
  const columns = splitStreamingTableCells(above.line).length;
  const typed = splitStreamingTableCells(line);
  if (!columns || typed.length > columns) return text;
  const cells = Array.from({ length: columns }, (_, i) => (/^:?-+:?$/u.test(typed[i] ?? "") ? typed[i] : "---"));
  return `${text.slice(0, lineStart)}${above.line.match(/^ */u)![0]}| ${cells.join(" | ")} |`;
}

const GOAL_SENTINEL_RE = /<!--\s*GOAL_(?:COMPLETE|CANCELLED)\s*-->/g;
const GOAL_SENTINEL_WORDS = ["GOAL_COMPLETE", "GOAL_CANCELLED"];

function isPartialGoalSentinelTail(rest: string): boolean {
  const s = rest.trimEnd();
  if (!s.startsWith("<!")) return false;
  if ("<!--".startsWith(s)) return true;
  if (!s.startsWith("<!--")) return false;
  const afterOpen = s.slice(4).replace(/^\s+/u, "");
  if (!afterOpen) return true;
  for (const word of GOAL_SENTINEL_WORDS) {
    if (word.startsWith(afterOpen)) return true;
    if (afterOpen.startsWith(word)) {
      const afterWord = afterOpen.slice(word.length).replace(/^\s+/u, "");
      if (!afterWord || "-->".startsWith(afterWord)) return true;
    }
  }
  return false;
}

// 用户要求（2026-12-09）：Antigravity 原生 /goal 的 <!-- GOAL_COMPLETE --> / <!-- GOAL_CANCELLED -->
// 在正文展示层剥离且流式吐字期间暂隐半截尾部，防止闪现裸注释；仅扫描围栏/缩进代码块与行内代码之外的正文，
// 且仅在实际剥离或暂隐目标哨兵时裁剪尾部空行，绝不误改普通正文或示例代码。
export function stripGoalSentinelForDisplay(text: unknown, { streaming = false }: { streaming?: boolean } = {}): string {
  const source = String(text ?? "");
  if (!source || !source.includes("<!")) return source;
  const lines = source.split("\n");
  let openFence: OpenFenceMarker | null = null;
  let inlineLength: number | null = null;
  let strippedAny = false;
  const out: string[] = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx] ?? "";
    const wasFenced = openFence != null;
    openFence = advanceFenceState(openFence, rawLine.trimStart());
    if ((!wasFenced && openFence != null) || (openFence == null && !rawLine.trim())) {
      inlineLength = null;
    }
    if (wasFenced || openFence != null || (inlineLength == null && /^(?: {4}|\t)/u.test(rawLine))) {
      out.push(rawLine);
      continue;
    }
    let cleaned = "";
    let cursor = 0;
    let i = 0;
    let removedAny = false;
    while (i < rawLine.length) {
      if (rawLine[i] === "`") {
        if (inlineLength == null && isEscapedAt(rawLine, i)) {
          i++;
          continue;
        }
        const next = advanceInlineCode(rawLine, i, inlineLength);
        inlineLength = next.openLength;
        i = next.end;
        continue;
      }
      if (inlineLength == null && rawLine[i] === "<" && rawLine[i + 1] === "!") {
        const rest = rawLine.slice(i);
        GOAL_SENTINEL_RE.lastIndex = 0;
        const m = GOAL_SENTINEL_RE.exec(rest);
        if (m && m.index === 0) {
          cleaned += rawLine.slice(cursor, i);
          i += m[0].length;
          cursor = i;
          removedAny = true;
          strippedAny = true;
          continue;
        }
        if (streaming && idx === lines.length - 1 && isPartialGoalSentinelTail(rest)) {
          cleaned += rawLine.slice(cursor, i);
          cursor = rawLine.length;
          removedAny = true;
          strippedAny = true;
          break;
        }
      }
      i++;
    }
    cleaned += rawLine.slice(cursor);
    if (removedAny && !cleaned.trim()) continue;
    out.push(removedAny ? cleaned.trimEnd() : cleaned);
  }
  if (!strippedAny) return source;
  return out.join("\n").replace(/\n+$/u, "");
}

const STREAM_TRAILING_MARKER_ONLY_LINE_RE = /^[ \t]*[-*+_][-*+_ \t]*$/u;

/**
 * 最后一行只有 -、*、+、_ 和空格且还没有文字时先不解析不显示（阶段 1 返工 F6，与 1-13 同源）：
 * 既避免列表项或强调符号刚露头时闪现空圆点/裸标点，也防止列表后空一行写 --- 时单个 - 被误判成空列表项导致紧列表错转松散。
 */
function trimTrailingMarkerOnlyLine(text: string): string {
  const lineStart = text.lastIndexOf("\n") + 1;
  const line = text.slice(lineStart);
  return STREAM_TRAILING_MARKER_ONLY_LINE_RE.test(line) ? text.slice(0, lineStart) : text;
}

function countUnescapedDelimiterOutsideCode(segment: string, delim: "**" | "~~"): number {
  let inlineLength: number | null = null;
  let count = 0;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === "`") {
      const stepped = stepLineInlineCode(segment, i, inlineLength);
      inlineLength = stepped.inlineLength;
      i = stepped.nextIndex;
      continue;
    }
    if (inlineLength != null) continue;
    if (segment.startsWith(delim, i) && !isEscapedAt(segment, i)) {
      count += 1;
      i += delim.length - 1;
    }
  }
  return count;
}

/**
 * UI-043：裁剪表格行末尾未转义管道符后的纯强调/删除线定界符（如 `| **`、`| **L1** | **`、`| L1 | ~~`），
 * 必须在 `autoCloseLineDelimiter` 与 `completeStreamingTableHead` 之前执行：
 * - 防止误裁 `autoCloseLineDelimiter` 刚补齐的闭合符或原文已闭合的 `**注意：**`（标点/空格后裁剪分支按非代码定界符奇数配对判定）；
 * - 防止表头首格 `| **` 先补分隔行逃逸导致单元格闪现裸 `**`；
 * - 裁后仅剩 `^ *\|\s*$` 时整行暂隐，且忽略行内代码内部与转义竖线 `\|`。
 */
function trimTrailingTableCellDelimiter(text: string): string {
  const lineStart = text.lastIndexOf("\n") + 1;
  const line = text.slice(lineStart);
  const above = lineAbove(text, lineStart);
  const inTable = STREAM_TABLE_ROW_RE.test(above.line) ? STREAM_TABLE_ROW_RE.test(line) : STREAM_TABLE_HEADER_RE.test(line);
  if (!inTable) return text;

  let inlineLength: number | null = null;
  let lastPipe = -1;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "`") {
      const stepped = stepLineInlineCode(line, i, inlineLength);
      inlineLength = stepped.inlineLength;
      i = stepped.nextIndex;
      continue;
    }
    if (inlineLength != null) continue;
    if (ch === "|" && !isEscapedAt(line, i)) lastPipe = i;
  }
  if (inlineLength != null || lastPipe < 0) return text;
  const afterPipe = line.slice(lastPipe + 1);
  if (/^[ \t]*[*~_]+[ \t]*$/u.test(afterPipe)) {
    const trimmedLine = `${line.slice(0, lastPipe + 1)} `;
    if (/^ *\|\s*$/u.test(trimmedLine)) return text.slice(0, lineStart);
    return `${text.slice(0, lineStart)}${trimmedLine}`;
  }
  // 单元格内已有前序文字后，空白或中文标点紧跟刚起头且非代码计数为奇数（未配对）的 `**` / `~~` 时暂隐，绝不误裁偶数闭合符
  const trailingOpenMatch = /([ \t\u3000：:（(【「『])(\*\*|~~)[ \t]*$/u.exec(afterPipe);
  if (trailingOpenMatch) {
    const marker = trailingOpenMatch[2] as "**" | "~~";
    if (countUnescapedDelimiterOutsideCode(afterPipe, marker) % 2 === 1) {
      const cutLen = trailingOpenMatch[0].length - trailingOpenMatch[1]!.length;
      return text.slice(0, text.length - cutLen);
    }
  }
  return text;
}

/**
 * UI-043：检测未经 `stabilizeStreamingMarkdown` 补反引号的原始尾部片段是否在最后一行存在未闭合行内反引号；
 * 若存在且会被 `closeStreamingInlineCode` 临时补齐，则返回其 CommonMark 归一化代码文本，
 * 供渲染器仅对这一个活跃尾 `codespan` 挂起隐式文件链接升级，消除 `.js -> .jso -> .json` 的 `<code> <-> <a>` 乒乓。
 */
export function extractUnclosedTailInlineCode(rawText: unknown): string | null {
  const source = stripGoalSentinelForDisplay(rawText, { streaming: true });
  if (!source) return null;
  const cleaned = source.replace(STREAM_INCOMPLETE_CITATION_RE, "");
  if (!cleaned) return null;
  const state = scanCodeState(cleaned);
  if (state.openFence != null || state.inlineLength == null || state.lastLineInitialInlineLength != null) return null;
  if (state.inlineOpenAt < 0 || isIndentedCodeTail(cleaned)) return null;

  // 若未闭合反引号之前存在未闭合链接 `[`，trimUnclosedLinkTail 会把整个尾段裁掉，此时不应挂起前序已闭合的 codespan
  const prefixBeforeOpen = cleaned.slice(0, state.inlineOpenAt);
  if (trimUnclosedLinkTail(prefixBeforeOpen, state.lastLineInitialInlineLength).length < state.inlineOpenAt) {
    return null;
  }

  const trimmed = trimTrailingIncompletePathLineSuffix(cleaned);
  const body = trimmed.slice(state.inlineOpenAt + state.inlineLength);
  if (!body.trim()) return null;
  if (state.inlineLength === 1 && /^\s/u.test(body)) return null;
  const closing = body.length - body.replace(/`+$/u, "").length;
  if (closing > state.inlineLength) return null;

  let codeText = closing > 0 ? body.slice(0, body.length - closing) : body;
  if (codeText.length >= 2 && codeText.startsWith(" ") && codeText.endsWith(" ") && /[^ ]/u.test(codeText)) {
    codeText = codeText.slice(1, -1);
  }
  return codeText || null;
}

export function stabilizeStreamingMarkdown(text: unknown): string {
  const source = stripGoalSentinelForDisplay(text, { streaming: true });
  if (!source) return "";
  let out = source.replace(STREAM_INCOMPLETE_CITATION_RE, "");
  if (!out) return "";
  const state = scanCodeState(out);
  // 围栏代码块、跨行未闭合行内代码或缩进代码块内原样透传，绝不篡改代码内容。
  if (state.openFence != null || (state.inlineLength != null && state.lastLineInitialInlineLength != null)) return out;
  if (isIndentedCodeTail(out)) return out;
  // 先去掉写到一半的行号（`src/app.ts:`）再补反引号，否则已经变成文件链接的路径会退回普通代码再变回来。
  if (state.inlineLength != null) out = closeStreamingInlineCode(trimTrailingIncompletePathLineSuffix(out), state.inlineOpenAt, state.inlineLength);
  if (out.includes("![")) out = out.replace(STREAM_TRAILING_IMAGE_RE, (_m, lead: string) => lead);
  out = trimUnclosedLinkTail(out, state.lastLineInitialInlineLength);
  out = trimTrailingIncompletePathLineSuffix(out);
  out = trimTrailingTableCellDelimiter(out);
  out = autoCloseLineDelimiter(out, "**", state.lastLineInitialInlineLength);
  out = autoCloseLineDelimiter(out, "~~", state.lastLineInitialInlineLength);
  out = completeStreamingTableHead(out);
  return trimTrailingMarkerOnlyLine(out);
}

export function renderMermaidBlocks(
  node: HTMLElement,
  onRender?: () => void,
  withLayout?: (change: () => void, options?: { allowShrinkAbsorb?: boolean }) => void,
  onPreview?: ((trigger: HTMLElement, image: HTMLImageElement) => void) | null,
): void {
  ensureSyncRenderer().renderMermaidBlocks(node, onRender, withLayout, onPreview);
}
export function releaseMermaidBlocks(node: HTMLElement): void {
  ensureSyncRenderer().releaseMermaidBlocks(node);
}

const anchorIgnored = "[hidden],button,textarea,input,.code-header,.markdown-deferred,.transcript-checking-notice";
const anchorCharacters = (value: unknown) => [...String(value).matchAll(/[\p{L}\p{N}]/gu)];
const anchorText = (value: unknown) => String(value).replace(/[^\p{L}\p{N}]/gu, "");

export interface ReadingAnchor {
  readonly node?: Text;
  readonly offset?: number;
  readonly scope: Element;
  readonly top?: number;
  readonly before?: string;
  readonly after?: string;
  readonly source?: string;
  readonly sourceOffset?: number;
  readonly scopeTop: number;
}

function characterRect(node: Text, offset: number): DOMRect | null {
  if (!node?.isConnected || !node.length) return null;
  const range = document.createRange();
  range.setStart(node, Math.min(offset, node.length - 1));
  range.setEnd(node, Math.min(offset + 1, node.length));
  const rect = range.getBoundingClientRect();
  return rect.width && rect.height ? rect : null;
}

function anchorContext(node: Text, offset: number, scope: Element) {
  const contextStart = Math.max(0, offset - 128);
  const characters = anchorCharacters((node.textContent || "").slice(contextStart, offset + 192));
  const index = characters.findIndex(character => (character.index ?? 0) >= offset - contextStart);
  const position = index < 0 ? characters.length : index;
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  let source = "",
    sourceOffset = 0;
  for (let current: Node | null; (current = walker.nextNode()); ) {
    if (current.parentElement?.closest(anchorIgnored)) continue;
    if (current === node) sourceOffset = source.length + anchorText((current.textContent || "").slice(0, offset)).length;
    source += anchorText(current.textContent);
  }
  return {
    before: characters
      .slice(Math.max(0, position - 32), position)
      .map(character => character[0])
      .join(""),
    after: characters
      .slice(position, position + 48)
      .map(character => character[0])
      .join(""),
    source,
    sourceOffset,
  };
}

function readingAnchor(root: HTMLElement, { includeContext = true } = {}): ReadingAnchor | null {
  const box = root.getBoundingClientRect();
  if (!box.height || !box.width) return null;
  const notice = root.querySelector(":scope > .transcript-checking-notice")?.getBoundingClientRect();
  const top = Math.max(box.top, notice?.bottom || box.top),
    bottom = box.bottom;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  // 常见浏览器先命中视口首行，避免每次图片完成都遍历整段已读历史。
  let pointNode: Text | null = null;
  const docAny = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  for (const x of [box.left + 24, box.left + box.width / 2]) {
    const y = Math.min(bottom - 1, top + 2);
    const point = docAny.caretPositionFromPoint?.(x, y);
    const range = point ? null : docAny.caretRangeFromPoint?.(x, y);
    const candidate = point?.offsetNode || range?.startContainer;
    const offset = point?.offset ?? range?.startOffset ?? 0;
    if (candidate?.nodeType !== Node.TEXT_NODE || !root.contains(candidate) || candidate.parentElement?.closest(anchorIgnored)) continue;
    const textCandidate = candidate as Text;
    const rect = characterRect(textCandidate, Math.min(offset, textCandidate.length - 1));
    if (rect && rect.bottom > top && rect.top < bottom) {
      pointNode = textCandidate;
      break;
    }
  }
  if (pointNode) walker.currentNode = pointNode;
  for (let node: Node | null = pointNode || walker.nextNode(); node; node = walker.nextNode()) {
    const textNode = node as Text;
    if (!textNode.textContent?.trim() || textNode.parentElement?.closest(anchorIgnored)) continue;
    const range = document.createRange();
    range.selectNodeContents(textNode);
    if (![...range.getClientRects()].some(rect => rect.height && rect.bottom > top && rect.top < bottom)) continue;
    // 找到视口内第一行的字符；长消息不能只保存整条消息的顶部。
    let left = 0,
      right = textNode.length - 1;
    while (left < right) {
      const middle = Math.floor((left + right) / 2),
        rect = characterRect(textNode, middle);
      if (rect && rect.bottom > top) right = middle;
      else left = middle + 1;
    }
    let offset = left,
      rect = characterRect(textNode, offset);
    // 换行符自身没有矩形，最多跨过当前空白段。
    while (!rect && offset < Math.min(textNode.length - 1, left + 128)) rect = characterRect(textNode, ++offset);
    if (!rect || rect.top >= bottom || rect.bottom <= top) continue;
    const scope = textNode.parentElement!.closest(".markdown") || textNode.parentElement!.closest("[data-key],.turn") || textNode.parentElement!;
    return {
      node: textNode,
      offset,
      scope,
      top: rect.top - box.top,
      ...(includeContext ? anchorContext(textNode, offset, scope) : {}),
      scopeTop: scope.getBoundingClientRect().top - box.top,
    };
  }
  const node = [...root.querySelectorAll("[data-key],.turn")].find(candidate => {
    const rect = candidate.getBoundingClientRect();
    return rect.height && rect.bottom > top && rect.top < bottom;
  });
  return node ? { scope: node, scopeTop: node.getBoundingClientRect().top - box.top } : null;
}

function replacementCharacter(anchor: ReadingAnchor): { node: Text; offset: number } | null {
  const scope = anchor.scope;
  if (!scope?.isConnected) return null;
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  const segments: Array<{ node: Text; start: number; characters: RegExpExecArray[]; positions: number[] }> = [];
  let text = "";
  for (let node: Node | null; (node = walker.nextNode()); ) {
    if (node.parentElement?.closest(anchorIgnored)) continue;
    const characters = anchorCharacters(node.textContent);
    if (!characters.length) continue;
    const positions: number[] = [];
    let normalized = "";
    for (const character of characters) {
      positions.push(normalized.length);
      normalized += character[0];
    }
    segments.push({ node: node as Text, start: text.length, characters, positions });
    text += normalized;
  }
  // 原始文本中的 Markdown 标点在格式化后消失；匹配正文字符及上下文。
  const before = anchor.before ?? "";
  const after = anchor.after ?? "";
  const candidates: Array<[string, number]> = [
    [before + after, before.length],
    [after, 0],
    [before, before.length],
    [after.slice(0, 20), 0],
    [before.slice(-20), Math.min(20, before.length)],
  ];
  for (const [query, delta] of candidates) {
    if (query.length < 6) continue;
    const previous: number[] = [],
      matches: number[] = [];
    for (let index = anchor.source?.indexOf(query) ?? -1; index >= 0; index = anchor.source!.indexOf(query, index + 1)) previous.push(index);
    for (let index = text.indexOf(query); index >= 0; index = text.indexOf(query, index + 1)) {
      matches.push(index);
    }
    // 链接目的地址等会从正文消失，不能用原始字符比例选择重复段落。
    // 同一上下文的数量一致时，按原出现序号恢复；数量变化则换上下文或退回容器。
    const ordinal = previous.indexOf((anchor.sourceOffset ?? 0) - delta);
    if (ordinal < 0 || matches.length !== previous.length) continue;
    const found = matches[ordinal]! + delta;
    const segment = segments.findLast(value => value.start <= found);
    if (segment) {
      const index = segment.positions.findLastIndex(position => position <= found - segment.start);
      const character = segment.characters[Math.max(0, index)]!;
      return { node: segment.node, offset: character.index };
    }
  }
  return null;
}

export function captureReadingAnchor(root: HTMLElement | null, { includeContext = false } = {}): ReadingAnchor | null {
  if (!root?.isConnected || !(root.clientHeight > 0)) return null;
  return readingAnchor(root, { includeContext });
}

export function restoreReadingAnchor(root: HTMLElement | null, anchor: ReadingAnchor | null): boolean {
  if (!root?.isConnected || !anchor?.scope?.isConnected || !root.contains(anchor.scope)) return false;
  const character = !anchor.node
    ? null
    : anchor.node.isConnected && root.contains(anchor.node)
      ? { node: anchor.node, offset: anchor.offset ?? 0 }
      : anchor.source != null
        ? replacementCharacter(anchor)
        : null;
  const rect = character ? characterRect(character.node, character.offset) : null;
  const delta = (rect ? rect.top : anchor.scope.getBoundingClientRect().top) - root.getBoundingClientRect().top - (rect ? (anchor.top ?? 0) : anchor.scopeTop);
  if (!Number.isFinite(delta)) return false;
  if (Math.abs(delta) >= 0.5) root.scrollTop += delta;
  return true;
}

// 用户要求参考 Codex App ResponseSpacer 防止局部 2 行变 1 行带动整页反复跳动闪烁：
// 贴底跟随且已产生纵向滚动时，将流式/异步更新引起的内容高度回缩吸收进 `.messages` 底部缓冲（--messages-shrink-buffer），
// 后续内容增长先单向消费缓冲，用户向上滚动时按移出视口的高度无感裁减，切会话/回到底部/空态/调宽立即归零。
const scrollShrinkBuffers = new WeakMap<HTMLElement, { bufferPx: number }>();
const MAX_SCROLL_SHRINK_BUFFER_PX = 160;
const MAX_SCROLL_SHRINK_BUFFER_VIEWPORT_RATIO = 0.35;

function shrinkBufferState(root: HTMLElement) {
  let state = scrollShrinkBuffers.get(root);
  if (!state) {
    state = { bufferPx: 0 };
    scrollShrinkBuffers.set(root, state);
  }
  return state;
}

function writeScrollShrinkBuffer(root: HTMLElement | null, nextPx: number) {
  if (!root) return { value: 0, changed: false };
  const state = shrinkBufferState(root);
  const clamped = Math.max(0, Math.round(nextPx));
  if (clamped === state.bufferPx) return { value: clamped, changed: false };
  state.bufferPx = clamped;
  if (root.style?.setProperty) {
    if (clamped > 0) root.style.setProperty("--messages-shrink-buffer", `${clamped}px`);
    else root.style.removeProperty?.("--messages-shrink-buffer");
  }
  return { value: clamped, changed: true };
}

export function getScrollShrinkBufferPx(root: HTMLElement | null): number {
  return root ? scrollShrinkBuffers.get(root)?.bufferPx || 0 : 0;
}

export function clearScrollShrinkBuffer(root: HTMLElement | null): number {
  if (!root) return 0;
  return writeScrollShrinkBuffer(root, 0).value;
}

export interface ScrollShrinkBaseline {
  readonly beforeContentHeight: number;
  readonly beforeScrollTop: number;
  readonly beforeClientHeight: number;
}

export function noteScrollShrinkBaseline(root: HTMLElement | null): ScrollShrinkBaseline | null {
  if (!root) return null;
  const bufferPx = getScrollShrinkBufferPx(root);
  const scrollHeight = Number.isFinite(root.scrollHeight) ? root.scrollHeight : 0;
  const clientHeight = Number.isFinite(root.clientHeight) ? root.clientHeight : 0;
  const scrollTop = Number.isFinite(root.scrollTop) ? root.scrollTop : 0;
  return {
    beforeContentHeight: Math.max(0, scrollHeight - bufferPx),
    beforeScrollTop: scrollTop,
    beforeClientHeight: clientHeight,
  };
}

export function settleScrollAfterContentChange(
  root: HTMLElement | null,
  baseline: ScrollShrinkBaseline | null,
  { follow = false, allowAbsorb = true } = {},
): boolean {
  if (!root?.isConnected) return false;
  const clientHeight = Number.isFinite(root.clientHeight) ? root.clientHeight : 0;
  if (!(clientHeight > 0) || root.classList?.contains?.("ui-state-stage")) {
    const cleared = writeScrollShrinkBuffer(root, 0).changed;
    const prevTop = root.scrollTop;
    if (follow) root.scrollTop = root.scrollHeight;
    return cleared || Math.abs(root.scrollTop - prevTop) >= 0.5;
  }
  if (!baseline) {
    const cleared = follow && !allowAbsorb ? writeScrollShrinkBuffer(root, 0).changed : false;
    const prevTop = root.scrollTop;
    if (follow) root.scrollTop = root.scrollHeight;
    return cleared || Math.abs(root.scrollTop - prevTop) >= 0.5;
  }
  let currentBuffer = getScrollShrinkBufferPx(root);
  let bufferChanged = false;
  // 明确禁止吸收的交互（如手动切换 Mermaid 源码/图表、活动分组自动折叠）立即清零既有底部缓冲，
  // 避免流式阶段累积的空白垫片残留到交互收尾后。
  if (follow && !allowAbsorb && currentBuffer > 0) {
    bufferChanged = writeScrollShrinkBuffer(root, 0).changed;
    currentBuffer = 0;
  }
  const afterScrollHeight = Number.isFinite(root.scrollHeight) ? root.scrollHeight : 0;
  // 读取 scrollHeight 触发同步布局时，若最大可滚距离低于变更前 scrollTop，Chromium 会同步 clamp 并排队异步 scroll 事件；
  // 即使后续写入底部缓冲恢复到原 scrollTop，也必须返回 true 让 noteProgrammaticScroll 强制武装抑制窗口。
  const clampedByShrink = baseline.beforeScrollTop > Math.max(0, afterScrollHeight - clientHeight) + 0.5;
  const afterContentHeight = Math.max(0, afterScrollHeight - currentBuffer);
  // 若实际内容（或连同现有缓冲）已不再溢出视口，说明会话已短于视口：
  // 立即清零既有缓冲且不再继续累加，避免保留幽灵滚动条或上滑 1px 触发整屏突跳。
  if (afterScrollHeight <= clientHeight || afterContentHeight <= clientHeight) {
    if (currentBuffer > 0) {
      bufferChanged = writeScrollShrinkBuffer(root, 0).changed || bufferChanged;
    }
  } else {
    const delta = afterContentHeight - baseline.beforeContentHeight;
    if (delta < -0.5) {
      if (follow && allowAbsorb && baseline.beforeScrollTop > 0.5 && baseline.beforeContentHeight > clientHeight) {
        const cap = Math.min(Math.round(clientHeight * MAX_SCROLL_SHRINK_BUFFER_VIEWPORT_RATIO), MAX_SCROLL_SHRINK_BUFFER_PX);
        bufferChanged = writeScrollShrinkBuffer(root, Math.min(cap, currentBuffer + -delta)).changed || bufferChanged;
      }
    } else if (delta > 0.5 && currentBuffer > 0) {
      bufferChanged = writeScrollShrinkBuffer(root, currentBuffer - Math.min(currentBuffer, delta)).changed || bufferChanged;
    }
  }
  const topBeforeAssign = root.scrollTop;
  if (follow) {
    // 已处于底部且本次未发生高度增长/缓冲变化/浏览器钳制时不再重复写入 scrollTop，
    // 避免 60fps 同行流式吐字频繁覆盖合成器线程刚启动的鼠标滚轮平滑滚动动画。
    const maxScrollTop = Math.max(0, (Number.isFinite(root.scrollHeight) ? root.scrollHeight : 0) - clientHeight);
    if (maxScrollTop - topBeforeAssign >= 0.5 || clampedByShrink) {
      root.scrollTop = root.scrollHeight;
    }
  }
  return clampedByShrink || bufferChanged || Math.abs(root.scrollTop - topBeforeAssign) >= 0.5;
}

export function decayScrollShrinkBufferOnUserScroll(root: HTMLElement | null): number {
  if (!root) return 0;
  const currentBuffer = getScrollShrinkBufferPx(root);
  if (!(currentBuffer > 0)) return 0;
  const scrollHeight = Number.isFinite(root.scrollHeight) ? root.scrollHeight : 0;
  const clientHeight = Number.isFinite(root.clientHeight) ? root.clientHeight : 0;
  const scrollTop = Number.isFinite(root.scrollTop) ? root.scrollTop : 0;
  const contentHeight = Math.max(0, scrollHeight - currentBuffer);
  if (contentHeight <= clientHeight) return clearScrollShrinkBuffer(root);
  // 仅向下取整裁减已移出视口底边之外的缓冲高度，避免高 DPI 小数 scrollTop 下多裁 1px 触发二次 clamp。
  const distanceFromBottom = Math.max(0, scrollHeight - scrollTop - clientHeight);
  const trim = Math.floor(Math.min(currentBuffer, distanceFromBottom));
  if (!(trim > 0)) return currentBuffer;
  return writeScrollShrinkBuffer(root, currentBuffer - trim).value;
}

export function withStableMessageLayout<T>(
  root: HTMLElement | null,
  change: () => T,
  {
    follow = false,
    allowShrinkAbsorb = true,
    onScrollChange = null,
  }: {
    follow?: boolean;
    allowShrinkAbsorb?: boolean;
    onScrollChange?: ((root: HTMLElement, beforeTop: number, meta: { force: boolean }) => void) | null;
  } = {},
): T {
  if (!root?.isConnected) return change();
  const beforeTop = root.scrollTop;
  const baseline = follow ? noteScrollShrinkBaseline(root) : null;
  const anchor = follow ? null : readingAnchor(root, { includeContext: true });
  try {
    return change();
  } finally {
    if (root.isConnected) {
      let didMutate = false;
      if (follow) {
        didMutate = settleScrollAfterContentChange(root, baseline, { follow: true, allowAbsorb: allowShrinkAbsorb });
      } else {
        if (!allowShrinkAbsorb && getScrollShrinkBufferPx(root) > 0) {
          clearScrollShrinkBuffer(root);
          didMutate = true;
        }
        if (anchor) restoreReadingAnchor(root, anchor);
      }
      if (didMutate || Math.abs(root.scrollTop - beforeTop) >= 0.5) {
        onScrollChange?.(root, beforeTop, { force: didMutate });
      }
    }
  }
}

// 用户要求 PC 端主会话在打开/隐藏右侧标签页、拖拽调宽或窗口缩放导致宽度变化时，
// 保持用户此前正在阅读的内容不跑偏；需同时避开 .messages 的 overflow-anchor:none 与程序改 scrollTop 引发的 onscroll 误判。
export function createWidthScrollAnchor({
  getRoot,
  isFollowing,
  onAdjust,
  capture = captureReadingAnchor,
  restore = restoreReadingAnchor,
}: {
  getRoot?: () => HTMLElement | null;
  isFollowing?: () => boolean;
  onAdjust?: (root: HTMLElement) => void;
  capture?: typeof captureReadingAnchor;
  restore?: typeof restoreReadingAnchor;
} = {}) {
  let lastWidth = 0,
    lastScrollTop: number | null = null,
    pinnedAnchor: ReadingAnchor | null = null,
    pinnedFollow: boolean | null = null,
    cachedAnchor: ReadingAnchor | null = null;
  let preserveDepth = 0,
    refreshFrame: number | ReturnType<typeof setTimeout> | null = null,
    suppressScroll: { top: number; timer: ReturnType<typeof setTimeout> } | null = null;
  const activeDrags = new Set<unknown>();
  const readScrollTop = (root: HTMLElement | null) => (root && Number.isFinite(root.scrollTop) ? root.scrollTop : null);
  const cancelRefresh = () => {
    if (refreshFrame == null) return;
    if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(refreshFrame as number);
    else clearTimeout(refreshFrame);
    refreshFrame = null;
  };
  const clearSuppression = () => {
    if (!suppressScroll) return;
    clearTimeout(suppressScroll.timer);
    suppressScroll = null;
  };
  const armSuppression = (root: HTMLElement | null, beforeTop: number | null) => {
    if (!root || beforeTop == null || !Number.isFinite(beforeTop) || Math.abs(root.scrollTop - beforeTop) < 0.5) return;
    clearSuppression();
    suppressScroll = {
      top: root.scrollTop,
      timer: setTimeout(() => {
        suppressScroll = null;
      }, 80),
    };
  };
  const apply = (root: HTMLElement, anchor: ReadingAnchor | null, follow: boolean, beforeTop: number | null = readScrollTop(root)) => {
    // 以宽度变化前的 scrollTop 作为基准，确保容器变宽触发浏览器同步 clamp 时同样武装 suppressScroll。
    if (typeof clearScrollShrinkBuffer === "function") clearScrollShrinkBuffer(root);
    const baseline = beforeTop != null && Number.isFinite(beforeTop) ? beforeTop : root.scrollTop;
    if (follow) root.scrollTop = root.scrollHeight;
    else if (anchor) restore(root, anchor);
    armSuppression(root, baseline);
    lastScrollTop = readScrollTop(root);
    onAdjust?.(root);
  };
  const refreshNow = () => {
    refreshFrame = null;
    const root = getRoot?.() ?? null;
    if (!root?.isConnected || !(root.clientHeight > 0)) return;
    if (root.clientWidth > 0) lastWidth = root.clientWidth;
    lastScrollTop = readScrollTop(root);
    if (isFollowing?.()) {
      cachedAnchor = null;
      return;
    }
    cachedAnchor = capture(root, { includeContext: false });
  };
  const scheduleRefresh = () => {
    if (pinnedAnchor || refreshFrame != null) return;
    if (typeof requestAnimationFrame === "function") refreshFrame = requestAnimationFrame(refreshNow);
    else refreshFrame = setTimeout(refreshNow, 0);
  };
  return {
    preserve<T>(change: () => T): T {
      if (preserveDepth > 0) return change();
      const root = getRoot?.() ?? null;
      if (!root?.isConnected || !(root.clientHeight > 0)) return change();
      const beforeWidth = root.clientWidth;
      // 在执行布局变更前记录 scrollTop，捕获变宽重排自动 clamp 造成的异步 scroll 事件。
      const beforeTop = root.scrollTop;
      const follow = pinnedFollow != null ? pinnedFollow : !!isFollowing?.();
      const anchor = follow ? null : pinnedAnchor || capture(root, { includeContext: false }) || cachedAnchor;
      preserveDepth++;
      try {
        return change();
      } finally {
        preserveDepth--;
        if (root.isConnected && root.clientHeight > 0) {
          const afterWidth = root.clientWidth;
          if (afterWidth > 0) lastWidth = afterWidth;
          if (beforeWidth > 0 && afterWidth > 0 && Math.abs(afterWidth - beforeWidth) >= 1) {
            apply(root, anchor, follow, beforeTop);
            if (!follow && anchor && !pinnedAnchor) cachedAnchor = anchor;
          } else {
            lastScrollTop = readScrollTop(root);
          }
        }
      }
    },
    beginDrag(owner: unknown = null) {
      // 桌面左侧会话栏、右侧多标签推栏与分隔条拖拽可能并发重叠，按令牌集合追踪持有者：
      // 仅首个进入时捕获基准锚点，且 onUserScroll 作废旧令牌后不会因旧方 endDrag 错杀新方锚点。
      const token = owner ?? Symbol("width-drag");
      const wasIdle = activeDrags.size === 0;
      activeDrags.add(token);
      if (!wasIdle) return token;
      const root = getRoot?.() ?? null;
      cancelRefresh();
      if (!root?.isConnected || !(root.clientHeight > 0)) {
        pinnedAnchor = null;
        pinnedFollow = null;
        return token;
      }
      if (root.clientWidth > 0) lastWidth = root.clientWidth;
      lastScrollTop = readScrollTop(root);
      pinnedFollow = !!isFollowing?.();
      pinnedAnchor = pinnedFollow ? null : capture(root, { includeContext: false }) || cachedAnchor;
      return token;
    },
    endDrag(token: unknown = null) {
      if (token != null) {
        if (!activeDrags.has(token)) return;
        activeDrags.delete(token);
      } else if (activeDrags.size > 0) {
        const last = [...activeDrags].at(-1);
        activeDrags.delete(last);
      }
      if (activeDrags.size > 0) return;
      const retained = pinnedAnchor;
      pinnedAnchor = null;
      pinnedFollow = null;
      if (retained) cachedAnchor = retained;
    },
    handleResize() {
      const root = getRoot?.() ?? null;
      if (!root?.isConnected || !(root.clientHeight > 0)) return false;
      const width = root.clientWidth;
      if (!(width > 0)) return false;
      // ResizeObserver 触发时浏览器可能已完成重排 clamp，以已跟踪的稳定 lastScrollTop 作为位移基准。
      const beforeTop = lastScrollTop != null && Number.isFinite(lastScrollTop) ? lastScrollTop : root.scrollTop;
      const widthChanged = lastWidth > 0 && Math.abs(width - lastWidth) >= 1;
      lastWidth = width;
      if (!widthChanged) {
        lastScrollTop = readScrollTop(root);
        if (!isFollowing?.() && !cachedAnchor && !pinnedAnchor) cachedAnchor = capture(root, { includeContext: false });
        return false;
      }
      const follow = pinnedFollow != null ? pinnedFollow : !!isFollowing?.();
      const anchor = follow ? null : pinnedAnchor || cachedAnchor;
      apply(root, anchor, follow, beforeTop);
      return true;
    },
    // 供外部程序化滚动（图片/Mermaid 布局稳定、Markdown 重渲、高度变化二次贴底、收缩缓冲 clamp 恢复）同步刷新抑制窗口与基准位置，避免拖拽调宽期间误解除锚点锁定。
    noteProgrammaticScroll(target: HTMLElement | null = getRoot?.() ?? null, beforeTop: number | null = null, { force = false } = {}) {
      const root = target || getRoot?.() || null;
      if (!root?.isConnected) return;
      const top = readScrollTop(root);
      if (top == null) return;
      if (!force && beforeTop != null && Number.isFinite(beforeTop) && Math.abs(top - beforeTop) < 0.5) {
        lastScrollTop = top;
        return;
      }
      clearSuppression();
      suppressScroll = {
        top,
        timer: setTimeout(() => {
          suppressScroll = null;
        }, 80),
      };
      lastScrollTop = top;
    },
    consumeProgrammaticScroll(root: HTMLElement | null) {
      if (!suppressScroll || !root) return false;
      const matched = Math.abs(root.scrollTop - suppressScroll.top) <= 1.5;
      clearSuppression();
      if (matched) lastScrollTop = readScrollTop(root);
      return matched;
    },
    onUserScroll() {
      activeDrags.clear();
      pinnedAnchor = null;
      pinnedFollow = null;
      clearSuppression();
      const root = getRoot?.() ?? null;
      if (root?.isConnected) lastScrollTop = readScrollTop(root);
      if (isFollowing?.()) {
        cachedAnchor = null;
        cancelRefresh();
      } else scheduleRefresh();
    },
    scheduleRefresh,
    invalidate() {
      activeDrags.clear();
      pinnedAnchor = null;
      pinnedFollow = null;
      cachedAnchor = null;
      cancelRefresh();
      clearSuppression();
      const root = getRoot?.() ?? null;
      lastWidth = root?.isConnected && root.clientWidth > 0 ? root.clientWidth : 0;
      lastScrollTop = root?.isConnected ? readScrollTop(root) : null;
    },
    dispose() {
      pinnedAnchor = null;
      pinnedFollow = null;
      cachedAnchor = null;
      lastWidth = 0;
      lastScrollTop = null;
      preserveDepth = 0;
      cancelRefresh();
      clearSuppression();
    },
  };
}

export function prepareMessageImage(image: HTMLImageElement): void {
  if (image.closest(".user-attachments,.image-view-entry")) return;
  if (image.complete && image.naturalWidth) {
    settleMessageImage(image);
    return;
  }
  // 保留一个非零、同位置的 img 供浏览器触发 lazy 下载，解码前不让未知比例改动正文。
  image.classList.add("message-image-pending");
  image.closest(".message-image-link")?.classList.add("message-image-loading");
}

export function settleMessageImage(image: HTMLImageElement): void {
  if (image.naturalWidth && image.naturalHeight) {
    image.width = image.naturalWidth;
    image.height = image.naturalHeight;
  }
  image.classList.remove("message-image-pending");
  image.closest(".message-image-link")?.classList.remove("message-image-loading");
}

export interface LocalFileMenuOption {
  readonly value: string;
  readonly label: string;
  readonly icon?: string;
  /** 可选自定义图标节点（如原生 PNG / 品牌彩色 File Explorer / 应用图标），优先于 icon 名称映射 */
  readonly iconNode?: unknown;
  readonly disabled?: boolean;
  readonly danger?: boolean;
  readonly separatorBefore?: boolean;
  readonly action?: () => void | Promise<void>;
  readonly submenu?: readonly LocalFileMenuOption[];
  readonly loadSubmenu?: (ctx: { readonly signal: AbortSignal }) => Promise<readonly LocalFileMenuOption[]>;
  readonly peekSubmenu?: () => readonly LocalFileMenuOption[] | null | undefined;
  readonly preloadSubmenu?: boolean;
  readonly submenuKey?: string;
  readonly submenuWidth?: number;
  readonly submenuAutoWidth?: boolean;
}

export interface LocalFileReferenceBindOptions {
  readonly openFile?: (path: string, line: number | null) => void | Promise<void>;
  readonly openBrowser?: (path: string, line: number | null) => void | Promise<void>;
  readonly getMenuOptions?: (path: string, line: number | null, trigger?: HTMLAnchorElement | null) => readonly LocalFileMenuOption[];
  readonly openContextMenu?: (
    link: HTMLAnchorElement,
    path: string,
    line: number | null,
    position: { x: number; y: number } | null,
    onOpened: () => void,
  ) => (() => void) | void;
  readonly openPopupMenu?: (link: HTMLAnchorElement, options: readonly LocalFileMenuOption[], position: { x: number; y: number } | null) => (() => void) | void;
  readonly prefetchContextMenu?: (path: string) => void | Promise<void>;
  readonly allowFilename?: boolean;
  readonly onUnresolvedFileMention?: (element: HTMLElement, displayPath: string) => void;
  readonly allowDetached?: boolean;
}

export interface DeferredLocalFileMenuHost {
  readonly isActive: () => boolean;
  readonly getActiveTrigger: () => HTMLElement | null;
  readonly isSubmenuOpen: () => boolean;
  readonly open: (trigger: HTMLAnchorElement, options: readonly LocalFileMenuOption[], position: { x: number; y: number } | null) => boolean;
  readonly update: (trigger: HTMLAnchorElement, options: readonly LocalFileMenuOption[]) => boolean;
  readonly close: () => void;
}

export type DeferredLocalFileMenuDriver = (
  link: HTMLAnchorElement,
  path: string,
  line: number | null,
  position: { x: number; y: number } | null,
  host: DeferredLocalFileMenuHost,
  onOpened?: () => void,
) => (() => void) | void;

const deferredLocalFileMenuDrivers = new WeakMap<Function, DeferredLocalFileMenuDriver>();

export function registerDeferredLocalFileMenuDriver(getMenuOptionsFn: Function | null | undefined, driver: DeferredLocalFileMenuDriver): void {
  if (typeof getMenuOptionsFn === "function") {
    deferredLocalFileMenuDrivers.set(getMenuOptionsFn, driver);
  }
}

export function getDeferredLocalFileMenuDriver(getMenuOptionsFn: Function | null | undefined): DeferredLocalFileMenuDriver | null {
  return typeof getMenuOptionsFn === "function" ? (deferredLocalFileMenuDrivers.get(getMenuOptionsFn) ?? null) : null;
}

let activeLocalFileMenuCloser: (() => void) | null = null;
let localFileMenuTrigger: HTMLAnchorElement | null = null;
let cancelPendingLocalFileMenu: (() => void) | null = null;
// 按 6072e9be6 恢复（LP-0303 / LP-0152）：通过 WeakMap 维护已绑定链接的最新选项，重复绑定时刷新 openContextMenu / openFile 回调而不叠加监听器。
const boundLocalFileReferenceOptions = new WeakMap<HTMLAnchorElement, LocalFileReferenceBindOptions>();

function closeLocalFileMenu(): void {
  cancelPendingLocalFileMenu?.();
  cancelPendingLocalFileMenu = null;
  activeLocalFileMenuCloser?.();
  activeLocalFileMenuCloser = null;
  localFileMenuTrigger = null;
}

export interface LongPressPointerEventLike {
  readonly pointerId: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly button: number;
  readonly isPrimary?: boolean;
  readonly pointerType?: string;
  readonly currentTarget?: unknown;
  readonly preventDefault: () => void;
  readonly stopPropagation?: () => void;
  readonly stopImmediatePropagation?: () => void;
  readonly nativeEvent?: { readonly stopImmediatePropagation?: () => void };
}

export interface LongPressPointerControllerOptions<TEvent extends LongPressPointerEventLike = LongPressPointerEventLike> {
  readonly onLongPress?: (detail: { x: number; y: number; event: TEvent }) => void;
  readonly onPressStart?: ((event: TEvent) => void) | null;
  readonly onSecondaryPointerDown?: ((event: TEvent) => void) | null;
  readonly canTrigger?: (event: TEvent) => boolean;
  readonly canOpen?: () => boolean;
  readonly activePressCleanups?: Set<() => void> | null;
  readonly cancelOnScroll?: boolean;
  readonly suppressClickOnCancel?: boolean;
  readonly delayMs?: number;
  readonly moveThresholdPx?: number;
  readonly suppressClickMs?: number;
  readonly onSuppressClick?: ((untilMs: number) => void) | null;
  readonly onClearSuppressClick?: (() => void) | null;
}

export interface LongPressPointerController<TEvent extends LongPressPointerEventLike = LongPressPointerEventLike> {
  readonly handlePointerDown: (event: TEvent) => void;
  readonly handlePointerMove: (event: TEvent) => void;
  readonly handlePointerUp: (event: TEvent) => void;
  readonly handlePointerCancel: () => void;
  readonly cancel: (suppressClick?: boolean) => void;
  readonly wasRecentlyOpened: (windowMs?: number) => boolean;
}

// 按 6072e9be6 恢复（LP-0810）：旧位置 assets/harness/ui/dom.js:98-191。
// 统一长按指针手势内核（500ms 定时触发、10px 欧氏位移取消、捕获期滚动取消、canOpen 失活/隐藏拦截、
// pointerup 已打开时阻断默认与 stopImmediatePropagation、1200ms 防误触点击抑制与 800ms 合成 contextmenu 去重），
// 供正文文件引用链接（bindLongPressPointerGesture）与工作区列表行（createWorkspaceRowContextGesture）共用，消除重复实现。
export function createLongPressPointerController<TEvent extends LongPressPointerEventLike = LongPressPointerEventLike>({
  onLongPress,
  onPressStart = null,
  onSecondaryPointerDown = null,
  canTrigger = event => event.isPrimary !== false && event.button === 0,
  canOpen = () => true,
  activePressCleanups = null,
  cancelOnScroll = false,
  suppressClickOnCancel = false,
  delayMs = 500,
  moveThresholdPx = 10,
  suppressClickMs = 1200,
  onSuppressClick = null,
  onClearSuppressClick = null,
}: LongPressPointerControllerOptions<TEvent> = {}): LongPressPointerController<TEvent> {
  let press: {
    pointerId: number;
    x: number;
    y: number;
    opened: boolean;
    controller: AbortController | null;
    scrollCleanup: (() => void) | null;
    cleanup: () => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  let lastLongPressOpenedAt = 0;

  const cancel = (suppressClick = false) => {
    if (!press) return;
    clearTimeout(press.timer);
    press.controller?.abort();
    press.scrollCleanup?.();
    activePressCleanups?.delete(press.cleanup);
    if (suppressClick || press.opened) {
      onSuppressClick?.(Date.now() + suppressClickMs);
    }
    press = null;
  };

  return {
    handlePointerDown(event) {
      if (event.button === 2) {
        onSecondaryPointerDown?.(event);
        return;
      }
      if (!canTrigger(event)) return;
      cancel(false);
      // 新的主动点击可以立即打开目标；长按结束后的合成 click 没有新的 pointerdown，仍须抑制。
      onClearSuppressClick?.();
      onPressStart?.(event);
      const controller = cancelOnScroll && typeof AbortController === "function" ? new AbortController() : null;
      const cleanup = () => cancel(false);
      const current: NonNullable<typeof press> = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        opened: false,
        controller,
        scrollCleanup: null,
        cleanup,
        timer: setTimeout(() => {
          if (press !== current) return;
          if (!canOpen()) {
            cancel(false);
            return;
          }
          current.opened = true;
          lastLongPressOpenedAt = Date.now();
          onSuppressClick?.(lastLongPressOpenedAt + suppressClickMs);
          onLongPress?.({ x: current.x, y: current.y, event });
        }, delayMs),
      };
      if (cancelOnScroll && typeof window !== "undefined" && typeof window.addEventListener === "function") {
        const onScroll = () => {
          if (!current.opened || !canOpen()) cancel(false);
        };
        if (controller) {
          window.addEventListener("scroll", onScroll, { capture: true, signal: controller.signal });
        } else {
          window.addEventListener("scroll", onScroll, { capture: true });
          current.scrollCleanup = () => window.removeEventListener("scroll", onScroll, true);
        }
      }
      press = current;
      activePressCleanups?.add(cleanup);
    },
    handlePointerMove(event) {
      if (press && event.pointerId === press.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > moveThresholdPx) {
        cancel(suppressClickOnCancel);
      }
    },
    handlePointerUp(event) {
      if (!press || event.pointerId !== press.pointerId) return;
      if (press.opened) {
        event.preventDefault();
        event.stopImmediatePropagation?.();
        event.nativeEvent?.stopImmediatePropagation?.();
      }
      cancel(press.opened);
    },
    handlePointerCancel() {
      cancel(suppressClickOnCancel);
    },
    cancel,
    wasRecentlyOpened(windowMs = 800) {
      return Boolean(press?.opened) || (lastLongPressOpenedAt > 0 && Date.now() - lastLongPressOpenedAt < windowMs);
    },
  };
}

export interface LongPressPointerGestureOptions {
  readonly suppressedUntilKey?: string;
  readonly onLongPress?: (detail: { x: number; y: number; event: PointerEvent }) => void;
  readonly onPressStart?: ((event: PointerEvent) => void) | null;
  readonly onSecondaryPointerDown?: ((event: PointerEvent) => void) | null;
  readonly canTrigger?: (event: PointerEvent) => boolean;
  readonly canOpen?: () => boolean;
  readonly activePressCleanups?: Set<() => void> | null;
  readonly cancelOnScroll?: boolean;
  readonly suppressClickOnCancel?: boolean;
  readonly delayMs?: number;
  readonly moveThresholdPx?: number;
  readonly suppressClickMs?: number;
}

// 按 6072e9be6 恢复（LP-0132 / LP-0135 / LP-0152 / LP-0810）：旧位置 assets/harness/ui/dom.js:98-191。
// 绑定触摸/笔或主指针的长按手势（500ms 定时触发、10px 欧氏位移取消、pointerup 已打开时阻断默认点击与同级监听、
// 1200ms 防误触点击抑制、800ms 合成 contextmenu 去重），供工作区列表行与正文文件引用链接共用。
export function bindLongPressPointerGesture(
  target: HTMLElement,
  {
    suppressedUntilKey,
    onLongPress,
    onPressStart = null,
    onSecondaryPointerDown = null,
    canTrigger = event => event.isPrimary !== false && event.button === 0,
    canOpen = () => Boolean(target?.isConnected),
    activePressCleanups = null,
    cancelOnScroll = false,
    suppressClickOnCancel = false,
    delayMs = 500,
    moveThresholdPx = 10,
    suppressClickMs = 1200,
  }: LongPressPointerGestureOptions = {},
) {
  const controller = createLongPressPointerController<PointerEvent>({
    onLongPress,
    onPressStart,
    onSecondaryPointerDown,
    canTrigger,
    canOpen,
    activePressCleanups,
    cancelOnScroll,
    suppressClickOnCancel,
    delayMs,
    moveThresholdPx,
    suppressClickMs,
    onSuppressClick: untilMs => {
      if (suppressedUntilKey && target?.dataset) {
        target.dataset[suppressedUntilKey] = String(untilMs);
      }
    },
    onClearSuppressClick: () => {
      if (suppressedUntilKey && target?.dataset) {
        delete target.dataset[suppressedUntilKey];
      }
    },
  });

  target.addEventListener("pointerdown", controller.handlePointerDown);
  target.addEventListener("pointermove", controller.handlePointerMove);
  target.addEventListener("pointerup", controller.handlePointerUp);
  target.addEventListener("pointercancel", controller.handlePointerCancel);

  return {
    cancel: controller.cancel,
    wasRecentlyOpened: controller.wasRecentlyOpened,
  };
}

function showLocalFileMenu(link: HTMLAnchorElement, position: { x: number; y: number } | null, options: LocalFileReferenceBindOptions): void {
  const { openFile, openBrowser, getMenuOptions, openContextMenu, openPopupMenu, allowFilename } = options;
  const reference = resolveLocalFileLinkReference(link, link.dataset.localFilePath, allowFilename);
  if (!reference) return;
  closeLocalFileMenu();
  const path = reference.path;
  const line = Number(link.dataset.localFileLine) || reference.line || null;
  // 按方案 B 统一紧凑右键下限 112px（COMPACT_CONTEXT_MENU_MIN_WIDTH）并按内容自适应：
  // 本机含“在 File Explorer 打开”自然撑开容纳，远程端仅 3 项不再被 240px 下限空拉；打开方式子菜单沿用 178px。
  const label = (link.querySelector(".message-file-label") || link.querySelector(".inline-file-name"))?.textContent?.trim();
  link.setAttribute("aria-label", `文件引用操作：${label ? `${label}（${path}）` : path}`);
  // 正文菜单由所属会话提供文件操作，支持异步探测文件能力后再展开（不闪现不适用项）；文件预览页保留原操作。
  if (typeof openContextMenu === "function") {
    cancelPendingLocalFileMenu =
      openContextMenu(link, path, line, position, () => {
        localFileMenuTrigger = link;
      }) || null;
    return;
  }
  // 按 6072e9be6 恢复（LP-0297）：透传触发器节点 link，确保兜底阶段识别 data-file-mention-dir="true" 目录标记。
  // P0-4 安全边界：远程网页/PWA 未传入 openBrowser 回调时，兜底菜单同步省略「浏览器」项，不展示无效或 403 宿主机入口。
  const fallbackOptions: LocalFileMenuOption[] = [
    { value: "openFile", label: "文件", icon: "folder", disabled: typeof openFile !== "function", action: () => openFile?.(path, line) },
  ];
  if (typeof openBrowser === "function") {
    fallbackOptions.push({
      value: "openBrowser",
      label: "浏览器",
      icon: "globe",
      disabled: false,
      action: () => openBrowser(path, line),
    });
  }
  const menuOptions: readonly LocalFileMenuOption[] = getMenuOptions ? getMenuOptions(path, line, link) : fallbackOptions;
  localFileMenuTrigger = link;
  activeLocalFileMenuCloser = openPopupMenu?.(link, menuOptions, position) || null;
}

export function bindLocalFileReferences(root: ParentNode | null, options: LocalFileReferenceBindOptions = {}): void {
  if (!root?.querySelectorAll) return;
  for (const link of root.querySelectorAll<HTMLAnchorElement>("a[data-local-file-path]")) {
    bindSingleLocalFileReference(link, options);
  }
}

// 行内 `@path` 提及工作区相对路径校验（与 markdown-renderer.js / file-mentions.js 保持同一安全口径）：
// 允许根目录单文件名（如 README.md、package.json）及工作区相对目录，严格拦截绝对路径、盘符、冒号、.. 与 .git。
function resolveLocalFileLinkReference(link: Element | null, rawPath: string | undefined, allowFilename: boolean | undefined) {
  // 已发送气泡行内 `@path` 芯片（.message-file-mention）复用 file-reference.js 单源校验，
  // 支持工作区根单文件名与跨项目绝对路径（含受限 WSL UNC）；普通正文文件链接维持原 allowFilename 边界。
  if (link?.classList?.contains?.("message-file-mention")) {
    return resolveActionableFileReference(rawPath, { preferWorkspaceRelative: true });
  }
  return localFileReference(rawPath, true, allowFilename, { decode: false });
}

const LINEAR_SVG_NS = "http://www.w3.org/2000/svg";
const LINEAR_SVG_ATTRS: ReadonlyArray<readonly [string, string]> = [
  ["viewBox", "0 0 24 24"],
  ["width", "1em"],
  ["height", "1em"],
  ["fill", "none"],
  ["stroke", "currentColor"],
  ["stroke-width", "1.6"],
  ["stroke-linecap", "round"],
  ["stroke-linejoin", "round"],
];

/** 构造统一 24×24、1.6 线宽的 1em 线性 SVG 节点，供文件引用图标与嵌套代码块换行按钮图标共享复用。 */
export function createLinearSvgElement(paths: readonly string[], ariaHidden = false): SVGSVGElement | null {
  if (typeof document === "undefined" || typeof document.createElementNS !== "function") return null;
  const svg = document.createElementNS(LINEAR_SVG_NS, "svg");
  for (const [name, value] of LINEAR_SVG_ATTRS) {
    svg.setAttribute(name, value);
  }
  if (ariaHidden) svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const pathEl = document.createElementNS(LINEAR_SVG_NS, "path");
    pathEl.setAttribute("d", d);
    svg.appendChild(pathEl);
  }
  return svg;
}

function createLocalFileDocumentIcon(): HTMLSpanElement | null {
  if (typeof document === "undefined" || typeof document.createElement !== "function") return null;
  const node = document.createElement("span");
  // 遵循 DESIGN.md 第 12.1 / 56.1 条与 6072e9be6 conversation.css:506-517：图标本体零外边距，间距与基线对齐由 markdown.css 按显式/隐式文件链接语义承载。
  node.className = "ui-icon";
  node.setAttribute("aria-hidden", "true");
  node.dataset.icon = "document";
  const svg = createLinearSvgElement(["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z", "M14 2v6h6"]);
  if (svg && typeof node.appendChild === "function") {
    node.appendChild(svg);
  } else {
    node.innerHTML =
      '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/></svg>';
  }
  return node;
}

function bindSingleLocalFileReference(link: HTMLAnchorElement, options: LocalFileReferenceBindOptions = {}): boolean {
  const { allowFilename = false } = options;
  // 同时拦住缓存或其他渲染入口留下的纯文件名，不能只依赖 Markdown 新渲染结果。
  if (!link || !resolveLocalFileLinkReference(link, link.dataset?.localFilePath, allowFilename)) return false;
  boundLocalFileReferenceOptions.set(link, options);
  if (link.dataset.localFileMenuBound === "true") return false;
  link.dataset.localFileMenuBound = "true";
  const latestOptions = (): LocalFileReferenceBindOptions => boundLocalFileReferenceOptions.get(link) ?? options;
  // 正文使用现有文档图标，清洗后再插入；文件预览文档内的链接沿用原样式。（LP-0298 / LP-0754 按 6072e9be6 恢复：assets/harness/markdown.js:1192）
  if (link.classList?.contains?.("message-file-reference") && typeof link.prepend === "function") {
    const existingIcon = link.querySelector?.(":scope > .ui-icon[data-icon='document']");
    const docIcon = existingIcon ? null : createLocalFileDocumentIcon();
    if (docIcon) link.prepend(docIcon);
  }
  let hoverPrefetchTimer: ReturnType<typeof setTimeout> | null = null;
  const clearHoverPrefetch = () => {
    if (hoverPrefetchTimer !== null) {
      clearTimeout(hoverPrefetchTimer);
      hoverPrefetchTimer = null;
    }
  };
  // 用户要求会话右键菜单中的「引用」项在菜单出现时即已就绪：
  // 鼠标短暂停留（60ms 防抖）、右键按下（button===2）或触摸长按开始时提前静默预热 file-capabilities，
  // 让 contextmenu / 长按触发时直接命中缓存并同步渲染含「引用」的完整菜单。
  const triggerPrefetch = () => {
    const currentOpts = latestOptions();
    if (typeof currentOpts.prefetchContextMenu !== "function" || !link.isConnected) return;
    const reference = resolveLocalFileLinkReference(link, link.dataset.localFilePath, currentOpts.allowFilename ?? false);
    if (reference) void currentOpts.prefetchContextMenu(reference.path);
  };
  link.addEventListener("pointerenter", event => {
    const currentOpts = latestOptions();
    if (event.pointerType !== "mouse" || typeof currentOpts.prefetchContextMenu !== "function") return;
    clearHoverPrefetch();
    hoverPrefetchTimer = setTimeout(() => {
      hoverPrefetchTimer = null;
      triggerPrefetch();
    }, 60);
  });
  link.addEventListener("pointerleave", clearHoverPrefetch);
  const longPress = bindLongPressPointerGesture(link, {
    suppressedUntilKey: "localFileClickSuppressedUntil",
    onSecondaryPointerDown() {
      clearHoverPrefetch();
      triggerPrefetch();
    },
    onPressStart(event) {
      if (event.pointerType === "touch" || event.pointerType === "pen") {
        triggerPrefetch();
      }
    },
    suppressClickOnCancel: true,
    onLongPress({ x, y, event }) {
      event.preventDefault();
      showLocalFileMenu(link, { x, y }, latestOptions());
    },
  });
  link.addEventListener("contextmenu", event => {
    // OPT-011：用户拖选了跨出文件链接的非折叠选区时，放行给全局选区右键菜单（引用到输入框 / 复制），避免吃掉划词右键；
    // 单点文件链接或仅选中链接自身时继续走 UI-005 文件右键菜单。
    const selection = globalThis.window?.getSelection?.();
    if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
      const selectedText = String(selection.toString() || "")
        .replace(/\u200b/g, "")
        .trim();
      const range = selection.getRangeAt(0);
      const intersectsLink =
        typeof range.intersectsNode === "function" ? range.intersectsNode(link) : link.contains(range.startContainer) || link.contains(range.endContainer);
      const crossesOutside = !link.contains(range.startContainer) || !link.contains(range.endContainer);
      if (selectedText && intersectsLink && crossesOutside) return;
    }
    event.preventDefault();
    event.stopPropagation();
    const alreadyOpened = longPress.wasRecentlyOpened();
    longPress.cancel(true);
    if (alreadyOpened) return;
    const hasPoint =
      Number.isFinite(event.clientX) && Number.isFinite(event.clientY) && event.clientX >= 0 && event.clientY >= 0 && (event.clientX > 0 || event.clientY > 0);
    const pointerEvent = event as MouseEvent & { pointerType?: string; pointerId?: number };
    const touchOrPen = (pointerEvent.pointerType === "touch" || pointerEvent.pointerType === "pen") && hasPoint;
    const keyboardTrigger = !touchOrPen && (event.button === -1 || pointerEvent.pointerType === "" || pointerEvent.pointerId === -1 || !hasPoint);
    const position = keyboardTrigger ? null : { x: event.clientX, y: event.clientY };
    showLocalFileMenu(link, position, latestOptions());
  });
  link.addEventListener("keydown", event => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    event.preventDefault();
    event.stopPropagation();
    longPress.cancel(true);
    // 键盘触发文件菜单传 position=null，让弹层按链接锚点自动定位并在 Esc/执行后保留键盘回焦。
    showLocalFileMenu(link, null, latestOptions());
  });
  link.addEventListener("click", event => {
    if (event.button > 0) return;
    const suppressedUntil = Number(link.dataset.localFileClickSuppressedUntil) || 0;
    if (suppressedUntil > Date.now()) {
      delete link.dataset.localFileClickSuppressedUntil;
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    const currentOpts = latestOptions();
    const reference = resolveLocalFileLinkReference(link, link.dataset.localFilePath, currentOpts.allowFilename ?? false);
    if (!reference) return;
    closeLocalFileMenu();
    const line = Number(link.dataset.localFileLine) || reference.line || null;
    // 用户要求（UI-005 方案 A）：能触发文件右键菜单的引用左键始终尝试“打开文件”；
    // 若右键菜单返回了 openFile 项，复用其动作与禁用、会话和授权校验；
    // 若 openFile 仅因格式不可预览被右键菜单隐藏（且菜单非全禁用/归属失效），仍回调 openFile 进入文件页展示“暂不支持预览此文件”提示，避免左键点死。（LP-0303 按 6072e9be6 恢复）
    if (currentOpts.getMenuOptions) {
      const items = currentOpts.getMenuOptions(reference.path, line, link) || [];
      const option = items.find(item => item.value === "openFile");
      if (option) {
        if (!option.disabled) void option.action?.();
      } else if (typeof currentOpts.openFile === "function" && items.some(item => !item.disabled)) {
        // UI-050（4.1-3）：兜底直调 openFile 分支同步登记被点击芯片元素，保证全入口推栏垂直锚定 100% 覆盖。
        stageNextLayoutMotionTarget(link);
        void currentOpts.openFile(reference.path, line);
      }
    } else if (typeof currentOpts.openFile === "function") {
      stageNextLayoutMotionTarget(link);
      void currentOpts.openFile(reference.path, line);
    }
  });
  return true;
}

if (typeof document !== "undefined") {
  document.addEventListener("click", event => {
    const target = event.target instanceof Element ? event.target.closest(".markdown-load-retry") : null;
    if (!target || !target.closest(".markdown-deferred")) return;
    if (attempt >= maximumRetries) {
      // 不自行刷新页面，避免丢失尚未存好的输入或干扰待回执操作。
      target.textContent = "请先保留输入，再刷新页面";
      return;
    }
    void loadRenderer({ retry: true });
  });

  // 用户要求文件右键菜单点外部即收起；外层允许点击穿透，须在捕获阶段处理，且不拦截原控件的点击。
  document.addEventListener(
    "pointerdown",
    event => {
      if (localFileMenuTrigger && !localFileMenuTrigger.contains(event.target as Node)) {
        const targetEl = event.target instanceof Element ? event.target : null;
        if (!targetEl?.closest?.(".elves-menu-popup")) {
          closeLocalFileMenu();
        }
      }
    },
    true,
  );

  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !event.defaultPrevented && localFileMenuTrigger) {
      event.preventDefault();
      closeLocalFileMenu();
    }
  });
}

if (typeof window !== "undefined") {
  window.addEventListener("resize", closeLocalFileMenu);
  window.addEventListener("blur", closeLocalFileMenu);
  // 首次右键后可能还有正文布局/跟随产生的异步 scroll，不能据此立即关闭；用户滚轮或外部按下仍即时收起。
  window.addEventListener(
    "wheel",
    event => {
      const targetEl = event.target instanceof Element ? event.target : null;
      if (localFileMenuTrigger && !targetEl?.closest?.(".elves-menu-popup")) closeLocalFileMenu();
    },
    { capture: true, passive: true },
  );
}

// 用户确认方案 A（结合原存在性校验）：将待校验的正文隐式文件引用节点按服务端存在性结果原位定态。
// 存在则原位升级为可点击文件链接并保留原完整路径文本与行内/代码排版（不缩短为基名，避免 2 行变 1 行闪烁）；
// 不存在则彻底剥离待校验标记恢复纯文本或普通行内代码。
export function settlePendingFileReference(
  element: HTMLElement | null,
  verdictOrExists: ImplicitFileVerdict,
  options: LocalFileReferenceBindOptions = {},
): boolean {
  const attached = element?.isConnected || (options?.allowDetached === true && !!element?.parentNode);
  if (!attached || !element?.hasAttribute?.("data-pending-file-path")) return false;
  const hasVerdictObj = verdictOrExists !== null && typeof verdictOrExists === "object";
  const exists = hasVerdictObj ? verdictOrExists.exists : verdictOrExists;
  if (typeof exists !== "boolean") return false;
  const resolvedKind = hasVerdictObj && (verdictOrExists.kind === "directory" || verdictOrExists.kind === "file") ? verdictOrExists.kind : null;
  const rawPath = element.dataset?.pendingFilePath || "";
  // 用户拍板方案 A1（2026-12-08）：已发送气泡内行内 `@path` 待定节点按存在性原位定态；
  // 存在则原位升级为可点击 <a> 并按真实 kind 校正目录/文件属性，不存在则切入温和灰字删除线降级态。
  if (element.dataset?.pendingFileMention === "true") {
    const normPath = normalizeWorkspaceRelativePath(element.dataset?.fileMentionPath || rawPath);
    const isDir = resolvedKind ? resolvedKind === "directory" : element.dataset?.fileMentionDir === "true";
    const displayPath = normPath ? (isDir ? `${normPath}/` : normPath) : rawPath;
    if (exists && normPath) {
      const link = document.createElement("a");
      link.className = "inline-file message-file-mention";
      link.href = "#project-file";
      link.dataset.elvesFileMention = "1";
      link.dataset.fileMentionPath = normPath;
      link.dataset.fileMentionDir = isDir ? "true" : "false";
      link.dataset.localFilePath = normPath;
      link.title = displayPath;
      if (element.firstChild) {
        while (element.firstChild) link.append(element.firstChild);
      } else if (Array.isArray(element.children) && element.children.length) {
        for (const child of [...element.children]) link.append(child);
      }
      if (!link.querySelector?.(".inline-file-name")) {
        const nameEl = document.createElement("span");
        nameEl.className = "inline-file-name";
        const fallbackName = (element.textContent || "").trim() || `${normPath.split("/").at(-1) || normPath}${isDir ? "/" : ""}`;
        nameEl.textContent = fallbackName;
        link.append(nameEl);
      }
      element.replaceWith(link);
      bindSingleLocalFileReference(link, options);
      return true;
    }
    element.classList?.remove?.("pending-file-mention");
    element.removeAttribute?.("data-pending-file-path");
    element.removeAttribute?.("data-pending-file-mention");
    if (element.dataset) {
      element.dataset.fileMentionUnresolved = "true";
      if (resolvedKind) element.dataset.fileMentionDir = isDir ? "true" : "false";
    } else {
      element.setAttribute?.("data-file-mention-unresolved", "true");
      if (resolvedKind) element.setAttribute?.("data-file-mention-dir", isDir ? "true" : "false");
    }
    element.title = `文件当前不存在于工作区：${displayPath}`;
    if (typeof options?.onUnresolvedFileMention === "function") {
      options.onUnresolvedFileMention(element, displayPath);
    }
    return true;
  }
  const rawLine = Number(element.dataset?.pendingFileLine) || null;
  const reference = localFileReference(rawPath, true, false, { decode: false });
  // 普通正文隐式文件路径绝不把目录当文件链接升级，防止 `"src"` 类目录名误变可点击文件。
  const ordinaryExists = exists && resolvedKind !== "directory";
  if (ordinaryExists && reference) {
    const isCode = element.tagName === "CODE";
    const link = document.createElement("a");
    link.className = `local-file-reference message-file-reference message-file-reference--implicit${isCode ? " message-file-reference--code" : ""}`;
    link.href = "#project-file";
    link.dataset.localFilePath = reference.path;
    const line = rawLine || reference.line || null;
    if (line) link.dataset.localFileLine = String(line);
    link.title = reference.path;
    const label = document.createElement("span");
    label.className = "message-file-label";
    const rawLabel = (element.textContent || "").trim();
    label.textContent = rawLabel || reference.name;
    link.append(label);
    element.replaceWith(link);
    bindSingleLocalFileReference(link, options);
    return true;
  }
  if (element.tagName === "CODE") {
    element.classList.remove("pending-file-reference");
    if (!element.classList.length) element.removeAttribute("class");
    element.removeAttribute("data-pending-file-path");
    element.removeAttribute("data-pending-file-line");
  } else {
    element.replaceWith(document.createTextNode(element.textContent || ""));
  }
  return true;
}

export interface PendingFileReferencesResolveOptions {
  readonly canVerifyPaths?: () => boolean;
  readonly isOwnerReady?: () => boolean;
  readonly isDisposed?: () => boolean;
  readonly getOwnerKey?: () => string | null;
  readonly ownsKey?: (ownerKey: string | null) => boolean;
  readonly peekPathExists?: (path: string, options?: { readonly includeDirectories?: boolean }) => ImplicitFileVerdict;
  readonly probePaths?: (paths: readonly string[], options?: { readonly includeKinds?: boolean }) => Promise<Map<string, ImplicitFileVerdict> | null>;
  readonly bindOptions?: LocalFileReferenceBindOptions;
  readonly onSettled?: (settledCount: number) => void;
}

export interface ImplicitFileRefProberLike {
  readonly canVerifyPaths?: () => boolean;
  readonly isOwnerReady?: () => boolean;
  readonly getOwnerKey?: () => string | null;
  readonly ownsKey?: (ownerKey: string | null) => boolean;
  readonly peekPathExists?: (path: string, options?: { readonly includeDirectories?: boolean }) => ImplicitFileVerdict;
  readonly resolveImplicitFileRef?: (path: string, options?: { readonly includeDirectories?: boolean }) => ImplicitFileVerdict;
  readonly probePaths?: (paths: readonly string[], options?: { readonly includeKinds?: boolean }) => Promise<Map<string, ImplicitFileVerdict> | null>;
}

/**
 * 按 6072e9be6 恢复（LP-0610）：旧位置 assets/harness/features/local-files.js:250-450。
 * 将 workspacePathsExist 能力门控与双桶批量探活器（localFileMenuController）适配为 resolvePendingFileReferencesInRoot 选项。
 */
export function createImplicitFileRefResolveOptions(
  prober: ImplicitFileRefProberLike | null | undefined,
  extra: {
    readonly bindOptions?: LocalFileReferenceBindOptions;
    readonly isDisposed?: () => boolean;
    readonly onSettled?: (settledCount: number) => void;
  } = {},
): PendingFileReferencesResolveOptions {
  const peekFn = prober?.peekPathExists ?? prober?.resolveImplicitFileRef;
  return {
    canVerifyPaths: prober?.canVerifyPaths ? () => prober.canVerifyPaths!() === true : undefined,
    isOwnerReady: prober?.isOwnerReady,
    isDisposed: extra.isDisposed,
    getOwnerKey: prober?.getOwnerKey,
    ownsKey: key => {
      if (extra.isDisposed?.()) return false;
      return prober?.ownsKey ? prober.ownsKey(key) : true;
    },
    peekPathExists: peekFn ? (filePath, options) => peekFn.call(prober, filePath, options) : undefined,
    probePaths: prober?.probePaths ? (paths, options) => prober.probePaths!.call(prober, paths, options) : undefined,
    bindOptions: extra.bindOptions,
    onSettled: extra.onSettled,
  };
}

function isSettledImplicitFileVerdict(verdict: ImplicitFileVerdict | undefined): verdict is boolean | { readonly exists?: boolean; readonly kind?: string } {
  if (typeof verdict === "boolean") return true;
  return verdict !== null && typeof verdict === "object" && typeof verdict.exists === "boolean";
}

function normalizeOrdinaryImplicitVerdict(verdict: ImplicitFileVerdict | undefined): ImplicitFileVerdict {
  if (verdict !== null && typeof verdict === "object") {
    return verdict.exists === true && verdict.kind !== "directory";
  }
  return verdict ?? null;
}

// 按 6072e9be6 恢复（LP-0303）：旧位置 assets/harness/features/messages/media.js:515-613；
// 对容器内待校验隐式文件路径与 @path 提及执行同步缓存直定 + 异步双桶（withDirs / fileOnly）批量探活与原位定态升级，
// 跳过流式活跃块（[data-streaming-active-block='true']）并校验会话归属防跨会话串台。
export async function resolvePendingFileReferencesInRoot(
  root: ParentNode | null,
  options: PendingFileReferencesResolveOptions | null = null,
  retryDepth = 0,
): Promise<number> {
  if (!root?.querySelectorAll || !root.querySelector?.("[data-pending-file-path]")) return 0;
  if (options?.isDisposed?.()) return 0;
  if (options?.canVerifyPaths && !options.canVerifyPaths()) return 0;
  if (options?.isOwnerReady && !options.isOwnerReady()) return 0;
  const pendingNodes = [...root.querySelectorAll<HTMLElement>("[data-pending-file-path]")].filter(el => !el.closest?.("[data-streaming-active-block='true']"));
  if (!pendingNodes.length) return 0;

  const capturedOwnerKey = options?.getOwnerKey?.() ?? null;
  const bindOpts = options?.bindOptions ?? {};
  const mentionNodes: HTMLElement[] = [];
  const mentionPaths = new Set<string>();
  const ordinaryNodes: HTMLElement[] = [];
  const ordinaryPaths = new Set<string>();
  let settledCount = 0;

  for (const el of pendingNodes) {
    const path = el.dataset?.pendingFilePath || "";
    if (!path) continue;
    const isMention = el.dataset?.pendingFileMention === "true";
    // 严格拆分两桶探活与缓存：@ 提及走 withDirs（includeDirectories: true），
    // 普通隐式路径走 fileOnly（includeDirectories: false），恢复 harness_roots 与工作区外绝对路径探测。（LP-0303 按 6072e9be6 恢复）
    const cached = options?.peekPathExists?.(path, { includeDirectories: isMention });
    if (isSettledImplicitFileVerdict(cached)) {
      const verdict = isMention ? cached : normalizeOrdinaryImplicitVerdict(cached);
      if (settlePendingFileReference(el, verdict, { ...bindOpts, allowDetached: true })) {
        settledCount += 1;
      }
    } else if (isMention) {
      mentionNodes.push(el);
      mentionPaths.add(path);
    } else {
      ordinaryNodes.push(el);
      ordinaryPaths.add(path);
    }
  }

  if (settledCount > 0 && !options?.isDisposed?.()) {
    options?.onSettled?.(settledCount);
  }
  if ((!mentionPaths.size && !ordinaryPaths.size) || typeof options?.probePaths !== "function") {
    return settledCount;
  }

  const pathsEpochBeforeProbe = getSettledMarkdownPathsEpoch();
  const mentionProbe = mentionPaths.size ? options.probePaths([...mentionPaths], { includeKinds: true }) : Promise.resolve(null);
  const ordinaryProbe = ordinaryPaths.size ? options.probePaths([...ordinaryPaths]) : Promise.resolve(null);
  const [mentionResults, ordinaryResults] = await Promise.all([mentionProbe, ordinaryProbe]);

  if (options?.isDisposed?.()) {
    return settledCount;
  }
  if (capturedOwnerKey && typeof options.ownsKey === "function" && !options.ownsKey(capturedOwnerKey)) {
    return settledCount;
  }

  let asyncSettled = 0;
  if (mentionNodes.length && mentionResults instanceof Map && mentionResults.size) {
    for (const el of mentionNodes) {
      if (el.closest?.("[data-streaming-active-block='true']")) continue;
      const verdict = mentionResults.get(el.dataset?.pendingFilePath || "");
      if (isSettledImplicitFileVerdict(verdict) && settlePendingFileReference(el, verdict, bindOpts)) {
        asyncSettled += 1;
      }
    }
  }
  if (ordinaryNodes.length && ordinaryResults instanceof Map && ordinaryResults.size) {
    for (const el of ordinaryNodes) {
      if (el.closest?.("[data-streaming-active-block='true']")) continue;
      const raw = ordinaryResults.get(el.dataset?.pendingFilePath || "");
      const verdict = normalizeOrdinaryImplicitVerdict(raw);
      if (isSettledImplicitFileVerdict(verdict) && settlePendingFileReference(el, verdict, bindOpts)) {
        asyncSettled += 1;
      }
    }
  }
  if (asyncSettled > 0) {
    settledCount += asyncSettled;
    if (!options.isDisposed?.()) {
      options.onSettled?.(asyncSettled);
    }
  }
  if (
    retryDepth < 1 &&
    getSettledMarkdownPathsEpoch() !== pathsEpochBeforeProbe &&
    !options.isDisposed?.() &&
    root.querySelector?.("[data-pending-file-path]")
  ) {
    // UI-050（4.1-1 冷启自愈 / F4）：首屏 HTTP 发起 paths-exist 期间若遇 ws.onopen->onResyncAll 或 workspace/changed 推进 pathsEpoch
    // 导致全部或单桶在途批次按 epoch 作废返回空 Map，只要容器仍有残留待定节点且归属与挂载仍有效，沿最新 epoch 受控单次补探（零定时器，不重试网络失败）。
    settledCount += await resolvePendingFileReferencesInRoot(root, options, retryDepth + 1);
  }
  return settledCount;
}
