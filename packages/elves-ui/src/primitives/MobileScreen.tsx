import { type ReactNode, type Ref, type RefObject, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "../lib/cn";
import { MOTION_ENTER_MS, MOTION_EXIT_FALLBACK_MS, MOTION_EXIT_MS, prefersReducedMotion } from "../lib/motion";
import { Icon } from "./Icon";
import { OverlayLayerProvider, useOverlayRegistration } from "./OverlayLayerContext";

/*
 * DESIGN.md 第 99.1-99.4 条手机端独立整页统一动效、互斥路由键清理与引用计数 inert 锁：
 * - 统一复用 ../lib/motion（220ms 先快后慢弹入 / 165ms 先慢后快弹出 +40ms 兜底防事件缺失）；
 * - 底层工作区节点采用 WeakMap + Owner Map 引用计数锁，避免 A 页 165ms 退场结束误解锁刚入场的 B 页，
 *   同时排除 .workspace-reader（PC 右侧多标签栏独立管理）与 .session-tools-screen；
 * - 集中维护手机端互斥全屏工具路由键（MOBILE_SCREEN_ROUTE_KEYS）与清理辅助函数，防止多处硬编码漏清。
 */
export const MOBILE_SCREEN_ENTER_MS = MOTION_ENTER_MS;
export const MOBILE_SCREEN_EXIT_MS = MOTION_EXIT_MS;
const MOBILE_SCREEN_EXIT_FALLBACK_MS = MOTION_EXIT_FALLBACK_MS;

/** 覆盖在主工作区之上的手机端互斥全屏工具路由键，集中维护防止多处硬编码漏清。 */
export const MOBILE_SCREEN_ROUTE_KEYS = Object.freeze(["elvesTools", "elvesFiles", "elvesTaskView", "elvesSubagentsView", "elvesSideCreation"] as const);
export type MobileScreenRouteKey = (typeof MOBILE_SCREEN_ROUTE_KEYS)[number];

/** 清理 history.state 中的手机端互斥整页路由键（可选保留 except 指定键）。 */
export function clearMobileScreenRoutes(
  state: Record<string, unknown> | null | undefined,
  { except = null }: { except?: MobileScreenRouteKey | string | null } = {},
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(state && typeof state === "object" ? state : {}) };
  for (const key of MOBILE_SCREEN_ROUTE_KEYS) {
    if (key !== except) delete next[key];
  }
  return next;
}

/** 从 history.state.elvesRelatedSession 移除 returnToParent 标记，避免切离工具页后误返回父会话。 */
export function stripRelatedReturnToParent<T extends Record<string, unknown>>(state: T): T {
  const related = state?.elvesRelatedSession;
  if (related && typeof related === "object") {
    const { returnToParent: _drop, ...rest } = related as Record<string, unknown>;
    (state as Record<string, unknown>).elvesRelatedSession = rest;
  }
  return state;
}

/** 仅当 history.state[historyKey].owner 归属当前页面时清理对应手机整页路由记录并剥离 returnToParent。 */
export function clearOwnedMobileHistoryRoute(historyKey: string, navigationOwner: unknown, { embedded = false }: { embedded?: boolean } = {}): void {
  if (embedded || typeof history === "undefined" || typeof location === "undefined") return;
  const current = history.state as Record<string, { owner?: unknown } | undefined> | null;
  if (current?.[historyKey]?.owner !== navigationOwner) return;
  const state = stripRelatedReturnToParent({ ...current });
  delete state[historyKey];
  try {
    history.replaceState(state, "", location.href);
  } catch {}
}

const FOCUSABLE_SELECTOR = "button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex='0'], a[href]";

export type WorkspaceInertOwner = object | string | symbol;

interface InertLockEntry {
  owners: Set<WorkspaceInertOwner>;
  savedInert: boolean;
}

const lockedNodeEntries = new WeakMap<HTMLElement, InertLockEntry>();
const ownerLockedNodes = new Map<WorkspaceInertOwner, Set<HTMLElement>>();

export interface AcquireWorkspaceInertLockOptions {
  exclude?: HTMLElement | ReadonlyArray<HTMLElement | null | undefined> | null;
}

