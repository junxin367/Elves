// PC 独立客户端主导航自动更新入口（紧位于左侧 52px 主导航「设置」按钮上方）：
// 用户要求（2026-12-07 / 2026-12-08）：
// - 全程无页面内更新弹窗，正常状态仅通过 36×36 按钮外观与 300ms 悬停 Tooltip 反馈，去除全部正常弹窗轻提示；
// - 顶部轻提示仅保留异常报错（noticeIsError=true 或触发动作抛错），不弹出“开始下载/校验/正在打开/已是最新”等正常信息；
// - 平时无更新隐藏，仅在发现新版本、下载中、校验中、已下载待安装、拉起安装或下载失败时显示；
// - 发现新版本 / 已下载就绪态以顶部居中紧凑版本号微胶囊角标呈现；
// - 下载进行中显示同半径圆环 + 中心 0~99 两位百分比数字，满 100% 校验态平滑切换为绿色满环轻脉冲与勾选；
// - 单一持久 20×20px SVG（外圆半径 r=10.2，视觉体量与下方设置齿轮齐平），所有状态切换 0px 尺寸变化、不重建 DOM；
// - 下载中左键点击不取消（防误触），且不弹出正常进度轻提示（悬停 Tooltip 与圆环实时展示进度）；已下载待安装再次点击直接打开本地安装包。

import {
  HOVER_INTENT_DELAY_MS,
  isScrollHoverSuppressed,
  subscribeScrollHoverSuppression,
} from "../../../../../packages/elves-ui/src/primitives/hoverIntentGate";
import { formatByteSize } from "../../../../../assets/harness/format.js";

export type DesktopUpdateStatus = "idle" | "checking" | "available" | "downloading" | "verifying" | "ready" | "launching" | "error";

export interface DesktopUpdateSnapshot {
  readonly status?: DesktopUpdateStatus | string;
  readonly currentVersion?: string;
  readonly currentBuild?: number;
  readonly latestVersion?: string;
  readonly latestBuild?: number;
  readonly progressPercent?: number;
  readonly downloadedBytes?: number;
  readonly totalBytes?: number;
  readonly bytesPerSecond?: number;
  readonly error?: string;
  readonly visibleOnError?: boolean;
  readonly stateSeq?: number;
  readonly noticeSeq?: number;
  readonly noticeMessage?: string;
  readonly noticeIsError?: boolean;
}

export interface DesktopUpdateBridge {
  getUpdateState?: () => DesktopUpdateSnapshot | Promise<DesktopUpdateSnapshot | null> | null;
  triggerUpdateAction?: () => DesktopUpdateSnapshot | Promise<DesktopUpdateSnapshot | null> | null;
  getState?: () => DesktopUpdateSnapshot | Promise<DesktopUpdateSnapshot | null> | null;
  triggerAction?: () => DesktopUpdateSnapshot | Promise<DesktopUpdateSnapshot | null> | null;
  subscribe?: (listener: (snapshot: DesktopUpdateSnapshot) => void) => () => void;
}

export interface DesktopUpdateControllerOptions {
  readonly bridge?: DesktopUpdateBridge | null;
  readonly onSnapshot?: ((snapshot: DesktopUpdateSnapshot) => void) | null;
  readonly onNotice?: ((message: string, isError?: boolean) => void) | null;
  readonly targetWindow?: Pick<Window, "addEventListener" | "removeEventListener"> | null;
}

export interface DesktopUpdateController {
  readonly getSnapshot: () => DesktopUpdateSnapshot;
  readonly applySnapshot: (
    snapshot: DesktopUpdateSnapshot | null | undefined,
    options?: { readonly emitNotice?: boolean; readonly initialFetch?: boolean },
  ) => boolean;
  readonly triggerAction: () => Promise<DesktopUpdateSnapshot | null>;
  readonly dispose: () => void;
}

