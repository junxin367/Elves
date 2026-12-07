// 统一日期时间选择组件：遵循根 DESIGN.md 普通触发器尺寸、焦点内描边、第 55 条日历比例与第 113 条键盘关闭规范。
// 仅依赖 ui/ 层内部模块，不引用 core/ 或 features/；时间选择复用 ui/select.js + ui/popup.js，禁用原生 <select>。

import { createButton } from "./button.js";
import { button, element } from "./dom.js";
import { icon } from "./icons.js";
import { dismissMenuNode, flushClosingMenus } from "./menu-parts.js";
import { activePopup, closePopup } from "./popup.js";
import { menuHorizontalLeft } from "./position.js";
import { selectControl, setSelectOptions } from "./select.js";

// 触发器高度档位与 ui/button.js、单行 Input、ui/select.js 保持一致（32 / 36 默认 / 40px）；
// 用户要求支持两种触发方式并默认采用 icon 触发方式：
// - triggerMode="icon"（默认）：仅点击右侧日历图标按钮展开浮层，左侧显示区域支持直接编辑时间文本；
// - triggerMode="trigger"：点击整个触发器即可展开浮层；
// 浮层采用用户确认的方案 C 变体：左侧为无标题快捷选择列，右侧为单月日历（326×273px，日期格 38×28px，列距 6px > 行距 3px），
// 日期时间模式的「时间双 Select（左对齐）+ 确定按钮（固定右侧）」位于日历列底栏同一行（32px 等高），不超出到左侧快捷区，且不展示冗长格式/时区/范围文案。
export const DATETIME_HEIGHTS = Object.freeze({ sm: 32, md: 36, lg: 40 });
export const DATETIME_SIZES = Object.freeze(["sm", "md", "lg"]);
export const DATETIME_MODES = Object.freeze(["datetime", "date", "date-range"]);
export const DATETIME_TRIGGER_MODES = Object.freeze(["icon", "trigger"]);

const pickerStates = new WeakMap();
export let activeDateTimePicker = null;

function pad2(value) {
  return String(value).padStart(2, "0");
}

function normalizeSize(size) {
  return DATETIME_SIZES.includes(size) ? size : "md";
}

function normalizeMode(mode) {
  return DATETIME_MODES.includes(mode) ? mode : "datetime";
}

function normalizeTriggerMode(triggerMode) {
  return DATETIME_TRIGGER_MODES.includes(triggerMode) ? triggerMode : "icon";
}

function mergeClassList(existing = "", tokens = []) {
  const seen = new Set();
  const ordered = [];
  for (const raw of `${existing} ${tokens.join(" ")}`.split(/\s+/)) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    ordered.push(raw);
  }
  return ordered.join(" ");
}

function createNode(tag, className = "", text = undefined) {
  if (typeof element === "function") return element(tag, className, text);
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function setAttr(node, name, value) {
  if (typeof node?.setAttribute === "function") node.setAttribute(name, value);
}

function removeAttr(node, name) {
  if (typeof node?.removeAttribute === "function") node.removeAttribute(name);
  else if (typeof node?.setAttribute === "function") node.setAttribute(name, "false");
}

function parseDateTimeMs(value, mode = "datetime") {
  if (value == null || value === "") return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? normalizeTimestamp(ms, mode) : null;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? normalizeTimestamp(value, mode) : null;
  }
  const text = String(value).trim();
  if (!text) return null;
  // 支持用户直接输入 YYYY-MM-DD HH:mm、YYYY/M/D H:m、YYYY-MM-DDTHH:mm 及日期格式，严格校验日历和时分合法性。
  const match = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]) - 1;
    const day = Number(match[3]);
    if (mode === "datetime" && (match[4] == null || match[5] == null)) return null;
    const hour = mode === "date" ? 0 : Number(match[4] ?? 0);
    const minute = mode === "date" ? 0 : Number(match[5] ?? 0);
    const second = match[6] == null ? 0 : Number(match[6]);
    if (month < 0 || month > 11 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
      return null;
    }
    const date = new Date(year, month, day, hour, minute, 0, 0);
    if (date.getFullYear() !== year || date.getMonth() !== month || date.getDate() !== day) return null;
    return date.getTime();
  }
  if (mode === "date") return null;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? normalizeTimestamp(parsed, mode) : null;
}

function normalizeTimestamp(ms, mode = "datetime") {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  if (mode === "date") return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0).getTime();
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours(), date.getMinutes(), 0, 0).getTime();
}