function collectWorkspaceLockTargets(workspace: HTMLElement | null | undefined, exclude?: AcquireWorkspaceInertLockOptions["exclude"]): HTMLElement[] {
  if (!workspace) return [];
  const excluded = new Set<HTMLElement>();
  if (Array.isArray(exclude)) {
    for (const item of exclude) {
      if (item) excluded.add(item);
    }
  } else if (exclude) {
    excluded.add(exclude as HTMLElement);
  }

  const targets: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  const addTarget = (node: Element | null | undefined) => {
    if (!node || !(node instanceof HTMLElement)) return;
    if (excluded.has(node) || seen.has(node)) return;
    if (node.classList.contains("workspace-reader")) return;
    if (node.classList.contains("session-tools-screen")) return;
    seen.add(node);
    targets.push(node);
  };

  for (const child of Array.from(workspace.children)) {
    addTarget(child);
  }
  // 按 6072e9be6 恢复（LP-0340 / LP-0800）：兼容 .main-navigation 与 [data-slot="main-navigation"]，手机全屏打开时可靠锁定主导航 inert。
  const mainNav =
    workspace.parentElement?.querySelector?.(":scope > .main-navigation") ?? workspace.parentElement?.querySelector?.(':scope > [data-slot="main-navigation"]');
  if (mainNav) addTarget(mainNav);
  return targets;
}

/**
 * 为指定 owner 申请底层工作区 inert 引用计数锁。
 * 同一节点可被多个并发切换中的手机整页共同持有，直到所有 owner 均释放才恢复原 inert 值。
 */
export function acquireWorkspaceInertLock(
  workspace: HTMLElement | null | undefined,
  owner: WorkspaceInertOwner | null | undefined,
  options: AcquireWorkspaceInertLockOptions = {},
): void {
  if (!workspace || owner == null) return;
  let owned = ownerLockedNodes.get(owner);
  if (!owned) {
    owned = new Set();
    ownerLockedNodes.set(owner, owned);
  }
  const targets = collectWorkspaceLockTargets(workspace, options.exclude);
  for (const node of targets) {
    if (owned.has(node)) continue;
    let entry = lockedNodeEntries.get(node);
    if (!entry) {
      entry = { owners: new Set(), savedInert: Boolean(node.inert) };
      lockedNodeEntries.set(node, entry);
    }
    entry.owners.add(owner);
    owned.add(node);
    node.inert = true;
  }
}

/**
 * 释放指定 owner 持有的工作区 inert 锁；仅当某节点引用计数归零时恢复其锁定前 inert 状态。
 */
export function releaseWorkspaceInertLock(owner: WorkspaceInertOwner | null | undefined): void {
  if (owner == null) return;
  const owned = ownerLockedNodes.get(owner);
  if (!owned) return;
  ownerLockedNodes.delete(owner);
  for (const node of owned) {
    const entry = lockedNodeEntries.get(node);
    if (!entry) continue;
    entry.owners.delete(owner);
    if (entry.owners.size === 0) {
      lockedNodeEntries.delete(node);
      node.inert = entry.savedInert;
    }
  }
}

// 按 6072e9be6 恢复（LP-0284）：旧位置 assets/harness/subagent-views.js:900-930 & scripts/workspace-tabs.test.mjs:6191-6215,6254，
// 拦截打开的模态弹窗、叠在当前屏之上的可见移动端工具整页及 workspace.inert 锁定态；忽略藏于 .workspace-reader-view 内的桌面标签与挂起态 .subagents-mobile-suspended。
export function hasOccludingTopMobileOverlay(
  currentScreen: Pick<HTMLElement, "contains" | "compareDocumentPosition"> | null,
  options: {
    readonly doc?: Pick<Document, "querySelector" | "querySelectorAll"> | null;
    readonly workspace?: { readonly inert?: boolean } | null;
  } = {},
): boolean {
  if (options.workspace?.inert === true) return true;
  const doc = options.doc ?? (typeof document !== "undefined" ? document : null);
  if (!doc) return false;
  const nativeDialog = doc.querySelector("dialog[open]");
  if (nativeDialog && (!currentScreen || !currentScreen.contains(nativeDialog))) return true;
  const openModalPopups = doc.querySelectorAll(".elves-dialog-popup:not([data-ending-style])");
  for (const popup of Array.from(openModalPopups)) {
    if (!currentScreen || !currentScreen.contains(popup)) return true;
  }
  const toolScreens = doc.querySelectorAll(".session-tools-screen");
  for (const screen of Array.from(toolScreens)) {
    const el = screen as HTMLElement;
    if (el === (currentScreen as unknown)) continue;
    if (el.hidden || el.inert) continue;
    if (el.classList?.contains?.("subagents-mobile-suspended")) continue;
    if (el.closest?.(".workspace-reader-view")) continue;
    if (!currentScreen) return true;
    if (typeof currentScreen.compareDocumentPosition === "function") {
      const pos = currentScreen.compareDocumentPosition(el);
      if ((pos & 4) !== 0) return true;
    } else {
      return true;
    }
  }
  return false;
}

