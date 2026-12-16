import { MOTION_ENTER_FALLBACK_MS, cn } from "@elves/ui";
import { type AnimationEvent, type CSSProperties, type ReactNode, useCallback, useEffect, useState } from "react";

/**
 * 手机设置覆盖层过渡阶段：
 * - "entering"：进入设置 220ms 滑入期间，底层原页面（会话工作区 / 登录页）保持可见且 inert，滑入结束后再隐藏；
 * - "leaving"：返回前 165ms 滑出期间，底层原页面提前恢复可见（仍 inert），避免右滑露出空白；
 * - null：静止态，设置页独占时隐藏底层页面。
 */
export type SettingsStageTransition = "entering" | "leaving" | null;

export function useSettingsStageTransition() {
  const [transition, setTransition] = useState<SettingsStageTransition>(null);
  const beginEnter = useCallback(() => setTransition("entering"), []);
  const beginLeave = useCallback(() => setTransition("leaving"), []);
  const settle = useCallback(() => setTransition(null), []);
  return { transition, beginEnter, beginLeave, settle };
}

interface RemoteBackgroundMirror {
  readonly src: string;
  readonly opacity: string;
  readonly fit: string;
}

function readRemoteBackground(): RemoteBackgroundMirror | null {
  if (typeof document === "undefined") return null;
  const image = document.getElementById("remote-background") as HTMLImageElement | null;
  const src = image && !image.hidden ? image.getAttribute("src") : null;
  if (!image || !src) return null;
  return { src, opacity: image.style.opacity || "1", fit: image.style.objectFit || "cover" };
}

function sameMirror(a: RemoteBackgroundMirror | null, b: RemoteBackgroundMirror | null): boolean {
  return a?.src === b?.src && a?.opacity === b?.opacity && a?.fit === b?.fit;
}

/**
 * 对齐 6072e9be6 features.css:2241-2242：手机设置覆盖层滑动期间底层原页面可见，覆盖层须保持不透明 var(--bg) 阻隔底层文字，
 * 并在内部镜像绘制与顶层 #remote-background 相同的底图、铺法与透明度（由 apply.js syncRemoteBackground 维护）。
 * 不复用旧 .remote-background-layer 类名，避免 apply.js 往 React 节点内额外插入无样式图片。
 */
function RemoteBackgroundMirrorLayer() {
  const [mirror, setMirror] = useState<RemoteBackgroundMirror | null>(readRemoteBackground);
  useEffect(() => {
    const image = typeof document === "undefined" ? null : document.getElementById("remote-background");
    const sync = () =>
      setMirror(prev => {
        const next = readRemoteBackground();
        return sameMirror(prev, next) ? prev : next;
      });
    sync();
    if (!image || typeof MutationObserver !== "function") return;
    const observer = new MutationObserver(sync);
    observer.observe(image, { attributes: true, attributeFilter: ["src", "style", "hidden"] });
    return () => observer.disconnect();
  }, []);
  if (!mirror) return null;
  return (
    <img
      src={mirror.src}
      alt=""
      aria-hidden="true"
      data-settings-overlay-background="true"
      className="pointer-events-none absolute inset-0 z-[-1] h-full w-full select-none object-center"
      style={{ opacity: mirror.opacity, objectFit: mirror.fit as CSSProperties["objectFit"] }}
    />
  );
}

export interface SettingsStageProps {
  /** 是否作为手机独立覆盖层（基线 data-settings-mobile=true）：绝对定位盖住底层原页面并播放滑入 / 滑出动画 */
  readonly mobile: boolean;
  /** 当前处于进入滑入阶段时传 true，滑入结束（animationend 或 280ms 兜底）后回调 onEnterSettled */
  readonly entering: boolean;
  readonly onEnterSettled: () => void;
  readonly className?: string;
  readonly children: ReactNode;
  readonly [dataAttribute: `data-${string}`]: string | undefined;
}

/**
 * 设置页宿主舞台（工作区功能区与登录页离线设置共用）：
 * 用户要求（2026-12-09）手机端进入设置 220ms 从右侧滑入、返回 165ms 向右滑出，期间底层原页面保持可见；
 * 动画规则见 workspace-app.css 的 [data-settings-overlay][data-settings-mobile="true"]，返回滑出由 SettingsPage 写入 data-settings-leaving 触发。
 * 非手机端退化为普通 main，不加任何定位、动画或背景改动。
 */
export function SettingsStage({ mobile, entering, onEnterSettled, className, children, ...dataAttributes }: SettingsStageProps) {
  useEffect(() => {
    if (!mobile || !entering) return;
    // 与基线 waitForMotionEnd fallbackMs=MOTION_ENTER_FALLBACK_MS（280ms）一致：减少动态效果或动画被跳过时兜底结束进入阶段。
    const timer = setTimeout(onEnterSettled, MOTION_ENTER_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [entering, mobile, onEnterSettled]);

  const handleAnimationEnd = (event: AnimationEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget || event.animationName !== "related-session-enter") return;
    if (entering) onEnterSettled();
  };

  return (
    <main
      {...dataAttributes}
      data-settings-overlay={mobile ? "true" : undefined}
      data-settings-mobile={mobile ? "true" : undefined}
      onAnimationEnd={mobile ? handleAnimationEnd : undefined}
      className={cn(className, mobile && "absolute inset-0")}
    >
      {mobile ? <RemoteBackgroundMirrorLayer /> : null}
      {children}
    </main>
  );
}
