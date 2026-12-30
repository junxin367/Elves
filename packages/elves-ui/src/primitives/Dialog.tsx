import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import {
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
  type TouchEvent,
  createContext,
  isValidElement,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "../lib/cn";
import { Button } from "./Button";
import { Icon } from "./Icon";
import { OverlayLayerProvider, useOverlayRegistration } from "./OverlayLayerContext";

/* ---------- 遮罩拖选 / 多点触控防误关守卫 ---------- */

const BACKDROP_DRAG_THRESHOLD_PX = 8;

interface BackdropDismissGuard {
  handleBackdropPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
  handleBackdropPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
  handleBackdropPointerUp: (event: PointerEvent<HTMLDivElement>) => void;
  handleBackdropPointerCancel: (event: PointerEvent<HTMLDivElement>) => void;
  handleBackdropPointerLeave: (event: PointerEvent<HTMLDivElement>) => void;
  handleBackdropTouchStart: (event: TouchEvent<HTMLDivElement>) => void;
  handleBackdropTouchEnd: (event: TouchEvent<HTMLDivElement>) => void;
  handleBackdropClick: (event: MouseEvent<HTMLDivElement>) => void;
  markPopupInteraction: () => void;
  shouldCancelOutsidePress: () => boolean;
  reset: () => void;
}

interface BackdropPressState {
  activePointers: Set<number>;
  primaryPointerId: number | null;
  startedOnBackdrop: boolean;
  startX: number;
  startY: number;
  tainted: boolean;
  blockNextOutsidePress: boolean;
}

// 按 6072e9be6 恢复（LP-0807）：旧位置 assets/harness/ui/dialog.js:106-107
export function hasActiveMenuPopup(root: Pick<Document, "querySelector"> | null = typeof document !== "undefined" ? document : null): boolean {
  if (!root || typeof root.querySelector !== "function") return false;
  return Boolean(
    root.querySelector(
      '#active-popup:not(.ui-menu-closing), .ui-popup:not(.ui-menu-closing), .elves-menu-popup:not([data-ending-style]):not(.ui-menu-closing):not([aria-hidden="true"])',
    ),
  );
}

export function createBackdropDismissGuard(options?: { hasOpenPopup?: () => boolean }): BackdropDismissGuard {
  const checkOpenPopup = options?.hasOpenPopup ?? hasActiveMenuPopup;
  const state: BackdropPressState = {
    activePointers: new Set<number>(),
    primaryPointerId: null,
    startedOnBackdrop: false,
    startX: 0,
    startY: 0,
    tainted: false,
    blockNextOutsidePress: false,
  };

  const resetGesture = () => {
    state.activePointers.clear();
    state.primaryPointerId = null;
    state.startedOnBackdrop = false;
    state.startX = 0;
    state.startY = 0;
    state.tainted = false;
  };

  return {
    handleBackdropPointerDown(event) {
      state.activePointers.add(event.pointerId);
      const isDirectBackdrop = event.target === event.currentTarget;
      const isPrimaryButton = event.pointerType !== "mouse" || event.button === 0;

      if (state.activePointers.size > 1 || !isDirectBackdrop || !isPrimaryButton || checkOpenPopup()) {
        // 多点触控、非左键、子浮层展开或按压起点位于弹窗内容区内：污染本次手势并拦截后续 outside-press 关闭
        state.tainted = true;
        state.startedOnBackdrop = false;
        state.blockNextOutsidePress = true;
        return;
      }

      state.primaryPointerId = event.pointerId;
      state.startedOnBackdrop = true;
      state.startX = event.clientX;
      state.startY = event.clientY;
      state.tainted = false;
      state.blockNextOutsidePress = false;
    },

    handleBackdropPointerMove(event) {
      if (!state.startedOnBackdrop || state.tainted) return;
      if (state.primaryPointerId !== null && event.pointerId !== state.primaryPointerId) return;
      if (event.target !== event.currentTarget) {
        // 指针在按住期间滑入弹窗内容区（遮罩 → 弹窗 → 遮罩拖选），标记污染防误关
        state.tainted = true;
        state.blockNextOutsidePress = true;
        return;
      }
      const dx = event.clientX - state.startX;
      const dy = event.clientY - state.startY;
      if (Math.hypot(dx, dy) > BACKDROP_DRAG_THRESHOLD_PX) {
        state.tainted = true;
        state.blockNextOutsidePress = true;
      }
    },

    handleBackdropPointerUp(event) {
      state.activePointers.delete(event.pointerId);
      const isDirectBackdrop = event.target === event.currentTarget;
      if (!state.startedOnBackdrop || state.tainted || !isDirectBackdrop || checkOpenPopup()) {
        state.blockNextOutsidePress = true;
      } else if (state.primaryPointerId === null || event.pointerId === state.primaryPointerId) {
        const dx = event.clientX - state.startX;
        const dy = event.clientY - state.startY;
        if (Math.hypot(dx, dy) > BACKDROP_DRAG_THRESHOLD_PX) {
          state.tainted = true;
          state.blockNextOutsidePress = true;
        }
      }
      if (state.activePointers.size === 0) {
        state.primaryPointerId = null;
        state.startedOnBackdrop = false;
      }
    },

    handleBackdropPointerCancel(event) {
      state.activePointers.delete(event.pointerId);
      state.tainted = true;
      state.blockNextOutsidePress = true;
      if (state.activePointers.size === 0) {
        resetGesture();
      }
    },

    handleBackdropPointerLeave(event) {
      if (state.startedOnBackdrop && (state.primaryPointerId === null || event.pointerId === state.primaryPointerId)) {
        // 拖拽轨迹离开遮罩（如滑向弹窗或窗口外再返回），判定为非纯粹遮罩点击
        state.tainted = true;
        state.blockNextOutsidePress = true;
      }
    },

    handleBackdropTouchStart(event) {
      if (event.touches.length > 1 || event.target !== event.currentTarget) {
        state.tainted = true;
        state.startedOnBackdrop = false;
        state.blockNextOutsidePress = true;
      }
    },

    handleBackdropTouchEnd(event) {
      if (event.touches.length > 0 || event.changedTouches.length > 1 || state.tainted) {
        state.tainted = true;
        state.blockNextOutsidePress = true;
      }
    },

    handleBackdropClick(event) {
      if (state.tainted || state.blockNextOutsidePress) {
        event.preventDefault();
        event.stopPropagation();
        state.tainted = false;
      }
    },

    markPopupInteraction() {
      // 任何来自弹窗内容区的按下/经过事件均视为非纯遮罩点击，阻断 遮罩→弹窗→遮罩 或 弹窗→遮罩 拖选误关
      state.tainted = true;
      state.startedOnBackdrop = false;
      state.blockNextOutsidePress = true;
    },

    shouldCancelOutsidePress() {
      const shouldCancel = state.tainted || state.blockNextOutsidePress || state.activePointers.size > 0 || checkOpenPopup();
      state.blockNextOutsidePress = false;
      state.tainted = false;
      return shouldCancel;
    },

    reset() {
      resetGesture();
      state.blockNextOutsidePress = false;
    },
  };
}

const DialogDismissGuardContext = createContext<BackdropDismissGuard | null>(null);

function useLocalOrSharedDismissGuard(): BackdropDismissGuard {
  const shared = useContext(DialogDismissGuardContext);
  const localRef = useRef<BackdropDismissGuard | null>(null);
  if (shared) return shared;
  if (!localRef.current) {
    localRef.current = createBackdropDismissGuard();
  }
  return localRef.current;
}

/*
 * 底层 Base UI Dialog 原语导出（统一挂载防误关守卫与进出动效类）：
 * 用户要求（2026-12-09）：弹窗、遮罩层与顶部 Toast 统一引用 --motion-* 动效 Token
 * （220ms 先快后慢弹入 / 165ms 先慢后快弹出）；弹窗同步微缩放（0.96↔1）与透明度（0%↔100%），
 * 遮罩层仅纯透明度过渡防露底。
 */

export interface DialogRootProps extends BaseDialog.Root.Props {
  /** 是否暂时锁定关闭（例如确认提交中 confirmLoading=true，禁止经 Esc 或外部协调器关闭） */
  dismissLocked?: boolean;
}

export function DialogRoot({ onOpenChange, actionsRef, dismissLocked = false, ...props }: DialogRootProps) {
  const guard = useMemo(() => createBackdropDismissGuard(), []);
  const localActionsRef = useRef<BaseDialog.Root.Actions | null>(null);
  const resolvedActionsRef = actionsRef ?? localActionsRef;
  const isControlled = props.open !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(() => Boolean(props.defaultOpen));
  const currentOpen = isControlled ? Boolean(props.open) : uncontrolledOpen;

  const handleOpenChange: NonNullable<BaseDialog.Root.Props["onOpenChange"]> = (nextOpen, eventDetails) => {
    if (!nextOpen && dismissLocked) {
      eventDetails?.cancel?.();
      return;
    }
    if (!nextOpen && eventDetails?.reason === "outside-press" && guard.shouldCancelOutsidePress()) {
      eventDetails.cancel();
      return;
    }
    if (!nextOpen) {
      guard.reset();
    }
    if (!isControlled) {
      setUncontrolledOpen(nextOpen);
    }
    onOpenChange?.(nextOpen, eventDetails);
  };

  // 将打开态模态框统一登记至全局浮层协调栈，确保 Esc 与 Android 返回键优先收敛弹窗；
  // 外部点击交由 BaseDialog + BackdropDismissGuard 自身裁决（containsNode 返回 true 且忽略 outside 原因），防止危险确认弹窗被绕过关闭。
  useOverlayRegistration(
    currentOpen,
    reason => {
      if (reason === "outside") return false;
      if (dismissLocked) return false;
      if (!isControlled) {
        setUncontrolledOpen(false);
      }
      if (resolvedActionsRef.current) {
        resolvedActionsRef.current.close();
      } else {
        onOpenChange?.(false, { reason: "escape-key", cancel() {}, allowPropagation() {} } as unknown as BaseDialog.Root.ChangeEventDetails);
      }
      return true;
    },
    {
      kind: "dialog",
      containsNode: () => true,
    },
  );

  return (
    <DialogDismissGuardContext.Provider value={guard}>
      <BaseDialog.Root onOpenChange={handleOpenChange} actionsRef={resolvedActionsRef} {...props} />
    </DialogDismissGuardContext.Provider>
  );
}

export const DialogTrigger = BaseDialog.Trigger;
export const DialogPortal = BaseDialog.Portal;
export const DialogTitle = BaseDialog.Title;
export const DialogDescription = BaseDialog.Description;
export const DialogClose = BaseDialog.Close;

export interface DialogBackdropProps extends Omit<BaseDialog.Backdrop.Props, "className"> {
  className?: string;
  ref?: Ref<HTMLDivElement>;
}

export function DialogBackdrop({
  className,
  ref,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onPointerLeave,
  onTouchStart,
  onTouchEnd,
  onClick,
  ...props
}: DialogBackdropProps) {
  const guard = useLocalOrSharedDismissGuard();

  return (
    <BaseDialog.Backdrop
      ref={ref}
      onPointerDown={event => {
        guard.handleBackdropPointerDown(event);
        onPointerDown?.(event);
      }}
      onPointerMove={event => {
        guard.handleBackdropPointerMove(event);
        onPointerMove?.(event);
      }}
      onPointerUp={event => {
        guard.handleBackdropPointerUp(event);
        onPointerUp?.(event);
      }}
      onPointerCancel={event => {
        guard.handleBackdropPointerCancel(event);
        onPointerCancel?.(event);
      }}
      onPointerLeave={event => {
        guard.handleBackdropPointerLeave(event);
        onPointerLeave?.(event);
      }}
      onTouchStart={event => {
        guard.handleBackdropTouchStart(event);
        onTouchStart?.(event);
      }}
      onTouchEnd={event => {
        guard.handleBackdropTouchEnd(event);
        onTouchEnd?.(event);
      }}
      onClick={event => {
        guard.handleBackdropClick(event);
        onClick?.(event);
      }}
      className={cn("elves-dialog-backdrop fixed inset-0 z-[var(--z-overlay,400)]", className)}
      {...props}
    />
  );
}

export interface DialogViewportProps extends Omit<BaseDialog.Viewport.Props, "className"> {
  className?: string;
  ref?: Ref<HTMLDivElement>;
}

export function DialogViewport({
  className,
  ref,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onTouchStart,
  onTouchEnd,
  onClick,
  ...props
}: DialogViewportProps) {
  const guard = useContext(DialogDismissGuardContext);

  return (
    <BaseDialog.Viewport
      ref={ref}
      onPointerDown={event => {
        guard?.handleBackdropPointerDown(event);
        onPointerDown?.(event);
      }}
      onPointerMove={event => {
        guard?.handleBackdropPointerMove(event);
        onPointerMove?.(event);
      }}
      onPointerUp={event => {
        guard?.handleBackdropPointerUp(event);
        onPointerUp?.(event);
      }}
      onPointerCancel={event => {
        guard?.handleBackdropPointerCancel(event);
        onPointerCancel?.(event);
      }}
      onTouchStart={event => {
        guard?.handleBackdropTouchStart(event);
        onTouchStart?.(event);
      }}
      onTouchEnd={event => {
        guard?.handleBackdropTouchEnd(event);
        onTouchEnd?.(event);
      }}
      onClick={event => {
        if (event.target === event.currentTarget) {
          guard?.handleBackdropClick(event);
        }
        onClick?.(event);
      }}
      // 使用 Flex 居中而非 transform:translate(-50%,-50%)，防止覆写 .elves-dialog-popup 的微缩放过渡（DESIGN.md 第 99.3 条）
      className={cn("fixed inset-0 z-[var(--z-modal,500)] flex items-center justify-center overflow-y-auto p-4", className)}
      {...props}
    />
  );
}

export interface DialogPopupProps extends Omit<BaseDialog.Popup.Props, "className"> {
  className?: string;
  ref?: Ref<HTMLDivElement>;
}

export function DialogPopup({ className, ref, children, onPointerDown, onPointerEnter, ...props }: DialogPopupProps) {
  const guard = useContext(DialogDismissGuardContext);

  return (
    <BaseDialog.Popup
      ref={ref}
      onPointerDown={event => {
        guard?.markPopupInteraction();
        onPointerDown?.(event);
      }}
      onPointerEnter={event => {
        if (event.buttons > 0) {
          guard?.markPopupInteraction();
        }
        onPointerEnter?.(event);
      }}
      className={cn("elves-dialog-popup relative outline-none", className)}
      {...props}
    >
      <OverlayLayerProvider inModal>{children}</OverlayLayerProvider>
    </BaseDialog.Popup>
  );
}

/* ---------- 语义确认图标 ---------- */

export type ConfirmDialogTone = "info" | "warning" | "danger";

function ConfirmToneIcon({ tone }: { tone: ConfirmDialogTone }) {
  if (tone === "danger") {
    return (
      <svg
        viewBox="0 0 20 20"
        width={18}
        height={18}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M10 3.2 17.4 16a1 1 0 0 1-.86 1.5H3.46a1 1 0 0 1-.86-1.5L10 3.2Z" />
        <path d="M10 8v3.8" />
        <circle cx={10} cy={14.3} r={0.85} fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (tone === "warning") {
    return (
      <svg
        viewBox="0 0 20 20"
        width={18}
        height={18}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <circle cx={10} cy={10} r={7.5} />
        <path d="M10 6.5v4.3" />
        <circle cx={10} cy={13.7} r={0.85} fill="currentColor" stroke="none" />
      </svg>
    );
  }
  return (
    <svg
      viewBox="0 0 20 20"
      width={18}
      height={18}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx={10} cy={10} r={7.5} />
      <path d="M10 9.2v4.3" />
      <circle cx={10} cy={6.5} r={0.85} fill="currentColor" stroke="none" />
    </svg>
  );
}

export type DialogCloseIconVariant = "default" | "baseline";

// 按 v0.1.3 基线还原（UIP-0292）：支持 "baseline" 变体复用统一 24×24 线性关闭图标（viewBox 0 0 24 24、路径 m6 6 12 12M18 6 6 18、线宽 1.6）；
// 默认 "default" 保持 0 0 16 16（m4 4 8 8M12 4l-8 8），确保用户亲手保留的新版 UIP-0225（提示词优化设置弹窗）与代理管理器外观不受影响。
function CloseCrossIcon({ size = 15, variant = "default" }: { size?: number; variant?: DialogCloseIconVariant }) {
  if (variant === "baseline") {
    return <Icon name="close" size={size} />;
  }
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" aria-hidden="true">
      <path d="m4 4 8 8M12 4l-8 8" />
    </svg>
  );
}

/**
 * 保留弹窗关闭退场期（DESIGN.md 第 99.4 条，165ms）的上一帧展示快照：
 * - open !== false 时直接返回实时值并在 useLayoutEffect 中更新快照；
 * - open === false 时返回最后一次打开态提交的快照，阻止业务层置空 payload 后出现闪空或兜底文案错显；
 * - 刻意使用 ref 而非 setState，避免调用方每帧新建 JSX 对象时触发无限重渲染；仅用于纯展示字段，禁止冻结回调或 loading/锁态。
 */
export function useRetainedDialogDisplay<T>(open: boolean | undefined, current: T): T {
  const isClosingOrClosed = open === false;
  const lastOpenDisplayRef = useRef<T>(current);
  useLayoutEffect(() => {
    if (!isClosingOrClosed) {
      lastOpenDisplayRef.current = current;
    }
  });
  return isClosingOrClosed ? lastOpenDisplayRef.current : current;
}

/* ---------- 信息确认弹窗 ConfirmDialog（DESIGN.md 第 87 / 92.1 / 99.1-99.3 条） ---------- */

export interface ConfirmDialogProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: BaseDialog.Root.Props["onOpenChange"];
  trigger?: ReactElement;
  title: ReactNode;
  description?: ReactNode;
  tone?: ConfirmDialogTone;
  icon?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmLoading?: boolean;
  confirmDisabled?: boolean;
  /** 非危险弹窗是否允许点击遮罩关闭；危险确认（tone="danger"）按 DESIGN.md 第 87 条强制禁用遮罩点击关闭 */
  closeOnBackdropClick?: boolean;
  closeLabel?: string;
  onConfirm: () => void | Promise<void>;
  onCancel?: () => void;
  actionsRef?: RefObject<BaseDialog.Root.Actions | null>;
  className?: string;
  /** 用户要求（UI-040）：手机端（<=760px）支持弹窗宽 calc(100% - 16px) 且底栏两个按钮 2 等分 40px 高，且绝不使用 [&_button] 误撑右上角 h-7 关闭钮。 */
  mobileEqualActions?: boolean;
}

/*
 * ConfirmDialog（Elves 方案 A 柔底徽章 · 沉静现代）：
 * - 420px 宽、14px 圆角；左 36×36px 圆角 10px 柔底图标槽包裹 18px 线性图标 + 右标题与说明；
 * - 初始焦点固定落取消按钮（initialFocus={cancelButtonRef}），避免误按回车确认危险操作；
 * - 危险确认强制 disablePointerDismissal=true，禁用遮罩点击关闭（DESIGN.md 第 87 条）。
 */
export function ConfirmDialog({
  open,
  defaultOpen,
  onOpenChange,
  trigger,
  title,
  description,
  tone = "info",
  icon,
  confirmLabel = "确认",
  cancelLabel = "取消",
  confirmLoading = false,
  confirmDisabled = false,
  closeOnBackdropClick,
  closeLabel = "关闭",
  onConfirm,
  onCancel,
  actionsRef,
  className,
  mobileEqualActions = false,
}: ConfirmDialogProps) {
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const display = useRetainedDialogDisplay(open, {
    title,
    description,
    tone,
    icon,
    confirmLabel,
    cancelLabel,
    confirmDisabled,
    closeLabel,
    className,
    mobileEqualActions,
  });
  // 交互锁控必须使用实时 tone 与 closeOnBackdropClick；视觉危险样式使用退场期快照 display.tone，避免关闭瞬间徽章/按钮变色。
  const isDanger = tone === "danger";
  const displayIsDanger = display.tone === "danger";
  const allowBackdropClose = isDanger ? false : (closeOnBackdropClick ?? true);

  // 确认提交请求进行中（confirmLoading=true）强制锁定弹窗，禁止经 Esc、遮罩或关闭按钮绕过关闭。
  const handleConfirmOpenChange: NonNullable<BaseDialog.Root.Props["onOpenChange"]> = (nextOpen, eventDetails) => {
    if (!nextOpen && confirmLoading) {
      eventDetails?.cancel?.();
      return;
    }
    onOpenChange?.(nextOpen, eventDetails);
  };

  return (
    <DialogRoot
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={handleConfirmOpenChange}
      disablePointerDismissal={!allowBackdropClose || confirmLoading}
      dismissLocked={confirmLoading}
      actionsRef={actionsRef}
    >
      {trigger && isValidElement(trigger) ? <BaseDialog.Trigger render={trigger} /> : null}
      <BaseDialog.Portal>
        <DialogBackdrop />
        <DialogViewport className={display.mobileEqualActions ? "max-[760px]:px-0" : undefined}>
          <DialogPopup
            initialFocus={cancelButtonRef}
            className={cn(
              "w-[min(420px,calc(100vw-32px))] max-h-[var(--popup-max-height,80dvh)] overflow-y-auto px-5 pt-5 pb-[18px]",
              display.mobileEqualActions && "max-[760px]:w-[calc(100%-16px)] max-[760px]:px-4 max-[760px]:pt-[18px] max-[760px]:pb-4",
              display.className,
            )}
          >
            <BaseDialog.Close
              aria-label={display.closeLabel}
              disabled={confirmLoading}
              onClick={() => {
                if (!confirmLoading) onCancel?.();
              }}
              className={cn(
                "elves-focus-ring",
                "absolute top-3.5 right-3.5 inline-grid h-7 w-7 place-items-center rounded-[7px] border-0 bg-transparent p-0",
                "text-muted cursor-pointer transition-[background-color,color,opacity] duration-150 hover:enabled:bg-hover hover:enabled:text-fg",
                "disabled:opacity-45 disabled:cursor-not-allowed",
              )}
            >
              <CloseCrossIcon size={15} />
            </BaseDialog.Close>

            <div className="flex items-start gap-3.5 pr-[26px]">
              <span
                className={cn(
                  "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border [&>svg]:h-[18px] [&>svg]:w-[18px]",
                  display.tone === "danger" &&
                    "border-[var(--confirmation-danger-border,rgba(220,38,38,0.18))] bg-[var(--confirmation-danger-bg,rgba(220,38,38,0.08))] text-[var(--confirmation-danger-icon,var(--danger))]",
                  display.tone === "warning" &&
                    "border-[color-mix(in_srgb,var(--warning,#a56200)_24%,transparent)] bg-[color-mix(in_srgb,var(--warning,#a56200)_11%,transparent)] text-warning",
                  display.tone === "info" &&
                    "border-[color-mix(in_srgb,var(--info,#2563eb)_22%,transparent)] bg-[color-mix(in_srgb,var(--info,#2563eb)_11%,transparent)] text-info",
                )}
                aria-hidden="true"
              >
                {display.icon ?? <ConfirmToneIcon tone={display.tone} />}
              </span>
              <div className="min-w-0 flex-1 pt-[1px]">
                <BaseDialog.Title className="m-0 text-[1.07143rem] font-semibold leading-[1.35] text-fg">{display.title}</BaseDialog.Title>
                {/* 用户要求在远程确认具体实例和完整项目目录，以及 Antigravity 登录前首次引导确认弹窗保留清晰分段换行，长路径不能被截断或撑出弹窗。 */}
                {display.description ? (
                  <BaseDialog.Description className="mt-1.5 mb-0 whitespace-pre-line break-words [overflow-wrap:anywhere] text-[length:var(--control-font-size-md,13px)] leading-[1.55] text-muted">
                    {display.description}
                  </BaseDialog.Description>
                ) : null}
              </div>
            </div>

            <div
              data-role="confirm-dialog-actions"
              className={cn(
                "mt-5 flex flex-wrap items-center justify-end gap-2",
                display.mobileEqualActions && "max-[760px]:grid max-[760px]:w-full max-[760px]:grid-cols-2 max-[760px]:gap-2",
              )}
            >
              <BaseDialog.Close
                render={
                  <Button
                    ref={cancelButtonRef}
                    variant="secondary"
                    size="md"
                    disabled={confirmLoading}
                    onClick={() => onCancel?.()}
                    className={display.mobileEqualActions ? "max-[760px]:h-10 max-[760px]:w-full" : undefined}
                  >
                    {display.cancelLabel}
                  </Button>
                }
              />
              <Button
                variant={displayIsDanger ? "danger" : "primary"}
                size="md"
                loading={confirmLoading}
                disabled={display.confirmDisabled}
                onClick={() => {
                  if (open === false || confirmLoading) return;
                  void onConfirm();
                }}
                className={display.mobileEqualActions ? "max-[760px]:h-10 max-[760px]:w-full" : undefined}
              >
                {display.confirmLabel}
              </Button>
            </div>
          </DialogPopup>
        </DialogViewport>
      </BaseDialog.Portal>
    </DialogRoot>
  );
}

/* ---------- 标准容器弹窗 ContainerDialog（DESIGN.md 第 91 / 92.1 / 99.1-99.3 条） ---------- */

export interface ContainerDialogProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: BaseDialog.Root.Props["onOpenChange"];
  trigger?: ReactElement;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  /** 可选右对齐固定底栏 */
  footer?: ReactNode;
  showCloseButton?: boolean;
  /** 禁用右上角关闭按钮（如保存请求在途期间阻止关闭，LP-0509）。 */
  closeDisabled?: boolean;
  closeLabel?: string;
  /** 关闭按钮图标变体：默认 "default"（0 0 16 16）；"baseline" 复用 v0.1.3 基线 24×24 线性关闭图标（UIP-0292） */
  closeIconVariant?: DialogCloseIconVariant;
  /** 是否允许点击遮罩关闭，默认 false（表单类弹窗防止误触丢失编辑内容）；只读弹窗可显式传 true（DESIGN.md 第 87 条） */
  closeOnBackdropClick?: boolean;
  initialFocus?: BaseDialog.Popup.Props["initialFocus"];
  finalFocus?: BaseDialog.Popup.Props["finalFocus"];
  actionsRef?: RefObject<BaseDialog.Root.Actions | null>;
  className?: string;
  viewportClassName?: string;
  headerClassName?: string;
  titleClassName?: string;
  bodyClassName?: string;
  footerClassName?: string;
}

