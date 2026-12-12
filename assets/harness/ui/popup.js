// 通用弹层宿主：Select 与按钮菜单共用的定位、搜索、键盘导航、焦点恢复与 dialog 顶层规则。
// 业务浮层（如输入区模型/Skill 菜单）通过 registerAppMenuCloser 注册，打开弹层或确认框前统一收起。

import { menuHorizontalLeft } from "./position.js";
import { element } from "./dom.js";
import {
  createMenuDescription,
  createMenuEmpty,
  createMenuGroup,
  createMenuGroupLabel,
  createMenuHelp,
  createMenuItem,
  createMenuSearch,
  createMenuSeparator,
  createMenuSurface,
  createMenuTitle,
  dismissMenuNode,
  flushClosingMenus,
  shouldShowMenuSearch,
} from "./menu-parts.js";

export let activePopup = null;
export function setActivePopup(value) {
  return (activePopup = value);
}
// 待展开的异步菜单状态统一收口在弹层宿主内部（供 overlay-coordinator 与 global-input 参与单一 Esc/失焦仲裁），
// 不再由业务模块各自挂载全局键盘/指针监听或反注册回调。
export let pendingPopup = null;
let pendingPopupEpoch = 0;
export function hasPendingPopup() {
  return pendingPopup?.waiting === true;
}
export function cancelPendingPopup(exceptTrigger = null) {
  const current = pendingPopup;
  if (!current) return false;
  if (exceptTrigger && current.trigger === exceptTrigger) return false;
  const wasWaiting = current.waiting === true;
  pendingPopupEpoch += 1;
  pendingPopup = null;
  clearTimeout(current.waitTimer);
  current.waitController?.abort();
  current.loadController?.abort();
  return wasWaiting;
}
// 异步能力探测菜单统一宿主：快速返回（<= waitMs）单帧弹出，慢网超窗先以静态兜底展开并待返回后原位刷新；
// 启动前先关闭既有弹层/业务菜单消除双态共存；若用户已展开二级子菜单则冻结迟到刷新，避免改写父菜单误关当前子菜单。
export function openDeferredPopup({
  trigger,
  position = null,
  waitMs = 180,
  cancelOnScroll = true,
  owns = () => true,
  load,
  buildOptions,
  onOpen = null,
} = {}) {
  if (!trigger || typeof buildOptions !== "function" || typeof load !== "function") return () => {};
  if (typeof closePopup === "function") closePopup(false);
  else cancelPendingPopup();
  if (typeof closeAppMenus === "function") closeAppMenus();
  const epoch = pendingPopupEpoch;
  const loadController = typeof AbortController === "function" ? new AbortController() : null;
  const waitController = typeof AbortController === "function" ? new AbortController() : null;
  const entry = {
    epoch,
    trigger,
    waiting: true,
    openedFallback: false,
    settled: false,
    waitTimer: null,
    waitController,
    loadController,
  };
  pendingPopup = entry;

  const showNow = value => {
    trigger.menuOptions = buildOptions(value);
    openPopup(trigger, { position });
    if (activePopup?.trigger !== trigger) return false;
    onOpen?.(trigger);
    return true;
  };

  const stillEligible = () => {
    if (
      epoch !== pendingPopupEpoch ||
      !owns() ||
      trigger.disabled ||
      trigger.hidden ||
      trigger.isConnected === false ||
      trigger.closest?.("[hidden],[inert]")
    )
      return false;
    const openDialog =
      typeof document !== "undefined" && typeof document.querySelector === "function" ? document.querySelector("dialog[open]") : null;
    if (openDialog && !trigger.closest?.("dialog[open]")) return false;
    if (!entry.openedFallback && activePopup) return false;
    return true;
  };

  const cancelOnViewportShift = () => {
    if (pendingPopup === entry && entry.waiting) cancelPendingPopup();
  };
  // 捕获期 scroll 仅在文档根或包含当前触发器的滚动容器滚动时取消；
  // 正文文件引用（cancelOnScroll: false）遵循 markdown.js 既有防误关约束，避免流式输出 .messages 自动滚屏吞掉右键菜单。
  const cancelOnContainerScroll = event => {
    if (pendingPopup !== entry || !entry.waiting) return;
    const target = event?.target;
    if (!target || target === document || target === document.documentElement || target === document.body || target.contains?.(trigger)) {
      cancelPendingPopup();
    }
  };
  // 等待 <= waitMs 期间捕获指针按下与视口变化（可选滚动/滚轮/缩放/失焦）立即取消；
  // Escape 统一交由 core/overlay-coordinator.js（global-popup）集中仲裁；一旦慢网兜底弹出即解绑等待期监听。
  if (waitController && typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("pointerdown", cancelOnViewportShift, { capture: true, once: true, signal: waitController.signal });
    if (cancelOnScroll !== false) {
      document.addEventListener("scroll", cancelOnContainerScroll, { capture: true, passive: true, signal: waitController.signal });
    }
  }
  if (waitController && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("wheel", cancelOnViewportShift, { capture: true, passive: true, signal: waitController.signal });
    window.addEventListener("resize", cancelOnViewportShift, { once: true, signal: waitController.signal });
    window.addEventListener("blur", cancelOnViewportShift, { once: true, signal: waitController.signal });
  }

  entry.waitTimer = setTimeout(() => {
    if (entry.settled || pendingPopup !== entry) return;
    if (!stillEligible()) {
      cancelPendingPopup();
      return;
    }
    entry.waiting = false;
    entry.openedFallback = true;
    entry.waitController?.abort();
    entry.waitController = null;
    if (!showNow(null)) cancelPendingPopup();
  }, waitMs);

  let loadPromise;
  try {
    loadPromise = Promise.resolve(load(loadController?.signal || null));
  } catch {
    loadPromise = Promise.resolve(null);
  }
  loadPromise
    .catch(() => null)
    .then(result => {
      entry.settled = true;
      entry.waiting = false;
      clearTimeout(entry.waitTimer);
      entry.waitController?.abort();
      entry.waitController = null;
      if (pendingPopup === entry) pendingPopup = null;
      if (!stillEligible()) return;
      if (!entry.openedFallback) {
        showNow(result);
        return;
      }
      // 若用户已在慢网兜底菜单上展开二级子菜单（如「打开方式」），冻结迟到原位刷新，防止打断子菜单导航。
      if (result && activePopup?.trigger === trigger && !activePopup.submenu) {
        trigger.menuOptions = buildOptions(result);
        renderPopup({ skipUnchanged: true });
      }
    });

  return () => {
    if (pendingPopup === entry) cancelPendingPopup();
  };
}
// 打开通用弹层或确认框前先收起业务浮层（输入区模型/Skill 菜单）；具体实现由入口启动时注册，
// 组件本身不依赖业务模块。注册前为空操作，入口须在任何弹层打开前完成注册。
export let closeAppMenus = () => {};
export function registerAppMenuCloser(close) {
  closeAppMenus = close;
}
// Select 选项的提交由 ui/select.js 在加载时注册；弹层只负责展示、搜索与键盘导航，不反向依赖 Select 实现。
let commitSelection = (_trigger, _value) => false;
export function registerSelectCommitter(commit) {
  commitSelection = commit;
}
export function closePopup(restoreFocus = false, { exceptTrigger = null, immediate = false } = {}) {
  if (typeof cancelPendingPopup === "function") cancelPendingPopup(exceptTrigger);
  if (!activePopup) return;
  if (activePopup.submenuTimer) clearTimeout(activePopup.submenuTimer);
  cancelPopupSubmenuPreloads(activePopup);
  if (activePopup.submenu) closePopupSubmenu(false, { immediate });
  activePopup.searchDispose?.();
  const { node, trigger, dismiss, managesAria, restoreFocusOnClose } = activePopup;
  activePopup = null;
  if (managesAria) {
    trigger.setAttribute("aria-expanded", "false");
    trigger.removeAttribute("aria-controls");
  }
  dismiss?.remove();
  // 用户要求（OPT-002）：菜单关闭统一呈现 120ms 淡出；逻辑态与焦点恢复立即完成，视觉节点淡出后回收。
  dismissMenuNode(node, { immediate, trigger });
  if (restoreFocus && restoreFocusOnClose !== false && trigger.isConnected && !trigger.disabled) trigger.focus();
}
function isPointerActivation(event) {
  if (!event || typeof event !== "object") return false;
  if (typeof event.pointerType === "string" && event.pointerType !== "") return true;
  return typeof event.detail === "number" && event.detail > 0;
}
function hasFiniteContextPoint(event) {
  if (!event || typeof event !== "object") return false;
  const x = event.clientX;
  const y = event.clientY;
  return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && (x > 0 || y > 0);
}
// 识别键盘触发的 contextmenu 事件：真实 Chromium / WebView2 按 Shift+F10 或 ContextMenu 键派发的
// PointerEvent 常带焦点中心非零坐标，但 button === -1 且 pointerType === "" / pointerId === -1；
// Firefox 与合成测试则常为 (0,0)、(-1,-1) 或缺失坐标。
export function isKeyboardContextMenuEvent(event) {
  if (!event || typeof event !== "object") return true;
  if ((event.pointerType === "touch" || event.pointerType === "pen") && hasFiniteContextPoint(event)) return false;
  if (event.button === -1) return true;
  if (typeof event.pointerType === "string" && event.pointerType === "") return true;
  if (typeof event.pointerId === "number" && event.pointerId === -1) return true;
  return !hasFiniteContextPoint(event);
}
export function contextMenuPointerPosition(event) {
  return !isKeyboardContextMenuEvent(event) && hasFiniteContextPoint(event) ? { x: event.clientX, y: event.clientY } : null;
}
// 统一归一化上下文菜单（contextmenu / Shift+F10 / ContextMenu）展开参数，避免各调用点漏配键盘识别、坐标校验、focus 或 restoreFocus。
export function resolveContextMenuPopupOptions(event, { fallbackPosition = null, pointerFocus = false, ...rest } = {}) {
  const keyboardTrigger = isKeyboardContextMenuEvent(event);
  const position =
    !keyboardTrigger && hasFiniteContextPoint(event)
      ? { x: event.clientX, y: event.clientY }
      : typeof fallbackPosition === "function"
        ? fallbackPosition()
        : fallbackPosition;
  return {
    ...rest,
    position,
    focus: keyboardTrigger ? true : pointerFocus,
    restoreFocus: keyboardTrigger,
  };
}
export function togglePopup(trigger) {
  if (activePopup?.trigger === trigger) closePopup(true);
  else openPopup(trigger);
}
export function openPopup(
  trigger,
  {
    query = "",
    edge = null,
    focus = true,
    focusSearch = true,
    position = null,
    host = null,
    managesAria = null,
    preserveSelection = null,
    restoreFocus = null,
  } = {},
) {
  if (trigger.disabled || !trigger.isConnected || trigger.hidden || trigger.closest?.("[hidden]") || trigger.closest?.("[inert]")) return;
  flushClosingMenus(trigger);
  closePopup(false, { exceptTrigger: trigger, immediate: activePopup?.trigger === trigger });
  closeAppMenus();
  const node = createMenuSurface(`ui-popup${trigger.popupClassName ? ` ${trigger.popupClassName}` : ""}`);
  node.id = "active-popup";
  const selecting = !!trigger.selectOptions;
  const popupLabel = trigger.popupLabel || trigger.getAttribute?.("aria-label") || "";
  node.setAttribute("aria-label", popupLabel);
  const title = trigger.popupTitle ? createMenuTitle(trigger.popupTitle, "popup-title") : null;
  let help = null;
  if (trigger.popupHelp) {
    help = createMenuHelp({ ...trigger.popupHelp, className: "popup-help" });
  }
  // 用户要求 Codex 顶部标题与“了解更多”同一行；完整标题保留在 DOM 和悬停提示中，窄屏由样式省略。
  if (title && help && trigger.popupHelpAfterTitle) {
    const header = createMenuGroup("", "popup-header");
    title.title = trigger.popupTitle;
    header.append(title, help);
    node.append(header);
  } else {
    if (title) node.append(title);
    if (help && trigger.popupHelpAfterTitle) node.append(help);
  }
  const list = createMenuGroup("", "popup-list");
  list.setAttribute("role", selecting ? "listbox" : "menu");
  list.setAttribute("aria-label", popupLabel);
  const note = trigger.popupNote ? createMenuDescription(trigger.popupNote, "popup-note", "div") : null;
  // 用户要求 Claude 权限菜单的说明位于选项上方；其他弹层继续沿用底部说明。
  if (note && trigger.popupNotePosition === "top") node.append(note);
  node.append(list);
  if (note && trigger.popupNotePosition !== "top") node.append(note);
  if (help && !trigger.popupHelpAfterTitle) node.append(help);
  const choices = selecting ? trigger.selectOptions : trigger.menuOptions;
  // role="treeitem" / "tab" 自带展开或面板控制语义，显式关闭 managesAria 的上下文菜单也不得覆盖正文或输入区原有 aria 属性。
  const resolvedManagesAria =
    managesAria ?? (trigger.popupManagesAria !== false && !["treeitem", "tab"].includes(trigger.getAttribute?.("role")));
  const resolvedPreserveSelection = preserveSelection ?? trigger.popupPreserveSelection === true;
  // 用户要求全库统一焦点治理（UI-003 扩展）：带指针坐标 position 展开的右键/长按上下文菜单（侧栏行、文件树/变更、
  // 正文文件引用、右侧标签、待发队列、图片等）默认不回焦触发元素，避免按 Esc 或点选后凭空挂出焦点框；
  // 键盘 ContextMenu / Shift+F10（position 为空）与普通按钮/Select 下拉仍默认回焦。
  const resolvedRestoreFocus = restoreFocus ?? (trigger.popupRestoreFocus !== false && !position);
  activePopup = {
    node,
    trigger,
    list,
    input: null,
    query,
    position,
    managesAria: resolvedManagesAria,
    preserveSelection: resolvedPreserveSelection,
    restoreFocusOnClose: resolvedRestoreFocus,
    searchBefore: note && trigger.popupNotePosition === "top" ? note : list,
    index: Math.max(
      0,
      choices.findIndex(option => option.value === trigger.value),
    ),
    choices: [],
    submenuPreloads: new Map(),
    lastPointerType: "",
  };
  // 记录最近一次指针按下类型（兼容旧版 Android WebView / Safari 下 click 事件缺少 pointerType）；
  // 若需保持选区，同步在 pointerdown 与 mousedown 上阻止抢焦。
  node.onpointerdown = event => {
    if (activePopup?.node === node) activePopup.lastPointerType = event?.pointerType || "";
    if (resolvedPreserveSelection && event?.target?.tagName !== "INPUT") event.preventDefault();
  };
  if (resolvedPreserveSelection) {
    // 正文选区与输入框右键菜单点击选项时不抢焦点，避免指针按下瞬间清除高亮选区或触发输入框 focusout；
    // 同步绑定 pointerdown 与 mousedown 以兼容 Firefox / Safari。
    node.onmousedown = event => {
      if (event?.target?.tagName !== "INPUT") event.preventDefault();
    };
  }
  if (resolvedManagesAria) {
    trigger.setAttribute("aria-expanded", "true");
    trigger.setAttribute("aria-controls", node.id);
  }
  // 触发器位于已打开的模态 dialog 内时，弹层必须留在 dialog 子树内，防止挂到外部容器被浏览器置为 inert 导致菜单可见却无法点击。
  const triggerDialog = trigger.closest?.("dialog[open]") || null;
  const allowedHost = host && (!triggerDialog || triggerDialog.contains?.(host)) ? host : null;
  const popupHost = allowedHost || trigger.closest?.("dialog,[data-popup-host]") || document.body;
  if (trigger.popupDismissLayer) {
    const dismiss = element("div", "session-tools-menu-dismiss");
    dismiss.onpointerdown = event => {
      event.preventDefault();
      event.stopPropagation();
    };
    dismiss.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      closePopup(!isPointerActivation(event));
    };
    activePopup.dismiss = dismiss;
    popupHost.append(dismiss);
  }
  if (typeof node.showPopover === "function") node.setAttribute("popover", "manual");
  popupHost.append(node);
  renderPopup();
  if (activePopup?.node !== node) return;
  if (node.hasAttribute("popover")) node.showPopover();
  const buttons = [...list.querySelectorAll("button")];
  const enabled = buttons.filter(option => !option.disabled);
  const selectedIndex = activePopup.choices.findIndex(option => option.value === trigger.value);
  const selected = selectedIndex >= 0 ? buttons[selectedIndex] : buttons[activePopup.index];
  const target = edge === "last" ? enabled.at(-1) : edge === "first" ? enabled[0] : selected && !selected.disabled ? selected : enabled[0];
  activePopup.index = Math.max(0, buttons.indexOf(target));
  if (focus) {
    const input = activePopup.input;
    if (input && focusSearch && trigger.selectFocusSearch?.()) {
      input.focus({ preventScroll: true });
      input.setSelectionRange(input.value.length, input.value.length);
    } else target?.focus();
  }
  fitPopup();
  // 用户要求手机端/窄屏进入二级子菜单时保留浮层且不再额外显示“返回”按钮；
  // 点击露出的父菜单非按钮区域（如分隔线、边距）时直接收起子菜单保留父菜单，点击其他父项或菜单外空白按原逻辑执行或关闭。
  node.onclick = event => {
    if (activePopup?.node !== node || !activePopup.submenu) return;
    const target = event?.target;
    if (!target || activePopup.submenu.node.contains?.(target)) return;
    if (target.closest?.("button")) return;
    closePopupSubmenu(false);
  };
  node.onkeydown = event => {
    if (event.isComposing || activePopup?.node !== node) return;
    activePopup.lastPointerType = "";
    const input = activePopup.input;
    if (activePopup.submenu?.node.contains(event.target)) return;
    if (activePopup.submenu && ["Escape", "ArrowLeft"].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      closePopupSubmenu(true);
      return;
    }
    const options = [...list.querySelectorAll("button:not(:disabled)")];
    if (event.key === "ArrowRight" && document.activeElement?.getAttribute("aria-haspopup") === "menu") {
      event.preventDefault();
      event.stopPropagation();
      document.activeElement.click();
    } else if (
      ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) &&
      !(event.target === input && ["Home", "End"].includes(event.key))
    ) {
      event.preventDefault();
      if (!options.length) return;
      const index = options.indexOf(document.activeElement);
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? options.length - 1
            : index < 0
              ? event.key === "ArrowDown"
                ? 0
                : options.length - 1
              : (index + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length;
      activePopup.index = next;
      options[next]?.focus();
      options[next]?.scrollIntoView({ block: "nearest" });
    } else if (event.target === input && event.key === "Enter") {
      event.preventDefault();
      const selected = list.querySelectorAll("button")[activePopup.index];
      (selected && !selected.disabled ? selected : options[0])?.click();
    } else if (event.key === "Tab") {
      // 菜单搜索框接入公共清除按钮后，允许键盘按 Tab / Shift+Tab 在搜索输入框与可见清除按钮间往返，不误关弹层。
      const rawClear = activePopup.searchWrap?.querySelector?.(".ui-input-search-clear");
      const clearBtn = rawClear && !rawClear.hidden && !rawClear.disabled ? rawClear : null;
      if (event.target === input && clearBtn && !event.shiftKey) {
        event.preventDefault();
        clearBtn.focus();
      } else if (event.target === clearBtn && input && event.shiftKey) {
        event.preventDefault();
        input.focus();
      } else if (help && event.target !== help && !event.shiftKey) {
        event.preventDefault();
        help.focus();
      } else if (help && event.target === help && event.shiftKey) {
        event.preventDefault();
        (options.at(-1) || clearBtn || input)?.focus();
      } else closePopup(true);
    } else if (
      event.target !== input &&
      !activePopup.searchWrap?.contains?.(event.target) &&
      event.key.length === 1 &&
      !event.ctrlKey &&
      !event.metaKey &&
      event.key !== " "
    ) {
      const start = options.indexOf(document.activeElement) + 1;
      const ordered = [...options.slice(start), ...options.slice(0, start)];
      const matched = ordered.find(option => option.textContent.trim().toLowerCase().startsWith(event.key.toLowerCase()));
      if (matched) {
        // 指针打开菜单后直接按字母/数字键首字母跳转属于键盘导航，切入 keyboard 模态保证 1px 内描边立即可见。
        if (typeof document !== "undefined" && document.documentElement?.dataset) {
          document.documentElement.dataset.inputModality = "keyboard";
        }
        matched.focus();
      }
    }
  };
}
function syncPopupSearch(popup) {
  const { trigger, node, list, input, searchWrap } = popup;
  // 调用方已过滤隐藏对象；不把禁用占位或固定顶部/底部操作计入门槛，也不使用当前搜索结果数。
  const candidates = (trigger.selectOptions || trigger.menuOptions).filter(option => !option.disabled && !option.header && !option.footer);
  const visible = shouldShowMenuSearch(trigger.searchMode, candidates.length, !!input);
  const restoreFocus = !!input && (document.activeElement === input || !!searchWrap?.contains?.(document.activeElement)) && !visible;
  if (!visible) {
    popup.searchDispose?.();
    (searchWrap || input)?.remove();
    popup.input = null;
    popup.searchWrap = null;
    popup.searchDispose = null;
    popup.query = "";
  } else if (!input) {
    let searchInput = null;
    const created = createMenuSearch({
      className: "popup-search",
      value: popup.query,
      label: trigger.selectSearchLabel || "搜索可选项目",
      placeholder: trigger.selectSearchPlaceholder || "搜索项目名称",
      onQuery(value) {
        if (activePopup !== popup || popup.input !== searchInput) return;
        popup.query = value;
        popup.index = 0;
        list.scrollTop = 0;
        const options = list.querySelector(".popup-options");
        if (options) options.scrollTop = 0;
        renderPopup();
        if (value.trim()) {
          // 顶部存在固定项（如定时任务项目菜单的“不在项目中工作”）时，搜索后回车优先提交首个命中的业务候选项。
          const firstMatch = list.querySelector(".popup-options button:not(:disabled)");
          if (firstMatch) {
            const matchIndex = [...list.querySelectorAll("button")].indexOf(firstMatch);
            if (matchIndex >= 0) popup.index = matchIndex;
          }
        }
      },
    });
    const nextWrap = created?.wrap || created;
    searchInput = created?.input || created;
    popup.input = searchInput;
    popup.searchWrap = nextWrap;
    popup.searchDispose = typeof created?.dispose === "function" ? created.dispose : null;
    // 异步加载跨过门槛时在同一弹层内加入搜索，保持原说明顺序，不重新打开弹层或抢走焦点。
    node.insertBefore(nextWrap, popup.searchBefore);
  }
  return restoreFocus;
}
export function renderPopup({ skipUnchanged = false } = {}) {
  if (!activePopup) return;
  const searchFocusRemoved = syncPopupSearch(activePopup);
  const { trigger, list, query, submenu } = activePopup;
  const rawChoices = (trigger.selectOptions || trigger.menuOptions).filter(option => {
    if (option.header || option.footer || !query) return true;
    // 用户要求项目选择搜索仅按项目名匹配，不匹配工作区路径（含同名项目用于区分展示的 description 路径）。
    const haystack =
      trigger.selectSearchLabelOnly || option.searchLabelOnly
        ? String(option.label || "")
        : `${option.label} ${option.description || ""} ${option.searchText || ""}`;
    return haystack.toLowerCase().includes(query.trim().toLowerCase());
  });
  const custom = trigger.selectCustomOption?.(query);
  if (custom && !trigger.selectOptions.some(option => option.value === custom.value)) rawChoices.push(custom);
  const hasHeader = rawChoices.some(option => option.header);
  const hasFooter = rawChoices.some(option => option.footer);
  const hasPinned = hasHeader || hasFooter;
  // 按“固定顶部 → 滚动选项 → 固定底部”归一化顺序，确保 choices、choiceNodes 与键盘按钮下标一致。
  const choices = hasPinned
    ? [
        ...rawChoices.filter(option => option.header),
        ...rawChoices.filter(option => !option.header && !option.footer),
        ...rawChoices.filter(option => option.footer),
      ]
    : rawChoices;
  preloadPopupSubmenus(activePopup, choices);
  const renderSignature = JSON.stringify([
    !!activePopup.input,
    query,
    trigger.value ?? null,
    trigger.popupEmptyText || "",
    hasHeader,
    hasFooter,
    choices.map(option => [
      option.value ?? option.label,
      option.label || "",
      option.accessibleLabel ?? null,
      option.title || "",
      option.description || "",
      option.descriptionPlacement || "below",
      option.icon || "",
      option.iconKey ?? null,
      typeof option.renderIcon === "function",
      option.shortcut || "",
      option.ariaKeyShortcuts || "",
      option.disabled === true,
      option.danger === true,
      option.separatorBefore === true,
      option.groupLabel ?? "",
      option.role ?? "",
      option.header === true,
      option.footer === true,
      option.checkable === true,
      option.selected === true,
      option.checkmark ?? null,
      !!option.submenu,
      option.submenuKey ?? null,
    ]),
  ]);
  // 后台刷新（如输入区“+”菜单随 updateComposer 同步、侧栏右键菜单随侧栏刷新）在选项未变化时原位保留按钮节点，
  // 同步最新回调引用但不调用 list.replaceChildren()，避免鼠标 hover 高亮重放 150ms 过渡闪烁。
  if (
    skipUnchanged &&
    activePopup.renderSignature === renderSignature &&
    Array.isArray(activePopup.choiceNodes) &&
    activePopup.choiceNodes.length === choices.length &&
    activePopup.choiceNodes.every(node => list.contains(node))
  ) {
    activePopup.choices = choices;
    choices.forEach((option, index) => {
      const node = activePopup.choiceNodes[index];
      node._popupOption = option;
      if (submenu && submenu.value === node.dataset.value) {
        if (node.disabled || submenu.key !== option.submenuKey || !option.submenu) closePopupSubmenu();
        else {
          submenu.source = node;
          submenu.option = option;
          // 父项保持原位时，若当前已展开静态数组子菜单，同步核对子菜单内容签名并原位更新。
          if (Array.isArray(option.submenu)) renderPopupSubmenu(activePopup, submenu, option.submenu, { skipUnchanged: true });
        }
      }
    });
    if (submenu && activePopup.submenu === submenu && !list.contains(submenu.source)) closePopupSubmenu();
    fitPopup();
    return;
  }
  const listScroll = list.scrollTop,
    optionsScroll = list.querySelector(".popup-options")?.scrollTop;
  const focusInList = list.contains(document.activeElement);
  const focusInSubmenu = !!submenu?.node?.contains?.(document.activeElement);
  const restoreFocus = searchFocusRemoved || focusInList || focusInSubmenu;
  const focused = focusInList ? document.activeElement.dataset.value : null;
  activePopup.choices = choices;
  activePopup.renderSignature = renderSignature;
  const choiceNodes = [];
  activePopup.choiceNodes = choiceNodes;
  list.replaceChildren();
  list.classList.toggle("has-header", hasHeader);
  list.classList.toggle("has-footer", hasFooter);
  const options = hasPinned ? element("div", "popup-options") : list;
  if (hasPinned) list.append(options);
  if (!choices.some(option => !option.header && !option.footer))
    options.append(
      createMenuEmpty(
        query
          ? trigger.selectSearchLabel
            ? "没有匹配的选项，请修改搜索条件"
            : "没有匹配的项目，请修改搜索条件"
          : trigger.popupEmptyText || (hasPinned ? "本机暂无可用项目" : "暂无可用选项"),
        "popover-empty",
      ),
    );
  choices.forEach(option => {
    const appendToSlot = child => {
      if (option.header) list.insertBefore(child, options);
      else if (option.footer) list.append(child);
      else options.append(child);
    };
    if (option.separatorBefore) {
      appendToSlot(createMenuSeparator("popup-separator"));
    }
    if (option.groupLabel) {
      appendToSlot(createMenuGroupLabel(option.groupLabel, "popup-group-label"));
    }
    const itemRole = trigger.selectOptions ? "option" : option.role || (option.checkable ? "menuitemcheckbox" : "menuitem");
    const itemSelected = trigger.selectOptions
      ? trigger.value === option.value
      : option.checkable || itemRole === "menuitemradio" || itemRole === "menuitemcheckbox"
        ? !!option.selected
        : null;
    let node;
    node = createMenuItem({
      ...option,
      selected: itemSelected,
      role: itemRole,
      submenu: !!option.submenu,
      labelClassName: "popup-option-label",
      className: `popup-option${option.header ? " popup-option-header" : ""}${option.footer ? " popup-option-footer" : ""}${option.danger ? " popup-option-danger" : ""}`,
      action: event => {
        const current = node._popupOption || option;
        if (
          trigger.disabled ||
          trigger.isConnected === false ||
          trigger.closest?.("[hidden],[inert]") ||
          node.disabled ||
          activePopup?.trigger !== trigger ||
          !list.contains(node)
        )
          return;
        if (current.submenu) {
          // 触屏再次点击已展开子菜单的同一父项时收起子菜单（替代原“返回”按钮），桌面鼠标 hover 后顺手点击仍保持展开；
          // 优先读取事件自身 pointerType，缺失时回退到 pointerdown 捕获值以兼容旧版 Android WebView。
          const pointerType = event?.pointerType || activePopup.lastPointerType;
          activePopup.lastPointerType = "";
          if (activePopup.submenu?.value === node.dataset.value && pointerType === "touch") {
            closePopupSubmenu(false);
            return;
          }
          openPopupSubmenu(node, current, true);
          return;
        }
        // 实例多选菜单允许连续选择；旧菜单节点的迟到点击不能覆盖重绘后的选择状态。
        // 用户反馈（UI-003）：鼠标/触控点选动作菜单项后不得强行将焦点回推给触发器（如仅悬停显示的侧栏“…”按钮），
        // 避免紧随打开的删除确认或重命名弹窗在按回车/Esc 关闭时把键盘 :focus-visible 描边泄漏到原菜单按钮并使其滞留可见；
        // Select 下拉与键盘触发（Enter/Space 或搜索回车）仍恢复焦点，保留完整键盘导航顺序。
        const restoreFocus = Boolean(trigger.selectOptions) || !isPointerActivation(event);
        if (trigger.selectOptions || !current.keepOpen) closePopup(restoreFocus);
        if (trigger.selectOptions) {
          commitSelection(trigger, current.value);
        } else void current.action();
      },
    });
    node._popupOption = option;
    choiceNodes.push(node);
    node.tabIndex = -1;
    node.onfocus = () => {
      if (!activePopup) return;
      activePopup.index = activePopup.choices.indexOf(node._popupOption || option);
      if (activePopup.submenu && activePopup.submenu.value !== node.dataset.value) closePopupSubmenu();
    };
    node.dataset.value = option.value ?? option.label;
    node.onpointerenter = event => {
      const current = node._popupOption || option;
      if (event.pointerType === "touch" || node.disabled || activePopup?.trigger !== trigger) return;
      clearTimeout(activePopup.submenuTimer);
      // 子菜单稍延后展开，允许指针从父项斜向移入子菜单，避免掠过其他父项时立即切走。
      activePopup.submenuTimer = setTimeout(() => {
        if (activePopup?.trigger !== trigger || !list.contains(node)) return;
        const latest = node._popupOption || current;
        if (latest.submenu) openPopupSubmenu(node, latest);
        else if (activePopup.submenu) closePopupSubmenu();
      }, 120);
    };
    node.onpointerleave = () => {
      if (activePopup?.trigger === trigger) clearTimeout(activePopup.submenuTimer);
    };
    appendToSlot(node);
    if (focused === node.dataset.value && !node.disabled) node.focus({ preventScroll: true });
    if (submenu && submenu.value === node.dataset.value) {
      if (node.disabled || submenu.key !== option.submenuKey || !option.submenu) closePopupSubmenu();
      else {
        // 用户要求侧栏刷新不重开弹层；同一父项仅换绑新节点，子菜单内容、焦点及在途读取保持不变。
        submenu.source = node;
        submenu.option = option;
        node.setAttribute("aria-expanded", "true");
        node.setAttribute("aria-controls", submenu.node.id);
      }
    }
  });
  if (submenu && activePopup.submenu === submenu && !list.contains(submenu.source)) closePopupSubmenu();
  const focusStillInSubmenu = !!activePopup.submenu?.node?.contains?.(document.activeElement);
  if (restoreFocus && !list.contains(document.activeElement) && !focusStillInSubmenu) {
    // 动态环境列表变化时只移动键盘焦点，不改选中值，也不启用已失效的目标；若二级子菜单仍存活且焦点仍在其中，不得抢回父菜单导致子菜单关闭。
    (
      list.querySelector('button[aria-selected="true"]:not(:disabled),button[aria-checked="true"]:not(:disabled)') ||
      list.querySelector("button:not(:disabled)")
    )?.focus({ preventScroll: true });
  }
  fitPopup();
  // 用户要求动态重绘保留阅读位置；项目菜单的固定顶部/底部操作与选项区分别恢复。
  list.scrollTop = listScroll;
  if (hasPinned && optionsScroll != null) options.scrollTop = optionsScroll;
}
export function fitPopup() {
  if (!activePopup) return;
  const { node, trigger, position } = activePopup;
  if (!trigger.isConnected || trigger.hidden || trigger.disabled || trigger.closest?.("[hidden]") || trigger.closest?.("[inert]")) {
    closePopup();
    return;
  }
  const viewport = window.visualViewport;
  const top = viewport?.offsetTop || 0,
    left = viewport?.offsetLeft || 0;
  const width = viewport?.width || window.innerWidth,
    height = viewport?.height || window.innerHeight;
  const box = trigger.getBoundingClientRect(),
    gap = 4,
    padding = 8;
  const scroller = trigger.closest?.(".sidebar-content,.session-tools-file-list,.workspace-reader-tabs")?.getBoundingClientRect();
  if (
    !(position && trigger.popupSkipAnchorBounds) &&
    (box.bottom <= top ||
      box.top >= top + height ||
      box.right <= left ||
      box.left >= left + width ||
      (scroller && (box.bottom <= scroller.top || box.top >= scroller.bottom || box.right <= scroller.left || box.left >= scroller.right)))
  ) {
    closePopup();
    return;
  }
  // 用户要求 Open in 固定向左：业务菜单注册定位函数后，所有重绘及滚动/缩放重定位均回调它，不能被通用方向规则覆盖。
  if (typeof trigger.popupFit === "function") {
    trigger.popupFit();
    if (activePopup?.submenu) fitPopupSubmenu();
    return;
  }
  const originTop = position?.y ?? box.top;
  const originBottom = position?.y ?? box.bottom + gap;
  const originLeft = position?.x ?? box.left;
  const availableBelow = Math.max(0, top + height - originBottom - padding);
  const availableAbove = Math.max(0, originTop - (position ? 0 : gap) - top - padding);
  // 宽度按业务声明的搜索能力保持稳定，不随自动模式的输入框显隐反复跳动。
  const preferredWidth = trigger.popupWidth || (["auto", "on"].includes(trigger.searchMode) ? 300 : 200);
  const availableWidth = Math.max(0, width - padding * 2);
  const maxHeight = Math.min(trigger.popupMaxHeight || 360, height * 0.8);
  if (trigger.popupAutoWidth) {
    // 自适应菜单以配置下限随内容扩展，窄屏保留两侧各 8px；模型类菜单另设 popupMaxWidth（350px）与输入区模型菜单统一上限。
    const minWidth = Math.min(preferredWidth, availableWidth);
    const maxWidth = trigger.popupMaxWidth ? Math.min(Math.max(trigger.popupMaxWidth, minWidth), availableWidth) : availableWidth;
    node.style.width = "max-content";
    node.style.minWidth = `${minWidth}px`;
    node.style.maxWidth = `${maxWidth}px`;
  } else {
    // 右键/长按传入指针坐标时只按菜单偏好宽度排版，不能继承整行列表项或大图的 box.width 导致菜单被无意义拉宽。
    const targetWidth = position ? preferredWidth : Math.max(box.width, preferredWidth);
    node.style.width = `${Math.min(targetWidth, availableWidth)}px`;
  }
  node.style.maxHeight = `${Math.min(maxHeight, Math.max(availableAbove, availableBelow))}px`;
  const menuHeight = node.getBoundingClientRect().height;
  const above = trigger.popupDirection === "up" ? availableAbove > 0 : availableBelow < menuHeight && availableAbove > availableBelow;
  node.style.maxHeight = `${Math.min(maxHeight, above ? availableAbove : availableBelow)}px`;
  const actualHeight = node.getBoundingClientRect().height;
  const actualWidth = node.getBoundingClientRect().width;
  // 普通 Select、按钮菜单和模型菜单共用水平规则；右键/长按传入的点击坐标继续作为特殊锚点。
  node.style.left = `${
    position
      ? Math.max(left + padding, Math.min(originLeft, left + width - actualWidth - padding))
      : menuHorizontalLeft(box, actualWidth, { left, width }, padding)
  }px`;
  node.style.top = `${Math.max(top + padding, Math.min(above ? originTop - (position ? 0 : gap) - actualHeight : originBottom, top + height - padding - actualHeight))}px`;
  node.dataset.direction = above ? "up" : "down";
  if (activePopup.submenu) fitPopupSubmenu();
}

