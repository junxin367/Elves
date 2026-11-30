import { mediaPreviewContainsPoint } from "./attachments.js";
import { createButton } from "./ui/button.js";
import { enableImagePreviewZoom } from "./ui/image-zoom.js";
import { bindImageContextMenu } from "./ui/media-menu.js";
// 工作区预览只接受服务端声明的结构；本页不提供原文件下载，也不把远程路径当作宿主机命令。
const tag = (name, text = "") => Object.assign(document.createElement(name), { textContent: text });
const button = (name, act, disabled = false) => {
  const b = tag("button", name); b.type = "button"; b.className = "text-button"; b.disabled = disabled;
  b.addEventListener("click", act); return b;
};
const uint = n => Number.isSafeInteger(n) && n >= 0;
export function validFileWindow(v) {
  return uint(v.size) && uint(v.start) && uint(v.end) && uint(v.first) && v.first <= v.start && v.start <= v.end
    && v.end <= v.size && v.end - v.start <= 256 * 1024 && typeof v.text === "string" && v.text.length <= 256 * 1024;
}

// 每个片段只挂载当前视窗前后各 10 行；超长单行也切成显示行，不生成整文件 DOM 或拼接历史正文。
export function virtualSource(body, text, { absolute = false, wrap = false, line = null, decorate = null } = {}) {
  const pane = tag("div"); pane.className = "session-files-source file-window-source";
  const sample = tag("div", "M"); sample.className = "session-files-source-line";
  pane.append(sample); body.append(pane);
  const height = Math.max(16, sample.getBoundingClientRect().height || 20);
  const width = Math.max(16, Math.floor(((body.clientWidth || 700) - 78) / 10));
  const cap = wrap ? width : 4096;
  // 几百万个短行不能分配几百万个 JS 数组和子字符串。按块保存 Uint32 位置索引，只切出正在绘制的文字。
  const offsets=[], numbers=[], blockSize=4096;
  let total=0, selected=-1;
  const offset=i=>offsets[Math.floor(i/blockSize)][i%blockSize];
  const number=i=>numbers[Math.floor(i/blockSize)][i%blockSize];
  for(let pos=0,n=1;pos<=text.length;n++){
    const nl=text.indexOf("\n",pos), end=nl<0?text.length:nl;
    if(n===line)selected=total;
    let j=pos;
    do {
      const idx=total%blockSize;
      if(idx===0){offsets.push(new Uint32Array(blockSize));numbers.push(new Uint32Array(blockSize));}
      offsets.at(-1)[idx]=j;numbers.at(-1)[idx]=n;total++;
      let next=Math.min(j+cap,end);
      if(next<end && text.charCodeAt(next-1)>=0xd800 && text.charCodeAt(next-1)<=0xdbff)next--;
      j=next;
    }while(j<end);
    if(nl<0)break;
    pos=end+1;
  }
  // Chromium 的布局高度有上限；过多短行按比例映射滚动条，末尾仍可达。
  const extent=Math.min(total*height,8_000_000);
  const visible=()=>Math.max(1,Math.ceil((body.clientHeight||600)/height));
  const topOf=idx=>total<=visible()?0:idx*(extent-(body.clientHeight||600))/(total-visible());
  const paint = () => {
    const shown=visible(), viewTop=Math.min(Math.max(0,total-shown),Math.floor(body.scrollTop/Math.max(1,extent-(body.clientHeight||600))*Math.max(0,total-shown)));
    const first=Math.max(0,viewTop-10), end=Math.min(total,viewTop+shown+11);
    const padding=Math.max(0,topOf(viewTop)-(viewTop-first)*height);
    pane.style.paddingTop=`${padding}px`;pane.style.paddingBottom=`${Math.max(0,extent-padding-(end-first)*height)}px`;
    const doc = document.createDocumentFragment();
    const state={blockComment:false,quote:""};
    for (let i=first;i<end;i++) {
      const n=number(i), head=i===0||number(i-1)!==n;
      let right=i+1<total?offset(i+1):text.length;
      if(right>offset(i)&&text[right-1]==="\n")right--;
      if(right>offset(i)&&text[right-1]==="\r")right--;
      const s=text.slice(offset(i),right),row=tag("div"),label=tag("span",head?`${absolute?"":"+"}${n}`:"");
      row.className = "session-files-source-line"; label.className = "session-tools-line-number";
      row.style.height=`${height}px`; row.style.whiteSpace="pre"; const code=tag("code"); code.style.whiteSpace="pre";
      code.append(decorate && s.length ? decorate(s,state) : s||"\u200b");
      if (absolute && head) row.dataset.line=n;
      row.classList.toggle("session-files-selected-line",absolute && line===n); row.append(label,code);doc.append(row);
    }
    pane.replaceChildren(doc);
  };
  body.addEventListener("scroll",paint,{passive:true});paint();
  if(absolute && selected>=0){body.scrollTop=Math.max(0,topOf(selected));paint();}
  return ()=>body.removeEventListener("scroll",paint);
}

