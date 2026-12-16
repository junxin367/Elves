import { type SVGProps, useEffect } from "react";
import { cn } from "../lib/cn";

export interface SpinnerProps extends Omit<SVGProps<SVGSVGElement>, "width" | "height"> {
  /** 图形边长（像素），默认 16px */
  size?: number;
}

const SPINNER_ANIMATION_NAMES = new Set(["elves-spinner-orbit", "elves-spinner-halo", "session-active-orbit", "session-active-halo"]);
const SPINNER_ANIMATION_SELECTOR = ".elves-spinner-rotor, .elves-spinner-halo, .session-active-rotor, .session-active-halo";
let defaultDocumentSyncInstalled = false;

interface CssAnimationLike {
  animationName?: string;
  playState?: string;
  startTime?: number | null;
  timeline?: { currentTime?: unknown } | null;
}

function alignSpinnerAnimations(animations: ReadonlyArray<CssAnimationLike> | null | undefined, targetName = ""): void {
  if (!Array.isArray(animations)) return;
  for (const animation of animations) {
    if (!animation || !animation.animationName || !SPINNER_ANIMATION_NAMES.has(animation.animationName)) continue;
    if (targetName && animation.animationName !== targetName) continue;
    if (animation.playState === "paused" || animation.playState === "finished" || animation.playState === "idle") continue;
    if (animation.timeline && animation.timeline.currentTime == null) continue;
    if (animation.startTime === 0) continue;
    try {
      animation.startTime = 0;
    } catch {}
  }
}

function isDocumentHidden(doc: Document | null | undefined): boolean {
  if (!doc) return true;
  if (doc.hidden === true) return true;
  const root = doc.documentElement;
  if (!root) return false;
  if (typeof root.getAttribute === "function") return root.getAttribute("data-page-hidden") === "true";
  return root.dataset?.pageHidden === "true";
}

// 用户要求全站会话执行中的星轨彗星动效（elves-spinner-orbit / elves-spinner-halo 及 session-active-orbit / session-active-halo）保持一致步调：
// 页面从隐藏/最小化/托盘恢复且 data-page-hidden 已置回 false 后，由生命周期或 visibilitychange / pageshow 显式调用本函数，
// 仅扫描当前文档上的星轨彗星节点（无运行星轨时直接零开销返回），在首帧绘制前把 startTime 归零；
// 消除 animation-play-state:paused 恢复造成的相位漂移，同时保持隐藏期 paused 休眠零干预与无全文档 getAnimations() 扫描。
export function syncSpinnerAnimations(doc: Document | null | undefined = typeof document === "undefined" ? null : document): void {
  if (!doc || isDocumentHidden(doc)) return;
  if (typeof doc.querySelectorAll === "function") {
    const nodes = doc.querySelectorAll(SPINNER_ANIMATION_SELECTOR);
    if (!nodes || !nodes.length) return;
    for (const node of Array.from(nodes)) {
      if (typeof node?.getAnimations !== "function") continue;
      alignSpinnerAnimations(node.getAnimations() as ReadonlyArray<CssAnimationLike>);
    }
    return;
  }
  if (typeof doc.getAnimations === "function") {
    alignSpinnerAnimations(doc.getAnimations() as ReadonlyArray<CssAnimationLike>);
  }
}

export const syncSessionActiveAnimations = syncSpinnerAnimations;

// 在文档级捕获 animationstart，将新挂载或 display:none 重显启动的星轨彗星 CSS 动画 startTime 统一对齐到 document.timeline 起点 0；
// 同时监听 visibilitychange 与 pageshow，在页面从后台/最小化/托盘恢复可见后立即与首帧重对齐，消除多实例星轨相位漂移。
// 须与 workspace.css 中 elves-spinner-orbit / elves-spinner-halo 关键帧名及 data-page-hidden 规则同步核对，旧环境无 getAnimations 时静默回退。
export function installSpinnerAnimationSync(doc: Document | null | undefined = typeof document === "undefined" ? null : document): () => void {
  if (!doc || typeof doc.addEventListener !== "function") return () => {};
  const isDefaultDocument = typeof document !== "undefined" && doc === document;
  if (isDefaultDocument && defaultDocumentSyncInstalled) return () => {};
  if (isDefaultDocument) defaultDocumentSyncInstalled = true;

  const win = doc.defaultView ?? (isDefaultDocument && typeof window !== "undefined" ? window : null);

  const onAnimationStart = (event: Event) => {
    const animEvent = event as AnimationEvent;
    const name = animEvent?.animationName;
    if (!name || !SPINNER_ANIMATION_NAMES.has(name)) return;
    const target = animEvent?.target as Element | null;
    if (typeof target?.getAnimations !== "function") return;
    alignSpinnerAnimations(target.getAnimations() as ReadonlyArray<CssAnimationLike>, name);
  };

  const onPageResume = () => {
    if (isDocumentHidden(doc)) return;
    syncSpinnerAnimations(doc);
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (!isDocumentHidden(doc)) syncSpinnerAnimations(doc);
      });
    }
  };

  doc.addEventListener("animationstart", onAnimationStart, true);
  doc.addEventListener("visibilitychange", onPageResume);
  win?.addEventListener?.("pageshow", onPageResume);
  syncSpinnerAnimations(doc);

  return () => {
    doc.removeEventListener?.("animationstart", onAnimationStart, true);
    doc.removeEventListener?.("visibilitychange", onPageResume);
    win?.removeEventListener?.("pageshow", onPageResume);
    if (isDefaultDocument) defaultDocumentSyncInstalled = false;
  };
}

export const installSessionActiveAnimationSync = installSpinnerAnimationSync;

/**
 * 用户要求全站加载与发送中指示统一采用方案 B 星轨彗星（sessionActive），彻底移除旧版 CSS 边框圆环转圈；
 * 挂载时自动激活文档级星轨相位同步，确保同屏全部星轨彗星同步运转；在 prefers-reduced-motion: reduce 下自动停止旋转动画。
 */
export function Spinner({ size = 16, className, ...props }: SpinnerProps) {
  useEffect(() => {
    installSpinnerAnimationSync();
  }, []);

  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn("shrink-0 overflow-visible", className)}
      {...props}
    >
      <circle className="elves-spinner-track" cx={8} cy={8} r={5.5} strokeWidth={1.2} />
      <g className="elves-spinner-rotor">
        <circle cx={8} cy={8} r={5.5} pathLength={100} strokeWidth={1.2} strokeDasharray="58 42" strokeDashoffset={-42} opacity={0.2} />
        <circle cx={8} cy={8} r={5.5} pathLength={100} strokeWidth={1.5} strokeDasharray="36 64" strokeDashoffset={-64} opacity={0.46} />
        <circle cx={8} cy={8} r={5.5} pathLength={100} strokeWidth={1.8} strokeDasharray="17 83" strokeDashoffset={-83} opacity={0.84} />
        <circle className="elves-spinner-halo" cx={13.5} cy={8} r={2.5} fill="currentColor" stroke="none" />
        <circle cx={13.5} cy={8} r={1.55} fill="currentColor" stroke="none" />
      </g>
    </svg>
  );
}
