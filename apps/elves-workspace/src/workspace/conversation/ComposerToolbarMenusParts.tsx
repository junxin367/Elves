import { HOVER_POPUP_DELAY_MS, Icon, type IconName, type PopoverMenuItem, type SelectOption, Tooltip, cn } from "@elves/ui";
import { type ReactNode, type RefObject, useEffect, useRef } from "react";
import { type ComposerPermissionControlStateInput, resolveComposerPermissionControlState } from "../../protocol/composer/composer-rules";
import { resolveSkillTargetContext } from "../../protocol/composer/skill-context";
import { ensureAntigravityCommandCatalog, syncPaneSkills } from "../../protocol/composer/skills";
import { session as coreSession } from "../../protocol/core/state";
import type { ContextWindowUsageInput } from "./ComposerFooterBar";
import {
  type NormalizedComposerModelEntry,
  isElevatedPermissionMode,
  normalizeDisplayPermissionMode,
  resolvePermissionMenuDefinitions,
} from "./composerViewModel";
import type { ComposerModelCapability, ConversationBackend, ConversationPaneCapabilities, PermissionModeOption } from "./conversationModel";

export interface NativeTitleElementLike {
  hasAttribute: (name: string) => boolean;
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
  removeAttribute: (name: string) => void;
}

/**
 * 按 6072e9be6 恢复（LP-0833）：旧位置 assets/harness/ui/tooltip.js:181-193,155-163。
 * 悬停/聚焦期间临时移除按钮原生 title 抑制浏览器灰底提示，移开或关闭后恢复，兼顾 SSR 与自动化断言读取。
 */
export function suppressNativeTitleForTooltip(el: NativeTitleElementLike | null | undefined): string {
  if (!el) return "";
  const raw = el.getAttribute("title")?.trim() ?? "";
  if (raw) {
    el.removeAttribute("title");
  }
  return raw;
}

export function restoreNativeTitleForTooltip(el: NativeTitleElementLike | null | undefined, savedTitle: string): void {
  if (!el || !savedTitle) return;
  if (!el.hasAttribute("title")) {
    el.setAttribute("title", savedTitle);
  }
}

/**
 * 按 6072e9be6 恢复（LP-0833）：旧位置 assets/harness/ui/tooltip.js:265-300,418-425。
 * 输入区按钮统一接入主题化 300ms Tooltip（含侧边面板指针坐标定位与窗口失焦关闭），悬停时动态抑制原生 title，
 * 外层 span 同步接管禁用按钮悬停/移出，避免 Chromium disabled button 抑制 pointerout 导致气泡残留。
 */
