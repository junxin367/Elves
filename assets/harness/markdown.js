import { localFileReference } from "./file-reference.js";
import { icon } from "./ui/icons.js";
import { activePopup, closePopup, openPopup } from "./ui/popup.js";

// 格式增强不属于登录和会话请求的启动依赖；未就绪时只显示安全的纯文本。
const stateEvent = "codex-elves-markdown-state";
const maximumRetries = 2;
let renderer = null;
let loading = null;
let status = "deferred";
let attempt = 0;
const modules = new Map();

const escapeHtml = value => String(value ?? "")
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;");

function updateFallbackStatus() {
  for (const node of document.querySelectorAll(".markdown-deferred-status")) {
    node.textContent = status === "failed"
      ? "格式加载失败，正文仍可阅读" : "正在加载正文格式…";
  }
  for (const button of document.querySelectorAll(".markdown-load-retry")) {
    button.hidden = status !== "failed";
    button.disabled = status === "loading";
    button.textContent = attempt >= maximumRetries ? "刷新后重试格式加载" : "重试格式加载";
  }
  window.dispatchEvent(new CustomEvent(stateEvent, { detail: { status } }));
}

function loadModule(path) {
  if (!modules.has(path)) {
    const suffix = attempt ? `?retry=${attempt}` : "";
    const request = import(`./${path}${suffix}`);
    modules.set(path, request);
    void request.catch(() => {
      if (modules.get(path) === request) modules.delete(path);
    });
  }
  return modules.get(path);
}

function loadRenderer({ retry = false } = {}) {
  if (renderer) return Promise.resolve(renderer);
  if (loading) return loading;
  if (status === "failed" && !retry) return Promise.resolve(null);
  if (retry && attempt >= maximumRetries) return Promise.resolve(null);
  if (retry) attempt++;
  status = "loading";
  updateFallbackStatus();
  // 失败模块可能被当前文档记住；手动重试使用有限次数的新 URL。
  // 依赖分别导入，避免重试入口仍引用同一失败的静态依赖图。
  loading = Promise.all([
    loadModule("markdown-renderer.js"),
    loadModule("vendor/marked.esm.js"),
    loadModule("vendor/dompurify.esm.js")
  ]).then(([module, marked, purify]) => {
    renderer = module.createMarkdownRenderer({
      marked: marked.marked,
      Marked: marked.Marked,
      Renderer: marked.Renderer,
      createDOMPurify: purify.default
    });
    status = "ready";
    updateFallbackStatus();
    window.dispatchEvent(new Event("codex-elves-markdown-ready"));
    return renderer;
  }).catch(() => {
    status = "failed";
    updateFallbackStatus();
    return null;
  }).finally(() => { loading = null; });
  return loading;
}

export function isMarkdownRendererReady() {
  return !!renderer;
}

export function markdown(text, remoteImages = [], options = {}) {
  if (renderer) return renderer.markdown(text, remoteImages, options);
  const source = String(text ?? "");
  if (!source) return "";
  void loadRenderer();
  const plain = options.userMessage ? source : source.replace(/\uE200[^\uE201]*\uE201/g, "");
  if (options.inline) return escapeHtml(plain);
  const message = status === "failed" ? "格式加载失败，正文仍可阅读" : "正在加载正文格式…";
  const retryLabel = attempt >= maximumRetries ? "刷新后重试格式加载" : "重试格式加载";
  return `<div class="markdown-plain-text">${escapeHtml(plain)}</div>`
    + `<div class="markdown-deferred"><span class="markdown-deferred-status">${message}</span>`
    + `<button class="ui-button ui-button--text ui-button--sm ui-button--compact markdown-load-retry text-button" type="button"${status === "failed" ? "" : " hidden"}>${retryLabel}</button></div>`;
}

export function markdownBlocks(text, remoteImages = [], options = {}) {
  if (renderer?.markdownBlocks) return renderer.markdownBlocks(text, remoteImages, options);
  void loadRenderer();
  return null;
}

// 用户确认采用 Codex App 原版 L1 链接流式防跳变策略（D5=L1）并同步补齐未闭合 ** / ~~ / 裸路径行号护栏：
// 1. 仅在流式渲染展示层调用，绝不修改 turns / live-store 中的真实原始文本；
// 2. 未闭合的 [标签](URL... 与 ![alt](... 在 ) 到达前暂隐，消除 GFM 半截蓝链暴涨、renderPaths 重影与长路径坍缩；
// 3. 裸本地文件路径尾部不完整的 : / # / #L 在数字到达前暂隐，消除行号微闪；
// 4. 最后一行未闭合的 ** / ~~ 在已有非空白正文时临时补全，避免流式期间裸露星号。
const STREAM_TRAILING_IMAGE_RE = /(^|\n)[^\S\n]*!\[[^\]\n]*(?:\](?:\([^)\n]*)?)?\s*$/u;
const STREAM_INCOMPLETE_CITATION_RE = /\uE200[^\uE201]*$/u;
const STREAM_TRAIL_LINE_SUFFIX_RE = /((?:file:\/\/\/|\/?[a-z]:[\\/]|\.{1,2}[\\/]|\/)?[\p{L}\p{N}_.@+~-]+(?:[\\/][\p{L}\p{N}_.@+~-]+)*)(:|#L?)$/iu;
const STREAM_PUNCT_OR_SYM_RE = /[\p{P}\p{S}]/u;
const STREAM_CJK_NON_PUNCT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC\u3005-\u3007\uFF66-\uFF9F]/u;
// 排除顿号、逗号、句号、分号、闭合引号/括号等绝不作为加粗开头的字符，防止“如 **、~~ 等符号”在流式态被误补成加粗。
const STREAM_NON_OPEN_AFTER_DELIM_RE = /[、，。；：！？,.;!?/\\\]\)>}”’」』】）》]/u;
const STREAM_ASCII_IDENT_RE = /[A-Za-z0-9_]/;
const STREAM_URL_PREFIX_RE = /^https?:\/\/[^\s<>\])"']+/iu;

