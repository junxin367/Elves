import { createButton } from "./ui/button.js";
import { icon } from "./ui/icons.js";
import { bindImageContextMenu } from "./ui/media-menu.js";
// 工作区预览只接受服务端声明的结构；本页不提供原文件下载，也不把远程路径当作宿主机命令。
const tag = (name, text = "") => Object.assign(document.createElement(name), { textContent: text });
const button = (name, act, disabled = false) => {
  const b = tag("button", name);
  b.type = "button";
  b.className = "text-button";
  b.disabled = disabled;
  b.addEventListener("click", act);
  return b;
};
const uint = n => Number.isSafeInteger(n) && n >= 0;
export function validFileWindow(v) {
  return (
    uint(v.size) &&
    uint(v.start) &&
    uint(v.end) &&
    uint(v.first) &&
    v.first <= v.start &&
    v.start <= v.end &&
    v.end <= v.size &&
    v.end - v.start <= 256 * 1024 &&
    typeof v.text === "string" &&
    v.text.length <= 256 * 1024
  );
}

// 每个片段只挂载当前视窗前后各 10 行；超长单行也切成显示行，不生成整文件 DOM 或拼接历史正文。
export function virtualSource(body, text, { absolute = false, wrap = false, line = null, decorate = null } = {}) {
  const pane = tag("div");
  pane.className = "session-files-source file-window-source";
  const sample = tag("div", "M");
  sample.className = "session-files-source-line";
  pane.append(sample);
  body.append(pane);
  const height = Math.max(16, sample.getBoundingClientRect().height || 20);
  const width = Math.max(16, Math.floor(((body.clientWidth || 700) - 78) / 10));
  const cap = wrap ? width : 4096;
  // 几百万个短行不能分配几百万个 JS 数组和子字符串。按块保存 Uint32 位置索引，只切出正在绘制的文字。
  const offsets = [],
    numbers = [],
    blockSize = 4096;
  let total = 0,
    selected = -1;
  const offset = i => offsets[Math.floor(i / blockSize)][i % blockSize];
  const number = i => numbers[Math.floor(i / blockSize)][i % blockSize];
  for (let pos = 0, n = 1; pos <= text.length; n++) {
    const nl = text.indexOf("\n", pos),
      end = nl < 0 ? text.length : nl;
    if (n === line) selected = total;
    let j = pos;
    do {
      const idx = total % blockSize;
      if (idx === 0) {
        offsets.push(new Uint32Array(blockSize));
        numbers.push(new Uint32Array(blockSize));
      }
      offsets.at(-1)[idx] = j;
      numbers.at(-1)[idx] = n;
      total++;
      let next = Math.min(j + cap, end);
      if (next < end && text.charCodeAt(next - 1) >= 0xd800 && text.charCodeAt(next - 1) <= 0xdbff) next--;
      j = next;
    } while (j < end);
    if (nl < 0) break;
    pos = end + 1;
  }
  // Chromium 的布局高度有上限；过多短行按比例映射滚动条，末尾仍可达。
  const extent = Math.min(total * height, 8_000_000);
  const visible = () => Math.max(1, Math.ceil((body.clientHeight || 600) / height));
  const topOf = idx => (total <= visible() ? 0 : (idx * (extent - (body.clientHeight || 600))) / (total - visible()));
  const paint = () => {
    const shown = visible(),
      viewTop = Math.min(
        Math.max(0, total - shown),
        Math.floor((body.scrollTop / Math.max(1, extent - (body.clientHeight || 600))) * Math.max(0, total - shown)),
      );
    const first = Math.max(0, viewTop - 10),
      end = Math.min(total, viewTop + shown + 11);
    const padding = Math.max(0, topOf(viewTop) - (viewTop - first) * height);
    pane.style.paddingTop = `${padding}px`;
    pane.style.paddingBottom = `${Math.max(0, extent - padding - (end - first) * height)}px`;
    const doc = document.createDocumentFragment();
    const state = { blockComment: false, quote: "" };
    for (let i = first; i < end; i++) {
      const n = number(i),
        head = i === 0 || number(i - 1) !== n;
      let right = i + 1 < total ? offset(i + 1) : text.length;
      if (right > offset(i) && text[right - 1] === "\n") right--;
      if (right > offset(i) && text[right - 1] === "\r") right--;
      const s = text.slice(offset(i), right),
        row = tag("div"),
        label = tag("span", head ? `${absolute ? "" : "+"}${n}` : "");
      row.className = "session-files-source-line";
      label.className = "session-tools-line-number";
      row.style.height = `${height}px`;
      row.style.whiteSpace = "pre";
      const code = tag("code");
      code.style.whiteSpace = "pre";
      code.append(decorate && s.length ? decorate(s, state) : s || "\u200b");
      if (absolute && head) row.dataset.line = n;
      row.classList.toggle("session-files-selected-line", absolute && line === n);
      row.append(label, code);
      doc.append(row);
    }
    pane.replaceChildren(doc);
  };
  body.addEventListener("scroll", paint, { passive: true });
  paint();
  if (absolute && selected >= 0) {
    body.scrollTop = Math.max(0, topOf(selected));
    paint();
  }
  return () => body.removeEventListener("scroll", paint);
}

export function renderTextWindow(v, body, toolbar, load, line) {
  const go = (direction, offset) => load({ direction, ...(offset == null ? {} : { offset }) });
  toolbar.hidden = false;
  toolbar.replaceChildren(
    button("开头", () => go("head"), v.start === v.first),
    button("上一段", () => go("prev", v.start), v.start === v.first),
    tag("span", `${v.start.toLocaleString()}–${v.end.toLocaleString()} 字节`),
    button("下一段", () => go("next", v.end), v.end === v.size),
    button("末尾", () => go("tail"), v.end === v.size),
  );
  return virtualSource(body, v.text, { absolute: v.start === v.first, line });
}