export function ComposerHoverTooltip({
  content,
  disabled = false,
  className,
  children,
}: {
  readonly content?: string;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const wrapRef = useRef<HTMLSpanElement | null>(null);
  const suppressedRef = useRef<{ target: HTMLElement; title: string } | null>(null);

  const restoreSuppressed = () => {
    const rec = suppressedRef.current;
    if (!rec) return;
    suppressedRef.current = null;
    restoreNativeTitleForTooltip(rec.target, rec.title);
  };

  const suppressInside = () => {
    const host = wrapRef.current;
    if (!host || suppressedRef.current) return;
    const target = host.querySelector<HTMLElement>("[title]");
    if (!target) return;
    const saved = suppressNativeTitleForTooltip(target);
    if (saved) {
      suppressedRef.current = { target, title: saved };
    }
  };

  useEffect(() => {
    if (disabled) restoreSuppressed();
    return () => restoreSuppressed();
  }, [disabled]);

  return (
    <Tooltip
      content={content}
      delay={HOVER_POPUP_DELAY_MS}
      side="top"
      disabled={disabled || !content}
      onOpenChange={nextOpen => {
        if (!nextOpen) restoreSuppressed();
      }}
    >
      <span
        ref={wrapRef}
        className={cn("inline-flex", className)}
        onPointerEnter={suppressInside}
        onPointerLeave={restoreSuppressed}
        onFocus={suppressInside}
        onBlur={restoreSuppressed}
      >
        {children}
      </span>
    </Tooltip>
  );
}

/**
 * 按 6072e9be6 恢复（LP-0348）：旧位置 assets/harness/features/composer/session-menu-controller.js:388。
 * 禁用或从在线切入硬离线边沿时自动收起已打开的模型菜单；短波动宽限期（connected 维持 true）不强关。
 */
export function shouldAutoCloseModelMenuOnStateChange(params: {
  readonly disabled: boolean;
  readonly wasConnected: boolean;
  readonly connected: boolean;
}): boolean {
  return params.disabled || (params.wasConnected && !params.connected);
}

/**
 * 按 6072e9be6 恢复（LP-0527）：旧位置 assets/harness/features/composer/session-menu-controller.js:625-638。
 * 严格区分模型菜单 4 种空态：加载中、当前实例全隐藏、搜索无匹配、错误或暂无可选模型。
 */
export function resolveModelMenuEmptyMessage(params: {
  readonly modelsLoading: boolean;
  readonly totalModelsCount: number;
  readonly visibleModelsCount: number;
  readonly modelLoadError: string;
}): string {
  if (params.modelsLoading) return "正在读取模型…";
  if (params.totalModelsCount > 0 && params.visibleModelsCount === 0) {
    return "当前实例的模型均已隐藏，可在会话实例设置中恢复显示";
  }
  if (params.totalModelsCount > 0) return "没有匹配的模型，请修改搜索条件";
  return params.modelLoadError || "暂无可选模型，请稍后重试";
}

export interface ModelMenuFocusNodeLike {
  contains: (other: Node | null) => boolean;
}

/**
 * 按 6072e9be6 恢复（LP-0596）：旧位置 assets/harness/features/global-input.js:54-57,120-124 & session-menu-controller.js:419。
 */
export function isModelMenuFocused(
  activeEl: unknown,
  refs: { readonly triggerEl: ModelMenuFocusNodeLike | null; readonly menuEl: ModelMenuFocusNodeLike | null },
): boolean {
  if (!activeEl) return false;
  const node = activeEl as Node | null;
  return Boolean(refs.triggerEl?.contains(node) || refs.menuEl?.contains(node));
}

export function shouldCloseModelMenuOnFocusOut(
  event: { readonly target?: unknown; readonly relatedTarget?: unknown },
  refs: { readonly triggerEl: ModelMenuFocusNodeLike | null; readonly menuEl: ModelMenuFocusNodeLike | null },
): boolean {
  const leftFromMenu = isModelMenuFocused(event.target, refs);
  if (!leftFromMenu) return false;
  return !isModelMenuFocused(event.relatedTarget, refs);
}

export function installModelMenuDismissListeners(params: {
  readonly doc: {
    readonly activeElement: unknown;
    readonly hasFocus?: () => boolean;
    readonly addEventListener: (type: string, fn: (event: unknown) => void) => void;
    readonly removeEventListener: (type: string, fn: (event: unknown) => void) => void;
  };
  readonly win: {
    readonly addEventListener: (type: string, fn: (event: unknown) => void) => void;
    readonly removeEventListener: (type: string, fn: (event: unknown) => void) => void;
  };
  readonly getTriggerEl: () => ModelMenuFocusNodeLike | null;
  readonly getMenuEl: () => ModelMenuFocusNodeLike | null;
  readonly onClose: () => void;
}): () => void {
  let disposed = false;
  const checkFocus = (fromWindowBlur = false) => {
    queueMicrotask(() => {
      if (disposed) return;
      const refs = { triggerEl: params.getTriggerEl(), menuEl: params.getMenuEl() };
      const winFocused = typeof params.doc.hasFocus === "function" ? params.doc.hasFocus() : !fromWindowBlur;
      if (fromWindowBlur || !winFocused || !isModelMenuFocused(params.doc.activeElement, refs)) {
        params.onClose();
      }
    });
  };
  const onFocusOut = (rawEvent: unknown) => {
    const event = (rawEvent ?? {}) as { readonly target?: unknown; readonly relatedTarget?: unknown };
    const refs = { triggerEl: params.getTriggerEl(), menuEl: params.getMenuEl() };
    if (shouldCloseModelMenuOnFocusOut(event, refs)) {
      checkFocus(false);
    }
  };
  const onWindowBlur = () => {
    checkFocus(true);
  };
  params.doc.addEventListener("focusout", onFocusOut);
  params.win.addEventListener("blur", onWindowBlur);
  return () => {
    disposed = true;
    params.doc.removeEventListener("focusout", onFocusOut);
    params.win.removeEventListener("blur", onWindowBlur);
  };
}

export interface ComposerAddMenuButtonProps {
  readonly backend: ConversationBackend;
  readonly capabilities: ConversationPaneCapabilities;
  readonly creating?: boolean;
  readonly isSidePane?: boolean;
  readonly disabled?: boolean;
  readonly inlineDescriptions?: boolean;
  readonly scheduledAtMs?: number | null;
  readonly scheduledLabel?: string;
  readonly goalSupported?: boolean;
  readonly goalMode?: boolean;
  readonly goalDisabledReason?: string;
  readonly canCompact?: boolean;
  readonly compactionDisabled?: boolean;
  readonly contextWindowInfo?: ContextWindowUsageInput | null;
  readonly localFilesSupported?: boolean;
  readonly localFilesDisabled?: boolean;
  readonly imagesDisabled?: boolean;
  /** 按 6072e9be6 恢复（LP-0123）：透传统一 UI-010 操作门禁评估或快照至 buildComposerAddMenuOptions。 */
  readonly guards?: unknown;
  readonly guardSnapshot?: unknown;
  readonly onOpenScheduleDialog?: () => void;
  readonly onTriggerCompaction?: () => void;
  readonly onToggleGoalMode?: () => void;
  readonly onPickFilesAndFolders?: () => void;
  readonly onPickImages?: () => void;
  readonly onOpenIntent?: () => void;
  readonly connected?: boolean;
  readonly threadId?: string | null;
  readonly thread?: Readonly<Record<string, unknown>> | null;
  readonly instanceId?: string;
  readonly projectId?: string | null;
  readonly onCloseAutocompleteMenus?: () => void;
}

export type BuildComposerAddMenuItemsInput = Omit<ComposerAddMenuButtonProps, "backend" | "contextWindowInfo" | "onOpenIntent"> & {
  readonly compactUsageText?: string;
};

export type ComposerAddMenuButtonExtendedProps = ComposerAddMenuButtonProps;

export interface AntigravityAddMenuRefreshContext {
  readonly backend: ComposerAddMenuButtonProps["backend"];
  readonly isSidePane?: boolean;
  readonly connected?: boolean;
  readonly readOnly?: boolean;
  readonly hasSession?: boolean;
  readonly threadId?: string | null;
  readonly thread?: Readonly<Record<string, unknown>> | null;
  readonly instanceId?: string;
  readonly projectId?: string | null;
}

export interface AntigravityAddMenuRefreshDeps {
  readonly ensureAntigravityCommandCatalog?: (options: { readonly interactive: boolean }) => unknown;
  readonly syncPaneSkills?: (scope: unknown, payload: unknown, options: { readonly interactive: boolean }) => unknown;
  readonly resolveSkillTargetContext?: (options: Record<string, unknown>) => { readonly scope: unknown; readonly payload: unknown } | null;
}

/**
 * 按 6072e9be6 恢复（LP-0532）：旧位置 assets/harness/features/composer/session-menu-controller.js:2035-2046。
 * 打开「+」菜单前为在线且非只读的 Antigravity 会话按需交互刷新命令/Skill 目录（主面板与侧边面板分流）。
 */
export function refreshAntigravityCatalogForAddMenu(ctx: AntigravityAddMenuRefreshContext, deps: AntigravityAddMenuRefreshDeps = {}): boolean {
  const hasSession = ctx.hasSession !== undefined ? ctx.hasSession : Boolean(coreSession);
  if (ctx.backend !== "antigravity" || !hasSession || ctx.connected === false || ctx.readOnly === true) {
    return false;
  }
  if (!ctx.isSidePane) {
    const ensureMain = deps.ensureAntigravityCommandCatalog ?? ensureAntigravityCommandCatalog;
    ensureMain({ interactive: true });
    return true;
  }
  const resolveTarget = deps.resolveSkillTargetContext ?? resolveSkillTargetContext;
  const skillCtx = resolveTarget({
    creating: false,
    threadId: ctx.threadId ?? "",
    thread: ctx.thread ?? null,
    backend: "antigravity",
    instanceId: ctx.instanceId ?? "",
    projectId: ctx.projectId ?? "",
  });
  if (!skillCtx) return false;
  const syncSide = deps.syncPaneSkills ?? syncPaneSkills;
  syncSide(skillCtx.scope, skillCtx.payload, { interactive: true });
  return true;
}

export interface AddMenuEdgeFocusRootLike {
  readonly querySelectorAll: (selector: string) => Iterable<{ readonly focus?: () => void }>;
}

/**
 * 按 6072e9be6 恢复（LP-0532）：旧位置 assets/harness/features/composer/session-menu-controller.js:2057,2066-2067。
 * 展开「+」菜单后按方向（first / last）聚焦首个或末尾可用菜单项。
 */
export function focusAddMenuEdgeItem(menuRoot: AddMenuEdgeFocusRootLike | null | undefined, edge: "first" | "last" = "first"): boolean {
  if (!menuRoot || typeof menuRoot.querySelectorAll !== "function") return false;
  const enabled = Array.from(menuRoot.querySelectorAll("button:not(:disabled)"));
  if (enabled.length === 0) return false;
  const target = edge === "last" ? enabled[enabled.length - 1] : enabled[0];
  if (!target || typeof target.focus !== "function") return false;
  target.focus();
  return true;
}

/**
 * 按 6072e9be6 恢复（LP-0532）：旧位置 assets/harness/features/composer/session-menu-controller.js:2059-2069。
 * 在「+」触发按钮上按 ArrowDown / ArrowUp 时阻止默认滚动、先刷新目录并互斥关闭补全浮层，再按方向展开并聚焦首/尾项。
 */
export function handleAddMenuTriggerKeyDown(
  event: { readonly key: string; readonly preventDefault: () => void },
  ctx: {
    readonly disabled: boolean;
    readonly onPrepareOpen: () => void;
    readonly onOpenWithEdge: (edge: "first" | "last") => void;
  },
): boolean {
  if (ctx.disabled || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) {
    return false;
  }
  event.preventDefault();
  ctx.onPrepareOpen();
  ctx.onOpenWithEdge(event.key === "ArrowUp" ? "last" : "first");
  return true;
}

/** 展开「+」菜单后按待聚焦方向自动聚焦首个或末尾可用菜单项，关闭时重置准备态。 */
export function useAddMenuAutoFocus(
  menuOpen: boolean,
  pendingFocusEdgeRef: RefObject<"first" | "last" | null>,
  preparedCurrentOpenRef: RefObject<boolean>,
): void {
  useEffect(() => {
    if (!menuOpen) {
      pendingFocusEdgeRef.current = null;
      preparedCurrentOpenRef.current = false;
      return;
    }
    const edge = pendingFocusEdgeRef.current ?? "first";
    pendingFocusEdgeRef.current = null;
    if (typeof document === "undefined") return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      focusAddMenuEdgeItem(document.querySelector(".composer-add-popup"), edge);
    });
    return () => {
      cancelled = true;
    };
  }, [menuOpen, pendingFocusEdgeRef, preparedCurrentOpenRef]);
}

