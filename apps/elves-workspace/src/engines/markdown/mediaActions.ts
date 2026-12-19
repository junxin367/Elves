import { copyImage } from "@elves/ui";
import { remoteMediaCandidates, remoteMediaUrl } from "../../../../../assets/harness/channels.js";
import { desktopImagePattern } from "../../../../../assets/harness/local-inputs.js";
import { remoteImagePattern } from "./attachments";

declare module "../../../../../assets/harness/channels.js" {
  export function remoteMediaCandidates(path: string): string[];
  export function remoteMediaUrl(path: string): string;
}

// 图片右键菜单沿用方案 B 紧凑自适应下限 112px，消除四字文案右侧空白。
export const COMPACT_MEDIA_MENU_MIN_WIDTH = 112;

const CLIPBOARD_REMOTE_IMAGE_PATTERN = /^\/api\/(?:images|input-files)\//u;
const REMOTE_VIDEO_POSTER_PATTERN = /^\/api\/(?:videos\/[a-f0-9]{64}|input-files\/[0-9a-f-]{36}\/(?:[0-9]|1[0-5])\/video)\/poster$/u;

export interface CopyImageResult {
  readonly ok: boolean;
  readonly message: string;
}

export interface MediaPreviewTarget {
  readonly src: string;
  readonly alt: string;
  readonly kind: "image" | "mermaid";
}

export interface ImageRecoveryState {
  readonly source: string;
  readonly candidates: string[];
  readonly attempted: Set<string>;
  failed: boolean;
}

export interface PosterRecoveryHandle {
  readonly path: string;
  readonly dispose: () => void;
}

export type ImageWithRecovery = HTMLImageElement & {
  originalImageSource?: string;
  attachmentRecovery?: ImageRecoveryState;
  posterRecovery?: PosterRecoveryHandle;
};

type RemoteCandidatesResolver = (path: string) => readonly string[];
type RemoteUrlResolver = (path: string) => string;

// 按 6072e9be6 恢复（LP-0117 / LP-0362）：旧位置 assets/harness/ui/clipboard.js:431
export function resolveClipboardImageCandidates(source: string, getRemoteCandidates: RemoteCandidatesResolver = remoteMediaCandidates): string[] {
  if (!source) return [];
  if (CLIPBOARD_REMOTE_IMAGE_PATTERN.test(source)) {
    const routes = getRemoteCandidates(source);
    return routes.length > 0 ? [...new Set(routes)] : [source];
  }
  return [source];
}

// 按 6072e9be6 恢复（LP-0118 / LP-0389）：旧位置 assets/harness/attachments.js:850
// 用户要求减少会话正文鼠标悬停弹出的默认 title，由 aria-label 提供无障碍名称，不设原生 title（LP-0118 按 6072e9be6 恢复）。
export function formatVideoPreviewAriaLabel(name: string): string {
  const normalized = String(name || "").trim() || "视频";
  return `预览视频：${normalized}`;
}

// 三处图片都复制原图；Mermaid 切换主题会替换内部 <img>，点击时取最新元素。
export async function copyImageElementToClipboard(imageOrGetter: HTMLImageElement | (() => HTMLImageElement | null) | null): Promise<CopyImageResult> {
  try {
    const image = typeof imageOrGetter === "function" ? imageOrGetter() : imageOrGetter;
    if (!image) return { ok: false, message: "图片尚未就绪" };
    if (!navigator.clipboard?.write || typeof globalThis.ClipboardItem !== "function") {
      return { ok: false, message: "当前环境不支持图片剪贴板" };
    }
    if (await copyImage(image, { silent: true, resolveImageCandidates: resolveClipboardImageCandidates })) {
      return { ok: true, message: "图片已复制" };
    }
  } catch {}
  return { ok: false, message: "无法复制图片，请检查剪贴板权限后重试" };
}

