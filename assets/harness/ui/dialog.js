// 通用确认、标准容器与设置对话框：遵循 DESIGN.md 第 86/87/88/91/92.1 条
// （固定头部、滚动正文、可选右对齐底栏、完整遮罩指针序列防拖选误关、背景滚动锁定与关闭回焦）。

import { createButton } from "./button.js";
import { $, button, element } from "./dom.js";
import { icon } from "./icons.js";
import { createTextarea } from "./input.js";
import { MOTION_EXIT_FALLBACK_MS, canAnimateMotion, waitForMotionEnd } from "./motion.js";
import { activePopup, closeAppMenus, closePopup } from "./popup.js";

// 记录正在播放 165ms 退场动画的 <dialog> 控制器，供重开取消、连续 confirmAction 同步冲刷及防重复关闭。
const closingDialogs = new WeakMap();

function cancelDialogCloseMotion(dialog) {
  const entry = dialog && closingDialogs.get(dialog);
  if (entry) entry.cancel();
}

function closeDialogWithMotion(dialog, returnValue = "", { onFlushClose = null } = {}) {
  if (!dialog?.open) return;
  if (closingDialogs.has(dialog)) return;
  if (!canAnimateMotion(dialog)) {
    dialog.close(returnValue);
    return;
  }
  let done = false;
  let motionWait = null;
  const cleanup = () => {
    motionWait?.cancel();
    motionWait = null;
    if (closingDialogs.get(dialog) === controller) closingDialogs.delete(dialog);
    dialog.classList?.remove?.("ui-modal-closing");
    dialog.inert = false;
  };
  const finish = ({ flushSync = false } = {}) => {
    if (done) return;
    done = true;
    cleanup();
    if (dialog.open) dialog.close(returnValue);
    // 真实浏览器中 dialog.close() 异步派发 close 事件；主动重开/连续确认冲刷时同步结算关闭状态与 DOM 移除，
    // 由调用方通过幂等守卫屏蔽后续迟到的原生异步 close 事件。
    if (flushSync) onFlushClose?.();
  };
  const cancel = () => {
    if (done) return;
    done = true;
    cleanup();
  };
  const controller = { finish, cancel };
  closingDialogs.set(dialog, controller);
  dialog.inert = true;
  dialog.classList?.add?.("ui-modal-closing");
  motionWait = waitForMotionEnd(dialog, {
    type: "animation",
    name: "ui-modal-out",
    fallbackMs: MOTION_EXIT_FALLBACK_MS,
    onFinish: () => finish(),
  });
}

function joinDialogClasses(existing = "", tokens = []) {
  const seen = new Set();
  const ordered = [];
  for (const raw of `${existing} ${tokens.join(" ")}`.split(/\s+/)) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    ordered.push(raw);
  }
  return ordered.join(" ");
}

function hasVisibleModalBackdrop() {
  if (typeof document.querySelectorAll === "function") {
    for (const node of document.querySelectorAll(".ui-modal-backdrop")) {
      if (!node || node.hidden || node.getAttribute?.("aria-hidden") === "true") continue;
      if (node.classList?.contains?.("ui-modal-closing")) continue;
      if (node.style?.display === "none" || node.style?.visibility === "hidden") continue;
      return true;
    }
    return false;
  }
  return Boolean(document.querySelector?.('.ui-modal-backdrop:not([hidden]):not([aria-hidden="true"]):not(.ui-modal-closing)'));
}

function syncDialogModalOpenState() {
  if (typeof document === "undefined") return;
  // 兼容外部容器弹窗（如代理管理器 HarnessModalDialog 的 .ui-modal-backdrop），避免嵌套 confirmAction 关闭时提前移除背景滚动锁。
  const hasOpenModal = Boolean(document.querySelector?.("dialog[open]")) || hasVisibleModalBackdrop();
  document.body?.classList?.toggle("modal-open", hasOpenModal);
}

