import {
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { cn } from "../lib/cn";
import { MENU_EXIT_DURATION_MS, prefersReducedMotion } from "../lib/motion";
import { getVisualViewportRect } from "../lib/position";
import { useOverlayRegistration, useOverlayZIndex } from "../primitives/OverlayLayerContext";
import {
  COMPACT_CONTEXT_MENU_MIN_WIDTH,
  CONTEXT_MENU_MAX_HEIGHT,
  CONTEXT_MENU_MIN_WIDTH,
  CONTEXT_MENU_VIEWPORT_MARGIN,
  computeContextMenuPosition,
  computeSubmenuPosition,
  resolveContextMenuMaxHeight,
  shouldYieldToNativeTouchMenu,
} from "./contextMenuUtils";

/*
 * 紧凑右键菜单组件（方案 B）：
 * 1. 遵循 OPT-002 & DESIGN.md 第 99.5 条：复用 .elves-menu-popup 实现 0ms 即时打开 / 120ms 退场，
 *    退场瞬间禁用交互并在 120ms 后卸载（prefers-reduced-motion: reduce 时同步即时卸载）；
 * 2. 最小宽度 176px，按内容自适应且受视口安全边距约束，自动四边翻转防越界；
 * 3. 弹出与点击期间通过 onMouseDown={e => e.preventDefault()} 保护正文划词选区与输入框选区不丢失；
 * 4. 包裹触发模式内置 shouldYieldToNativeTouchMenu 判定，Android/手机/触屏环境退让保留系统原生选字复制粘贴气泡；
 * 5. 支持 shortcut 右侧快捷键提示、danger 危险语义、disabled、separator 分组线与 submenu 二级子菜单及完整键盘导航。
 */

/** 子菜单 hover 关闭容错延迟（ms），防止指针从父项斜向移入子菜单途中经过邻项时立刻闪关 */
const SUBMENU_CLOSE_DELAY_MS = 120;

function hasNonZeroRect(rect: DOMRect | undefined): rect is DOMRect {
  return Boolean(rect && (rect.width > 0 || rect.height > 0 || rect.left !== 0 || rect.top !== 0));
}

/**
 * 键盘触发（Shift+F10 / ContextMenu 键）时外层包裹 div 采用 display:contents 自身无布局盒模型，
 * 优先测量事件实际目标元素或首个非空子元素的 getBoundingClientRect，避免退化定位到 (0, 0)。
 */
function resolveKeyboardAnchorRect(wrapper: HTMLDivElement, eventTarget: EventTarget | null): DOMRect {
  if (eventTarget instanceof Element && eventTarget !== wrapper && wrapper.contains(eventTarget)) {
    const targetRect = eventTarget.getBoundingClientRect();
    if (hasNonZeroRect(targetRect)) return targetRect;
  }
  for (const child of Array.from(wrapper.children)) {
    const childRect = child.getBoundingClientRect();
    if (hasNonZeroRect(childRect)) return childRect;
  }
  const firstChildRect = wrapper.firstElementChild?.getBoundingClientRect();
  if (firstChildRect) return firstChildRect;
  return wrapper.getBoundingClientRect();
}

export interface ContextMenuPoint {
  x: number;
  y: number;
}

export interface ContextMenuActionItem {
  type?: "item";
  id: string;
  label: string;
  /** 兼容保留的数据字段；按用户要求菜单项按钮不再向 DOM 渲染浏览器原生 title 悬停提示，无障碍禁用说明统一经 ariaLabel 透传 */
  title?: string;
  /** 可选无障碍说明（LP-0197 / LP-0741 按 6072e9be6 恢复：透传禁用完整原因至 aria-label） */
  ariaLabel?: string;
  /** 可选辅助说明文案（如异步子菜单加载失败的错误原因，按 6072e9be6 恢复 LP-0821） */
  description?: string;
  icon?: ReactNode;
  /** 右侧快捷键提示（方案 B：说明字号 + 次要文字色） */
  shortcut?: string;
  ariaKeyShortcuts?: string;
  danger?: boolean;
  disabled?: boolean;
  selected?: boolean;
  /** 点击后保持菜单展开（如「重新加载打开方式」，按 6072e9be6 恢复 LP-0822） */
  keepOpen?: boolean;
  /** 在该项之前插入一条分组线（兼容既有菜单数据结构） */
  separatorBefore?: boolean;
  /** 二级子菜单项列表（静态数组） */
  submenu?: ReadonlyArray<ContextMenuItem>;
  /** 异步二级子菜单加载器（如“打开方式”）：父菜单打开时自动提前预加载，关闭或项失效时统一取消 */
  loadSubmenu?: (context: { signal: AbortSignal }) => Promise<ReadonlyArray<ContextMenuItem>>;
  /** 可选同步缓存探测，预加载途中先渲染近期缓存避免“正在加载…”闪跳 */
  peekSubmenu?: () => ReadonlyArray<ContextMenuItem> | null | undefined;
  /** 控制是否随父菜单展开自动预加载异步子菜单，默认 true */
  preloadSubmenu?: boolean;
  /** 异步子菜单身份键，变更时重新预加载 */
  submenuKey?: string;
  /** 二级子菜单固定宽度（如“打开方式”178px） */
  submenuWidth?: number;
  /** 二级子菜单最小宽度（紧凑自适应默认 112px） */
  submenuMinWidth?: number;
  /** 是否开启二级子菜单按内容自适应宽度（默认 true） */
  submenuAutoWidth?: boolean;
  onSelect?: () => void;
}

export interface ContextMenuSeparatorItem {
  type: "separator";
  id?: string;
}

export type ContextMenuItem = ContextMenuActionItem | ContextMenuSeparatorItem;

export interface ContextMenuProps {
  items: ReadonlyArray<ContextMenuItem>;
  /** 受控打开状态（与 anchorPoint 配合使用） */
  open?: boolean;
  /** 受控锚点坐标（视口 clientX / clientY） */
  anchorPoint?: ContextMenuPoint | null;
  onOpenChange?: (open: boolean) => void;
  /** 点击或键盘确认任意叶子项时的统一回调 */
  onSelect?: (item: ContextMenuActionItem) => void;
  /** 可选触发包裹内容：右键触发时自动检测触屏退让并在指针位置弹出 */
  children?: ReactNode;
  isDesktopClient?: boolean;
  isAndroidContainer?: boolean;
  ariaLabel?: string;
  /** 菜单固定宽度（可选；如侧栏会话右键菜单固定 224px，省略时按内容自适应并以 minWidth 为下限） */
  width?: number;
  /** 菜单最小宽度（默认 176px；紧凑右键菜单显式传 COMPACT_CONTEXT_MENU_MIN_WIDTH=112） */
  minWidth?: number;
  /** 一级菜单最大高度上限（默认 360px，对齐 ui/popup.js:628） */
  maxHeight?: number;
  /** 二级子菜单固定宽度（可选；如「打开方式 >」可固定 178px） */
  submenuWidth?: number;
  /** 二级子菜单最小宽度（默认 112px 紧凑自适应，对齐 6072e9be6 ui/popup.js:1094） */
  submenuMinWidth?: number;
  /** 关闭菜单时是否将焦点归还给触发元素（用户要求 UI-003 扩展：指针坐标打开的上下文菜单默认 false，键盘 Shift+F10 / ContextMenu 打开传 true） */
  restoreFocusOnClose?: boolean;
  /** 键盘触发关闭后归还焦点的目标元素（可选，省略时回退至触发前活跃元素） */
  restoreFocusTarget?: HTMLElement | null;
  disabled?: boolean;
  className?: string;
}

type NormalizedEntry = { kind: "separator"; key: string } | { kind: "action"; key: string; actionIndex: number; item: ContextMenuActionItem };

function normalizeEntries(items: ReadonlyArray<ContextMenuItem>): {
  entries: NormalizedEntry[];
  actions: ContextMenuActionItem[];
} {
  const entries: NormalizedEntry[] = [];
  const actions: ContextMenuActionItem[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i];
    if (!raw) continue;
    if (raw.type === "separator") {
      if (entries.length > 0 && entries[entries.length - 1]?.kind !== "separator") {
        entries.push({ kind: "separator", key: raw.id || `sep-${i}` });
      }
      continue;
    }
    if (raw.separatorBefore && entries.length > 0 && entries[entries.length - 1]?.kind !== "separator") {
      entries.push({ kind: "separator", key: `sep-before-${raw.id}` });
    }
    const actionIndex = actions.length;
    actions.push(raw);
    entries.push({ kind: "action", key: raw.id, actionIndex, item: raw });
  }

  if (entries.length > 0 && entries[entries.length - 1]?.kind === "separator") {
    entries.pop();
  }

  return { entries, actions };
}

