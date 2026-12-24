import { Menu as BaseMenu } from "@base-ui/react/menu";
import { Popover as BasePopover } from "@base-ui/react/popover";
import {
  type ButtonHTMLAttributes,
  type CSSProperties,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
  isValidElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cn } from "../lib/cn";
import { useAutoMenuHorizontalAlign } from "../lib/useAutoMenuAlign";
import { Icon } from "./Icon";
import { isScrollHoverSuppressed } from "./hoverIntentGate";
import { SearchInput } from "./Input";
import { useOverlayZIndex } from "./OverlayLayerContext";
import {
  MENU_SEARCH_AUTO_THRESHOLD,
  MODEL_MENU_MAX_WIDTH,
  MODEL_MENU_MIN_WIDTH,
  type MenuDescriptionPlacement,
  type MenuHelpConfig,
  type MenuNotePosition,
  type MenuPopoverControlProps,
  type MenuSearchMode,
  type MenuWidthStrategy,
  type PopupTabNavigationResult,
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
 * 公共菜单内容（对齐原 assets/harness/ui/menu-parts.js 与 ui/popup.js）：
 * 用户要求排除常驻分组菜单：仅显式接入公共菜单组件的弹出内容采用统一字号、图标与状态。
 *
 * 用户要求搜索参数只有关闭/自动/显示三档，默认关闭；自动按搜索前候选数判断，9 项起显示。
 * 本次展开中已显示则保留到关闭，避免筛选或异步刷新减少条目后输入框消失；显式关闭仍优先。
 */
export {
  MENU_SEARCH_AUTO_THRESHOLD,
  MODEL_MENU_MAX_WIDTH,
  MODEL_MENU_MIN_WIDTH,
  findTypeaheadOptionIndex,
  resolvePopupTabNavigation,
  type MenuDescriptionPlacement,
  type MenuHelpConfig,
  type MenuNotePosition,
  type MenuSearchMode,
  type MenuWidthStrategy,
  type PopupTabNavigationResult,
};

export function shouldShowMenuSearch(mode: MenuSearchMode = "off", candidateCount = 0, wasVisible = false): boolean {
  return mode === "on" || (mode === "auto" && (wasVisible || candidateCount >= MENU_SEARCH_AUTO_THRESHOLD));
}

// 按 v0.1.3 基线还原（UIP-0021 / UIP-0085 / UIP-0112 / UIP-0201 / UIP-0276，baseline-src ui/popup.js:628）：
// 统一弹出菜单默认最大高度上限 360px（并与 80dvh 视口高度取小，桌面与手机共用）。
export const DEFAULT_POPUP_MAX_HEIGHT = 360;

export interface ResolveMenuPopupWidthOptions {
  menuWidth?: MenuWidthStrategy;
  menuMinWidth?: number;
  menuMaxWidth?: number;
  searchMode?: MenuSearchMode;
  /** 是否按内容自适应宽度（未指定固定像素宽度时默认 true，避免搜索框自动显隐导致宽度跳动） */
  popupAutoWidth?: boolean;
}

/**
 * 统一解析 Select 与 PopoverMenu 的弹层宽度样式（W-20）：
 * - 搜索框显隐（searchVisible）与弹层宽度分开处理：仅按业务声明的 searchMode（"auto"/"on" 为 300px，"off" 为 200px）确定基准宽度，
 *   不随自动搜索框出现或消失反复跳动；
 * - "model" 统一应用 250px～350px 自适应范围（MODEL_MENU_MIN_WIDTH ~ MODEL_MENU_MAX_WIDTH）；
 * - 开启 popupAutoWidth 时以最小宽度为下限随内容扩展（width: max-content），受最大宽度与视口两侧各 8px 留白约束。
 */
export function resolveMenuPopupWidthStyle({
  menuWidth = "auto",
  menuMinWidth,
  menuMaxWidth,
  searchMode = "off",
  popupAutoWidth,
}: ResolveMenuPopupWidthOptions = {}): CSSProperties {
  if (menuWidth === "model") {
    const minW = menuMinWidth ?? MODEL_MENU_MIN_WIDTH;
    const maxW = Math.max(menuMaxWidth ?? MODEL_MENU_MAX_WIDTH, minW);
    return {
      width: "max-content",
      minWidth: `${minW}px`,
      maxWidth: `min(${maxW}px, calc(100vw - 16px))`,
    };
  }

  if (menuWidth === "trigger") {
    return {
      minWidth: "var(--anchor-width)",
      maxWidth: menuMaxWidth !== undefined ? `min(${menuMaxWidth}px, calc(100vw - 16px))` : "calc(100vw - 16px)",
    };
  }

  if (typeof menuWidth === "number" && Number.isFinite(menuWidth)) {
    if (popupAutoWidth) {
      const minW = menuMinWidth ?? menuWidth;
      return {
        width: "max-content",
        minWidth: `${minW}px`,
        maxWidth: menuMaxWidth !== undefined ? `min(${Math.max(menuMaxWidth, minW)}px, calc(100vw - 16px))` : "calc(100vw - 16px)",
      };
    }
    return {
      width: `min(${menuWidth}px, calc(100vw - 16px))`,
      ...(menuMinWidth !== undefined ? { minWidth: `${menuMinWidth}px` } : {}),
      ...(menuMaxWidth !== undefined ? { maxWidth: `min(${menuMaxWidth}px, calc(100vw - 16px))` } : {}),
    };
  }

  const preferredWidth = menuMinWidth ?? (searchMode === "off" ? 200 : 300);
  // 对齐 6072e9be6 ui/popup.js:766-780：仅显式开启 popupAutoWidth=true 时按内容撑开（width: max-content），
  // 普通 Select / 菜单默认取 max(触发器宽度, preferredWidth)，确保宽触发器（如 240px）展开后不比自身更窄。
  if (popupAutoWidth === true) {
    return {
      width: "max-content",
      minWidth: `min(${preferredWidth}px, calc(100vw - 16px))`,
      maxWidth: menuMaxWidth !== undefined ? `min(${Math.max(menuMaxWidth, preferredWidth)}px, calc(100vw - 16px))` : "calc(100vw - 16px)",
    };
  }

  return {
    width: `min(max(var(--anchor-width, 0px), ${preferredWidth}px), calc(100vw - 16px))`,
    ...(menuMaxWidth !== undefined ? { maxWidth: `min(${Math.max(menuMaxWidth, preferredWidth)}px, calc(100vw - 16px))` } : {}),
  };
}

/* ---------- 底层 Base UI Menu 原语封装（内置 OPT-002 0ms 开 / 120ms 退场动效） ---------- */

export const MenuRoot = BaseMenu.Root;
export const MenuTrigger = BaseMenu.Trigger;
export const MenuGroup = BaseMenu.Group;

export interface MenuContentProps extends Omit<BaseMenu.Popup.Props, "className"> {
  side?: BaseMenu.Positioner.Props["side"];
  align?: BaseMenu.Positioner.Props["align"];
  sideOffset?: number;
  collisionPadding?: number;
  positionerClassName?: string;
  className?: string;
  ref?: Ref<HTMLDivElement>;
}

export function MenuContent({
  side = "bottom",
  align = "start",
  sideOffset = 4,
  collisionPadding = 8,
  positionerClassName,
  className,
  children,
  ref,
  ...props
}: MenuContentProps) {
  const overlayZ = useOverlayZIndex();
  return (
    <BaseMenu.Portal>
      <BaseMenu.Positioner
        side={side}
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(overlayZ.menu, positionerClassName)}
      >
        <BaseMenu.Popup
          ref={ref}
          className={cn(
            // 按 v0.1.3 基线还原（UIP-0021 / UIP-0065 / UIP-0085 / UIP-0201）：默认 max-height 360px（min(360px, 80dvh)）并挂接菜单 z-index 层级。
            "elves-menu-popup relative flex max-h-[min(360px,var(--popup-max-height,80dvh))] min-w-[180px] max-w-[calc(100vw-16px)] flex-col overflow-hidden outline-none",
            overlayZ.menu,
            "font-sans text-[length:var(--menu-font-size,13px)] leading-[1.4]",
            className,
          )}
          {...props}
        >
          {children}
        </BaseMenu.Popup>
      </BaseMenu.Positioner>
    </BaseMenu.Portal>
  );
}

