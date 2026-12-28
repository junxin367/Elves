// 统一剪贴板模块（零业务耦合）：文本优先使用异步 Clipboard API，图片使用原图读取并光栅化为 PNG 写入系统图片剪贴板，
// 提供受控的剪贴板读取与富文本选区序列化（供工作区、独立代理管理器与全局方案 B 文本右键菜单共用）。
// 轻提示反馈默认通过 Toast 模块启动时注册的默认通知器派发，避免纯工具模块反向强依赖 TSX 组件。

export type ClipboardNotifier = (message: string, isError?: boolean) => void;

let defaultClipboardNotifier: ClipboardNotifier | null = null;

/** 注册剪贴板操作默认轻提示回调（由 Toast 模块自动接入，单测或无 UI 环境可省略）。 */
export function setClipboardNotifier(notifier: ClipboardNotifier | null): void {
  defaultClipboardNotifier = typeof notifier === "function" ? notifier : null;
}

export interface CopyTextOptions {
  silent?: boolean;
  notify?: (message: string, isError?: boolean) => void;
}

export interface CopyImageOptions {
  silent?: boolean;
  notify?: (message: string, isError?: boolean) => void;
  /** 业务侧可选注入远程媒体多通道候选 URL 解析函数；未传入时直接请求原地址 */
  resolveImageCandidates?: (source: string) => ReadonlyArray<string>;
}

declare const CLIPBOARD_HTML_BRAND: unique symbol;

// 用户要求（UI-038）：通过名义品牌类型隔离受认可的行内芯片富文本 HTML，
// 防止代码块语言名（如 "text" / "typescript"）或任意外部 HTML 串台写入系统剪贴板 text/html。
export type ClipboardHtml = string & { readonly [CLIPBOARD_HTML_BRAND]: "ElvesClipboardHtml" };

export type ClipboardWritePayload =
  { readonly kind: "plain"; readonly text: string } | { readonly kind: "elves-rich"; readonly plain: string; readonly html: ClipboardHtml };

const ELVES_CLIPBOARD_CHIP_ATTR_RE =
  /^data-(?:elves-(?:skill|file-mention|inline-quote|goal|scheduled|compact)|skill-path|file-mention-path|inline-quote-text)$/i;

const RAW_TEXT_HTML_ELEMENTS = new Set(["script", "style", "textarea", "title"]);

/** 跳过标签/声明内剩余部分（忽略单/双引号包裹的属性值）直至闭合 `>` 后一位；未闭合返回 -1。 */
function skipHtmlTagToClose(value: string, startPos: number): number {
  const len = value.length;
  let skip = startPos;
  let inQuote: string | null = null;
  while (skip < len) {
    const c = value[skip]!;
    if (inQuote) {
      if (c === inQuote) inQuote = null;
    } else if (c === '"' || c === "'") {
      inQuote = c;
    } else if (c === ">") {
      return skip + 1;
    }
    skip += 1;
  }
  return -1;
}

/** 跳过原始文本元素（script/style/textarea/title）正文直至对应闭合标签 `</tagName...>` 结束位置；未闭合返回 -1。 */
function findRawTextCloseEnd(value: string, startPos: number, tagName: string): number {
  const len = value.length;
  const tagLen = tagName.length;
  let search = startPos;
  while (search < len) {
    const closeLt = value.indexOf("</", search);
    if (closeLt < 0) return -1;
    const nameStart = closeLt + 2;
    const nameEnd = nameStart + tagLen;
    if (nameEnd < len && value.slice(nameStart, nameEnd).toLowerCase() === tagName && /[\s/>]/.test(value[nameEnd]!)) {
      return skipHtmlTagToClose(value, nameEnd);
    }
    search = closeLt + 2;
  }
  return -1;
}

/** 扫描 `<span ...>` 开标签真实属性列表；处理孤立 `/` 并保证每轮 `pos` 严格单调递增，杜绝死循环。 */
function scanSpanStartTagForChipAttr(value: string, startPos: number): { matched: boolean; nextPos: number } {
  const len = value.length;
  let pos = startPos;
  while (pos < len) {
    const iterStart = pos;
    while (pos < len && /\s/.test(value[pos]!)) pos += 1;
    if (pos >= len) return { matched: false, nextPos: -1 };
    const ch = value[pos]!;
    if (ch === ">") {
      return { matched: false, nextPos: pos + 1 };
    }
    if (ch === "/") {
      if (value[pos + 1] === ">") {
        return { matched: false, nextPos: pos + 2 };
      }
      // 用户要求（UI-038 B-1）：开标签属性位遇到孤立 "/"（非 "/>"）必须正常推进 1 字节继续解析，防止 0 字节推进死循环。
      pos += 1;
      continue;
    }
    const nameStart = pos;
    while (pos < len && !/[\s=/>]/.test(value[pos]!)) pos += 1;
    const attrName = value.slice(nameStart, pos);
    while (pos < len && /\s/.test(value[pos]!)) pos += 1;
    let hasEquals = false;
    if (pos < len && value[pos] === "=") {
      hasEquals = true;
      pos += 1;
      while (pos < len && /\s/.test(value[pos]!)) pos += 1;
      if (pos < len) {
        const q = value[pos]!;
        if (q === '"' || q === "'") {
          pos += 1;
          const closeQuote = value.indexOf(q, pos);
          if (closeQuote < 0) return { matched: false, nextPos: -1 };
          pos = closeQuote + 1;
        } else {
          while (pos < len && !/[\s>]/.test(value[pos]!)) pos += 1;
        }
      }
    }
    if (hasEquals && attrName && ELVES_CLIPBOARD_CHIP_ATTR_RE.test(attrName)) {
      const tagCloseEnd = skipHtmlTagToClose(value, pos);
      return { matched: tagCloseEnd >= 0, nextPos: tagCloseEnd };
    }
    // 硬不变量保底推进：确保任意畸形输入下每轮循环 pos 严格递增，保证 O(N) 线性结束。
    if (pos <= iterStart) {
      pos = iterStart + 1;
    }
  }
  return { matched: false, nextPos: -1 };
}