function closePopupSubmenu(restoreFocus = false, { immediate = false } = {}) {
  const popup = activePopup,
    submenu = popup?.submenu;
  if (!submenu) return;
  clearTimeout(popup.submenuTimer);
  popup.submenu = null;
  // 仅当子菜单持有独立控制器且不属于父菜单仍在复用的预加载时才中止；关闭父菜单时由 cancelPopupSubmenuPreloads 统一中止。
  if (submenu.controller && submenu.controller !== submenu.loadEntry?.controller) submenu.controller.abort();
  submenu.loadEntry = null;
  submenu.source.setAttribute("aria-expanded", "false");
  submenu.source.removeAttribute("aria-controls");
  popup.node.classList.remove("has-submenu");
  dismissMenuNode(submenu.node, { immediate, trigger: submenu.source });
  if (restoreFocus && submenu.source.isConnected) submenu.source.focus({ preventScroll: true });
}

function submenuPreloadKey(option) {
  return JSON.stringify([option?.value ?? option?.label ?? "", option?.submenuKey ?? null]);
}
function cancelPopupSubmenuPreloads(popup) {
  if (!popup?.submenuPreloads) return;
  for (const entry of popup.submenuPreloads.values()) entry.controller?.abort();
  popup.submenuPreloads.clear();
}
// 用户要求右键菜单的「打开方式」等异步二级菜单在父菜单打开时提前预加载，
// 避免点开或悬停展开时再临时请求、从“正在加载…”跳变为实际列表；父菜单关闭或项失效时统一取消。
function startPopupSubmenuPreload(popup, option) {
  if (!popup || typeof option?.submenu !== "function" || option.disabled) return null;
  if (!popup.submenuPreloads) popup.submenuPreloads = new Map();
  const key = submenuPreloadKey(option);
  const previous = popup.submenuPreloads.get(key);
  if (previous && previous.status === "pending") previous.controller?.abort();
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const entry = {
    key,
    submenuKey: option.submenuKey,
    controller,
    status: "pending",
    choices: null,
    error: null,
    promise: null,
  };
  popup.submenuPreloads.set(key, entry);
  let request;
  try {
    request = Promise.resolve(option.submenu({ signal: controller?.signal }));
  } catch (error) {
    request = Promise.reject(error);
  }
  entry.promise = request.then(
    choices => {
      if (activePopup !== popup || controller?.signal?.aborted || popup.submenuPreloads.get(key) !== entry) return;
      entry.status = "resolved";
      entry.choices = Array.isArray(choices) ? choices : [];
    },
    error => {
      if (activePopup !== popup || controller?.signal?.aborted || popup.submenuPreloads.get(key) !== entry) return;
      entry.status = "rejected";
      entry.error = error;
    },
  );
  return entry;
}
function preloadPopupSubmenus(popup, choices) {
  if (!popup?.submenuPreloads || !Array.isArray(choices)) return;
  const activeKeys = new Set();
  for (const option of choices) {
    if (!option || option.disabled || typeof option.submenu !== "function" || option.preloadSubmenu === false) continue;
    const key = submenuPreloadKey(option);
    activeKeys.add(key);
    if (!popup.submenuPreloads.has(key)) startPopupSubmenuPreload(popup, option);
  }
  for (const [key, entry] of popup.submenuPreloads) {
    if (activeKeys.has(key)) continue;
    entry.controller?.abort();
    popup.submenuPreloads.delete(key);
  }
}
function renderPopupSubmenuError(popup, submenu, error) {
  // 文件已不存在时直接显示简短状态，不再把“重新加载打开方式”与删除提示叠加在同一行。
  const message = error?.message || "";
  if (/文件不存在或已(?:被)?删除/u.test(message)) {
    renderPopupSubmenu(popup, submenu, [{ label: "文件不存在或已删除", disabled: true }]);
    return;
  }
  renderPopupSubmenu(popup, submenu, [
    {
      label: "重新加载打开方式",
      description: message || "读取失败，请重试",
      keepOpen: true,
      action: () => loadPopupSubmenu(popup, submenu, { force: true }),
    },
  ]);
}