export function ContainerDialog({
  open,
  defaultOpen,
  onOpenChange,
  trigger,
  title,
  description,
  children,
  footer,
  showCloseButton = true,
  closeDisabled = false,
  closeLabel = "关闭",
  closeIconVariant = "default",
  // 按 6072e9be6 恢复（LP-0807）：旧位置 assets/harness/ui/dialog.js:172,187（默认禁用点击遮罩关闭）
  closeOnBackdropClick = false,
  initialFocus,
  finalFocus,
  actionsRef,
  className,
  viewportClassName,
  headerClassName,
  titleClassName,
  bodyClassName,
  footerClassName,
}: ContainerDialogProps) {
  const display = useRetainedDialogDisplay(open, {
    title,
    description,
    children,
    footer,
    showCloseButton,
    closeDisabled,
    closeLabel,
    closeIconVariant,
    className,
    viewportClassName,
    headerClassName,
    titleClassName,
    bodyClassName,
    footerClassName,
  });

  return (
    <DialogRoot open={open} defaultOpen={defaultOpen} onOpenChange={onOpenChange} disablePointerDismissal={!closeOnBackdropClick} actionsRef={actionsRef}>
      {trigger && isValidElement(trigger) ? <BaseDialog.Trigger render={trigger} /> : null}
      <BaseDialog.Portal>
        <DialogBackdrop />
        <DialogViewport className={display.viewportClassName}>
          <DialogPopup
            initialFocus={initialFocus}
            finalFocus={finalFocus}
            className={cn("flex w-[min(560px,calc(100vw-32px))] max-h-[min(84dvh,720px)] flex-col overflow-hidden", display.className)}
          >
            <header className={cn("flex shrink-0 items-center justify-between gap-3 border-b border-line px-[18px] py-3.5", display.headerClassName)}>
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <BaseDialog.Title className={cn("m-0 text-[1.07143rem] font-semibold leading-[1.35] text-fg", display.titleClassName)}>
                  {display.title}
                </BaseDialog.Title>
                {display.description ? (
                  <BaseDialog.Description className="m-0 text-[length:var(--control-font-size-sm,12px)] leading-[1.45] text-muted">
                    {display.description}
                  </BaseDialog.Description>
                ) : null}
              </div>
              {display.showCloseButton ? (
                <BaseDialog.Close
                  aria-label={display.closeLabel}
                  disabled={display.closeDisabled}
                  className={cn(
                    "elves-focus-ring",
                    "inline-grid h-[30px] w-[30px] shrink-0 place-items-center rounded-[6px] border-0 bg-transparent p-0",
                    "text-muted cursor-pointer transition-[background-color,color] duration-150 hover:enabled:bg-hover hover:enabled:text-fg disabled:cursor-not-allowed disabled:opacity-45",
                  )}
                >
                  <CloseCrossIcon size={16} variant={display.closeIconVariant} />
                </BaseDialog.Close>
              ) : null}
            </header>

            <div className={cn("flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-[18px] py-4", display.bodyClassName)}>
              {display.children}
            </div>

            {/*
             * 用户要求恢复默认只修改弹窗草稿；取消不写入，保存才提交当前文本或移除实例覆盖。
             * 操作区沿用设置页层级：恢复默认、取消为文字/次级按钮，保存为唯一主按钮。
             */}
            {display.footer ? (
              <footer
                className={cn("flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-line bg-side px-[18px] py-3", display.footerClassName)}
              >
                {display.footer}
              </footer>
            ) : null}
          </DialogPopup>
        </DialogViewport>
      </BaseDialog.Portal>
    </DialogRoot>
  );
}
