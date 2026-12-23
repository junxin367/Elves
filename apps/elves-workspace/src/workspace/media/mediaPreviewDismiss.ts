// 1:1 迁自 6072e9be6:assets/harness/attachments.js:126-280：
// 提供共享图片/视频灯箱的等比布局测算（fitMediaPreview）、实际画面像素命中检测（mediaPreviewContainsPoint）
// 以及带 6px 拖动容差与右键菜单优先收起守卫的点空白关闭控制器（bindMediaPreviewDismiss）。

export interface MediaPreviewDimensions {
  readonly width: number;
  readonly height: number;
}

export interface FitMediaPreviewOptions {
  readonly fillAvailable?: boolean;
  readonly alignedControls?: HTMLElement | null;
}

export interface FitMediaPreviewHandle {
  readonly resize: () => void;
  readonly dispose: () => void;
}

function readStylePixels(style: CSSStyleDeclaration, property: string): number {
  return Number.parseFloat(style.getPropertyValue(property)) || 0;
}

/**
 * 在共享透明灯箱（最大 90vw × var(--popup-max-height, 80dvh)）内按可用空间等比测算媒体画面尺寸，
 * 并在传入 alignedControls 时保持视频控制栏与实际画面严格等宽（控制栏换行时自动扣减高度防止溢出）。
 */
export function fitMediaPreview(
  dialog: HTMLDialogElement,
  panel: HTMLElement,
  media: HTMLElement,
  dimensions?: (() => MediaPreviewDimensions | null | undefined) | null,
  { fillAvailable = false, alignedControls = null }: FitMediaPreviewOptions = {},
): FitMediaPreviewHandle {
  const resize = () => {
    if (!dialog.open && !dialog.hasAttribute("open")) return;
    const dims = dimensions?.() ?? null;
    const width = dims?.width ?? 0;
    const height = dims?.height ?? 0;
    if (!fillAvailable && (!width || !height)) return;

    const dialogStyle = getComputedStyle(dialog);
    const panelStyle = getComputedStyle(panel);
    const margin = readStylePixels(dialogStyle, "--preview-margin");
    const maxWidth = Math.max(1, readStylePixels(dialogStyle, "max-width") || Math.round(window.innerWidth * 0.9));
    const cssMaxHeight = readStylePixels(dialogStyle, "max-height");
    const maxHeight = Math.min(window.innerHeight - margin * 2, cssMaxHeight > 0 ? cssMaxHeight : Number.POSITIVE_INFINITY);

    const frameWidth =
      readStylePixels(dialogStyle, "border-left-width") +
      readStylePixels(dialogStyle, "border-right-width") +
      readStylePixels(panelStyle, "padding-left") +
      readStylePixels(panelStyle, "padding-right");
    const framePadding =
      readStylePixels(dialogStyle, "border-top-width") +
      readStylePixels(dialogStyle, "border-bottom-width") +
      readStylePixels(panelStyle, "padding-top") +
      readStylePixels(panelStyle, "padding-bottom");

    const frameHeight = () => {
      let value = framePadding;
      for (const child of Array.from(panel.children)) {
        if (child === media) continue;
        const style = getComputedStyle(child);
        if (style.position === "absolute" || style.position === "fixed" || style.display === "none") continue;
        value += child.getBoundingClientRect().height + readStylePixels(style, "margin-top") + readStylePixels(style, "margin-bottom");
      }
      return value;
    };

    // 先按可用宽度测量文案，再确定窗口宽度，避免沿用上一帧换行结果反复缩放。
    // 测量时移除媒体旧尺寸，避免临时滚动条挤窄文案触发下一帧抖动。
    media.style.width = "0px";
    media.style.height = "0px";
    dialog.style.width = `${maxWidth}px`;
    const availableWidth = Math.max(1, maxWidth - frameWidth);
    const availableHeight = () => Math.max(1, maxHeight - frameHeight());

    if (!width || !height) {
      media.style.width = `${availableWidth}px`;
      media.style.height = `${availableHeight()}px`;
      return;
    }

    if (alignedControls) alignedControls.style.width = `${availableWidth}px`;
    let scale = Math.min(fillAvailable ? Number.POSITIVE_INFINITY : 1, availableWidth / width, availableHeight() / height);
    if (!fillAvailable) {
      const minW = readStylePixels(dialogStyle, "--preview-min-width");
      dialog.style.width = `${Math.min(maxWidth, Math.max(minW, width * scale + frameWidth))}px`;
      scale = Math.min(scale, availableHeight() / height);
    }

    if (alignedControls) {
      // 用户确认稿要求视频控制栏与实际画面同宽；控制栏依次换行时先扣除新增行高，避免越过预览高度上限。
      const passes = Math.max(1, alignedControls.childElementCount);
      for (let pass = 0; pass < passes; pass++) {
        alignedControls.style.width = `${width * scale}px`;
        const nextScale = Math.min(scale, availableHeight() / height);
        if (nextScale === scale) break;
        scale = nextScale;
      }
      alignedControls.style.width = `${width * scale}px`;
    }

    media.style.width = `${width * scale}px`;
    media.style.height = `${height * scale}px`;
  };

  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(resize) : null;
  observer?.observe(panel);
  if (alignedControls) observer?.observe(alignedControls);
  if (typeof window !== "undefined") window.addEventListener("resize", resize);

  return {
    resize,
    dispose() {
      observer?.disconnect();
      if (typeof window !== "undefined") window.removeEventListener("resize", resize);
    },
  };
}