function openPopupSubmenu(source, option, focus = false) {
  const popup = activePopup;
  if (!popup || source.disabled || !popup.list.contains(source)) return;
  clearTimeout(popup.submenuTimer);
  if (popup.submenu?.value === source.dataset.value) {
    if (focus) {
      popup.submenu.focusWhenLoaded = true;
      popup.submenu.list.querySelector("button:not(:disabled)")?.focus();
    }
    return;
  }
  if (popup.submenu) closePopupSubmenu(false, { immediate: true });
  flushClosingMenus(source);
  const node = createMenuSurface(
    `ui-popup popup-submenu${popup.trigger.popupClassName ? ` ${popup.trigger.popupClassName}` : ""}${option.submenuClassName ? ` ${option.submenuClassName}` : ""}`,
  );
  node.id = `${popup.node.id}-submenu`;
  node.setAttribute("aria-label", option.label);
  const list = createMenuGroup("", "popup-list");
  list.setAttribute("role", "menu");
  list.setAttribute("aria-label", option.label);
  // 用户要求窄屏/手机端进入二级子菜单保留浮层但不再额外渲染“返回”按钮（点击父菜单区域/空白关闭或切换，键盘 Esc/ArrowLeft 返回）。
  node.append(list);
  const submenu = {
    node,
    list,
    source,
    option,
    value: source.dataset.value,
    key: option.submenuKey,
    controller: null,
    focusWhenLoaded: focus,
  };
  popup.submenu = submenu;
  popup.node.classList.add("has-submenu");
  source.setAttribute("aria-expanded", "true");
  source.setAttribute("aria-controls", node.id);
  // 子菜单保留在父菜单 DOM 内供外部点击判断；独立 popover 使其不被父菜单的滚动边界裁切。
  if (typeof node.showPopover === "function") node.setAttribute("popover", "manual");
  popup.node.append(node);
  if (node.hasAttribute("popover")) node.showPopover();
  node.onpointerenter = () => clearTimeout(popup.submenuTimer);
  node.onkeydown = event => {
    if (event.isComposing || activePopup !== popup || popup.submenu !== submenu) return;
    if (["Escape", "ArrowLeft"].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      closePopupSubmenu(true);
      return;
    }
    if (event.key === "Tab") {
      closePopup(true);
      return;
    }
    const options = [...list.querySelectorAll("button:not(:disabled)")];
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      const index = options.indexOf(document.activeElement);
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? options.length - 1
            : index < 0
              ? event.key === "ArrowDown"
                ? 0
                : options.length - 1
              : (index + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length;
      options[next]?.focus();
      options[next]?.scrollIntoView({ block: "nearest" });
    }
  };
  if (Array.isArray(option.submenu)) renderPopupSubmenu(popup, submenu, option.submenu);
  else void loadPopupSubmenu(popup, submenu);
}