/**
 * 按 6072e9be6 恢复（LP-0531）：旧位置 assets/harness/features/composer/session-menu-controller.js:2031。
 * 全部菜单项禁用时同步禁用 `+` 触发按钮本身。
 */
export function isComposerAddMenuTriggerDisabled(items: readonly PopoverMenuItem[], disabled = false): boolean {
  return Boolean(disabled) || items.length === 0 || items.every(item => item.disabled === true);
}

const MODEL_MENU_REVALIDATE_MS = 60_000;

/**
 * 按 6072e9be6 恢复（LP-0526 C10-0287）：旧位置 assets/harness/features/composer/session-menu-controller.js:710-738。
 * 打开模型菜单时按无缓存、needsRevalidate、Claude/Antigravity 孤立后端或缓存超 60 秒按需触发目录刷新。
 */
export function shouldRefreshModelsOnMenuOpen(params: {
  readonly cached: boolean;
  readonly needsRevalidate?: boolean;
  readonly backend?: string;
  readonly loadedAt?: number;
  readonly now?: number;
}): boolean {
  const isIsolated = params.backend === "claude" || params.backend === "antigravity";
  const now = params.now ?? Date.now();
  const loadedAt = params.loadedAt ?? 0;
  return !params.cached || params.needsRevalidate === true || isIsolated || now - loadedAt > MODEL_MENU_REVALIDATE_MS;
}

