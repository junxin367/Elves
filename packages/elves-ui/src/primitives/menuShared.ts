import type { Popover as BasePopover } from "@base-ui/react/popover";
import { type CSSProperties, type ChangeEvent, type CompositionEvent, type KeyboardEvent, type RefObject, useEffect, useRef, useState } from "react";
import type { SearchInputProps } from "./Input";
import { useOverlayRegistration } from "./OverlayLayerContext";

/*
 * 公共菜单内容共享逻辑（供 PopoverMenu 与 Select 共用）：
 * 用户要求搜索参数只有关闭/自动/显示三档，默认关闭；自动按搜索前候选数判断，9 项起显示。
 * 本次展开中已显示则保留到关闭，避免筛选或异步刷新减少条目后输入框消失；显式关闭仍优先。
 */
export const MENU_SEARCH_AUTO_THRESHOLD = 9;

// 用户要求聊天输入区、设置及定时任务中的全部模型菜单统一最小宽度 250px，按内容自适应且不超过 350px；
// 窄视口仍由定位逻辑按视口宽度减两侧各 8px 安全边距收窄。
export const MODEL_MENU_MIN_WIDTH = 250;
export const MODEL_MENU_MAX_WIDTH = 350;

export type MenuSearchMode = "off" | "auto" | "on";
export type MenuDescriptionPlacement = "below" | "inline";
export type MenuNotePosition = "top" | "bottom";
export type MenuWidthStrategy = "auto" | "trigger" | "model" | number;

export interface MenuHelpConfig {
  label: string;
  href: string;
  className?: string;
}

export interface MenuPopoverControlProps {
  /** 业务自定义定位（如 Open in 固定向左传 align="end"） */
  side?: BasePopover.Positioner.Props["side"];
  align?: BasePopover.Positioner.Props["align"];
  sideOffset?: number;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  actionsRef?: RefObject<BasePopover.Root.Actions | null>;
  modal?: boolean | "trap-focus";
}

export function shouldShowMenuSearch(mode: MenuSearchMode = "off", candidateCount = 0, wasVisible = false): boolean {
  return mode === "on" || (mode === "auto" && (wasVisible || candidateCount >= MENU_SEARCH_AUTO_THRESHOLD));
}

// 按 6072e9be6 恢复（LP-0820）：旧位置 assets/harness/ui/popup.js:411-427
export type PopupTabNavigationResult = { action: "focus"; element: HTMLElement } | { action: "close" };

export function resolvePopupTabNavigation({
  target,
  shiftKey,
  searchInput,
  clearButton,
  helpLink,
  lastOption,
}: {
  target: EventTarget | null;
  shiftKey: boolean;
  searchInput: HTMLElement | null;
  clearButton: HTMLButtonElement | null;
  helpLink: HTMLElement | null;
  lastOption: HTMLElement | null;
}): PopupTabNavigationResult {
  const visibleClear = clearButton && !clearButton.hidden && !clearButton.disabled ? clearButton : null;
  if (target === searchInput && visibleClear && !shiftKey) {
    return { action: "focus", element: visibleClear };
  }
  if (target === visibleClear && searchInput && shiftKey) {
    return { action: "focus", element: searchInput };
  }
  if (helpLink && target !== helpLink && !shiftKey) {
    return { action: "focus", element: helpLink };
  }
  if (helpLink && target === helpLink && shiftKey) {
    const fallback = lastOption || visibleClear || searchInput;
    return fallback ? { action: "focus", element: fallback } : { action: "close" };
  }
  return { action: "close" };
}

// 按 6072e9be6 恢复（LP-0820）：旧位置 assets/harness/ui/popup.js:428-446
export function findTypeaheadOptionIndex(
  options: ReadonlyArray<{ label: string; disabled?: boolean }>,
  key: string,
  currentIndex: number,
  meta: { ctrlKey?: boolean; metaKey?: boolean; inSearchWrap?: boolean } = {},
): number {
  if (meta.inSearchWrap || key.length !== 1 || meta.ctrlKey || meta.metaKey || key === " ") return -1;
  const total = options.length;
  if (total === 0) return -1;
  const needle = key.toLowerCase();
  const start = currentIndex >= 0 ? (currentIndex + 1) % total : 0;
  for (let offset = 0; offset < total; offset += 1) {
    const idx = (start + offset) % total;
    const item = options[idx];
    if (item && !item.disabled && item.label.trim().toLowerCase().startsWith(needle)) {
      return idx;
    }
  }
  return -1;
}

