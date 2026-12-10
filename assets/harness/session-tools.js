import { measurementsExcludingOrigin, requestReadOverWs, requestRemote } from "./channels.js";
import { createWorkspaceBranch, createWorkspaceLocation, displayWorkspaceName, displayWorkspacePath, mountPreviewControlsScroll, mountSessionFiles, setWorkspaceBranch } from "./session-files.js";
import { safeInlineImageSource } from "./attachments.js";
import { isAndroidContainer } from "./platform.js";
import { createButton } from "./ui/button.js";
import { icon } from "./ui/icons.js";
import { createSearchInput } from "./ui/input.js";
import { applyWorkspaceFileIcon } from "./ui/file-icons.js";
import { activeDateTimePicker } from "./ui/datetime.js";
import { activePopup, cancelPendingPopup, closePopup, openPopup, pendingPopup } from "./ui/popup.js";
import { MOTION_ENTER_FALLBACK_MS, MOTION_EXIT_FALLBACK_MS } from "./ui/motion.js";
import {
  acquireWorkspaceInertLock,
  cancelMobileScreenExit,
  clearMobileScreenRoutes,
  enterMobileScreen,
  exitMobileScreen,
  hasTopModalOrPopup,
  releaseWorkspaceInertLock,
  restoreMobileScreenFocus,
  stripRelatedReturnToParent,
  trapMobileScreenTabFocus,
} from "./ui/mobile-screen.js";
import { normalizeSessionStatus, sessionStatusPresentation } from "./session-status.js";
import { mountMobileTaskView, mountTaskLauncher, mountTaskView } from "./task-views.js";
import { mountMobileSubagentsView, mountSubagentsView } from "./subagent-views.js";

const sections = [
  ["staged", "已暂存"], ["unstaged", "未暂存"], ["untracked", "未跟踪"]
];
const statusLabels = {
  A: "新增", M: "修改", D: "删除", R: "重命名", C: "复制", U: "冲突", T: "类型变化", "?": "新增",
  added: "新增", modified: "修改", deleted: "删除", renamed: "重命名",
  copied: "复制", conflicted: "冲突", untracked: "新增"
};
const imageSource = value => typeof value === "string"
  && /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,[a-zA-Z0-9+/=\s]+$/.test(value);

