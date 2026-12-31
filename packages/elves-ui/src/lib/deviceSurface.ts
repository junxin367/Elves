/**
 * 全站宿主平台与交互表面形态单一真源（UI-045 / 阶段 3.8）：
 * 用户要求（2026-12-30）：PC 端与手机端判定全站统一收敛于此，禁止其余模块/样式将静态 `(hover: none) and (pointer: coarse)` 等同于手机端。
 * 6 象限硬契约（断点 760px）：desktop-app 宽/窄均锁定 uiSurface="desktop"（仅窄窗切侧栏抽屉）；
 * android-app 与 mobile-web 横竖屏均锁定 uiSurface="mobile"；desktop-web 宽屏保持 desktop、<=760px 响应式切入 mobile。
 */

import { useEffect, useLayoutEffect, useState } from "react";

export const MOBILE_SURFACE_BREAKPOINT_PX = 760;

export type HostPlatform = "desktop-app" | "android-app" | "mobile-web" | "desktop-web";
export type UiSurface = "desktop" | "mobile";

export interface DeviceSurfaceInput {
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly viewportWidth?: number | null;
  readonly userAgent?: string;
  readonly platform?: string;
  readonly userAgentDataMobile?: boolean | null;
  readonly maxTouchPoints?: number;
  readonly coarseNoHover?: boolean;
}

export interface DeviceSurfaceSnapshot {
  readonly hostPlatform: HostPlatform;
  readonly uiSurface: UiSurface;
  readonly isDesktopClient: boolean;
  readonly isAndroidContainer: boolean;
  readonly isMobileOs: boolean;
  readonly isNarrowViewport: boolean;
  /** 仅用于移动竖屏主会话输入区滚动收放等触屏手势门控：桌面客户端、宽屏桌面与纯鼠标缩窄 PC 浏览器均为 false。 */
  readonly isTouchDevice: boolean;
  readonly useMobileBottomNav: boolean;
  readonly useSidebarDrawer: boolean;
  readonly viewportWidth: number | null;
}

export interface DeviceSurfaceDocumentLike {
  readonly documentElement?: { readonly dataset?: { hostPlatform?: string; uiSurface?: string } } | null;
}
interface NavigatorLike {
  readonly userAgent?: string;
  readonly platform?: string;
  readonly maxTouchPoints?: number;
  readonly userAgentData?: { readonly mobile?: boolean };
}
interface MediaQueryListLike {
  readonly matches: boolean;
  addEventListener?: (type: "change", listener: () => void) => void;
  removeEventListener?: (type: "change", listener: () => void) => void;
  addListener?: (listener: () => void) => void;
  removeListener?: (listener: () => void) => void;
}

const MOBILE_OS_UA_RE = /Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i;
const NARROW_VIEWPORT_QUERY = `(max-width: ${MOBILE_SURFACE_BREAKPOINT_PX}px)`;
const COARSE_NO_HOVER_QUERY = "(hover: none) and (pointer: coarse)";
const HOST_SURFACE_CHANGE_EVENT = "elves-host-surface-change";
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

