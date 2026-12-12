// 主题化悬停提示：替代浏览器原生 title，使输入区、关联菜单及正文压缩提示跟随网页配色。

import { element } from "./dom.js";

export function installComposerTooltips() {
  // 用户要求 hover 信息跟随 Codex 配色；浏览器原生 title 无法应用网页主题，编辑区改用可访问的普通提示层。
  // 全部会话事件行（压缩、目标已完成、切换模型等）统一复用同一提示层并支持点击固定；其他提示和已有独立上下文提示的触屏交互不变。
  const scope = ".composer-area,.composer-popover,.composer-add-popup,.queued-message-popup,.transcript-event";
  let pending = null,
    timer = null,
    closeTimer = null,
    node = null,
    observer = null;
  const contents = new WeakMap(),
    titles = new WeakMap(),
    hooks = new WeakMap();
  const isMetrics = trigger => trigger?.id === "session-metrics" || trigger?.classList?.contains?.("composer-metrics") === true;
  const isTranscriptEventTrigger = trigger => Boolean(trigger?.closest?.(".transcript-event"));
  const available = trigger => trigger.isConnected && !trigger.closest("[hidden],[inert]");
  const pinnedEventTooltip = () => pending?.pinned && isTranscriptEventTrigger(pending.trigger);
  const pinnedMetricsTooltip = () => Boolean(pending?.pinned && isMetrics(pending.trigger));
  function repositionMetricsTooltip() {
    if (!node || !pinnedMetricsTooltip()) return false;
    const { trigger } = pending;
    if (!available(trigger)) {
      close();
      return true;
    }
    const anchor = trigger.getBoundingClientRect(),
      view = window.visualViewport;
    const left = view?.offsetLeft || 0,
      top = view?.offsetTop || 0;
    const right = left + (view?.width || window.innerWidth),
      bottom = top + (view?.height || window.innerHeight);
    // 用户要求（2026-12-10）：Token 统计弹窗已去除悬停气泡逻辑，不因会话生成自动滚动、页面其他区域滚动、
    // 视口变化或切窗失焦自行关闭；仅入口自身隐藏/不可见或移出可见区域时收起，否则跟随入口原位重定位。
    if (
      anchor.width <= 0 ||
      anchor.height <= 0 ||
      anchor.top >= bottom ||
      anchor.bottom <= top ||
      anchor.left >= right ||
      anchor.left + anchor.width <= left
    )
      close();
    else position();
    return true;
  }
  function repositionEventTooltip() {
    if (!node || !pinnedEventTooltip()) return false;
    const { trigger } = pending;
    if (!available(trigger)) {
      close();
      return true;
    }
    const anchor = trigger.getBoundingClientRect(),
      view = window.visualViewport;
    const left = view?.offsetLeft || 0,
      top = view?.offsetTop || 0;
    const right = left + (view?.width || window.innerWidth),
      bottom = top + (view?.height || window.innerHeight);
    const messages = trigger.closest("#messages,.messages")?.getBoundingClientRect();
    // 固定的压缩气泡随自动滚动和布局更新重新定位；只有原事件真正离开会话可见区时才收起。
    // 同时检查消息滚动区与 visualViewport，避免同文档侧边面板、手机缩放时把已离开的事件钳回屏幕。
    if (
      anchor.width <= 0 ||
      anchor.height <= 0 ||
      anchor.top >= Math.min(bottom, messages?.bottom ?? bottom) ||
      anchor.bottom <= Math.max(top, messages?.top ?? top) ||
      anchor.left >= Math.min(right, messages ? messages.left + messages.width : right) ||
      anchor.left + anchor.width <= Math.max(left, messages?.left ?? left)
    )
      close();
    else position();
    return true;
  }
  function position() {
    if (!pending || !node) return;
    const view = window.visualViewport,
      left = view?.offsetLeft || 0,
      top = view?.offsetTop || 0;
    const width = view?.width || window.innerWidth,
      height = view?.height || window.innerHeight;
    const { trigger } = pending,
      metrics = isMetrics(trigger);
    const point = metrics ? null : pending.point,
      anchor = trigger.getBoundingClientRect();
    // 用户要求 Token 统计弹窗仅点击/键盘触发，始终从底部统计文字左侧向右展开，主会话、手机与侧边一致。
    // 取第一组文字的位置，包含普通统计的 2px / 侧边统计的 14px 内边距；不以容器中心或鼠标点定位。
    const metricsLeft = metrics
      ? Math.max(
          left + 8,
          Math.min(trigger.querySelector(".composer-metric-group")?.getBoundingClientRect().left ?? anchor.left, left + width - 8),
        )
      : null;
    if (pending.content || metrics) {
      // 从对齐位置到可视区域右边缘保留 8px；窄屏缩窄卡片，避免重新居中或向左移动而破坏对齐。
      node.style.maxWidth = `${Math.max(0, metrics ? left + width - metricsLeft - 8 : width - 16)}px`;
      node.style.maxHeight = `${Math.max(0, height - 16)}px`;
    }
    const box = node.getBoundingClientRect();
    // Token 统计始终按底部入口定位；其他侧边 hover 仍以悬停点为锚。均保留 6px 上下间距及 8px 视口留白。
    const x = point?.x ?? anchor.left + anchor.width / 2;
    const above = (point?.y ?? anchor.top) - box.height - 6;
    const below = (point?.y ?? anchor.bottom) + 6;
    node.style.left = `${metricsLeft ?? Math.max(left + 8, Math.min(x - box.width / 2, left + width - box.width - 8))}px`;
    node.style.top = `${Math.max(top + 8, Math.min(above >= top + 8 ? above : below, top + height - box.height - 8))}px`;
  }
  function renderContent() {
    if (!node || !pending?.content) return;
    const scroll = node.scrollTop;
    node.replaceChildren();
    pending.content.render(node);
    node.setAttribute("role", pending.pinned ? "dialog" : "tooltip");
    node.setAttribute("aria-label", "Token 统计");
    if (pending.pinned) node.setAttribute("aria-modal", "false");
    else node.removeAttribute("aria-modal");
    node.scrollTop = scroll;
  }
  function update(trigger, title, content) {
    const text = String(title || "").trim();
    if (content) contents.set(trigger, content);
    else if (content === null) contents.delete(trigger);
    if (isMetrics(trigger)) {
      // 用户要求 Token 统计弹窗改为点击出现、去除 hover 出现逻辑：
      // 将纯文本摘要存入内部映射并移除 DOM 原生 title，避免悬停时触发自定义气泡或浏览器原生提示。
      if (text) titles.set(trigger, text);
      else titles.delete(trigger);
      trigger.removeAttribute("title");
    }
    if (pending?.trigger !== trigger) return;
    // Fast 等异步状态变化时更新同一提示，含 300ms 等待期间；移开鼠标后也恢复最新文案。
    pending.title = text;
    const prevContent = pending.content;
    const nextContent = contents.get(trigger);
    const contentChanged = nextContent?.key !== prevContent?.key;
    pending.content = nextContent;
    trigger.removeAttribute("title");
    if (!pending.title && !pending.content) {
      close();
      return;
    }
    // 键盘焦点打开的气泡在按钮变为 disabled 后浏览器会丢失焦点且未必触发 focusout，立即关闭防止悬空残留。
    if (!pending.pinned && pending.openedByFocus && trigger.disabled) {
      close();
      return;
    }
    if (node && pending.content) {
      // 仅本轮耗时每秒读秒更新时支持原地局部刷新，避免重建 DOM 打断用户在弹窗内的文本选中。
      if (contentChanged && pending.content.patch?.(node, prevContent) !== true) renderContent();
      position();
    } else if (node && node.textContent !== pending.title) {
      node.textContent = pending.title;
      position();
    }
  }
  function close() {
    clearTimeout(timer);
    timer = null;
    clearTimeout(closeTimer);
    closeTimer = null;
    observer?.disconnect();
    observer = null;
    const closedTrigger = pending?.trigger ?? null;
    if (pending) {
      const { trigger, title, pinned } = pending;
      // Token 统计仅点击打开，关闭时不向 DOM 回写 title，防止后续悬停弹出浏览器原生提示。
      if (!isMetrics(trigger) && !trigger.hasAttribute("title")) trigger.setAttribute("title", title);
      if (pinned) trigger.setAttribute("aria-expanded", "false");
      const descriptions = (trigger.getAttribute("aria-describedby") || "")
        .split(/\s+/)
        .filter(id => id && id !== "composer-hover-tooltip");
      if (descriptions.length) trigger.setAttribute("aria-describedby", descriptions.join(" "));
      else trigger.removeAttribute("aria-describedby");
    }
    node?.remove();
    node = null;
    pending = null;
    if (closedTrigger) hooks.get(closedTrigger)?.onClose?.();
  }
  function target(event) {
    const trigger = event.target?.closest?.("[title]") || pending?.trigger;
    // Token 统计（#session-metrics / .composer-metrics）仅响应点击及键盘 Enter/Space，不参与鼠标 hover 或焦点自动弹出。
    return trigger &&
      trigger.contains(event.target) &&
      trigger.closest(scope) &&
      trigger.id !== "context-info" &&
      !trigger.classList?.contains?.("context-info") &&
      !isMetrics(trigger)
      ? trigger
      : null;
  }
  function prepare(trigger) {
    if (pending?.trigger === trigger) return true;
    close();
    hooks.get(trigger)?.beforeOpen?.();
    const rawTitle = trigger.getAttribute("title")?.trim();
    const title = isMetrics(trigger) ? rawTitle || titles.get(trigger) || "" : rawTitle || "";
    const content = contents.get(trigger);
    if (!title && !content) return false;
    if (isMetrics(trigger) && rawTitle) titles.set(trigger, rawTitle);
    pending = { trigger, title, content, pinned: false, point: null };
    trigger.removeAttribute("title");
    return true;
  }
  function show() {
    clearTimeout(timer);
    timer = null;
    if (!pending || node) return;
    const { trigger, title } = pending;
    if (!available(trigger)) {
      close();
      return;
    }
    // Token 统计宽度不足时自然换行；会话事件行（压缩、目标完成、切换模型等）统一按多行详情气泡排版。
    const className = isMetrics(trigger)
      ? "composer-tooltip composer-metrics-tooltip"
      : trigger.closest(".context-compaction")
        ? "composer-tooltip compaction-tooltip"
        : isTranscriptEventTrigger(trigger)
          ? "composer-tooltip transcript-event-tooltip"
          : "composer-tooltip";
    node = element("div", className + (pending.content ? " composer-metrics-detail" : ""), pending.content ? "" : title);
    node.id = "composer-hover-tooltip";
    node.setAttribute("role", pending.pinned && isTranscriptEventTrigger(trigger) ? "dialog" : "tooltip");
    if (pending.pinned && isTranscriptEventTrigger(trigger)) {
      node.dataset.pinned = "true";
      node.setAttribute("aria-modal", "false");
    }
    renderContent();
    const descriptions = (trigger.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
    trigger.setAttribute("aria-describedby", [...new Set([...descriptions, node.id])].join(" "));
    if (typeof node.showPopover === "function") node.setAttribute("popover", "manual");
    document.body.append(node);
    if (node.hasAttribute("popover")) node.showPopover();
    position();
    observer = new MutationObserver(() => {
      if (!repositionEventTooltip() && (!available(trigger) || (!pending?.pinned && pending?.openedByFocus && trigger.disabled))) close();
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "inert", "disabled"] });
    hooks.get(trigger)?.onOpen?.();
  }
  function schedule(trigger, point = null) {
    if (pending?.trigger === trigger || pending?.pinned || !prepare(trigger)) return;
    pending.point = point;
    // 用户要求全站 hover 触发弹窗、气泡等提示至少延迟 300ms 后再显示，避免移动鼠标经过时意外闪现。
    timer = setTimeout(show, HOVER_POPUP_DELAY_MS);
  }
  function toggleEventTooltip(trigger) {
    togglePinned(trigger);
  }
  function toggleCompaction(trigger) {
    toggleEventTooltip(trigger);
  }
  function togglePinned(trigger) {
    clearTimeout(closeTimer);
    closeTimer = null;
    if (pending?.trigger === trigger && pending.pinned) {
      close();
      return;
    }
    if (!prepare(trigger)) return;
    // 点击或轻触立即显示同一提示；已经悬停时固定原浮层，不另建一份。
    pending.pinned = true;
    pending.point = null;
    if (node) {
      if (isTranscriptEventTrigger(trigger)) {
        node.dataset.pinned = "true";
        node.setAttribute("role", "dialog");
        node.setAttribute("aria-modal", "false");
      }
      renderContent();
      position();
    } else show();
    if (node) trigger.setAttribute("aria-expanded", "true");
  }
  document.addEventListener("pointerover", event => {
    if (event.pointerType !== "mouse") return;
    if (pending?.content && (node?.contains(event.target) || pending.trigger.contains(event.target))) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    const trigger = target(event);
    if (trigger) {
      schedule(trigger, sideTooltipPoint(event, trigger));
    } else if (
      pending &&
      !pending.pinned &&
      !pending.trigger.contains(event.target) &&
      !(pending.content && node?.contains(event.target))
    ) {
      // Chromium 中 disabled 按钮会抑制 pointerout；鼠标移到非触发器元素时主动关闭残留气泡。
      close();
    }
  });
  document.addEventListener("pointermove", event => {
    // 300ms 等待期间采用最后的悬停点；弹出后保留位置，避免小幅移动造成气泡抖动。
    if (pending?.point && !node && pending.trigger.contains(event.target))
      pending.point = sideTooltipPoint(event, pending.trigger) ?? pending.point;
    // 按钮悬停期间变为 disabled 后指针移出矩形区域（即使移到禁用兄弟或空白处）也须及时关闭气泡。
    if (pending && !pending.pinned && pending.trigger.disabled && event.pointerType === "mouse") {
      const insideRect = rect =>
        rect && event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom;
      const inTrigger = insideRect(pending.trigger.getBoundingClientRect());
      const inNode = pending.content && node ? insideRect(node.getBoundingClientRect()) : false;
      if (!inTrigger && !inNode) close();
    }
  });
  document.addEventListener("pointerout", event => {
    if (!pending || pending.pinned) return;
    if (pending.trigger.contains(event.relatedTarget) || (pending.content && node?.contains(event.relatedTarget))) return;
    if (pending.trigger.contains(event.target) || (pending.content && node?.contains(event.target))) {
      // 用户要求详细统计可移入阅读、选择和复制；给跨越 6px 间隙保留 150ms，不影响普通文字提示。
      if (pending.content) {
        clearTimeout(closeTimer);
        closeTimer = setTimeout(close, 150);
      } else close();
    }
  });
  document.addEventListener("focusin", event => {
    if (document.documentElement.dataset.inputModality !== "keyboard") return;
    const trigger = target(event);
    // 键盘聚焦按 DESIGN.md 第 57 条及时显示，不等待鼠标 hover 延迟；已固定其他气泡时不抢占。
    if (!trigger || pending?.trigger === trigger || pending?.pinned || !prepare(trigger)) return;
    pending.openedByFocus = true;
    show();
  });
  document.addEventListener("focusout", event => {
    if (!pending) return;
    // 同一事件行被移动或浏览器自动调整焦点时，没有新的聚焦目标不代表用户离开；真实移除由观察器确认。
    if (pinnedEventTooltip() && (!event.relatedTarget || node?.contains(event.relatedTarget))) return;
    // 点击展开后的统计与事件详情气泡允许选择文本；点到卡片内文字或按 Tab 离开按钮时不误关固定气泡。
    if (pending.pinned && (pending.content || isMetrics(pending.trigger) || isTranscriptEventTrigger(pending.trigger))) return;
    if (pending.content && (node?.contains(event.relatedTarget) || pending.trigger.contains(event.relatedTarget))) return;
    if (pending.trigger.contains(event.target) || (pending.content && node?.contains(event.target))) close();
  });
  document.addEventListener("click", event => {
    const trigger = event.target?.closest?.(".composer-metrics");
    if (!trigger || !trigger.closest(scope)) return;
    // 用户要求 Token 统计弹窗仅点击出现、去除 hover 出现逻辑；点击立即展开，再次点击收起，手机端与侧边面板共用同一交互。
    togglePinned(trigger);
  });
  document.addEventListener(
    "pointerdown",
    event => {
      if (event.target?.closest?.(".composer-metrics")) return;
      if ((pending?.content || isMetrics(pending?.trigger) || pinnedEventTooltip()) && node?.contains(event.target)) return;
      if (isTranscriptEventTrigger(pending?.trigger) && pending.trigger.contains(event.target)) return;
      close();
    },
    true,
  );
  document.addEventListener(
    "keydown",
    event => {
      const trigger = event.target?.closest?.(".composer-metrics");
      if (trigger && ["Enter", " "].includes(event.key) && !event.isComposing) {
        togglePinned(trigger);
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (pending?.pinned && event.key === "Escape" && !event.isComposing) {
        // 先收起已点击展开的详情，不让同一次 Esc 退出侧边会话。
        close();
        event.preventDefault();
        event.stopPropagation();
      }
    },
    true,
  );
  document.addEventListener("keydown", () => {
    if (!pending?.pinned) close();
  });
  document.addEventListener(
    "scroll",
    event => {
      if ((pending?.content || isMetrics(pending?.trigger) || pinnedEventTooltip()) && node?.contains(event.target)) return;
      if (pinnedMetricsTooltip()) {
        // 仅当滚动容器可能带动底部 Token 入口位移（document/视口或入口祖先）时重定位；
        // 会话正文自动滚动、工具输出、侧栏、右侧面板等其他区域滚动不关闭弹窗也不触发多余布局重算。
        const scroller = event.target;
        if (
          scroller &&
          (scroller === document ||
            scroller === document.documentElement ||
            scroller === document.body ||
            scroller.contains?.(pending.trigger))
        ) {
          repositionMetricsTooltip();
        }
        return;
      }
      if (!repositionEventTooltip()) close();
    },
    true,
  );
  const viewportChanged = () => {
    if (repositionMetricsTooltip() || repositionEventTooltip()) return;
    close();
  };
  window.addEventListener("resize", viewportChanged);
  window.addEventListener("blur", () => {
    // 用户要求（2026-12-10）：Token 统计弹窗已去除悬停气泡逻辑，不因切出窗口失焦而自动关闭。
    if (!pinnedMetricsTooltip()) close();
  });
  window.visualViewport?.addEventListener("resize", viewportChanged);
  window.visualViewport?.addEventListener("scroll", viewportChanged);
  return {
    close,
    update,
    toggleEventTooltip,
    toggleCompaction,
    togglePinned,
    reposition(trigger = null) {
      if (!node || !pending) return false;
      if (trigger && pending.trigger !== trigger) return false;
      return repositionMetricsTooltip() || repositionEventTooltip();
    },
    isOpen(trigger) {
      return Boolean(node && pending?.trigger === trigger);
    },
    setHooks(trigger, entry) {
      if (!trigger) return;
      if (entry) hooks.set(trigger, entry);
      else hooks.delete(trigger);
    },
    clearContent(trigger) {
      contents.delete(trigger);
      hooks.delete(trigger);
      if (isMetrics(trigger)) {
        titles.delete(trigger);
        trigger?.removeAttribute?.("title");
      }
      if (pending?.trigger === trigger) close();
    },
  };
}

export function sideTooltipPoint(event, trigger) {
  if (event.pointerType !== "mouse" || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return null;
  if (!trigger.closest(".conversation-pane--side, .workspace.related-session-view:not(.related-session-readonly)")) return null;
  // 取当前页面视口坐标；同文档侧边面板共享顶层坐标原点。
  return { x: event.clientX, y: event.clientY };
}
// 用户要求 hover 触发气泡、弹窗等提示至少延迟 300ms 后再显示；工作区各悬停提示统一复用此常量。
export const HOVER_POPUP_DELAY_MS = 300;
export let composerTooltips = null;
export function setComposerTooltips(value) {
  return (composerTooltips = value);
}

let activePinnedRichTooltipClose = null;

/** 若当前存在点击固定（pinned）的富文本提示浮层则关闭并返回 true，供设置页 Escape / 返回键优先消费。 */
export function dismissPinnedRichTooltip() {
  if (typeof activePinnedRichTooltipClose !== "function") return false;
  const fn = activePinnedRichTooltipClose;
  activePinnedRichTooltipClose = null;
  fn();
  return true;
}

/**
 * 面向设置页矩阵与复杂列表的可复用主题化富文本悬停提示（DESIGN.md 第 57 条：悬停 350ms 延迟、键盘聚焦即显、视口防裁切）。
 * 仅依赖 ui/ 层，支持 data-tip-title / data-tip-mono / data-tip-text 三个结构化属性。
 */
export function installRichHoverTooltip(root, { delayMs = 350 } = {}) {
  if (!root || typeof document === "undefined") return { close() {}, dispose() {} };
  let timer = null;
  let activeTrigger = null;
  let node = null;
  let pinned = false;

  const findTrigger = target => {
    const el = target?.closest?.("[data-tip-title],[data-tip-mono],[data-tip-text]");
    return el && root.contains(el) ? el : null;
  };

  const close = () => {
    clearTimeout(timer);
    timer = null;
    pinned = false;
    if (activePinnedRichTooltipClose === close) activePinnedRichTooltipClose = null;
    if (activeTrigger) {
      const desc = (activeTrigger.getAttribute("aria-describedby") || "").split(/\s+/).filter(id => id && id !== "ui-rich-hover-tooltip");
      if (desc.length) activeTrigger.setAttribute("aria-describedby", desc.join(" "));
      else activeTrigger.removeAttribute("aria-describedby");
      if (activeTrigger.getAttribute("data-tip-toggle") === "click") {
        activeTrigger.setAttribute("aria-expanded", "false");
      }
      activeTrigger = null;
    }
    node?.remove();
    node = null;
  };

  const show = (trigger, { pin = false } = {}) => {
    clearTimeout(timer);
    timer = null;
    if (!trigger?.isConnected || trigger.closest("[hidden],[inert]")) {
      close();
      return;
    }
    const title = (trigger.getAttribute("data-tip-title") || "").trim();
    const mono = (trigger.getAttribute("data-tip-mono") || "").trim();
    const text = (trigger.getAttribute("data-tip-text") || "").trim();
    if (!title && !mono && !text) {
      close();
      return;
    }
    close();
    activeTrigger = trigger;
    pinned = Boolean(pin);
    if (pinned) {
      if (activePinnedRichTooltipClose && activePinnedRichTooltipClose !== close) {
        activePinnedRichTooltipClose();
      }
      activePinnedRichTooltipClose = close;
    }
    node = element("div", "composer-tooltip ui-rich-tooltip");
    node.id = "ui-rich-hover-tooltip";
    node.setAttribute("role", "tooltip");
    if (title) node.append(element("div", "ui-rich-tooltip-title", title));
    if (mono) node.append(element("div", "ui-rich-tooltip-mono", mono));
    if (text) node.append(element("div", "ui-rich-tooltip-text", text));
    const desc = (trigger.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
    trigger.setAttribute("aria-describedby", [...new Set([...desc, node.id])].join(" "));
    if (trigger.getAttribute("data-tip-toggle") === "click") {
      trigger.setAttribute("aria-expanded", "true");
    }
    if (typeof node.showPopover === "function") node.setAttribute("popover", "manual");
    document.body.append(node);
    if (node.hasAttribute("popover")) {
      try {
        node.showPopover();
      } catch {}
    }
    const anchor = trigger.getBoundingClientRect();
    const view = window.visualViewport;
    const vw = view?.width || window.innerWidth;
    const vh = view?.height || window.innerHeight;
    const ox = view?.offsetLeft || 0;
    const oy = view?.offsetTop || 0;
    const box = node.getBoundingClientRect();
    const left = Math.max(ox + 8, Math.min(anchor.left + anchor.width / 2 - box.width / 2, ox + vw - box.width - 8));
    const below = anchor.bottom + 6;
    const above = anchor.top - box.height - 6;
    const top = below + box.height <= oy + vh - 8 ? below : Math.max(oy + 8, above);
    node.style.left = `${Math.round(left)}px`;
    node.style.top = `${Math.round(top)}px`;
  };

  const onPointerOver = event => {
    if (event.pointerType !== "mouse" || pinned) return;
    const trigger = findTrigger(event.target);
    if (!trigger) return;
    if (activeTrigger === trigger && node) return;
    clearTimeout(timer);
    timer = setTimeout(() => show(trigger, { pin: false }), Math.max(HOVER_POPUP_DELAY_MS, delayMs));
  };
  const onPointerOut = event => {
    if (event.pointerType !== "mouse" || pinned) return;
    const trigger = findTrigger(event.target);
    if (!trigger) return;
    if (event.relatedTarget && trigger.contains(event.relatedTarget)) return;
    close();
  };
  const onFocusIn = event => {
    if (document.documentElement.dataset.inputModality !== "keyboard") return;
    const trigger = findTrigger(event.target);
    if (trigger) show(trigger, { pin: false });
  };
  const onFocusOut = () => {
    if (!pinned) close();
  };
  const onScroll = () => close();
  const onClick = event => {
    const trigger = findTrigger(event.target);
    if (!trigger || trigger.getAttribute("data-tip-toggle") !== "click") return;
    event.preventDefault();
    event.stopPropagation();
    if (activeTrigger === trigger && node && pinned) close();
    else show(trigger, { pin: true });
  };
  const onPointerDown = event => {
    const trigger = findTrigger(event.target);
    if (trigger?.getAttribute("data-tip-toggle") === "click") return;
    if (node && node.contains(event.target)) return;
    close();
  };
  const onKeyDown = event => {
    const trigger = findTrigger(event.target);
    if (trigger?.getAttribute("data-tip-toggle") === "click" && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      if (activeTrigger === trigger && node && pinned) close();
      else show(trigger, { pin: true });
      return;
    }
    if (event.key === "Escape" || !pinned) close();
  };

  root.addEventListener("pointerover", onPointerOver);
  root.addEventListener("pointerout", onPointerOut);
  root.addEventListener("focusin", onFocusIn);
  root.addEventListener("focusout", onFocusOut);
  root.addEventListener("click", onClick);
  // 监听 document 捕获阶段滚动，确保祖先滚动容器（如 #appearance-mcp-page）纵滚时立即关闭浮层，避免悬空残留。
  document.addEventListener("scroll", onScroll, true);
  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("resize", onScroll);
  window.addEventListener("blur", onScroll);

  return {
    close,
    dispose() {
      close();
      root.removeEventListener("pointerover", onPointerOver);
      root.removeEventListener("pointerout", onPointerOut);
      root.removeEventListener("focusin", onFocusIn);
      root.removeEventListener("focusout", onFocusOut);
      root.removeEventListener("click", onClick);
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onScroll);
      window.removeEventListener("blur", onScroll);
    },
  };
}