export function findNextEnabledMenuIndex<T extends { disabled?: boolean }>(items: readonly T[], start: number, step: 1 | -1): number {
  const total = items.length;
  if (total === 0) return -1;
  const base = start < 0 ? (step === 1 ? -1 : 0) : start;
  for (let offset = 1; offset <= total; offset += 1) {
    const idx = (base + step * offset + total) % total;
    if (!items[idx]?.disabled) return idx;
  }
  return -1;
}

export interface GroupedMenuEntries<T> {
  group: string;
  hasBelowDescription: boolean;
  items: Array<{ entry: T; flatIndex: number; placement: MenuDescriptionPlacement }>;
}

export function groupMenuEntriesBySection<T extends { group?: string; description?: string; descriptionPlacement?: MenuDescriptionPlacement }>(
  items: readonly T[],
  defaultPlacement: MenuDescriptionPlacement,
  startFlatIndex = 0,
): { sections: GroupedMenuEntries<T>[]; nextFlatIndex: number } {
  const sections: GroupedMenuEntries<T>[] = [];
  const sectionByKey = new Map<string, GroupedMenuEntries<T>>();
  let flatCounter = startFlatIndex;
  for (const entry of items) {
    const groupKey = entry.group ?? "";
    const placement = entry.descriptionPlacement ?? defaultPlacement;
    let section = sectionByKey.get(groupKey);
    if (!section) {
      section = { group: groupKey, hasBelowDescription: false, items: [] };
      sectionByKey.set(groupKey, section);
      sections.push(section);
    }
    if (entry.description && placement !== "inline") {
      section.hasBelowDescription = true;
    }
    section.items.push({ entry, flatIndex: flatCounter, placement });
    flatCounter += 1;
  }
  return { sections, nextFlatIndex: flatCounter };
}

export function collectPopupTabTargets<T extends { disabled?: boolean }>(
  popupEl: HTMLElement | null,
  items: readonly T[],
  itemRefs: readonly (HTMLElement | null)[],
): { clearButton: HTMLButtonElement | null; helpLink: HTMLElement | null; lastOption: HTMLElement | null } {
  const searchWrap = popupEl ? popupEl.querySelector<HTMLElement>(".menu-search-wrap") : null;
  const clearButton = searchWrap ? searchWrap.querySelector<HTMLButtonElement>("button:not(:disabled)") : null;
  const helpLink = popupEl ? popupEl.querySelector<HTMLElement>("a.menu-help") : null;
  let lastOption: HTMLElement | null = null;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const el = itemRefs[i];
    if (el && !items[i]?.disabled) {
      lastOption = el;
      break;
    }
  }
  return { clearButton, helpLink, lastOption };
}

export function buildPopupTabNavInput<T extends { disabled?: boolean }>(
  event: KeyboardEvent<HTMLElement>,
  popupEl: HTMLElement | null,
  searchInput: HTMLElement | null,
  items: readonly T[],
  itemRefs: readonly (HTMLElement | null)[],
) {
  const { clearButton, helpLink, lastOption } = collectPopupTabTargets(popupEl, items, itemRefs);
  return {
    target: event.target,
    shiftKey: event.shiftKey,
    searchInput,
    clearButton,
    helpLink,
    lastOption,
  };
}

export function applyPopupTabNavigationResult(
  event: KeyboardEvent<HTMLElement>,
  tabResult: PopupTabNavigationResult,
  closeMenu: () => void,
  triggerEl: HTMLElement | null,
): void {
  if (tabResult.action === "focus") {
    event.preventDefault();
    tabResult.element.focus();
    return;
  }
  closeMenu();
  const isDisabled = triggerEl ? ("disabled" in triggerEl && Boolean((triggerEl as HTMLButtonElement).disabled)) || triggerEl.hasAttribute("disabled") : true;
  if (triggerEl && triggerEl.isConnected && !isDisabled) {
    triggerEl.focus({ preventScroll: true });
  }
}