export function resolveImagePreviewTarget(image: HTMLImageElement | null, kind: "image" | "mermaid"): MediaPreviewTarget | null {
  if (!image) return null;
  const imgWithOrig = image as ImageWithRecovery;
  const src = imgWithOrig.originalImageSource || image.currentSrc || image.getAttribute("src") || image.src || "";
  if (!src) return null;
  const alt = image.alt || (kind === "mermaid" ? "Mermaid 图表" : "图片预览");
  return { src, alt, kind };
}

// 按 6072e9be6 恢复（LP-0387）：旧位置 assets/harness/attachments.js:61-97
export function loadVideoPoster(
  image: ImageWithRecovery,
  path: string,
  loaded: (resolvedSrc: string) => void = () => {},
  failed: () => void = () => {},
  getRemoteCandidates: RemoteCandidatesResolver = remoteMediaCandidates,
): PosterRecoveryHandle {
  if (image.posterRecovery?.path === path) return image.posterRecovery;
  image.posterRecovery?.dispose();

  const isRemotePoster = REMOTE_VIDEO_POSTER_PATTERN.test(path);
  const rawCandidates = isRemotePoster ? getRemoteCandidates(path) : path ? [path] : [];
  const candidates = [...new Set(rawCandidates.length > 0 ? rawCandidates : path ? [path] : [])];
  let next = 0;
  let disposed = false;
  let settled = false;

  const currentSource = () => {
    const attrSrc = image.getAttribute?.("src");
    if (!image.currentSrc || !attrSrc) return true;
    const baseHref = typeof globalThis.location?.href === "string" && globalThis.location.href ? globalThis.location.href : "http://127.0.0.1/";
    try {
      return image.currentSrc === new URL(attrSrc, baseHref).href;
    } catch {
      return image.currentSrc === attrSrc;
    }
  };

  const advance = () => {
    if (disposed || settled) return;
    const source = candidates[next++];
    if (source) {
      image.src = source;
    } else {
      image.hidden = true;
      failed();
    }
  };

  const handle: PosterRecoveryHandle = {
    path,
    dispose() {
      disposed = true;
      image.onload = null;
      image.onerror = null;
      if (image.posterRecovery === handle) {
        image.posterRecovery = undefined;
      }
    },
  };
  image.posterRecovery = handle;

  if (isRemotePoster) {
    image.crossOrigin = "anonymous";
  }
  image.onload = () => {
    if (disposed || settled || !currentSource()) return;
    settled = true;
    image.hidden = false;
    loaded(image.getAttribute?.("src") || image.src || path);
  };
  image.onerror = () => {
    if (disposed || settled) return;
    if (currentSource()) advance();
  };
  advance();
  return handle;
}

// 按 6072e9be6 恢复（LP-0389）：旧位置 assets/harness/attachments.js:889-919
export function buildImageRecoveryCandidates(
  source: string,
  mime = "",
  getRemoteCandidates: RemoteCandidatesResolver = remoteMediaCandidates,
  getRemoteUrl: RemoteUrlResolver = remoteMediaUrl,
): string[] {
  if (!source) return [];
  if (desktopImagePattern.test(source)) {
    const thumbPath = `${source}/thumbnail`;
    if (source.startsWith("/api/desktop/input-files/")) {
      // 旧版桌面专属路径不借用远程线路；点击查看仍使用完整原图地址（LP-0389 按 6072e9be6 恢复）。
      return [thumbPath];
    }
    const thumbRoutes = getRemoteCandidates(thumbPath);
    const origRoutes = getRemoteCandidates(source);
    const merged = [...(thumbRoutes.length > 0 ? thumbRoutes : [thumbPath]), ...(origRoutes.length > 0 ? origRoutes : [source])];
    return [...new Set(merged)];
  }
  if (remoteImagePattern.test(source)) {
    const normalizedMime = String(mime || "")
      .toLowerCase()
      .split(";", 1)[0]
      ?.trim();
    const thumbnail = normalizedMime !== "image/gif" ? `${source}/thumbnail` : source;
    const thumbRoutes = getRemoteCandidates(thumbnail);
    const origRoutes = getRemoteCandidates(source);
    const merged = [...(thumbRoutes.length > 0 ? thumbRoutes : [thumbnail]), ...(origRoutes.length > 0 ? origRoutes : [source])];
    return [...new Set(merged)];
  }
  const resolved = getRemoteUrl(source) || source;
  return resolved ? [resolved] : [];
}