function findNextEnabledActionIndex(actions: ReadonlyArray<ContextMenuActionItem>, current: number, step: 1 | -1): number {
  const total = actions.length;
  if (total === 0) return -1;
  const start = current < 0 ? (step === 1 ? -1 : 0) : current;
  for (let offset = 1; offset <= total; offset += 1) {
    const idx = (start + step * offset + total) % total;
    if (!actions[idx]?.disabled) return idx;
  }
  return -1;
}

function findEdgeEnabledActionIndex(actions: ReadonlyArray<ContextMenuActionItem>, edge: "first" | "last"): number {
  if (edge === "first") return actions.findIndex(item => !item.disabled);
  for (let i = actions.length - 1; i >= 0; i -= 1) {
    if (!actions[i]?.disabled) return i;
  }
  return -1;
}

/** 空子菜单公共说明文案（LP-0333 按 6072e9be6 恢复：旧位置 assets/harness/ui/popup.js:1030） */
export const CONTEXT_MENU_EMPTY_TEXT = "暂无可用选项";

// 按 6072e9be6 恢复（LP-0333）：旧位置 assets/harness/ui/popup.js:559,653,1030（空数组 submenu: [] 仍允许展开并展示公共空态说明，支持键盘 ArrowLeft 归焦父项）
export function hasUsableSubmenu(item: ContextMenuActionItem | undefined): boolean {
  return Boolean(item && !item.disabled && (Array.isArray(item.submenu) || typeof item.loadSubmenu === "function"));
}

function submenuPreloadKey(item: ContextMenuActionItem): string {
  return `${item.id}::${item.submenuKey ?? ""}`;
}

// 按 6072e9be6 恢复（LP-0821）：旧位置 assets/harness/ui/popup.js:653-664（仅触屏再次点击已展开父项收起子菜单，桌面点击保持展开）
export function resolveSubmenuParentClickAction({ isCurrentlyOpen, pointerType }: { isCurrentlyOpen: boolean; pointerType: string }): "open" | "close" {
  if (isCurrentlyOpen && pointerType === "touch") return "close";
  return "open";
}

// 按 6072e9be6 恢复（LP-0821）：旧位置 assets/harness/ui/popup.js:876-891（文件不存在显示禁用简短提示，其他错误提供可点击原地重试项）
export function buildAsyncSubmenuErrorItem(error: unknown, onRetry: () => void): ContextMenuActionItem {
  const message = error instanceof Error ? error.message : String(error ?? "");
  // 文件已不存在时直接显示简短状态，不再把“重新加载打开方式”与删除提示叠加在同一行。（LP-0334 / LP-0821 按 6072e9be6 恢复：旧位置 ui/popup.js:876-891）
  if (/文件不存在或已(?:被)?删除/u.test(message)) {
    return { id: "__submenu-error", label: "文件不存在或已删除", title: "文件不存在或已删除", disabled: true };
  }
  return {
    id: "__submenu-error",
    label: "重新加载打开方式",
    title: "重新加载打开方式",
    description: message || "读取失败，请重试",
    keepOpen: true,
    onSelect: onRetry,
  };
}

// 按 6072e9be6 恢复（LP-0822）：旧位置 assets/harness/ui/popup.js:1040（keepOpen 项执行后保持整套菜单展开）
export function shouldCloseMenuAfterLeafActivate(item: Pick<ContextMenuActionItem, "keepOpen">): boolean {
  return !item.keepOpen;
}

// 按 6072e9be6 恢复（LP-0822）：旧位置 assets/harness/ui/popup.js:427,935-946（Tab 关闭整套菜单，ArrowLeft 仅收起子菜单，Escape 按 UIP-0096 一次关闭整套菜单）
export function resolveContextMenuKeyAction({ key, isSubmenuOpen }: { key: string; isSubmenuOpen: boolean }): "close-all" | "close-submenu" | "none" {
  if (key === "Escape" || key === "Tab") return "close-all";
  if (key === "ArrowLeft" && isSubmenuOpen) return "close-submenu";
  return "none";
}

// 按 6072e9be6 恢复（LP-0814）：旧位置 assets/harness/ui/popup.js:197-213
// 真实 Chromium / WebView2 按 Shift+F10 或 ContextMenu 键派发的 PointerEvent 常带焦点中心非零坐标，但 button === -1 且 pointerType === "" / pointerId === -1。
export function isKeyboardContextMenuTrigger(
  event:
    | {
        readonly nativeEvent?: unknown;
        readonly clientX?: number;
        readonly clientY?: number;
        readonly button?: number;
        readonly pointerType?: string;
        readonly pointerId?: number;
      }
    | null
    | undefined,
): boolean {
  if (!event || typeof event !== "object") return true;
  const raw = (event.nativeEvent && typeof event.nativeEvent === "object" ? event.nativeEvent : event) as {
    readonly clientX?: number;
    readonly clientY?: number;
    readonly button?: number;
    readonly pointerType?: string;
    readonly pointerId?: number;
  };
  const x = raw.clientX;
  const y = raw.clientY;
  const hasFinitePoint = typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && (x > 0 || y > 0);
  if ((raw.pointerType === "touch" || raw.pointerType === "pen") && hasFinitePoint) return false;
  if (raw.button === -1) return true;
  if (typeof raw.pointerType === "string" && raw.pointerType === "") return true;
  if (typeof raw.pointerId === "number" && raw.pointerId === -1) return true;
  return !hasFinitePoint;
}

// 按 6072e9be6 恢复（LP-0814）：旧位置 assets/harness/ui/popup.js:218-232
// 统一经 resolveContextMenuPopupOptions 归一化坐标、focus 与 restoreFocus：指针右键不抢焦点、不回焦；键盘 Shift+F10/ContextMenu 聚焦首项并保留回焦。
export function resolveContextMenuOpenFocusPlan({
  keyboardTriggered,
  actions,
}: {
  readonly keyboardTriggered: boolean;
  readonly actions: ReadonlyArray<ContextMenuActionItem>;
}): { readonly targetIndex: number; readonly shouldFocusFirst: boolean; readonly shouldRestoreFocus: boolean } {
  if (!keyboardTriggered) {
    return { targetIndex: -1, shouldFocusFirst: false, shouldRestoreFocus: false };
  }
  const targetIndex = findEdgeEnabledActionIndex(actions, "first");
  return {
    targetIndex,
    shouldFocusFirst: targetIndex >= 0,
    shouldRestoreFocus: true,
  };
}

// 按 6072e9be6 恢复（LP-0822）：旧位置 assets/harness/ui/popup.js:898-902,1055-1064（异步子菜单加载就绪后自动聚焦首个可用项）
export function resolveSubmenuFocusAfterLoad({ focusWhenLoaded, subActions }: { focusWhenLoaded: boolean; subActions: ReadonlyArray<ContextMenuActionItem> }): {
  targetIndex: number;
  keepPendingFocus: boolean;
  focusContainer: boolean;
} {
  if (!focusWhenLoaded) {
    return { targetIndex: -1, keepPendingFocus: false, focusContainer: false };
  }
  const firstEnabled = findEdgeEnabledActionIndex(subActions, "first");
  if (firstEnabled >= 0) {
    return { targetIndex: firstEnabled, keepPendingFocus: false, focusContainer: false };
  }
  return { targetIndex: -1, keepPendingFocus: true, focusContainer: true };
}

