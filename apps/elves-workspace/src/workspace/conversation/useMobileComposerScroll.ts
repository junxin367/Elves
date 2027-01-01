/**
 * 手机竖屏主会话正文滚动渐进收放编辑框控制器（OPT-042 / 阶段 3.5）。
 *
 * 用户要求（2026-12-24～2026-12-25 确认，第 3 种变量写法）：
 * 1. `--composer-rows`、`--composer-reveal` 仅写在 `.composer-input` 上，`--composer-toolbar-gap` 仅写在 `.composer-toolbar` 上
 *    （均由 workspace-app.css 注册 `@property ... inherits: false`，避免每帧重算整个表单样式）；
 * 2. 禁止写入内联 `pointer-events`，禁止直接写元素高度；收放样式仅在 `.conversation-pane[data-scroll-collapse="enabled"]` 下生效；
 * 3. 完全展开（`reveal === 1`）后立即删除全部三个变量回落样式默认值，不残留 `1` / `6px`；
 * 4. 仅由正文 `scroll` 事件（真实用户滚动位移）与触底继续上推驱动，滑 2px 收放 1px（行程 `max(160px, 自然高 × 2)`），
 *    “是否收起”不进入 React 状态，收放期间零面板重渲染。
 */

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

export interface EventTargetLike {
  readonly addEventListener: (type: string, listener: (event: any) => void, options?: AddEventListenerOptions | boolean) => void;
  readonly removeEventListener: (type: string, listener: (event: any) => void, options?: EventListenerOptions | boolean) => void;
}

export interface ComposerRevealStyleTarget {
  readonly dataset?: Record<string, string | undefined>;
  readonly classList?: { readonly contains?: (token: string) => boolean };
  readonly style?: {
    setProperty?: (name: string, value: string) => void;
    removeProperty?: (name: string) => void;
    getPropertyValue?: (name: string) => string;
  } | null;
  readonly firstElementChild?: {
    readonly offsetHeight?: number;
    readonly scrollHeight?: number;
  } | null;
  readonly offsetHeight?: number;
  readonly querySelector?: (selector: string) => any;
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

function resolveToolbarTarget(target: ComposerRevealStyleTarget | null | undefined): ComposerRevealStyleTarget | null {
  if (!target) return null;
  if (target.classList?.contains?.("composer-toolbar")) return target;
  if (typeof target.querySelector === "function") {
    const found = target.querySelector(".composer-toolbar") as ComposerRevealStyleTarget | null;
    if (found) return found;
  }
  return target;
}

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

function clearComposerRevealVars(inputEl: ComposerRevealStyleTarget | null | undefined, toolbarEl: ComposerRevealStyleTarget | null | undefined): void {
  inputEl?.style?.removeProperty?.("--composer-rows");
  inputEl?.style?.removeProperty?.("--composer-reveal");
  toolbarEl?.style?.removeProperty?.("--composer-toolbar-gap");
}

function clearComposerRevealAnimation(
  inputEl: ComposerRevealStyleTarget | null | undefined,
  toolbarEl: ComposerRevealStyleTarget | null | undefined,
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
    setComposerAnimatingAttr(toolbarEl, false);
  }
  return state;
}