function restoreDialogReturnFocus(target) {
  if (!target?.isConnected || target.disabled) return;
  if (target.closest?.(".composer.is-compact-for-approval")) return;
  if (typeof target.focusForContextMenu === "function") {
    target.focusForContextMenu({ intent: "passive-restore" });
    return;
  }
  target.focus?.({ preventScroll: true });
}

/**
 * 遵循 DESIGN.md 第 88 条：只有单个主指针左键在无展开子浮层时完成遮罩按压与抬起序列（且全程未进入弹窗内容区）才触发关闭，
 * 避免拖选文本滑出边界、右键/中键点击、多指触控或点击收起子浮层时连带误关弹窗。
 */
export function bindDialogBackdropClose(target, { canClose = () => true, onClose = null, isBackdrop = null } = {}) {
  if (!target || typeof onClose !== "function") return () => {};
  const checkBackdrop =
    typeof isBackdrop === "function"
      ? isBackdrop
      : event => {
          if (event?.target !== target) return false;
          if (typeof target.getBoundingClientRect !== "function") return true;
          const box = target.getBoundingClientRect();
          return event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
        };
  const hasOpenPopup = () =>
    (typeof activePopup !== "undefined" && Boolean(activePopup)) ||
    Boolean(target.querySelector?.("#active-popup,.ui-popup:not(.ui-menu-closing)"));
  const isPrimaryLeftPointer = event => event?.isPrimary !== false && (event?.button == null || event.button === 0);
  const activePointers = new Set();
  let trackedPointerId = null;
  const onPointerDown = event => {
    const pointerKey = event?.pointerId ?? "default";
    const primaryLeft = isPrimaryLeftPointer(event);
    if (!primaryLeft && event?.pointerType === "mouse") {
      trackedPointerId = null;
      return;
    }
    activePointers.add(pointerKey);
    if (activePointers.size > 1) {
      trackedPointerId = null;
      return;
    }
    trackedPointerId = primaryLeft && !hasOpenPopup() && checkBackdrop(event) ? pointerKey : null;
  };
  const onPointerMove = event => {
    const pointerKey = event?.pointerId ?? "default";
    if (trackedPointerId === pointerKey && !checkBackdrop(event)) trackedPointerId = null;
  };
  const onPointerCancel = event => {
    const pointerKey = event?.pointerId ?? "default";
    activePointers.delete(pointerKey);
    if (trackedPointerId === pointerKey || activePointers.size === 0) trackedPointerId = null;
  };
  const onPointerUp = event => {
    const pointerKey = event?.pointerId ?? "default";
    const isTracked = trackedPointerId !== null && trackedPointerId === pointerKey;
    activePointers.delete(pointerKey);
    if (isTracked) trackedPointerId = null;
    const shouldClose = isTracked && isPrimaryLeftPointer(event) && activePointers.size === 0 && !hasOpenPopup() && checkBackdrop(event);
    if (shouldClose && canClose() !== false) onClose(event);
  };
  if (typeof target.addEventListener === "function") {
    target.addEventListener("pointerdown", onPointerDown);
    target.addEventListener("pointermove", onPointerMove);
    target.addEventListener("pointercancel", onPointerCancel);
    target.addEventListener("pointerup", onPointerUp);
    return () => {
      activePointers.clear();
      trackedPointerId = null;
      target.removeEventListener("pointerdown", onPointerDown);
      target.removeEventListener("pointermove", onPointerMove);
      target.removeEventListener("pointercancel", onPointerCancel);
      target.removeEventListener("pointerup", onPointerUp);
    };
  }
  target.onpointerdown = onPointerDown;
  target.onpointermove = onPointerMove;
  target.onpointercancel = onPointerCancel;
  target.onpointerup = onPointerUp;
  return () => {
    activePointers.clear();
    trackedPointerId = null;
    if (target.onpointerdown === onPointerDown) target.onpointerdown = null;
    if (target.onpointermove === onPointerMove) target.onpointermove = null;
    if (target.onpointercancel === onPointerCancel) target.onpointercancel = null;
    if (target.onpointerup === onPointerUp) target.onpointerup = null;
  };
}