interface AsyncSubmenuState {
  status: "pending" | "resolved" | "rejected";
  items: ReadonlyArray<ContextMenuItem>;
  errorMessage?: string;
  /** 按 6072e9be6 恢复（LP-0333）：旧位置 assets/harness/ui/popup.js:995（无缓存加载期间子菜单置 aria-busy="true"） */
  busy?: boolean;
}

function SubmenuChevron() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="ml-2 h-[1em] w-[1em] shrink-0 text-muted"
    >
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

function ContextMenuPanel({
  entries,
  showCheckSlot,
  highlightedIndex,
  openSubmenuIndex = -1,
  onHighlight,
  onHoverSubmenu,
  onHoverSubmenuLeave,
  onItemPointerDown,
  onActivate,
  itemRefs,
}: {
  entries: ReadonlyArray<NormalizedEntry>;
  showCheckSlot: boolean;
  highlightedIndex: number;
  openSubmenuIndex?: number;
  onHighlight: (index: number) => void;
  onHoverSubmenu?: (index: number, buttonEl: HTMLButtonElement | null) => void;
  onHoverSubmenuLeave?: () => void;
  onItemPointerDown?: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onActivate: (item: ContextMenuActionItem, actionIndex: number, buttonEl: HTMLButtonElement | null, event: ReactMouseEvent<HTMLButtonElement>) => void;
  itemRefs: RefObject<Array<HTMLButtonElement | null>>;
}) {
  return (
    <>
      {entries.map(entry => {
        if (entry.kind === "separator") {
          return <div key={entry.key} role="separator" className="my-[var(--menu-padding,4px)] h-px shrink-0 bg-menu-divider" />;
        }

        const { item, actionIndex } = entry;
        const isSubmenuParent = hasUsableSubmenu(item);
        const isSubmenuExpanded = isSubmenuParent && openSubmenuIndex === actionIndex;
        const highlighted = (actionIndex === highlightedIndex || isSubmenuExpanded) && !item.disabled;

        return (
          <button
            key={entry.key}
            ref={node => {
              itemRefs.current[actionIndex] = node;
            }}
            type="button"
            role="menuitem"
            // 按用户要求右键/操作菜单项不再向 DOM 渲染浏览器原生 title 悬停提示，读屏说明保留 ariaLabel
            aria-label={item.ariaLabel}
            disabled={item.disabled}
            aria-haspopup={isSubmenuParent ? "menu" : undefined}
            aria-expanded={isSubmenuParent ? isSubmenuExpanded : undefined}
            aria-keyshortcuts={item.ariaKeyShortcuts}
            data-highlighted={highlighted ? "true" : undefined}
            data-danger={item.danger ? "true" : undefined}
            // 按 6072e9be6 恢复（LP-0820）：旧位置 assets/harness/ui/popup.js:313-323（同步绑定 pointerdown 与 mousedown 保护正文/输入框选区并记录指针类型）
            onPointerDown={event => {
              if (onItemPointerDown) onItemPointerDown(event);
            }}
            // 保护正文与输入框当前划词选区不因点击右键菜单项而丢失
            onMouseDown={event => event.preventDefault()}
            // 按 6072e9be6 恢复（LP-0821）：旧位置 assets/harness/ui/popup.js:685-699（悬停展开/关闭忽略 touch 兼容事件，并在离开展项时取消待触发计时器）
            onPointerEnter={event => {
              if (event.pointerType === "touch" || item.disabled) return;
              onHighlight(actionIndex);
              if (onHoverSubmenu) {
                onHoverSubmenu(isSubmenuParent ? actionIndex : -1, isSubmenuParent ? event.currentTarget : null);
              }
            }}
            onPointerLeave={() => {
              if (onHoverSubmenuLeave) onHoverSubmenuLeave();
            }}
            onClick={event => {
              event.preventDefault();
              event.stopPropagation();
              if (!item.disabled) onActivate(item, actionIndex, event.currentTarget, event);
            }}
            className={cn(
              "elves-focus-ring",
              "flex min-h-[var(--menu-item-height,32px)] w-full min-w-0 shrink-0 items-center gap-[var(--menu-item-gap,8px)]",
              "rounded-[var(--radius-control,8px)] border-0 bg-transparent px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)]",
              "text-left text-[length:var(--menu-font-size,13px)] leading-[1.4] text-fg cursor-pointer select-none outline-none",
              highlighted && "bg-hover",
              item.danger && "text-danger-text",
              item.disabled && "opacity-45 cursor-not-allowed",
            )}
          >
            {item.icon ? (
              <span
                aria-hidden="true"
                className={cn(
                  "menu-icon inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full [&>img]:h-full [&>img]:w-full [&>img]:object-contain",
                  item.danger ? "text-danger-text" : "text-muted",
                )}
              >
                {item.icon}
              </span>
            ) : null}

            {item.description ? (
              <span className="flex min-w-0 flex-1 flex-col gap-[var(--menu-label-gap,4px)]">
                <span className="min-w-0 truncate whitespace-nowrap">{item.label}</span>
                <span
                  className={cn(
                    "menu-description block max-w-full min-w-0 truncate text-[length:var(--menu-description-font-size,11px)] leading-[1.5]",
                    highlighted ? "text-fg-secondary" : "text-muted",
                  )}
                >
                  {item.description}
                </span>
              </span>
            ) : (
              <span className="min-w-0 flex-1 truncate whitespace-nowrap">{item.label}</span>
            )}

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

            {showCheckSlot && !isSubmenuParent ? (
              <span aria-hidden="true" className="inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center">
                {item.selected ? "✓" : ""}
              </span>
            ) : null}

            {isSubmenuParent ? <SubmenuChevron /> : null}
          </button>
        );
      })}
    </>
  );
}

function measureMainMenuPosition({
  node,
  anchorX,
  anchorY,
  fallbackWidth,
  maxHeightLimit,
}: {
  node: HTMLDivElement | null;
  anchorX: number;
  anchorY: number;
  fallbackWidth: number;
  maxHeightLimit: number;
}): { left: number; top: number; maxHeight: number; flippedY: boolean } {
  const viewport = getVisualViewportRect();
  const targetMaxHeight = resolveContextMenuMaxHeight(viewport.height, CONTEXT_MENU_VIEWPORT_MARGIN, maxHeightLimit);
  // 先把当前视口的可用 maxHeight 同步写到 DOM，消除上次展开残留限高或未限高导致的测量失真，
  // 并采用不受 CSS transform 缩放污染的 offsetWidth / offsetHeight 一步精算翻转与 top（对齐 6072e9be6 ui/popup.js:780-785）。
  if (node) {
    node.style.maxHeight = `${targetMaxHeight}px`;
  }
  const rect = node?.getBoundingClientRect();
  const measuredWidth = (node && node.offsetWidth > 0 ? node.offsetWidth : rect?.width) || fallbackWidth;
  const measuredHeight = (node && node.offsetHeight > 0 ? node.offsetHeight : rect?.height) || 200;
  const computed = computeContextMenuPosition({
    anchorX,
    anchorY,
    menuWidth: measuredWidth,
    menuHeight: measuredHeight,
    viewportWidth: viewport.width,
    viewportHeight: viewport.height,
    viewportLeft: viewport.left,
    viewportTop: viewport.top,
    margin: CONTEXT_MENU_VIEWPORT_MARGIN,
    maxHeightLimit,
  });
  return { left: computed.left, top: computed.top, maxHeight: computed.maxHeight, flippedY: computed.flippedY };
}