function trapTabFocus(screen: HTMLElement, event: globalThis.KeyboardEvent) {
  if (event.key !== "Tab") return;
  const candidates = Array.from(screen.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    node => (node.tabIndex ?? 0) >= 0 && !node.closest("[hidden],[inert]") && node.getClientRects().length > 0,
  );
  if (candidates.length === 0) return;
  const first = candidates[0];
  const last = candidates[candidates.length - 1];
  const active = document.activeElement;
  if (event.shiftKey && (active === first || !screen.contains(active))) {
    event.preventDefault();
    last?.focus({ preventScroll: true });
  } else if (!event.shiftKey && (active === last || !screen.contains(active))) {
    event.preventDefault();
    first?.focus({ preventScroll: true });
  }
}

export type MobileScreenCloseReason = "back" | "escape" | "imperative";

export interface MobileScreenProps {
  open: boolean;
  /** 返回按钮点击或按 Esc 触发的自定义关闭回调 */
  onClose?: (reason: MobileScreenCloseReason) => void;
  title?: ReactNode;
  subtitle?: ReactNode;
  /** 头部右侧自定义操作槽 */
  headerActions?: ReactNode;
  /** 可选固定底部栏 */
  footer?: ReactNode;
  backLabel?: string;
  showBackButton?: boolean;
  closeOnEscape?: boolean;
  /** 底层工作区容器（省略时自动按 workspaceSelector 查询） */
  workspaceElement?: HTMLElement | null;
  workspaceSelector?: string;
  /** 打开期间是否通过引用计数锁将底层工作区置 inert，默认 true */
  lockWorkspaceInert?: boolean;
  /** 退场完成后归还焦点的目标元素或 Ref */
  restoreFocusTo?: HTMLElement | RefObject<HTMLElement | null> | null;
  /** 可选同步冲刷信号：递增时立即静默结算在途退场且不抢焦（LP-0285 按 6072e9be6 恢复，不影响默认用法） */
  flushSignal?: number;
  /** 关闭 Portal 时就地渲染 */
  portal?: boolean;
  portalContainer?: Element | null;
  ariaLabel?: string;
  children?: ReactNode;
  className?: string;
  bodyClassName?: string;
  ref?: Ref<HTMLDivElement>;
}

type MobileScreenPhase = "entering" | "visible" | "exiting";

function assignRef<T>(target: Ref<T> | undefined, value: T | null) {
  if (!target) return;
  if (typeof target === "function") {
    target(value);
  } else {
    target.current = value;
  }
}