/**
 * 按 6072e9be6 恢复（LP-0526 C3-0110 / C10-0287）：旧位置 assets/harness/features/composer/session-menu-controller.js:683-692。
 * 打开模型菜单或首次拉取完成后自动聚焦当前已选中项，忽略隐藏页、模态框打开或焦点已在菜单内的情况。
 */
export function focusSelectedModelMenuOption(
  menuEl: {
    readonly contains?: (node: Node | null) => boolean;
    readonly querySelector?: (sel: string) => { readonly focus?: (opts?: { readonly preventScroll?: boolean }) => void } | null;
  } | null,
  doc: { readonly hidden?: boolean; readonly activeElement?: unknown; readonly querySelector?: (sel: string) => unknown } | null = typeof document !==
  "undefined"
    ? document
    : null,
): boolean {
  if (!menuEl || !doc || doc.hidden || doc.querySelector?.("dialog[open]")) return false;
  if (doc.activeElement && menuEl.contains?.(doc.activeElement as Node | null)) return false;
  const target = menuEl.querySelector?.('[aria-checked="true"]:not(:disabled), button[role="menuitemradio"]:not(:disabled), button.menu-item:not(:disabled)');
  if (!target || typeof target.focus !== "function") return false;
  target.focus({ preventScroll: true });
  return true;
}

