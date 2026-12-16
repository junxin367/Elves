// 共享图片右键菜单（底座 C，对齐 6072e9be6:assets/harness/ui/media-menu.js & I-04）：
// 用户要求全部 6 处图片展示（输入区、用户消息附件、Markdown/Mermaid、文件阅读器、变更对比、全屏灯箱）
// 统一使用 112px 紧凑右键菜单，唯一项“复制图片” + copy 14px 图标，调用 @elves/ui copyImage 写入原图并自动弹 Toast，
// 强制阻断冒泡防止被外层 MessageRow 文本菜单吞掉。

import { type ClipboardImageTarget, ContextMenu, type ContextMenuPoint, Icon, cn, copyImage, showToast } from "@elves/ui";
import { type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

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

interface ImageContextMenuState {
  readonly open: boolean;
  readonly point: ContextMenuPoint | null;
  readonly keyboardTriggered: boolean;
}

function resolveEventAnchorPoint(event: MouseEvent | ReactMouseEvent, fallbackEl?: Element | null): { point: ContextMenuPoint; isKeyboard: boolean } {
  const isKeyboard = event.clientX === 0 && event.clientY === 0;
  if (!isKeyboard && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
    return { point: { x: event.clientX, y: event.clientY }, isKeyboard: false };
  }
  const el = fallbackEl ?? (event.currentTarget instanceof Element ? event.currentTarget : event.target instanceof Element ? event.target : null);
  const rect = el?.getBoundingClientRect();
  if (rect && (rect.width > 0 || rect.height > 0)) {
    return { point: { x: Math.round(rect.left + 12), y: Math.round(rect.bottom + 4) }, isKeyboard: true };
  }
  return { point: { x: 16, y: 16 }, isKeyboard: true };
}

interface DialogInlineImageMenuProps {
  readonly open: boolean;
  readonly point: ContextMenuPoint | null;
  readonly ariaLabel: string;
  readonly onClose: () => void;
  readonly onCopy: () => void;
}

/**
 * 原生模态 `<dialog>.showModal()` 内的顶层右键菜单：
 * 模态 dialog 会把外部 document.body 节点置为 inert，因此将菜单直接挂在 dialog 内部并经 popover="manual" 提升至 top-layer，
 * 视觉与 @elves/ui ContextMenu（.elves-menu-popup，112px 紧凑宽度）保持 100% 一致且不被 overflow:hidden 裁切。
 */
function DialogInlineImageMenu({ open, point, ariaLabel, onClose, onCopy }: DialogInlineImageMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: point?.x ?? 16, top: point?.y ?? 16 });

  useLayoutEffect(() => {
    if (!open || !point || typeof window === "undefined") return;
    const node = menuRef.current;
    if (node && typeof (node as HTMLElement & { showPopover?: () => void }).showPopover === "function") {
      try {
        (node as HTMLElement & { showPopover: () => void }).showPopover();
      } catch {}
    }
    const width = node?.getBoundingClientRect().width || COMPACT_IMAGE_MENU_MIN_WIDTH;
    const height = node?.getBoundingClientRect().height || 40;
    const vw = window.visualViewport?.width || window.innerWidth;
    const vh = window.visualViewport?.height || window.innerHeight;
    const left = Math.max(8, Math.min(vw - width - 8, point.x));
    const top = Math.max(8, Math.min(vh - height - 8, point.y));
    setPos({ left, top });

    return () => {
      if (node && typeof (node as HTMLElement & { hidePopover?: () => void }).hidePopover === "function") {
        try {
          (node as HTMLElement & { hidePopover: () => void }).hidePopover();
        } catch {}
      }
    };
  }, [open, point]);

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onClose();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [onClose, open]);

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
        type="button"
        role="menuitem"
        onMouseDown={event => event.preventDefault()}
        onClick={event => {
          event.preventDefault();
          event.stopPropagation();
          onCopy();
          onClose();
        }}
        className={cn(
          "elves-focus-ring flex min-h-[var(--menu-item-height,32px)] w-full min-w-0 shrink-0 items-center gap-[var(--menu-item-gap,8px)]",
          "rounded-[var(--radius-control,8px)] border-0 bg-transparent px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)]",
          "text-left text-[length:var(--menu-font-size,13px)] leading-[1.4] text-fg cursor-pointer select-none outline-none hover:bg-hover",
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
 * - 点击调用 @elves/ui copyImage 写原图剪贴板并弹 Toast；
 * - 自动阻断冒泡，防止被外层消息气泡右键菜单覆盖。
 */
export function useImageContextMenu({
  isDesktopClient = false,
  isAndroidContainer = false,
  ariaLabel = "图片操作",
  onCopyStatus,
  hostDialogRef,
}: UseImageContextMenuOptions = {}): UseImageContextMenuResult {
  const [state, setState] = useState<ImageContextMenuState>({ open: false, point: null, keyboardTriggered: false });
  const targetRef = useRef<ClipboardImageTarget | (() => ClipboardImageTarget)>(null);
  const onCopyStatusRef = useRef(onCopyStatus);
  onCopyStatusRef.current = onCopyStatus;

  const close = useCallback(() => {
    setState(prev => (prev.open ? { open: false, point: null, keyboardTriggered: false } : prev));
  }, []);

  const executeCopy = useCallback(() => {
    const rawTarget = targetRef.current;
    const resolved = typeof rawTarget === "function" ? rawTarget() : rawTarget;
    if (!resolved) {
      const msg = "图片尚未就绪";
      showToast(msg, { variant: "error" });
      onCopyStatusRef.current?.({ ok: false, message: msg });
      return;
    }
    void copyImage(resolved, {
      notify: (message, isError) => {
        showToast(message, { variant: isError ? "error" : "info" });
        onCopyStatusRef.current?.({ ok: !isError, message });
      },
    });
  }, []);

  const openForImage = useCallback(
    (event: MouseEvent | ReactMouseEvent, targetOrGetter: ClipboardImageTarget | (() => ClipboardImageTarget), fallbackEl?: Element | null) => {
      event.preventDefault();
      event.stopPropagation();
      targetRef.current = targetOrGetter;
      const { point, isKeyboard } = resolveEventAnchorPoint(event, fallbackEl);
      setState({ open: true, point, keyboardTriggered: isKeyboard });
    },
    [],
  );

  const renderInsideDialog = Boolean(hostDialogRef);

  const contextMenuNode = renderInsideDialog ? (
    <DialogInlineImageMenu open={state.open} point={state.point} ariaLabel={ariaLabel} onClose={close} onCopy={executeCopy} />
  ) : (
    <ContextMenu
      open={state.open}
      anchorPoint={state.point}
      onOpenChange={nextOpen => {
        if (!nextOpen) close();
      }}
      minWidth={COMPACT_IMAGE_MENU_MIN_WIDTH}
      restoreFocusOnClose={state.keyboardTriggered}
      isDesktopClient={isDesktopClient}
      isAndroidContainer={isAndroidContainer}
      ariaLabel={ariaLabel}
      items={[
        {
          id: "copyImage",
          label: "复制图片",
          icon: <Icon name="copy" size={14} />,
          onSelect: executeCopy,
        },
      ]}
    />
  );

  return {
    isOpen: state.open,
    close,
    openForImage,
    contextMenuNode,
  };
}