function sameDeviceSurfaceSnapshot(a: DeviceSurfaceSnapshot, b: DeviceSurfaceSnapshot): boolean {
  return (
    a.hostPlatform === b.hostPlatform &&
    a.uiSurface === b.uiSurface &&
    a.isDesktopClient === b.isDesktopClient &&
    a.isAndroidContainer === b.isAndroidContainer &&
    a.isMobileOs === b.isMobileOs &&
    a.isNarrowViewport === b.isNarrowViewport &&
    a.isTouchDevice === b.isTouchDevice &&
    a.useMobileBottomNav === b.useMobileBottomNav &&
    a.useSidebarDrawer === b.useSidebarDrawer &&
    a.viewportWidth === b.viewportWidth
  );
}
function resolveWindowRecord(targetWin?: unknown): Record<string, unknown> | null {
  if (targetWin && typeof targetWin === "object") return targetWin as Record<string, unknown>;
  return typeof window !== "undefined" ? (window as unknown as Record<string, unknown>) : null;
}
function readWindowNavigator(targetWin?: unknown): NavigatorLike | undefined {
  const winNav = resolveWindowRecord(targetWin)?.navigator as NavigatorLike | undefined;
  return winNav ?? (typeof navigator !== "undefined" ? (navigator as NavigatorLike) : undefined);
}
function detectRuntimeAndroidContainer(nav: NavigatorLike | undefined, targetWin?: unknown): boolean {
  const g = typeof globalThis !== "undefined" ? (globalThis as Record<string, unknown>) : null;
  const win = resolveWindowRecord(targetWin);
  const androidBridge = (win?.ElvesAndroid ?? g?.ElvesAndroid) as { readonly postMessage?: unknown } | undefined;
  if (typeof androidBridge?.postMessage === "function" || Boolean(win?.__ELVES_ANDROID__ ?? g?.__ELVES_ANDROID__)) return true;
  const doc = (win?.document ?? (typeof document !== "undefined" ? document : null)) as {
    readonly documentElement?: { readonly dataset?: { readonly platform?: string } };
  } | null;
  return doc?.documentElement?.dataset?.platform === "android" || (typeof nav?.userAgent === "string" && /ElvesAndroid/i.test(nav.userAgent));
}
function detectRuntimeDesktopClient(targetWin?: unknown): boolean {
  const g = typeof globalThis !== "undefined" ? (globalThis as Record<string, unknown>) : null;
  const win = resolveWindowRecord(targetWin);
  const client = (win?.__ELVES_CLIENT__ ?? g?.__ELVES_CLIENT__) as { readonly open?: unknown; readonly openPreview?: unknown } | undefined;
  if (typeof client?.open === "function" || typeof client?.openPreview === "function") return true;
  const tauri = (win?.__TAURI__ ?? g?.__TAURI__) as { readonly core?: { readonly invoke?: unknown } } | undefined;
  return typeof tauri?.core?.invoke === "function";
}
function readRuntimeCoarseNoHover(targetWin?: unknown): boolean {
  const win = resolveWindowRecord(targetWin);
  const g = typeof globalThis !== "undefined" ? (globalThis as Record<string, unknown>) : null;
  const mm =
    typeof win?.matchMedia === "function"
      ? (win.matchMedia as (q: string) => MediaQueryListLike | null).bind(win)
      : typeof g?.matchMedia === "function"
        ? (g.matchMedia as (q: string) => MediaQueryListLike | null)
        : null;
  if (!mm) return false;
  try {
    return mm(COARSE_NO_HOVER_QUERY)?.matches === true;
  } catch {
    return false;
  }
}

/** 纯函数单源推导宿主平台与交互表面形态（不隐式读取任何全局 DOM/window 状态，供全仓协议与测试复用）。 */
export function resolveDeviceSurfaceSnapshot(input: DeviceSurfaceInput = {}): DeviceSurfaceSnapshot {
  const isAndroidContainer = input.isAndroidContainer === true;
  const isDesktopClient = !isAndroidContainer && input.isDesktopClient === true;
  const viewportWidth =
    typeof input.viewportWidth === "number" && Number.isFinite(input.viewportWidth) && input.viewportWidth > 0 ? Math.round(input.viewportWidth) : null;
  const isNarrowViewport = viewportWidth !== null && viewportWidth <= MOBILE_SURFACE_BREAKPOINT_PX;
  const coarseNoHover = input.coarseNoHover === true;
  const ua = typeof input.userAgent === "string" ? input.userAgent : "";
  const platform = typeof input.platform === "string" ? input.platform : "";
  const maxTouchPoints = typeof input.maxTouchPoints === "number" && Number.isFinite(input.maxTouchPoints) ? input.maxTouchPoints : 0;

  // 仅真实移动 OS（或 iPadOS Safari 桌面模式伪装 MacIntel + 多点触控 + 粗指针无悬停）判为移动 OS；桌面 OS 主机粗指针不视为移动 OS。
  const detectedMobileOs = input.userAgentDataMobile === true || MOBILE_OS_UA_RE.test(ua) || (platform === "MacIntel" && maxTouchPoints > 1 && coarseNoHover);

  const hostPlatform: HostPlatform = isAndroidContainer ? "android-app" : isDesktopClient ? "desktop-app" : detectedMobileOs ? "mobile-web" : "desktop-web";
  const isMobileOs = hostPlatform === "android-app" || hostPlatform === "mobile-web";
  const uiSurface: UiSurface = isMobileOs || (hostPlatform === "desktop-web" && isNarrowViewport) ? "mobile" : "desktop";
  const useMobileBottomNav = uiSurface === "mobile";
  const useSidebarDrawer = useMobileBottomNav || isNarrowViewport;
  const isTouchDevice = isMobileOs || (hostPlatform === "desktop-web" && isNarrowViewport && coarseNoHover);

  return Object.freeze({
    hostPlatform,
    uiSurface,
    isDesktopClient,
    isAndroidContainer,
    isMobileOs,
    isNarrowViewport,
    isTouchDevice,
    useMobileBottomNav,
    useSidebarDrawer,
    viewportWidth,
  });
}