async function loadPopupSubmenu(popup, submenu, { force = false } = {}) {
  const option = submenu.option;
  const key = submenuPreloadKey(option);
  let entry = !force ? popup.submenuPreloads?.get(key) || null : null;
  if (!entry) entry = startPopupSubmenuPreload(popup, option);
  if (!entry) return;
  submenu.loadEntry = entry;
  submenu.controller = entry.controller;
  if (entry.status === "resolved") {
    submenu.node.removeAttribute("aria-busy");
    renderPopupSubmenu(popup, submenu, entry.choices);
    return;
  }
  if (entry.status === "rejected") {
    submenu.node.removeAttribute("aria-busy");
    renderPopupSubmenuError(popup, submenu, entry.error);
    return;
  }
  // 预加载尚在途中但已有同身份近期缓存时，先同步渲染缓存项避免出现“正在加载…”闪跳，待预加载完成后静默原位核对。
  const cachedChoices = !force && typeof option.peekSubmenu === "function" ? option.peekSubmenu() : null;
  if (Array.isArray(cachedChoices)) {
    submenu.node.removeAttribute("aria-busy");
    renderPopupSubmenu(popup, submenu, cachedChoices);
  } else {
    submenu.node.setAttribute("aria-busy", "true");
    renderPopupSubmenu(popup, submenu, [{ label: "正在加载打开方式…", disabled: true }]);
  }
  await entry.promise;
  if (activePopup !== popup || popup.submenu !== submenu || submenu.loadEntry !== entry || entry.controller?.signal?.aborted) return;
  submenu.node.removeAttribute("aria-busy");
  if (entry.status === "resolved") {
    renderPopupSubmenu(popup, submenu, entry.choices, { skipUnchanged: Array.isArray(cachedChoices) });
  } else if (entry.status === "rejected") {
    renderPopupSubmenuError(popup, submenu, entry.error);
  }
}

