import { remoteMediaCandidates, remoteMediaUrl } from "./channels.js";
import { sha256Hex } from "./sha256.js";
import { copyLocalInput, desktopImagePattern, imageAttachmentPayload, isLocalInput, localInputBridge, stagedImageUrl, stagedVideoPosterUrl, stagedVideoUrl, validateLocalInputs } from "./local-inputs.js";
import { captureTransferInputs, hasTransferFiles, readTransferInputs, stageTransferredInputs } from "./transfer-inputs.js";
import { readClipboardContent } from "./ui/clipboard.js";
import { icon } from "./ui/icons.js";
import { bindImageContextMenu } from "./ui/media-menu.js";

// 用户要求 Codex/Claude/Antigravity 单条固定最多 8 张；添加、粘贴、拖拽与草稿/队列恢复共用此值，并与 Rust MAX_INPUT_IMAGE_COUNT 同步。
const MAX_IMAGE_COUNT = 8;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_BYTES = 12 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 16_384;
const MAX_IMAGE_PIXELS = 100_000_000;
// 用户要求超长粘贴文本自动折叠为文件附件，避免粘贴大段日志或代码卡顿编辑框；
// 16 KiB（16384 字符）以上且当前允许文件输入时自动生成 pasted-text-N.txt 附件。
export const LONG_PASTE_TEXT_THRESHOLD = 16 * 1024;
const remoteImagePattern = /^\/api\/images\/[A-Za-z0-9_-]{20,128}$/u;
const supportedMimes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
// 用户要求增加图片格式；额外格式在客户端解码并转为 PNG，发送和恢复仍使用原生引擎支持的四种格式。
const convertibleMimes = new Set(["image/bmp", "image/avif", "image/svg+xml", "image/x-icon"]);
const imageFileExtensions = /\.(?:png|apng|jpe?g|jpe|jfif|jif|jfi|pjpeg|pjp|gif|webp|bmp|avif|svg|ico|cur)$/iu;
function canonicalImageMime(value) {
  const mime = String(value || "").toLowerCase().split(";", 1)[0].trim();
  return ({ "image/jpg": "image/jpeg", "image/pjpeg": "image/jpeg", "image/jfif": "image/jpeg",
    "image/apng": "image/png", "image/x-png": "image/png", "image/x-ms-bmp": "image/bmp",
    "image/x-bmp": "image/bmp", "image/vnd.microsoft.icon": "image/x-icon" })[mime] || mime;
}
function imageInputFile(file) {
  const mime = canonicalImageMime(file?.type);
  return supportedMimes.has(mime) || convertibleMimes.has(mime) || imageFileExtensions.test(file?.name || "");
}
const remoteVideoPattern = /^\/api\/videos\/[a-f0-9]{64}$/u;
const MEDIA_RECOVERY_TIMEOUT_MS = 15_000;
const VIDEO_PREVIEW_LOADING_DELAY_MS = 180;

function loadVideoPoster(image, path, loaded = () => {}) {
  if (image.posterRecovery?.path === path) return;
  image.posterRecovery?.dispose();
  const candidates = [...new Set(remoteMediaCandidates(path))];
  let next = 0, disposed = false, settled = false;
  const currentSource = () => !image.currentSrc
    || image.currentSrc === new URL(image.getAttribute("src"), location.href).href;
  const advance = () => {
    if (disposed || settled) return;
    const source = candidates[next++];
    if (source) image.src = source;
    else image.hidden = true;
  };
  image.posterRecovery = {
    path,
    dispose() { disposed = true; image.onload = null; image.onerror = null; }
  };
  image.crossOrigin = "anonymous";
  image.onload = () => {
    if (disposed || settled || !currentSource()) return;
    settled = true;
    image.hidden = false;
    loaded(image.getAttribute("src"));
  };
  image.onerror = () => { if (currentSource()) advance(); };
  advance();
}

export function videoPreviewMarkup(asset, label = "") {
  if (!remoteVideoPattern.test(asset?.url || "") || asset.poster !== `${asset.url}/poster`) return "";
  const escape = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
  const name = escape(label || asset.name || "视频");
  // 正文只包含静态封面；这里不能创建 video、source 或指向视频的链接，也不设重复原生 title；
  // 完整 aria-label / aria-haspopup 统一在 DOMPurify 净化后由 bindMessageVideos 注入（避免被 ALLOW_ARIA_ATTR:false 剥离）。
  return `<button type="button" class="message-video-preview">`
    + `<span class="message-video-cover"><img class="message-video-poster" crossorigin="anonymous" data-remote-media="${escape(asset.poster)}" alt="${name}" loading="lazy" decoding="async">`
    + `<span class="message-video-badge">▶</span></span><span class="message-video-name">${name}</span></button>`;
}