export function isEventInMenuSearchWrap(
  popupEl: HTMLElement | null,
  searchInputEl: HTMLInputElement | null,
  target: EventTarget | null,
  isSearchFocused = false,
): boolean {
  const searchWrap = popupEl ? popupEl.querySelector<HTMLElement>(".menu-search-wrap") : null;
  const targetNode = target as Node | null;
  return Boolean(isSearchFocused || target === searchInputEl || (searchWrap && targetNode && searchWrap.contains(targetNode)));
}

export function guardPopupImeKeyDown(event: KeyboardEvent<HTMLElement>, isComposing: boolean): boolean {
  const isImeComposing = event.nativeEvent.isComposing || event.keyCode === 229 || isComposing;
  if (!isImeComposing) return false;
  // 中文输入法组字期间不触发选项过滤/确认，按 Esc/方向键/Enter 时阻止冒泡避免误关弹层，但不 preventDefault 保留输入法原生交互。
  if (["Escape", "Enter", "ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
    event.stopPropagation();
  }
  return true;
}

export function resolveMenuPopupStyle(widthStyle: CSSProperties | undefined, popupMaxHeight: number | string | undefined): CSSProperties | undefined {
  if (!widthStyle && popupMaxHeight === undefined) return undefined;
  return {
    ...widthStyle,
    ...(popupMaxHeight !== undefined
      ? {
          maxHeight: typeof popupMaxHeight === "number" ? `min(${popupMaxHeight}px, var(--popup-max-height, 80dvh))` : popupMaxHeight,
        }
      : {}),
  };
}

export function useMenuOverlayDismiss({
  open,
  isComposingRef,
  onClose,
  popupRef,
  triggerRef,
}: {
  open: boolean;
  isComposingRef: RefObject<boolean>;
  onClose: () => void;
  popupRef: RefObject<HTMLElement | null>;
  triggerRef: RefObject<HTMLElement | null>;
}): void {
  useOverlayRegistration(
    open,
    reason => {
      if (reason === "escape" && isComposingRef.current) return false;
      onClose();
      return true;
    },
    {
      kind: "menu",
      containsNode: node => Boolean(popupRef.current?.contains(node) || triggerRef.current?.contains(node)),
    },
  );
}

export interface UseMenuSearchSessionOptions {
  open: boolean;
  searchMode: MenuSearchMode;
  eligibleCount: number;
  popupRef: RefObject<HTMLDivElement | null>;
  onQueryCommitted: (nextQuery: string) => void;
}

export interface MenuSearchSession {
  inputValue: string;
  appliedQuery: string;
  searchVisible: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
  isComposingRef: RefObject<boolean>;
  searchSessionIdRef: RefObject<number>;
  searchFocusRemovedRef: RefObject<boolean>;
  resetSearch: () => void;
  initSearchOnOpen: () => void;
  handleCompositionStart: () => void;
  handleCompositionEnd: (event: CompositionEvent<HTMLInputElement>) => void;
  searchInputProps: Pick<
    SearchInputProps,
    "size" | "showSearchIcon" | "clearOnEscape" | "className" | "inputClassName" | "value" | "onChange" | "onCompositionStart" | "onCompositionEnd" | "onClear"
  >;
}

/**
 * 统一托管弹出菜单搜索状态、9 项自动门槛锁存、显式切回 off 的焦点恢复标记及中文输入法 IME 防护（W-20 / LP-0170）。
 */
export function useMenuSearchSession({ open, searchMode, eligibleCount, popupRef, onQueryCommitted }: UseMenuSearchSessionOptions): MenuSearchSession {
  const [inputValue, setInputValue] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [stickySearchVisible, setStickySearchVisible] = useState(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const isComposingRef = useRef(false);
  const lastAppliedQueryRef = useRef("");
  const searchSessionIdRef = useRef(0);
  const prevSearchVisibleRef = useRef(false);
  const searchFocusRemovedRef = useRef(false);

  const searchVisible = shouldShowMenuSearch(searchMode, eligibleCount, stickySearchVisible);

  // 自动模式在本次展开期间一旦满足 >=9 项门槛即锁存，筛选减少条数不消失；若显式切回 off 则清零并恢复列表选项焦点（LP-0170 按 6072e9be6 恢复）
  useEffect(() => {
    const wasSearchVisible = prevSearchVisibleRef.current;
    prevSearchVisibleRef.current = searchVisible;
    if (searchMode === "off") {
      if (wasSearchVisible && open) {
        const activeEl = typeof document !== "undefined" ? document.activeElement : null;
        const searchWrap = popupRef.current?.querySelector(".menu-search-wrap") ?? null;
        if (activeEl && (activeEl === searchInputRef.current || Boolean(searchWrap && searchWrap.contains(activeEl)))) {
          searchFocusRemovedRef.current = true;
        }
        searchSessionIdRef.current += 1;
      }
      if (stickySearchVisible || appliedQuery || inputValue) {
        isComposingRef.current = false;
        lastAppliedQueryRef.current = "";
        setStickySearchVisible(false);
        setInputValue("");
        setAppliedQuery("");
      }
      return;
    }
    if (open && searchVisible && !stickySearchVisible) {
      setStickySearchVisible(true);
    }
  }, [appliedQuery, inputValue, open, popupRef, searchMode, searchVisible, stickySearchVisible]);

  const commitQuery = (nextValue: string) => {
    if (nextValue === lastAppliedQueryRef.current) return;
    lastAppliedQueryRef.current = nextValue;
    setAppliedQuery(nextValue);
    onQueryCommitted(nextValue);
  };

  const resetSearch = () => {
    isComposingRef.current = false;
    lastAppliedQueryRef.current = "";
    setInputValue("");
    setAppliedQuery("");
    setStickySearchVisible(false);
  };

  const initSearchOnOpen = () => {
    setStickySearchVisible(shouldShowMenuSearch(searchMode, eligibleCount, false));
  };

  const handleCompositionStart = () => {
    isComposingRef.current = true;
  };

  // 用户要求下拉菜单搜索框统一改为公共搜索组件 SearchInput（32px 紧凑高、方案 C 纯净透明无底框清除按钮、clearOnEscape: false），
  // 并维持中文输入法 compositionend 去重与微任务兜底（兼容微信/搜狗输入法延迟刷入最终值）。
  const handleCompositionEnd = (event: CompositionEvent<HTMLInputElement>) => {
    isComposingRef.current = false;
    const latest = event.currentTarget.value;
    setInputValue(latest);
    commitQuery(latest);
    Promise.resolve().then(() => {
      const node = searchInputRef.current;
      if (node?.isConnected) {
        setInputValue(node.value);
        commitQuery(node.value);
      }
    });
  };

  const handleSearchChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (searchInputRef.current && event.currentTarget !== searchInputRef.current) return;
    const raw = event.target.value;
    setInputValue(raw);
    const nativeEvent = event.nativeEvent as InputEvent;
    // 若浏览器明确报告 isComposing=false（如 <input type="search"> 在组字期间被 Esc 清空却未派发 compositionend），
    // 同步复位 isComposingRef，避免后续正常输入被误判为仍在组字而锁死筛选。
    if (typeof nativeEvent.isComposing === "boolean") {
      isComposingRef.current = nativeEvent.isComposing;
    }
    if (!isComposingRef.current) {
      commitQuery(raw);
    }
  };

  const handleSearchClear = () => {
    isComposingRef.current = false;
    setInputValue("");
    commitQuery("");
  };

  return {
    inputValue,
    appliedQuery,
    searchVisible,
    searchInputRef,
    isComposingRef,
    searchSessionIdRef,
    searchFocusRemovedRef,
    resetSearch,
    initSearchOnOpen,
    handleCompositionStart,
    handleCompositionEnd,
    searchInputProps: {
      size: "sm",
      showSearchIcon: false,
      clearOnEscape: false,
      className: "menu-search-wrap w-full bg-composer [--ui-input-pad-x:8px]",
      inputClassName: "menu-search text-[length:var(--menu-search-font-size,12px)] leading-[1.4]",
      value: inputValue,
      onChange: handleSearchChange,
      onCompositionStart: handleCompositionStart,
      onCompositionEnd: handleCompositionEnd,
      onClear: handleSearchClear,
    },
  };
}
