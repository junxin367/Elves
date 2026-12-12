// 工作区多标签按需加载门面（ARCH-R10 / ARCH-R17）：桌面分栏方法在移动端/非法参数下同步返回 false/null 走整页导航；
// 统一复用 core/lazy-page.js 的 loadDeferredModule 管理缓存、并发去重与有限 ?retry= 重试上限。

import { loadDeferredModule } from "../../core/lazy-page.js";
import { isAndroidContainer } from "../../platform.js";
import { notice } from "../../ui/notice.js";

const TOGGLE_SVG =
  '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/><path class="workspace-reader-toggle-pane" d="M14 4h3a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3h-3z"/><path d="M14 4v16"/></svg>';
const ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const RETRY_EXHAUSTED_MESSAGE = "页面模块多次加载失败，请刷新页面后重试。";

function isRetryExhaustedError(error) {
  return error?.code === "DEFERRED_MODULE_RETRY_EXHAUSTED" || error?.message === RETRY_EXHAUSTED_MESSAGE;
}

export function mountLazySessionTools(options) {
  const { trigger, getContext } = options;
  const media =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(min-width:761px)")
      : { matches: false, addEventListener() {}, removeEventListener() {} };
  const desktop = () => media.matches && !isAndroidContainer();

  let inst = null;
  let disposed = false;
  let retryExhausted = false;
  let lastNotifiedError = null;
  const btn = typeof document?.createElement === "function" && trigger ? document.createElement("button") : null;

  const syncBtn = () => {
    if (!btn || inst || disposed) return;
    const ctx = getContext?.() || {};
    btn.hidden = !(desktop() && Boolean(ctx.threadId || (ctx.creating && ctx.projectId)));
    btn.setAttribute("aria-expanded", "false");
  };
  const setBusy = busy => {
    if (!btn || inst) return;
    btn.disabled = busy;
    btn.setAttribute("aria-busy", busy ? "true" : "false");
  };
  const rmBtn = () => {
    media.removeEventListener?.("change", syncBtn);
    btn?.remove?.();
  };

  async function ensureMounted() {
    if (disposed || retryExhausted) return null;
    if (inst) return inst;
    setBusy(true);
    try {
      const mod = await loadDeferredModule("session-tools", retry =>
        retry > 0 ? import(`../../session-tools.js?retry=${retry}`) : import("../../session-tools.js"),
      );
      if (disposed) return null;
      if (inst) return inst;
      const m = mod.mountSessionTools(options);
      if (disposed) {
        m?.dispose?.({ sync: false });
        return null;
      }
      rmBtn();
      inst = m;
      inst.updateContext?.();
      return inst;
    } catch (error) {
      if (!disposed) {
        setBusy(false);
        if (isRetryExhaustedError(error)) {
          if (!retryExhausted) {
            retryExhausted = true;
            notice(RETRY_EXHAUSTED_MESSAGE, true);
          }
          return null;
        }
        if (error !== lastNotifiedError) {
          lastNotifiedError = error;
          notice("工作区工具加载失败，请重试。", true);
        }
      }
      throw error;
    }
  }

  if (btn) {
    Object.assign(btn, {
      type: "button",
      className: "icon-button workspace-reader-toggle",
      title: "打开标签页",
      hidden: true,
      innerHTML: TOGGLE_SVG,
    });
    btn.setAttribute("aria-label", "打开标签页");
    btn.addEventListener("click", () => {
      if (disposed || !desktop()) return;
      void ensureMounted()
        .then(m => {
          if (!m || disposed) return;
          const real = trigger?.nextElementSibling;
          if (real?.classList?.contains?.("workspace-reader-toggle")) {
            real.click();
          } else {
            m.open?.("files");
          }
        })
        .catch(() => {});
    });
    trigger.after?.(btn);
    media.addEventListener?.("change", syncBtn);
    syncBtn();
  }

  const fwd =
    (k, fb) =>
    (...a) => {
      if (disposed) return Promise.resolve(fb);
      if (inst) return inst[k]?.(...a);
      return ensureMounted()
        .then(m => (m && !disposed ? m[k]?.(...a) : fb))
        .catch(() => fb);
    };
  const openThread = k => (item, opts) => {
    if (disposed) return false;
    if (inst) return Boolean(inst[k]?.(item, opts));
    const pid = getContext()?.threadId;
    if (!desktop() || typeof item?.id !== "string" || !ID_RE.test(item.id) || !pid || item.id === pid) return false;
    void ensureMounted()
      .then(m => {
        if (m && !disposed && desktop() && getContext()?.threadId === pid) m[k]?.(item, opts);
      })
      .catch(() => {});
    return true;
  };
  const openSideCreation = (opts = {}) => {
    const pid = getContext()?.threadId;
    if (disposed || !desktop() || !pid) return null;
    if (inst) return inst.openSideCreation?.(opts) ?? null;
    let closed = false;
    let real = null;
    let pending = null;
    const cancel = () => {
      if (!closed && !disposed) opts?.onClose?.();
    };
    void ensureMounted()
      .then(m => {
        if (closed || disposed || !m || !desktop() || getContext()?.threadId !== pid) return cancel();
        real = m.openSideCreation?.(opts) || null;
        if (!real) return cancel();
        if (pending) {
          real.update?.(...pending);
          pending = null;
        }
      })
      .catch(cancel);
    return {
      isVisible: () => !closed && !disposed && desktop() && getContext()?.threadId === pid && (real ? real.isVisible() : true),
      update(u, d = {}) {
        if (!closed && !disposed) {
          if (real) real.update?.(u, d);
          else pending = [u, d];
        }
      },
      close() {
        if (!closed) {
          closed = true;
          pending = null;
          real?.close?.();
        }
      },
    };
  };

  const isStr = v => typeof v === "string" && v.length > 0;
  const api = {
    ensureMounted,
    openFile: (p, l, o) => (!disposed && isStr(p) ? fwd("openFile")(p, l, o) : undefined),
    openChange: (p, o) => (!disposed && isStr(p) ? fwd("openChange", false)(p, o) : Promise.resolve(false)),
    activateThreadTab: id => (!disposed && inst ? Boolean(inst.activateThreadTab?.(id)) : false),
    openSideThread: openThread("openSideThread"),
    openSubagent: openThread("openSubagent"),
    openSideCreation,
    openTask: t => (!disposed && isStr(t?.id) ? fwd("openTask")(t) : undefined),
    updateContext: () => {
      if (!disposed) {
        if (inst) inst.updateContext?.();
        else syncBtn();
      }
    },
    dispose(opts = undefined) {
      if (disposed) return;
      disposed = true;
      rmBtn();
      inst?.dispose?.(opts);
      inst = null;
    },
  };
  for (const k of ["open", "openSubagents", "openTaskRecords"]) api[k] = fwd(k);
  for (const k of [
    "closeAllMobileScreens",
    "hideMobileOverlays",
    "preparePopState",
    "onRelatedExitFinished",
    "updateSubagents",
    "workspaceChanged",
    "updateThreadStatus",
    "closeThread",
    "removeThreadContext",
    "close",
  ]) {
    api[k] = (...a) => inst?.[k]?.(...a);
  }
  for (const [k, fb] of [
    ["syncReaderBounds", null],
    ["hasMobileOverlay", false],
    ["hasSuspendedMobileSubagents", false],
    ["updateThreadTitle", false],
  ]) {
    api[k] = (...a) => (inst ? inst[k]?.(...a) : fb);
  }
  for (const k of ["getOpenFilePaths", "getCachedChanges"]) api[k] = (...a) => (inst ? inst[k](...a) : []);
  return api;
}
