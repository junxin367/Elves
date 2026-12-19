import type { PromptEditorHandle } from "./PromptComposer";
import type { MountedProseMirrorRuntime, PromptFileMentionHostContext, PromptInputMetaRecord, ProseMirrorPromptController } from "./prosemirrorPromptHelpers";

export const lastInputMetaByElement = new WeakMap<HTMLElement, PromptInputMetaRecord>();
export const mountedRuntimeByElement = new WeakMap<HTMLElement, MountedProseMirrorRuntime>();
export const mountedRuntimeByHandle = new WeakMap<PromptEditorHandle, MountedProseMirrorRuntime>();
export const pasteHandlerByElement = new WeakMap<HTMLElement, (event: ClipboardEvent) => boolean>();
export const fileMentionHostByElement = new WeakMap<HTMLElement, PromptFileMentionHostContext>();
export const canInsertFileMentionByHandle = new WeakMap<PromptEditorHandle, () => boolean>();
export const pendingFocusEndByHandle = new WeakSet<PromptEditorHandle>();

const promptEndFocusSyncListeners = new Set<() => void>();

/** 按 6072e9be6 恢复（LP-0575）：编辑器解禁或异步挂载就绪后通知延迟聚焦控制器执行单次同步。 */
export function registerPromptEndFocusSyncListener(listener: () => void): () => void {
  promptEndFocusSyncListeners.add(listener);
  return () => {
    promptEndFocusSyncListeners.delete(listener);
  };
}

export function notifyPromptEndFocusSync(): void {
  for (const listener of [...promptEndFocusSyncListeners]) {
    listener();
  }
}

export interface AutoFocusEnvOptions {
  readonly isAndroidContainer?: boolean;
  readonly isDesktopClient?: boolean;
  readonly matchMedia?: ((query: string) => { readonly matches: boolean } | null | undefined) | null;
}

/**
 * 用户要求切换会话时即使编辑区无内容也将光标焦点放入编辑区；
 * 遵循项目跨端焦点规范：PC 端（Elves 客户端与 PC 网页含窄窗）自动聚焦，Android App 与纯触屏移动网页不因空输入框自动唤起软键盘；
 * 右侧同文档侧边会话面板拥有独立的编辑器实例与焦点调度，此处只控制主会话编辑区。（LP-0575 按 6072e9be6 恢复）
 */
export function shouldAutoFocusEmptyPrompt(options: AutoFocusEnvOptions = {}): boolean {
  if (options.isAndroidContainer === true) return false;
  if (options.isDesktopClient === true) return true;
  const mm = options.matchMedia !== undefined ? options.matchMedia : typeof matchMedia === "function" ? matchMedia : null;
  if (typeof mm !== "function") return true;
  return !mm("(hover: none) and (pointer: coarse)")?.matches;
}

export function canAutoFocusPrompt(
  content: { readonly text?: string; readonly hasInlineTokens?: boolean } | null | undefined,
  options: AutoFocusEnvOptions & { readonly allowEmpty?: boolean } = {},
): boolean {
  const hasContent = Boolean(content && ((typeof content.text === "string" && content.text.length > 0) || content.hasInlineTokens === true));
  return hasContent || (options.allowEmpty === true && shouldAutoFocusEmptyPrompt(options));
}

/**
 * 用户要求切换会话后有内容从末尾续写、无内容在 PC 端也将光标放入编辑区；数值末尾还须越过尾部 Skill/目标/定时标签，不改写草稿。（LP-0575 按 6072e9be6 恢复）
 */
