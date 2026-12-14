// PC 左右推栏零逐帧重排纯 GPU 合成层原语（OPT-013 方案 A，归属 ui 层，零 core/features 依赖）。
// 供 root 层 session-tools/reader-layout.js 与 features 层 features/shell.js 共同复用：
// 1. classifyPushTransition / planWorkspacePushTransition：精确模拟 PC 端三列布局与主会话居中公式（含 52px 主导航 viewportWidth 偏差），基于容器与 CSS 变量自动分流未缩窄路径 A1（gpu-shift）与缩窄路径 A2（single-reflow-slide）；
// 2. applyConversationGpuShift / clearConversationGpuShift：绝不给 .conversation 外壳自身挂载 transform（避免顶栏裂边、滚动条飞出及污染 position: fixed），
//    改为仅通过状态类与 CSS 变量驱动居中正文与输入子块纯 GPU 平移，并按递增所有权令牌隔离左右并发推栏释放权；
// 3. createRafCoalescer：将分隔线指针拖拽连续 pointermove 合并为单帧一次写入，松手/键盘/双击立即 flush 收敛。

import { readCssPx } from "./dom.js";
import { MOTION_ENTER_MS, nowMs } from "./motion.js";

const DEFAULT_MOTION_ENTER_MS = Number.isFinite(Number(MOTION_ENTER_MS)) ? Number(MOTION_ENTER_MS) : 220;

const WIDTH_CHANGE_EPSILON = 0.5;
const SHIFT_EPSILON = 0.5;

let nextShiftToken = 1;
const activeShiftStates = typeof WeakMap === "function" ? new WeakMap() : new Map();

function toNonNegativeNumber(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

function roundPx(value) {
  return Math.round(value * 100) / 100;
}

function parseDurationMs(durationMs) {
  if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0) {
    return durationMs;
  }
  const raw = String(durationMs ?? "").trim();
  const parsed = Number.parseFloat(raw);
  if (Number.isFinite(parsed) && parsed >= 0) {
    return /ms$/i.test(raw) || !/s$/i.test(raw) ? parsed : parsed * 1000;
  }
  return DEFAULT_MOTION_ENTER_MS;
}

function computeContentLayout({ hostWidth, viewportWidth, sidebarOpen, readerOpen, sidebarWidth, readerWidth, maxContentWidth, minEdgePadding }) {
  const sidebarW = sidebarOpen ? sidebarWidth : 0;
  const readerW = readerOpen ? readerWidth : 0;
  const mainCol = Math.max(0, hostWidth - sidebarW - readerW);
  const effWidth = Math.min(maxContentWidth, Math.max(0, mainCol - minEdgePadding * 2));
  let contentLeft;
  if (readerOpen) {
    // 打开右侧标签页时，主会话在剩余主列内左右对称居中（对应 layout.css .workspace-reader-open > .conversation 公式）。
    contentLeft = sidebarW + Math.max(minEdgePadding, (mainCol - effWidth) / 2);
  } else {
    // 未打开右侧标签页时，精确匹配 layout.css 默认 .workspace 公式：
    // --content-padding-start: max(24px, calc(100% - 50vw - var(--content-half-width)))，
    // 换算至 .workspace 坐标系（无右栏时 sidebarW + mainCol === hostWidth）：centeredLeft = hostWidth - viewportWidth / 2 - effWidth / 2，
    // 计入 52px .main-navigation 占位后与真实视口 50vw 居中零偏差，并按主列左右最小边距钳制。
    const minLeft = sidebarW + minEdgePadding;
    const maxLeft = Math.max(minLeft, sidebarW + mainCol - minEdgePadding - effWidth);
    const centeredLeft = hostWidth - viewportWidth / 2 - effWidth / 2;
    contentLeft = Math.min(maxLeft, Math.max(minLeft, centeredLeft));
  }
  return {
    mainCol,
    effWidth,
    contentLeft,
    contentCenter: contentLeft + effWidth / 2,
  };
}