/** 独立管理打开态的外部点击关闭、视口缩放/平移/外部滚动重定位及全局键盘导航（上下、左右展开收起子菜单、Enter 与 Esc）。 */
function useContextMenuInteractions({
  currentOpen,
  isSubmenuOpen,
  openSubmenuIndex,
  highlightedIndex,
  submenuHighlightedIndex,
  mainActions,
  subActions,
  menuRef,
  submenuRef,
  mainItemRefs,
  subItemRefs,
  lastPointerTypeRef,
  setHighlightedIndex,
  setSubmenuHighlightedIndex,
  openSubmenu,
  closeSubmenu,
  activateLeaf,
  repositionMainMenu,
  repositionSubmenu,
  setOpenState,
}: {
  currentOpen: boolean;
  isSubmenuOpen: boolean;
  openSubmenuIndex: number;
  highlightedIndex: number;
  submenuHighlightedIndex: number;
  mainActions: ReadonlyArray<ContextMenuActionItem>;
  subActions: ReadonlyArray<ContextMenuActionItem>;
  menuRef: RefObject<HTMLDivElement | null>;
  submenuRef: RefObject<HTMLDivElement | null>;
  mainItemRefs: RefObject<Array<HTMLButtonElement | null>>;
  subItemRefs: RefObject<Array<HTMLButtonElement | null>>;
  lastPointerTypeRef: RefObject<string>;
  setHighlightedIndex: Dispatch<SetStateAction<number>>;
  setSubmenuHighlightedIndex: Dispatch<SetStateAction<number>>;
  openSubmenu: (index: number, item: ContextMenuActionItem, buttonEl: HTMLButtonElement | null, focusFirst: boolean) => void;
  closeSubmenu: (restoreParentFocus?: boolean) => void;
  activateLeaf: (item: ContextMenuActionItem) => void;
  repositionMainMenu: () => void;
  repositionSubmenu: () => void;
  setOpenState: (nextOpen: boolean) => void;
}) {
  useEffect(() => {
    if (!currentOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (menuRef.current?.contains(target) || submenuRef.current?.contains(target))) return;
      setOpenState(false);
    };

    const handleResize = () => {
      repositionMainMenu();
      repositionSubmenu();
    };

    // 对齐 6072e9be6 composer-menus.js:43：菜单外部滚动容器或视口发生滚动时同步重定位，忽略菜单自身内部滚动。
    const handleExternalScroll = (event: Event) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && (menuRef.current?.contains(target) || submenuRef.current?.contains(target))) return;
      handleResize();
    };

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing) return;
      lastPointerTypeRef.current = "";

      const keyAction = resolveContextMenuKeyAction({ key: event.key, isSubmenuOpen });
      if (keyAction === "close-all") {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
        }
        // 按 v0.1.3 基线还原（UIP-0096 & LP-0822）：Escape（一次关闭并播 120ms 退场）与 Tab（旧 ui/popup.js:427,943-946）均关闭整套右键菜单。
        setOpenState(false);
        return;
      }

      if (keyAction === "close-submenu") {
        event.preventDefault();
        const prevParentIdx = openSubmenuIndex;
        closeSubmenu(true);
        const parentBtn = prevParentIdx >= 0 ? mainItemRefs.current[prevParentIdx] : null;
        if (parentBtn && parentBtn.isConnected) {
          parentBtn.focus({ preventScroll: true });
        }
        return;
      }

      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step: 1 | -1 = event.key === "ArrowDown" ? 1 : -1;
        if (isSubmenuOpen) {
          const next = findNextEnabledActionIndex(subActions, submenuHighlightedIndex, step);
          setSubmenuHighlightedIndex(next);
          if (next >= 0) subItemRefs.current[next]?.scrollIntoView({ block: "nearest" });
        } else {
          const next = findNextEnabledActionIndex(mainActions, highlightedIndex, step);
          setHighlightedIndex(next);
          if (next >= 0) mainItemRefs.current[next]?.scrollIntoView({ block: "nearest" });
        }
        return;
      }

      if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        const edge = event.key === "Home" ? "first" : "last";
        if (isSubmenuOpen) setSubmenuHighlightedIndex(findEdgeEnabledActionIndex(subActions, edge));
        else setHighlightedIndex(findEdgeEnabledActionIndex(mainActions, edge));
        return;
      }

      if (event.key === "ArrowRight") {
        if (!isSubmenuOpen && highlightedIndex >= 0) {
          const candidate = mainActions[highlightedIndex];
          if (candidate && hasUsableSubmenu(candidate)) {
            event.preventDefault();
            openSubmenu(highlightedIndex, candidate, mainItemRefs.current[highlightedIndex] ?? null, true);
          }
        }
        return;
      }

      if (event.key === "Enter" || event.key === " ") {
        if (isSubmenuOpen) {
          const activeSub = subActions[submenuHighlightedIndex];
          if (activeSub && !activeSub.disabled) {
            event.preventDefault();
            activateLeaf(activeSub);
          }
          return;
        }
        if (highlightedIndex >= 0) {
          const activeMain = mainActions[highlightedIndex];
          if (!activeMain || activeMain.disabled) return;
          event.preventDefault();
          if (hasUsableSubmenu(activeMain)) openSubmenu(highlightedIndex, activeMain, mainItemRefs.current[highlightedIndex] ?? null, true);
          else activateLeaf(activeMain);
        }
      }
    };

    const vv = window.visualViewport;
    document.addEventListener("pointerdown", handlePointerDown, { capture: true });
    document.addEventListener("keydown", handleKeyDown, { capture: true });
    document.addEventListener("scroll", handleExternalScroll, { capture: true, passive: true });
    window.addEventListener("resize", handleResize);
    vv?.addEventListener("resize", handleResize);
    vv?.addEventListener("scroll", handleResize);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, { capture: true });
      document.removeEventListener("keydown", handleKeyDown, { capture: true });
      document.removeEventListener("scroll", handleExternalScroll, { capture: true });
      window.removeEventListener("resize", handleResize);
      vv?.removeEventListener("resize", handleResize);
      vv?.removeEventListener("scroll", handleResize);
    };
  }, [
    currentOpen,
    isSubmenuOpen,
    openSubmenuIndex,
    highlightedIndex,
    submenuHighlightedIndex,
    mainActions,
    subActions,
    menuRef,
    submenuRef,
    mainItemRefs,
    subItemRefs,
    lastPointerTypeRef,
    setHighlightedIndex,
    setSubmenuHighlightedIndex,
    openSubmenu,
    closeSubmenu,
    activateLeaf,
    repositionMainMenu,
    repositionSubmenu,
    setOpenState,
  ]);
}

const EMPTY_ASYNC_SUBMENUS: Record<string, AsyncSubmenuState> = Object.freeze({});

