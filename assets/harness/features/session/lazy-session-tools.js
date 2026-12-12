// 工作区多标签工具面板的按需加载门面（ARCH-R10）：
// - 首屏渲染时不静态加载 session-tools.js 及其 10 个子模块（文件/变更/预览/后台任务/子智能体，约 446 KB），
//   仅在桌面端渲染与真面板一致的右上角“打开标签页”按钮，零布局跳动；
// - 首次点击按钮或触发任意 open* 动作时再动态 import("../../session-tools.js") 并透明转交，
//   加载期置按钮 aria-busy 与禁用态，失败经 notice 明确提示并允许重试；
// - 若加载未完成前销毁（登出/重载壳层），待 import 返回后立即丢弃不挂载。

import * as platformModule from "../../platform.js";
import { notice } from "../../ui/notice.js";

const TOGGLE_SVG = '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/><path class="workspace-reader-toggle-pane" d="M14 4h3a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3h-3z"/><path d="M14 4v16"/></svg>';

export function mountLazySessionTools(options) {
  const { trigger, getContext } = options;
  const desktopMedia = typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(min-width:761px)")
    : { matches: false, addEventListener() {}, removeEventListener() {} };
  const isDesktop = () => desktopMedia.matches && !(typeof platformModule?.isAndroidContainer === "function" && platformModule.isAndroidContainer());

  let instance = null;
  let loadingPromise = null;
  let disposed = false;

  const placeholderToggle = typeof document?.createElement === "function" && trigger
    ? document.createElement("button")
    : null;

  const syncPlaceholderVisibility = () => {
    if (!placeholderToggle || instance || disposed) return;
    const ctx = getContext?.() || {};
    const hasTarget = Boolean(ctx.threadId || (ctx.creating && ctx.projectId));
    const visible = isDesktop() && hasTarget;
    placeholderToggle.hidden = !visible;
    placeholderToggle.setAttribute("aria-expanded", "false");
  };

  const setPlaceholderLoading = loading => {
    if (!placeholderToggle || instance) return;
    placeholderToggle.disabled = loading;
    placeholderToggle.setAttribute("aria-busy", loading ? "true" : "false");
  };

  const cleanupPlaceholder = () => {
    desktopMedia.removeEventListener?.("change", syncPlaceholderVisibility);
    placeholderToggle?.remove?.();
  };

  async function ensureMounted() {
    if (disposed) return null;
    if (instance) return instance;
    if (loadingPromise) return loadingPromise;
    setPlaceholderLoading(true);
    loadingPromise = import("../../session-tools.js")
      .then(mod => {
        if (disposed) return null;
        cleanupPlaceholder();
        const mounted = mod.mountSessionTools(options);
        if (disposed) {
          mounted?.dispose?.({ sync: false });
          return null;
        }
        instance = mounted;
        instance.updateContext?.();
        return instance;
      })
      .catch(error => {
        loadingPromise = null;
        if (!disposed) {
          setPlaceholderLoading(false);
          notice(error?.message ? `工作区工具加载失败：${error.message}` : "工作区工具加载失败，请重试", true);
        }
        throw error;
      });
    return loadingPromise;
  }

  if (placeholderToggle) {
    placeholderToggle.type = "button";
    placeholderToggle.className = "icon-button workspace-reader-toggle";
    placeholderToggle.title = "打开标签页";
    placeholderToggle.setAttribute("aria-label", "打开标签页");
    placeholderToggle.hidden = true;
    placeholderToggle.innerHTML = TOGGLE_SVG;
    placeholderToggle.addEventListener("click", () => {
      if (disposed || !isDesktop()) return;
      void ensureMounted()
        .then(mounted => {
          if (!mounted || disposed) return;
          // 真 mountSessionTools 已将真正的 .workspace-reader-toggle 插在 trigger 之后，点击它按原逻辑打开新标签页。
          const realToggle = trigger?.nextElementSibling;
          if (realToggle?.classList?.contains?.("workspace-reader-toggle")) {
            realToggle.click();
          } else {
            mounted.open?.("files");
          }
        })
        .catch(() => {});
    });
    trigger.after?.(placeholderToggle);
    desktopMedia.addEventListener?.("change", syncPlaceholderVisibility);
    syncPlaceholderVisibility();
  }

  const forwardAsync = method => (...args) => {
    if (disposed) return Promise.resolve();
    if (instance) return instance[method]?.(...args);
    return ensureMounted()
      .then(mounted => (mounted && !disposed ? mounted[method]?.(...args) : undefined))
      .catch(() => undefined);
  };

  return {
    ensureMounted,
    open: forwardAsync("open"),
    openFile: forwardAsync("openFile"),
    openChange: forwardAsync("openChange"),
    activateThreadTab: forwardAsync("activateThreadTab"),
    openSideThread: forwardAsync("openSideThread"),
    openSubagent: forwardAsync("openSubagent"),
    openSubagents: forwardAsync("openSubagents"),
    openSideCreation: forwardAsync("openSideCreation"),
    openTask: forwardAsync("openTask"),
    openTaskRecords: forwardAsync("openTaskRecords"),
    updateContext: () => {
      if (disposed) return;
      if (instance) instance.updateContext?.();
      else syncPlaceholderVisibility();
    },
    closeAllMobileScreens: (...args) => instance?.closeAllMobileScreens?.(...args),
    getOpenFilePaths: (...args) => (instance ? instance.getOpenFilePaths(...args) : []),
    getCachedChanges: (...args) => (instance ? instance.getCachedChanges(...args) : []),
    syncReaderBounds: (...args) => (instance ? instance.syncReaderBounds(...args) : null),
    hasMobileOverlay: () => (instance ? instance.hasMobileOverlay() : false),
    hasSuspendedMobileSubagents: (...args) => (instance ? instance.hasSuspendedMobileSubagents(...args) : false),
    hideMobileOverlays: (...args) => instance?.hideMobileOverlays?.(...args),
    preparePopState: (...args) => instance?.preparePopState?.(...args),
    onRelatedExitFinished: (...args) => instance?.onRelatedExitFinished?.(...args),
    updateSubagents: (...args) => instance?.updateSubagents?.(...args),
    workspaceChanged: (...args) => instance?.workspaceChanged?.(...args),
    updateThreadTitle: (...args) => (instance ? instance.updateThreadTitle(...args) : false),
    updateThreadStatus: (...args) => instance?.updateThreadStatus?.(...args),
    closeThread: (...args) => instance?.closeThread?.(...args),
    removeThreadContext: (...args) => instance?.removeThreadContext?.(...args),
    close: (...args) => instance?.close?.(...args),
    dispose(disposeOptions = undefined) {
      if (disposed) return;
      disposed = true;
      cleanupPlaceholder();
      instance?.dispose?.(disposeOptions);
      instance = null;
    }
  };
}