/**
 * 按 6072e9be6 恢复（LP-0528 C4-0384 / C4-0385）：旧位置 assets/harness/features/composer/session-menu-controller.js:732-751。
 * 推导打开模型菜单时的无缓存加载占位「正在读取可用模型…」与顶部失败提示「读取模型失败」。
 */
export function resolveModelMenuOpenNotice(params: { readonly cached: boolean; readonly loading: boolean; readonly error?: unknown }): {
  readonly loadingText: string;
  readonly errorText: string;
} {
  const loadingText = !params.cached && params.loading ? "正在读取可用模型…" : "";
  if (params.error === undefined || params.error === null || params.error === "") {
    return { loadingText, errorText: "" };
  }
  const msg =
    typeof params.error === "string"
      ? params.error.trim()
      : params.error instanceof Error
        ? params.error.message.trim()
        : typeof (params.error as { readonly message?: unknown }).message === "string"
          ? String((params.error as { readonly message?: string }).message).trim()
          : "";
  return { loadingText, errorText: msg || "读取模型失败" };
}

/**
 * 按 6072e9be6 恢复（LP-0528 C10-0288）：旧位置 assets/harness/features/composer/session-menu-controller.js:755-774。
 * 模型与思考深度复合弹层键盘导航：忽略 IME 组合与搜索框内 Home/End，在全部未禁用模型与思考深度项间循环移动焦点。
 */
export function handleModelMenuKeyDown(
  event: {
    readonly key: string;
    readonly isComposing?: boolean;
    readonly target?: { readonly classList?: { readonly contains?: (cls: string) => boolean }; readonly tagName?: string } | null;
    readonly preventDefault: () => void;
  },
  menuEl: { readonly querySelectorAll?: (sel: string) => Iterable<{ readonly focus?: () => void }> } | null,
  doc: { readonly activeElement?: unknown } | null = typeof document !== "undefined" ? document : null,
): boolean {
  if (event.isComposing) return false;
  const isSearchTarget = Boolean(
    event.target?.classList?.contains?.("model-search") || event.target?.classList?.contains?.("menu-search") || event.target?.tagName === "INPUT",
  );
  if (isSearchTarget && (event.key === "Home" || event.key === "End")) return false;
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return false;
  const choices = menuEl?.querySelectorAll
    ? Array.from(menuEl.querySelectorAll('button[role="menuitemradio"]:not(:disabled), button.menu-item:not(:disabled)'))
    : [];
  if (choices.length === 0) return false;
  event.preventDefault();
  const current = choices.indexOf(doc?.activeElement as { readonly focus?: () => void });
  const index =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? choices.length - 1
        : current < 0
          ? event.key === "ArrowDown"
            ? 0
            : choices.length - 1
          : (current + (event.key === "ArrowDown" ? 1 : choices.length - 1)) % choices.length;
  choices[index]?.focus?.();
  return true;
}