function renderPopupSubmenu(popup, submenu, choices, { skipUnchanged = false } = {}) {
  if (activePopup !== popup || popup.submenu !== submenu) return;
  const subSignature = JSON.stringify(
    choices.map(option => [
      option.value ?? option.label,
      option.label || "",
      option.accessibleLabel ?? null,
      option.description || "",
      option.descriptionPlacement || "below",
      option.icon || "",
      option.iconKey ?? null,
      typeof option.renderIcon === "function",
      option.shortcut || "",
      option.ariaKeyShortcuts || "",
      option.disabled === true,
      option.danger === true,
      option.keepOpen === true,
    ]),
  );
  // 父菜单后台同步时，子菜单内容未变则保留按钮节点并更新最新回调，避免悬停子菜单项闪烁。
  if (
    skipUnchanged &&
    submenu.renderSignature === subSignature &&
    Array.isArray(submenu.choiceNodes) &&
    submenu.choiceNodes.length === choices.length &&
    submenu.choiceNodes.every(node => submenu.list.contains(node))
  ) {
    choices.forEach((option, index) => {
      submenu.choiceNodes[index]._popupSubOption = option;
    });
    fitPopupSubmenu();
    return;
  }
  const scrollTop = submenu.list.scrollTop;
  const focused = submenu.list.contains(document.activeElement) ? document.activeElement.dataset.value : null;
  submenu.renderSignature = subSignature;
  const choiceNodes = [];
  submenu.choiceNodes = choiceNodes;
  submenu.list.replaceChildren();
  if (!choices.length) submenu.list.append(createMenuEmpty("暂无可用选项", "popover-empty"));
  for (const option of choices) {
    let node;
    node = createMenuItem({
      ...option,
      labelClassName: "popup-option-label",
      className: `popup-option${option.danger ? " popup-option-danger" : ""}`,
      action: event => {
        const current = node._popupSubOption || option;
        if (activePopup !== popup || popup.submenu !== submenu || node.disabled || !submenu.list.contains(node)) return;
        if (!current.keepOpen) closePopup(typeof isPointerActivation === "function" ? !isPointerActivation(event) : true);
        void current.action?.();
      },
    });
    node._popupSubOption = option;
    choiceNodes.push(node);
    node.tabIndex = -1;
    node.dataset.value = option.value ?? option.label;
    node.setAttribute("role", "menuitem");
    submenu.list.append(node);
    if (focused === node.dataset.value && !node.disabled) node.focus({ preventScroll: true });
  }
  fitPopupSubmenu();
  submenu.list.scrollTop = scrollTop;
  if (focused != null && !submenu.list.contains(document.activeElement))
    submenu.list.querySelector("button:not(:disabled)")?.focus({ preventScroll: true });
  if (submenu.focusWhenLoaded) {
    const first = submenu.list.querySelector("button:not(:disabled)");
    if (first) {
      first.focus();
      submenu.focusWhenLoaded = false;
    } else {
      submenu.node.tabIndex = -1;
      submenu.node.focus({ preventScroll: true });
    }
  }
}

