// 共享图片右键菜单（底座 C，对齐 6072e9be6:assets/harness/ui/media-menu.js & I-04）：
// 用户要求三处图片展示都能复制原图；方案 B 紧凑自适应宽度统一下限 112px，消除 4 字文案右侧空白。（LP-0814 按 6072e9be6 恢复）
// 允许 image 传入函数，支持 Mermaid 主题切换替换内部 <img> 后仍准确复制当前最新图表。（LP-0814 按 6072e9be6 恢复）
// 统一经 resolveContextMenuPopupOptions 归一化坐标、focus 与 restoreFocus：指针右键不抢焦点、不回焦；键盘 Shift+F10/ContextMenu 聚焦首项并保留回焦。（LP-0814 按 6072e9be6 恢复）

import {
  type ClipboardImageTarget,
  ContextMenu,
  type ContextMenuItem,
  type ContextMenuPoint,
  Icon,
  cn,
  computeContextMenuPosition,
  copyImage,
  getVisualViewportRect,
  isKeyboardContextMenuEvent,
  showToast,
} from "@elves/ui";
import { type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { resolveClipboardImageCandidates } from "../../engines/markdown/mediaActions";

export const COMPACT_IMAGE_MENU_MIN_WIDTH = 112;

export interface ImageCopyStatusResult {
  readonly ok: boolean;
  readonly message: string;
}

export interface UseImageContextMenuOptions {
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly ariaLabel?: string;
  readonly onCopyStatus?: (result: ImageCopyStatusResult) => void;
  /** 当图片位于原生 showModal() 的 <dialog> 内时传入 dialog ref，避免 document.body Portal 被模态 dialog 设为 inert */
  readonly hostDialogRef?: RefObject<HTMLDialogElement | null>;
}

export interface ImageContextMenuTriggerResolution {
  readonly point: ContextMenuPoint;
  readonly isKeyboard: boolean;
  readonly restoreFocusTarget: HTMLElement | null;
}

interface ImageContextMenuState {
  readonly open: boolean;
  readonly hasOpened: boolean;
  readonly point: ContextMenuPoint | null;
  readonly keyboardTriggered: boolean;
  readonly restoreFocusTarget: HTMLElement | null;
}

interface FocusableTargetLike {
  readonly isConnected?: boolean;
  readonly disabled?: boolean;
  readonly hasAttribute?: (name: string) => boolean;
  readonly focus?: (options?: FocusOptions) => void;
}

interface ContextEventLike {
  readonly nativeEvent?: unknown;
  readonly clientX?: number;
  readonly clientY?: number;
  readonly button?: number;
  readonly pointerType?: string;
  readonly pointerId?: number;
  readonly currentTarget?: unknown;
  readonly target?: unknown;
}

interface TriggerDocumentLike {
  readonly body?: unknown;
  readonly documentElement?: unknown;
  readonly activeElement?: unknown;
}

function isFocusableElement(candidate: unknown, doc?: TriggerDocumentLike | null): candidate is HTMLElement {
  if (!candidate || typeof candidate !== "object") return false;
  if (doc && (candidate === doc.body || candidate === doc.documentElement)) return false;
  return typeof (candidate as FocusableTargetLike).focus === "function";
}

// 按 6072e9be6 恢复（LP-0814）：旧位置 assets/harness/ui/media-menu.js:29-30 & ui/popup.js:197-232
// 统一归一化图片右键触发坐标、键盘识别（含 (0,0) 与真实 Chromium 非零坐标 button=-1/pointerType=""/pointerId=-1）与回焦目标。
export function resolveImageContextMenuTrigger(
  event: MouseEvent | ReactMouseEvent | ContextEventLike,
  fallbackEl?: Element | FocusableTargetLike | null,
  doc: TriggerDocumentLike | null = typeof document !== "undefined" ? document : null,
): ImageContextMenuTriggerResolution {
  const rawEvent =
    "nativeEvent" in event && event.nativeEvent && typeof event.nativeEvent === "object"
      ? (event.nativeEvent as MouseEvent | PointerEvent)
      : (event as MouseEvent | PointerEvent);
  const isKeyboard = isKeyboardContextMenuEvent(rawEvent);
  const restoreFocusTarget = isKeyboard
    ? isFocusableElement(doc?.activeElement, doc)
      ? doc.activeElement
      : isFocusableElement(fallbackEl, doc)
        ? fallbackEl
        : isFocusableElement(event.currentTarget, doc)
          ? event.currentTarget
          : null
    : null;

  if (!isKeyboard && Number.isFinite(rawEvent.clientX) && Number.isFinite(rawEvent.clientY)) {
    return {
      point: { x: rawEvent.clientX, y: rawEvent.clientY },
      isKeyboard: false,
      restoreFocusTarget: null,
    };
  }

  const anchorEl =
    (fallbackEl && typeof (fallbackEl as Element).getBoundingClientRect === "function" ? (fallbackEl as Element) : null) ??
    (event.currentTarget && typeof (event.currentTarget as Element).getBoundingClientRect === "function" ? (event.currentTarget as Element) : null) ??
    (event.target && typeof (event.target as Element).getBoundingClientRect === "function" ? (event.target as Element) : null);
  const rect = anchorEl?.getBoundingClientRect();
  if (rect && (rect.width > 0 || rect.height > 0)) {
    return {
      point: { x: Math.round(rect.left + 12), y: Math.round(rect.bottom + 4) },
      isKeyboard: true,
      restoreFocusTarget,
    };
  }
  return {
    point: { x: 16, y: 16 },
    isKeyboard: true,
    restoreFocusTarget,
  };
}

// 按 6072e9be6 恢复（LP-0814）：旧位置 assets/harness/ui/popup.js:190,230
// 仅在键盘触发关闭菜单时归还焦点至触发元素，指针右键关闭不回焦避免误挂焦点框。
export function restoreImageContextMenuFocus(keyboardTriggered: boolean, target: FocusableTargetLike | null | undefined): boolean {
  if (!keyboardTriggered || !target || !target.isConnected || typeof target.focus !== "function") return false;
  const isDisabled = Boolean((typeof target.hasAttribute === "function" && target.hasAttribute("disabled")) || target.disabled);
  if (isDisabled) return false;
  target.focus({ preventScroll: true });
  return true;
}

export interface DialogInlineMenuKeyEventLike {
  readonly key: string;
  readonly isComposing?: boolean;
  readonly preventDefault: () => void;
  readonly stopPropagation: () => void;
  readonly stopImmediatePropagation?: () => void;
}

// 按 6072e9be6 恢复（LP-0814）：旧位置 assets/harness/ui/media-menu.js:29-30 & ui/popup.js:427,935-946
// 原生模态 <dialog> 内联图片右键菜单键盘处理：Esc 阻断冒泡防止误关父 dialog 并回焦，Tab 关闭并回焦，方向键聚焦「复制图片」，Enter/Space 激活并关闭。
export function handleDialogInlineImageMenuKeyDown(
  event: DialogInlineMenuKeyEventLike,
  handlers: {
    readonly menuItemEl: FocusableTargetLike | null;
    readonly onCopy: () => void;
    readonly onCloseWithRestore: () => void;
  },
): boolean {
  if (event.isComposing) return false;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
    handlers.onCloseWithRestore();
    return true;
  }
  if (event.key === "Tab") {
    handlers.onCloseWithRestore();
    return true;
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
    event.preventDefault();
    if (handlers.menuItemEl?.isConnected && typeof handlers.menuItemEl.focus === "function") {
      handlers.menuItemEl.focus({ preventScroll: true });
    }
    return true;
  }
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    event.stopPropagation();
    handlers.onCopy();
    handlers.onCloseWithRestore();
    return true;
  }
  return false;
}