export function renderTextWindow(v, body, toolbar, load, line) {
  const go=(direction,offset)=>load({direction,...(offset==null?{}:{offset})});
  toolbar.hidden=false; toolbar.replaceChildren(
    button("开头",()=>go("head"),v.start===v.first),button("上一段",()=>go("prev",v.start),v.start===v.first),
    tag("span",`${v.start.toLocaleString()}–${v.end.toLocaleString()} 字节`),
    button("下一段",()=>go("next",v.end),v.end===v.size),button("末尾",()=>go("tail"),v.end===v.size));
  return virtualSource(body,v.text,{absolute:v.start===v.first,line});
}

const resourcePattern=/^\/api\/workspace\/media\/[a-f0-9]{64}$/u;
export const validResource=v=>typeof v.resource==="string" && resourcePattern.test(v.resource);
const rasterData=s=>typeof s==="string" && s.length<=12*1024*1024 && /^data:image\/(?:webp|png|jpeg);base64,[a-zA-Z0-9+/=]+$/u.test(s);
export function validFormat(v) {
  if(v.kind==="picture")return validResource(v)&&/^image\/(?:png|jpeg|webp|gif)$/u.test(v.mime)&&
    uint(v.width)&&uint(v.height)&&v.width>0&&v.height>0&&v.width*v.height<=16000000&&
    typeof v.localOriginal==="boolean"&&(v.thumbnail==null||rasterData(v.thumbnail));
  if(v.kind==="pdfPage")return uint(v.page)&&uint(v.pages)&&v.page<v.pages&&rasterData(v.dataUrl);
  if(v.kind==="archive")return uint(v.page)&&uint(v.pages)&&v.page<v.pages&&uint(v.count)&&v.count<=4096&&
    Array.isArray(v.items)&&v.items.length<=50&&v.items.every(e=>e&&typeof e.name==="string"&&e.name.length<=1024&&uint(e.size)&&typeof e.directory==="boolean");
  return false;
}
export function formatNav(v,bar,load) {
  const p=v.paging, pages=v.pages ?? null, index=p?.page??v.page??0, sheet=p?.sheet??0;
  if(!p && !["pdfPage","archive"].includes(v.kind) && !v.pdfTextMode && !v.pdfTextAvailable && !v.tableTextAvailable)return;
  bar.hidden=false;
  if(v.pdfTextMode) {bar.append(button("查看原页",()=>load({page:0})));return;}
  if(v.pdfTextAvailable){bar.append(button("提取文字",()=>load({representation:"text"})));return;}
  if(v.tableTextAvailable){bar.append(button("按文本查看",()=>load({representation:"text"})));return;}
  if(p?.names?.length>1) {
    const select=tag("select");select.setAttribute("aria-label","选择工作表");
    for(let i=0;i<p.names.length;i++){const opt=tag("option",p.names[i]);opt.value=String(i);select.append(opt);}
    select.value=String(sheet);select.onchange=()=>load({sheet:Number(select.value),page:0});bar.append(select);
  }
  bar.append(button("上一页",()=>load({sheet,page:index-1}),index===0),
    tag("span",pages?`${index+1} / ${pages}`:`第 ${index+1} 页`),
    button("下一页",()=>load({sheet,page:index+1}),p ? !p.more : index+1>=pages));
  if(v.kind==="pdfPage"&&v.textAvailable)bar.append(button("提取文字",()=>load({representation:"text"})));
}
export function renderUnavailableFile(v, body, { legacyLargeFile = false } = {}) {
  const rawFormat = typeof v.format === "string" ? v.format
    : String(v.path || "").match(/\.([a-z0-9]{1,6})$/iu)?.[1] || "";
  const format = /^[a-z0-9]{1,6}$/iu.test(rawFormat) ? rawFormat.toUpperCase() : "";
  const original = typeof v.message === "string" ? v.message.trim() : "";
  const general = !original || [
    "仅提供文件信息，不展开或执行此类型的文件",
    "此文件类型暂不支持内容预览",
    "此文件为二进制格式，暂不支持内容预览"
  ].includes(original.replace(/[。.]$/u, ""));
  // 用户确认不支持预览使用居中缺省态；只改写通用格式提示，超限、加密、解析失败等实际原因必须保留。
  const reason = general ? format ? `当前不支持 ${format} 格式的内容预览。`
    : "当前暂不支持此文件的内容预览。" : original;
  const hint = legacyLargeFile ? "更新 Harness 后可使用分块预览。"
    : v.pdfTextAvailable ? "可尝试上方的“提取文字”。"
      : v.tableTextAvailable ? "可尝试上方的“按文本查看”。"
        : general ? "可使用支持该格式的应用打开。" : "";
  const state = tag("section"); state.className = "file-unavailable-preview"; state.setAttribute("role", "status");
  const illustration = tag("div"); illustration.className = "file-unavailable-icon"; illustration.setAttribute("aria-hidden", "true");
  illustration.innerHTML = `<svg viewBox="0 0 48 56" fill="none">
    <path d="M12 4h17l9 9v37a2 2 0 0 1-2 2H12a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>
    <path d="M29 4v9h9" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>
    <path d="M17 21h14M17 27h10" stroke="currentColor" stroke-opacity=".45" stroke-width="1.5" stroke-linecap="round"/>
    <rect x="3" y="34" width="42" height="17" rx="4" fill="var(--bg)" stroke="currentColor" stroke-opacity=".5"/>
    <text x="24" y="46" text-anchor="middle" font-family="Arial,sans-serif" font-size="10" font-weight="600" fill="currentColor"></text>
  </svg>`;
  illustration.querySelector("text").textContent = format || "FILE";
  const copy = tag("div"); copy.className = "file-unavailable-copy";
  const description = tag("p", reason);
  if (hint) description.append(tag("br"), document.createTextNode(hint));
  copy.append(tag("h2", "暂不支持预览此文件"), description);
  state.append(illustration, copy); body.append(state);
}
export function mountPicture(v, body, invalidate = () => {}) {
  const img = tag("img"); img.alt = v.path; img.className = "file-page-picture";
  if (v.kind === "pdfPage") { img.src = v.dataUrl; body.append(img); return () => img.removeAttribute("src"); }
  // 用户要求本机与远程都直接在文件标签看图；打开文件即读取已授权原图，取消中转按钮和放大弹窗。
  const stage = tag("div"); stage.className = "file-preview-stage";
  const viewport = tag("div"); viewport.className = "file-image-viewport image-preview-viewport";
  viewport.tabIndex = 0; viewport.setAttribute("role", "group");
  viewport.setAttribute("aria-label", "图片预览，可双指或滚轮缩放、拖动查看，按 0 恢复完整显示");
  viewport.title = "双指或滚轮缩放，拖动查看；双击缩放或恢复完整显示";
  img.className = "image-preview-image"; img.draggable = false; img.decoding = "async";
  img.originalImageSource = v.resource;
  const status = tag("p"); status.className = "file-preview-status"; status.setAttribute("role", "status");
  const controller = new AbortController();
  let retired = false, disposeZoom = null, attempt = 0;
  const load = () => {
    ++attempt; disposeZoom?.(); disposeZoom = null;
    viewport.hidden = true; status.hidden = false; status.textContent = "正在加载图片…";
    img.classList.remove("image-preview-ready"); img.src = v.resource;
  };
  img.onload = () => {
    if (retired) return;
    if (!img.naturalWidth || !img.naturalHeight) { status.textContent = "无法确认图片尺寸，请重新打开文件。"; return; }
    status.hidden = true; viewport.hidden = false;
    disposeZoom?.(); disposeZoom = enableImagePreviewZoom(viewport, img, mediaPreviewContainsPoint);
    img.classList.add("image-preview-ready");
  };
  img.onerror = async () => {
    if (retired) return;
    const current = attempt;
    if (validResource(v)) {
      try {
        const reply = await fetch(v.resource, { method: "HEAD", credentials: "same-origin", cache: "no-store",
          redirect: "error", signal: controller.signal });
        if (retired || current !== attempt) return;
        if ([401, 403, 404, 409, 410].includes(reply.status)) { invalidate(reply.status); return; }
      } catch { if (retired || current !== attempt) return; }
    }
    viewport.hidden = true; status.hidden = false; status.textContent = "图片载入失败，请检查线路后重试。";
    status.append(createButton({ label: "重试", variant: "text", size: "sm", onClick: load }));
  };
  bindImageContextMenu(viewport, img);
  viewport.append(img); stage.append(viewport, status); body.append(stage); load();
  return () => {
    retired = true; controller.abort(); disposeZoom?.();
    img.onload = img.onerror = null; img.removeAttribute("src");
  };
}
export function renderArchive(v,body) {
  const list=tag("dl");list.className="file-archive-list";
  for(const item of v.items){list.append(tag("dt",item.name),tag("dd",item.directory?"目录":`${item.size.toLocaleString()} B`));}
  if(!v.count)list.append(tag("dt","空压缩包"));body.append(list);
}
export function mountFileMedia(v, body, view, invalidate) {
  const video = v.mime.startsWith("video/");
  const stage = tag("div"); stage.className = "file-preview-stage";
  const viewport = tag("div"); viewport.className = "file-media-viewport";
  const media = tag(video ? "video" : "audio");
  // 用户要求播放器直接位于文件标签内，按标签剩余宽高适配；不弹窗、不自动播放，也不预取媒体正文。
  media.className = video ? "file-video-player" : "file-audio-player";
  media.controls = true; media.preload = "none"; media.playsInline = true; media.tabIndex = 0;
  media.setAttribute("aria-label", `${video ? "视频" : "音频"}：${v.path}`);
  media.disablePictureInPicture = true; media.disableRemotePlayback = true;
  media.setAttribute("controlsList", "nodownload noremoteplayback");
  media.addEventListener("contextmenu", event => event.preventDefault());
  const status = tag("p"); status.className = "file-preview-status";
  status.setAttribute("role", "status"); status.hidden = true;
  let retired = false, suspended = true, probe = null, attempt = 0, waitingTimer = null;
  let mediaWidth = 16, mediaHeight = 9;
  const resize = () => {
    if (!video || retired || !viewport.clientWidth || !viewport.clientHeight) return;
    // 未播放时按 16:9 预留播放器；得到真实尺寸后按面板宽高取较小缩放比，控件与实际画面同宽高。
    // 隐藏会卸载媒体源；保留已确认比例，切回暂停的竖屏视频时不跳回横屏占位。
    if (media.videoWidth > 0 && media.videoHeight > 0) { mediaWidth = media.videoWidth; mediaHeight = media.videoHeight; }
    const scale = Math.min(viewport.clientWidth / mediaWidth, viewport.clientHeight / mediaHeight);
    media.style.width = `${mediaWidth * scale}px`; media.style.height = `${mediaHeight * scale}px`;
  };
  const resizeObserver = new ResizeObserver(resize);
  const visible = () => !document.hidden && body.isConnected && !body.closest("[hidden],[inert]");
  const remember = () => {
    if (!media.readyState || !Number.isFinite(media.currentTime)) return;
    view.mediaTime = media.ended ? 0 : media.currentTime; view.mediaVersion = v.fileVersion;
  };
  const clearWaiting = () => { clearTimeout(waitingTimer); waitingTimer = null; };
  const unload = () => {
    ++attempt; probe?.abort(); clearWaiting(); remember(); suspended = true;
    media.pause(); media.removeAttribute("src"); media.load();
  };
  const load = () => {
    if (retired || !visible() || !validResource(v) || !suspended) return;
    ++attempt; suspended = false; status.hidden = true; status.replaceChildren();
    // preload=none 保留播放器自身的播放控件，直到用户播放才读取这个已授权同源资源。
    media.src = v.resource;
  };
  const retry = () => {
    unload(); load();
    if (!suspended) void media.play().catch(error => {
      if (!retired && !suspended && !media.error && error.name !== "AbortError")
        failure("请点击播放器中的播放按钮继续。");
    });
  };
  const failure = reason => {
    clearWaiting(); status.textContent = reason; status.hidden = false;
    status.append(createButton({ label: "重试", variant: "text", size: "sm", onClick: retry }));
  };
  media.addEventListener("loadedmetadata", () => {
    if (retired || suspended) return;
    resize();
    if (view.mediaVersion === v.fileVersion && Number.isFinite(view.mediaTime) && view.mediaTime > 0)
      media.currentTime = Math.min(view.mediaTime, Number.isFinite(media.duration) ? media.duration : view.mediaTime);
  });
  media.addEventListener("play", () => {
    if (!visible()) { unload(); return; }
    status.hidden = true;
  });
  media.addEventListener("waiting", () => {
    if (retired || suspended || media.paused) return;
    status.textContent = "正在加载…"; status.hidden = false; clearWaiting();
    // 与正文播放器相同：15 秒无进度后提供原地重试，避免网络中断永久停在加载中。
    waitingTimer = setTimeout(() => {
      if (!retired && !suspended && !media.paused) failure("播放暂时中断，请检查线路后重试。");
    }, 15_000);
  });
  media.addEventListener("playing", () => { clearWaiting(); status.hidden = true; });
  media.addEventListener("pause", () => { clearWaiting(); remember(); });
  media.addEventListener("timeupdate", remember);
  media.addEventListener("ended", () => { view.mediaTime = 0; });
  media.addEventListener("error", async () => {
    if (retired || suspended) return;
    remember(); clearWaiting();
    const current = ++attempt;
    probe?.abort(); probe = new AbortController();
    let reason = media.error?.code === 4 ? "当前设备不支持这种媒体格式或编码。"
      : media.error?.code === 3 ? "媒体解码失败，可能已损坏或编码不受支持。" : "播放中断，请检查线路后重试。";
    try {
      const check = await fetch(v.resource, { method: "HEAD", credentials: "same-origin", cache: "no-store",
        redirect: "error", signal: probe.signal });
      if (retired || current !== attempt) return;
      if ([401, 403, 404, 409, 410].includes(check.status)) { unload(); invalidate(check.status); return; }
      if (check.status === 429) reason = "当前设备的播放请求过多，请暂停其他媒体后重试。";
    } catch { if (retired || current !== attempt) return; }
    failure(reason);
  });
  viewport.append(media); stage.append(viewport, status); body.append(stage);
  resizeObserver.observe(viewport); resize();
  const visibility = () => {
    if (retired) return;
    if (visible()) load();
    else if (!suspended) unload();
  };
  const watcher = new MutationObserver(visibility);
  for (let element = body; element; element = element.parentElement)
    watcher.observe(element, { attributes: true, attributeFilter: ["hidden", "inert", "class"] });
  document.addEventListener("visibilitychange", visibility); visibility();
  return () => {
    retired = true; watcher.disconnect(); resizeObserver.disconnect();
    document.removeEventListener("visibilitychange", visibility); unload();
  };
}
