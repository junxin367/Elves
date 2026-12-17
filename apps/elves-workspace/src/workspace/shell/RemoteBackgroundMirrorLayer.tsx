import { cn } from "@elves/ui";
import { type CSSProperties, useEffect, useState } from "react";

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

export interface RemoteBackgroundMirrorLayerProps {
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly dataSlot?: string;
  readonly dataSettingsOverlayBackground?: "true";
}

/**
 * 移动端不透明独立叠层（手机设置覆盖层、窄屏侧栏抽屉、手机全屏阅读器）共用的背景镜像层：
 * 仅观察顶层 #remote-background 的 src / style / hidden 属性并在独立层叠上下文（isolation: isolate）内绘制同一底图，
 * 宿主保留不透明 var(--bg) 阻隔底层文字透出；桌面端非叠层容器直接透出顶层 #remote-background，不挂载本组件。
 */
export function RemoteBackgroundMirrorLayer({ className, style, dataSlot, dataSettingsOverlayBackground }: RemoteBackgroundMirrorLayerProps) {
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
      data-remote-background-mirror="true"
      data-slot={dataSlot}
      data-settings-overlay-background={dataSettingsOverlayBackground}
      className={cn("pointer-events-none absolute inset-0 z-[-1] h-full w-full select-none object-center", className)}
      style={{ ...style, opacity: mirror.opacity, objectFit: mirror.fit as CSSProperties["objectFit"] }}
    />
  );
}
