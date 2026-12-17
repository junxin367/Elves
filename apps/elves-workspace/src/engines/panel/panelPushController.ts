// OPT-025 60fps 合成层侧边推栏控制器（严格落实 DESIGN.md 第 99.1 ~ 99.7 条）：
// 1. 主动展开/收起瞬态阶段仅驱动 GPU 合成层 transform: translate3d(...) 与 opacity，弹入 220ms（Ease-Out）/ 弹出 165ms（Ease-In，75% 且 >=150ms 下限）；
// 2. 窗口缩放（resize）、拖拽调宽（drag）、跨响应式断点（breakpoint）、切换上下文（context-switch）与减少动效（reduced-motion）均 0ms 瞬时收敛，零滞后；
// 3. 推栏过渡期间输出 lockedInnerWidthPx 锁定内层面板宽度，防止内容随轨道变化反复折行重排；
// 4. 左右双侧（left 侧栏 + right 工作区阅读器）并发推栏时，按独立单调递增 anchorToken 隔离阅读滚动锚点释放权，
//    后发推栏或先结束一侧绝不会过早释放另一侧持有的锚点锁，仅当全部活跃令牌释放后才解除锁定。

import { prefersReducedMotion as defaultPrefersReducedMotion } from "../../../../../packages/elves-ui/src/lib/motion";

export type PanelSide = "left" | "right";

export type PanelMotionPhase = "idle-closed" | "entering" | "idle-open" | "closing";

export type PanelTransitionReason = "toggle" | "user" | "resize" | "drag" | "breakpoint" | "context-switch" | "reduced-motion";

export type InstantConvergeReason = Exclude<PanelTransitionReason, "toggle" | "user">;

/** DESIGN.md 第 99.1 条：统一进出非对称时长（与 assets/harness/ui/motion.js 单一真源一致） */
export const PANEL_MOTION_ENTER_MS = 220;
export const PANEL_MOTION_EXIT_MIN_MS = 150;
export const PANEL_MOTION_EXIT_RATIO = 0.75;
export const PANEL_MOTION_EXIT_MS = Math.max(PANEL_MOTION_EXIT_MIN_MS, Math.round(PANEL_MOTION_ENTER_MS * PANEL_MOTION_EXIT_RATIO)); // 165
/** 过渡结束事件超时兜底（OPT-025 建议 duration + 80ms，确保不抢在 transitionend 前切断且防止异常卡死） */
export const PANEL_MOTION_ENTER_FALLBACK_MS = PANEL_MOTION_ENTER_MS + 80; // 300
export const PANEL_MOTION_EXIT_FALLBACK_MS = PANEL_MOTION_EXIT_MS + 80; // 245

/** DESIGN.md 第 99.2 条：方向匹配的缓动曲线 */
export const PANEL_EASE_ENTER = "cubic-bezier(0.22, 1, 0.36, 1)";
export const PANEL_EASE_EXIT = "cubic-bezier(0.4, 0, 1, 1)";

export const DEFAULT_LEFT_PANEL_WIDTH_PX = 280;
export const DEFAULT_RIGHT_PANEL_WIDTH_PX = 480;

/** DESIGN.md 第 99.4 & 99.7 条：必须 0ms 瞬时收敛的场景集合 */
export const INSTANT_CONVERGE_REASONS: ReadonlySet<PanelTransitionReason> = new Set<PanelTransitionReason>([
  "resize",
  "drag",
  "breakpoint",
  "context-switch",
  "reduced-motion",
]);

export interface PanelTransitionStyles {
  /** GPU 合成层平移（绝不触发布局 width/margin 逐帧过渡） */
  transform: string;
  opacity: number;
  transitionProperty: string;
  transitionDuration: string;
  transitionTimingFunction: string;
  transformOrigin: string;
  willChange: string;
}

