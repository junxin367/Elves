// 按 6072e9be6 恢复（LP-0487）：旧位置 assets/harness/features/composer/composer.js:180-308（C10-0239~C10-0246）
// 手机端/窄视口（<= 760px）主会话正文滚动渐进折叠输入区、点击/聚焦展开并主动聚焦编辑框、
// 跨 760px 切回桌面恢复展开并联动 recheckFollowAtBottom，支持独立手势挂载与外置统一手势管线。

import { canNestedVerticalScrollConsume } from "../../engines/virtual/scrollAnchor";
import { taskPlanScrollHandled } from "./taskPlanScroll";

// 仅拦截真正打开的浮层/弹框列表，排除常驻侧栏「最近会话列表」自带的裸 [role="listbox"]（fix4 G1-D：LP-0487 / LP-0523 / LP-0824）。
export const MOBILE_COMPOSER_POPUP_SELECTOR =
  '.composer-popover, .elves-menu-popup, [role="menu"], [data-base-ui-portal] [role="listbox"], #model-settings, .model-settings, .ui-popup, [data-role="slash-menu"], [data-role="mention-menu"], [data-role="skill-menu"], dialog[open], .workspace.sidebar-open';

export interface MobileComposerCollapseGuardInput {
  readonly hasThread: boolean;
  readonly creating: boolean;
  readonly editingMessage: boolean;
  readonly editingQueued: boolean;
  readonly compactForDock: boolean;
  readonly dockEl?: { readonly contains?: (node: Node | null) => boolean } | null;
  readonly doc?: {
    readonly activeElement?: unknown;
    readonly querySelector?: (selector: string) => unknown;
  } | null;
}

export function canMobileComposerCollapseNow(input: MobileComposerCollapseGuardInput): boolean {
  if (!input.hasThread || input.creating || input.editingMessage || input.editingQueued || input.compactForDock) {
    return false;
  }
  const doc = input.doc !== undefined ? input.doc : typeof document !== "undefined" ? document : null;
  if (!doc) return true;
  const active = doc.activeElement as (Node & { readonly closest?: (selector: string) => unknown }) | null | undefined;
  if (input.dockEl && active && input.dockEl.contains?.(active) && active.closest?.('.prompt-editor, textarea, [contenteditable="true"]')) {
    return false;
  }
  if (doc.querySelector?.(MOBILE_COMPOSER_POPUP_SELECTOR)) {
    return false;
  }
  return true;
}

export interface ComposerRevealStyleTarget {
  readonly style?: {
    pointerEvents?: string;
    setProperty?: (name: string, value: string) => void;
    removeProperty?: (name: string) => void;
  } | null;
}

export function applyMobileComposerRevealStyle(
  inputEl: ComposerRevealStyleTarget | null | undefined,
  formEl: ComposerRevealStyleTarget | null | undefined,
  reveal: number,
): void {
  const safeReveal = Number.isFinite(reveal) ? reveal : 1;
  const clamped = Math.max(0, Math.min(1, safeReveal));
  if (inputEl?.style) {
    if (clamped === 1) inputEl.style.removeProperty?.("--composer-rows");
    else inputEl.style.setProperty?.("--composer-rows", `${clamped}fr`);
    inputEl.style.setProperty?.("--composer-reveal", String(clamped));
    inputEl.style.pointerEvents = clamped === 0 ? "none" : "";
  }
  if (formEl?.style) {
    formEl.style.setProperty?.("--composer-toolbar-gap", `${Math.round(6 * clamped)}px`);
  }
}

export interface EventTargetLike {
  readonly addEventListener: (type: string, listener: (event: any) => void, options?: AddEventListenerOptions | boolean) => void;
  readonly removeEventListener: (type: string, listener: (event: any) => void, options?: EventListenerOptions | boolean) => void;
}

export interface MessagesScrollTargetLike extends EventTargetLike {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
}