function node(tag, className = "", text = "") {
  const result = document.createElement(tag);
  result.className = className;
  if (text) result.textContent = text;
  return result;
}
function control(text, label, action, className = "") {
  const result = node("button", className, text);
  result.type = "button";
  result.title = label;
  result.setAttribute("aria-label", label);
  result.addEventListener("click", action);
  return result;
}
function byteSize(size) {
  if (!Number.isFinite(size)) return "大小未知";
  return size < 1024 ? `${size} B` : size < 1024 * 1024
    ? `${(size / 1024).toFixed(1)} KiB` : `${(size / 1024 / 1024).toFixed(1)} MiB`;
}
function statusLabel(value) {
  return statusLabels[value] || statusLabels[String(value).trim()] || String(value || "变更");
}
const cacheSchema = 1, responseVersion = 3, memoryLimit = 16 * 1024 * 1024;
const validRevision = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const objectValue = value => value !== null && typeof value === "object" && !Array.isArray(value);
const safeString = (value, maximum = 32768) => typeof value === "string" && value.length <= maximum;
const validRoot = value => safeString(value) && value.length > 0;
const validRepository = value => safeString(value, 16384) && (value === "" || !/[\\:\0]/.test(value)
  && value.split("/").every(part => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git" && !/[ .]$/.test(part)));
// 用户要求多仓库全部可查：列表、详情缓存和历史导航都包含仓库身份，隔离各仓库的同名文件。
const detailKey = file => JSON.stringify([file.repository || "", file.section, file.path]);
const displayedPath = file => displayWorkspacePath(file.repository ? `${file.repository}/${file.path}` : file.path);
const groupKey = (repository, section) => repository ? JSON.stringify([repository, section]) : section;
function fileEntry(value) {
  return objectValue(value) && sections.some(([section]) => section === value.section)
    && safeString(value.path) && value.path.length > 0 && safeString(value.status, 64)
    && (value.repository == null || validRepository(value.repository))
    && (value.oldPath == null || safeString(value.oldPath));
}
function listResponse(value) {
  if (!objectValue(value) || value.ok === false || !validRoot(value.root) || !validRevision(value.revision)
      || !Array.isArray(value.files) || value.files.length > 10000 || !value.files.every(fileEntry)
      || typeof value.truncated !== "boolean" || value.message != null && !safeString(value.message, 10000)) return null;
  let repositories;
  if (value.repositories != null) {
    if (!Array.isArray(value.repositories) || value.repositories.length > 256) return null;
    repositories = value.repositories.map(repository => {
      if (!objectValue(repository) || !validRepository(repository.path) || !validRoot(repository.root)
          || !Number.isSafeInteger(repository.fileCount) || repository.fileCount < 0
          || typeof repository.truncated !== "boolean"
          || repository.error != null && !safeString(repository.error, 10000)) return null;
      return { path: repository.path, root: repository.root, fileCount: repository.fileCount,
        truncated: repository.truncated, error: repository.error || null,
        ...(objectValue(repository.git) ? { git: repository.git } : {}) };
    });
    if (repositories.includes(null)) return null;
    const paths = new Set(repositories.map(repository => repository.path));
    if (paths.size !== repositories.length
        || value.files.some(file => typeof file.repository !== "string" || !paths.has(file.repository))) return null;
  } else if (value.files.some(file => file.repository != null)) return null;
  return { ok: true, root: value.root, revision: value.revision, truncated: value.truncated,
    message: value.message || null,
    ...(objectValue(value.git) ? { git: value.git } : {}),
    ...(repositories ? { repositories } : {}),
    files: value.files.map(file => ({ section: file.section, path: file.path, status: file.status,
      ...(file.repository != null ? { repository: file.repository } : {}),
      ...(file.oldPath != null ? { oldPath: file.oldPath } : {}) })) };
}
function detailResponse(value, file) {
  const sideValid = side => side == null || objectValue(side) && typeof side.exists === "boolean"
    && Number.isFinite(side.size) && side.size >= 0 && (side.mime == null || safeString(side.mime, 256))
    && (side.dataUrl == null || imageSource(side.dataUrl));
  if (!objectValue(value) || value.ok === false || !validRoot(value.root) || !validRevision(value.revision)
      || value.path !== file.path || value.section !== file.section
      || value.repository != null && !validRepository(value.repository)
      || (value.repository || "") !== (file.repository || "")
      || !["text", "image", "binary", "unsupported"].includes(value.kind)
      || typeof value.truncated !== "boolean" || value.diff != null && !safeString(value.diff, 4 * 1024 * 1024)
      || value.message != null && !safeString(value.message, 10000)
      || !sideValid(value.before) || !sideValid(value.after)) return null;
  const side = value => value == null ? null : {
    exists: value.exists, size: value.size, mime: value.mime || null, dataUrl: value.dataUrl || null
  };
  return { ok: true, root: value.root, revision: value.revision, path: value.path, section: value.section,
    ...(objectValue(value.git) ? { git: value.git } : {}),
    ...(value.repository != null ? { repository: value.repository } : {}),
    kind: value.kind, diff: value.diff || "", truncated: value.truncated, message: value.message || null,
    before: side(value.before), after: side(value.after) };
}
function uiState(value = {}) {
  return {
    query: safeString(value?.query, 1000) ? value.query : "",
    collapsed: Object.fromEntries(Object.entries(objectValue(value?.collapsed) ? value.collapsed : {})
      .filter(([key, collapsed]) => safeString(key, 32768) && collapsed === true).slice(0, 768)),
    scrollTop: Number.isFinite(value?.scrollTop) ? Math.max(0, value.scrollTop) : 0,
    wrap: value?.wrap === true
  };
}
function responseBytes(value) {
  const serialized = JSON.stringify(value);
  return typeof TextEncoder === "function" ? new TextEncoder().encode(serialized).length : serialized.length * 2;
}
export function mountSessionTools(options) {
  const {
    workspace, trigger, getContext, beforeOpen,
    preserveHostWidth = change => change(),
    beginHostWidthDrag = () => {},
    endHostWidthDrag = () => {}
  } = options;
  const desktopMedia = window.matchMedia("(min-width:761px)");
  const desktop = () => desktopMedia.matches && !isAndroidContainer();
  const contexts = new Map();
  const owner = `workspace-reader-${Math.random().toString(36).slice(2)}`;
  const widthKey = "elvesWorkspacePanelWidth";
  // 用户要求（2026-12-09）：PC 右侧标签面板展开 220ms / 收起 165ms（75%+150ms 下限），统一复用 ui/motion.js 兜底常量。
  const READER_ENTER_FALLBACK_MS = MOTION_ENTER_FALLBACK_MS;
  const READER_EXIT_FALLBACK_MS = MOTION_EXIT_FALLBACK_MS;
  let disposed = false, mobile = null, sequence = 0, activeSequence = 0, mobileOpenChangeEpoch = 0, contextKey = "", authorizationKey = "", drag = null;
  let readerMotion = null;
  const transientClassCleanups = typeof WeakMap === "function" ? new WeakMap() : null;
  let currentContext = null, displayedContext = null, mobileTasks = null, mobileSubagents = null;
  // 统一追踪手机全屏覆盖层（子智能体列表、后台任务、变更/文件），保证覆盖期间主会话菜单冻结、退出后精确恢复。
  let mobileSubagentsOverlayActive = false, mobileTasksOverlayActive = false, mobileToolsOverlayActive = false;
  const hasActiveMobileOverlay = () => !disposed
    && (mobileSubagentsOverlayActive || mobileTasksOverlayActive || mobileToolsOverlayActive);
  const stopRequests = new Map();
  // 默认 480px 便于并排阅读；仅用户拖动或键盘调整才保存，窗口临时变窄不能覆盖偏好。
  let preferredWidth = 480;
  try {
    const saved = Number(localStorage.getItem(widthKey));
    if (Number.isFinite(saved) && saved >= 200 && saved <= 10000) preferredWidth = saved;
  } catch {}
  const dock = node("aside", "workspace-reader");
  dock.id = `${owner}-panel`;
  dock.hidden = true; dock.inert = true;
  dock.setAttribute("aria-label", "工作区标签面板");
  const separator = node("div", "workspace-reader-resize");
  separator.tabIndex = 0;
  separator.setAttribute("role", "separator");
  separator.setAttribute("aria-label", "调整右侧标签面板宽度");
  separator.setAttribute("aria-orientation", "vertical");
  const toolbar = node("header", "workspace-reader-toolbar");
  const tablist = node("div", "workspace-reader-tabs");
  tablist.setAttribute("role", "tablist");
  tablist.setAttribute("aria-label", "工作区标签页");
  // 用户要求加号只新开工具选择页；与最右侧的显隐开关分开，不直接创建会话或终端。
  const add = control("", "新建标签页", () => { if (desktop() && !disposed) openTab({kind:"launcher", nonce:++sequence}); }, "icon-button workspace-reader-new");
  add.append(icon("plus"));
  const toggle = control("", "打开标签页", () => {
    if (disposed || !desktop()) return;
    updateContext();
    if (!currentContext.expanded && !currentContext.tabs.size) {
      // 用户要求打开空标签面板时默认展示“新建标签”功能入口，不再显示“暂无打开的标签页”空占位；
      // 复用既有 launcher 标签页，选择入口时自动原位替换，不触发读取、终端或会话创建。
      openTab({ kind: "launcher", nonce: ++sequence });
      toggle.focus({ preventScroll: true });
      return;
    }
    beforeOpen?.();
    currentContext.expanded = !currentContext.expanded; syncLayout();
    toggle.focus({ preventScroll: true });
    if (currentContext.expanded) currentContext.tabs.get(currentContext.active)?.renderer.focusComposer?.();
  }, "icon-button workspace-reader-toggle");
  toggle.hidden = true;
  toggle.setAttribute("aria-controls", dock.id);
  toggle.innerHTML = '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/><path class="workspace-reader-toggle-pane" d="M14 4h3a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3h-3z"/><path d="M14 4v16"/></svg>';
  const views = node("div", "workspace-reader-views");
  const empty = node("div", "workspace-reader-empty", "暂无打开的标签页");
  toolbar.append(tablist,add); dock.append(separator, toolbar, views, empty); workspace.append(dock);
  trigger.after(toggle);

  function identity(context = getContext() || {}) {
    return JSON.stringify([context.deviceId || "", context.cacheScope || "",
      context.threadId ? ["thread", context.threadId] : context.creating ? ["project", context.projectId || ""] : null]);
  }
  function authorizationIdentity(context = getContext() || {}) {
    return JSON.stringify([context.deviceId || "", context.cacheScope || ""]);
  }
  let mobileOverride = null;
  // 移动端在文件页与变更页之间直接切换跨项目目标时，旧页关闭会先触发一次瞬时 onOverlayChange(false)；
  // 通过切换保护计数避免该中间态误清刚写入的 mobileOverride。
  let mobileSwitchDepth = 0;
  function applyMobileOverride(override) {
    mobileOverride = override && (override.threadId || override.projectId) ? override : null;
    mobilePages().updateContext();
  }
  function clearStaleMobileOverride() {
    if (!mobileOverride) return;
    mobileOverride = null;
    mobile?.updateContext?.();
  }
  function mobilePages() {
    mobile ||= mountSessionToolPages({
      ...options,
      // 移动端打开跨项目 @file/目录芯片或跨会话引用时临时覆写查询上下文，退出浮层后自动恢复主会话上下文。
      getContext: () => {
        const base = options.getContext?.() || {};
        if (!mobileOverride) return base;
        if (mobileOverride.threadId) {
          return { ...base, threadId: mobileOverride.threadId, projectId: "", creating: false };
        }
        if (mobileOverride.projectId) {
          return { ...base, threadId: "", projectId: mobileOverride.projectId, creating: true };
        }
        return base;
      },
      isAvailable: () => !desktop(),
      beforeOverlayOpen: () => {
        disposeActiveMobileSubagents();
        mobileTasks?.dispose();
        mobileTasks = null;
      },
      onOverlayExitStart: () => {
        if (!mobileSwitchDepth) {
          // 回归防护（StructFix-3）：逻辑关闭（hidePage 置 opened=false）与 165ms 视觉退场结束（onOverlayChange(false)）解耦；
          // 在 abort() 与 exitMobileScreen() 之前同步推进打开代次，避免 AbortError 微任务进入 openEpoch === mobileOpenChangeEpoch
          // 误调 mobile.hide() 强刷砍断 165ms 退场动画与主会话回焦，同时阻断 165ms 动画期内 popstate 重进后被旧请求反杀。
          ++mobileOpenChangeEpoch;
        }
      },
      onOverlayReenter: matchBaseContext => {
        if (!mobileOverride || mobileSwitchDepth) return "none";
        const base = options.getContext?.() || {};
        // 165ms 退场动画尚未完成时经 popstate 重进：仅当目标历史路由匹配基础主会话上下文时清零过期跨项目覆写并放行；
        // 若指向已过期的跨项目路由则拒绝复活，保持退场动画自然结束再清理，防止旧跨项目上下文泄漏或退场画面闪白。
        if (typeof matchBaseContext === "function" && !matchBaseContext(base)) {
          return "rejected";
        }
        mobileOverride = null;
        ++mobileOpenChangeEpoch;
        return "cleared";
      },
      onOverlayChange: active => {
        mobileToolsOverlayActive = active === true;
        if (!active && !mobileSwitchDepth) {
          // 回归防护（P2-7 / StructFix-3）：视觉退场彻底完成后再清零 mobileOverride 并兜底推进代次（兼顾文件页退出路径），
          // 确保 165ms 退场播放期间不提前改写页面标题/内容，动画收尾后上下文完全恢复主会话。
          ++mobileOpenChangeEpoch;
          clearStaleMobileOverride();
        }
        options.onMobileOverlayChange?.(hasActiveMobileOverlay());
      }
    });
    return mobile;
  }
  function widthBounds() {
    const sidebar = workspace.querySelector(":scope > .sidebar");
    const available = workspace.clientWidth - (sidebar?.getBoundingClientRect().width || 0);
    // 桌面标签面板至少 320px，供新标签入口排两列；拖动、键盘与恢复均用同一下限。
    // 空间充足时给主会话留 360px，不足时面板停在下限，主会话使用剩余宽度。
    const minimum = 320;
    return { minimum, maximum: Math.max(minimum, Math.floor(available - 360)) };
  }
  function resize(width = currentContext?.width ?? preferredWidth, persist = false) {
    // 调整右侧标签面板宽度会同步改变主会话可用宽度；通过宿主回调在改宽前后保持历史阅读位置不漂移。
    return preserveHostWidth(() => {
      const { minimum, maximum } = widthBounds();
      const next = Math.round(Math.max(minimum, Math.min(maximum, width)));
      workspace.style.setProperty("--workspace-reader-width", `${next}px`);
      separator.setAttribute("aria-valuemin", String(minimum));
      separator.setAttribute("aria-valuemax", String(maximum));
      separator.setAttribute("aria-valuenow", String(next));
      separator.setAttribute("aria-valuetext", `${next} 像素`);
      if (persist) {
        preferredWidth = next;
        if (currentContext) currentContext.width = next;
        try { localStorage.setItem(widthKey, String(next)); } catch {}
      }
      return next;
    });
  }
  // 用户确认（2026-12-09 PC 标签动效方案 A）：仅在桌面端且支持动画、非减少动效时播放平滑推栏，
  // 切会话/跨断点/拖拽调宽/授权变更走瞬时切换，零影响移动端与同步单测环境。
  function canAnimateReader() {
    if (typeof setTimeout !== "function" || typeof requestAnimationFrame !== "function") return false;
    if (typeof window.matchMedia === "function"
        && window.matchMedia("(prefers-reduced-motion: reduce)")?.matches === true) {
      return false;
    }
    return true;
  }
  function unpinToggleForMotion() {
    toggle.classList.remove("workspace-reader-toggle-pinned");
    toolbar.classList.remove("workspace-reader-toolbar-toggle-detached");
    toggle.style.removeProperty("top");
    toggle.style.removeProperty("right");
  }
  function captureTogglePinRect() {
    if (toggle.hidden || typeof toggle.getBoundingClientRect !== "function") return null;
    const vw = typeof window.innerWidth === "number" ? window.innerWidth : 0;
    if (vw <= 0) return null;
    const rect = toggle.getBoundingClientRect();
    if (!(rect && rect.width > 0 && rect.height > 0)) return null;
    return { top: Math.round(rect.top), right: Math.max(0, Math.round(vw - rect.right)) };
  }
  function applyTogglePinRect(rect) {
    if (!rect) return false;
    // 推栏动画期间把 toggle 临时挂到非 inert 且无 backdrop-filter/transform 的 workspace 下（位于 dock 之前，保持末节点契约），
    // 避免留在 dock.inert=true 子树内吞掉反向点击与 focus()，也避免背景图模式下 .conversation-header 的 backdrop-filter 劫持 position:fixed；
    // 同步为 toolbar 补足 35px 右内边距占位，防止多标签时 + 按钮与固定开关重叠或在归位瞬间左跳。
    const hadFocus = document.activeElement === toggle;
    if (toggle.parentElement !== workspace && typeof workspace.insertBefore === "function") {
      workspace.insertBefore(toggle, dock);
    }
    toolbar.classList.add("workspace-reader-toolbar-toggle-detached");
    toggle.style.setProperty("top", `${rect.top}px`);
    toggle.style.setProperty("right", `${rect.right}px`);
    toggle.classList.add("workspace-reader-toggle-pinned");
    if (hadFocus && !toggle.hidden && !toggle.disabled) toggle.focus({ preventScroll: true });
    return true;
  }
  function placeToggleAtRest(expandedState) {
    const hadFocus = document.activeElement === toggle;
    toolbar.classList.remove("workspace-reader-toolbar-toggle-detached");
    if (expandedState) {
      if (toggle.parentElement !== toolbar) toolbar.append(toggle);
    } else if (toggle.parentElement !== trigger.parentElement) {
      trigger.after(toggle);
    }
    if (hadFocus && !toggle.hidden && !toggle.disabled) toggle.focus({ preventScroll: true });
  }
  function finishReaderMotion({ completeExit = false, releaseHostAnchor = true, restoreToggleHost = true, clearMotionClasses = true, settleLayout = false } = {}) {
    const active = readerMotion;
    if (active) {
      readerMotion = null;
      if (active.timer != null) clearTimeout(active.timer);
      if (active.onTransitionEnd) {
        workspace.removeEventListener?.("transitionend", active.onTransitionEnd);
      }
    }
    if (clearMotionClasses) {
      workspace.classList.remove("workspace-reader-entering", "workspace-reader-closing");
    }
    unpinToggleForMotion();
    if (releaseHostAnchor && active?.anchored && !drag) endHostWidthDrag(active.anchorToken);
    const shouldBeExpanded = desktop() && currentContext?.expanded === true;
    if (completeExit && !shouldBeExpanded) {
      dock.hidden = true;
      dock.inert = true;
    }
    if (restoreToggleHost) placeToggleAtRest(shouldBeExpanded && !dock.hidden);
    // 在途推栏动画被中途打断（窗口缩放、折叠侧栏、切会话、拖拽调宽）时强制回流提交最终轨道宽度，消除残留半截过渡帧。
    if (settleLayout && active) workspace.getBoundingClientRect?.();
  }
  function pulseTransientClass(element, className, fallbackMs) {
    if (!element || !canAnimateReader()) return;
    let map = transientClassCleanups?.get(element);
    if (map?.has(className)) {
      map.get(className)();
    }
    element.classList.remove(className);
    element.getBoundingClientRect?.();
    element.classList.add(className);
    let done = false;
    let timer = null;
    const cleanup = () => {
      if (done) return;
      done = true;
      if (timer != null) clearTimeout(timer);
      element.removeEventListener?.("animationend", onEnd);
      element.classList.remove(className);
      if (map?.get(className) === cleanup) map.delete(className);
    };
    const onEnd = event => {
      if (event?.target && event.target !== element) return;
      cleanup();
    };
    if (transientClassCleanups) {
      if (!map) {
        map = new Map();
        transientClassCleanups.set(element, map);
      }
      map.set(className, cleanup);
    }
    element.addEventListener?.("animationend", onEnd);
    timer = setTimeout(cleanup, fallbackMs);
  }
  function syncLayout({ animate = true } = {}) {
    // 用户要求 PC 按会话恢复标签及阅读状态；旧 DOM/iframe 留在原位置，只隐藏，避免移动 iframe 导致重新加载。
    // 面板展开/隐藏会改变主会话宽度，外层统一包裹 preserveHostWidth，使主会话滚动条同帧对齐原阅读正文。
    preserveHostWidth(() => {
      if (!dock.hidden && displayedContext) displayedContext.scrollLeft = tablist.scrollLeft;
      const visible = desktop() && currentContext?.expanded === true;
      const tabs = currentContext?.tabs;
      const sameContext = displayedContext === currentContext;
      const wasVisible = !dock.hidden && (workspace.classList.contains("workspace-reader-open") || readerMotion?.kind === "enter");
      const wasShowingAny = !dock.hidden;
      const shouldAnimateEnter = animate && visible && !wasVisible && desktop() && canAnimateReader()
        && (sameContext || displayedContext === null);
      const shouldAnimateExit = animate && !visible && wasVisible && sameContext && desktop() && canAnimateReader();
      const crossContextToggle = !sameContext && displayedContext !== null && visible !== wasVisible;

      if (!visible) closePanelPopup();
      // 先通知即将隐藏的面板采集滚动锚点与可见状态（必须在 dock.hidden / record.view.hidden 设为 true 之前，
      // 否则浏览器切 display:none 会立即把 scrollTop 归零导致非贴底阅读位置丢失）。
      for (const context of contexts.values()) for (const record of context.tabs.values()) {
        const selected = context === currentContext && record.key === context.active;
        if (!(visible && selected)) record.renderer.setVisible?.(false);
      }
      // 先在切换桌面面板可见性前释放非挂起的移动端全屏整页，避免 unlockWorkspace 回写旧 inert 锁死桌面面板。
      if (desktop() && mobileSubagents && !mobileSubagents.isSuspended?.()) { mobileSubagents.dispose(); mobileSubagents = null; }
      if (desktop() && mobileTasks) { mobileTasks.dispose(); mobileTasks = null; }
      if (desktop() && mobile && mobileToolsOverlayActive) { mobile.hide(); }
      // 窄屏停留在子智能体详情 H2 并跨断点缩放时，同步刷新相关返回按钮无障碍文案（返回子智能体列表 <-> 返回主会话）。
      if (mobileSubagents?.isSuspended?.()) options.onMobileOverlayChange?.(hasActiveMobileOverlay());

      if (shouldAnimateEnter) {
        const hadAnchor = Boolean(readerMotion?.anchored);
        const existingAnchorToken = readerMotion?.anchorToken;
        const alreadyClosing = readerMotion?.kind === "exit";
        const pinRect = captureTogglePinRect();
        // 反向打断关闭动画时暂留旧过渡类（clearMotionClasses: false），确保 resize() 读布局期间不断裂在途插值。
        finishReaderMotion({ completeExit: false, releaseHostAnchor: false, restoreToggleHost: false, clearMotionClasses: false });
        dock.hidden = false; dock.inert = false;
        views.hidden = !tabs?.size; empty.hidden = !!tabs?.size;
        toggle.hidden = false;
        toggle.title = "隐藏标签页";
        toggle.setAttribute("aria-label", toggle.title);
        toggle.setAttribute("aria-expanded", "true");
        if (!applyTogglePinRect(pinRect)) placeToggleAtRest(true);
        for (const context of contexts.values()) for (const record of context.tabs.values()) {
          const selected = context === currentContext && record.key === context.active;
          record.tab.hidden = context !== currentContext;
          record.view.hidden = !selected; record.view.inert = !selected;
        }
        for (const context of contexts.values()) for (const record of context.tabs.values()) {
          const selected = context === currentContext && record.key === context.active;
          if (selected) record.renderer.setVisible?.(true);
        }
        displayedContext = currentContext;
        mobile?.hide();
        resize();
        tablist.scrollLeft = currentContext.scrollLeft;
        workspace.classList.remove("workspace-reader-closing", "workspace-reader-open");
        workspace.classList.add("workspace-reader-entering");
        if (!alreadyClosing) workspace.getBoundingClientRect?.();
        const anchorToken = (!hadAnchor && !drag) ? beginHostWidthDrag() : existingAnchorToken;
        workspace.classList.add("workspace-reader-open");
        const onTransitionEnd = event => {
          if (event?.target && event.target !== workspace) return;
          if (event?.propertyName && event.propertyName !== "--workspace-reader-track" && event.propertyName !== "grid-template-columns") return;
          finishReaderMotion({ completeExit: false });
        };
        workspace.addEventListener?.("transitionend", onTransitionEnd);
        readerMotion = {
          kind: "enter",
          anchored: true,
          anchorToken,
          onTransitionEnd,
          timer: setTimeout(() => finishReaderMotion({ completeExit: false }), READER_ENTER_FALLBACK_MS),
        };
        return;
      }

      if (shouldAnimateExit) {
        const hadAnchor = Boolean(readerMotion?.anchored);
        const existingAnchorToken = readerMotion?.anchorToken;
        const pinRect = captureTogglePinRect();
        // 反向打断展开动画时同样暂留旧过渡类（clearMotionClasses: false），防止 applyTogglePinRect/focus 提前提交终值跳帧。
        finishReaderMotion({ completeExit: false, releaseHostAnchor: false, restoreToggleHost: false, clearMotionClasses: false });
        finishDrag(false);
        // 必须在 dock.inert = true 前将 toggle 移出 dock 挂至非 inert 的 workspace，
        // 避免收起期间剥夺 toggle 焦点、导致点击反向重开被浏览器吞掉。
        if (!applyTogglePinRect(pinRect)) placeToggleAtRest(false);
        dock.hidden = false;
        dock.inert = true;
        // 关闭最后一个标签触发面板收起时，不闪出“暂无打开的标签页”空占位文字。
        views.hidden = !tabs?.size;
        empty.hidden = true;
        toggle.hidden = false;
        toggle.title = "打开标签页";
        toggle.setAttribute("aria-label", toggle.title);
        toggle.setAttribute("aria-expanded", "false");
        displayedContext = currentContext;
        const anchorToken = (!hadAnchor && !drag) ? beginHostWidthDrag() : existingAnchorToken;
        workspace.classList.remove("workspace-reader-open", "workspace-reader-entering");
        workspace.classList.add("workspace-reader-closing");
        const onTransitionEnd = event => {
          if (event?.target && event.target !== workspace) return;
          if (event?.propertyName && event.propertyName !== "--workspace-reader-track" && event.propertyName !== "grid-template-columns") return;
          finishReaderMotion({ completeExit: true });
        };
        workspace.addEventListener?.("transitionend", onTransitionEnd);
        readerMotion = {
          kind: "exit",
          anchored: true,
          anchorToken,
          onTransitionEnd,
          timer: setTimeout(() => finishReaderMotion({ completeExit: true }), READER_EXIT_FALLBACK_MS),
        };
        return;
      }

      // 同会话处于 165ms 关闭动画期间收到普通上下文刷新（如后台消息到达）：继续让退场动画自然完成，不提前掐断。
      if (readerMotion?.kind === "exit" && !visible && sameContext && animate && desktop()) {
        displayedContext = currentContext;
        return;
      }

      // 瞬时路径：切会话、跨断点、非动画刷新或减少动效时立即结算在途推栏（同会话入场动画中刷新内容不中断入场）。
      if (readerMotion && (!visible || !sameContext || !animate || !desktop())) {
        finishReaderMotion({ completeExit: !visible, settleLayout: true });
      }
      if (crossContextToggle || (wasShowingAny && !visible && !sameContext)) {
        workspace.classList.add("workspace-reader-instant");
      }
      dock.hidden = !visible; dock.inert = !visible;
      views.hidden = !tabs?.size; empty.hidden = !!tabs?.size;
      workspace.classList.toggle("workspace-reader-open", visible);
      toggle.hidden = !desktop();
      toggle.title = visible ? "隐藏标签页" : "打开标签页";
      toggle.setAttribute("aria-label", toggle.title);
      toggle.setAttribute("aria-expanded", String(visible));
      // 用户要求开关固定在窗口右上角：展开时移到标签栏最右侧，收起时回到会话菜单右侧。
      // 两处右内边距均为 24px，按钮均为 32px；需与 style.css 的标签栏和会话页头同步保持坐标。
      // 若当前仍在 220ms 入场推栏中（如 <220ms 快返的新建侧边触发二次 syncLayout），保持 toggle 由 readerMotion 托管，避免提前搬移踢焦。
      if (!readerMotion) placeToggleAtRest(visible);
      for (const context of contexts.values()) for (const record of context.tabs.values()) {
        const selected = context === currentContext && record.key === context.active;
        record.tab.hidden = context !== currentContext;
        record.view.hidden = !selected; record.view.inert = !selected;
      }
      // 待节点解除 hidden 后再通知目标面板恢复可见，确保布局与滚动锚点测量有效。
      for (const context of contexts.values()) for (const record of context.tabs.values()) {
        const selected = context === currentContext && record.key === context.active;
        if (visible && selected) record.renderer.setVisible?.(true);
      }
      displayedContext = currentContext;
      if (visible) { mobile?.hide(); resize(); tablist.scrollLeft = currentContext.scrollLeft; }
      else finishDrag(false);
      if (workspace.classList.contains("workspace-reader-instant")) {
        workspace.getBoundingClientRect?.();
        workspace.classList.remove("workspace-reader-instant");
      }
    });
  }
  function closePanelPopup(target = null) {
    const isOwnedTrigger = trigger => !!trigger
      && (trigger.workspaceReaderTabMenu === owner || dock.contains?.(trigger) === true);
    const pendingTrigger = typeof pendingPopup !== "undefined" ? pendingPopup?.trigger : null;
    const pendingOwned = isOwnedTrigger(pendingTrigger) && (!target || pendingTrigger === target);
    if (pendingOwned && typeof cancelPendingPopup === "function") {
      cancelPendingPopup();
    }
    const popupTrigger = typeof activePopup !== "undefined" ? activePopup?.trigger : null;
    if (!isOwnedTrigger(popupTrigger)) return;
    if ((!target || popupTrigger === target) && typeof closePopup === "function") {
      closePopup(false, pendingOwned || !pendingTrigger ? undefined : { exceptTrigger: pendingTrigger });
    }
  }
  // 仅关闭归属正在移除的标签（tab 或其 view 子树）的弹层与待展开探测，避免后台标签关闭越权打断当前激活标签的菜单操作。
  function closeRecordsPopup(records) {
    const ownsTrigger = trigger => !!trigger && records.some(record =>
      record.tab === trigger || record.tab?.contains?.(trigger) === true || record.view?.contains?.(trigger) === true);
    const pendingTrigger = typeof pendingPopup !== "undefined" ? pendingPopup?.trigger : null;
    const pendingOwned = ownsTrigger(pendingTrigger);
    if (pendingOwned && typeof cancelPendingPopup === "function") cancelPendingPopup();
    const popupTrigger = typeof activePopup !== "undefined" ? activePopup?.trigger : null;
    if (ownsTrigger(popupTrigger) && typeof closePopup === "function") {
      closePopup(false, pendingOwned || !pendingTrigger ? undefined : { exceptTrigger: pendingTrigger });
    }
  }
  function hidePanel() {
    // 用户要求隐藏后恢复原页面：只收起容器，保留标签 DOM、iframe、滚动和草稿，不调用 dispose 或重载。
    closePanelPopup();
    if (currentContext) currentContext.expanded = false;
    syncLayout();
    toggle.focus({ preventScroll: true });
  }
  function tabKey(item) {
    if (item.kind === "launcher") return JSON.stringify(["launcher",item.nonce]);
    if (item.kind === "task") return JSON.stringify(["task",item.taskId]);
    if (item.kind === "side" || item.kind === "subagent") return JSON.stringify([item.kind, item.threadId]);
    if (item.kind === "side-creation") return JSON.stringify(["side-creation", item.requestId]);
    if (item.kind === "file") return JSON.stringify(["file", item.sourceThreadId || "", item.sourceProjectId || "", item.path.replaceAll("\\", "/")]);
    if (item.kind === "change") return JSON.stringify(["change", item.sourceProjectId || "", detailKey(item.file)]);
    if ((item.kind === "files" || item.kind === "changes") && item.sourceProjectId) {
      return JSON.stringify([item.kind, item.sourceProjectId]);
    }
    return item.kind;
  }
  function selectTab(record, focus = false, context = currentContext) {
    if (!record || disposed || !context) return;
    const previousActive = context.active;
    const panelAlreadyVisible = !dock.hidden && workspace.classList.contains("workspace-reader-open") && !readerMotion;
    if (context === currentContext) closePanelPopup();
    record.lastActiveAt = ++activeSequence;
    context.active = record.key;
    for (const candidate of context.tabs.values()) {
      const selected = candidate === record;
      candidate.button.setAttribute("aria-selected", String(selected));
      candidate.button.tabIndex = selected ? 0 : -1;
      candidate.tab.classList.toggle("selected", selected);
    }
    syncLayout();
    if (context === currentContext) {
      if (panelAlreadyVisible && previousActive && previousActive !== record.key) {
        pulseTransientClass(record.view, "workspace-reader-view-entering", 180);
      }
      if (!dock.hidden) record.tab.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      if (focus) record.button.focus({ preventScroll: true });
    }
  }
  function closeTab(key, focus = true, context = currentContext) {
    const tabs = context?.tabs, record = tabs?.get(key);
    if (!record) return;
    if (context === currentContext) closeRecordsPopup([record]);
    const order = [...tabs.keys()], index = order.indexOf(key);
    record.renderer.dispose(); record.tab.remove(); record.view.remove(); tabs.delete(key);
    if (!tabs.size) context.expanded = false;
    if (context.active === key) {
      context.active = null;
      selectTab(tabs.get(order[index + 1]) || tabs.get(order[index - 1]), focus, context);
    }
    syncLayout();
    if (!tabs.size && focus && context === currentContext) trigger?.focus({ preventScroll: true });
    record.item.onClose?.();
  }
  function closeTabs(keys, { context = currentContext, fallbackRecord = null, focus = true } = {}) {
    const tabs = context?.tabs;
    if (!tabs || !keys.length) return;
    const targets = [];
    for (const key of keys) {
      const record = tabs.get(key);
      if (record) targets.push(record);
    }
    if (!targets.length) return;
    if (context === currentContext) closeRecordsPopup(targets);
    const activeClosed = targets.some(record => record.key === context.active);
    for (const record of targets) {
      record.renderer.dispose();
      record.tab.remove();
      record.view.remove();
      tabs.delete(record.key);
    }
    if (!tabs.size) {
      context.active = null;
      context.expanded = false;
      syncLayout();
      if (focus && context === currentContext) trigger?.focus({ preventScroll: true });
    } else if (activeClosed) {
      context.active = null;
      const next = fallbackRecord && tabs.get(fallbackRecord.key) === fallbackRecord
        ? fallbackRecord : tabs.values().next().value;
      selectTab(next, focus, context);
    } else {
      syncLayout();
    }
    for (const record of targets) record.item.onClose?.();
  }
  function clearContexts(options = undefined) {
    closePanelPopup();
    finishDrag(false);
    // 批量清空全部上下文时直接销毁并移除节点，禁止逐个走 closeTab -> selectTab，
    // 避免销毁过程中间把隐藏标签瞬时切为 setVisible(true) 触发多余拉取与租约续期。
    const closed = [];
    for (const context of contexts.values()) {
      context.active = null;
      context.expanded = false;
      for (const record of context.tabs.values()) {
        record.renderer.dispose(options);
        record.tab.remove();
        record.view.remove();
        closed.push(record);
      }
      context.tabs.clear();
    }
    contexts.clear(); currentContext = null;
    syncLayout();
    for (const record of closed) record.item.onClose?.();
  }
  function updateContext() {
    if (disposed) return;
    const value = { ...(getContext() || {}) }, nextAuthorization = authorizationIdentity(value);
    // 会话/新建项目分别保留标签、内容、选中项、显隐、宽度及标签滚动；注销或更换授权才释放全部页面与请求。
    if (nextAuthorization !== authorizationKey) {
      ++mobileOpenChangeEpoch;
      mobileTasks?.dispose();mobileTasks=null;
      mobileSubagents?.dispose();mobileSubagents=null;
      // 授权变更时同步清空覆写、收起移动端变更/文件整页并推进代次，确保 inertState 恢复、内部 lastOverlayActive 归零且迟到 openChange 不误关新页。
      mobileOverride = null;
      mobile?.hide?.();
      mobileSubagentsOverlayActive=false;mobileTasksOverlayActive=false;mobileToolsOverlayActive=false;
      stopRequests.clear();
      clearContexts({ sync: false }); authorizationKey = nextAuthorization;
    }
    const next = identity(value);
    if (next !== contextKey || !currentContext) {
      closePanelPopup();
      mobileTasks?.dispose();mobileTasks=null;
      // 主会话或新建项目切换时递增移动端打开代次并收起跨项目/跨会话覆写页，防止旧浮层滞留或迟到 openChange 回包反杀新上下文页面。
      ++mobileOpenChangeEpoch;
      if (mobileOverride || (!desktop() && mobileToolsOverlayActive)) {
        mobileOverride = null;
        mobile?.hide?.();
      }
      // 手机端保留列表整页的两种合法过渡：
      // 1) 挂起进入所属只读子智能体详情整页（H1 -> H2）；
      // 2) 非桌面端经捕获期 popstate 恢复回所属父会话列表整页（H2 -> H1，注意 Claude/AGY 切回瞬间 thread 可能暂为 null，不在此处按 subagentsEnabled 误杀）。
      // 若绕过 popstate 直接回主会话，isSuspended() 仍为 true，会落入销毁分支防止泄漏。
      const keepMobileSubagents = Boolean(
        mobileSubagents && (
          (mobileSubagents.isSuspended?.()
            && value.relatedViewKind === "subagent"
            && value.relatedParentThreadId
            && value.relatedParentThreadId === mobileSubagents.parentThreadId)
          || (!desktop()
            && !mobileSubagents.isSuspended?.()
            && !value.relatedViewKind
            && !value.creating
            && value.threadId
            && value.threadId === mobileSubagents.parentThreadId)
        )
      );
      if (!keepMobileSubagents) { mobileSubagents?.dispose(); mobileSubagents = null; }
      finishDrag(false);
      contextKey = next;
      if (!contexts.has(next)) contexts.set(next, {
        key: next, value, tabs: new Map(), active: null, expanded: false, width: preferredWidth, scrollLeft: 0,
      });
      currentContext = contexts.get(next);
      currentContext.value = value;
      syncLayout();
    } else {
      currentContext.value = value;
      if (mobileSubagents?.isSuspended?.() && !value.relatedViewKind) {
        mobileSubagents.dispose();
        mobileSubagents = null;
      }
    }
    for (const context of contexts.values()) for (const record of context.tabs.values())
      record.renderer.setConnection?.(value.connected !== false);
    const active=currentContext.tabs.get(currentContext.active);
    if(active && ["launcher","records","task","subagents"].includes(active.item.kind)) active.renderer.updateContext?.();
    mobileTasks?.updateContext();
    mobileSubagents?.updateContext();
    mobile?.updateContext();
  }
  function openTab(item, { reveal = true, replace = null } = {}) {
    if (disposed) return;
    updateContext(); beforeOpen?.({keepMenu:item.kind==="task" || item.kind==="subagents"});
    const context = currentContext, tabs = context.tabs;
    if (reveal) context.expanded = true;
    const key = tabKey(item), existing = tabs.get(key);
    const replaced = replace?.item.kind === "launcher" && tabs.get(replace.key) === replace ? replace : null;
    if (existing) {
      if (item.kind === "side") existing.updateState?.(item, "related");
      selectTab(existing);
      if (item.kind === "file") void existing.renderer.openFile(item.path, item.line);
      else if (item.kind === "change") {
        if (!item.deferOpen) {
          existing.provisionalChange = false;
          existing.openChangeEpoch = (existing.openChangeEpoch || 0) + 1;
          void existing.renderer.openChange(item.file, item.list);
        }
      }
      else if (item.kind === "changes") existing.renderer.open("changes");
      else void existing.renderer.open();
      if (reveal) existing.renderer.focusComposer?.();
      if (replaced && replaced!==existing) closeTab(replaced.key,false,context);
      return existing;
    }
    const id = `${owner}-${++sequence}`;
    const threadTab = item.kind === "side" || item.kind === "subagent";
    const side = threadTab || item.kind === "side-creation";
    const taskPage = ["records","task","launcher"].includes(item.kind);
    const subagentsPage = item.kind === "subagents";
    // 用户要求 PC 只在外层标签显示“任务详情”，原生长名称保留在详情和标签提示，不挤压关闭按钮；
    // 原“任务记录”统一改名为“后台任务”，并新增“子智能体”列表标签页。
    const label = subagentsPage ? "子智能体" : taskPage ? ({records:"后台任务",task:"任务详情",launcher:"新标签页"})[item.kind]
      : side ? item.title : item.kind === "changes" ? "变更" : item.kind === "files" ? "打开文件"
      : `${displayWorkspaceName((item.path || item.file.path).split(/[\\/]/).at(-1))}${item.kind === "change" ? " · 变更" : ""}`;
    let title = item.kind === "change" ? `${sections.find(([name]) => name === item.file.section)?.[1] || "变更"}：${displayedPath(item.file)}`
      : item.path ? displayWorkspacePath(item.path) : item.kind === "task" ? item.title || label : label;
    const tab = node("div", "workspace-reader-tab");
    tab.setAttribute("role", "presentation");
    if (desktop() && currentContext?.expanded && !dock.hidden) {
      pulseTransientClass(tab, "workspace-reader-tab-entering", 200);
    }
    const button = control("", title, () => {
      if (!ownsTab()) return;
      selectTab(record);
      record.renderer.focusComposer?.();
    }, "workspace-reader-tab-select");
    button.id = `${id}-tab`; button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", id);
    const symbol = node("span", "workspace-reader-tab-icon");
    symbol.innerHTML = `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">${
      item.kind === "subagents" ? '<circle cx="10" cy="4.2" r="2.1"/><circle cx="5" cy="15" r="2.1"/><circle cx="15" cy="15" r="2.1"/><path d="M10 6.3V10M10 10H7A2 2 0 0 0 5 12v.9M10 10h3a2 2 0 0 1 2 2v.9"/>'
        : item.kind === "records" ? '<circle cx="10" cy="10" r="7"/><path d="M10 5v5l3 2"/>'
        : item.kind === "task" ? '<rect x="2" y="3" width="16" height="14" rx="2"/><path d="m5 7 3 3-3 3m6 0h3"/>'
        : item.kind === "launcher" ? '<path d="M5 10h10M10 5v10"/>'
        : side
        ? '<path d="M3 3.5h14v10H8l-4 3v-3H3z"/><path d="M6 7h8M6 10h5"/>'
        : item.kind === "changes" || item.kind === "change"
        ? '<rect x="4" y="2.5" width="12" height="15" rx="2"/><path d="M7 7h6M10 4v6M7 13h6"/>'
        : '<path d="M11.5 2.5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V7z"/><path d="M11 2.5V7h5"/>'}</svg>`;
    symbol.setAttribute("aria-hidden", "true");
    // 用户要求普通文件标签与文件树同形同色；文件导航、变更、任务与会话状态仍使用各自图标。
    if (item.kind === "file") applyWorkspaceFileIcon(symbol, item.path, { tab: true });
    const originalSymbol = symbol.innerHTML;
    let renderedSymbolMarkup = originalSymbol;
    let threadRunning = item.running === true, threadUnread = item.unread === true;
    let presentation = sessionStatusPresentation(item);
    let scheduledSummary = item.scheduledMessageSummary, scheduledRevision = item.scheduledMessageRevision ?? -1;
    const observedStates = new Map([["related", JSON.stringify(presentation)]]);
    const observedTitles = new Map([["pane", title], ["related", title]]);
    const updateThreadState = (state, source = "pane") => {
      const previous = JSON.stringify([presentation, threadRunning, threadUnread, scheduledSummary, scheduledRevision]);
      if (typeof state.running === "boolean") threadRunning = state.running;
      if (typeof state.unread === "boolean") threadUnread = state.unread;
      else if (typeof state.hasUnreadTurn === "boolean") threadUnread = state.hasUnreadTurn;
      if (Number.isSafeInteger(state.scheduledMessageRevision) && state.scheduledMessageRevision >= scheduledRevision) {
        scheduledRevision = state.scheduledMessageRevision;
        scheduledSummary = state.scheduledMessageSummary;
      }
      let next = normalizeSessionStatus(state.displayStatus);
      if (!next && (typeof state.running === "boolean" || typeof state.unread === "boolean"))
        next = sessionStatusPresentation({ running: threadRunning, hasUnreadTurn: threadUnread });
      if (next && ["idle", "scheduled"].includes(next.state) && scheduledRevision >= 0)
        next = sessionStatusPresentation({ scheduledMessageSummary: scheduledSummary });
      if (next) {
        const signature = JSON.stringify(next);
        // 目录重复返回旧状态时不覆盖同文档侧边面板的新状态；新读取还会由菜单的请求代次校验保护。
        if (observedStates.get(source) !== signature) {
          observedStates.set(source, signature); presentation = next;
        }
      }
      // 用户确认标签共用九种状态优先级；保留等待类型未知的兼容状态，低优先级信息不因显示被清除。
      const nextSymbolMarkup = presentation.icon ? icon(presentation.icon).innerHTML : originalSymbol;
      if (renderedSymbolMarkup !== nextSymbolMarkup) {
        renderedSymbolMarkup = nextSymbolMarkup;
        symbol.innerHTML = nextSymbolMarkup;
      }
      for (const name of ["occupied", "waiting", "approval", "reply", "active", "error", "background", "scheduled", "unread"])
        symbol.classList.toggle(name, presentation.state === name);
      symbol.classList.toggle("spinner", presentation.state === "active");
      symbol.setAttribute("data-state", presentation.state);
      button.title = presentation.state === "idle" ? title : `${title}，${presentation.label}`;
      button.setAttribute("aria-label", button.title);
      return previous !== JSON.stringify([presentation, threadRunning, threadUnread, scheduledSummary, scheduledRevision]);
    };
    if (threadTab) updateThreadState(item, "initial");
    const labelNode = node("span", "workspace-reader-tab-label", label);
    button.append(symbol, labelNode);
    const remove = control("×", `关闭${label}`, () => { if (ownsTab()) closeTab(key); }, "workspace-reader-tab-close");
    tab.append(button, remove);
    const view = node("section", "workspace-reader-view");
    view.id = id; view.setAttribute("role", "tabpanel"); view.setAttribute("aria-labelledby", button.id);
    if (replaced) tablist.insertBefore(tab,replaced.tab); else tablist.append(tab);
    views.append(view);
    let record = null;
    const retainsTab = () => !disposed && !!record && tabs.get(key) === record && contexts.get(context.key) === context
      && authorizationKey === authorizationIdentity();
    const ownsTab = () => retainsTab() && currentContext === context && context.key === identity();
    // 用户要求 PC 中键点击关闭标签；按下时阻止浏览器自动滚屏，松开后复用正常关闭，不关闭服务端会话。
    tab.addEventListener("mousedown", event => {
      if (event.button === 1 && ownsTab()) event.preventDefault();
    });
    tab.addEventListener("auxclick", event => {
      if (event.button !== 1 || !ownsTab()) return;
      event.preventDefault(); event.stopPropagation(); closeTab(key);
    });
    // 用户要求标签页支持右键菜单（关闭其他、关闭左侧、关闭右侧、关闭全部标签页）；复用公共 ui/popup.js，
    // 触发器挂在 tab 容器而非 role="tab" 按钮以免覆盖 aria-controls，关闭菜单时焦点仍回到标签按钮。
    tab.focus = options => { if (button.isConnected && !tab.hidden) button.focus(options); };
    function openTabContextMenu(position = null) {
      if (!ownsTab() || !desktop()) return;
      const order = [...context.tabs.keys()], index = order.indexOf(key);
      if (index < 0) return;
      tab.workspaceReaderTabMenu = owner;
      tab.popupClassName = "workspace-reader-tab-popup thread-row-popup";
      // 按方案 B 统一紧凑右键下限 112px（COMPACT_CONTEXT_MENU_MIN_WIDTH），随文案自适应撑开。
      tab.popupWidth = 112;
      tab.popupAutoWidth = true;
      tab.setAttribute("aria-label", `${labelNode.textContent || label}标签页操作`);
      tab.menuOptions = [
        {
          value: "closeOthers",
          label: "关闭其他标签页",
          icon: "closeOthers",
          disabled: order.length <= 1,
          action: () => {
            if (!ownsTab()) return;
            const others = [...context.tabs.keys()].filter(tabKey => tabKey !== key);
            if (others.length) closeTabs(others, { context, fallbackRecord: record });
          }
        },
        {
          value: "closeLeft",
          label: "关闭左侧标签页",
          icon: "closeLeft",
          disabled: index <= 0,
          action: () => {
            if (!ownsTab()) return;
            const currentOrder = [...context.tabs.keys()], currentIndex = currentOrder.indexOf(key);
            if (currentIndex > 0) closeTabs(currentOrder.slice(0, currentIndex), { context, fallbackRecord: record });
          }
        },
        {
          value: "closeRight",
          label: "关闭右侧标签页",
          icon: "closeRight",
          disabled: index >= order.length - 1,
          action: () => {
            if (!ownsTab()) return;
            const currentOrder = [...context.tabs.keys()], currentIndex = currentOrder.indexOf(key);
            if (currentIndex >= 0 && currentIndex < currentOrder.length - 1)
              closeTabs(currentOrder.slice(currentIndex + 1), { context, fallbackRecord: record });
          }
        },
        {
          value: "closeAll",
          label: "关闭全部标签页",
          icon: "closeCircle",
          separatorBefore: true,
          disabled: order.length === 0,
          action: () => {
            if (!ownsTab()) return;
            closeTabs([...context.tabs.keys()], { context });
          }
        }
      ];
      openPopup(tab, { position });
    }
    tab.addEventListener("contextmenu", event => {
      if (!ownsTab() || !desktop()) return;
      event.preventDefault(); event.stopPropagation();
      const hasPoint = Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
        && event.clientX >= 0 && event.clientY >= 0 && (event.clientX > 0 || event.clientY > 0);
      const touchOrPen = (event.pointerType === "touch" || event.pointerType === "pen") && hasPoint;
      const keyboardTrigger = !touchOrPen && (event.button === -1 || event.pointerType === "" || event.pointerId === -1 || !hasPoint);
      const position = keyboardTrigger ? null : { x: event.clientX, y: event.clientY };
      openTabContextMenu(position);
    });
    const embedded = { id, onClose: () => { if (ownsTab()) closeTab(key); },
      onOpenFile: (path, line) => { if (ownsTab()) openTab({ kind: "file", path, line, sourceThreadId: item.sourceThreadId, sourceProjectId: item.sourceProjectId }); },
      onOpenChange: (file, list) => { if (ownsTab()) openTab({ kind: "change", file, list, sourceProjectId: item.sourceProjectId }); } };
    // 后台标签的迟到读取只更新所属会话，不能从当前主会话借用 threadId/projectId；授权变化立即失效。
    const rendererOptions = { ...options, workspace: view, beforeOpen: undefined, embedded,
      // 侧边正文文件与跨项目引用文件固定使用原来源身份；切换主会话、新建项目或同名路径不能改借另一实例/项目。
      getContext: () => authorizationIdentity(context.value) !== authorizationIdentity() ? {}
        : item.sourceThreadId ? { ...context.value, threadId: item.sourceThreadId, creating: false, projectId: null }
        : item.sourceProjectId ? { ...context.value, threadId: null, creating: true, projectId: item.sourceProjectId }
        : context.value };
    // 每个标签保留自己的阅读 DOM、滚动和请求；详情不重复写变更列表的持久缓存。
    // 用户要求统一同文档多实例架构：PC 右侧子智能体与可写侧边会话统一挂载同文档 ConversationPane（零 iframe 冷启动、共享 WS 与 live-store）。
    const renderer = threadTab
      ? typeof options.mountConversationPane === "function"
        ? options.mountConversationPane({
          container: view,
          mode: item.kind,
          threadId: item.threadId,
          parentThreadId: context.value.threadId || null,
          initialTitle: item.title,
          initialState: item,
          callbacks: {
            onStateChange: state => {
              if (!retainsTab()) return;
              if (state.displayStatus !== undefined && normalizeSessionStatus(state.displayStatus) === null) return;
              // 用户要求侧边或子智能体确认关闭/删除后移除对应标签；后台标签也释放，保留其他会话、文件及当前焦点。
              if (threadTab && state.closed === true) { closeTab(key, false, context); return; }
              if (item.kind === "side") record.updateTitle(state.title, "pane");
              const changed = updateThreadState(state);
              if (changed && item.kind === "side") options.onSideThreadState?.(item.threadId, {
                displayStatus: presentation, running: threadRunning, hasUnreadTurn: threadUnread,
                ...(scheduledRevision >= 0 ? { scheduledMessageSummary: scheduledSummary, scheduledMessageRevision: scheduledRevision } : {})
              });
            },
            onOpenFile: (path, line, targetOptions = null) => {
              // 用户要求侧边正文文件打开在外层同级标签，保留原侧边面板、输入草稿和阅读位置；
              // 侧边输入区点击跨项目 `@file` 芯片时优先按来源 projectId 打开，否则沿用侧边线程上下文。
              if (ownsTab() && desktop() && context.active === key) {
                const crossProjectId = typeof targetOptions?.projectId === "string" && targetOptions.projectId.trim()
                  ? targetOptions.projectId.trim() : "";
                openTab(crossProjectId
                  ? { kind: "file", path, line, sourceProjectId: crossProjectId }
                  : { kind: "file", path, line, sourceThreadId: item.threadId });
              }
            },
            onThreadRead: threadId => {
              // 隐藏标签或可见侧边面板确认已读后，只要标签还保留就同步外层菜单和侧栏。
              if (retainsTab() && item.kind === "side") options.onSideThreadRead?.(threadId);
            }
          }
        })
        : { open() {}, updateTitle() {}, focusComposer() {}, setVisible() {}, dispose() {} }
      : item.kind === "side-creation" ? mountWorkspaceSideCreation(view)
      : item.kind === "launcher" ? mountTaskLauncher(view,rendererOptions.getContext,kind=>{
        if (!ownsTab() || context.active!==key) return;
        if (kind==="side") { if (options.createSideThread?.()) closeTab(key,false,context); }
        else if (["records","subagents","files","changes"].includes(kind)) openTab({kind},{replace:record});
      })
      : subagentsPage ? mountSubagentsView(view, {
        getContext: rendererOptions.getContext,
        read: options.readSubagents,
        getCachedSnapshot: options.getCachedSubagents,
        renderSubagentIcon: options.renderSubagentIcon,
        openSubagent: (agent, parentThreadId) => {
          if (ownsTab()) Promise.resolve(options.openSubagent?.(agent, parentThreadId)).catch(() => {});
        }
      })
      : taskPage ? mountTaskView(view,{item,getContext:rendererOptions.getContext,read:options.readTasks,
        stop:options.stopTask,pending:stopRequests,openTask:task=>{if(ownsTab())openTask(task);}})
      : item.kind === "changes" || item.kind === "change"
      ? mountSessionToolPages({ ...rendererOptions, cache: item.kind === "changes" ? options.cache : null })
      : mountSessionFiles(rendererOptions);
    record = { key, item, tab, button, view, renderer, lastActiveAt: ++activeSequence, openContextMenu: openTabContextMenu,
      updateState(value, source = "related") {
        if (item.kind === "side" && retainsTab())
          updateThreadState({ ...value, displayStatus: sessionStatusPresentation(value) }, source);
      },
      updateTitle(value, source) {
        if (item.kind !== "side" || !retainsTab() || typeof value !== "string") return false;
        const next = value.trim();
        if (!next || Array.from(next).length > 200) return false;
        if (observedTitles.has(source)) {
          // 只同步该来源自身变化的名称；重复的面板状态或菜单缓存不能回退另一来源已确认的新名称。
          if (observedTitles.get(source) === next) return false;
          observedTitles.set(source, next);
        }
        if (next === title) return false;
        // 命名只更新原标签及其辅助说明，不重建同文档面板，保留侧边草稿、阅读位置和执行/未读标记。
        title = item.title = next; labelNode.textContent = next;
        remove.title = `关闭${next}`; remove.setAttribute("aria-label", remove.title);
        renderer.updateTitle?.(next);
        updateThreadState({});
        return true;
      } };
    if (replaced) {
      // 选择入口后在原位置替换新标签；其余标签的 DOM、顺序、滚动和草稿都不能重建。
      const ordered=[...tabs];tabs.clear();
      for(const [k,v] of ordered){if(k===replaced.key)tabs.set(key,record);tabs.set(k,v);}
    } else tabs.set(key, record);
    selectTab(record);
    if(replaced)closeTab(replaced.key,false,context);
    if (side) {
      renderer.open();
      if (reveal) renderer.focusComposer?.();
    }
    else if (item.kind === "changes") renderer.open("changes");
    else if (item.kind === "change") {
      if (!item.deferOpen) {
        record.openChangeEpoch = (record.openChangeEpoch || 0) + 1;
        void renderer.openChange(item.file, item.list);
      }
    }
    else if (item.kind === "files" || taskPage || subagentsPage) void renderer.open();
    else void renderer.openFile(item.path, item.line);
    return record;
  }
  function disposeActiveMobileSubagents() {
    // 仅销毁非挂起的移动端列表整页，避免与文件/变更/后台任务整页互相覆盖及 inert 互锁；
    // 挂起态（isSuspended=true）代表已进入只读子智能体详情 H2，保留以便从详情打开文件返回后仍可退回 H1。
    if (mobileSubagents && !mobileSubagents.isSuspended?.()) {
      mobileSubagents.dispose();
      mobileSubagents = null;
      mobileSubagentsOverlayActive = false;
    }
  }
  function open(name, { projectId = null } = {}) {
    if (!["files", "changes"].includes(name)) return;
    updateContext();
    const crossProjectId = typeof projectId === "string" && projectId
      && (currentContext?.value?.threadId || projectId !== (currentContext?.value?.projectId || ""))
      ? projectId : "";
    if (desktop()) {
      openTab({ kind: name, ...(crossProjectId ? { sourceProjectId: crossProjectId } : {}) });
    } else {
      ++mobileOpenChangeEpoch;
      disposeActiveMobileSubagents();
      mobileTasks?.dispose();
      mobileTasks = null;
      mobileSwitchDepth++;
      try {
        applyMobileOverride(crossProjectId ? { projectId: crossProjectId } : null);
        mobilePages().open(name);
      } finally {
        mobileSwitchDepth--;
      }
    }
  }
  function taskPageFor(item){
    if(disposed)return;
    updateContext();
    if(!currentContext?.value.threadId || currentContext.value.creating)return;
    if(desktop())return openTab(item);
    // 先推进移动端打开代次、释放互斥覆盖层并经 beforeOpen 关闭侧栏/弹层，再挂载后台任务页并锁工作区，避免迟到 openChange 反杀或备份脏 inert。
    ++mobileOpenChangeEpoch;
    disposeActiveMobileSubagents();
    mobile?.hide?.();
    beforeOpen?.();
    if (mobileTasks?.isClosing?.()) {
      mobileTasks.dispose();
      mobileTasks = null;
    }
    mobileTasks ||= mountMobileTaskView(workspace,{getContext:() => getContext() || {},read:options.readTasks,
      stop:options.stopTask,pending:stopRequests,
      onOverlayChange: active => {
        mobileTasksOverlayActive = active === true;
        options.onMobileOverlayChange?.(hasActiveMobileOverlay());
      },
      onClose: ({ restoreFocus = false } = {}) => {
        mobileTasks = null;
        mobileTasksOverlayActive = false;
        if (restoreFocus && !desktop() && !disposed) trigger.focus?.();
      }});
    mobileTasks.open(item);
  }
  function openTask(task){
    if(typeof task?.id==="string" && task.id) return taskPageFor({kind:"task",taskId:task.id,title:task.name || "后台任务"});
  }
  function openSubagents() {
    if (disposed) return;
    updateContext();
    // 关联会话整页（侧边/只读子智能体）中不嵌套打开子智能体列表，防止层级遮挡或会话身份错配。
    if (!currentContext?.value.threadId || currentContext.value.creating
        || currentContext.value.subagentsEnabled === false || currentContext.value.relatedViewKind) return;
    if (desktop()) return openTab({ kind: "subagents" });
    if (mobileSubagents) {
      if (mobileSubagents.isClosing?.()) {
        mobileSubagents.dispose();
        mobileSubagents = null;
      } else {
        return;
      }
    }
    // 打开移动端列表整页（z-index:200）前先推进移动端打开代次并收起更高层级的后台任务或文件/变更整页，防止迟到 openChange 反杀与 inert 互锁。
    ++mobileOpenChangeEpoch;
    mobileTasks?.dispose();
    mobileTasks = null;
    mobile?.hide?.();
    beforeOpen?.({ keepMenu: true });
    mobileSubagents = mountMobileSubagentsView(workspace, {
      getContext: () => getContext() || {},
      read: options.readSubagents,
      getCachedSnapshot: options.getCachedSubagents,
      renderSubagentIcon: options.renderSubagentIcon,
      openSubagent: (agent, parentThreadId) => options.openSubagent?.(agent, parentThreadId),
      canResume: () => !desktop(),
      beforeResume: () => {
        // 从只读详情恢复列表整页前同步推进打开代次并冲刷残留的后台任务/文件/变更退出定时器，防止迟到 openChange 或退场兜底误还原 inert。
        ++mobileOpenChangeEpoch;
        mobileTasks?.dispose();
        mobileTasks = null;
        mobile?.hide?.();
      },
      onOverlayChange: (active, { notify = true } = {}) => {
        mobileSubagentsOverlayActive = active === true;
        if (notify) options.onMobileOverlayChange?.(hasActiveMobileOverlay());
      },
      onClose: ({ restoreFocus = false } = {}) => {
        mobileSubagents = null;
        mobileSubagentsOverlayActive = false;
        if (restoreFocus && !desktop() && !disposed) trigger.focus?.();
      },
    });
  }
  function openFile(path, line, { threadId = null, projectId = null } = {}) {
    if (disposed || typeof path !== "string" || !path) return;
    updateContext();
    // 仅跨会话（侧边/子智能体）或跨项目引用定位时写入 sourceThreadId / sourceProjectId；同上下文保持原 tabKey 不重复建标签。
    const crossThreadId = typeof threadId === "string" && threadId && threadId !== currentContext?.value?.threadId
      ? threadId : "";
    const crossProjectId = !crossThreadId && typeof projectId === "string" && projectId
      && (currentContext?.value?.threadId || projectId !== (currentContext?.value?.projectId || ""))
      ? projectId : "";
    if (desktop()) {
      openTab({
        kind: "file",
        path,
        line,
        ...(crossThreadId ? { sourceThreadId: crossThreadId } : {}),
        ...(crossProjectId ? { sourceProjectId: crossProjectId } : {})
      });
    } else {
      ++mobileOpenChangeEpoch;
      disposeActiveMobileSubagents();
      mobileTasks?.dispose();
      mobileTasks = null;
      mobileSwitchDepth++;
      try {
        applyMobileOverride(crossThreadId ? { threadId: crossThreadId } : crossProjectId ? { projectId: crossProjectId } : null);
        mobilePages().openFile(path, line);
      } finally {
        mobileSwitchDepth--;
      }
    }
  }
  // OPT-011：供引用「定位原内容」直接打开对应变更 Diff 标签或手机详情页；
  // 多仓场景自动剥离 repository/ 前缀，并真实校验差异是否存在，不存在时自动关闭空标签并返回 false 供降级打开文件。
  async function openChange(path, { section = "", repository = "", line = null, projectId = null } = {}) {
    if (disposed || typeof path !== "string" || !path) return false;
    updateContext();
    const repo = typeof repository === "string" ? repository.replace(/\/+$/u, "") : "";
    let repoPath = path.replaceAll("\\", "/");
    if (repo && repoPath.startsWith(`${repo}/`)) {
      repoPath = repoPath.slice(repo.length + 1);
    }
    const target = {
      path: repoPath,
      section: section || "unstaged",
      repository: repo,
      ...(Number.isSafeInteger(line) && line > 0 ? { line } : {})
    };
    const crossProjectId = typeof projectId === "string" && projectId
      && (currentContext?.value?.threadId || projectId !== (currentContext?.value?.projectId || ""))
      ? projectId : "";
    if (desktop()) {
      const ctx = currentContext;
      const itemSpec = { kind: "change", file: target, ...(crossProjectId ? { sourceProjectId: crossProjectId } : {}) };
      const key = tabKey(itemSpec);
      const hadExisting = Boolean(ctx?.tabs?.has(key));
      const record = openTab({ ...itemSpec, deferOpen: true });
      if (!record?.renderer?.openChange) return false;
      // 回归防护（P1-3）：新建临时变更标签在 record 上标记 provisionalChange，
      // 避免并发双击“已无差异”新变更文件时后发请求因 hadExisting=true 跳过关标签而残留空标签；
      // 任一次 openChange 确认命中真实差异后立即清除该标记。
      if (!hadExisting) record.provisionalChange = true;
      // 回归防护（Fix-2 / P1-6）：为桌面端每个变更标签维护 per-record openChangeEpoch，
      // 双击同一变更文件触发并发 openChange 时，旧请求中止返回 false 不得反杀新请求正在加载的标签。
      const openEpoch = (record.openChangeEpoch || 0) + 1;
      record.openChangeEpoch = openEpoch;
      const loaded = await record.renderer.openChange(target);
      if (!loaded) {
        if (openEpoch === record.openChangeEpoch && record.provisionalChange && ctx?.tabs?.get(record.key) === record) {
          closeTab(record.key, false, ctx);
        }
        return false;
      }
      record.provisionalChange = false;
      return true;
    }
    const openEpoch = ++mobileOpenChangeEpoch;
    disposeActiveMobileSubagents();
    mobileTasks?.dispose();
    mobileTasks = null;
    // 回归防护（P1-4）：mobileSwitchDepth 仅包裹同步写入 mobileOverride 与同步切页前缀，绝不跨越 await，
    // 确保异步加载期间用户按返回/Esc/Android 返回退出覆盖层时 onOverlayChange(false) 正常清零 mobileOverride；
    // 并在 finally 兜底：若同步切页未激活覆盖层，立即清理 mobileOverride 防止跨项目上下文泄漏。
    let openPromise;
    mobileSwitchDepth++;
    try {
      applyMobileOverride(crossProjectId ? { projectId: crossProjectId } : null);
      openPromise = mobilePages().openChange(target);
    } finally {
      mobileSwitchDepth--;
      if (!mobileToolsOverlayActive && !mobileSwitchDepth) clearStaleMobileOverride();
    }
    const loaded = await openPromise;
    if (!loaded) {
      // 回归防护（W5-4）：仅当本次仍为移动端最新打开意图时才隐藏变更页并清理覆盖上下文，
      // 防止异步刷新期间用户已切换到另一变更/文件后被旧请求的 false 返回反杀关闭新页面。
      if (openEpoch === mobileOpenChangeEpoch) {
        mobile?.hide?.();
        clearStaleMobileOverride();
      }
      return false;
    }
    return true;
  }
  // OPT-011：手机端吸底「返回会话」按钮一键同步关闭全屏文件/变更/后台任务整页，立即解除主会话 inert 并同步浮层回调。
  function closeAllMobileScreens() {
    if (disposed) return;
    ++mobileOpenChangeEpoch;
    disposeActiveMobileSubagents();
    mobileTasks?.dispose();
    mobileTasks = null;
    mobile?.hide?.();
    clearStaleMobileOverride();
    options.onMobileOverlayChange?.(hasActiveMobileOverlay());
  }
  // OPT-011：定位隐藏中的右侧侧边/子智能体标签页并展开面板，便于跨面板引用跳转。
  function activateThreadTab(threadId) {
    if (disposed || !desktop() || typeof threadId !== "string" || !threadId || !currentContext) return false;
    for (const record of currentContext.tabs.values()) {
      if ((record.item.kind === "side" || record.item.kind === "subagent") && record.item.threadId === threadId) {
        currentContext.expanded = true;
        selectTab(record);
        return true;
      }
    }
    return false;
  }
  function openThreadTab(item, kind, { reveal = true } = {}) {
    if (!desktop() || disposed || typeof item?.id !== "string" || !/^[A-Za-z0-9_-]{1,120}$/.test(item.id)) return false;
    const parentThreadId = getContext()?.threadId;
    if (!parentThreadId || item.id === parentThreadId) return false;
    // 用户要求 PC 子会话与侧边会话一样和主聊天并排，共用文件/变更标签栏；
    // 按会话类型和 ID 复用已有标签，不切换主会话、不重载或重发，手机和 Android 继续走整页。
    const title = kind === "subagent" ? item.name || item.title || "子智能体" : item.title || item.name || "侧边会话";
    openTab({ kind, threadId: item.id, title: String(title),
      ...(typeof item.ephemeral === "boolean" ? { ephemeral: item.ephemeral } : {}),
      unread: item.hasUnreadTurn === true || item.unread === true,
      running: item.running === true || kind === "subagent" && item.status === "active",
      displayStatus: sessionStatusPresentation(item),
      scheduledMessageSummary: item.scheduledMessageSummary,
      scheduledMessageRevision: item.scheduledMessageRevision }, { reveal });
    return true;
  }
  function openSideThread(item, options) { return openThreadTab(item, "side", options); }
  function openSubagent(item, options) { return openThreadTab(item, "subagent", options); }
  function openSideCreation({ requestId, onClose }) {
    if (!desktop() || disposed || !getContext()?.threadId) return null;
    // 用户要求 PC 新建也直接进入右侧标签：这里只展示原操作的等待状态，不另发创建请求、不禁用主聊天。
    const record = openTab({ kind: "side-creation", requestId, title: "新建侧边会话", onClose });
    const context = currentContext, tabs = context.tabs;
    return {
      isVisible: () => !disposed && currentContext === context && context.key === identity()
        && desktop() && context.expanded,
      update(unknown, detail = {}) {
        if (tabs.get(record.key) === record) record.renderer.update(unknown, detail);
      },
      close() {
        if (tabs.get(record.key) === record) closeTab(record.key, false, context);
      }
    };
  }
  function finishDrag(persist) {
    if (!drag) return;
    const previous = drag; drag = null;
    workspace.classList.remove("workspace-reader-resizing");
    if (separator.hasPointerCapture?.(previous.pointer)) separator.releasePointerCapture(previous.pointer);
    try {
      resize(persist ? previous.current : currentContext?.width ?? preferredWidth, persist);
    } finally {
      endHostWidthDrag(previous.anchorToken);
    }
  }
  separator.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    if (readerMotion) finishReaderMotion({ completeExit: readerMotion.kind === "exit", settleLayout: true });
    // 拖拽开始时锁定单个基准锚点，连续 pointermove 期间始终对齐该锚点，避免逐帧重采造成累积漂移。
    const anchorToken = beginHostWidthDrag();
    const width = resize();
    drag = { pointer: event.pointerId, x: event.clientX, width, current: width, anchorToken };
    separator.setPointerCapture(event.pointerId);
    workspace.classList.add("workspace-reader-resizing");
  });
  separator.addEventListener("pointermove", event => {
    if (!drag || drag.pointer !== event.pointerId) return;
    drag.current = resize(drag.width + drag.x - event.clientX);
  });
  separator.addEventListener("pointerup", event => { if (drag?.pointer === event.pointerId) finishDrag(true); });
  separator.addEventListener("pointercancel", () => finishDrag(false));
  separator.addEventListener("lostpointercapture", () => finishDrag(false));
  separator.addEventListener("dblclick", () => resize(480, true));
  separator.addEventListener("keydown", event => {
    const width = Number(separator.getAttribute("aria-valuenow"));
    const bounds = widthBounds();
    // 分隔线也可用方向键每次调整 20px，Home/End 到两端，避免只能靠鼠标拖动。
    const next = { ArrowLeft: width + 20, ArrowRight: width - 20, Home: bounds.minimum, End: bounds.maximum }[event.key];
    if (next == null) return;
    event.preventDefault();
    if (readerMotion) finishReaderMotion({ completeExit: readerMotion.kind === "exit", settleLayout: true });
    resize(next, true);
  });
  tablist.addEventListener("wheel", event => {
    if (event.ctrlKey || event.metaKey || tablist.scrollWidth <= tablist.clientWidth) return;
    // 用户要求标签栏滚轮横向浏览：保留触控板主滚动方向，普通竖向滚轮映射到横向。
    // deltaMode 为行时按 16px/行转换，为页时按标签栏可见宽度转换；缩放手势仍交给浏览器。
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (!delta) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? tablist.clientWidth : 1;
    event.preventDefault();
    tablist.scrollLeft = Math.max(0, Math.min(tablist.scrollWidth - tablist.clientWidth, tablist.scrollLeft + delta * unit));
  }, { passive: false });
  tablist.addEventListener("keydown", event => {
    const records = [...(currentContext?.tabs.values() || [])], index = records.findIndex(record => record.button === event.target);
    if (index < 0 || event.altKey || event.ctrlKey || event.metaKey) return;
    const next = { ArrowLeft: (index - 1 + records.length) % records.length,
      ArrowRight: (index + 1) % records.length, Home: 0, End: records.length - 1 }[event.key];
    if (next != null) { event.preventDefault(); selectTab(records[next], true); }
    else if (event.key === "Delete") { event.preventDefault(); closeTab(records[index].key); }
    else if (event.key === "ContextMenu" || event.shiftKey && event.key === "F10") {
      event.preventDefault(); records[index].openContextMenu?.(null);
    }
  });
  dock.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]")) return;
    if (activePopup?.trigger && (activePopup.trigger.workspaceReaderTabMenu === owner || dock.contains?.(activePopup.trigger) === true)) {
      event.preventDefault(); event.stopPropagation(); closePopup(true);
      return;
    }
    const activeRecord = currentContext?.tabs.get(currentContext.active);
    // 优先经由宿主注入的单一 overlay-coordinator 仲裁当前面板及全局浮层（tooltip 10 -> popup 20 -> datetime 30 -> model 40 -> skill 45），
    // 不再保留平行的 renderer.handleEscape 分支，同时遵守 root 模块不直接依赖 core/ 的分层边界。
    if (typeof options.handleOverlayEscape === "function"
        && options.handleOverlayEscape(event, { preferredOwnerPaneId: activeRecord?.renderer?.id || null })) {
      event.stopPropagation();
      return;
    }
    // 存在日期时间选择器或全局用量提示等外层浮层时，放行冒泡交由 global-input.js 先关闭浮层，不提前收起标签栏。
    if ((typeof activeDateTimePicker !== "undefined" && activeDateTimePicker)
        || document.querySelector?.(".context-usage-tooltip, .claude-usage-tooltip")) return;
    // 用户取消会话标签的 Esc 收起；标签栏聚焦时也保持原页面，并阻止冒泡误操作主会话。
    if (["side", "subagent"].includes(activeRecord?.item.kind)) {
      event.stopPropagation();
      return;
    }
    event.preventDefault(); event.stopPropagation(); hidePanel();
  });
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
    if (readerMotion) finishReaderMotion({ completeExit: readerMotion.kind === "exit", settleLayout: true });
    if (desktop() && currentContext?.expanded && !drag) resize();
  }) : null;
  observer?.observe(workspace);
  const sidebar = workspace.querySelector(":scope > .sidebar");
  if (sidebar) observer?.observe(sidebar);
  const onDesktopMediaChange = () => syncLayout({ animate: false });
  desktopMedia.addEventListener("change", onDesktopMediaChange);
  updateContext();
  function findContextForTarget(target = null) {
    if (disposed) return null;
    if (!target || (!target.threadId && !target.projectId)) return currentContext;
    const targetThreadId = typeof target.threadId === "string" ? target.threadId : "";
    const targetProjectId = !targetThreadId && typeof target.projectId === "string" ? target.projectId : "";
    const auth = authorizationKey || authorizationIdentity();
    for (const ctx of contexts.values()) {
      if (authorizationIdentity(ctx.value) !== auth) continue;
      if (targetThreadId && ctx.value?.threadId === targetThreadId) return ctx;
      if (targetProjectId && ctx.value?.creating && ctx.value?.projectId === targetProjectId) return ctx;
    }
    if (currentContext && authorizationIdentity(currentContext.value) === auth) {
      if (targetThreadId && currentContext.value?.threadId === targetThreadId) return currentContext;
      if (targetProjectId && currentContext.value?.creating && currentContext.value?.projectId === targetProjectId) return currentContext;
    }
    return null;
  }
  function getOpenFilePaths(target = null) {
    const context = findContextForTarget(target);
    if (!context?.tabs?.size) return [];
    const records = [...context.tabs.values()]
      .filter(record => record?.item?.kind === "file" || record?.item?.kind === "change")
      .sort((left, right) => {
        const leftActive = left.key === context.active ? 1 : 0;
        const rightActive = right.key === context.active ? 1 : 0;
        if (leftActive !== rightActive) return rightActive - leftActive;
        return (right.lastActiveAt || 0) - (left.lastActiveAt || 0);
      });
    const seen = new Set();
    const paths = [];
    for (const record of records) {
      const rawPath = record.item.kind === "file"
        ? record.item.path
        : (record.item.file?.repository
          ? `${record.item.file.repository}/${record.item.file.path}`
          : record.item.file?.path);
      const normalized = typeof rawPath === "string" ? rawPath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "") : "";
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      paths.push(normalized);
    }
    return paths;
  }
  function getCachedChanges(target = null) {
    if (disposed) return [];
    const context = findContextForTarget(target);
    const seen = new Set();
    const list = [];
    const appendFrom = entries => {
      if (!Array.isArray(entries)) return;
      for (const entry of entries) {
        const path = typeof entry?.path === "string" ? entry.path.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "") : "";
        if (!path || seen.has(path)) continue;
        seen.add(path);
        list.push({ path, status: typeof entry?.status === "string" && entry.status ? entry.status : "M" });
      }
    };
    if (context?.tabs?.size) {
      const changesTab = context.tabs.get(tabKey({ kind: "changes" }));
      appendFrom(changesTab?.renderer?.getCachedChanges?.(target));
    }
    if (!list.length) {
      appendFrom(mobile?.getCachedChanges?.(target));
    }
    return list;
  }
  return {
    open, openFile, openChange, closeAllMobileScreens, activateThreadTab, openSideThread, openSubagent, openSubagents, openSideCreation, updateContext,
    getOpenFilePaths, getCachedChanges,
    openTask,openTaskRecords:()=>taskPageFor({kind:"records"}),
    hasMobileOverlay: hasActiveMobileOverlay,
    hasSuspendedMobileSubagents: (parentThreadId = null) => !disposed && !desktop()
      && Boolean(mobileSubagents?.isSuspended?.()
        && (!parentThreadId || mobileSubagents.parentThreadId === parentThreadId)),
    hideMobileOverlays() {
      if (disposed) return;
      ++mobileOpenChangeEpoch;
      mobileTasks?.dispose();
      mobileTasks = null;
      mobile?.hide?.();
      clearStaleMobileOverride();
    },
    preparePopState(event) {
      if (!disposed) mobileSubagents?.handlePopState?.(event);
    },
    onRelatedExitFinished() {
      if (!disposed) mobileSubagents?.onExitTransitionFinished?.();
    },
    updateSubagents(data, loadedAtMs = Date.now()) {
      if (disposed || !data?.threadId || authorizationKey !== authorizationIdentity()) return;
      for (const context of contexts.values()) {
        if (authorizationIdentity(context.value) !== authorizationKey || context.value.threadId !== data.threadId) continue;
        context.tabs.get(tabKey({ kind: "subagents" }))?.renderer.applySnapshot?.(data, loadedAtMs);
      }
      if (mobileSubagents?.parentThreadId === data.threadId) {
        mobileSubagents.applySnapshot(data, loadedAtMs);
      }
    },
    workspaceChanged(watchId) {
      if (disposed) return;
      for (const context of contexts.values()) for (const record of context.tabs.values())
        record.renderer.workspaceChanged?.(watchId);
      mobile?.workspaceChanged?.(watchId);
    },
    updateThreadTitle(threadId, title, source) {
      if (disposed || authorizationKey !== authorizationIdentity()) return false;
      let changed = false;
      for (const context of contexts.values()) {
        if (authorizationIdentity(context.value) !== authorizationKey) continue;
        changed = context.tabs.get(tabKey({ kind: "side", threadId }))?.updateTitle(title, source) || changed;
      }
      return changed;
    },
    updateThreadStatus(threadId, snapshot) {
      if (disposed || authorizationKey !== authorizationIdentity()) return;
      for (const context of contexts.values()) {
        if (authorizationIdentity(context.value) !== authorizationKey) continue;
        context.tabs.get(tabKey({ kind: "side", threadId }))?.updateState(snapshot, "related");
      }
    },
    closeThread(threadId, kind = "side", parentThreadId = getContext()?.threadId) {
      if (disposed || authorizationKey !== authorizationIdentity()) return;
      // 关闭回执可能在用户切换主会话后到达，只释放原所属主会话的标签，不能借用当前上下文。
      // 原生确认关闭传 null，按会话 ID 清理当前授权下所有保留标签，不依赖菜单是否已登记父关联。
      for (const context of contexts.values())
        if ((parentThreadId === null || context.value.threadId === parentThreadId)
            && authorizationIdentity(context.value) === authorizationKey)
          closeTab(tabKey({ kind, threadId }), parentThreadId !== null && context === currentContext, context);
    },
    removeThreadContext(threadId) {
      if (disposed || !threadId || authorizationKey !== authorizationIdentity()) return;
      const closed = [];
      let affectedCurrent = false;
      for (const [key, context] of [...contexts.entries()]) {
        if (authorizationIdentity(context.value) !== authorizationKey) continue;
        if (context.value.threadId === threadId) {
          if (currentContext === context) closePanelPopup();
          context.active = null;
          context.expanded = false;
          for (const record of context.tabs.values()) {
            record.renderer.dispose();
            record.tab.remove();
            record.view.remove();
            closed.push(record);
          }
          context.tabs.clear();
          contexts.delete(key);
          if (currentContext === context) {
            currentContext = null;
            affectedCurrent = true;
          }
        } else {
          for (const kind of ["side", "subagent"]) {
            closeTab(tabKey({ kind, threadId }), false, context);
          }
        }
      }
      if (mobileSubagents && (mobileSubagents.parentThreadId === threadId || affectedCurrent)) {
        mobileSubagents.dispose();
        mobileSubagents = null;
        mobileSubagentsOverlayActive = false;
      }
      if (affectedCurrent) {
        ++mobileOpenChangeEpoch;
        mobileTasks?.dispose();
        mobileTasks = null;
        mobile?.hide?.();
        clearStaleMobileOverride();
        syncLayout();
      }
      for (const record of closed) record.item.onClose?.();
    },
    close: () => desktop() ? hidePanel() : mobileSubagents ? mobileSubagents.back() : mobileTasks ? mobileTasks.back() : mobile?.close(),
    dispose(options = undefined) {
      if (disposed) return;
      finishReaderMotion({ completeExit: false });
      finishDrag(false);
      mobileTasks?.dispose();mobileTasks=null;
      mobileSubagents?.dispose();mobileSubagents=null;
      mobileSubagentsOverlayActive=false;mobileTasksOverlayActive=false;mobileToolsOverlayActive=false;
      stopRequests.clear();clearContexts(options); mobile?.dispose(); disposed = true;
      observer?.disconnect(); desktopMedia.removeEventListener("change", onDesktopMediaChange);
      toggle.remove(); dock.remove(); workspace.classList.remove("workspace-reader-open", "workspace-reader-resizing", "workspace-reader-entering", "workspace-reader-closing", "workspace-reader-instant");
      workspace.style.removeProperty("--workspace-reader-width");
    }
  };
}

