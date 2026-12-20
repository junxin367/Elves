import { type ReactNode, createContext, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { setClipboardNotifier } from "../lib/clipboard";
import { cn } from "../lib/cn";
import { MOTION_EXIT_FALLBACK_MS, prefersReducedMotion } from "../lib/motion";
import { Icon } from "./Icon";

export const DEFAULT_TOAST_DURATION_MS = 6500;
const TOAST_EXIT_FALLBACK_MS = MOTION_EXIT_FALLBACK_MS;
const DEFAULT_TOAST_ID = "elves-toast-default";
// 与旧版 ui/notice.js 保持一致：线路状态由右上角显示，后台重试不再弹出这两句线路不可用提示。
const SUPPRESSED_ROUTE_RETRY_MESSAGES = new Set(["当前没有可用的请求线路，请等待连接恢复后重试。", "线路正在等待重试，请稍后再试。"]);

export type ToastVariant = "default" | "info" | "success" | "warning" | "danger" | "error";
type NormalizedToastVariant = "default" | "info" | "success" | "warning" | "danger";
type ToastPhase = "entering" | "visible" | "exiting";

export interface ShowToastOptions {
  /** 语义类型："error" 等价于 "danger" */
  variant?: ToastVariant;
  /** 自动收起时长（毫秒），默认 6500ms；传 0 或 Infinity 保持常驻直到手动关闭 */
  durationMs?: number;
  /** 可选标题 */
  title?: ReactNode;
  /** 是否显示关闭按钮，默认 false（对齐旧版 #notice 极简纯文本气泡；显式传 true 时显示关闭按钮） */
  closable?: boolean;
  /** 指定稳定 ID 时复用并刷新该条通知；省略时复用默认单条槽位，避免顶部连续叠罗汉 */
  id?: string;
}

export interface ToastItem {
  id: string;
  revision: number;
  message: ReactNode;
  title?: ReactNode;
  variant: NormalizedToastVariant;
  durationMs: number;
  closable: boolean;
  phase: ToastPhase;
}

interface ToastTimerMeta {
  autoTimer: ReturnType<typeof setTimeout> | null;
  exitTimer: ReturnType<typeof setTimeout> | null;
  remainingMs: number;
  startedAt: number;
  paused: boolean;
}

const toastTimers = new Map<string, ToastTimerMeta>();
const listeners = new Set<() => void>();
let toastSnapshot: ReadonlyArray<ToastItem> = [];

function normalizeVariant(variant: ToastVariant | undefined): NormalizedToastVariant {
  if (!variant || variant === "default") return "default";
  if (variant === "error" || variant === "danger") return "danger";
  return variant;
}

function emitToastChange() {
  for (const listener of [...listeners]) {
    listener();
  }
}

function subscribeToasts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getToastSnapshot(): ReadonlyArray<ToastItem> {
  return toastSnapshot;
}

function clearTimersFor(id: string) {
  const meta = toastTimers.get(id);
  if (!meta) return;
  if (meta.autoTimer !== null) clearTimeout(meta.autoTimer);
  if (meta.exitTimer !== null) clearTimeout(meta.exitTimer);
  toastTimers.delete(id);
}

function removeToastImmediately(id: string) {
  clearTimersFor(id);
  if (!toastSnapshot.some(item => item.id === id)) return;
  toastSnapshot = toastSnapshot.filter(item => item.id !== id);
  emitToastChange();
}

function startAutoDismissTimer(id: string, durationMs: number) {
  const meta = toastTimers.get(id) ?? {
    autoTimer: null,
    exitTimer: null,
    remainingMs: durationMs,
    startedAt: Date.now(),
    paused: false,
  };
  if (meta.autoTimer !== null) {
    clearTimeout(meta.autoTimer);
    meta.autoTimer = null;
  }
  meta.remainingMs = durationMs;
  meta.paused = false;

  if (Number.isFinite(durationMs) && durationMs > 0) {
    meta.startedAt = Date.now();
    meta.autoTimer = setTimeout(() => {
      dismissToast(id);
    }, durationMs);
  }
  toastTimers.set(id, meta);
}

function pauseToastTimer(id: string) {
  const meta = toastTimers.get(id);
  if (!meta || meta.paused || meta.autoTimer === null) return;
  clearTimeout(meta.autoTimer);
  meta.autoTimer = null;
  const elapsed = Date.now() - meta.startedAt;
  meta.remainingMs = Math.max(0, meta.remainingMs - elapsed);
  meta.paused = true;
}

function resumeToastTimer(id: string) {
  const meta = toastTimers.get(id);
  if (!meta || !meta.paused) return;
  const current = toastSnapshot.find(item => item.id === id);
  if (!current || current.phase === "exiting") return;
  meta.paused = false;
  if (Number.isFinite(meta.remainingMs) && meta.remainingMs > 0) {
    meta.startedAt = Date.now();
    meta.autoTimer = setTimeout(() => {
      dismissToast(id);
    }, meta.remainingMs);
  } else if (Number.isFinite(current.durationMs) && current.durationMs > 0) {
    dismissToast(id);
  }
}

/**
 * 触发退场（165ms 期间完整保留原 error/success/warning 语义底色与边框，防止退场闪灰）。
 */
export function dismissToast(id: string): void {
  const target = toastSnapshot.find(item => item.id === id);
  if (!target) return;

  const meta = toastTimers.get(id);
  if (meta?.autoTimer !== null && meta?.autoTimer !== undefined) {
    clearTimeout(meta.autoTimer);
    meta.autoTimer = null;
  }

  if (prefersReducedMotion()) {
    removeToastImmediately(id);
    return;
  }

  if (target.phase === "exiting") return;

  toastSnapshot = toastSnapshot.map(item => (item.id === id ? { ...item, phase: "exiting" } : item));
  emitToastChange();

  const exitMeta = toastTimers.get(id) ?? {
    autoTimer: null,
    exitTimer: null,
    remainingMs: 0,
    startedAt: 0,
    paused: false,
  };
  if (exitMeta.exitTimer !== null) clearTimeout(exitMeta.exitTimer);
  // DESIGN.md 第 99.1 条：退场动效附带 +40ms 超时兜底防止 transitionend 缺失卡死
  exitMeta.exitTimer = setTimeout(() => {
    removeToastImmediately(id);
  }, TOAST_EXIT_FALLBACK_MS);
  toastTimers.set(id, exitMeta);
}

export function clearToasts(): void {
  for (const item of [...toastSnapshot]) {
    clearTimersFor(item.id);
  }
  if (toastSnapshot.length === 0) return;
  toastSnapshot = [];
  emitToastChange();
}

// 注册全局轻提示为剪贴板工具默认反馈渠道（保持 lib/clipboard.ts 为零 React/TSX 依赖的纯工具模块）
setClipboardNotifier((message, isError) => {
  showToast(message, { variant: isError ? "danger" : "default" });
});

/**
 * 无 React 上下文命令式通知桥（可供 Vanilla 宿主或任意异步模块直接调用）：
 * 对齐旧版 #notice：顶部居中浮动（z-index 600 压过模态框）、默认单条原地替换、
 * 220ms 微缩放弹入 / 165ms 语义保真退场、默认 6500ms 自动收起。
 */
export function showToast(message: ReactNode, options: ShowToastOptions = {}): string {
  if (typeof message === "string" && SUPPRESSED_ROUTE_RETRY_MESSAGES.has(message)) {
    return "";
  }
  const id = options.id ?? DEFAULT_TOAST_ID;
  const variant = normalizeVariant(options.variant);
  const durationMs = options.durationMs === undefined ? DEFAULT_TOAST_DURATION_MS : options.durationMs;
  const closable = options.closable ?? false;
  const reduced = prefersReducedMotion();

  const existing = toastSnapshot.find(item => item.id === id);
  if (existing) {
    const meta = toastTimers.get(id);
    if (meta?.exitTimer !== null && meta?.exitTimer !== undefined) {
      clearTimeout(meta.exitTimer);
      meta.exitTimer = null;
    }
    toastSnapshot = toastSnapshot.map(item =>
      item.id === id
        ? {
            ...item,
            // 按 6072e9be6 恢复（LP-0677）：同槽位替换新文案时递增 revision 触发新元素挂载，确保无障碍实时区与观测器捕获后续新提示且仍维持单条槽位。
            revision: item.message !== message || item.title !== options.title || item.variant !== variant ? item.revision + 1 : item.revision,
            message,
            title: options.title,
            variant,
            durationMs,
            closable,
            phase: "visible",
          }
        : item,
    );
    emitToastChange();
    startAutoDismissTimer(id, durationMs);
    return id;
  }

  const nextItem: ToastItem = {
    id,
    revision: 0,
    message,
    title: options.title,
    variant,
    durationMs,
    closable,
    phase: reduced ? "visible" : "entering",
  };
  toastSnapshot = [...toastSnapshot, nextItem];
  emitToastChange();

  // 双 requestAnimationFrame 确保浏览器先提交 entering 首帧样式，再切入 visible 触发 220ms 弹入过渡。
  if (!reduced && typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const stillEntering = toastSnapshot.some(item => item.id === id && item.phase === "entering");
        if (!stillEntering) return;
        toastSnapshot = toastSnapshot.map(item => (item.id === id && item.phase === "entering" ? { ...item, phase: "visible" } : item));
        emitToastChange();
      });
    });
  } else if (!reduced) {
    toastSnapshot = toastSnapshot.map(item => (item.id === id ? { ...item, phase: "visible" } : item));
    emitToastChange();
  }

  startAutoDismissTimer(id, durationMs);
  return id;
}