export function focusPromptEditorAtEnd(
  handle: PromptEditorHandle | null | undefined,
  options: { readonly element?: HTMLElement | null; readonly preventScroll?: boolean; readonly followEnd?: boolean } = {},
): boolean {
  const runtime = handle ? mountedRuntimeByHandle.get(handle) : null;
  if (runtime && !runtime.isDestroyed()) {
    const controller = runtime.getController();
    const pmModule = runtime.getModule();
    if (controller && pmModule && !controller.view.isDestroyed) {
      const view = controller.view;
      const pmDoc = view.state.doc as { readonly content?: { readonly size?: number } };
      const extracted = typeof pmModule.extractStateFromDoc === "function" ? pmModule.extractStateFromDoc(pmDoc) : null;
      const plainLen = typeof extracted?.text === "string" ? extracted.text.length : 0;
      const docEndPos = typeof pmDoc?.content?.size === "number" ? Math.max(0, pmDoc.content.size - 1) : 1 + plainLen;
      const rawPos = typeof pmModule.plainOffsetToPmPos === "function" ? pmModule.plainOffsetToPmPos(pmDoc, plainLen, true) : docEndPos;
      const targetPos = Math.max(rawPos, docEndPos);
      const clampedPos = typeof pmModule.clampInlinePos === "function" ? pmModule.clampInlinePos(pmDoc, targetPos, 1) : targetPos;
      const selCtor = view.state.selection?.constructor;
      if (typeof selCtor?.create === "function" && view.state.tr && typeof view.dispatch === "function") {
        const nextSel = selCtor.create(pmDoc, clampedPos, clampedPos);
        const tr = view.state.tr.setSelection(nextSel).setMeta("addToHistory", false).setMeta("elvesSyncSource", "silent");
        view.dispatch(tr);
      }
      if (typeof view.focus === "function") view.focus();
      if (options.followEnd !== false) runtime.element.scrollTop = runtime.element.scrollHeight;
      return true;
    }
    if (handle) {
      pendingFocusEndByHandle.add(handle);
      handle.focus?.();
      return true;
    }
  }
  const el = (options.element ?? runtime?.element ?? null) as (HTMLElement & { value?: string; setSelectionRange?: (s: number, e: number) => void }) | null;
  if (el && typeof el.focus === "function") {
    el.focus({ preventScroll: options.preventScroll !== false });
    if (typeof el.value === "string" && typeof el.setSelectionRange === "function") {
      el.setSelectionRange(el.value.length, el.value.length);
    }
    if (options.followEnd !== false) el.scrollTop = el.scrollHeight;
    return true;
  }
  if (handle?.focus) {
    handle.focus();
    return true;
  }
  return false;
}

export interface PromptEndFocusContextSnapshot {
  readonly isConnected: boolean;
  readonly disabled: boolean;
  readonly threadId: string | null;
  readonly selectionVersion: number;
  readonly scope: string;
  readonly pageLeaving: boolean;
  readonly inCompactApproval: boolean;
  readonly inHiddenOrInert: boolean;
  readonly canTakeFocus: boolean;
  readonly text: string;
  readonly hasInlineTokens: boolean;
}

export interface PromptEndFocusController {
  readonly request: () => void;
  readonly sync: () => void;
  readonly cancel: () => void;
}

const PROMPT_END_FOCUS_CANCEL_DOC_EVENTS = ["pointerdown", "keydown", "beforeinput", "compositionstart", "visibilitychange"] as const;

/**
 * 按 6072e9be6 恢复（LP-0575）：旧位置 assets/harness/features/composer/prompt-editor.js:385-442。
 * 管理切换会话后的末尾聚焦请求：加载/禁用期等待解禁，任意用户交互、离开页面、弹窗打开或归属变化立即取消。
 */