/**
 * 判定 PC 端左侧会话栏或右侧标签面板展开/收起应走哪条零逐帧重排路径：
 * - gpu-shift（路径 A1）：展开/收起前后正文有效宽度未变化（|effAfter - effBefore| <= 0.5），首帧直达终态列宽后仅对居中正文与输入子块做纯 GPU FLIP 平移；
 * - single-reflow-slide（路径 A2）：正文有效宽度必须缩窄或展宽，首帧一次性切换终态列宽并校准 1 次滚动锚点，面板全程纯 GPU 滑入/滑出。
 */
export function classifyPushTransition({
  hostWidth,
  viewportWidth = hostWidth,
  sidebarOpenBefore,
  sidebarOpenAfter,
  readerOpenBefore,
  readerOpenAfter,
  sidebarWidth = 280,
  readerWidth = 480,
  readerWidthBefore = readerWidth,
  readerWidthAfter = readerWidth,
  maxContentWidth = 950,
  minEdgePadding = 24,
} = {}) {
  const safeHostWidth = toNonNegativeNumber(hostWidth, 0);
  const rawViewportWidth = Number(viewportWidth);
  const safeViewportWidth = Number.isFinite(rawViewportWidth) && rawViewportWidth > 0 ? rawViewportWidth : safeHostWidth;
  const safeSidebarWidth = toNonNegativeNumber(sidebarWidth, 280);
  const safeReaderWidth = toNonNegativeNumber(readerWidth, 480);
  const safeReaderWidthBefore = toNonNegativeNumber(readerWidthBefore, safeReaderWidth);
  const safeReaderWidthAfter = toNonNegativeNumber(readerWidthAfter, safeReaderWidth);
  const safeMaxContentWidth = toNonNegativeNumber(maxContentWidth, 950);
  const safeMinEdgePadding = toNonNegativeNumber(minEdgePadding, 24);

  const before = computeContentLayout({
    hostWidth: safeHostWidth,
    viewportWidth: safeViewportWidth,
    sidebarOpen: Boolean(sidebarOpenBefore),
    readerOpen: Boolean(readerOpenBefore),
    sidebarWidth: safeSidebarWidth,
    readerWidth: safeReaderWidthBefore,
    maxContentWidth: safeMaxContentWidth,
    minEdgePadding: safeMinEdgePadding,
  });
  const after = computeContentLayout({
    hostWidth: safeHostWidth,
    viewportWidth: safeViewportWidth,
    sidebarOpen: Boolean(sidebarOpenAfter),
    readerOpen: Boolean(readerOpenAfter),
    sidebarWidth: safeSidebarWidth,
    readerWidth: safeReaderWidthAfter,
    maxContentWidth: safeMaxContentWidth,
    minEdgePadding: safeMinEdgePadding,
  });

  const widthChanged = Math.abs(after.effWidth - before.effWidth) > WIDTH_CHANGE_EPSILON;
  const shiftX = after.contentCenter - before.contentCenter;

  return {
    mode: widthChanged ? "single-reflow-slide" : "gpu-shift",
    effBefore: before.effWidth,
    effAfter: after.effWidth,
    widthChanged,
    shiftX,
    mainColBefore: before.mainCol,
    mainColAfter: after.mainCol,
  };
}

/**
 * 基于 PC 工作区容器当前宽度、视口宽度与 CSS 布局变量（--conversation-max-width / --layout-content-gutter），
 * 统一规划左侧会话栏或右侧标签面板展开/收起的零逐帧重排推栏路径（A1 gpu-shift / A2 single-reflow-slide）。
 */
export function planWorkspacePushTransition(
  workspace,
  {
    sidebarOpenBefore,
    sidebarOpenAfter = sidebarOpenBefore,
    readerOpenBefore = workspace?.classList?.contains?.("workspace-reader-open") === true,
    readerOpenAfter = readerOpenBefore,
    sidebarWidth = 280,
    readerWidth,
    readerWidthBefore = readerWidth ?? (readerOpenBefore ? readCssPx(workspace, "--workspace-reader-width", 480) : 480),
    readerWidthAfter = readerWidth ?? readerWidthBefore,
  } = {},
) {
  const hostWidth = workspace?.clientWidth || workspace?.getBoundingClientRect?.().width || 0;
  const viewportWidth = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : hostWidth;
  return classifyPushTransition({
    hostWidth,
    viewportWidth,
    sidebarOpenBefore,
    sidebarOpenAfter,
    readerOpenBefore,
    readerOpenAfter,
    sidebarWidth,
    readerWidth: readerWidth ?? readerWidthAfter,
    readerWidthBefore,
    readerWidthAfter,
    maxContentWidth: readCssPx(workspace, "--conversation-max-width", 950),
    minEdgePadding: readCssPx(workspace, "--layout-content-gutter", 24),
  });
}