export interface MountDesktopUpdateControlOptions {
  container?: HTMLElement | null;
  beforeNode?: Node | null;
  bridge?: DesktopUpdateBridge | null;
  onNotice?: ((message: string, isError?: boolean) => void) | null;
  targetWindow?: Window | null;
}

export const UPDATE_RING_RADIUS = 10.2;
export const UPDATE_RING_CIRCUMFERENCE = 2 * Math.PI * UPDATE_RING_RADIUS;
export const UPDATE_TOOLTIP_DELAY_MS = HOVER_INTENT_DELAY_MS;
const SVG_NS = "http://www.w3.org/2000/svg";
const DESKTOP_BYTE_FORMAT = { units: ["B", "KB", "MB"], kiloDecimals: 1 } as const;
const VISIBLE_UPDATE_STATUSES = new Set<string>(["available", "downloading", "verifying", "ready", "launching"]);

function createSvgElement(tag: string, attrs: Record<string, string> = {}): Element {
  const node = typeof document.createElementNS === "function" ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    node.setAttribute(key, String(value));
  }
  return node;
}

function createHtmlElement<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function normalizeVersionNumber(version: string | null | undefined): string {
  return version ? String(version).trim().replace(/^v/i, "") : "";
}

export function formatSpeedCompact(bytesPerSecond: number | null | undefined): string {
  const speed = Number(bytesPerSecond) || 0;
  if (speed <= 0) return "";
  if (speed < 1024 * 1024) return `${Math.max(1, Math.round(speed / 1024))} KB/s`;
  return `${(speed / (1024 * 1024)).toFixed(1)} MB/s`;
}

export function shouldShowDesktopUpdateButton(snapshot: DesktopUpdateSnapshot | null | undefined): boolean {
  if (!snapshot || typeof snapshot !== "object") return false;
  const status = String(snapshot.status || "idle");
  if (VISIBLE_UPDATE_STATUSES.has(status)) return true;
  return status === "error" && Boolean(snapshot.visibleOnError);
}

/**
 * 判定桌面端自动更新角标/入口是否应显示于设置按钮正上方 8px：
 * - 仅 `platform === "desktop"` 且非独立会话窗口时允许展示；
 * - Web / PWA / Android 一律不展示；
 * - 平时无更新（`idle` / `checking`）隐藏，仅发现新版本、下载中、校验中、已下载待安装、拉起安装或显式错误可见态展示。
 */
export function shouldShowDesktopUpdateBadge(
  platform: "desktop" | "web" | "pwa" | "android",
  snapshot: DesktopUpdateSnapshot | null | undefined,
  options: { readonly isSessionWindow?: boolean } = {},
): boolean {
  if (platform !== "desktop" || options.isSessionWindow === true) return false;
  return shouldShowDesktopUpdateButton(snapshot);
}

export function isSameVersionPatchUpdate(snapshot: DesktopUpdateSnapshot | null | undefined): boolean {
  const currentVer = normalizeVersionNumber(snapshot?.currentVersion);
  const latestVer = normalizeVersionNumber(snapshot?.latestVersion);
  if (!currentVer || !latestVer || currentVer !== latestVer) return false;
  const currentBuild = Math.max(1, Math.trunc(Number(snapshot?.currentBuild) || 1));
  const latestBuild = Math.trunc(Number(snapshot?.latestBuild) || 1);
  return latestBuild > currentBuild;
}

export function formatDesktopUpdateVersionLabel(version: string | null | undefined, build?: number): string {
  const normalized = normalizeVersionNumber(version);
  if (!normalized) return "新版本";
  const buildNum = Math.trunc(Number(build) || 1);
  return buildNum > 1 ? `v${normalized} (build ${buildNum})` : `v${normalized}`;
}

export function formatDesktopUpdateBadge(snapshot: DesktopUpdateSnapshot | null | undefined): string {
  // 用户要求支持 PC 端同版本热修更新：同版本号补丁在 36px 按钮顶部微胶囊（max-width: 46px）展示「补丁」，
  // 既避免超宽截断，又避免用户看到与当前版本相同的版本号误以为更新死循环。
  if (isSameVersionPatchUpdate(snapshot)) return "补丁";
  return normalizeVersionNumber(snapshot?.latestVersion);
}

