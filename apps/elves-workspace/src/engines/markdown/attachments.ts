// 从 6072e9be6:assets/harness/attachments.js 原样迁移的非视图纯逻辑部分（只加类型与改 import/export 路径，
// 供 Markdown 渲染器 videoPreviewMarkup 与安全图片校验复用；唯一转义真源直接导入 assets/harness/format.js）。

import { escapeHtml } from "../../../../../assets/harness/format.js";

// 用户要求 Codex/Claude/Antigravity 单条固定最多 8 张；添加、粘贴、拖拽与草稿/队列恢复共用此值，并与 Rust MAX_INPUT_IMAGE_COUNT 同步。
export const MAX_IMAGE_COUNT = 8;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 12 * 1024 * 1024;
export const MAX_IMAGE_DIMENSION = 16_384;
export const MAX_IMAGE_PIXELS = 100_000_000;
// 用户要求参考 Codex App（26.1215.5372.0，KO = 5e3）将超长粘贴文本自动折叠为文件附件，避免大段日志或代码卡顿编辑框；
// 按 JS 字符串长度 text.length >= 5000 判断（非 UTF-8 字节数），且当前允许文件输入时统一生成 pasted-text-N.txt 附件（不转 .md）。
export const LONG_PASTE_TEXT_THRESHOLD = 5_000;
export const remoteImagePattern = /^\/api\/images\/[A-Za-z0-9_-]{20,128}$/u;
export const supportedMimes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
// 用户要求增加图片格式；额外格式在客户端解码并转为 PNG，发送和恢复仍使用原生引擎支持的四种格式。
export const convertibleMimes = new Set(["image/bmp", "image/avif", "image/svg+xml", "image/x-icon"]);
export const imageFileExtensions = /\.(?:png|apng|jpe?g|jpe|jfif|jif|jfi|pjpeg|pjp|gif|webp|bmp|avif|svg|ico|cur)$/iu;
export const remoteVideoPattern = /^\/api\/videos\/[a-f0-9]{64}$/u;

export interface RemoteVideoAssetLike {
  readonly source?: string;
  readonly url?: string;
  readonly poster?: string;
  readonly name?: string;
}

export interface RemoteImageAssetLike {
  readonly source?: string;
  readonly url?: string;
  readonly mime?: string;
  readonly name?: string;
}

export interface NormalizedRemoteImageAttachment {
  readonly kind: "remote";
  readonly source: string;
  readonly url: string;
  readonly mime: string;
  readonly name: string;
}

export function canonicalImageMime(value: unknown): string {
  const mime = String(value || "")
    .toLowerCase()
    .split(";", 1)[0]!
    .trim();
  const aliasMap: Record<string, string> = {
    "image/jpg": "image/jpeg",
    "image/pjpeg": "image/jpeg",
    "image/jfif": "image/jpeg",
    "image/apng": "image/png",
    "image/x-png": "image/png",
    "image/x-ms-bmp": "image/bmp",
    "image/x-bmp": "image/bmp",
    "image/vnd.microsoft.icon": "image/x-icon",
  };
  return aliasMap[mime] || mime;
}

export function videoPreviewMarkup(asset: RemoteVideoAssetLike | null | undefined, label = ""): string {
  if (!remoteVideoPattern.test(asset?.url || "") || asset?.poster !== `${asset?.url}/poster`) return "";
  const name = escapeHtml(label || asset.name || "视频");
  // 正文只包含静态封面；这里不能创建 video、source 或指向视频的链接，也不设重复原生 title；
  // 完整 aria-label / aria-haspopup 统一在 DOMPurify 净化后由 bindMessageVideos 注入（避免被 ALLOW_ARIA_ATTR:false 剥离）。
  return (
    `<button type="button" class="message-video-preview">` +
    `<span class="message-video-cover"><img class="message-video-poster" crossorigin="anonymous" data-remote-media="${escapeHtml(asset.poster)}" alt="${name}" loading="lazy" decoding="async">` +
    `<span class="message-video-badge">▶</span></span><span class="message-video-name">${name}</span></button>`
  );
}

function attachmentName(value: unknown, fallback = "附件"): string {
  const name = String(value || "")
    .replace(/[\u0000-\u001f\u007f]/gu, "")
    .trim();
  return name.slice(0, 120) || fallback;
}

export function attachmentsFromRemoteImages(value: unknown): NormalizedRemoteImageAttachment[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((image: RemoteImageAssetLike) => {
    if (!image || typeof image.source !== "string" || !remoteImagePattern.test(image.url || "") || seen.has(image.url!)) return [];
    seen.add(image.url!);
    return [
      {
        kind: "remote" as const,
        source: image.source,
        url: image.url!,
        mime: typeof image.mime === "string" ? image.mime : "",
        name: attachmentName(image.name || image.source.split(/[\\/]/u).at(-1), "图片附件"),
      },
    ];
  });
}

