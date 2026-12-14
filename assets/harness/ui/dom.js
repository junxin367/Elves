// 通用 DOM 辅助：查询、创建元素、按钮、类名合并、属性写入与尺寸归一化。不依赖任何会话业务状态。

const DEFAULT_CONTROL_SIZES = Object.freeze(["sm", "md", "lg"]);

export const $ = (selector, root = document) => root.querySelector(selector);
export const element = (tag, className, text, doc = document) => {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
};
export function mergeClassList(existing = "", tokens = []) {
  const seen = new Set();
  const ordered = [];
  for (const raw of `${existing} ${tokens.join(" ")}`.split(/\s+/)) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    ordered.push(raw);
  }
  return ordered.join(" ");
}
export function setAttr(node, name, value) {
  if (typeof node?.setAttribute === "function") node.setAttribute(name, value);
}
export function normalizeSize(size, allowed = DEFAULT_CONTROL_SIZES, fallback = "md") {
  return allowed.includes(size) ? size : fallback;
}
export function button(text, label, action, className = "") {
  const node = element("button", className, text);
  node.type = "button";
  node.title = label;
  node.setAttribute("aria-label", label);
  node.addEventListener("click", action);
  return node;
}
export function readCssPx(node, prop, fallback) {
  const inlineRaw = node?.style?.getPropertyValue?.(prop) ?? node?.style?.values?.get?.(prop);
  const inlineNum = Number.parseFloat(inlineRaw);
  if (Number.isFinite(inlineNum) && inlineNum > 0) return inlineNum;
  const computedRaw = typeof window !== "undefined" ? window.getComputedStyle?.(node)?.getPropertyValue?.(prop) : "";
  const computedNum = Number.parseFloat(computedRaw);
  return Number.isFinite(computedNum) && computedNum > 0 ? computedNum : fallback;
}
export function createSkeletonBox(width = "", height = "", extraClass = "", { display = "" } = {}) {
  const node = element("span", extraClass ? `ui-skel ${extraClass}` : "ui-skel");
  if (node.style) {
    if (width) node.style.width = width;
    if (height) node.style.height = height;
    if (display) node.style.display = display;
  }
  node.setAttribute("aria-hidden", "true");
  return node;
}
export function createSkeletonLine(width = "", kind = "sm", extraClass = "") {
  const baseClass = `ui-skel-line ui-skel-line--${kind}`;
  const node = element("span", extraClass ? `${baseClass} ${extraClass}` : baseClass);
  if (node.style && width) node.style.width = width;
  node.setAttribute("aria-hidden", "true");
  return node;
}
// 原位对账容器子节点：删除不在 desired 中的旧节点，仅对位置不一致的节点调用 insertBefore，
// 保留既有 DOM 节点引用以避免无差别 replaceChildren() 破坏悬停态与按钮 150ms 过渡；
// 未实现 insertBefore/removeChild 的降级容器退回 replaceChildren。
export function reconcileDomChildren(parent, desired) {
  if (typeof parent.insertBefore !== "function" || typeof parent.removeChild !== "function") {
    parent.replaceChildren(...desired);
    return;
  }
  const keep = new Set(desired);
  for (const child of [...parent.children]) {
    if (!keep.has(child)) parent.removeChild(child);
  }
  for (let index = 0; index < desired.length; index++) {
    const next = desired[index];
    const current = parent.children[index] || null;
    if (current !== next) parent.insertBefore(next, current);
  }
}
// 按 `${prefix}\0${base}` 比对 dataset.displayKey 去重渲染行内文件提及的弱化父目录与文件名，
// 保持编辑区与已发送消息气泡的 .inline-file-dir-prefix 渲染一致。
export function renderFileMentionNameElement(nameEl, display) {
  if (!nameEl) return;
  const prefix = display?.prefix || "";
  const base = display?.base || "";
  const expectedKey = `${prefix}\0${base}`;
  if (nameEl.dataset?.displayKey === expectedKey) return;
  if (nameEl.dataset) nameEl.dataset.displayKey = expectedKey;
  nameEl.textContent = "";
  if (prefix) {
    nameEl.append(element("span", "inline-file-dir-prefix", prefix));
  }
  if (base) {
    nameEl.append(document.createTextNode(base));
  }
}
// 绑定触摸/笔或主指针的长按手势（500ms 定时触发、10px 欧氏位移取消、pointerup 已打开时阻断默认点击与同级监听、
// 1200ms 防误触点击抑制），供工作区列表行（session-files.js）与正文文件引用链接（markdown.js）共用。
export function bindLongPressPointerGesture(
  target,
  {
    suppressedUntilKey,
    onLongPress,
    onPressStart = null,
    onSecondaryPointerDown = null,
    canTrigger = event => event.isPrimary !== false && event.button === 0,
    canOpen = () => Boolean(target?.isConnected),
    activePressCleanups = null,
    cancelOnScroll = false,
    suppressClickOnCancel = false,
    delayMs = 500,
    moveThresholdPx = 10,
    suppressClickMs = 1200,
  } = {},
) {
  let press = null;
  let lastLongPressOpenedAt = 0;
  const cancel = (suppressClick = false) => {
    if (!press) return;
    clearTimeout(press.timer);
    press.controller?.abort();
    activePressCleanups?.delete(press.cleanup);
    if ((suppressClick || press.opened) && suppressedUntilKey && target?.dataset) {
      target.dataset[suppressedUntilKey] = String(Date.now() + suppressClickMs);
    }
    press = null;
  };
  target.addEventListener("pointerdown", event => {
    if (event.button === 2) {
      onSecondaryPointerDown?.(event);
      return;
    }
    if (!canTrigger(event)) return;
    cancel(false);
    // 新的主动点击可以立即打开目标；长按结束后的合成 click 没有新的 pointerdown，仍须抑制。
    if (suppressedUntilKey && target?.dataset) delete target.dataset[suppressedUntilKey];
    onPressStart?.(event);
    const controller = cancelOnScroll && typeof AbortController === "function" ? new AbortController() : null;
    const cleanup = () => cancel(false);
    const current = (press = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      opened: false,
      controller,
      cleanup,
      timer: setTimeout(() => {
        if (press !== current) return;
        if (!canOpen()) {
          cancel(false);
          return;
        }
        current.opened = true;
        lastLongPressOpenedAt = Date.now();
        if (suppressedUntilKey && target?.dataset) {
          target.dataset[suppressedUntilKey] = String(lastLongPressOpenedAt + suppressClickMs);
        }
        onLongPress?.({ x: current.x, y: current.y, event });
      }, delayMs),
    });
    activePressCleanups?.add(cleanup);
    if (controller && typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener(
        "scroll",
        () => {
          if (!current.opened || !canOpen()) cancel(false);
        },
        { capture: true, signal: controller.signal },
      );
    }
  });
  target.addEventListener("pointermove", event => {
    if (press && event.pointerId === press.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > moveThresholdPx) {
      cancel(suppressClickOnCancel);
    }
  });
  target.addEventListener("pointerup", event => {
    if (!press || event.pointerId !== press.pointerId) return;
    if (press.opened) {
      event.preventDefault();
      event.stopImmediatePropagation?.();
    }
    cancel(press.opened);
  });
  target.addEventListener("pointercancel", () => cancel(suppressClickOnCancel));
  return {
    cancel,
    wasRecentlyOpened(windowMs = 800) {
      return Boolean(press?.opened) || (lastLongPressOpenedAt > 0 && Date.now() - lastLongPressOpenedAt < windowMs);
    },
  };
}