export interface PanelSideSnapshot {
  side: PanelSide;
  open: boolean;
  phase: PanelMotionPhase;
  /** 面板展开态目标宽度（px） */
  expandedWidthPx: number;
  /** 推栏瞬态期间锁定内层容器的宽度（px），静止态为 null */
  lockedInnerWidthPx: number | null;
  /** 本次过渡时长（ms）：弹入 220 / 弹出 165 / 瞬时收敛 0 */
  durationMs: number;
  /** 对应 transitionend 超时兜底时长（ms），瞬时收敛为 0 */
  fallbackMs: number;
  easing: string;
  reason: PanelTransitionReason;
  isTransitioning: boolean;
  /** 是否正处于首帧双阶段推栏的初始准备态（仅 twoPhase: true 且尚未调用 commitTransitionFrame 时为 true） */
  isPreparing?: boolean;
  /** 本侧当前持有的阅读滚动锚点令牌，静止态为 null */
  anchorToken: number | null;
  /** 首帧双阶段推栏起始位置样式（transitionProperty: "none"），用于在下一帧激活目标过渡前落定起点 */
  fromStyles?: PanelTransitionStyles;
  /** 直接用于面板渲染层的 GPU 合成样式 */
  styles: PanelTransitionStyles;
}

export interface PanelPushControllerState {
  left: PanelSideSnapshot;
  right: PanelSideSnapshot;
  anchorLocked: boolean;
  activeAnchorTokens: readonly number[];
}

export interface PanelTransitionCommand {
  side: PanelSide;
  open: boolean;
  /** 可选更新面板展开态宽度（px） */
  widthPx?: number;
  /** 触发原因：默认 "toggle"；resize/drag/breakpoint/context-switch/reduced-motion 强制 0ms 收敛 */
  reason?: PanelTransitionReason;
  /** 单次调用覆盖减少动效偏好检测 */
  reducedMotion?: boolean;
  /** 启用首帧双阶段推栏：首帧先以 0ms 落位在起始平移位，下一帧调用 commitTransitionFrame 再平滑过渡至目标位 */
  twoPhase?: boolean;
}

export interface PanelPushControllerOptions {
  initialLeftOpen?: boolean;
  initialRightOpen?: boolean;
  initialLeftWidthPx?: number;
  initialRightWidthPx?: number;
  /** 检测系统 prefers-reduced-motion: reduce 的函数 */
  prefersReducedMotion?: () => boolean;
  /** 锚点从空闲进入锁定时触发（仅活跃令牌数 0 -> 1 时触发一次） */
  onLockAnchor?: (token: number, side: PanelSide) => void;
  /** 最后一个活跃令牌释放、锚点完全解除锁定时触发（仅活跃令牌数 1 -> 0 时触发一次） */
  onUnlockAnchor?: (lastReleasedToken: number) => void;
  /** 任一侧推栏或锚点锁状态变更回调 */
  onStateChange?: (state: PanelPushControllerState) => void;
}

export interface PanelPushController {
  /** 触发指定侧面板展开/收起或瞬时收敛，返回该侧最新快照 */
  transition: (command: PanelTransitionCommand) => PanelSideSnapshot;
  /** 双阶段推栏第二帧提交：将处于首帧准备态的面板切换至目标合成位置并启动 220ms/165ms CSS 过渡 */
  commitTransitionFrame: (side: PanelSide, token?: number | null) => PanelSideSnapshot;
  /** 结束指定侧的瞬态推栏过渡并安全释放其锚点令牌；若传入过期 token（如反向打断前旧动画的迟到回调）则安全忽略 */
  completeTransition: (side: PanelSide, token?: number | null) => PanelSideSnapshot;
  /** 快捷瞬时收敛接口（0ms 落位、释放内层锁宽与该侧瞬态令牌，绝不误伤对侧活跃令牌） */
  convergeInstant: (side: PanelSide, reason: InstantConvergeReason, patch?: { open?: boolean; widthPx?: number }) => PanelSideSnapshot;
  /** 申请独立单调递增阅读滚动锚点令牌（供拖拽调宽等并发流程与推栏过渡共享隔离锁） */
  acquireAnchorToken: (side: PanelSide) => number;
  /** 释放指定锚点令牌；重复或无效令牌幂等返回 false，仅全部活跃令牌释放后解除锁定 */
  releaseAnchorToken: (token: number) => boolean;
  isAnchorLocked: () => boolean;
  getActiveAnchorTokens: () => readonly number[];
  getSideState: (side: PanelSide) => PanelSideSnapshot;
  getState: () => PanelPushControllerState;
  /** 订阅左右推栏与锚点锁状态变化，返回取消订阅函数（便于桌面三列网格宿主与两侧面板同帧同步） */
  subscribe: (listener: (state: PanelPushControllerState) => void) => () => void;
  dispose: () => void;
}

