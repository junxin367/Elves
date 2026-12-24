import { Popover as BasePopover } from "@base-ui/react/popover";
import { type CSSProperties, type KeyboardEvent, type ReactNode, type Ref, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "../lib/cn";
import { useAutoMenuHorizontalAlign } from "../lib/useAutoMenuAlign";
import { Icon } from "./Icon";
import { isScrollHoverSuppressed } from "./hoverIntentGate";
import { SearchInput } from "./Input";
import { useOverlayZIndex } from "./OverlayLayerContext";
import { MenuPopupHeader, MenuPopupNote, MenuPopupTail, MenuSectionGroup, resolveMenuPopupWidthStyle } from "./PopoverMenu";
import {
  MODEL_MENU_MAX_WIDTH,
  MODEL_MENU_MIN_WIDTH,
  type MenuDescriptionPlacement,
  type MenuHelpConfig,
  type MenuNotePosition,
  type MenuPopoverControlProps,
  type MenuSearchMode,
  type MenuWidthStrategy,
  applyPopupTabNavigationResult,
  buildPopupTabNavInput,
  findNextEnabledMenuIndex,
  findTypeaheadOptionIndex,
  groupMenuEntriesBySection,
  guardPopupImeKeyDown,
  isEventInMenuSearchWrap,
  resolveMenuPopupStyle,
  resolvePopupTabNavigation,
  useMenuOverlayDismiss,
  useMenuSearchSession,
} from "./menuShared";

/*
 * DESIGN.md 普通 Select 触发器宽度档位与 Elves 模型菜单宽度约束：
 * - 触发器宽度档位 80 / 100 / 120(默认) / 160 / 200 / 240px（窄屏接入 --ui-narrow-unit 连续线性收缩，最小 60px）；
 * - 模型菜单宽度常量统一源自 PopoverMenu（250px～350px），此处保持原具名导出零破坏。
 */
export const SELECT_WIDTHS = [80, 100, 120, 160, 200, 240] as const;
export { MODEL_MENU_MAX_WIDTH, MODEL_MENU_MIN_WIDTH };

export type SelectWidth = (typeof SELECT_WIDTHS)[number] | "auto" | "full";
export type SelectSize = "sm" | "md" | "lg";
export type SelectTriggerVariant = "default" | "ghost-pill" | "toolbar-ghost";

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  description?: string;
  /** 说明排列方向：默认 "below" 换行居下；同行说明传 "inline" */
  descriptionPlacement?: MenuDescriptionPlacement;
  icon?: ReactNode;
  shortcut?: string;
  group?: string;
  disabled?: boolean;
  /** 附加搜索关键字；在 searchLabelOnly=true 时自动忽略 */
  keywords?: ReadonlyArray<string>;
  /** 单项覆盖：仅按 label 匹配（如项目选择避免匹配完整路径说明） */
  searchLabelOnly?: boolean;
  /** 固定项（true/"header" 置顶，"footer" 置底如「不在项目中工作」）：不随搜索过滤消失、不随列表滚动滚走，且默认不计入 9 项自动搜索阈值 */
  pinned?: boolean | "header" | "footer";
  /** 固定项不计入 9 项自动搜索阈值统计 */
  excludeFromSearchThreshold?: boolean;
  /** 选项主标签附加类名（如权限菜单提权警示色 text-[color:var(--permission-elevated-color)]） */
  labelClassName?: string;
}

export interface SelectProps<T extends string = string> extends MenuPopoverControlProps {
  id?: string;
  options: ReadonlyArray<SelectOption<T>>;
  value?: T;
  defaultValue?: T;
  onValueChange?: (value: T, option: SelectOption<T>) => void;
  /** 触发器宽度档位，遵循 DESIGN.md 普通 Select 规则，未指定默认 120px */
  width?: SelectWidth | number;
  /** 触发器高度档位：sm(32px) | md(36px, 默认) | lg(40px) */
  size?: SelectSize;
  /** 触发器视觉形态：default（常规表单框）| ghost-pill（透明圆角胶囊，新建会话项目/实例）| toolbar-ghost（输入区底栏无框无箭头按钮） */
  triggerVariant?: SelectTriggerVariant;
  /** 隐藏默认触发器右侧下拉箭头（用于权限、实例、模型等无箭头入口） */
  hideChevron?: boolean;
  /** 紧凑模式固定 5px 水平内边距 */
  compact?: boolean;
  /** 校验无效态：单圈错误色 1px 内描边 */
  invalid?: boolean;
  disabled?: boolean;
  allowEmpty?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  /** 弹层顶部标题 */
  title?: string;
  /** 弹层顶部标题附加类名（如权限菜单标题复用 text-muted） */
  titleClassName?: string;
  /** 弹层独立说明块 */
  note?: ReactNode;
  /** 独立说明位置：默认 "bottom"；Claude 权限菜单传 "top" */
  notePosition?: MenuNotePosition;
  /** 弹层独立说明附加类名（如权限菜单分隔线） */
  noteClassName?: string;
  /** 弹层帮助链接 */
  help?: MenuHelpConfig;
  /** 标题与帮助同时存在时合并为单行 .popup-header */
  popupHelpAfterTitle?: boolean;
  /** 仅项目选择器等明确需求在 PC 点击展开且搜索框可见时自动聚焦搜索框（遵循产品规范「项目选择搜索焦点」，其他可搜索 Select 不抢焦） */
  focusSearchOnOpen?: boolean;
  /** 选项默认说明位置（默认 "below"，单项 descriptionPlacement 可覆盖） */
  descriptionPlacement?: MenuDescriptionPlacement;
  /** 是否展示右侧勾选占位，默认 true */
  showCheck?: boolean;
  /** 可选底部操作区（如居中 MenuButton） */
  footer?: ReactNode;
  /** 搜索模式：默认 "off"，仅在显式配置 "auto"(>=9 项且本次展开锁存) 或 "on" 时开启 */
  searchMode?: MenuSearchMode;
  /** 按 6072e9be6 恢复（LP-0170）：旧位置 assets/harness/ui/popup.js:527 & ui/select.js:58-62；显式提供时允许在强制搜索/空目录下构造并提交自定义选项 */
  selectCustomOption?: (query: string) => SelectOption<T> | null | undefined;
  /** 项目选择等场景仅按 label 匹配，不搜索路径 description 或 keywords */
  searchLabelOnly?: boolean;
  searchPlaceholder?: string;
  searchLabel?: string;
  emptyText?: string;
  /** 搜索无匹配时的专用空态文案（按 6072e9be6 恢复，LP-0821） */
  noMatchText?: string;
  /** 未输入搜索词且无候选项时的专用空态文案（按 6072e9be6 恢复，LP-0821） */
  noOptionsText?: string;
  /** 弹层宽度策略："trigger" 匹配触发器宽度，"model" 应用 250～350px 模型菜单宽度，也可传具体像素 */
  menuWidth?: MenuWidthStrategy;
  menuMinWidth?: number;
  menuMaxWidth?: number;
  /** 弹层最大高度覆写（如项目下拉 400px，仍受视口 --popup-max-height 钳制） */
  popupMaxHeight?: number | string;
  /** 开启按内容自适应宽度（未指定固定像素宽度时默认 true，搜索框显隐与弹层宽度分开处理避免跳动） */
  popupAutoWidth?: boolean;
  /** 自定义已选项在触发器内的渲染内容 */
  renderValue?: (selected: SelectOption<T> | null) => ReactNode;
  className?: string;
  menuClassName?: string;
  style?: CSSProperties;
  ref?: Ref<HTMLButtonElement>;
}