function fitPopupSubmenu() {
  const popup = activePopup,
    submenu = popup?.submenu;
  if (!submenu) return;
  if (!submenu.source.isConnected || submenu.source.disabled) {
    closePopupSubmenu();
    return;
  }
  const viewport = window.visualViewport;
  const left = viewport?.offsetLeft || 0,
    top = viewport?.offsetTop || 0;
  const width = viewport?.width || window.innerWidth,
    height = viewport?.height || window.innerHeight;
  const source = submenu.source.getBoundingClientRect(),
    parent = popup.node.getBoundingClientRect();
  if (source.bottom <= parent.top || source.top >= parent.bottom) {
    closePopupSubmenu();
    return;
  }
  // 用户要求会话右键使用两级菜单；子菜单贴父菜单优先向右，空间不足向左，窄屏无法并排时重叠展示且不额外显示返回按钮。
  // 四边沿用通用弹层的 8px 留白，父子间的 3px 间隔配合悬停延迟，便于移入子菜单；
  // 开启 submenuAutoWidth 时按内容紧凑撑开（默认下限 112px，与 COMPACT_CONTEXT_MENU_MIN_WIDTH 一致）。
  const padding = 8,
    gap = 3,
    availableWidth = Math.max(0, width - padding * 2);
  let menuWidth;
  if (submenu.option.submenuAutoWidth) {
    const minWidth = Math.min(submenu.option.submenuWidth || 112, availableWidth);
    const maxWidth = submenu.option.submenuMaxWidth
      ? Math.min(Math.max(submenu.option.submenuMaxWidth, minWidth), availableWidth)
      : availableWidth;
    submenu.node.style.width = "max-content";
    submenu.node.style.minWidth = `${minWidth}px`;
    submenu.node.style.maxWidth = `${maxWidth}px`;
    menuWidth = Math.max(0, Math.min(submenu.node.getBoundingClientRect().width || minWidth, availableWidth));
  } else {
    menuWidth = Math.max(0, Math.min(submenu.option.submenuWidth || 200, availableWidth));
    submenu.node.style.width = `${menuWidth}px`;
  }
  const rightSpace = left + width - padding - parent.right - gap;
  const leftSpace = parent.left - gap - left - padding;
  const overlap = Math.max(rightSpace, leftSpace) < menuWidth;
  const rightward = rightSpace >= menuWidth || rightSpace >= leftSpace;
  submenu.node.style.maxHeight = `${Math.max(0, height - padding * 2)}px`;
  submenu.node.dataset.direction = overlap ? "overlap" : rightward ? "right" : "left";
  const x = overlap ? parent.left : rightward ? parent.right + gap : parent.left - gap - menuWidth;
  const menuHeight = submenu.node.getBoundingClientRect().height;
  submenu.node.style.left = `${Math.max(left + padding, Math.min(x, left + width - menuWidth - padding))}px`;
  submenu.node.style.top = `${Math.max(top + padding, Math.min(source.top - 4, top + height - menuHeight - padding))}px`;
}