export function createPromptEndFocusController(
  params: AutoFocusEnvOptions & {
    readonly doc?: {
      readonly hidden?: boolean;
      readonly hasFocus?: () => boolean;
      readonly querySelector?: (selector: string) => unknown;
      readonly addEventListener: (type: string, listener: () => void, capture?: boolean) => void;
      readonly removeEventListener: (type: string, listener: () => void, capture?: boolean) => void;
    } | null;
    readonly win?: {
      readonly addEventListener: (type: string, listener: () => void) => void;
      readonly removeEventListener: (type: string, listener: () => void) => void;
    } | null;
    readonly getContext: () => PromptEndFocusContextSnapshot | null;
    readonly focusEnd: () => boolean;
  },
): PromptEndFocusController {
  const doc = params.doc !== undefined ? params.doc : typeof document !== "undefined" ? document : null;
  const win = params.win !== undefined ? params.win : typeof window !== "undefined" ? window : null;
  let activeRequest: { readonly threadId: string | null; readonly version: number; readonly scope: string; readonly cancel: () => void } | null = null;

  const cancel = () => {
    activeRequest?.cancel();
  };

  const sync = () => {
    const req = activeRequest;
    if (!req) return;
    const ctx = params.getContext();
    if (
      !ctx ||
      !ctx.isConnected ||
      ctx.threadId !== req.threadId ||
      ctx.selectionVersion !== req.version ||
      ctx.scope !== req.scope ||
      ctx.pageLeaving ||
      doc?.hidden === true ||
      doc?.hasFocus?.() === false ||
      ctx.inCompactApproval ||
      ctx.inHiddenOrInert ||
      Boolean(doc?.querySelector?.("dialog[open]")) ||
      !canAutoFocusPrompt(ctx, {
        allowEmpty: true,
        isAndroidContainer: params.isAndroidContainer,
        isDesktopClient: params.isDesktopClient,
        matchMedia: params.matchMedia,
      })
    ) {
      req.cancel();
      return;
    }
    // 会话加载或队列编辑补全期间输入框短暂 disabled：保留聚焦请求等待解禁，不能提前 cancel 吞掉自动聚焦。（LP-0575 按 6072e9be6 恢复）
    if (ctx.disabled) return;
    if (!ctx.canTakeFocus) {
      req.cancel();
      return;
    }
    if (params.focusEnd()) req.cancel();
  };

  const request = () => {
    activeRequest?.cancel();
    const ctx = params.getContext();
    if (
      !ctx ||
      !ctx.isConnected ||
      !canAutoFocusPrompt(ctx, {
        allowEmpty: true,
        isAndroidContainer: params.isAndroidContainer,
        isDesktopClient: params.isDesktopClient,
        matchMedia: params.matchMedia,
      })
    ) {
      return;
    }
    const handleCancel = () => {
      if (activeRequest === req) activeRequest = null;
      for (const name of PROMPT_END_FOCUS_CANCEL_DOC_EVENTS) doc?.removeEventListener(name, handleCancel, true);
      win?.removeEventListener("blur", handleCancel);
      win?.removeEventListener("pagehide", handleCancel);
    };
    const req = { threadId: ctx.threadId, version: ctx.selectionVersion, scope: ctx.scope, cancel: handleCancel };
    activeRequest = req;
    for (const name of PROMPT_END_FOCUS_CANCEL_DOC_EVENTS) doc?.addEventListener(name, handleCancel, true);
    win?.addEventListener("blur", handleCancel);
    win?.addEventListener("pagehide", handleCancel);
    sync();
  };

  return { request, sync, cancel };
}

/**
 * 按 6072e9be6 恢复（LP-0475）：旧位置 assets/harness/features/composer/composer-quotes-mentions.js:187-254。
 * 绑定输入区实时上下文（是否存在活动会话/新建态、项目 ID、审批紧凑态展开、关闭 @ 菜单与用户错误通知），供 insertFileMention 复用。
 */
export function registerPromptFileMentionHostContext(element: HTMLElement | null, context: PromptFileMentionHostContext): () => void {
  if (!element) return () => {};
  fileMentionHostByElement.set(element, context);
  return () => {
    if (fileMentionHostByElement.get(element) === context) {
      fileMentionHostByElement.delete(element);
    }
  };
}

/**
 * 按 6072e9be6 恢复（LP-0475）：旧位置 assets/harness/features/composer/composer-quotes-mentions.js:187-189。
 */
export function canInsertFileMention(handle: PromptEditorHandle | null | undefined): boolean {
  if (!handle) return false;
  const check = canInsertFileMentionByHandle.get(handle);
  return typeof check === "function" ? check() : false;
}

/**
 * 按 6072e9be6 恢复（LP-0218）：旧位置 assets/harness/features/composer/composer-editor-bindings.js:142-220。
 * 在 ProseMirror 宿主元素上注册 paste 处理器，使 handleDOMEvents.paste 先于默认纯文本粘贴执行 Codex Skill / 行内芯片与附件粘贴链路。
 */