// 按 6072e9be6 恢复（LP-0389）：旧位置 assets/harness/attachments.js:861-871
export function retryOriginalImage(image: ImageWithRecovery): boolean {
  const source = image.originalImageSource;
  if (!source) return false;
  const recovery = image.attachmentRecovery;
  if (!recovery || recovery.source !== source) return false;
  const selectedSource = recovery.candidates.find(value => !recovery.attempted.has(value));
  if (!selectedSource) return false;
  recovery.attempted.add(selectedSource);
  image.src = selectedSource;
  return true;
}

// 按 6072e9be6 恢复（LP-0389）：旧位置 assets/harness/attachments.js:873-887
// 每条缩略图线路只尝试一次，再回退原图；显式重试时重新创建尝试列表（LP-0389 按 6072e9be6 恢复）。
export function startImageRecovery(image: ImageWithRecovery, source: string, candidates: readonly string[]): void {
  image.originalImageSource = source;
  const recovery: ImageRecoveryState = {
    source,
    candidates: [...new Set(candidates)],
    attempted: new Set(),
    failed: false,
  };
  image.attachmentRecovery = recovery;
  image.onerror = () => {
    if (!retryOriginalImage(image) && image.attachmentRecovery) {
      image.attachmentRecovery.failed = true;
    }
  };
  if (!retryOriginalImage(image)) {
    recovery.failed = true;
    queueMicrotask(() => {
      if (image.attachmentRecovery === recovery) {
        image.dispatchEvent?.(new Event("error"));
      }
    });
  }
}

// 按 6072e9be6 恢复（LP-0389）：旧位置 assets/harness/attachments.js:889-919
export function loadAttachmentThumbnail(
  image: ImageWithRecovery,
  source: string,
  mime = "",
  getRemoteCandidates: RemoteCandidatesResolver = remoteMediaCandidates,
  getRemoteUrl: RemoteUrlResolver = remoteMediaUrl,
): void {
  if (image.originalImageSource === source && image.getAttribute?.("src") && image.attachmentRecovery?.failed !== true) return;
  image.originalImageSource = source;
  if (desktopImagePattern.test(source)) {
    const legacyDesktop = source.startsWith("/api/desktop/input-files/");
    const thumbPath = `${source}/thumbnail`;
    if (legacyDesktop) {
      // 旧版桌面专属路径不借用远程线路；点击查看仍使用完整原图地址（LP-0389 按 6072e9be6 恢复）。
      image.attachmentRecovery = { source, candidates: [thumbPath], attempted: new Set(), failed: false };
      image.onerror = () => {
        if (image.attachmentRecovery) image.attachmentRecovery.failed = true;
      };
      retryOriginalImage(image);
      return;
    }
    // 统一暂存路径支持桌面与远程双线路：缩略图走后端 Lanczos3 + PreviewCache + ETag，异常时自动回退原图（LP-0389 按 6072e9be6 恢复）。
    image.crossOrigin = "anonymous";
    image.setAttribute?.("data-remote-media", source);
    startImageRecovery(image, source, buildImageRecoveryCandidates(source, mime, getRemoteCandidates, getRemoteUrl));
    return;
  }
  if (remoteImagePattern.test(source)) {
    // 第二线路仍由服务端校验 Origin 和媒体凭证；无 CORS 的图片会被 CORP 拦截（LP-0389 按 6072e9be6 恢复）。
    image.crossOrigin = "anonymous";
    image.setAttribute?.("data-remote-media", source);
  }
  startImageRecovery(image, source, buildImageRecoveryCandidates(source, mime, getRemoteCandidates, getRemoteUrl));
}