function sanitizeWidthPx(widthPx: number | undefined, fallback: number): number {
  if (typeof widthPx === "number" && Number.isFinite(widthPx) && widthPx > 0) {
    return Math.round(widthPx * 100) / 100;
  }
  return fallback;
}

function computePanelTransform(side: PanelSide, open: boolean, widthPx: number): string {
  if (open) return "translate3d(0px, 0px, 0px)";
  const offset = side === "left" ? -widthPx : widthPx;
  return `translate3d(${offset}px, 0px, 0px)`;
}

function buildPanelStyles(
  side: PanelSide,
  open: boolean,
  widthPx: number,
  durationMs: number,
  easing: string,
  isTransitioning: boolean,
): PanelTransitionStyles {
  const transformOrigin = side === "left" ? "left center" : "right center";
  return {
    transform: computePanelTransform(side, open, widthPx),
    opacity: open ? 1 : 0,
    transitionProperty: isTransitioning ? "transform, opacity" : "none",
    transitionDuration: `${durationMs}ms`,
    transitionTimingFunction: easing,
    transformOrigin,
    willChange: isTransitioning ? "transform, opacity" : "auto",
  };
}

function createInitialSideSnapshot(side: PanelSide, open: boolean, widthPx: number): PanelSideSnapshot {
  const easing = open ? PANEL_EASE_ENTER : PANEL_EASE_EXIT;
  const styles = buildPanelStyles(side, open, widthPx, 0, easing, false);
  return {
    side,
    open,
    phase: open ? "idle-open" : "idle-closed",
    expandedWidthPx: widthPx,
    lockedInnerWidthPx: null,
    durationMs: 0,
    fallbackMs: 0,
    easing,
    reason: "toggle",
    isTransitioning: false,
    isPreparing: false,
    anchorToken: null,
    fromStyles: styles,
    styles,
  };
}

function cloneSideSnapshot(snapshot: PanelSideSnapshot): PanelSideSnapshot {
  return {
    ...snapshot,
    ...(snapshot.fromStyles ? { fromStyles: { ...snapshot.fromStyles } } : {}),
    styles: { ...snapshot.styles },
  };
}

/**
 * 创建 OPT-025 60fps 合成层侧边推栏控制器。
 * 同时管理 left（侧栏）与 right（工作区阅读器）两翼的 GPU 推栏状态、内层锁宽及独立单调阅读滚动锚点令牌。
 */