function videoTime(value) {
  const seconds = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function videoPreviewIcon(name) {
  const paths = {
    close: '<path d="m6 6 12 12M18 6 6 18"/>',
    play: '<circle cx="12" cy="12" r="9"/><path d="m10 8 6 4-6 4Z" fill="currentColor" stroke="none"/>',
    pause: '<circle cx="12" cy="12" r="9"/><path d="M9 8h2v8H9ZM13 8h2v8h-2Z" fill="currentColor" stroke="none"/>'
  };
  const icon = document.createElement("span");
  icon.className = "ui-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${paths[name]}</svg>`;
  return icon;
}

export function fitMediaPreview(dialog, panel, media, dimensions, { fillAvailable = false, alignedControls = null } = {}) {
  const pixels = (style, property) => Number.parseFloat(style.getPropertyValue(property)) || 0;
  const resize = () => {
    if (!dialog.open) return;
    const { width, height } = dimensions?.() || {};
    if (!fillAvailable && (!width || !height)) return;
    const dialogStyle = getComputedStyle(dialog), panelStyle = getComputedStyle(panel);
    const margin = pixels(dialogStyle, "--preview-margin");
    const maxWidth = Math.max(1, pixels(dialogStyle, "max-width"));
    const maxHeight = Math.min(window.innerHeight - margin * 2, pixels(dialogStyle, "max-height") || Infinity);
    const frameWidth = pixels(dialogStyle, "border-left-width") + pixels(dialogStyle, "border-right-width")
      + pixels(panelStyle, "padding-left") + pixels(panelStyle, "padding-right");
    const framePadding = pixels(dialogStyle, "border-top-width") + pixels(dialogStyle, "border-bottom-width")
      + pixels(panelStyle, "padding-top") + pixels(panelStyle, "padding-bottom");
    const frameHeight = () => {
      let value = framePadding;
      for (const child of panel.children) {
        if (child === media) continue;
        const style = getComputedStyle(child);
        if (style.position === "absolute" || style.position === "fixed" || style.display === "none") continue;
        value += child.getBoundingClientRect().height + pixels(style, "margin-top") + pixels(style, "margin-bottom");
      }
      return value;
    };
    // 先按可用宽度测量文案，再确定窗口宽度，避免沿用上一帧的换行结果反复缩放。
    // 测量时移除媒体的旧尺寸，避免临时滚动条挤窄文案、触发下一帧再次调整。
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
    let scale = Math.min(fillAvailable ? Infinity : 1, availableWidth / width, availableHeight() / height);
    if (!fillAvailable) {
      dialog.style.width = `${Math.min(maxWidth, Math.max(pixels(dialogStyle, "--preview-min-width"), width * scale + frameWidth))}px`;
      // 最终宽度下文案可能换行；只收缩媒体区域，窗口宽度不再随换行来回变化。
      scale = Math.min(scale, availableHeight() / height);
    }
    if (alignedControls) {
      // 确认稿要求控件与实际视频同宽；控件依次换行时先扣除新增行高，避免越过预览高度上限。
      for (let pass = 0; pass < alignedControls.childElementCount; pass++) {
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
  const observer = new ResizeObserver(resize);
  observer.observe(panel);
  // 时长文本变化可能让控件换行，即使面板已达最大高度，也要重新给控件预留空间。
  if (alignedControls) observer.observe(alignedControls);
  window.addEventListener("resize", resize);
  return {
    resize,
    dispose() { observer.disconnect(); window.removeEventListener("resize", resize); }
  };
}

export function mediaPreviewContainsPoint(media, viewport, clientX, clientY) {
  const box = media.getBoundingClientRect(), clip = viewport.getBoundingClientRect();
  let { left, top, width, height } = box;
  const naturalWidth = media.naturalWidth || media.videoWidth, naturalHeight = media.naturalHeight || media.videoHeight;
  if (naturalWidth > 0 && naturalHeight > 0 && getComputedStyle(media).objectFit === "contain") {
    const scale = Math.min(width / naturalWidth, height / naturalHeight);
    left += (width - naturalWidth * scale) / 2; top += (height - naturalHeight * scale) / 2;
    width = naturalWidth * scale; height = naturalHeight * scale;
  }
  // 用户要求放大后点击图片不能关闭；按变换后的实际内容与可见视口交集判断，不按透明容器判断。
  return width > 0 && height > 0 && clientX >= Math.max(left, clip.left)
    && clientX <= Math.min(left + width, clip.right) && clientY >= Math.max(top, clip.top)
    && clientY <= Math.min(top + height, clip.bottom);
}

export function bindMediaPreviewDismiss(dialog, media, viewport = media) {
  const pointers = new Set();
  let pressed = null;
  // 右键弹层（.ui-popup）挂在 dialog 内部以避开模态 inert；点击菜单自身不视为背景，且菜单展开时首次空白点击仅关闭菜单不连带关闭预览。
  const background = event => !event.target.closest?.("button,input,select,textarea,a,.ui-popup,.image-preview-caption,.video-preview-controls,.file-video-error,.media-preview-loading-label")
    && !mediaPreviewContainsPoint(media, viewport, event.clientX, event.clientY);
  const popupOpen = () => !!(dialog.querySelector?.("#active-popup,.ui-popup")
    || (typeof document !== "undefined" && document.getElementById?.("active-popup")));
  const down = event => {
    pointers.add(event.pointerId);
    pressed = pointers.size === 1 && event.isPrimary !== false && event.button === 0 && !popupOpen() && background(event)
      ? { id: event.pointerId, x: event.clientX, y: event.clientY, released: false } : null;
  };
  const move = event => {
    // PC 和手机共用 6 个 CSS 像素的单击容差；拖动、滚动及双指操作结束后不能误关弹窗。
    if (pressed?.id === event.pointerId && (Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) > 6
        || !background(event))) pressed = null;
  };
  const up = event => {
    pointers.delete(event.pointerId);
    if (pressed?.id !== event.pointerId) return;
    move(event);
    if (pressed) pressed.released = true;
  };
  const cancel = event => { pointers.delete(event.pointerId); pressed = null; };
  const click = event => {
    const dismiss = pressed?.released && !pointers.size && background(event);
    pressed = null;
    // 用户要求内容以外单击关闭；消费完整 click 后再关闭，避免手机的合成点击穿透到会话。
    if (dismiss) { event.preventDefault(); event.stopPropagation(); dialog.close(); }
  };
  const handlers = { pointerdown: down, pointermove: move, pointerup: up, pointercancel: cancel, click };
  for (const [name, handler] of Object.entries(handlers)) dialog.addEventListener(name, handler);
  return () => {
    for (const [name, handler] of Object.entries(handlers)) dialog.removeEventListener(name, handler);
    pointers.clear(); pressed = null;
  };
}

// 用户要求图片、流程图与视频共用同一个媒体预览容器；按 [open] 遍历关闭全部在途弹窗，
// 避免异步 onclose 尚未 remove() 的旧闭合节点遮蔽 querySelector 导致新弹窗漏关。
export function closeActiveMediaPreviews() {
  if (typeof document === "undefined") return;
  const openDialogs = typeof document.querySelectorAll === "function"
    ? [...document.querySelectorAll("#image-preview-dialog[open], #video-preview-dialog[open]")]
    : [document.querySelector?.("#image-preview-dialog[open]"), document.querySelector?.("#video-preview-dialog[open]")].filter(Boolean);
  for (const dialog of openDialogs) dialog.close?.();
}

let videoPreviewObserver = null;
export function setVideoPreviewObserver(observer) {
  videoPreviewObserver = typeof observer === "function" ? observer : null;
}

export function openVideoPreview(trigger, source, poster, name, prepareAccess = () => {}, fileAccess = null) {
  const validStagedVideo = /^\/api\/input-files\/[0-9a-f-]{36}\/(?:[0-9]|1[0-5])\/video$/u.test(source || "")
    && poster === `${source}/poster`;
  // 工作区视频有独立的项目/设备授权；编辑区暂存视频走 /api/input-files/<uuid>/<index>/video（按 device.id 隔离）。
  if (fileAccess ? !/^\/api\/workspace\/media\/[a-f0-9]{64}$/u.test(source) || (poster != null && poster !== `${source}/poster`)
    : (!remoteVideoPattern.test(source) && !validStagedVideo) || poster !== `${source}/poster`) return;
  const sourceRoutes = () => fileAccess ? [source] : remoteMediaCandidates(source);
  prepareAccess();
  closeActiveMediaPreviews();
  const dialog = document.createElement("dialog");
  dialog.id = "video-preview-dialog";
  videoPreviewObserver?.(trigger, dialog);
  dialog.className = "image-preview-dialog video-preview-dialog";
  dialog.setAttribute("aria-label", `视频预览：${name}`);
  const panel = document.createElement("div");
  panel.className = "video-preview-panel";
  const close = document.createElement("button");
  close.type = "button";
  close.className = "image-preview-close";
  close.append(videoPreviewIcon("close"));
  close.setAttribute("aria-label", "关闭视频预览");
  close.onclick = () => dialog.close();
  const stage = document.createElement("div");
  stage.className = "video-preview-stage";
  const video = document.createElement("video");
  video.className = "video-preview-media";
  video.preload = "none";
  video.playsInline = true;
  video.crossOrigin = "anonymous";
  video.disablePictureInPicture = true;
  video.disableRemotePlayback = true;
  const initialPoster = fileAccess ? (poster || null) : remoteMediaCandidates(poster)[0];
  if (initialPoster) video.poster = initialPoster;
  // 用户确认弹窗视频的加载、缓冲与失败提示与文件页内保持一致（方案 A）：
  // 均作为画面内脱离文档流的毛玻璃浮层展示，不在控制栏下方增设流式状态行，且延迟 180ms 防本地秒开闪烁。
  const loadingOverlay = document.createElement("div");
  loadingOverlay.className = "file-video-loading";
  loadingOverlay.setAttribute("role", "status");
  loadingOverlay.setAttribute("aria-live", "polite");
  loadingOverlay.setAttribute("aria-hidden", "true");
  const loadingSpinner = document.createElement("span");
  loadingSpinner.className = "file-video-loading-spinner";
  loadingSpinner.setAttribute("aria-hidden", "true");
  const loadingText = document.createElement("span");
  loadingText.className = "file-video-loading-text";
  loadingText.textContent = "正在加载…";
  loadingOverlay.append(loadingSpinner, loadingText);
  const errorOverlay = document.createElement("div");
  errorOverlay.className = "file-video-error";
  errorOverlay.setAttribute("role", "status");
  errorOverlay.setAttribute("aria-live", "polite");
  errorOverlay.setAttribute("aria-hidden", "true");
  const errorCard = document.createElement("div");
  errorCard.className = "file-video-error-card";
  const errorText = document.createElement("p");
  errorText.className = "file-video-error-text";
  const retryButton = document.createElement("button");
  retryButton.type = "button";
  retryButton.className = "file-video-retry";
  retryButton.textContent = "重试";
  retryButton.disabled = true;
  errorCard.append(icon("errorCircle"), errorText, retryButton);
  errorOverlay.append(errorCard);
  stage.append(video, loadingOverlay, errorOverlay);
  // 弹窗打开时仍然没有 src。只有下方播放按钮的点击事件可以设置 src。
  const controls = document.createElement("div");
  controls.className = "video-preview-controls";
  const play = document.createElement("button");
  play.type = "button";
  play.className = "icon-button video-preview-play";
  play.append(videoPreviewIcon("play"));
  play.setAttribute("aria-label", "播放视频");
  play.title = "播放视频";
  const progress = document.createElement("input");
  progress.type = "range";
  progress.className = "video-preview-progress";
  progress.min = "0";
  progress.max = "1";
  progress.step = "0.1";
  progress.value = "0";
  progress.disabled = true;
  progress.setAttribute("aria-label", "视频播放进度");
  const time = document.createElement("span");
  time.className = "video-preview-time";
  time.textContent = "0:00 / 0:00";
  const title = document.createElement("p");
  title.className = "image-preview-caption";
  title.textContent = name;
  const cover = new Image();
  const thumbnail = trigger?.querySelector(".message-video-poster, .composer-video-poster");
  let playbackDimensions = fileAccess?.dimensions?.width > 0 && fileAccess?.dimensions?.height > 0
    ? { width: fileAccess.dimensions.width, height: fileAccess.dimensions.height } : null;
  // 确认稿保留整页居中的预览壳，画面容器（含浮层）和控件单独等比适配。先用页内已确认尺寸或封面比例（未知时 16:9），不为测量提前加载视频。
  const layout = fitMediaPreview(dialog, panel, stage, () => {
    if (playbackDimensions) return playbackDimensions;
    const image = cover.naturalWidth && cover.naturalHeight ? cover : thumbnail;
    return image?.naturalWidth && image.naturalHeight
      ? { width: image.naturalWidth, height: image.naturalHeight } : { width: 16, height: 9 };
  }, { fillAvailable: true, alignedControls: controls });
  if (!fileAccess) loadVideoPoster(cover, poster, source => {
    video.poster = source;
    if (thumbnail?.hidden) thumbnail.src = source;
    if (!playbackDimensions) layout.resize();
  });
  let closed = false, seeking = false, failed = false, pendingSeek = fileAccess?.position || null;
  let wantsPlayback = false, recoveryTimer = null, loadingTimer = null, attempt = 0, playRequest = 0, failureToken = 0;
  let loadingVisible = false, loadingLabel = "正在加载…", sourceLoadingLabel = "", failedMessage = "";
  let candidates = [], lastMediaTime = 0;
  const attempted = new Set();
  const clearRecovery = () => { clearTimeout(recoveryTimer); recoveryTimer = null; };
  const syncStatusOverlays = () => {
    const showLoading = loadingVisible && !failed && wantsPlayback && !closed;
    if (showLoading) loadingText.textContent = loadingLabel;
    loadingOverlay.classList.toggle("is-visible", showLoading);
    loadingOverlay.setAttribute("aria-hidden", showLoading ? "false" : "true");
    const showError = failed && !!failedMessage && !closed;
    if (!showError && typeof document !== "undefined" && document.activeElement
        && (document.activeElement === retryButton || errorOverlay.contains?.(document.activeElement))) {
      // 隐藏并禁用错误浮层前先将焦点归还播放按钮，避免触发 aria-hidden 后代保留焦点告警或焦点丢失。
      play.focus?.({ preventScroll: true });
    }
    if (showError) errorText.textContent = failedMessage;
    errorOverlay.classList.toggle("is-visible", showError);
    errorOverlay.setAttribute("aria-hidden", showError ? "false" : "true");
    retryButton.disabled = !showError;
  };
  const clearLoading = () => {
    clearTimeout(loadingTimer);
    loadingTimer = null;
    if (!loadingVisible) return;
    loadingVisible = false;
    syncStatusOverlays();
  };
  const scheduleLoading = (label = "正在加载…", { preserveSourceLabel = false } = {}) => {
    // 首次切源加载或线路切换尚未开始正常播流前，保留阶段文案（如“正在切换播放线路…”），不被紧随的 waiting 覆写。
    loadingLabel = preserveSourceLabel && sourceLoadingLabel ? sourceLoadingLabel : label;
    if (loadingVisible) {
      loadingText.textContent = loadingLabel;
      syncStatusOverlays();
      return;
    }
    if (loadingTimer !== null) return;
    loadingTimer = setTimeout(() => {
      loadingTimer = null;
      if (closed || !dialog.open || !wantsPlayback || failed || video.readyState >= 3) return;
      loadingVisible = true;
      loadingText.textContent = loadingLabel;
      syncStatusOverlays();
    }, VIDEO_PREVIEW_LOADING_DELAY_MS);
  };
  const currentSource = () => {
    const source = video.getAttribute("src");
    return source && (!video.currentSrc || video.currentSrc === new URL(source, location.href).href);
  };
  const resizeToVideo = () => {
    if (closed || !dialog.open || !currentSource() || !video.videoWidth || !video.videoHeight) return;
    const { videoWidth: width, videoHeight: height } = video;
    if (width === playbackDimensions?.width && height === playbackDimensions?.height) return;
    // 播放器的实际尺寸优先于封面；暂停、切换线路或封面迟到时不退回占位比例。
    playbackDimensions = { width, height };
    layout.resize();
  };
  video.addEventListener("loadedmetadata", resizeToVideo);
  video.addEventListener("resize", resizeToVideo);
  const sync = () => {
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    if (duration && video.readyState >= 1 && currentSource() && pendingSeek !== null) {
      const target = pendingSeek;
      pendingSeek = null;
      video.currentTime = Math.min(target, duration);
    }
    progress.max = String(duration || 1);
    progress.disabled = !duration || !video.getAttribute("src");
    if (!seeking) progress.value = String(video.currentTime || 0);
    progress.setAttribute("aria-valuetext", `${videoTime(video.currentTime)} / ${videoTime(duration)}`);
    time.textContent = `${videoTime(video.currentTime)} / ${videoTime(duration)}`;
    play.replaceChildren(videoPreviewIcon(wantsPlayback ? "pause" : "play"));
    const playLabel = wantsPlayback ? "暂停视频" : video.ended ? "重播视频" : failed ? "重试播放视频" : "播放视频";
    play.setAttribute("aria-label", playLabel);
    play.title = playLabel;
  };
  const fail = message => {
    const token = ++failureToken;
    clearRecovery();
    sourceLoadingLabel = "";
    clearLoading();
    wantsPlayback = false;
    failed = true;
    failedMessage = message;
    ++playRequest;
    video.pause();
    syncStatusOverlays();
    if (fileAccess) void Promise.resolve(fileAccess.onFailure?.(video.error?.code)).then(reason => {
      if (!closed && failed && token === failureToken && reason) {
        failedMessage = reason;
        syncStatusOverlays();
      }
    }).catch(() => {});
    sync();
  };
  const armRecovery = () => {
    if (recoveryTimer !== null || !wantsPlayback || closed || !dialog.open) return;
    const observed = attempt;
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null;
      if (closed || !dialog.open || !wantsPlayback || observed !== attempt) return;
      if (video.error && video.error.code !== 2) {
        fail("视频无法播放，格式可能不受支持或文件已不可用");
        return;
      }
      recover();
    }, MEDIA_RECOVERY_TIMEOUT_MS);
  };
  const requestPlayback = () => {
    const observed = attempt, request = ++playRequest;
    armRecovery();
    void video.play().catch(error => {
      if (closed || !dialog.open || observed !== attempt || request !== playRequest || !wantsPlayback) return;
      if (error?.name === "AbortError") { fail("播放已取消，请重试"); return; }
      if (video.error?.code === 2) { recover(); return; }
      fail("无法播放视频，请重试或在电脑端查看");
    });
  };
  const selectSource = (source, target, label = "正在加载…") => {
    clearRecovery();
    ++attempt;
    ++playRequest;
    attempted.add(source);
    pendingSeek = target;
    lastMediaTime = target;
    sourceLoadingLabel = label;
    if (video.getAttribute("src") !== source || video.error) {
      video.src = source;
      video.load();
    }
    scheduleLoading(label);
    sync();
    requestPlayback();
  };
  const recover = () => {
    if (closed || !dialog.open || !wantsPlayback) return;
    const source = candidates.find(value => !attempted.has(value));
    if (!source) { fail("播放线路暂不可用，请重试或在电脑端查看"); return; }
    selectSource(source, pendingSeek ?? video.currentTime ?? 0, "正在切换播放线路…");
  };
  const startPlayback = () => {
    if (closed) return;
    ++failureToken;
    prepareAccess();
    failed = false;
    failedMessage = "";
    syncStatusOverlays();
    candidates = [...new Set(sourceRoutes())];
    attempted.clear();
    const selectedSource = candidates[0];
    if (!selectedSource) {
      fail("当前没有可用的播放线路，请稍后重试");
      return;
    }
    wantsPlayback = true;
    selectSource(selectedSource, video.ended ? 0 : pendingSeek ?? video.currentTime ?? 0);
  };
  play.onclick = () => {
    if (closed) return;
    if (wantsPlayback) {
      wantsPlayback = false;
      ++playRequest;
      ++failureToken;
      sourceLoadingLabel = "";
      clearRecovery();
      clearLoading();
      video.pause();
      sync();
      return;
    }
    startPlayback();
  };
  retryButton.onclick = event => {
    event.preventDefault();
    event.stopPropagation();
    startPlayback();
  };
  errorOverlay.onclick = event => event.stopPropagation();
  progress.oninput = () => { seeking = true; time.textContent = `${videoTime(Number(progress.value))} / ${videoTime(video.duration)}`; };
  progress.onchange = () => {
    seeking = false;
    if (!progress.disabled && Number.isFinite(Number(progress.value))) {
      const target = Number(progress.value), selectedSource = sourceRoutes()[0];
      if (selectedSource && video.getAttribute("src") !== selectedSource) {
        candidates = [...new Set(sourceRoutes())];
        attempted.clear();
        pendingSeek = target;
        if (wantsPlayback) selectSource(selectedSource, target);
        else {
          ++attempt;
          ++playRequest;
          attempted.add(selectedSource);
          video.src = selectedSource;
          video.load();
        }
      } else if (selectedSource) video.currentTime = target;
      lastMediaTime = target;
      clearRecovery();
      armRecovery();
    }
    sync();
  };
  for (const event of ["loadedmetadata", "durationchange", "timeupdate", "pause", "ended"]) video.addEventListener(event, sync);
  video.addEventListener("timeupdate", () => {
    if (closed || !dialog.open || !wantsPlayback || !currentSource()) return;
    if (video.currentTime > lastMediaTime + 0.01) {
      lastMediaTime = video.currentTime;
      sourceLoadingLabel = "";
      clearLoading();
      clearRecovery();
      armRecovery();
    }
  });
  video.addEventListener("canplay", () => {
    if (closed || !dialog.open || !currentSource()) return;
    if (video.readyState >= 3) { sourceLoadingLabel = ""; clearLoading(); }
  });
  video.addEventListener("ended", () => {
    if (closed || !dialog.open || !currentSource() || !video.ended) return;
    wantsPlayback = false; sourceLoadingLabel = ""; clearRecovery(); clearLoading(); sync();
  });
  video.onplaying = () => {
    if (closed || !dialog.open || !wantsPlayback || !currentSource()) return;
    sourceLoadingLabel = ""; clearRecovery(); clearLoading(); sync();
  };
  video.onwaiting = video.onstalled = () => {
    if (closed || !dialog.open || !wantsPlayback || !currentSource() || failed) return;
    scheduleLoading("正在缓冲…", { preserveSourceLabel: true }); armRecovery();
  };
  video.onerror = () => {
    if (closed || !dialog.open || !video.getAttribute("src") || !video.error || !currentSource()) return;
    if (video.error.code === 2) {
      if (wantsPlayback) recover();
      else fail("播放线路暂不可用，请重试或在电脑端查看");
    } else fail(video.error.code === 1 ? "播放已取消，请重试" : "视频无法播放，格式可能不受支持或文件已不可用");
  };
  const disposeDismiss = bindMediaPreviewDismiss(dialog, video, stage);
  dialog.oncancel = event => { event.preventDefault(); dialog.close(); };
  const stop = () => {
    if (closed) return;
    fileAccess?.onStop?.(video.ended ? 0 : (pendingSeek ?? video.currentTime));
    closed = true;
    wantsPlayback = false;
    ++attempt;
    ++playRequest;
    ++failureToken;
    sourceLoadingLabel = "";
    clearRecovery();
    clearLoading();
    video.pause();
    video.removeAttribute("src");
    video.load();
  };
  const hide = () => {
    if (document.visibilityState !== "hidden") return;
    wantsPlayback = false;
    ++playRequest;
    sourceLoadingLabel = "";
    clearRecovery();
    clearLoading();
    video.pause();
    sync();
  };
  const leave = () => dialog.close();
  window.addEventListener("pagehide", leave);
  document.addEventListener("visibilitychange", hide);
  dialog.onclose = () => {
    disposeDismiss();
    layout.dispose();
    cover.posterRecovery?.dispose();
    cover.removeAttribute("src");
    stop();
    window.removeEventListener("pagehide", leave);
    document.removeEventListener("visibilitychange", hide);
    dialog.remove();
    const hasOpenDialog = !!document.querySelector("dialog[open]");
    document.body.classList.toggle("modal-open", hasOpenDialog);
    if (trigger?.isConnected && (!document.activeElement || document.activeElement === document.body) && !hasOpenDialog)
      trigger.focus({ preventScroll: true });
    fileAccess?.onClose?.();
  };
  controls.append(play, progress, time);
  panel.append(close, stage, controls, title);
  dialog.append(panel);
  document.body.append(dialog);
  document.body.classList.add("modal-open");
  dialog.showModal();
  layout.resize();
  play.focus();
  // 文件面板点击弹窗全屏已是用户手势：正在播放或从头打开时立即续播，页内处于暂停进度时加载对应静帧避免意外出声；正文封面仍需在弹窗中再点播放。
  if (fileAccess) {
    if (fileAccess.autoplay === false) {
      const selectedSource = sourceRoutes()[0];
      if (selectedSource) {
        candidates = [...new Set(sourceRoutes())];
        attempted.add(selectedSource);
        video.preload = "metadata";
        video.src = selectedSource;
        video.load();
        sync();
      }
    } else play.click();
  }
  return { close: () => { if (dialog.open) { stop(); dialog.close(); } } };
}

export function bindMessageVideos(root, prepareAccess = () => {}) {
  for (const button of root.querySelectorAll(".message-video-preview")) {
    const poster = button.querySelector(".message-video-poster");
    const posterUrl = poster?.getAttribute("data-remote-media") || poster?.getAttribute("src") || "";
    const source = posterUrl.replace(/\/poster$/u, "");
    if (!remoteVideoPattern.test(source) || posterUrl !== `${source}/poster`) continue;
    const name = button.querySelector(".message-video-name")?.textContent || "视频";
    button.removeAttribute("title");
    button.setAttribute("aria-label", `预览视频：${name}`);
    button.setAttribute("aria-haspopup", "dialog");
    loadVideoPoster(poster, posterUrl);
    button.onclick = event => {
      event.preventDefault(); event.stopPropagation();
      openVideoPreview(button, source, posterUrl, name, prepareAccess);
    };
  }
}

export function retryOriginalImage(image) {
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

export function loadAttachmentThumbnail(image, source, mime = "") {
  if (image.originalImageSource === source && image.getAttribute?.("src")
      && image.attachmentRecovery?.failed !== true) return;
  image.originalImageSource = source;
  if (typeof source === "string" && desktopImagePattern.test(source)) {
    const legacyDesktop = source.startsWith("/api/desktop/input-files/");
    const thumbPath = `${source}/thumbnail`;
    if (legacyDesktop) {
      // 旧版桌面专属路径不借用远程线路；点击查看仍使用完整原图地址。
      image.attachmentRecovery = { source, candidates: [thumbPath], attempted: new Set(), failed: false };
      image.onerror = () => { if (image.attachmentRecovery) image.attachmentRecovery.failed = true; };
      retryOriginalImage(image);
      return;
    }
    // 统一暂存路径支持桌面与远程双线路：缩略图走后端 Lanczos3 + PreviewCache + ETag，异常时自动回退原图。
    image.crossOrigin = "anonymous";
    image.setAttribute?.("data-remote-media", source);
    const candidates = typeof remoteMediaCandidates === "function"
      ? [...remoteMediaCandidates(thumbPath), ...remoteMediaCandidates(source)]
      : [thumbPath, source];
    image.attachmentRecovery = { source, candidates: [...new Set(candidates)], attempted: new Set(), failed: false };
    image.onerror = () => {
      if (!retryOriginalImage(image) && image.attachmentRecovery) image.attachmentRecovery.failed = true;
    };
    if (!retryOriginalImage(image)) {
      const recovery = image.attachmentRecovery;
      recovery.failed = true;
      queueMicrotask(() => {
        if (image.attachmentRecovery === recovery) image.dispatchEvent?.(new Event("error"));
      });
    }
    return;
  }
  const thumbnail = remoteImagePattern.test(source) && mime !== "image/gif" ? `${source}/thumbnail` : source;
  if (remoteImagePattern.test(source)) {
    // 第二线路仍由服务端校验 Origin 和媒体凭证；无 CORS 的图片会被 CORP 拦截。
    image.crossOrigin = "anonymous";
    image.setAttribute("data-remote-media", source);
  }
  const candidates = remoteImagePattern.test(source)
    ? [...remoteMediaCandidates(thumbnail), ...remoteMediaCandidates(source)]
    : [remoteMediaUrl(source)];
  image.attachmentRecovery = { source, candidates: [...new Set(candidates)], attempted: new Set(), failed: false };
  // 每条缩略图线路只尝试一次，再回退原图；显式重试时重新创建尝试列表。
  image.onerror = () => {
    if (!retryOriginalImage(image) && image.attachmentRecovery) image.attachmentRecovery.failed = true;
  };
  if (!retryOriginalImage(image)) {
    const recovery = image.attachmentRecovery;
    recovery.failed = true;
    queueMicrotask(() => {
      if (image.attachmentRecovery === recovery) image.dispatchEvent?.(new Event("error"));
    });
  }
}

let attachments = [];
let attachmentRoot = null;
let attachmentInput = null;
let composerPrompt = null;
let changeListener = () => {};
let showNotice = () => {};
let previewImage = () => {};
let desktopImageInputAvailable = () => false;
let desktopStagedImageReadAvailable = () => false;
let unifiedStagedInputsAvailable = () => false;
let stagedVideoPreviewAvailable = () => false;
let fileInputsAvailable = () => true;
let prepareMediaAccess = () => {};
let disabled = false;
let locked = false;
let remoteRemovalAllowed = false;
let readingFiles = false;
let attachmentVersion = 0;
let localPasteShortcut = 0;
let stagedImageConversion = { version: -1, converting: false, note: "" };
const attachmentDomIds = new WeakMap();
let attachmentDomSequence = 0;
let renderedAttachmentNodes = new Map();
let renderedAttachmentOrder = [];

function attachmentName(value, fallback = "图片") {
  const name = String(value || "").replace(/[\u0000-\u001f\u007f]/gu, "").trim();
  return name ? name.slice(0, 255) : fallback;
}

function attachmentStableId(entry) {
  let id = attachmentDomIds.get(entry);
  if (!id) {
    id = ++attachmentDomSequence;
    attachmentDomIds.set(entry, id);
  }
  return id;
}

function isComposerVideoEntry(entry) {
  return entry?.kind === "file" && !!entry.staged && stagedVideoPreviewAvailable()
    && typeof stagedVideoUrl === "function" && !!stagedVideoUrl(entry);
}

function attachmentDomKey(entry) {
  if (entry.kind === "staged-image" && entry.staged) {
    return `staged-image:${entry.staged.id}:${entry.staged.index}:${entry.legacyDesktop === true ? "legacy" : "unified"}`;
  }
  if (entry.kind === "remote") {
    return `remote:${entry.source || entry.url}`;
  }
  if (isLocalInput(entry) && entry.staged) {
    return `staged-${entry.kind}:${entry.staged.id}:${entry.staged.index}:${isComposerVideoEntry(entry) ? "video" : "file"}`;
  }
  if (isQueuedFile(entry)) {
    return `queued-${entry.kind}:${entry.source}`;
  }
  return `entry:${attachmentStableId(entry)}`;
}

function copyAttachment(entry) {
  if (isLocalInput(entry)) return copyLocalInput(entry);
  if (isQueuedFile(entry)) return { kind: entry.kind, name: entry.name, size: entry.size, source: entry.source };
  if (entry.kind === "staged-image") {
    return {
      ...imageAttachmentPayload(entry),
      kind: entry.kind,
      ...(entry.legacyDesktop === true ? { legacyDesktop: true } : {})
    };
  }
  return entry.kind === "inline"
    ? {
        kind: "inline",
        name: entry.name,
        mime: entry.mime,
        dataUrl: entry.dataUrl,
        size: entry.size,
        width: entry.width,
        height: entry.height
      }
    : {
        kind: "remote",
        name: entry.name,
        source: entry.source,
        url: entry.url,
        mime: entry.mime || ""
      };
}

function isQueuedFile(entry) {
  return ["remote-file", "remote-folder"].includes(entry?.kind)
    && typeof entry.name === "string" && /^[a-f0-9]{64}$/u.test(entry.source || "");
}

function isFileAttachment(entry) { return isLocalInput(entry) || isQueuedFile(entry); }

function safeRemoteImages(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  return value.flatMap(image => {
    if (!image || typeof image.source !== "string" || !remoteImagePattern.test(image.url)
        || seen.has(image.url)) return [];
    seen.add(image.url);
    return [{
      kind: "remote",
      source: image.source,
      url: image.url,
      mime: typeof image.mime === "string" ? image.mime : "",
      name: attachmentName(image.name || image.source.split(/[\\/]/u).at(-1), "图片附件")
    }];
  });
}

function detectImageMime(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e
      && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a
      && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return "image/jpeg";
  const text = length => String.fromCharCode(...bytes.slice(0, length));
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(text(6))) return "image/gif";
  if (bytes.length >= 12 && text(4) === "RIFF"
      && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") return "image/webp";
  if (bytes.length >= 14 && text(2) === "BM") return "image/bmp";
  if (bytes.length >= 6 && bytes[0] === 0 && bytes[1] === 0 && [1, 2].includes(bytes[2])
      && bytes[3] === 0 && (bytes[4] || bytes[5])) return "image/x-icon";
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
const FORBIDDEN_SVG_TAGS = new Set([
  "script", "foreignobject", "iframe", "object", "embed",
  "animate", "animatemotion", "animatetransform", "set"
]);

function normalizeSvgCss(value) {
  // 剥离 CSS 注释（含未闭合注释）并解码反斜杠/十六进制转义，防止 u/**/rl(...) 或 \75rl(...) 绕过。
  const uncommented = String(value || "").replace(/\/\*[\s\S]*?(?:\*\/|$)/gu, "");
  return uncommented.replace(/\\([0-9a-fA-F]{1,6}[ \t\r\n\f]?|.)/gu, (_match, seq) => {
    if (/^[0-9a-fA-F]/u.test(seq)) {
      const code = Number.parseInt(seq.trim(), 16);
      if (code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
      return "";
    }
    return seq;
  });
}

function isSafeSvgReference(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed || trimmed.startsWith("#")) return true;
  return /^data:image\/(?:png|jpeg|gif|webp);base64,/iu.test(trimmed);
}

function hasUnsafeSvgUrl(value) {
  // 采用线性扫描解析 url(...)，避免 \s*["']?\s* 触发 ReDoS；仅放行 # 内部锚点与安全位图 data URL。
  const normalized = normalizeSvgCss(value);
  const pattern = /\burl\s*\(/giu;
  for (let match; (match = pattern.exec(normalized));) {
    let idx = match.index + match[0].length;
    while (idx < normalized.length && /\s/u.test(normalized[idx])) idx++;
    let quote = "";
    if (normalized[idx] === '"' || normalized[idx] === "'") quote = normalized[idx++];
    const end = quote ? normalized.indexOf(quote, idx) : normalized.indexOf(")", idx);
    if (end < 0) return true;
    const target = normalized.slice(idx, end).trim();
    if (!isSafeSvgReference(target)) return true;
    pattern.lastIndex = end + 1;
  }
  return false;
}

function hasUnsafeSvgStyleValue(value) {
  const normalized = normalizeSvgCss(value);
  const lower = normalized.toLowerCase();
  return /@import\b/u.test(lower)
    || /(?:javascript|vbscript):/u.test(lower)
    || /\bexpression\s*\(/u.test(lower)
    || hasUnsafeSvgUrl(normalized);
}

function isSafeSvgMarkup(text) {
  const lower = text.toLowerCase();
  // 拦截 DTD、实体声明及除标准 <?xml ...?> 声明外的一切处理指令（含 <?xml-stylesheet?>）。
  if (!/<svg(?:\s|>)/u.test(lower) || /<!doctype|<!entity/u.test(lower)
      || /<\?(?!xml(?:\s|$))/iu.test(text)) return false;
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
  if (/<script(?:\s|>)/u.test(lower)
      || /<(?:foreignobject|iframe|object|embed|animate|animatemotion|animatetransform|set)(?:\s|>)/u.test(lower)
      || /\bxmlns(?::[a-z0-9_-]+)?\s*=\s*(?:["']\s*)?http:\/\/www\.w3\.org\/1999\/xhtml\b/u.test(lower)
      || /\bon[a-z][\w:-]*\s*=/u.test(lower)
      || /\b(?:href|xlink:href|src)\s*=\s*(?:["']\s*)?(?!#|data:image\/(?:png|jpeg|gif|webp);base64,)[^\s>"']+/u.test(lower)
      || hasUnsafeSvgStyleValue(text)) return false;
  return true;
}

function safeInlineSvgSource(source, maxBytes = 4 * 1024 * 1024) {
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
      if (encoded.length / 4 * 3 - padding > maxBytes) return null;
      const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } else {
      // Mermaid 渲染出的流程图使用 data:image/svg+xml;charset=utf-8,<uri-encoded> 形式，
      // 限制编码串与解码后 UTF-8 字节上限，再经统一安全 SVG 校验放行到共享媒体预览弹窗。
      if (source.length > maxBytes * 3 + 64) return null;
      const encoded = source.slice(utf8Header[0].length);
      if (!encoded.length) return null;
      text = decodeURIComponent(encoded);
      if (new TextEncoder().encode(text).length > maxBytes) return null;
    }
    return isSafeSvgMarkup(text) ? source : null;
  } catch {
    return null;
  }
}

export function safeInlineImageSource(source, { allowSvg = false } = {}) {
  if (typeof source !== "string" || source.length > Math.ceil(25 * 1024 * 1024 / 3) * 4 + 64) return null;
  if (allowSvg) {
    const svg = safeInlineSvgSource(source);
    if (svg) return svg;
  }
  const header = /^data:(image\/(?:png|jpeg|webp|gif));base64,/iu.exec(source);
  if (!header) return null;
  const encoded = source.slice(header[0].length);
  if (!encoded.length || encoded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) return null;
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  if (encoded.length / 4 * 3 - padding > 25 * 1024 * 1024) return null;
  try {
    const bytes = Uint8Array.from(atob(encoded.slice(0, 16)), character => character.charCodeAt(0));
    return detectImageMime(bytes) === header[1].toLowerCase() ? source : null;
  } catch {
    return null;
  }
}

function dataUrl(blob, mime) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("无法读取图片"));
    reader.onload = () => {
      const encoded = String(reader.result || "").split(",", 2)[1];
      if (!encoded) reject(new Error("无法读取图片"));
      else resolve(`data:${mime};base64,${encoded}`);
    };
    reader.readAsDataURL(blob);
  });
}

async function decodeInputImage(blob) {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob);
      return { image: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
    } catch {
      // SVG 等格式在部分客户端不支持 createImageBitmap，继续通过图片元素解码；不插入 SVG/HTML 原文。
    }
  }
  if (typeof Image !== "function") throw new Error("当前客户端无法解码此图片格式，请转换为 PNG 或 JPEG");
  return await new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      resolve({ image, width: image.naturalWidth, height: image.naturalHeight, close: () => { image.src = ""; } });
    };
    image.onerror = () => reject(new Error("图片内容损坏，或当前客户端无法解码此格式，请转换为 PNG 或 JPEG"));
    void dataUrl(blob, blob.type || "image/png").then(source => { image.src = source; }, reject);
  });
}