const resourcePattern = /^\/api\/workspace\/media\/[a-f0-9]{64}$/u;
const posterPattern = /^\/api\/workspace\/media\/[a-f0-9]{64}\/poster$/u;
export const validResource = v => typeof v.resource === "string" && resourcePattern.test(v.resource);
const rasterData = s =>
  typeof s === "string" && s.length <= 12 * 1024 * 1024 && /^data:image\/(?:webp|png|jpeg);base64,[a-zA-Z0-9+/=]+$/u.test(s);
export function validFormat(v) {
  // 用户要求文件预览增加 ICO 格式支持；浏览器原生渲染 image/x-icon（含多尺寸帧）。
  if (v.kind === "picture")
    return (
      validResource(v) &&
      /^image\/(?:png|jpeg|webp|gif|x-icon|vnd\.microsoft\.icon)$/u.test(v.mime) &&
      uint(v.width) &&
      uint(v.height) &&
      v.width > 0 &&
      v.height > 0 &&
      v.width * v.height <= 16000000 &&
      typeof v.localOriginal === "boolean" &&
      (v.thumbnail == null || rasterData(v.thumbnail))
    );
  if (v.kind === "pdfPage") return uint(v.page) && uint(v.pages) && v.page < v.pages && rasterData(v.dataUrl);
  if (v.kind === "archive")
    return (
      uint(v.page) &&
      uint(v.pages) &&
      v.page < v.pages &&
      uint(v.count) &&
      v.count <= 4096 &&
      Array.isArray(v.items) &&
      v.items.length <= 50 &&
      v.items.every(e => e && typeof e.name === "string" && e.name.length <= 1024 && uint(e.size) && typeof e.directory === "boolean")
    );
  return false;
}
export function formatNav(v, bar, load) {
  const p = v.paging,
    pages = v.pages ?? null,
    index = p?.page ?? v.page ?? 0,
    sheet = p?.sheet ?? 0;
  if (!p && !["pdfPage", "archive"].includes(v.kind) && !v.pdfTextMode && !v.pdfTextAvailable && !v.tableTextAvailable) return;
  bar.hidden = false;
  if (v.pdfTextMode) {
    bar.append(button("查看原页", () => load({ page: 0 })));
    return;
  }
  if (v.pdfTextAvailable) {
    bar.append(button("提取文字", () => load({ representation: "text" })));
    return;
  }
  if (v.tableTextAvailable) {
    bar.append(button("按文本查看", () => load({ representation: "text" })));
    return;
  }
  if (p?.names?.length > 1) {
    const select = tag("select");
    select.setAttribute("aria-label", "选择工作表");
    for (let i = 0; i < p.names.length; i++) {
      const opt = tag("option", p.names[i]);
      opt.value = String(i);
      select.append(opt);
    }
    select.value = String(sheet);
    select.onchange = () => load({ sheet: Number(select.value), page: 0 });
    bar.append(select);
  }
  bar.append(
    button("上一页", () => load({ sheet, page: index - 1 }), index === 0),
    tag("span", pages ? `${index + 1} / ${pages}` : `第 ${index + 1} 页`),
    button("下一页", () => load({ sheet, page: index + 1 }), p ? !p.more : index + 1 >= pages),
  );
  if (v.kind === "pdfPage" && v.textAvailable) bar.append(button("提取文字", () => load({ representation: "text" })));
}
export function renderUnavailableFile(v, body, { legacyLargeFile = false } = {}) {
  const rawFormat = typeof v.format === "string" ? v.format : String(v.path || "").match(/\.([a-z0-9]{1,6})$/iu)?.[1] || "";
  const format = /^[a-z0-9]{1,6}$/iu.test(rawFormat) ? rawFormat.toUpperCase() : "";
  const original = typeof v.message === "string" ? v.message.trim() : "";
  const general =
    !original ||
    ["仅提供文件信息，不展开或执行此类型的文件", "此文件类型暂不支持内容预览", "此文件为二进制格式，暂不支持内容预览"].includes(
      original.replace(/[。.]$/u, ""),
    );
  // 用户确认不支持预览使用居中缺省态；只改写通用格式提示，超限、加密、解析失败等实际原因必须保留。
  const reason = general ? (format ? `当前不支持 ${format} 格式的内容预览。` : "当前暂不支持此文件的内容预览。") : original;
  const hint = legacyLargeFile
    ? "更新 Harness 后可使用分块预览。"
    : v.pdfTextAvailable
      ? "可尝试上方的“提取文字”。"
      : v.tableTextAvailable
        ? "可尝试上方的“按文本查看”。"
        : general
          ? "可使用支持该格式的应用打开。"
          : "";
  const state = tag("section");
  state.className = "file-unavailable-preview";
  state.setAttribute("role", "status");
  const illustration = tag("div");
  illustration.className = "file-unavailable-icon";
  illustration.setAttribute("aria-hidden", "true");
  illustration.innerHTML = `<svg viewBox="0 0 48 56" fill="none">
    <path d="M12 4h17l9 9v37a2 2 0 0 1-2 2H12a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>
    <path d="M29 4v9h9" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>
    <path d="M17 21h14M17 27h10" stroke="currentColor" stroke-opacity=".45" stroke-width="1.5" stroke-linecap="round"/>
    <rect x="3" y="34" width="42" height="17" rx="4" fill="var(--bg)" stroke="currentColor" stroke-opacity=".5"/>
    <text x="24" y="46" text-anchor="middle" font-family="Arial,sans-serif" font-size="10" font-weight="600" fill="currentColor"></text>
  </svg>`;
  illustration.querySelector("text").textContent = format || "FILE";
  const copy = tag("div");
  copy.className = "file-unavailable-copy";
  const description = tag("p", reason);
  if (hint) description.append(tag("br"), document.createTextNode(hint));
  copy.append(tag("h2", "暂不支持预览此文件"), description);
  state.append(illustration, copy);
  body.append(state);
}
export function mountPicture(v, body, invalidate = () => {}, openPreview = null) {
  const img = tag("img");
  img.alt = v.path;
  img.className = "file-page-picture";
  if (v.kind === "pdfPage") {
    img.src = v.dataUrl;
    body.append(img);
    return () => img.removeAttribute("src");
  }
  // 用户要求文件页内图片仅作静态完整展示、禁止页内滚动与滚轮缩放；点击图片后复用现有图片预览弹窗（#image-preview-dialog），
  // PC 端弹窗覆盖整个 Harness 可视区域并完整展示图片，右键继续保留“复制图片”。
  const stage = tag("div");
  stage.className = "file-preview-stage";
  const viewport = tag("div");
  viewport.className = "file-image-viewport";
  const trigger = tag("button");
  trigger.type = "button";
  trigger.className = "file-image-trigger";
  trigger.setAttribute("aria-haspopup", "dialog");
  trigger.setAttribute("aria-label", v.path ? `放大查看图片：${v.path}` : "放大查看图片");
  trigger.title = v.path ? `点击查看图片：${v.path}` : "点击查看图片";
  img.className = "file-image-preview";
  img.draggable = false;
  img.decoding = "async";
  img.originalImageSource = v.resource;
  const status = tag("p");
  status.className = "file-preview-status";
  status.setAttribute("role", "status");
  const controller = new AbortController();
  let retired = false,
    ready = false,
    attempt = 0,
    activePreview = null;
  const closePreview = () => {
    activePreview?.close?.();
    activePreview = null;
  };
  const load = () => {
    ++attempt;
    ready = false;
    closePreview();
    viewport.hidden = true;
    status.hidden = false;
    status.textContent = "正在加载图片…";
    img.style.removeProperty("--file-image-width");
    img.style.removeProperty("--file-image-ratio");
    img.src = v.resource;
  };
  img.onload = () => {
    if (retired) return;
    if (!img.naturalWidth || !img.naturalHeight) {
      ready = false;
      status.textContent = "无法确认图片尺寸，请重新打开文件。";
      return;
    }
    ready = true;
    status.hidden = true;
    viewport.hidden = false;
    // 写入自然宽高与纵横比，配合 CSS 100cqw/100cqh 让无显式宽高的 SVG 不塌陷为 0、大图完整适配且小图不放大。
    img.style.setProperty("--file-image-width", `${img.naturalWidth}px`);
    img.style.setProperty("--file-image-ratio", String(img.naturalWidth / img.naturalHeight));
  };
  img.onerror = async () => {
    if (retired) return;
    ready = false;
    closePreview();
    const current = attempt;
    if (validResource(v)) {
      try {
        const reply = await fetch(v.resource, {
          method: "HEAD",
          credentials: "same-origin",
          cache: "no-store",
          redirect: "error",
          signal: controller.signal,
        });
        if (retired || current !== attempt) return;
        if ([401, 403, 404, 409, 410].includes(reply.status)) {
          invalidate(reply.status);
          return;
        }
      } catch {
        if (retired || current !== attempt) return;
      }
    }
    viewport.hidden = true;
    status.hidden = false;
    status.textContent = "图片载入失败，请检查线路后重试。";
    status.append(createButton({ label: "重试", variant: "text", size: "sm", onClick: load }));
  };
  trigger.addEventListener("click", event => {
    if (retired || !ready || !openPreview) return;
    event.preventDefault();
    event.stopPropagation();
    closePreview();
    activePreview = openPreview(trigger, img) || null;
  });
  bindImageContextMenu(trigger, img);
  trigger.append(img);
  viewport.append(trigger);
  stage.append(viewport, status);
  body.append(stage);
  load();
  const dispose = () => {
    retired = true;
    ready = false;
    controller.abort();
    closePreview();
    img.onload = img.onerror = null;
    img.removeAttribute("src");
  };
  dispose.closePreview = closePreview;
  return dispose;
}
export function renderArchive(v, body) {
  const list = tag("dl");
  list.className = "file-archive-list";
  for (const item of v.items) {
    list.append(tag("dt", item.name), tag("dd", item.directory ? "目录" : `${item.size.toLocaleString()} B`));
  }
  if (!v.count) list.append(tag("dt", "空压缩包"));
  body.append(list);
}
export function mountFileMedia(v, body, view, invalidate, openVideoPreview = null) {
  const video = v.mime.startsWith("video/");
  const posterUrl =
    video && typeof v.poster === "string" && posterPattern.test(v.poster) && v.poster === `${v.resource}/poster` ? v.poster : "";
  const stage = tag("div");
  stage.className = "file-preview-stage";
  const viewport = tag("div");
  viewport.className = "file-media-viewport";
  const media = tag(video ? "video" : "audio");
  // 用户要求文件内视频：1) 读取视频真实尺寸按真实比例（竖屏/横屏等）显示，不再默认写死横屏；
  // 2) 未播放时展示真实封面（优先服务端缩略图，不可用时自动降级解码首帧）并始终显示居中播放按钮；
  // 3) 保留页内直接播放与统一轻量底部控制栏，右下角唯一全屏按钮直连 #video-preview-dialog（不覆盖整个 Harness）。
  media.className = video ? "file-video-player" : "file-audio-player";
  media.controls = !video;
  media.preload = "none";
  media.playsInline = true;
  media.tabIndex = 0;
  media.setAttribute("aria-label", `${video ? "视频" : "音频"}：${v.path}`);
  media.disablePictureInPicture = true;
  media.disableRemotePlayback = true;
  media.setAttribute("controlsList", video ? "nodownload noremoteplayback nofullscreen" : "nodownload noremoteplayback");
  media.addEventListener("contextmenu", event => event.preventDefault());
  const formatTime = value => {
    const seconds = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  };
  const MEDIA_LOADING_DELAY_MS = 180;
  const box = video ? tag("div") : null;
  let posterImg = null,
    overlayPlay = null,
    controlsBar = null,
    playButton = null,
    progress = null,
    timeLabel = null,
    muteButton = null,
    expand = null;
  let loadingOverlay = null,
    errorOverlay = null,
    errorText = null,
    retryButton = null,
    noPosterChip = null,
    status = null;
  let seeking = false,
    seekReleaseTimer = null;
  const clearSeekReleaseTimer = () => {
    clearTimeout(seekReleaseTimer);
    seekReleaseTimer = null;
  };
  if (box) {
    box.className = "file-video-box";
    posterImg = tag("img");
    posterImg.className = "file-video-poster";
    posterImg.alt = "";
    posterImg.draggable = false;
    posterImg.decoding = "async";
    posterImg.hidden = true;
    overlayPlay = tag("button");
    overlayPlay.type = "button";
    overlayPlay.className = "file-video-overlay-play";
    overlayPlay.setAttribute("aria-label", "播放视频");
    overlayPlay.title = "播放视频";
    overlayPlay.append(icon("play"));
    controlsBar = tag("div");
    controlsBar.className = "file-video-controls";
    playButton = tag("button");
    playButton.type = "button";
    playButton.className = "file-video-btn file-video-play";
    playButton.setAttribute("aria-label", "播放视频");
    playButton.title = "播放视频";
    playButton.append(icon("play"));
    progress = tag("input");
    progress.type = "range";
    progress.className = "file-video-progress";
    progress.min = "0";
    progress.max = "1";
    progress.step = "0.1";
    progress.value = "0";
    progress.disabled = true;
    progress.setAttribute("aria-label", "视频播放进度");
    timeLabel = tag("span", "0:00 / 0:00");
    timeLabel.className = "file-video-time";
    muteButton = tag("button");
    muteButton.type = "button";
    muteButton.className = "file-video-btn file-video-mute";
    muteButton.setAttribute("aria-label", "静音");
    muteButton.title = "静音";
    muteButton.append(icon("volume"));
    controlsBar.append(playButton, progress, timeLabel, muteButton);
    if (typeof openVideoPreview === "function") {
      expand = tag("button");
      expand.type = "button";
      expand.className = "file-video-btn file-video-expand";
      expand.setAttribute("aria-haspopup", "dialog");
      expand.setAttribute("aria-label", v.path ? `在弹窗中全屏查看视频：${v.path}` : "在弹窗中全屏查看视频");
      expand.title = "全屏查看";
      expand.append(icon("fullscreen"));
      controlsBar.append(expand);
    }
    // 用户确认方案 A（2026-12-02）：缓冲与失败提示均作为画面内脱离文档流的浮层展示（0px 挤压视频盒）；
    // 缓冲胶囊采用旋转环 + “正在加载…”满足 DESIGN.md 第 13 条与减少动效可读性，pointer-events:none 不阻挡点击暂停；
    // 失败浮层位于控制栏之上安全区域并隐藏居中播放按钮防止叠层。
    loadingOverlay = tag("div");
    loadingOverlay.className = "file-video-loading";
    loadingOverlay.setAttribute("role", "status");
    loadingOverlay.setAttribute("aria-live", "polite");
    loadingOverlay.setAttribute("aria-hidden", "true");
    const loadingSpinner = tag("span");
    loadingSpinner.className = "file-video-loading-spinner";
    loadingSpinner.setAttribute("aria-hidden", "true");
    loadingSpinner.append(icon("sessionActive"));
    const loadingText = tag("span", "正在加载…");
    loadingText.className = "file-video-loading-text";
    loadingOverlay.append(loadingSpinner, loadingText);
    errorOverlay = tag("div");
    errorOverlay.className = "file-video-error";
    errorOverlay.setAttribute("role", "status");
    errorOverlay.setAttribute("aria-live", "polite");
    errorOverlay.setAttribute("aria-hidden", "true");
    const errorCard = tag("div");
    errorCard.className = "file-video-error-card";
    errorText = tag("p");
    errorText.className = "file-video-error-text";
    retryButton = tag("button", "重试");
    retryButton.type = "button";
    retryButton.className = "file-video-retry";
    retryButton.disabled = true;
    errorCard.append(icon("errorCircle"), errorText, retryButton);
    errorOverlay.append(errorCard);
    // 用户确认方案 C：视频无首帧封面（poster 204/失败）且尚未解码出真实首帧时，配合 .file-video-box.is-no-poster
    // 显示居中播放圆钮下方的「无首帧封面」轻胶囊；追加到 box 末尾以保持既有子节点索引 0..5 稳定。
    noPosterChip = tag("span");
    noPosterChip.className = "video-no-poster-chip file-video-no-poster-chip";
    noPosterChip.setAttribute("aria-hidden", "true");
    noPosterChip.hidden = true;
    const chipIcon = tag("span");
    chipIcon.className = "ui-icon";
    chipIcon.setAttribute("aria-hidden", "true");
    chipIcon.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M7 4v16M17 4v16M2 9h5M2 15h5M17 9h5M17 15h5"/></svg>';
    const chipText = tag("span", "无首帧封面");
    noPosterChip.append(chipIcon, chipText);
  } else {
    // 音频状态提示同步脱离普通文档流，避免缓冲或出错时顶偏居中的音频播放条。
    status = tag("p");
    status.className = "file-preview-status file-media-floating-status";
    status.setAttribute("role", "status");
    status.hidden = true;
  }
  let retired = false,
    suspended = true,
    probe = null,
    attempt = 0,
    waitingTimer = null,
    loadingTimer = null,
    activePreview = null;
  let loadingVisible = false,
    failedMessage = "";
  let mediaWidth = 16,
    mediaHeight = 9,
    knownDimensions = false;
  if (video && Number.isFinite(v.width) && v.width > 0 && Number.isFinite(v.height) && v.height > 0) {
    mediaWidth = v.width;
    mediaHeight = v.height;
    knownDimensions = true;
    view.mediaWidth = mediaWidth;
    view.mediaHeight = mediaHeight;
  } else if (video && view.mediaVersion === v.fileVersion && view.mediaWidth > 0 && view.mediaHeight > 0) {
    mediaWidth = view.mediaWidth;
    mediaHeight = view.mediaHeight;
    knownDimensions = true;
  }
  const knownDuration = video && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
  let posterLoaded = false,
    posterFailed = false,
    hasStartedPlayback = false;
  let previewRequested = false,
    previewSeekPending = false,
    previewFrameAtZero = false;
  let popupOpening = false,
    popupToken = 0,
    activePopupToken = 0;
  // 先清句柄再关弹窗，防止 close() 同步触发 onClose 时误重挂页内视频，同时保留 popupToken 允许 onStop 回写进度。
  const closePreview = () => {
    const preview = activePreview;
    activePreview = null;
    activePopupToken = 0;
    preview?.close?.();
  };
  const requestMetadataPreview = () => {
    if (!video || retired || suspended || previewRequested || !visible()) return;
    previewRequested = true;
    media.preload = "metadata";
    if (media.readyState === 0 && media.paused && media.src) {
      media.load();
    }
  };
  const syncControls = () => {
    if (!video || !controlsBar) return;
    const playing = !media.paused && !media.ended;
    const liveDuration = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
    const duration = liveDuration || knownDuration;
    const rawCurrent = previewFrameAtZero ? 0 : Number.isFinite(media.currentTime) && media.currentTime > 0 ? media.currentTime : 0;
    // 视频尚未解码出有效帧（readyState < 2）前保留已记录进度展示，避免全屏回写后进度条与时间归零。
    const remembered =
      (!hasStartedPlayback || media.readyState < 2) &&
      view.mediaVersion === v.fileVersion &&
      Number.isFinite(view.mediaTime) &&
      view.mediaTime > 0
        ? view.mediaTime
        : 0;
    const current = rawCurrent || remembered;
    box.classList.toggle("is-playing", playing);
    // 封面在未开播或尚未渲染真实视频帧（readyState < 2）时展示；居中播放按钮在未播放（封面、暂停、播完）且未拖动进度、无失败浮层时始终展示。
    const showPoster =
      posterLoaded && !playing && (!hasStartedPlayback || media.readyState < 2) && !seeking && !(media.readyState >= 2 && rawCurrent > 0);
    posterImg.hidden = !showPoster;
    overlayPlay.hidden = playing || seeking || !!failedMessage;
    const noPosterSurface = (!posterUrl || posterFailed) && !posterLoaded && media.readyState < 2;
    box.classList.toggle("is-no-poster", noPosterSurface);
    if (noPosterChip) noPosterChip.hidden = !noPosterSurface || playing || seeking || !!failedMessage || loadingVisible;
    playButton.replaceChildren(icon(playing ? "pause" : "play"));
    const playText = playing ? "暂停视频" : media.ended ? "重播视频" : "播放视频";
    playButton.setAttribute("aria-label", playText);
    playButton.title = playText;
    overlayPlay.setAttribute("aria-label", playText);
    overlayPlay.title = playText;
    progress.max = String(duration || 1);
    progress.disabled = !liveDuration;
    if (!seeking) progress.value = String(duration ? Math.min(current, duration) : 0);
    // 拖动进度条期间使用当前拖动位置展示计时与无障碍读数，防止 input 或播放中的 timeupdate 立即覆写回旧时间。
    const displayedCurrent = seeking && Number.isFinite(Number(progress.value)) ? Number(progress.value) : current;
    progress.setAttribute("aria-valuetext", `${formatTime(displayedCurrent)} / ${formatTime(duration)}`);
    timeLabel.textContent = `${formatTime(displayedCurrent)} / ${formatTime(duration)}`;
    const muted = media.muted === true || media.volume === 0;
    muteButton.replaceChildren(icon(muted ? "volumeOff" : "volume"));
    const muteText = muted ? "取消静音" : "静音";
    muteButton.setAttribute("aria-label", muteText);
    muteButton.title = muteText;
  };
  const resize = () => {
    if (!video || retired || !viewport.clientWidth || !viewport.clientHeight) return;
    // 优先使用服务端探测或视频真实宽高按容器取较小缩放比，使竖屏/横屏/方屏均按原比例显示且不裁剪；
    // 隐藏卸载媒体源后保留已确认比例，切回时不回跳默认横屏占位。
    if (media.videoWidth > 0 && media.videoHeight > 0) {
      mediaWidth = media.videoWidth;
      mediaHeight = media.videoHeight;
      knownDimensions = true;
      view.mediaWidth = mediaWidth;
      view.mediaHeight = mediaHeight;
    }
    // 四周保留 12px 安全留白，与 .file-image-viewport 保持一致且不依赖 clientWidth 扣除 padding。
    const availW = Math.max(1, viewport.clientWidth - 24),
      availH = Math.max(1, viewport.clientHeight - 24);
    const scale = Math.min(availW / mediaWidth, availH / mediaHeight);
    box.style.width = `${mediaWidth * scale}px`;
    box.style.height = `${mediaHeight * scale}px`;
  };
  const resizeObserver = new ResizeObserver(resize);
  const visible = () => !document.hidden && body.isConnected && !body.closest("[hidden],[inert]");
  const remember = () => {
    if (previewFrameAtZero || previewSeekPending || !media.readyState || !Number.isFinite(media.currentTime)) return;
    view.mediaTime = media.ended ? 0 : media.currentTime;
    view.mediaVersion = v.fileVersion;
  };
  const clearWaiting = () => {
    clearTimeout(waitingTimer);
    waitingTimer = null;
  };
  const syncStatusOverlays = () => {
    if (video) {
      const showLoading = loadingVisible && !failedMessage && !suspended && !media.paused && !media.ended;
      loadingOverlay.classList.toggle("is-visible", showLoading);
      loadingOverlay.setAttribute("aria-hidden", showLoading ? "false" : "true");
      const showError = !!failedMessage;
      if (
        !showError &&
        typeof document !== "undefined" &&
        document.activeElement &&
        (document.activeElement === retryButton || errorOverlay.contains?.(document.activeElement))
      ) {
        // 隐藏并禁用错误浮层前先将焦点归还播放按钮，避免 aria-hidden 后代保留焦点告警及键盘焦点丢失。
        playButton?.focus?.({ preventScroll: true });
      }
      if (showError) errorText.textContent = failedMessage;
      errorOverlay.classList.toggle("is-visible", showError);
      errorOverlay.setAttribute("aria-hidden", showError ? "false" : "true");
      retryButton.disabled = !showError;
      if (noPosterChip) {
        const playing = !media.paused && !media.ended;
        const noPosterSurface = (!posterUrl || posterFailed) && !posterLoaded && media.readyState < 2;
        box.classList.toggle("is-no-poster", noPosterSurface);
        noPosterChip.hidden = !noPosterSurface || playing || seeking || showError || showLoading;
      }
      return;
    }
    if (failedMessage) {
      status.hidden = false;
      status.replaceChildren(
        document.createTextNode(failedMessage),
        createButton({ label: "重试", variant: "text", size: "sm", onClick: retry }),
      );
    } else if (loadingVisible && !suspended && !media.paused && !media.ended) {
      if (typeof document !== "undefined" && document.activeElement && status.contains?.(document.activeElement))
        media.focus?.({ preventScroll: true });
      status.hidden = false;
      status.replaceChildren(document.createTextNode("正在加载…"));
    } else {
      if (typeof document !== "undefined" && document.activeElement && status.contains?.(document.activeElement))
        media.focus?.({ preventScroll: true });
      status.hidden = true;
      status.replaceChildren();
    }
  };
  const clearLoading = () => {
    clearTimeout(loadingTimer);
    loadingTimer = null;
    if (!loadingVisible) return;
    loadingVisible = false;
    syncStatusOverlays();
  };
  const clearFailure = () => {
    if (!failedMessage) return;
    failedMessage = "";
    syncStatusOverlays();
  };
  const clearStatus = () => {
    clearWaiting();
    clearTimeout(loadingTimer);
    loadingTimer = null;
    const changed = loadingVisible || !!failedMessage;
    loadingVisible = false;
    failedMessage = "";
    if (changed) syncStatusOverlays();
    else if (status) {
      status.hidden = true;
      status.replaceChildren();
    }
  };
  const scheduleLoading = () => {
    if (loadingVisible || loadingTimer !== null) return;
    // 本地视频秒开或快速 Seek 时 waiting 常仅持续几十毫秒；延后 180ms 再淡入，避免单帧闪现（15s 超时仍立即起算）。
    loadingTimer = setTimeout(() => {
      loadingTimer = null;
      if (retired || suspended || media.paused || failedMessage || media.readyState >= 3) return;
      loadingVisible = true;
      syncStatusOverlays();
    }, MEDIA_LOADING_DELAY_MS);
  };
  const unload = () => {
    closePreview();
    ++attempt;
    probe?.abort();
    clearStatus();
    clearSeekReleaseTimer();
    remember();
    suspended = true;
    seeking = false;
    hasStartedPlayback = false;
    previewRequested = false;
    previewSeekPending = false;
    previewFrameAtZero = false;
    media.pause();
    media.removeAttribute("src");
    media.load();
    syncControls();
  };
  const load = () => {
    // 弹窗打开中或全屏弹窗接管播放期间禁止重挂页内视频源，避免 document.body.classList.add("modal-open")
    // 触发祖先 MutationObserver 或切回浏览器页签的 visibilitychange 在 1 个 microtask 内抵消弹窗源释放。
    if (retired || popupOpening || activePreview || !visible() || !validResource(v) || !suspended) return;
    ++attempt;
    suspended = false;
    clearStatus();
    clearSeekReleaseTimer();
    seeking = false;
    hasStartedPlayback = false;
    previewRequested = false;
    previewSeekPending = false;
    previewFrameAtZero = false;
    media.preload = "none";
    media.src = v.resource;
    if (video) {
      if (posterUrl && !posterLoaded && !posterFailed) posterImg.src = posterUrl;
      // 未提供封面/封面获取失败、未知尺寸或已有历史观看进度时，降级读取容器元数据并定位静帧（不自动播放）。
      const hasSavedTime = view.mediaVersion === v.fileVersion && Number.isFinite(view.mediaTime) && view.mediaTime > 0;
      if (!posterUrl || posterFailed || !knownDimensions || hasSavedTime) requestMetadataPreview();
    }
    syncControls();
  };
  const togglePlay = () => {
    if (!video || retired || popupOpening || activePreview) return;
    if (failedMessage) {
      retry();
      return;
    }
    if (suspended) load();
    if (!media.paused && !media.ended) {
      media.pause();
      clearWaiting();
      clearLoading();
      syncControls();
      return;
    }
    if (media.ended || previewFrameAtZero) {
      previewFrameAtZero = false;
      previewSeekPending = false;
      if (media.readyState >= 1) media.currentTime = 0;
    }
    hasStartedPlayback = true;
    clearFailure();
    void media.play().catch(error => {
      if (!retired && !suspended && !media.error && error.name !== "AbortError") failure("请点击播放器中的播放按钮继续。");
    });
    syncControls();
  };
  const retry = () => {
    unload();
    load();
    hasStartedPlayback = true;
    if (!suspended)
      void media.play().catch(error => {
        if (!retired && !suspended && !media.error && error.name !== "AbortError") failure("请点击播放器中的播放按钮继续。");
      });
    syncControls();
  };
  const failure = reason => {
    clearWaiting();
    clearTimeout(loadingTimer);
    loadingTimer = null;
    loadingVisible = false;
    failedMessage = reason;
    if (!media.paused) media.pause();
    syncStatusOverlays();
    syncControls();
  };
  const probeMediaFailure = async code => {
    let reason =
      code === 4
        ? "当前设备不支持这种媒体格式或编码。"
        : code === 3
          ? "媒体解码失败，可能已损坏或编码不受支持。"
          : "播放中断，请检查线路后重试。";
    const current = ++attempt;
    probe?.abort();
    probe = new AbortController();
    try {
      const check = await fetch(v.resource, {
        method: "HEAD",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        signal: probe.signal,
      });
      if (retired || current !== attempt) return null;
      if ([401, 403, 404, 409, 410].includes(check.status)) {
        unload();
        invalidate(check.status);
        return null;
      }
      if (check.status === 429) reason = "当前设备的播放请求过多，请暂停其他媒体后重试。";
    } catch {
      if (retired || current !== attempt) return null;
    }
    return reason;
  };
  const openPopup = () => {
    if (!video || retired || !validResource(v) || typeof openVideoPreview !== "function") return;
    const wasPlaying = !media.paused && !media.ended;
    // 播完态（media.ended）归零从头重播，避免弹窗停在尾帧暂停并在关闭时把尾帧时间回写污染已清零的进度。
    const currentPos = media.ended
      ? 0
      : !previewFrameAtZero && Number.isFinite(media.currentTime) && media.currentTime > 0
        ? media.currentTime
        : view.mediaVersion === v.fileVersion && Number.isFinite(view.mediaTime) && view.mediaTime > 0
          ? view.mediaTime
          : 0;
    const dimensions =
      media.videoWidth > 0 && media.videoHeight > 0
        ? { width: media.videoWidth, height: media.videoHeight }
        : knownDimensions
          ? { width: mediaWidth, height: mediaHeight }
          : null;
    // 打开视频弹窗前彻底释放页内视频源与解码/Range 连接（保留封面与尺寸），
    // 避免页内暂停态残留流与全屏弹窗并发占用 HTTP/1.1 槽位或触发远程 2 路媒体 429，关闭弹窗后再按回写进度恢复。
    clearStatus();
    remember();
    closePreview();
    view.mediaTime = currentPos;
    view.mediaVersion = v.fileVersion;
    ++attempt;
    probe?.abort();
    clearSeekReleaseTimer();
    suspended = true;
    seeking = false;
    hasStartedPlayback = false;
    previewRequested = false;
    previewSeekPending = false;
    previewFrameAtZero = false;
    media.pause();
    media.removeAttribute("src");
    media.load();
    syncControls();
    const token = ++popupToken;
    activePopupToken = token;
    popupOpening = true;
    let opened = null;
    let closedByOnClose = false;
    try {
      // 仅在服务端封面已加载成功时透传 posterUrl，避免封面失败后打开全屏再次触发无效请求。
      opened =
        openVideoPreview(expand || media, v.resource, posterLoaded ? posterUrl : null, v.path || "视频", {
          position: currentPos,
          dimensions,
          autoplay: wasPlaying || currentPos === 0,
          onStop(time) {
            if (retired || token !== popupToken) return;
            const nextTime = Number.isFinite(time) && time > 0 ? time : 0;
            view.mediaTime = nextTime;
            view.mediaVersion = v.fileVersion;
            if (nextTime > 0) {
              previewFrameAtZero = false;
              previewSeekPending = false;
              // 仅在页内视频已解码出可用帧（readyState >= 2）后再标记已开播，避免未解码前隐藏封面变纯黑屏或屏蔽 remembered 进度。
              if (media.readyState >= 2) hasStartedPlayback = true;
            }
            if (!suspended && media.readyState >= 1) {
              media.currentTime = Math.min(nextTime, Number.isFinite(media.duration) ? media.duration : nextTime);
            } else if (nextTime > 0 && !suspended && visible() && media.readyState < 1) {
              // 仅在标签仍可见且页内尚未加载元数据时触发静帧解码，避免切走隐藏标签时引发短暂多余的 media.load()。
              requestMetadataPreview();
            }
            syncControls();
          },
          onFailure: code => probeMediaFailure(code).then(reason => reason || ""),
          onClose() {
            if (token !== activePopupToken) return;
            activePreview = null;
            activePopupToken = 0;
            if (popupOpening) {
              closedByOnClose = true;
              return;
            }
            if (!retired && suspended && visible()) load();
            else syncControls();
          },
        }) || null;
    } finally {
      popupOpening = false;
      if (opened && activePopupToken === token && !retired && visible()) {
        activePreview = opened;
      } else {
        const shouldRestore = activePopupToken === token || closedByOnClose;
        if (activePopupToken === token) {
          activePreview = null;
          activePopupToken = 0;
        }
        if (opened && !closedByOnClose) opened.close?.();
        if (shouldRestore && !retired && !activePreview && suspended && visible()) load();
      }
    }
  };
  if (video) {
    posterImg.onload = () => {
      if (retired) return;
      if (!posterImg.naturalWidth || !posterImg.naturalHeight) {
        posterLoaded = false;
        posterFailed = true;
        posterImg.hidden = true;
        requestMetadataPreview();
        syncControls();
        return;
      }
      posterLoaded = true;
      posterFailed = false;
      if (!knownDimensions) {
        mediaWidth = posterImg.naturalWidth;
        mediaHeight = posterImg.naturalHeight;
        knownDimensions = true;
        view.mediaWidth = mediaWidth;
        view.mediaHeight = mediaHeight;
        resize();
      }
      syncControls();
    };
    posterImg.onerror = () => {
      if (retired) return;
      posterLoaded = false;
      posterFailed = true;
      posterImg.hidden = true;
      requestMetadataPreview();
      syncControls();
    };
    overlayPlay.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      togglePlay();
    });
    playButton.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      togglePlay();
    });
    media.addEventListener("click", event => {
      event.preventDefault();
      togglePlay();
    });
    muteButton.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      media.muted = !media.muted;
      syncControls();
    });
    const cancelSeek = () => {
      clearSeekReleaseTimer();
      if (!seeking) return;
      seeking = false;
      syncControls();
    };
    progress.addEventListener("input", () => {
      clearSeekReleaseTimer();
      seeking = true;
      syncControls();
    });
    progress.addEventListener("change", () => {
      clearSeekReleaseTimer();
      seeking = false;
      if (!progress.disabled && Number.isFinite(Number(progress.value))) {
        previewFrameAtZero = false;
        previewSeekPending = false;
        if (media.readyState >= 2) hasStartedPlayback = true;
        media.currentTime = Number(progress.value);
        remember();
      }
      syncControls();
    });
    // 进度条拖回原值松手时不触发 change；延后一个宏任务调用 cancelSeek 避免 Chromium 在 change 前覆写 progress.value。
    progress.addEventListener("pointerup", () => {
      if (!seeking) return;
      clearSeekReleaseTimer();
      seekReleaseTimer = setTimeout(cancelSeek, 0);
    });
    progress.addEventListener("pointercancel", cancelSeek);
    progress.addEventListener("blur", cancelSeek);
    media.addEventListener("keydown", event => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === " " || event.key === "Enter") {
        event.preventDefault();
        togglePlay();
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        const duration = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
        if (!duration) return;
        event.preventDefault();
        previewFrameAtZero = false;
        previewSeekPending = false;
        hasStartedPlayback = true;
        media.currentTime = Math.max(0, Math.min(duration, (media.currentTime || 0) + (event.key === "ArrowRight" ? 5 : -5)));
        remember();
        syncControls();
      } else if (event.key === "m" || event.key === "M") {
        event.preventDefault();
        media.muted = !media.muted;
        syncControls();
      }
    });
    expand?.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      openPopup();
    });
    errorOverlay.addEventListener("click", event => event.stopPropagation());
    retryButton.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      retry();
    });
  }
  const onFullscreenChange = () => {
    if (retired || document.fullscreenElement !== media) return;
    void document.exitFullscreen?.().catch(() => {});
    openPopup();
  };
  const onWebkitFullscreen = () => {
    if (retired) return;
    media.webkitExitFullscreen?.();
    openPopup();
  };
  if (video) {
    document.addEventListener("fullscreenchange", onFullscreenChange);
    media.addEventListener("webkitbeginfullscreen", onWebkitFullscreen);
  }
  media.addEventListener("loadedmetadata", () => {
    if (retired || suspended) return;
    resize();
    if (view.mediaVersion === v.fileVersion && Number.isFinite(view.mediaTime) && view.mediaTime > 0) {
      previewFrameAtZero = false;
      previewSeekPending = false;
      media.currentTime = Math.min(view.mediaTime, Number.isFinite(media.duration) ? media.duration : view.mediaTime);
    } else if (
      video &&
      !posterLoaded &&
      !hasStartedPlayback &&
      media.paused &&
      media.readyState < 2 &&
      Number.isFinite(media.duration) &&
      media.duration > 0
    ) {
      // 无独立封面时请求解码第一帧作为静态封面，不触发播放也不写入用户观看进度。
      previewSeekPending = true;
      previewFrameAtZero = true;
      media.currentTime = Math.min(0.05, media.duration / 10);
    }
    syncControls();
  });
  media.addEventListener("loadeddata", syncControls);
  media.addEventListener("durationchange", syncControls);
  media.addEventListener("volumechange", syncControls);
  media.addEventListener("seeked", () => {
    if (previewSeekPending) previewSeekPending = false;
    syncControls();
  });
  media.addEventListener("play", () => {
    if (!visible()) {
      unload();
      return;
    }
    hasStartedPlayback = true;
    previewFrameAtZero = false;
    previewSeekPending = false;
    clearFailure();
    syncControls();
  });
  const onBufferWait = () => {
    if (retired || suspended || media.paused || failedMessage) return;
    scheduleLoading();
    // 与正文播放器相同：15 秒无进度后提供原地重试，避免网络中断永久停在加载中；不因重复 stalled 重置超时起点。
    if (waitingTimer === null) {
      waitingTimer = setTimeout(() => {
        waitingTimer = null;
        if (!retired && !suspended && !media.paused) failure("播放暂时中断，请检查线路后重试。");
      }, 15_000);
    }
  };
  media.addEventListener("waiting", onBufferWait);
  media.addEventListener("stalled", () => {
    if (media.readyState >= 3) return;
    onBufferWait();
  });
  media.addEventListener("canplay", () => {
    if (media.readyState >= 3) {
      clearWaiting();
      clearLoading();
    }
  });
  media.addEventListener("playing", () => {
    clearWaiting();
    clearLoading();
    clearFailure();
    syncControls();
  });
  media.addEventListener("pause", () => {
    clearWaiting();
    clearLoading();
    remember();
    syncControls();
  });
  media.addEventListener("timeupdate", () => {
    if ((loadingVisible || loadingTimer !== null || waitingTimer !== null) && media.readyState >= 3) {
      clearWaiting();
      clearLoading();
    }
    remember();
    syncControls();
  });
  media.addEventListener("ended", () => {
    clearWaiting();
    clearLoading();
    view.mediaTime = 0;
    syncControls();
  });
  media.addEventListener("error", async () => {
    if (retired || suspended) return;
    remember();
    clearWaiting();
    clearLoading();
    const reason = await probeMediaFailure(media.error?.code);
    if (reason) failure(reason);
    syncControls();
  });
  if (box) {
    box.append(media, posterImg, overlayPlay, controlsBar, loadingOverlay, errorOverlay, noPosterChip);
    viewport.append(box);
  } else {
    viewport.append(media, status);
  }
  stage.append(viewport);
  body.append(stage);
  resizeObserver.observe(viewport);
  resize();
  syncControls();
  const visibility = () => {
    if (retired) return;
    if (visible()) {
      if (!popupOpening && !activePreview) load();
    } else if (!suspended || activePreview || popupOpening) {
      unload();
    }
  };
  const watcher = new MutationObserver(visibility);
  for (let element = body; element; element = element.parentElement)
    watcher.observe(element, { attributes: true, attributeFilter: ["hidden", "inert", "class"] });
  document.addEventListener("visibilitychange", visibility);
  visibility();
  const dispose = () => {
    retired = true;
    clearSeekReleaseTimer();
    closePreview();
    watcher.disconnect();
    resizeObserver.disconnect();
    document.removeEventListener("visibilitychange", visibility);
    if (video) {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      media.removeEventListener("webkitbeginfullscreen", onWebkitFullscreen);
      if (posterImg) {
        posterImg.onload = posterImg.onerror = null;
        posterImg.removeAttribute("src");
      }
    }
    unload();
  };
  dispose.closePreview = closePreview;
  return dispose;
}