export function ContextMenu({
  items,
  open,
  anchorPoint,
  onOpenChange,
  onSelect,
  children,
  isDesktopClient = false,
  isAndroidContainer = false,
  ariaLabel = "上下文菜单",
  width,
  minWidth = CONTEXT_MENU_MIN_WIDTH,
  maxHeight = CONTEXT_MENU_MAX_HEIGHT,
  submenuWidth,
  submenuMinWidth = COMPACT_CONTEXT_MENU_MIN_WIDTH,
  restoreFocusOnClose,
  restoreFocusTarget = null,
  disabled = false,
  className,
}: ContextMenuProps) {
  const overlayZ = useOverlayZIndex();
  const isControlled = open !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [uncontrolledPoint, setUncontrolledPoint] = useState<ContextMenuPoint>({ x: 16, y: 16 });
  const [openedByKeyboard, setOpenedByKeyboard] = useState(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const focusedForCurrentOpenRef = useRef(false);
  const currentOpen = isControlled ? Boolean(open) : uncontrolledOpen;
  const shouldFocusFirstOnOpen = Boolean(restoreFocusOnClose ?? openedByKeyboard);
  const effectivePoint = anchorPoint ?? uncontrolledPoint;

  // 用户要求（OPT-002 & DESIGN.md 99.5）：打开 0ms 即时挂载显示，关闭统一呈现 120ms 淡出；
  // 关闭中途快速重开必须同步清除 data-ending-style（scale 0.96 / -4px），确保同帧 useLayoutEffect 测量到 1:1 真实尺寸。
  const [prevOpenState, setPrevOpenState] = useState(currentOpen);
  const [rendered, setRendered] = useState(currentOpen);
  const [closing, setClosing] = useState(false);
  const closeTimerRef = useRef<number | null>(null);

  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const [openSubmenuIndex, setOpenSubmenuIndex] = useState(-1);
  const [renderedSubmenuIndex, setRenderedSubmenuIndex] = useState(-1);
  const [submenuClosing, setSubmenuClosing] = useState(false);
  const [submenuHighlightedIndex, setSubmenuHighlightedIndex] = useState(-1);
  const submenuCloseDelayTimerRef = useRef<number | null>(null);
  const submenuExitTimerRef = useRef<number | null>(null);
  const openSubmenuIdRef = useRef<string | null>(null);
  const lastPointerTypeRef = useRef<string>("");
  const submenuFocusWhenLoadedRef = useRef<boolean>(false);
  const preloadControllersRef = useRef<Map<string, AbortController>>(new Map());
  const hasAsyncSubmenusRef = useRef(false);
  const [asyncSubmenus, setAsyncSubmenus] = useState<Record<string, AsyncSubmenuState>>(EMPTY_ASYNC_SUBMENUS);

  if (prevOpenState !== currentOpen) {
    setPrevOpenState(currentOpen);
    if (currentOpen) {
      setRendered(true);
      setClosing(false);
      if (!shouldFocusFirstOnOpen) {
        setHighlightedIndex(-1);
      }
      setOpenSubmenuIndex(-1);
      setRenderedSubmenuIndex(-1);
      setSubmenuClosing(false);
      setSubmenuHighlightedIndex(-1);
    } else if (rendered) {
      if (prefersReducedMotion()) {
        setClosing(false);
        setRendered(false);
      } else {
        setClosing(true);
      }
      setRenderedSubmenuIndex(-1);
      setSubmenuClosing(false);
    }
  }
  const isRendered = currentOpen || rendered;
  const isClosing = !currentOpen && closing;

  // 按 v0.1.3 基线还原（UIP-0098 / UIP-0103）：一级右键菜单初值 maxHeight 对齐默认上限 360px。
  const [menuPos, setMenuPos] = useState({ left: effectivePoint.x, top: effectivePoint.y, maxHeight, flippedY: false });
  const [submenuPos, setSubmenuPos] = useState<{ left: number; top: number; maxHeight: number; direction: "right" | "left" | "overlap" }>({
    left: effectivePoint.x,
    top: effectivePoint.y,
    maxHeight: 480,
    direction: "right",
  });

  const menuRef = useRef<HTMLDivElement | null>(null);
  const submenuRef = useRef<HTMLDivElement | null>(null);
  const mainItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const subItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const submenuAnchorElRef = useRef<HTMLButtonElement | null>(null);

  const clearSubmenuCloseDelay = useCallback(() => {
    if (submenuCloseDelayTimerRef.current !== null) {
      window.clearTimeout(submenuCloseDelayTimerRef.current);
      submenuCloseDelayTimerRef.current = null;
    }
  }, []);

  const clearSubmenuExitTimer = useCallback(() => {
    if (submenuExitTimerRef.current !== null) {
      window.clearTimeout(submenuExitTimerRef.current);
      submenuExitTimerRef.current = null;
    }
  }, []);

  // 用户要求（2026-12-16 动效对齐）：120ms 退场期间调用方可能立即清空 target/items/width/minWidth，
  // 同步冻结退场前最后一份菜单项与尺寸约束快照，防止淡出期间塌陷为空白条或发生宽度跳变（对齐 6072e9be6 ui/menu-parts.js）。
  const frozenItemsRef = useRef<ReadonlyArray<ContextMenuItem>>(items);
  const frozenLayoutRef = useRef<{ width: number | undefined; minWidth: number }>({ width, minWidth });
  if (currentOpen && items.length > 0) {
    frozenItemsRef.current = items;
  }
  if (currentOpen) {
    frozenLayoutRef.current = { width, minWidth };
  }
  const effectiveItems = !currentOpen && items.length === 0 ? frozenItemsRef.current : items;
  const effectiveWidth = currentOpen ? width : frozenLayoutRef.current.width;
  const effectiveMinWidth = currentOpen ? minWidth : frozenLayoutRef.current.minWidth;
  const { entries: mainEntries, actions: mainActions } = useMemo(() => normalizeEntries(effectiveItems), [effectiveItems]);
  const mainShowCheck = useMemo(() => mainActions.some(item => item.selected !== undefined), [mainActions]);

  const startAsyncSubmenuLoad = useCallback((action: ContextMenuActionItem, { force = false }: { force?: boolean } = {}) => {
    if (action.disabled || typeof action.loadSubmenu !== "function") return;
    const controllers = preloadControllersRef.current;
    const key = submenuPreloadKey(action);
    const existing = controllers.get(key);
    if (existing && !force) return;
    if (existing) {
      existing.abort();
      controllers.delete(key);
    }
    const controller = new AbortController();
    controllers.set(key, controller);
    const cached = !force && typeof action.peekSubmenu === "function" ? action.peekSubmenu() : null;
    hasAsyncSubmenusRef.current = true;
    setAsyncSubmenus(prev => ({
      ...prev,
      [key]: {
        status: "pending",
        busy: !Array.isArray(cached),
        items: Array.isArray(cached) ? cached : [{ id: "__submenu-loading", label: "正在加载打开方式…", disabled: true }],
      },
    }));
    void Promise.resolve(action.loadSubmenu({ signal: controller.signal })).then(
      loaded => {
        if (controller.signal.aborted || controllers.get(key) !== controller) return;
        hasAsyncSubmenusRef.current = true;
        setAsyncSubmenus(prev => ({
          ...prev,
          [key]: { status: "resolved", busy: false, items: Array.isArray(loaded) ? loaded : [] },
        }));
      },
      error => {
        if (controller.signal.aborted || controllers.get(key) !== controller) return;
        const message = error instanceof Error ? error.message : String(error ?? "");
        const errorItem = buildAsyncSubmenuErrorItem(error, () => {
          startAsyncSubmenuLoad(action, { force: true });
        });
        hasAsyncSubmenusRef.current = true;
        setAsyncSubmenus(prev => ({
          ...prev,
          [key]: {
            status: "rejected",
            busy: false,
            errorMessage: message,
            items: [errorItem],
          },
        }));
      },
    );
  }, []);

  // 用户要求右键菜单的「打开方式」等异步二级菜单在父菜单打开时提前预加载，
  // 避免点开或悬停展开时再临时请求、从“正在加载…”跳变为实际列表；父菜单关闭或项失效时统一取消。
  // 关闭态仅在确实存在在途请求或已写入异步子菜单状态时才清理与重置，
  // 防止高频流式重渲染期间多个关闭态 ContextMenu 反复调度 DefaultLane 更新叠加推高 React nestedUpdateCount 触发 #185。
  useEffect(() => {
    const controllers = preloadControllersRef.current;
    if (!currentOpen) {
      if (controllers.size > 0) {
        for (const controller of controllers.values()) controller.abort();
        controllers.clear();
      }
      if (hasAsyncSubmenusRef.current) {
        hasAsyncSubmenusRef.current = false;
        setAsyncSubmenus(EMPTY_ASYNC_SUBMENUS);
      }
      return;
    }

    const activeKeys = new Set<string>();
    for (const action of mainActions) {
      if (action.disabled || typeof action.loadSubmenu !== "function" || action.preloadSubmenu === false) continue;
      const key = submenuPreloadKey(action);
      activeKeys.add(key);
      startAsyncSubmenuLoad(action);
    }

    for (const [key, controller] of Array.from(controllers.entries())) {
      if (activeKeys.has(key)) continue;
      controller.abort();
      controllers.delete(key);
    }
  }, [currentOpen, mainActions, startAsyncSubmenuLoad]);

  // 用户要求侧栏刷新不重开弹层；同一父项按稳定 id 保持子菜单绑定、焦点与预加载状态不变。
  useEffect(() => {
    if (!currentOpen || openSubmenuIndex < 0) return;
    const currentParent = mainActions[openSubmenuIndex];
    if (currentParent && currentParent.id === openSubmenuIdRef.current && hasUsableSubmenu(currentParent)) return;
    if (openSubmenuIdRef.current) {
      const relocated = mainActions.findIndex(item => item.id === openSubmenuIdRef.current && hasUsableSubmenu(item));
      if (relocated >= 0) {
        setOpenSubmenuIndex(relocated);
        return;
      }
    }
    openSubmenuIdRef.current = null;
    setOpenSubmenuIndex(-1);
    setSubmenuHighlightedIndex(-1);
  }, [currentOpen, mainActions, openSubmenuIndex]);

  const effectiveSubmenuIndex = openSubmenuIndex >= 0 ? openSubmenuIndex : renderedSubmenuIndex;
  const activeSubmenuParent = effectiveSubmenuIndex >= 0 ? mainActions[effectiveSubmenuIndex] : undefined;
  const resolvedSubmenuItems = useMemo(() => {
    if (!activeSubmenuParent) return [];
    if (Array.isArray(activeSubmenuParent.submenu)) return activeSubmenuParent.submenu;
    if (typeof activeSubmenuParent.loadSubmenu === "function") {
      return asyncSubmenus[submenuPreloadKey(activeSubmenuParent)]?.items ?? [];
    }
    return [];
  }, [activeSubmenuParent, asyncSubmenus]);
  const { entries: subEntries, actions: subActions } = useMemo(() => normalizeEntries(resolvedSubmenuItems), [resolvedSubmenuItems]);
  const subShowCheck = useMemo(() => subActions.some(item => item.selected !== undefined), [subActions]);
  const resolvedSubmenuWidth = activeSubmenuParent?.submenuWidth ?? submenuWidth;
  const resolvedSubmenuMinWidth = activeSubmenuParent?.submenuMinWidth ?? submenuMinWidth;
  const resolvedSubmenuAutoWidth = activeSubmenuParent?.submenuAutoWidth ?? resolvedSubmenuWidth === undefined;
  const isSubmenuBusy = Boolean(
    activeSubmenuParent && typeof activeSubmenuParent.loadSubmenu === "function" && asyncSubmenus[submenuPreloadKey(activeSubmenuParent)]?.busy,
  );
  // 按 6072e9be6 恢复（LP-0333）：旧位置 assets/harness/ui/popup.js:1030（允许空子菜单打开渲染公共说明「暂无可用选项」）
  const isSubmenuOpen = currentOpen && openSubmenuIndex >= 0 && hasUsableSubmenu(activeSubmenuParent);
  // 按 v0.1.3 基线还原（UIP-0096）：父菜单整套关闭时不保留或重建子菜单，仅在父菜单保持展开且子菜单退场时维持挂载以播放 120ms 过渡。
  const shouldRenderSubmenu = isSubmenuOpen || (currentOpen && renderedSubmenuIndex >= 0 && hasUsableSubmenu(activeSubmenuParent));

  const setOpenState = useCallback(
    (nextOpen: boolean) => {
      clearSubmenuCloseDelay();
      if (!nextOpen) {
        // 用户要求全库统一焦点治理（UI-003 扩展）：带指针坐标展开的右键/长按上下文菜单默认不回焦触发元素，
        // 避免按 Esc 或点选后凭空挂出焦点框；键盘 ContextMenu / Shift+F10 触发仍恢复焦点。
        const shouldRestore = restoreFocusOnClose ?? openedByKeyboard;
        if (shouldRestore) {
          const target = restoreFocusTarget ?? previousFocusRef.current;
          const isDisabled = Boolean(
            target && ((typeof target.hasAttribute === "function" && target.hasAttribute("disabled")) || (target as HTMLButtonElement).disabled),
          );
          if (target?.isConnected && !isDisabled) {
            target.focus({ preventScroll: true });
          }
        }
        previousFocusRef.current = null;
        setOpenedByKeyboard(false);
        openSubmenuIdRef.current = null;
        lastPointerTypeRef.current = "";
        submenuFocusWhenLoadedRef.current = false;
      }
      if (!isControlled) setUncontrolledOpen(nextOpen);
      onOpenChange?.(nextOpen);
    },
    [clearSubmenuCloseDelay, isControlled, onOpenChange, openedByKeyboard, restoreFocusOnClose, restoreFocusTarget],
  );

  useOverlayRegistration(
    currentOpen,
    () => {
      // 按 v0.1.3 基线还原（UIP-0096 及移动端 native-back）：Escape、外部点击、新浮层互斥及 Android 返回键均一次关闭整套右键菜单并触发一级菜单 120ms 退场动效。
      setOpenState(false);
      return true;
    },
    {
      kind: "menu",
      containsNode: node => Boolean(menuRef.current?.contains(node) || submenuRef.current?.contains(node)),
    },
  );

  // 协调子菜单退场状态机：打开 0ms 即时显现，关闭时播放 120ms .elves-menu-popup[data-ending-style] 退场
  useEffect(() => {
    clearSubmenuExitTimer();
    if (currentOpen && openSubmenuIndex >= 0) {
      setRenderedSubmenuIndex(openSubmenuIndex);
      setSubmenuClosing(false);
      return;
    }
    if (!currentOpen) {
      if (renderedSubmenuIndex >= 0) {
        setSubmenuClosing(false);
        setRenderedSubmenuIndex(-1);
      }
      return;
    }
    if (renderedSubmenuIndex < 0) return;
    if (prefersReducedMotion()) {
      setSubmenuClosing(false);
      setRenderedSubmenuIndex(-1);
      return;
    }
    setSubmenuClosing(true);
    submenuExitTimerRef.current = window.setTimeout(() => {
      submenuExitTimerRef.current = null;
      setSubmenuClosing(false);
      setRenderedSubmenuIndex(-1);
    }, MENU_EXIT_DURATION_MS);

    return () => {
      clearSubmenuExitTimer();
    };
  }, [clearSubmenuExitTimer, currentOpen, openSubmenuIndex, renderedSubmenuIndex]);

  useEffect(() => {
    return () => {
      clearSubmenuCloseDelay();
      clearSubmenuExitTimer();
    };
  }, [clearSubmenuCloseDelay, clearSubmenuExitTimer]);

  useEffect(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }

    if (currentOpen) {
      clearSubmenuCloseDelay();
      clearSubmenuExitTimer();
      return;
    }

    if (!isRendered) return;
    clearSubmenuCloseDelay();
    if (prefersReducedMotion()) {
      setClosing(false);
      setRendered(false);
      return;
    }

    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setClosing(false);
      setRendered(false);
      setRenderedSubmenuIndex(-1);
      setSubmenuClosing(false);
    }, MENU_EXIT_DURATION_MS);

    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, [clearSubmenuCloseDelay, clearSubmenuExitTimer, currentOpen, isRendered]);

  const repositionMainMenu = useCallback(() => {
    if (typeof window === "undefined") return;
    const next = measureMainMenuPosition({
      node: menuRef.current,
      anchorX: effectivePoint.x,
      anchorY: effectivePoint.y,
      fallbackWidth: width || minWidth,
      maxHeightLimit: maxHeight,
    });
    setMenuPos(prev =>
      prev.left === next.left && prev.top === next.top && prev.maxHeight === next.maxHeight && prev.flippedY === next.flippedY ? prev : next,
    );
  }, [effectivePoint.x, effectivePoint.y, maxHeight, minWidth, width]);

  const repositionSubmenu = useCallback(() => {
    if (typeof window === "undefined" || !isSubmenuOpen) return;
    const anchorEl = submenuAnchorElRef.current ?? mainItemRefs.current[openSubmenuIndex];
    const parentMenuRect = menuRef.current?.getBoundingClientRect();
    const rowRect = anchorEl?.getBoundingClientRect();
    if (!parentMenuRect || !rowRect) return;

    const subNode = submenuRef.current;
    const subRect = subNode?.getBoundingClientRect();
    // 保留 getBoundingClientRect().width 的亚像素精度，避免 offsetWidth 向下取整导致手机叠盖子菜单右缘超出父菜单外框。
    const measuredSubWidth = subNode ? Math.max(subNode.offsetWidth, subRect?.width ?? 0) : (subRect?.width ?? 0);
    const viewport = getVisualViewportRect();
    const next = computeSubmenuPosition({
      parentRect: { left: parentMenuRect.left, right: parentMenuRect.right, top: rowRect.top, bottom: rowRect.bottom },
      submenuWidth: measuredSubWidth || resolvedSubmenuWidth || resolvedSubmenuMinWidth,
      submenuHeight: (subNode && subNode.offsetHeight > 0 ? subNode.offsetHeight : subRect?.height) || 160,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      viewportLeft: viewport.left,
      viewportTop: viewport.top,
      margin: CONTEXT_MENU_VIEWPORT_MARGIN,
    });
    setSubmenuPos(prev =>
      prev.left === next.left && prev.top === next.top && prev.maxHeight === next.maxHeight && prev.direction === next.direction ? prev : next,
    );
  }, [isSubmenuOpen, openSubmenuIndex, resolvedSubmenuMinWidth, resolvedSubmenuWidth]);

  useLayoutEffect(() => {
    if (!currentOpen) {
      wasOpenRef.current = false;
      focusedForCurrentOpenRef.current = false;
      return;
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      if (isControlled && !restoreFocusTarget && typeof document !== "undefined") {
        const active = document.activeElement as HTMLElement | null;
        previousFocusRef.current = active && active !== document.body && active !== document.documentElement ? active : null;
      }
    }
    if (!isRendered || focusedForCurrentOpenRef.current) return;
    focusedForCurrentOpenRef.current = true;
    // 按 6072e9be6 恢复（LP-0814）：旧位置 assets/harness/ui/popup.js:218-232
    // 键盘 Shift+F10 / ContextMenu 打开上下文菜单时自动聚焦首个可用菜单项，指针右键不抢焦点。
    const focusPlan = resolveContextMenuOpenFocusPlan({
      keyboardTriggered: shouldFocusFirstOnOpen,
      actions: mainActions,
    });
    if (focusPlan.shouldFocusFirst) {
      setHighlightedIndex(focusPlan.targetIndex);
      const firstBtn = mainItemRefs.current[focusPlan.targetIndex];
      if (firstBtn && firstBtn.isConnected && !firstBtn.disabled) {
        firstBtn.focus({ preventScroll: true });
      }
    }
  }, [currentOpen, isControlled, isRendered, mainActions, restoreFocusTarget, shouldFocusFirstOnOpen]);

  useLayoutEffect(() => {
    if (isRendered && currentOpen) repositionMainMenu();
  }, [isRendered, currentOpen, items, repositionMainMenu]);

  useLayoutEffect(() => {
    if (isSubmenuOpen) repositionSubmenu();
  }, [isSubmenuOpen, subEntries, repositionSubmenu]);

  // 按 6072e9be6 恢复（LP-0822）：旧位置 assets/harness/ui/popup.js:898-902,1055-1064（键盘或点击展开异步子菜单后，在项加载就绪时自动聚焦首项）
  useLayoutEffect(() => {
    if (!isSubmenuOpen || !submenuFocusWhenLoadedRef.current) return;
    const focusPlan = resolveSubmenuFocusAfterLoad({
      focusWhenLoaded: submenuFocusWhenLoadedRef.current,
      subActions,
    });
    submenuFocusWhenLoadedRef.current = focusPlan.keepPendingFocus;
    if (focusPlan.targetIndex >= 0) {
      setSubmenuHighlightedIndex(focusPlan.targetIndex);
      const targetBtn = subItemRefs.current[focusPlan.targetIndex];
      if (targetBtn && targetBtn.isConnected && !targetBtn.disabled) {
        targetBtn.focus({ preventScroll: true });
        targetBtn.scrollIntoView({ block: "nearest" });
      }
    } else if (focusPlan.focusContainer) {
      const container = submenuRef.current;
      if (container && container.isConnected) {
        container.focus({ preventScroll: true });
      }
    }
  }, [isSubmenuOpen, openSubmenuIndex, subActions]);

  const openSubmenu = useCallback(
    (index: number, item: ContextMenuActionItem, buttonEl: HTMLButtonElement | null, focusFirst: boolean) => {
      clearSubmenuCloseDelay();
      if (typeof item.loadSubmenu === "function") {
        startAsyncSubmenuLoad(item);
      }
      submenuAnchorElRef.current = buttonEl ?? mainItemRefs.current[index] ?? null;
      openSubmenuIdRef.current = item.id;
      submenuFocusWhenLoadedRef.current = focusFirst;
      setOpenSubmenuIndex(index);
      if (focusFirst) {
        const candidateItems = Array.isArray(item.submenu)
          ? item.submenu
          : typeof item.loadSubmenu === "function"
            ? (asyncSubmenus[submenuPreloadKey(item)]?.items ?? [])
            : [];
        const normalizedSub = normalizeEntries(candidateItems).actions;
        setSubmenuHighlightedIndex(findEdgeEnabledActionIndex(normalizedSub, "first"));
      } else {
        setSubmenuHighlightedIndex(-1);
      }
    },
    [asyncSubmenus, clearSubmenuCloseDelay, startAsyncSubmenuLoad],
  );

  const closeSubmenu = useCallback(
    (_restoreParentFocus = false) => {
      clearSubmenuCloseDelay();
      openSubmenuIdRef.current = null;
      submenuFocusWhenLoadedRef.current = false;
      setOpenSubmenuIndex(-1);
      setSubmenuHighlightedIndex(-1);
    },
    [clearSubmenuCloseDelay],
  );

  const activateLeaf = useCallback(
    (item: ContextMenuActionItem) => {
      if (item.disabled) return;
      if (typeof item.onSelect === "function") item.onSelect();
      if (typeof onSelect === "function") onSelect(item);
      // 按 6072e9be6 恢复（LP-0822）：旧位置 assets/harness/ui/popup.js:1040（keepOpen 项执行后保持整套菜单展开）
      if (shouldCloseMenuAfterLeafActivate(item)) {
        setOpenState(false);
      }
    },
    [onSelect, setOpenState],
  );

  useContextMenuInteractions({
    currentOpen,
    isSubmenuOpen,
    openSubmenuIndex,
    highlightedIndex,
    submenuHighlightedIndex,
    mainActions,
    subActions,
    menuRef,
    submenuRef,
    mainItemRefs,
    subItemRefs,
    lastPointerTypeRef,
    setHighlightedIndex,
    setSubmenuHighlightedIndex,
    openSubmenu,
    closeSubmenu,
    activateLeaf,
    repositionMainMenu,
    repositionSubmenu,
    setOpenState,
  });

  const handleTriggerContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (disabled || event.defaultPrevented) return;
    const coarseNoHover = typeof window !== "undefined" && window.matchMedia?.("(hover: none) and (pointer: coarse)")?.matches === true;
    const pointerType = (event.nativeEvent as unknown as { pointerType?: string }).pointerType ?? null;
    // 手机 / Android / 触屏环境退让给系统原生长按选字与复制粘贴气泡
    if (shouldYieldToNativeTouchMenu({ isAndroidContainer, pointerType, isDesktopClient, coarseNoHover })) return;

    event.preventDefault();
    const isKeyboard = isKeyboardContextMenuTrigger(event);
    previousFocusRef.current = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
    setOpenedByKeyboard(isKeyboard);
    const targetRect = isKeyboard ? resolveKeyboardAnchorRect(event.currentTarget, event.target) : event.currentTarget.getBoundingClientRect();
    setUncontrolledPoint(isKeyboard ? { x: Math.round(targetRect.left + 12), y: Math.round(targetRect.top + 12) } : { x: event.clientX, y: event.clientY });
    setOpenState(true);
  };

  const handleHoverSubmenu = useCallback(
    (nextSubIdx: number, buttonEl: HTMLButtonElement | null) => {
      clearSubmenuCloseDelay();
      // 按 6072e9be6 恢复（LP-0821）：旧位置 assets/harness/ui/popup.js:688-696（子菜单悬停展开与切换统一 120ms 防抖，允许斜向移入子菜单不闪关）
      if (nextSubIdx >= 0) {
        const candidate = mainActions[nextSubIdx];
        if (!candidate) return;
        submenuCloseDelayTimerRef.current = window.setTimeout(() => {
          submenuCloseDelayTimerRef.current = null;
          openSubmenu(nextSubIdx, candidate, buttonEl, false);
        }, SUBMENU_CLOSE_DELAY_MS);
        return;
      }
      if (openSubmenuIndex >= 0) {
        // 指针滑过相邻普通项时延迟 120ms 再关闭子菜单，允许斜向移入子菜单面板不闪关
        submenuCloseDelayTimerRef.current = window.setTimeout(() => {
          submenuCloseDelayTimerRef.current = null;
          closeSubmenu(false);
        }, SUBMENU_CLOSE_DELAY_MS);
      }
    },
    [clearSubmenuCloseDelay, closeSubmenu, mainActions, openSubmenu, openSubmenuIndex],
  );

  const handleMenuSurfacePointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    // 按 6072e9be6 恢复（LP-0820）：旧位置 assets/harness/ui/popup.js:313-316（记录最近一次指针类型并保护选区）
    lastPointerTypeRef.current = event.pointerType || "";
    const targetEl = event.target as HTMLElement | null;
    if (targetEl?.tagName !== "INPUT") {
      event.preventDefault();
    }
  }, []);

  const portalNode =
    isRendered && typeof document !== "undefined"
      ? createPortal(
          <>
            <div
              ref={menuRef}
              role="menu"
              aria-label={ariaLabel}
              aria-hidden={isClosing ? "true" : undefined}
              data-ending-style={isClosing ? "" : undefined}
              data-direction={menuPos.flippedY ? "up" : "down"}
              // 弹出右键菜单时保护正文或输入框当前划词选区不丢失（同步绑定 pointerdown 与 mousedown，按 6072e9be6 恢复 LP-0820）
              onPointerDown={handleMenuSurfacePointerDown}
              onMouseDown={event => event.preventDefault()}
              // 用户要求手机端/窄屏进入二级子菜单保留浮层且不再额外显示“返回”按钮；
              // 点击露出的父菜单非按钮区域（如分隔线、边距）或按 ArrowLeft 收起子菜单保留父菜单，按 Escape 一次关闭整套菜单（UIP-0096）。
              onClick={event => {
                if (!isSubmenuOpen) return;
                const target = event.target as HTMLElement | null;
                if (target?.closest?.("button")) return;
                openSubmenuIdRef.current = null;
                setOpenSubmenuIndex(-1);
                setSubmenuHighlightedIndex(-1);
              }}
              onContextMenu={event => event.preventDefault()}
              onMouseLeave={() => {
                if (!isSubmenuOpen) setHighlightedIndex(-1);
              }}
              style={{
                left: `${menuPos.left}px`,
                top: `${menuPos.top}px`,
                ...(effectiveWidth !== undefined
                  ? { width: `min(${effectiveWidth}px, calc(100vw - 16px))` }
                  : { width: "max-content", minWidth: `${effectiveMinWidth}px` }),
                maxHeight: `${menuPos.maxHeight}px`,
              }}
              className={cn(
                "elves-menu-popup fixed flex max-w-[calc(100vw-16px)] flex-col overflow-y-auto overscroll-contain outline-none",
                effectiveWidth === undefined && effectiveMinWidth === CONTEXT_MENU_MIN_WIDTH && "min-w-[176px]",
                overlayZ.menu,
                "font-sans text-[length:var(--menu-font-size,13px)] leading-[1.4]",
                className,
              )}
            >
              <ContextMenuPanel
                entries={mainEntries}
                showCheckSlot={mainShowCheck}
                highlightedIndex={highlightedIndex}
                openSubmenuIndex={openSubmenuIndex}
                onHighlight={setHighlightedIndex}
                onHoverSubmenu={handleHoverSubmenu}
                onHoverSubmenuLeave={clearSubmenuCloseDelay}
                onItemPointerDown={handleMenuSurfacePointerDown}
                onActivate={(item, actionIndex, buttonEl, event) => {
                  clearSubmenuCloseDelay();
                  if (hasUsableSubmenu(item)) {
                    // 按 6072e9be6 恢复（LP-0821）：旧位置 assets/harness/ui/popup.js:653-664（仅触屏再次点击已展开父项收起子菜单，桌面点击保持展开）
                    const nativePointerType = (event.nativeEvent as unknown as { pointerType?: string }).pointerType || "";
                    const pointerType = nativePointerType || lastPointerTypeRef.current;
                    lastPointerTypeRef.current = "";
                    const action = resolveSubmenuParentClickAction({
                      isCurrentlyOpen: openSubmenuIndex === actionIndex,
                      pointerType,
                    });
                    if (action === "close") {
                      closeSubmenu(false);
                    } else {
                      openSubmenu(actionIndex, item, buttonEl, true);
                    }
                  } else {
                    activateLeaf(item);
                  }
                }}
                itemRefs={mainItemRefs}
              />
            </div>

            {/* 用户要求窄屏/手机端进入二级子菜单保留浮层但不再额外渲染“返回”按钮（点击父菜单区域/按 ArrowLeft 收起子菜单，按 Escape 一次关闭整套菜单，UIP-0096）。 */}
            {shouldRenderSubmenu ? (
              <div
                ref={submenuRef}
                role="menu"
                tabIndex={-1}
                aria-label={activeSubmenuParent?.label}
                aria-busy={isSubmenuBusy ? "true" : undefined}
                aria-hidden={isClosing || submenuClosing ? "true" : undefined}
                data-ending-style={isClosing || submenuClosing ? "" : undefined}
                data-direction={submenuPos.direction}
                onPointerEnter={() => clearSubmenuCloseDelay()}
                onMouseEnter={() => clearSubmenuCloseDelay()}
                onMouseLeave={() => setSubmenuHighlightedIndex(-1)}
                onPointerDown={handleMenuSurfacePointerDown}
                onMouseDown={event => event.preventDefault()}
                onContextMenu={event => event.preventDefault()}
                style={{
                  left: `${submenuPos.left}px`,
                  top: `${submenuPos.top}px`,
                  ...(resolvedSubmenuAutoWidth
                    ? { width: "max-content", minWidth: `${resolvedSubmenuMinWidth}px` }
                    : { width: `min(${resolvedSubmenuWidth ?? resolvedSubmenuMinWidth}px, calc(100vw - 16px))` }),
                  maxHeight: `${submenuPos.maxHeight}px`,
                }}
                className={cn(
                  "elves-menu-popup fixed flex max-w-[calc(100vw-16px)] flex-col overflow-y-auto overscroll-contain outline-none",
                  overlayZ.submenu,
                  "font-sans text-[length:var(--menu-font-size,13px)] leading-[1.4]",
                )}
              >
                {subEntries.length > 0 ? (
                  <ContextMenuPanel
                    entries={subEntries}
                    showCheckSlot={subShowCheck}
                    highlightedIndex={submenuHighlightedIndex}
                    onHighlight={setSubmenuHighlightedIndex}
                    onItemPointerDown={handleMenuSurfacePointerDown}
                    onActivate={item => activateLeaf(item)}
                    itemRefs={subItemRefs}
                  />
                ) : (
                  <div className="menu-description px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)] text-[length:var(--menu-description-font-size,12px)] leading-[1.4] text-muted select-none">
                    {CONTEXT_MENU_EMPTY_TEXT}
                  </div>
                )}
              </div>
            ) : null}
          </>,
          document.body,
        )
      : null;

  if (children === undefined) return portalNode;

  return (
    <>
      <div onContextMenu={handleTriggerContextMenu} className="contents">
        {children}
      </div>
      {portalNode}
    </>
  );
}
