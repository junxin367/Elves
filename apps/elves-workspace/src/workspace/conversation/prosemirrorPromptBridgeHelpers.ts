import { isDesktopUiSurface } from "../../../../../packages/elves-ui/src/lib/deviceSurface";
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
  readonly viewportWidth?: number | null;
  readonly userAgent?: string;
  readonly userAgentDataMobile?: boolean | null;
  readonly matchMedia?: ((query: string) => { readonly matches: boolean } | null | undefined) | null;
}

/**
 * 用户要求切换会话时即使编辑区无内容也将光标焦点放入编辑区；
 * 遵循项目跨端焦点规范（UI-045 单一真源收口）：PC 端（Elves 客户端与宽屏 PC 网页）自动聚焦，Android App 与移动端表面不因空输入框自动唤起软键盘；
 * 右侧同文档侧边会话面板拥有独立的编辑器实例与焦点调度，此处只控制主会话编辑区。（LP-0575 按 6072e9be6 恢复）
 */
export function shouldAutoFocusEmptyPrompt(options: AutoFocusEnvOptions = {}): boolean {
  if (options.isAndroidContainer === true) return false;
  if (options.isDesktopClient === true) return true;
  return isDesktopUiSurface({
    isAndroidContainer: options.isAndroidContainer,
    isDesktopClient: options.isDesktopClient,
    ...(options.viewportWidth !== undefined ? { viewportWidth: options.viewportWidth } : {}),
    ...(options.userAgent !== undefined ? { userAgent: options.userAgent } : {}),
    ...(options.userAgentDataMobile !== undefined ? { userAgentDataMobile: options.userAgentDataMobile } : {}),
  });
}

export function canAutoFocusPrompt(
  content: { readonly text?: string; readonly hasInlineTokens?: boolean } | null | undefined,
  options: AutoFocusEnvOptions & { readonly allowEmpty?: boolean } = {},
): boolean {
  const hasContent = Boolean(content && ((typeof content.text === "string" && content.text.length > 0) || content.hasInlineTokens === true));
  return hasContent || (options.allowEmpty === true && shouldAutoFocusEmptyPrompt(options));
}

/**
 * 用户要求手机版打开侧边会话时焦点不要在编辑区内：
 * 手机整页侧边会话与主会话共用同一主面板编辑区 DOM，切入侧边会话时若编辑区仍残留焦点则主动失焦，焦点在其他控件时不干扰。
 */
export function blurPromptEditorIfFocused(
  handle: Pick<PromptEditorHandle, "blur"> | null | undefined,
  options: {
    readonly doc?: {
      readonly activeElement?: unknown;
      readonly querySelector?: (selector: string) => { readonly contains?: (node: unknown) => boolean } | null;
    } | null;
    readonly promptElement?: { readonly contains?: (node: unknown) => boolean; readonly blur?: () => void } | null;
  } = {},
): boolean {
  const doc = options.doc !== undefined ? options.doc : typeof document !== "undefined" ? document : null;
  const activeEl = (doc?.activeElement ?? null) as { readonly blur?: () => void; readonly closest?: (selector: string) => unknown } | null;
  const promptEl =
    options.promptElement !== undefined
      ? options.promptElement
      : (doc?.querySelector?.("#prompt, .prompt-editor") as { readonly contains?: (node: unknown) => boolean; readonly blur?: () => void } | null);
  const focusedInsidePrompt = Boolean(
    activeEl &&
      (activeEl === promptEl ||
        (typeof promptEl?.contains === "function" && promptEl.contains(activeEl)) ||
        (typeof activeEl.closest === "function" && activeEl.closest("#prompt, .prompt-editor"))),
  );
  if (!focusedInsidePrompt) return false;
  handle?.blur?.();
  activeEl?.blur?.();
  return true;
}

/** 审批/问答紧凑态下判断当前聚焦是否属于用户主动授权或键盘导航（LP-0241 按 6072e9be6 恢复；下沉至无 UI 依赖层以供桥接与组件共用）。 */
export function isUserInitiatedCompactFocus(params: {
  readonly nowMs?: number;
  readonly recentFormPointerAt?: number;
  readonly authorizedEditFocusAt?: number;
  readonly inputModality?: string | null;
}): boolean {
  const now = params.nowMs ?? Date.now();
  return now - (params.recentFormPointerAt ?? 0) <= 250 || now - (params.authorizedEditFocusAt ?? 0) <= 250 || params.inputModality === "keyboard";
}

