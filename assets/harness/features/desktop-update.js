// PC 独立客户端主导航自动更新入口（紧位于左侧 52px 主导航「设置」按钮上方）：
// 用户要求（2026-12-07 / 2026-12-08）：
// - 全程无页面内更新弹窗，正常状态仅通过 36×36 按钮外观与 300ms 悬停 Tooltip 反馈，去除全部正常弹窗轻提示；
// - 顶部轻提示仅保留异常报错（noticeIsError=true 或触发动作抛错），不弹出“开始下载/校验/正在打开/已是最新”等正常信息；
// - 平时无更新隐藏，仅在发现新版本、下载中、校验中、已下载待安装、拉起安装或下载失败时显示；
// - 发现新版本 / 已下载就绪态以顶部居中紧凑版本号微胶囊角标呈现；
// - 下载进行中显示同半径圆环 + 中心 0~99 两位百分比数字，满 100% 校验态平滑切换为绿色满环轻脉冲与勾选；
// - 单一持久 20×20px SVG（外圆半径 r=10.2，视觉体量与下方设置齿轮齐平），所有状态切换 0px 尺寸变化、不重建 DOM；
// - 下载中左键点击不取消（防误触），且不弹出正常进度轻提示（悬停 Tooltip 与圆环实时展示进度）；已下载待安装再次点击直接打开本地安装包。

import { element } from "../ui/dom.js";
import { notice } from "../ui/notice.js";

export const UPDATE_RING_RADIUS = 10.2;
export const UPDATE_RING_CIRCUMFERENCE = 2 * Math.PI * UPDATE_RING_RADIUS;
export const UPDATE_TOOLTIP_DELAY_MS = 300;
const SVG_NS = "http://www.w3.org/2000/svg";

function createSvgElement(tag, attrs = {}) {
  const node = typeof document.createElementNS === "function"
    ? document.createElementNS(SVG_NS, tag)
    : document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    node.setAttribute(key, String(value));
  }
  return node;
}

