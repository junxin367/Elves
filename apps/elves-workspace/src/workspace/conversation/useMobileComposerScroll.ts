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
  readonly dataset?: Record<string, string | undefined>;
  readonly style?: {
    pointerEvents?: string;
    setProperty?: (name: string, value: string) => void;
    removeProperty?: (name: string) => void;
    getPropertyValue?: (name: string) => string;
  } | null;
  readonly firstElementChild?: {
    readonly offsetHeight?: number;
    readonly scrollHeight?: number;
  } | null;
  readonly offsetHeight?: number;
  readonly querySelector?: (selector: string) => {
    readonly offsetHeight?: number;
    readonly scrollHeight?: number;
    readonly style?: { readonly height?: string };
  } | null;
  readonly getBoundingClientRect?: () => { readonly height: number };
  readonly setAttribute?: (name: string, value: string) => void;
  readonly removeAttribute?: (name: string) => void;
  readonly getAttribute?: (name: string) => string | null;
  readonly addEventListener?: EventTargetLike["addEventListener"];
  readonly removeEventListener?: EventTargetLike["removeEventListener"];
}

export interface ApplyMobileComposerRevealOptions {
  readonly animated?: boolean;
  readonly contentHeightPx?: number;
}

interface ComposerRevealAnimState {
  timer: ReturnType<typeof setTimeout> | null;
  onEnd: ((event: any) => void) | null;
  lastReveal: number;
  animating: boolean;
}

const MOBILE_COMPOSER_EXPAND_TIMEOUT_MS = 220;
const revealAnimStateByInput = new WeakMap<object, ComposerRevealAnimState>();

function setComposerAnimatingAttr(target: ComposerRevealStyleTarget | null | undefined, active: boolean): void {
  if (!target) return;
  if (active) {
    if (typeof target.setAttribute === "function") {
      target.setAttribute("data-composer-animating", "true");
    } else if (target.dataset) {
      target.dataset.composerAnimating = "true";
    }
    return;
  }
  if (typeof target.removeAttribute === "function") {
    target.removeAttribute("data-composer-animating");
  } else if (target.dataset) {
    delete target.dataset.composerAnimating;
  }
}

function clearComposerRevealAnimation(
  inputEl: ComposerRevealStyleTarget | null | undefined,
  formEl: ComposerRevealStyleTarget | null | undefined,
): ComposerRevealAnimState | null {
  if (!inputEl || typeof inputEl !== "object") return null;
  let state = revealAnimStateByInput.get(inputEl);
  if (!state) {
    state = { timer: null, onEnd: null, lastReveal: 1, animating: false };
    revealAnimStateByInput.set(inputEl, state);
  }
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  if (state.onEnd && typeof inputEl.removeEventListener === "function") {
    inputEl.removeEventListener("transitionend", state.onEnd);
  }
  state.onEnd = null;
  if (state.animating) {
    state.animating = false;
    setComposerAnimatingAttr(inputEl, false);
    setComposerAnimatingAttr(formEl, false);
  }
  return state;
}