/**
 * 判断 ProseMirror 宿主是否处于审批/问答紧凑态且未获用户主动授权聚焦。
 * 用户要求（2026-12-23）：防止异步挂载兑现 pendingFocus 或程序性 handle.focus() 绕过紧凑态守卫先拉起软键盘再被 blurPromptForApproval 踢收，引发闪烁。
 */
export function isBlockedByCompactApproval(
  element:
    | {
        readonly closest?: (selector: string) => unknown;
        readonly querySelector?: (selector: string) => unknown;
        readonly _authorizedEditFocusAt?: number;
      }
    | null
    | undefined,
  options: {
    readonly nowMs?: number;
    readonly doc?: { readonly documentElement?: { readonly dataset?: { readonly inputModality?: string } } } | null;
  } = {},
): boolean {
  if (!element || typeof element.closest !== "function" || !element.closest(".composer.is-compact-for-approval")) {
    return false;
  }
  const doc = options.doc !== undefined ? options.doc : typeof document !== "undefined" ? document : null;
  const innerEl =
    typeof element.querySelector === "function"
      ? (element.querySelector('[contenteditable="true"]') as { readonly _authorizedEditFocusAt?: number } | null)
      : null;
  const authorizedEditFocusAt = Math.max(element._authorizedEditFocusAt ?? 0, innerEl?._authorizedEditFocusAt ?? 0);
  return !isUserInitiatedCompactFocus({
    nowMs: options.nowMs,
    authorizedEditFocusAt,
    inputModality: doc?.documentElement?.dataset?.inputModality ?? null,
  });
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
        viewportWidth: params.viewportWidth,
        userAgent: params.userAgent,
        userAgentDataMobile: params.userAgentDataMobile,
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
        viewportWidth: params.viewportWidth,
        userAgent: params.userAgent,
        userAgentDataMobile: params.userAgentDataMobile,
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

/** 只读查看最近一次 ProseMirror 文档变更元数据（不删除记录，保留供后续 consumePromptInputMeta 消费）。 */
export function peekPromptInputMeta(element: HTMLElement | null): PromptInputMetaRecord | null {
  if (!element) return null;
  return lastInputMetaByElement.get(element) ?? null;
}

/** 标记当前 ProseMirror 输入事务已在同步输入栈内完成首帧高度测量，避免 React 提交阶段重复回流。 */
export function markPromptInputMetaHeightSynced(element: HTMLElement | null, syncedText: string): void {
  if (!element) return;
  const meta = lastInputMetaByElement.get(element);
  if (meta) {
    lastInputMetaByElement.set(element, { ...meta, heightSyncedText: syncedText });
  }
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

export interface ScheduledPromptSpacingInput {
  readonly text: string;
  readonly skills?: readonly { readonly _offset?: number }[];
  readonly fileMentions?: readonly { readonly _offset?: number }[];
  readonly inlineQuotes?: readonly { readonly _offset?: number }[];
  readonly goalMode?: boolean;
  readonly hasGoal?: boolean;
}

/**
 * 判断定时发送标签确认后是否需要前置补 1 个实际空格（对齐 6072e9be6 prompt-editor.js:538-567）。
 * 仅在非目标态下：若开头不是空格，或任意行内 Skill/文件提及/短引用位于 offset 0，则返回 1。
 */
export function computeScheduledPromptSpaceShift(draft: ScheduledPromptSpacingInput, scheduledAtMs: number | null | undefined): 0 | 1 {
  const validScheduled = typeof scheduledAtMs === "number" && Number.isFinite(scheduledAtMs) && scheduledAtMs > 0;
  if (!validScheduled || draft.goalMode || draft.hasGoal) return 0;
  const text = draft.text || "";
  const hasLeadingToken =
    (draft.skills ?? []).some(item => (item._offset ?? 0) === 0) ||
    (draft.fileMentions ?? []).some(item => (item._offset ?? 0) === 0) ||
    (draft.inlineQuotes ?? []).some(item => (item._offset ?? 0) === 0);
  if (text.startsWith(" ") && !hasLeadingToken) return 0;
  return 1;
}

/**
 * 确认设置定时发送时间时应用基线前置空格规则并同步后移芯片偏移，同时清空目标模式互斥标记（对齐 6072e9be6）。
 */
export function applyScheduledPromptSpacing<
  T extends {
    readonly text: string;
    readonly skills: readonly { readonly _offset?: number }[];
    readonly fileMentions: readonly { readonly _offset?: number }[];
    readonly inlineQuotes: readonly { readonly _offset?: number }[];
    readonly goalMode?: boolean;
    readonly scheduledAtMs: number | null;
    readonly compactMode?: boolean;
  },
>(draft: T, scheduledAtMs: number | null): { readonly draft: T; readonly shift: 0 | 1 } {
  const validScheduled = typeof scheduledAtMs === "number" && Number.isFinite(scheduledAtMs) && scheduledAtMs > 0 ? scheduledAtMs : null;
  if (validScheduled === null) {
    return {
      draft: {
        ...draft,
        scheduledAtMs: null,
        ...("compactMode" in draft ? { compactMode: false } : {}),
      },
      shift: 0,
    };
  }
  const shift = computeScheduledPromptSpaceShift({ ...draft, goalMode: false }, validScheduled);
  if (shift === 0) {
    return { draft: { ...draft, goalMode: false, scheduledAtMs: validScheduled }, shift: 0 };
  }
  return {
    draft: {
      ...draft,
      goalMode: false,
      scheduledAtMs: validScheduled,
      text: ` ${draft.text}`,
      skills: draft.skills.map(item => ({ ...item, _offset: (item._offset ?? 0) + 1 })),
      fileMentions: draft.fileMentions.map(item => ({ ...item, _offset: (item._offset ?? 0) + 1 })),
      inlineQuotes: draft.inlineQuotes.map(item => ({ ...item, _offset: (item._offset ?? 0) + 1 })),
    },
    shift: 1,
  };
}

/**
 * 决定定时发送弹窗关闭后的 Base UI finalFocus 目标（对齐 6072e9be6 scheduled-message.js:255-278 & session-aux-controller.js:210-219）。
 * 确认保存返回 false（交由 user-edit 回焦门面展开审批紧凑态并还原选区）；取消关闭仅在非紧凑态且触发源仍连接且非编辑器时回焦触发源。
 */
export function resolveScheduledDialogFinalFocus<T extends { readonly isConnected?: boolean }>(params: {
  readonly confirmed: boolean;
  readonly trigger: T | null | undefined;
  readonly editorEl: unknown;
  readonly inCompactApproval: boolean;
}): T | false {
  if (params.confirmed) return false;
  if (params.trigger?.isConnected && params.trigger !== params.editorEl && !params.inCompactApproval) {
    return params.trigger;
  }
  return false;
}

/**
 * 用户要求（2026-12-09）：通过左下角「+」菜单点击「目标」后光标必须落在「目标」标签之后（与 `/` 路径一致）。（LP-0506 按 6072e9be6 恢复）
 * 旧位置：assets/harness/features/composer/prompt-editor.js:320-344。
 * 失焦期间改写文档插入 goalBadge / scheduledBadge 后重新投影选区（支持折叠光标与选区范围），
 * 并在非输入法组合期间按焦点/回焦意图显式调用 view.focus() 强制同步 DOM 选区。
 */
export function syncPromptSelectionAfterGoalBadge(
  handle: PromptEditorHandle | null | undefined,
  options: { readonly plainOffset?: number; readonly endOffset?: number; readonly forceFocus?: boolean } = {},
): boolean {
  if (!handle) return false;
  const runtime = mountedRuntimeByHandle.get(handle);
  if (!runtime || runtime.isDestroyed()) return false;
  const controller = runtime.getController();
  const pmModule = runtime.getModule();
  if (!controller || !pmModule || controller.view.isDestroyed) return false;

  const view = controller.view;
  const pmDoc = view.state.doc;
  const startOffset = Math.max(0, Math.floor(options.plainOffset ?? 0));
  const endOffset = options.endOffset !== undefined ? Math.max(startOffset, Math.floor(options.endOffset)) : startOffset;
  const rawFrom = typeof pmModule.plainOffsetToPmPos === "function" ? pmModule.plainOffsetToPmPos(pmDoc, startOffset, true) : 1 + startOffset;
  const rawTo =
    endOffset === startOffset
      ? rawFrom
      : typeof pmModule.plainOffsetToPmPos === "function"
        ? pmModule.plainOffsetToPmPos(pmDoc, endOffset, true)
        : 1 + endOffset;
  const lo = Math.min(rawFrom, rawTo);
  const hi = Math.max(rawFrom, rawTo);
  const clampedFrom = typeof pmModule.clampInlinePos === "function" ? pmModule.clampInlinePos(pmDoc, lo, 1) : lo;
  const clampedTo =
    lo === hi ? clampedFrom : Math.max(clampedFrom, typeof pmModule.clampInlinePos === "function" ? pmModule.clampInlinePos(pmDoc, hi, -1) : hi);

  const selCtor = view.state.selection?.constructor;
  if (typeof selCtor?.create === "function" && view.state.tr && typeof view.dispatch === "function") {
    const nextSel = selCtor.create(pmDoc, clampedFrom, clampedTo);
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