/** 读取当前运行环境的宿主平台与交互表面形态快照（允许调用方按需覆盖宿主标识、视口宽度或目标窗口）。 */
export function readCurrentDeviceSurface(overrides: Partial<DeviceSurfaceInput> = {}, targetWin?: unknown): DeviceSurfaceSnapshot {
  const nav = readWindowNavigator(targetWin);
  const isAndroidContainer = typeof overrides.isAndroidContainer === "boolean" ? overrides.isAndroidContainer : detectRuntimeAndroidContainer(nav, targetWin);
  const isDesktopClient = isAndroidContainer
    ? false
    : typeof overrides.isDesktopClient === "boolean"
      ? overrides.isDesktopClient
      : detectRuntimeDesktopClient(targetWin);
  const winInnerWidth =
    targetWin && typeof targetWin === "object"
      ? (targetWin as { readonly innerWidth?: unknown }).innerWidth
      : typeof window !== "undefined"
        ? window.innerWidth
        : null;
  const viewportWidth =
    overrides.viewportWidth !== undefined
      ? overrides.viewportWidth
      : typeof winInnerWidth === "number" && Number.isFinite(winInnerWidth) && winInnerWidth > 0
        ? winInnerWidth
        : null;

  return resolveDeviceSurfaceSnapshot({
    isDesktopClient,
    isAndroidContainer,
    viewportWidth,
    userAgent: overrides.userAgent !== undefined ? overrides.userAgent : typeof nav?.userAgent === "string" ? nav.userAgent : "",
    platform: overrides.platform !== undefined ? overrides.platform : typeof nav?.platform === "string" ? nav.platform : "",
    userAgentDataMobile:
      overrides.userAgentDataMobile !== undefined
        ? overrides.userAgentDataMobile
        : typeof nav?.userAgentData?.mobile === "boolean"
          ? nav.userAgentData.mobile
          : null,
    maxTouchPoints: overrides.maxTouchPoints !== undefined ? overrides.maxTouchPoints : typeof nav?.maxTouchPoints === "number" ? nav.maxTouchPoints : 0,
    coarseNoHover: typeof overrides.coarseNoHover === "boolean" ? overrides.coarseNoHover : readRuntimeCoarseNoHover(targetWin),
  });
}

function hasScopedViewportOverride(overrides: Partial<DeviceSurfaceInput>): boolean {
  return typeof overrides.viewportWidth === "number" && Number.isFinite(overrides.viewportWidth) && overrides.viewportWidth > 0;
}

function readOrSyncDeviceSurface(overrides: Partial<DeviceSurfaceInput>): DeviceSurfaceSnapshot {
  return hasScopedViewportOverride(overrides) ? readCurrentDeviceSurface(overrides) : syncRootDeviceSurface(overrides);
}

/** 幂等同步 `:root`（document.documentElement）的 `data-host-platform` 与 `data-ui-surface`，仅在值实际变化时写入 DOM。 */
export function syncRootDeviceSurface(
  overrides: Partial<DeviceSurfaceInput> = {},
  doc: DeviceSurfaceDocumentLike | null = typeof document !== "undefined" ? document : null,
): DeviceSurfaceSnapshot {
  const snapshot = readCurrentDeviceSurface(overrides);
  const dataset = doc?.documentElement?.dataset;
  if (dataset) {
    if (dataset.hostPlatform !== snapshot.hostPlatform) dataset.hostPlatform = snapshot.hostPlatform;
    if (dataset.uiSurface !== snapshot.uiSurface) dataset.uiSurface = snapshot.uiSurface;
  }
  return snapshot;
}