export function formatBytesCompact(bytes) {
  const value = Number(bytes) || 0;
  if (value <= 0) return "0 B";
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatSpeedCompact(bytesPerSecond) {
  const speed = Number(bytesPerSecond) || 0;
  if (speed <= 0) return "";
  if (speed < 1024 * 1024) return `${Math.max(1, Math.round(speed / 1024))} KB/s`;
  return `${(speed / (1024 * 1024)).toFixed(1)} MB/s`;
}

export function shouldShowDesktopUpdateButton(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return false;
  const status = String(snapshot.status || "idle");
  if (["available", "downloading", "verifying", "ready", "launching"].includes(status)) {
    return true;
  }
  return status === "error" && Boolean(snapshot.visibleOnError);
}

function normalizeVersionNumber(version) {
  return version ? String(version).trim().replace(/^v/i, "") : "";
}

export function isSameVersionPatchUpdate(snapshot) {
  const currentVer = normalizeVersionNumber(snapshot?.currentVersion);
  const latestVer = normalizeVersionNumber(snapshot?.latestVersion);
  if (!currentVer || !latestVer || currentVer !== latestVer) return false;
  const currentBuild = Math.max(1, Math.trunc(Number(snapshot?.currentBuild) || 1));
  const latestBuild = Math.trunc(Number(snapshot?.latestBuild) || 1);
  return latestBuild > currentBuild;
}

export function formatDesktopUpdateVersionLabel(version, build) {
  const normalized = normalizeVersionNumber(version);
  if (!normalized) return "新版本";
  const buildNum = Math.trunc(Number(build) || 1);
  return buildNum > 1 ? `v${normalized} (build ${buildNum})` : `v${normalized}`;
}

export function formatDesktopUpdateBadge(snapshot) {
  // 用户要求支持 PC 端同版本热修更新：同版本号补丁在 36px 按钮顶部微胶囊（max-width: 46px）展示「补丁」，
  // 既避免超宽截断，又避免用户看到与当前版本相同的版本号误以为更新死循环。
  if (isSameVersionPatchUpdate(snapshot)) return "补丁";
  return normalizeVersionNumber(snapshot?.latestVersion);
}

export function formatDownloadProgressDetail(snapshot) {
  const pct = Math.max(0, Math.min(99, Math.round(Number(snapshot?.progressPercent) || 0)));
  const ver = snapshot?.latestVersion
    ? formatDesktopUpdateVersionLabel(snapshot.latestVersion, snapshot.latestBuild)
    : "新版本";
  const parts = [];
  if (Number(snapshot?.totalBytes) > 0) {
    parts.push(`${formatBytesCompact(snapshot.downloadedBytes)} / ${formatBytesCompact(snapshot.totalBytes)}`);
  }
  const speed = formatSpeedCompact(snapshot?.bytesPerSecond);
  if (speed) parts.push(speed);
  return parts.length
    ? `正在下载 ${ver}：${pct}%（${parts.join(" · ")}）`
    : `正在下载 ${ver}：${pct}%`;
}

export function formatDesktopUpdateTooltip(snapshot) {
  const status = String(snapshot?.status || "idle");
  const ver = snapshot?.latestVersion
    ? formatDesktopUpdateVersionLabel(snapshot.latestVersion, snapshot.latestBuild)
    : "新版本";
  const patch = isSameVersionPatchUpdate(snapshot);
  const size = Number(snapshot?.totalBytes) > 0 ? ` (${formatBytesCompact(snapshot.totalBytes)})` : "";
  switch (status) {
    case "available":
      return patch
        ? `发现补丁更新 ${ver}${size} · 点击下载更新`
        : `发现新版本 ${ver}${size} · 点击下载更新`;
    case "downloading":
      return formatDownloadProgressDetail(snapshot);
    case "verifying":
      return `正在校验 ${ver} 安装包完整性…`;
    case "ready":
      return patch
        ? `${ver} 补丁安装包已下载 · 点击直接安装`
        : `${ver} 安装包已下载 · 点击直接安装`;
    case "launching":
      return `正在打开 ${ver} 安装程序…`;
    case "error":
      return snapshot?.error
        ? `更新失败：${snapshot.error} · 点击重试`
        : "更新失败 · 点击重试";
    case "checking":
      return "正在检查新版本…";
    default:
      return snapshot?.currentVersion
        ? `Elves ${formatDesktopUpdateVersionLabel(snapshot.currentVersion, snapshot.currentBuild)}（已是最新）`
        : "检查更新";
  }
}

export function computeRingDashOffset(percent) {
  const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
  return UPDATE_RING_CIRCUMFERENCE * (1 - clamped / 100);
}

/**
 * 挂载 PC 独立客户端左侧主导航「设置」上方的自动更新按钮（仅 desktopHost 调用）。
 * 返回 dispose 函数，卸载主导航时完整清理 DOM、监听与 Tooltip 定时器。
 */
export function mountDesktopUpdateControl({
  container,
  beforeNode = null,
  bridge = globalThis.__ELVES_CLIENT__,
  onNotice = notice,
  targetWindow = globalThis.window,
} = {}) {
  if (!container || typeof bridge?.getUpdateState !== "function" || typeof bridge?.triggerUpdateAction !== "function") {
    return () => {};
  }

  let disposed = false;
  let current = { status: "idle", visibleOnError: false };
  let lastStateSeq = -1;
  let appliedCount = 0;
  let lastNoticeSeq = 0;
  let initializedSeq = false;
  let tooltipTimer = null;
  let tooltipNode = null;
  let pointerFocusing = false;

  // 单一持久 20×20px SVG 舞台，全状态共享同一圆心 (12, 12) 与半径 r=10.2，永不重建 DOM。
  const buttonNode = element("button", "main-navigation-button main-navigation-update");
  buttonNode.id = "desktop-update-button";
  buttonNode.type = "button";
  buttonNode.hidden = true;
  buttonNode.dataset.state = "idle";
  buttonNode.setAttribute("aria-label", "检查更新");

  const stage = element("span", "upd-icon-stage");
  stage.setAttribute("aria-hidden", "true");

  const svg = createSvgElement("svg", {
    class: "upd-icon-svg",
    viewBox: "0 0 24 24",
  });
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
  });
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

  const pctNode = element("span", "upd-glyph-pct", "0");
  stage.append(svg, pctNode);

  const badgeNode = element("span", "upd-ver-badge");
  badgeNode.setAttribute("aria-hidden", "true");

  const errDot = element("span", "upd-err-dot");
  errDot.setAttribute("aria-hidden", "true");

  buttonNode.append(stage, badgeNode, errDot);
  if (beforeNode && beforeNode.parentElement === container && typeof container.insertBefore === "function") {
    container.insertBefore(buttonNode, beforeNode);
  } else {
    container.prepend ? container.prepend(buttonNode) : container.append(buttonNode);
  }

  function hideTooltip() {
    clearTimeout(tooltipTimer);
    tooltipTimer = null;
    if (tooltipNode) {
      try { tooltipNode.hidePopover?.(); } catch {}
      tooltipNode.remove();
      tooltipNode = null;
    }
    buttonNode.removeAttribute("aria-describedby");
  }

  function positionTooltip() {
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

  function showTooltip() {
    clearTimeout(tooltipTimer);
    tooltipTimer = null;
    if (disposed || buttonNode.hidden || !buttonNode.isConnected) return;
    const text = formatDesktopUpdateTooltip(current);
    if (!text) return;
    if (!tooltipNode) {
      tooltipNode = element("div", "desktop-update-tooltip", text);
      tooltipNode.id = "desktop-update-tooltip";
      tooltipNode.setAttribute("role", "tooltip");
      if (typeof tooltipNode.showPopover === "function") {
        tooltipNode.setAttribute("popover", "manual");
      }
      document.body?.append(tooltipNode);
      try { tooltipNode.showPopover?.(); } catch {}
      buttonNode.setAttribute("aria-describedby", tooltipNode.id);
    } else if (tooltipNode.textContent !== text) {
      tooltipNode.textContent = text;
    }
    positionTooltip();
  }

  function scheduleTooltip(immediate = false) {
    if (disposed || buttonNode.hidden) return;
    clearTimeout(tooltipTimer);
    if (immediate) {
      showTooltip();
      return;
    }
    tooltipTimer = setTimeout(showTooltip, UPDATE_TOOLTIP_DELAY_MS);
  }

  function applySnapshot(snapshot, { emitNotice = true, initialFetch = false } = {}) {
    if (disposed || !snapshot || typeof snapshot !== "object") return;
    // 防初始异步拉取回写覆盖已先到达的实时事件，并按 stateSeq 屏蔽乱序旧帧。
    if (initialFetch && appliedCount > 0) return;
    const hasStateSeq = Number.isFinite(Number(snapshot.stateSeq));
    if (hasStateSeq) {
      const nextStateSeq = Number(snapshot.stateSeq);
      if (nextStateSeq < lastStateSeq) return;
      lastStateSeq = nextStateSeq;
    }
    appliedCount += 1;
    current = snapshot;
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

    const seq = Number(snapshot.noticeSeq) || 0;
    // 用户要求更新逻辑去除正常弹窗信息，仅保留异常弹窗：非错误 notice 一律静默忽略（兼顾旧桌面端兼容）。
    const shouldEmitErrorNotice = emitNotice && Boolean(snapshot.noticeMessage) && Boolean(snapshot.noticeIsError);
    if (!initializedSeq) {
      initializedSeq = true;
      lastNoticeSeq = seq;
      if (shouldEmitErrorNotice && seq > 0) {
        onNotice?.(snapshot.noticeMessage, true);
      }
      return;
    }
    if (seq > lastNoticeSeq) {
      lastNoticeSeq = seq;
      if (shouldEmitErrorNotice) {
        onNotice?.(snapshot.noticeMessage, true);
      }
    }
  }

  const onPointerEnter = event => {
    if (event?.pointerType === "touch") return;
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
    const status = String(current.status || "idle");
    if (status === "downloading") {
      // 用户要求更新逻辑去除正常弹窗信息：下载中左键点击仍不取消（防误触），不再弹顶部正常进度轻提示。
      return;
    }
    if (status === "verifying" || status === "launching" || status === "checking") {
      return;
    }
    try {
      const next = await bridge.triggerUpdateAction();
      if (next) applySnapshot(next, { emitNotice: true });
    } catch (error) {
      onNotice?.(error?.message || "更新操作失败，请稍后重试", true);
    }
  };

  const onUpdateEvent = event => {
    if (event?.detail) applySnapshot(event.detail, { emitNotice: true });
  };

  buttonNode.addEventListener("pointerenter", onPointerEnter);
  buttonNode.addEventListener("pointerleave", onPointerLeave);
  buttonNode.addEventListener("pointerdown", onPointerDown);
  buttonNode.addEventListener("pointerup", onPointerUp);
  buttonNode.addEventListener("focus", onFocus);
  buttonNode.addEventListener("blur", onBlur);
  buttonNode.addEventListener("click", onClick);
  targetWindow?.addEventListener?.("elves:desktop-update", onUpdateEvent);
  targetWindow?.addEventListener?.("blur", onWindowBlur);
  targetWindow?.addEventListener?.("resize", onWindowResize);

  // 初始化拉取原生端当前更新状态（不重复播报刷新前已展示过的旧 notice，且不覆盖已先到的实时事件）。
  Promise.resolve(bridge.getUpdateState())
    .then(initial => {
      if (!disposed && initial) applySnapshot(initial, { emitNotice: false, initialFetch: true });
    })
    .catch(() => {});

  return () => {
    disposed = true;
    hideTooltip();
    buttonNode.removeEventListener("pointerenter", onPointerEnter);
    buttonNode.removeEventListener("pointerleave", onPointerLeave);
    buttonNode.removeEventListener("pointerdown", onPointerDown);
    buttonNode.removeEventListener("pointerup", onPointerUp);
    buttonNode.removeEventListener("focus", onFocus);
    buttonNode.removeEventListener("blur", onBlur);
    buttonNode.removeEventListener("click", onClick);
    targetWindow?.removeEventListener?.("elves:desktop-update", onUpdateEvent);
    targetWindow?.removeEventListener?.("blur", onWindowBlur);
    targetWindow?.removeEventListener?.("resize", onWindowResize);
    buttonNode.remove();
  };
}