function mountWorkspaceSideCreation(workspace) {
  const status = node("div", "side-creation-status");
  status.setAttribute("role", "status");
  const spinner = node("span", "spinner"), message = node("p", "", "正在创建侧边会话…");
  spinner.setAttribute("aria-hidden", "true");
  if (typeof icon === "function") spinner.append(icon("sessionActive"));
  let clearAction = null;
  const clearBtn = typeof createButton === "function"
    ? createButton({
      label: "已核对，解除锁定",
      ariaLabel: "确认已核对关联会话列表并解除新建锁定",
      variant: "secondary",
      size: "sm",
      onClick: () => clearAction?.()
    })
    : (() => {
      const btn = node("button", "ghost-button", "已核对，解除锁定");
      btn.type = "button";
      btn.setAttribute("aria-label", "确认已核对关联会话列表并解除新建锁定");
      btn.onclick = () => clearAction?.();
      return btn;
    })();
  clearBtn.hidden = true;
  status.append(spinner, message, clearBtn); workspace.append(status);
  return {
    open() {},
    update(unknown, detail = {}) {
      const customMessage = typeof detail?.message === "string" ? detail.message.trim() : "";
      message.textContent = unknown
        ? (customMessage || "正在确认创建结果，可继续使用主会话。")
        : "正在创建侧边会话…";
      spinner.hidden = unknown;
      clearAction = unknown && detail?.terminalUnknown === true && typeof detail?.onConfirmClear === "function"
        ? detail.onConfirmClear : null;
      clearBtn.hidden = !clearAction;
    },
    dispose() { status.remove(); }
  };
}