/**
 * 扫描 HTML 中的 `<span ...>` 开标签，仅当真实属性名位（前导空白且不在前序引号属性值内部）
 * 精确命中受认可的 Elves 行内芯片 `data-*` 属性且后接 `=`、并且开标签完整闭合 `>` 时返回 true。
 * 外层完整跳过注释 `<!--...-->`、`<![CDATA[...]]>`、`<!DOCTYPE...>`、`<?...?>`、闭标签及
 * `<script>`/`<style>`/`<textarea>`/`<title>` 原始文本体（未闭合直接返回 false），
 * 严禁放行纯展示 `data-skill-name` 或注释/脚本/属性值内的伪造 `<span data-elves-*>`。
 */
export function isElvesClipboardHtml(value: unknown): value is ClipboardHtml {
  if (typeof value !== "string" || value.length === 0) return false;
  const len = value.length;
  let i = 0;
  while (i < len) {
    const lt = value.indexOf("<", i);
    if (lt < 0) return false;
    const nextCh = value[lt + 1];
    if (nextCh === "!") {
      if (value.startsWith("<!--", lt)) {
        const commentEnd = value.indexOf("-->", lt + 4);
        if (commentEnd < 0) return false;
        i = commentEnd + 3;
        continue;
      }
      if (value.slice(lt, lt + 9).toUpperCase() === "<![CDATA[") {
        const cdataEnd = value.indexOf("]]>", lt + 9);
        if (cdataEnd < 0) return false;
        i = cdataEnd + 3;
        continue;
      }
      const declEnd = skipHtmlTagToClose(value, lt + 2);
      if (declEnd < 0) return false;
      i = declEnd;
      continue;
    }
    if (nextCh === "?") {
      const piEnd = value.indexOf("?>", lt + 2);
      if (piEnd < 0) return false;
      i = piEnd + 2;
      continue;
    }
    if (nextCh === "/") {
      if (lt + 2 < len && /[A-Za-z]/.test(value[lt + 2]!)) {
        const closeTagEnd = skipHtmlTagToClose(value, lt + 2);
        if (closeTagEnd < 0) return false;
        i = closeTagEnd;
        continue;
      }
      i = lt + 1;
      continue;
    }
    if (nextCh && /[A-Za-z]/.test(nextCh)) {
      let tagEnd = lt + 2;
      while (tagEnd < len && !/[\s/>]/.test(value[tagEnd]!)) tagEnd += 1;
      const tagName = value.slice(lt + 1, tagEnd).toLowerCase();
      if (tagName === "span" && tagEnd < len && /\s/.test(value[tagEnd]!)) {
        const spanScan = scanSpanStartTagForChipAttr(value, tagEnd);
        if (spanScan.matched) return true;
        if (spanScan.nextPos < 0) return false;
        i = spanScan.nextPos;
        continue;
      }
      const openTagEnd = skipHtmlTagToClose(value, tagEnd);
      if (openTagEnd < 0) return false;
      if (RAW_TEXT_HTML_ELEMENTS.has(tagName)) {
        const rawEnd = findRawTextCloseEnd(value, openTagEnd, tagName);
        if (rawEnd < 0) return false;
        i = rawEnd;
        continue;
      }
      i = openTagEnd;
      continue;
    }
    i = lt + 1;
  }
  return false;
}

/** 将原始 HTML 铸造为受品牌保护的 ClipboardHtml；不满足 Elves 行内芯片标记规范时返回 null。 */
export function mintClipboardHtml(rawHtml: string | null | undefined): ClipboardHtml | null {
  return isElvesClipboardHtml(rawHtml) ? rawHtml : null;
}

export interface RichClipboardPayload {
  plain?: string;
  // 用户要求（UI-038 Stage 2 正式收紧）：仅接受经 mintClipboardHtml / serializeRichSkillSelection 铸造的 ClipboardHtml，编译期阻断裸 string 流入 text/html。
  html?: ClipboardHtml | null;
}

export interface ClipboardTextReadResult {
  ok: boolean;
  text: string;
  error?: unknown;
}

export interface ClipboardContentReadResult {
  ok: boolean;
  text: string;
  html: string;
  images: Array<File | Blob>;
  error?: unknown;
}

export interface ClipboardImageLike {
  originalImageSource?: string;
  currentSrc?: string;
  src?: string;
  getAttribute?: (name: string) => string | null;
}

export type ClipboardImageTarget = HTMLImageElement | ClipboardImageLike | null | undefined;

function emitClipboardNotice(message: string, isError: boolean, notify?: ClipboardNotifier): void {
  if (typeof notify === "function") {
    notify(message, isError);
    return;
  }
  defaultClipboardNotifier?.(message, isError);
}

function escapeClipboardHtml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function isCommandSkillPath(rawPath: string): boolean {
  const path = String(rawPath ?? "").trim();
  return path.startsWith("claude-skill:") || path.startsWith("antigravity-skill:");
}

function notifyClipboardCopied(): void {
  if (typeof document === "undefined" || typeof document.dispatchEvent !== "function") return;
  try {
    const EventCtor = typeof CustomEvent === "function" ? CustomEvent : typeof Event === "function" ? Event : null;
    if (EventCtor) document.dispatchEvent(new EventCtor("elves-copy"));
  } catch {}
}

function emitClipboardCopyFailure(silent: boolean, notify?: ClipboardNotifier): void {
  // { silent: true } 且未显式传 notify 时由调用方自行提示错误，防止叠加默认错误 Toast 产生双弹窗。
  if (silent && typeof notify !== "function") return;
  emitClipboardNotice("无法访问剪贴板，请手动选择内容复制", true, notify);
}