function advanceFenceState(openFence, trimmedLine) {
  const match = trimmedLine.match(/^(`{3,}|~{3,})(.*)$/u);
  if (!match) return openFence;
  const marker = match[1][0];
  const length = match[1].length;
  const info = match[2];
  if (!openFence) {
    if (marker === "`" && info.includes("`")) return null;
    return { marker, length };
  }
  if (openFence.marker === marker && length >= openFence.length && !info.trim()) return null;
  return openFence;
}

function advanceInlineCode(line, start, openLength) {
  let end = start + 1;
  while (line[end] === "`") end++;
  const len = end - start;
  if (openLength != null) return { end, openLength: len === openLength ? null : openLength };
  return { end, openLength: len };
}

function scanCodeState(text) {
  let openFence = null;
  let inlineLength = null;
  let lastLineInitialInlineLength = null;
  const lines = text.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    if (idx === lines.length - 1) lastLineInitialInlineLength = inlineLength;
    const wasFenced = openFence != null;
    openFence = advanceFenceState(openFence, rawLine.trimStart());
    if (!wasFenced && openFence == null) {
      let i = rawLine.indexOf("`");
      while (i >= 0) {
        const next = advanceInlineCode(rawLine, i, inlineLength);
        inlineLength = next.openLength;
        i = rawLine.indexOf("`", next.end);
      }
    }
  }
  return { openFence, inlineLength, lastLineInitialInlineLength };
}

function isEscapedAt(str, index) {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && str[i] === "\\"; i--) slashes++;
  return slashes % 2 === 1;
}

function findMatchingDelim(str, start, openCh, closeCh) {
  let depth = 0;
  let inlineLength = null;
  let quote = null;
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (openCh === "[" && ch === "`") {
      const next = advanceInlineCode(str, i, inlineLength);
      inlineLength = next.openLength;
      i = next.end - 1;
      continue;
    }
    if (inlineLength != null) continue;
    if (ch === "\\") { i++; continue; }
    if (quote != null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (openCh === "(" && (ch === "<" || ch === "\"" || ch === "'")
        && (i === start + 1 || /\s/u.test(str[i - 1] || ""))) {
      quote = ch === "<" ? ">" : ch;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh && --depth === 0) return i;
  }
  return -1;
}