/**
 * 判断视口坐标是否命中媒体实际内容像素区域（而非透明包围盒）：
 * - 未加载出自然尺寸的图片返回 false，保证加载中/错误占位期点击任意遮罩均可关闭；
 * - 放大后按变换后实际边界与可见视口的交集判断，点击图片本身绝不误关弹窗。
 */
export function mediaPreviewContainsPoint(media: Element | null, viewport: Element | null, clientX: number, clientY: number): boolean {
  if (!media || !viewport) return false;
  const img = media.tagName === "IMG" ? (media as HTMLImageElement) : null;
  if (img && (!img.naturalWidth || !img.naturalHeight)) return false;

  const box = media.getBoundingClientRect();
  const clip = viewport.getBoundingClientRect();
  let { left, top, width, height } = box;
  const vid = media.tagName === "VIDEO" ? (media as HTMLVideoElement) : null;
  const naturalWidth = img?.naturalWidth || vid?.videoWidth || 0;
  const naturalHeight = img?.naturalHeight || vid?.videoHeight || 0;

  if (naturalWidth > 0 && naturalHeight > 0 && getComputedStyle(media).objectFit === "contain") {
    const scale = Math.min(width / naturalWidth, height / naturalHeight);
    left += (width - naturalWidth * scale) / 2;
    top += (height - naturalHeight * scale) / 2;
    width = naturalWidth * scale;
    height = naturalHeight * scale;
  }

  // 用户要求放大后点击图片不能关闭；按变换后的实际内容与可见视口交集判断，不按透明容器判断。
  return (
    width > 0 &&
    height > 0 &&
    clientX >= Math.max(left, clip.left) &&
    clientX <= Math.min(left + width, clip.right) &&
    clientY >= Math.max(top, clip.top) &&
    clientY <= Math.min(top + height, clip.bottom)
  );
}

const INTERACTIVE_DISMISS_EXCLUSION_SELECTOR =
  "button,input,select,textarea,a,.ui-popup,.elves-menu-popup,[role='menu'],.image-preview-caption,.video-preview-controls,.file-video-error,.video-no-poster-chip,.media-preview-loading-label";

const OPEN_POPUP_SELECTOR = "#active-popup,.ui-popup:not(.ui-menu-closing),.elves-menu-popup:not([data-ending-style]),[role='menu']:not([data-ending-style])";

const DISMISS_DRAG_TOLERANCE_PX = 6;

/**
 * 绑定共享媒体灯箱的点空白关闭交互（1:1 对齐 6072e9be6:attachments.js:229-280）：
 * - PC 与手机统一 6px 拖动容差，拖动缩放/平移松手落在空白处绝不误关；
 * - 展开右键菜单时首次空白点击仅关闭菜单，绝不连带关闭灯箱；
 * - 消费完整 click 后再关闭，避免移动端合成点击穿透到底层会话。
 */