// HTTP 非安全上下文双格式剪贴板降级（UI-038）：
// 临时只读 textarea 使用 fixed + 16px 字号防 iOS 视口缩放，全部扩展 DOM 方法使用可选链兼容最小化测试假节点；
// 存在合法 ClipboardHtml 时在 copy 事件中同步写入 text/plain 与 text/html，确保局域网 HTTP 入口下芯片复制不丢格式。
function writeViaExecCommand(text: string, html: ClipboardHtml | null): boolean {
  if (typeof document === "undefined" || typeof document.createElement !== "function" || !document.body || typeof document.execCommand !== "function") {
    return false;
  }
  const previous = document.activeElement as HTMLElement | null;
  const field = document.createElement("textarea");
  // 单独复制 goalBadge / scheduledBadge / compactBadge 时 plain 为空串；仅在需派发双格式 copy 事件时填单空格保证选区非空，
  // 且仅当 onCopy 成功写入 clipboardData 并 preventDefault() 置 richCopied=true 时才允许返回成功，杜绝占位空格污染剪贴板。
  const fieldValue = html && !text ? " " : text;
  field.value = fieldValue;
  field.readOnly = true;
  field.style.position = "fixed";
  field.style.top = "0";
  field.style.left = "0";
  field.style.opacity = "0";
  field.style.fontSize = "16px";
  field.setAttribute?.("aria-hidden", "true");
  let richCopied = false;
  const onCopy = (event: ClipboardEvent) => {
    if (!html || !event?.clipboardData) return;
    try {
      event.clipboardData.setData("text/plain", text);
      event.clipboardData.setData("text/html", html);
      event.preventDefault();
      richCopied = true;
    } catch {
      // 单独复制前置徽章（text === ""）时即使 setData 抛错也必须 preventDefault()，阻止临时 textarea 占位单空格覆盖系统剪贴板。
      if (!text) event.preventDefault();
      richCopied = false;
    }
  };
  try {
    if (html) {
      field.addEventListener?.("copy", onCopy as EventListener);
    }
    document.body.append(field);
    field.focus?.({ preventScroll: true });
    field.select?.();
    field.setSelectionRange?.(0, fieldValue.length);
    const copied = Boolean(document.execCommand("copy"));
    if (!copied) return false;
    if (html && !text && !richCopied) return false;
    return true;
  } catch {
    return false;
  } finally {
    if (html) {
      try {
        field.removeEventListener?.("copy", onCopy as EventListener);
      } catch {}
    }
    try {
      field.remove?.();
    } catch {}
    if (previous?.isConnected !== false) {
      try {
        previous?.focus?.({ preventScroll: true });
      } catch {}
    }
  }
}

function finalizeClipboardWrite(wrote: boolean, silent: boolean, notify?: ClipboardNotifier): boolean {
  if (!wrote) {
    emitClipboardCopyFailure(silent, notify);
    return false;
  }
  notifyClipboardCopied();
  if (!silent) emitClipboardNotice("已复制", false, notify);
  return true;
}

/**
 * 全站统一剪贴板写入唯一实现（由 js/ts/tsx-lock-ui-clipboard 锁定）：
 * - kind: "plain" 严格仅写 text/plain，空串直接返回 false；writeText 被拒时回退尝试 writeViaExecCommand；
 * - kind: "elves-rich" 运行期二次校验 isElvesClipboardHtml，非法 HTML 自动剥离降级为纯文本，合法芯片允许 plain === ""；
 * - 无安全上下文 Clipboard API 时走 writeViaExecCommand 双格式降级。
 */
export async function writeClipboard(payload: ClipboardWritePayload, { silent = false, notify }: CopyTextOptions = {}): Promise<boolean> {
  if (!payload) return false;
  if (payload.kind === "elves-rich") {
    const plain = String(payload.plain ?? "");
    const validHtml = mintClipboardHtml(payload.html);
    if (!validHtml) {
      return writeClipboard({ kind: "plain", text: plain }, { silent, notify });
    }
    try {
      let wrote = false;
      if (typeof navigator !== "undefined" && typeof navigator.clipboard?.write === "function" && typeof globalThis.ClipboardItem === "function") {
        try {
          const item = new globalThis.ClipboardItem({
            "text/plain": new Blob([plain], { type: "text/plain" }),
            "text/html": new Blob([validHtml], { type: "text/html" }),
          });
          await navigator.clipboard.write([item]);
          wrote = true;
        } catch {
          // 浏览器策略或权限限制不支持富文本 ClipboardItem 写入时，优先尝试双格式 execCommand 降级再兜底纯文本。
        }
      }
      if (!wrote && writeViaExecCommand(plain, validHtml)) {
        wrote = true;
      }
      if (!wrote && plain && typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
        await navigator.clipboard.writeText(plain);
        wrote = true;
      }
      return finalizeClipboardWrite(wrote, silent, notify);
    } catch {
      return finalizeClipboardWrite(false, silent, notify);
    }
  }

  const text = String(payload.text ?? "");
  if (!text) return false;
  try {
    let wrote = false;
    if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
      try {
        await navigator.clipboard.writeText(text);
        wrote = true;
      } catch {
        // 安全上下文 writeText 被拒（如文档失焦或权限策略限制）时回退尝试 execCommand 降级。
      }
    }
    if (!wrote && writeViaExecCommand(text, null)) {
      wrote = true;
    }
    return finalizeClipboardWrite(wrote, silent, notify);
  } catch {
    return finalizeClipboardWrite(false, silent, notify);
  }
}

export async function copyText(text: string, options: CopyTextOptions = {}): Promise<boolean> {
  return writeClipboard({ kind: "plain", text: String(text ?? "") }, options);
}

export async function copyRichContent({ plain = "", html = null }: RichClipboardPayload = {}, options: CopyTextOptions = {}): Promise<boolean> {
  const text = String(plain ?? "");
  const validHtml = mintClipboardHtml(html);
  if (validHtml) {
    return writeClipboard({ kind: "elves-rich", plain: text, html: validHtml }, options);
  }
  return writeClipboard({ kind: "plain", text }, options);
}

