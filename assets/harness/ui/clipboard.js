// 剪贴板写入：文本优先使用异步接口，图片使用原图读取后写入系统图片剪贴板。

import { remoteMediaCandidates } from "../channels.js";
import { isCommandSkillPath } from "../skill-path.js";
import { notice } from "./notice.js";

function notifyClipboardCopied() {
  if (typeof document === "undefined" || typeof document.dispatchEvent !== "function") return;
  try {
    const EventCtor = typeof CustomEvent === "function" ? CustomEvent : typeof Event === "function" ? Event : null;
    if (EventCtor) document.dispatchEvent(new EventCtor("elves-copy"));
  } catch {}
}

export async function copyText(text, { silent = false } = {}) {
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    else {
      const previous = document.activeElement;
      const field = document.createElement("textarea");
      field.value = text;
      field.readOnly = true;
      field.style.position = "fixed";
      field.style.opacity = "0";
      document.body.append(field);
      try {
        field.select();
        if (!document.execCommand("copy")) throw new Error("copy failed");
      } finally {
        field.remove();
        previous?.focus?.({ preventScroll: true });
      }
    }
    notifyClipboardCopied();
    if (!silent) notice("已复制");
    return true;
  } catch {
    notice("无法访问剪贴板，请手动选择内容复制", true);
    return false;
  }
}

export async function copyRichContent({ plain = "", html = "" } = {}, { silent = false } = {}) {
  const text = String(plain ?? "");
  const markup = String(html ?? "");
  if (markup && typeof navigator.clipboard?.write === "function" && typeof globalThis.ClipboardItem === "function") {
    try {
      const item = new globalThis.ClipboardItem({
        "text/plain": new Blob([text], { type: "text/plain" }),
        "text/html": new Blob([markup], { type: "text/html" }),
      });
      await navigator.clipboard.write([item]);
      notifyClipboardCopied();
      if (!silent) notice("已复制");
      return true;
    } catch {
      // 浏览器策略或权限限制不支持富文本写入时平滑回退到纯文本复制。
    }
  }
  return await copyText(text, { silent });
}

function escapeRichClipboardHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const RICH_CLIPBOARD_BLOCK_TAGS = new Set(["DIV", "P", "LI", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6", "PRE"]);
const RICH_CLIPBOARD_CONTAINER_BLOCKS = new Set([
  "UL",
  "OL",
  "TABLE",
  "TBODY",
  "THEAD",
  "TFOOT",
  "TR",
  "BLOCKQUOTE",
  "DIV",
  "SECTION",
  "ARTICLE",
]);

// ui 层严禁反向依赖 features 层，此处内联极简同构路径校验与 Token 格式化供剪贴板富文本序列化使用
// （同步核对：features/composer/file-mentions.js 与 features/quotes/model.js）。
function parseClipboardFileMentionPath(raw) {
  const value = String(raw ?? "");
  const isDirHint = /[\\/]+$/.test(value);
  const stripped = value.replace(/[\\/]+$/, "");
  if (!stripped || stripped.length > 1024 || /[\x00-\x1f\x7f\u200b]/.test(stripped) || /^\s|\s$/.test(stripped)) {
    return { path: "", isDirHint: false };
  }
  if (stripped.startsWith("/") || stripped.startsWith("\\") || stripped.includes(":")) {
    return { path: "", isDirHint: false };
  }
  const parts = [];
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

function formatClipboardFileMentionToken(path, isDir = false) {
  const displayPath = isDir ? `${path}/` : path;
  if (/[\s"]/.test(displayPath)) {
    return `@"${displayPath.replaceAll('"', '\\"')}"`;
  }
  return `@${displayPath}`;
}

function formatClipboardInlineQuoteToken(kind, rawText) {
  const text = String(rawText ?? "")
    .replace(/\u200b/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/^\n+|\n+$/g, "")
    .trimEnd();
  if (!text) return "";
  const formatCodeSpan = value => {
    let longest = 0,
      current = 0;
    for (const ch of value) {
      if (ch === "`") {
        current += 1;
        if (current > longest) longest = current;
      } else current = 0;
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

// 供编辑区与历史用户气泡右键复制共用的 Skill / 工作区文件提及 / 行内短引用选区富文本序列化器：
// 选区包含完整 .inline-skill / .message-skill、.inline-file / .message-file-mention 或 .inline-quote / .message-inline-quote 时输出可读纯文本与精简 HTML；
// 不含完整芯片（含气泡内仅半选部分名称文字或仅擦到图标 0 字符边界）时返回 null，回退普通纯文本复制。
export function serializeRichSkillSelection(range) {
  if (!range || range.collapsed || typeof range.cloneContents !== "function") return null;
  const fragment = range.cloneContents();
  const RICH_CHIP_SELECTOR =
    ".inline-skill[data-skill-path], .message-skill[data-skill-path], .inline-file[data-file-mention-path], .message-file-mention[data-file-mention-path], .inline-quote[data-inline-quote-text], .message-inline-quote[data-inline-quote-text]";
  const buildSkillHtml = (rawName, rawPath, label) =>
    `<span class="inline-skill" data-elves-skill="1" data-skill-name="${escapeRichClipboardHtml(rawName)}" data-skill-path="${escapeRichClipboardHtml(rawPath)}" data-skill-display-name="${escapeRichClipboardHtml(label)}">${escapeRichClipboardHtml(label)}</span>`;
  const buildFileMentionHtml = (path, isDir, displayText) => {
    const token = formatClipboardFileMentionToken(path, isDir);
    const label = displayText || `${path.split("/").at(-1) || path}${isDir ? "/" : ""}`;
    return `<span class="inline-file" data-elves-file-mention="1" data-file-mention-path="${escapeRichClipboardHtml(path)}" data-file-mention-dir="${isDir ? "true" : "false"}" data-file-mention-token="${escapeRichClipboardHtml(token)}">${escapeRichClipboardHtml(label)}</span>`;
  };
  const readInlineQuoteAttrs = el => {
    const text = String(el?.dataset?.inlineQuoteText || el?.getAttribute?.("data-inline-quote-text") || "").trim();
    const kind = (el?.dataset?.kind || el?.getAttribute?.("data-kind") || "message") === "code" ? "code" : "message";
    const role = String(el?.dataset?.role || el?.getAttribute?.("data-role") || "").trim();
    const sourceMessageId = String(
      el?.dataset?.inlineQuoteSourceMessageId || el?.getAttribute?.("data-inline-quote-source-message-id") || "",
    ).trim();
    const sourceThreadId = String(
      el?.dataset?.inlineQuoteSourceThreadId || el?.getAttribute?.("data-inline-quote-source-thread-id") || "",
    ).trim();
    const language = String(el?.dataset?.inlineQuoteLanguage || el?.getAttribute?.("data-inline-quote-language") || "").trim();
    return { text, kind, role, sourceMessageId, sourceThreadId, language };
  };
  const buildInlineQuoteHtml = attrs => {
    const extra = [
      `data-kind="${escapeRichClipboardHtml(attrs.kind)}"`,
      attrs.role ? `data-role="${escapeRichClipboardHtml(attrs.role)}"` : "",
      attrs.sourceMessageId ? `data-inline-quote-source-message-id="${escapeRichClipboardHtml(attrs.sourceMessageId)}"` : "",
      attrs.sourceThreadId ? `data-inline-quote-source-thread-id="${escapeRichClipboardHtml(attrs.sourceThreadId)}"` : "",
      attrs.language ? `data-inline-quote-language="${escapeRichClipboardHtml(attrs.language)}"` : "",
    ]
      .filter(Boolean)
      .join(" ");
    return `<span class="inline-quote" data-elves-inline-quote="1" ${extra} data-inline-quote-text="${escapeRichClipboardHtml(attrs.text)}">${escapeRichClipboardHtml(attrs.text)}</span>`;
  };
  if (!fragment?.querySelector?.(RICH_CHIP_SELECTOR)) {
    // 单气泡/单标签内部双击或纯文字拖选时，cloneContents() 仅含内层文本而无外层节点，需回查 commonAncestorContainer。
    const ancestor = range.commonAncestorContainer;
    const ancestorEl = ancestor?.nodeType === 1 ? ancestor : ancestor?.parentElement;
    const host = ancestorEl?.closest?.(RICH_CHIP_SELECTOR);
    if (!host) return null;
    if (host.classList?.contains?.("inline-quote") || host.classList?.contains?.("message-inline-quote")) {
      const attrs = readInlineQuoteAttrs(host);
      const fullText = String(host.querySelector?.(".inline-quote-label")?.textContent || host.textContent || "").trim();
      const selectedText = String(fragment?.textContent || range.toString?.() || "").trim();
      if (!attrs.text || !selectedText) return null;
      const token = formatClipboardInlineQuoteToken(attrs.kind, attrs.text);
      if (fullText && selectedText !== fullText && selectedText !== attrs.text && selectedText !== token) return null;
      return { plain: token, html: buildInlineQuoteHtml(attrs) };
    }
    if (host.classList?.contains?.("inline-file") || host.classList?.contains?.("message-file-mention")) {
      const parsed = parseClipboardFileMentionPath(host.dataset?.fileMentionPath || host.getAttribute?.("data-file-mention-path") || "");
      const isDir = host.dataset?.fileMentionDir === "true" || host.getAttribute?.("data-file-mention-dir") === "true" || parsed.isDirHint;
      const fullText = String(host.querySelector?.(".inline-file-name")?.textContent || host.textContent || "").trim();
      const selectedText = String(fragment?.textContent || range.toString?.() || "").trim();
      if (!parsed.path || !selectedText) return null;
      const token = formatClipboardFileMentionToken(parsed.path, isDir);
      if (fullText && selectedText !== fullText && selectedText !== parsed.path && selectedText !== token) return null;
      return { plain: token, html: buildFileMentionHtml(parsed.path, isDir, fullText || selectedText) };
    }
    const rawName = String(host.dataset?.skillName || host.getAttribute?.("data-skill-name") || "").trim();
    const rawPath = String(host.dataset?.skillPath || host.getAttribute?.("data-skill-path") || "").trim();
    const attrDisplay = String(host.dataset?.skillDisplayName || host.getAttribute?.("data-skill-display-name") || "").trim();
    const fullText = String(host.querySelector?.(".inline-skill-name")?.textContent || host.textContent || "").trim();
    const selectedText = String(fragment?.textContent || range.toString?.() || "").trim();
    if (!rawName || !rawPath || !selectedText) return null;
    const expectedDisplay = attrDisplay || fullText;
    if (selectedText !== rawName && (!expectedDisplay || selectedText !== expectedDisplay)) return null;
    const label = attrDisplay || selectedText || rawName;
    const plainLabel = isCommandSkillPath(rawPath) ? `/${rawName}` : label;
    return { plain: plainLabel, html: buildSkillHtml(rawName, rawPath, label) };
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
  const visit = (node, parentTag = "", inPre = false) => {
    if (!node) return;
    if (node.nodeType === 3) {
      const data = String(node.data ?? "").replace(/\r\n?/g, "\n");
      if (!data) return;
      if (
        !inPre &&
        /^[ \t\n]+$/.test(data) &&
        data.includes("\n") &&
        (!hasContent || pendingBlockBreak || RICH_CLIPBOARD_CONTAINER_BLOCKS.has(parentTag))
      ) {
        return;
      }
      if (pendingBlockBreak) flushBlockBreak();
      plain += data;
      html += escapeRichClipboardHtml(data).replaceAll("\n", "<br>");
      hasContent = true;
      return;
    }
    if (node.nodeType !== 1 || node.hasAttribute?.("data-prompt-tail")) return;
    const cls = node.classList;
    if (cls?.contains?.("inline-goal") || cls?.contains?.("inline-scheduled")) return;
    if (cls?.contains?.("inline-quote") || cls?.contains?.("message-inline-quote")) {
      const attrs = readInlineQuoteAttrs(node);
      const visibleText = String(node.querySelector?.(".inline-quote-label")?.textContent || node.textContent || "").trim();
      if (!visibleText) return;
      const isPartial = Boolean(attrs.text && visibleText !== attrs.text);
      if (pendingBlockBreak) flushBlockBreak();
      if (!isPartial && attrs.text) {
        hasCompleteRichChip = true;
        plain += formatClipboardInlineQuoteToken(attrs.kind, attrs.text);
        html += buildInlineQuoteHtml(attrs);
      } else {
        plain += visibleText;
        html += escapeRichClipboardHtml(visibleText);
      }
      hasContent = true;
      return;
    }
    if (cls?.contains?.("inline-file") || cls?.contains?.("message-file-mention")) {
      const parsed = parseClipboardFileMentionPath(node.dataset?.fileMentionPath || node.getAttribute?.("data-file-mention-path") || "");
      const isDir = node.dataset?.fileMentionDir === "true" || node.getAttribute?.("data-file-mention-dir") === "true" || parsed.isDirHint;
      const visibleText = String(node.querySelector?.(".inline-file-name")?.textContent || node.textContent || "").trim();
      if (!visibleText) return;
      const expectedDisplay = String(node.dataset?.fileMentionDisplay || node.getAttribute?.("data-file-mention-display") || "").trim();
      const base = parsed.path ? `${parsed.path.split("/").at(-1) || parsed.path}${isDir ? "/" : ""}` : "";
      const isPartial = Boolean(expectedDisplay && visibleText !== expectedDisplay && visibleText !== base && visibleText !== parsed.path);
      if (pendingBlockBreak) flushBlockBreak();
      if (!isPartial && parsed.path) {
        hasCompleteRichChip = true;
        plain += formatClipboardFileMentionToken(parsed.path, isDir);
        html += buildFileMentionHtml(parsed.path, isDir, expectedDisplay || visibleText);
      } else {
        plain += visibleText;
        html += escapeRichClipboardHtml(visibleText);
      }
      hasContent = true;
      return;
    }
    if (cls?.contains?.("inline-skill") || cls?.contains?.("message-skill")) {
      const rawName = String(node.dataset?.skillName || node.getAttribute?.("data-skill-name") || "").trim();
      const rawPath = String(node.dataset?.skillPath || node.getAttribute?.("data-skill-path") || "").trim();
      const attrDisplay = String(node.dataset?.skillDisplayName || node.getAttribute?.("data-skill-display-name") || "").trim();
      const visibleText = String(node.querySelector?.(".inline-skill-name")?.textContent || node.textContent || "").trim();
      // 跨节点拖选仅擦到标签前缘图标或偏移 0 时，cloneContents() 会生成空文字外壳，直接跳过以免凭空伪造完整 Skill。
      if (!visibleText) return;
      const isPartial = !!attrDisplay && visibleText !== attrDisplay && visibleText !== rawName;
      if (pendingBlockBreak) flushBlockBreak();
      const label = isPartial ? visibleText : attrDisplay || visibleText || rawName;
      plain += !isPartial && isCommandSkillPath(rawPath) && rawName ? `/${rawName}` : label;
      if (!isPartial && rawName && rawPath) {
        hasCompleteRichChip = true;
        html += buildSkillHtml(rawName, rawPath, label);
      } else {
        html += escapeRichClipboardHtml(label);
      }
      hasContent = true;
      return;
    }
    const tag = String(node.tagName || "").toUpperCase();
    if (tag === "BR") {
      appendBreak();
      return;
    }
    if (tag === "STYLE" || tag === "SCRIPT" || tag === "NOSCRIPT" || tag === "TEMPLATE") return;
    const block = RICH_CLIPBOARD_BLOCK_TAGS.has(tag);
    if (block && hasContent) flushBlockBreak();
    const nextInPre = inPre || tag === "PRE";
    for (const child of node.childNodes || []) visit(child, tag, nextInPre);
    if (block && hasContent) pendingBlockBreak = true;
  };
  for (const child of fragment.childNodes || []) visit(child, "", false);
  if (!hasCompleteRichChip) return null;
  return { plain, html };
}

export async function readClipboardText() {
  if (typeof navigator.clipboard?.readText !== "function") {
    return { ok: false, text: "", error: new Error("当前环境不支持读取剪贴板") };
  }
  try {
    const text = await navigator.clipboard.readText();
    return { ok: true, text: typeof text === "string" ? text : "" };
  } catch (error) {
    return { ok: false, text: "", error };
  }
}

export async function readClipboardContent() {
  if (typeof navigator.clipboard?.read === "function") {
    try {
      const items = await navigator.clipboard.read();
      const texts = [];
      const htmls = [];
      const images = [];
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
          const ext = imageType.split("/")[1].toLowerCase().replace("jpeg", "jpg");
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

function decodeDataUrlBlob(dataUrl) {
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
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }
  return new Blob([decodeURIComponent(payload)], { type: mime });
}

function blobToDataUrl(blob) {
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

async function rasterizeViaImage(blob, sourceDataUrl = "") {
  const dataUrl = sourceDataUrl || (await blobToDataUrl(blob));
  const ImageCtor = globalThis.Image;
  if (typeof ImageCtor !== "function") throw new Error("当前环境不支持图片转换");
  const element = new ImageCtor();
  await new Promise((resolve, reject) => {
    element.onload = resolve;
    element.onerror = () => reject(new Error("图片解码失败"));
    // 使用 data: URL 满足 CSP img-src 'self' data:，避免 blob: URL 违规。
    element.src = dataUrl;
  });
  const width = element.naturalWidth || element.width || 512;
  const height = element.naturalHeight || element.height || 512;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法创建画布上下文");
  context.drawImage(element, 0, 0, width, height);
  return await new Promise((resolve, reject) => {
    canvas.toBlob(value => (value ? resolve(value) : reject(new Error("图片转换失败"))), "image/png");
  });
}

async function imageBlob(image) {
  const source =
    image?.originalImageSource ||
    image?.getAttribute?.("data-remote-media") ||
    image?.currentSrc ||
    image?.getAttribute?.("src") ||
    image?.src;
  if (!source) throw new Error("图片地址不可用");
  let blob = null,
    lastError = null;
  const isDataUrl = /^data:/i.test(source);
  // 严格 CSP（connect-src 'self'）禁止 fetch("data:...")，内联图片直接在内存中解码为 Blob。
  if (isDataUrl) {
    blob = decodeDataUrlBlob(source);
  } else {
    const candidates = /^\/api\/(?:images|input-files)\//.test(source) ? remoteMediaCandidates(source) : [source];
    for (const candidate of candidates) {
      try {
        const response = await fetch(candidate, {
          cache: "no-store",
          credentials: "include",
          redirect: "error",
        });
        if (!response.ok) throw new Error(`图片读取失败（${response.status}）`);
        blob = await response.blob();
        break;
      } catch (error) {
        lastError = error;
      }
    }
  }
  if (!blob) throw lastError || new Error("图片读取失败");
  const mime = String(blob.type || "")
    .toLowerCase()
    .split(";", 1)[0]
    .trim();
  if (!mime.startsWith("image/")) throw new Error("读取到的内容不是图片");
  if (mime === "image/png") return blob;
  // Chromium 不支持 createImageBitmap 直接解码 image/svg+xml，SVG 或解码失败时改用 Image + Canvas 光栅化为 PNG。
  if (mime !== "image/svg+xml" && typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob);
      try {
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext("2d").drawImage(bitmap, 0, 0);
        return await new Promise((resolve, reject) => {
          canvas.toBlob(value => (value ? resolve(value) : reject(new Error("图片转换失败"))), "image/png");
        });
      } finally {
        bitmap.close?.();
      }
    } catch {}
  }
  return await rasterizeViaImage(blob, isDataUrl ? source : "");
}

export async function copyImage(image) {
  try {
    if (!navigator.clipboard?.write || !globalThis.ClipboardItem) throw new Error("当前环境不支持图片剪贴板");
    // 在用户点击的同步调用栈内立即向 ClipboardItem 传入 Promise，避免异步读取/转码耗时导致浏览器用户手势过期；
    // 若运行环境不支持 Promise 形式的 ClipboardItem，则回退为等待 Blob 完成后再写入。
    const pngPromise = imageBlob(image);
    pngPromise.catch(() => {});
    let wrote = false;
    try {
      await navigator.clipboard.write([new globalThis.ClipboardItem({ "image/png": pngPromise })]);
      wrote = true;
    } catch (directError) {
      const blob = await pngPromise;
      try {
        await navigator.clipboard.write([new globalThis.ClipboardItem({ "image/png": blob })]);
        wrote = true;
      } catch {
        throw directError;
      }
    }
    if (!wrote) throw new Error("图片写入剪贴板失败");
    notice("图片已复制");
    return true;
  } catch {
    notice("无法复制图片，请检查剪贴板权限后重试", true);
    return false;
  }
}
