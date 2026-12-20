// 全站唯一共享透明图片/流程图全屏灯箱（底座 B，对齐 6072e9be6:workspace-preview.js:143-332 & I-01~I-04）：
// - 唯一原生 <dialog id="image-preview-dialog" class="image-preview-dialog">，遮罩 #000b，无白框/无棋盘格/无底栏胶囊/无下载钮；
// - 右上角 32×32 毛玻璃圆 ×，底部带阴影纯文字 figcaption，Mermaid 打开瞬间固化 var(--bg) 且零 padding；
// - 完整接入 enableImagePreviewZoom（无修饰键滚轮/拖拽/双击/双指捏合/键盘 +/-/0/小图不放大）、
//   150ms 延迟白色星轨“正在加载图片…”、15s 超时文案、失败文案、6px 容差空白关闭、右键“复制图片”与互斥表。

import { Icon, Spinner, cn } from "@elves/ui";
import { type MouseEvent, type MutableRefObject, type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type FocusableElementLike, captureDialogFocusTrigger, restoreDialogFocusOnClose } from "../../engines/markdown/mediaActions";
import { isSafeImageSourceUrl } from "../reader/readerModels";
import { IMAGE_PREVIEW_LOAD_DELAY_MS, MEDIA_LOAD_TIMEOUT_MS, registerActiveMediaCloser } from "./activeMediaRegistry";
import { bindMediaPreviewDismiss, fitMediaPreview } from "./mediaPreviewDismiss";
import { type ImageCopyStatusResult, useImageContextMenu } from "./useImageContextMenu";
import { useImagePreviewZoom } from "./useImagePreviewZoom";

export interface SharedImageLightboxProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly src: string;
  readonly originalSrc?: string;
  readonly alt?: string;
  readonly sourceOwner?: string;
  readonly isDiagram?: boolean;
  readonly allowSvg?: boolean;
  readonly loadDelayMs?: number;
  readonly loadTimeoutMs?: number;
  readonly canPrev?: boolean;
  readonly canNext?: boolean;
  readonly onPrev?: () => void;
  readonly onNext?: () => void;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly onCopyStatus?: (result: ImageCopyStatusResult) => void;
  readonly returnFocusTo?: FocusableElementLike | null;
}

type LightboxPhase = "loading" | "ready" | "error" | "timeout";

function openNativeModalDialog(dialog: HTMLDialogElement): void {
  if (dialog.open) return;
  if (typeof dialog.showModal === "function") {
    try {
      dialog.showModal();
      return;
    } catch {}
  }
  dialog.setAttribute("open", "");
}

function closeNativeModalDialog(dialog: HTMLDialogElement): void {
  if (!dialog.open && !dialog.hasAttribute("open")) return;
  if (typeof dialog.close === "function") {
    try {
      dialog.close();
      return;
    } catch {}
  }
  dialog.removeAttribute("open");
}

/**
 * 按 6072e9be6 恢复（LP-0836）：旧位置 assets/harness/workspace-preview.js:292-302。
 * 原生 `<dialog>` 触发 `close` 事件时无条件清理 `modal-open`、归还焦点给原触发元素 `trigger`，
 * 并在受控 `open` 仍为 true 时同步通知 `onOpenChange(false)`，避免原生关闭/Esc 漏回焦。
 */
export function handleSharedImageLightboxNativeClose(params: {
  readonly isOpen: boolean;
  readonly hasOtherOpenDialog: boolean;
  readonly removeBodyModalClass: () => void;
  readonly restoreFocusOnce: () => void;
  readonly notifyClose: () => void;
}): void {
  if (!params.hasOtherOpenDialog) {
    params.removeBodyModalClass();
  }
  params.restoreFocusOnce();
  if (params.isOpen) {
    params.notifyClose();
  }
}

function readLockedSurfaceBg(isDiagram: boolean): string | undefined {
  if (!isDiagram || typeof document === "undefined" || typeof getComputedStyle !== "function") return undefined;
  const value = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
  return value || undefined;
}