export interface DialogInlineImageMenuProps {
  readonly open: boolean;
  readonly point: ContextMenuPoint | null;
  readonly ariaLabel: string;
  readonly keyboardTriggered: boolean;
  readonly restoreFocusTarget: HTMLElement | null;
  readonly onClose: () => void;
  readonly onCopy: () => void;
}

/**
 * 原生模态 `<dialog>.showModal()` 内的顶层右键菜单：
 * 模态 dialog 会把外部 document.body 节点置为 inert，因此将菜单直接挂在 dialog 内部并经 popover="manual" 提升至 top-layer，
 * 视觉与 @elves/ui ContextMenu（.elves-menu-popup，112px 紧凑宽度）保持 100% 一致且不被 overflow:hidden 裁切，
 * 并同步支持键盘 Shift+F10 / ContextMenu 打开时首项聚焦与关闭回焦（LP-0814 按 6072e9be6 恢复）。
 */
export function DialogInlineImageMenu({ open, point, ariaLabel, keyboardTriggered, restoreFocusTarget, onClose, onCopy }: DialogInlineImageMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuItemRef = useRef<HTMLButtonElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: point?.x ?? 16, top: point?.y ?? 16 });

  const closeWithFocusRestore = useCallback(() => {
    onClose();
    restoreImageContextMenuFocus(keyboardTriggered, restoreFocusTarget);
  }, [keyboardTriggered, onClose, restoreFocusTarget]);

  useLayoutEffect(() => {
    if (!open || !point || typeof window === "undefined") return;
    const node = menuRef.current;
    if (node && typeof (node as HTMLElement & { showPopover?: () => void }).showPopover === "function") {
      try {
        (node as HTMLElement & { showPopover: () => void }).showPopover();
      } catch {}
    }
    const width = (node && node.offsetWidth > 0 ? node.offsetWidth : node?.getBoundingClientRect().width) || COMPACT_IMAGE_MENU_MIN_WIDTH;
    const height = (node && node.offsetHeight > 0 ? node.offsetHeight : node?.getBoundingClientRect().height) || 40;
    const viewport = getVisualViewportRect();
    const computed = computeContextMenuPosition({
      anchorX: point.x,
      anchorY: point.y,
      menuWidth: width,
      menuHeight: height,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      viewportLeft: viewport.left,
      viewportTop: viewport.top,
    });
    setPos({ left: computed.left, top: computed.top });

    if (keyboardTriggered && menuItemRef.current?.isConnected && !menuItemRef.current.disabled) {
      menuItemRef.current.focus({ preventScroll: true });
    }

    return () => {
      if (node && typeof (node as HTMLElement & { hidePopover?: () => void }).hidePopover === "function") {
        try {
          (node as HTMLElement & { hidePopover: () => void }).hidePopover();
        } catch {}
      }
    };
  }, [keyboardTriggered, open, point]);

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      closeWithFocusRestore();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      handleDialogInlineImageMenuKeyDown(event, {
        menuItemEl: menuItemRef.current,
        onCopy,
        onCloseWithRestore: closeWithFocusRestore,
      });
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [closeWithFocusRestore, onCopy, open]);

  if (!open || !point) return null;

  return (
    <div
      ref={menuRef}
      popover="manual"
      role="menu"
      aria-label={ariaLabel}
      onMouseDown={event => event.preventDefault()}
      onContextMenu={event => {
        event.preventDefault();
        event.stopPropagation();
      }}
      style={{ left: `${pos.left}px`, top: `${pos.top}px`, minWidth: `${COMPACT_IMAGE_MENU_MIN_WIDTH}px` }}
      className={cn(
        "elves-menu-popup fixed z-[9999] m-0 flex flex-col overflow-y-auto overscroll-contain outline-none",
        "font-sans text-[length:var(--menu-font-size,13px)] leading-[1.4]",
      )}
    >
      <button
        ref={menuItemRef}
        type="button"
        role="menuitem"
        data-highlighted={keyboardTriggered ? "true" : undefined}
        onMouseDown={event => event.preventDefault()}
        onClick={event => {
          event.preventDefault();
          event.stopPropagation();
          onCopy();
          closeWithFocusRestore();
        }}
        className={cn(
          "elves-focus-ring flex min-h-[var(--menu-item-height,32px)] w-full min-w-0 shrink-0 items-center gap-[var(--menu-item-gap,8px)]",
          "rounded-[var(--radius-control,8px)] border-0 bg-transparent px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)]",
          "text-left text-[length:var(--menu-font-size,13px)] leading-[1.4] text-fg cursor-pointer select-none outline-none hover:bg-hover",
          keyboardTriggered && "bg-hover",
        )}
      >
        <span aria-hidden="true" className="inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center text-muted">
          <Icon name="copy" size={14} />
        </span>
        <span className="min-w-0 flex-1 truncate whitespace-nowrap">复制图片</span>
      </button>
    </div>
  );
}

