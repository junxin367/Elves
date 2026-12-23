// 1:1 迁自 6072e9be6:assets/harness/ui/image-zoom.js：
// 图片预览弹窗缩放与平移手势引擎：以弹窗视口可用宽高完整适配，小图不自动放大；
// 支持无修饰键指针中心滚轮缩放、拖拽平移与边界钳制、双击 2x/复位、触屏双指捏合+单指拖动、键盘 +/-/0 与 ResizeObserver 重适配。

import { type RefObject, useLayoutEffect } from "react";
import { mediaPreviewContainsPoint } from "./mediaPreviewDismiss";

export type ImagePointHitPredicate = (image: HTMLImageElement, viewport: HTMLElement, clientX: number, clientY: number) => boolean;

export function enableImagePreviewZoom(
  viewport: HTMLElement,
  image: HTMLImageElement,
  containsPoint: ImagePointHitPredicate = mediaPreviewContainsPoint,
): () => void {
  const pointers = new Map<number, { x: number; y: number }>();

  // 以实际布局盒尺寸为准（无显式宽高的 SVG 在绝对定位下 offsetWidth 可能大于 naturalWidth），确保默认完整显示在视口内。
  const baseWidth = () => image.offsetWidth || image.naturalWidth;
  const baseHeight = () => image.offsetHeight || image.naturalHeight;
  const fittedScale = () => {
    const bw = baseWidth();
    const bh = baseHeight();
    if (!(bw > 0) || !(bh > 0)) return 1;
    return Math.min(1, viewport.clientWidth / bw, viewport.clientHeight / bh);
  };

  let minScale = fittedScale();
  let scale = minScale;
  let x = 0;
  let y = 0;

  const render = () => {
    const limitX = Math.max(0, (baseWidth() * scale - viewport.clientWidth) / 2);
    const limitY = Math.max(0, (baseHeight() * scale - viewport.clientHeight) / 2);
    x = Math.max(-limitX, Math.min(limitX, x));
    y = Math.max(-limitY, Math.min(limitY, y));
    image.style.transform = `translate(-50%, -50%) translate(${x}px, ${y}px) scale(${scale})`;
    viewport.classList.toggle("image-preview-zoomed", scale > minScale);
  };

  const toViewportPoint = (clientX: number, clientY: number) => {
    const box = viewport.getBoundingClientRect();
    return { x: clientX - box.left - box.width / 2, y: clientY - box.top - box.height / 2 };
  };

  const zoomAt = (nextScale: number, center = { x: 0, y: 0 }) => {
    const clampedScale = Math.max(minScale, nextScale);
    if (!(scale > 0)) return;
    const ratio = clampedScale / scale;
    x = center.x - (center.x - x) * ratio;
    y = center.y - (center.y - y) * ratio;
    scale = clampedScale;
    render();
  };

  const reset = () => {
    scale = minScale;
    x = 0;
    y = 0;
    render();
  };

  const readGesture = () => {
    const [first, second] = pointers.values();
    if (!first) return { x: 0, y: 0, distance: 0 };
    const midX = second ? (first.x + second.x) / 2 : first.x;
    const midY = second ? (first.y + second.y) / 2 : first.y;
    return {
      ...toViewportPoint(midX, midY),
      distance: second ? Math.hypot(first.x - second.x, first.y - second.y) : 0,
    };
  };

  const handlePointerDown = (event: PointerEvent) => {
    if (event.pointerType !== "touch" && event.button !== 0) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    // 聊天弹窗要求图片周围空白可关闭；不捕获空白单击，仍记录触点以保留跨空白的双指缩放。
    if (pointers.size === 1 && !containsPoint(image, viewport, event.clientX, event.clientY)) return;
    event.preventDefault();
    viewport.focus({ preventScroll: true });
    try {
      viewport.setPointerCapture(event.pointerId);
    } catch {}
  };

  const handlePointerMove = (event: PointerEvent) => {
    if (!pointers.has(event.pointerId)) return;
    event.preventDefault();
    const before = readGesture();
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const after = readGesture();
    // 默认完整显示图片，双指缩小后也不能小于适应当前视口的尺寸。
    const nextScale = Math.max(minScale, before.distance ? (scale * after.distance) / before.distance : scale);
    if (!(scale > 0)) return;
    const ratio = nextScale / scale;
    x = after.x - (before.x - x) * ratio;
    y = after.y - (before.y - y) * ratio;
    scale = nextScale;
    render();
  };

  const releasePointer = (event: PointerEvent) => {
    pointers.delete(event.pointerId);
  };

  const handleWheel = (event: WheelEvent) => {
    if (!event.deltaY) return;
    event.preventDefault();
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1);
    zoomAt(scale * Math.exp(-Math.max(-400, Math.min(400, delta)) * 0.002), toViewportPoint(event.clientX, event.clientY));
  };

  const handleDoubleClick = (event: MouseEvent) => {
    event.preventDefault();
    if (scale > minScale) reset();
    else zoomAt(scale * 2, toViewportPoint(event.clientX, event.clientY));
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey || !["+", "=", "-", "0"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "0") reset();
    else zoomAt(scale * (event.key === "-" ? 1 / 1.25 : 1.25));
  };

  viewport.addEventListener("pointerdown", handlePointerDown);
  viewport.addEventListener("pointermove", handlePointerMove);
  viewport.addEventListener("pointerup", releasePointer);
  viewport.addEventListener("pointercancel", releasePointer);
  viewport.addEventListener("lostpointercapture", releasePointer);
  viewport.addEventListener("wheel", handleWheel, { passive: false });
  viewport.addEventListener("dblclick", handleDoubleClick);
  viewport.addEventListener("keydown", handleKeyDown);

  const resizeObserver =
    typeof ResizeObserver === "function"
      ? new ResizeObserver(() => {
          pointers.clear();
          const nextMinScale = fittedScale();
          // 隐藏标签的零尺寸不是新缩放基准；切回后按实际面板宽高适配。
          if (!(nextMinScale > 0)) return;
          if (scale === minScale) {
            scale = nextMinScale;
            x = 0;
            y = 0;
          } else {
            scale = Math.max(nextMinScale, scale);
          }
          minScale = nextMinScale;
          render();
        })
      : null;

  resizeObserver?.observe(viewport);
  render();

  return () => {
    resizeObserver?.disconnect();
    viewport.removeEventListener("pointerdown", handlePointerDown);
    viewport.removeEventListener("pointermove", handlePointerMove);
    viewport.removeEventListener("pointerup", releasePointer);
    viewport.removeEventListener("pointercancel", releasePointer);
    viewport.removeEventListener("lostpointercapture", releasePointer);
    viewport.removeEventListener("wheel", handleWheel);
    viewport.removeEventListener("dblclick", handleDoubleClick);
    viewport.removeEventListener("keydown", handleKeyDown);
    viewport.classList.remove("image-preview-zoomed");
    pointers.clear();
  };
}

export interface UseImagePreviewZoomOptions {
  readonly viewportRef: RefObject<HTMLElement | null>;
  readonly imageRef: RefObject<HTMLImageElement | null>;
  readonly enabled: boolean;
  readonly resetKey?: string | number;
}

/** React Hook 封装：在图片就绪后自动启用完整缩放与平移手势引擎，卸载或换图时在绘制前完成重适配，避免切回已缓存图片时出现旧缩放瞬闪。 */
export function useImagePreviewZoom({ viewportRef, imageRef, enabled, resetKey }: UseImagePreviewZoomOptions): void {
  useLayoutEffect(() => {
    if (!enabled) return;
    const viewport = viewportRef.current;
    const image = imageRef.current;
    if (!viewport || !image) return;
    return enableImagePreviewZoom(viewport, image, mediaPreviewContainsPoint);
  }, [enabled, imageRef, resetKey, viewportRef]);
}