/**
 * 创建符合 DESIGN.md 第 86/87/88/91/92.1 条的标准容器弹窗壳（固定头部、滚动正文、可选右对齐底栏）。
 * 表单类弹窗默认不开启点击遮罩关闭（closeOnBackdrop: false），防止误触丢失编辑内容。
 */
export function createModalDialog({
  id = "",
  title = "",
  titleId = "",
  subtitle = "",
  reserveSubtitle = false,
  ariaLabel = "",
  className = "",
  headClassName = "",
  bodyClassName = "",
  footClassName = "",
  closeLabel = "关闭",
  closeClassName = "",
  closeOnBackdrop = false,
  canClose = () => true,
  onRequestClose = null,
  onClose = null,
  returnFocus = null,
  nativeBack = true,
  showHead = true,
  showClose = true,
  showFooter = true,
  removeOnClose = true,
  closeMenusOnOpen = true,
} = {}) {
  const dialog = element("dialog", joinDialogClasses("ui-modal", [className]));
  if (id) dialog.id = id;
  const resolvedTitleId = titleId || (id ? `${id}-title` : "");
  if (showHead && resolvedTitleId) dialog.setAttribute("aria-labelledby", resolvedTitleId);
  else if (ariaLabel) dialog.setAttribute("aria-label", ariaLabel);

  let trigger = null;
  let unbindBackdrop = null;
  let openEpoch = 0;
  let closedEpoch = 0;
  const settleClose = (expectedEpoch = openEpoch) => {
    cancelDialogCloseMotion(dialog);
    if (expectedEpoch === 0 || closedEpoch >= expectedEpoch) return;
    closedEpoch = expectedEpoch;
    if (typeof activePopup !== "undefined" && activePopup?.trigger?.closest?.("dialog") === dialog) {
      closePopup();
    }
    if (nativeBack && typeof window !== "undefined") {
      window.removeEventListener?.("elves-native-back", onNativeBack);
    }
    if (removeOnClose) {
      unbindBackdrop?.();
      unbindBackdrop = null;
      dialog.remove?.();
    }
    syncDialogModalOpenState();
    const handledFocus = onClose?.({ trigger, returnValue: dialog.returnValue });
    if (handledFocus !== true && typeof document !== "undefined" && document.activeElement === document.body) {
      const target = typeof returnFocus === "function" ? returnFocus(trigger) : trigger;
      restoreDialogReturnFocus(target);
    }
  };
  const requestClose = (reason = "cancel") => {
    if (closingDialogs.has(dialog)) return false;
    if (canClose(reason) === false) return false;
    if (typeof onRequestClose === "function") {
      onRequestClose(reason);
      return true;
    }
    if (dialog.open) {
      const epoch = openEpoch;
      closeDialogWithMotion(dialog, reason, { onFlushClose: () => settleClose(epoch) });
    }
    return true;
  };

  let head = null;
  let titleNode = null;
  let subtitleNode = null;
  let closeButton = null;
  if (showHead) {
    head = element("div", joinDialogClasses("ui-modal-head", [headClassName]));
    const titleGroup = element("div", "ui-modal-title-group");
    titleNode = element("h2", "", title);
    if (resolvedTitleId) titleNode.id = resolvedTitleId;
    titleGroup.append(titleNode);
    if (reserveSubtitle || (subtitle != null && subtitle !== "")) {
      subtitleNode = element("small", "muted", subtitle ?? "");
      titleGroup.append(subtitleNode);
    }
    head.append(titleGroup);
    if (showClose) {
      closeButton = button(
        "",
        closeLabel,
        () => {
          requestClose("close");
        },
        joinDialogClasses("icon-button ui-modal-close", [closeClassName]),
      );
      closeButton.append(icon("close"));
      head.append(closeButton);
    }
  }

  const body = element("div", joinDialogClasses("ui-modal-body", [bodyClassName]));
  const foot = showFooter ? element("div", joinDialogClasses("ui-modal-foot", [footClassName])) : null;
  if (head) dialog.append(head);
  dialog.append(body);
  if (foot) dialog.append(foot);

  dialog.oncancel = event => {
    event.preventDefault();
    if (typeof activePopup !== "undefined" && activePopup?.trigger?.closest?.("dialog") === dialog) {
      closePopup(true);
      return;
    }
    requestClose("escape");
  };

  const onNativeBack = event => {
    if (!nativeBack || event.defaultPrevented || !dialog.open) return;
    if ([...(document.querySelectorAll?.("dialog[open]") || [])].at(-1) !== dialog) return;
    event.preventDefault();
    requestClose("back");
  };

  const ensureBackdropClose = () => {
    if (!closeOnBackdrop || unbindBackdrop) return;
    unbindBackdrop = bindDialogBackdropClose(dialog, {
      canClose: () => canClose("backdrop"),
      onClose: () => {
        requestClose("backdrop");
      },
    });
  };
  ensureBackdropClose();

  const handleClose = () => {
    // 若该代次已在退场重开时被同步结算，或弹窗已进入新一轮打开态，直接忽略迟到的旧原生异步 close 事件。
    if (dialog.open || closedEpoch >= openEpoch) return;
    settleClose(openEpoch);
  };
  if (typeof dialog.addEventListener === "function") dialog.addEventListener("close", handleClose);
  else dialog.onclose = handleClose;

  const open = ({ initialFocus = null } = {}) => {
    const prevTrigger = trigger;
    // 若同一复用弹窗尚在 165ms 退场动画中，先同步结算上一次关闭与 DOM/状态复位，防止 showModal 抛 InvalidStateError 或迟到 close 误删新窗。
    if (closingDialogs.has(dialog)) closingDialogs.get(dialog).finish({ flushSync: true });
    else cancelDialogCloseMotion(dialog);
    if (closeMenusOnOpen) {
      closePopup();
      if (typeof closeAppMenus === "function") closeAppMenus();
    }
    const active = typeof document !== "undefined" ? document.activeElement : null;
    trigger = active && active !== document.body ? active : prevTrigger?.isConnected ? prevTrigger : active;
    openEpoch += 1;
    if (!dialog.isConnected && typeof document !== "undefined") document.body?.append(dialog);
    // 复用同一模态弹窗重新打开时，若此前因 removeOnClose 解绑了遮罩监听，自动补齐绑定。
    ensureBackdropClose();
    if (nativeBack && typeof window !== "undefined") {
      window.removeEventListener?.("elves-native-back", onNativeBack);
      window.addEventListener?.("elves-native-back", onNativeBack);
    }
    if (typeof document !== "undefined") document.body?.classList?.add("modal-open");
    if (!dialog.open) dialog.showModal();
    if (initialFocus && !initialFocus.disabled) initialFocus.focus?.({ preventScroll: true });
    return dialog;
  };

  const close = (returnValue = "") => {
    if (dialog.open) {
      const epoch = openEpoch;
      closeDialogWithMotion(dialog, returnValue, { onFlushClose: () => settleClose(epoch) });
    }
  };

  return {
    dialog,
    head,
    title: titleNode,
    subtitle: subtitleNode,
    closeButton,
    body,
    foot,
    open,
    close,
    requestClose,
  };
}