function formatInputValue(ms, mode = "datetime") {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const date = new Date(ms);
  const datePart = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  if (mode === "date") return datePart;
  return `${datePart}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function formatDisplayValue(ms, mode = "datetime") {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const date = new Date(ms);
  const datePart = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  if (mode === "date" || mode === "date-range") return datePart;
  return `${datePart} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function formatRangeDisplay(startMs, endMs, emptyLabel = "全部时间") {
  if (startMs == null && endMs == null) return emptyLabel || "全部时间";
  const left = startMs != null ? formatDisplayValue(startMs, "date") : "不限";
  const right = endMs != null ? formatDisplayValue(endMs, "date") : "不限";
  return `${left} ~ ${right}`;
}

function clampToBounds(ms, minMs, maxMs, mode = "datetime") {
  let next = normalizeTimestamp(ms, mode);
  if (next == null) return null;
  if (Number.isFinite(minMs) && next < minMs) next = normalizeTimestamp(minMs, mode);
  if (Number.isFinite(maxMs) && next > maxMs) next = normalizeTimestamp(maxMs, mode);
  return next;
}

function isDayAllowed(year, month, day, minMs, maxMs) {
  const start = new Date(year, month, day, 0, 0, 0, 0).getTime();
  const end = new Date(year, month, day, 23, 59, 59, 999).getTime();
  if (Number.isFinite(minMs) && end < minMs) return false;
  if (Number.isFinite(maxMs) && start > maxMs) return false;
  return true;
}

function isHourAllowed(year, month, day, hour, minMs, maxMs) {
  const start = new Date(year, month, day, hour, 0, 0, 0).getTime();
  const end = new Date(year, month, day, hour, 59, 59, 999).getTime();
  if (Number.isFinite(minMs) && end < minMs) return false;
  if (Number.isFinite(maxMs) && start > maxMs) return false;
  return true;
}

function isMinuteAllowed(year, month, day, hour, minute, minMs, maxMs) {
  const target = new Date(year, month, day, hour, minute, 0, 0).getTime();
  if (Number.isFinite(minMs) && target < minMs) return false;
  if (Number.isFinite(maxMs) && target > maxMs) return false;
  return true;
}

function resolvePresetMs(preset, mode) {
  const raw = typeof preset?.resolve === "function" ? preset.resolve() : preset?.value;
  return parseDateTimeMs(raw, mode);
}

function resolvePresetRange(preset) {
  const raw = typeof preset?.resolve === "function" ? preset.resolve() : preset;
  const start = parseDateTimeMs(raw?.start ?? raw?.startMs ?? null, "date");
  const end = parseDateTimeMs(raw?.end ?? raw?.endMs ?? null, "date");
  return { startMs: start, endMs: end };
}

function syncTriggerDisplay(trigger, state, { preserveInputText = false } = {}) {
  const isRange = state.mode === "date-range";
  const display = isRange
    ? (state.startMs == null && state.endMs == null ? "" : formatRangeDisplay(state.startMs, state.endMs, state.placeholder))
    : formatDisplayValue(state.valueMs, state.mode);
  const empty = !display;
  if (state.inputNode) {
    if (!preserveInputText) state.inputNode.value = display;
  } else if (state.valueNode) {
    state.valueNode.textContent = empty ? state.placeholder : display;
  }
  const effectiveEmpty = state.inputNode ? !String(state.inputNode.value || "").trim() : empty;
  if (trigger.dataset) trigger.dataset.empty = effectiveEmpty ? "true" : "false";
  const accessible = state.accessibleLabel || (isRange ? "选择日期范围" : "选择日期时间");
  setAttr(trigger, "aria-description", empty ? "尚未选择" : `当前选择：${display}`);
  if (state.title !== false) {
    trigger.title = state.title || `${accessible}：${empty ? state.placeholder : display}`;
  }
}

function dispatchValueChange(trigger, state) {
  if (typeof trigger.dispatchEvent === "function" && typeof Event === "function") {
    trigger.dispatchEvent(new Event("change", { bubbles: true }));
  } else if (typeof trigger.onchange === "function") {
    trigger.onchange({ target: trigger, currentTarget: trigger });
  }
  if (state.mode === "date-range") {
    if (typeof state.onRangeChange === "function") {
      state.onRangeChange(state.startMs, state.endMs, trigger);
    }
    return;
  }
  if (typeof state.onChange === "function") {
    state.onChange(formatInputValue(state.valueMs, state.mode), state.valueMs || 0, trigger);
  }
}

function syncExpandedState(trigger, state, expanded, controlsId = "") {
  const flag = expanded ? "true" : "false";
  setAttr(trigger, "aria-expanded", flag);
  if (controlsId) setAttr(trigger, "aria-controls", controlsId);
  else removeAttr(trigger, "aria-controls");
  if (state?.iconButton) {
    setAttr(state.iconButton, "aria-expanded", flag);
    if (controlsId) setAttr(state.iconButton, "aria-controls", controlsId);
    else removeAttr(state.iconButton, "aria-controls");
  }
}

export function isDateTimeOwnedPopup(popup = activePopup) {
  return Boolean(activeDateTimePicker && popup?.trigger && activeDateTimePicker.node?.contains?.(popup.trigger));
}

export function setDateTimeValue(node, value) {
  const state = pickerStates.get(node);
  if (!state) return node;
  state.valueMs = parseDateTimeMs(value, state.mode === "date-range" ? "date" : state.mode);
  syncTriggerDisplay(node, state);
  if (activeDateTimePicker?.trigger === node) activeDateTimePicker.sync();
  return node;
}

export function setDateTimeRange(node, { start = null, end = null } = {}) {
  const state = pickerStates.get(node);
  if (!state) return node;
  state.startMs = parseDateTimeMs(start, "date");
  state.endMs = parseDateTimeMs(end, "date");
  syncTriggerDisplay(node, state);
  if (activeDateTimePicker?.trigger === node) activeDateTimePicker.sync();
  return node;
}

export function setDateTimeBounds(node, { min = undefined, max = undefined } = {}) {
  const state = pickerStates.get(node);
  if (!state) return node;
  const boundMode = state.mode === "date-range" ? "date" : state.mode;
  if (min !== undefined) state.minMs = parseDateTimeMs(min, boundMode);
  if (max !== undefined) state.maxMs = parseDateTimeMs(max, boundMode);
  if (activeDateTimePicker?.trigger === node) activeDateTimePicker.sync();
  return node;
}

export function setDateTimeInvalid(node, invalid) {
  if (!node) return node;
  const state = pickerStates.get(node);
  if (invalid) {
    setAttr(node, "aria-invalid", "true");
    if (state?.inputNode) setAttr(state.inputNode, "aria-invalid", "true");
  } else {
    removeAttr(node, "aria-invalid");
    if (state?.inputNode) removeAttr(state.inputNode, "aria-invalid");
  }
  return node;
}

export function setDateTimePresets(node, presets = []) {
  const state = pickerStates.get(node);
  if (!state) return node;
  state.presets = Array.isArray(presets) ? presets : [];
  if (activeDateTimePicker?.trigger === node) activeDateTimePicker.sync();
  return node;
}

export function closeDateTimePicker({ restoreFocus = false, revert = false, immediate = false } = {}) {
  if (!activeDateTimePicker) return;
  const current = activeDateTimePicker;
  if (isDateTimeOwnedPopup(activePopup)) closePopup(false, { immediate });
  activeDateTimePicker = null;
  if (typeof current.cleanup === "function") current.cleanup();
  const state = pickerStates.get(current.trigger);
  syncExpandedState(current.trigger, state, false);
  // 用户要求（OPT-002）：日期时间浮层与菜单组件统一使用 120ms 关闭淡出；逻辑态立即关闭，视觉节点淡出后卸载。
  if (typeof dismissMenuNode === "function") {
    dismissMenuNode(current.node, { immediate, trigger: current.trigger });
  } else {
    if (current.node.hasAttribute?.("popover") && current.node.matches?.(":popover-open")) {
      current.node.hidePopover();
    }
    current.node.remove?.();
  }
  if (revert && state) {
    if (state.mode === "date-range") {
      const rangeChanged = state.startMs !== current.snapshotStartMs || state.endMs !== current.snapshotEndMs;
      if (rangeChanged) {
        state.startMs = current.snapshotStartMs;
        state.endMs = current.snapshotEndMs;
        syncTriggerDisplay(current.trigger, state);
        dispatchValueChange(current.trigger, state);
      }
    } else {
      const valueChanged = state.valueMs !== current.snapshotMs;
      const textChanged = state.inputNode && state.inputNode.value !== current.snapshotText;
      if (valueChanged || textChanged) {
        state.valueMs = current.snapshotMs;
        syncTriggerDisplay(current.trigger, state);
        if (state.inputNode && current.snapshotMs == null && current.snapshotText) {
          state.inputNode.value = current.snapshotText;
        }
        if (valueChanged) dispatchValueChange(current.trigger, state);
      }
    }
  }
  if (restoreFocus && current.trigger.isConnected && !current.trigger.disabled) {
    const focusTarget = state?.iconButton && state.iconButton.isConnected && !state.iconButton.disabled
      ? state.iconButton
      : current.trigger;
    focusTarget.focus?.({ preventScroll: true });
  }
}

export function fitDateTimePicker() {
  if (!activeDateTimePicker) return;
  const { node, trigger } = activeDateTimePicker;
  if (!trigger.isConnected || trigger.hidden || trigger.disabled || trigger.closest?.("[hidden]")) {
    closeDateTimePicker();
    return;
  }
  const viewport = typeof window !== "undefined" ? window.visualViewport : null;
  const top = viewport?.offsetTop || 0;
  const left = viewport?.offsetLeft || 0;
  const width = viewport?.width || (typeof window !== "undefined" ? window.innerWidth : 1024);
  const height = viewport?.height || (typeof window !== "undefined" ? window.innerHeight : 768);
  const box = trigger.getBoundingClientRect?.();
  if (!box) return;
  const padding = 8;
  const gap = 4;
  const panelRect = node.getBoundingClientRect?.() || { width: node.offsetWidth || 326, height: node.offsetHeight || 326 };
  const panelWidth = panelRect.width || 326;
  const panelHeight = panelRect.height || 326;
  const availableBelow = Math.max(0, top + height - (box.bottom + gap) - padding);
  const availableAbove = Math.max(0, box.top - gap - top - padding);
  const above = availableBelow < panelHeight && availableAbove > availableBelow;
  const nextLeft = typeof menuHorizontalLeft === "function"
    ? menuHorizontalLeft(box, panelWidth, { left, width }, padding)
    : Math.max(left + padding, Math.min(box.left, left + width - panelWidth - padding));
  const nextTop = Math.max(
    top + padding,
    Math.min(above ? box.top - gap - panelHeight : box.bottom + gap, top + height - padding - panelHeight)
  );
  if (node.style) {
    node.style.left = `${Math.round(nextLeft)}px`;
    node.style.top = `${Math.round(nextTop)}px`;
  }
  if (node.dataset) node.dataset.direction = above ? "up" : "down";
}

export function openDateTimePicker(trigger) {
  const state = pickerStates.get(trigger);
  if (!state || trigger.disabled || !trigger.isConnected) return null;
  if (activeDateTimePicker?.trigger === trigger) {
    closeDateTimePicker({ restoreFocus: true, revert: false });
    return null;
  }
  if (typeof flushClosingMenus === "function") flushClosingMenus(trigger);
  closeDateTimePicker({ restoreFocus: false, revert: false });
  closePopup(false);

  const isRange = state.mode === "date-range";
  const snapshotMs = state.valueMs;
  const snapshotStartMs = state.startMs;
  const snapshotEndMs = state.endMs;
  const snapshotText = state.inputNode ? state.inputNode.value : "";
  const effectiveMode = isRange ? "date" : state.mode;
  const initialMs = (isRange ? (state.endMs ?? state.startMs) : state.valueMs)
    ?? clampToBounds(Date.now(), state.minMs, state.maxMs, effectiveMode)
    ?? normalizeTimestamp(Date.now(), effectiveMode);
  const initialDate = new Date(initialMs);
  let viewYear = initialDate.getFullYear();
  let viewMonth = initialDate.getMonth();

  const popover = createNode("div", `ui-datetime-popover${isRange ? " ui-datetime-popover--range" : ""}`);
  popover.id = `${trigger.id || "ui-datetime"}-popover`;
  setAttr(popover, "role", "dialog");
  setAttr(popover, "aria-label", isRange ? "选择日期范围" : state.mode === "date" ? "选择日期" : "选择日期与时间");

  const body = createNode("div", "ui-datetime-body");
  let presetRail = null;
  const content = createNode("div", "ui-datetime-content");

  // 日历区：遵循 DESIGN.md 第 55 条（单月面板宽 326px、高 273px，日期格 38×28px 宽大于高，列距 6px > 行距 3px）。
  const calendar = createNode("div", "ui-datetime-calendar");
  const calHead = createNode("div", "ui-datetime-cal-head");
  const prevBtn = createNode("button", "ui-datetime-nav-btn");
  prevBtn.type = "button";
  setAttr(prevBtn, "aria-label", "上个月");
  prevBtn.append(icon("chevronLeft"));
  prevBtn.onclick = () => {
    viewMonth -= 1;
    if (viewMonth < 0) { viewMonth = 11; viewYear -= 1; }
    sync();
  };

  const monthLabel = createNode("span", "ui-datetime-month-label");
  const nextBtn = createNode("button", "ui-datetime-nav-btn");
  nextBtn.type = "button";
  setAttr(nextBtn, "aria-label", "下个月");
  nextBtn.append(icon("chevronRight"));
  nextBtn.onclick = () => {
    viewMonth += 1;
    if (viewMonth > 11) { viewMonth = 0; viewYear += 1; }
    sync();
  };
  calHead.append(prevBtn, monthLabel, nextBtn);

  const weekdays = createNode("div", "ui-datetime-weekdays");
  for (const label of ["一", "二", "三", "四", "五", "六", "日"]) {
    weekdays.append(createNode("span", "", label));
  }
  const daysGrid = createNode("div", "ui-datetime-days");
  setAttr(daysGrid, "role", "grid");
  calendar.append(calHead, weekdays, daysGrid);
  content.append(calendar);

  // 用户要求：时间选择使用公共 Select 组件（禁用原生 <select>），与“确定”按钮同一底栏且严格限定在日历列宽内，
  // 时间左对齐、确定按钮固定右侧，全部 32px 等高，不展示冗长格式/时区/范围文案。
  let hourSelect = null;
  let minSelect = null;
  let confirmBtn = null;
  let clearRangeBtn = null;
  let rangeSummaryNode = null;
  if (state.mode === "datetime") {
    const footer = createNode("div", "ui-datetime-footer");
    const timeGroup = createNode("div", "ui-datetime-time-group");
    const timeLabel = createNode("span", "ui-datetime-time-label");
    timeLabel.append(icon("clock"), createNode("span", "", "时间"));

    const selectsWrap = createNode("div", "ui-datetime-time-selects");
    hourSelect = selectControl(
      `${popover.id}-hour`,
      "选择小时",
      [],
      "0",
      "select-trigger--sm ui-datetime-time-select"
    );
    hourSelect.popupWidth = 96;
    hourSelect.popupMaxHeight = 224;
    hourSelect.popupClassName = "ui-datetime-select-popup";

    const colon = createNode("span", "ui-datetime-colon", ":");
    setAttr(colon, "aria-hidden", "true");

    minSelect = selectControl(
      `${popover.id}-minute`,
      "选择分钟",
      [],
      "0",
      "select-trigger--sm ui-datetime-time-select"
    );
    minSelect.popupWidth = 96;
    minSelect.popupMaxHeight = 224;
    minSelect.popupClassName = "ui-datetime-select-popup";

    const onHourChange = () => {
      const current = new Date(currentSelectedMs());
      const nextHour = Number(hourSelect.value);
      if (!Number.isInteger(nextHour)) return;
      commitMs(new Date(current.getFullYear(), current.getMonth(), current.getDate(), nextHour, current.getMinutes(), 0, 0).getTime());
    };
    const onMinChange = () => {
      const current = new Date(currentSelectedMs());
      const nextMinute = Number(minSelect.value);
      if (!Number.isInteger(nextMinute)) return;
      commitMs(new Date(current.getFullYear(), current.getMonth(), current.getDate(), current.getHours(), nextMinute, 0, 0).getTime());
    };
    if (typeof hourSelect.addEventListener === "function") hourSelect.addEventListener("change", onHourChange);
    else hourSelect.onchange = onHourChange;
    if (typeof minSelect.addEventListener === "function") minSelect.addEventListener("change", onMinChange);
    else minSelect.onchange = onMinChange;

    selectsWrap.append(hourSelect, colon, minSelect);
    timeGroup.append(timeLabel, selectsWrap);

    confirmBtn = createButton({
      label: "确定",
      accessibleLabel: "确定选择的时间",
      variant: "primary",
      size: "sm",
      className: "ui-datetime-confirm",
      onClick: () => closeDateTimePicker({ restoreFocus: true, revert: false }),
    });
    footer.append(timeGroup, confirmBtn);
    content.append(footer);
  } else if (isRange) {
    const footer = createNode("div", "ui-datetime-footer ui-datetime-range-footer");
    rangeSummaryNode = createNode("span", "ui-datetime-range-summary", formatRangeDisplay(state.startMs, state.endMs, state.placeholder));
    const rangeActions = createNode("div", "ui-datetime-range-actions");
    clearRangeBtn = createButton({
      label: "清空",
      accessibleLabel: "清空日期范围",
      variant: "secondary",
      size: "sm",
      onClick: () => commitRange(null, null),
    });
    confirmBtn = createButton({
      label: "确定",
      accessibleLabel: "确定选择的日期范围",
      variant: "primary",
      size: "sm",
      className: "ui-datetime-confirm",
      onClick: () => closeDateTimePicker({ restoreFocus: true, revert: false }),
    });
    rangeActions.append(clearRangeBtn, confirmBtn);
    footer.append(rangeSummaryNode, rangeActions);
    content.append(footer);
  }

  body.append(content);
  popover.append(body);

  function currentSelectedMs() {
    return (isRange ? (state.endMs ?? state.startMs) : state.valueMs) ?? initialMs;
  }

  function commitRange(nextStartMs, nextEndMs, { focusDayKey = "", syncViewToValue = false } = {}) {
    const normalizedStart = nextStartMs == null ? null : clampToBounds(nextStartMs, state.minMs, state.maxMs, "date");
    const normalizedEnd = nextEndMs == null ? null : clampToBounds(nextEndMs, state.minMs, state.maxMs, "date");
    const changed = state.startMs !== normalizedStart || state.endMs !== normalizedEnd;
    state.startMs = normalizedStart;
    state.endMs = normalizedEnd;
    if (syncViewToValue && (normalizedEnd != null || normalizedStart != null)) {
      const anchorDate = new Date(normalizedEnd ?? normalizedStart);
      viewYear = anchorDate.getFullYear();
      viewMonth = anchorDate.getMonth();
    }
    syncTriggerDisplay(trigger, state);
    if (changed) dispatchValueChange(trigger, state);
    sync(focusDayKey);
  }

  function commitMs(nextMs, { closeAfter = false, focusDayKey = "" } = {}) {
    const clamped = clampToBounds(nextMs, state.minMs, state.maxMs, state.mode);
    if (clamped == null) return;
    const changed = state.valueMs !== clamped;
    state.valueMs = clamped;
    const nextDate = new Date(clamped);
    viewYear = nextDate.getFullYear();
    viewMonth = nextDate.getMonth();
    syncTriggerDisplay(trigger, state);
    if (changed) dispatchValueChange(trigger, state);
    if (closeAfter) {
      closeDateTimePicker({ restoreFocus: true, revert: false });
    } else {
      sync(focusDayKey);
    }
  }

  function sync(focusDayKey = "", { syncViewToValue = false } = {}) {
    const selectedMs = currentSelectedMs();
    const sel = new Date(selectedMs);
    if (syncViewToValue && (isRange ? (state.startMs != null || state.endMs != null) : state.valueMs != null)) {
      viewYear = sel.getFullYear();
      viewMonth = sel.getMonth();
    }
    const selY = sel.getFullYear();
    const selM = sel.getMonth();
    const selD = sel.getDate();
    const selH = sel.getHours();
    const selMin = sel.getMinutes();
    const now = new Date();

    // 用户要求：快捷按钮放在日历左侧，不显示“快捷选择”标题；无预设时自动隐藏左侧栏。
    if (state.presets.length > 0) {
      if (!presetRail) {
        presetRail = createNode("div", "ui-datetime-presets");
        if (typeof body.insertBefore === "function") body.insertBefore(presetRail, content);
        else body.children?.unshift?.(presetRail);
      }
      presetRail.replaceChildren();
      for (const preset of state.presets) {
        if (isRange) {
          const range = resolvePresetRange(preset);
          const item = createNode("button", "ui-datetime-preset", preset.label);
          item.type = "button";
          const startOut = range.startMs != null && ((Number.isFinite(state.minMs) && range.startMs < state.minMs) || (Number.isFinite(state.maxMs) && range.startMs > state.maxMs));
          const endOut = range.endMs != null && ((Number.isFinite(state.minMs) && range.endMs < state.minMs) || (Number.isFinite(state.maxMs) && range.endMs > state.maxMs));
          item.disabled = Boolean(startOut || endOut);
          item.title = `${preset.label}（${formatRangeDisplay(range.startMs, range.endMs, state.placeholder)}）`;
          item.onclick = () => {
            if (item.disabled) return;
            commitRange(range.startMs, range.endMs, { syncViewToValue: true });
          };
          presetRail.append(item);
        } else {
          const targetMs = resolvePresetMs(preset, state.mode);
          const outOfBounds = targetMs == null
            || (Number.isFinite(state.minMs) && targetMs < state.minMs)
            || (Number.isFinite(state.maxMs) && targetMs > state.maxMs);
          const item = createNode("button", "ui-datetime-preset", preset.label);
          item.type = "button";
          item.disabled = outOfBounds;
          if (targetMs != null) item.title = `${preset.label}（${formatDisplayValue(targetMs, state.mode)}）`;
          item.onclick = () => {
            if (item.disabled || targetMs == null) return;
            commitMs(targetMs, { closeAfter: state.mode === "date" });
          };
          presetRail.append(item);
        }
      }
    } else if (presetRail) {
      presetRail.remove?.();
      presetRail = null;
    }

    monthLabel.textContent = `${viewYear} 年 ${viewMonth + 1} 月`;
    daysGrid.replaceChildren();

    const firstOfMonth = new Date(viewYear, viewMonth, 1);
    const startOffset = (firstOfMonth.getDay() + 6) % 7;
    const gridStart = new Date(viewYear, viewMonth, 1 - startOffset);
    let focusTarget = null;

    for (let index = 0; index < 42; index += 1) {
      const cellDate = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + index);
      const cy = cellDate.getFullYear();
      const cm = cellDate.getMonth();
      const cd = cellDate.getDate();
      const dayMs = new Date(cy, cm, cd, 0, 0, 0, 0).getTime();
      const dayKey = `${cy}-${pad2(cm + 1)}-${pad2(cd)}`;
      const outside = cm !== viewMonth;
      const isToday = cy === now.getFullYear() && cm === now.getMonth() && cd === now.getDate();
      const isSelected = isRange
        ? (state.startMs != null && dayMs === state.startMs) || (state.endMs != null && dayMs === state.endMs)
        : state.valueMs != null && cy === selY && cm === selM && cd === selD;
      const isInRange = isRange && state.startMs != null && state.endMs != null && dayMs > state.startMs && dayMs < state.endMs;
      const allowed = isDayAllowed(cy, cm, cd, state.minMs, state.maxMs);

      const classes = ["ui-datetime-day"];
      if (outside) classes.push("is-outside");
      if (isToday) classes.push("is-today");
      if (isInRange) classes.push("is-in-range");
      if (isSelected) classes.push("is-selected");
      const dayBtn = createNode("button", classes.join(" "), String(cd));
      dayBtn.type = "button";
      dayBtn.disabled = !allowed;
      if (dayBtn.dataset) dayBtn.dataset.date = dayKey;
      setAttr(dayBtn, "aria-label", `${cy}年${cm + 1}月${cd}日`);
      setAttr(dayBtn, "aria-pressed", isSelected ? "true" : "false");
      dayBtn.onclick = () => {
        if (dayBtn.disabled) return;
        if (isRange) {
          if (state.startMs == null || state.endMs != null) {
            commitRange(dayMs, null, { focusDayKey: dayKey });
          } else if (dayMs < state.startMs) {
            commitRange(dayMs, state.startMs, { focusDayKey: dayKey });
          } else {
            commitRange(state.startMs, dayMs, { focusDayKey: dayKey });
          }
          return;
        }
        const candidate = new Date(cy, cm, cd, state.mode === "date" ? 0 : selH, state.mode === "date" ? 0 : selMin, 0, 0).getTime();
        commitMs(candidate, { closeAfter: state.mode === "date" });
      };
      dayBtn.onkeydown = event => {
        if (event.isComposing) return;
        const deltaMap = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
        let nextDate = null;
        if (Object.hasOwn(deltaMap, event.key)) {
          nextDate = new Date(cy, cm, cd + deltaMap[event.key]);
        } else if (event.key === "PageUp") {
          nextDate = new Date(cy, cm - 1, cd);
        } else if (event.key === "PageDown") {
          nextDate = new Date(cy, cm + 1, cd);
        } else if (event.key === "Home") {
          nextDate = new Date(cy, cm, cd - ((cellDate.getDay() + 6) % 7));
        } else if (event.key === "End") {
          nextDate = new Date(cy, cm, cd + (6 - ((cellDate.getDay() + 6) % 7)));
        }
        if (!nextDate) return;
        event.preventDefault();
        viewYear = nextDate.getFullYear();
        viewMonth = nextDate.getMonth();
        const nextKey = `${viewYear}-${pad2(viewMonth + 1)}-${pad2(nextDate.getDate())}`;
        sync(nextKey);
      };
      if (focusDayKey && dayKey === focusDayKey && !dayBtn.disabled) focusTarget = dayBtn;
      daysGrid.append(dayBtn);
    }

    if (state.mode === "datetime" && hourSelect && minSelect) {
      const hourOptions = Array.from({ length: 24 }, (_, hour) => ({
        value: String(hour),
        label: `${pad2(hour)} 时`,
        disabled: !isHourAllowed(selY, selM, selD, hour, state.minMs, state.maxMs),
      }));
      const minOptions = Array.from({ length: 60 }, (_, minute) => ({
        value: String(minute),
        label: `${pad2(minute)} 分`,
        disabled: !isMinuteAllowed(selY, selM, selD, selH, minute, state.minMs, state.maxMs),
      }));
      setSelectOptions(hourSelect, hourOptions, String(selH));
      setSelectOptions(minSelect, minOptions, String(selMin));
    }

    if (isRange && rangeSummaryNode) {
      const summary = formatRangeDisplay(state.startMs, state.endMs, state.placeholder);
      rangeSummaryNode.textContent = summary;
      rangeSummaryNode.title = summary;
      if (clearRangeBtn) clearRangeBtn.disabled = state.startMs == null && state.endMs == null;
    }

    if (focusTarget) focusTarget.focus?.({ preventScroll: true });
    fitDateTimePicker();
  }

  const popupHost = trigger.closest?.("dialog,[data-popup-host]") || document.body;
  if (typeof popover.showPopover === "function") setAttr(popover, "popover", "manual");
  popupHost.append(popover);
  if (popover.hasAttribute?.("popover")) popover.showPopover();

  syncExpandedState(trigger, state, true, popover.id);

  const onViewportChange = () => fitDateTimePicker();
  const onStandaloneKeyDown = event => {
    if (event.defaultPrevented || event.isComposing || activeDateTimePicker?.node !== popover) return;
    if (event.key !== "Escape") return;
    if (isDateTimeOwnedPopup(activePopup)) return;
    event.preventDefault();
    event.stopPropagation();
    closeDateTimePicker({ restoreFocus: true, revert: true });
  };
  const onStandalonePointerDown = event => {
    if (activeDateTimePicker?.node !== popover) return;
    const target = event.target;
    if (popover.contains?.(target) || trigger.contains?.(target)) return;
    if (isDateTimeOwnedPopup(activePopup) && activePopup.node?.contains?.(target)) return;
    closeDateTimePicker({ restoreFocus: false, revert: false });
  };

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("keydown", onStandaloneKeyDown);
    document.addEventListener("pointerdown", onStandalonePointerDown);
  }

  activeDateTimePicker = {
    node: popover,
    trigger,
    snapshotMs,
    snapshotStartMs,
    snapshotEndMs,
    snapshotText,
    hourSelect,
    minSelect,
    confirmBtn,
    clearRangeBtn,
    sync,
    cleanup() {
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("resize", onViewportChange);
        window.removeEventListener("scroll", onViewportChange, true);
      }
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("keydown", onStandaloneKeyDown);
        document.removeEventListener("pointerdown", onStandalonePointerDown);
      }
    },
  };

  sync();
  const initialFocus = daysGrid.querySelector?.("button.is-selected:not(:disabled),button:not(.is-outside):not(:disabled)");
  initialFocus?.focus?.({ preventScroll: true });
  return popover;
}

