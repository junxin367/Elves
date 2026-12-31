/**
 * 判定当前是否属于禁止“锁屏/切后台回来被动抢回编辑框焦点”的移动端环境（Android App 容器或纯触屏粗指针网页）。
 * 用户反馈（2026-12-28）：手机端焦点不在编辑框时锁屏再亮屏会弹出系统「复制 / 分享 / 全选」浮层（粘贴为空）。
 * 后台焦点快照恢复仅服务 PC 桌面端（Windows 独立客户端 Alt+Tab 续写，见 docs/product-standards/clients/windows-workspace.md）；
 * Android App 与纯触屏移动网页禁止被动回焦空编辑框，避免非手势 focus() 与 ProseMirror 选区同步在系统层诱发异常浮层。
 */
export function isTouchOrAndroidNoPassiveFocusRestoreEnv(win: any = typeof window !== "undefined" ? window : undefined): boolean {
  const targetWin = win;
  if (!targetWin) return false;
  if (typeof targetWin.__ELVES_CLIENT__?.open === "function") return false;
  if (targetWin.ElvesAndroid && typeof targetWin.ElvesAndroid.postMessage === "function") return true;
  if (typeof targetWin.matchMedia === "function") {
    try {
      if (targetWin.matchMedia("(hover: none) and (pointer: coarse)")?.matches === true) return true;
    } catch {}
  }
  return false;
}

export interface PromptFocusSnapshotElement {
  readonly isConnected?: boolean;
  readonly disabled?: boolean;
  readonly getAttribute?: (name: string) => string | null;
  readonly _approvalBlurring?: boolean;
  readonly contains?: (target: unknown) => boolean;
  readonly closest?: (selector: string) => unknown;
  readonly focus?: (options?: { readonly preventScroll?: boolean }) => void;
}

export interface PromptFocusSnapshotDocLike {
  readonly hidden?: boolean;
  readonly body?: unknown;
  readonly documentElement?: unknown;
  readonly activeElement?: unknown;
  readonly hasFocus?: () => boolean;
  readonly querySelector?: (selector: string) => unknown;
  readonly addEventListener: (type: string, listener: (event: any) => void, options?: boolean | AddEventListenerOptions) => void;
  readonly removeEventListener: (type: string, listener: (event: any) => void, options?: boolean | AddEventListenerOptions) => void;
}

export interface PromptFocusSnapshotWinLike {
  readonly addEventListener: (type: string, listener: (event: any) => void, options?: boolean | AddEventListenerOptions) => void;
  readonly removeEventListener: (type: string, listener: (event: any) => void, options?: boolean | AddEventListenerOptions) => void;
}

export interface PromptFocusSnapshotContextKey {
  readonly threadId: string | null;
  readonly selectionToken?: string | number | null;
  readonly scope: string;
}

export interface PromptFocusSnapshotControllerOptions {
  readonly doc: PromptFocusSnapshotDocLike;
  readonly win: PromptFocusSnapshotWinLike;
  readonly isAuthenticated: () => boolean;
  readonly getPromptElement: () => PromptFocusSnapshotElement | null;
  readonly getContextKey: () => PromptFocusSnapshotContextKey;
  readonly readSelection: (el: PromptFocusSnapshotElement) => unknown;
  readonly canTakeFocus?: (el: PromptFocusSnapshotElement) => boolean;
  readonly focusEditor: (
    el: PromptFocusSnapshotElement,
    options: { readonly intent: "passive-restore"; readonly selection: unknown; readonly requireActiveAfterFocus: true },
  ) => boolean;
}

/**
 * 按 6072e9be6 恢复（LP-0317）：旧位置 assets/harness/features/session/page-lifecycle.js:71-155。
 * - 用户反馈 Alt+Tab、系统复制后无法续写：编辑框 focusout 可能早于 window.blur，须在目标丢失前保存选区。（LP-0317 按 6072e9be6 恢复）
 * - 用户要求独立客户端切回前台后继续编辑；经单一焦点门面以 passive-restore 恢复焦点与选区，
 *   WebView 尚未拿到原生键盘焦点时 requireActiveAfterFocus 返回 false，保留快照等待后续真实聚焦。（LP-0317 按 6072e9be6 恢复）
 * - 切换会话、授权、弹窗、inert、禁用、审批紧凑态、替换编辑节点及主动聚焦/点击他处后立即令旧快照失效，绝不抢焦点。
 */
