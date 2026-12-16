// 共享媒体灯箱互斥表与连接释放原语（底座 B，对齐 6072e9be6:attachments.js:284-291 & file-preview.js:720-722）：
// 1. 用户要求图片、视频与流程图查看共用同一个顶层媒体预览容器（PC 同文档侧边标签与独立预览窗直接复用），
//    打开新预览前按 [open] 互斥关闭全部在途媒体弹窗并收起旧弹层；
// 2. 隐藏/关闭/切全屏/卸载视频元素时必须执行 pause + removeAttribute("src") + load，彻底中断挂起的 Range 请求防 429 限流。

export const IMAGE_PREVIEW_LOAD_DELAY_MS = 150;
export const VIDEO_PREVIEW_LOADING_DELAY_MS = 180;
export const MEDIA_LOAD_TIMEOUT_MS = 15_000;

export const activeMediaDialogClosers = new Set<() => void>();

/** 互斥关闭全部在途媒体灯箱（图片与视频），可选跳过当前正要打开的 closer 及其所属原生 dialog。 */
export function closeActiveMediaPreviews(except?: () => void, exceptDialog?: HTMLDialogElement | null): void {
  for (const closer of [...activeMediaDialogClosers]) {
    if (closer === except) continue;
    try {
      closer();
    } catch {}
  }
  if (typeof document !== "undefined") {
    const openDialogs =
      typeof document.querySelectorAll === "function"
        ? [...document.querySelectorAll<HTMLDialogElement>("dialog#image-preview-dialog[open], dialog#video-preview-dialog[open]")]
        : ([
            document.querySelector<HTMLDialogElement>("#image-preview-dialog[open]"),
            document.querySelector<HTMLDialogElement>("#video-preview-dialog[open]"),
          ].filter(Boolean) as HTMLDialogElement[]);
    for (const dialog of openDialogs) {
      if (exceptDialog && dialog === exceptDialog) continue;
      try {
        if (typeof dialog.close === "function") dialog.close();
        else dialog.removeAttribute("open");
      } catch {}
    }
  }
}

/**
 * 登记当前活跃媒体灯箱关闭器，并在登记前自动关闭其他全部已开启的媒体预览弹窗；
 * 传入 ownerDialog 防止 useLayoutEffect 刚 showModal() 的当前灯箱在随后的 useEffect 登记阶段被自己误关。
 */
export function registerActiveMediaCloser(closer: () => void, ownerDialog?: HTMLDialogElement | null): () => void {
  closeActiveMediaPreviews(closer, ownerDialog);
  activeMediaDialogClosers.add(closer);
  return () => {
    activeMediaDialogClosers.delete(closer);
  };
}

/**
 * 彻底释放 `<video>` 媒体源与底层 HTTP Range 连接，防止并发打开全屏或切换标签时触发 429 限流与内存泄漏。
 */
export function releaseVideoElement(video: HTMLVideoElement | null | undefined): void {
  if (!video) return;
  try {
    video.pause();
  } catch {}
  try {
    video.removeAttribute("src");
  } catch {}
  try {
    video.load();
  } catch {}
}