export interface MenuItemProps extends Omit<BaseMenu.Item.Props, "className"> {
  danger?: boolean;
  className?: string;
  ref?: Ref<HTMLDivElement>;
}

export function MenuItem({ danger = false, className, ref, ...props }: MenuItemProps) {
  return (
    <BaseMenu.Item
      ref={ref}
      className={cn(
        "elves-focus-ring",
        "flex w-full min-w-0 shrink-0 items-center gap-[var(--menu-item-gap,8px)] rounded-[var(--radius-control,8px)] border-0 bg-transparent",
        "min-h-[var(--menu-item-height,32px)] px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)]",
        "text-left text-[length:var(--menu-font-size,13px)] leading-[1.4] text-fg cursor-pointer select-none outline-none",
        "data-[highlighted]:bg-hover",
        "data-[disabled]:opacity-45 data-[disabled]:cursor-not-allowed data-[disabled]:data-[highlighted]:bg-transparent",
        danger && "text-danger-text",
        className,
      )}
      {...props}
    />
  );
}

export interface MenuGroupLabelProps extends Omit<BaseMenu.GroupLabel.Props, "className"> {
  className?: string;
  ref?: Ref<HTMLDivElement>;
}

export function MenuGroupLabel({ className, ref, ...props }: MenuGroupLabelProps) {
  return (
    <BaseMenu.GroupLabel
      ref={ref}
      className={cn(
        "shrink-0 px-[var(--menu-item-padding-inline,10px)] pt-[5px] pb-[3px]",
        "text-[length:var(--menu-description-font-size,11px)] leading-[1.4] text-muted select-none",
        className,
      )}
      {...props}
    />
  );
}

export interface MenuSeparatorProps extends Omit<BaseMenu.Separator.Props, "className"> {
  className?: string;
  ref?: Ref<HTMLDivElement>;
}

export function MenuSeparator({ className, ref, ...props }: MenuSeparatorProps) {
  return <BaseMenu.Separator ref={ref} className={cn("my-[var(--menu-padding,4px)] h-px shrink-0 bg-menu-divider", className)} {...props} />;
}

export interface MenuButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  icon?: ReactNode;
  label?: ReactNode;
  children?: ReactNode;
  danger?: boolean;
  ref?: Ref<HTMLButtonElement>;
}

/**
 * 菜单内居中独立按钮（对齐原 ui/menu-parts.js createMenuButton / .menu-button）：
 * 按普通 Button 的 5px 图文间距、左右 10px 内边距整体水平垂直居中，高度沿用公共菜单行高。
 */
export function MenuButton({ icon, label, children, danger = false, type = "button", className, ref, ...props }: MenuButtonProps) {
  const content = children ?? label;
  return (
    <button
      ref={ref}
      type={type}
      className={cn(
        "elves-focus-ring menu-button",
        "inline-flex w-full min-h-[var(--menu-item-height,32px)] shrink-0 items-center justify-center gap-[5px]",
        "rounded-[var(--radius-control,8px)] border-0 bg-transparent px-[10px] py-[5px]",
        "text-center font-sans text-[length:var(--menu-font-size,13px)] leading-[1.4] text-fg select-none cursor-pointer outline-none",
        "hover:enabled:bg-hover disabled:opacity-45 disabled:cursor-not-allowed",
        danger && "text-danger-text",
        className,
      )}
      {...props}
    >
      {icon ? <span className="inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full">{icon}</span> : null}
      {content !== undefined && content !== null ? <span className="min-w-0 truncate">{content}</span> : null}
    </button>
  );
}