export function bindMediaPreviewDismiss(
  dialog: HTMLDialogElement,
  media: Element | null | (() => Element | null),
  viewport: Element | null = typeof media === "function" ? null : media,
  onDismiss?: () => void,
): () => void {
  const pointers = new Set<number>();
  let pressed: { id: number; x: number; y: number; released: boolean } | null = null;

  const isBackgroundEvent = (event: MouseEvent | PointerEvent): boolean => {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest?.(INTERACTIVE_DISMISS_EXCLUSION_SELECTOR)) return false;
    // 支持传入动态 getter，确保灯箱原地切换图片后仍按当前激活图片的实际像素区域判定点空白关闭。
    const activeMedia = typeof media === "function" ? media() : media;
    return !mediaPreviewContainsPoint(activeMedia, viewport, event.clientX, event.clientY);
  };

  const isPopupOpen = (): boolean => {
    // 严格对齐基线 6072e9be6:assets/harness/attachments.js:237-241：
    // 仅检测挂载在当前 dialog 内部的右键弹层（或全局 #active-popup），绝不扫描模态背景中已被 inert 的其他 [role="menu"] / .elves-menu-popup，
    // 否则背景存在已展开或常驻菜单（如阅读器会话菜单）时会永久阻断图片/视频灯箱的点空白关闭。
    if (dialog.querySelector?.(OPEN_POPUP_SELECTOR)) return true;
    if (typeof document !== "undefined" && document.getElementById?.("active-popup")) return true;
    return false;
  };

  const handlePointerDown = (event: PointerEvent) => {
    pointers.add(event.pointerId);
    pressed =
      pointers.size === 1 && event.isPrimary !== false && event.button === 0 && !isPopupOpen() && isBackgroundEvent(event)
        ? { id: event.pointerId, x: event.clientX, y: event.clientY, released: false }
        : null;
  };

  const handlePointerMove = (event: PointerEvent) => {
    // PC 和手机共用 6 个 CSS 像素的单击容差；拖动、滚动及双指操作结束后不能误关弹窗。
    if (
      pressed?.id === event.pointerId &&
      (Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) > DISMISS_DRAG_TOLERANCE_PX || !isBackgroundEvent(event))
    ) {
      pressed = null;
    }
  };

  const handlePointerUp = (event: PointerEvent) => {
    pointers.delete(event.pointerId);
    if (pressed?.id !== event.pointerId) return;
    handlePointerMove(event);
    if (pressed) pressed.released = true;
  };

  const handlePointerCancel = (event: PointerEvent) => {
    pointers.delete(event.pointerId);
    pressed = null;
  };

  const handleClick = (event: MouseEvent) => {
    const shouldDismiss = Boolean(pressed?.released && pointers.size === 0 && !isPopupOpen() && isBackgroundEvent(event));
    pressed = null;
    // 用户要求内容以外单击关闭；消费完整 click 后再关闭，避免手机的合成点击穿透到会话。
    if (shouldDismiss) {
      event.preventDefault();
      event.stopPropagation();
      if (onDismiss) onDismiss();
      else if (typeof dialog.close === "function") dialog.close();
      else dialog.removeAttribute("open");
    }
  };

  dialog.addEventListener("pointerdown", handlePointerDown);
  dialog.addEventListener("pointermove", handlePointerMove);
  dialog.addEventListener("pointerup", handlePointerUp);
  dialog.addEventListener("pointercancel", handlePointerCancel);
  dialog.addEventListener("click", handleClick);

  return () => {
    dialog.removeEventListener("pointerdown", handlePointerDown);
    dialog.removeEventListener("pointermove", handlePointerMove);
    dialog.removeEventListener("pointerup", handlePointerUp);
    dialog.removeEventListener("pointercancel", handlePointerCancel);
    dialog.removeEventListener("click", handleClick);
    pointers.clear();
    pressed = null;
  };
}