// 按 v0.1.3 基线还原（UIP-0280）：将 leading-[1.4] 置于各档位字号类名之后防止被 tailwind-merge 剥离（13px 下恢复 18.2px 行高与 18.19px 文本盒高）。
const triggerSizeClasses: Record<SelectSize, string> = {
  sm: "h-8 min-h-8 text-[length:var(--control-font-size-sm,12px)] leading-[1.4]",
  md: "h-9 min-h-9 text-[length:var(--control-font-size-md,13px)] leading-[1.4]",
  lg: "h-10 min-h-10 text-[length:var(--control-font-size-lg,14px)] leading-[1.4]",
};

// 按 6072e9be6 恢复（LP-0827）：旧位置 assets/harness/ui/select.js:44-51（Home 首项、End 末项、ArrowDown/ArrowUp 均聚焦当前已选项）
export function resolveSelectTriggerOpenEdge(key: string): "selected" | "first" | "last" | null {
  if (key === "Home") return "first";
  if (key === "End") return "last";
  if (key === "ArrowDown" || key === "ArrowUp") return "selected";
  return null;
}

// 按 6072e9be6 恢复（LP-0170）：旧位置 assets/harness/ui/popup.js:518-539 & ui/select.js:58-62；
// 过滤常规选项并在显式提供 selectCustomOption 时追加目录外自定义候选项（不与已有选项重复）。
export function resolveSelectFilteredOptions<T extends string = string>(params: {
  readonly options: readonly SelectOption<T>[];
  readonly appliedQuery: string;
  readonly searchLabelOnly?: boolean;
  readonly selectCustomOption?: (query: string) => SelectOption<T> | null | undefined;
}): {
  readonly pinnedHeaderOptions: readonly SelectOption<T>[];
  readonly pinnedFooterOptions: readonly SelectOption<T>[];
  readonly regularOptions: readonly SelectOption<T>[];
  readonly filteredRegularOptions: readonly SelectOption<T>[];
  readonly navigableOptions: readonly SelectOption<T>[];
} {
  const normalizedQuery = params.appliedQuery.trim().toLowerCase();
  const pinnedHeaderOptions = params.options.filter(opt => opt.pinned === true || opt.pinned === "header");
  const pinnedFooterOptions = params.options.filter(opt => opt.pinned === "footer");
  const regularOptions = params.options.filter(opt => !opt.pinned);
  const filteredRegularOptions = regularOptions.filter(opt => matchesSelectOption(opt, normalizedQuery, Boolean(params.searchLabelOnly)));
  const custom = params.selectCustomOption?.(params.appliedQuery);
  if (custom && !params.options.some(opt => opt.value === custom.value)) {
    filteredRegularOptions.push(custom);
  }
  const navigableOptions = [...pinnedHeaderOptions, ...filteredRegularOptions, ...pinnedFooterOptions];
  return { pinnedHeaderOptions, pinnedFooterOptions, regularOptions, filteredRegularOptions, navigableOptions };
}

// 按 6072e9be6 恢复（LP-0820）：旧位置 assets/harness/ui/popup.js:467（项目选择默认搜索无障碍标签「搜索可选项目」）
export function resolveSelectSearchLabel(searchLabel: string | undefined, searchLabelOnly: boolean): string {
  return searchLabel ?? (searchLabelOnly ? "搜索可选项目" : "搜索选项");
}

// 按 6072e9be6 恢复（LP-0821）：旧位置 assets/harness/ui/popup.js:605-615（区分搜索无匹配与本身无可用项目/选项）
export function resolveSelectEmptyText({
  normalizedQuery,
  hasPinned,
  searchLabelOnly,
  emptyText,
  noMatchText,
  noOptionsText,
}: {
  normalizedQuery: string;
  hasPinned: boolean;
  searchLabelOnly: boolean;
  emptyText?: string;
  noMatchText?: string;
  noOptionsText?: string;
}): string {
  if (normalizedQuery.length > 0) {
    if (noMatchText) return noMatchText;
    if (emptyText) return emptyText;
    return hasPinned || searchLabelOnly ? "没有匹配的项目，请修改搜索条件" : "没有匹配的选项，请修改搜索条件";
  }
  if (noOptionsText) return noOptionsText;
  if (hasPinned) return "本机暂无可用项目";
  return emptyText ?? "暂无可用选项";
}

// 用户要求项目选择搜索仅按项目名匹配，不匹配工作区路径（含同名项目用于区分展示的 description 路径）。
function matchesSelectOption<T extends string>(option: SelectOption<T>, normalizedQuery: string, globalLabelOnly: boolean): boolean {
  if (!normalizedQuery) return true;
  if (option.label.toLowerCase().includes(normalizedQuery)) return true;
  const labelOnly = globalLabelOnly || Boolean(option.searchLabelOnly);
  if (labelOnly) return false;
  if (option.description && option.description.toLowerCase().includes(normalizedQuery)) return true;
  if (option.keywords?.some(keyword => keyword.toLowerCase().includes(normalizedQuery))) return true;
  return false;
}

