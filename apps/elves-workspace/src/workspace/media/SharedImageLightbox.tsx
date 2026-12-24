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

const MAX_LOADED_IMAGES_CACHE = 16;

interface ImageLoadState {
  readonly src: string | null;
  readonly phase: LightboxPhase;
  readonly errorMessage: string;
  readonly captionPrefix: string;
}

const INITIAL_LOAD_STATE: ImageLoadState = {
  src: null,
  phase: "loading",
  errorMessage: "",
  captionPrefix: "",
};

function touchLoadedImageCache(prev: readonly string[], nextSrc: string): readonly string[] {
  const existingIdx = prev.indexOf(nextSrc);
  if (existingIdx !== -1 && existingIdx === prev.length - 1) return prev;
  const next = existingIdx === -1 ? [...prev, nextSrc] : [...prev.slice(0, existingIdx), ...prev.slice(existingIdx + 1), nextSrc];
  return next.length > MAX_LOADED_IMAGES_CACHE ? next.slice(next.length - MAX_LOADED_IMAGES_CACHE) : next;
}

function ImageLightboxFigure({
  panelRef,
  viewportRef,
  closeBtnRef,
  renderedSrcs,
  activeSrc,
  displayAlt,
  captionText,
  isUnavailable,
  errorMessage,
  isDiagram,
  diagramSurfaceBg,
  canPrev,
  canNext,
  onPrev,
  onNext,
  onClose,
  onRegisterImageNode,
  onImageLoad,
  onImageError,
  onImageContextMenu,
}: {
  readonly panelRef: React.RefObject<HTMLElement | null>;
  readonly viewportRef: React.RefObject<HTMLDivElement | null>;
  readonly closeBtnRef: React.RefObject<HTMLButtonElement | null>;
  readonly renderedSrcs: readonly string[];
  readonly activeSrc: string | null;
  readonly displayAlt: string;
  readonly captionText: string;
  readonly isUnavailable: boolean;
  readonly errorMessage: string;
  readonly isDiagram: boolean;
  readonly diagramSurfaceBg?: string;
  readonly canPrev: boolean;
  readonly canNext: boolean;
  readonly onPrev?: () => void;
  readonly onNext?: () => void;
  readonly onClose: () => void;
  readonly onRegisterImageNode: (imgSrc: string, node: HTMLImageElement | null) => void;
  readonly onImageLoad: (imgSrc: string, node: HTMLImageElement) => void;
  readonly onImageError: (imgSrc: string) => void;
  readonly onImageContextMenu: (event: MouseEvent<HTMLImageElement>, imgSrc: string, node: HTMLImageElement) => void;
}) {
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
        {/* 用户要求（2026-12-23）：同一打开会话内保活已解码 <img> 节点（最多 16 张），切回已加载图片直接显示且不重发请求；
         * 切换到未加载图片时保留当前画面并在后台加载新 <img>，避免白屏/黑屏闪烁与重复淡入。 */}
        {renderedSrcs.map(imgSrc => {
          const isVisible = !isUnavailable && activeSrc === imgSrc;
          return (
            <img
              key={imgSrc}
              ref={node => {
                onRegisterImageNode(imgSrc, node);
              }}
              src={imgSrc}
              data-original-src={imgSrc}
              data-active-preview={isVisible ? "true" : undefined}
              alt={isVisible ? displayAlt : ""}
              aria-hidden={isVisible ? undefined : true}
              draggable={false}
              decoding="async"
              onLoad={event => {
                onImageLoad(imgSrc, event.currentTarget);
              }}
              onError={() => {
                onImageError(imgSrc);
              }}
              onContextMenu={event => {
                onImageContextMenu(event, imgSrc, event.currentTarget);
              }}
              style={isDiagram && diagramSurfaceBg ? { backgroundColor: diagramSurfaceBg } : undefined}
              className={cn(
                "image-preview-image",
                isDiagram && "image-preview-diagram",
                isVisible ? "image-preview-ready visible" : "invisible pointer-events-none",
              )}
            />
          );
        })}

        {isUnavailable ? (
          <span role="alert" data-image-preview-error="true" className="relative z-[1] px-4 text-center text-[#ddd]">
            {errorMessage}
          </span>
        ) : null}
      </div>

      <figcaption className="image-preview-caption">{captionText}</figcaption>
    </figure>
  );
}

