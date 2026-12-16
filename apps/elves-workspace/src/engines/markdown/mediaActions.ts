// 正文图片与 Mermaid 图表共用的剪贴板原图复制与右键菜单选项构建（对齐 6072e9be6:ui/media-menu.js 与 ui/clipboard.js）：
// 严格兼容生产 CSP（connect-src 'self' / img-src 'self' data: / style-src 'self'）：
// - data: URL 直接在内存中解码为 Blob，绝不调用 fetch("data:...")；
// - SVG / 非 PNG 图片经 Image + Canvas 光栅化为 PNG，使用 data: URL 避免 blob: URL 违规。

export const COMPACT_MEDIA_MENU_MIN_WIDTH = 112;

export interface CopyImageResult {
  readonly ok: boolean;
  readonly message: string;
}

export interface MediaPreviewTarget {
  readonly src: string;
  readonly alt: string;
  readonly kind: "image" | "mermaid";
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
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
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
  const element = new ImageCtor();
  await new Promise<void>((resolve, reject) => {
    element.onload = () => resolve();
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
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(value => (value ? resolve(value) : reject(new Error("图片转换失败"))), "image/png");
  });
}

type ImageWithOriginalSource = HTMLImageElement & { originalImageSource?: string };

async function resolveImagePngBlob(image: ImageWithOriginalSource): Promise<Blob> {
  const source = image.originalImageSource || image.getAttribute("data-remote-media") || image.currentSrc || image.getAttribute("src") || image.src;
  if (!source) throw new Error("图片地址不可用");
  const isDataUrl = /^data:/i.test(source);
  let blob: Blob;
  // 严格 CSP（connect-src 'self'）禁止 fetch("data:...")，内联图片直接在内存中解码为 Blob。
  if (isDataUrl) {
    blob = decodeDataUrlBlob(source);
  } else {
    const response = await fetch(source, {
      cache: "no-store",
      credentials: "include",
      redirect: "error",
    });
    if (!response.ok) throw new Error(`图片读取失败（${response.status}）`);
    blob = await response.blob();
  }
  const mime = String(blob.type || "")
    .toLowerCase()
    .split(";", 1)[0]
    ?.trim();
  if (!mime?.startsWith("image/")) throw new Error("读取到的内容不是图片");
  if (mime === "image/png") return blob;
  // Chromium 不支持 createImageBitmap 直接解码 image/svg+xml，SVG 或解码失败时改用 Image + Canvas 光栅化为 PNG。
  if (mime !== "image/svg+xml" && typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob);
      try {
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
        return await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob(value => (value ? resolve(value) : reject(new Error("图片转换失败"))), "image/png");
        });
      } finally {
        bitmap.close?.();
      }
    } catch {
      // 回退 Image + Canvas 光栅化
    }
  }
  return await rasterizeViaImage(blob, isDataUrl ? source : "");
}

// 用户要求三处图片展示都能复制原图；方案 B 紧凑自适应宽度统一下限 112px，消除 4 字文案右侧空白。
// 允许 image 传入函数，支持 Mermaid 主题切换替换内部 <img> 后仍准确复制当前最新图表。
export async function copyImageElementToClipboard(imageOrGetter: HTMLImageElement | (() => HTMLImageElement | null) | null): Promise<CopyImageResult> {
  try {
    const image = typeof imageOrGetter === "function" ? imageOrGetter() : imageOrGetter;
    if (!image) return { ok: false, message: "图片尚未就绪" };
    if (!navigator.clipboard?.write || typeof globalThis.ClipboardItem !== "function") {
      return { ok: false, message: "当前环境不支持图片剪贴板" };
    }
    // 在用户点击的同步调用栈内立即向 ClipboardItem 传入 Promise，避免异步转码耗时导致用户手势过期。
    const pngPromise = resolveImagePngBlob(image as ImageWithOriginalSource);
    pngPromise.catch(() => {});
    try {
      await navigator.clipboard.write([new globalThis.ClipboardItem({ "image/png": pngPromise })]);
      return { ok: true, message: "图片已复制" };
    } catch (directError) {
      const blob = await pngPromise;
      try {
        await navigator.clipboard.write([new globalThis.ClipboardItem({ "image/png": blob })]);
        return { ok: true, message: "图片已复制" };
      } catch {
        throw directError;
      }
    }
  } catch {
    return { ok: false, message: "无法复制图片，请检查剪贴板权限后重试" };
  }
}

export function resolveImagePreviewTarget(image: HTMLImageElement | null, kind: "image" | "mermaid"): MediaPreviewTarget | null {
  if (!image) return null;
  const imgWithOrig = image as ImageWithOriginalSource;
  const src = imgWithOrig.originalImageSource || image.currentSrc || image.getAttribute("src") || image.src || "";
  if (!src) return null;
  const alt = image.alt || (kind === "mermaid" ? "Mermaid 图表" : "图片预览");
  return { src, alt, kind };
}
