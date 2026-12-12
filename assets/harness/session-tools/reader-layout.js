import * as motionModule from "../ui/motion.js";
import {
  applyConversationGpuShift,
  classifyPushTransition,
  clearConversationGpuShift,
  createRafCoalescer,
} from "../ui/panel-push-motion.js";

const MOTION_ENTER_MS = Number.isFinite(Number(motionModule?.MOTION_ENTER_MS)) ? Number(motionModule.MOTION_ENTER_MS) : 220;
const MOTION_EXIT_MS = Number.isFinite(Number(motionModule?.MOTION_EXIT_MS)) ? Number(motionModule.MOTION_EXIT_MS) : 165;
const MOTION_ENTER_FALLBACK_MS = Number.isFinite(Number(motionModule?.MOTION_ENTER_FALLBACK_MS))
  ? Number(motionModule.MOTION_ENTER_FALLBACK_MS)
  : 280;
const MOTION_EXIT_FALLBACK_MS = Number.isFinite(Number(motionModule?.MOTION_EXIT_FALLBACK_MS))
  ? Number(motionModule.MOTION_EXIT_FALLBACK_MS)
  : 205;

// PC 右侧标签面板布局与推栏动效控制器：
// 管理显式动效状态机（motionPhase: "idle-closed" | "entering" | "idle-open" | "closing"）、
// 面板宽度边界与持久化、toggle 脱壳/归位、分隔线指针/键盘/双击调宽以及 ResizeObserver。
export function createReaderLayout({
  workspace,
  trigger,
  dock,
  separator,
  toolbar,
  tablist,
  toggle,
  views,
  empty,
  desktopMedia,
  desktop,
  contexts,
  getCurrentContext,
  getDisplayedContext,
  setDisplayedContext,
  closePanelPopup,
  beforeDesktopLayout,
  hideMobileOverlay,
  preserveHostWidth = change => change(),
  beginHostWidthDrag = () => {},
  endHostWidthDrag = () => {},
}) {
  const widthKey = "elvesWorkspacePanelWidth";
  // 用户要求（2026-12-09）：PC 右侧标签面板展开 220ms / 收起 165ms（75%+150ms 下限），统一复用 ui/motion.js 兜底常量。
  const READER_ENTER_FALLBACK_MS = MOTION_ENTER_FALLBACK_MS;
  const READER_EXIT_FALLBACK_MS = MOTION_EXIT_FALLBACK_MS;

  // 显式 PC 推栏动效状态机：idle-closed | entering | idle-open | closing
  let motionPhase = "idle-closed";
  let readerMotion = null;
  let gpuShiftToken = null;
  let drag = null;
  const transientClassCleanups = typeof WeakMap === "function" ? new WeakMap() : null;

  // 默认 480px 便于并排阅读；仅用户拖动或键盘调整才保存，窗口临时变窄不能覆盖偏好。
  let preferredWidth = 480;
  try {
    const saved = Number(localStorage.getItem(widthKey));
    if (Number.isFinite(saved) && saved >= 200 && saved <= 10000) preferredWidth = saved;
  } catch {}

  function widthBounds() {
    // 严格按布局状态类与轨道变量读取侧栏占用宽度，绝不读取处于 scale(0.96) 或 position:absolute 退场中的 sidebar.getBoundingClientRect().width。
    const sidebarState = readDesktopSidebarState();
    const available = workspace.clientWidth - (sidebarState.open ? sidebarState.width : 0);
    // 桌面标签面板至少 320px，供新标签入口排两列；拖动、键盘与恢复均用同一下限。
    // 空间充足时给主会话留 360px，不足时面板停在下限，主会话使用剩余宽度。
    const minimum = 320;
    return { minimum, maximum: Math.max(minimum, Math.floor(available - 360)) };
  }

  function resize(width = getCurrentContext()?.width ?? preferredWidth, persist = false) {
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
        const currentContext = getCurrentContext();
        if (currentContext) currentContext.width = next;
        try {
          localStorage.setItem(widthKey, String(next));
        } catch {}
      }
      return next;
    });
  }

  // PC 左侧会话栏展开/收起时由 shell.js 同帧调用，按最新 widthBounds() 重新钳制或恢复右侧面板宽度：
  // - 仅在桌面端、存在有效上下文且 workspace.clientWidth > 0 时生效；
  // - 右栏展开时将宽度收敛至 clamp(偏好宽, minimum, maximum)，守住主会话 360px 最小宽并在左栏折叠时无损恢复用户偏好宽；
  // - 右栏未展开时仅刷新 separator 的 aria-valuemin / aria-valuemax 边界；
  // - 绝不修改 preferredWidth / currentContext.width 持久化偏好，绝不中断在途 readerMotion 或误清左栏 GPU shift。
  function syncBoundsForSidebarChange({ preserveHost = false } = {}) {
    if (!desktop() || !(workspace.clientWidth > 0)) return null;
    const currentContext = getCurrentContext();
    if (!currentContext) return null;
    const { minimum, maximum } = widthBounds();
    const targetWidth = drag ? drag.current : (currentContext.width ?? preferredWidth);
    const clampedWidth = Math.round(Math.max(minimum, Math.min(maximum, targetWidth)));
    const expanded = currentContext.expanded === true;
    const applyBounds = () => {
      separator.setAttribute("aria-valuemin", String(minimum));
      separator.setAttribute("aria-valuemax", String(maximum));
      if (!expanded) return clampedWidth;
      if (drag) drag.current = clampedWidth;
      workspace.style.setProperty("--workspace-reader-width", `${clampedWidth}px`);
      separator.setAttribute("aria-valuenow", String(clampedWidth));
      separator.setAttribute("aria-valuetext", `${clampedWidth} 像素`);
      return clampedWidth;
    };
    if (expanded && preserveHost) {
      return preserveHostWidth(applyBounds);
    }
    return applyBounds();
  }

  // 用户确认（2026-12-09 PC 标签动效方案 A）：仅在桌面端且支持动画、非减少动效时播放平滑推栏，
  // 切会话/跨断点/拖拽调宽/授权变更走瞬时切换，零影响移动端与同步单测环境。
  function canAnimateReader() {
    if (typeof setTimeout !== "function" || typeof requestAnimationFrame !== "function") return false;
    if (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)")?.matches === true) {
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

  function getConversationElement() {
    return workspace.querySelector?.(":scope > .conversation") || null;
  }

  function readCssPx(element, prop, fallback) {
    const inlineRaw = element?.style?.getPropertyValue?.(prop) ?? element?.style?.values?.get?.(prop);
    const inlineNum = Number.parseFloat(inlineRaw);
    if (Number.isFinite(inlineNum) && inlineNum > 0) return inlineNum;
    const computedRaw = typeof window !== "undefined" ? window.getComputedStyle?.(element)?.getPropertyValue?.(prop) : "";
    const computedNum = Number.parseFloat(computedRaw);
    return Number.isFinite(computedNum) && computedNum > 0 ? computedNum : fallback;
  }

  function readDesktopSidebarState() {
    const isSessionWindow = typeof document !== "undefined" && document?.documentElement?.dataset?.sessionWindow === "true";
    const sidebarEl = workspace.querySelector?.(":scope > .sidebar") || null;
    const sidebarComputedDisplay = sidebarEl && typeof window !== "undefined" ? window.getComputedStyle?.(sidebarEl)?.display : "";
    const sidebarHidden =
      !sidebarEl ||
      sidebarEl.hidden === true ||
      sidebarEl.style?.display === "none" ||
      sidebarEl.style?.getPropertyValue?.("display") === "none" ||
      sidebarComputedDisplay === "none";
    if (
      isSessionWindow ||
      sidebarHidden ||
      workspace.classList.contains("sidebar-collapsed") ||
      workspace.classList.contains("related-session-view")
    ) {
      return { open: false, width: 0, trackWidth: 280 };
    }
    const trackWidth = readCssPx(workspace, "--sidebar-layout-width", 280);
    return {
      open: true,
      width: trackWidth,
      trackWidth,
    };
  }

  function readCurrentReaderWidth() {
    const fromStyle = readCssPx(workspace, "--workspace-reader-width", NaN);
    if (Number.isFinite(fromStyle) && fromStyle > 0) return fromStyle;
    const fromAria = Number(separator.getAttribute?.("aria-valuenow"));
    if (Number.isFinite(fromAria) && fromAria > 0) return fromAria;
    return getCurrentContext()?.width ?? preferredWidth;
  }

  function planReaderPush(opening, readerWidth) {
    const hostWidth = workspace.clientWidth || workspace.getBoundingClientRect?.().width || 0;
    const viewportWidth = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : hostWidth;
    const sidebarState = readDesktopSidebarState();
    const maxContentWidth = readCssPx(workspace, "--conversation-max-width", 950);
    const minEdgePadding = readCssPx(workspace, "--layout-content-gutter", 24);
    return classifyPushTransition({
      hostWidth,
      viewportWidth,
      sidebarOpenBefore: sidebarState.open,
      sidebarOpenAfter: sidebarState.open,
      readerOpenBefore: !opening,
      readerOpenAfter: opening,
      sidebarWidth: sidebarState.trackWidth,
      readerWidth,
      maxContentWidth,
      minEdgePadding,
    });
  }

  function finishReaderMotion({
    completeExit = false,
    restoreToggleHost = true,
    clearMotionClasses = true,
    clearGpuShift = true,
    forceClearGpuShift = false,
    settleLayout = false,
  } = {}) {
    const active = readerMotion;
    if (active) {
      readerMotion = null;
      if (active.timer != null) clearTimeout(active.timer);
      if (active.onTransitionEnd) {
        dock.removeEventListener?.("transitionend", active.onTransitionEnd);
      }
    }
    if (clearMotionClasses) {
      workspace.classList.remove("workspace-reader-entering", "workspace-reader-closing");
    }
    if (clearGpuShift) {
      if (forceClearGpuShift) {
        clearConversationGpuShift(getConversationElement(), { force: true });
        gpuShiftToken = null;
      } else if (gpuShiftToken != null) {
        clearConversationGpuShift(getConversationElement(), { token: gpuShiftToken });
        gpuShiftToken = null;
      }
    }
    unpinToggleForMotion();
    const shouldBeExpanded = desktop() && getCurrentContext()?.expanded === true;
    if (completeExit && !shouldBeExpanded) {
      dock.hidden = true;
      dock.inert = true;
    }
    if (restoreToggleHost) placeToggleAtRest(shouldBeExpanded && !dock.hidden);
    motionPhase = shouldBeExpanded && !dock.hidden ? "idle-open" : "idle-closed";
    // 在途推栏动画被中途打断（窗口缩放、切会话、拖拽调宽）时强制回流提交最终轨道宽度，消除残留半截过渡帧。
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

  const dragResizeCoalescer = createRafCoalescer(targetWidth => {
    if (!drag) return;
    drag.current = resize(targetWidth);
  });

  function finishDrag(persist) {
    if (!drag) return;
    if (persist) {
      dragResizeCoalescer.flush();
    } else {
      dragResizeCoalescer.cancel();
    }
    const previous = drag;
    drag = null;
    workspace.classList.remove("workspace-reader-resizing");
    if (separator.hasPointerCapture?.(previous.pointer)) separator.releasePointerCapture(previous.pointer);
    try {
      resize(persist ? previous.current : (getCurrentContext()?.width ?? preferredWidth), persist);
    } finally {
      endHostWidthDrag(previous.anchorToken);
    }
  }

  function syncLayout({ animate = true } = {}) {
    // 用户要求 PC 按会话恢复标签及阅读状态；旧 DOM/iframe 留在原位置，只隐藏，避免移动 iframe 导致重新加载。
    // 面板展开/隐藏会改变主会话宽度，外层统一包裹 preserveHostWidth，使主会话滚动条同帧对齐原阅读正文。
    preserveHostWidth(() => {
      const currentContext = getCurrentContext();
      const displayedContext = getDisplayedContext();
      if (!dock.hidden && displayedContext) displayedContext.scrollLeft = tablist.scrollLeft;
      const visible = desktop() && currentContext?.expanded === true;
      const tabs = currentContext?.tabs;
      const sameContext = displayedContext === currentContext;
      const wasVisible = !dock.hidden && (workspace.classList.contains("workspace-reader-open") || motionPhase === "entering");
      const wasShowingAny = !dock.hidden;
      const shouldAnimateEnter =
        animate && visible && !wasVisible && desktop() && canAnimateReader() && (sameContext || displayedContext === null);
      const shouldAnimateExit = animate && !visible && wasVisible && sameContext && desktop() && canAnimateReader();
      const crossContextToggle = !sameContext && displayedContext !== null && visible !== wasVisible;

      if (!visible) closePanelPopup();
      // 先通知即将隐藏的面板采集滚动锚点与可见状态（必须在 dock.hidden / record.view.hidden 设为 true 之前，
      // 否则浏览器切 display:none 会立即把 scrollTop 归零导致非贴底阅读位置丢失）。
      for (const context of contexts.values())
        for (const record of context.tabs.values()) {
          const selected = context === currentContext && record.key === context.active;
          if (!(visible && selected)) record.renderer.setVisible?.(false);
        }
      // 先在切换桌面面板可见性前释放非挂起的移动端全屏整页，避免 unlockWorkspace 回写旧 inert 锁死桌面面板。
      beforeDesktopLayout?.();

      if (shouldAnimateEnter) {
        const alreadyClosing = motionPhase === "closing";
        const pinRect = captureTogglePinRect();
        const conversation = getConversationElement();
        // 反向打断关闭动画时暂留旧过渡类与 GPU shift（clearMotionClasses / clearGpuShift: false），
        // 确保面板与主会话均从当前实时插值位置平滑衔接。
        finishReaderMotion({ completeExit: false, restoreToggleHost: false, clearMotionClasses: false, clearGpuShift: false });
        dock.hidden = false;
        dock.inert = false;
        views.hidden = !tabs?.size;
        empty.hidden = !!tabs?.size;
        toggle.hidden = false;
        toggle.title = "隐藏标签页";
        toggle.setAttribute("aria-label", toggle.title);
        toggle.setAttribute("aria-expanded", "true");
        if (!applyTogglePinRect(pinRect)) placeToggleAtRest(true);
        for (const context of contexts.values())
          for (const record of context.tabs.values()) {
            const selected = context === currentContext && record.key === context.active;
            record.tab.hidden = context !== currentContext;
            record.view.hidden = !selected;
            record.view.inert = !selected;
          }
        for (const context of contexts.values())
          for (const record of context.tabs.values()) {
            const selected = context === currentContext && record.key === context.active;
            if (selected) record.renderer.setVisible?.(true);
          }
        setDisplayedContext(currentContext);
        hideMobileOverlay?.();
        const targetWidth = resize();
        const pushPlan = planReaderPush(true, targetWidth);
        tablist.scrollLeft = currentContext.scrollLeft;
        workspace.classList.remove("workspace-reader-closing", "workspace-reader-open");
        workspace.classList.add("workspace-reader-entering");
        if (!alreadyClosing) dock.getBoundingClientRect?.();
        // 用户拍板（OPT-013 方案 A）：首帧一次性切换至终态三列宽，零逐帧网格与 padding 过渡；
        // 路径 A1（未缩窄）仅对居中正文与输入子块施加纯 GPU FLIP 平移，路径 A2（缩窄）由外层 preserveHostWidth 执行单次滚动锚点校准。
        workspace.classList.add("workspace-reader-open");
        if (pushPlan.mode === "gpu-shift" && conversation) {
          gpuShiftToken = applyConversationGpuShift(conversation, pushPlan.shiftX, {
            durationMs: MOTION_ENTER_MS,
            easing: "var(--motion-ease-enter)",
            previousToken: gpuShiftToken,
          });
        } else {
          // 进入 single-reflow-slide（A2）主列重排后，必须强制清除对侧可能在途的旧 A1 GPU 平移，
          // 防止已重排正文按过期参考系继续偏移跳变。
          clearConversationGpuShift(conversation, { force: true });
          gpuShiftToken = null;
        }
        const onTransitionEnd = event => {
          if (event?.target && event.target !== dock) return;
          if (event?.propertyName && event.propertyName !== "transform" && event.propertyName !== "opacity") return;
          finishReaderMotion({ completeExit: false });
        };
        dock.addEventListener?.("transitionend", onTransitionEnd);
        motionPhase = "entering";
        readerMotion = {
          kind: "enter",
          mode: pushPlan.mode,
          onTransitionEnd,
          timer: setTimeout(() => finishReaderMotion({ completeExit: false }), READER_ENTER_FALLBACK_MS),
        };
        return;
      }

      if (shouldAnimateExit) {
        const alreadyEntering = motionPhase === "entering";
        const pinRect = captureTogglePinRect();
        const conversation = getConversationElement();
        // 先收敛未完成的拖拽调宽，确保 planReaderPush 基于回滚后的真实面板宽度判定路径与位移。
        finishDrag(false);
        const pushPlan = planReaderPush(false, readCurrentReaderWidth());
        // 反向打断展开动画时同样暂留旧过渡类与 GPU shift，防止提前提交终值跳帧。
        finishReaderMotion({ completeExit: false, restoreToggleHost: false, clearMotionClasses: false, clearGpuShift: false });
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
        setDisplayedContext(currentContext);
        workspace.classList.remove("workspace-reader-entering");
        workspace.classList.add("workspace-reader-closing");
        // 正常稳态关闭时，先在 workspace-reader-open 仍存在时锁定 dock 的 position:absolute 与起始 transform/opacity，
        // 再移除 workspace-reader-open 一次性将主会话归位，保证零逐帧网格重排且稳定触发纯 GPU 退场过渡。
        if (!alreadyEntering) dock.getBoundingClientRect?.();
        workspace.classList.remove("workspace-reader-open");
        if (pushPlan.mode === "gpu-shift" && conversation) {
          gpuShiftToken = applyConversationGpuShift(conversation, pushPlan.shiftX, {
            durationMs: MOTION_EXIT_MS,
            easing: "var(--motion-ease-exit)",
            previousToken: gpuShiftToken,
          });
        } else {
          // 进入 single-reflow-slide（A2）主列重排后，必须强制清除对侧可能在途的旧 A1 GPU 平移，
          // 防止已重排正文按过期参考系继续偏移跳变。
          clearConversationGpuShift(conversation, { force: true });
          gpuShiftToken = null;
        }
        const onTransitionEnd = event => {
          if (event?.target && event.target !== dock) return;
          if (event?.propertyName && event.propertyName !== "transform" && event.propertyName !== "opacity") return;
          finishReaderMotion({ completeExit: true });
        };
        dock.addEventListener?.("transitionend", onTransitionEnd);
        motionPhase = "closing";
        readerMotion = {
          kind: "exit",
          mode: pushPlan.mode,
          onTransitionEnd,
          timer: setTimeout(() => finishReaderMotion({ completeExit: true }), READER_EXIT_FALLBACK_MS),
        };
        return;
      }

      // 同会话处于 165ms 关闭动画期间收到普通上下文刷新（如后台消息到达）：继续让退场动画自然完成，不提前掐断。
      if (motionPhase === "closing" && !visible && sameContext && animate && desktop()) {
        setDisplayedContext(currentContext);
        return;
      }

      // 瞬时路径：切会话、跨断点、非动画刷新或减少动效时立即结算在途推栏（同会话入场动画中刷新内容不中断入场）。
      if (readerMotion && (!visible || !sameContext || !animate || !desktop())) {
        finishReaderMotion({
          completeExit: !visible,
          forceClearGpuShift: !sameContext || !desktop(),
          settleLayout: true,
        });
      } else if ((!sameContext || !desktop()) && gpuShiftToken != null) {
        clearConversationGpuShift(getConversationElement(), { force: true });
        gpuShiftToken = null;
      }
      if (crossContextToggle || (wasShowingAny && !visible && !sameContext)) {
        workspace.classList.add("workspace-reader-instant");
      }
      dock.hidden = !visible;
      dock.inert = !visible;
      views.hidden = !tabs?.size;
      empty.hidden = !!tabs?.size;
      workspace.classList.toggle("workspace-reader-open", visible);
      toggle.hidden = !desktop();
      toggle.title = visible ? "隐藏标签页" : "打开标签页";
      toggle.setAttribute("aria-label", toggle.title);
      toggle.setAttribute("aria-expanded", String(visible));
      // 用户要求开关固定在窗口右上角：展开时移到标签栏最右侧，收起时回到会话菜单右侧。
      // 两处右内边距均为 24px，按钮均为 32px；需与 style.css 的标签栏和会话页头同步保持坐标。
      // 若当前仍在 220ms 入场推栏中（如 <220ms 快返的新建侧边触发二次 syncLayout），保持 toggle 由 readerMotion 托管，避免提前搬移踢焦。
      if (!readerMotion) placeToggleAtRest(visible);
      for (const context of contexts.values())
        for (const record of context.tabs.values()) {
          const selected = context === currentContext && record.key === context.active;
          record.tab.hidden = context !== currentContext;
          record.view.hidden = !selected;
          record.view.inert = !selected;
        }
      // 待节点解除 hidden 后再通知目标面板恢复可见，确保布局与滚动锚点测量有效。
      for (const context of contexts.values())
        for (const record of context.tabs.values()) {
          const selected = context === currentContext && record.key === context.active;
          if (visible && selected) record.renderer.setVisible?.(true);
        }
      setDisplayedContext(currentContext);
      if (visible) {
        hideMobileOverlay?.();
        resize();
        tablist.scrollLeft = currentContext.scrollLeft;
      } else finishDrag(false);
      if (!readerMotion) motionPhase = visible ? "idle-open" : "idle-closed";
      if (workspace.classList.contains("workspace-reader-instant")) {
        workspace.getBoundingClientRect?.();
        workspace.classList.remove("workspace-reader-instant");
      }
    });
  }

  const onSeparatorPointerDown = event => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    if (readerMotion) finishReaderMotion({ completeExit: motionPhase === "closing", settleLayout: true });
    dragResizeCoalescer.cancel();
    // 拖拽开始时锁定单个基准锚点，连续 pointermove 期间经 rAF 合帧始终对齐该锚点，避免逐帧重采造成累积漂移。
    const anchorToken = beginHostWidthDrag();
    const width = resize();
    drag = { pointer: event.pointerId, x: event.clientX, width, current: width, anchorToken };
    separator.setPointerCapture(event.pointerId);
    workspace.classList.add("workspace-reader-resizing");
  };
  const onSeparatorPointerMove = event => {
    if (!drag || drag.pointer !== event.pointerId) return;
    dragResizeCoalescer.schedule(drag.width + drag.x - event.clientX);
  };
  const onSeparatorPointerUp = event => {
    if (drag?.pointer === event.pointerId) finishDrag(true);
  };
  const onSeparatorPointerCancel = () => finishDrag(false);
  const onSeparatorLostPointerCapture = () => finishDrag(false);
  const onSeparatorDblClick = () => {
    if (readerMotion) finishReaderMotion({ completeExit: motionPhase === "closing", settleLayout: true });
    dragResizeCoalescer.cancel();
    resize(480, true);
  };
  const onSeparatorKeyDown = event => {
    const width = Number(separator.getAttribute("aria-valuenow"));
    const bounds = widthBounds();
    // 分隔线也可用方向键每次调整 20px，Home/End 到两端，避免只能靠鼠标拖动。
    const next = { ArrowLeft: width + 20, ArrowRight: width - 20, Home: bounds.minimum, End: bounds.maximum }[event.key];
    if (next == null) return;
    event.preventDefault();
    if (readerMotion) finishReaderMotion({ completeExit: motionPhase === "closing", settleLayout: true });
    dragResizeCoalescer.cancel();
    resize(next, true);
  };

  separator.addEventListener("pointerdown", onSeparatorPointerDown);
  separator.addEventListener("pointermove", onSeparatorPointerMove);
  separator.addEventListener("pointerup", onSeparatorPointerUp);
  separator.addEventListener("pointercancel", onSeparatorPointerCancel);
  separator.addEventListener("lostpointercapture", onSeparatorLostPointerCapture);
  separator.addEventListener("dblclick", onSeparatorDblClick);
  separator.addEventListener("keydown", onSeparatorKeyDown);

  let lastObservedWorkspaceWidth = workspace.clientWidth || 0;
  const observer =
    typeof ResizeObserver === "function"
      ? new ResizeObserver(entries => {
          const sidebarAnimating = workspace.classList.contains("sidebar-entering") || workspace.classList.contains("sidebar-closing");
          const nextWorkspaceWidth = workspace.clientWidth || 0;
          const workspaceResized = nextWorkspaceWidth !== lastObservedWorkspaceWidth;
          lastObservedWorkspaceWidth = nextWorkspaceWidth;
          // 仅观察并响应 workspace 自身缩放；左栏进出动画离流期间若 workspace 宽度未变，绝不误掐在途左右推栏或清除左栏 GPU shift。
          if (sidebarAnimating && !workspaceResized) return;
          if (Array.isArray(entries) && entries.length > 0 && entries.every(entry => entry?.target && entry.target !== workspace)) {
            return;
          }
          if (readerMotion && workspaceResized) {
            finishReaderMotion({ completeExit: motionPhase === "closing", settleLayout: true });
          }
          if (desktop() && getCurrentContext()?.expanded && !drag) resize();
        })
      : null;
  observer?.observe(workspace);
  const onDesktopMediaChange = () => syncLayout({ animate: false });
  desktopMedia.addEventListener("change", onDesktopMediaChange);

  return {
    getPreferredWidth: () => preferredWidth,
    getMotionPhase: () => motionPhase,
    isAnimating: () => motionPhase === "entering" || motionPhase === "closing",
    isSteadyOpen: () => !dock.hidden && workspace.classList.contains("workspace-reader-open") && motionPhase === "idle-open",
    resize,
    syncBoundsForSidebarChange,
    syncLayout,
    finishReaderMotion,
    finishDrag,
    pulseTransientClass,
    dispose() {
      dragResizeCoalescer.cancel();
      finishReaderMotion({ completeExit: false, forceClearGpuShift: true });
      finishDrag(false);
      observer?.disconnect();
      desktopMedia.removeEventListener("change", onDesktopMediaChange);
      separator.removeEventListener("pointerdown", onSeparatorPointerDown);
      separator.removeEventListener("pointermove", onSeparatorPointerMove);
      separator.removeEventListener("pointerup", onSeparatorPointerUp);
      separator.removeEventListener("pointercancel", onSeparatorPointerCancel);
      separator.removeEventListener("lostpointercapture", onSeparatorLostPointerCapture);
      separator.removeEventListener("dblclick", onSeparatorDblClick);
      separator.removeEventListener("keydown", onSeparatorKeyDown);
      workspace.classList.remove(
        "workspace-reader-open",
        "workspace-reader-resizing",
        "workspace-reader-entering",
        "workspace-reader-closing",
        "workspace-reader-instant",
      );
      workspace.style.removeProperty("--workspace-reader-width");
    },
  };
}