function isReducedMotionPreferred(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * 解析 `.composer-input` 展开态的真实像素高度：
 * - 优先读取内层 `.prompt-editor` 的实际盒高度 `offsetHeight`（默认 80px、多行封顶 180px），
 *   折叠态（0px）下仍可读出准确展开高度，且不受超长草稿 `scrollHeight` 虚增影响；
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

/** 读取自动展开过渡（`data-composer-animating="true"`）中途的实时视觉展开比例，支持反向滑动无缝接管（DESIGN.md 第 99.6 条）。 */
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
 * 写入手机竖屏主会话收放变量（OPT-042 5.4 第 3 种写法）：
 * - `--composer-rows` 与 `--composer-reveal` 只写在 `.composer-input` 上；
 * - `--composer-toolbar-gap` 只写在 `.composer-toolbar` 上（传入 form 时自动向下定位 `.composer-toolbar`）；
 * - 严禁写内联 `pointer-events`；完全展开（`reveal === 1`）后立即清空三个变量回落样式默认值；
 * - 自动展开（松手触底补完、点击卡片空白处、聚焦编辑框、点击回到底部）先锁存当前真实像素起点，再开启 180ms 同单位过渡。
 */
export function applyMobileComposerRevealStyle(
  inputEl: ComposerRevealStyleTarget | null | undefined,
  toolbarOrFormEl: ComposerRevealStyleTarget | null | undefined,
  reveal: number,
  options: ApplyMobileComposerRevealOptions = {},
): void {
  const toolbarEl = resolveToolbarTarget(toolbarOrFormEl);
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
    const state = clearComposerRevealAnimation(inputEl, toolbarEl);
    if (naturalH - startPx >= 1 && state) {
      inputEl.style.setProperty?.("--composer-rows", `${startPx}px`);
      if (!inputEl.style.getPropertyValue?.("--composer-reveal")) {
        inputEl.style.setProperty?.("--composer-reveal", String(Math.round((startPx / naturalH) * 10000) / 10000));
      }
      void inputEl.offsetHeight;
      state.animating = true;
      state.lastReveal = 1;
      setComposerAnimatingAttr(inputEl, true);
      setComposerAnimatingAttr(toolbarEl, true);
      inputEl.style.setProperty?.("--composer-rows", `${roundCssPx(naturalH)}px`);
      inputEl.style.setProperty?.("--composer-reveal", "1");
      toolbarEl?.style?.setProperty?.("--composer-toolbar-gap", "6px");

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
        setComposerAnimatingAttr(toolbarEl, false);
        if (state.lastReveal >= 1) {
          clearComposerRevealVars(inputEl, toolbarEl);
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

  const state = clearComposerRevealAnimation(inputEl, toolbarEl);
  if (state) {
    state.lastReveal = clamped;
  }
  if (clamped >= 1) {
    clearComposerRevealVars(inputEl, toolbarEl);
    return;
  }
  if (inputEl?.style) {
    const rowTrack = naturalH > 0 ? `${roundCssPx(naturalH * clamped)}px` : `${clamped}fr`;
    inputEl.style.setProperty?.("--composer-rows", rowTrack);
    inputEl.style.setProperty?.("--composer-reveal", String(Math.round(clamped * 10000) / 10000));
  }
  if (toolbarEl?.style) {
    toolbarEl.style.setProperty?.("--composer-toolbar-gap", `${roundCssPx(6 * clamped)}px`);
  }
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
    metrics: {
      readonly scrollTop: number;
      readonly scrollHeight: number;
      readonly clientHeight: number;
      readonly source?: "scroll" | "wheel" | "touch" | "taskPlan";
    },
    options?: { readonly recheckFollow?: boolean },
  ) => { readonly expandedNow: boolean };
  readonly handleViewportChange: (isNarrow: boolean) => void;
}

/**
 * 手机竖屏主会话正文滚动收放状态机（OPT-042 5.3～5.5）：
 * - 仅在 `enabled && isNarrowViewport()`（即 `data-scroll-collapse="enabled"`）时响应真实用户滚动位移；
 * - 滑 2px 收放 1px（行程 `max(160px, 编辑框自然高 × 2)`），从折叠态恢复完全展开时通知复核跟底。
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
    if (recheckFollow && expandedNow) {
      onRecheckFollowAtBottom?.();
    }
    return expandedNow;
  };

  const expand = (options?: { readonly recheckFollow?: boolean; readonly animated?: boolean }) => setReveal(1, options);

  const scrollConversation = (
    delta: number,
    metrics: {
      readonly scrollTop: number;
      readonly scrollHeight: number;
      readonly clientHeight: number;
      readonly source?: "scroll" | "wheel" | "touch" | "taskPlan";
    },
    { recheckFollow = true }: { readonly recheckFollow?: boolean } = {},
  ): { readonly expandedNow: boolean } => {
    if (!enabled || !isNarrowViewport() || !Number.isFinite(delta) || delta === 0) {
      return { expandedNow: false };
    }
    const liveReveal = getLiveReveal?.() ?? null;
    const baseReveal = typeof liveReveal === "number" && Number.isFinite(liveReveal) ? Math.max(0, Math.min(1, liveReveal)) : reveal;
    // 阶段 4（MUST-7）：当收放比例已抵 0/1 边界且无在途展开动画、当前滚动方向继续向同一边界钳位时，
    // 直接短路返回，避免每帧对长会话 DOM 重复执行 12 项全文档 querySelector、读取 offsetHeight 与无变化 CSS 变量覆写。
    if (liveReveal === null && ((baseReveal <= 0 && delta < 0) || (baseReveal >= 1 && delta > 0))) {
      return { expandedNow: false };
    }
    if (!canCollapseNow()) {
      return { expandedNow: false };
    }
    if (delta < 0) {
      // 验收修复（Carbon #2）：scroll 事件传入的是滚动发生后的 scrollTop，按 Home/PageUp 或短会话一滑到顶时 scrollTop 已为 0，
      // 此时 measureUserScrollDelta 测得 delta < 0 已证明滚前起点 > 0，不得吞掉该笔位移；无 source="scroll" 的旧单测契约保留顶边界拦截。
      if ((metrics.source !== "scroll" && metrics.scrollTop <= 0) || metrics.scrollHeight <= metrics.clientHeight + 1) {
        return { expandedNow: false };
      }
    }
    reveal = baseReveal;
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