/** 处理模型菜单展开/收起时的缓存聚焦、按需刷新判断、回调/事件分发与代次防抖。 */
export function runModelMenuOpenRefresh(params: {
  readonly nextOpen: boolean;
  readonly isMainPane: boolean;
  readonly backend?: ConversationBackend;
  readonly cachedAtOpen: boolean;
  readonly modelsNeedsRevalidate: boolean;
  readonly modelsLoadedAt: number;
  readonly onOpenIntent?: () => void;
  readonly onRefreshModels?: () => Promise<unknown> | unknown;
  readonly isCurrentOpen: () => boolean;
  readonly onStateChange: (next: { readonly loading: boolean; readonly error: unknown }) => void;
  readonly getMenuEl: () => HTMLDivElement | null;
}): void {
  if (!params.nextOpen) {
    params.onStateChange({ loading: false, error: "" });
    return;
  }
  params.onOpenIntent?.();
  if (params.cachedAtOpen) {
    queueMicrotask(() => {
      if (params.isCurrentOpen()) focusSelectedModelMenuOption(params.getMenuEl());
    });
  }
  const needsRefresh = shouldRefreshModelsOnMenuOpen({
    cached: params.cachedAtOpen,
    needsRevalidate: params.modelsNeedsRevalidate,
    backend: params.backend,
    loadedAt: params.modelsLoadedAt,
  });
  if (!needsRefresh) return;
  params.onStateChange({ loading: !params.cachedAtOpen, error: "" });
  let pending: Promise<unknown> | null = params.onRefreshModels ? Promise.resolve(params.onRefreshModels()) : null;
  if (!pending && typeof window !== "undefined" && typeof CustomEvent === "function") {
    let captured: Promise<unknown> | null = null;
    const onPromise = (p: Promise<unknown>) => {
      captured = p;
    };
    const detail = { isMainPane: params.isMainPane, backend: params.backend, cached: params.cachedAtOpen, onPromise };
    window.dispatchEvent(new CustomEvent("elves:model-menu-open", { detail }));
    pending = captured;
  }
  if (!pending) {
    params.onStateChange({ loading: false, error: "" });
    return;
  }
  void pending
    .then(() => {
      if (!params.isCurrentOpen()) return;
      params.onStateChange({ loading: false, error: "" });
      if (!params.cachedAtOpen) {
        queueMicrotask(() => {
          if (params.isCurrentOpen()) focusSelectedModelMenuOption(params.getMenuEl());
        });
      }
    })
    .catch(error => {
      if (!params.isCurrentOpen()) return;
      params.onStateChange({ loading: false, error: error ?? "读取模型失败" });
    });
}

export type ComposerModelEffortMenuExtendedProps = ComposerModelEffortMenuProps;

export function ModelMenuStatusNotices({ openErrorText, openLoadingText }: { readonly openErrorText: string; readonly openLoadingText: string }) {
  return (
    <>
      {openErrorText ? (
        <p
          data-role="model-menu-load-error"
          className="popover-empty error-text m-0 shrink-0 px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)] text-left text-[length:var(--menu-description-font-size,11px)] leading-[1.5] text-danger"
        >
          {openErrorText}
        </p>
      ) : null}
      {openLoadingText ? (
        <p
          data-role="model-menu-loading-placeholder"
          className="popover-empty muted m-0 px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)] text-left text-[length:var(--menu-description-font-size,11px)] leading-[1.5] text-muted"
        >
          {openLoadingText}
        </p>
      ) : null}
    </>
  );
}