export interface UseImageContextMenuResult {
  readonly isOpen: boolean;
  readonly close: () => void;
  readonly openForImage: (
    event: MouseEvent | ReactMouseEvent,
    targetOrGetter: ClipboardImageTarget | (() => ClipboardImageTarget),
    fallbackEl?: Element | null,
  ) => void;
  readonly contextMenuNode: ReactNode;
}

/**
 * 统一图片右键菜单 Hook：
 * - 固定 minWidth=112、唯一项“复制图片”+ copy 14px 图标；
 * - 点击调用 @elves/ui copyImage 写原图剪贴板（透传 resolveClipboardImageCandidates 多通道回退）并弹 Toast；
 * - 自动阻断冒泡，防止被外层消息气泡右键菜单覆盖；
 * - 统一处理指针与键盘（Shift+F10 / ContextMenu，含 Chromium 非零坐标事件）首项聚焦与关闭回焦。
 */
export function useImageContextMenu({
  isDesktopClient = false,
  isAndroidContainer = false,
  ariaLabel = "图片操作",
  onCopyStatus,
  hostDialogRef,
}: UseImageContextMenuOptions = {}): UseImageContextMenuResult {
  const [state, setState] = useState<ImageContextMenuState>({
    open: false,
    hasOpened: false,
    point: null,
    keyboardTriggered: false,
    restoreFocusTarget: null,
  });
  const targetRef = useRef<ClipboardImageTarget | (() => ClipboardImageTarget)>(null);
  const onCopyStatusRef = useRef(onCopyStatus);
  onCopyStatusRef.current = onCopyStatus;

  const close = useCallback(() => {
    setState(prev => (prev.open ? { ...prev, open: false, point: null, keyboardTriggered: false, restoreFocusTarget: null } : prev));
  }, []);

  const executeCopy = useCallback(() => {
    const emitStatus = (ok: boolean, message: string) => {
      if (onCopyStatusRef.current) {
        onCopyStatusRef.current({ ok, message });
      } else {
        showToast(message, { variant: ok ? "info" : "error" });
      }
    };
    const rawTarget = targetRef.current;
    const resolved = typeof rawTarget === "function" ? rawTarget() : rawTarget;
    if (!resolved) {
      emitStatus(false, "图片尚未就绪");
      return;
    }
    // 按 6072e9be6 恢复（LP-0117 / LP-0362 / LP-0814）：旧位置 assets/harness/ui/media-menu.js:20-23 & ui/clipboard.js:431
    void copyImage(resolved, {
      resolveImageCandidates: resolveClipboardImageCandidates,
      notify: (message, isError) => {
        emitStatus(!isError, message);
      },
    });
  }, []);

  const openForImage = useCallback(
    (event: MouseEvent | ReactMouseEvent, targetOrGetter: ClipboardImageTarget | (() => ClipboardImageTarget), fallbackEl?: Element | null) => {
      event.preventDefault();
      event.stopPropagation();
      targetRef.current = targetOrGetter;
      const { point, isKeyboard, restoreFocusTarget } = resolveImageContextMenuTrigger(event, fallbackEl);
      setState({ open: true, hasOpened: true, point, keyboardTriggered: isKeyboard, restoreFocusTarget });
    },
    [],
  );

  // 稳定 items 与 onOpenChange 引用，并在首次打开前跳过挂载 ContextMenu（首次打开后保持挂载以完整播放 120ms 退场动效），
  // 避免流式输出期间每条 MarkdownView 重渲染都向关闭态 ContextMenu 传入新数组触发级联更新。
  const menuItems = useMemo<ReadonlyArray<ContextMenuItem>>(
    () => [
      {
        id: "copyImage",
        label: "复制图片",
        icon: <Icon name="copy" size={14} />,
        onSelect: executeCopy,
      },
    ],
    [executeCopy],
  );
  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) close();
    },
    [close],
  );

  const renderInsideDialog = Boolean(hostDialogRef);

  const contextMenuNode = renderInsideDialog ? (
    <DialogInlineImageMenu
      open={state.open}
      point={state.point}
      ariaLabel={ariaLabel}
      keyboardTriggered={state.keyboardTriggered}
      restoreFocusTarget={state.restoreFocusTarget}
      onClose={close}
      onCopy={executeCopy}
    />
  ) : state.open || state.hasOpened ? (
    <ContextMenu
      open={state.open}
      anchorPoint={state.point}
      onOpenChange={handleOpenChange}
      minWidth={COMPACT_IMAGE_MENU_MIN_WIDTH}
      restoreFocusOnClose={state.keyboardTriggered}
      restoreFocusTarget={state.restoreFocusTarget}
      isDesktopClient={isDesktopClient}
      isAndroidContainer={isAndroidContainer}
      ariaLabel={ariaLabel}
      items={menuItems}
    />
  ) : null;

  return {
    isOpen: state.open,
    close,
    openForImage,
    contextMenuNode,
  };
}