const RICH_CLIPBOARD_BLOCK_TAGS = new Set(["DIV", "P", "LI", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6", "PRE"]);
const RICH_CLIPBOARD_CONTAINER_BLOCKS = new Set(["UL", "OL", "TABLE", "TBODY", "THEAD", "TFOOT", "TR", "BLOCKQUOTE", "DIV", "SECTION", "ARTICLE"]);

// @elves/ui 严禁反向依赖业务模块，此处内联极简同构路径校验与 Token 格式化供剪贴板富文本序列化使用
// （同步核对：assets/harness/features/composer/file-mentions.js 与 features/quotes/model.js）。
function parseClipboardFileMentionPath(raw: unknown): { path: string; isDirHint: boolean } {
  const value = String(raw ?? "");
  const isDirHint = /[\\/]+$/.test(value);
  const stripped = value.replace(/[\\/]+$/, "");
  if (!stripped || stripped.length > 1024 || /[\x00-\x1f\x7f\u200b]/.test(stripped) || /^\s|\s$/.test(stripped)) {
    return { path: "", isDirHint: false };
  }
  if (stripped.startsWith("/") || stripped.startsWith("\\") || stripped.includes(":")) {
    return { path: "", isDirHint: false };
  }
  const parts: string[] = [];
  for (const segment of stripped.replaceAll("\\", "/").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === ".." || segment.toLowerCase() === ".git" || /[ .]$/.test(segment)) {
      return { path: "", isDirHint: false };
    }
    parts.push(segment);
  }
  const path = parts.join("/");
  return { path, isDirHint: Boolean(path && isDirHint) };
}

function formatClipboardFileMentionToken(path: string, isDir = false): string {
  const displayPath = isDir ? `${path}/` : path;
  if (/[\s"]/.test(displayPath)) {
    return `@"${displayPath.replaceAll('"', '\\"')}"`;
  }
  return `@${displayPath}`;
}

function formatClipboardInlineQuoteToken(kind: string, rawText: unknown): string {
  const text = String(rawText ?? "")
    .replace(/\u200b/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/^\n+|\n+$/g, "")
    .trimEnd();
  if (!text) return "";
  const formatCodeSpan = (value: string) => {
    let longest = 0;
    let current = 0;
    for (const ch of value) {
      if (ch === "`") {
        current += 1;
        if (current > longest) longest = current;
      } else {
        current = 0;
      }
    }
    const ticks = "`".repeat(longest + 1);
    return value.startsWith("`") || value.endsWith("`") || value.startsWith(" ") || value.endsWith(" ")
      ? `${ticks} ${value} ${ticks}`
      : `${ticks}${value}${ticks}`;
  };
  if (kind === "code") return formatCodeSpan(text);
  if (!text.includes("「") && !text.includes("」")) return `「${text}」`;
  if (!text.includes('"')) return `"${text}"`;
  return formatCodeSpan(text);
}

interface InlineQuoteAttrs {
  text: string;
  kind: "code" | "message";
  role: string;
  sourceMessageId: string;
  sourceThreadId: string;
  language: string;
}

// 供编辑区与历史用户气泡右键复制共用的 Skill / 工作区文件提及 / 行内短引用选区富文本序列化器：
// 选区包含完整 .inline-skill / .message-skill、.inline-file / .message-file-mention 或 .inline-quote / .message-inline-quote 时输出可读纯文本与精简 HTML；
// 不含完整芯片（含气泡内仅半选部分名称文字或仅擦到图标 0 字符边界）时返回 null，回退普通纯文本复制。
export function serializeRichSkillSelection(range: Range | null | undefined): { plain: string; html: ClipboardHtml } | null {
  if (!range || range.collapsed || typeof range.cloneContents !== "function") return null;
  const finalizeRichSelection = (plainText: string, rawHtml: string): { plain: string; html: ClipboardHtml } | null => {
    const minted = mintClipboardHtml(rawHtml);
    if (!minted) return null;
    return { plain: plainText, html: minted };
  };
  const fragment = range.cloneContents();
  const RICH_CHIP_SELECTOR =
    '.inline-skill[data-skill-path], .message-skill[data-skill-path], .inline-file[data-file-mention-path], .message-file-mention[data-file-mention-path], .inline-quote[data-inline-quote-text], .message-inline-quote[data-inline-quote-text], .inline-goal[data-elves-goal="1"], .inline-scheduled[data-elves-scheduled="1"][data-scheduled-at-ms], .inline-compact[data-elves-compact="1"]';
  const buildGoalHtml = () => `<span class="inline-goal" data-elves-goal="1" contenteditable="false" aria-label="目标模式">目标</span>`;
  const buildScheduledHtml = (sendAtMs: number, label: string) =>
    `<span class="inline-scheduled" data-elves-scheduled="1" data-scheduled-at-ms="${sendAtMs}" contenteditable="false" role="button" aria-label="${escapeClipboardHtml(label)}">${escapeClipboardHtml(label)}</span>`;
  const buildCompactHtml = () => `<span class="inline-compact" data-elves-compact="1" contenteditable="false" aria-label="压缩上下文">压缩</span>`;
  const buildSkillHtml = (rawName: string, rawPath: string, label: string, backend = "") => {
    const cmdBackend = rawPath.startsWith("claude-skill:")
      ? "claude"
      : rawPath.startsWith("antigravity-skill:")
        ? "antigravity"
        : backend === "claude" || backend === "antigravity"
          ? backend
          : "";
    const backendAttr = cmdBackend ? ` data-skill-backend="${escapeClipboardHtml(cmdBackend)}"` : "";
    return `<span class="inline-skill" data-elves-skill="1" data-skill-name="${escapeClipboardHtml(rawName)}" data-skill-path="${escapeClipboardHtml(rawPath)}" data-skill-display-name="${escapeClipboardHtml(label)}"${backendAttr}>${escapeClipboardHtml(label)}</span>`;
  };
  const buildFileMentionHtml = (path: string, isDir: boolean, displayText: string, meta?: { projectId?: string; unresolved?: boolean }) => {
    const token = formatClipboardFileMentionToken(path, isDir);
    const label = displayText || `${path.split("/").at(-1) || path}${isDir ? "/" : ""}`;
    const projectAttr = meta?.projectId ? ` data-file-mention-project-id="${escapeClipboardHtml(meta.projectId)}"` : "";
    const unresolvedAttr = meta?.unresolved ? ` data-file-mention-unresolved="true"` : "";
    return `<span class="inline-file" data-elves-file-mention="1" data-file-mention-path="${escapeClipboardHtml(path)}" data-file-mention-dir="${isDir ? "true" : "false"}"${projectAttr}${unresolvedAttr} data-file-mention-token="${escapeClipboardHtml(token)}">${escapeClipboardHtml(label)}</span>`;
  };
  const readInlineQuoteAttrs = (el: HTMLElement): InlineQuoteAttrs => {
    const text = String(el?.dataset?.inlineQuoteText || el?.getAttribute?.("data-inline-quote-text") || "").trim();
    const kind = (el?.dataset?.kind || el?.getAttribute?.("data-kind") || "message") === "code" ? "code" : "message";
    const role = String(el?.dataset?.role || el?.getAttribute?.("data-role") || "").trim();
    const sourceMessageId = String(el?.dataset?.inlineQuoteSourceMessageId || el?.getAttribute?.("data-inline-quote-source-message-id") || "").trim();
    const sourceThreadId = String(el?.dataset?.inlineQuoteSourceThreadId || el?.getAttribute?.("data-inline-quote-source-thread-id") || "").trim();
    const language = String(el?.dataset?.inlineQuoteLanguage || el?.getAttribute?.("data-inline-quote-language") || "").trim();
    return { text, kind, role, sourceMessageId, sourceThreadId, language };
  };
  const buildInlineQuoteHtml = (attrs: InlineQuoteAttrs) => {
    const extra = [
      `data-kind="${escapeClipboardHtml(attrs.kind)}"`,
      attrs.role ? `data-role="${escapeClipboardHtml(attrs.role)}"` : "",
      attrs.sourceMessageId ? `data-inline-quote-source-message-id="${escapeClipboardHtml(attrs.sourceMessageId)}"` : "",
      attrs.sourceThreadId ? `data-inline-quote-source-thread-id="${escapeClipboardHtml(attrs.sourceThreadId)}"` : "",
      attrs.language ? `data-inline-quote-language="${escapeClipboardHtml(attrs.language)}"` : "",
    ]
      .filter(Boolean)
      .join(" ");
    return `<span class="inline-quote" data-elves-inline-quote="1" ${extra} data-inline-quote-text="${escapeClipboardHtml(attrs.text)}">${escapeClipboardHtml(attrs.text)}</span>`;
  };

  if (!fragment?.querySelector?.(RICH_CHIP_SELECTOR)) {
    // 单气泡/单标签内部双击或纯文字拖选时，cloneContents() 仅含内层文本而无外层节点，需回查 commonAncestorContainer。
    const ancestor = range.commonAncestorContainer;
    const ancestorEl = ancestor?.nodeType === 1 ? (ancestor as Element) : ancestor?.parentElement;
    const host = ancestorEl?.closest?.(RICH_CHIP_SELECTOR) as HTMLElement | null;
    if (!host) return null;
    if (host.getAttribute?.("data-elves-goal") === "1" || host.classList?.contains?.("inline-goal")) {
      const selectedText = String(fragment?.textContent || range.toString?.() || "").trim();
      if (!selectedText) return null;
      return finalizeRichSelection("", buildGoalHtml());
    }
    if (host.getAttribute?.("data-elves-scheduled") === "1" || host.classList?.contains?.("inline-scheduled")) {
      const sendAtMs = Number(host.dataset?.scheduledAtMs || host.getAttribute?.("data-scheduled-at-ms") || "");
      const label = String(host.querySelector?.(".inline-skill-name")?.textContent || host.textContent || "").trim();
      if (!Number.isSafeInteger(sendAtMs) || sendAtMs <= 0 || !label) return null;
      return finalizeRichSelection("", buildScheduledHtml(sendAtMs, label));
    }
    if (host.getAttribute?.("data-elves-compact") === "1" || host.classList?.contains?.("inline-compact")) {
      const selectedText = String(fragment?.textContent || range.toString?.() || "").trim();
      if (!selectedText) return null;
      return finalizeRichSelection("", buildCompactHtml());
    }
    if (host.classList?.contains?.("inline-quote") || host.classList?.contains?.("message-inline-quote")) {
      const attrs = readInlineQuoteAttrs(host);
      const fullText = String(host.querySelector?.(".inline-quote-label")?.textContent || host.textContent || "").trim();
      const selectedText = String(fragment?.textContent || range.toString?.() || "").trim();
      if (!attrs.text || !selectedText) return null;
      const token = formatClipboardInlineQuoteToken(attrs.kind, attrs.text);
      if (fullText && selectedText !== fullText && selectedText !== attrs.text && selectedText !== token) return null;
      return finalizeRichSelection(token, buildInlineQuoteHtml(attrs));
    }
    if (host.classList?.contains?.("inline-file") || host.classList?.contains?.("message-file-mention")) {
      const parsed = parseClipboardFileMentionPath(host.dataset?.fileMentionPath || host.getAttribute?.("data-file-mention-path") || "");
      const isDir = host.dataset?.fileMentionDir === "true" || host.getAttribute?.("data-file-mention-dir") === "true" || parsed.isDirHint;
      const projectId = String(host.dataset?.fileMentionProjectId || host.getAttribute?.("data-file-mention-project-id") || "").trim();
      const unresolved = host.dataset?.fileMentionUnresolved === "true" || host.getAttribute?.("data-file-mention-unresolved") === "true";
      const fullText = String(host.querySelector?.(".inline-file-name")?.textContent || host.textContent || "").trim();
      const selectedText = String(fragment?.textContent || range.toString?.() || "").trim();
      if (!parsed.path || !selectedText) return null;
      const token = formatClipboardFileMentionToken(parsed.path, isDir);
      if (fullText && selectedText !== fullText && selectedText !== parsed.path && selectedText !== token) return null;
      return finalizeRichSelection(token, buildFileMentionHtml(parsed.path, isDir, fullText || selectedText, { projectId, unresolved }));
    }
    const rawName = String(host.dataset?.skillName || host.getAttribute?.("data-skill-name") || "").trim();
    const rawPath = String(host.dataset?.skillPath || host.getAttribute?.("data-skill-path") || "").trim();
    const rawBackend = String(host.dataset?.skillBackend || host.getAttribute?.("data-skill-backend") || "").trim();
    const attrDisplay = String(host.dataset?.skillDisplayName || host.getAttribute?.("data-skill-display-name") || "").trim();
    const fullText = String(host.querySelector?.(".inline-skill-name")?.textContent || host.textContent || "").trim();
    const selectedText = String(fragment?.textContent || range.toString?.() || "").trim();
    if (!rawName || !rawPath || !selectedText) return null;
    const expectedDisplay = attrDisplay || fullText;
    if (selectedText !== rawName && (!expectedDisplay || selectedText !== expectedDisplay)) return null;
    const label = attrDisplay || selectedText || rawName;
    const plainLabel = isCommandSkillPath(rawPath) ? `/${rawName}` : label;
    return finalizeRichSelection(plainLabel, buildSkillHtml(rawName, rawPath, label, rawBackend));
  }

  let plain = "";
  let html = "";
  let hasContent = false;
  let hasCompleteRichChip = false;
  let pendingBlockBreak = false;

  const appendBreak = () => {
    plain += "\n";
    html += "<br>";
    hasContent = true;
    pendingBlockBreak = false;
  };
  const flushBlockBreak = () => {
    if (hasContent && !plain.endsWith("\n")) appendBreak();
    else pendingBlockBreak = false;
  };

  const visit = (node: Node | null | undefined, parentTag = "", inPre = false) => {
    if (!node) return;
    if (node.nodeType === 3) {
      const data = String((node as Text).data ?? "").replace(/\r\n?/g, "\n");
      if (!data) return;
      if (!inPre && /^[ \t\n]+$/.test(data) && data.includes("\n") && (!hasContent || pendingBlockBreak || RICH_CLIPBOARD_CONTAINER_BLOCKS.has(parentTag))) {
        return;
      }
      if (pendingBlockBreak) flushBlockBreak();
      plain += data;
      html += escapeClipboardHtml(data).replaceAll("\n", "<br>");
      hasContent = true;
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as HTMLElement;
    if (el.hasAttribute?.("data-prompt-tail")) return;
    const cls = el.classList;
    if (cls?.contains?.("inline-goal") || cls?.contains?.("inline-scheduled") || cls?.contains?.("inline-compact")) {
      // 用户要求（2026-12-22）：保留目标、定时发送与行内压缩标记到富文本剪贴板 HTML，纯文本输出仍为空以免污染正文。
      if (el.getAttribute?.("data-elves-goal") === "1" || cls?.contains?.("inline-goal")) {
        const visibleText = String(el.textContent || "").trim();
        if (visibleText) {
          hasCompleteRichChip = true;
          html += buildGoalHtml();
          hasContent = true;
        }
      } else if (el.getAttribute?.("data-elves-compact") === "1" || cls?.contains?.("inline-compact")) {
        const visibleText = String(el.textContent || "").trim();
        if (visibleText) {
          hasCompleteRichChip = true;
          html += buildCompactHtml();
          hasContent = true;
        }
      } else {
        const sendAtMs = Number(el.dataset?.scheduledAtMs || el.getAttribute?.("data-scheduled-at-ms") || "");
        const label = String(el.querySelector?.(".inline-skill-name")?.textContent || el.textContent || "").trim();
        if (Number.isSafeInteger(sendAtMs) && sendAtMs > 0 && label) {
          hasCompleteRichChip = true;
          html += buildScheduledHtml(sendAtMs, label);
          hasContent = true;
        }
      }
      return;
    }
    if (cls?.contains?.("inline-quote") || cls?.contains?.("message-inline-quote")) {
      const attrs = readInlineQuoteAttrs(el);
      const visibleText = String(el.querySelector?.(".inline-quote-label")?.textContent || el.textContent || "").trim();
      if (!visibleText) return;
      const isPartial = Boolean(attrs.text && visibleText !== attrs.text);
      if (pendingBlockBreak) flushBlockBreak();
      if (!isPartial && attrs.text) {
        hasCompleteRichChip = true;
        plain += formatClipboardInlineQuoteToken(attrs.kind, attrs.text);
        html += buildInlineQuoteHtml(attrs);
      } else {
        plain += visibleText;
        html += escapeClipboardHtml(visibleText);
      }
      hasContent = true;
      return;
    }
    if (cls?.contains?.("inline-file") || cls?.contains?.("message-file-mention")) {
      const parsed = parseClipboardFileMentionPath(el.dataset?.fileMentionPath || el.getAttribute?.("data-file-mention-path") || "");
      const isDir = el.dataset?.fileMentionDir === "true" || el.getAttribute?.("data-file-mention-dir") === "true" || parsed.isDirHint;
      const projectId = String(el.dataset?.fileMentionProjectId || el.getAttribute?.("data-file-mention-project-id") || "").trim();
      const unresolved = el.dataset?.fileMentionUnresolved === "true" || el.getAttribute?.("data-file-mention-unresolved") === "true";
      const visibleText = String(el.querySelector?.(".inline-file-name")?.textContent || el.textContent || "").trim();
      if (!visibleText) return;
      const expectedDisplay = String(el.dataset?.fileMentionDisplay || el.getAttribute?.("data-file-mention-display") || "").trim();
      const base = parsed.path ? `${parsed.path.split("/").at(-1) || parsed.path}${isDir ? "/" : ""}` : "";
      const isPartial = Boolean(expectedDisplay && visibleText !== expectedDisplay && visibleText !== base && visibleText !== parsed.path);
      if (pendingBlockBreak) flushBlockBreak();
      if (!isPartial && parsed.path) {
        hasCompleteRichChip = true;
        plain += formatClipboardFileMentionToken(parsed.path, isDir);
        html += buildFileMentionHtml(parsed.path, isDir, expectedDisplay || visibleText, { projectId, unresolved });
      } else {
        plain += visibleText;
        html += escapeClipboardHtml(visibleText);
      }
      hasContent = true;
      return;
    }
    if (cls?.contains?.("inline-skill") || cls?.contains?.("message-skill")) {
      const rawName = String(el.dataset?.skillName || el.getAttribute?.("data-skill-name") || "").trim();
      const rawPath = String(el.dataset?.skillPath || el.getAttribute?.("data-skill-path") || "").trim();
      const rawBackend = String(el.dataset?.skillBackend || el.getAttribute?.("data-skill-backend") || "").trim();
      const attrDisplay = String(el.dataset?.skillDisplayName || el.getAttribute?.("data-skill-display-name") || "").trim();
      const visibleText = String(el.querySelector?.(".inline-skill-name")?.textContent || el.textContent || "").trim();
      // 跨节点拖选仅擦到标签前缘图标或偏移 0 时，cloneContents() 会生成空文字外壳，直接跳过以免凭空伪造完整 Skill。
      if (!visibleText) return;
      const isPartial = Boolean(attrDisplay) && visibleText !== attrDisplay && visibleText !== rawName;
      if (pendingBlockBreak) flushBlockBreak();
      const label = isPartial ? visibleText : attrDisplay || visibleText || rawName;
      plain += !isPartial && isCommandSkillPath(rawPath) && rawName ? `/${rawName}` : label;
      if (!isPartial && rawName && rawPath) {
        hasCompleteRichChip = true;
        html += buildSkillHtml(rawName, rawPath, label, rawBackend);
      } else {
        html += escapeClipboardHtml(label);
      }
      hasContent = true;
      return;
    }
    const tag = String(el.tagName || "").toUpperCase();
    if (tag === "BR") {
      appendBreak();
      return;
    }
    if (tag === "STYLE" || tag === "SCRIPT" || tag === "NOSCRIPT" || tag === "TEMPLATE") return;
    const block = RICH_CLIPBOARD_BLOCK_TAGS.has(tag);
    if (block && hasContent) flushBlockBreak();
    const nextInPre = inPre || tag === "PRE";
    for (const child of Array.from(el.childNodes || [])) visit(child, tag, nextInPre);
    if (block && hasContent) pendingBlockBreak = true;
  };

  for (const child of Array.from(fragment.childNodes || [])) visit(child, "", false);
  if (!hasCompleteRichChip) return null;
  return finalizeRichSelection(plain, html);
}

export async function readClipboardText(): Promise<ClipboardTextReadResult> {
  if (typeof navigator === "undefined" || typeof navigator.clipboard?.readText !== "function") {
    return { ok: false, text: "", error: new Error("当前环境不支持读取剪贴板") };
  }
  try {
    const text = await navigator.clipboard.readText();
    return { ok: true, text: typeof text === "string" ? text : "" };
  } catch (error) {
    return { ok: false, text: "", error };
  }
}

export async function readClipboardContent(): Promise<ClipboardContentReadResult> {
  if (typeof navigator !== "undefined" && typeof navigator.clipboard?.read === "function") {
    try {
      const items = await navigator.clipboard.read();
      const texts: string[] = [];
      const htmls: string[] = [];
      const images: Array<File | Blob> = [];
      let index = 0;
      for (const item of items || []) {
        const types = Array.isArray(item?.types) ? item.types : [];
        if (types.includes("text/plain")) {
          const blob = await item.getType("text/plain");
          texts.push(await blob.text());
        }
        if (types.includes("text/html")) {
          const blob = await item.getType("text/html");
          htmls.push(await blob.text());
        }
        const imageType = types.find(type => /^image\/(png|jpeg|webp|gif|bmp)$/i.test(type));
        if (imageType) {
          const blob = await item.getType(imageType);
          const ext = (imageType.split("/")[1] || "png").toLowerCase().replace("jpeg", "jpg");
          const file =
            typeof File === "function"
              ? new File([blob], `clipboard-image-${++index}.${ext}`, { type: imageType })
              : Object.assign(blob, { name: `clipboard-image-${++index}.${ext}` });
          images.push(file);
        }
      }
      if (texts.length || htmls.length || images.length) {
        return { ok: true, text: texts.join("\n"), html: htmls.join(""), images };
      }
      return { ok: true, text: "", html: "", images: [] };
    } catch {
      // 部分浏览器或权限策略不支持 clipboard.read() 时回退到纯文本 readText()。
    }
  }
  const fallback = await readClipboardText();
  return { ok: fallback.ok, text: fallback.text, html: "", images: [], error: fallback.error };
}

function decodeDataUrlBlob(dataUrl: string): Blob {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) throw new Error("图片数据地址无效");
  const header = dataUrl.slice(5, comma);
  const payload = dataUrl.slice(comma + 1);
  const parts = header
    .split(";")
    .map(part => part.trim())
    .filter(Boolean);
  const isBase64 = parts.some(part => part.toLowerCase() === "base64");
  const mime = (parts.find(part => part.includes("/")) || "application/octet-stream").toLowerCase();
  if (isBase64) {
    const binary = atob(payload.replace(/\s+/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }
  return new Blob([decodeURIComponent(payload)], { type: mime });
}

function blobToDataUrl(blob: Blob): Promise<string> {
  if (typeof FileReader === "function") {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => (typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("图片编码失败")));
      reader.onerror = () => reject(new Error("图片编码失败"));
      reader.readAsDataURL(blob);
    });
  }
  return blob.arrayBuffer().then(buffer => {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return `data:${blob.type || "application/octet-stream"};base64,${btoa(binary)}`;
  });
}

async function rasterizeViaImage(blob: Blob, sourceDataUrl = ""): Promise<Blob> {
  const dataUrl = sourceDataUrl || (await blobToDataUrl(blob));
  const ImageCtor = globalThis.Image;
  if (typeof ImageCtor !== "function") throw new Error("当前环境不支持图片转换");
  const img = new ImageCtor();
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("图片解码失败"));
    // 使用 data: URL 满足 CSP img-src 'self' data:，避免 blob: URL 违规。
    img.src = dataUrl;
  });
  const width = img.naturalWidth || img.width || 512;
  const height = img.naturalHeight || img.height || 512;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法创建画布上下文");
  context.drawImage(img, 0, 0, width, height);
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(value => (value ? resolve(value) : reject(new Error("图片转换失败"))), "image/png");
  });
}