export interface MenuHelpLinkProps {
  help: MenuHelpConfig;
  inHeader?: boolean;
  className?: string;
}

/**
 * 菜单帮助外链（对齐原 ui/menu-parts.js createMenuHelp / .menu-help）：使用说明字号与外链图标，不可拖选。
 */
export function MenuHelpLink({ help, inHeader = false, className }: MenuHelpLinkProps) {
  return (
    <a
      href={help.href}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        "elves-focus-ring menu-help",
        "inline-flex items-center gap-[5px] text-[length:var(--menu-description-font-size,11px)] leading-[1.5] text-muted no-underline select-none",
        "rounded-[var(--radius-control,8px)] hover:bg-hover hover:text-fg-secondary",
        inHeader
          ? "shrink-0 min-h-[var(--menu-item-height,32px)] py-[var(--menu-item-padding-block,5px)] pr-[var(--menu-item-padding-inline,10px)] pl-0 whitespace-nowrap"
          : "shrink-0 px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)]",
        help.className,
        className,
      )}
    >
      <span>{help.label}</span>
      <Icon name="externalLink" size="1em" />
    </a>
  );
}

/**
 * 弹层顶部标题与帮助栏（供 Select 与 PopoverMenu 共用，W-21）：
 * 用户要求 Codex 顶部标题与“了解更多”同一行（.popup-header）；窄屏优先保留帮助入口，标题单行省略，
 * 且按用户要求不再设置浏览器原生 title 悬停提示。
 */
export function MenuPopupHeader({
  title,
  help,
  popupHelpAfterTitle = false,
  titleClassName,
}: {
  title?: string;
  help?: MenuHelpConfig;
  popupHelpAfterTitle?: boolean;
  titleClassName?: string;
}) {
  if (!title && !(help && popupHelpAfterTitle)) return null;

  if (title && help && popupHelpAfterTitle) {
    return (
      <div data-popup-header="true" className="popup-header flex min-w-0 shrink-0 items-center gap-[var(--menu-item-gap,8px)] border-b border-menu-divider">
        <div
          className={cn(
            "popup-title min-w-0 flex-1 truncate py-[var(--menu-item-padding-block,5px)] pl-[var(--menu-item-padding-inline,10px)] pr-0 text-[length:var(--menu-font-size,13px)] leading-[1.4] text-fg select-none",
            titleClassName,
          )}
        >
          {title}
        </div>
        <MenuHelpLink help={help} inHeader />
      </div>
    );
  }

  return (
    <>
      {title ? (
        <div
          className={cn(
            "popup-title shrink-0 px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)] text-[length:var(--menu-font-size,13px)] leading-[1.4] text-fg select-none",
            titleClassName,
          )}
        >
          {title}
        </div>
      ) : null}
      {help && popupHelpAfterTitle ? <MenuHelpLink help={help} /> : null}
    </>
  );
}

export function MenuPopupNote({ note, className }: { note?: ReactNode; className?: string }) {
  if (note === undefined || note === null || note === "") return null;
  // 独立说明块保持多行可读且允许用户选中复制（不对其施加 select-none 或单行省略）。
  return (
    <div
      data-popup-note="true"
      className={cn(
        "popup-note shrink-0 px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)] text-[length:var(--menu-description-font-size,11px)] leading-[1.5] text-muted break-words",
        className,
      )}
    >
      {note}
    </div>
  );
}

/** 菜单分组容器（供 PopoverMenu 与 Select 共用，含分组分隔线与禁选标题）。 */
export function MenuSectionGroup({ group, showSeparator, children }: { group: string; showSeparator: boolean; children: ReactNode }) {
  return (
    <div role="group" aria-label={group || undefined} className="min-w-0">
      {group ? (
        <>
          {showSeparator ? <div role="separator" className="my-[var(--menu-padding,4px)] h-px bg-menu-divider" /> : null}
          <div className="px-[var(--menu-item-padding-inline,10px)] pt-[5px] pb-[3px] text-[length:var(--menu-description-font-size,11px)] leading-[1.4] text-muted select-none">
            {group}
          </div>
        </>
      ) : null}
      {children}
    </div>
  );
}

/** 菜单底部说明、帮助外链与操作区（供 PopoverMenu 与 Select 共用）。 */
export function MenuPopupTail({
  note,
  notePosition,
  noteClassName,
  help,
  popupHelpAfterTitle,
  footer,
}: {
  note?: ReactNode;
  notePosition: MenuNotePosition;
  noteClassName?: string;
  help?: MenuHelpConfig;
  popupHelpAfterTitle: boolean;
  footer?: ReactNode;
}) {
  return (
    <>
      {notePosition !== "top" ? <MenuPopupNote note={note} className={noteClassName} /> : null}
      {help && !popupHelpAfterTitle ? <MenuHelpLink help={help} /> : null}
      {footer ? <div className="shrink-0 border-t border-menu-divider pt-[var(--menu-padding,4px)]">{footer}</div> : null}
    </>
  );
}

/* ---------- 底层 Base UI Popover 原语封装（内置 OPT-002 0ms 开 / 120ms 退场动效） ---------- */

export const PopoverRoot = BasePopover.Root;
export const PopoverTrigger = BasePopover.Trigger;
export const PopoverClose = BasePopover.Close;

export interface PopoverContentProps extends Omit<BasePopover.Popup.Props, "className"> {
  side?: BasePopover.Positioner.Props["side"];
  align?: BasePopover.Positioner.Props["align"];
  /** 自定义定位锚点（含虚拟 DOMRect 锚点，如会话主菜单按主会话区域边界定位）。 */
  positionerAnchor?: BasePopover.Positioner.Props["anchor"];
  /** 复合菜单（如模型菜单、显示模型多选）未显式传 align 时传入触发器 ref，共享 65%/35% 水平展开方向与动态重算。 */
  anchorRef?: RefObject<HTMLElement | null>;
  /** 配合 anchorRef 使用：控制展开期间的动态重定位监听（未传时随挂载态默认生效）。 */
  open?: boolean;
  sideOffset?: number;
  collisionPadding?: number;
  positionerClassName?: string;
  className?: string;
  ref?: Ref<HTMLDivElement>;
}