export const formatDesktopUpdateBadgeText = formatDesktopUpdateBadge;

/** 下载中圆环中心显示两位百分比（0~99，满 100% 切入校验勾选态避免三位数拥挤）。 */
export function clampUpdateDownloadPercent(progressPercent: number | null | undefined): number {
  const numeric = Number(progressPercent);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.min(99, Math.round(numeric));
}

export function formatDownloadProgressDetail(snapshot: DesktopUpdateSnapshot | null | undefined): string {
  const pct = clampUpdateDownloadPercent(snapshot?.progressPercent);
  const ver = snapshot?.latestVersion ? formatDesktopUpdateVersionLabel(snapshot.latestVersion, snapshot.latestBuild) : "新版本";
  const parts: string[] = [];
  if (Number(snapshot?.totalBytes) > 0) {
    parts.push(`${formatByteSize(snapshot?.downloadedBytes, DESKTOP_BYTE_FORMAT)} / ${formatByteSize(snapshot?.totalBytes, DESKTOP_BYTE_FORMAT)}`);
  }
  const speed = formatSpeedCompact(snapshot?.bytesPerSecond);
  if (speed) parts.push(speed);
  return parts.length ? `正在下载 ${ver}：${pct}%（${parts.join(" · ")}）` : `正在下载 ${ver}：${pct}%`;
}

export function formatDesktopUpdateTooltip(snapshot: DesktopUpdateSnapshot | null | undefined): string {
  const status = String(snapshot?.status || "idle");
  const ver = snapshot?.latestVersion ? formatDesktopUpdateVersionLabel(snapshot.latestVersion, snapshot.latestBuild) : "新版本";
  const patch = isSameVersionPatchUpdate(snapshot);
  const size = Number(snapshot?.totalBytes) > 0 ? ` (${formatByteSize(snapshot?.totalBytes, DESKTOP_BYTE_FORMAT)})` : "";
  switch (status) {
    case "available":
      return patch ? `发现补丁更新 ${ver}${size} · 点击下载更新` : `发现新版本 ${ver}${size} · 点击下载更新`;
    case "downloading":
      return formatDownloadProgressDetail(snapshot);
    case "verifying":
      return `正在校验 ${ver} 安装包完整性…`;
    case "ready":
      return patch ? `${ver} 补丁安装包已下载 · 点击直接安装` : `${ver} 安装包已下载 · 点击直接安装`;
    case "launching":
      return `正在打开 ${ver} 安装程序…`;
    case "error":
      return snapshot?.error ? `更新失败：${snapshot.error} · 点击重试` : "更新失败 · 点击重试";
    case "checking":
      return "正在检查新版本…";
    default:
      return snapshot?.currentVersion ? `Elves ${formatDesktopUpdateVersionLabel(snapshot.currentVersion, snapshot.currentBuild)}（已是最新）` : "检查更新";
  }
}

export const formatDesktopUpdateTooltipText = formatDesktopUpdateTooltip;

export function computeRingDashOffset(percent: number | null | undefined): number {
  const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
  return UPDATE_RING_CIRCUMFERENCE * (1 - clamped / 100);
}

// 按 6072e9be6 恢复（LP-0593）：旧位置 assets/harness/features/desktop-update.js:354-361
// 用户要求更新逻辑去除正常弹窗信息：下载中左键点击仍不取消（防误触），不再弹顶部正常进度轻提示；
// checking / verifying / launching 态同样禁止重复触发更新动作。（LP-0593 按 6072e9be6 恢复）
export function canTriggerDesktopUpdateAction(snapshot: DesktopUpdateSnapshot | null | undefined): boolean {
  const status = String(snapshot?.status || "idle");
  return status !== "downloading" && status !== "verifying" && status !== "launching" && status !== "checking";
}

