// 图片预览弹窗缩放手势：以弹窗视口可用宽高完整适配，小图不自动放大。
export function enableImagePreviewZoom(viewport, image, containsPoint = () => true) {
  const pointers = new Map();
  // 以实际布局盒尺寸为准（无显式宽高的 SVG 在绝对定位下 offsetWidth 可能大于 naturalWidth），确保默认完整显示在视口内。
  const baseWidth = () => image.offsetWidth || image.naturalWidth;
  const baseHeight = () => image.offsetHeight || image.naturalHeight;
  const fittedScale = () => Math.min(1, viewport.clientWidth / baseWidth(), viewport.clientHeight / baseHeight());
  let minScale = fittedScale(),
    scale = minScale,
    x = 0,
    y = 0;
  const render = () => {
    const limitX = Math.max(0, (baseWidth() * scale - viewport.clientWidth) / 2);
    const limitY = Math.max(0, (baseHeight() * scale - viewport.clientHeight) / 2);
    x = Math.max(-limitX, Math.min(limitX, x));
    y = Math.max(-limitY, Math.min(limitY, y));
    image.style.transform = `translate(-50%, -50%) translate(${x}px, ${y}px) scale(${scale})`;
    viewport.classList.toggle("image-preview-zoomed", scale > minScale);
  };
  const point = (clientX, clientY) => {
    const box = viewport.getBoundingClientRect();
    return { x: clientX - box.left - box.width / 2, y: clientY - box.top - box.height / 2 };
  };
  const zoomAt = (nextScale, center = { x: 0, y: 0 }) => {
    nextScale = Math.max(minScale, nextScale);
    if (!(scale > 0)) return;
    const ratio = nextScale / scale;
    x = center.x - (center.x - x) * ratio;
    y = center.y - (center.y - y) * ratio;
    scale = nextScale;
    render();
  };
  const reset = () => {
    scale = minScale;
    x = 0;
    y = 0;
    render();
  };
  const gesture = () => {
    const [first, second] = pointers.values();
    return {
      ...point(second ? (first.x + second.x) / 2 : first.x, second ? (first.y + second.y) / 2 : first.y),
      distance: second ? Math.hypot(first.x - second.x, first.y - second.y) : 0,
    };
  };
  viewport.onpointerdown = event => {
    if (event.pointerType !== "touch" && event.button !== 0) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    // 聊天弹窗要求图片周围空白可关闭；不捕获空白单击，仍记录触点以保留跨空白的双指缩放。
    if (pointers.size === 1 && !containsPoint(image, viewport, event.clientX, event.clientY)) return;
    event.preventDefault();
    viewport.focus({ preventScroll: true });
    viewport.setPointerCapture(event.pointerId);
  };
  viewport.onpointermove = event => {
    if (!pointers.has(event.pointerId)) return;
    event.preventDefault();
    const before = gesture();
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const after = gesture();
    // 默认完整显示图片，双指缩小后也不能小于适应当前视口的尺寸。
    const nextScale = Math.max(minScale, before.distance ? (scale * after.distance) / before.distance : scale);
    if (!(scale > 0)) return;
    const ratio = nextScale / scale;
    x = after.x - (before.x - x) * ratio;
    y = after.y - (before.y - y) * ratio;
    scale = nextScale;
    render();
  };
  const release = event => {
    pointers.delete(event.pointerId);
  };
  viewport.onpointerup = release;
  viewport.onpointercancel = release;
  viewport.onlostpointercapture = release;
  const wheel = event => {
    if (!event.deltaY) return;
    event.preventDefault();
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1);
    zoomAt(scale * Math.exp(-Math.max(-400, Math.min(400, delta)) * 0.002), point(event.clientX, event.clientY));
  };
  viewport.addEventListener("wheel", wheel, { passive: false });
  viewport.ondblclick = event => {
    event.preventDefault();
    if (scale > minScale) reset();
    else zoomAt(scale * 2, point(event.clientX, event.clientY));
  };
  viewport.onkeydown = event => {
    if (event.ctrlKey || event.metaKey || event.altKey || !["+", "=", "-", "0"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "0") reset();
    else zoomAt(scale * (event.key === "-" ? 1 / 1.25 : 1.25));
  };
  const resizeObserver = new ResizeObserver(() => {
    pointers.clear();
    const nextMinScale = fittedScale();
    // 隐藏标签的零尺寸不是新缩放基准；切回后按实际面板宽高适配。
    if (!(nextMinScale > 0)) return;
    if (scale === minScale) {
      scale = nextMinScale;
      x = 0;
      y = 0;
    } else scale = Math.max(nextMinScale, scale);
    minScale = nextMinScale;
    render();
  });
  resizeObserver.observe(viewport);
  render();
  return () => {
    resizeObserver.disconnect();
    viewport.removeEventListener("wheel", wheel);
    pointers.clear();
    viewport.onpointerdown = viewport.onpointermove = viewport.onpointerup = viewport.onpointercancel = null;
    viewport.onlostpointercapture = viewport.ondblclick = viewport.onkeydown = null;
  };
}