function isReducedMotionPreferred(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * 解析 `.composer-input` 展开态的真实像素高度：
 * - 优先读取内层 `.prompt-editor` 的实际盒高度 `offsetHeight`（或内联 `style.height`，默认 80px、多行封顶 180px），
 *   即使外层 `.composer-input` 正处于折叠态（0px）也不受影响，且不会因超长可滚草稿的 `scrollHeight`（> 180px）虚增折叠行程；
 * - 无真实布局的单测节点回退读取 `firstElementChild.offsetHeight` / `scrollHeight`。
 */
export function resolveComposerInputNaturalHeight(inputEl: ComposerRevealStyleTarget | null | undefined, explicitHeightPx?: number): number {
  if (typeof explicitHeightPx === "number" && Number.isFinite(explicitHeightPx) && explicitHeightPx > 0) {
    return explicitHeightPx;
  }
  if (!inputEl) return 0;
  const editor = typeof inputEl.querySelector === "function" ? inputEl.querySelector('.prompt-editor, [data-role="prompt-textarea"]') : null;
  if (editor) {
    if (typeof editor.offsetHeight === "number" && Number.isFinite(editor.offsetHeight) && editor.offsetHeight > 0) {
      return editor.offsetHeight;
    }
    const inlinePx = parseFloat(editor.style?.height ?? "");
    if (Number.isFinite(inlinePx) && inlinePx > 0) {
      return inlinePx;
    }
    if (typeof editor.scrollHeight === "number" && Number.isFinite(editor.scrollHeight) && editor.scrollHeight > 0) {
      return editor.scrollHeight;
    }
  }
  const child = inputEl.firstElementChild;
  if (child) {
    if (typeof child.offsetHeight === "number" && Number.isFinite(child.offsetHeight) && child.offsetHeight > 0) {
      return child.offsetHeight;
    }
    if (typeof child.scrollHeight === "number" && Number.isFinite(child.scrollHeight) && child.scrollHeight > 0) {
      return child.scrollHeight;
    }
  }
  return 0;
}

/**
 * 读取自动展开过渡（`data-composer-animating="true"`）中途的实时视觉展开比例：
 * 供手指在 180ms 展开过渡未结束时反向按住滑动无缝接管当前像素位置（DESIGN.md 第 99.6 条），消除打断跳变。
 */
export function readLiveMobileComposerReveal(inputEl: ComposerRevealStyleTarget | null | undefined): number | null {
  if (!inputEl || typeof inputEl !== "object") return null;
  const state = revealAnimStateByInput.get(inputEl);
  const isAnimating =
    state?.animating === true ||
    (typeof inputEl.getAttribute === "function" ? inputEl.getAttribute("data-composer-animating") === "true" : inputEl.dataset?.composerAnimating === "true");
  if (!isAnimating || typeof inputEl.getBoundingClientRect !== "function") return null;
  const naturalH = resolveComposerInputNaturalHeight(inputEl);
  if (!(naturalH > 0)) return null;
  const liveH = inputEl.getBoundingClientRect().height;
  if (!Number.isFinite(liveH)) return null;
  return Math.max(0, Math.min(1, liveH / naturalH));
}

function roundCssPx(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * 用户要求（2026-12-24）：修复手机端上下滑动会话（尤其滑到露出最后一段内容）时编辑框先塌缩回 0px 再重新放大的重复跳动，并保持高度调整线性跟手：
 * 1. 折叠期以真实像素轨道 `${naturalH * clamped}px` 驱动 `--composer-rows`，消除 Blink 对不定高 Grid `<flex>` (`0.5fr`) 将内层裁切为 `H * reveal²` 的二次方畸变；
 * 2. 跟手期全程关闭 CSS transition，推满 `clamped === 1` 时同步移除 `--composer-rows` 回落静态 `var(--composer-rows, 1fr)`，彻底消除旧版 `var(--composer-rows, 0fr)` 与 React 异步状态拍差引发的 `75px -> 0px -> 80px` 归零重弹；
 * 3. 自动展开（松手触底补完、点击折叠表单、点击回到底部）先锁存当前真实像素起点 `${startPx}px`，再开启 `data-composer-animating="true"` 同单位平滑过渡至 `${naturalH}px`，结束后无感交回 `1fr`。
 */
export function applyMobileComposerRevealStyle(
  inputEl: ComposerRevealStyleTarget | null | undefined,
  formEl: ComposerRevealStyleTarget | null | undefined,
  reveal: number,
  options: ApplyMobileComposerRevealOptions = {},
): void {
  const safeReveal = Number.isFinite(reveal) ? reveal : 1;
  const clamped = Math.max(0, Math.min(1, safeReveal));
  const prevState = inputEl && typeof inputEl === "object" ? revealAnimStateByInput.get(inputEl) : undefined;
  const prevReveal = prevState ? prevState.lastReveal : 1;
  const naturalH = resolveComposerInputNaturalHeight(inputEl, options.contentHeightPx);
  const canAnimateDom =
    options.animated === true &&
    clamped >= 1 &&
    naturalH > 0 &&
    Boolean(inputEl?.style) &&
    typeof inputEl?.addEventListener === "function" &&
    !isReducedMotionPreferred();

  if (canAnimateDom && inputEl?.style) {
    const measuredRectH = typeof inputEl.getBoundingClientRect === "function" ? inputEl.getBoundingClientRect().height : Number.NaN;
    const startPx = Number.isFinite(measuredRectH)
      ? Math.max(0, Math.min(naturalH, roundCssPx(measuredRectH)))
      : roundCssPx(naturalH * Math.max(0, Math.min(1, prevReveal)));
    const state = clearComposerRevealAnimation(inputEl, formEl);
    if (naturalH - startPx >= 1 && state) {
      inputEl.style.setProperty?.("--composer-rows", `${startPx}px`);
      if (!inputEl.style.getPropertyValue?.("--composer-reveal")) {
        inputEl.style.setProperty?.("--composer-reveal", String(Math.round((startPx / naturalH) * 10000) / 10000));
      }
      void inputEl.offsetHeight;
      state.animating = true;
      state.lastReveal = 1;
      setComposerAnimatingAttr(inputEl, true);
      setComposerAnimatingAttr(formEl, true);
      inputEl.style.setProperty?.("--composer-rows", `${roundCssPx(naturalH)}px`);
      inputEl.style.setProperty?.("--composer-reveal", "1");
      inputEl.style.pointerEvents = "";
      formEl?.style?.setProperty?.("--composer-toolbar-gap", "6px");

      const finish = () => {
        if (state.timer !== null) {
          clearTimeout(state.timer);
          state.timer = null;
        }
        if (state.onEnd && typeof inputEl.removeEventListener === "function") {
          inputEl.removeEventListener("transitionend", state.onEnd);
        }
        state.onEnd = null;
        state.animating = false;
        setComposerAnimatingAttr(inputEl, false);
        setComposerAnimatingAttr(formEl, false);
        if (state.lastReveal >= 1) {
          inputEl.style?.removeProperty?.("--composer-rows");
        }
      };
      const onEnd = (event: { readonly target?: unknown; readonly propertyName?: string }) => {
        if (event?.target === inputEl && (!event.propertyName || event.propertyName === "grid-template-rows")) {
          finish();
        }
      };
      state.onEnd = onEnd;
      inputEl.addEventListener?.("transitionend", onEnd);
      state.timer = setTimeout(finish, MOBILE_COMPOSER_EXPAND_TIMEOUT_MS);
      return;
    }
  }

  const state = clearComposerRevealAnimation(inputEl, formEl);
  if (state) {
    state.lastReveal = clamped;
  }
  if (inputEl?.style) {
    if (clamped === 1) {
      inputEl.style.removeProperty?.("--composer-rows");
    } else {
      const rowTrack = naturalH > 0 ? `${roundCssPx(naturalH * clamped)}px` : `${clamped}fr`;
      inputEl.style.setProperty?.("--composer-rows", rowTrack);
    }
    inputEl.style.setProperty?.("--composer-reveal", String(Math.round(clamped * 10000) / 10000));
    inputEl.style.pointerEvents = clamped === 0 ? "none" : "";
  }
  if (formEl?.style) {
    formEl.style.setProperty?.("--composer-toolbar-gap", `${roundCssPx(6 * clamped)}px`);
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

export interface FormScrollTargetLike extends Omit<ComposerRevealStyleTarget, "addEventListener" | "removeEventListener">, EventTargetLike {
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
  readonly expand: (options?: { readonly recheckFollow?: boolean; readonly animated?: boolean }) => boolean;
  readonly scrollConversation: (delta: number, options?: { readonly recheckFollow?: boolean }) => { readonly expandedNow: boolean };
  readonly getReveal: () => number;
  readonly collapsed: boolean;
  readonly dispose: () => void;
}

export interface ComposerScrollControllerOptions {
  readonly enabled: boolean;
  readonly isNarrowViewport: () => boolean;
  readonly canCollapseNow: () => boolean;
  readonly getInputHeight?: () => number;
  readonly getLiveReveal?: () => number | null;
  readonly onApplyRevealStyle?: (reveal: number, options?: { readonly animated?: boolean }) => void;
  readonly onCollapsedChange?: (collapsed: boolean) => void;
  readonly onRecheckFollowAtBottom?: () => void;
}

export interface ComposerScrollController {
  readonly getReveal: () => number;
  readonly isCollapsed: () => boolean;
  readonly expand: (options?: { readonly recheckFollow?: boolean; readonly animated?: boolean }) => boolean;
  readonly scrollConversation: (
    delta: number,
    metrics: { readonly scrollTop: number; readonly scrollHeight: number; readonly clientHeight: number },
    options?: { readonly recheckFollow?: boolean },
  ) => { readonly expandedNow: boolean };
  readonly handleViewportChange: (isNarrow: boolean) => void;
}

/**
 * 按 6072e9be6 恢复（LP-0523）：旧位置 assets/harness/features/composer/session-composer.js:314-325 & composer.js:175-308
 * 手机端/窄视口（<= 760px）主会话滚动正文平滑折叠输入区，滑到底部/聚焦/引用/审批展开或切回桌面宽度（> 760px）自动恢复展开；
 * 侧边会话与子智能体不启用（enabled: false）。
 */
export function createComposerScrollController({
  enabled,
  isNarrowViewport,
  canCollapseNow,
  getInputHeight = () => 80,
  getLiveReveal,
  onApplyRevealStyle,
  onCollapsedChange,
  onRecheckFollowAtBottom,
}: ComposerScrollControllerOptions): ComposerScrollController {
  let reveal = 1;
  let lastCollapsed = false;

  const setReveal = (
    value: number,
    { recheckFollow = true, animated = false }: { readonly recheckFollow?: boolean; readonly animated?: boolean } = {},
  ): boolean => {
    // reveal 仅在移动端（<= 760px）才会折叠为 < 1；跨越 760px 切回桌面端触发 handleViewportChange 时
    // isNarrowViewport() 已为 false，因此必须按 reveal < 1 判定原折叠态，确保底部会话同步恢复贴底跟随。（LP-0523 按 6072e9be6 恢复）
    const wasCollapsed = reveal < 1;
    const safeValue = Number.isFinite(value) ? value : 1;
    reveal = Math.max(0, Math.min(1, safeValue));
    onApplyRevealStyle?.(reveal, { animated });
    const nextCollapsed = enabled && isNarrowViewport() && reveal < 1;
    if (nextCollapsed !== lastCollapsed) {
      lastCollapsed = nextCollapsed;
      onCollapsedChange?.(nextCollapsed);
    }
    const expandedNow = wasCollapsed && reveal === 1;
    // 输入区从折叠态恢复完全展开（reveal: <1 -> 1）时通知主会话面板复核是否已处于底部并恢复贴底跟随；
    // 由切会话/显式回底触发时传 recheckFollow: false，由调用方按单一顺序处理。
    if (recheckFollow && expandedNow) {
      onRecheckFollowAtBottom?.();
    }
    return expandedNow;
  };

  const expand = (options?: { readonly recheckFollow?: boolean; readonly animated?: boolean }) => setReveal(1, options);

  const scrollConversation = (
    delta: number,
    metrics: { readonly scrollTop: number; readonly scrollHeight: number; readonly clientHeight: number },
    { recheckFollow = true }: { readonly recheckFollow?: boolean } = {},
  ): { readonly expandedNow: boolean } => {
    if (!enabled || !isNarrowViewport() || !Number.isFinite(delta) || delta === 0 || !canCollapseNow()) {
      return { expandedNow: false };
    }
    if (delta < 0) {
      if (metrics.scrollTop <= 0 || metrics.scrollHeight <= metrics.clientHeight + 1) {
        return { expandedNow: false };
      }
    }
    const liveReveal = getLiveReveal?.() ?? null;
    if (typeof liveReveal === "number" && Number.isFinite(liveReveal)) {
      reveal = Math.max(0, Math.min(1, liveReveal));
    }
    const inputHeight = getInputHeight();
    const distance = Math.max(160, (Number.isFinite(inputHeight) && inputHeight > 0 ? inputHeight : 80) * 2);
    const expandedNow = setReveal(reveal + delta / distance, { recheckFollow, animated: false });
    return { expandedNow };
  };

  const handleViewportChange = (isNarrow: boolean) => {
    if (!isNarrow) {
      expand({ recheckFollow: true, animated: false });
    }
  };

  return {
    getReveal: () => reveal,
    isCollapsed: () => enabled && isNarrowViewport() && reveal < 1,
    expand,
    scrollConversation,
    handleViewportChange,
  };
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

  const setReveal = (
    value: number,
    { recheckFollow = true, animated = false }: { readonly recheckFollow?: boolean; readonly animated?: boolean } = {},
  ): boolean => {
    // reveal 仅在移动端（<= 760px）才会折叠为 < 1；跨越 760px 切回桌面端触发 onMediaChange 时
    // mobile.matches 已为 false，因此必须按 reveal < 1 判定原折叠态，确保底部会话同步恢复贴底跟随。（LP-0487 按 6072e9be6 恢复）
    const wasCollapsed = reveal < 1;
    const safeValue = Number.isFinite(value) ? value : 1;
    reveal = Math.max(0, Math.min(1, safeValue));
    applyMobileComposerRevealStyle(input, form, reveal, { animated });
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

  const expand = (expandOptions?: { readonly recheckFollow?: boolean; readonly animated?: boolean }) => setReveal(1, expandOptions);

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
    const liveReveal = readLiveMobileComposerReveal(input);
    if (liveReveal !== null) {
      reveal = liveReveal;
    }
    const naturalHeight = resolveComposerInputNaturalHeight(input);
    const baseHeight = naturalHeight > 0 ? naturalHeight : 80;
    const distance = Math.max(160, baseHeight * 2);
    const expandedNow = setReveal(reveal + delta / distance, { recheckFollow, animated: false });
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
    expand({ animated: true });
  };

  const onFormClick = (event: MouseEvent) => {
    if (reveal < 1 && event.target === form) {
      expand({ animated: true });
      onFocusPrompt?.();
    }
  };

  const onMediaChange = () => {
    touch = null;
    expand({ animated: false });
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