// 按 6072e9be6 恢复（LP-0593）：旧位置 assets/harness/features/desktop-update.js:262-311,352-391
// 唯一真源桌面更新状态机：防初始异步拉取回写覆盖已先到达的实时事件、按 stateSeq 屏蔽乱序旧帧、
// 统一拦截 checking/downloading/verifying/launching 态点击、triggerAction 返回快照经 applySnapshot 同步错误通知。
export function createDesktopUpdateController({
  bridge = null,
  onSnapshot = null,
  onNotice = null,
  targetWindow = null,
}: DesktopUpdateControllerOptions = {}): DesktopUpdateController {
  let disposed = false;
  let current: DesktopUpdateSnapshot = { status: "idle", visibleOnError: false };
  let lastStateSeq = -1;
  let appliedCount = 0;
  let lastNoticeSeq = 0;
  let initializedSeq = false;

  const getStateFn = bridge?.getState ?? bridge?.getUpdateState;
  const triggerActionFn = bridge?.triggerAction ?? bridge?.triggerUpdateAction;

  const applySnapshot = (
    snapshot: DesktopUpdateSnapshot | null | undefined,
    { emitNotice = true, initialFetch = false }: { readonly emitNotice?: boolean; readonly initialFetch?: boolean } = {},
  ): boolean => {
    if (disposed || !snapshot || typeof snapshot !== "object") return false;
    // 防初始异步拉取回写覆盖已先到达的实时事件，并按 stateSeq 屏蔽乱序旧帧。（LP-0593 按 6072e9be6 恢复）
    if (initialFetch && appliedCount > 0) return false;
    const rawStateSeq = snapshot.stateSeq;
    const hasStateSeq = rawStateSeq !== null && rawStateSeq !== undefined && Number.isFinite(Number(rawStateSeq));
    if (hasStateSeq) {
      const nextStateSeq = Number(rawStateSeq);
      if (nextStateSeq < lastStateSeq) return false;
      lastStateSeq = nextStateSeq;
    }
    appliedCount += 1;
    current = snapshot;
    onSnapshot?.(snapshot);

    const seq = Number(snapshot.noticeSeq) || 0;
    // 用户要求更新逻辑去除正常弹窗信息，仅保留异常弹窗：非错误 notice 一律静默忽略（兼顾旧桌面端兼容）。（LP-0593 按 6072e9be6 恢复）
    const shouldEmitErrorNotice = emitNotice && Boolean(snapshot.noticeMessage) && Boolean(snapshot.noticeIsError);
    if (!initializedSeq) {
      initializedSeq = true;
      lastNoticeSeq = seq;
      if (shouldEmitErrorNotice && seq > 0 && snapshot.noticeMessage) {
        onNotice?.(snapshot.noticeMessage, true);
      }
      return true;
    }
    if (seq > lastNoticeSeq) {
      lastNoticeSeq = seq;
      if (shouldEmitErrorNotice && snapshot.noticeMessage) {
        onNotice?.(snapshot.noticeMessage, true);
      }
    }
    return true;
  };

  const triggerAction = async (): Promise<DesktopUpdateSnapshot | null> => {
    if (disposed || !canTriggerDesktopUpdateAction(current) || typeof triggerActionFn !== "function") {
      return null;
    }
    try {
      const next = await triggerActionFn();
      if (next) applySnapshot(next, { emitNotice: true });
      return next ?? null;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error || "更新操作失败，请稍后重试");
      onNotice?.(msg || "更新操作失败，请稍后重试", true);
      return null;
    }
  };

  const onUpdateEvent = (event: Event) => {
    const detail = (event as CustomEvent<DesktopUpdateSnapshot>)?.detail;
    if (detail) applySnapshot(detail, { emitNotice: true });
  };

  const unsubBridge = typeof bridge?.subscribe === "function" ? bridge.subscribe(snap => applySnapshot(snap, { emitNotice: true })) : null;
  targetWindow?.addEventListener?.("elves:desktop-update", onUpdateEvent);

  // 初始化拉取原生端当前更新状态（不重复播报刷新前已展示过的旧 notice，且不覆盖已先到的实时事件）。
  if (typeof getStateFn === "function") {
    Promise.resolve(getStateFn())
      .then(initial => {
        if (!disposed && initial) applySnapshot(initial, { emitNotice: false, initialFetch: true });
      })
      .catch(() => {});
  }

  return {
    getSnapshot: () => current,
    applySnapshot,
    triggerAction,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      unsubBridge?.();
      targetWindow?.removeEventListener?.("elves:desktop-update", onUpdateEvent);
    },
  };
}