// 按 6072e9be6 恢复（LP-0342）：旧位置 assets/harness/markdown-renderer.js:1211-1231 & session-files.js
// 为消息区与文件预览区分别解析各自滚动容器作为 Mermaid IntersectionObserver 根，避免每块退化为 root=null。
export function resolveMermaidObserverRoot(node: HTMLElement): HTMLElement {
  let fallbackMarkdown: HTMLElement | null = null;
  let cur: HTMLElement | null = node.parentElement;
  while (cur) {
    if (cur.matches?.('#messages, .messages, .session-files-body, [data-role="transcript-scroll"], [data-mermaid-scroll-root]')) {
      return cur;
    }
    const tag = cur.tagName?.toUpperCase?.() || "";
    if (tag !== "BODY" && tag !== "HTML") {
      if (!fallbackMarkdown && cur.matches?.(".markdown")) {
        fallbackMarkdown = cur;
      }
      const cls = typeof cur.className === "string" ? cur.className : "";
      if (/\b(?:overflow-auto|overflow-y-auto|overflow-scroll|overflow-y-scroll)\b/u.test(cls)) {
        return cur;
      }
      if (typeof globalThis.getComputedStyle === "function") {
        try {
          const overflowY = globalThis.getComputedStyle(cur).overflowY;
          if (overflowY === "auto" || overflowY === "scroll") return cur;
        } catch {}
      }
    }
    cur = cur.parentElement;
  }
  return fallbackMarkdown ?? node.parentElement ?? node;
}

// 按 6072e9be6 恢复（LP-0342 / LP-0345）：旧位置 assets/harness/session-files.js & features/messages/media-state.js
// 监听 data-theme 与系统深浅色切换，仅重绘当前挂载的 Mermaid 图表，不重建正文。
export function subscribeMermaidThemeChange(
  onThemeChange: () => void,
  doc: Pick<Document, "documentElement"> | null = typeof document !== "undefined" ? document : null,
  win: Pick<Window, "matchMedia"> | null = typeof window !== "undefined" ? window : null,
): () => void {
  let disposed = false;
  const trigger = () => {
    if (!disposed) onThemeChange();
  };

  let observer: MutationObserver | null = null;
  if (doc?.documentElement && typeof MutationObserver === "function") {
    observer = new MutationObserver(trigger);
    observer.observe(doc.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  }

  const mql = typeof win?.matchMedia === "function" ? win.matchMedia("(prefers-color-scheme: dark)") : null;
  if (mql) {
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", trigger);
    } else if (typeof mql.addListener === "function") {
      mql.addListener(trigger);
    }
  }

  return () => {
    disposed = true;
    observer?.disconnect();
    if (mql) {
      if (typeof mql.removeEventListener === "function") {
        mql.removeEventListener("change", trigger);
      } else if (typeof mql.removeListener === "function") {
        mql.removeListener(trigger);
      }
    }
  };
}

export interface MountMermaidBlockOptions {
  readonly blockEl: HTMLElement;
  readonly fileDocument: boolean;
  readonly isVisible: () => boolean;
  readonly renderMermaidBlocks: (
    node: HTMLElement,
    onRender?: () => void,
    withLayout?: (change: () => void, options?: { allowShrinkAbsorb?: boolean }) => void,
    onPreview?: ((trigger: HTMLElement, image: HTMLImageElement) => void) | null,
  ) => void;
  readonly releaseMermaidBlocks: (node: HTMLElement) => void;
  readonly withStableLayout?: (root: HTMLElement, change: () => void, options?: { follow?: boolean; allowShrinkAbsorb?: boolean }) => void;
  readonly onModeToggle?: () => void;
  readonly onPreview?: (trigger: HTMLElement, image: HTMLImageElement) => void;
  readonly doc?: Pick<Document, "documentElement"> | null;
  readonly win?: Pick<Window, "matchMedia"> | null;
}

const mermaidObserverRootRefCounts = new WeakMap<HTMLElement, number>();