export function ModelEffortOptionButton({ label, selected, onSelect }: { readonly label: string; readonly selected: boolean; readonly onSelect: () => void }) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={selected}
      aria-label={label}
      onClick={onSelect}
      className="elves-focus-ring flex min-h-[var(--menu-item-height,32px)] w-full shrink-0 cursor-pointer items-center justify-between gap-[var(--menu-item-gap,8px)] rounded-[var(--radius-control,8px)] border-0 bg-transparent px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)] text-left text-[length:var(--menu-font-size,13px)] leading-[1.4] text-fg select-none hover:bg-hover"
    >
      <span className="menu-item-name truncate">{label}</span>
      <span aria-hidden="true" className="choice-check menu-check inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center">
        {selected ? "✓" : ""}
      </span>
    </button>
  );
}

export interface ComposerModelEffortMenuProps {
  readonly isMainPane?: boolean;
  readonly backend?: ConversationBackend;
  readonly models: readonly ComposerModelCapability[];
  readonly selectedModelId: string;
  readonly reasoningEffort: string;
  readonly allowUltraEffort?: boolean;
  readonly canSwitchEffort?: boolean;
  readonly disabled?: boolean;
  readonly connected?: boolean;
  readonly modelsLoading?: boolean;
  readonly modelLoadError?: string;
  readonly nativeChangeState?: string;
  readonly showUnavailable?: boolean;
  /** 按 6072e9be6 恢复（LP-0469）：旧位置 composer-dom.js:238，模型尚未加载时的按钮初始文案（主面板「正在读取模型…」、侧边「选择模型」）。 */
  readonly modelButtonInitialLabel?: string;
  readonly onModelChange?: (modelId: string, nextReasoningEffort?: string) => void;
  readonly onReasoningEffortChange?: (effort: string) => void;
  readonly onRestoreEditorFocus?: () => void;
  readonly onOpenIntent?: () => void;
  readonly modelsLoadedAt?: number;
  readonly modelsNeedsRevalidate?: boolean;
  readonly onRefreshModels?: () => Promise<unknown> | unknown;
}

export function HiddenCurrentModelOption({
  activeEntry,
  selectedModelId,
  activeEntryHidden,
  modelsHaveBelowDescription,
}: {
  readonly activeEntry: NormalizedComposerModelEntry | null;
  readonly selectedModelId: string;
  readonly activeEntryHidden: boolean;
  readonly modelsHaveBelowDescription: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked="true"
      aria-label={activeEntry?.displayName || selectedModelId}
      disabled
      className={cn(
        "flex w-full shrink-0 items-center justify-between gap-[var(--menu-item-gap,8px)] rounded-[var(--radius-control,8px)] border-0 bg-transparent px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)] text-left text-[length:var(--menu-font-size,13px)] leading-[1.4] text-muted opacity-45",
        modelsHaveBelowDescription ? "min-h-[var(--menu-item-described-height,52px)]" : "min-h-[var(--menu-item-height,32px)]",
      )}
    >
      <span className="flex min-w-0 flex-1 flex-col gap-[var(--menu-label-gap,4px)]">
        <span className="truncate text-fg">{activeEntry?.displayName || selectedModelId}</span>
        <span className="truncate text-[length:var(--menu-description-font-size,11px)] leading-[1.5]">
          {activeEntryHidden ? "当前所选模型，已在实例设置中隐藏" : "当前会话模型，原生模型列表暂未提供"}
        </span>
      </span>
      <span aria-hidden="true" className="choice-check menu-check inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center text-fg">
        ✓
      </span>
    </button>
  );
}

export interface ComposerPermissionSelectProps
  extends Partial<Omit<ComposerPermissionControlStateInput, "backend" | "buttonLabel" | "effectiveLabel" | "supportedCount">> {
  readonly backend: ConversationBackend;
  readonly isSidePane?: boolean;
  readonly visible?: boolean;
  readonly permissionMode: string;
  readonly supportedModes?: readonly string[] | null;
  readonly pendingMode?: string | null;
  readonly effectiveMode?: string | null;
  readonly pendingReason?: string | null;
  readonly catalogError?: string | null;
  readonly allowBypass?: boolean;
  readonly disabled?: boolean;
  readonly onPermissionModeChange?: (mode: string) => void;
  readonly onOpenIntent?: () => void;
}

export function resolvePermissionIconName(opt: PermissionModeOption): IconName {
  if (opt.icon) return opt.icon as IconName;
  return opt.elevated ? "permissionFull" : "permissionAsk";
}