export function PopoverContent({
  side = "bottom",
  align,
  positionerAnchor,
  anchorRef,
  open = true,
  sideOffset = 4,
  collisionPadding = 8,
  positionerClassName,
  className,
  children,
  ref,
  ...props
}: PopoverContentProps) {
  const overlayZ = useOverlayZIndex();
  const fallbackAnchorRef = useRef<HTMLElement | null>(null);
  const { align: resolvedAlign } = useAutoMenuHorizontalAlign({
    open: Boolean(anchorRef) && open,
    explicitAlign: align ?? (anchorRef ? undefined : "start"),
    triggerRef: anchorRef ?? fallbackAnchorRef,
    side,
  });
  return (
    <BasePopover.Portal>
      <BasePopover.Positioner
        anchor={positionerAnchor}
        side={side}
        align={resolvedAlign}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(overlayZ.menu, positionerClassName)}
      >
        <BasePopover.Popup
          ref={ref}
          className={cn(
            "elves-menu-popup flex max-h-[var(--popup-max-height,80dvh)] max-w-[calc(100vw-16px)] flex-col overflow-hidden outline-none",
            "font-sans text-[length:var(--menu-font-size,13px)] leading-[1.4]",
            className,
          )}
          {...props}
        >
          {children}
        </BasePopover.Popup>
      </BasePopover.Positioner>
    </BasePopover.Portal>
  );
}

/* ---------- 高阶组合菜单 PopoverMenu（支持 searchMode="off"|"auto"|"on"、IME 防护、标题/帮助/说明、inline 描述与重绘保稳） ---------- */

export interface PopoverMenuItem {
  id: string;
  label: string;
  /** 按 v0.1.3 基线还原（UIP-0196 / ui/menu-parts.js:158）：可选覆盖菜单项无障碍名称，默认仅使用 label 不拼接描述文本 */
  ariaLabel?: string;
  /** 可选原生悬停提示（用于超长命令/规则文本单行截断时查看完整原文） */
  title?: string;
  description?: string;
  /** 说明位置：默认 "below" 换行居下；“＋”定时发送、压缩与目标显式传 "inline" 同行显示 */
  descriptionPlacement?: MenuDescriptionPlacement;
  icon?: ReactNode;
  shortcut?: string;
  group?: string;
  selected?: boolean;
  danger?: boolean;
  disabled?: boolean;
  /** 额外搜索关键字（与 label、description 合并参与过滤，searchLabelOnly=true 时自动忽略） */
  keywords?: ReadonlyArray<string>;
  /** 单项覆盖：仅按 label 匹配 */
  searchLabelOnly?: boolean;
  /** 按 v0.1.3 基线还原（UIP-0081 / UIP-0086）：支持暴露 menuitemcheckbox / menuitemradio 语义角色与 aria-checked 状态 */
  role?: "menuitem" | "menuitemcheckbox" | "menuitemradio";
  /** 便捷声明复选菜单项（等价于 role="menuitemcheckbox" 并按 selected 输出 aria-checked） */
  checkable?: boolean;
  /** 对齐基线 6072e9be6 ui/popup.js：点击后保持菜单展开（用于多选切换） */
  keepOpen?: boolean;
  onSelect?: () => void;
}

export interface PopoverMenuProps extends MenuPopoverControlProps {
  /** 触发器元素（ReactElement 将直接通过 render prop 绑定，避免嵌套 button） */
  trigger: ReactElement | string;
  /** 若 trigger 不是原生 <button>，可显式设为 false */
  nativeTriggerButton?: boolean;
  items: ReadonlyArray<PopoverMenuItem>;
  onSelect?: (item: PopoverMenuItem) => void;
  /** 菜单顶部标题 */
  title?: string;
  /** 菜单说明块（如权限说明） */
  note?: ReactNode;
  /** 说明块位置：默认 "bottom"；Claude 权限菜单传 "top" 置于选项上方 */
  notePosition?: MenuNotePosition;
  /** 帮助外链配置 */
  help?: MenuHelpConfig;
  /** 标题与帮助同时存在时合并为单行 .popup-header */
  popupHelpAfterTitle?: boolean;
  /** 菜单项默认说明排列方向（默认 "below"，单项 descriptionPlacement 可覆盖） */
  descriptionPlacement?: MenuDescriptionPlacement;
  /** 是否保留勾选等宽占位（默认当任一项声明 selected 时开启；显式传 false 隐藏） */
  showCheck?: boolean;
  /** 按 v0.1.3 基线还原（UIP-0083 / UIP-0084）：菜单项左侧图标色阶，默认继承按钮前景色；传 "muted" 使用次要文字色 var(--muted) */
  iconTone?: "inherit" | "muted";
  /** 可选底部操作区（如居中 MenuButton） */
  footer?: ReactNode;
  /** 搜索框模式：off(关闭) | auto(>=9项自动开启且本次展开不消失) | on(始终开启) */
  searchMode?: MenuSearchMode;
  /** 按 6072e9be6 恢复（LP-0170）：旧位置 assets/harness/ui/popup.js:527；显式提供时允许在强制搜索/空目录下构造自定义菜单项 */
  selectCustomOption?: (query: string) => PopoverMenuItem | null | undefined;
  /** 仅按主标签匹配（不匹配 description / keywords） */
  searchLabelOnly?: boolean;
  searchPlaceholder?: string;
  searchLabel?: string;
  emptyText?: string;
  /** 弹层宽度策略（与 Select 对齐）：未指定时按 searchMode 与 popupAutoWidth 自动适配 */
  menuWidth?: MenuWidthStrategy;
  menuMinWidth?: number;
  menuMaxWidth?: number;
  /** 弹层最大高度覆写（默认 360px，仍受视口 --popup-max-height 钳制） */
  popupMaxHeight?: number | string;
  /** 开启按内容自适应宽度（默认 true） */
  popupAutoWidth?: boolean;
  widthClassName?: string;
  className?: string;
  menuLabel?: string;
}