export interface ToastContextValue {
  showToast: typeof showToast;
  dismissToast: typeof dismissToast;
  clearToasts: typeof clearToasts;
}

const DEFAULT_TOAST_ACTIONS: ToastContextValue = Object.freeze({
  showToast,
  dismissToast,
  clearToasts,
});

const ToastContext = createContext<ToastContextValue>(DEFAULT_TOAST_ACTIONS);

export interface ToastViewportProps {
  /** 是否通过 Portal 挂载到 document.body，默认 true 确保不被父容器裁切 */
  portal?: boolean;
  className?: string;
}

// 用户要求顶部 Toast 视觉对齐旧版 #notice：仅保留普通与错误两套语义皮肤，
// 普通提示（default/info/success/warning）统一走当前背景与主题强调色派生的 --notice-*，
// 错误提示（danger/error）独立走语义红 --notice-error-*，不受主题强调色影响。
const DEFAULT_TOAST_SURFACE_CLASS =
  "border-[var(--notice-border,var(--line))] bg-[var(--notice-bg,var(--control-bg,var(--bg)))] text-[var(--notice-text,var(--text))]";
const DANGER_TOAST_SURFACE_CLASS =
  "border-[var(--notice-error-border,var(--danger))] bg-[var(--notice-error-bg,color-mix(in_srgb,var(--danger)_14%,var(--bg)))] text-[var(--notice-error-text,var(--danger-text))]";