function ImageLightboxFigure({
  panelRef,
  viewportRef,
  imageRef,
  closeBtnRef,
  safeSrc,
  displayAlt,
  captionText,
  phase,
  errorMessage,
  isDiagram,
  diagramSurfaceBg,
  canPrev,
  canNext,
  onPrev,
  onNext,
  onClose,
  onImageLoad,
  onImageError,
  onImageContextMenu,
}: {
  readonly panelRef: React.RefObject<HTMLElement | null>;
  readonly viewportRef: React.RefObject<HTMLDivElement | null>;
  readonly imageRef: React.RefObject<HTMLImageElement | null>;
  readonly closeBtnRef: React.RefObject<HTMLButtonElement | null>;
  readonly safeSrc: string;
  readonly displayAlt: string;
  readonly captionText: string;
  readonly phase: LightboxPhase;
  readonly errorMessage: string;
  readonly isDiagram: boolean;
  readonly diagramSurfaceBg?: string;
  readonly canPrev: boolean;
  readonly canNext: boolean;
  readonly onPrev?: () => void;
  readonly onNext?: () => void;
  readonly onClose: () => void;
  readonly onImageLoad: () => void;
  readonly onImageError: () => void;
  readonly onImageContextMenu: (event: MouseEvent<HTMLImageElement>) => void;
}) {
  const isUnavailable = phase === "error" || phase === "timeout";
  return (
    <figure ref={panelRef} className="image-preview-panel">
      <button
        ref={closeBtnRef}
        type="button"
        data-role="media-lightbox-close"
        title="关闭图片预览"
        aria-label="关闭图片预览"
        onClick={onClose}
        className="image-preview-close"
      >
        <Icon name="close" size={16} />
      </button>

      {canPrev ? (
        <button
          type="button"
          aria-label="上一张图片"
          onClick={event => {
            event.stopPropagation();
            onPrev?.();
          }}
          className="image-preview-close !right-auto !left-4 !top-1/2 !-translate-y-1/2"
        >
          <Icon name="chevronLeft" size={16} />
        </button>
      ) : null}

      {canNext ? (
        <button
          type="button"
          aria-label="下一张图片"
          onClick={event => {
            event.stopPropagation();
            onNext?.();
          }}
          className="image-preview-close !top-1/2 !-translate-y-1/2"
        >
          <Icon name="chevronRight" size={16} />
        </button>
      ) : null}

      <div
        ref={viewportRef}
        tabIndex={0}
        role="group"
        aria-label="图片预览，可双指或滚轮缩放、拖动查看，按 0 恢复完整显示"
        className={cn("image-preview-viewport", isUnavailable && "image-preview-unavailable")}
      >
        {isUnavailable ? (
          <span role="alert" data-image-preview-error="true" className="px-4 text-center text-[#ddd]">
            {errorMessage}
          </span>
        ) : (
          <img
            ref={imageRef}
            key={safeSrc}
            src={safeSrc}
            data-original-src={safeSrc}
            alt={displayAlt}
            draggable={false}
            decoding="async"
            onLoad={onImageLoad}
            onError={onImageError}
            onContextMenu={onImageContextMenu}
            style={isDiagram && diagramSurfaceBg ? { backgroundColor: diagramSurfaceBg } : undefined}
            className={cn("image-preview-image", isDiagram && "image-preview-diagram", phase === "ready" ? "image-preview-ready visible" : "invisible")}
          />
        )}
      </div>

      <figcaption className="image-preview-caption">{captionText}</figcaption>
    </figure>
  );
}

interface ImageLightboxDialogLifecycleArgs {
  readonly open: boolean;
  readonly safeSrc: string | null;
  readonly dialogRef: RefObject<HTMLDialogElement | null>;
  readonly panelRef: RefObject<HTMLElement | null>;
  readonly viewportRef: RefObject<HTMLDivElement | null>;
  readonly imageRef: RefObject<HTMLImageElement | null>;
  readonly layoutHandleRef: MutableRefObject<ReturnType<typeof fitMediaPreview> | null>;
  readonly onOpenChangeRef: RefObject<(open: boolean) => void>;
  readonly returnFocusTo: FocusableElementLike | null | undefined;
  readonly requestClose: () => void;
}