function matchesMenuQuery(item: PopoverMenuItem, normalizedQuery: string, globalLabelOnly: boolean): boolean {
  if (!normalizedQuery) return true;
  if (item.label.toLowerCase().includes(normalizedQuery)) return true;
  if (globalLabelOnly || item.searchLabelOnly) return false;
  if (item.description && item.description.toLowerCase().includes(normalizedQuery)) return true;
  if (item.keywords?.some(keyword => keyword.toLowerCase().includes(normalizedQuery))) return true;
  return false;
}

// 按 6072e9be6 恢复（LP-0170）：旧位置 assets/harness/ui/popup.js:518-528；
// 过滤菜单项并在显式提供 selectCustomOption 时追加目录外自定义项（不与已有项重复）。
export function resolvePopoverMenuFilteredItems(params: {
  readonly items: readonly PopoverMenuItem[];
  readonly appliedQuery: string;
  readonly searchLabelOnly?: boolean;
  readonly selectCustomOption?: (query: string) => PopoverMenuItem | null | undefined;
}): PopoverMenuItem[] {
  const normalizedQuery = params.appliedQuery.trim().toLowerCase();
  const filtered = params.items.filter(item => matchesMenuQuery(item, normalizedQuery, Boolean(params.searchLabelOnly)));
  const custom = params.selectCustomOption?.(params.appliedQuery);
  if (custom && !params.items.some(item => item.id === custom.id)) {
    filtered.push(custom);
  }
  return filtered;
}