const toastVariantStyles: Record<NormalizedToastVariant, { container: string }> = {
  default: { container: DEFAULT_TOAST_SURFACE_CLASS },
  info: { container: DEFAULT_TOAST_SURFACE_CLASS },
  success: { container: DEFAULT_TOAST_SURFACE_CLASS },
  warning: { container: DEFAULT_TOAST_SURFACE_CLASS },
  danger: { container: DANGER_TOAST_SURFACE_CLASS },
};

/*
 * 用户要求顶部 Toast（#notice / ToastViewport）对齐旧版极简纯文本气泡：
 * 1) 不渲染左侧语义图标、默认不显示关闭按钮（仅显式 closable:true 时显示）且默认 pointer-events:none 不挡顶部点击；
 * 2) 四边边框粗细统一为 1px，不再加粗左侧边框；圆角 12px，阴影 0 8px 28px #0004，max-height 遵循 --popup-max-height；
 * 3) 内间距按左右:上下 1.3:1 比例计算并保持四舍五入整数像素：桌面端保持上下 12px、左右 16px（round(12×1.3)=16），
 *    手机端（max-width:760px）使用紧凑间距上下 8px、左右 10px（round(8×1.3)=10），工作区与代理管理器共同复用，
 *    同步核对 docs/product-standards/core/product-behavior.md；
 * 4) z-index 600 始终压过模态弹窗，统一引用 --motion-* 动效 Token（220ms 轻落弹入 / 165ms 语义保真上收退场，退场期保留原语义底色并禁交互）。
 */