type ImageConverter = (blob: Blob, signal?: AbortSignal) => Promise<Blob | undefined>;
let imageConverter: ImageConverter | undefined;
let currentSignal: (() => AbortSignal) | undefined;

export function setClipboardImageConverter(converter?: ImageConverter, signal?: () => AbortSignal) {
  imageConverter = converter;
  currentSignal = signal;
}

export async function imageBlob(
  image: ClipboardImageTarget,
  resolveImageCandidates?: (source: string) => ReadonlyArray<string>,
  signal = currentSignal?.(),
): Promise<Blob> {
  signal?.throwIfAborted();
  const target = image as ClipboardImageLike | null | undefined;
  const source =
    target?.originalImageSource || target?.getAttribute?.("data-remote-media") || target?.currentSrc || target?.getAttribute?.("src") || target?.src;
  if (!source) throw new Error("图片地址不可用");
  let blob: Blob | null = null;
  let lastError: unknown = null;
  const isDataUrl = /^data:/i.test(source);
  // 严格 CSP（connect-src 'self'）禁止 fetch("data:...")，内联图片直接在内存中解码为 Blob。
  if (isDataUrl) {
    blob = decodeDataUrlBlob(source);
  } else {
    const candidates = typeof resolveImageCandidates === "function" ? resolveImageCandidates(source) : [source];
    for (const candidate of candidates) {
      try {
        const response = await fetch(candidate, {
          signal,
          cache: "no-store",
          credentials: "include",
          redirect: "error",
        });
        if (!response.ok) throw new Error(`图片读取失败（${response.status}）`);
        blob = await response.blob();
        break;
      } catch (error) {
        signal?.throwIfAborted();
        lastError = error;
      }
    }
  }
  if (!blob) throw lastError || new Error("图片读取失败");
  signal?.throwIfAborted();
  const mime = String(blob.type || "")
    .toLowerCase()
    .split(";", 1)[0]
    ?.trim();
  if (!mime || !mime.startsWith("image/")) throw new Error("读取到的内容不是图片");
  if (mime === "image/png") return blob;
  if (mime !== "image/svg+xml" && imageConverter) {
    const png = await imageConverter(blob, signal);
    signal?.throwIfAborted();
    if (png) return png;
  }
  // Chromium 不支持 createImageBitmap 直接解码 image/svg+xml，SVG 或解码失败时改用 Image + Canvas 光栅化为 PNG。
  if (mime !== "image/svg+xml" && typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob);
      try {
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.drawImage(bitmap, 0, 0);
          return await new Promise<Blob>((resolve, reject) => {
            canvas.toBlob(value => (value ? resolve(value) : reject(new Error("图片转换失败"))), "image/png");
          });
        }
      } finally {
        bitmap.close?.();
      }
    } catch {}
  }
  return await rasterizeViaImage(blob, isDataUrl ? source : "");
}