/**
 * 创建符合 DESIGN.md 与 Elves 规范的统一日期时间选择器触发器。
 * 支持两种触发方式（默认 "icon"）：
 * - "icon"：左侧文本输入框可直接修改时间，仅点击右侧日历图标按钮打开浮层；
 * - "trigger"：点击触发器任意位置打开浮层。
 * 兼容 .value / .valueMs / .min / .max / .disabled / .focus() 与 change 事件。
 */
export function createDateTimePicker({
  id = "",
  label = "选择日期时间",
  ariaLabel,
  accessibleLabel,
  title,
  mode = "datetime",
  triggerMode = "icon",
  size = "md",
  compact = false,
  value = "",
  startValue = null,
  endValue = null,
  min = null,
  max = null,
  placeholder = "",
  presets = [],
  disabled = false,
  invalid = false,
  className = "",
  onChange = null,
  onRangeChange = null,
} = {}) {
  const safeMode = normalizeMode(mode);
  // 日期范围模式以整块触发器展示区间摘要，固定使用 trigger 模式展开范围浮层。
  const safeTriggerMode = safeMode === "date-range" ? "trigger" : normalizeTriggerMode(triggerMode);
  const safeSize = normalizeSize(size);
  const resolvedAria = ariaLabel ?? accessibleLabel ?? label;
  const resolvedPlaceholder = placeholder || (safeMode === "date-range" ? "全部时间" : safeMode === "date" ? "YYYY-MM-DD" : "YYYY-MM-DD HH:mm");
  const classes = mergeClassList("", [
    "ui-datetime-trigger",
    `ui-datetime-trigger--${safeSize}`,
    `ui-datetime-trigger--mode-${safeTriggerMode}`,
    ...(compact ? ["ui-datetime-trigger--compact"] : []),
    ...(className ? [className] : []),
  ]);

  let trigger = null;
  let valueNode = null;
  let inputNode = null;
  let iconButton = null;

  const handleToggle = event => {
    event?.stopPropagation?.();
    if (trigger?.disabled) return;
    openDateTimePicker(trigger);
  };

  const boundMode = safeMode === "date-range" ? "date" : safeMode;
  const state = {
    mode: safeMode,
    triggerMode: safeTriggerMode,
    size: safeSize,
    compact: Boolean(compact),
    accessibleLabel: resolvedAria,
    title,
    placeholder: resolvedPlaceholder,
    valueNode: null,
    inputNode: null,
    iconButton: null,
    valueMs: parseDateTimeMs(value, boundMode),
    startMs: parseDateTimeMs(startValue, "date"),
    endMs: parseDateTimeMs(endValue, "date"),
    minMs: parseDateTimeMs(min, boundMode),
    maxMs: parseDateTimeMs(max, boundMode),
    presets: Array.isArray(presets) ? presets : [],
    disabled: Boolean(disabled),
    onChange,
    onRangeChange,
  };

  if (safeTriggerMode === "icon") {
    // 用户要求默认采用 icon 触发模式：左侧支持直接键入修改时间，仅点击右侧图标按钮打开浮层。
    trigger = createNode("div", classes);
    if (id) trigger.id = id;
    if (trigger.dataset) trigger.dataset.triggerMode = "icon";

    inputNode = createNode("input", "ui-datetime-input");
    inputNode.type = "text";
    inputNode.placeholder = resolvedPlaceholder;
    inputNode.autocomplete = "off";
    inputNode.spellcheck = false;
    setAttr(inputNode, "aria-label", resolvedAria);

    const iconAria = `打开${resolvedAria}选择器`;
    if (typeof button === "function") {
      iconButton = button("", iconAria, handleToggle, "ui-datetime-icon-btn");
    } else {
      iconButton = createNode("button", "ui-datetime-icon-btn");
      iconButton.type = "button";
      setAttr(iconButton, "aria-label", iconAria);
      if (typeof iconButton.addEventListener === "function") iconButton.addEventListener("click", handleToggle);
      else iconButton.onclick = handleToggle;
    }
    setAttr(iconButton, "aria-haspopup", "dialog");
    setAttr(iconButton, "aria-expanded", "false");
    const glyph = icon("calendar");
    glyph.className = mergeClassList(glyph.className || "ui-icon", ["ui-datetime-icon"]);
    iconButton.append(glyph);

    const applyDirectText = ({ normalizeOnValid = false } = {}) => {
      if (state.disabled) return;
      const raw = String(inputNode.value ?? "").trim();
      const parsed = raw ? parseDateTimeMs(raw, safeMode) : null;
      const changed = state.valueMs !== parsed;
      state.valueMs = parsed;
      syncTriggerDisplay(trigger, state, { preserveInputText: !(normalizeOnValid && parsed != null) });
      if (activeDateTimePicker?.trigger === trigger && parsed != null) {
        activeDateTimePicker.sync("", { syncViewToValue: true });
      }
      if (changed) dispatchValueChange(trigger, state);
    };

    // 显式维护 data-input-focused 状态（不依赖 :has()），兼容旧版 Android WebView；
    // 使指针态下仅文本输入区获焦时点亮整框 1px 内描边，图标按钮持焦/Esc 回焦不滞留蓝框。
    const syncInputFocused = focused => {
      if (!trigger.dataset) return;
      if (focused) trigger.dataset.inputFocused = "true";
      else delete trigger.dataset.inputFocused;
    };
    const onFocus = () => syncInputFocused(true);
    const onInput = () => applyDirectText({ normalizeOnValid: false });
    const onBlur = () => {
      syncInputFocused(false);
      applyDirectText({ normalizeOnValid: true });
    };
    const onIconFocus = () => syncInputFocused(false);
    const onInputKeyDown = event => {
      if (state.disabled || event.isComposing) return;
      if (event.key === "Enter") {
        applyDirectText({ normalizeOnValid: true });
      } else if (event.altKey && event.key === "ArrowDown") {
        event.preventDefault();
        if (activeDateTimePicker?.trigger !== trigger) openDateTimePicker(trigger);
      }
    };
    if (typeof inputNode.addEventListener === "function") {
      inputNode.addEventListener("focus", onFocus);
      inputNode.addEventListener("input", onInput);
      inputNode.addEventListener("blur", onBlur);
      inputNode.addEventListener("keydown", onInputKeyDown);
    } else {
      inputNode.onfocus = onFocus;
      inputNode.oninput = onInput;
      inputNode.onblur = onBlur;
      inputNode.onkeydown = onInputKeyDown;
    }
    if (typeof iconButton.addEventListener === "function") {
      iconButton.addEventListener("focus", onIconFocus);
    } else {
      iconButton.onfocus = onIconFocus;
    }

    iconButton.onkeydown = event => {
      if (state.disabled || event.isComposing) return;
      if (["ArrowDown", "ArrowUp"].includes(event.key)) {
        event.preventDefault();
        if (activeDateTimePicker?.trigger !== trigger) openDateTimePicker(trigger);
      }
    };

    trigger.append(inputNode, iconButton);
    trigger.focus = options => inputNode.focus?.(options);
    state.inputNode = inputNode;
    state.iconButton = iconButton;
  } else {
    if (typeof button === "function") {
      trigger = button("", resolvedAria, handleToggle, classes);
    } else {
      trigger = createNode("button", classes);
      trigger.type = "button";
      setAttr(trigger, "aria-label", resolvedAria);
      if (typeof trigger.addEventListener === "function") trigger.addEventListener("click", handleToggle);
      else trigger.onclick = handleToggle;
    }
    if (id) trigger.id = id;
    if (trigger.dataset) trigger.dataset.triggerMode = "trigger";
    setAttr(trigger, "aria-haspopup", "dialog");
    valueNode = createNode("span", "ui-datetime-value");
    const glyph = icon("calendar");
    glyph.className = mergeClassList(glyph.className || "ui-icon", ["ui-datetime-icon"]);
    trigger.append(valueNode, glyph);
    trigger.onkeydown = event => {
      if (trigger.disabled || event.isComposing) return;
      if (["ArrowDown", "ArrowUp"].includes(event.key)) {
        event.preventDefault();
        if (activeDateTimePicker?.trigger !== trigger) openDateTimePicker(trigger);
      }
    };
    state.valueNode = valueNode;
  }

  setAttr(trigger, "aria-expanded", "false");
  if (invalid) setDateTimeInvalid(trigger, true);
  pickerStates.set(trigger, state);

  const descriptors = {
    value: {
      configurable: true,
      enumerable: true,
      get() { return formatInputValue(state.valueMs, state.mode); },
      set(next) { setDateTimeValue(trigger, next); },
    },
    valueMs: {
      configurable: true,
      enumerable: true,
      get() { return state.valueMs || 0; },
      set(next) { setDateTimeValue(trigger, next); },
    },
    startMs: {
      configurable: true,
      enumerable: true,
      get() { return state.startMs; },
      set(next) { setDateTimeRange(trigger, { start: next, end: state.endMs }); },
    },
    endMs: {
      configurable: true,
      enumerable: true,
      get() { return state.endMs; },
      set(next) { setDateTimeRange(trigger, { start: state.startMs, end: next }); },
    },
    min: {
      configurable: true,
      enumerable: true,
      get() { return formatInputValue(state.minMs, state.mode); },
      set(next) { setDateTimeBounds(trigger, { min: next }); },
    },
    max: {
      configurable: true,
      enumerable: true,
      get() { return formatInputValue(state.maxMs, state.mode); },
      set(next) { setDateTimeBounds(trigger, { max: next }); },
    },
    minMs: {
      configurable: true,
      enumerable: true,
      get() { return state.minMs; },
    },
    maxMs: {
      configurable: true,
      enumerable: true,
      get() { return state.maxMs; },
    },
    triggerMode: {
      configurable: true,
      enumerable: true,
      get() { return state.triggerMode; },
    },
    inputElement: {
      configurable: true,
      enumerable: true,
      get() { return state.inputNode; },
    },
    iconButton: {
      configurable: true,
      enumerable: true,
      get() { return state.iconButton; },
    },
  };

  if (safeTriggerMode === "icon") {
    descriptors.disabled = {
      configurable: true,
      enumerable: true,
      get() { return state.disabled; },
      set(next) {
        const flag = Boolean(next);
        state.disabled = flag;
        inputNode.disabled = flag;
        iconButton.disabled = flag;
        if (trigger.dataset) {
          trigger.dataset.disabled = flag ? "true" : "false";
          if (flag) delete trigger.dataset.inputFocused;
        }
        setAttr(trigger, "aria-disabled", flag ? "true" : "false");
        if (flag && activeDateTimePicker?.trigger === trigger) closeDateTimePicker();
      },
    };
  }

  Object.defineProperties(trigger, descriptors);

  trigger.disabled = Boolean(disabled);
  if (invalid) setDateTimeInvalid(trigger, true);
  syncTriggerDisplay(trigger, state);
  return trigger;
}