export interface DerivedComposerPermissionView {
  readonly filteredDefinitions: readonly PermissionModeOption[];
  readonly options: SelectOption<string>[];
  readonly displayMode: string;
  readonly selectedDef: PermissionModeOption | null;
  readonly elevatedActive: boolean;
  readonly isCodex: boolean;
  readonly buttonLabel: string;
  readonly showPendingNote: boolean;
  readonly noteText: string | undefined;
  readonly triggerTitle: string;
}

/** 推导权限选择器候选项、待生效说明与提示文案（LP-0171 / LP-0504 统一委托 resolveComposerPermissionControlState 单一真源）。 */
export function deriveComposerPermissionView(props: ComposerPermissionSelectProps): DerivedComposerPermissionView {
  const { backend, permissionMode, supportedModes = null, effectiveMode = null, allowBypass = true } = props;
  // 按 6072e9be6 恢复（LP-0171）：旧位置 assets/harness/features/composer/permissions.js:144,158；
  // Claude 权限目录读取失败或返回空列表（supportedModes 为 []）时必须保持空候选，不得回退展示全部 5 项默认模式。
  const filteredDefinitions: readonly PermissionModeOption[] =
    backend === "claude" && Array.isArray(supportedModes) && supportedModes.length === 0
      ? []
      : resolvePermissionMenuDefinitions(backend, allowBypass, supportedModes);

  const options: SelectOption<string>[] = filteredDefinitions.map(opt => {
    const iconName = resolvePermissionIconName(opt);
    const elevated = Boolean(opt.elevated);
    return {
      value: opt.value,
      label: opt.label,
      description: opt.description,
      // 对齐 6072e9be6 conversation.css:384：提权选项（full-access / bypassPermissions）图标与主文字同步着色 --permission-elevated-color，菜单图标 1em。
      icon: <Icon name={iconName} size="1em" className={elevated ? "text-[color:var(--permission-elevated-color)]" : undefined} />,
      labelClassName: elevated ? "text-[color:var(--permission-elevated-color)]" : undefined,
    };
  });

  const displayMode = normalizeDisplayPermissionMode(backend, permissionMode, filteredDefinitions);
  const selectedDef = filteredDefinitions.find(opt => opt.value === displayMode) ?? null;
  const elevatedActive = isElevatedPermissionMode(backend, displayMode);
  const isCodex = backend === "codex";
  const isCodexDefaultsLoading = isCodex && props.nativeDefaultsLoading === true && !permissionMode;
  const buttonLabel = isCodexDefaultsLoading ? "权限" : selectedDef?.shortLabel || selectedDef?.label || "权限";
  // 按 6072e9be6 恢复（LP-0504）：旧位置 assets/harness/features/composer/permissions.js:176-233；
  // 删除本地旧 resolvePermissionMenuNote 与简化 4 分支 triggerTitle，统一委托 resolveComposerPermissionControlState 单一真源。
  const matchEffective = (opt: PermissionModeOption) => opt.value === effectiveMode || (effectiveMode === "manual" && opt.value === "default");
  const effectiveDef = effectiveMode
    ? (filteredDefinitions.find(matchEffective) ?? resolvePermissionMenuDefinitions(backend, true, null).find(matchEffective))
    : null;
  const effectiveLabel = effectiveMode ? effectiveDef?.shortLabel || effectiveDef?.label || effectiveMode : "";
  const controlState = resolveComposerPermissionControlState({
    ...props,
    permissionMode: isCodexDefaultsLoading ? "" : displayMode,
    buttonLabel,
    effectiveLabel,
    supportedCount: filteredDefinitions.length,
  });
  const defaultNote =
    backend === "codex"
      ? undefined
      : backend === "antigravity"
        ? "通过官方 ACP 协议切换权限；无限制模式采用官方免确认参数"
        : "“绕过权限”仅在该实例 CLI 支持且已允许时显示";
  const showPendingNote = controlState.showPendingNote;
  const noteText = showPendingNote ? controlState.pendingDescription : defaultNote;
  const triggerTitle = controlState.triggerTitle;

  return {
    filteredDefinitions,
    options,
    displayMode,
    selectedDef,
    elevatedActive,
    isCodex,
    buttonLabel,
    showPendingNote,
    noteText,
    triggerTitle,
  };
}