export async function copyImage(image: ClipboardImageTarget, { silent = false, notify, resolveImageCandidates }: CopyImageOptions = {}): Promise<boolean> {
  try {
    if (typeof navigator === "undefined" || !navigator.clipboard?.write || !globalThis.ClipboardItem) {
      throw new Error("当前环境不支持图片剪贴板");
    }
    // 在用户点击的同步调用栈内立即向 ClipboardItem 传入 Promise，避免异步读取/转码耗时导致浏览器用户手势过期；
    // 若运行环境不支持 Promise 形式的 ClipboardItem，则回退为等待 Blob 完成后再写入。
    const signal = currentSignal?.();
    const pngPromise = imageBlob(image, resolveImageCandidates, signal).then(blob => {
      signal?.throwIfAborted();
      return blob;
    });
    pngPromise.catch(() => {});
    let wrote = false;
    try {
      await navigator.clipboard.write([new globalThis.ClipboardItem({ "image/png": pngPromise })]);
      wrote = true;
    } catch (directError) {
      const blob = await pngPromise;
      signal?.throwIfAborted();
      try {
        await navigator.clipboard.write([new globalThis.ClipboardItem({ "image/png": blob })]);
        wrote = true;
      } catch {
        throw directError;
      }
    }
    if (!wrote) throw new Error("图片写入剪贴板失败");
    if (!silent) emitClipboardNotice("图片已复制", false, notify);
    return true;
  } catch {
    emitClipboardNotice("无法复制图片，请检查剪贴板权限后重试", true, notify);
    return false;
  }
}