function useImageLightboxDialogLifecycle({
  open,
  safeSrc,
  dialogRef,
  panelRef,
  viewportRef,
  imageRef,
  layoutHandleRef,
  onOpenChangeRef,
  returnFocusTo,
  requestClose,
}: ImageLightboxDialogLifecycleArgs): void {
  const returnFocusToRef = useRef<FocusableElementLike | null | undefined>(returnFocusTo);
  returnFocusToRef.current = returnFocusTo;
  const sessionFocusTriggerRef = useRef<FocusableElementLike | null>(null);
  const openRef = useRef(open);
  openRef.current = open;

  useLayoutEffect(() => {
    if (!open || !safeSrc) return;
    const dialog = dialogRef.current;
    const panel = panelRef.current;
    const viewport = viewportRef.current;
    if (!dialog || !panel || !viewport) return;

    // 按 6072e9be6 恢复（LP-0345 / LP-0753）：旧位置 assets/harness/workspace-preview.js:299-301
    // 打开前捕获显式触发器（优先 returnFocusTo，支持点击 .mermaid-diagram-trigger 时焦点未提前落入按钮的场景）或当前活跃元素，
    // 整个打开会话期间保持触发器引用，关闭时仅在无其他活跃 dialog[open] 时归还触发器焦点。
    if (!sessionFocusTriggerRef.current) {
      sessionFocusTriggerRef.current = returnFocusToRef.current ?? captureDialogFocusTrigger();
    }
    let focusRestored = false;
    const restoreFocusOnce = () => {
      if (focusRestored) return;
      focusRestored = true;
      const trigger = sessionFocusTriggerRef.current;
      sessionFocusTriggerRef.current = null;
      restoreDialogFocusOnClose(dialog, trigger);
    };
    const handleNativeClose = () => {
      // 切图或替换图片源时，旧 useLayoutEffect cleanup 调用 dialog.close() 异步派发的 close 事件可能在新图 showModal() 之后到达；
      // 此时 dialog.open 已为 true，必须忽略过期 close 事件防止误关灯箱。
      if (dialog.open) return;
      // 按 6072e9be6 恢复（LP-0836）：旧位置 assets/harness/workspace-preview.js:292-302
      const otherOpen = Array.from(document.querySelectorAll("dialog[open]")).some(el => el !== dialog);
      handleSharedImageLightboxNativeClose({
        isOpen: openRef.current,
        hasOtherOpenDialog: otherOpen,
        removeBodyModalClass: () => document.body?.classList?.remove("modal-open"),
        restoreFocusOnce,
        notifyClose: () => onOpenChangeRef.current(false),
      });
    };
    dialog.addEventListener("close", handleNativeClose);
    document.body?.classList?.add("modal-open");

    openNativeModalDialog(dialog);
    const layout = fitMediaPreview(dialog, panel, viewport, null, { fillAvailable: true });
    layoutHandleRef.current = layout;
    layout.resize();
    const disposeDismiss = bindMediaPreviewDismiss(dialog, imageRef.current, viewport, requestClose);

    return () => {
      dialog.removeEventListener("close", handleNativeClose);
      disposeDismiss();
      layout.dispose();
      layoutHandleRef.current = null;
      closeNativeModalDialog(dialog);
      if (!openRef.current) {
        restoreFocusOnce();
      }
    };
  }, [dialogRef, imageRef, layoutHandleRef, onOpenChangeRef, open, panelRef, requestClose, safeSrc, viewportRef]);

  useEffect(
    () => () => {
      if (sessionFocusTriggerRef.current) {
        const trigger = sessionFocusTriggerRef.current;
        sessionFocusTriggerRef.current = null;
        restoreDialogFocusOnClose(dialogRef.current, trigger);
      }
    },
    [dialogRef],
  );
}

