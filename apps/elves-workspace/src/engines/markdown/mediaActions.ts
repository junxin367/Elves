import { copyImage } from "@elves/ui";

// 图片右键菜单沿用方案 B 紧凑自适应下限 112px，消除四字文案右侧空白。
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

type ImageWithOriginalSource = HTMLImageElement & { originalImageSource?: string };

// 三处图片都复制原图；Mermaid 切换主题会替换内部 <img>，点击时取最新元素。
export async function copyImageElementToClipboard(imageOrGetter: HTMLImageElement | (() => HTMLImageElement | null) | null): Promise<CopyImageResult> {
  try {
    const image = typeof imageOrGetter === "function" ? imageOrGetter() : imageOrGetter;
    if (!image) return { ok: false, message: "图片尚未就绪" };
    if (!navigator.clipboard?.write || typeof globalThis.ClipboardItem !== "function") {
      return { ok: false, message: "当前环境不支持图片剪贴板" };
    }
    if (await copyImage(image, { silent: true })) return { ok: true, message: "图片已复制" };
  } catch {}
  return { ok: false, message: "无法复制图片，请检查剪贴板权限后重试" };
}

export function resolveImagePreviewTarget(image: HTMLImageElement | null, kind: "image" | "mermaid"): MediaPreviewTarget | null {
  if (!image) return null;
  const imgWithOrig = image as ImageWithOriginalSource;
  const src = imgWithOrig.originalImageSource || image.currentSrc || image.getAttribute("src") || image.src || "";
  if (!src) return null;
  const alt = image.alt || (kind === "mermaid" ? "Mermaid 图表" : "图片预览");
  return { src, alt, kind };
}