export function registerProseMirrorPasteHandler(element: HTMLElement | null, handler: (event: ClipboardEvent) => boolean): () => void {
  if (!element) return () => {};
  pasteHandlerByElement.set(element, handler);
  return () => {
    if (pasteHandlerByElement.get(element) === handler) {
      pasteHandlerByElement.delete(element);
    }
  };
}

/** 读取并消费最近一次 ProseMirror 文档变更的输入来源与末尾光标状态（LP-0471 / LP-0506 按 6072e9be6 恢复）。 */
export function consumePromptInputMeta(element: HTMLElement | null): PromptInputMetaRecord | null {
  if (!element) return null;
  const meta = lastInputMetaByElement.get(element) ?? null;
  if (meta) lastInputMetaByElement.delete(element);
  return meta;
}

/** 读取指定宿主元素上已挂载的 ProseMirror 模块与控制器，供行内粘贴直接走原生 AST 事务（LP-0471）。 */
export function getMountedProseMirrorRuntime(element: HTMLElement | null): MountedProseMirrorRuntime | null {
  if (!element) return null;
  return mountedRuntimeByElement.get(element) ?? null;
}

/**
 * 用户要求（2026-12-09）：通过左下角「+」菜单点击「目标」后光标必须落在「目标」标签之后（与 `/` 路径一致）。（LP-0506 按 6072e9be6 恢复）
 * 旧位置：assets/harness/features/composer/prompt-editor.js:320-344。
 * 失焦期间改写文档插入 goalBadge 后重新投影选区到目标标签之后，并在非输入法组合期间按焦点/回焦意图显式调用 view.focus() 强制同步 DOM 选区。
 */
export function syncPromptSelectionAfterGoalBadge(
  handle: PromptEditorHandle | null | undefined,
  options: { readonly plainOffset?: number; readonly forceFocus?: boolean } = {},
): boolean {
  if (!handle) return false;
  const runtime = mountedRuntimeByHandle.get(handle);
  if (!runtime || runtime.isDestroyed()) return false;
  const controller = runtime.getController();
  const pmModule = runtime.getModule();
  if (!controller || !pmModule || controller.view.isDestroyed) return false;

  const view = controller.view;
  const pmDoc = view.state.doc;
  const targetOffset = Math.max(0, Math.floor(options.plainOffset ?? 0));
  const rawPos = typeof pmModule.plainOffsetToPmPos === "function" ? pmModule.plainOffsetToPmPos(pmDoc, targetOffset, true) : 1 + targetOffset;
  const clampedPos = typeof pmModule.clampInlinePos === "function" ? pmModule.clampInlinePos(pmDoc, rawPos, 1) : rawPos;

  const selCtor = view.state.selection?.constructor;
  if (typeof selCtor?.create === "function" && view.state.tr && typeof view.dispatch === "function") {
    const nextSel = selCtor.create(pmDoc, clampedPos, clampedPos);
    const tr = view.state.tr.setSelection(nextSel).setMeta("addToHistory", false).setMeta("elvesSyncSource", "silent");
    view.dispatch(tr);
  }

  const composing = Boolean(controller.isComposing?.() || view.composing);
  const shouldSyncFocus = !composing && (Boolean(options.forceFocus) || (typeof view.hasFocus === "function" && view.hasFocus()));
  if (shouldSyncFocus && typeof view.focus === "function") {
    view.focus();
  }
  return true;
}

export function authorizePromptElementFocus(
  element: HTMLElement,
  controller: ProseMirrorPromptController | null,
  isDestroyed: () => boolean,
  markPendingFocus: () => void,
): void {
  const ts = Date.now();
  (element as HTMLElement & { _authorizedEditFocusAt?: number })._authorizedEditFocusAt = ts;
  const editable =
    typeof element.querySelector === "function"
      ? (element.querySelector('[contenteditable="true"]') as (HTMLElement & { _authorizedEditFocusAt?: number }) | null)
      : null;
  if (editable) editable._authorizedEditFocusAt = ts;
  if (controller) {
    if (!controller.view.isDestroyed) {
      controller.view.focus();
    }
  } else if (!isDestroyed()) {
    markPendingFocus();
  }
}