function useImageLightboxKeyboardNav(
  open: boolean,
  safeSrc: string | null,
  canPrev: boolean,
  canNext: boolean,
  onPrev?: () => void,
  onNext?: () => void,
): void {
  useEffect(() => {
    if (!open || !safeSrc || (!canPrev && !canNext) || typeof window === "undefined") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "ArrowLeft" && canPrev) {
        event.preventDefault();
        onPrev?.();
      } else if (event.key === "ArrowRight" && canNext) {
        event.preventDefault();
        onNext?.();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [canNext, canPrev, onNext, onPrev, open, safeSrc]);
}

export function SharedImageLightbox({
  open,
  onOpenChange,
  src,
  originalSrc,
  alt,
  sourceOwner,
  isDiagram = false,
  allowSvg = false,
  loadDelayMs = IMAGE_PREVIEW_LOAD_DELAY_MS,
  loadTimeoutMs = MEDIA_LOAD_TIMEOUT_MS,
  canPrev = false,
  canNext = false,
  onPrev,
  onNext,
  isDesktopClient = false,
  isAndroidContainer = false,
  onCopyStatus,
  returnFocusTo,
}: SharedImageLightboxProps) {
  const effectiveAllowSvg = allowSvg || isDiagram;
  const rawCandidate = (originalSrc || src || "").trim();
  const safeSrc = rawCandidate && isSafeImageSourceUrl(rawCandidate, undefined, { allowSvg: effectiveAllowSvg }) ? rawCandidate : null;

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const layoutHandleRef = useRef<ReturnType<typeof fitMediaPreview> | null>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const [phase, setPhase] = useState<LightboxPhase>("loading");
  const [showLoadingIndicator, setShowLoadingIndicator] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [captionPrefix, setCaptionPrefix] = useState("");
  const [diagramSurfaceBg, setDiagramSurfaceBg] = useState<string | undefined>(undefined);
  const phaseRef = useRef<LightboxPhase>("loading");
  phaseRef.current = phase;

  const requestClose = useCallback(() => {
    onOpenChangeRef.current(false);
  }, []);

  const imageContextMenu = useImageContextMenu({
    isDesktopClient,
    isAndroidContainer,
    ariaLabel: isDiagram ? "流程图操作" : "图片操作",
    onCopyStatus,
    hostDialogRef: dialogRef,
  });

  // 互斥登记与生命周期重置：打开时关停全部其它在途图片/视频灯箱，固化 Mermaid 背景色并启动 150ms 延迟指示与 15s 超时守卫。
  useEffect(() => {
    if (!open || !safeSrc) {
      imageContextMenu.close();
      return;
    }
    const unregister = registerActiveMediaCloser(() => onOpenChangeRef.current(false), dialogRef.current);
    setDiagramSurfaceBg(readLockedSurfaceBg(isDiagram));
    setPhase("loading");
    setShowLoadingIndicator(false);
    setErrorMessage("");
    setCaptionPrefix("");

    const delayTimer =
      loadDelayMs > 0
        ? setTimeout(() => {
            if (phaseRef.current === "loading") setShowLoadingIndicator(true);
          }, loadDelayMs)
        : null;
    if (loadDelayMs <= 0) setShowLoadingIndicator(true);

    const timeoutTimer = setTimeout(() => {
      if (phaseRef.current !== "loading") return;
      try {
        imageRef.current?.removeAttribute("src");
      } catch {}
      setPhase("timeout");
      setShowLoadingIndicator(false);
      setErrorMessage("图片加载超时，请检查网络或关闭后重试");
      setCaptionPrefix("图片加载超时");
    }, loadTimeoutMs);

    return () => {
      if (delayTimer !== null) clearTimeout(delayTimer);
      clearTimeout(timeoutTimer);
      unregister();
    };
  }, [imageContextMenu.close, isDiagram, loadDelayMs, loadTimeoutMs, open, safeSrc]);

  useImageLightboxDialogLifecycle({
    open,
    safeSrc,
    dialogRef,
    panelRef,
    viewportRef,
    imageRef,
    layoutHandleRef,
    onOpenChangeRef,
    returnFocusTo,
    requestClose,
  });

  useImagePreviewZoom({
    viewportRef,
    imageRef,
    enabled: Boolean(open && safeSrc && phase === "ready"),
    resetKey: `${safeSrc ?? ""}::${phase}`,
  });

  useImageLightboxKeyboardNav(open, safeSrc, canPrev, canNext, onPrev, onNext);

  useEffect(() => {
    if (!open || !safeSrc || phase !== "loading") return;
    const img = imageRef.current;
    if (!img || !img.complete || !img.naturalWidth || !img.naturalHeight) return;
    setPhase("ready");
    setShowLoadingIndicator(false);
    layoutHandleRef.current?.resize();
  }, [open, phase, safeSrc]);

  // 按 v0.1.3 基线还原（UIP-0295 / UIP-0450 / media-state.js:109-122,138）：
  // 必须等 phase 退出 loading（React 已从 <dialog> 移除 visibility:hidden 的 .media-preview-loading）后再聚焦关闭按钮，
  // 否则浏览器会忽略不可见按钮的 .focus()，导致焦点滞留 body、指针打开态无法命中 :focus:not(:focus-visible) 清除 box-shadow（桌面与手机共用）。
  useEffect(() => {
    if (!open || !safeSrc || phase === "loading") return;
    const dialog = dialogRef.current;
    const closeBtn = closeBtnRef.current;
    if (!dialog || !closeBtn) return;
    const focusedDialog = document.activeElement?.closest("dialog");
    if (!focusedDialog || focusedDialog === dialog) {
      closeBtn.focus({ preventScroll: true });
    }
  }, [open, phase, safeSrc]);

  const handleImageLoad = useCallback(() => {
    const img = imageRef.current;
    if (!img || phaseRef.current === "timeout") return;
    const finalize = () => {
      if (phaseRef.current === "timeout") return;
      if (!img.naturalWidth || !img.naturalHeight) {
        setPhase("error");
        setShowLoadingIndicator(false);
        setErrorMessage("图片不可用，请关闭后重试");
        setCaptionPrefix("图片不可用");
        return;
      }
      setPhase("ready");
      setShowLoadingIndicator(false);
      layoutHandleRef.current?.resize();
    };
    if (typeof img.decode === "function") void img.decode().then(finalize, finalize);
    else finalize();
  }, []);

  const handleImageError = useCallback(() => {
    if (phaseRef.current === "timeout") return;
    setPhase("error");
    setShowLoadingIndicator(false);
    setErrorMessage("图片不可用，请关闭后重试");
    setCaptionPrefix("图片不可用");
  }, []);

  if (!open || !safeSrc || typeof document === "undefined") return null;

  const isLoading = phase === "loading";
  const isUnavailable = phase === "error" || phase === "timeout";
  // 按 v0.1.3 基线还原（UIP-0156、UIP-0294 / media-state.js:49,75,137）：保留传入文件名，无 alt 时三处分别兜底「图片预览」「图片」「附件」（桌面与手机共用）
  const normalizedAlt = alt?.trim() || "";
  const displayAlt = normalizedAlt || "图片";
  const captionText = isUnavailable && captionPrefix ? `${captionPrefix}：${normalizedAlt || "附件"}` : displayAlt;

  return createPortal(
    <dialog
      ref={dialogRef}
      id="image-preview-dialog"
      aria-label={normalizedAlt || "图片预览"}
      aria-busy={isLoading ? "true" : undefined}
      data-image-preview-dialog="true"
      data-role="media-lightbox"
      data-flowchart={isDiagram ? "true" : "false"}
      data-source-owner={sourceOwner || undefined}
      data-loading={isLoading ? "true" : "false"}
      onCancel={event => {
        event.preventDefault();
        if (imageContextMenu.isOpen) imageContextMenu.close();
        else requestClose();
      }}
      className={cn("image-preview-dialog", isLoading ? "media-preview-loading" : "image-preview-presented")}
    >
      <ImageLightboxFigure
        panelRef={panelRef}
        viewportRef={viewportRef}
        imageRef={imageRef}
        closeBtnRef={closeBtnRef}
        safeSrc={safeSrc}
        displayAlt={displayAlt}
        captionText={captionText}
        phase={phase}
        errorMessage={errorMessage}
        isDiagram={isDiagram}
        diagramSurfaceBg={diagramSurfaceBg}
        canPrev={canPrev}
        canNext={canNext}
        onPrev={onPrev}
        onNext={onNext}
        onClose={requestClose}
        onImageLoad={handleImageLoad}
        onImageError={handleImageError}
        onImageContextMenu={event => {
          imageContextMenu.openForImage(event, () => {
            const node = imageRef.current;
            if (node) {
              (node as HTMLImageElement & { originalImageSource?: string }).originalImageSource = safeSrc;
              return node;
            }
            return { originalImageSource: safeSrc, src: safeSrc };
          });
        }}
      />

      {/* 用户要求图片预览加载态不再渲染「取消」按钮（已有点击遮罩/Esc 关闭能力）；150ms 后淡入居中白色星轨 */}
      {isLoading && showLoadingIndicator ? (
        <div className="media-preview-loading-indicator" data-image-preview-loading="true">
          <span role="status" className="media-preview-loading-label flex items-center gap-2.5 text-[0.92857rem] text-white">
            <Spinner size={18} className="text-white" />
            <span>正在加载图片…</span>
          </span>
        </div>
      ) : null}

      {imageContextMenu.contextMenuNode}
    </dialog>,
    document.body,
  );
}