export function mountWorkspacePreview(options, target) {
  // 独立预览复用原有文件/差异渲染器，只接收固定来源；不加载聊天，不创建新的原生会话。
  const embedded = { id: "independent-preview", onClose() {} };
  const renderer = target.kind === "change"
    ? mountSessionToolPages({ ...options, embedded })
    : mountSessionFiles({ ...options, embedded });
  const open = () => target.kind === "change"
    ? renderer.openChange({ path: target.path, section: target.section, repository: target.repository || "" })
    : renderer.openFile(target.path, target.line);
  renderer.setVisible?.(true);
  void open();
  return { dispose: () => renderer.dispose(), refresh: open };
}

function mountSessionToolPages({ workspace, trigger, getContext, beforeOpen, beforeOverlayOpen = null, onUnauthorized, openImagePreview, openVideoPreview, copyText, cache, onFileContextMenu, onOverlayExitStart = null, onOverlayReenter = null, onOverlayChange = null, embedded = null, isAvailable = () => true, request: transport = requestRemote }) {
  let projectFiles = null, activeImagePreview = null;
  const closeImagePreview = () => { activeImagePreview?.close?.(); activeImagePreview = null; };
  let disposed = false, opened = false, activePage = "changes", detailVisible = false, contextKey = "";
  let changesOverlayActive = false, filesOverlayActive = false, lastOverlayActive = false;
  const emitOverlay = () => {
    if (embedded) return;
    const next = changesOverlayActive || filesOverlayActive;
    if (next === lastOverlayActive) return;
    lastOverlayActive = next;
    onOverlayChange?.(next);
  };
  let changesEpoch = 0, detailEpoch = 0, changesController = null, detailController = null;
  let files = [], selectedFile = null, changesLoaded = false, openingChange = null;
  let returnView = null, wrapDiff = false, pageExitHandle = null, detailExitHandle = null, restoreFocusOnPageExit = true;
  let inertLocked = false, backPending = false, directDetail = false;
  const lockOwner = Symbol("mobile-changes-view");
  const resetBackPending = () => {
    backPending = false;
    backToConversation.disabled = false;
    backToFiles.disabled = false;
  };
  let project = null, displayedProject = null, detailRecord = null, authorized = true, projectSequence = 0;
  let legacyChangesUntil = 0;
  let visible = !embedded, online = getContext()?.connected !== false, suspended = false;
  let liveTimer = null, liveRunning = false, livePending = false, liveFresh = false, liveManual = false, liveVersion = 0;
  let liveInterval = 5000, watchId = "", deferredList = null, deferredDetail = null;
  const projects = new Map(), cacheReads = new Set(), cacheMutations = new Map();
  const controllers = new Set(), activePressCleanups = new Set();
  const clearActiveLongPresses = () => {
    for (const cleanup of [...activePressCleanups]) cleanup();
    activePressCleanups.clear();
  };
  const navigationOwner = Math.random().toString(36).slice(2);
  const historyKey = "elvesTools";
  const pageTitles = { changes: "变更" };
  const fileTriggers = new Map();
  const panel = node("section", "session-tools-screen");
  panel.id = embedded ? `${embedded.id}-changes` : "session-tools-screen";
  panel.hidden = true;
  panel.setAttribute("aria-labelledby", embedded ? `${panel.id}-title` : "session-tools-title");
  panel.setAttribute("tabindex", "-1");
  const heading = node("header", "session-tools-heading");
  const headingCopy = node("div", "session-tools-heading-copy");
  const pageTitle = node("h1", "", "变更");
  pageTitle.id = embedded ? `${panel.id}-title` : "session-tools-title";
  const rootLocation = createWorkspaceLocation("当前会话工作目录");
  const backToConversation = createButton({
    label: "返回",
    ariaLabel: "返回会话",
    variant: "text",
    size: "md",
    className: "session-tools-back",
    onClick: requestBack
  });
  // 用户要求第一阶段补充手动刷新；两页只增加同一个刷新动作，不增加审阅或 Git 写操作。
  const refreshListButton = control("", "刷新变更", () => scheduleLive(0, true, true), "icon-button session-tools-refresh");
  refreshListButton.append(icon("retry"));
  headingCopy.append(pageTitle, rootLocation.element);
  heading.append(headingCopy, refreshListButton, backToConversation);
  const pageBodies = new Map();
  for (const [name, label] of [["changes", "变更"]]) {
    const body = node("section", `session-tools-page session-tools-${name}`);
    body.id = embedded ? `${embedded.id}-${name}-body` : `session-tools-${name}`;
    body.setAttribute("aria-label", label);
    body.hidden = name !== activePage;
    pageBodies.set(name, body);
  }
  panel.append(heading, ...pageBodies.values());
  const detailPanel = node("section", "session-tools-screen session-tools-file-screen");
  detailPanel.id = embedded ? `${embedded.id}-detail` : "session-tools-file-screen"; detailPanel.hidden = true; detailPanel.inert = true;
  detailPanel.setAttribute("aria-labelledby", embedded ? `${detailPanel.id}-title` : "session-tools-file-title");
  const detailHeading = node("header", "session-tools-heading");
  const detailHeadingCopy = node("div", "session-tools-heading-copy");
  const detailTitle = node("h1");
  detailTitle.id = embedded ? `${detailPanel.id}-title` : "session-tools-file-title";
  const detailLocation = createWorkspaceLocation();
  detailHeadingCopy.append(detailTitle, detailLocation.element);
  const backToFiles = createButton({
    label: "返回",
    ariaLabel: "返回变更列表",
    variant: "text",
    size: "md",
    className: "session-tools-back",
    onClick: requestBack
  });
  const refreshDetailButton = control("", "刷新当前差异", () => scheduleLive(0, true, true), "icon-button session-tools-refresh");
  refreshDetailButton.append(icon("retry"));
  detailHeading.append(detailHeadingCopy, refreshDetailButton, backToFiles);
  const detail = node("div", "session-tools-detail");
  detail.setAttribute("aria-label", "文件差异");
  const detailControls = node("div", "session-tools-detail-controls");
  detailControls.hidden = true;
  const diffStats = node("span", "session-tools-diff-stats");
  const wrapButton = control("自动换行", "切换差异自动换行", () => {
    wrapDiff = !wrapDiff;
    wrapButton.setAttribute("aria-pressed", String(wrapDiff));
    detail.classList.toggle("session-tools-diff-wrap", wrapDiff);
    if (project) { project.ui.wrap = wrapDiff; markViewChanged(project); }
  }, "text-button");
  wrapButton.setAttribute("aria-pressed", "false");
  const wrapButtonSkel = node("span", "ui-skel");
  if (wrapButtonSkel.style) { wrapButtonSkel.style.width = "52px"; wrapButtonSkel.style.height = "13px"; }
  wrapButtonSkel.setAttribute("aria-hidden", "true");
  wrapButtonSkel.hidden = true;
  detailControls.append(diffStats, wrapButton, wrapButtonSkel);
  const detailNotice = node("p", "session-tools-status session-tools-cache-note");
  detailNotice.setAttribute("role", "status"); detailNotice.hidden = true;
  detailPanel.append(detailHeading, detailControls, detailNotice, detail);
  const detailControlsScroll = mountPreviewControlsScroll({
    body: detail, controls: detailControls, isActive: () => !disposed && detailVisible && !detailPanel.inert
  });
  workspace.append(panel, detailPanel);

  const changesPage = pageBodies.get("changes");
  const changesStatus = node("p", "session-tools-status");
  changesStatus.setAttribute("role", "status");
  const fileSearchControl = createSearchInput({
    size: "md",
    placeholder: "搜索当前变更文件",
    ariaLabel: "搜索当前变更文件",
    clearLabel: "清除变更文件搜索",
    className: "session-tools-file-search-control",
    inputClassName: "session-tools-file-search",
  });
  const fileSearch = fileSearchControl.input;
  fileSearch.addEventListener("input", searchFiles);
  const fileList = node("div", "session-tools-file-list");
  fileList.addEventListener("scroll", saveListScroll, { passive: true });
  changesPage.append(fileSearchControl.wrap, changesStatus, fileList);

  function liveActive() {
    return !disposed && authorized && opened && visible && online && !suspended && !document.hidden
      && globalThis.navigator?.onLine !== false
      && isAvailable() && !workspace.closest?.("[hidden],[inert]") && !!project;
  }
  function readingSelection(host = detailVisible ? detail : fileList) {
    const selection = window.getSelection?.();
    if (!selection || selection.isCollapsed) return false;
    if (host.contains(selection.anchorNode) || host.contains(selection.focusNode)) return true;
    try { return selection.rangeCount > 0 && selection.getRangeAt(0).intersectsNode(host); }
    catch { return false; }
  }
  function stopLive() {
    clearTimeout(liveTimer); liveTimer = null;
    ++liveVersion; ++changesEpoch; ++detailEpoch;
    changesController?.abort(); detailController?.abort();
    changesController = null; detailController = null;
    deferredList = null; deferredDetail = null;
  }
  function scheduleLive(delay = 350, fresh = false, manual = false) {
    livePending = true; liveFresh ||= fresh; liveManual ||= manual;
    if (!liveActive() || liveRunning) return;
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => { liveTimer = null; void refreshLive(); }, delay);
  }
  function observeLive(result) {
    if (typeof result?.watchId === "string") watchId = result.watchId;
    if ([5000, 15000].includes(result?.watchIntervalMs)) liveInterval = result.watchIntervalMs;
    if (result?.watchDirty === true) livePending = true;
  }
  function livePayload(fresh = false) {
    return getContext()?.workspaceChangesLive === true ? { live: true, ...(fresh ? { fresh: true } : {}) } : {};
  }
  async function refreshLive() {
    if (!liveActive() || liveRunning) return;
    // 正在选中文字时保留原 DOM；选区结束后再更新，不打断复制和阅读。
    if (readingSelection()) { scheduleLive(liveInterval); return; }
    const version = liveVersion, p = project, fresh = liveFresh, manual = liveManual;
    livePending = false; liveFresh = false; liveManual = false; liveRunning = true;
    // 仅用户主动点击刷新时禁用刷新按钮并提示忙碌；后台 5s/15s 静默轮询不反复禁用按钮，避免触发 150ms 透明度周期暗闪。
    if (manual) {
      for (const button of [refreshListButton, refreshDetailButton]) {
        button.disabled = true; button.setAttribute("aria-busy", "true");
      }
    }
    try {
      const updated = await refreshChanges({ fresh });
      if (version !== liveVersion || !liveActive() || project !== p) return;
      if (readingSelection()) { livePending = true; return; }
      if (!updated && detailVisible) setDetailNotice(changesStatus.textContent || "未能核对变更，请刷新后重试。", true);
      // 文件集合与差异正文分别核对版本，不能以列表仍为 M 推定正文未变。
      if (updated && detailVisible && selectedFile && p.list?.files.some(file => detailKey(file) === detailKey(selectedFile)))
        await loadDetail(selectedFile, { recordHistory: false, background: true, fresh });
    } finally {
      liveRunning = false;
      if (manual) {
        for (const button of [refreshListButton, refreshDetailButton]) {
          button.disabled = false; button.removeAttribute("aria-busy");
        }
      }
      if (liveActive()) scheduleLive(livePending ? 350 : liveInterval);
    }
  }
  let offlineStopTimer = null;
  function clearOfflineStopTimer() {
    if (offlineStopTimer !== null) {
      clearTimeout(offlineStopTimer);
      offlineStopTimer = null;
    }
  }
  function resumeLive() {
    clearOfflineStopTimer();
    suspended = false;
    if (liveActive()) scheduleLive(0, true);
    else stopLive();
  }
  function visibilityChanged() { if (document.hidden) stopLive(); else resumeLive(); }
  function pageHidden() { clearOfflineStopTimer(); suspended = true; stopLive(); }
  // 手机端 Wi-Fi 切换常触发短于 1s 的瞬时 offline；防抖 1.2s，避免正在查看文件变更时被立即中止读取。
  function networkOffline() {
    if (offlineStopTimer !== null) return;
    offlineStopTimer = setTimeout(() => {
      offlineStopTimer = null;
      if (!disposed && globalThis.navigator?.onLine === false) stopLive();
    }, 1200);
  }
  function selectionChanged() {
    if (!liveActive() || readingSelection()) return;
    if (deferredList) {
      const pending = deferredList; deferredList = null;
      if (pending.p === project && pending.generation === project.generation) acceptList(project, pending.response);
    }
    if (deferredDetail) {
      const pending = deferredDetail; deferredDetail = null;
      if (detailVisible && pending.p === project && selectedFile
          && detailKey(selectedFile) === detailKey(pending.file)
          && project.details.get(detailKey(pending.file)) === pending.record) {
        paintDetail(pending.record, pending.file); setDetailNotice("");
      }
    }
    if (livePending) scheduleLive();
  }
  function currentContext(source = getContext()) {
    const value = source || {};
    return {
      deviceId: value.deviceId || "", threadId: value.threadId || "",
      projectId: value.creating ? value.projectId || "" : "", readOnly: !!value.readOnly,
      cacheScope: typeof value.cacheScope === "string" ? value.cacheScope : ""
    };
  }
  function contextKeyFor(source = getContext()) {
    const value = currentContext(source);
    return JSON.stringify([value.deviceId, value.cacheScope, targetIdentity(value)]);
  }
  function changeTarget() {
    const value = currentContext();
    if (value.threadId) return { threadId: value.threadId };
    if (value.projectId) return { projectId: value.projectId };
    return null;
  }
  async function request(path, body, signal) {
    const owner = authorizationKey();
    const controller = new AbortController();
    controllers.add(controller);
    const abort = () => controller.abort(signal?.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort(new DOMException("服务响应超时", "TimeoutError"));
    }, 45000);
    const ensureCurrent = () => {
      if (controller.signal.aborted || !ownsAuthorization(owner)) {
        controller.abort();
        const error = new Error("请求已取消。"); error.name = "AbortError"; throw error;
      }
    };
    try {
      ensureCurrent();
      let wsFallbackOrigin = null;
      const wsAction = ["/api/workspace/changes", "/api/workspace/change"].includes(path)
        ? path.slice("/api/".length) : null;
      // 变更列表与差异读取（默认走 requestRemote 或经 shell.js 显式标记 readOverWs 时）优先复用 /api/events/ws 快车道，避免与聊天及媒体争抢 HTTP/1.1 连接池。
      if (wsAction && (transport === requestRemote || transport?.readOverWs === true) && typeof requestReadOverWs === "function") {
        try {
          const rpc = await requestReadOverWs(wsAction, body, controller.signal);
          ensureCurrent();
          if (rpc) {
            if (rpc.status >= 200 && rpc.status < 300) {
              if (rpc.body?.ok === false) {
                throw Object.assign(new Error(rpc.body?.message || rpc.body?.error || `请求失败（HTTP ${rpc.status}）`), {
                  code: rpc.status,
                  ...(rpc.secondaryChannel ? { secondaryChannel: true } : {})
                });
              }
              return rpc.body;
            }
            const wsLargePayload = rpc.status === 413 && rpc.body?.wsPayloadTooLarge === true;
            const wsChannelFailure = (rpc.status === 401 && rpc.secondaryChannel)
              || ([502, 503, 504].includes(rpc.status) && rpc.secondaryChannel && rpc.body?.ok !== false);
            if (wsChannelFailure && rpc.origin) wsFallbackOrigin = rpc.origin;
            if (rpc.status !== 429 && !wsLargePayload && !wsChannelFailure) {
              throw Object.assign(new Error(rpc.body?.message || rpc.body?.error || `请求失败（HTTP ${rpc.status}）`), {
                code: rpc.status,
                ...(rpc.secondaryChannel ? { secondaryChannel: true } : {})
              });
            }
          }
        } catch (wsError) {
          if (!wsError?.wsTransportUnavailable || controller.signal.aborted) throw wsError;
          if (wsError.secondaryChannel && wsError.origin) wsFallbackOrigin = wsError.origin;
        }
      }
      // WS 断连或返回 null 回落 HTTP 前再次核对当前授权归属，防止切换授权瞬间沿旧上下文发起 HTTP 请求。
      ensureCurrent();
      const httpMeasurements = wsFallbackOrigin && typeof measurementsExcludingOrigin === "function"
        ? measurementsExcludingOrigin(wsFallbackOrigin) : undefined;
      return await transport(path, {
        method: "POST", credentials: "same-origin", redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body), signal: controller.signal
      }, async response => {
        ensureCurrent();
        let result;
        try { result = await response.json(); }
        catch (error) {
          if (error?.name === "AbortError") throw error;
          ensureCurrent();
          result = { message: `无法读取服务响应（HTTP ${response.status}）` };
        }
        ensureCurrent();
        if (!response.ok || result?.ok === false)
          throw Object.assign(new Error(result?.message || result?.error || `请求失败（HTTP ${response.status}）`), { code: response.status });
        return result;
      }, httpMeasurements);
    } catch (error) {
      if (error.code === 401 && !error.secondaryChannel) { forgetAuthorization(); onUnauthorized?.(); }
      if (timedOut) throw new Error("服务响应超时，请检查电脑端服务后重试。");
      if (error instanceof TypeError) throw new Error("无法连接电脑端服务，请检查远程连接后重试。");
      throw error;
    } finally {
      clearTimeout(timeout); controllers.delete(controller);
      signal?.removeEventListener("abort", abort);
    }
  }
  async function requestChanges(payload, signal) {
    const path = "/api/workspace/changes";
    if (Date.now() < legacyChangesUntil) return request(path, payload, signal);
    try {
      return await request(path, { ...payload, allRepositories: true }, signal);
    } catch (error) {
      // 手机网页可能先于电脑后台更新；仅对旧版白名单拒绝回退单仓库读取，不吞掉授权及真实读取错误。
      if (error.code !== 400 || error.message !== "只能通过会话或项目标识读取变更") throw error;
      legacyChangesUntil = Date.now() + 30000;
      return request(path, payload, signal);
    }
  }
  function status(element, message, failed = false) {
    element.textContent = message;
    element.classList.toggle("error-text", failed);
  }
  function unavailableChanges() {
    return currentContext().projectId || currentContext().threadId
      ? "" : "请选择一个已有会话，或为新建会话选择项目后查看变更。";
  }
  function targetIdentity(value = currentContext()) {
    if (value.threadId) return ["thread", value.threadId];
    if (value.projectId) return ["project", value.projectId];
    return null;
  }
  function authorizationKey(value = currentContext()) {
    return JSON.stringify([value.deviceId, value.cacheScope]);
  }
  function ownsAuthorization(owner, value = currentContext()) {
    return !disposed && authorized && owner === authorizationKey(value);
  }
  function ownsProject(p) {
    const value = currentContext(), identity = targetIdentity(value);
    return ownsAuthorization(p.owner, value) && project === p && identity !== null
      && p.key === JSON.stringify([value.deviceId, value.cacheScope, ...identity]);
  }
  function mutation(p, kind, id, operation, value) {
    if (!cache || !p.scope || typeof cache[operation] !== "function" || disposed && operation === "put") return;
    const key = JSON.stringify([p.scope, kind, id]);
    let queue = cacheMutations.get(key);
    if (!queue) { queue = { next: null, running: false }; cacheMutations.set(key, queue); }
    queue.next = { p, kind, id, operation, value, generation: p.generation };
    if (queue.running) return;
    const drain = () => {
      queue.running = true;
      void Promise.resolve().then(async () => {
        while (queue.next) {
          const next = queue.next; queue.next = null;
          if (next.p.scope !== currentContext().cacheScope || next.operation === "put"
              && (!authorized || next.p.generation !== next.generation)) continue;
          try {
            if (next.operation === "put") await cache.put(next.p.scope, next.kind, next.id, next.value);
            else await cache.remove(next.p.scope, next.kind, next.id);
          } catch {}
        }
      }).finally(() => {
        queue.running = false;
        if (queue.next) drain();
        else if (cacheMutations.get(key) === queue) cacheMutations.delete(key);
      });
    };
    drain();
  }
  function readStore(p, kind, id, onResult) {
    if (!cache || !p.scope || !authorized || typeof cache.get !== "function") {
      onResult?.(null, false); return Promise.resolve(null);
    }
    return new Promise(resolve => {
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true; clearTimeout(timeout); cacheReads.delete(finish); resolve(value);
      };
      const timeout = setTimeout(() => finish(null), 750);
      cacheReads.add(finish);
      const receive = (value, failed = false) => {
        // 读取预算只限制首屏等待；迟到值仍交由调用方按 owner/generation 判断是否可合并。
        if (!disposed && ownsAuthorization(p.owner)) {
          try { onResult?.(value, failed); } catch {}
        }
        finish(value);
      };
      Promise.resolve().then(() => cache.get(p.scope, kind, id)).then(receive, () => receive(null, true));
    });
  }
  function validStored(value, p, kind, id) {
    return objectValue(value) && value.schema === cacheSchema && value.responseVersion === responseVersion
      && value.kind === kind && value.target === p.id && (kind !== "workspace-detail" || value.id === id)
      && validRoot(value.root) && value.root === value.response?.root;
  }
  function persistList(p) {
    clearTimeout(p.saveTimer); p.saveTimer = null;
    if (!p.list || !p.uiReady && p.uiVersion === 0) return;
    mutation(p, "workspace-list", p.id, "put", {
      schema: cacheSchema, responseVersion, kind: "workspace-list", target: p.id, root: p.list.root,
      response: p.list, ui: uiState(p.ui), detailIds: [...p.detailIds]
    });
  }
  function markViewChanged(p) {
    ++p.uiVersion;
    scheduleViewSave(p);
  }
  function scheduleViewSave(p) {
    clearTimeout(p.saveTimer);
    p.saveTimer = setTimeout(() => persistList(p), 500);
  }
  function saveListScroll() {
    if (!project || displayedProject !== project) return;
    project.ui.scrollTop = fileList.scrollTop; markViewChanged(project);
  }
  function saveDetailScroll() {
    if (!detailRecord) return;
    detailRecord.scrollTop = detail.scrollTop;
    detailRecord.scrollLeft = detailRecord.view?.querySelector(".session-tools-diff")?.scrollLeft || 0;
  }
  function saveCurrentView(immediate = false) {
    if (!project) return;
    if (displayedProject === project) {
      project.ui.query = fileSearch.value; project.ui.scrollTop = fileList.scrollTop;
    }
    project.ui.wrap = wrapDiff; saveDetailScroll();
    if (immediate) persistList(project);
    else scheduleViewSave(project);
  }
  function createProject(value, identity) {
    const key = JSON.stringify([value.deviceId, value.cacheScope, ...identity]);
    let p = projects.get(key);
    if (!p) {
      p = { key, id: JSON.stringify(identity), scope: value.cacheScope, owner: authorizationKey(value),
        target: identity[0] === "thread" ? { threadId: identity[1] } : { projectId: identity[1] },
        number: ++projectSequence, generation: 0, networkVersion: 0, uiVersion: 0,
        uiReady: !cache || !value.cacheScope || typeof cache.get !== "function", uiRead: null,
        list: null, listBytes: 0, ui: uiState(), details: new Map(), detailIds: new Set(),
        listView: node("div", "session-tools-file-content"), buttons: new Map(), groups: new Map(),
        rendered: "", searchCollapsed: new Set(), allowRestore: true, saveTimer: null, used: Date.now() };
      projects.set(key, p);
    }
    p.used = Date.now();
    return p;
  }
  function evictProject(p) {
    persistList(p); clearTimeout(p.saveTimer); projects.delete(p.key);
    p.details.clear(); p.listView.replaceChildren(); p.buttons.clear(); p.groups.clear(); p.repos?.clear();
    p.list = null; p.listBytes = 0;
  }
  function trimMemory() {
    while (projects.size > 5) {
      const candidate = [...projects.values()].filter(p => p !== project).sort((a, b) => a.used - b.used)[0];
      if (!candidate) break;
      evictProject(candidate);
    }
    const records = () => [...projects.values()].flatMap(p => [...p.details.entries()].map(([id, record]) => ({ p, id, record })));
    let entries = records();
    let bytes = [...projects.values()].reduce((sum, p) => sum + p.listBytes, 0)
      + entries.reduce((sum, entry) => sum + entry.record.bytes, 0);
    for (const entry of entries.sort((a, b) => a.record.used - b.record.used)) {
      if (entries.length <= 20 && bytes <= memoryLimit) break;
      if (entry.record === detailRecord) continue;
      entry.p.details.delete(entry.id); bytes -= entry.record.bytes;
      entries = entries.filter(value => value !== entry);
    }
    for (const candidate of [...projects.values()].filter(p => p !== project).sort((a, b) => a.used - b.used)) {
      if (bytes <= memoryLimit) break;
      bytes -= candidate.listBytes + [...candidate.details.values()].reduce((sum, record) => sum + record.bytes, 0);
      evictProject(candidate);
    }
    const views = records().filter(entry => entry.record.view).sort((a, b) => b.record.used - a.record.used);
    let kept = detailRecord?.view ? 1 : 0;
    for (const { record } of views) {
      if (record === detailRecord) continue;
      if (kept++ >= 3) { record.view = null; record.stats = null; }
    }
  }
  function summary(p) {
    if (p.list?.repositories) {
      if (!p.list.repositories.length) return p.list.message || "当前项目未发现 Git 仓库。";
      const count = `${p.list.repositories.length} 个仓库 · ${p.list.files.length} 项变更`;
      return p.list.truncated ? `${count}\n${p.list.message || "部分数据未完整读取。"}` : count;
    }
    return p.list?.truncated ? "变更较多，仅显示部分文件。"
      : p.list?.files.length ? `${p.list.files.length} 项变更` : "当前项目没有未提交变更。";
  }
  function attachList(p) {
    if (project !== p) return;
    if (p.list && !p.rendered) { renderFiles(p, true); return; }
    files = p.list?.files || []; changesLoaded = !!p.list;
    fileSearch.value = p.ui.query; fileSearchControl.sync(); wrapDiff = p.ui.wrap;
    wrapButton.setAttribute("aria-pressed", String(wrapDiff));
    detail.classList.toggle("session-tools-diff-wrap", wrapDiff);
    rootLocation.set(p.list?.root || "当前会话工作目录", p.list?.git);
    if (displayedProject !== p) {
      fileList.replaceChildren(p.listView); displayedProject = p;
    }
    fileTriggers.clear(); for (const [id, button] of p.buttons) fileTriggers.set(id, button);
    fileList.scrollTop = p.ui.scrollTop;
    status(changesStatus, p.list ? summary(p) : "正在读取当前项目变更…");
  }
  function clearDetailControls() {
    detailControls.hidden = true;
    diffStats.replaceChildren();
    wrapButton.hidden = false;
    wrapButton.disabled = false;
    wrapButtonSkel.hidden = true;
  }
  function forgetDetail(p, id, message = "", { keepSelectedEpoch = false } = {}) {
    const record = p.details.get(id);
    if (project === p && selectedFile && detailKey(selectedFile) === id && !keepSelectedEpoch) {
      ++detailEpoch; detailController?.abort(); detailController = null;
      detailRecord = null; detail.replaceChildren(); clearDetailControls();
      deferredDetail = null;
      setDetailNotice(message || "当前范围已无差异。", !!message);
    } else if (detailRecord === record) detailRecord = null;
    p.details.delete(id); p.detailIds.delete(id);
    mutation(p, "workspace-detail", JSON.stringify([p.id, id]), "remove");
  }
  function forgetDetails(p, message) {
    for (const id of new Set([...p.detailIds, ...p.details.keys()])) forgetDetail(p, id, message);
    p.details.clear(); p.detailIds.clear();
    if (project === p && detailVisible) {
      ++detailEpoch; detailController?.abort(); detailController = null;
      detailRecord = null; detail.replaceChildren(); clearDetailControls();
      setDetailNotice(message || "文件变更已失效，请返回列表。", true);
    }
  }
  function invalidateProject(p, message) {
    ++p.generation; p.allowRestore = false;
    p.uiReady = true; p.uiRead = null;
    forgetDetails(p, message); p.list = null; p.listBytes = 0; p.rendered = "";
    clearTimeout(p.saveTimer); p.saveTimer = null;
    p.listView.replaceChildren(); p.buttons.clear(); p.groups.clear(); p.repos?.clear();
    mutation(p, "workspace-list", p.id, "remove");
    if (project === p) {
      files = []; changesLoaded = false; fileTriggers.clear();
      rootLocation.set("当前会话工作目录");
      status(changesStatus, message, true);
    }
  }
  function forgetAuthorization() {
    stopLive();
    closeImagePreview();
    authorized = false; ++changesEpoch; ++detailEpoch;
    changesController?.abort(); detailController?.abort();
    for (const finish of [...cacheReads]) finish(null);
    for (const p of projects.values()) invalidateProject(p, "登录已失效，请重新登录。");
    projects.clear(); files = []; detailRecord = null; selectedFile = null;
    fileList.replaceChildren(); detail.replaceChildren(); clearDetailControls();
    setDetailNotice("登录已失效，请重新登录。", true);
  }
  function updateContext({ preserveExit = false } = {}) {
    if (disposed) return;
    const nextOnline = getContext()?.connected !== false;
    if (nextOnline !== online) {
      online = nextOnline;
      if (online) scheduleLive(0, true); else stopLive();
    }
    projectFiles?.updateContext();
    const value = currentContext(), identity = targetIdentity(value);
    const key = JSON.stringify([value.deviceId, value.cacheScope, identity]);
    if (key === contextKey) return;
    stopLive(); closeImagePreview(); clearActiveLongPresses(); watchId = ""; liveInterval = 5000;
    saveCurrentView(true);
    if (!preserveExit && !embedded && contextKey && (opened || pageExitHandle?.active || !panel.hidden || !detailPanel.hidden)) {
      // 移动端切会话或退回欢迎页时同步收起变更页，防止旧变更页滞留遮挡并维持 inert/covered。
      hideChangesImmediate({ restoreFocus: false });
    } else if (detailVisible) {
      hideDetail({ focus: false });
    }
    ++changesEpoch; ++detailEpoch; changesController?.abort(); detailController?.abort();
    changesController = null; detailController = null;
    const oldScope = project?.scope;
    if (oldScope !== undefined && oldScope !== value.cacheScope) {
      for (const p of projects.values()) {
        clearTimeout(p.saveTimer);
        p.listView.replaceChildren(); p.buttons.clear(); p.groups.clear(); p.repos?.clear();
        for (const record of p.details.values()) { record.view = null; record.stats = null; }
        p.details.clear();
      }
      projects.clear();
    }
    contextKey = key; authorized = true;
    project = identity ? createProject(value, identity) : null;
    files = []; selectedFile = null; detailRecord = null; detail.replaceChildren(); clearDetailControls();
    setDetailNotice("");
    if (project) attachList(project);
    else {
      fileSearch.value = ""; fileSearchControl.sync(); fileList.replaceChildren(); displayedProject = null; changesLoaded = false;
      rootLocation.set("当前会话工作目录");
      status(changesStatus, unavailableChanges());
    }
    trimMemory();
    if (opened && project) scheduleLive(0, true);
  }
  async function restoreList(p, current) {
    if (!p.allowRestore || p.uiRead || p.list && p.uiReady) return;
    const token = { uiVersion: p.uiVersion, networkVersion: p.networkVersion, generation: p.generation };
    p.uiRead = token;
    await readStore(p, "workspace-list", p.id, (saved, failed) => {
      if (p.uiRead !== token) return;
      p.uiRead = null;
      if (failed || projects.get(p.key) !== p || p.generation !== token.generation || !p.allowRestore) return;
      p.uiReady = true;
      const response = saved && validStored(saved, p, "workspace-list") && listResponse(saved.response);
      if (!response) {
        if (saved && p.networkVersion === token.networkVersion) mutation(p, "workspace-list", p.id, "remove");
        persistList(p); return;
      }
      const restoreData = current() && p.networkVersion === token.networkVersion && !p.list;
      const restoreUi = p.uiVersion === token.uiVersion && (!p.list || p.list.root === response.root);
      if (restoreUi) p.ui = uiState(saved.ui);
      if (restoreData) {
        p.list = response; p.listBytes = responseBytes(response);
        if (Array.isArray(saved.detailIds)) for (const id of saved.detailIds.slice(0, 64)) {
          try {
            const [repository, section, path] = JSON.parse(id);
            if (detailKey({ repository, section, path }) === id) {
              if (response.files.some(file => detailKey(file) === id)) p.detailIds.add(id);
              else mutation(p, "workspace-detail", JSON.stringify([p.id, id]), "remove");
            }
          } catch {}
        }
      }
      if (restoreUi || restoreData) {
        if (ownsProject(p)) {
          const failure = changesStatus.classList.contains("error-text") ? changesStatus.textContent : "";
          renderFiles(p, true); attachList(p);
          if (failure) status(changesStatus, restoreData && !failure.includes("正在显示上次缓存")
            ? `${summary(p)}\n正在显示上次缓存：${failure}` : failure, true);
        } else if (project !== p) renderFiles(p, true);
        else p.rendered = "";
        trimMemory();
      }
      if (p.networkVersion !== token.networkVersion || p.uiVersion !== token.uiVersion) persistList(p);
    });
  }
  function missingChangeMessage(response, file) {
    if (!response) return "未能核对变更列表，请刷新后重试。";
    const repository = response.repositories?.find(repo => repo.path === (file.repository || ""));
    if (repository?.error) return repository.error;
    if (repository?.truncated || !repository && response.truncated)
      return "变更列表尚未完整读取，请刷新后重试。";
    if (response.repositories && !repository)
      return "所属仓库已不在当前工作目录中，请重新打开变更列表。";
    return "";
  }
  function acceptList(p, response) {
    if (project === p && (!p.list || p.list.root === response.root)
        && (readingSelection(fileList) || detailVisible && readingSelection(detail))) {
      deferredList = { p, response, generation: p.generation }; return;
    }
    deferredList = null;
    const previous = p.list;
    ++p.networkVersion;
    if (previous?.root !== undefined && previous.root !== response.root) {
      ++p.generation;
      p.uiReady = true; p.uiRead = null;
      forgetDetails(p, "工作目录已变化，请返回列表后重新打开文件。");
    }
    const ids = new Set(response.files.map(detailKey));
    // 回归防护（W5-4）：openChange 刷新列表期间若原分区未命中但新列表中存在同 (path, repository) 的跨分区变更，
    // 须暂缓因旧分区缺席而提前递增 detailEpoch，避免误杀 openChange 后续跨分区回退匹配；
    // 确认所有分区均无匹配时再正常走 forgetDetail 递增代次并清空详情。
    const deferSelectedMissing = Boolean(
      openingChange
      && openingChange.project === p
      && project === p
      && selectedFile
      && detailKey(selectedFile) === openingChange.key
      && detailEpoch === openingChange.epoch
      && response.files.some(entry =>
        entry.path === openingChange.path && (entry.repository || "") === openingChange.repository)
    );
    for (const id of new Set([...p.detailIds, ...p.details.keys()])) if (!ids.has(id)) {
      const file = previous?.files.find(file => detailKey(file) === id) || selectedFile || {};
      forgetDetail(p, id, missingChangeMessage(response, file), {
        keepSelectedEpoch: deferSelectedMissing && id === openingChange.key
      });
    }
    if (project === p && selectedFile && !ids.has(detailKey(selectedFile)) && !deferSelectedMissing)
      forgetDetail(p, detailKey(selectedFile), missingChangeMessage(response, selectedFile));
    const unchanged = previous?.revision === response.revision && previous.root === response.root;
    p.list = response; p.listBytes = responseBytes(response); p.allowRestore = true;
    if (selectedFile && project === p) selectedFile = response.files.find(file => detailKey(file) === detailKey(selectedFile)) || selectedFile;
    if (!unchanged) renderFiles(p);
    attachList(p);
    if (!unchanged) persistList(p);
    trimMemory();
  }
  async function refreshChanges({ fresh = false } = {}) {
    const p = project;
    if (disposed || !authorized || !p) { status(changesStatus, unavailableChanges()); return; }
    const epoch = ++changesEpoch, generation = p.generation;
    changesController?.abort();
    const controller = new AbortController(); changesController = controller;
    const current = () => ownsProject(p) && p.generation === generation
      && changesEpoch === epoch && !controller.signal.aborted;
    if (p.list) attachList(p);
    else status(changesStatus, "正在读取当前项目变更…");
    try {
      await restoreList(p, current);
      if (!current()) return;
      const cached = p.list;
      const payload = { ...p.target, ...livePayload(fresh), ...(cached ? { ifRevision: cached.revision } : {}) };
      let result = await requestChanges(payload, controller.signal);
      if (!current()) return;
      observeLive(result);
      if (result?.notModified === true) {
        if (cached && validRoot(result.root) && result.root !== cached.root) {
          invalidateProject(p, "工作目录已变化，正在重新读取变更。");
          void refreshChanges(); return;
        }
        if (cached && result.revision === cached.revision && result.root === cached.root && p.list === cached) {
          ++p.networkVersion; status(changesStatus, summary(p)); return true;
        }
        result = await requestChanges({ ...p.target, ...livePayload(fresh) }, controller.signal);
        if (!current()) return;
      }
      const response = listResponse(result);
      if (!response) throw new Error("变更列表响应无效，请重新打开变更页。");
      acceptList(p, response);
      return true;
    } catch (error) {
      if (error?.name === "AbortError" || !current()) return;
      if ([403, 404, 409, 422].includes(error.code)) invalidateProject(p, `读取变更失败：${error.message}`);
      else status(changesStatus, p.list ? `${summary(p)}
正在显示上次缓存：${error.message}` : `读取变更失败：${error.message}`, true);
    } finally {
      if (!disposed && changesEpoch === epoch) {
        if (changesController === controller) changesController = null;
      }
    }
  }
  function searchFiles() {
    if (!project) return;
    project.ui.query = fileSearch.value; project.ui.scrollTop = 0; project.searchCollapsed.clear();
    renderFiles(project); fileList.scrollTop = 0; markViewChanged(project);
  }
  function applyFold(p, section) {
    const group = p.groups.get(section);
    if (!group) return;
    const expanded = p.ui.query.trim() ? !p.searchCollapsed.has(section) : !p.ui.collapsed[section];
    group.toggle.setAttribute("aria-expanded", String(expanded)); group.body.hidden = !expanded;
  }
  function reconcileDomChildren(parent, desired) {
    if (typeof parent.insertBefore !== "function" || typeof parent.removeChild !== "function") {
      parent.replaceChildren(...desired);
      return;
    }
    const keep = new Set(desired);
    for (const child of [...parent.children]) if (!keep.has(child)) parent.removeChild(child);
    for (let index = 0; index < desired.length; index++) {
      const next = desired[index], current = parent.children[index] || null;
      if (current !== next) parent.insertBefore(next, current);
    }
  }
  function renderFiles(p = project, restoreScroll = false) {
    if (!p) return;
    const query = p.ui.query.trim().toLocaleLowerCase();
    const signature = JSON.stringify([p.list?.revision || "", query]);
    if (signature === p.rendered) {
      for (const key of p.groups.keys()) applyFold(p, key);
      return;
    }
    const scrollTop = !restoreScroll && project === p && displayedProject === p ? fileList.scrollTop : p.ui.scrollTop;
    const focused = [...p.buttons].find(([, button]) => button === document.activeElement)?.[0];
    const anchor = !restoreScroll && project === p ? [...p.buttons].find(([, button]) =>
      button.getBoundingClientRect().bottom > fileList.getBoundingClientRect().top) : null;
    const anchorOffset = anchor ? anchor[1].getBoundingClientRect().top - fileList.getBoundingClientRect().top : 0;
    const previousButtons = new Map(p.buttons);
    const previousGroups = new Map(p.groups);
    const previousRepos = p.repos || (p.repos = new Map());
    p.rendered = signature; p.buttons.clear(); p.groups.clear();
    const source = p.list?.files || [];
    const visible = source.filter(file => !query
      || `${displayedPath(file)} ${displayWorkspacePath(file.oldPath)} ${file.path} ${file.oldPath || ""}`.toLocaleLowerCase().includes(query));
    const listChildren = [];
    if (source.length && !visible.length) listChildren.push(node("p", "session-tools-empty", "没有匹配的变更文件。"));
    const repositories = p.list?.repositories || [{ path: "", root: p.list?.root || "" }];
    const nextRepos = new Map();
    for (const repository of repositories) {
      const repositoryFiles = visible.filter(file => (file.repository || "") === repository.path);
      if (!repositoryFiles.length && !repository.error) continue;
      const useRepoSection = repositories.length > 1 || repository.path || repository.error;
      const repoKey = `${repository.path || ""}\u0000${repository.root || ""}`;
      let repoEntry = useRepoSection ? previousRepos.get(repoKey) : null;
      const repoChildren = [];
      if (useRepoSection) {
        const repoSig = JSON.stringify([repository.path || "", repository.root || "", repositoryFiles.length,
          repository.git || null, repository.error || "", !!repository.truncated]);
        if (!repoEntry) {
          repoEntry = { section: node("section", "session-tools-repository"), headerNodes: [], headerSig: "" };
        }
        if (repoEntry.headerSig !== repoSig) {
          repoEntry.headerSig = repoSig;
          const heading = node("h2", "session-tools-repository-heading");
          heading.append(node("span", "session-tools-repository-label",
            `${displayWorkspaceName(repository.path || repository.root.split(/[\\/]/).filter(Boolean).at(-1)) || "当前仓库"} · ${repositoryFiles.length}`),
            createWorkspaceBranch(repository.git));
          heading.title = displayWorkspacePath(repository.root);
          repoEntry.headerNodes = [heading];
          if (repository.error) repoEntry.headerNodes.push(node("p", "session-tools-status error-text", repository.error));
          else if (repository.truncated) repoEntry.headerNodes.push(node("p", "session-tools-warning", "此仓库仅显示部分变更。"));
        }
        repoChildren.push(...repoEntry.headerNodes);
        nextRepos.set(repoKey, repoEntry);
      }
      for (const [section, label] of sections) {
        const key = groupKey(repository.path, section);
        const entries = repositoryFiles.filter(file => file.section === section);
        if (!entries.length) continue;
        let groupEntry = previousGroups.get(key);
        const headingText = `${label} · ${entries.length}`;
        if (!groupEntry?.group) {
          const group = node("section", "session-tools-file-group"), title = node("h3");
          const body = node("div", "session-tools-file-group-body");
          body.id = `session-tools-group-${navigationOwner}-${p.number}-${p.groups.size}`;
          const toggle = control("", headingText, () => {
            if (project !== p || disposed) return;
            if (p.ui.query.trim()) {
              if (p.searchCollapsed.has(key)) p.searchCollapsed.delete(key);
              else p.searchCollapsed.add(key);
            } else p.ui.collapsed[key] = !p.ui.collapsed[key];
            applyFold(p, key); p.ui.scrollTop = fileList.scrollTop; markViewChanged(p);
          }, "session-tools-group-toggle");
          toggle.setAttribute("aria-controls", body.id);
          const chevron = node("span", "session-tools-group-chevron", "›"); chevron.setAttribute("aria-hidden", "true");
          const labelSpan = node("span", "session-tools-group-label", headingText);
          toggle.append(chevron, labelSpan);
          title.append(toggle); group.append(title, body);
          groupEntry = { group, toggle, labelSpan, body };
        } else {
          if (groupEntry.labelSpan && groupEntry.labelSpan.textContent !== headingText)
            groupEntry.labelSpan.textContent = headingText;
          if (groupEntry.toggle.title !== headingText) groupEntry.toggle.title = headingText;
          if (groupEntry.toggle.getAttribute("aria-label") !== headingText)
            groupEntry.toggle.setAttribute("aria-label", headingText);
        }
        p.groups.set(key, groupEntry);
        applyFold(p, key);
        const bodyChildren = [];
        for (const file of entries) {
          const fileKey = detailKey(file);
          const fileSig = JSON.stringify([label, file.path, file.oldPath || "", file.status || "", file.section || "", file.repository || ""]);
          let button = previousButtons.get(fileKey);
          // 单个文件变动触发 revision 更新时，按 fileKey 原位复用未变动文件按钮，消除其他文件上的 hover 高亮闪烁。
          if (!button) {
            const openChangeItem = () => {
              const currentFile = button._changeFile || file;
              if (!ownsProject(p)) return;
              if (embedded?.onOpenChange) embedded.onOpenChange(currentFile, p.list);
              else void loadDetail(currentFile);
            };
            button = control("", `${label}：${displayedPath(file)}`, event => {
              const suppressedUntil = Number(button.dataset?.workspaceFileClickSuppressedUntil) || 0;
              if (suppressedUntil > Date.now()) {
                delete button.dataset.workspaceFileClickSuppressedUntil;
                event?.preventDefault?.();
                return;
              }
              openChangeItem();
            }, "session-tools-file");
            // 用户要求“变更”右键/手机长按使用会话同款右键菜单，独立预览仍保留仓库及暂存分区，不把多仓库同名文件替换成工作区文件预览。
            if (typeof onFileContextMenu === "function") {
              let press = null;
              let lastLongPressOpenedAt = 0;
              const cancelPress = (suppressClick = false) => {
                if (!press) return;
                clearTimeout(press.timer);
                press.controller?.abort();
                if (typeof activePressCleanups !== "undefined") activePressCleanups.delete(press.cleanup);
                if ((suppressClick || press.opened) && button.dataset) {
                  button.dataset.workspaceFileClickSuppressedUntil = String(Date.now() + 1200);
                }
                press = null;
              };
              const buildChangeMenuPayload = () => {
                const currentFile = button._changeFile || file;
                if (!ownsProject(p)) return null;
                const repo = currentFile.repository || "";
                const repoInfo = (p.list?.repositories || []).find(item => (item.path || "") === repo);
                return {
                  kind: "change",
                  path: currentFile.path,
                  status: currentFile.status || "",
                  section: currentFile.section,
                  repository: repo,
                  root: p.list?.root || "",
                  repositoryRoot: repoInfo?.root || "",
                  open: openChangeItem
                };
              };
              let hoverPrefetchTimer = null;
              const clearHoverPrefetch = () => {
                if (hoverPrefetchTimer !== null) {
                  clearTimeout(hoverPrefetchTimer);
                  hoverPrefetchTimer = null;
                }
              };
              const prefetchChangeMenu = () => {
                if (typeof onFileContextMenu.prefetch !== "function" || !button.isConnected) return;
                const payload = buildChangeMenuPayload();
                if (payload) void onFileContextMenu.prefetch(payload, { ...getContext() });
              };
              const openChangeMenu = event => {
                clearHoverPrefetch();
                const payload = buildChangeMenuPayload();
                if (!payload) return;
                onFileContextMenu(event, payload, { ...getContext() });
              };
              // 与正文文件链接、文件树一致：鼠标短暂停留 60ms 防抖预热变更能力，pointerleave 立即取消。
              button.addEventListener("pointerenter", event => {
                if (event.pointerType !== "mouse" || typeof onFileContextMenu.prefetch !== "function") return;
                clearHoverPrefetch();
                hoverPrefetchTimer = setTimeout(() => {
                  hoverPrefetchTimer = null;
                  prefetchChangeMenu();
                }, 60);
              });
              button.addEventListener("pointerleave", clearHoverPrefetch);
              button.addEventListener("pointerdown", event => {
                if (event.button === 2) {
                  clearHoverPrefetch();
                  prefetchChangeMenu();
                  return;
                }
                if (event.isPrimary === false || event.button !== 0 || !["touch", "pen"].includes(event.pointerType)) return;
                cancelPress(false);
                if (button.dataset) delete button.dataset.workspaceFileClickSuppressedUntil;
                prefetchChangeMenu();
                const controller = typeof AbortController === "function" ? new AbortController() : null;
                const cleanup = () => cancelPress(false);
                const current = press = {
                  pointerId: event.pointerId, x: event.clientX, y: event.clientY, opened: false, controller, cleanup,
                  timer: setTimeout(() => {
                    if (press !== current) return;
                    if (!button.isConnected || button.closest?.("[hidden]") || button.closest?.("[inert]")) { cancelPress(false); return; }
                    current.opened = true;
                    lastLongPressOpenedAt = Date.now();
                    if (button.dataset) button.dataset.workspaceFileClickSuppressedUntil = String(lastLongPressOpenedAt + 1200);
                    openChangeMenu({
                      currentTarget: button, clientX: current.x, clientY: current.y,
                      preventDefault() {}, stopPropagation() {}
                    });
                  }, 500)
                };
                if (typeof activePressCleanups !== "undefined") activePressCleanups.add(cleanup);
                if (controller && typeof window !== "undefined" && typeof window.addEventListener === "function") {
                  window.addEventListener("scroll", () => {
                    if (!current.opened || !button.isConnected || button.closest?.("[hidden]") || button.closest?.("[inert]")) cancelPress(false);
                  }, { capture: true, signal: controller.signal });
                }
              });
              button.addEventListener("pointermove", event => {
                if (press && event.pointerId === press.pointerId
                    && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) cancelPress(false);
              });
              button.addEventListener("pointerup", event => {
                if (!press || event.pointerId !== press.pointerId) return;
                if (press.opened) { event.preventDefault(); event.stopImmediatePropagation?.(); }
                cancelPress(press.opened);
              });
              button.addEventListener("pointercancel", () => cancelPress(false));
              button.addEventListener("contextmenu", event => {
                const alreadyOpened = !!press?.opened || Date.now() - lastLongPressOpenedAt < 800;
                cancelPress(alreadyOpened);
                if (alreadyOpened) { event.preventDefault(); event.stopPropagation(); return; }
                openChangeMenu(event);
              });
              button.addEventListener("keydown", event => {
                if (event.key === "ContextMenu" || event.shiftKey && event.key === "F10") {
                  cancelPress(false);
                  openChangeMenu(event);
                }
              });
            }
          }
          button._changeFile = file;
          if (button._changeFileSig !== fileSig) {
            button._changeFileSig = fileSig;
            const accessible = `${label}：${displayedPath(file)}`;
            button.title = accessible; button.setAttribute("aria-label", accessible);
            const parts = fileParts(file), copy = node("span", "session-tools-file-copy");
            const directory = file.oldPath ? `${parts.directory} · 原路径：${displayWorkspacePath(file.oldPath)}` : parts.directory;
            copy.append(node("strong", "session-tools-file-name", parts.name), node("span", "session-tools-file-directory", directory));
            copy.title = file.oldPath ? `${displayWorkspacePath(file.oldPath)} → ${displayedPath(file)}` : displayedPath(file);
            const badge = node("span", "session-tools-file-status", statusLabel(file.status)); badge.setAttribute("data-status", file.status);
            button.replaceChildren(node("span", "session-tools-file-icon", "▤"), copy, badge, node("span", "session-tools-file-chevron", "›"));
          }
          p.buttons.set(fileKey, button); bodyChildren.push(button);
        }
        reconcileDomChildren(groupEntry.body, bodyChildren);
        if (useRepoSection) repoChildren.push(groupEntry.group);
        else listChildren.push(groupEntry.group);
      }
      if (useRepoSection) {
        reconcileDomChildren(repoEntry.section, repoChildren);
        listChildren.push(repoEntry.section);
      }
    }
    p.repos = nextRepos;
    reconcileDomChildren(p.listView, listChildren);
    p.ui.scrollTop = scrollTop;
    if (project === p) {
      attachList(p);
      if (anchor && p.buttons.has(anchor[0]))
        fileList.scrollTop += p.buttons.get(anchor[0]).getBoundingClientRect().top - fileList.getBoundingClientRect().top - anchorOffset;
      p.ui.scrollTop = fileList.scrollTop;
      if (focused && document.activeElement !== p.buttons.get(focused)) p.buttons.get(focused)?.focus({ preventScroll: true });
    }
  }
  function fileParts(file) {
    // 与文件树保持一致：先按真实分隔符分层，再还原显示字符，不能把文件名中的映射反斜杠拆成目录。
    const parts = String(file.path).split(/[\\/]/);
    return { name: displayWorkspaceName(parts.pop() || file.path), directory: displayWorkspacePath(parts.join("/")) || "项目根目录" };
  }
  function setDetailNotice(message, failed = false) {
    status(detailNotice, message, failed); detailNotice.hidden = !message;
  }
  function rememberDetail(p, file, response, persist = true) {
    const id = detailKey(file), previous = p.details.get(id);
    if (previous?.response.revision === response.revision && previous.response.root === response.root) return previous;
    const record = { response, bytes: responseBytes(response), view: null, stats: null, used: Date.now(),
      scrollTop: previous?.scrollTop || 0, scrollLeft: previous?.scrollLeft || 0 };
    p.details.set(id, record); p.detailIds.add(id);
    if (persist) {
      mutation(p, "workspace-detail", JSON.stringify([p.id, id]), "put", {
        schema: cacheSchema, responseVersion, kind: "workspace-detail", target: p.id, id,
        root: response.root, response
      });
      scheduleViewSave(p);
    }
    while (p.detailIds.size > 64) {
      const oldest = p.detailIds.values().next().value;
      p.detailIds.delete(oldest);
      mutation(p, "workspace-detail", JSON.stringify([p.id, oldest]), "remove");
    }
    return record;
  }
  function paintDetail(record, file) {
    const sameFile = detailRecord && detailRecord !== record
      && detailRecord.response.root === record.response.root
      && detailKey(detailRecord.response) === detailKey(record.response);
    const anchor = sameFile ? detailAnchor() : null;
    if (detailRecord !== record) saveDetailScroll();
    if (sameFile) { record.scrollTop = detailRecord.scrollTop; record.scrollLeft = detailRecord.scrollLeft; }
    record.used = Date.now();
    if (record.response.git) setWorkspaceBranch(detailLocation.branch, record.response.git);
    if (!record.view) {
      const result = record.response, view = node("div", "session-tools-detail-content");
      if (result.truncated) view.append(node("p", "session-tools-warning", result.message || "文件较大，差异或预览已截断。"));
      else if (result.message && ["text", "image"].includes(result.kind))
        view.append(node("p", "session-tools-hint", result.message));
      if (result.kind === "text") record.stats = renderDiff(result.diff || "", view);
      else if (result.kind === "image") renderImages(result, file, view);
      else {
        view.append(node("p", "session-tools-status", result.message || (result.kind === "binary"
          ? "二进制文件，无法进行文本比较。" : "该文件类型暂不支持预览。")));
        renderMetadata(result, view);
      }
      record.view = view;
    }
    if (detail.firstElementChild !== record.view) {
      detail.replaceChildren(record.view);
      detail.scrollTop = record.scrollTop;
      const output = record.view.querySelector(".session-tools-diff");
      if (output) output.scrollLeft = record.scrollLeft;
      diffStats.replaceChildren(...(record.stats || []));
      wrapButton.hidden = false;
      wrapButton.disabled = false;
      wrapButtonSkel.hidden = true;
      detailControls.hidden = !record.stats;
      if (anchor) restoreDetailAnchor(anchor);
    }
    detailRecord = record;
    trimMemory();
  }
  function detailAnchor() {
    const top = detail.getBoundingClientRect().top;
    const row = [...detail.querySelectorAll(".session-tools-diff-line")]
      .find(row => row.getBoundingClientRect().bottom > top);
    return row ? { text: row.querySelector("code")?.textContent, number: Number(row.querySelector(".session-tools-line-number")?.textContent),
      offset: row.getBoundingClientRect().top - top } : null;
  }
  function restoreDetailAnchor(anchor) {
    const candidates = [...detail.querySelectorAll(".session-tools-diff-line")]
      .filter(row => row.querySelector("code")?.textContent === anchor.text);
    candidates.sort((a, b) => Math.abs(Number(a.querySelector(".session-tools-line-number")?.textContent) - anchor.number)
      - Math.abs(Number(b.querySelector(".session-tools-line-number")?.textContent) - anchor.number));
    if (candidates[0]) detail.scrollTop += candidates[0].getBoundingClientRect().top - detail.getBoundingClientRect().top - anchor.offset;
  }
  function showDetailSkeleton() {
    // 遵循 DESIGN.md 第 26/28/101 条与用户要求：首次读取文件差异时保持工具栏占位高度并渲染纯骨架（右侧换行按钮同步以骨架块占位，不同行混搭），
    // 避免先隐藏工具栏再突然弹出顶推代码正文，也不在上方重复显示“正在读取文件差异…”。
    saveDetailScroll(); detailRecord = null;
    detailControls.hidden = false;
    const statSkel = node("span", "ui-skel");
    if (statSkel.style) { statSkel.style.width = "56px"; statSkel.style.height = "13px"; }
    diffStats.replaceChildren(statSkel);
    wrapButton.hidden = true;
    wrapButton.disabled = true;
    wrapButtonSkel.hidden = false;
    const diffSkel = node("div", "session-tools-diff-skeleton");
    diffSkel.setAttribute("aria-hidden", "true");
    for (const w of ["65%", "48%", "86%", "92%", "54%"]) {
      const line = node("span", "ui-skel");
      if (line.style) { line.style.width = w; line.style.height = "12px"; }
      diffSkel.append(line);
    }
    detail.replaceChildren(diffSkel);
    setDetailNotice("");
  }
  function scrollDiffToLine(line) {
    if (!Number.isSafeInteger(line) || line <= 0) return;
    const row = detail.querySelector(`.session-tools-diff-line[data-new-line="${line}"]`)
      || detail.querySelector(`.session-tools-diff-line[data-old-line="${line}"]`);
    if (!row) return;
    row.scrollIntoView?.({ block: "center", behavior: "smooth" });
    row.classList.remove("quote-locate-pulse");
    void row.offsetWidth;
    row.classList.add("quote-locate-pulse");
    window.setTimeout(() => row.classList.remove("quote-locate-pulse"), 1600);
  }
  async function loadDetail(file, { recordHistory = true, background = false, fresh = false, targetLine = null } = {}) {
    const p = project;
    if (disposed || !authorized || !p) return;
    file = p.list?.files.find(entry => detailKey(entry) === detailKey(file));
    if (!file) return;
    saveCurrentView();
    const epoch = ++detailEpoch, generation = p.generation, id = detailKey(file);
    const signature = JSON.stringify([file.status, file.oldPath || ""]);
    detailController?.abort();
    const controller = new AbortController(); detailController = controller;
    const current = () => !disposed && authorized && opened && detailVisible && ownsProject(p)
      && p.generation === generation && epoch === detailEpoch && !controller.signal.aborted;
    if (!detailVisible || !selectedFile || detailKey(selectedFile) !== id) detailControlsScroll.reset();
    if (!selectedFile || detailKey(selectedFile) !== id) deferredDetail = null;
    selectedFile = file;
    const parts = fileParts(file);
    detailTitle.textContent = parts.name; detailTitle.title = displayedPath(file);
    const repository = p.list?.repositories?.find(repository => repository.path === (file.repository || ""));
    detailLocation.set(file.repository ? `${file.repository} / ${parts.directory}` : parts.directory,
      repository?.git || p.list?.git);
    let cached = p.details.get(id);
    if (cached && cached.response.root !== p.list.root) {
      p.details.delete(id); p.detailIds.delete(id);
      mutation(p, "workspace-detail", JSON.stringify([p.id, id]), "remove"); cached = null;
    }
    if (cached) { if (!background) paintDetail(cached, file); setDetailNotice(""); }
    else {
      showDetailSkeleton();
    }
    if (!background) showDetail({ recordHistory });
    try {
      if (!cached && p.allowRestore) {
        const saved = await readStore(p, "workspace-detail", JSON.stringify([p.id, id]));
        if (!current()) return;
        const response = validStored(saved, p, "workspace-detail", id) && detailResponse(saved.response, file);
        if (response && response.root === p.list?.root) {
          cached = rememberDetail(p, file, response, false); paintDetail(cached, file); setDetailNotice("");
        } else if (saved) mutation(p, "workspace-detail", JSON.stringify([p.id, id]), "remove");
      }
      if (!current()) return;
      const payload = { ...p.target, ...livePayload(fresh), path: file.path, section: file.section,
        ...(file.repository != null ? { repository: file.repository } : {}) };
      let result = await request("/api/workspace/change",
        { ...payload, ...(cached ? { ifRevision: cached.response.revision } : {}) }, controller.signal);
      if (!current()) return;
      observeLive(result);
      if (validRoot(result?.root) && result.root !== p.list?.root) {
        invalidateProject(p, "工作目录已变化，请返回列表后重新打开文件。");
        setDetailNotice("工作目录已变化，请返回列表后重新打开文件。", true);
        void refreshChanges(); return;
      }
      const latestFile = p.list?.files.find(entry => detailKey(entry) === id);
      if (!latestFile) { forgetDetail(p, id); return; }
      if (JSON.stringify([latestFile.status, latestFile.oldPath || ""]) !== signature) {
        void loadDetail(latestFile, { recordHistory: false }); return;
      }
      if (result?.notModified === true) {
        if (cached && result.revision === cached.response.revision && result.root === cached.response.root
            && result.root === p.list.root) {
          setDetailNotice("");
          if (targetLine) scrollDiffToLine(targetLine);
          return;
        }
        result = await request("/api/workspace/change", payload, controller.signal);
        if (!current()) return;
      }
      const response = detailResponse(result, file);
      if (!response) throw new Error("文件差异响应无效，请重新打开文件。");
      if (response.root !== p.list?.root) {
        invalidateProject(p, "工作目录已变化，请返回列表后重新打开文件。");
        setDetailNotice("工作目录已变化，请返回列表后重新打开文件。", true);
        void refreshChanges(); return;
      }
      saveDetailScroll();
      const record = rememberDetail(p, file, response);
      if (readingSelection(detail)) deferredDetail = { p, file, record };
      else {
        paintDetail(record, file);
        setDetailNotice("");
        if (targetLine) scrollDiffToLine(targetLine);
      }
    } catch (error) {
      if (error?.name === "AbortError" || !current()) return;
      if (error.code === 409 && error.message === "该文件的变更状态已更新，请刷新变更列表") {
        if (!readingSelection(detail)) forgetDetail(p, id);
        scheduleLive(350, true);
      } else if ([403, 404, 409, 422].includes(error.code)) {
        invalidateProject(p, `读取差异失败：${error.message}`); setDetailNotice(`读取差异失败：${error.message}`, true);
      } else if (cached && p.details.get(id) === cached) {
        setDetailNotice(`正在显示上次缓存：${error.message}`, true);
      } else {
        clearDetailControls();
        setDetailNotice(`读取差异失败：${error.message}`, true);
        detail.replaceChildren(
          createButton({
            label: "重试",
            ariaLabel: "重新读取该文件差异",
            variant: "text",
            size: "sm",
            onClick: () => void loadDetail(file)
          }));
      }
    } finally {
      if (detailController === controller) detailController = null;
      if (!liveRunning && liveActive()) scheduleLive(liveInterval);
    }
  }
  function renderDiff(diff, host) {
    if (!diff) { host.append(node("p", "session-tools-status", "没有可显示的文本差异。")); return null; }
    const output = node("div", "session-tools-diff");
    output.tabIndex = 0; output.setAttribute("aria-label", "文本差异，可横向滚动");
    // OPT-011：向 Diff 容器与每行挂载结构化路径、分区、仓库及独立旧/新行号，避免跨删增选区行号跳变。
    if (selectedFile?.path) {
      output.dataset.quoteFilePath = selectedFile.repository
        ? `${selectedFile.repository}/${selectedFile.path}` : selectedFile.path;
    }
    if (selectedFile?.section) output.dataset.quoteDiffSection = selectedFile.section;
    if (selectedFile?.repository) output.dataset.quoteDiffRepo = selectedFile.repository;
    const diffCtx = getContext?.() || {};
    if (typeof diffCtx.threadId === "string" && diffCtx.threadId) {
      output.dataset.quoteSourceThreadId = diffCtx.threadId;
    }
    let before = null, after = null, additions = 0, deletions = 0, lineNumberDigits = 2;
    const lines = String(diff).split("\n");
    if (lines.at(-1) === "") lines.pop();
    const fragment = document.createDocumentFragment();
    for (const line of lines) {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      let kind = "meta", lineNumber = "", oldLineNum = null, newLineNum = null;
      if (hunk) { before = Number(hunk[1]); after = Number(hunk[2]); kind = "hunk"; }
      else if (before !== null && line.startsWith("+")) { kind = "add"; newLineNum = after; lineNumber = String(after++); ++additions; }
      else if (before !== null && line.startsWith("-")) { kind = "delete"; oldLineNum = before; lineNumber = String(before++); ++deletions; }
      else if (before !== null && line.startsWith(" ")) {
        kind = "context"; oldLineNum = before++; newLineNum = after; lineNumber = String(after++);
      }
      const row = node("div", `session-tools-diff-line ${kind}`);
      row.dataset.diffKind = kind;
      if (oldLineNum !== null) row.dataset.oldLine = String(oldLineNum);
      if (newLineNum !== null) row.dataset.newLine = String(newLineNum);
      if (lineNumber) {
        lineNumberDigits = Math.max(lineNumberDigits, lineNumber.length);
        row.append(node("span", "session-tools-line-number", lineNumber));
      }
      row.append(node("code", "", line));
      fragment.append(row);
    }
    output.style.setProperty("--line-number-width", `${lineNumberDigits + 1.2}ch`);
    output.append(fragment); host.append(output);
    return [node("span", "session-tools-additions", `+${additions}`),
      node("span", "session-tools-deletions", `−${deletions}`)];
  }
  function renderImages(result, file, host) {
    const comparison = node("div", "session-tools-image-comparison");
    for (const [side, label] of [["before", "修改前"], ["after", "修改后"]]) {
      const value = result[side];
      const source = safeInlineImageSource(value?.dataUrl, { allowSvg: true });
      const figure = node("figure");
      figure.append(node("figcaption", "", label));
      if (value?.exists === false) figure.append(node("p", "session-tools-empty", "此侧不存在文件"));
      else if (imageSource(value?.dataUrl) && source) {
        const link = node("a", "session-tools-image-link");
        link.href = source;
        const image = node("img");
        image.alt = `${displayWorkspacePath(file.path)} · ${label}`; image.src = source;
        link.append(image);
        link.addEventListener("click", event => {
          event.preventDefault(); event.stopPropagation();
          closeImagePreview();
          activeImagePreview = openImagePreview?.(link, image) || null;
        });
        image.addEventListener("error", () => {
          link.replaceWith(node("p", "session-tools-status error-text", "图片无法解码，请刷新后重试。"));
        }, { once: true });
        figure.append(link, node("small", "muted", `${value.mime || "图片"} · ${byteSize(value.size)}`));
      } else figure.append(node("p", "session-tools-status", "图片预览不可用，可能超出读取大小限制。"));
      comparison.append(figure);
    }
    host.append(comparison);
  }
  function renderMetadata(result, host) {
    for (const [side, label] of [["before", "修改前"], ["after", "修改后"]]) {
      const value = result[side];
      if (!value) continue;
      host.append(node("p", "session-tools-hint", value.exists === false ? `${label}：文件不存在`
        : `${label}：${value.mime || value.type || "二进制文件"} · ${byteSize(value.size)}`));
    }
  }
  function restoreInert() {
    if (!inertLocked) return;
    inertLocked = false;
    releaseWorkspaceInertLock(lockOwner);
  }
  function suspendConversation() {
    if (embedded) return;
    inertLocked = true;
    acquireWorkspaceInertLock(workspace, lockOwner, { exclude: [panel, detailPanel] });
  }
  function clearCurrentToolRoute() {
    if (embedded || history.state?.[historyKey]?.owner !== navigationOwner) return;
    const state = stripRelatedReturnToParent({ ...history.state });
    delete state[historyKey];
    try { history.replaceState(state, "", location.href); } catch {}
  }
  function hideChangesImmediate({ restoreFocus = false } = {}) {
    if (!opened && !pageExitHandle?.active && !detailExitHandle?.active && !returnView && panel.hidden && detailPanel.hidden
        && !inertLocked && !changesOverlayActive) return;
    restoreFocusOnPageExit = restoreFocus;
    if (opened) {
      hidePage({ animate: false });
      finishPageExit();
    } else if (pageExitHandle?.active || detailExitHandle?.active) {
      detailExitHandle?.flush?.();
      pageExitHandle?.flush?.();
      finishPageExit();
    } else {
      finishPageExit();
    }
  }
  function recordRoute(route, file = null) {
    if (embedded) return;
    // 剔除其他互斥全屏工具路由键，防止单条历史记录同时携带多个工具键在 popstate 中互相触发。
    const state = clearMobileScreenRoutes(history.state);
    state[historyKey] = { owner: navigationOwner, route, page: activePage, context: contextKey,
      ...(file ? { path: file.path, section: file.section, repository: file.repository || "" } : {}) };
    history.pushState(state, "", location.href);
  }
  function openPage(name, options = {}) {
    if (disposed || !pageTitles[name]) return;
    updateContext();
    beforeOpen?.();
    showPage(name, options);
  }
  function showPage(name, { recordHistory = true, refresh = true } = {}) {
    if (disposed || !pageTitles[name]) return;
    // 打开移动端变更页前先静默冲刷后台任务、子智能体与文件页及其在途退场动画，防止残留层遮挡与延迟抢焦。
    if (!embedded) {
      beforeOverlayOpen?.();
      projectFiles?.close?.({ restoreFocus: false });
    }
    restoreFocusOnPageExit = true;
    const wasOpened = opened;
    const enteringChanges = name === "changes" && (!wasOpened || activePage !== "changes");
    if (!wasOpened) {
      if (!returnView) {
        const messages = workspace.querySelector("#messages");
        returnView = { messages, scrollTop: messages?.scrollTop || 0, context: contextKey };
      } else {
        // 165ms 退场期内取消退场并从过期跨项目覆写切回主会话重进时，对齐 returnView.context 以保留主会话滚动恢复。
        returnView.context = contextKey;
      }
    }
    pageExitHandle?.cancel?.(); pageExitHandle = null;
    if (!detailVisible && detailExitHandle) {
      // 165ms 退场期内取消重进列表页时同步终止残留详情页退场并隐藏，避免旧详情残影或滞后 finishDetailExit 回调。
      detailExitHandle.cancel?.();
      detailExitHandle = null;
      detailPanel.hidden = true;
    }
    resetBackPending();
    directDetail = false;
    opened = true; activePage = name;
    if (detailVisible) hideDetail({ focus: false });
    pageTitle.textContent = pageTitles[name];
    rootLocation.element.hidden = name !== "changes";
    for (const [key, body] of pageBodies) body.hidden = key !== name;
    suspendConversation();
    changesOverlayActive = true; emitOverlay();
    enterMobileScreen(panel, { animate: !embedded && !wasOpened });
    if (recordHistory) recordRoute(name);
    updateContext();
    if (refresh && name === "changes" && changeTarget() && (embedded || enteringChanges || !changesLoaded))
      scheduleLive(0, true);
    if (!embedded) backToConversation.focus({ preventScroll: true });
  }
  function finishPageExit() {
    if (disposed || opened) return;
    if (!pageExitHandle && !detailExitHandle && !returnView && panel.hidden && detailPanel.hidden
        && !inertLocked && !changesOverlayActive) return;
    const returning = !!returnView;
    pageExitHandle?.cancel?.(); pageExitHandle = null;
    detailExitHandle?.cancel?.(); detailExitHandle = null;
    panel.hidden = true;
    detailPanel.hidden = true;
    restoreInert();
    changesOverlayActive = false; emitOverlay();
    if (returnView?.context === contextKey && returnView.messages?.isConnected)
      returnView.messages.scrollTop = returnView.scrollTop;
    returnView = null;
    const shouldFocus = restoreFocusOnPageExit;
    restoreFocusOnPageExit = true;
    directDetail = false;
    resetBackPending();
    if (!embedded && returning && shouldFocus && isAvailable()) restoreMobileScreenFocus(trigger, workspace);
  }
  function closeOwnedChangePopup() {
    const isOwned = trigger => !!trigger
      && (panel?.contains?.(trigger) === true || detailPanel?.contains?.(trigger) === true);
    const pendingTrigger = typeof pendingPopup !== "undefined" ? pendingPopup?.trigger : null;
    const pendingOwned = isOwned(pendingTrigger);
    if (pendingOwned && typeof cancelPendingPopup === "function") cancelPendingPopup();
    if (typeof activePopup !== "undefined" && isOwned(activePopup?.trigger)
        && typeof closePopup === "function") {
      closePopup(false, pendingOwned || !pendingTrigger ? undefined : { exceptTrigger: pendingTrigger });
    }
  }
  function hidePage({ animate = !embedded } = {}) {
    if (disposed || !opened) return;
    closeOwnedChangePopup();
    saveCurrentView(true);
    opened = false;
    stopLive();
    clearActiveLongPresses();
    // 回归防护（StructFix-3）：逻辑关闭事件须在 abort() 与 exitMobileScreen() 之前同步触发，
    // 保证外层先于 AbortError 微任务递增打开代次，不与 165ms 视觉退场结束回调耦合。
    if (!embedded) onOverlayExitStart?.();
    if (detailVisible) hideDetail({ focus: false, animate });
    ++changesEpoch;
    changesController?.abort(); detailController?.abort();
    changesController = null; detailController = null;
    pageExitHandle?.cancel?.();
    pageExitHandle = exitMobileScreen(panel, {
      animate: !embedded && animate,
      remove: false,
      onFinish: () => {
        pageExitHandle = null;
        finishPageExit();
      },
    });
  }
  function showDetail({ recordHistory = true } = {}) {
    const wasVisible = detailVisible;
    closeOwnedChangePopup();
    clearActiveLongPresses();
    resetBackPending();
    detailExitHandle?.cancel?.(); detailExitHandle = null;
    detailVisible = true;
    panel.inert = true;
    if (embedded) panel.hidden = true;
    if (!wasVisible) detail.scrollTop = detailRecord?.scrollTop || 0;
    enterMobileScreen(detailPanel, { animate: !embedded && !wasVisible });
    if (recordHistory && !wasVisible) recordRoute("detail", selectedFile);
    if (!embedded) backToFiles.focus({ preventScroll: true });
  }
  function finishDetailExit(focus) {
    if (disposed || detailVisible) return;
    detailExitHandle?.cancel?.(); detailExitHandle = null;
    detailPanel.hidden = true;
    panel.inert = !opened;
    if (embedded) panel.hidden = !opened;
    if (focus && opened && !embedded && !panel.contains?.(document.activeElement)) {
      const selected = selectedFile && fileTriggers.get(detailKey(selectedFile));
      (selected || backToConversation).focus({ preventScroll: true });
    }
  }
  function hideDetail({ focus = true, animate = !embedded } = {}) {
    if (disposed || !detailVisible) return;
    saveCurrentView();
    detailVisible = false; ++detailEpoch; detailController?.abort(); detailController = null;
    closeImagePreview();
    // 变更详情 165ms 退场期间同步解除下层列表 panel.inert 并迁回焦点，防止期间按 Tab 逃逸出全屏页。
    if (opened) {
      panel.inert = false;
      if (embedded) panel.hidden = false;
      if (focus && !embedded) {
        const selected = selectedFile && fileTriggers.get(detailKey(selectedFile));
        (selected || backToConversation).focus({ preventScroll: true });
      }
    }
    detailExitHandle?.cancel?.();
    detailExitHandle = exitMobileScreen(detailPanel, {
      animate: !embedded && animate,
      remove: false,
      onFinish: () => {
        detailExitHandle = null;
        finishDetailExit(focus);
      },
    });
  }
  function requestBack() {
    if (disposed || !opened || backPending) return;
    if (embedded) { embedded.onClose(); return; }
    const ownsEntry = history.state?.[historyKey]?.owner === navigationOwner;
    if (ownsEntry) {
      // 同步防重入锁：异步 popstate 未到达前阻止快速连点返回/连按 Esc 多次 history.back() 穿透主会话。
      backPending = true;
      backToFiles.disabled = true;
      backToConversation.disabled = true;
    }
    if (detailVisible && !directDetail) hideDetail();
    else hidePage();
    if (ownsEntry) {
      try {
        history.back();
      } catch {
        resetBackPending();
      }
    }
  }
  function handlePopState(event) {
    if (disposed || embedded || !isAvailable()) return;
    resetBackPending();
    const route = event.state?.[historyKey];
    if (route?.owner !== navigationOwner) {
      if (opened) hidePage();
      return;
    }
    const validRoute = route.route === "detail" || Boolean(pageTitles[route.route]);
    if (!opened && validRoute && typeof onOverlayReenter === "function") {
      const reenterState = onOverlayReenter(base => route.context === contextKeyFor(base));
      if (reenterState === "rejected") return;
      if (reenterState === "cleared") {
        // 165ms 退场尚未完成时经 popstate 重进主会话路由：静默把内部上下文与文件页切回主会话，
        // 保留在途 pageExitHandle 交由下方 showPage 执行 cancel()，避免 updateContext 内 hideChangesImmediate 强刷 flush() 与假退场抖动。
        updateContext({ preserveExit: true });
      }
    }
    if (route.context !== contextKey) {
      if (opened) hidePage();
      return;
    }
    beforeOpen?.();
    if (route.route === "detail") {
      if (!opened) showPage(route.page, { recordHistory: false });
      const file = files.find(entry => detailKey(entry) === detailKey(route));
      directDetail = Boolean(file && route.direct === true);
      if (file && (!detailVisible || selectedFile !== file)) void loadDetail(file, { recordHistory: false });
    } else if (pageTitles[route.route]) {
      directDetail = false;
      if (detailVisible) hideDetail();
      if (!opened || activePage !== route.route) showPage(route.route, { recordHistory: false });
    }
  }
  function handleNativeBack(event) {
    if (disposed || embedded || !isAvailable() || !opened || backPending || event.defaultPrevented) return;
    const imageDialog = document.querySelector("#image-preview-dialog[open]");
    if (imageDialog) { event.preventDefault(); imageDialog.close(); return; }
    if (hasTopModalOrPopup()) return;
    event.preventDefault(); requestBack();
  }
  function handleKey(event) {
    if (!opened || disposed || embedded || !isAvailable() || backPending || document.querySelector("dialog[open]")) return;
    if (event.key === "Escape") {
      if (typeof activePopup !== "undefined" && activePopup) return;
      // OPT-011：划词浮动条、移动端选区条或活跃引用预览浮层打开时，礼让全局 Esc 仲裁先关闭浮层，不直接退出变更全屏页（均排除 120ms .is-closing 淡出态防吞键）。
      if (document.querySelector(".quote-preview-popover:not(.is-closing), .quote-selection-toolbar:not([hidden]):not(.is-closing), .quote-mobile-bar:not([hidden])")) return;
      if (typeof cancelPendingPopup === "function" && cancelPendingPopup()) {
        event.preventDefault(); event.stopImmediatePropagation(); return;
      }
      event.preventDefault(); event.stopImmediatePropagation(); requestBack();
    } else if (event.key === "Tab") {
      if ((typeof activePopup !== "undefined" && activePopup) || hasTopModalOrPopup()) return;
      trapMobileScreenTabFocus(detailVisible ? detailPanel : panel, event);
    }
  }
  document.addEventListener("keydown", handleKey, true);
  window.addEventListener("popstate", handlePopState, true);
  window.addEventListener("elves-native-back", handleNativeBack);
  document.addEventListener("visibilitychange", visibilityChanged);
  document.addEventListener("selectionchange", selectionChanged);
  window.addEventListener("focus", resumeLive);
  window.addEventListener("pageshow", resumeLive);
  window.addEventListener("pagehide", pageHidden);
  window.addEventListener("offline", networkOffline);
  window.addEventListener("online", resumeLive);
  // 主导航隐藏整个工作区时也暂停；返回仍复用原标签，只补读当前可见页。
  let ancestorVisible = !workspace.closest?.("[hidden],[inert]");
  const visibilityObserver = typeof MutationObserver === "function" ? new MutationObserver(() => {
    const next = !workspace.closest?.("[hidden],[inert]");
    if (next === ancestorVisible) return;
    ancestorVisible = next;
    if (next) scheduleLive(0, true); else stopLive();
  }) : null;
  for (let parent = workspace; parent; parent = parent.parentElement)
    visibilityObserver?.observe(parent, { attributes: true, attributeFilter: ["hidden", "inert"] });
  if (!embedded) projectFiles = mountSessionFiles({
    workspace, trigger, getContext, beforeOpen,
    beforeShow: () => { beforeOverlayOpen?.(); hideChangesImmediate({ restoreFocus: false }); },
    onUnauthorized, openImagePreview, openVideoPreview, copyText,
    request: transport, isAvailable, onFileContextMenu,
    onOverlayChange: active => { filesOverlayActive = active === true; emitOverlay(); }
  });
  updateContext();

  return {
    updateContext: () => updateContext(),
    getCachedChanges(target = null) {
      if (disposed) return [];
      const targetThreadId = typeof target?.threadId === "string" ? target.threadId : "";
      const targetProjectId = !targetThreadId && typeof target?.projectId === "string" ? target.projectId : "";
      let matched = null;
      if (targetThreadId || targetProjectId) {
        for (const candidate of projects.values()) {
          if (!candidate?.list?.files?.length) continue;
          if (targetThreadId && candidate.target?.threadId === targetThreadId) { matched = candidate; break; }
          if (targetProjectId && candidate.target?.projectId === targetProjectId) { matched = candidate; break; }
        }
      } else if (project?.list?.files?.length) {
        matched = project;
      }
      if (!matched?.list?.files?.length) return [];
      const seen = new Set();
      const result = [];
      for (const file of matched.list.files) {
        if (!file?.path) continue;
        const full = (file.repository ? `${file.repository}/${file.path}` : file.path).replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
        if (!full || seen.has(full)) continue;
        seen.add(full);
        result.push({ path: full, status: typeof file.status === "string" && file.status ? file.status : "M" });
      }
      return result;
    },
    setVisible(value) {
      if (visible === value) return;
      visible = value;
      if (value) scheduleLive(0, true);
      else { closeOwnedChangePopup(); stopLive(); closeImagePreview(); clearActiveLongPresses(); }
    },
    setConnection(value) {
      if (online === value) return;
      online = value;
      if (value) scheduleLive(0, true); else stopLive();
    },
    workspaceChanged(id) {
      if (id && id !== watchId) return;
      scheduleLive();
    },
    open: name => {
      if (name === "files") {
        // 打开移动端文件页前先静默冲刷变更页及其退场定时器，防止备份脏 inert=true 或延迟回调解锁主会话与抢焦。
        if (!embedded) hideChangesImmediate({ restoreFocus: false });
        return projectFiles?.open();
      }
      return openPage(name);
    },
    openFile: (path, line) => {
      if (!embedded) hideChangesImmediate({ restoreFocus: false });
      return projectFiles?.openFile(path, line);
    },
    async openChange(file, snapshot) {
      showPage("changes", { recordHistory: false, refresh: false });
      if (!embedded) directDetail = true;
      selectedFile = file;
      const targetKey = detailKey(file);
      const targetEpoch = detailEpoch;
      const openToken = {
        project,
        key: targetKey,
        path: file.path,
        repository: file.repository || "",
        epoch: targetEpoch
      };
      detailTitle.textContent = fileParts(file).name;
      showDetail({ recordHistory: false });
      if (!detailRecord) {
        if (project) showDetailSkeleton();
        else setDetailNotice(unavailableChanges(), true);
      }
      try {
        // 将 openingChange 赋值放在 try 首行，确保任何异常路径均由 finally 清理，杜绝脏引用残留。
        openingChange = openToken;
        const list = listResponse(snapshot);
        if (list && project) acceptList(project, list);
        else await refreshChanges({ fresh: true });
      } finally {
        if (openingChange === openToken) openingChange = null;
      }
      // 回归防护（W5-4 / P1-6）：acceptList 刷新后会用 listResponse 新构造的对象引用替换 selectedFile，
      // 必须按 detailKey 语义主键比对而非严格引用相等（selectedFile !== file），否则只要文件在列表中就会误判切换并恒返回 false。
      // 异步拉取期间若用户已点返回退出、关闭详情、切到其他差异目标或触发新的详情代次，立即中止且不得写历史；
      // 特别地，当 targetEpoch !== detailEpoch 时表示新请求已接管详情视图，严禁过期请求清空新请求正在展示的加载骨架。
      const sameTarget = Boolean(selectedFile && detailKey(selectedFile) === targetKey);
      if (!liveActive() || !detailVisible || targetEpoch !== detailEpoch || !sameTarget) {
        if (!detailRecord && (!detailVisible || (targetEpoch === detailEpoch && (sameTarget || !selectedFile)))) {
          detail.replaceChildren(); clearDetailControls();
        }
        return false;
      }
      const matched = files.find(entry => detailKey(entry) === targetKey)
        || files.find(entry => entry.path === file.path && (entry.repository || "") === (file.repository || ""));
      if (matched) {
        if (!embedded) {
          directDetail = true;
          const state = clearMobileScreenRoutes(history.state);
          state[historyKey] = {
            owner: navigationOwner, route: "detail", page: activePage, context: contextKey, direct: true,
            path: matched.path, section: matched.section, repository: matched.repository || "",
          };
          history.pushState(state, "", location.href);
        }
        await loadDetail(matched, { fresh: true, targetLine: file.line || null });
        scheduleLive(liveInterval);
        return true;
      }
      // 变更列表刷新失败或该文件在所有分区均已无差异时，递增代次并彻底清理骨架与工具栏占位，返回 false 供上层降级打开文件。
      ++detailEpoch;
      detailRecord = null; detail.replaceChildren(); clearDetailControls();
      const message = missingChangeMessage(project?.list, file);
      setDetailNotice(message || "当前范围已无差异。", !!message);
      scheduleLive(liveInterval);
      return false;
    },
    hide() {
      projectFiles?.close();
      clearCurrentToolRoute();
      hideChangesImmediate({ restoreFocus: false });
    },
    close: requestBack,
    dispose() {
      if (disposed) return;
      closeOwnedChangePopup();
      stopLive();
      closeImagePreview();
      visibilityObserver?.disconnect();
      detailControlsScroll.dispose();
      projectFiles?.dispose();
      saveCurrentView(true);
      disposed = true; opened = false; detailVisible = false; openingChange = null; ++changesEpoch; ++detailEpoch;
      clearActiveLongPresses();
      clearOfflineStopTimer();
      changesController?.abort(); detailController?.abort();
      for (const controller of controllers) controller.abort();
      pageExitHandle?.cancel?.(); pageExitHandle = null;
      detailExitHandle?.cancel?.(); detailExitHandle = null;
      cancelMobileScreenExit(panel); cancelMobileScreenExit(detailPanel);
      restoreInert();
      changesOverlayActive = false; filesOverlayActive = false; emitOverlay();
      for (const finish of [...cacheReads]) finish(null);
      for (const p of projects.values()) {
        clearTimeout(p.saveTimer);
        p.listView.replaceChildren(); p.buttons.clear(); p.groups.clear(); p.repos?.clear();
        for (const record of p.details.values()) { record.view = null; record.stats = null; }
        p.details.clear();
      }
      document.removeEventListener("keydown", handleKey, true);
      window.removeEventListener("popstate", handlePopState, true);
      window.removeEventListener("elves-native-back", handleNativeBack);
      document.removeEventListener("visibilitychange", visibilityChanged);
      document.removeEventListener("selectionchange", selectionChanged);
      window.removeEventListener("focus", resumeLive);
      window.removeEventListener("pageshow", resumeLive);
      window.removeEventListener("pagehide", pageHidden);
      window.removeEventListener("offline", networkOffline);
      window.removeEventListener("online", resumeLive);
      if (history.state?.[historyKey]?.owner === navigationOwner) {
        const state = { ...history.state }; delete state[historyKey];
        history.replaceState(state, "", location.href);
      }
      panel.remove(); detailPanel.remove();
      fileList.replaceChildren(); detail.replaceChildren(); diffStats.replaceChildren();
      fileSearch.removeEventListener("input", searchFiles);
      fileSearchControl.dispose();
      fileList.removeEventListener("scroll", saveListScroll);
      projects.clear(); fileTriggers.clear(); files = [];
      project = null; displayedProject = null; detailRecord = null;
    }
  };
}