/** 订阅视口尺寸、横竖屏切换与宿主变更，变化时幂等刷新 `:root`（局部受控 viewportWidth 仅隔离计算不污染全局 `:root`）并通知订阅者。 */
export function subscribeDeviceSurface(listener: (snapshot: DeviceSurfaceSnapshot) => void, overrides: Partial<DeviceSurfaceInput> = {}): () => void {
  if (typeof window === "undefined") return () => {};
  let last = readOrSyncDeviceSurface(overrides);
  const handleChange = () => {
    const next = readOrSyncDeviceSurface(overrides);
    if (!sameDeviceSurfaceSnapshot(last, next)) {
      last = next;
      listener(next);
    }
  };

  window.addEventListener("resize", handleChange, { passive: true });
  window.addEventListener("orientationchange", handleChange, { passive: true });
  window.addEventListener("pageshow", handleChange, { passive: true });
  window.addEventListener(HOST_SURFACE_CHANGE_EVENT, handleChange);

  const queries: MediaQueryListLike[] = [];
  if (typeof window.matchMedia === "function") {
    for (const query of [NARROW_VIEWPORT_QUERY, COARSE_NO_HOVER_QUERY]) {
      try {
        const mq = window.matchMedia(query) as MediaQueryListLike | null;
        if (mq) {
          queries.push(mq);
          if (typeof mq.addEventListener === "function") mq.addEventListener("change", handleChange);
          else mq.addListener?.(handleChange);
        }
      } catch {}
    }
  }

  return () => {
    window.removeEventListener("resize", handleChange);
    window.removeEventListener("orientationchange", handleChange);
    window.removeEventListener("pageshow", handleChange);
    window.removeEventListener(HOST_SURFACE_CHANGE_EVENT, handleChange);
    for (const mq of queries) {
      if (typeof mq.removeEventListener === "function") mq.removeEventListener("change", handleChange);
      else mq.removeListener?.(handleChange);
    }
  };
}

/** React 单一真源订阅 Hook：按原始覆盖字段稳定性去重，首帧绘制前幂等同步 `:root` 并在变化时触发最小更新。 */
export function useDeviceSurface(overrides: Partial<DeviceSurfaceInput> = {}): DeviceSurfaceSnapshot {
  const { isDesktopClient, isAndroidContainer, viewportWidth, userAgent, platform, userAgentDataMobile, maxTouchPoints, coarseNoHover } = overrides;
  const [snapshot, setSnapshot] = useState<DeviceSurfaceSnapshot>(() =>
    readCurrentDeviceSurface({ isDesktopClient, isAndroidContainer, viewportWidth, userAgent, platform, userAgentDataMobile, maxTouchPoints, coarseNoHover }),
  );

  useIsomorphicLayoutEffect(() => {
    const opts: Partial<DeviceSurfaceInput> = {
      isDesktopClient,
      isAndroidContainer,
      viewportWidth,
      userAgent,
      platform,
      userAgentDataMobile,
      maxTouchPoints,
      coarseNoHover,
    };
    const next = readOrSyncDeviceSurface(opts);
    setSnapshot(prev => (sameDeviceSurfaceSnapshot(prev, next) ? prev : next));
    return subscribeDeviceSurface(updated => setSnapshot(prev => (sameDeviceSurfaceSnapshot(prev, updated) ? prev : updated)), opts);
  }, [coarseNoHover, isAndroidContainer, isDesktopClient, maxTouchPoints, platform, userAgent, userAgentDataMobile, viewportWidth]);

  return snapshot;
}

export function isMobileUiSurface(overrides: Partial<DeviceSurfaceInput> = {}): boolean {
  return readCurrentDeviceSurface(overrides).uiSurface === "mobile";
}

export function isDesktopUiSurface(overrides: Partial<DeviceSurfaceInput> = {}): boolean {
  return readCurrentDeviceSurface(overrides).uiSurface === "desktop";
}