function trimUnclosedLinkTail(text, initialInlineLength = null) {
  const lineStart = text.lastIndexOf("\n") + 1;
  const line = text.slice(lineStart);
  if (!line.includes("[") || /^(?: {4}|\t)/u.test(line)) return text;
  const taskPrefix = line.match(/^\s*(?:[-+*]|\d+[.)])\s+/u)?.[0] || null;
  let inlineLength = initialInlineLength;
  let tickPos = line.indexOf("`");
  for (let i = line.indexOf("["); i >= 0; i = line.indexOf("[", i + 1)) {
    while (tickPos >= 0 && tickPos < i) {
      const next = advanceInlineCode(line, tickPos, inlineLength);
      inlineLength = next.openLength;
      tickPos = line.indexOf("`", next.end);
    }
    if (inlineLength != null || isEscapedAt(line, i)) continue;
    const isImage = i > 0 && line[i - 1] === "!" && !isEscapedAt(line, i - 1);
    const cutStart = isImage ? i - 1 : i;
    const closeBracket = findMatchingDelim(line, i, "[", "]");
    // 放行任务列表勾选框 `- [ ]` / `- [x]`
    if (!isImage && closeBracket >= 0 && taskPrefix && i === taskPrefix.length
        && /^\[[ xX]\]$/u.test(line.slice(i, closeBracket + 1))) {
      i = closeBracket;
      continue;
    }
    // 未闭合的 `[` 或行内未闭合图片 `![...` 暂隐；已闭合的纯 `[0]` / `[NOTE]` 直接保留不闪烁。
    if (closeBracket < 0) {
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

function trimTrailingIncompletePathLineSuffix(text) {
  const lineStart = text.lastIndexOf("\n") + 1;
  const line = text.slice(lineStart);
  const match = line.match(STREAM_TRAIL_LINE_SUFFIX_RE);
  if (!match) return text;
  // 排除 https://example.com/foo/bar.js: 等网络 URL 尾部被误当作相对路径截断。
  if (match.index > 0 && /[\p{L}\p{N}_@:/\\.-]/u.test(line[match.index - 1])) return text;
  const candidate = match[1];
  if (!localFileReference(candidate, false, false)) return text;
  return text.slice(0, text.length - match[2].length);
}

const STREAM_C_POINTER_TYPE_RE = /(?:^|[\s(,;:[{：:])(?:(?:void|char|short|int|long|float|double|signed|unsigned|bool|_Bool|const|volatile|restrict|static|extern|auto|struct|union|enum|class|typename|size_t|ssize_t|ptrdiff_t|intptr_t|uintptr_t|u?int(?:8|16|32|64)_t|wchar_t|char(?:8|16|32)_t|FILE|HANDLE|PVOID|LPVOID|T)|[a-z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*|[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+)\s+$/u;
const STREAM_CODE_POINTER_TAIL_RE = /^[A-Za-z_][A-Za-z0-9_]*\s*(?:=|;|,|\)|\]|\+\+|--|->|\.)/u;

function isInsideFunctionCallParens(line, pos) {
  let depth = 0;
  for (let i = pos - 1; i >= 0; i--) {
    const ch = line[i];
    if (ch === ")") depth++;
    else if (ch === "(") {
      if (depth === 0) {
        return i > 0 && /[A-Za-z0-9_.\])]/.test(line[i - 1]);
      }
      depth--;
    }
  }
  return false;
}

function isPureAsciiParenExponentBase(line, closeParenPos) {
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

function isStreamDelimiterLeftFlanking(prevChar, nextChar, line, openPos, delim) {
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
  return !prevChar || /\s/u.test(prevChar) || STREAM_PUNCT_OR_SYM_RE.test(prevChar)
    || STREAM_CJK_NON_PUNCT_RE.test(prevChar);
}

function isStreamDelimiterRightFlanking(prevChar, nextChar) {
  if (!prevChar || /\s/u.test(prevChar)) return false;
  const prevIsPunct = STREAM_PUNCT_OR_SYM_RE.test(prevChar);
  if (!prevIsPunct) return true;
  return !nextChar || /\s/u.test(nextChar) || STREAM_PUNCT_OR_SYM_RE.test(nextChar)
    || STREAM_CJK_NON_PUNCT_RE.test(nextChar);
}

function countStandaloneSingleStars(segment) {
  let count = 0;
  let inlineLength = null;
  for (let i = 0; i < segment.length; i++) {
    if (segment[i] === "`") {
      const next = advanceInlineCode(segment, i, inlineLength);
      inlineLength = next.openLength;
      i = next.end - 1;
      continue;
    }
    if (inlineLength != null) continue;
    if (segment[i] === "*" && !isEscapedAt(segment, i) && segment[i - 1] !== "*" && segment[i + 1] !== "*") {
      count++;
    }
  }
  return count;
}

function autoCloseLineDelimiter(text, delim, initialInlineLength = null) {
  const lineStart = text.lastIndexOf("\n") + 1;
  const line = text.slice(lineStart);
  if (!line.includes(delim) || /^(?: {4}|\t)/u.test(line)) return text;
  const ch0 = delim[0];
  let inlineLength = initialInlineLength;
  let openAt = -1;
  let multipleUnclosed = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "`") {
      const next = advanceInlineCode(line, i, inlineLength);
      inlineLength = next.openLength;
      i = next.end - 1;
      continue;
    }
    if (inlineLength != null) continue;
    // 跳过 Markdown 链接目标 ](...) 与裸 URL，防止 https://example.com/** 触发错误补全。
    if (line[i] === "]" && line[i + 1] === "(") {
      const closeParen = findMatchingDelim(line, i + 1, "(", ")");
      if (closeParen >= 0) { i = closeParen; continue; }
    }
    if ((line[i] === "h" || line[i] === "H") && STREAM_URL_PREFIX_RE.test(line.slice(i))) {
      const urlMatch = line.slice(i).match(STREAM_URL_PREFIX_RE);
      if (urlMatch) { i += urlMatch[0].length - 1; continue; }
    }
    if (line.startsWith(delim, i) && !isEscapedAt(line, i)
        && line[i - 1] !== ch0 && line[i + delim.length] !== ch0) {
      const prevChar = i > 0 ? line[i - 1] : "";
      const nextChar = i + delim.length < line.length ? line[i + delim.length] : "";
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
  const canMergeHalfStar = delim === "**"
    && trimmed.length >= 2
    && trimmed.endsWith("*")
    && !trimmed.endsWith("**")
    && !/\s/u.test(trimmed[trimmed.length - 2])
    && !isEscapedAt(trimmed, trimmed.length - 1)
    && singleStarCount % 2 === 1;
  // 若尾段内部存在未闭合的独立单 *（如“这里有 **ptr 和 *r”）且非末尾半星，禁止强行补 ** 以防错配出 *<em>...</em>*。
  if (delim === "**" && !canMergeHalfStar && singleStarCount % 2 === 1) return text;
  const suffix = canMergeHalfStar ? "*" : delim;
  return `${trimmed}${suffix}${text.slice(trimmed.length)}`;
}

export function stabilizeStreamingMarkdown(text) {
  const source = String(text ?? "");
  if (!source) return "";
  let out = source.replace(STREAM_INCOMPLETE_CITATION_RE, "");
  if (!out) return "";
  const state = scanCodeState(out);
  // 围栏代码块、跨行未闭合行内代码或 4 空格/Tab 缩进代码块内原样透传，绝不篡改代码内容。
  if (state.openFence != null || state.inlineLength != null) return out;
  const lastLine = out.slice(out.lastIndexOf("\n") + 1);
  if (/^(?: {4}|\t)/u.test(lastLine)) return out;
  if (out.includes("![")) out = out.replace(STREAM_TRAILING_IMAGE_RE, (_m, lead) => lead);
  out = trimUnclosedLinkTail(out, state.lastLineInitialInlineLength);
  out = trimTrailingIncompletePathLineSuffix(out);
  out = autoCloseLineDelimiter(out, "**", state.lastLineInitialInlineLength);
  out = autoCloseLineDelimiter(out, "~~", state.lastLineInitialInlineLength);
  return out;
}

export function renderMermaidBlocks(node, onRender, withLayout, onPreview) {
  renderer?.renderMermaidBlocks(node, onRender, withLayout, onPreview);
}
export function releaseMermaidBlocks(node) {
  renderer?.releaseMermaidBlocks(node);
}

const anchorIgnored = "[hidden],button,textarea,input,.code-header,.markdown-deferred,.transcript-checking-notice";
const anchorCharacters = value => [...String(value).matchAll(/[\p{L}\p{N}]/gu)];
const anchorText = value => String(value).replace(/[^\p{L}\p{N}]/gu, "");

function characterRect(node, offset) {
  if (!node?.isConnected || !node.length) return null;
  const range = document.createRange();
  range.setStart(node, Math.min(offset, node.length - 1));
  range.setEnd(node, Math.min(offset + 1, node.length));
  const rect = range.getBoundingClientRect();
  return rect.width && rect.height ? rect : null;
}

function anchorContext(node, offset, scope) {
  const contextStart = Math.max(0, offset - 128);
  const characters = anchorCharacters(node.textContent.slice(contextStart, offset + 192));
  const index = characters.findIndex(character => character.index >= offset - contextStart);
  const position = index < 0 ? characters.length : index;
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  let source = "", sourceOffset = 0;
  for (let current; (current = walker.nextNode());) {
    if (current.parentElement?.closest(anchorIgnored)) continue;
    if (current === node) sourceOffset = source.length + anchorText(current.textContent.slice(0, offset)).length;
    source += anchorText(current.textContent);
  }
  return {
    before: characters.slice(Math.max(0, position - 32), position).map(character => character[0]).join(""),
    after: characters.slice(position, position + 48).map(character => character[0]).join(""),
    source, sourceOffset
  };
}

function readingAnchor(root, { includeContext = true } = {}) {
  const box = root.getBoundingClientRect();
  if (!box.height || !box.width) return null;
  const notice = root.querySelector(":scope > .transcript-checking-notice")?.getBoundingClientRect();
  const top = Math.max(box.top, notice?.bottom || box.top), bottom = box.bottom;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  // 常见浏览器先命中视口首行，避免每次图片完成都遍历整段已读历史。
  let pointNode = null;
  for (const x of [box.left + 24, box.left + box.width / 2]) {
    const y = Math.min(bottom - 1, top + 2);
    const point = document.caretPositionFromPoint?.(x, y);
    const range = point ? null : document.caretRangeFromPoint?.(x, y);
    const candidate = point?.offsetNode || range?.startContainer;
    const offset = point?.offset ?? range?.startOffset ?? 0;
    if (candidate?.nodeType !== Node.TEXT_NODE || !root.contains(candidate)
        || candidate.parentElement?.closest(anchorIgnored)) continue;
    const rect = characterRect(candidate, Math.min(offset, candidate.length - 1));
    if (rect && rect.bottom > top && rect.top < bottom) { pointNode = candidate; break; }
  }
  if (pointNode) walker.currentNode = pointNode;
  for (let node = pointNode || walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.trim() || node.parentElement?.closest(anchorIgnored)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    if (![...range.getClientRects()].some(rect => rect.height && rect.bottom > top && rect.top < bottom)) continue;
    // 找到视口内第一行的字符；长消息不能只保存整条消息的顶部。
    let left = 0, right = node.length - 1;
    while (left < right) {
      const middle = Math.floor((left + right) / 2), rect = characterRect(node, middle);
      if (rect && rect.bottom > top) right = middle;
      else left = middle + 1;
    }
    let offset = left, rect = characterRect(node, offset);
    // 换行符自身没有矩形，最多跨过当前空白段。
    while (!rect && offset < Math.min(node.length - 1, left + 128)) rect = characterRect(node, ++offset);
    if (!rect || rect.top >= bottom || rect.bottom <= top) continue;
    const scope = node.parentElement.closest(".markdown") || node.parentElement.closest("[data-key],.turn") || node.parentElement;
    return {
      node, offset, scope, top: rect.top - box.top,
      ...(includeContext ? anchorContext(node, offset, scope) : {}),
      scopeTop: scope.getBoundingClientRect().top - box.top
    };
  }
  const node = [...root.querySelectorAll("[data-key],.turn")].find(candidate => {
    const rect = candidate.getBoundingClientRect();
    return rect.height && rect.bottom > top && rect.top < bottom;
  });
  return node ? { scope: node, scopeTop: node.getBoundingClientRect().top - box.top } : null;
}

function replacementCharacter(anchor) {
  const scope = anchor.scope;
  if (!scope?.isConnected) return null;
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT), segments = [];
  let text = "";
  for (let node; (node = walker.nextNode());) {
    if (node.parentElement?.closest(anchorIgnored)) continue;
    const characters = anchorCharacters(node.textContent);
    if (!characters.length) continue;
    const positions = [];
    let normalized = "";
    for (const character of characters) { positions.push(normalized.length); normalized += character[0]; }
    segments.push({ node, start: text.length, characters, positions });
    text += normalized;
  }
  // 原始文本中的 Markdown 标点在格式化后消失；匹配正文字符及上下文。
  const candidates = [
    [anchor.before + anchor.after, anchor.before.length],
    [anchor.after, 0], [anchor.before, anchor.before.length],
    [anchor.after.slice(0, 20), 0], [anchor.before.slice(-20), Math.min(20, anchor.before.length)]
  ];
  for (const [query, delta] of candidates) {
    if (query.length < 6) continue;
    const previous = [], matches = [];
    for (let index = anchor.source?.indexOf(query); index >= 0; index = anchor.source.indexOf(query, index + 1))
      previous.push(index);
    for (let index = text.indexOf(query); index >= 0; index = text.indexOf(query, index + 1)) {
      matches.push(index);
    }
    // 链接目的地址等会从正文消失，不能用原始字符比例选择重复段落。
    // 同一上下文的数量一致时，按原出现序号恢复；数量变化则换上下文或退回容器。
    const ordinal = previous.indexOf(anchor.sourceOffset - delta);
    if (ordinal < 0 || matches.length !== previous.length) continue;
    const found = matches[ordinal] + delta;
    const segment = segments.findLast(value => value.start <= found);
    if (segment) {
      const index = segment.positions.findLastIndex(position => position <= found - segment.start);
      const character = segment.characters[Math.max(0, index)];
      return { node: segment.node, offset: character.index };
    }
  }
  return null;
}

export function captureReadingAnchor(root, { includeContext = false } = {}) {
  if (!root?.isConnected || !(root.clientHeight > 0)) return null;
  return readingAnchor(root, { includeContext });
}

export function restoreReadingAnchor(root, anchor) {
  if (!root?.isConnected || !anchor?.scope?.isConnected || !root.contains(anchor.scope)) return false;
  const character = !anchor.node ? null : anchor.node.isConnected && root.contains(anchor.node)
    ? anchor : anchor.source != null ? replacementCharacter(anchor) : null;
  const rect = character ? characterRect(character.node, character.offset) : null;
  const delta = (rect ? rect.top : anchor.scope.getBoundingClientRect().top)
    - root.getBoundingClientRect().top - (rect ? anchor.top : anchor.scopeTop);
  if (!Number.isFinite(delta)) return false;
  if (Math.abs(delta) >= 0.5) root.scrollTop += delta;
  return true;
}

export function withStableMessageLayout(root, change, { follow = false, onScrollChange = null } = {}) {
  if (!root?.isConnected) return change();
  const beforeTop = root.scrollTop;
  const anchor = follow ? null : readingAnchor(root, { includeContext: true });
  try { return change(); }
  finally {
    if (root.isConnected) {
      if (follow) root.scrollTop = root.scrollHeight;
      else if (anchor) restoreReadingAnchor(root, anchor);
      if (Math.abs(root.scrollTop - beforeTop) >= 0.5) onScrollChange?.(root, beforeTop);
    }
  }
}

// 用户要求 PC 端主会话在打开/隐藏右侧标签页、拖拽调宽或窗口缩放导致宽度变化时，
// 保持用户此前正在阅读的内容不跑偏；需同时避开 .messages 的 overflow-anchor:none 与程序改 scrollTop 引发的 onscroll 误判。
export function createWidthScrollAnchor({
  getRoot, isFollowing, onAdjust,
  capture = captureReadingAnchor, restore = restoreReadingAnchor
} = {}) {
  let lastWidth = 0, lastScrollTop = null, pinnedAnchor = null, pinnedFollow = null, cachedAnchor = null;
  let preserveDepth = 0, refreshFrame = null, suppressScroll = null;
  const readScrollTop = root => (root && Number.isFinite(root.scrollTop) ? root.scrollTop : null);
  const cancelRefresh = () => {
    if (refreshFrame == null) return;
    if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(refreshFrame);
    else clearTimeout(refreshFrame);
    refreshFrame = null;
  };
  const clearSuppression = () => {
    if (!suppressScroll) return;
    clearTimeout(suppressScroll.timer);
    suppressScroll = null;
  };
  const armSuppression = (root, beforeTop) => {
    if (!root || !Number.isFinite(beforeTop) || Math.abs(root.scrollTop - beforeTop) < 0.5) return;
    clearSuppression();
    suppressScroll = {
      top: root.scrollTop,
      timer: setTimeout(() => { suppressScroll = null; }, 80)
    };
  };
  const apply = (root, anchor, follow, beforeTop = readScrollTop(root)) => {
    // 以宽度变化前的 scrollTop 作为基准，确保容器变宽触发浏览器同步 clamp 时同样武装 suppressScroll。
    const baseline = Number.isFinite(beforeTop) ? beforeTop : root.scrollTop;
    if (follow) root.scrollTop = root.scrollHeight;
    else if (anchor) restore(root, anchor);
    armSuppression(root, baseline);
    lastScrollTop = readScrollTop(root);
    onAdjust?.(root);
  };
  const refreshNow = () => {
    refreshFrame = null;
    const root = getRoot?.();
    if (!root?.isConnected || !(root.clientHeight > 0)) return;
    if (root.clientWidth > 0) lastWidth = root.clientWidth;
    lastScrollTop = readScrollTop(root);
    if (isFollowing?.()) { cachedAnchor = null; return; }
    cachedAnchor = capture(root, { includeContext: false });
  };
  const scheduleRefresh = () => {
    if (pinnedAnchor || refreshFrame != null) return;
    if (typeof requestAnimationFrame === "function") refreshFrame = requestAnimationFrame(refreshNow);
    else refreshFrame = setTimeout(refreshNow, 0);
  };
  return {
    preserve(change) {
      if (preserveDepth > 0) return change();
      const root = getRoot?.();
      if (!root?.isConnected || !(root.clientHeight > 0)) return change();
      const beforeWidth = root.clientWidth;
      // 在执行布局变更前记录 scrollTop，捕获变宽重排自动 clamp 造成的异步 scroll 事件。
      const beforeTop = root.scrollTop;
      const follow = pinnedFollow != null ? pinnedFollow : !!isFollowing?.();
      const anchor = follow ? null : (pinnedAnchor || capture(root, { includeContext: false }) || cachedAnchor);
      preserveDepth++;
      try { return change(); }
      finally {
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
    beginDrag() {
      const root = getRoot?.();
      cancelRefresh();
      if (!root?.isConnected || !(root.clientHeight > 0)) { pinnedAnchor = null; pinnedFollow = null; return; }
      if (root.clientWidth > 0) lastWidth = root.clientWidth;
      lastScrollTop = readScrollTop(root);
      pinnedFollow = !!isFollowing?.();
      pinnedAnchor = pinnedFollow ? null : (capture(root, { includeContext: false }) || cachedAnchor);
    },
    endDrag() {
      const retained = pinnedAnchor;
      pinnedAnchor = null; pinnedFollow = null;
      if (retained) cachedAnchor = retained;
    },
    handleResize() {
      const root = getRoot?.();
      if (!root?.isConnected || !(root.clientHeight > 0)) return false;
      const width = root.clientWidth;
      if (!(width > 0)) return false;
      // ResizeObserver 触发时浏览器可能已完成重排 clamp，以已跟踪的稳定 lastScrollTop 作为位移基准。
      const beforeTop = Number.isFinite(lastScrollTop) ? lastScrollTop : root.scrollTop;
      const widthChanged = lastWidth > 0 && Math.abs(width - lastWidth) >= 1;
      lastWidth = width;
      if (!widthChanged) {
        lastScrollTop = readScrollTop(root);
        if (!isFollowing?.() && !cachedAnchor && !pinnedAnchor)
          cachedAnchor = capture(root, { includeContext: false });
        return false;
      }
      const follow = pinnedFollow != null ? pinnedFollow : !!isFollowing?.();
      const anchor = follow ? null : (pinnedAnchor || cachedAnchor);
      apply(root, anchor, follow, beforeTop);
      return true;
    },
    // 供外部程序化滚动（图片/Mermaid 布局稳定、Markdown 重渲、高度变化二次贴底）同步刷新抑制窗口与基准位置，避免拖拽调宽期间误解除锚点锁定。
    noteProgrammaticScroll(target = getRoot?.(), beforeTop = null) {
      const root = target || getRoot?.();
      if (!root?.isConnected) return;
      const top = readScrollTop(root);
      if (top == null) return;
      if (Number.isFinite(beforeTop) && Math.abs(top - beforeTop) < 0.5) {
        lastScrollTop = top;
        return;
      }
      clearSuppression();
      suppressScroll = {
        top,
        timer: setTimeout(() => { suppressScroll = null; }, 80)
      };
      lastScrollTop = top;
    },
    consumeProgrammaticScroll(root) {
      if (!suppressScroll || !root) return false;
      const matched = Math.abs(root.scrollTop - suppressScroll.top) <= 1.5;
      clearSuppression();
      if (matched) lastScrollTop = readScrollTop(root);
      return matched;
    },
    onUserScroll() {
      pinnedAnchor = null; pinnedFollow = null;
      clearSuppression();
      const root = getRoot?.();
      if (root?.isConnected) lastScrollTop = readScrollTop(root);
      if (isFollowing?.()) { cachedAnchor = null; cancelRefresh(); }
      else scheduleRefresh();
    },
    scheduleRefresh,
    invalidate() {
      pinnedAnchor = null; pinnedFollow = null; cachedAnchor = null;
      cancelRefresh(); clearSuppression();
      const root = getRoot?.();
      lastWidth = root?.isConnected && root.clientWidth > 0 ? root.clientWidth : 0;
      lastScrollTop = root?.isConnected ? readScrollTop(root) : null;
    },
    dispose() {
      pinnedAnchor = null; pinnedFollow = null; cachedAnchor = null;
      lastWidth = 0; lastScrollTop = null; preserveDepth = 0;
      cancelRefresh(); clearSuppression();
    }
  };
}

export function prepareMessageImage(image) {
  if (image.closest(".user-attachments,.image-view-entry")) return;
  if (image.complete && image.naturalWidth) { settleMessageImage(image); return; }
  // 保留一个非零、同位置的 img 供浏览器触发 lazy 下载，解码前不让未知比例改动正文。
  image.classList.add("message-image-pending");
  image.closest(".message-image-link")?.classList.add("message-image-loading");
}

export function settleMessageImage(image) {
  if (image.naturalWidth && image.naturalHeight) {
    image.width = image.naturalWidth;
    image.height = image.naturalHeight;
  }
  image.classList.remove("message-image-pending");
  image.closest(".message-image-link")?.classList.remove("message-image-loading");
}

let localFileMenuTrigger = null;
let cancelPendingLocalFileMenu = null;

function closeLocalFileMenu() {
  cancelPendingLocalFileMenu?.();
  cancelPendingLocalFileMenu = null;
  if (localFileMenuTrigger && activePopup?.trigger === localFileMenuTrigger) closePopup();
  localFileMenuTrigger = null;
}

function showLocalFileMenu(link, position, { openFile, openBrowser, getMenuOptions, openContextMenu, allowFilename }) {
  const reference = localFileReference(link.dataset.localFilePath, true, allowFilename, { decode: false });
  if (!reference) return;
  closeLocalFileMenu();
  const path = reference.path;
  const line = Number(link.dataset.localFileLine) || reference.line || null;
  link.popupClassName = "local-file-reference-popup thread-row-popup";
  // 按方案 B 统一紧凑右键下限 112px（COMPACT_CONTEXT_MENU_MIN_WIDTH）并按内容自适应：
  // 本机含“在 File Explorer 打开”自然撑开容纳，远程端仅 3 项不再被 240px 下限空拉；打开方式子菜单沿用 178px。
  link.popupWidth = 112;
  link.popupAutoWidth = true;
  const label = link.querySelector(".message-file-label")?.textContent.trim();
  link.setAttribute("aria-label", `文件引用操作：${label ? `${label}（${path}）` : path}`);
  // 正文菜单由所属会话提供文件操作，支持异步探测文件能力后再展开（不闪现不适用项）；文件预览页保留原操作。
  if (typeof openContextMenu === "function") {
    cancelPendingLocalFileMenu = openContextMenu(link, path, line, position, () => {
      localFileMenuTrigger = link;
    }) || null;
    return;
  }
  link.menuOptions = getMenuOptions ? getMenuOptions(path, line) : [
    { value: "openFile", label: "文件", icon: "folder", disabled: typeof openFile !== "function",
      action: () => openFile(path, line) },
    { value: "openBrowser", label: "浏览器", icon: "globe", disabled: typeof openBrowser !== "function",
      action: () => openBrowser(path, line) }
  ];
  localFileMenuTrigger = link;
  openPopup(link, { position });
}

export function bindLocalFileReferences(root, options = {}) {
  if (!root?.querySelectorAll) return;
  for (const link of root.querySelectorAll("a[data-local-file-path]")) {
    bindSingleLocalFileReference(link, options);
  }
}

function bindSingleLocalFileReference(link, { openFile, openBrowser, getMenuOptions, openContextMenu, allowFilename = false } = {}) {
  // 同时拦住缓存或其他渲染入口留下的纯文件名，不能只依赖 Markdown 新渲染结果。
  if (!link || !localFileReference(link.dataset?.localFilePath, true, allowFilename, { decode: false })) return false;
  if (link.dataset.localFileMenuBound === "true") return false;
  link.dataset.localFileMenuBound = "true";
  // 正文使用现有文档图标，清洗后再插入；文件预览文档内的链接沿用原样式。
  if (link.classList.contains("message-file-reference")) link.prepend(icon("document"));
  let press = null;
  let lastLongPressOpenedAt = 0;
  const cancel = suppress => {
    if (!press) return;
    clearTimeout(press.timer);
    if (suppress || press.opened) link.dataset.localFileClickSuppressedUntil = String(Date.now() + 1200);
    press = null;
  };
  link.addEventListener("pointerdown", event => {
    if (event.isPrimary === false || event.button !== 0) return;
    cancel(false);
    // 新的主动点击可以立即打开文件；长按结束后的合成 click 没有新的 pointerdown，仍须抑制。
    delete link.dataset.localFileClickSuppressedUntil;
    const current = press = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      opened: false,
      timer: setTimeout(() => {
        if (press !== current || !link.isConnected) return;
        current.opened = true;
        lastLongPressOpenedAt = Date.now();
        link.dataset.localFileClickSuppressedUntil = String(lastLongPressOpenedAt + 1200);
        event.preventDefault();
        showLocalFileMenu(link, { x: current.x, y: current.y }, { openFile, openBrowser, getMenuOptions, openContextMenu, allowFilename });
      }, 500)
    };
  });
  link.addEventListener("pointermove", event => {
    if (!press || event.pointerId !== press.pointerId) return;
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) cancel(true);
  });
  link.addEventListener("pointerup", event => {
    if (!press || event.pointerId !== press.pointerId) return;
    if (press.opened) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    cancel(press.opened);
  });
  link.addEventListener("pointercancel", () => cancel(true));
  link.addEventListener("contextmenu", event => {
    event.preventDefault();
    event.stopPropagation();
    const alreadyOpened = !!press?.opened || Date.now() - lastLongPressOpenedAt < 800;
    cancel(true);
    if (alreadyOpened) return;
    const hasPoint = Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
      && event.clientX >= 0 && event.clientY >= 0 && (event.clientX > 0 || event.clientY > 0);
    const touchOrPen = (event.pointerType === "touch" || event.pointerType === "pen") && hasPoint;
    const keyboardTrigger = !touchOrPen && (event.button === -1 || event.pointerType === "" || event.pointerId === -1 || !hasPoint);
    const position = keyboardTrigger ? null : { x: event.clientX, y: event.clientY };
    showLocalFileMenu(link, position, { openFile, openBrowser, getMenuOptions, openContextMenu, allowFilename });
  });
  link.addEventListener("keydown", event => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    event.preventDefault();
    event.stopPropagation();
    cancel(true);
    // 键盘触发文件菜单传 position=null，让弹层按链接锚点自动定位并在 Esc/执行后保留键盘回焦。
    showLocalFileMenu(link, null, { openFile, openBrowser, getMenuOptions, openContextMenu, allowFilename });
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
    const reference = localFileReference(link.dataset.localFilePath, true, allowFilename, { decode: false });
    if (!reference) return;
    closeLocalFileMenu();
    const line = Number(link.dataset.localFileLine) || reference.line || null;
    try {
      // 用户要求（UI-005 方案 A）：能触发文件右键菜单的引用左键始终尝试“打开文件”；
      // 若右键菜单返回了 openFile 项，复用其动作与禁用、会话和授权校验；
      // 若 openFile 仅因格式不可预览被右键菜单隐藏（且菜单非全禁用/归属失效），仍回调 openFile 进入文件页展示“暂不支持预览此文件”提示，避免左键点死。
      if (getMenuOptions) {
        const items = getMenuOptions(reference.path, line) || [];
        const option = items.find(item => item.value === "openFile");
        if (option) {
          if (!option.disabled) void option.action?.();
        } else if (typeof openFile === "function" && items.some(item => !item.disabled)) {
          void openFile(reference.path, line);
        }
      } else void openFile?.(reference.path, line);
    } catch {}
  });
  return true;
}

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
document.addEventListener("pointerdown", event => {
  if (localFileMenuTrigger && activePopup?.trigger === localFileMenuTrigger
      && !activePopup.node.contains(event.target) && !localFileMenuTrigger.contains(event.target)) closeLocalFileMenu();
}, true);

document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !event.defaultPrevented
      && localFileMenuTrigger && activePopup?.trigger === localFileMenuTrigger) {
    event.preventDefault();
    closeLocalFileMenu();
  }
});