export function ToastViewport({ portal = true, className }: ToastViewportProps) {
  const toasts = useSyncExternalStore(subscribeToasts, getToastSnapshot, getToastSnapshot);

  if (toasts.length === 0) return null;

  const content = (
    <div
      data-toast-viewport="true"
      className={cn(
        "pointer-events-none fixed top-[max(24px,calc(12px+var(--safe-area-top,0px)))] left-1/2 -translate-x-1/2",
        "max-[760px]:top-[max(16px,calc(10px+var(--safe-area-top,0px)))]",
        "z-[var(--z-toast,600)] flex w-max max-w-[calc(100vw-30px)] flex-col items-center gap-2",
        className,
      )}
    >
      {toasts.map(item => {
        const visual = toastVariantStyles[item.variant];
        const isAlert = item.variant === "danger" || item.variant === "warning";
        return (
          <div
            key={`${item.id}:${item.revision}`}
            role={isAlert ? "alert" : "status"}
            aria-live={isAlert ? "assertive" : "polite"}
            data-toast-id={item.id}
            data-variant={item.variant}
            data-state={item.phase}
            onMouseEnter={item.closable ? () => pauseToastTimer(item.id) : undefined}
            onMouseLeave={item.closable ? () => resumeToastTimer(item.id) : undefined}
            onFocus={item.closable ? () => pauseToastTimer(item.id) : undefined}
            onBlur={item.closable ? () => resumeToastTimer(item.id) : undefined}
            onTransitionEnd={event => {
              if (event.target === event.currentTarget && event.propertyName === "opacity" && item.phase === "exiting") {
                removeToastImmediately(item.id);
              }
            }}
            className={cn(
              "elves-toast-item max-h-[var(--popup-max-height,80dvh)] max-w-full overflow-auto",
              item.closable ? "pointer-events-auto flex items-start gap-2.5" : "pointer-events-none",
              "rounded-[var(--radius-popup,12px)] border px-4 py-3 max-[760px]:px-2.5 max-[760px]:py-2",
              "text-[length:var(--control-font-size-sm,0.85714rem)] leading-[1.5] shadow-[0_8px_28px_#0004]",
              visual.container,
            )}
          >
            <div className={cn("min-w-0 break-words", item.closable && "flex-1")}>
              {item.title ? <div className="font-semibold leading-[1.35]">{item.title}</div> : null}
              <div>{item.message}</div>
            </div>
            {item.closable ? (
              <button
                type="button"
                aria-label="关闭通知"
                onClick={() => dismissToast(item.id)}
                className={cn(
                  "elves-focus-ring -mr-1 -mt-0.5 inline-grid h-6 w-6 shrink-0 place-items-center rounded-[6px]",
                  "border-0 bg-transparent p-0 text-current opacity-70 cursor-pointer select-none",
                  "transition-opacity duration-150 hover:opacity-100",
                )}
              >
                <Icon name="close" size={14} />
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );

  if (portal && typeof document !== "undefined" && document.body) {
    return createPortal(content, document.body);
  }
  return content;
}

export interface ToastProviderProps {
  children?: ReactNode;
  /** 是否在 Provider 内自动挂载 ToastViewport，默认 true */
  renderViewport?: boolean;
  /** 组件卸载时是否清理活跃 Toast，默认 false（保留跨局部重载的通知连续性） */
  clearOnUnmount?: boolean;
}

export function ToastProvider({ children, renderViewport = true, clearOnUnmount = false }: ToastProviderProps) {
  useEffect(() => {
    if (!clearOnUnmount) return;
    return () => {
      clearToasts();
    };
  }, [clearOnUnmount]);

  // 仅由独立子组件 ToastViewport 订阅外部 Toast 队列，Provider 暴露空依赖稳定 Context，
  // 避免每次弹出/关闭 Toast 引起整棵 Island 树重渲染。
  const value = useMemo<ToastContextValue>(
    () => ({
      showToast,
      dismissToast,
      clearToasts,
    }),
    [],
  );

  return (
    <ToastContext.Provider value={value}>
      {children}
      {renderViewport ? <ToastViewport /> : null}
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  return useContext(ToastContext);
}