function checkImageDimensions({ width, height }) {
  if (!width || !height || width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION
      || width * height > MAX_IMAGE_PIXELS)
    throw new Error("图片尺寸过大，最大边不能超过 16384 像素");
}

async function imageDimensions(blob) {
  const decoded = await decodeInputImage(blob);
  try { checkImageDimensions(decoded); return { width: decoded.width, height: decoded.height }; }
  finally { decoded.close(); }
}

async function convertInputImage(blob, { enforceInlineLimit = true } = {}) {
  const decoded = await decodeInputImage(blob);
  let canvas;
  try {
    checkImageDimensions(decoded);
    canvas = document.createElement("canvas");
    canvas.width = decoded.width; canvas.height = decoded.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("当前客户端无法转换图片，请转换为 PNG 或 JPEG 后添加");
    context.drawImage(decoded.image, 0, 0);
    const output = await new Promise((resolve, reject) => canvas.toBlob(value =>
      value ? resolve(value) : reject(new Error("图片转换失败，请转换为 PNG 或 JPEG 后添加")), "image/png"));
    if (!output.size || (enforceInlineLimit && output.size > MAX_IMAGE_BYTES))
      throw new Error("转换后的图片不能超过 5 MiB");
    const header = new Uint8Array(await output.slice(0, 16).arrayBuffer());
    if (detectImageMime(header) !== "image/png") throw new Error("图片转换未生成有效 PNG，未添加附件");
    return { blob: output, width: decoded.width, height: decoded.height };
  } finally {
    decoded.close();
    if (canvas) { canvas.width = 0; canvas.height = 0; }
  }
}