function findVisibleShiftChild(container, { excludeModelSettings = false } = {}) {
  for (const child of container?.children || []) {
    if (!child || child.hidden) continue;
    if (excludeModelSettings && child.classList?.contains?.("model-settings")) continue;
    return child;
  }
  return null;
}

function findShiftSampleElement(conversationEl) {
  for (const child of conversationEl?.children || []) {
    if (!child || child.hidden) continue;
    const cls = child.classList;
    if (cls?.contains?.("messages-shell")) {
      for (const inner of child.children || []) {
        if (inner?.classList?.contains?.("messages")) {
          const sample = findVisibleShiftChild(inner);
          if (sample) return sample;
        }
      }
    } else if (cls?.contains?.("messages") || cls?.contains?.("approval-area")) {
      const sample = findVisibleShiftChild(child);
      if (sample) return sample;
    } else if (cls?.contains?.("composer-area")) {
      // .model-settings 已被 layout.css :not(.model-settings) 排除在平移子块之外，采样须跳过它以免误读 transform:none。
      const sample = findVisibleShiftChild(child, { excludeModelSettings: true });
      if (sample) return sample;
    }
  }
  return null;
}

function parseTransformTranslateX(raw) {
  if (!raw || raw === "none") return null;
  const matrix3d = raw.match(/^matrix3d\(([^)]+)\)$/);
  if (matrix3d) {
    const parts = matrix3d[1].split(",").map(v => Number.parseFloat(v.trim()));
    return Number.isFinite(parts[12]) ? parts[12] : null;
  }
  const matrix2d = raw.match(/^matrix\(([^)]+)\)$/);
  if (matrix2d) {
    const parts = matrix2d[1].split(",").map(v => Number.parseFloat(v.trim()));
    return Number.isFinite(parts[4]) ? parts[4] : null;
  }
  return null;
}

function readCurrentTranslateX(conversationEl) {
  if (!conversationEl || !conversationEl.classList?.contains?.("push-motion-gpu-shift")) return 0;
  // 优先读取首个可见平移子块的实时合成层矩阵，准确反映缓动曲线当前进度。
  const sampleEl = findShiftSampleElement(conversationEl);
  if (sampleEl && typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const measured = parseTransformTranslateX(window.getComputedStyle(sampleEl)?.transform);
    if (measured != null) return measured;
  }
  // 无真实样式引擎（如轻量单测 DOM）或尚无可见内容子块时，按活动平移记录估算剩余位移。
  const active = activeShiftStates.get(conversationEl);
  if (!active || !Number.isFinite(active.startOffset) || !(active.durationMs > 0)) return 0;
  const elapsed = Math.max(0, nowMs() - active.startedAt);
  if (elapsed >= active.durationMs) return 0;
  return active.startOffset * (1 - elapsed / active.durationMs);
}

/**
 * 彻底清除 .conversation 上驱动内容子块纯 GPU 平移的状态类与 3 个 CSS 变量：
 * - 传入 token 且未传 force: true 时，仅当该 token 仍是当前活跃持有者才执行清除，防止左右并发推栏互杀；
 * - 传入 force: true 或不传 token（切会话、跨断点、销毁）时强制清除。
 */
export function clearConversationGpuShift(conversationEl, { token = null, force = false } = {}) {
  if (!conversationEl) return false;
  const active = activeShiftStates.get(conversationEl) || null;
  if (!force && token != null) {
    if (!active || active.token !== token) return false;
  }
  activeShiftStates.delete(conversationEl);
  conversationEl.classList?.remove?.("push-motion-gpu-shift", "push-motion-gpu-shift-from");
  conversationEl.style?.removeProperty?.("--push-shift-from");
  conversationEl.style?.removeProperty?.("--push-motion-duration");
  conversationEl.style?.removeProperty?.("--push-motion-easing");
  return true;
}