interface ImageLightboxDialogLifecycleArgs {
  readonly openSessionActive: boolean;
  readonly dialogRef: RefObject<HTMLDialogElement | null>;
  readonly panelRef: RefObject<HTMLElement | null>;
  readonly viewportRef: RefObject<HTMLDivElement | null>;
  readonly imageRef: RefObject<HTMLImageElement | null>;
  readonly layoutHandleRef: MutableRefObject<ReturnType<typeof fitMediaPreview> | null>;
  readonly onOpenChangeRef: RefObject<(open: boolean) => void>;
  readonly returnFocusTo: FocusableElementLike | null | undefined;
  readonly requestClose: () => void;
  readonly onSessionEnd: () => void;
}

function useImageLightboxDialogLifecycle({
  openSessionActive,
  dialogRef,
  panelRef,
  viewportRef,
  imageRef,
  layoutHandleRef,
  onOpenChangeRef,
  returnFocusTo,
  requestClose,
  onSessionEnd,
}: ImageLightboxDialogLifecycleArgs): void {
  const returnFocusToRef = useRef<FocusableElementLike | null | undefined>(returnFocusTo);
  returnFocusToRef.current = returnFocusTo;
  const sessionFocusTriggerRef = useRef<FocusableElementLike | null>(null);
  const openSessionActiveRef = useRef(openSessionActive);
  openSessionActiveRef.current = openSessionActive;
  const onSessionEndRef = useRef(onSessionEnd);
  onSessionEndRef.current = onSessionEnd;

  useLayoutEffect(() => {
    if (!openSessionActive) return;
    const dialog = dialogRef.current;
    const panel = panelRef.current;
    const viewport = viewportRef.current;
    if (!dialog || !panel || !viewport) return;

    // 互斥登记与模态壳仅跟随打开会话生命周期（不随 safeSrc 变化销毁重建），
    // 防止左右切图触发 dialog.close()/showModal() 造成黑屏闪烁及 ::backdrop 淡入重播。
    const unregister = registerActiveMediaCloser(() => onOpenChangeRef.current(false), dialog);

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
      // 若快速重开时上一次关闭异步派发了 close 事件且 dialog.open 已为 true，必须忽略过期事件防止误关灯箱。
      if (dialog.open) return;
      // 按 6072e9be6 恢复（LP-0836）：旧位置 assets/harness/workspace-preview.js:292-302
      const otherOpen = Array.from(document.querySelectorAll("dialog[open]")).some(el => el !== dialog);
      handleSharedImageLightboxNativeClose({
        isOpen: openSessionActiveRef.current,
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
    const disposeDismiss = bindMediaPreviewDismiss(dialog, () => imageRef.current, viewport, requestClose);

    return () => {
      dialog.removeEventListener("close", handleNativeClose);
      disposeDismiss();
      layout.dispose();
      layoutHandleRef.current = null;
      unregister();
      closeNativeModalDialog(dialog);
      onSessionEndRef.current();
      if (!openSessionActiveRef.current) {
        restoreFocusOnce();
      }
    };
  }, [dialogRef, imageRef, layoutHandleRef, onOpenChangeRef, openSessionActive, panelRef, requestClose, viewportRef]);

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

function useLightboxInitialFocus({
  openSessionActive,
  hasPresented,
  initialFocusDoneRef,
  dialogRef,
  closeBtnRef,
}: {
  readonly openSessionActive: boolean;
  readonly hasPresented: boolean;
  readonly initialFocusDoneRef: { current: boolean };
  readonly dialogRef: { readonly current: HTMLDialogElement | null };
  readonly closeBtnRef: { readonly current: HTMLButtonElement | null };
}) {
  // 按 v0.1.3 基线还原（UIP-0295 / UIP-0450 / media-state.js:109-122,138）：
  // 仅在首次打开退出 loading（React 已从 <dialog> 移除 visibility:hidden 的 .media-preview-loading）后聚焦关闭按钮一次，
  // 避免左右切图时把焦点从切换按钮抢回关闭按钮（桌面与手机共用）。
  useEffect(() => {
    if (!openSessionActive || !hasPresented || initialFocusDoneRef.current) return;
    const dialog = dialogRef.current;
    const closeBtn = closeBtnRef.current;
    if (!dialog || !closeBtn) return;
    initialFocusDoneRef.current = true;
    const focusedDialog = document.activeElement?.closest("dialog");
    if (!focusedDialog || focusedDialog === dialog) {
      closeBtn.focus({ preventScroll: true });
    }
  }, [closeBtnRef, dialogRef, hasPresented, initialFocusDoneRef, openSessionActive]);
}

function ImageLightboxLoadingIndicator({ isSwitchLoading }: { readonly isSwitchLoading: boolean }) {
  return (
    <div className={cn("media-preview-loading-indicator", isSwitchLoading && "z-[4]")} data-image-preview-loading="true">
      <span
        role="status"
        className={cn(
          "media-preview-loading-label flex items-center gap-2.5 text-[0.92857rem] text-white",
          isSwitchLoading && "rounded-full border border-white/15 bg-black/60 px-4 py-2 shadow-[0_8px_24px_rgba(0,0,0,0.4)] backdrop-blur-[6px]",
        )}
      >
        <Spinner size={18} className="text-white" />
        <span>正在加载图片…</span>
      </span>
    </div>
  );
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
  const openSessionActive = Boolean(open && safeSrc);

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const layoutHandleRef = useRef<ReturnType<typeof fitMediaPreview> | null>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const imgNodeMapRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const loadedSetRef = useRef<Set<string>>(new Set());
  const loadSeqRef = useRef(0);
  const activeSrcRef = useRef<string | null>(null);
  const initialFocusDoneRef = useRef(false);
  const phaseRef = useRef<LightboxPhase>("loading");

  const [loadState, setLoadState] = useState<ImageLoadState>(INITIAL_LOAD_STATE);
  const [cachedSrcs, setCachedSrcs] = useState<readonly string[]>([]);
  const [displayedSrc, setDisplayedSrc] = useState<string | null>(null);
  const [hasPresented, setHasPresented] = useState(false);
  const [showLoadingIndicator, setShowLoadingIndicator] = useState(false);
  const [diagramSurfaceBg, setDiagramSurfaceBg] = useState<string | undefined>(undefined);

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

  const resetSessionCache = useCallback(() => {
    loadSeqRef.current += 1;
    activeSrcRef.current = null;
    initialFocusDoneRef.current = false;
    phaseRef.current = "loading";
    loadedSetRef.current.clear();
    imgNodeMapRef.current.clear();
    imageRef.current = null;
    setCachedSrcs([]);
    setDisplayedSrc(null);
    setHasPresented(false);
    setShowLoadingIndicator(false);
    setLoadState(INITIAL_LOAD_STATE);
  }, []);

  const commitImageReady = useCallback((readySrc: string, node: HTMLImageElement | null) => {
    if (node) {
      imgNodeMapRef.current.set(readySrc, node);
      imageRef.current = node;
    }
    phaseRef.current = "ready";
    setCachedSrcs(prev => {
      const next = touchLoadedImageCache(prev, readySrc);
      loadedSetRef.current = new Set(next);
      return next;
    });
    setDisplayedSrc(readySrc);
    setHasPresented(true);
    setShowLoadingIndicator(false);
    setLoadState(prev => (prev.src === readySrc && prev.phase === "ready" ? prev : { src: readySrc, phase: "ready", errorMessage: "", captionPrefix: "" }));
    layoutHandleRef.current?.resize();
  }, []);

  const commitImageUnavailable = useCallback((failedSrc: string, nextPhase: "error" | "timeout", message: string, prefix: string) => {
    phaseRef.current = nextPhase;
    setDisplayedSrc(null);
    setHasPresented(true);
    setShowLoadingIndicator(false);
    setLoadState({
      src: failedSrc,
      phase: nextPhase,
      errorMessage: message,
      captionPrefix: prefix,
    });
  }, []);

  const handleRegisterImageNode = useCallback((imgSrc: string, node: HTMLImageElement | null) => {
    if (node) imgNodeMapRef.current.set(imgSrc, node);
    else imgNodeMapRef.current.delete(imgSrc);
  }, []);

  useEffect(() => {
    if (!openSessionActive) {
      imageContextMenu.close();
      return;
    }
    setDiagramSurfaceBg(readLockedSurfaceBg(isDiagram));
  }, [imageContextMenu.close, isDiagram, openSessionActive]);

  useImageLightboxDialogLifecycle({
    openSessionActive,
    dialogRef,
    panelRef,
    viewportRef,
    imageRef,
    layoutHandleRef,
    onOpenChangeRef,
    returnFocusTo,
    requestClose,
    onSessionEnd: resetSessionCache,
  });

  // 按目标 src 判定加载态：已在会话保活或同步命中浏览器缓存时零延迟直接显示，未加载图片才启动 150ms 延迟指示与 15s 超时守卫。
  useLayoutEffect(() => {
    if (!openSessionActive || !safeSrc) return;
    const seq = ++loadSeqRef.current;
    activeSrcRef.current = safeSrc;
    const node = imgNodeMapRef.current.get(safeSrc) ?? null;
    const isDecodedCached = Boolean(node && node.complete && node.naturalWidth > 0 && node.naturalHeight > 0);
    if (loadedSetRef.current.has(safeSrc) && isDecodedCached && node) {
      commitImageReady(safeSrc, node);
      return;
    }
    if (isDecodedCached && node) {
      commitImageReady(safeSrc, node);
      return;
    }

    phaseRef.current = "loading";
    setShowLoadingIndicator(false);
    setLoadState(prev => (prev.src === safeSrc && prev.phase === "loading" ? prev : { src: safeSrc, phase: "loading", errorMessage: "", captionPrefix: "" }));

    const delayTimer =
      loadDelayMs > 0
        ? setTimeout(() => {
            if (loadSeqRef.current === seq && phaseRef.current === "loading") setShowLoadingIndicator(true);
          }, loadDelayMs)
        : null;
    if (loadDelayMs <= 0) setShowLoadingIndicator(true);

    const timeoutTimer = setTimeout(() => {
      if (loadSeqRef.current !== seq || phaseRef.current !== "loading") return;
      try {
        imgNodeMapRef.current.get(safeSrc)?.removeAttribute("src");
      } catch {}
      commitImageUnavailable(safeSrc, "timeout", "图片加载超时，请检查网络或关闭后重试", "图片加载超时");
    }, loadTimeoutMs);

    return () => {
      if (delayTimer !== null) clearTimeout(delayTimer);
      clearTimeout(timeoutTimer);
    };
  }, [commitImageReady, commitImageUnavailable, loadDelayMs, loadTimeoutMs, openSessionActive, safeSrc]);

  const isKnownLoaded = Boolean(openSessionActive && safeSrc && cachedSrcs.includes(safeSrc));
  const matchesTargetState = Boolean(safeSrc && loadState.src === safeSrc);
  const effectivePhase: LightboxPhase = isKnownLoaded ? "ready" : matchesTargetState ? loadState.phase : "loading";
  const effectiveErrorMessage = matchesTargetState && !isKnownLoaded ? loadState.errorMessage : "";
  const captionPrefix = matchesTargetState && !isKnownLoaded ? loadState.captionPrefix : "";
  const isUnavailable = effectivePhase === "error" || effectivePhase === "timeout";
  const isLoading = effectivePhase === "loading";
  const effectiveDisplayedSrc = isUnavailable ? null : isKnownLoaded ? safeSrc : displayedSrc;
  const renderedSrcs = safeSrc && !isUnavailable && !cachedSrcs.includes(safeSrc) ? [...cachedSrcs, safeSrc] : cachedSrcs;

  // 在 useImagePreviewZoom 执行前同步 imageRef 指向当前激活 <img>，保证缩放与点空白关闭始终命中最新画面。
  useLayoutEffect(() => {
    imageRef.current = effectiveDisplayedSrc ? (imgNodeMapRef.current.get(effectiveDisplayedSrc) ?? null) : null;
  }, [effectiveDisplayedSrc, renderedSrcs]);

  useImagePreviewZoom({
    viewportRef,
    imageRef,
    enabled: Boolean(openSessionActive && effectiveDisplayedSrc && effectivePhase === "ready"),
    resetKey: `${effectiveDisplayedSrc ?? ""}::${effectivePhase}`,
  });

  useImageLightboxKeyboardNav(open, safeSrc, canPrev, canNext, onPrev, onNext);

  useLightboxInitialFocus({ openSessionActive, hasPresented, initialFocusDoneRef, dialogRef, closeBtnRef });

  const handleImageLoad = useCallback(
    (imgSrc: string, img: HTMLImageElement) => {
      if (imgSrc !== activeSrcRef.current || phaseRef.current === "timeout") return;
      const seq = loadSeqRef.current;
      const finalize = () => {
        if (loadSeqRef.current !== seq || imgSrc !== activeSrcRef.current || phaseRef.current === "timeout") return;
        if (!img.naturalWidth || !img.naturalHeight) {
          commitImageUnavailable(imgSrc, "error", "图片不可用，请关闭后重试", "图片不可用");
          return;
        }
        commitImageReady(imgSrc, img);
      };
      if (typeof img.decode === "function") void img.decode().then(finalize, finalize);
      else finalize();
    },
    [commitImageReady, commitImageUnavailable],
  );

  const handleImageError = useCallback(
    (imgSrc: string) => {
      if (imgSrc !== activeSrcRef.current || phaseRef.current === "timeout") return;
      commitImageUnavailable(imgSrc, "error", "图片不可用，请关闭后重试", "图片不可用");
    },
    [commitImageUnavailable],
  );

  if (!open || !safeSrc || typeof document === "undefined") return null;

  const isInitialLoading = !hasPresented && isLoading;
  const isSwitchLoading = hasPresented && isLoading;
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
      className={cn("image-preview-dialog", isInitialLoading ? "media-preview-loading" : "image-preview-presented")}
    >
      <ImageLightboxFigure
        panelRef={panelRef}
        viewportRef={viewportRef}
        closeBtnRef={closeBtnRef}
        renderedSrcs={renderedSrcs}
        activeSrc={effectiveDisplayedSrc}
        displayAlt={displayAlt}
        captionText={captionText}
        isUnavailable={isUnavailable}
        errorMessage={effectiveErrorMessage}
        isDiagram={isDiagram}
        diagramSurfaceBg={diagramSurfaceBg}
        canPrev={canPrev}
        canNext={canNext}
        onPrev={onPrev}
        onNext={onNext}
        onClose={requestClose}
        onRegisterImageNode={handleRegisterImageNode}
        onImageLoad={handleImageLoad}
        onImageError={handleImageError}
        onImageContextMenu={(event, imgSrc, node) => {
          imageContextMenu.openForImage(event, () => {
            (node as HTMLImageElement & { originalImageSource?: string }).originalImageSource = imgSrc;
            return node;
          });
        }}
      />

      {/* 用户要求图片预览加载态不再渲染「取消」按钮（已有点击遮罩/Esc 关闭能力）；150ms 后淡入居中白色星轨。
       * 切图加载期间上一张画面仍保持可见，因此改用 z-[4] 深色毛玻璃胶囊保证在浅色截图上同样清晰可读。 */}
      {isLoading && showLoadingIndicator ? <ImageLightboxLoadingIndicator isSwitchLoading={isSwitchLoading} /> : null}

      {imageContextMenu.contextMenuNode}
    </dialog>,
    document.body,
  );
}