export function createPromptFocusSnapshotController(options: PromptFocusSnapshotControllerOptions) {
  const { doc, win, isAuthenticated, getPromptElement, getContextKey, readSelection, canTakeFocus = () => true, focusEditor } = options;
  let snapshot: {
    readonly prompt: PromptFocusSnapshotElement;
    readonly selection: unknown;
    readonly threadId: string | null;
    readonly selectionToken: string | number | null;
    readonly scope: string;
  } | null = null;

  const clearSnapshot = () => {
    snapshot = null;
  };
  let suppressNextFocusOutSnapshot = false;

  const isInsidePrompt = (prompt: PromptFocusSnapshotElement | null, target: unknown): boolean => {
    if (!prompt || !target) return false;
    if (target === prompt) return true;
    if (typeof Node === "function" && prompt instanceof Node && !(target instanceof Node)) return false;
    return Boolean(prompt.contains?.(target));
  };

  const isDisabled = (prompt: PromptFocusSnapshotElement) =>
    prompt.disabled || prompt.getAttribute?.("aria-disabled") === "true" || prompt.getAttribute?.("contenteditable") === "false";

  const rememberPromptFocus = (target: unknown = doc.activeElement) => {
    if (!isAuthenticated() || isTouchOrAndroidNoPassiveFocusRestoreEnv(win)) {
      snapshot = null;
      return;
    }
    const prompt = getPromptElement();
    if (!prompt) return;
    // 审批/问答状态机主动踢焦（_approvalBlurring）或输入区已进入两行紧凑态时，绝不写入后台焦点快照。
    if (isDisabled(prompt) || prompt._approvalBlurring || prompt.closest?.(".composer.is-compact-for-approval")) {
      snapshot = null;
      return;
    }
    if (isInsidePrompt(prompt, target)) {
      const ctx = getContextKey();
      snapshot = {
        prompt,
        selection: readSelection(prompt),
        threadId: ctx.threadId,
        selectionToken: ctx.selectionToken ?? null,
        scope: ctx.scope,
      };
    }
  };

  const restorePromptFocus = () => {
    if (!isAuthenticated() || isTouchOrAndroidNoPassiveFocusRestoreEnv(win)) {
      snapshot = null;
      return;
    }
    const current = snapshot;
    if (!current || doc.hidden || doc.hasFocus?.() === false) return;
    const prompt = getPromptElement();
    const active = doc.activeElement;
    const ctx = getContextKey();
    const activeInsidePrompt = isInsidePrompt(prompt, active);
    if (
      current.prompt !== prompt ||
      current.threadId !== ctx.threadId ||
      current.selectionToken !== (ctx.selectionToken ?? null) ||
      current.scope !== ctx.scope ||
      !prompt?.isConnected ||
      isDisabled(prompt) ||
      prompt.closest?.(".composer.is-compact-for-approval") ||
      prompt.closest?.("[inert]") ||
      doc.querySelector?.("dialog[open]") ||
      !canTakeFocus(prompt) ||
      (active && !activeInsidePrompt && active !== doc.body && active !== doc.documentElement)
    ) {
      snapshot = null;
      return;
    }
    if (
      !focusEditor(prompt, {
        intent: "passive-restore",
        selection: current.selection,
        requireActiveAfterFocus: true,
      })
    ) {
      return;
    }
    snapshot = null;
  };

  const onFocusOut = (event: { readonly target?: unknown; readonly relatedTarget?: unknown }) => {
    const prompt = getPromptElement();
    if (!prompt) return;
    if (!isInsidePrompt(prompt, event?.target)) return;
    if (suppressNextFocusOutSnapshot) {
      suppressNextFocusOutSnapshot = false;
      snapshot = null;
      return;
    }
    if (event?.relatedTarget) snapshot = null;
    else rememberPromptFocus(prompt);
  };

  const onFocusIn = (event: { readonly target?: unknown }) => {
    suppressNextFocusOutSnapshot = false;
    const prompt = getPromptElement();
    const target = event?.target;
    const insidePrompt = isInsidePrompt(prompt, target);
    if (!insidePrompt && target !== doc.body && target !== doc.documentElement) snapshot = null;
  };

  // 主动点击页面其他位置属于新的焦点意图，不能让旧的后台快照在稍后重新抢回编辑框；
  // 同时记录外部点击标记，拦截紧随其后到达的 focusout(relatedTarget=null) 反向写回快照。
  const onPointerDown = (event: { readonly target?: unknown }) => {
    const prompt = getPromptElement();
    if (!isInsidePrompt(prompt, event?.target)) {
      snapshot = null;
      suppressNextFocusOutSnapshot = isInsidePrompt(prompt, doc.activeElement);
    } else {
      suppressNextFocusOutSnapshot = false;
    }
  };

  const resetSuppress = () => {
    suppressNextFocusOutSnapshot = false;
  };

  const onWindowBlur = () => {
    suppressNextFocusOutSnapshot = false;
    rememberPromptFocus(doc.activeElement);
  };

  const onWindowFocus = () => {
    restorePromptFocus();
  };

  // 按 6072e9be6 恢复（LP-0254）：旧位置 assets/harness/features/session/page-lifecycle.js:448,477；
  // 页面切入后台（visibilitychange hidden=true）时保存选区，回前台（hidden=false）时尝试恢复，WebView 未获焦时保留快照等待后续 window.focus。
  const onVisibilityChange = () => {
    if (doc.hidden) {
      suppressNextFocusOutSnapshot = false;
      rememberPromptFocus(doc.activeElement);
    } else {
      restorePromptFocus();
    }
  };

  doc.addEventListener("focusout", onFocusOut, true);
  doc.addEventListener("focusin", onFocusIn, true);
  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("pointerup", resetSuppress, true);
  doc.addEventListener("pointercancel", resetSuppress, true);
  doc.addEventListener("keydown", resetSuppress, true);
  doc.addEventListener("visibilitychange", onVisibilityChange);
  win.addEventListener("blur", onWindowBlur);
  win.addEventListener("focus", onWindowFocus);

  return {
    rememberPromptFocus,
    restorePromptFocus,
    clearSnapshot,
    hasSnapshot: () => snapshot !== null,
    dispose: () => {
      snapshot = null;
      suppressNextFocusOutSnapshot = false;
      doc.removeEventListener("focusout", onFocusOut, true);
      doc.removeEventListener("focusin", onFocusIn, true);
      doc.removeEventListener("pointerdown", onPointerDown, true);
      doc.removeEventListener("pointerup", resetSuppress, true);
      doc.removeEventListener("pointercancel", resetSuppress, true);
      doc.removeEventListener("keydown", resetSuppress, true);
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      win.removeEventListener("blur", onWindowBlur);
      win.removeEventListener("focus", onWindowFocus);
    },
  };
}