export interface FormScrollTargetLike extends EventTargetLike, ComposerRevealStyleTarget {
  readonly classList?: { readonly contains?: (token: string) => boolean };
}

export interface InputScrollTargetLike extends ComposerRevealStyleTarget {
  readonly firstElementChild?: { readonly scrollHeight?: number } | null;
}

export interface MediaQueryLike extends EventTargetLike {
  readonly matches: boolean;
}

export interface MountMobileComposerScrollOptions {
  readonly messages: MessagesScrollTargetLike | null | undefined;
  readonly form: FormScrollTargetLike | null | undefined;
  readonly input: InputScrollTargetLike | null | undefined;
  readonly mediaQuery?: MediaQueryLike | null;
  readonly externalGestureDriver?: boolean;
  readonly canCollapseNow?: () => boolean;
  readonly onSetFollowMessages?: (follow: boolean) => void;
  readonly onRecheckFollowAtBottom?: () => void;
  readonly onFocusPrompt?: () => void;
  readonly onResizeEditor?: () => void;
  readonly onCollapsedChange?: (collapsed: boolean) => void;
}

export interface MobileComposerScrollHandle {
  readonly expand: (options?: { readonly recheckFollow?: boolean }) => boolean;
  readonly scrollConversation: (delta: number, options?: { readonly recheckFollow?: boolean }) => { readonly expandedNow: boolean };
  readonly getReveal: () => number;
  readonly collapsed: boolean;
  readonly dispose: () => void;
}