// 按 v0.1.3 基线还原（UIP-0275 手机连带）：Android 容器与非精细指针/触屏端不自动聚焦搜索框，且触屏端不残留悬停灰底。
function isAndroidContainer(): boolean {
  const globalObj = globalThis as { ElvesAndroid?: { postMessage?: unknown } };
  if (typeof globalObj.ElvesAndroid?.postMessage === "function") return true;
  if (typeof document !== "undefined" && document.documentElement?.dataset?.platform === "android") return true;
  if (typeof navigator !== "undefined" && /ElvesAndroid/i.test(navigator.userAgent || "")) return true;
  return false;
}

function canHoverFinePointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(hover: hover) and (pointer: fine)").matches;
}

function canAutoFocusSearchOnOpen(): boolean {
  if (isAndroidContainer()) return false;
  return canHoverFinePointer();
}

export function Select<T extends string = string>({
  id,
  options,
  value,
  defaultValue,
  onValueChange,
  width = 120,
  size = "md",
  triggerVariant = "default",
  hideChevron = false,
  compact = false,
  invalid = false,
  disabled = false,
  allowEmpty = false,
  placeholder = "尚未选择",
  ariaLabel,
  title,
  titleClassName,
  note,
  notePosition = "bottom",
  noteClassName,
  help,
  popupHelpAfterTitle = false,
  focusSearchOnOpen = false,
  descriptionPlacement = "below",
  showCheck = true,
  footer,
  searchMode = "off",
  selectCustomOption,
  searchLabelOnly = false,
  searchPlaceholder,
  searchLabel,
  emptyText,
  noMatchText,
  noOptionsText,
  menuWidth = "auto",
  menuMinWidth,
  menuMaxWidth,
  popupMaxHeight,
  popupAutoWidth,
  side = "bottom",
  align,
  sideOffset = 4,
  open,
  defaultOpen = false,
  onOpenChange,
  actionsRef,
  modal = false,
  renderValue,
  className,
  menuClassName,
  style,
  ref,
}: SelectProps<T>) {
  const overlayZ = useOverlayZIndex();
  const isValueControlled = value !== undefined;
  const [uncontrolledValue, setUncontrolledValue] = useState<T | undefined>(() => {
    if (defaultValue !== undefined) return defaultValue;
    if (allowEmpty) return undefined;
    return options.find(opt => !opt.disabled)?.value ?? options[0]?.value;
  });

  const isOpenControlled = open !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const currentOpen = isOpenControlled ? open : uncontrolledOpen;

  const [highlightedIndex, setHighlightedIndex] = useState(0);
  // 按 v0.1.3 基线还原（UIP-0275）：键盘导航由真实 DOM focus + 1px 内描边表达，不叠加灰底高亮；
  // hoveredIndex 仅记录精细指针鼠标悬停项，避免键盘焦点环与灰底错位及触屏残留悬停色。
  const [hoveredIndex, setHoveredIndex] = useState(-1);

  const triggerElRef = useRef<HTMLButtonElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const listboxRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const highlightedIndexRef = useRef(0);
  const highlightedValueRef = useRef<string | null>(null);
  const openedByKeyboardRef = useRef(false);
  const savedScrollTopRef = useRef(0);
  const prevOpenRef = useRef(currentOpen);
  const customSelectedOptionRef = useRef<SelectOption<T> | null>(null);

  // 对齐 6072e9be6 ui/position.js 与产品规范 65%/35% 分界规则（含 visualViewport 偏移与缩放/分栏动态重算）。
  const { align: resolvedAlign, syncNow: syncAutoAlign } = useAutoMenuHorizontalAlign({
    open: currentOpen,
    explicitAlign: align,
    triggerRef: triggerElRef,
    side,
  });

  const setCombinedTriggerRef = (node: HTMLButtonElement | null) => {
    triggerElRef.current = node;
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  };

  const currentValue = isValueControlled ? value : uncontrolledValue;
  const selectedOption =
    options.find(opt => opt.value === currentValue) ??
    (customSelectedOptionRef.current && customSelectedOptionRef.current.value === currentValue ? customSelectedOptionRef.current : null) ??
    (allowEmpty ? null : (options.find(opt => !opt.disabled) ?? options[0] ?? null));

  // 自动搜索 9 项阈值仅统计非禁用且未标记 excludeFromSearchThreshold / pinned 的有效业务选项
  const eligibleCount = options.reduce((count, opt) => (opt.disabled || opt.excludeFromSearchThreshold || opt.pinned ? count : count + 1), 0);

  const {
    appliedQuery,
    searchVisible,
    searchInputRef,
    isComposingRef,
    searchSessionIdRef,
    searchFocusRemovedRef,
    resetSearch,
    initSearchOnOpen,
    handleCompositionStart: handleSearchCompositionStart,
    searchInputProps,
  } = useMenuSearchSession({
    open: currentOpen,
    searchMode,
    eligibleCount,
    popupRef,
    onQueryCommitted: next => {
      savedScrollTopRef.current = 0;
      const nextNormalized = next.trim().toLowerCase();
      const {
        pinnedHeaderOptions: nextPinnedHeader,
        filteredRegularOptions: nextFiltered,
        navigableOptions: nextNavigable,
      } = resolveSelectFilteredOptions({
        options,
        appliedQuery: next,
        searchLabelOnly,
        selectCustomOption,
      });
      if (nextNormalized) {
        // 有搜索词时优先高亮首个匹配的常规选项（含 selectCustomOption），避免回车误选置顶固定项（如「不在项目中工作」）。
        const firstRegular = nextFiltered.findIndex(opt => !opt.disabled);
        const nextIdx = firstRegular >= 0 ? nextPinnedHeader.length + firstRegular : -1;
        highlightedIndexRef.current = nextIdx;
        setHighlightedIndex(nextIdx);
        setHoveredIndex(-1);
        highlightedValueRef.current = firstRegular >= 0 ? (nextFiltered[firstRegular]?.value ?? null) : null;
      } else {
        const firstEnabled = nextNavigable.findIndex(opt => !opt.disabled);
        const nextIdx = firstEnabled >= 0 ? firstEnabled : 0;
        highlightedIndexRef.current = nextIdx;
        setHighlightedIndex(nextIdx);
        setHoveredIndex(-1);
        highlightedValueRef.current = nextNavigable[nextIdx]?.value ?? null;
      }
      if (listRef.current) {
        listRef.current.scrollTop = 0;
      }
    },
  });

  const resetSearchState = () => {
    resetSearch();
    highlightedValueRef.current = null;
    openedByKeyboardRef.current = false;
    savedScrollTopRef.current = 0;
    setHoveredIndex(-1);
  };

  // 监听受控/非受控 open 由 true -> false 时统一清理搜索与滚动状态，避免父组件受控关闭后残留旧搜索词
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = currentOpen;
    if (wasOpen && !currentOpen) {
      resetSearchState();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentOpen]);

  const normalizedQuery = appliedQuery.trim().toLowerCase();
  const { pinnedHeaderOptions, pinnedFooterOptions, regularOptions, filteredRegularOptions, navigableOptions } = resolveSelectFilteredOptions({
    options,
    appliedQuery,
    searchLabelOnly,
    selectCustomOption,
  });

  const computeInitialHighlight = (edge: "selected" | "first" | "last" = "selected"): number => {
    const baseList = [...pinnedHeaderOptions, ...regularOptions, ...pinnedFooterOptions];
    if (edge === "first") {
      return Math.max(
        0,
        baseList.findIndex(opt => !opt.disabled),
      );
    }
    if (edge === "last") {
      for (let i = baseList.length - 1; i >= 0; i -= 1) {
        if (!baseList[i]?.disabled) return i;
      }
      return 0;
    }
    if (selectedOption) {
      const selectedIdx = baseList.findIndex(opt => opt.value === selectedOption.value && !opt.disabled);
      if (selectedIdx >= 0) return selectedIdx;
    }
    return Math.max(
      0,
      baseList.findIndex(opt => !opt.disabled),
    );
  };

  const handleOpenChange = (
    nextOpen: boolean,
    openOptions?: {
      initialEdge?: "selected" | "first" | "last";
      fromKeyboard?: boolean;
      eventDetails?: BasePopover.Root.ChangeEventDetails;
    },
  ) => {
    if (disabled && nextOpen) return;
    // 中文输入法组字期间按下 Esc 仅用于取消输入法候选框，拦截关闭弹层。
    if (!nextOpen && openOptions?.eventDetails?.reason === "escape-key" && isComposingRef.current) {
      openOptions.eventDetails.cancel();
      return;
    }
    if (!isOpenControlled) {
      setUncontrolledOpen(nextOpen);
    }
    if (nextOpen) {
      initSearchOnOpen();
      openedByKeyboardRef.current = Boolean(openOptions?.fromKeyboard);
      setHoveredIndex(-1);
      syncAutoAlign();
      savedScrollTopRef.current = 0;
      const initialIdx = computeInitialHighlight(openOptions?.initialEdge ?? "selected");
      const baseList = [...pinnedHeaderOptions, ...regularOptions, ...pinnedFooterOptions];
      highlightedIndexRef.current = initialIdx;
      setHighlightedIndex(initialIdx);
      highlightedValueRef.current = baseList[initialIdx]?.value ?? null;
    } else {
      resetSearchState();
    }
    onOpenChange?.(nextOpen);
  };

  // 将展开的 Select 下拉纳入全局浮层协调器，Esc / 外部点击与宿主及其他浮层严格分层仲裁。
  useMenuOverlayDismiss({
    open: currentOpen,
    isComposingRef,
    onClose: () => handleOpenChange(false),
    popupRef,
    triggerRef: triggerElRef,
  });

  // 同步当前高亮项的稳定 value，供动态重绘恢复焦点与滚动位置（W-22）
  const activeHighlightedOption = navigableOptions[highlightedIndex];
  if (activeHighlightedOption && !activeHighlightedOption.disabled) {
    highlightedValueRef.current = activeHighlightedOption.value;
  }

  // 用户要求动态重绘按稳定标识恢复有效焦点，并保留选项区阅读位置（scrollTop）：
  // 固定顶部项与滚动选项区分别保持位置，动态环境列表变化时只移动键盘焦点，不改选中值，也不启用已失效的目标。
  const optionIdentitySignature = navigableOptions.map(opt => `${opt.value}:${opt.disabled ? 1 : 0}`).join("\0");
  useLayoutEffect(() => {
    if (!currentOpen) return;
    const boxEl = listboxRef.current;
    const listEl = listRef.current;
    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    const focusInList = Boolean(boxEl && activeEl && boxEl.contains(activeEl));
    const restoreFocus = searchFocusRemovedRef.current || focusInList;
    searchFocusRemovedRef.current = false;
    const focusedVal = focusInList ? ((activeEl as HTMLElement | null)?.dataset?.value ?? null) : null;
    const targetVal = focusedVal ?? highlightedValueRef.current;

    let nextIdx = targetVal != null ? navigableOptions.findIndex(opt => opt.value === targetVal && !opt.disabled) : -1;
    if (nextIdx < 0 && selectedOption) {
      nextIdx = navigableOptions.findIndex(opt => opt.value === selectedOption.value && !opt.disabled);
    }
    if (nextIdx < 0) {
      nextIdx = navigableOptions.findIndex(opt => !opt.disabled);
    }
    if (nextIdx >= 0) {
      highlightedIndexRef.current = nextIdx;
      highlightedValueRef.current = navigableOptions[nextIdx]?.value ?? null;
      if (nextIdx !== highlightedIndex) {
        setHighlightedIndex(nextIdx);
      }
      if (restoreFocus) {
        const targetBtn = optionRefs.current[nextIdx];
        if (targetBtn && !targetBtn.disabled && targetBtn !== activeEl) {
          targetBtn.focus({ preventScroll: true });
        }
      }
    } else if (highlightedIndex !== -1) {
      highlightedIndexRef.current = -1;
      highlightedValueRef.current = null;
      setHighlightedIndex(-1);
    }

    if (listEl && listEl.scrollTop !== savedScrollTopRef.current) {
      listEl.scrollTop = savedScrollTopRef.current;
    }
    // 仅在展开态、搜索可见性切换或选项标识结构变化时重对齐
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentOpen, optionIdentitySignature, searchVisible]);

  const commitOption = (option: SelectOption<T>) => {
    if (disabled || option.disabled) return;
    if (!options.some(opt => opt.value === option.value)) {
      customSelectedOptionRef.current = option;
    }
    const isSame = selectedOption?.value === option.value;
    if (!isSame) {
      if (!isValueControlled) {
        setUncontrolledValue(option.value);
      }
      onValueChange?.(option.value, option);
    }
    handleOpenChange(false);
  };

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled || event.nativeEvent.isComposing || currentOpen) return;
    // 按 6072e9be6 恢复（LP-0827）：旧位置 assets/harness/ui/select.js:44-51
    const initialEdge = resolveSelectTriggerOpenEdge(event.key);
    if (initialEdge) {
      event.preventDefault();
      handleOpenChange(true, { initialEdge, fromKeyboard: true });
    }
  };

  // 按 v0.1.3 基线还原（UIP-0275）：方向键/Home/End 导航同步迁移真实 DOM 焦点到目标选项并显示 1px 内描边，
  // 同时清除鼠标悬停灰底，保持焦点环与当前导航项合一（对应 baseline-src/assets/harness/ui/popup.js:342-350）。
  const focusOptionAtIndex = (index: number) => {
    if (index < 0 || index >= navigableOptions.length) return;
    const option = navigableOptions[index];
    if (!option || option.disabled) return;
    if (typeof document !== "undefined" && document.documentElement?.dataset) {
      document.documentElement.dataset.inputModality = "keyboard";
    }
    setHoveredIndex(-1);
    highlightedIndexRef.current = index;
    setHighlightedIndex(index);
    highlightedValueRef.current = option.value;
    const targetEl = optionRefs.current[index];
    targetEl?.focus({ preventScroll: true });
    targetEl?.scrollIntoView({ block: "nearest" });
  };

  const handlePopupKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (guardPopupImeKeyDown(event, isComposingRef.current)) return;
    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    const isSearchFocused = Boolean(searchInputRef.current && activeEl === searchInputRef.current);
    const focusedOptionIndex = activeEl ? optionRefs.current.findIndex((el, idx) => idx < navigableOptions.length && el === activeEl) : -1;

    if (event.key === "ArrowDown") {
      event.preventDefault();
      const startIdx = isSearchFocused ? -1 : focusedOptionIndex >= 0 ? focusedOptionIndex : highlightedIndex;
      const next = findNextEnabledMenuIndex(navigableOptions, startIdx, 1);
      if (next >= 0) {
        focusOptionAtIndex(next);
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      const startIdx = isSearchFocused ? -1 : focusedOptionIndex >= 0 ? focusedOptionIndex : highlightedIndex;
      const prev = findNextEnabledMenuIndex(navigableOptions, startIdx, -1);
      if (prev >= 0) {
        focusOptionAtIndex(prev);
      }
    } else if (event.key === "Home" && !isSearchFocused) {
      event.preventDefault();
      const first = navigableOptions.findIndex(opt => !opt.disabled);
      if (first >= 0) {
        focusOptionAtIndex(first);
      }
    } else if (event.key === "End" && !isSearchFocused) {
      event.preventDefault();
      for (let i = navigableOptions.length - 1; i >= 0; i -= 1) {
        if (!navigableOptions[i]?.disabled) {
          focusOptionAtIndex(i);
          break;
        }
      }
    } else if (event.key === "Enter") {
      const canCommitFromFocus = isSearchFocused || focusedOptionIndex >= 0 || activeEl === popupRef.current || activeEl === listboxRef.current;
      if (canCommitFromFocus) {
        const activeIdx = focusedOptionIndex >= 0 ? focusedOptionIndex : highlightedIndex;
        const active = activeIdx >= 0 ? navigableOptions[activeIdx] : undefined;
        if (active && !active.disabled) {
          event.preventDefault();
          commitOption(active);
        }
      }
    } else if (event.key === "Tab") {
      // 按 6072e9be6 恢复（LP-0820）：旧位置 assets/harness/ui/popup.js:411-427
      const tabResult = resolvePopupTabNavigation(buildPopupTabNavInput(event, popupRef.current, searchInputRef.current, navigableOptions, optionRefs.current));
      applyPopupTabNavigationResult(event, tabResult, () => handleOpenChange(false), triggerElRef.current);
    } else {
      // 按 6072e9be6 恢复（LP-0820）：旧位置 assets/harness/ui/popup.js:428-446
      const inSearchWrap = isEventInMenuSearchWrap(popupRef.current, searchInputRef.current, event.target, isSearchFocused);
      const currentIdx = focusedOptionIndex >= 0 ? focusedOptionIndex : highlightedIndex;
      const matchedIdx = findTypeaheadOptionIndex(navigableOptions, event.key, currentIdx, {
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        inSearchWrap,
      });
      if (matchedIdx >= 0) {
        focusOptionAtIndex(matchedIdx);
      }
    }
  };

  const handleCompositionStart = handleSearchCompositionStart;

  // 按 group 分组并计算同组描述高度基线（DESIGN.md 第 54.1 条）；置顶项独占固定头区，常规项从 pinnedHeaderOptions.length 起编址，置底项排在常规项之后
  const { sections, nextFlatIndex: pinnedFooterStartIndex } = groupMenuEntriesBySection(
    filteredRegularOptions,
    descriptionPlacement,
    pinnedHeaderOptions.length,
  );

  const hasBelowDesc = (list: ReadonlyArray<SelectOption<T>>) =>
    list.some(item => Boolean(item.description) && (item.descriptionPlacement ?? descriptionPlacement) !== "inline");
  const pinnedHeaderHasBelowDescription = hasBelowDesc(pinnedHeaderOptions);
  const pinnedFooterHasBelowDescription = hasBelowDesc(pinnedFooterOptions);

  const renderPinnedBlock = (items: ReadonlyArray<SelectOption<T>>, startIndex: number, hasBelowDescBaseline: boolean, placement: "header" | "footer") => {
    if (items.length === 0) return null;
    const showDivider = true;
    return (
      <div
        data-select-pinned={placement === "header" ? "true" : undefined}
        data-select-pinned-footer={placement === "footer" ? "true" : undefined}
        className={cn(
          "shrink-0",
          showDivider &&
            (placement === "header"
              ? "mb-[var(--menu-padding,4px)] border-b border-menu-divider pb-[var(--menu-padding,4px)]"
              : "mt-[var(--menu-padding,4px)] border-t border-menu-divider pt-[var(--menu-padding,4px)]"),
        )}
      >
        {items.map((option, idx) => renderOptionButton(option, startIndex + idx, hasBelowDescBaseline, true))}
      </div>
    );
  };

  const renderOptionButton = (option: SelectOption<T>, flatIndex: number, hasBelowDescriptionBaseline: boolean, isPinnedItem = false) => {
    const isSelected = selectedOption?.value === option.value;
    const isHovered = hoveredIndex === flatIndex && !option.disabled;
    const placement = option.descriptionPlacement ?? descriptionPlacement;
    const isInlineDesc = placement === "inline";
    return (
      <button
        key={option.value}
        ref={node => {
          optionRefs.current[flatIndex] = node;
        }}
        type="button"
        role="option"
        // 按 v0.1.3 基线还原（UIP-0121）：选项按钮显式设置 aria-label={option.label}，使无障碍名称仅含短标题、不拼接下方描述（桌面与手机共用）。
        // 按用户要求不再为下拉选项设置浏览器原生 title 悬停提示。
        aria-label={option.label}
        aria-selected={isSelected}
        disabled={option.disabled}
        data-value={option.value}
        data-pinned={isPinnedItem ? "true" : undefined}
        data-description-placement={placement}
        data-highlighted={isHovered ? "true" : undefined}
        data-selected={isSelected ? "true" : undefined}
        onMouseEnter={() => {
          // 按 v0.1.3 基线还原（UIP-0275 手机连带）：仅精细指针支持悬停灰底，触屏/粗指针不残留悬停底色；滑动期间抑制合成抢选。
          if (!option.disabled && canHoverFinePointer() && !isScrollHoverSuppressed()) {
            setHoveredIndex(flatIndex);
          }
        }}
        onFocus={() => {
          if (!option.disabled) {
            highlightedIndexRef.current = flatIndex;
            setHighlightedIndex(flatIndex);
            highlightedValueRef.current = option.value;
          }
        }}
        onClick={() => commitOption(option)}
        className={cn(
          "elves-focus-ring",
          "flex w-full min-w-0 shrink-0 items-center gap-[var(--menu-item-gap,8px)] rounded-[var(--radius-control,8px)] border-0 bg-transparent",
          "px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)]",
          // DESIGN.md 第 54.1 条：同组存在带下方描述项时统一最小高度基线
          hasBelowDescriptionBaseline ? "min-h-[var(--menu-item-described-height,52px)]" : "min-h-[var(--menu-item-height,32px)]",
          "text-left text-[length:var(--menu-font-size,13px)] leading-[1.4] text-fg cursor-pointer select-none outline-none",
          isHovered && "bg-hover",
          option.disabled && "opacity-45 cursor-not-allowed",
        )}
      >
        {option.icon ? (
          <span className="menu-icon inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full [&>img]:h-full [&>img]:w-full [&>img]:object-contain">
            {option.icon}
          </span>
        ) : null}
        <span
          className={cn(
            "flex min-w-0 flex-1",
            isInlineDesc
              ? "flex-row items-baseline gap-[var(--menu-item-gap,8px)] whitespace-nowrap"
              : "flex-col gap-[var(--menu-label-gap,4px)] [overflow-wrap:anywhere]",
          )}
        >
          {/* 用户明确要求（A27 / UIP-0251，baseline-src style.css:1654-1655）：设置页及公共 Select 下拉菜单长选项名自动换行完整显示，不单行截断；仅同行描述项保持 shrink-0，桌面与手机共用。 */}
          <span className={cn("menu-item-name", isInlineDesc ? "shrink-0" : "min-w-0 [overflow-wrap:anywhere]", option.labelClassName)}>{option.label}</span>
          {option.description ? (
            <span
              className={cn(
                "menu-description block max-w-full min-w-0 truncate text-[length:var(--menu-description-font-size,11px)] leading-[1.5]",
                isInlineDesc && "flex-1",
                isHovered ? "text-fg-secondary" : "text-muted",
              )}
            >
              {option.description}
            </span>
          ) : !isInlineDesc && hasBelowDescriptionBaseline ? (
            /* 用户要求（DESIGN.md 第 54.1 条）：同组存在下方描述项时，无描述项主名称仍固定在第一行、第二行空出（1.5em 与说明行高同步）。 */
            <span
              aria-hidden="true"
              data-slot="menu-description-spacer"
              className="menu-description block h-[1.5em] max-w-full min-w-0 text-[length:var(--menu-description-font-size,11px)] leading-[1.5]"
            />
          ) : null}
        </span>
        {option.shortcut ? (
          <span
            aria-hidden="true"
            className={cn(
              "ml-4 shrink-0 whitespace-nowrap text-[length:var(--menu-description-font-size,11px)] tracking-[0.01em]",
              isHovered ? "text-fg-secondary" : "text-muted",
            )}
          >
            {option.shortcut}
          </span>
        ) : null}
        {showCheck ? (
          <span aria-hidden="true" className="inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center">
            {isSelected ? "✓" : ""}
          </span>
        ) : null}
      </button>
    );
  };

  // 用户明确要求（A27 / UIP-0261，baseline-src style.css:1506）：
  // 触发器数字宽度档位经 CSS 变量 --select-width + w-[var(--select-width)] 接入 360px～760px 连续线性收缩（最小 60px），
  // 不写行内 style.width，确保调用方响应式类名（如桌面/手机断点宽度与 flex 收缩）正常生效不被行内样式压窄。
  const hasNumericWidth = triggerVariant === "default" && typeof width === "number" && Number.isFinite(width);
  const triggerWidthStyle: CSSProperties | undefined =
    hasNumericWidth || style
      ? {
          ...(hasNumericWidth ? ({ "--select-width": `calc(${width} * var(--ui-narrow-unit, 1px))` } as CSSProperties) : {}),
          ...style,
        }
      : undefined;

  // 弹层宽度统一委托 resolveMenuPopupWidthStyle（W-20：搜索框显隐与弹层宽度分开处理，支持 model/trigger/pixel/popupAutoWidth）
  const basePopupWidthStyle = resolveMenuPopupWidthStyle({
    menuWidth,
    menuMinWidth,
    menuMaxWidth,
    searchMode,
    popupAutoWidth,
  });
  const popupStyle = resolveMenuPopupStyle(basePopupWidthStyle, popupMaxHeight);

  const displayLabel = selectedOption?.label ?? (allowEmpty ? placeholder : "暂无可用选项");
  const isEmpty = !selectedOption;
  const triggerTitle = ariaLabel
    ? `${ariaLabel}：${displayLabel}${selectedOption?.description ? ` · ${selectedOption.description}` : ""}`
    : `${displayLabel}${selectedOption?.description ? ` · ${selectedOption.description}` : ""}`;

  // 遵循产品规范「项目选择搜索焦点」及 v0.1.3 基线（UIP-0275 桌面/手机连带）：
  // 仅显式声明 focusSearchOnOpen 的入口在 PC 非键盘展开且有搜索框时自动聚焦搜索框；
  // Android 容器与触屏移动网页不自动唤起软键盘；其余展开路径直接聚焦当前已选/边界可用选项，确保键盘导航起点与焦点同步。
  const resolveInitialFocus = (openType: string): boolean | HTMLElement => {
    const openedFromKeyboard = openedByKeyboardRef.current || openType === "keyboard";
    if (focusSearchOnOpen && searchVisible && !openedFromKeyboard && openType !== "touch" && canAutoFocusSearchOnOpen()) {
      const inputEl = searchInputRef.current;
      if (inputEl) return inputEl;
    }
    const targetIdx = highlightedIndexRef.current;
    if (targetIdx >= 0 && targetIdx < navigableOptions.length) {
      const targetOption = optionRefs.current[targetIdx];
      if (targetOption && !targetOption.disabled) return targetOption;
    }
    const firstEnabled = optionRefs.current.find((el, idx) => idx < navigableOptions.length && el != null && !el.disabled);
    return firstEnabled ?? true;
  };
  const resolvedSearchPlaceholder = searchPlaceholder ?? (searchLabelOnly ? "搜索项目名称" : "搜索选项");
  // 按 6072e9be6 恢复（LP-0820）：旧位置 assets/harness/ui/popup.js:467
  const resolvedSearchLabel = resolveSelectSearchLabel(searchLabel, searchLabelOnly);
  const hasPinnedOptions = pinnedHeaderOptions.length > 0 || pinnedFooterOptions.length > 0;
  const resolvedEmptyText = resolveSelectEmptyText({
    normalizedQuery,
    hasPinned: hasPinnedOptions,
    searchLabelOnly,
    emptyText,
    noMatchText,
    noOptionsText,
  });

  return (
    <BasePopover.Root
      open={currentOpen}
      onOpenChange={(nextOpen, eventDetails) => handleOpenChange(nextOpen, { eventDetails })}
      actionsRef={actionsRef}
      modal={modal}
    >
      <BasePopover.Trigger
        ref={setCombinedTriggerRef}
        id={id}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={currentOpen}
        aria-invalid={invalid || undefined}
        aria-description={`当前选择：${displayLabel}`}
        title={triggerTitle}
        data-value={selectedOption?.value ?? ""}
        data-empty={isEmpty ? "true" : undefined}
        onKeyDown={handleTriggerKeyDown}
        style={triggerWidthStyle}
        className={cn(
          "elves-focus-ring",
          // 按 v0.1.3 基线还原（UIP-0216 / UIP-0280 / UIP-0281）：移除三种触发器变体的 Tailwind transition-* 覆盖，统一沿用 motion-overlays.css @layer base button（background-color/border-color/opacity 0.15s ease，含主题切换 --duration-control-color: 0s 与减少动态效果降级）；default 行高由 triggerSizeClasses 提供 leading-[1.4]。
          triggerVariant === "default" && [
            "inline-flex min-w-[60px] max-w-full shrink-0 items-center justify-between gap-[var(--ui-select-gap,8px)]",
            "rounded-[var(--radius-control,8px)] border border-line bg-composer py-0 text-left text-fg font-normal",
            "whitespace-nowrap cursor-pointer select-none touch-manipulation",
            compact ? "px-[5px]" : "px-[var(--ui-control-pad-x,10px)]",
            hasNumericWidth && "w-[var(--select-width)]",
            width === "full" && "w-full",
            width === "auto" && "w-auto",
            triggerSizeClasses[size],
            // 用户要求（2026-12-21）：去除 Select 触发器 hover 视觉变化，仅保留下拉选项悬停与展开/焦点/无效/禁用态。
            // DESIGN.md 第 42.1 / 42.2 条：展开态统一采用单圈 1px 内描边；键盘焦点由 .elves-focus-ring 按输入模态统一治理
            "aria-[expanded=true]:outline aria-[expanded=true]:outline-1 aria-[expanded=true]:-outline-offset-1 aria-[expanded=true]:outline-focus-ring aria-[expanded=true]:border-transparent aria-[expanded=true]:bg-composer-hover",
            invalid && "border-danger aria-[expanded=true]:outline-danger",
          ],
          // 按 v0.1.3 基线还原（UIP-0113）：ghost-pill 触发器内部间距还原为 8px（对齐 baseline style.css:1510 .select-trigger），桌面与手机共用。
          triggerVariant === "ghost-pill" && [
            "inline-flex min-w-0 max-w-full shrink-0 items-center gap-[8px]",
            "min-h-[30px] rounded-full border border-transparent bg-transparent px-[10px] py-[3px]",
            "text-left text-[length:var(--control-font-size-md,13px)] font-normal leading-[1.3] text-fg",
            "whitespace-nowrap cursor-pointer select-none touch-manipulation",
            "aria-[expanded=true]:bg-hover",
          ],
          triggerVariant === "toolbar-ghost" && [
            "inline-flex min-w-0 max-w-full shrink-0 items-center justify-center gap-[5px]",
            "min-h-[30px] rounded-[7px] border-0 bg-transparent px-[6px] py-[4px]",
            "text-left text-[length:var(--control-font-size-md,13px)] font-normal leading-[1.3] text-muted",
            "whitespace-nowrap cursor-pointer select-none touch-manipulation",
            "aria-[expanded=true]:bg-composer-hover aria-[expanded=true]:text-fg",
          ],
          "disabled:opacity-45 disabled:cursor-not-allowed",
          className,
        )}
      >
        {renderValue ? (
          renderValue(selectedOption)
        ) : (
          <>
            {/* 用户要求所有会话实例的已选项也显示品牌图标；对齐 6072e9be6 features.css:1299,1301,1608：图标 1.15em、图文间距 8px。 */}
            <span className="flex min-w-0 flex-1 items-center gap-[var(--ui-select-gap,8px)]">
              {selectedOption?.icon ? (
                <span className="inline-flex h-[1.15em] w-[1.15em] shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full">
                  {selectedOption.icon}
                </span>
              ) : null}
              <span className={cn("min-w-0 flex-1 truncate", isEmpty && "text-muted")}>{displayLabel}</span>
            </span>
            {/* 按 v0.1.3 基线还原（UIP-0226 / UIP-0279，style.css:1506,1516）：下拉箭头图标继承触发器前景色 var(--text)（暗色 rgb(212, 212, 212)），不弱化为 text-muted，桌面与手机共用。 */}
            {!hideChevron ? <Icon name="chevronDown" size={12} /> : null}
          </>
        )}
      </BasePopover.Trigger>

      <BasePopover.Portal>
        <BasePopover.Positioner side={side} align={resolvedAlign} sideOffset={sideOffset} collisionPadding={8} className={overlayZ.menu}>
          {/* 按 v0.1.3 基线还原（UIP-0277）：移除 Base UI 默认 role="dialog"，恢复 popover="manual" 与 aria-label，使外层容器无显式 role（""）且无障碍树按 HTML-AAM 映射为 axRole="group"（桌面与手机共用），并以 relative/inset-auto/m-0/h-auto/w-auto 中和 UA [popover] 默认定位与尺寸。 */}
          {/* 按 v0.1.3 基线还原（UIP-0112 / UIP-0276，ui/popup.js:628 & style.css:1632）：Select 弹层默认 max-height 360px（min(360px, 80dvh)）并挂接菜单层级 z-index（常规 200 / 模态 520），桌面与手机共用。 */}
          <BasePopover.Popup
            ref={popupRef}
            role={undefined}
            popover="manual"
            aria-label={ariaLabel || undefined}
            initialFocus={resolveInitialFocus}
            onKeyDown={handlePopupKeyDown}
            style={popupStyle}
            className={cn(
              "elves-menu-popup relative inset-auto m-0 flex h-auto w-auto max-h-[min(360px,var(--popup-max-height,80dvh))] max-w-[calc(100vw-16px)] flex-col overflow-hidden outline-none",
              overlayZ.menu,
              "font-sans text-[length:var(--menu-font-size,13px)] leading-[1.4]",
              menuClassName,
            )}
          >
            <MenuPopupHeader title={title} titleClassName={titleClassName} help={help} popupHelpAfterTitle={popupHelpAfterTitle} />

            {searchVisible ? (
              <div className="shrink-0 p-[var(--menu-padding,4px)]">
                {/* 按 v0.1.3 基线还原（UIP-0114）：下拉选择菜单搜索框不渲染前置放大镜图标，保持 8px 左右内边距与 12px/1.4 行高。 */}
                <SearchInput
                  key={`select-search-${searchSessionIdRef.current}`}
                  ref={searchInputRef}
                  aria-label={resolvedSearchLabel}
                  placeholder={resolvedSearchPlaceholder}
                  {...searchInputProps}
                  onCompositionStart={handleCompositionStart}
                />
              </div>
            ) : null}

            {notePosition === "top" ? <MenuPopupNote note={note} className={noteClassName} /> : null}

            <div
              ref={listboxRef}
              role="listbox"
              aria-label={ariaLabel}
              onMouseLeave={() => {
                setHoveredIndex(-1);
              }}
              className="flex min-h-0 flex-1 flex-col overflow-hidden"
            >
              {/* 用户要求：固定选项可置顶或置底（如「不在项目中工作」），不随搜索过滤消失也不随列表滚动滚走 */}
              {renderPinnedBlock(pinnedHeaderOptions, 0, pinnedHeaderHasBelowDescription, "header")}

              <div
                ref={listRef}
                data-select-list="true"
                onScroll={event => {
                  savedScrollTopRef.current = event.currentTarget.scrollTop;
                }}
                className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
              >
                {filteredRegularOptions.length === 0 ? (
                  <div className="menu-empty px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)] text-left text-[length:var(--menu-description-font-size,11px)] leading-[1.5] text-muted">
                    {resolvedEmptyText}
                  </div>
                ) : (
                  sections.map((section, sectionIdx) => (
                    <MenuSectionGroup key={section.group || `group-${sectionIdx}`} group={section.group} showSeparator={sectionIdx > 0}>
                      {section.items.map(({ entry: option, flatIndex }) => renderOptionButton(option, flatIndex, section.hasBelowDescription, false))}
                    </MenuSectionGroup>
                  ))
                )}
              </div>

              {renderPinnedBlock(pinnedFooterOptions, pinnedFooterStartIndex, pinnedFooterHasBelowDescription, "footer")}
            </div>

            <MenuPopupTail
              note={note}
              notePosition={notePosition}
              noteClassName={noteClassName}
              help={help}
              popupHelpAfterTitle={popupHelpAfterTitle}
              footer={footer}
            />
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}