export function createPanelPushController(options: PanelPushControllerOptions = {}): PanelPushController {
  const readReducedMotion = options.prefersReducedMotion ?? defaultPrefersReducedMotion;

  const leftWidth = sanitizeWidthPx(options.initialLeftWidthPx, DEFAULT_LEFT_PANEL_WIDTH_PX);
  const rightWidth = sanitizeWidthPx(options.initialRightWidthPx, DEFAULT_RIGHT_PANEL_WIDTH_PX);

  const sides: Record<PanelSide, PanelSideSnapshot> = {
    left: createInitialSideSnapshot("left", options.initialLeftOpen === true, leftWidth),
    right: createInitialSideSnapshot("right", options.initialRightOpen === true, rightWidth),
  };

  let nextAnchorToken = 1;
  const activeAnchorTokens = new Map<number, PanelSide>();
  const subscribers = new Set<(state: PanelPushControllerState) => void>();

  const buildControllerState = (): PanelPushControllerState => ({
    left: cloneSideSnapshot(sides.left),
    right: cloneSideSnapshot(sides.right),
    anchorLocked: activeAnchorTokens.size > 0,
    activeAnchorTokens: [...activeAnchorTokens.keys()],
  });

  const notifyStateChange = () => {
    if (!options.onStateChange && subscribers.size === 0) return;
    const nextState = buildControllerState();
    options.onStateChange?.(nextState);
    for (const listener of subscribers) {
      listener(nextState);
    }
  };

  const acquireAnchorTokenInternal = (side: PanelSide, notify: boolean): number => {
    const token = nextAnchorToken++;
    const wasUnlocked = activeAnchorTokens.size === 0;
    activeAnchorTokens.set(token, side);
    if (wasUnlocked) {
      options.onLockAnchor?.(token, side);
    }
    if (notify) notifyStateChange();
    return token;
  };

  const releaseAnchorTokenInternal = (token: number, notify: boolean): boolean => {
    if (!Number.isInteger(token) || !activeAnchorTokens.has(token)) {
      return false;
    }
    activeAnchorTokens.delete(token);
    if (activeAnchorTokens.size === 0) {
      options.onUnlockAnchor?.(token);
    }
    if (notify) notifyStateChange();
    return true;
  };

  const transition = (command: PanelTransitionCommand): PanelSideSnapshot => {
    const side = command.side;
    const prev = sides[side];
    const nextOpen = Boolean(command.open);
    const nextWidthPx = sanitizeWidthPx(command.widthPx, prev.expandedWidthPx);
    const rawReason: PanelTransitionReason = command.reason ?? "toggle";
    const reducedMotionActive = command.reducedMotion === true || readReducedMotion();
    const effectiveReason: PanelTransitionReason =
      rawReason === "reduced-motion" || (reducedMotionActive && !INSTANT_CONVERGE_REASONS.has(rawReason)) ? "reduced-motion" : rawReason;
    const mustConvergeInstantly = INSTANT_CONVERGE_REASONS.has(effectiveReason) || reducedMotionActive;

    // 稳态重复设置相同开合状态：仅更新宽度与原因，不重复触发过渡或锚点锁
    if (!mustConvergeInstantly && !prev.isTransitioning && prev.open === nextOpen) {
      if (nextWidthPx !== prev.expandedWidthPx || effectiveReason !== prev.reason) {
        const easing = nextOpen ? PANEL_EASE_ENTER : PANEL_EASE_EXIT;
        sides[side] = {
          ...prev,
          expandedWidthPx: nextWidthPx,
          reason: effectiveReason,
          easing,
          styles: buildPanelStyles(side, nextOpen, nextWidthPx, 0, easing, false),
        };
        notifyStateChange();
      }
      return cloneSideSnapshot(sides[side]);
    }

    if (mustConvergeInstantly) {
      const prevToken = prev.anchorToken;
      const easing = nextOpen ? PANEL_EASE_ENTER : PANEL_EASE_EXIT;
      const instantStyles = buildPanelStyles(side, nextOpen, nextWidthPx, 0, easing, false);
      sides[side] = {
        side,
        open: nextOpen,
        phase: nextOpen ? "idle-open" : "idle-closed",
        expandedWidthPx: nextWidthPx,
        lockedInnerWidthPx: null,
        durationMs: 0,
        fallbackMs: 0,
        easing,
        reason: effectiveReason,
        isTransitioning: false,
        isPreparing: false,
        anchorToken: null,
        fromStyles: instantStyles,
        styles: instantStyles,
      };
      if (prevToken !== null) {
        // 仅释放本侧瞬态令牌，绝不干扰对侧仍在运行中的并发推栏锚点锁
        releaseAnchorTokenInternal(prevToken, false);
      }
      notifyStateChange();
      return cloneSideSnapshot(sides[side]);
    }

    // 瞬态主动展开 / 收起：GPU 合成层过渡（220ms 弹入 / 165ms 弹出）并锁定内层展开态宽度
    const durationMs = nextOpen ? PANEL_MOTION_ENTER_MS : PANEL_MOTION_EXIT_MS;
    const fallbackMs = nextOpen ? PANEL_MOTION_ENTER_FALLBACK_MS : PANEL_MOTION_EXIT_FALLBACK_MS;
    const easing = nextOpen ? PANEL_EASE_ENTER : PANEL_EASE_EXIT;
    const useTwoPhase = command.twoPhase === true;
    const fromStyles = buildPanelStyles(side, !nextOpen, nextWidthPx, 0, easing, false);
    const targetStyles = buildPanelStyles(side, nextOpen, nextWidthPx, durationMs, easing, true);

    // 先申请新令牌再释放本侧旧令牌，确保反向打断时阅读滚动锚点锁无缝衔接、零解锁空窗
    const prevToken = prev.anchorToken;
    const nextToken = acquireAnchorTokenInternal(side, false);
    if (prevToken !== null) {
      releaseAnchorTokenInternal(prevToken, false);
    }

    sides[side] = {
      side,
      open: nextOpen,
      phase: nextOpen ? "entering" : "closing",
      expandedWidthPx: nextWidthPx,
      lockedInnerWidthPx: nextWidthPx,
      durationMs,
      fallbackMs,
      easing,
      reason: effectiveReason,
      isTransitioning: true,
      isPreparing: useTwoPhase,
      anchorToken: nextToken,
      fromStyles,
      styles: useTwoPhase ? fromStyles : targetStyles,
    };
    notifyStateChange();
    return cloneSideSnapshot(sides[side]);
  };

  const commitTransitionFrame = (side: PanelSide, token?: number | null): PanelSideSnapshot => {
    const current = sides[side];
    if (!current.isTransitioning || !current.isPreparing) {
      return cloneSideSnapshot(current);
    }
    if (token !== undefined && token !== null && current.anchorToken !== token) {
      return cloneSideSnapshot(current);
    }
    const targetStyles = buildPanelStyles(side, current.open, current.expandedWidthPx, current.durationMs, current.easing, true);
    sides[side] = {
      ...current,
      isPreparing: false,
      styles: targetStyles,
    };
    notifyStateChange();
    return cloneSideSnapshot(sides[side]);
  };

  const completeTransition = (side: PanelSide, token?: number | null): PanelSideSnapshot => {
    const current = sides[side];
    if (!current.isTransitioning) {
      // 安全兜底释放：若存在异常残留的锚点令牌（如组件卸载清理传入的 token），仍幂等释放而不误伤对侧
      let releasedResidual = false;
      if (typeof token === "number" && activeAnchorTokens.get(token) === side) {
        releasedResidual = releaseAnchorTokenInternal(token, false);
      }
      if (current.anchorToken !== null && (token === undefined || token === null || current.anchorToken === token)) {
        const leftover = current.anchorToken;
        sides[side] = {
          ...current,
          lockedInnerWidthPx: null,
          isPreparing: false,
          anchorToken: null,
        };
        if (releaseAnchorTokenInternal(leftover, false)) {
          releasedResidual = true;
        }
      }
      if (releasedResidual) {
        notifyStateChange();
      }
      return cloneSideSnapshot(sides[side]);
    }
    // 反向打断保护（DESIGN.md 第 99.6 条）：迟到的过期令牌回调不得掐断新过渡或误释新令牌
    if (token !== undefined && token !== null && current.anchorToken !== token) {
      return cloneSideSnapshot(current);
    }

    const releasedToken = current.anchorToken;
    const easing = current.open ? PANEL_EASE_ENTER : PANEL_EASE_EXIT;
    const settledStyles = buildPanelStyles(side, current.open, current.expandedWidthPx, 0, easing, false);
    sides[side] = {
      ...current,
      phase: current.open ? "idle-open" : "idle-closed",
      lockedInnerWidthPx: null,
      durationMs: 0,
      fallbackMs: 0,
      isTransitioning: false,
      isPreparing: false,
      anchorToken: null,
      fromStyles: settledStyles,
      styles: settledStyles,
    };
    if (releasedToken !== null) {
      releaseAnchorTokenInternal(releasedToken, false);
    }
    notifyStateChange();
    return cloneSideSnapshot(sides[side]);
  };

  const convergeInstant = (side: PanelSide, reason: InstantConvergeReason, patch?: { open?: boolean; widthPx?: number }): PanelSideSnapshot => {
    const current = sides[side];
    return transition({
      side,
      open: patch?.open ?? current.open,
      widthPx: patch?.widthPx ?? current.expandedWidthPx,
      reason,
    });
  };

  const dispose = () => {
    const tokensToRelease = [...activeAnchorTokens.keys()];
    sides.left = createInitialSideSnapshot("left", sides.left.open, sides.left.expandedWidthPx);
    sides.right = createInitialSideSnapshot("right", sides.right.open, sides.right.expandedWidthPx);
    for (const token of tokensToRelease) {
      releaseAnchorTokenInternal(token, false);
    }
    notifyStateChange();
    subscribers.clear();
  };

  return {
    transition,
    commitTransitionFrame,
    completeTransition,
    convergeInstant,
    acquireAnchorToken: side => acquireAnchorTokenInternal(side, true),
    releaseAnchorToken: token => releaseAnchorTokenInternal(token, true),
    isAnchorLocked: () => activeAnchorTokens.size > 0,
    getActiveAnchorTokens: () => [...activeAnchorTokens.keys()],
    getSideState: side => cloneSideSnapshot(sides[side]),
    getState: buildControllerState,
    subscribe: listener => {
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },
    dispose,
  };
}