// 按 6072e9be6 恢复（LP-0487）：旧位置 assets/harness/features/composer/composer.js:180-308
// 完整还原 messages（wheel/touchstart/touchmove/touchend/touchcancel）、form（focusin/click）与 mediaQuery（change）8 类事件绑定。
export function mountMobileComposerScroll(options: MountMobileComposerScrollOptions): MobileComposerScrollHandle {
  const {
    messages,
    form,
    input,
    externalGestureDriver = false,
    canCollapseNow = () => true,
    onSetFollowMessages,
    onRecheckFollowAtBottom,
    onFocusPrompt,
    onResizeEditor,
    onCollapsedChange,
  } = options;
  if (!form || !input || !messages) {
    return {
      expand: () => false,
      scrollConversation: () => ({ expandedNow: false }),
      getReveal: () => 1,
      get collapsed() {
        return false;
      },
      dispose: () => {},
    };
  }
  const mobile: MediaQueryLike | null =
    options.mediaQuery !== undefined
      ? options.mediaQuery
      : typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? (window.matchMedia("(max-width: 760px)") as unknown as MediaQueryLike)
        : null;

  let reveal = 1;
  let lastCollapsed = false;
  let touch: { x: number; y: number } | null = null;

  const isMobileNow = () => mobile?.matches === true;

  const setReveal = (value: number, { recheckFollow = true }: { readonly recheckFollow?: boolean } = {}): boolean => {
    // reveal 仅在移动端（<= 760px）才会折叠为 < 1；跨越 760px 切回桌面端触发 onMediaChange 时
    // mobile.matches 已为 false，因此必须按 reveal < 1 判定原折叠态，确保底部会话同步恢复贴底跟随。（LP-0487 按 6072e9be6 恢复）
    const wasCollapsed = reveal < 1;
    const safeValue = Number.isFinite(value) ? value : 1;
    reveal = Math.max(0, Math.min(1, safeValue));
    applyMobileComposerRevealStyle(input, form, reveal);
    const nextCollapsed = isMobileNow() && reveal < 1;
    if (nextCollapsed !== lastCollapsed) {
      lastCollapsed = nextCollapsed;
      onCollapsedChange?.(nextCollapsed);
    }
    const expandedNow = wasCollapsed && reveal === 1;
    // 输入区从折叠态恢复完全展开（reveal: <1 -> 1）时通知主会话面板复核是否已处于底部并恢复贴底跟随；
    // 由统一手势管线驱动或切会话/显式回底时传 recheckFollow: false，由调用方按单一顺序处理。
    if (recheckFollow && expandedNow) {
      onRecheckFollowAtBottom?.();
    }
    return expandedNow;
  };

  const expand = (expandOptions?: { readonly recheckFollow?: boolean }) => setReveal(1, expandOptions);

  const scroll = (delta: number, target: EventTarget | null, { recheckFollow = true }: { readonly recheckFollow?: boolean } = {}) => {
    if (!isMobileNow() || !Number.isFinite(delta) || delta === 0 || form.classList?.contains?.("is-compact-for-approval") || !canCollapseNow()) {
      return { expandedNow: false };
    }
    if (typeof HTMLElement === "function" && messages instanceof HTMLElement && canNestedVerticalScrollConsume(target, messages, delta)) {
      return { expandedNow: false };
    }
    if (delta < 0) {
      if (messages.scrollTop <= 0 || messages.scrollHeight <= messages.clientHeight + 1) {
        return { expandedNow: false };
      }
      if (!externalGestureDriver) {
        onSetFollowMessages?.(false);
      }
    }
    const childHeight = input.firstElementChild?.scrollHeight ?? 80;
    const distance = Math.max(160, (Number.isFinite(childHeight) && childHeight > 0 ? childHeight : 80) * 2);
    const expandedNow = setReveal(reveal + delta / distance, { recheckFollow });
    return { expandedNow };
  };

  const onWheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.defaultPrevented || taskPlanScrollHandled(event) || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? messages.clientHeight : 1;
    scroll(event.deltaY * unit, event.target);
  };

  const onTouchStart = (event: TouchEvent) => {
    touch = event.touches?.length === 1 ? { x: event.touches[0]!.clientX, y: event.touches[0]!.clientY } : null;
  };

  const onTouchMove = (event: TouchEvent) => {
    const previous = touch;
    onTouchStart(event);
    if (!previous || !touch || event.defaultPrevented || taskPlanScrollHandled(event)) return;
    const delta = previous.y - touch.y;
    if (Math.abs(delta) >= Math.abs(previous.x - touch.x)) {
      scroll(delta, event.target);
    }
  };

  const onTouchEnd = () => {
    touch = null;
  };

  const onFocusIn = () => {
    expand();
  };

  const onFormClick = (event: MouseEvent) => {
    if (reveal < 1 && event.target === form) {
      expand();
      onFocusPrompt?.();
    }
  };

  const onMediaChange = () => {
    touch = null;
    expand();
    onResizeEditor?.();
  };

  if (!externalGestureDriver) {
    messages.addEventListener("wheel", onWheel, { passive: true });
    messages.addEventListener("touchstart", onTouchStart, { passive: true });
    messages.addEventListener("touchmove", onTouchMove, { passive: true });
    messages.addEventListener("touchend", onTouchEnd, { passive: true });
    messages.addEventListener("touchcancel", onTouchEnd, { passive: true });
  }
  form.addEventListener("focusin", onFocusIn);
  form.addEventListener("click", onFormClick);
  mobile?.addEventListener?.("change", onMediaChange);

  return {
    expand,
    scrollConversation: (delta, scrollOptions = { recheckFollow: false }) => scroll(delta, messages as unknown as EventTarget, scrollOptions),
    getReveal: () => reveal,
    get collapsed() {
      return isMobileNow() && reveal < 1;
    },
    dispose() {
      if (!externalGestureDriver) {
        messages.removeEventListener("wheel", onWheel);
        messages.removeEventListener("touchstart", onTouchStart);
        messages.removeEventListener("touchmove", onTouchMove);
        messages.removeEventListener("touchend", onTouchEnd);
        messages.removeEventListener("touchcancel", onTouchEnd);
      }
      form.removeEventListener("focusin", onFocusIn);
      form.removeEventListener("click", onFormClick);
      mobile?.removeEventListener?.("change", onMediaChange);
    },
  };
}