function detectImageMime(bytes: Uint8Array): string {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  )
    return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  const text = (length: number) => String.fromCharCode(...bytes.slice(0, length));
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(text(6))) return "image/gif";
  if (bytes.length >= 12 && text(4) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") return "image/webp";
  if (bytes.length >= 14 && text(2) === "BM") return "image/bmp";
  if (bytes.length >= 6 && bytes[0] === 0 && bytes[1] === 0 && (bytes[2] === 1 || bytes[2] === 2) && bytes[3] === 0 && (bytes[4] || bytes[5]))
    return "image/x-icon";
  if (bytes.length >= 16 && String.fromCharCode(...bytes.slice(4, 8)) === "ftyp") {
    const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
    const brands = [String.fromCharCode(...bytes.slice(8, 12))];
    for (let offset = 16; offset + 4 <= Math.min(size || bytes.length, bytes.length, 256); offset += 4)
      brands.push(String.fromCharCode(...bytes.slice(offset, offset + 4)));
    if (brands.some(brand => brand === "avif" || brand === "avis")) return "image/avif";
  }
  return "";
}

const SVG_NS = "http://www.w3.org/2000/svg";
const FORBIDDEN_SVG_TAGS = new Set(["script", "foreignobject", "iframe", "object", "embed", "animate", "animatemotion", "animatetransform", "set"]);