/**
 * 路径 A1：在主会话已切至终态列宽后，仅在 .conversation 上挂状态类与 CSS 变量，
 * 驱动居中正文内容与输入区子块纯 GPU 过渡归零（绝不给 .conversation 外壳自身设置 transform）。
 * 返回唯一递增所有权令牌 token（未触发平移时返回 null）；反向打断或并发叠加时无缝衔接当前位移。
 */
export function applyConversationGpuShift(
  conversationEl,
  shiftX,
  { durationMs = DEFAULT_MOTION_ENTER_MS, easing = "var(--motion-ease-enter)", previousToken = null } = {},
) {
  if (!conversationEl || !Number.isFinite(shiftX)) {
    if (previousToken != null) clearConversationGpuShift(conversationEl, { token: previousToken });
    return null;
  }
  const active = activeShiftStates.get(conversationEl) || null;
  // 本次动作本身零位移且另一侧推栏持有活跃平移时，保留对方在途动画，绝不误清。
  if (Math.abs(shiftX) < SHIFT_EPSILON && active && active.token !== previousToken) {
    return null;
  }
  const currentTx = readCurrentTranslateX(conversationEl);
  const startOffset = currentTx - shiftX;
  if (!Number.isFinite(startOffset) || Math.abs(startOffset) < SHIFT_EPSILON) {
    // 越过上方零位移保护后，若 startOffset 归零说明本次非零位移恰好抵消当前剩余偏移、元素已精准落位终态，
    // 无论 previousToken 是否已过期均须强制清除残留平移，防止旧动画继续播放引发反向跳变。
    if (active || conversationEl.classList?.contains?.("push-motion-gpu-shift")) {
      clearConversationGpuShift(conversationEl, { force: true });
    }
    return null;
  }
  const roundedOffset = roundPx(startOffset);
  const numericDurationMs = parseDurationMs(durationMs);
  const durationValue = typeof durationMs === "number" ? `${durationMs}ms` : String(durationMs || `${DEFAULT_MOTION_ENTER_MS}ms`);
  const easingValue = String(easing || "var(--motion-ease-enter)");
  const token = nextShiftToken++;

  activeShiftStates.set(conversationEl, {
    token,
    startOffset: roundedOffset,
    startedAt: nowMs(),
    durationMs: numericDurationMs,
  });

  conversationEl.style?.setProperty?.("--push-shift-from", `${roundedOffset}px`);
  conversationEl.style?.setProperty?.("--push-motion-duration", durationValue);
  conversationEl.style?.setProperty?.("--push-motion-easing", easingValue);
  conversationEl.classList?.add?.("push-motion-gpu-shift", "push-motion-gpu-shift-from");
  // 锁定首帧反向位移为 before-change style，随后移除 -from 类驱动内容子块纯 GPU 过渡归零。
  conversationEl.getBoundingClientRect?.();
  conversationEl.classList?.remove?.("push-motion-gpu-shift-from");
  return token;
}

/**
 * 面向分隔线指针拖拽调宽的 requestAnimationFrame 合帧节流器：
 * 单帧内多次 pointermove 合并为一次写入；松手/键盘/双击可立即 flush() 或 cancel() 零延迟收敛；
 * 无 requestAnimationFrame 环境自动降级为同步执行。
 */
export function createRafCoalescer(callback) {
  let frameId = null;
  let pending = false;
  let pendingArgs = null;

  const run = () => {
    frameId = null;
    if (!pending) return;
    const args = pendingArgs;
    pending = false;
    pendingArgs = null;
    callback?.(...args);
  };

  return {
    schedule(...args) {
      pending = true;
      pendingArgs = args;
      if (typeof requestAnimationFrame !== "function") {
        run();
        return;
      }
      if (frameId === null) {
        frameId = requestAnimationFrame(run);
      }
    },
    flush() {
      if (frameId !== null) {
        if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(frameId);
        frameId = null;
      }
      if (!pending) return false;
      const args = pendingArgs;
      pending = false;
      pendingArgs = null;
      callback?.(...args);
      return true;
    },
    cancel() {
      if (frameId !== null) {
        if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(frameId);
        frameId = null;
      }
      pending = false;
      pendingArgs = null;
    },
  };
}