// 按 6072e9be6 恢复（LP-0342）：消息区与文件预览各自按滚动容器复用独立 IntersectionObserver，
// 文件预览使用自身滚动区布局事务并响应主题切换；卸载最后一个块时释放对应容器观察器，互不干扰。
export function mountMermaidBlockWithRoot(options: MountMermaidBlockOptions): () => void {
  const observerRoot = resolveMermaidObserverRoot(options.blockEl);
  const currentCount = mermaidObserverRootRefCounts.get(observerRoot) ?? 0;
  mermaidObserverRootRefCounts.set(observerRoot, currentCount + 1);

  const handleMermaidLayout = (change: () => void, layoutOptions?: { allowShrinkAbsorb?: boolean }) => {
    if (layoutOptions?.allowShrinkAbsorb === false) {
      options.onModeToggle?.();
    }
    if (options.fileDocument && options.withStableLayout && observerRoot.clientHeight > 0) {
      options.withStableLayout(observerRoot, change, {
        follow: false,
        allowShrinkAbsorb: layoutOptions?.allowShrinkAbsorb !== false,
      });
      return;
    }
    change();
  };

  let disposed = false;
  const scan = () => {
    if (disposed || !options.isVisible()) return;
    options.renderMermaidBlocks(observerRoot, undefined, handleMermaidLayout, options.onPreview ?? null);
  };

  scan();
  const unsubscribeTheme = subscribeMermaidThemeChange(scan, options.doc, options.win);

  return () => {
    if (disposed) return;
    disposed = true;
    unsubscribeTheme();
    const nextCount = (mermaidObserverRootRefCounts.get(observerRoot) ?? 1) - 1;
    if (nextCount <= 0) {
      mermaidObserverRootRefCounts.delete(observerRoot);
      options.releaseMermaidBlocks(observerRoot);
    } else {
      mermaidObserverRootRefCounts.set(observerRoot, nextCount);
      if (observerRoot.isConnected) {
        options.renderMermaidBlocks(observerRoot, undefined, handleMermaidLayout, options.onPreview ?? null);
      }
    }
  };
}

export interface FocusableElementLike {
  readonly isConnected?: boolean;
  readonly focus?: (options?: FocusOptions) => void;
}

export interface DialogDocumentLike {
  readonly body?: { readonly classList?: { toggle: (name: string, force?: boolean) => boolean; add?: (name: string) => void } } | null;
  readonly documentElement?: unknown;
  readonly activeElement?: unknown;
  readonly querySelectorAll?: (selector: string) => Iterable<unknown>;
}

// 按 6072e9be6 恢复（LP-0345）：旧位置 assets/harness/workspace-preview.js:299-301 & attachments.js:804-806
// 打开共享媒体灯箱前捕获触发器元素，用于关闭后在无其他活跃弹窗时归还焦点。
export function captureDialogFocusTrigger(doc: DialogDocumentLike | null = typeof document !== "undefined" ? document : null): FocusableElementLike | null {
  const active = doc?.activeElement as FocusableElementLike | null | undefined;
  if (!active || active === doc?.body || active === doc?.documentElement || typeof active.focus !== "function") {
    return null;
  }
  return active;
}

// 按 6072e9be6 恢复（LP-0345）：旧位置 assets/harness/workspace-preview.js:299-301 & attachments.js:804-806
// 关闭共享媒体灯箱时同步 body.modal-open；仅在无其他 dialog[open] 且焦点未主动移至其他控件时归还触发器焦点。
export function restoreDialogFocusOnClose(
  dialog: { readonly contains?: (node: Node | null) => boolean } | null | undefined,
  trigger: FocusableElementLike | null | undefined,
  doc: DialogDocumentLike | null = typeof document !== "undefined" ? document : null,
): boolean {
  if (!doc) return false;
  const openDialogs = typeof doc.querySelectorAll === "function" ? [...doc.querySelectorAll("dialog[open]")] : [];
  const hasOpenDialog = openDialogs.some(entry => entry !== dialog);
  doc.body?.classList?.toggle("modal-open", hasOpenDialog);
  const active = doc.activeElement;
  const focusIdleOrInsideClosedDialog =
    !active || active === doc.body || active === doc.documentElement || (dialog?.contains?.(active as Node | null) ?? false);
  if (!hasOpenDialog && trigger?.isConnected && typeof trigger.focus === "function" && focusIdleOrInsideClosedDialog) {
    trigger.focus({ preventScroll: true });
    return true;
  }
  return false;
}