function normalizeSvgCss(value: unknown): string {
  // 剥离 CSS 注释（含未闭合注释）并解码反斜杠/十六进制转义，防止 u/**/rl(...) 或 \75rl(...) 绕过。
  const uncommented = String(value || "").replace(/\/\*[\s\S]*?(?:\*\/|$)/gu, "");
  return uncommented.replace(/\\([0-9a-fA-F]{1,6}[ \t\r\n\f]?|.)/gu, (_match, seq: string) => {
    if (/^[0-9a-fA-F]/u.test(seq)) {
      const code = Number.parseInt(seq.trim(), 16);
      if (code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
      return "";
    }
    return seq;
  });
}

function isSafeSvgReference(value: unknown): boolean {
  const trimmed = String(value || "").trim();
  if (!trimmed || trimmed.startsWith("#")) return true;
  return /^data:image\/(?:png|jpeg|gif|webp);base64,/iu.test(trimmed);
}

function hasUnsafeSvgUrl(value: unknown): boolean {
  // 采用线性扫描解析 url(...)，避免 \s*["']?\s* 触发 ReDoS；仅放行 # 内部锚点与安全位图 data URL。
  const normalized = normalizeSvgCss(value);
  const pattern = /\burl\s*\(/giu;
  for (let match: RegExpExecArray | null; (match = pattern.exec(normalized)); ) {
    let idx = match.index + match[0].length;
    while (idx < normalized.length && /\s/u.test(normalized[idx] || "")) idx++;
    let quote = "";
    if (normalized[idx] === '"' || normalized[idx] === "'") quote = normalized[idx++] || "";
    const end = quote ? normalized.indexOf(quote, idx) : normalized.indexOf(")", idx);
    if (end < 0) return true;
    const target = normalized.slice(idx, end).trim();
    if (!isSafeSvgReference(target)) return true;
    pattern.lastIndex = end + 1;
  }
  return false;
}

function hasUnsafeSvgStyleValue(value: unknown): boolean {
  const normalized = normalizeSvgCss(value);
  const lower = normalized.toLowerCase();
  return /@import\b/u.test(lower) || /(?:javascript|vbscript):/u.test(lower) || /\bexpression\s*\(/u.test(lower) || hasUnsafeSvgUrl(normalized);
}

function isSafeSvgMarkup(text: string): boolean {
  const lower = text.toLowerCase();
  // 拦截 DTD、实体声明及除标准 <?xml ...?> 声明外的一切处理指令（含 <?xml-stylesheet?>）。
  if (!/<svg(?:\s|>)/u.test(lower) || /<!doctype|<!entity/u.test(lower) || /<\?(?!xml(?:\s|$))/iu.test(text)) return false;
  // 浏览器环境按 XML DOM 精确校验命名空间、元素与全部属性，避免 flowchart 节点纯文本含 “onClick=” 等字样被正则误杀，
  // 同时封堵表现属性 url(...)、异构 XHTML 命名空间、注释/转义绕过；无 DOMParser 的测试环境回退线性严格校验。
  if (typeof DOMParser === "function") {
    try {
      const parsed = new DOMParser().parseFromString(text, "image/svg+xml");
      const root = parsed?.documentElement;
      if (!root || root.localName !== "svg" || parsed.querySelector?.("parsererror")) return false;
      if (root.namespaceURI != null && root.namespaceURI !== SVG_NS) return false;
      const nodes = [root, ...root.querySelectorAll("*")];
      for (const node of nodes) {
        if (node.namespaceURI != null && node.namespaceURI !== SVG_NS) return false;
        const tag = String(node.localName || node.nodeName || "").toLowerCase();
        if (FORBIDDEN_SVG_TAGS.has(tag)) return false;
        if (tag === "style" && hasUnsafeSvgStyleValue(node.textContent)) return false;
        for (const attr of [...(node.attributes || [])]) {
          const name = String(attr.name || "").toLowerCase();
          const localName = String(attr.localName || name).toLowerCase();
          const value = String(attr.value || "");
          if (/^on[a-z]/u.test(localName) || /^on[a-z]/u.test(name)) return false;
          if (localName === "style") {
            if (hasUnsafeSvgStyleValue(value)) return false;
          } else if (localName === "href" || name === "xlink:href" || localName === "src") {
            if (!isSafeSvgReference(value)) return false;
          } else if (/(?:javascript|vbscript):/iu.test(value) || hasUnsafeSvgUrl(value)) {
            return false;
          }
        }
      }
      return true;
    } catch {
      return false;
    }
  }
  if (
    /<script(?:\s|>)/u.test(lower) ||
    /<(?:foreignobject|iframe|object|embed|animate|animatemotion|animatetransform|set)(?:\s|>)/u.test(lower) ||
    /\bxmlns(?::[a-z0-9_-]+)?\s*=\s*(?:["']\s*)?http:\/\/www\.w3\.org\/1999\/xhtml\b/u.test(lower) ||
    /\bon[a-z][\w:-]*\s*=/u.test(lower) ||
    /\b(?:href|xlink:href|src)\s*=\s*(?:["']\s*)?(?!#|data:image\/(?:png|jpeg|gif|webp);base64,)[^\s>"']+/u.test(lower) ||
    hasUnsafeSvgStyleValue(text)
  )
    return false;
  return true;
}

function safeInlineSvgSource(source: unknown, maxBytes = 4 * 1024 * 1024): string | null {
  if (typeof source !== "string") return null;
  const base64Header = /^data:image\/svg\+xml;base64,/iu.exec(source);
  const utf8Header = base64Header ? null : /^data:image\/svg\+xml;charset=utf-8,/iu.exec(source);
  if (!base64Header && !utf8Header) return null;
  let text = "";
  try {
    if (base64Header) {
      if (source.length > Math.ceil(maxBytes / 3) * 4 + 64) return null;
      const encoded = source.slice(base64Header[0].length);
      if (!encoded.length || encoded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) return null;
      const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
      if ((encoded.length / 4) * 3 - padding > maxBytes) return null;
      const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } else {
      // Mermaid 渲染出的流程图使用 data:image/svg+xml;charset=utf-8,<uri-encoded> 形式，
      // 限制编码串与解码后 UTF-8 字节上限，再经统一安全 SVG 校验放行到共享媒体预览弹窗。
      if (source.length > maxBytes * 3 + 64) return null;
      const encoded = source.slice(utf8Header![0].length);
      if (!encoded.length) return null;
      text = decodeURIComponent(encoded);
      if (new TextEncoder().encode(text).length > maxBytes) return null;
    }
    return isSafeSvgMarkup(text) ? source : null;
  } catch {
    return null;
  }
}

export function safeInlineImageSource(
  source: unknown,
  { allowSvg = false, allowIco = allowSvg }: { allowSvg?: boolean; allowIco?: boolean } = {},
): string | null {
  if (typeof source !== "string" || source.length > Math.ceil((25 * 1024 * 1024) / 3) * 4 + 64) return null;
  if (allowSvg) {
    const svg = safeInlineSvgSource(source);
    if (svg) return svg;
  }
  // 用户要求文件与变更预览支持 ICO：仅在预览场景（allowIco）放行 image/x-icon，聊天附件继续保持原格式白名单。
  const header = allowIco
    ? /^data:(image\/(?:png|jpeg|webp|gif|x-icon|vnd\.microsoft\.icon));base64,/iu.exec(source)
    : /^data:(image\/(?:png|jpeg|webp|gif));base64,/iu.exec(source);
  if (!header) return null;
  const encoded = source.slice(header[0].length);
  if (!encoded.length || encoded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) return null;
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  if ((encoded.length / 4) * 3 - padding > 25 * 1024 * 1024) return null;
  try {
    const bytes = Uint8Array.from(atob(encoded.slice(0, 16)), character => character.charCodeAt(0));
    const declared = header[1]!.toLowerCase();
    const expected = declared === "image/vnd.microsoft.icon" ? "image/x-icon" : declared;
    return detectImageMime(bytes) === expected ? source : null;
  } catch {
    return null;
  }
}