async function validateSvgBytes(bytes, blob, maxBytes = MAX_IMAGE_BYTES) {
  const source = await dataUrl(blob, "image/svg+xml");
  if (!safeInlineSvgSource(source, maxBytes)) throw new Error("SVG 含不支持的脚本、动态内容或外部资源");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  for (const match of text.matchAll(/\b(?:href|xlink:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/giu)) {
    const target = (match[1] ?? match[2]).trim();
    if (!target.startsWith("#") && !safeInlineImageSource(target))
      throw new Error("SVG 不能读取外部文件或网络资源");
  }
  for (const match of text.matchAll(/\burl\(\s*([^)]*)\)/giu))
    if (!match[1].trim().replace(/^["']|["']$/gu, "").startsWith("#"))
      throw new Error("SVG 不能读取外部文件或网络资源");
}

async function readImageFile(file) {
  if (!(file instanceof Blob)) throw new Error("请选择图片文件");
  if (file.size <= 0) throw new Error("图片文件为空");
  if (file.size > MAX_IMAGE_BYTES) throw new Error("单张图片不能超过 5 MiB");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const declared = canonicalImageMime(file.type);
  let mime = detectImageMime(bytes);
  if (!mime && (declared === "image/svg+xml" || /\.svg$/iu.test(file.name || ""))) mime = "image/svg+xml";
  if (!supportedMimes.has(mime) && !convertibleMimes.has(mime))
    throw new Error("支持 PNG、JPEG、GIF、WebP、BMP、AVIF、SVG、ICO/CUR，请将其他格式转换后添加");
  if ((supportedMimes.has(declared) || convertibleMimes.has(declared)) && declared !== mime)
    throw new Error("图片扩展类型与实际内容不一致");
  let blob = new Blob([bytes], { type: mime }), dimensions;
  if (mime === "image/svg+xml") {
    await validateSvgBytes(bytes, blob, MAX_IMAGE_BYTES);
  }
  if (convertibleMimes.has(mime)) {
    const converted = await convertInputImage(blob);
    blob = converted.blob; mime = "image/png";
    dimensions = { width: converted.width, height: converted.height };
  } else dimensions = await imageDimensions(blob);
  return {
    kind: "inline",
    name: attachmentName(file.name, `图片.${mime.split("/")[1]}`),
    mime,
    dataUrl: await dataUrl(blob, mime),
    size: blob.size,
    ...dimensions
  };
}

const desktopRasterExtensions = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

function unifiedStagedInputsEnabled() {
  return unifiedStagedInputsAvailable();
}

function stagedInputsSupported() {
  return unifiedStagedInputsEnabled() || desktopStagedInputsSupported();
}

function stagedUploadEndpoint() {
  return unifiedStagedInputsEnabled() ? "/api/input-files" : "/api/desktop/input-files";
}

function canStageDesktopImages() {
  // 用户要求全端全实例统一暂存架构：新后端声明 unifiedStagedInputs 时，桌面与远程、Codex/Claude/Antigravity
  // 全部统一走流式暂存原图；仅连接旧版后端时回退旧 desktopCodexImageInput 能力检测。
  return unifiedStagedInputsEnabled() || desktopImageInputAvailable();
}

async function readComposerImage(file, staged, signal) {
  if (!staged || !(file instanceof Blob) || !file.size) return readImageFile(file);
  const declared = canonicalImageMime(file.type);
  let mime = detectImageMime(new Uint8Array(await file.slice(0, 256).arrayBuffer()));
  if (!mime && (declared === "image/svg+xml" || /\.svg$/iu.test(file.name || ""))) mime = "image/svg+xml";
  if ((supportedMimes.has(declared) || convertibleMimes.has(declared)) && declared !== mime)
    throw new Error("图片扩展类型与实际内容不一致");
  let uploadBlob = file;
  if (!supportedMimes.has(mime)) {
    if (!unifiedStagedInputsEnabled() || !convertibleMimes.has(mime)) return readImageFile(file);
    // 统一暂存模式下，BMP/AVIF/SVG/ICO 在浏览器转 PNG 后同样走流式暂存（不受 5 MiB 内联额度阻断），
    // 出站时再由后端按目标引擎无感压缩。
    const bytes = new Uint8Array(await file.arrayBuffer());
    const sourceBlob = new Blob([bytes], { type: mime });
    if (mime === "image/svg+xml") await validateSvgBytes(bytes, sourceBlob, 4 * 1024 * 1024);
    const converted = await convertInputImage(sourceBlob, { enforceInlineLimit: false });
    uploadBlob = converted.blob;
    mime = "image/png";
  }
  // 保留原始 PNG/JPEG/GIF/WebP 字节，不在添加时压图或把原图转成 Base64。
  const ext = desktopRasterExtensions[mime];
  let name = attachmentName(file.name, `图片.${ext}`);
  if (!new RegExp(`\\.${ext === "jpg" ? "(?:jpe?g)" : ext}$`, "iu").test(name))
    name = `${name.replace(/\.[^.]+$/u, "")}.${ext}`;
  const [reference] = await stageTransferredInputs(
    [{ kind: "file", name, size: uploadBlob.size, files: [{ path: name, size: uploadBlob.size }], directories: [] }],
    [uploadBlob], signal, { endpoint: stagedUploadEndpoint() }
  );
  return previewStagedImage(reference, mime, signal);
}

async function previewStagedImage(reference, mime, signal) {
  const entry = { kind: "staged-image", name: reference.name, size: reference.size, mime, staged: reference.staged };
  let url = stagedImageUrl(entry);
  if (!url) throw new Error("暂存图片回执不完整，请重新添加");
  // HEAD 核验归属、格式和尺寸，不为添加图片下载整份原图。
  let response = await fetch(url, { method: "HEAD", signal, cache: "no-store", redirect: "error", credentials: "same-origin" });
  if (response.status === 404 && !unifiedStagedInputsEnabled() && desktopImageInputAvailable()) {
    // 连接尚未提供 /api/input-files 的旧版桌面后端时自动兼容回退 /api/desktop/input-files。
    entry.legacyDesktop = true;
    url = stagedImageUrl(entry);
    response = await fetch(url, { method: "HEAD", signal, cache: "no-store", redirect: "error", credentials: "same-origin" });
  }
  if (!response.ok || response.headers.get("Content-Type") !== mime)
    throw new Error("暂存图片无法读取、格式不一致或尺寸过大");
  return entry;
}

function createRemoveButton(item, entry) {
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "composer-attachment-remove";
  const label = isFileAttachment(entry)
    ? (["folder", "remote-folder"].includes(entry.kind) ? "文件夹" : isComposerVideoEntry(entry) ? "视频" : "文件")
    : "图片";
  remove.setAttribute("aria-label", `移除${label} ${entry.name}`);
  remove.title = `移除${label}`;
  remove.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18"/></svg>';
  remove.disabled = disabled || readingFiles;
  remove.onclick = () => {
    const current = item._attachmentEntry;
    if (!current || disabled || readingFiles || locked && !(remoteRemovalAllowed && current.kind === "remote")) return;
    const currentIndex = attachments.indexOf(current);
    if (currentIndex < 0) return;
    attachments.splice(currentIndex, 1);
    // 移除图片后可能释放旧版 12 MiB 内联额度，重置转换状态以便剩余暂存原图重新尝试适配；若无暂存图则立即清除旧提示。
    stagedImageConversion = attachments.some(value => value.kind === "staged-image")
      ? { version: -1, converting: false, note: "" }
      : { version: attachmentVersion, converting: false, note: "" };
    renderComposerAttachments();
    changeListener();
  };
  return remove;
}

function buildComposerAttachmentNode(entry) {
  const item = document.createElement("figure");
  item.className = "composer-attachment";
  item._attachmentEntry = entry;
  if (isComposerVideoEntry(entry)) {
    // 用户要求补齐编辑区视频附件缩略图与弹窗播放预览：与图片共用编辑区附件框尺寸（PC 80×80px / 移动端 40×40px）+ 底部名称行，点击打开统一视频预览弹窗。
    item.classList.add("composer-local-attachment", "composer-video-attachment");
    const videoUrl = stagedVideoUrl(entry);
    const posterUrl = stagedVideoPosterUrl(entry);
    const poster = document.createElement("img");
    poster.className = "composer-attachment-image composer-video-poster";
    poster.alt = entry.name;
    poster.decoding = "async";
    loadVideoPoster(poster, posterUrl);
    const badge = document.createElement("span");
    badge.className = "composer-video-play-badge";
    badge.setAttribute("aria-hidden", "true");
    badge.innerHTML = '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M5.5 3.8v8.4L12.2 8 5.5 3.8z"/></svg>';
    const preview = document.createElement("button");
    preview.type = "button";
    preview.className = "composer-attachment-preview composer-video-preview-trigger";
    preview.setAttribute("aria-label", `预览视频 ${entry.name}`);
    preview.setAttribute("aria-haspopup", "dialog");
    preview.title = `预览视频 ${entry.name}`;
    preview.onclick = () => openVideoPreview(preview, videoUrl, posterUrl, entry.name, prepareMediaAccess);
    preview.append(poster, badge);
    const caption = document.createElement("figcaption");
    caption.textContent = entry.name; caption.title = entry.name;
    item.append(preview, caption);
  } else if (isFileAttachment(entry)) {
    // 用户要求文件/文件夹与图片共用编辑区附件框尺寸（PC 80×80px / 移动端 40×40px）；中间分别放两种图标，名称显示在下方。
    item.classList.add("composer-local-attachment");
    const preview = document.createElement("span");
    preview.className = "composer-attachment-preview composer-local-attachment-icon";
    const folder = ["folder", "remote-folder"].includes(entry.kind);
    preview.title = `${folder ? "文件夹" : "文件"}：${entry.name}`;
    preview.setAttribute("aria-label", preview.title);
    preview.append(icon(folder ? "folderClosed" : "document"));
    const caption = document.createElement("figcaption");
    caption.textContent = entry.name; caption.title = entry.name;
    item.append(preview, caption);
  } else {
    const image = document.createElement("img");
    image.className = "composer-attachment-image";
    loadAttachmentThumbnail(image, entry.kind === "inline" ? entry.dataUrl
      : entry.kind === "staged-image" ? stagedImageUrl(entry) : entry.url, entry.mime);
    image.alt = entry.name;
    image.title = entry.name;
    image.decoding = "async";
    const preview = document.createElement("button");
    preview.type = "button";
    preview.className = "composer-attachment-preview";
    preview.setAttribute("aria-label", `查看图片 ${entry.name}`);
    preview.setAttribute("aria-haspopup", "dialog");
    preview.title = `查看图片 ${entry.name}`;
    preview.onclick = () => previewImage(preview, image);
    bindImageContextMenu(preview, image);
    preview.append(image);
    const caption = document.createElement("figcaption");
    caption.textContent = entry.name;
    item.append(preview, caption);
  }
  return item;
}

function syncAttachmentRemoveControl(item, entry) {
  const canRemove = !locked || remoteRemovalAllowed && entry.kind === "remote";
  if (canRemove) {
    if (!item._removeButton) {
      item._removeButton = createRemoveButton(item, entry);
      item.append(item._removeButton);
    }
    item._removeButton.disabled = disabled || readingFiles;
  } else if (item._removeButton) {
    item._removeButton.remove?.();
    item._removeButton = null;
  }
}

function disposeAttachmentNode(item) {
  item?.querySelector?.(".composer-video-poster")?.posterRecovery?.dispose?.();
}

function renderComposerAttachments() {
  if (!attachmentRoot) return;
  // 用户要求彻底消灭切换实例及状态刷新时的缩略图闪缩：
  // 按稳定键原位复用已渲染的 <figure>/<img> 节点，仅同步增删项与移除按钮禁用态，绝不无脑 replaceChildren()。
  if (!attachments.length) {
    if (renderedAttachmentOrder.length || attachmentRoot.children?.length) {
      for (const item of renderedAttachmentNodes.values()) disposeAttachmentNode(item);
      renderedAttachmentNodes.clear();
      renderedAttachmentOrder = [];
      attachmentRoot.replaceChildren();
    }
    attachmentRoot.hidden = true;
    attachmentRoot.classList.toggle("attachments-locked", locked);
    if (attachmentInput) attachmentInput.disabled = disabled || locked || readingFiles;
    return;
  }
  const nextKeys = [];
  const nextNodes = [];
  const seenKeys = new Set();
  for (const entry of attachments) {
    let key = attachmentDomKey(entry);
    if (seenKeys.has(key)) key = `${key}#${attachmentStableId(entry)}`;
    seenKeys.add(key);
    nextKeys.push(key);
    let item = renderedAttachmentNodes.get(key);
    if (!item) {
      item = buildComposerAttachmentNode(entry);
      renderedAttachmentNodes.set(key, item);
    } else {
      item._attachmentEntry = entry;
    }
    syncAttachmentRemoveControl(item, entry);
    nextNodes.push(item);
  }
  for (const [key, item] of renderedAttachmentNodes) {
    if (!seenKeys.has(key)) {
      disposeAttachmentNode(item);
      item.remove?.();
      renderedAttachmentNodes.delete(key);
    }
  }
  const orderChanged = nextKeys.length !== renderedAttachmentOrder.length
    || nextKeys.some((key, index) => key !== renderedAttachmentOrder[index]);
  if (orderChanged) {
    if (typeof attachmentRoot.insertBefore === "function") {
      for (let index = 0; index < nextNodes.length; index++) {
        const target = nextNodes[index];
        const current = attachmentRoot.children?.[index] || null;
        if (current !== target) attachmentRoot.insertBefore(target, current);
      }
    } else {
      attachmentRoot.replaceChildren(...nextNodes);
    }
    renderedAttachmentOrder = nextKeys;
  }
  attachmentRoot.hidden = false;
  attachmentRoot.classList.toggle("attachments-locked", locked);
  if (attachmentInput) attachmentInput.disabled = disabled || locked || readingFiles;
}

async function addFiles(files) {
  const candidates = [...files];
  if (!candidates.length) return false;
  if (disabled || locked || readingFiles) {
    showNotice(locked
      ? remoteRemovalAllowed ? "编辑排队消息时只能删除原图片，不能添加图片" : "编辑时保留原附件，不能增删图片"
      : "当前不能添加图片", true);
    return true;
  }
  if (attachments.filter(entry => !isFileAttachment(entry)).length + candidates.length > MAX_IMAGE_COUNT) {
    showNotice(`每条消息最多添加 ${MAX_IMAGE_COUNT} 张图片`, true);
    return true;
  }
  const staged = canStageDesktopImages();
  const currentBytes = attachments.reduce((total, entry) =>
    total + (entry.kind === "inline" ? entry.size : 0), 0);
  if (!staged && currentBytes + candidates.reduce((total, file) => total + file.size, 0) > MAX_TOTAL_BYTES) {
    showNotice("图片总大小不能超过 12 MiB", true);
    return true;
  }
  readingFiles = true;
  renderComposerAttachments();
  changeListener();
  const version = attachmentVersion;
  try {
    if (staged) localInputUpload = new AbortController();
    const signal = localInputUpload?.signal;
    const next = [], errors = [];
    for (const file of candidates) {
      try { next.push(await readComposerImage(file, staged, signal)); }
      catch (error) { errors.push(`${attachmentName(file?.name)}：${error?.message || "无法添加图片"}`); }
      if (version !== attachmentVersion) return true;
    }
    validateAttachmentBatch([], next);
    attachments.push(...next);
    renderComposerAttachments();
    changeListener();
    if (errors.length) showNotice(`已添加 ${next.length} 张图片；${errors.join("；")}`, true);
  } catch (error) {
    showNotice(error?.message || "无法添加图片", true);
  } finally {
    if (version === attachmentVersion) {
      localInputUpload = null;
      readingFiles = false;
      if (attachmentInput) attachmentInput.value = "";
      renderComposerAttachments();
      changeListener();
    }
  }
  return true;
}

export function mountComposerAttachments({
  form, prompt, onChange, notice, onPreview, allowDesktopImages, canReadDesktopImages,
  allowUnifiedStagedInputs, allowStagedVideoPreview, allowFileInputs, prepareAccess
} = {}) {
  if (!(form instanceof HTMLElement) || !(prompt instanceof HTMLElement))
    throw new Error("图片附件组件缺少编辑框");
  // 重建主工作区前强制重置模块级附件状态并中止在途上传，防止前一次已登出授权的私有附件泄露或串写新草稿。
  attachmentVersion += 1;
  localInputUpload?.abort();
  localInputUpload = null;
  readingFiles = false;
  attachments = [];
  disabled = false;
  locked = false;
  remoteRemovalAllowed = false;
  stagedImageConversion = { version: -1, converting: false, note: "" };
  composerPrompt = prompt;
  changeListener = typeof onChange === "function" ? onChange : () => {};
  showNotice = typeof notice === "function" ? notice : () => {};
  previewImage = typeof onPreview === "function" ? onPreview : () => {};
  desktopImageInputAvailable = typeof allowDesktopImages === "function" ? allowDesktopImages : () => false;
  desktopStagedImageReadAvailable = typeof canReadDesktopImages === "function" ? canReadDesktopImages : () => false;
  unifiedStagedInputsAvailable = typeof allowUnifiedStagedInputs === "function" ? allowUnifiedStagedInputs : () => false;
  stagedVideoPreviewAvailable = typeof allowStagedVideoPreview === "function" ? allowStagedVideoPreview : () => false;
  fileInputsAvailable = typeof allowFileInputs === "function" ? allowFileInputs : () => true;
  prepareMediaAccess = typeof prepareAccess === "function" ? prepareAccess : () => {};
  renderedAttachmentNodes = new Map();
  renderedAttachmentOrder = [];
  attachmentRoot = document.createElement("div");
  attachmentRoot.id = "composer-attachments";
  attachmentRoot.className = "composer-attachments";
  attachmentRoot.setAttribute("aria-label", "待发送附件");
  attachmentRoot.hidden = true;
  prompt.before(attachmentRoot);

  attachmentInput = document.createElement("input");
  attachmentInput.id = "composer-image-input";
  attachmentInput.type = "file";
  // Android 原生有按 image/* 单一类型识别的有序图片选择器；保留兼容，桌面额外列出常被漏判的扩展名。
  attachmentInput.accept = (globalThis.window?.ElvesAndroid || globalThis.window?.CodexElvesAndroid) ? "image/*"
    : "image/*,.apng,.jfif,.jpe,.avif,.bmp,.svg,.ico,.cur";
  attachmentInput.multiple = true;
  attachmentInput.hidden = true;
  attachmentInput.setAttribute("aria-hidden", "true");
  attachmentInput.onchange = event => void addFiles([...(event.target.files || [])]);
  form.append(attachmentInput);

  form.addEventListener("dragover", event => {
    if (!hasTransferFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (!disabled && !locked && !readingFiles) form.classList.add("composer-image-dragover");
  });
  form.addEventListener("dragleave", event => {
    if (!form.contains(event.relatedTarget)) form.classList.remove("composer-image-dragover");
  });
  form.addEventListener("drop", event => {
    form.classList.remove("composer-image-dragover");
    if (!hasTransferFiles(event.dataTransfer)) return;
    event.preventDefault();
    // 用户要求拖入图片、文件及完整目录；在回调内取得入口，不能等异步操作后再读取受保护的 DataTransfer。
    try { void addTransferredInputs(captureTransferInputs(event.dataTransfer)); }
    catch (error) { showNotice(error?.message || "无法读取拖入的附件", true); }
  });
  renderComposerAttachments();
}

export function handleComposerImagePaste(event) {
  const files = [...event?.clipboardData?.files || []];
  if (!files.length || !files.every(imageInputFile)) return false;
  event.preventDefault();
  void addFiles(files);
  return true;
}

export function composerLocalInputsSupported() { return !!localInputBridge(); }
function desktopStagedInputsSupported() { return typeof localInputBridge()?.pickStaged === "function"; }
export function composerCanAddLocalInputs() {
  return composerLocalInputsSupported() && !disabled && !locked && !readingFiles;
}

async function addLocalInputs(read, fallback = null, classifyImages = false) {
  if (!composerCanAddLocalInputs()) { showNotice("当前不能添加文件和文件夹", true); return; }
  const version = attachmentVersion;
  const staged = canStageDesktopImages();
  readingFiles = true; renderComposerAttachments(); changeListener();
  try {
    const next = await read();
    if (version !== attachmentVersion) return;
    if (next.length) {
      const checked = validateLocalInputs(next, { allowStaged: desktopStagedInputsSupported() }), images = [], inputs = [];
      const converted = [];
      if (staged && classifyImages) localInputUpload = new AbortController();
      const signal = localInputUpload?.signal;
      for (const entry of checked) {
        const mime = classifyImages && staged && entry.kind === "file" && entry.staged
          ? ({ png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" })[entry.name.split(".").at(-1).toLowerCase()]
          : null;
        if (mime) {
          converted.push(await previewStagedImage(entry, mime, signal));
          if (version !== attachmentVersion) return;
        } else if (classifyImages && !entry.staged && entry.kind === "file" && imageFileExtensions.test(entry.name)) {
          const bytes = Uint8Array.from(atob(entry.files[0].data), character => character.charCodeAt(0));
          images.push(Object.assign(new Blob([bytes]), { name: entry.name }));
        } else inputs.push(entry);
      }
      validateAttachmentBatch(inputs, [...converted, ...images.map(file => ({ kind: "inline", size: file.size }))]);
      for (const file of images) {
        converted.push(await readImageFile(file));
        if (version !== attachmentVersion) return;
        validateAttachmentBatch(inputs, converted);
      }
      validateAttachmentBatch(inputs, converted);
      attachments.push(...inputs, ...converted);
    } else if (fallback) {
      // 截图/浏览器图片没有 CF_HDROP，继续使用现有图片粘贴；纯文字不转成路径或附件。
      readingFiles = false;
      await fallback();
    }
  } catch (error) {
    if (version === attachmentVersion) showNotice(error?.message || String(error) || "无法添加附件", true);
  } finally {
    if (version === attachmentVersion) {
      localInputUpload = null;
      readingFiles = false; renderComposerAttachments(); changeListener();
      composerPrompt?.focus({ preventScroll: true });
    }
  }
}

function countFileAttachmentEntries(list, extraInputs = []) {
  const localFiles = [...list.filter(isLocalInput), ...extraInputs];
  const queuedFiles = list.filter(isQueuedFile);
  const rootCount = localFiles.length + queuedFiles.length;
  const localEntries = localFiles.reduce((count, entry) =>
    count + 1 + (entry.staged?.entries ?? ((entry.files?.length || 0) + (entry.directories?.length || 0))), 0);
  // 排队恢复的远端文件/文件夹不含子目录详情，按保守下限计入（每项自身+内容至少 2 项），避免前端放行后被后端 400 拒绝。
  const entryCount = localEntries + queuedFiles.length * 2;
  return { localFiles, rootCount, entryCount };
}

function validateAttachmentBatch(inputs, images) {
  const { localFiles, rootCount, entryCount } = countFileAttachmentEntries(attachments, inputs);
  if (rootCount > 16) throw new Error("每条消息最多添加 16 个文件或文件夹");
  if (entryCount > 512) throw new Error("每条消息最多包含 512 个文件和目录项");
  validateLocalInputs(localFiles, { allowStaged: localFiles.some(entry => entry.staged) && stagedInputsSupported() });
  if (attachments.filter(entry => !isFileAttachment(entry)).length + images.length > MAX_IMAGE_COUNT)
    throw new Error(`每条消息最多添加 ${MAX_IMAGE_COUNT} 张图片`);
  const total = [...attachments, ...images].reduce((sum, entry) => sum + (entry.kind === "inline" ? entry.size : 0), 0);
  if (total > MAX_TOTAL_BYTES) throw new Error("图片总大小不能超过 12 MiB");
}

let localInputUpload = null;
async function addTransferredInputs(captured) {
  if (disabled || locked || readingFiles) { showNotice("当前不能添加附件，请先完成读取或退出编辑", true); return; }
  const version = attachmentVersion;
  readingFiles = true; renderComposerAttachments(); changeListener();
  try {
    const useStagedFiles = stagedInputsSupported();
    const stageImages = canStageDesktopImages();
    const batch = await readTransferInputs(captured, { isImageFile: imageInputFile,
      isCurrent: () => version === attachmentVersion, forStaged: useStagedFiles });
    if (version !== attachmentVersion) return;
    // 大文件先核对图片和数量（含排队编辑保留的 remote-file/remote-folder），避免混合批次无效时先写入大文件。
    const checkInputs = useStagedFiles ? [] : batch.inputs;
    if (useStagedFiles) {
      const { rootCount, entryCount } = countFileAttachmentEntries(attachments, batch.inputs);
      if (rootCount > 16) throw new Error("每条消息最多添加 16 个文件或文件夹");
      if (entryCount > 512) throw new Error("每条消息最多包含 512 个文件和目录项");
    }
    validateAttachmentBatch(checkInputs, batch.images.map(file => ({ kind: stageImages ? "staged-image" : "inline", size: file.size })));
    if (stageImages || useStagedFiles && batch.inputs.length) localInputUpload = new AbortController();
    const signal = localInputUpload?.signal;
    const images = [];
    for (const file of batch.images) {
      images.push(await readComposerImage(file, stageImages, signal));
      if (version !== attachmentVersion) return;
      validateAttachmentBatch(checkInputs, images);
    }
    let inputs = batch.inputs;
    if (useStagedFiles && inputs.length) {
      inputs = await stageTransferredInputs(inputs, batch.blobs, signal, { endpoint: stagedUploadEndpoint() });
      if (version !== attachmentVersion) return;
    }
    validateAttachmentBatch(inputs, images);
    attachments.push(...inputs, ...images);
  } catch (error) {
    if (version === attachmentVersion)
      showNotice(error?.message || "无法读取附件，请重新拖入或粘贴", true);
  } finally {
    if (version === attachmentVersion) {
      localInputUpload = null;
      readingFiles = false; renderComposerAttachments(); changeListener();
      composerPrompt?.focus({ preventScroll: true });
    }
  }
}

function nextPastedTextFileName() {
  const existing = new Set(attachments.map(entry => String(entry?.name || "").toLowerCase()));
  for (let index = 1; index < 1000; index++) {
    const candidate = `pasted-text-${index}.txt`;
    if (!existing.has(candidate)) return candidate;
  }
  return `pasted-text-${Date.now()}.txt`;
}

function encodeBase64Bytes(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
}

export function shouldFoldPastedText(text) {
  if (typeof text !== "string" || text.length < LONG_PASTE_TEXT_THRESHOLD
      || disabled || locked || readingFiles || !fileInputsAvailable()) return false;
  const { rootCount, entryCount } = countFileAttachmentEntries(attachments);
  return rootCount < 16 && entryCount + 2 <= 512;
}

// 用户要求超长粘贴文本自动折叠为文件附件：支持流式暂存时上传为 staged .txt，旧服务下走内联文件附件；
// 仅在未触发折叠条件时返回 false 交由调用方回退普通粘贴；若已进入折叠后因切换会话中止或明确报错（如超容量上限），返回 true 防止串页污染或塞爆编辑框。
export async function foldPastedTextToAttachment(text) {
  if (!shouldFoldPastedText(text)) return false;
  const { rootCount, entryCount } = countFileAttachmentEntries(attachments);
  if (rootCount + 1 > 16 || entryCount + 2 > 512) return false;
  const bytes = new TextEncoder().encode(text);
  const name = nextPastedTextFileName();
  const useStagedFiles = stagedInputsSupported();
  if (!useStagedFiles && bytes.length > MAX_TOTAL_BYTES) {
    showNotice("粘贴文本超过 12 MiB 内联附件上限，未能折叠为附件", true);
    return true;
  }
  const version = attachmentVersion;
  readingFiles = true; renderComposerAttachments(); changeListener();
  try {
    let entry;
    if (useStagedFiles) {
      localInputUpload = new AbortController();
      const blob = new Blob([bytes], { type: "text/plain;charset=utf-8" });
      const [staged] = await stageTransferredInputs(
        [{ kind: "file", name, size: bytes.length, files: [{ path: name, size: bytes.length }], directories: [] }],
        [blob], localInputUpload.signal, { endpoint: stagedUploadEndpoint() }
      );
      if (version !== attachmentVersion) return true;
      entry = staged;
    } else {
      entry = {
        kind: "file",
        name,
        size: bytes.length,
        directories: [],
        files: [{ path: name, data: encodeBase64Bytes(bytes) }]
      };
    }
    validateAttachmentBatch([entry], []);
    attachments.push(entry);
    return true;
  } catch (error) {
    if (version !== attachmentVersion) return true;
    showNotice(error?.message || "无法折叠长文本为文件附件，请重试", true);
    return true;
  } finally {
    if (version === attachmentVersion) {
      localInputUpload = null;
      readingFiles = false; renderComposerAttachments(); changeListener();
      composerPrompt?.focus({ preventScroll: true });
    }
  }
}

export function chooseComposerLocalInputs() {
  const bridge = localInputBridge();
  if (!bridge || !composerCanAddLocalInputs()) return;
  if (typeof bridge.pickStaged === "function") return addLocalInputs(() => bridge.pickStaged());
  if (typeof bridge.pickAny === "function") return addLocalInputs(() => bridge.pickAny());
  // 网页资源可能比客户端更新；旧版仍一键选文件，说明文件夹的替代入口，不恢复二级菜单。
  const version = attachmentVersion;
  return addLocalInputs(async () => {
    const inputs = await bridge.pick(false);
    if (version === attachmentVersion)
      showNotice("此客户端版本只能在窗口中选文件。可拖放或粘贴文件夹，更新 Elves 后可在同一窗口选择。");
    return inputs;
  });
}

function pasteLocalInputs() {
  const bridge = localInputBridge();
  return typeof bridge?.pasteStaged === "function" ? bridge.pasteStaged(canStageDesktopImages()) : bridge?.paste() || [];
}

export function handleComposerLocalPaste(event) {
  ++localPasteShortcut;
  const files = [...event.clipboardData?.files || []];
  const text = event.clipboardData?.getData("text/plain") || "";
  const fileTransfer = hasTransferFiles(event.clipboardData);
  let captured = [];
  if (fileTransfer) {
    try { captured = captureTransferInputs(event.clipboardData); }
    catch (error) {
      event.preventDefault(); showNotice(error?.message || "无法读取粘贴的附件", true); return true;
    }
  }
  // 文字及原有图片粘贴保持同步；只有文件型剪贴板（含目录）或无文本的原生文件剪贴板走客户端读取。
  const onlyImages = files.length && files.every(imageInputFile) && captured.every(candidate =>
    !candidate.entry?.isDirectory && !candidate.handle && candidate.file && imageInputFile(candidate.file));
  if (text && !fileTransfer || onlyImages) return false;
  if (!composerLocalInputsSupported()) {
    if (!hasTransferFiles(event.clipboardData)) return false;
    event.preventDefault();
    void addTransferredInputs(captured);
    return true;
  }
  event.preventDefault();
  void addLocalInputs(pasteLocalInputs,
    captured.length ? () => addTransferredInputs(captured) : null, true);
  return true;
}

export function handleComposerLocalPasteShortcut(event) {
  if (!composerLocalInputsSupported() || !event.ctrlKey || event.altKey || event.shiftKey
      || event.key.toLowerCase() !== "v" || event.repeat) return;
  const version = attachmentVersion, shortcut = ++localPasteShortcut;
  // Windows 只复制目录时，WebView2 可能不产生 DOM paste；等原生默认粘贴完成再补读 CF_HDROP。
  // 文字、截图或文件已经产生 paste 时由上方处理，不能重复添加，也不截断浏览器的原有快捷键。
  setTimeout(() => {
    if (version === attachmentVersion && shortcut === localPasteShortcut)
      void addLocalInputs(pasteLocalInputs, null, true);
  }, 0);
}

// 供方案 B 聊天输入区右键“粘贴”复用：优先读取本机 CF_HDROP 文件/目录/图片，其次读取剪贴板图片或纯文本。
// 排队消息编辑（附件只读锁定 locked）或附件读取中（readingFiles）仅跳过文件/图片附件分支，仍允许粘贴纯文本；
// 仅输入区整体 disabled 时彻底禁止粘贴。
export async function pasteComposerFromContextMenu() {
  if (disabled) return { handled: true };
  const allowAttachments = !locked && !readingFiles;
  if (allowAttachments && composerLocalInputsSupported()) {
    try {
      const local = await pasteLocalInputs();
      if (Array.isArray(local) && local.length) {
        await addLocalInputs(() => Promise.resolve(local), null, true);
        return { handled: true };
      }
    } catch (error) {
      showNotice(error?.message || String(error) || "无法读取剪贴板附件", true);
      return { handled: true };
    }
  }
  const clip = await readClipboardContent();
  if (!clip.ok) return { handled: false, failed: true };
  if (clip.images.length && !clip.text) {
    if (allowAttachments) await addFiles(clip.images);
    return { handled: true };
  }
  if (!locked && clip.text) {
    const normalized = clip.text.replace(/\r\n?/g, "\n");
    // 附件正在读取期间右键粘贴超长文本时与 Ctrl+V 一致拦截提示，防止穿透自动折叠把巨型文本塞入编辑框。
    if (normalized.length >= LONG_PASTE_TEXT_THRESHOLD && fileInputsAvailable() && readingFiles) {
      showNotice("附件正在读取，请稍后再粘贴长文本", true);
      return { handled: true };
    }
    if (shouldFoldPastedText(normalized) && await foldPastedTextToAttachment(normalized)) {
      return { handled: true };
    }
  }
  return { handled: true, text: clip.text };
}

export function composerLocalInputsPayload() { return attachments.filter(isLocalInput).map(copyLocalInput); }

export function composerHasAttachments() {
  return attachments.length > 0;
}

export function composerAttachmentsLoading() {
  return readingFiles;
}

export function composerConvertingStagedImages() {
  return stagedImageConversion.converting === true;
}

export function composerStagedImageConversionNote() {
  return stagedImageConversion.note || "";
}

// 统一暂存架构下所有后端均支持暂存原图与无感压缩，不再触发前端内联转换；
// 仅连接旧版无 unifiedStagedInputs 能力的桌面后端时保留原自动转内联降级路径。
export function composerCanInlineStagedImages() {
  if (unifiedStagedInputsEnabled()) return false;
  return !locked && !readingFiles && !canStageDesktopImages()
    && desktopStagedImageReadAvailable()
    && stagedImageConversion.version !== attachmentVersion
    && attachments.some(entry => entry.kind === "staged-image");
}

export async function inlineStagedComposerImages({ silentStart = false } = {}) {
  if (disabled || !composerCanInlineStagedImages()) return false;
  const version = attachmentVersion;
  stagedImageConversion = { version, converting: true, note: "" };
  readingFiles = true;
  renderComposerAttachments();
  if (!silentStart) changeListener();
  let changed = false;
  try {
    localInputUpload = new AbortController();
    const signal = localInputUpload.signal;
    let inlineBytes = attachments.reduce((sum, entry) => sum + (entry.kind === "inline" ? entry.size : 0), 0);
    const next = [...attachments];
    const errors = [];
    for (let index = 0; index < next.length; index++) {
      const entry = next[index];
      if (entry.kind !== "staged-image") continue;
      if (entry.size > MAX_IMAGE_BYTES) {
        errors.push(`${entry.name}：单张图片不能超过 5 MiB`);
        continue;
      }
      if (inlineBytes + entry.size > MAX_TOTAL_BYTES) {
        errors.push(`${entry.name}：图片总大小不能超过 12 MiB`);
        continue;
      }
      const url = stagedImageUrl(entry);
      if (!url) {
        errors.push(`${entry.name}：本机图片引用无效，请重新添加`);
        continue;
      }
      try {
        const response = await fetch(url, { signal, cache: "no-store", redirect: "error", credentials: "same-origin" });
        if (version !== attachmentVersion) return false;
        if (!response.ok) throw new Error("本机图片暂存已失效，请重新添加");
        const blob = await response.blob();
        if (version !== attachmentVersion) return false;
        const mime = entry.mime || canonicalImageMime(response.headers?.get?.("Content-Type") || blob.type || "");
        const file = Object.assign(new Blob([blob], { type: mime }), { name: entry.name });
        const converted = await readImageFile(file);
        if (version !== attachmentVersion) return false;
        if (inlineBytes + converted.size > MAX_TOTAL_BYTES) throw new Error("图片总大小不能超过 12 MiB");
        next[index] = converted;
        inlineBytes += converted.size;
        changed = true;
      } catch (error) {
        if (version !== attachmentVersion || error?.name === "AbortError") return false;
        errors.push(`${entry.name}：${error?.message || "无法读取本机暂存图片"}`);
      }
    }
    if (version !== attachmentVersion) return false;
    if (changed) attachments = next;
    const remainingStaged = attachments.some(entry => entry.kind === "staged-image");
    const note = remainingStaged && errors.length
      ? `${errors.join("；")}。当前实例仅支持单张不超过 5 MiB、总计不超过 12 MiB 的内联图片，原图已保留，可移除后发送或切回本机 Codex。`
      : "";
    stagedImageConversion = { version, converting: false, note };
  } finally {
    if (version === attachmentVersion) {
      localInputUpload = null;
      readingFiles = false;
      if (stagedImageConversion.converting)
        stagedImageConversion = { version, converting: false, note: stagedImageConversion.note };
      renderComposerAttachments();
      changeListener();
    }
  }
  return changed;
}

export function composerCanAddImages() {
  return !disabled && !locked && !readingFiles;
}

export function chooseComposerImages() {
  if (composerCanAddImages()) attachmentInput?.click();
}

export function composerAttachmentSnapshot() {
  return attachments.map(copyAttachment);
}

export function composerAttachmentsPayload() {
  return attachments.flatMap(entry => entry.kind === "inline"
    ? [{ name: entry.name, mime: entry.mime, dataUrl: entry.dataUrl, size: entry.size }]
    : entry.kind === "staged-image" ? [imageAttachmentPayload(entry)] : []);
}

export function composerRemoteAttachmentSources() {
  return attachments.flatMap(entry =>
    entry.kind === "remote" && typeof entry.source === "string" ? [entry.source] : []);
}

export function composerRemoteFileSources() {
  return attachments.filter(isQueuedFile).map(entry => entry.source);
}

export function setComposerAttachments(value = [], { readOnly = false, removableRemote = false } = {}) {
  attachmentVersion += 1;
  localInputUpload?.abort();
  localInputUpload = null;
  readingFiles = false;
  if (attachmentInput) attachmentInput.value = "";
  stagedImageConversion = { version: -1, converting: false, note: "" };
  let imageCount = 0;
  attachments = Array.isArray(value) ? value.flatMap(entry => {
    if (isQueuedFile(entry)) return [copyAttachment(entry)];
    if (isLocalInput(entry)) {
      try { return validateLocalInputs([entry], { allowStaged: stagedInputsSupported() }); } catch { return []; }
    }
    if (entry?.kind === "inline" && supportedMimes.has(entry.mime)
        && typeof entry.dataUrl === "string" && Number.isFinite(entry.size) && imageCount++ < MAX_IMAGE_COUNT)
      return [copyAttachment(entry)];
    if (entry?.kind === "staged-image" && supportedMimes.has(entry.mime) && stagedImageUrl(entry)
        && typeof entry.name === "string" && Number.isSafeInteger(entry.size) && entry.size > 0 && imageCount++ < MAX_IMAGE_COUNT)
      return [copyAttachment(entry)];
    if (entry?.kind === "remote" && (remoteImagePattern.test(entry.url) || safeInlineImageSource(entry.url))
        && imageCount++ < MAX_IMAGE_COUNT)
      return [copyAttachment(entry)];
    return [];
  }) : [];
  locked = readOnly;
  remoteRemovalAllowed = readOnly && removableRemote;
  renderComposerAttachments();
}

export function setComposerAttachmentsDisabled(value) {
  const next = value === true;
  // 状态未变化时直接短路，避免每次 updateComposer() 触发无意义 DOM 刷新。
  if (disabled === next) return;
  disabled = next;
  if (attachmentInput) attachmentInput.disabled = disabled || locked || readingFiles;
  for (const item of renderedAttachmentNodes.values()) {
    if (item._removeButton) item._removeButton.disabled = disabled || readingFiles;
  }
}

export function clearComposerAttachments({ resetDisabled = false } = {}) {
  if (resetDisabled) disabled = false;
  setComposerAttachments([]);
}

export function attachmentsFromRemoteImages(value) {
  return safeRemoteImages(value);
}

export async function attachmentsFromQueuedMessage(message) {
  const registeredImages = safeRemoteImages(message?.remoteImages);
  const images = message?.context?.imageAttachments;
  const files = Array.isArray(message?.context?.fileAttachments) ? message.context.fileAttachments : [];
  const attachments = files
    .filter(file => (file?.source || file?.staged) && ["file", "folder"].includes(file.kind))
    .map(file => file.source ? {
      kind: `remote-${file.kind}`, name: file.name, size: file.size || 0, source: file.source
    } : ({
      kind: file.kind, name: file.name, size: Number.isSafeInteger(file.size) ? file.size : 0,
      staged: { ...file.staged }
    }));
  if (!Array.isArray(images)) return [...attachments, ...registeredImages];
  for (const image of images) {
    const registered = registeredImages.find(entry => entry.source === image?.src);
    if (registered) {
      attachments.push({ ...registered, name: attachmentName(image.filename || image.name, registered.name) });
      continue;
    }
    const source = safeInlineImageSource(image?.src);
    if (!source) continue;
    const binary = atob(source.slice(source.indexOf(",") + 1));
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    const reference = `inline:${await sha256Hex(bytes)}`;
    attachments.push(registeredImages.find(entry => entry.source === reference) || {
      kind: "remote",
      name: attachmentName(image.filename || image.name, "图片附件"),
      source: reference,
      url: source,
      mime: source.slice(5, source.indexOf(";")).toLowerCase()
    });
  }
  return attachments;
}

export function renderQueuedMessageAttachments(message) {
  const registeredImages = safeRemoteImages(message?.remoteImages);
  const images = [];
  const inlineAttachments = message?.context?.imageAttachments;
  for (const attachment of Array.isArray(inlineAttachments) ? inlineAttachments : []) {
    if (images.some(image => image.source === attachment?.src)) continue;
    const registered = registeredImages.find(image => image.source === attachment?.src);
    if (registered) { images.push(registered); continue; }
    const url = safeInlineImageSource(attachment?.src);
    if (url) images.push({ source: attachment.src, url, name: attachmentName(attachment.name, "图片附件") });
  }
  for (const image of registeredImages)
    if (!images.some(entry => entry.url === image.url)) images.push(image);
  const files = Array.isArray(message?.context?.fileAttachments) ? message.context.fileAttachments : [];
  if (!images.length && !files.length) return null;
  const root = document.createElement("div");
  root.className = "queued-message-attachments";
  root.setAttribute("aria-label", `${images.length + files.length} 个附件`);
  if (images.length) {
    const image = images[0];
    const thumbnail = document.createElement("img");
    thumbnail.className = "queued-message-attachment";
    loadAttachmentThumbnail(thumbnail, image.url, image.mime);
    thumbnail.alt = image.name;
    thumbnail.title = image.name;
    thumbnail.loading = "lazy";
    thumbnail.decoding = "async";
    thumbnail.draggable = false;
    root.append(thumbnail);
  } else {
    const file = files[0];
    const badge = document.createElement("span");
    badge.className = "queued-message-file-attachment";
    badge.title = `${file.kind === "folder" ? "文件夹" : "文件"}：${file.name}`;
    badge.setAttribute("aria-label", badge.title);
    badge.append(icon(file.kind === "folder" ? "folderClosed" : "document"));
    root.append(badge);
  }
  return root;
}

export function renderMessageFileAttachment(content, previous = null) {
  if (content?.type !== "mention" || typeof content.name !== "string" || !content.name) return null;
  const kind = content.kind === "folder" ? "folder" : "file";
  if (previous?.messageFileName === content.name && previous.messageFileKind === kind) return previous;
  const root = document.createElement("span");
  root.className = "message-file-attachment";
  root.messageFileName = content.name;
  root.messageFileKind = kind;
  // 用户要求减少会话正文非必要默认 hover，文件附件胶囊已展示名称，仅保留 aria-label。
  const label = `${kind === "folder" ? "文件夹" : "文件"}：${content.name}`;
  root.setAttribute("aria-label", label);
  root.append(icon(kind === "folder" ? "folderClosed" : "document"));
  const name = document.createElement("span");
  name.className = "message-file-attachment-name";
  name.textContent = content.name;
  root.append(name);
  return root;
}

// 多实例输入区附件控制器（供同文档可写侧边会话面板复用）：
// 复用模块内全部校验、图片解码、流式暂存、视频封面与桌面原生桥接逻辑，状态与 DOM 完全按面板隔离。
export function createComposerAttachmentsController({
  form, prompt, onChange, notice, onPreview, allowDesktopImages, canReadDesktopImages,
  allowUnifiedStagedInputs, allowStagedVideoPreview, allowFileInputs, prepareAccess
} = {}) {
  if (!(form instanceof HTMLElement) || !(prompt instanceof HTMLElement))
    throw new Error("图片附件组件缺少编辑框");
  let list = [];
  let isDisabled = false, isLocked = false, isRemoteRemovalAllowed = false, isReading = false;
  let versionCounter = 0, pasteShortcutCounter = 0;
  let conversion = { version: -1, converting: false, note: "" };
  let uploadController = null;
  const renderedNodes = new Map();
  let renderedOrder = [];
  const notifyChange = typeof onChange === "function" ? onChange : () => {};
  const reportNotice = typeof notice === "function" ? notice : () => {};
  const openPreview = typeof onPreview === "function" ? onPreview : () => {};
  const allowDesktop = typeof allowDesktopImages === "function" ? allowDesktopImages : () => false;
  const canReadDesktop = typeof canReadDesktopImages === "function" ? canReadDesktopImages : () => false;
  const allowUnified = typeof allowUnifiedStagedInputs === "function" ? allowUnifiedStagedInputs : () => false;
  const allowVideoPreview = typeof allowStagedVideoPreview === "function" ? allowStagedVideoPreview : () => false;
  const allowFiles = typeof allowFileInputs === "function" ? allowFileInputs : () => true;
  const prepMedia = typeof prepareAccess === "function" ? prepareAccess : () => {};

  const isUnified = () => allowUnified();
  const isStagedSupported = () => isUnified() || desktopStagedInputsSupported();
  const uploadEndpoint = () => isUnified() ? "/api/input-files" : "/api/desktop/input-files";
  const canStageImages = () => isUnified() || allowDesktop();
  const isVideo = entry => entry?.kind === "file" && !!entry.staged && allowVideoPreview()
    && typeof stagedVideoUrl === "function" && !!stagedVideoUrl(entry);

  const root = document.createElement("div");
  root.className = "composer-attachments";
  root.setAttribute("aria-label", "待发送附件");
  root.hidden = true;
  prompt.before(root);

  const input = document.createElement("input");
  input.type = "file";
  input.accept = (globalThis.window?.ElvesAndroid || globalThis.window?.CodexElvesAndroid) ? "image/*"
    : "image/*,.apng,.jfif,.jpe,.avif,.bmp,.svg,.ico,.cur";
  input.multiple = true;
  input.hidden = true;
  input.setAttribute("aria-hidden", "true");
  input.onchange = event => void addImageFiles([...(event.target.files || [])]);
  form.append(input);

  async function stageOrReadImage(file, staged, signal) {
    if (!staged || !(file instanceof Blob) || !file.size) return readImageFile(file);
    const declared = canonicalImageMime(file.type);
    let mime = detectImageMime(new Uint8Array(await file.slice(0, 256).arrayBuffer()));
    if (!mime && (declared === "image/svg+xml" || /\.svg$/iu.test(file.name || ""))) mime = "image/svg+xml";
    if ((supportedMimes.has(declared) || convertibleMimes.has(declared)) && declared !== mime)
      throw new Error("图片扩展类型与实际内容不一致");
    let uploadBlob = file;
    if (!supportedMimes.has(mime)) {
      if (!isUnified() || !convertibleMimes.has(mime)) return readImageFile(file);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const sourceBlob = new Blob([bytes], { type: mime });
      if (mime === "image/svg+xml") await validateSvgBytes(bytes, sourceBlob, 4 * 1024 * 1024);
      const converted = await convertInputImage(sourceBlob, { enforceInlineLimit: false });
      uploadBlob = converted.blob;
      mime = "image/png";
    }
    const ext = desktopRasterExtensions[mime];
    let name = attachmentName(file.name, `图片.${ext}`);
    if (!new RegExp(`\\.${ext === "jpg" ? "(?:jpe?g)" : ext}$`, "iu").test(name))
      name = `${name.replace(/\.[^.]+$/u, "")}.${ext}`;
    const [reference] = await stageTransferredInputs(
      [{ kind: "file", name, size: uploadBlob.size, files: [{ path: name, size: uploadBlob.size }], directories: [] }],
      [uploadBlob], signal, { endpoint: uploadEndpoint() }
    );
    return verifyStagedImage(reference, mime, signal);
  }

  async function verifyStagedImage(reference, mime, signal) {
    const entry = { kind: "staged-image", name: reference.name, size: reference.size, mime, staged: reference.staged };
    let url = stagedImageUrl(entry);
    if (!url) throw new Error("暂存图片回执不完整，请重新添加");
    let response = await fetch(url, { method: "HEAD", signal, cache: "no-store", redirect: "error", credentials: "same-origin" });
    if (response.status === 404 && !isUnified() && allowDesktop()) {
      entry.legacyDesktop = true;
      url = stagedImageUrl(entry);
      response = await fetch(url, { method: "HEAD", signal, cache: "no-store", redirect: "error", credentials: "same-origin" });
    }
    if (!response.ok || response.headers.get("Content-Type") !== mime)
      throw new Error("暂存图片无法读取、格式不一致或尺寸过大");
    return entry;
  }

  function validateBatch(inputs, images) {
    const { localFiles, rootCount, entryCount } = countFileAttachmentEntries(list, inputs);
    if (rootCount > 16) throw new Error("每条消息最多添加 16 个文件或文件夹");
    if (entryCount > 512) throw new Error("每条消息最多包含 512 个文件和目录项");
    validateLocalInputs(localFiles, { allowStaged: localFiles.some(entry => entry.staged) && isStagedSupported() });
    if (list.filter(entry => !isFileAttachment(entry)).length + images.length > MAX_IMAGE_COUNT)
      throw new Error(`每条消息最多添加 ${MAX_IMAGE_COUNT} 张图片`);
    const total = [...list, ...images].reduce((sum, entry) => sum + (entry.kind === "inline" ? entry.size : 0), 0);
    if (total > MAX_TOTAL_BYTES) throw new Error("图片总大小不能超过 12 MiB");
  }

  function makeRemoveBtn(item, entry) {
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "composer-attachment-remove";
    const label = isFileAttachment(entry)
      ? (["folder", "remote-folder"].includes(entry.kind) ? "文件夹" : isVideo(entry) ? "视频" : "文件")
      : "图片";
    remove.setAttribute("aria-label", `移除${label} ${entry.name}`);
    remove.title = `移除${label}`;
    remove.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18"/></svg>';
    remove.disabled = isDisabled || isReading;
    remove.onclick = () => {
      const current = item._attachmentEntry;
      if (!current || isDisabled || isReading || isLocked && !(isRemoteRemovalAllowed && current.kind === "remote")) return;
      const idx = list.indexOf(current);
      if (idx < 0) return;
      list.splice(idx, 1);
      conversion = list.some(value => value.kind === "staged-image")
        ? { version: -1, converting: false, note: "" }
        : { version: versionCounter, converting: false, note: "" };
      render();
      notifyChange();
    };
    return remove;
  }

  function buildNode(entry) {
    const item = document.createElement("figure");
    item.className = "composer-attachment";
    item._attachmentEntry = entry;
    if (isVideo(entry)) {
      item.classList.add("composer-local-attachment", "composer-video-attachment");
      const videoUrl = stagedVideoUrl(entry);
      const posterUrl = stagedVideoPosterUrl(entry);
      const poster = document.createElement("img");
      poster.className = "composer-attachment-image composer-video-poster";
      poster.alt = entry.name;
      poster.decoding = "async";
      loadVideoPoster(poster, posterUrl);
      const badge = document.createElement("span");
      badge.className = "composer-video-play-badge";
      badge.setAttribute("aria-hidden", "true");
      badge.innerHTML = '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M5.5 3.8v8.4L12.2 8 5.5 3.8z"/></svg>';
      const preview = document.createElement("button");
      preview.type = "button";
      preview.className = "composer-attachment-preview composer-video-preview-trigger";
      preview.setAttribute("aria-label", `预览视频 ${entry.name}`);
      preview.setAttribute("aria-haspopup", "dialog");
      preview.title = `预览视频 ${entry.name}`;
      preview.onclick = () => openVideoPreview(preview, videoUrl, posterUrl, entry.name, prepMedia);
      preview.append(poster, badge);
      const caption = document.createElement("figcaption");
      caption.textContent = entry.name; caption.title = entry.name;
      item.append(preview, caption);
    } else if (isFileAttachment(entry)) {
      item.classList.add("composer-local-attachment");
      const preview = document.createElement("span");
      preview.className = "composer-attachment-preview composer-local-attachment-icon";
      const folder = ["folder", "remote-folder"].includes(entry.kind);
      preview.title = `${folder ? "文件夹" : "文件"}：${entry.name}`;
      preview.setAttribute("aria-label", preview.title);
      preview.append(icon(folder ? "folderClosed" : "document"));
      const caption = document.createElement("figcaption");
      caption.textContent = entry.name; caption.title = entry.name;
      item.append(preview, caption);
    } else {
      const image = document.createElement("img");
      image.className = "composer-attachment-image";
      loadAttachmentThumbnail(image, entry.kind === "inline" ? entry.dataUrl
        : entry.kind === "staged-image" ? stagedImageUrl(entry) : entry.url, entry.mime);
      image.alt = entry.name;
      image.title = entry.name;
      image.decoding = "async";
      const preview = document.createElement("button");
      preview.type = "button";
      preview.className = "composer-attachment-preview";
      preview.setAttribute("aria-label", `查看图片 ${entry.name}`);
      preview.setAttribute("aria-haspopup", "dialog");
      preview.title = `查看图片 ${entry.name}`;
      preview.onclick = () => openPreview(preview, image);
      bindImageContextMenu(preview, image);
      preview.append(image);
      const caption = document.createElement("figcaption");
      caption.textContent = entry.name;
      item.append(preview, caption);
    }
    return item;
  }

  function render() {
    if (!list.length) {
      if (renderedOrder.length || root.children?.length) {
        for (const item of renderedNodes.values()) disposeAttachmentNode(item);
        renderedNodes.clear();
        renderedOrder = [];
        root.replaceChildren();
      }
      root.hidden = true;
      root.classList.toggle("attachments-locked", isLocked);
      input.disabled = isDisabled || isLocked || isReading;
      return;
    }
    const nextKeys = [], nextNodes = [], seen = new Set();
    for (const entry of list) {
      let key = entry.kind === "staged-image" && entry.staged
        ? `staged-image:${entry.staged.id}:${entry.staged.index}:${entry.legacyDesktop === true ? "legacy" : "unified"}`
        : entry.kind === "remote" ? `remote:${entry.source || entry.url}`
        : isLocalInput(entry) && entry.staged
          ? `staged-${entry.kind}:${entry.staged.id}:${entry.staged.index}:${isVideo(entry) ? "video" : "file"}`
        : isQueuedFile(entry) ? `queued-${entry.kind}:${entry.source}`
        : `entry:${attachmentStableId(entry)}`;
      if (seen.has(key)) key = `${key}#${attachmentStableId(entry)}`;
      seen.add(key);
      nextKeys.push(key);
      let item = renderedNodes.get(key);
      if (!item) {
        item = buildNode(entry);
        renderedNodes.set(key, item);
      } else {
        item._attachmentEntry = entry;
      }
      const canRemove = !isLocked || isRemoteRemovalAllowed && entry.kind === "remote";
      if (canRemove) {
        if (!item._removeButton) {
          item._removeButton = makeRemoveBtn(item, entry);
          item.append(item._removeButton);
        }
        item._removeButton.disabled = isDisabled || isReading;
      } else if (item._removeButton) {
        item._removeButton.remove?.();
        item._removeButton = null;
      }
      nextNodes.push(item);
    }
    for (const [key, item] of renderedNodes) {
      if (!seen.has(key)) { disposeAttachmentNode(item); item.remove?.(); renderedNodes.delete(key); }
    }
    const orderChanged = nextKeys.length !== renderedOrder.length
      || nextKeys.some((key, index) => key !== renderedOrder[index]);
    if (orderChanged) {
      for (let index = 0; index < nextNodes.length; index++) {
        const target = nextNodes[index];
        const current = root.children?.[index] || null;
        if (current !== target) root.insertBefore(target, current);
      }
      renderedOrder = nextKeys;
    }
    root.hidden = false;
    root.classList.toggle("attachments-locked", isLocked);
    input.disabled = isDisabled || isLocked || isReading;
  }

  async function addImageFiles(files) {
    const candidates = [...files];
    if (!candidates.length) return false;
    if (isDisabled || isLocked || isReading) {
      reportNotice(isLocked
        ? isRemoteRemovalAllowed ? "编辑排队消息时只能删除原图片，不能添加图片" : "编辑时保留原附件，不能增删图片"
        : "当前不能添加图片", true);
      return true;
    }
    if (list.filter(entry => !isFileAttachment(entry)).length + candidates.length > MAX_IMAGE_COUNT) {
      reportNotice(`每条消息最多添加 ${MAX_IMAGE_COUNT} 张图片`, true);
      return true;
    }
    const staged = canStageImages();
    const currentBytes = list.reduce((total, entry) => total + (entry.kind === "inline" ? entry.size : 0), 0);
    if (!staged && currentBytes + candidates.reduce((total, file) => total + file.size, 0) > MAX_TOTAL_BYTES) {
      reportNotice("图片总大小不能超过 12 MiB", true);
      return true;
    }
    isReading = true; render(); notifyChange();
    const version = versionCounter;
    try {
      if (staged) uploadController = new AbortController();
      const signal = uploadController?.signal;
      const next = [], errors = [];
      for (const file of candidates) {
        try { next.push(await stageOrReadImage(file, staged, signal)); }
        catch (error) { errors.push(`${attachmentName(file?.name)}：${error?.message || "无法添加图片"}`); }
        if (version !== versionCounter) return true;
      }
      validateBatch([], next);
      list.push(...next);
      render(); notifyChange();
      if (errors.length) reportNotice(`已添加 ${next.length} 张图片；${errors.join("；")}`, true);
    } catch (error) {
      reportNotice(error?.message || "无法添加图片", true);
    } finally {
      if (version === versionCounter) {
        uploadController = null;
        isReading = false;
        input.value = "";
        render(); notifyChange();
      }
    }
    return true;
  }

  function focusPromptIfOwned() {
    if (!prompt.isConnected || prompt.disabled || prompt.closest?.("[hidden],[inert]") || document.querySelector?.("dialog[open]")) return;
    const activeEl = document.activeElement;
    const ownerRoot = form.closest?.(".conversation-pane, main.conversation") || form;
    if (!activeEl || activeEl === document.body || activeEl === document.documentElement || ownerRoot.contains(activeEl)) {
      prompt.focus({ preventScroll: true });
    }
  }

  async function addTransferred(captured) {
    if (isDisabled || isLocked || isReading) {
      reportNotice("当前不能添加附件，请先完成读取或退出编辑", true);
      return;
    }
    const version = versionCounter;
    isReading = true; render(); notifyChange();
    try {
      const useStagedFiles = isStagedSupported();
      const stageImages = canStageImages();
      const batch = await readTransferInputs(captured, {
        isImageFile: imageInputFile,
        isCurrent: () => version === versionCounter,
        forStaged: useStagedFiles
      });
      if (version !== versionCounter) return;
      const checkInputs = useStagedFiles ? [] : batch.inputs;
      if (useStagedFiles) {
        const { rootCount, entryCount } = countFileAttachmentEntries(list, batch.inputs);
        if (rootCount > 16) throw new Error("每条消息最多添加 16 个文件或文件夹");
        if (entryCount > 512) throw new Error("每条消息最多包含 512 个文件和目录项");
      }
      validateBatch(checkInputs, batch.images.map(file => ({ kind: stageImages ? "staged-image" : "inline", size: file.size })));
      if (stageImages || useStagedFiles && batch.inputs.length) uploadController = new AbortController();
      const signal = uploadController?.signal;
      const images = [];
      for (const file of batch.images) {
        images.push(await stageOrReadImage(file, stageImages, signal));
        if (version !== versionCounter) return;
        validateBatch(checkInputs, images);
      }
      let inputs = batch.inputs;
      if (useStagedFiles && inputs.length) {
        inputs = await stageTransferredInputs(inputs, batch.blobs, signal, { endpoint: uploadEndpoint() });
        if (version !== versionCounter) return;
      }
      validateBatch(inputs, images);
      list.push(...inputs, ...images);
    } catch (error) {
      if (version === versionCounter) reportNotice(error?.message || "无法读取附件，请重新拖入或粘贴", true);
    } finally {
      if (version === versionCounter) {
        uploadController = null;
        isReading = false; render(); notifyChange();
        focusPromptIfOwned();
      }
    }
  }

  async function addLocal(read, fallback = null, classifyImages = false) {
    if (!canAddLocalInputs()) { reportNotice("当前不能添加文件和文件夹", true); return; }
    const version = versionCounter;
    const staged = canStageImages();
    isReading = true; render(); notifyChange();
    try {
      const next = await read();
      if (version !== versionCounter) return;
      if (next.length) {
        const checked = validateLocalInputs(next, { allowStaged: desktopStagedInputsSupported() });
        const images = [], inputs = [], converted = [];
        if (staged && classifyImages) uploadController = new AbortController();
        const signal = uploadController?.signal;
        for (const entry of checked) {
          const mime = classifyImages && staged && entry.kind === "file" && entry.staged
            ? ({ png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" })[entry.name.split(".").at(-1).toLowerCase()]
            : null;
          if (mime) {
            converted.push(await verifyStagedImage(entry, mime, signal));
            if (version !== versionCounter) return;
          } else if (classifyImages && !entry.staged && entry.kind === "file" && imageFileExtensions.test(entry.name)) {
            const bytes = Uint8Array.from(atob(entry.files[0].data), character => character.charCodeAt(0));
            images.push(Object.assign(new Blob([bytes]), { name: entry.name }));
          } else inputs.push(entry);
        }
        validateBatch(inputs, [...converted, ...images.map(file => ({ kind: "inline", size: file.size }))]);
        for (const file of images) {
          converted.push(await readImageFile(file));
          if (version !== versionCounter) return;
          validateBatch(inputs, converted);
        }
        validateBatch(inputs, converted);
        list.push(...inputs, ...converted);
      } else if (fallback) {
        isReading = false;
        await fallback();
      }
    } catch (error) {
      if (version === versionCounter) reportNotice(error?.message || String(error) || "无法添加附件", true);
    } finally {
      if (version === versionCounter) {
        uploadController = null;
        isReading = false; render(); notifyChange();
        focusPromptIfOwned();
      }
    }
  }

  const canAddLocalInputs = () => composerLocalInputsSupported() && !isDisabled && !isLocked && !isReading;
  const canAddImages = () => !isDisabled && !isLocked && !isReading;
  const pasteLocal = () => {
    const bridge = localInputBridge();
    return typeof bridge?.pasteStaged === "function" ? bridge.pasteStaged(canStageImages()) : bridge?.paste() || [];
  };
  const shouldFoldText = text => {
    if (typeof text !== "string" || text.length < LONG_PASTE_TEXT_THRESHOLD
        || isDisabled || isLocked || isReading || !allowFiles()) return false;
    const { rootCount, entryCount } = countFileAttachmentEntries(list);
    return rootCount < 16 && entryCount + 2 <= 512;
  };

  async function foldText(text) {
    if (!shouldFoldText(text)) return false;
    const { rootCount, entryCount } = countFileAttachmentEntries(list);
    if (rootCount + 1 > 16 || entryCount + 2 > 512) return false;
    const bytes = new TextEncoder().encode(text);
    const existing = new Set(list.map(entry => String(entry?.name || "").toLowerCase()));
    let name = `pasted-text-${Date.now()}.txt`;
    for (let index = 1; index < 1000; index++) {
      const candidate = `pasted-text-${index}.txt`;
      if (!existing.has(candidate)) { name = candidate; break; }
    }
    const useStagedFiles = isStagedSupported();
    if (!useStagedFiles && bytes.length > MAX_TOTAL_BYTES) {
      reportNotice("粘贴文本超过 12 MiB 内联附件上限，未能折叠为附件", true);
      return true;
    }
    const version = versionCounter;
    isReading = true; render(); notifyChange();
    try {
      let entry;
      if (useStagedFiles) {
        uploadController = new AbortController();
        const blob = new Blob([bytes], { type: "text/plain;charset=utf-8" });
        const [staged] = await stageTransferredInputs(
          [{ kind: "file", name, size: bytes.length, files: [{ path: name, size: bytes.length }], directories: [] }],
          [blob], uploadController.signal, { endpoint: uploadEndpoint() }
        );
        if (version !== versionCounter) return true;
        entry = staged;
      } else {
        entry = { kind: "file", name, size: bytes.length, directories: [], files: [{ path: name, data: encodeBase64Bytes(bytes) }] };
      }
      validateBatch([entry], []);
      list.push(entry);
      return true;
    } catch (error) {
      if (version !== versionCounter) return true;
      reportNotice(error?.message || "无法折叠长文本为文件附件，请重试", true);
      return true;
    } finally {
      if (version === versionCounter) {
        uploadController = null;
        isReading = false; render(); notifyChange();
        focusPromptIfOwned();
      }
    }
  }

  const onDragOver = event => {
    if (!hasTransferFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (!isDisabled && !isLocked && !isReading) form.classList.add("composer-image-dragover");
  };
  const onDragLeave = event => {
    if (!form.contains(event.relatedTarget)) form.classList.remove("composer-image-dragover");
  };
  const onDrop = event => {
    form.classList.remove("composer-image-dragover");
    if (!hasTransferFiles(event.dataTransfer)) return;
    event.preventDefault();
    try { void addTransferred(captureTransferInputs(event.dataTransfer)); }
    catch (error) { reportNotice(error?.message || "无法读取拖入的附件", true); }
  };
  form.addEventListener("dragover", onDragOver);
  form.addEventListener("dragleave", onDragLeave);
  form.addEventListener("drop", onDrop);
  render();

  return {
    root,
    hasAttachments: () => list.length > 0,
    isLoading: () => isReading,
    isConvertingStagedImages: () => conversion.converting === true,
    stagedImageConversionNote: () => conversion.note || "",
    canAddImages,
    canAddLocalInputs,
    chooseImages: () => { if (canAddImages()) input.click(); },
    chooseLocalInputs: () => {
      const bridge = localInputBridge();
      if (!bridge || !canAddLocalInputs()) return;
      if (typeof bridge.pickStaged === "function") return addLocal(() => bridge.pickStaged());
      if (typeof bridge.pickAny === "function") return addLocal(() => bridge.pickAny());
      const version = versionCounter;
      return addLocal(async () => {
        const inputs = await bridge.pick(false);
        if (version === versionCounter)
          reportNotice("此客户端版本只能在窗口中选文件。可拖放或粘贴文件夹，更新 Elves 后可在同一窗口选择。");
        return inputs;
      });
    },
    handleImagePaste: event => {
      const files = [...event?.clipboardData?.files || []];
      if (!files.length || !files.every(imageInputFile)) return false;
      event.preventDefault();
      void addImageFiles(files);
      return true;
    },
    handleLocalPaste: event => {
      ++pasteShortcutCounter;
      const files = [...event.clipboardData?.files || []];
      const text = event.clipboardData?.getData("text/plain") || "";
      const fileTransfer = hasTransferFiles(event.clipboardData);
      let captured = [];
      if (fileTransfer) {
        try { captured = captureTransferInputs(event.clipboardData); }
        catch (error) {
          event.preventDefault(); reportNotice(error?.message || "无法读取粘贴的附件", true); return true;
        }
      }
      const onlyImages = files.length && files.every(imageInputFile) && captured.every(candidate =>
        !candidate.entry?.isDirectory && !candidate.handle && candidate.file && imageInputFile(candidate.file));
      if (text && !fileTransfer || onlyImages) return false;
      if (!composerLocalInputsSupported()) {
        if (!hasTransferFiles(event.clipboardData)) return false;
        event.preventDefault();
        void addTransferred(captured);
        return true;
      }
      event.preventDefault();
      void addLocal(pasteLocal, captured.length ? () => addTransferred(captured) : null, true);
      return true;
    },
    handleLocalPasteShortcut: event => {
      if (!composerLocalInputsSupported() || !event.ctrlKey || event.altKey || event.shiftKey
          || event.key.toLowerCase() !== "v" || event.repeat) return;
      const version = versionCounter, shortcut = ++pasteShortcutCounter;
      setTimeout(() => {
        if (version === versionCounter && shortcut === pasteShortcutCounter)
          void addLocal(pasteLocal, null, true);
      }, 0);
    },
    pasteFromContextMenu: async () => {
      if (isDisabled) return { handled: true };
      const allowAttachments = !isLocked && !isReading;
      if (allowAttachments && composerLocalInputsSupported()) {
        try {
          const local = await pasteLocal();
          if (Array.isArray(local) && local.length) {
            await addLocal(() => Promise.resolve(local), null, true);
            return { handled: true };
          }
        } catch (error) {
          reportNotice(error?.message || String(error) || "无法读取剪贴板附件", true);
          return { handled: true };
        }
      }
      const clip = await readClipboardContent();
      if (!clip.ok) return { handled: false, failed: true };
      if (clip.images.length && !clip.text) {
        if (allowAttachments) await addImageFiles(clip.images);
        return { handled: true };
      }
      if (!isLocked && clip.text) {
        const normalized = clip.text.replace(/\r\n?/g, "\n");
        if (normalized.length >= LONG_PASTE_TEXT_THRESHOLD && allowFiles() && isReading) {
          reportNotice("附件正在读取，请稍后再粘贴长文本", true);
          return { handled: true };
        }
        if (shouldFoldText(normalized) && await foldText(normalized)) return { handled: true };
      }
      return { handled: true, text: clip.text };
    },
    shouldFoldPastedText: shouldFoldText,
    foldPastedTextToAttachment: foldText,
    snapshot: () => list.map(copyAttachment),
    imagesPayload: () => list.flatMap(entry => entry.kind === "inline"
      ? [{ name: entry.name, mime: entry.mime, dataUrl: entry.dataUrl, size: entry.size }]
      : entry.kind === "staged-image" ? [imageAttachmentPayload(entry)] : []),
    localInputsPayload: () => list.filter(isLocalInput).map(copyLocalInput),
    remoteAttachmentSources: () => list.flatMap(entry =>
      entry.kind === "remote" && typeof entry.source === "string" ? [entry.source] : []),
    remoteFileSources: () => list.filter(isQueuedFile).map(entry => entry.source),
    setAttachments: (value = [], { readOnly = false, removableRemote = false } = {}) => {
      versionCounter += 1;
      uploadController?.abort();
      uploadController = null;
      isReading = false;
      input.value = "";
      conversion = { version: -1, converting: false, note: "" };
      let imageCount = 0;
      list = Array.isArray(value) ? value.flatMap(entry => {
        if (isQueuedFile(entry)) return [copyAttachment(entry)];
        if (isLocalInput(entry)) {
          try { return validateLocalInputs([entry], { allowStaged: isStagedSupported() }); } catch { return []; }
        }
        if (entry?.kind === "inline" && supportedMimes.has(entry.mime)
            && typeof entry.dataUrl === "string" && Number.isFinite(entry.size) && imageCount++ < MAX_IMAGE_COUNT)
          return [copyAttachment(entry)];
        if (entry?.kind === "staged-image" && supportedMimes.has(entry.mime) && stagedImageUrl(entry)
            && typeof entry.name === "string" && Number.isSafeInteger(entry.size) && entry.size > 0 && imageCount++ < MAX_IMAGE_COUNT)
          return [copyAttachment(entry)];
        if (entry?.kind === "remote" && (remoteImagePattern.test(entry.url) || safeInlineImageSource(entry.url))
            && imageCount++ < MAX_IMAGE_COUNT)
          return [copyAttachment(entry)];
        return [];
      }) : [];
      isLocked = readOnly;
      isRemoteRemovalAllowed = readOnly && removableRemote;
      render();
    },
    setDisabled: value => {
      const next = value === true;
      if (isDisabled === next) return;
      isDisabled = next;
      input.disabled = isDisabled || isLocked || isReading;
      for (const item of renderedNodes.values()) {
        if (item._removeButton) item._removeButton.disabled = isDisabled || isReading;
      }
    },
    clear: () => {
      versionCounter += 1;
      uploadController?.abort();
      uploadController = null;
      isReading = false;
      input.value = "";
      list = [];
      isLocked = false;
      isRemoteRemovalAllowed = false;
      render();
    },
    dispose: () => {
      versionCounter += 1;
      uploadController?.abort();
      uploadController = null;
      form.removeEventListener("dragover", onDragOver);
      form.removeEventListener("dragleave", onDragLeave);
      form.removeEventListener("drop", onDrop);
      for (const item of renderedNodes.values()) disposeAttachmentNode(item);
      renderedNodes.clear();
      root.remove();
      input.remove();
    },
    canReadDesktopImages: () => canReadDesktop()
  };
}