export function PopoverMenu({
  trigger,
  nativeTriggerButton = true,
  items,
  onSelect,
  title,
  note,
  notePosition = "bottom",
  help,
  popupHelpAfterTitle = false,
  descriptionPlacement = "below",
  showCheck,
  iconTone = "inherit",
  footer,
  searchMode = "off",
  selectCustomOption,
  searchLabelOnly = false,
  searchPlaceholder = "搜索选项",
  searchLabel = "搜索菜单项",
  emptyText,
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
  widthClassName,
  className,
  menuLabel,
}: PopoverMenuProps) {
  const overlayZ = useOverlayZIndex();
  const isControlled = open !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const currentOpen = isControlled ? open : uncontrolledOpen;

  const [highlightedIndex, setHighlightedIndex] = useState(0);
  // 对齐 6072e9be6 ui/popup.js：鼠标指针点击打开菜单时不默认给首项刷灰底，仅键盘导航或鼠标滑入项时才呈现悬停高亮。
  const [highlightVisualActive, setHighlightVisualActive] = useState(false);

  const triggerElRef = useRef<HTMLElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const highlightedIdRef = useRef<string | null>(null);
  const savedScrollTopRef = useRef(0);
  const prevOpenRef = useRef(currentOpen);

  // 对齐产品规范（docs/product-standards/core/product-behavior.md#弹出菜单的水平展开方向）：
  // 通用菜单默认按可视区域左 65% / 右 35% 决定水平展开方向并动态重定位；调用方显式传 align（如 Open in 固定向左）时锁定不覆写。
  const { align: resolvedAlign, syncNow: syncAutoAlign } = useAutoMenuHorizontalAlign({
    open: currentOpen,
    explicitAlign: align,
    triggerRef: triggerElRef,
    side,
  });

  const eligibleCount = items.reduce((count, item) => (item.disabled ? count : count + 1), 0);

  const {
    appliedQuery,
    searchVisible,
    searchInputRef,
    isComposingRef,
    searchSessionIdRef,
    searchFocusRemovedRef,
    resetSearch,
    initSearchOnOpen,
    searchInputProps,
  } = useMenuSearchSession({
    open: currentOpen,
    searchMode,
    eligibleCount,
    popupRef,
    onQueryCommitted: nextValue => {
      savedScrollTopRef.current = 0;
      const nextFiltered = resolvePopoverMenuFilteredItems({
        items,
        appliedQuery: nextValue,
        searchLabelOnly,
        selectCustomOption,
      });
      const firstEnabled = nextFiltered.findIndex(item => !item.disabled);
      const nextIdx = firstEnabled >= 0 ? firstEnabled : 0;
      setHighlightedIndex(nextIdx);
      highlightedIdRef.current = nextFiltered[nextIdx]?.id ?? null;
      if (listRef.current) {
        listRef.current.scrollTop = 0;
      }
    },
  });

  const resetSessionState = () => {
    resetSearch();
    highlightedIdRef.current = null;
    savedScrollTopRef.current = 0;
    setHighlightedIndex(0);
  };

  // 监听受控/非受控 open 由 true -> false 时统一清理搜索与滚动状态
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = currentOpen;
    if (wasOpen && !currentOpen) {
      resetSessionState();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentOpen]);

  const handleOpenChange = (nextOpen: boolean, eventDetails?: BasePopover.Root.ChangeEventDetails) => {
    // 中文输入法组字期间按下 Esc 仅用于取消输入法候选，拦截 Base UI Popover 关闭弹层。
    if (!nextOpen && eventDetails?.reason === "escape-key" && isComposingRef.current) {
      eventDetails.cancel();
      return;
    }
    if (!isControlled) {
      setUncontrolledOpen(nextOpen);
    }
    if (nextOpen) {
      syncAutoAlign();
      initSearchOnOpen();
      setHighlightVisualActive(false);
      savedScrollTopRef.current = 0;
      const initialIdx = Math.max(
        0,
        items.findIndex(item => item.selected && !item.disabled),
      );
      const fallbackIdx =
        initialIdx >= 0 && items[initialIdx]?.selected
          ? initialIdx
          : Math.max(
              0,
              items.findIndex(item => !item.disabled),
            );
      setHighlightedIndex(fallbackIdx);
      highlightedIdRef.current = items[fallbackIdx]?.id ?? null;
    } else {
      setHighlightVisualActive(false);
      resetSessionState();
    }
    onOpenChange?.(nextOpen);
  };

  useMenuOverlayDismiss({
    open: currentOpen,
    isComposingRef,
    onClose: () => handleOpenChange(false),
    popupRef,
    triggerRef: triggerElRef,
  });

  const normalizedQuery = appliedQuery.trim().toLowerCase();
  const filteredItems = resolvePopoverMenuFilteredItems({
    items,
    appliedQuery,
    searchLabelOnly,
    selectCustomOption,
  });
  const showCheckSlot = showCheck ?? items.some(item => item.selected !== undefined);

  // 同步当前高亮项的稳定标识，供选项动态重绘时精确恢复焦点与滚动位置（W-22）
  const activeHighlightedItem = filteredItems[highlightedIndex];
  if (activeHighlightedItem && !activeHighlightedItem.disabled) {
    highlightedIdRef.current = activeHighlightedItem.id;
  }

  // 用户要求动态重绘按稳定标识恢复有效焦点，并保留选项区阅读位置（scrollTop）：
  // 当后台刷新变更列表顺序或增删项时，不重置 scrollTop 也不让焦点跌落，失效项仅平移焦点而不修改选中值。
  const itemsIdentitySignature = filteredItems.map(item => `${item.id}:${item.disabled ? 1 : 0}:${item.selected ? 1 : 0}`).join("\0");
  useLayoutEffect(() => {
    if (!currentOpen) return;
    const listEl = listRef.current;
    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    const focusInList = Boolean(listEl && activeEl && listEl.contains(activeEl));
    const restoreFocus = searchFocusRemovedRef.current || focusInList;
    searchFocusRemovedRef.current = false;
    const focusedId = focusInList ? ((activeEl as HTMLElement | null)?.dataset?.itemId ?? null) : null;
    const targetId = focusedId ?? highlightedIdRef.current;

    let nextIdx = targetId != null ? filteredItems.findIndex(item => item.id === targetId && !item.disabled) : -1;
    if (nextIdx < 0) {
      nextIdx = filteredItems.findIndex(item => item.selected && !item.disabled);
    }
    if (nextIdx < 0) {
      nextIdx = filteredItems.findIndex(item => !item.disabled);
    }
    if (nextIdx >= 0) {
      highlightedIdRef.current = filteredItems[nextIdx]?.id ?? null;
      if (nextIdx !== highlightedIndex) {
        setHighlightedIndex(nextIdx);
      }
      if (restoreFocus) {
        const targetBtn = itemRefs.current[nextIdx];
        if (targetBtn && !targetBtn.disabled && targetBtn !== activeEl) {
          targetBtn.focus({ preventScroll: true });
        }
      }
    } else if (highlightedIndex !== -1) {
      highlightedIdRef.current = null;
      setHighlightedIndex(-1);
    }

    if (listEl && listEl.scrollTop !== savedScrollTopRef.current) {
      listEl.scrollTop = savedScrollTopRef.current;
    }
    // 仅在展开态、搜索可见性切换或列表标识结构变化时重对齐，避免干预用户正常按键导航
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentOpen, itemsIdentitySignature, searchVisible]);

  // 按 group 分组并计算同组描述高度基线（DESIGN.md 第 54.1 条）：
  // 用户要求同一菜单组内菜单项高度保持统一：无描述项不填充假文案、直接留空，仅含 below 描述的组采用等高基线，inline 项不拉高整组。
  const { sections } = groupMenuEntriesBySection(filteredItems, descriptionPlacement, 0);

  const activateItem = (item: PopoverMenuItem) => {
    if (item.disabled) return;
    item.onSelect?.();
    onSelect?.(item);
    if (!item.keepOpen) handleOpenChange(false);
  };

  const highlightItemAt = (index: number) => {
    setHighlightVisualActive(true);
    setHighlightedIndex(index);
    highlightedIdRef.current = filteredItems[index]?.id ?? null;
    itemRefs.current[index]?.scrollIntoView({ block: "nearest" });
  };

  const handlePopupKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (guardPopupImeKeyDown(event, isComposingRef.current)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = findNextEnabledMenuIndex(filteredItems, highlightedIndex, 1);
      if (next >= 0) highlightItemAt(next);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      const prev = findNextEnabledMenuIndex(filteredItems, highlightedIndex, -1);
      if (prev >= 0) highlightItemAt(prev);
    } else if (event.key === "Home" && document.activeElement !== searchInputRef.current) {
      event.preventDefault();
      const first = filteredItems.findIndex(item => !item.disabled);
      if (first >= 0) highlightItemAt(first);
    } else if (event.key === "End" && document.activeElement !== searchInputRef.current) {
      event.preventDefault();
      for (let i = filteredItems.length - 1; i >= 0; i -= 1) {
        if (!filteredItems[i]?.disabled) {
          highlightItemAt(i);
          break;
        }
      }
    } else if (event.key === "Enter") {
      const active = highlightedIndex >= 0 ? filteredItems[highlightedIndex] : undefined;
      if (active && !active.disabled) {
        event.preventDefault();
        activateItem(active);
      }
    } else if (event.key === "Tab") {
      // 按 6072e9be6 恢复（LP-0820）：旧位置 assets/harness/ui/popup.js:411-427
      const tabResult = resolvePopupTabNavigation(buildPopupTabNavInput(event, popupRef.current, searchInputRef.current, filteredItems, itemRefs.current));
      applyPopupTabNavigationResult(event, tabResult, () => handleOpenChange(false), triggerElRef.current);
    } else {
      // 按 6072e9be6 恢复（LP-0820）：旧位置 assets/harness/ui/popup.js:428-446
      const inSearchWrap = isEventInMenuSearchWrap(popupRef.current, searchInputRef.current, event.target);
      const activeEl = typeof document !== "undefined" ? document.activeElement : null;
      const focusedIdx = activeEl ? itemRefs.current.findIndex((el, idx) => idx < filteredItems.length && el === activeEl) : -1;
      const currentIdx = focusedIdx >= 0 ? focusedIdx : highlightedIndex;
      const matchedIdx = findTypeaheadOptionIndex(filteredItems, event.key, currentIdx, {
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        inSearchWrap,
      });
      if (matchedIdx >= 0) {
        if (typeof document !== "undefined" && document.documentElement?.dataset) {
          document.documentElement.dataset.inputModality = "keyboard";
        }
        setHighlightVisualActive(true);
        setHighlightedIndex(matchedIdx);
        highlightedIdRef.current = filteredItems[matchedIdx]?.id ?? null;
        const matchedEl = itemRefs.current[matchedIdx];
        if (matchedEl) {
          matchedEl.focus();
          matchedEl.scrollIntoView({ block: "nearest" });
        }
      }
    }
  };

  const popupWidthStyle = widthClassName
    ? undefined
    : resolveMenuPopupWidthStyle({
        menuWidth,
        menuMinWidth,
        menuMaxWidth,
        searchMode,
        popupAutoWidth,
      });
  const popupStyle = resolveMenuPopupStyle(popupWidthStyle, popupMaxHeight);

  const triggerAriaLabel =
    isValidElement(trigger) && typeof (trigger.props as Record<string, unknown>)["aria-label"] === "string"
      ? ((trigger.props as Record<string, unknown>)["aria-label"] as string)
      : undefined;
  const resolvedMenuLabel = menuLabel ?? (triggerAriaLabel || undefined);

  return (
    <BasePopover.Root open={currentOpen} onOpenChange={handleOpenChange} actionsRef={actionsRef} modal={modal}>
      {isValidElement(trigger) ? (
        <BasePopover.Trigger ref={triggerElRef as Ref<HTMLButtonElement>} aria-haspopup="menu" render={trigger} nativeButton={nativeTriggerButton} />
      ) : (
        <BasePopover.Trigger
          ref={triggerElRef as Ref<HTMLButtonElement>}
          aria-haspopup="menu"
          className={cn(
            "elves-focus-ring inline-flex h-9 min-w-[54px] items-center justify-center gap-[5px]",
            "rounded-[var(--radius-control,8px)] border border-line bg-control px-[var(--ui-control-pad-x,10px)] py-0",
            "text-[length:var(--control-font-size-md,13px)] font-medium text-fg select-none cursor-pointer hover:bg-control-hover",
          )}
        >
          {trigger}
        </BasePopover.Trigger>
      )}
      <BasePopover.Portal>
        {/* 通用菜单遵循可视区域 65%/35% 展开方向；业务例外（如 Open in 固定向左）可通过显式 align / side 锁定不被覆写。 */}
        <BasePopover.Positioner side={side} align={resolvedAlign} sideOffset={sideOffset} collisionPadding={8} className={overlayZ.menu}>
          {/* 按 v0.1.3 基线还原（UIP-0022 / UIP-0162 / UIP-0202，baseline-src ui/popup.js:225-245）：
              外层菜单弹层容器不输出 Base UI 默认的 role="dialog"，仅保留无障碍标签并由内层 .popup-list 暴露单层 role="menu"，避免无障碍树重复收集菜单项（桌面与手机共用）。 */}
          <BasePopover.Popup
            ref={popupRef}
            role={undefined}
            aria-label={resolvedMenuLabel}
            initialFocus={searchVisible ? searchInputRef : true}
            onKeyDown={handlePopupKeyDown}
            style={popupStyle}
            className={cn(
              // 按 v0.1.3 基线还原（UIP-0021 / UIP-0065 / UIP-0085 / UIP-0201，style.css:1632,1647 & popup.js:628）：
              // 统一弹出菜单默认 max-height 360px（min(360px, 80dvh)），并在弹层容器自身设置 relative 与层级 z-index（常规 200 / 模态 520），桌面与手机共用。
              "elves-menu-popup relative flex max-h-[min(360px,var(--popup-max-height,80dvh))] max-w-[calc(100vw-16px)] flex-col overflow-hidden outline-none",
              overlayZ.menu,
              "font-sans text-[length:var(--menu-font-size,13px)] leading-[1.4]",
              widthClassName,
              className,
            )}
          >
            <MenuPopupHeader title={title} help={help} popupHelpAfterTitle={popupHelpAfterTitle} />

            {searchVisible ? (
              <div className="shrink-0 p-[var(--menu-padding,4px)]">
                {/* 按 v0.1.3 基线还原（UIP-0114）：下拉菜单搜索框与 ui/menu-parts.js createMenuSearch 对齐，不显示前置放大镜图标。 */}
                <SearchInput
                  key={`menu-search-${searchSessionIdRef.current}`}
                  ref={searchInputRef}
                  aria-label={searchLabel}
                  placeholder={searchPlaceholder}
                  {...searchInputProps}
                />
              </div>
            ) : null}

            {/* 用户要求 Claude 权限菜单的说明位于选项上方；其他弹层继续沿用底部说明。 */}
            {notePosition === "top" ? <MenuPopupNote note={note} /> : null}

            <div
              ref={listRef}
              role="menu"
              aria-label={resolvedMenuLabel}
              onMouseLeave={() => setHighlightVisualActive(false)}
              onScroll={event => {
                savedScrollTopRef.current = event.currentTarget.scrollTop;
              }}
              className="popup-list flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
            >
              {filteredItems.length === 0 ? (
                <div className="menu-empty px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)] text-left text-[length:var(--menu-description-font-size,11px)] leading-[1.5] text-muted">
                  {/* 按 6072e9be6 恢复（LP-0821）：旧位置 assets/harness/ui/popup.js:608-612 */}
                  {normalizedQuery.length > 0 ? (emptyText ?? "没有匹配的选项，请修改搜索条件") : (emptyText ?? "暂无可用选项")}
                </div>
              ) : (
                sections.map((section, sectionIdx) => (
                  <MenuSectionGroup key={section.group || `section-${sectionIdx}`} group={section.group} showSeparator={sectionIdx > 0}>
                    {section.items.map(({ entry: item, flatIndex, placement }) => {
                      const highlighted = highlightVisualActive && flatIndex === highlightedIndex && !item.disabled;
                      const isInlineDesc = placement === "inline";
                      // 按 v0.1.3 基线还原（UIP-0081 / UIP-0086）：复选/单选菜单项暴露 menuitemcheckbox / menuitemradio 及 aria-checked 状态。
                      const itemRole = item.role ?? (item.checkable ? "menuitemcheckbox" : "menuitem");
                      const ariaChecked =
                        item.checkable || itemRole === "menuitemcheckbox" || itemRole === "menuitemradio" ? Boolean(item.selected) : undefined;
                      return (
                        <button
                          key={item.id}
                          ref={node => {
                            itemRefs.current[flatIndex] = node;
                          }}
                          type="button"
                          role={itemRole}
                          // 按 v0.1.3 基线还原（UIP-0196 / ui/menu-parts.js:158,165）：菜单项无障碍名称默认等于主标签 label，避免将同行/下方说明拼入 menuItemName（桌面与手机共用）。
                          aria-label={item.ariaLabel ?? item.label}
                          title={item.title}
                          aria-checked={ariaChecked}
                          disabled={item.disabled}
                          data-item-id={item.id}
                          data-description-placement={placement}
                          data-highlighted={highlighted ? "true" : undefined}
                          data-selected={item.selected ? "true" : undefined}
                          onMouseEnter={() => {
                            if (!item.disabled && !isScrollHoverSuppressed()) {
                              setHighlightVisualActive(true);
                              setHighlightedIndex(flatIndex);
                              highlightedIdRef.current = item.id;
                            }
                          }}
                          onFocus={() => {
                            if (!item.disabled) {
                              setHighlightedIndex(flatIndex);
                              highlightedIdRef.current = item.id;
                            }
                          }}
                          onClick={() => activateItem(item)}
                          className={cn(
                            "elves-focus-ring",
                            "flex w-full min-w-0 shrink-0 items-center gap-[var(--menu-item-gap,8px)] rounded-[var(--radius-control,8px)] border-0 bg-transparent",
                            "px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)]",
                            // DESIGN.md 第 54.1 条：同组存在带下方描述项时，无描述项维持相同高度基线不收缩
                            section.hasBelowDescription ? "min-h-[var(--menu-item-described-height,52px)]" : "min-h-[var(--menu-item-height,32px)]",
                            // 用户要求菜单操作项与分组标题禁选；不对整个弹层容器禁选，保留搜索框与独立说明可选复制。
                            "text-left text-[length:var(--menu-font-size,13px)] leading-[1.4] text-fg cursor-pointer select-none outline-none",
                            highlighted && "bg-hover",
                            item.danger && "text-danger-text",
                            item.disabled && "opacity-45 cursor-not-allowed",
                          )}
                        >
                          {item.icon ? (
                            // 按 v0.1.3 基线还原（UIP-0083 / UIP-0084）：按 iconTone 决定菜单项图标继承前景色或使用次要文字色 var(--muted)。
                            <span
                              className={cn(
                                "menu-icon inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full [&>img]:h-full [&>img]:w-full [&>img]:object-contain",
                                item.danger ? "text-danger-text" : iconTone === "muted" && "text-muted",
                              )}
                            >
                              {item.icon}
                            </span>
                          ) : null}
                          <span
                            className={cn(
                              "flex min-w-0 flex-1",
                              isInlineDesc
                                ? "flex-row items-baseline gap-[var(--menu-item-gap,8px)] whitespace-nowrap"
                                : "flex-col gap-[var(--menu-label-gap,4px)]",
                            )}
                          >
                            <span className={cn("menu-item-name", isInlineDesc ? "shrink-0" : "min-w-0 [overflow-wrap:anywhere]")}>{item.label}</span>
                            {item.description ? (
                              /* 用户要求菜单项中的描述文本保持单行、不换行，超出显示范围的部分隐藏（省略号截断），且不再设置浏览器原生 title 提示；
                               * 仅约束菜单项描述，保留 .popup-note 与空状态等独立说明块多行可读。 */
                              <span
                                className={cn(
                                  "menu-description block max-w-full min-w-0 truncate text-[length:var(--menu-description-font-size,11px)] leading-[1.5]",
                                  isInlineDesc && "flex-1",
                                  highlighted ? "text-fg-secondary" : "text-muted",
                                )}
                              >
                                {item.description}
                              </span>
                            ) : !isInlineDesc && section.hasBelowDescription ? (
                              /* 用户要求（DESIGN.md 第 54.1 条）：同组存在下方描述项时，无描述项主名称仍固定在第一行、第二行空出（1.5em 与说明行高同步）。 */
                              <span
                                aria-hidden="true"
                                data-slot="menu-description-spacer"
                                className="menu-description block h-[1.5em] max-w-full min-w-0 text-[length:var(--menu-description-font-size,11px)] leading-[1.5]"
                              />
                            ) : null}
                          </span>
                          {item.shortcut ? (
                            <span
                              aria-hidden="true"
                              className={cn(
                                "ml-4 shrink-0 whitespace-nowrap text-[length:var(--menu-description-font-size,11px)] tracking-[0.01em]",
                                highlighted ? "text-fg-secondary" : "text-muted",
                              )}
                            >
                              {item.shortcut}
                            </span>
                          ) : null}
                          {showCheckSlot ? (
                            /* 用户要求全项目菜单选中勾号统一使用“✓”并与文字等大，未选中时保留等宽占位。 */
                            <span aria-hidden="true" className="inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center">
                              {item.selected ? "✓" : ""}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </MenuSectionGroup>
                ))
              )}
            </div>

            <MenuPopupTail note={note} notePosition={notePosition} help={help} popupHelpAfterTitle={popupHelpAfterTitle} footer={footer} />
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}