export function confirmAction(title, message, action, danger = false, className = "") {
  closePopup();
  closeAppMenus();
  const existing = $("#confirmation-dialog");
  if (existing) {
    // 若前一个确认弹窗正处于 165ms 退场动画中，同步收尾并立刻从 DOM 移除，避免异步 close 尚未派发导致阻塞二次确认。
    if (closingDialogs.has(existing)) closingDialogs.get(existing).finish({ flushSync: true });
    else return Promise.resolve(false);
  }
  if ($("#confirmation-dialog")) return Promise.resolve(false);
  const trigger = document.activeElement;
  // 用户确认采用方案 A（柔底徽章 · 沉静现代）消息弹窗：
  // 遵循 DESIGN.md 第 92.1 条左侧 36×36px 语义柔底槽 + 右侧纵向标题/说明，补齐右上角关闭按钮、
  // 独立纯正语义红危险按钮与双层浮影；危险弹窗不启用遮罩点击关闭，避免误操作。
  const semanticClass = danger ? "confirmation-dialog--danger" : "confirmation-dialog--info";
  const dialog = element("dialog", joinDialogClasses("confirmation-dialog", [semanticClass, className]));
  dialog.id = "confirmation-dialog";
  dialog.setAttribute("aria-labelledby", "confirmation-title");
  dialog.setAttribute("aria-describedby", "confirmation-message");
  let settled = false;
  let settleConfirm = () => {};
  const closeConfirm = reason => closeDialogWithMotion(dialog, reason, { onFlushClose: () => settleConfirm() });
  const closeButton = button("", "关闭", () => closeConfirm("cancel"), "icon-button confirmation-close");
  closeButton.append(icon("close"));
  const heading = element("h2", "", title);
  heading.id = "confirmation-title";
  const description = element("p", "muted", message);
  description.id = "confirmation-message";
  const actions = element("div", "confirmation-actions");
  actions.append(
    createButton({ label: "取消", accessibleLabel: "取消操作", variant: "secondary", onClick: () => closeConfirm("cancel") }),
    createButton({
      label: action,
      accessibleLabel: action,
      variant: danger ? "danger" : "primary",
      onClick: () => closeConfirm("confirm"),
    }),
  );
  const content = element("div", "confirmation-content"),
    text = element("div", "confirmation-body");
  // 遵循 DESIGN.md 第 12.1 / 56.1 条：语义图标底框与居中由独立 36×36px 槽位容器承载，不在 .ui-icon 上叠加外边距。
  const warningSlot = element("span", "confirmation-icon");
  warningSlot.setAttribute("aria-hidden", "true");
  warningSlot.append(icon("warning"));
  text.append(heading, description);
  content.append(warningSlot, text);
  dialog.append(closeButton, content, actions);
  document.body.append(dialog);
  dialog.oncancel = event => {
    event.preventDefault();
    closeConfirm("cancel");
  };
  const onNativeBack = event => {
    if (event.defaultPrevented || !dialog.open) return;
    if ([...(document.querySelectorAll?.("dialog[open]") || [])].at(-1) !== dialog) return;
    event.preventDefault();
    closeConfirm("cancel");
  };
  return new Promise(resolve => {
    settleConfirm = () => {
      if (settled) return;
      settled = true;
      cancelDialogCloseMotion(dialog);
      if (typeof window !== "undefined") window.removeEventListener?.("elves-native-back", onNativeBack);
      const confirmed = dialog.returnValue === "confirm";
      dialog.remove();
      syncDialogModalOpenState();
      if (document.activeElement === document.body) restoreDialogReturnFocus(trigger);
      resolve(confirmed);
    };
    dialog.onclose = settleConfirm;
    if (typeof window !== "undefined") {
      window.removeEventListener?.("elves-native-back", onNativeBack);
      window.addEventListener?.("elves-native-back", onNativeBack);
    }
    document.body.classList.add("modal-open");
    dialog.showModal();
    $("button", actions).focus();
  });
}