export function MobileScreen({
  open,
  onClose,
  title,
  subtitle,
  headerActions,
  footer,
  backLabel = "返回",
  showBackButton = true,
  closeOnEscape = true,
  workspaceElement,
  workspaceSelector = ".workspace",
  lockWorkspaceInert = true,
  restoreFocusTo,
  flushSignal,
  portal = true,
  portalContainer,
  ariaLabel,
  children,
  className,
  bodyClassName,
  ref,
}: MobileScreenProps) {
  const titleId = useId();
  const [lockOwner] = useState<symbol>(() => Symbol("elves-mobile-screen"));
  const screenRef = useRef<HTMLDivElement | null>(null);
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCloseRef = useRef(onClose);
  const restoreFocusToRef = useRef(restoreFocusTo);

  const [mounted, setMounted] = useState(open);
  const mountedRef = useRef(open);
  const [phase, setPhase] = useState<MobileScreenPhase>(() => (open ? (prefersReducedMotion() ? "visible" : "entering") : "exiting"));

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    restoreFocusToRef.current = restoreFocusTo;
  }, [restoreFocusTo]);

  useOverlayRegistration(
    open,
    reason => {
      if (reason === "outside") return false;
      if (reason === "escape" && !closeOnEscape) return false;
      onCloseRef.current?.(reason === "escape" ? "escape" : "imperative");
      return true;
    },
    {
      kind: "dialog",
      containsNode: () => true,
    },
  );

  const finishCloseCleanup = (opts: { readonly restoreFocus?: boolean } = {}) => {
    if (!mountedRef.current) return;
    if (exitTimerRef.current !== null) {
      clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    releaseWorkspaceInertLock(lockOwner);
    mountedRef.current = false;
    setMounted(false);

    if (opts.restoreFocus === false) return;
    // 退场完成后再归还焦点（DESIGN.md 第 99.4 条）
    const focusTarget = restoreFocusToRef.current;
    const target = focusTarget && "current" in focusTarget ? focusTarget.current : (focusTarget as HTMLElement | null | undefined);
    if (target && target.isConnected && !target.hidden && !target.closest("[hidden],[inert]") && target.getClientRects().length > 0) {
      target.focus({ preventScroll: true });
    }
  };

  const prevFlushSignalRef = useRef<number | undefined>(flushSignal);
  useEffect(() => {
    if (flushSignal === undefined || prevFlushSignalRef.current === flushSignal) {
      prevFlushSignalRef.current = flushSignal;
      return;
    }
    prevFlushSignalRef.current = flushSignal;
    if (!open && mountedRef.current) {
      finishCloseCleanup({ restoreFocus: false });
    }
  }, [flushSignal, open]);

  // 协调 open -> 挂载/220ms 弹入 / 165ms 弹出与底层工作区 inert 引用计数锁。
  // 刻意不将 mounted 放进依赖数组（改为 mountedRef 追踪），避免 setMounted(true) 立即触发 cleanup 取消入场 rAF。
  useEffect(() => {
    if (exitTimerRef.current !== null) {
      clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }

    if (open) {
      mountedRef.current = true;
      setMounted(true);
      const reduced = prefersReducedMotion();
      if (reduced) {
        setPhase("visible");
      } else {
        setPhase("entering");
        if (typeof requestAnimationFrame === "function") {
          let raf2Id: number | null = null;
          const raf1Id = requestAnimationFrame(() => {
            // 对齐基线 mobile-screen.js:137：强制回流锁住 translate3d(100%,0,0) 入场初态，确保 220ms 右侧整屏滑入稳定触发。
            screenRef.current?.getBoundingClientRect?.();
            raf2Id = requestAnimationFrame(() => {
              setPhase("visible");
            });
          });
          return () => {
            cancelAnimationFrame(raf1Id);
            if (raf2Id !== null) cancelAnimationFrame(raf2Id);
          };
        }
        setPhase("visible");
      }
      return;
    }

    if (!mountedRef.current) {
      releaseWorkspaceInertLock(lockOwner);
      return;
    }

    if (prefersReducedMotion()) {
      finishCloseCleanup();
      return;
    }

    setPhase("exiting");
    exitTimerRef.current = setTimeout(() => {
      finishCloseCleanup();
    }, MOBILE_SCREEN_EXIT_FALLBACK_MS);

    return () => {
      if (exitTimerRef.current !== null) {
        clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    };
  }, [open, lockOwner]);

  // 挂载且开启锁定时锁定底层工作区，卸载时必定兜底释放引用计数锁
  useEffect(() => {
    if (!mounted || !lockWorkspaceInert) return;
    const workspace = workspaceElement ?? (typeof document !== "undefined" ? document.querySelector<HTMLElement>(workspaceSelector) : null);
    if (workspace) {
      acquireWorkspaceInertLock(workspace, lockOwner, { exclude: screenRef.current });
    }
    return () => {
      releaseWorkspaceInertLock(lockOwner);
    };
  }, [mounted, lockWorkspaceInert, workspaceElement, workspaceSelector, lockOwner]);

  // 键盘 Esc 关闭与 Tab 焦点环限制
  useEffect(() => {
    if (!mounted || !open || typeof document === "undefined") return;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      const screen = screenRef.current;
      if (!screen) return;
      if (event.key === "Escape" && closeOnEscape) {
        const ws = workspaceElement ?? (typeof document !== "undefined" ? document.querySelector<HTMLElement>(workspaceSelector) : null);
        if (hasOccludingTopMobileOverlay(screen, { workspace: ws })) return;
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current?.("escape");
        return;
      }
      if (event.key === "Tab") {
        const ws = workspaceElement ?? (typeof document !== "undefined" ? document.querySelector<HTMLElement>(workspaceSelector) : null);
        if (hasOccludingTopMobileOverlay(screen, { workspace: ws })) return;
        trapTabFocus(screen, event);
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [mounted, open, closeOnEscape, workspaceElement, workspaceSelector]);

  // 打开入场后自动将焦点移入整页容器以便键盘可读（退场不抢焦）
  useEffect(() => {
    if (!mounted || !open) return;
    const screen = screenRef.current;
    if (!screen || typeof document === "undefined") return;
    if (!screen.contains(document.activeElement)) {
      screen.focus({ preventScroll: true });
    }
  }, [mounted, open]);

  if (!mounted) return null;

  const isExiting = phase === "exiting";
  const setCombinedRef = (node: HTMLDivElement | null) => {
    screenRef.current = node;
    assignRef(ref, node);
  };

  const screenNode = (
    <div
      ref={setCombinedRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={title ? titleId : undefined}
      aria-label={!title ? ariaLabel : undefined}
      tabIndex={-1}
      inert={isExiting ? true : undefined}
      data-state={phase}
      // 按 6072e9be6 恢复（LP-0830）：标注移动端全屏阅读器容器，使全局右键划词引用解析器可识别 Portal 整页选区。
      data-mobile-fullscreen={isExiting ? undefined : "true"}
      onTransitionEnd={event => {
        if (event.target === event.currentTarget && (event.propertyName === "opacity" || event.propertyName === "transform") && isExiting) {
          finishCloseCleanup();
        }
      }}
      className={cn(
        "session-tools-screen elves-mobile-screen",
        phase === "visible" && "session-tools-visible",
        "fixed inset-0 z-[var(--z-modal,500)] flex flex-col bg-bg text-fg outline-none",
        "pt-[var(--safe-area-top,0px)] pb-[var(--safe-area-bottom,0px)]",
        className,
      )}
    >
      <OverlayLayerProvider inModal>
        {showBackButton || title || headerActions ? (
          <header className="flex min-h-[52px] shrink-0 items-center justify-between gap-2 border-b border-line bg-bg px-3 py-2">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              {showBackButton ? (
                <button
                  type="button"
                  aria-label={backLabel}
                  title={backLabel}
                  onClick={() => onClose?.("back")}
                  className={cn(
                    "elves-focus-ring inline-grid h-9 w-9 shrink-0 place-items-center rounded-[var(--radius-control,8px)]",
                    "border-0 bg-transparent p-0 text-fg cursor-pointer select-none touch-manipulation",
                    "transition-colors duration-150 hover:bg-hover active:bg-hover",
                  )}
                >
                  <Icon name="chevronLeft" size={18} />
                </button>
              ) : null}
              <div className="flex min-w-0 flex-1 flex-col">
                {title ? (
                  <h2 id={titleId} className="m-0 truncate text-[1rem] max-[760px]:text-[0.85714rem] font-semibold leading-[1.35] text-fg">
                    {title}
                  </h2>
                ) : null}
                {subtitle ? <div className="truncate text-[0.71429rem] max-[760px]:text-[0.64286rem] leading-[1.35] text-muted">{subtitle}</div> : null}
              </div>
            </div>
            {headerActions ? <div className="flex shrink-0 items-center gap-1.5">{headerActions}</div> : null}
          </header>
        ) : null}

        <div className={cn("flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain", bodyClassName)}>{children}</div>

        {footer ? <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-line bg-side px-3 py-2.5">{footer}</footer> : null}
      </OverlayLayerProvider>
    </div>
  );

  if (portal && typeof document !== "undefined") {
    const target = portalContainer ?? document.body;
    if (target) {
      return createPortal(screenNode, target);
    }
  }
  return screenNode;
}