/**
 * 挂载 PC 独立客户端左侧主导航「设置」上方的自动更新按钮（严格保持单一持久 20×20px SVG 零重建契约）。
 * 返回 dispose 函数，卸载主导航时完整清理 DOM、监听与 Tooltip 定时器。
 */
export function mountDesktopUpdateControl({
  container,
  beforeNode = null,
  bridge = (globalThis as { __ELVES_CLIENT__?: DesktopUpdateBridge }).__ELVES_CLIENT__ ?? null,
  onNotice = null,
  targetWindow = typeof window !== "undefined" ? window : null,
}: MountDesktopUpdateControlOptions = {}): () => void {
  const getStateFn = bridge?.getState ?? bridge?.getUpdateState;
  const triggerActionFn = bridge?.triggerAction ?? bridge?.triggerUpdateAction;
  if (!container || typeof getStateFn !== "function" || typeof triggerActionFn !== "function") {
    return () => {};
  }

  let disposed = false;
  let tooltipTimer: ReturnType<typeof setTimeout> | null = null;
  let tooltipNode: HTMLElement | null = null;
  let pointerFocusing = false;

  // 单一持久 20×20px SVG 舞台，全状态共享同一圆心 (12, 12) 与半径 r=10.2，永不重建 DOM。
  const buttonNode = createHtmlElement("button", "main-navigation-button main-navigation-update");
  buttonNode.id = "desktop-update-button";
  buttonNode.type = "button";
  buttonNode.hidden = true;
  buttonNode.dataset.state = "idle";
  buttonNode.setAttribute("aria-label", "检查更新");

  const stage = createHtmlElement("span", "upd-icon-stage");
  stage.setAttribute("aria-hidden", "true");

  const svg = createSvgElement("svg", { class: "upd-icon-svg", viewBox: "0 0 24 24" });
  const ringBase = createSvgElement("circle", {
    class: "upd-ring-base",
    cx: "12",
    cy: "12",
    r: String(UPDATE_RING_RADIUS),
  });
  const orientGroup = createSvgElement("g", { transform: "rotate(-90 12 12)" });
  const spinnerGroup = createSvgElement("g", { class: "upd-ring-spinner" });
  const ringArc = createSvgElement("circle", {
    class: "upd-ring-arc",
    cx: "12",
    cy: "12",
    r: String(UPDATE_RING_RADIUS),
  }) as unknown as HTMLElement;
  ringArc.style.strokeDashoffset = UPDATE_RING_CIRCUMFERENCE.toFixed(2);
  spinnerGroup.append(ringArc);
  orientGroup.append(spinnerGroup);

  const arrowGroup = createSvgElement("g", { class: "upd-glyph upd-glyph--arrow" });
  arrowGroup.append(createSvgElement("path", { d: "M12 7.6v8.8m-3.6-3.6L12 16.4l3.6-3.6" }));

  const checkGroup = createSvgElement("g", { class: "upd-glyph upd-glyph--check" });
  checkGroup.append(createSvgElement("path", { d: "m8.4 12.3 2.5 2.5 4.8-5.3" }));

  const errorGroup = createSvgElement("g", { class: "upd-glyph upd-glyph--error" });
  errorGroup.append(
    createSvgElement("path", { d: "M12 7.8v5.2" }),
    createSvgElement("circle", { cx: "12", cy: "16.1", r: "0.9", fill: "currentColor", stroke: "none" }),
  );

  svg.append(ringBase, orientGroup, arrowGroup, checkGroup, errorGroup);

  const pctNode = createHtmlElement("span", "upd-glyph-pct", "0");
  stage.append(svg, pctNode);

  const badgeNode = createHtmlElement("span", "upd-ver-badge");
  badgeNode.setAttribute("aria-hidden", "true");

  const errDot = createHtmlElement("span", "upd-err-dot");
  errDot.setAttribute("aria-hidden", "true");

  buttonNode.append(stage, badgeNode, errDot);
  if (beforeNode && beforeNode.parentElement === container && typeof container.insertBefore === "function") {
    container.insertBefore(buttonNode, beforeNode);
  } else if (typeof container.prepend === "function") {
    container.prepend(buttonNode);
  } else {
    container.append(buttonNode);
  }

  function hideTooltip(): void {
    if (tooltipTimer != null) {
      clearTimeout(tooltipTimer);
      tooltipTimer = null;
    }
    if (tooltipNode) {
      try {
        (tooltipNode as HTMLElement & { hidePopover?: () => void }).hidePopover?.();
      } catch {}
      tooltipNode.remove();
      tooltipNode = null;
    }
    buttonNode.removeAttribute("aria-describedby");
  }

  function positionTooltip(): void {
    if (!tooltipNode || buttonNode.hidden || typeof buttonNode.getBoundingClientRect !== "function") return;
    const anchor = buttonNode.getBoundingClientRect();
    const box = tooltipNode.getBoundingClientRect();
    const viewW = targetWindow?.innerWidth || 1024;
    const viewH = targetWindow?.innerHeight || 768;
    const left = Math.min(anchor.right + 10, Math.max(8, viewW - box.width - 8));
    const top = Math.max(8, Math.min(anchor.top + anchor.height / 2 - box.height / 2, viewH - box.height - 8));
    tooltipNode.style.left = `${Math.round(left)}px`;
    tooltipNode.style.top = `${Math.round(top)}px`;
  }

  const controller = createDesktopUpdateController({
    bridge,
    onNotice,
    targetWindow,
    onSnapshot: snapshot => {
      const visible = shouldShowDesktopUpdateButton(snapshot);
      const status = String(snapshot.status || "idle");
      const pct = Math.max(0, Math.min(100, Math.round(Number(snapshot.progressPercent) || 0)));

      buttonNode.hidden = !visible;
      buttonNode.dataset.state = status;
      ringArc.style.strokeDashoffset = computeRingDashOffset(pct).toFixed(2);
      // 下载中在 20px 圆环中心显示 0~99 两位数字；100% 校验态由 CSS 平滑切为绿色满环 + 勾选避免三位数拥挤。
      pctNode.textContent = String(Math.min(99, pct));
      badgeNode.textContent = formatDesktopUpdateBadge(snapshot);

      const tip = formatDesktopUpdateTooltip(snapshot);
      buttonNode.setAttribute("aria-label", tip);
      if (!visible) {
        hideTooltip();
      } else if (tooltipNode) {
        tooltipNode.textContent = tip;
        positionTooltip();
      }
    },
  });

  function showTooltip(): void {
    if (tooltipTimer != null) {
      clearTimeout(tooltipTimer);
      tooltipTimer = null;
    }
    if (disposed || buttonNode.hidden || !buttonNode.isConnected) return;
    const text = formatDesktopUpdateTooltip(controller.getSnapshot());
    if (!text) return;
    if (!tooltipNode) {
      tooltipNode = createHtmlElement("div", "desktop-update-tooltip", text);
      tooltipNode.id = "desktop-update-tooltip";
      tooltipNode.setAttribute("role", "tooltip");
      const popNode = tooltipNode as HTMLElement & { showPopover?: () => void };
      if (typeof popNode.showPopover === "function") {
        tooltipNode.setAttribute("popover", "manual");
      }
      document.body?.append(tooltipNode);
      try {
        popNode.showPopover?.();
      } catch {}
      buttonNode.setAttribute("aria-describedby", tooltipNode.id);
    } else if (tooltipNode.textContent !== text) {
      tooltipNode.textContent = text;
    }
    positionTooltip();
  }

  function scheduleTooltip(immediate = false): void {
    if (disposed || buttonNode.hidden) return;
    if (!immediate && isScrollHoverSuppressed()) return;
    if (tooltipTimer != null) clearTimeout(tooltipTimer);
    if (immediate) {
      showTooltip();
      return;
    }
    tooltipTimer = setTimeout(() => {
      if (isScrollHoverSuppressed()) return;
      showTooltip();
    }, UPDATE_TOOLTIP_DELAY_MS);
  }

  const onPointerEnter = (event: Event) => {
    if ((event as PointerEvent)?.pointerType === "touch" || isScrollHoverSuppressed()) return;
    scheduleTooltip(false);
  };
  const onPointerDown = () => {
    pointerFocusing = true;
    hideTooltip();
  };
  const onPointerUp = () => {
    pointerFocusing = false;
  };
  const onPointerLeave = () => {
    pointerFocusing = false;
    hideTooltip();
  };
  const onFocus = () => {
    // 仅键盘聚焦时立即展示 Tooltip，杜绝鼠标 pointerdown→focus→click 瞬闪；兼容浏览器 :focus-visible 与全局 inputModality。
    if (pointerFocusing) return;
    const modality = document.documentElement?.dataset?.inputModality;
    if (modality === "pointer") return;
    if (modality !== "keyboard") {
      try {
        if (typeof buttonNode.matches === "function" && !buttonNode.matches(":focus-visible")) return;
      } catch {}
    }
    scheduleTooltip(true);
  };
  const onBlur = () => {
    pointerFocusing = false;
    hideTooltip();
  };
  const onWindowBlur = () => {
    pointerFocusing = false;
    hideTooltip();
  };
  const onWindowResize = () => {
    if (tooltipNode) positionTooltip();
  };

  const onClick = async () => {
    hideTooltip();
    await controller.triggerAction();
  };

  buttonNode.addEventListener("pointerenter", onPointerEnter);
  buttonNode.addEventListener("pointerleave", onPointerLeave);
  buttonNode.addEventListener("pointerdown", onPointerDown);
  buttonNode.addEventListener("pointerup", onPointerUp);
  buttonNode.addEventListener("focus", onFocus);
  buttonNode.addEventListener("blur", onBlur);
  buttonNode.addEventListener("click", onClick);
  targetWindow?.addEventListener?.("blur", onWindowBlur);
  targetWindow?.addEventListener?.("resize", onWindowResize);
  const unsubScrollSuppression = subscribeScrollHoverSuppression(suppressed => {
    if (suppressed && document.documentElement?.dataset?.inputModality !== "keyboard") {
      hideTooltip();
    }
  });

  return () => {
    disposed = true;
    unsubScrollSuppression();
    controller.dispose();
    hideTooltip();
    buttonNode.removeEventListener("pointerenter", onPointerEnter);
    buttonNode.removeEventListener("pointerleave", onPointerLeave);
    buttonNode.removeEventListener("pointerdown", onPointerDown);
    buttonNode.removeEventListener("pointerup", onPointerUp);
    buttonNode.removeEventListener("focus", onFocus);
    buttonNode.removeEventListener("blur", onBlur);
    buttonNode.removeEventListener("click", onClick);
    targetWindow?.removeEventListener?.("blur", onWindowBlur);
    targetWindow?.removeEventListener?.("resize", onWindowResize);
    buttonNode.remove();
  };
}