window.addEventListener("resize", closeLocalFileMenu);
window.addEventListener("blur", closeLocalFileMenu);
// 首次右键后可能还有正文布局/跟随产生的异步 scroll，不能据此立即关闭；用户滚轮或外部按下仍即时收起。
window.addEventListener("wheel", event => {
  if (!activePopup?.node.contains(event.target)) closeLocalFileMenu();
}, { capture: true, passive: true });

// 用户选择方案 2：将待校验的正文隐式文件引用节点按服务端存在性结果原位定态。
// 存在则升级为标准文件引用胶囊并绑定文档图标与交互；不存在则彻底剥离待校验标记恢复纯文本或普通行内代码。
export function settlePendingFileReference(element, exists, options = {}) {
  const attached = element?.isConnected || (options?.allowDetached === true && !!element?.parentNode);
  if (!attached || !element.hasAttribute?.("data-pending-file-path")) return false;
  if (typeof exists !== "boolean") return false;
  const rawPath = element.dataset?.pendingFilePath || "";
  const rawLine = Number(element.dataset?.pendingFileLine) || null;
  const reference = localFileReference(rawPath, true, false, { decode: false });
  if (exists && reference) {
    const link = document.createElement("a");
    link.className = "local-file-reference message-file-reference";
    link.href = "#project-file";
    link.dataset.localFilePath = reference.path;
    const line = rawLine || reference.line || null;
    if (line) link.dataset.localFileLine = String(line);
    link.title = reference.path;
    const label = document.createElement("span");
    label.className = "message-file-label";
    label.textContent = reference.name;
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