export function openSettingsPrompt({ title, value, defaultValue, max, getBlock, onSave, onClose, returnFocus }) {
  const existing = $("#settings-prompt-dialog");
  if (existing) {
    // 若上一次设置提示词弹窗仍在 165ms 退场动画中，同步收尾并立即移除 DOM，避免异步 close 尚未派发导致短时间重开被吞掉。
    if (closingDialogs.has(existing)) closingDialogs.get(existing).finish({ flushSync: true });
    else return null;
  }
  if ($("#settings-prompt-dialog")) return null;
  let saving = false,
    errorMessage = "";
  const viewport = typeof window !== "undefined" ? window.visualViewport : null;
  const fit = () => {
    if (!viewport) return;
    modal.dialog.style.setProperty("--settings-prompt-viewport-height", `${viewport.height}px`);
    modal.dialog.style.setProperty("--settings-prompt-viewport-top", `${viewport.offsetTop}px`);
  };
  const modal = createModalDialog({
    id: "settings-prompt-dialog",
    title,
    titleId: "settings-prompt-title",
    className: "confirmation-dialog settings-prompt-dialog",
    headClassName: "settings-prompt-heading",
    bodyClassName: "settings-prompt-body",
    footClassName: "confirmation-actions settings-prompt-actions",
    closeLabel: "关闭",
    closeOnBackdrop: false,
    canClose: () => !saving,
    returnFocus,
    onClose: () => {
      viewport?.removeEventListener("resize", fit);
      viewport?.removeEventListener("scroll", fit);
      onClose?.();
    },
  });
  const { dialog, closeButton, body, foot: actions } = modal;
  closeButton.autofocus = true;

  const status = element("p", "settings-prompt-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const preview = element("details", "settings-prompt-default");
  const defaultText = defaultValue ?? (defaultValue === null ? "使用原生默认（无附加提示词）" : "暂未取得默认提示词");
  preview.append(element("summary", "", "默认提示词"), element("pre", "", defaultText));
  const input = createTextarea({
    mono: true,
    ariaLabel: title,
    spellcheck: false,
    maxLength: max * 2,
    placeholder: defaultValue == null ? defaultText : "",
    value: defaultValue ?? "",
    className: "instruction-content",
  });
  const fallback = input.value;
  const initiallyDefault = value == null;
  if (!initiallyDefault) input.value = value;
  const initial = input.value;
  let useDefault = initiallyDefault;
  body.append(input, preview, status);

  // 用户要求恢复默认只修改弹窗草稿；取消不写入，保存才提交当前文本或移除实例覆盖。
  // 操作区沿用设置页层级：恢复默认、取消为文字按钮，保存为唯一主按钮。
  const restore = createButton({
    label: "恢复默认",
    accessibleLabel: `恢复默认${title}`,
    variant: "text",
    onClick: () => {
      if (restore.disabled) return;
      input.value = fallback;
      input.scrollTop = 0;
      useDefault = true;
      errorMessage = "";
      sync();
    },
  });
  const cancelButton = createButton({
    label: "取消",
    accessibleLabel: "取消编辑",
    variant: "text",
    onClick: () => modal.requestClose("cancel"),
  });
  const save = createButton({
    label: "保存",
    accessibleLabel: `保存${title}`,
    variant: "primary",
    onClick: async () => {
      sync();
      if (!dialog.open || save.disabled) return;
      saving = true;
      errorMessage = "";
      sync();
      try {
        await onSave(useDefault ? null : input.value);
        if (dialog.open) modal.close();
      } catch (error) {
        errorMessage = error.message || "保存未能确认，请重新打开设置核对。";
      } finally {
        saving = false;
        if (dialog.open) sync();
      }
    },
  });
  actions.append(restore, cancelButton, save);

  function sync() {
    const blocked = getBlock(),
      dirty = input.value !== initial || useDefault !== initiallyDefault;
    const invalid =
      !useDefault &&
      (!input.value.trim() ||
        Array.from(input.value).length > max ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(input.value));
    input.readOnly = saving || !!blocked;
    input.setAttribute("aria-invalid", String(dirty && invalid));
    preview.hidden = useDefault || input.value === fallback || defaultValue === undefined;
    restore.disabled = input.readOnly || useDefault || defaultValue === undefined;
    cancelButton.disabled = closeButton.disabled = saving;
    save.disabled = input.readOnly || !dirty || invalid;
    status.textContent = saving
      ? "正在保存…"
      : errorMessage || blocked || (dirty && invalid ? `请输入 1～${max} 个字符，不包含控制字符。` : "");
    status.hidden = !status.textContent;
  }
  input.oninput = () => {
    useDefault = initiallyDefault && input.value === initial;
    errorMessage = "";
    sync();
  };
  if (viewport) {
    viewport.addEventListener("resize", fit);
    viewport.addEventListener("scroll", fit);
    fit();
  }
  sync();
  modal.open();
  return {
    sync,
    close() {
      modal.close();
    },
  };
}
