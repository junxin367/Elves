// 设置页：外观、字体、颜色选择器、通知与缓存状态等设置分类。

import { exportAndroidDiagnostics, sendAndroidDiagnostics } from "../../diagnostics.js";
import { mountInstancePermissions } from "../../permissions.js";
import {
  getAndroidAppInfo,
  getAndroidNotificationSettings,
  isAndroidContainer,
  openAndroidNotificationSystemSettings,
  requestAndroidNotificationPermission,
  subscribeAndroidNotificationSettings,
} from "../../platform.js";
import { getPwaCacheState, retryPwaCache } from "../../pwa.js";
import { createButton } from "../../ui/button.js";
import { confirmAction } from "../../ui/dialog.js";
import { $, button, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { applyUnitInput, createTextInput } from "../../ui/input.js";
import { MOTION_EXIT_FALLBACK_MS, prefersReducedMotion, waitForMotionEnd } from "../../ui/motion.js";
import { notice } from "../../ui/notice.js";
import { activePopup, closePopup, fitPopup, setActivePopup } from "../../ui/popup.js";
import { selectControl, setSelectOptions, setSelectValue } from "../../ui/select.js";
import { createSegmented } from "../../ui/segmented.js";
import { createSwitch, setSwitchState } from "../../ui/switch.js";
import { dismissPinnedRichTooltip } from "../../ui/tooltip.js";
import { closeComposerMenus, loadSidebar, renderSidebar, saveSharedSettings, updateComposer } from "../../core/actions.js";
import { readMainSessionState } from "../../core/pane-registry.js";
import { getConnected, session } from "../../core/state.js";
import { api } from "../api.js";
import { applyAppearance, mountAutomaticThemeLightSetting, setAppearanceThemeMode, syncRemoteBackground } from "./apply.js";
import {
  appearance,
  appearanceButtonColor,
  appearanceContrastMax,
  appearanceContrastMin,
  appearanceThemeColors,
  backgroundOpacityMax,
  backgroundOpacityMin,
  clearPendingThemeOverrides,
  conversationWidthMax,
  conversationWidthMin,
  currentFileReadingFontSize,
  defaultAppearance,
  deleteRemoteBackground,
  fileReadingFontDefault,
  fileReadingFontMax,
  fileReadingFontMin,
  fontSizeMax,
  listAppearanceThemes,
  liveThreadCacheDefault,
  liveThreadCacheMax,
  liveThreadCacheMin,
  projectThreadLimits,
  readRemoteBackgroundFile,
  recordAppearanceColorOverride,
  remoteBackground,
  remoteBackgroundBusy,
  remoteBackgroundError,
  remoteBackgroundOperation,
  selectAppearanceThemePreset,
  setAppearance,
  setRemoteBackground,
  setRemoteBackgroundBusy,
  setRemoteBackgroundError,
  setRemoteBackgroundOperation,
  setSyncAppearanceThemeControls,
  syncAppearanceThemeControls,
  validFontFamily,
  writeRemoteBackground,
} from "./theme.js";
import { pruneLiveThreadStores } from "../conversation/live-store.js";
import {
  formatSendShortcutLabels,
  isMacShortcutPlatform,
  normalizeSendShortcut,
  normalizeSessionSendMode,
} from "../composer/composer-rules.js";
import { rememberInstancePermissionCatalog } from "../composer/options-state.js";
import { privateInputScope } from "../session/capabilities.js";
import { renderSessionInstances } from "../session/instance-catalog.js";
import { availableSessionInstances, installedSessionInstances } from "../session/instances.js";
import { mountRemoteSettings } from "../settings/remote-settings.js";
import { mountConversationNaming } from "../settings/conversation-naming.js";
import { mountMcpSettings } from "../settings/mcp-settings.js";
import { mountSkillsSettings } from "../settings/skills-settings.js";
import { settingsEnvironments, settingsPageCache } from "../settings/instance-settings-cache.js";
import {
  instanceSettingPages,
  mountInstanceSettingsPage,
  mountShortcuts,
  readRememberedSettingsInstance,
  settingsNavigation,
} from "../settings/instance-settings.js";
import { sessionMenu } from "../shell-state.js";
import { projectVisibleThreadCounts } from "../sidebar/list-state.js";
import { sharedSettingsState, sharedSettingsWritable, subscribeSharedSettings } from "../settings/shared-state.js";

function renderPwaCacheState() {
  const root = $("#appearance-cache-state");
  if (!root) return;
  const state = getPwaCacheState();
  root.hidden = state.status === "ready" || state.status === "unsupported";
  if (root.hidden) {
    root.replaceChildren();
    return;
  }
  // 用户要求离线缓存提示独立置于常规页卡片外底部，长文案弹性换行且绝不挤压右侧重试按钮。
  root.replaceChildren(element("span", "appearance-cache-message", state.message));
  if (state.retryable)
    root.append(
      createButton({
        label: "重试",
        accessibleLabel: "重新检查离线页面缓存",
        variant: "secondary",
        size: "sm",
        onClick: async () => {
          try {
            await retryPwaCache();
          } catch (error) {
            notice(error.message || "缓存检查失败，请稍后重试。", true);
          }
        },
      }),
    );
}
// 离线缓存状态变化时刷新设置页中的缓存说明。
export function installPwaCacheStateListener() {
  window.addEventListener("elves-pwa-state", () => renderPwaCacheState());
}
const appearanceFontFamilies = [
  "Arial",
  "Arial Black",
  "Bahnschrift",
  "Calibri",
  "Cambria",
  "Cambria Math",
  "Candara",
  "Cascadia Code",
  "Cascadia Mono",
  "Comic Sans MS",
  "Consolas",
  "Constantia",
  "Corbel",
  "Courier New",
  "Fira Code",
  "Georgia",
  "Helvetica",
  "Helvetica Neue",
  "Inter",
  "JetBrains Mono",
  "Liberation Mono",
  "Menlo",
  "Microsoft JhengHei",
  "Microsoft YaHei",
  "Monaco",
  "Noto Sans",
  "Noto Sans SC",
  "Noto Serif SC",
  "PingFang SC",
  "Segoe UI",
  "SF Mono",
  "SimHei",
  "SimSun",
  "Source Code Pro",
  "Tahoma",
  "Times New Roman",
  "Trebuchet MS",
  "Verdana",
];
function appearanceFontOptions(current = "") {
  // 用户要求字体使用 Codex 风格 Select；在当前设备检测常用字体，不请求本地字体权限，也保留已保存的自定义字体。
  const sample = "AaBbWw0123456789汉字",
    bases = ["monospace", "sans-serif", "serif"];
  let fonts = appearanceFontFamilies;
  try {
    const canvas = document.createElement("canvas").getContext("2d");
    if (canvas) {
      const measure = family => {
        canvas.font = `16px ${family}`;
        return canvas.measureText(sample).width;
      };
      const widths = bases.map(measure);
      fonts = fonts.filter(family =>
        bases.some((base, index) => Math.abs(measure(`${JSON.stringify(family)},${base}`) - widths[index]) > 0.01),
      );
    }
  } catch {}
  if (current && validFontFamily(current) && !fonts.includes(current)) fonts = [...fonts, current];
  return [
    { value: "", label: "系统" },
    ...[...fonts].sort((left, right) => left.localeCompare(right)).map(family => ({ value: family, label: family })),
  ];
}

function installSettingsSelectWidths(host) {
  const measure = document.createElement("canvas").getContext("2d");
  if (!measure) return () => {};
  // DESIGN.md：默认 120px；指定宽度由调用方通过类名覆盖，其他 Select 按最长选项选择标准档。
  const sizes = [80, 100, 120, 160, 200, 240];
  let cache = new WeakMap();
  let frame = null;
  const update = () => {
    frame = null;
    for (const control of host.querySelectorAll(".select-trigger")) {
      const label = control.querySelector(".select-label"),
        options = control.selectOptions;
      if (!label || !options?.length) continue;
      const style = getComputedStyle(control),
        font = getComputedStyle(label);
      const size = value => parseFloat(value) || 0;
      const textFont = `${font.fontStyle} ${font.fontWeight} ${font.fontSize} ${font.fontFamily}`;
      const icons = [...control.children].filter(child => child.classList.contains("ui-icon"));
      const arrowWidth = icons.length ? size(getComputedStyle(icons.at(-1)).width) : 0;
      const gap = size(style.columnGap);
      const frameWidth =
        size(style.paddingInlineStart) +
        size(style.paddingInlineEnd) +
        size(style.borderInlineStartWidth) +
        size(style.borderInlineEndWidth);
      const brandWidth = control.renderSelectValue && icons.length > 1 ? size(getComputedStyle(icons[0]).width) : size(font.fontSize);
      const signature = [textFont, arrowWidth, brandWidth, gap, frameWidth].join("|");
      const previous = cache.get(control);
      if (previous?.options === options && previous.signature === signature) continue;
      cache.set(control, { options, signature });
      measure.font = textFont;
      const required = options.reduce((maximum, option) => {
        const brand = (icons.length > 1 && control.renderSelectValue) || ["codex", "claude", "antigravity"].includes(option.icon);
        return Math.max(
          maximum,
          frameWidth + measure.measureText(option.label || "").width + (arrowWidth ? arrowWidth + gap : 0) + (brand ? brandWidth + gap : 0),
        );
      }, 0);
      const next = sizes.find(width => width >= 120 && width >= required) ?? sizes.at(-1);
      control.style.setProperty("--settings-select-width", `${next}px`);
    }
    if (activePopup?.trigger && host.contains(activePopup.trigger)) fitPopup();
  };
  const schedule = () => {
    if (frame === null) frame = requestAnimationFrame(update);
  };
  const fontsChanged = () => {
    cache = new WeakMap();
    schedule();
  };
  const observer = new MutationObserver(schedule);
  observer.observe(host, { childList: true, subtree: true });
  window.addEventListener("resize", schedule);
  document.fonts?.addEventListener("loadingdone", fontsChanged);
  update();
  return () => {
    observer.disconnect();
    window.removeEventListener("resize", schedule);
    document.fonts?.removeEventListener("loadingdone", fontsChanged);
    if (frame !== null) cancelAnimationFrame(frame);
  };
}

function appearanceInputFeedback(input, host, message) {
  // 遵循 DESIGN.md 第 31.1 / 52 条：校验错误显示在字段附近且不得撑高行高或挤压相邻控件；
  // 已有副标题的行出错时原位替换副标题文案（恢复合法时还原），无副标题行在 .appearance-field-copy--compact 36px 槽内展示精炼错误。
  const existingSub = [...(host?.children || [])].find(
    child => child.tagName?.toLowerCase() === "small" && !child.classList?.contains("settings-input-error"),
  );
  if (existingSub) {
    const defaultText = existingSub.textContent || "";
    existingSub.setAttribute("aria-live", "polite");
    if (!existingSub.id) existingSub.id = `${input.id}-hint`;
    const describedBy = (input.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
    if (!describedBy.includes(existingSub.id)) {
      input.setAttribute("aria-describedby", [...describedBy, existingSub.id].join(" "));
    }
    return invalid => {
      existingSub.classList.toggle("is-error", Boolean(invalid));
      existingSub.textContent = invalid ? message : defaultText;
    };
  }
  const hint = element("small", "settings-input-error");
  hint.id = `${input.id}-error`;
  hint.hidden = true;
  hint.setAttribute("aria-live", "polite");
  input.setAttribute("aria-describedby", [input.getAttribute("aria-describedby"), hint.id].filter(Boolean).join(" "));
  host.append(hint);
  return invalid => {
    hint.hidden = !invalid;
    hint.textContent = invalid ? message : "";
  };
}

// 用户要求恢复之前的预设颜色，保留原有 12 个值，放在取色器的色相条下方。
const appearanceColorPresets = [
  "#171717",
  "#3f3f46",
  "#71717a",
  "#d4d4d8",
  "#f4f4f5",
  "#ffffff",
  "#2563eb",
  "#7c3aed",
  "#db2777",
  "#dc2626",
  "#ea580c",
  "#16a34a",
];
function bindAppearanceColorValue(input, getColor, onChange, showError = () => {}) {
  // 用户要求 HEX 可直接修改、只有色块打开取色器；不保存输入到一半或非法的颜色，失焦时恢复实际色值。
  input.setAttribute("data-appearance-escape", "restore");
  const validate = invalid => {
    input.setAttribute("aria-invalid", String(invalid));
    showError(invalid);
  };
  const reset = () => {
    input.value = getColor().toUpperCase();
    validate(false);
  };
  input.oninput = () => {
    const value = input.value.trim(),
      valid = /^#[0-9a-f]{6}$/i.test(value);
    validate(!valid);
    if (valid) onChange(value.toLowerCase());
  };
  input.onblur = reset;
  input.onkeydown = event => {
    if (!["Enter", "Escape"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") reset();
    if (input.getAttribute("aria-invalid") !== "true") input.blur();
  };
  return () => {
    if (document.activeElement !== input) reset();
  };
}
function bindAppearanceFontSize(input, min, max, getValue, onChange, showError) {
  // 用户要求所有字号统一为数字输入框；保留原滑条/输入框的范围，Enter 或失焦才应用，不能把空值或小数写入设置。
  // 用户要求字号输入超过最大值（32px）时按最大值填入，而不是恢复旧值；低于最小值、空值、小数仍恢复当前设置。
  bindAppearanceNumberValue(input, min, max, getValue, onChange, "px", showError, true);
}
function bindAppearanceNumberValue(input, min, max, getValue, onChange, unit, showError = () => {}, clampToMax = false) {
  // 背景透明度与字号共用数值确认交互，避免空值变成零；输入阶段只标记错误，不改已保存的外观。
  input.setAttribute("data-appearance-escape", "restore");
  input.setAttribute("aria-description", `输入 ${min}～${max}${unit}，按 Enter 或离开输入框应用`);
  // clampToMax 开启时，大于最大值的整数视为有效输入，提交时按最大值写入。
  const valid = () =>
    input.value.trim() !== "" &&
    Number.isInteger(Number(input.value)) &&
    Number(input.value) >= min &&
    (clampToMax || Number(input.value) <= max);
  const validate = invalid => {
    input.setAttribute("aria-invalid", String(invalid));
    showError(invalid);
  };
  const reset = () => {
    input.value = String(getValue());
    validate(false);
  };
  const commit = () => {
    const next = Math.min(max, Number(input.value));
    if (!input.disabled && valid() && next !== getValue()) onChange(next);
    reset();
  };
  input.oninput = () => validate(!valid());
  input.onchange = commit;
  input.onblur = commit;
  input.onkeydown = event => {
    if (!["Enter", "Escape"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") reset();
    else commit();
    input.blur();
  };
  return () => {
    if (input.disabled || document.activeElement !== input) reset();
  };
}
function appearanceHexToHsv(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return null;
  const [r, g, b] = [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16) / 255);
  const high = Math.max(r, g, b),
    low = Math.min(r, g, b),
    delta = high - low;
  const hue = !delta ? 0 : high === r ? ((g - b) / delta) % 6 : high === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  return { h: (hue * 60 + 360) % 360, s: high ? delta / high : 0, v: high };
}
function appearanceHsvToHex({ h, s, v }) {
  const hue = (((h % 360) + 360) % 360) / 60,
    chroma = v * s;
  const part = chroma * (1 - Math.abs((hue % 2) - 1)),
    base = v - chroma;
  const rgb = [
    [chroma, part, 0],
    [part, chroma, 0],
    [0, chroma, part],
    [0, part, chroma],
    [part, 0, chroma],
    [chroma, 0, part],
  ][Math.floor(hue)];
  return (
    "#" +
    rgb
      .map(channel =>
        Math.round((channel + base) * 255)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}
function openAppearanceColorPicker(trigger, label, color, onChange) {
  if (activePopup?.trigger === trigger) {
    closePopup(true);
    return;
  }
  closePopup();
  closeComposerMenus();
  // 用户要求只点击色块触发浮层；连续取色、色相条与预设色共用保存逻辑，HEX 字段可独立编辑。
  const node = element("div", "ui-popup appearance-color-picker");
  node.id = "active-popup";
  node.setAttribute("role", "dialog");
  node.setAttribute("aria-label", `${label}颜色选择`);
  const plane = element("div", "appearance-color-plane"),
    cursor = element("span", "appearance-color-cursor");
  plane.tabIndex = 0;
  plane.setAttribute("role", "slider");
  plane.setAttribute("aria-label", `${label}饱和度与亮度`);
  plane.setAttribute("aria-description", "左右方向键调整饱和度，上下方向键调整亮度，按住 Shift 加快调整");
  plane.setAttribute("aria-valuemin", "0");
  plane.setAttribute("aria-valuemax", "100");
  cursor.setAttribute("aria-hidden", "true");
  plane.append(cursor);
  const hue = element("input", "appearance-color-hue");
  hue.type = "range";
  hue.min = "0";
  hue.max = "360";
  hue.step = "1";
  hue.setAttribute("aria-label", `${label}色相`);
  const hex = createTextInput({
    size: "sm",
    compact: true,
    maxLength: 7,
    spellcheck: false,
    autocomplete: "off",
    ariaLabel: `${label}色值`,
    className: "color-hex",
  });
  const footer = element("div", "appearance-color-footer"),
    swatch = element("span", "appearance-color-dot");
  const presets = element("div", "appearance-color-presets");
  presets.setAttribute("role", "group");
  presets.setAttribute("aria-label", `${label}预设颜色`);
  footer.append(swatch, hex);
  node.append(plane, hue, presets, footer);
  const showHexError = appearanceInputFeedback(hex, node, "请输入 # 加六位十六进制字符。");
  let hsv = appearanceHexToHsv(color),
    currentColor = color.toLowerCase();
  const presetButtons = appearanceColorPresets.map(value => {
    const preset = button(
      "",
      `${label} ${value.toUpperCase()}`,
      () => {
        const next = appearanceHexToHsv(value);
        hsv = { ...next, h: next.s ? next.h : hsv.h };
        commit();
      },
      "appearance-color-preset",
    );
    preset.dataset.color = value;
    preset.style.setProperty("--swatch", value);
    presets.append(preset);
    return preset;
  });
  const render = () => {
    plane.style.setProperty("--color-hue", hsv.h);
    cursor.style.left = `${hsv.s * 100}%`;
    cursor.style.top = `${(1 - hsv.v) * 100}%`;
    cursor.style.background = currentColor;
    swatch.style.background = currentColor;
    plane.setAttribute("aria-valuenow", String(Math.round(hsv.s * 100)));
    plane.setAttribute("aria-valuetext", `饱和度 ${Math.round(hsv.s * 100)}%，亮度 ${Math.round(hsv.v * 100)}%`);
    hue.value = String(hsv.h);
    for (const preset of presetButtons) preset.setAttribute("aria-pressed", String(preset.dataset.color === currentColor));
    if (document.activeElement !== hex) {
      hex.value = currentColor.toUpperCase();
      hex.setAttribute("aria-invalid", "false");
      showHexError(false);
    }
  };
  const commit = () => {
    currentColor = appearanceHsvToHex(hsv);
    onChange(currentColor);
    render();
  };
  const move = event => {
    const bounds = plane.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    hsv.s = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
    hsv.v = 1 - Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height));
    commit();
  };
  plane.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    plane.focus({ preventScroll: true });
    plane.setPointerCapture(event.pointerId);
    move(event);
  };
  plane.onpointermove = event => {
    if (plane.hasPointerCapture(event.pointerId)) move(event);
  };
  plane.onpointerup = event => {
    if (plane.hasPointerCapture(event.pointerId)) {
      move(event);
      plane.releasePointerCapture(event.pointerId);
    }
  };
  plane.onkeydown = event => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const step = event.shiftKey ? 0.1 : 0.01;
    if (["ArrowLeft", "ArrowRight"].includes(event.key))
      hsv.s = Math.max(0, Math.min(1, hsv.s + (event.key === "ArrowRight" ? step : -step)));
    else hsv.v = Math.max(0, Math.min(1, hsv.v + (event.key === "ArrowUp" ? step : -step)));
    commit();
  };
  hue.oninput = () => {
    hsv.h = Number(hue.value);
    commit();
  };
  hex.oninput = () => {
    const value = appearanceHexToHsv(hex.value);
    hex.setAttribute("aria-invalid", String(!value));
    showHexError(!value);
    if (value) {
      hsv = { ...value, h: value.s ? value.h : hsv.h };
      commit();
    }
  };
  trigger.popupWidth = 240;
  trigger.popupMaxHeight = 360;
  trigger.setAttribute("aria-expanded", "true");
  trigger.setAttribute("aria-controls", node.id);
  // 声明 managesAria: true 确保 closePopup 时同步复位 aria-expanded="false" 与移除 aria-controls，避免已关闭色块按钮绕过指针态抑制。
  setActivePopup({
    node,
    trigger,
    managesAria: true,
    syncColor(value) {
      if (value.toLowerCase() !== currentColor) {
        const next = appearanceHexToHsv(value);
        if (next) {
          hsv = { ...next, h: next.s ? next.h : hsv.h };
          currentColor = value.toLowerCase();
        }
      }
      render();
    },
  });
  if (typeof node.showPopover === "function") node.setAttribute("popover", "manual");
  (trigger.closest("dialog,[data-popup-host]") || document.body).append(node);
  render();
  if (node.hasAttribute("popover")) node.showPopover();
  fitPopup();
  plane.focus({ preventScroll: true });
}
export function mountSettingsPage(screen, { onBack, onBeforeBack, fromLogin = false }) {
  closeComposerMenus();
  closePopup();
  sessionMenu?.close();
  const androidContainer = isAndroidContainer();
  let disposed = false,
    stopSelectSizing = () => {};
  const isOpen = () => !disposed && screen.isConnected && !screen.hidden;
  const ownsPopup = () => !!activePopup && screen.contains(activePopup.trigger);
  const find = selector => $(selector, screen);
  const loginMobileMedia = fromLogin ? matchMedia("(max-width: 760px), (hover: none) and (pointer: coarse)") : null;
  const syncLoginLayout = () => {
    screen.dataset.settingsMobile = String(androidContainer || loginMobileMedia.matches);
  };
  if (loginMobileMedia) {
    syncLoginLayout();
    loginMobileMedia.addEventListener("change", syncLoginLayout);
  }
  const onPwaStateChange = () => renderPwaCacheState();
  window.addEventListener("elves-pwa-state", onPwaStateChange);
  screen.setAttribute("aria-labelledby", "appearance-title");
  screen.setAttribute("data-popup-host", "");
  screen.innerHTML = `<div class="appearance-layout">
    <nav class="appearance-nav" aria-label="设置导航">
      <!-- 用户要求手机端保留顶部关闭按钮，不提供返回箭头；桌面端依靠主导航，系统返回仍按既有层级处理。 -->
      <header class="appearance-heading"><h2 id="appearance-title" tabindex="-1">设置</h2><button type="button" class="icon-button appearance-close" title="关闭" aria-label="关闭"></button></header>
      <div class="appearance-nav-groups">
      ${settingsNavigation
        .map(
          group => `<div id="appearance-nav-${group.id}" class="appearance-nav-group" role="group" aria-labelledby="appearance-nav-${group.id}-title"${group.androidOnly ? " hidden" : ""}>
        <h3 id="appearance-nav-${group.id}-title" class="appearance-nav-group-title">${group.label}</h3>
        ${group.items.map(item => `<button type="button" id="appearance-${item.id}-entry" class="appearance-nav-item" aria-label="打开${item.label}" aria-controls="appearance-${item.id}-page"${item.id === "general" ? ' aria-current="page"' : ""}${group.androidOnly ? " hidden" : ""}><span class="appearance-nav-icon"></span><span>${item.label}</span></button>`).join("")}
      </div>`,
        )
        .join("")}
      </div>
    </nav>
    <div class="appearance-main">
    ${fromLogin ? `<div class="appearance-login-return"><button type="button" class="ui-button ui-button--text ui-button--md text-button">返回登录</button></div>` : ""}
    <div class="appearance-panels">
    <section id="appearance-general-page" class="appearance-body appearance-settings-page">
    <!-- 用户确认“个人 → 会话”改为“常规”；Claude 专属选项移入所选实例，不再混在设备显示偏好中。 -->
    <h3 class="appearance-panel-title">常规</h3>
    <section class="appearance-section"><h4>会话显示</h4><div class="appearance-card">
    <!-- 用户要求设置页行容器统一使用非交互 div，避免点击左侧标题或说明误触右侧控件；各控件均保留独立 aria-label。 -->
    <div class="appearance-field appearance-width-field"><span class="appearance-field-copy"><span>会话正文宽度上限</span><small>默认 950px，仅在右侧可用空间不足时自动收窄。</small></span><span class="ui-input-unit ui-input-unit--md" data-unit-input="true"><input id="appearance-conversation-width" class="ui-input-unit-field" type="number" inputmode="numeric" min="${conversationWidthMin}" max="${conversationWidthMax}" step="10" value="${appearance.conversationWidth}" aria-label="会话正文宽度上限"><span class="ui-input-unit-suffix" aria-hidden="true">px</span></span></div>
    <div class="appearance-field appearance-thread-limit-field"><span>每个项目显示会话数</span><div id="appearance-project-thread-limit-slot"></div></div>
    <!-- 用户要求（2026-12-09）：常规设置中原“快速切换保留会话数”更名为“会话缓存数”，默认 4 个（范围 1～20 个），仅保存于当前客户端；副标题明确内存中保留最近打开的空闲会话且执行中始终保留。 -->
    <div class="appearance-field appearance-live-cache-field"><span class="appearance-field-copy"><span>会话缓存数</span><small>默认 ${liveThreadCacheDefault} 个，仅保存于当前客户端。内存中保留最近打开的空闲会话，切回直接显示并后台同步；执行中始终保留。</small></span><span class="ui-input-unit ui-input-unit--md" data-unit-input="true"><input id="appearance-live-thread-limit" class="ui-input-unit-field" type="number" inputmode="numeric" min="${liveThreadCacheMin}" max="${liveThreadCacheMax}" step="1" value="${appearance.liveThreadCacheLimit}" aria-label="会话缓存数"><span class="ui-input-unit-suffix" aria-hidden="true">个</span></span></div>
    </div></section>
    <!-- 用户拍板（OPT-010 + OPT-003，2026-12-07 审定稿）：在常规页「会话显示」下方新增独立分组卡片「会话发送」，
         使用非交互 div 行容器与公共 ui/segmented.js（36px 高度），修改即保存并跨端同步；卡片下方不放键位摘要条或长段说明。 -->
    <section id="appearance-send-section" class="appearance-section"><h4>会话发送</h4><div class="appearance-card">
    <div class="appearance-field appearance-send-shortcut-field"><span class="appearance-field-copy"><span>发送快捷键</span><small id="appearance-send-shortcut-hint"></small></span><div id="appearance-send-shortcut-slot" class="appearance-send-control-slot"></div></div>
    <div class="appearance-field appearance-send-mode-field"><span class="appearance-field-copy"><span>发送当前</span><small id="appearance-send-mode-hint">执行中发消息时的处理方式</small></span><div id="appearance-send-mode-slot" class="appearance-send-control-slot"></div></div>
    </div>
    <!-- 用户要求离线缓存提示置于常规页卡片外底部，消除卡片末行多余底边并避免窄屏挤压重试按钮。 -->
    <div id="appearance-cache-state" class="appearance-cache-banner" role="status" hidden></div>
    </section>
    <!-- 用户要求设置页不再提供“应用”及“应用信息”；Android 专属工具仅保留通知与诊断。 -->
    </section>
    ${instanceSettingPages
      .map(
        page => `<section id="appearance-${page.id}-page" class="appearance-body appearance-settings-page" hidden>
    ${
      page.id === "types"
        ? `<header id="appearance-types-heading" class="appearance-panel-heading instance-settings-panel-heading"><h3 id="appearance-types-title" class="appearance-panel-title" tabindex="-1">${page.label}</h3><span id="appearance-types-instance-tag" class="instance-api-instance-tag" hidden></span></header>
    <p id="appearance-types-description" class="appearance-hint">${page.description}</p>`
        : `<h3 class="appearance-panel-title">${page.label}</h3>
    <p class="appearance-hint">${page.description}</p>`
    }
    <div id="appearance-${page.id}-settings"></div>
    </section>`,
      )
      .join("")}
    <section id="appearance-naming-page" class="appearance-body appearance-settings-page" hidden>
    <h3 class="appearance-panel-title">会话命名</h3>
    <p class="appearance-hint">同一 Harness 的所有实例（Codex、Claude、Antigravity）主会话共用下方命名实例与模型，无需按实例单独选择。</p>
    <div id="appearance-naming-settings"></div>
    </section>
    <section id="appearance-mcp-page" class="appearance-body appearance-settings-page" hidden>
    <div id="appearance-mcp-settings"></div>
    </section>
    <section id="appearance-skills-page" class="appearance-body appearance-settings-page" hidden>
    <div id="appearance-skills-settings"></div>
    </section>
    <section id="appearance-shortcuts-page" class="appearance-body appearance-settings-page" hidden>
    <header class="appearance-panel-heading"><h3 class="appearance-panel-title">快捷键</h3><button type="button" id="appearance-shortcuts-edit-send" class="ui-button ui-button--secondary ui-button--md">修改发送快捷键</button></header>
    <div id="appearance-shortcuts-settings"></div>
    </section>
    <section id="appearance-permissions-page" class="appearance-body appearance-settings-page" hidden>
    <h3 class="appearance-panel-title">权限</h3>
    <div id="instance-permissions"></div>
    </section>
    <section id="appearance-instructions-page" class="appearance-body appearance-settings-page" hidden>
    <h3 class="appearance-panel-title">自定义指令</h3>
    <div class="appearance-card appearance-instructions-card">
    <!-- 用户要求只选择实例并编辑用户级全局指令；菜单仅由 Select 本体触发，路径与 Select 同行显示在右侧（不插孤立骨架条）；编辑区首读叠加 0 增高纯代码骨架覆层。 -->
    <div class="instruction-selectors"><div class="instruction-selector-field"><span>会话实例</span><div id="instruction-instance-slot"></div></div><p id="instruction-path" class="appearance-hint instruction-path"></p></div>
    <div class="instruction-editor-wrap"><div id="instruction-skeleton" class="instruction-skeleton-overlay" aria-hidden="true" hidden><span class="ui-skel"></span><span class="ui-skel"></span><span class="ui-skel"></span><span class="ui-skel"></span></div><textarea id="instruction-content" class="ui-textarea ui-textarea--mono instruction-content" aria-label="自定义指令内容" spellcheck="false" disabled></textarea></div>
    </div>
    <!-- 用户要求全部设置页操作栏统一置于卡片外部底部，与左侧状态提示同行展示；保存按钮统一文案为「保存」，编辑卡片仍弹性占满剩余高度避免挤出底栏。 -->
    <div class="settings-page-footer instruction-footer"><p id="instruction-status" class="appearance-hint instruction-save-hint" role="status" aria-live="polite">保存至所选实例的用户级全局指令文件，重新加载后生效。</p><div class="appearance-action-buttons"><button id="instruction-reload" class="ui-button ui-button--secondary ui-button--md" type="button">重新读取</button><button id="instruction-save" type="button" class="ui-button ui-button--primary ui-button--md primary" aria-label="保存指令" disabled>保存</button></div></div>
    </section>
    <section id="appearance-customization-page" class="appearance-body appearance-settings-page" hidden>
    <header class="appearance-panel-heading"><h3 class="appearance-panel-title">外观</h3><button type="button" id="appearance-reset" class="ui-button ui-button--secondary ui-button--md">恢复默认外观</button></header>
    <p class="appearance-hint">外观设置仅保存在当前客户端。</p>
    <!-- 用户要求单层设置页使用分组卡片，不再添加主题/字体/背景的内部导航。 -->
    <section class="appearance-section"><h4>视觉风格</h4>
    <div class="appearance-card appearance-mode-card">
      <!-- 用户要求将设置→外观中的“模式”改为“主题模式”；下方光照阈值仅在 Android App 自动模式下挂载与显示。 -->
      <div class="appearance-field"><span id="appearance-theme-label">主题模式</span><div id="appearance-theme-slot" class="appearance-theme-options" role="group" aria-labelledby="appearance-theme-label"></div></div>
      <div id="appearance-auto-light-setting" hidden></div>
    </div>
    <div class="appearance-card">
      <div class="appearance-field"><span>主题</span><div id="appearance-preset-slot"></div></div>
      <div id="appearance-colors"></div>
      <!-- 用户要求对比度使用滑块，拖动时实时应用，只更新当前主题的明暗模式；行容器使用非交互 div 不转发标题点击。 -->
      <div class="appearance-field"><span>对比度</span><span class="appearance-font"><input id="appearance-contrast" type="range" min="${appearanceContrastMin}" max="${appearanceContrastMax}" step="1" aria-label="外观对比度"><output id="appearance-contrast-value" for="appearance-contrast" aria-hidden="true"></output></span></div>
    </div></section>
    <section class="appearance-section appearance-background-section"><h4>背景图片</h4><div class="appearance-card">
    <div class="appearance-field appearance-background-field"><span>图片</span><div class="appearance-background-actions"><input id="appearance-background-input" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden><button type="button" id="appearance-background-action" class="ui-button ui-button--secondary ui-button--md"></button></div></div>
    <div id="appearance-background-preview" class="appearance-background-preview" hidden><img id="appearance-background-thumbnail" alt=""><span id="appearance-background-name"></span></div>
    <!-- 用户要求背景透明度改为数字输入，统一接入带单位后缀数字框组件（ui/input.js），保留 1～100% 和无背景图片时禁用的约束；补齐 .appearance-field-copy--compact 保证校验错误 0 增高、0 挤压。 -->
    <div class="appearance-field"><span class="appearance-field-copy appearance-field-copy--compact"><span class="appearance-field-title">透明度</span></span><span class="ui-input-unit ui-input-unit--md" data-unit-input="true"><input id="appearance-background-opacity" class="ui-input-unit-field" type="number" inputmode="numeric" min="${backgroundOpacityMin}" max="${backgroundOpacityMax}" step="1" aria-label="背景透明度"><span class="ui-input-unit-suffix" aria-hidden="true">%</span></span></div>
    <div class="appearance-field"><span>图片铺法</span><div id="appearance-background-fit-slot"></div></div>
    </div>
    <!-- 背景状态提示移出卡片外并保留固定占位槽，消除末行多余底边框与出错时推动下方区域跳动。 -->
    <p id="appearance-background-status" class="appearance-background-status is-reserved" role="status" hidden></p>
    </section>
    <details class="appearance-advanced"><summary>高级<span aria-hidden="true">›</span></summary>
    <section class="appearance-section"><h4>字体与排版</h4><div class="appearance-card">
    <!-- 用户要求界面字体位于界面字号上方；两者同属字体与排版分组。 -->
    <div class="appearance-field"><span>界面字体</span><div id="appearance-ui-font-slot"></div></div>
    <!-- 用户要求字号均改为数值输入并统一使用带单位后缀数字框组件（ui/input.js）；界面 10～32、代码 8～32、阅读 6～32（最大值统一 32，超出按 32 填入）的范围与校验，并接入 0 增高错误容器。 -->
    <div class="appearance-field"><span class="appearance-field-copy appearance-field-copy--compact"><span class="appearance-field-title">界面字号</span></span><span class="ui-input-unit ui-input-unit--md" data-unit-input="true"><input id="appearance-font" class="ui-input-unit-field" type="number" inputmode="numeric" min="10" max="${fontSizeMax}" step="1" aria-label="界面字号"><span class="ui-input-unit-suffix" aria-hidden="true">px</span></span></div>
    <div class="appearance-field"><span>界面字重</span><div id="appearance-ui-font-weight-slot"></div></div>
    <p class="appearance-font-preview">Elves · 你好，开始新的会话 Aa 012345</p>
    <div class="appearance-field"><span>代码字体</span><div id="appearance-code-font-slot"></div></div>
    <div class="appearance-field"><span class="appearance-field-copy appearance-field-copy--compact"><span class="appearance-field-title">代码字号</span></span><span class="ui-input-unit ui-input-unit--md" data-unit-input="true"><input id="appearance-code-font-size" class="ui-input-unit-field" type="number" inputmode="numeric" min="8" max="${fontSizeMax}" step="1" aria-label="代码字号"><span class="ui-input-unit-suffix" aria-hidden="true">px</span></span></div>
    <div class="appearance-field"><span>代码字重</span><div id="appearance-code-font-weight-slot"></div></div>
    <pre class="appearance-code-preview">const greeting = "Hello, 你好";\n0123456789  () [] {} =&gt;</pre>
    <!-- 文件阅读字号说明收归 .appearance-field-copy，去除原说明行上方的多余横线；右侧“恢复默认”与 36px 输入框等高同行，出错时原位替换说明文字（0 增高）。 -->
    <div class="appearance-field appearance-reading-font-field"><span class="appearance-field-copy"><span>文件阅读字号</span><small id="appearance-file-reading-font-hint">用于变更预览与文件查看。</small></span><span class="appearance-reading-font-control"><button type="button" id="appearance-file-reading-font-reset" class="ui-button ui-button--text ui-button--md text-button" title="恢复为 ${fileReadingFontDefault}px">恢复默认</button><span class="ui-input-unit ui-input-unit--md" data-unit-input="true"><input id="appearance-file-reading-font" class="ui-input-unit-field" type="number" inputmode="numeric" min="${fileReadingFontMin}" max="${fileReadingFontMax}" step="1" aria-label="文件阅读字号" aria-describedby="appearance-file-reading-font-hint"><span class="ui-input-unit-suffix" aria-hidden="true">px</span></span></span></div>
    </div></section>
    </details>
    </section>
    <section id="appearance-diagnostics-page" class="appearance-body appearance-settings-page" hidden>
    <h3 class="appearance-panel-title">诊断日志</h3>
    <div id="appearance-diagnostics-field" class="appearance-field" hidden><span>运行日志</span><div class="appearance-action-buttons"><button type="button" id="appearance-diagnostics-export" class="ui-button ui-button--secondary ui-button--md" disabled>导出</button><button type="button" id="appearance-diagnostics-send" class="ui-button ui-button--secondary ui-button--md" disabled>发送到电脑</button></div></div>
    <p id="appearance-diagnostics-status" class="appearance-notification-status" role="status" hidden></p>
    </section>
    </div>
    </div></div>`;
  const wrapSettingsPage = page => {
    if (page.querySelector(":scope > .appearance-page-content")) return;
    const content = element("div", "appearance-page-content");
    content.append(...page.childNodes);
    page.append(content);
  };
  for (const page of screen.querySelectorAll(".appearance-settings-page")) wrapSettingsPage(page);
  // 用户要求设置页所有带单位数字输入框统一接入公共 ui/input.js 内嵌后缀组件（点击后缀自动聚焦、单圈内描边）。
  for (const unitBox of screen.querySelectorAll("[data-unit-input='true']")) applyUnitInput(unitBox);
  // 用户要求设置复用主题 Select：指令实例与两种字重也使用统一组件。
  for (const [id, label, options, value] of [
    ["instruction-instance", "会话实例", [], ""],
    ...[
      ["ui", "界面字体", appearance.uiFont],
      ["code", "代码字体", appearance.codeFont],
    ].map(([kind, label, family]) => [`appearance-${kind}-font`, label, appearanceFontOptions(family), family]),
    ...[
      ["ui", "界面字重", appearance.uiFontWeight],
      ["code", "代码字重", appearance.codeFontWeight],
    ].map(([kind, label, weight]) => [
      `appearance-${kind}-font-weight`,
      label,
      [
        { value: "400", label: "常规" },
        { value: "500", label: "中等" },
        { value: "600", label: "半粗" },
      ],
      String(weight),
    ]),
  ])
    find(`#${id}-slot`).append(selectControl(id, label, options, value, id.endsWith("-font") ? "appearance-font-family" : ""));
  const closeButton = find(".appearance-close");
  const primaryBody = find("#appearance-general-page");
  const panelHost = find(".appearance-panels");
  const generalEntry = find("#appearance-general-entry");
  const customizationEntry = find("#appearance-customization-entry");
  const customizationPage = find("#appearance-customization-page");
  const notificationEntry = find("#appearance-notifications-entry");
  const diagnosticsEntry = find("#appearance-diagnostics-entry");
  const diagnosticsPage = find("#appearance-diagnostics-page");
  const resetButton = find("#appearance-reset");
  if (androidContainer) {
    const diagnosticsField = find("#appearance-diagnostics-field");
    const diagnosticsStatus = find("#appearance-diagnostics-status");
    const exportButton = find("#appearance-diagnostics-export");
    const sendButton = find("#appearance-diagnostics-send");
    diagnosticsField.hidden = diagnosticsStatus.hidden = false;
    let diagnosticsSupported = false,
      diagnosticsBusy = false;
    const update = () => {
      exportButton.disabled = !diagnosticsSupported || diagnosticsBusy;
      sendButton.disabled = !diagnosticsSupported || diagnosticsBusy || !session || !getConnected();
    };
    void getAndroidAppInfo()
      .then(info => {
        if (!isOpen()) return;
        diagnosticsSupported = info?.diagnosticsVersion === 1;
        diagnosticsStatus.textContent = diagnosticsSupported ? "记录运行日志，便于排查问题。" : "当前 App 未提供诊断采集，请安装新版 APK。";
        update();
      })
      .catch(() => {});
    const run = async sending => {
      if (!isOpen() || diagnosticsBusy || !diagnosticsSupported) return;
      diagnosticsBusy = true;
      diagnosticsStatus.textContent = sending ? "正在发送诊断日志…" : "正在准备诊断日志…";
      update();
      try {
        if (sending) await sendAndroidDiagnostics();
        else await exportAndroidDiagnostics();
        if (isOpen()) diagnosticsStatus.textContent = sending ? "电脑端已收到诊断日志。" : "已打开系统分享，可选择保存或发送日志文件。";
      } catch (error) {
        if (isOpen()) diagnosticsStatus.textContent = error.message;
      } finally {
        diagnosticsBusy = false;
        update();
      }
    };
    exportButton.onclick = () => {
      void run(false);
    };
    sendButton.onclick = () => {
      void run(true);
    };
  }
  if (androidContainer) {
    find("#appearance-nav-tools").hidden = false;
    notificationEntry.hidden = false;
    diagnosticsEntry.hidden = false;
  }
  for (const group of settingsNavigation)
    for (const item of group.items) find(`#appearance-${item.id}-entry`).querySelector(".appearance-nav-icon").append(icon(item.icon));
  closeButton.append(icon("close"));
  const loginReturn = find(".appearance-login-return button");
  loginReturn?.prepend(icon("back"));
  renderPwaCacheState();
  // 手机端设置页在滑入/滑出期间覆盖底层原页面，须在首帧绘制前同步镜像背景图层以防底图闪白或透字。
  syncRemoteBackground();
  let notificationPage = null;
  let notificationPageRevision = 0;
  let notificationPageUnsubscribe = null;
  let activeNotificationPage = null;
  let notificationOperations = 0;
  const updateNotificationOperationState = () => {
    notificationEntry.disabled = notificationOperations > 0;
    activeNotificationPage?.setBusy(notificationOperations > 0);
  };
  const notificationErrorMessage = error => {
    if (["unsupported", "timeout"].includes(error?.code)) return "当前 Android App 版本不支持或未响应通知设置，请更新 App 后重试。";
    if (error?.code === "permission-denied") return "尚未获得系统通知权限，可前往系统通知设置开启。";
    return "请稍后重试。";
  };
  const beginNotificationOperation = () => {
    notificationOperations++;
    updateNotificationOperationState();
  };
  const endNotificationOperation = () => {
    notificationOperations = Math.max(0, notificationOperations - 1);
    updateNotificationOperationState();
  };
  const notificationPageIsCurrent = (page, revision) =>
    androidContainer && isOpen() && notificationPage === page && notificationPageRevision === revision && page.isConnected && !page.hidden;
  const clearNotificationPage = () => {
    if (!notificationPage) return;
    notificationPageRevision++;
    notificationPageUnsubscribe?.();
    notificationPageUnsubscribe = null;
    activeNotificationPage = null;
    notificationPage.remove();
    notificationPage = null;
  };
  let mcpSettings = null;
  let skillsSettings = null;
  const showAppearancePage = (page, pageTitle, entry) => {
    if (!isOpen() || !page?.isConnected) return false;
    wrapSettingsPage(page);
    closePopup();
    if (page !== notificationPage) clearNotificationPage();
    for (const panel of panelHost.querySelectorAll(".appearance-settings-page")) panel.hidden = panel !== page;
    if (page !== find("#appearance-mcp-page")) mcpSettings?.hide();
    if (page !== find("#appearance-skills-page")) skillsSettings?.hide();
    for (const item of screen.querySelectorAll(".appearance-nav-item")) {
      if (item === entry) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    }
    // 设置子导航仍为单层，各功能在自己的页面内操作。
    page.setAttribute("aria-label", pageTitle);
    page.scrollTop = 0;
    return true;
  };
  const guardSubpageLeave = action => {
    const typesPage = instancePages?.get("types");
    if (!typesPage?.hasActiveApiSettings?.()) return action();
    return void typesPage.confirmLeaveApiSettings().then(allowed => {
      if (allowed && isOpen()) action();
    });
  };
  customizationEntry.onclick = () => guardSubpageLeave(() => showAppearancePage(customizationPage, "外观", customizationEntry));
  const instructionsEntry = find("#appearance-instructions-entry");
  instructionsEntry.onclick = () =>
    guardSubpageLeave(() => {
      if (showAppearancePage(find("#appearance-instructions-page"), "自定义指令", instructionsEntry))
        void remoteSettings.show("instructions");
    });
  for (const page of instanceSettingPages) {
    const entry = find(`#appearance-${page.id}-entry`);
    entry.onclick = () =>
      guardSubpageLeave(() => {
        if (showAppearancePage(find(`#appearance-${page.id}-page`), page.label, entry)) void instancePages.get(page.id).show();
      });
  }
  find("#appearance-shortcuts-entry").onclick = () =>
    guardSubpageLeave(() => showAppearancePage(find("#appearance-shortcuts-page"), "快捷键", find("#appearance-shortcuts-entry")));
  find("#appearance-naming-entry").onclick = () =>
    guardSubpageLeave(() => {
      if (showAppearancePage(find("#appearance-naming-page"), "会话命名", find("#appearance-naming-entry"))) void namingSettings.show();
    });
  find("#appearance-mcp-entry").onclick = () =>
    guardSubpageLeave(() => {
      if (showAppearancePage(find("#appearance-mcp-page"), "MCP", find("#appearance-mcp-entry"))) mcpSettings.show();
    });
  find("#appearance-skills-entry").onclick = () =>
    guardSubpageLeave(() => {
      if (showAppearancePage(find("#appearance-skills-page"), "Skills", find("#appearance-skills-entry"))) skillsSettings.show();
    });
  find("#appearance-permissions-entry").onclick = () =>
    guardSubpageLeave(async () => {
      const page = find("#appearance-permissions-page");
      if (!showAppearancePage(page, "权限", find("#appearance-permissions-entry"))) return;
      try {
        await settingsEnvironments();
        if (isOpen() && !page.hidden) await instancePermissions.show(preferredInstalledSettingsInstance());
      } catch (error) {
        if (isOpen() && !page.hidden) notice(error.message, true);
      }
    });
  generalEntry.onclick = () => guardSubpageLeave(() => showAppearancePage(primaryBody, "常规", generalEntry));
  diagnosticsEntry.onclick = () =>
    guardSubpageLeave(() => {
      if (!diagnosticsEntry.hidden) showAppearancePage(diagnosticsPage, "诊断日志", diagnosticsEntry);
    });
  if (androidContainer)
    notificationEntry.onclick = () => {
      if (!isOpen() || notificationOperations) return;
      clearNotificationPage();
      const revision = ++notificationPageRevision;
      const page = element("div", "appearance-body appearance-settings-page appearance-subpage appearance-notifications-page");
      page.id = "appearance-notifications-page";
      page.hidden = true;
      notificationPage = page;
      const status = element("p", "appearance-notification-status");
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      const rows = element("div", "appearance-notification-rows");
      rows.setAttribute("aria-busy", "true");
      const controls = new Map();
      const addSwitch = (key, label, destination) => {
        // 用户要求设置内开关行使用非交互 div 容器，仅点击开关本体触发切换，不因点击标题误触。
        const row = element("div", "appearance-notification-row");
        const text = element("span", "", label);
        const control = createSwitch({ ariaLabel: label, disabled: true });
        control.dataset.notificationSetting = key;
        row.append(text, control);
        destination.append(row);
        controls.set(key, control);
      };
      addSwitch("enabled", "接收通知", rows);
      const categories = element("div", "appearance-notification-categories");
      for (const [key, label] of [
        ["approval", "需要批准"],
        ["question", "需要回答"],
        ["completed", "执行完成"],
      ])
        addSwitch(key, label, categories);
      rows.append(categories);
      const systemSettingsButton = createButton({
        label: "打开系统通知设置",
        accessibleLabel: "打开系统通知设置",
        variant: "secondary",
        className: "appearance-notification-action",
        onClick: async () => {
          if (!notificationPageIsCurrent(page, revision) || notificationOperations) return;
          beginNotificationOperation();
          try {
            const result = await openAndroidNotificationSystemSettings();
            if (!notificationPageIsCurrent(page, revision)) return;
            if (result?.supported) {
              queuedChangedStatus = null;
              renderStatus(result);
            } else status.textContent = "当前 Android App 版本暂不支持通知设置，请更新 App。";
          } catch (error) {
            if (notificationPageIsCurrent(page, revision)) status.textContent = `打开系统通知设置失败：${notificationErrorMessage(error)}`;
          } finally {
            finishPageOperation();
          }
        },
      });
      systemSettingsButton.hidden = true;
      // 用户要求设置口径一致：共享的通知偏好与当前设备的系统通知权限、通知连接状态须分别说明。
      page.append(
        element("p", "appearance-hint", "接收通知和事件类型由同一 Harness的各客户端共用；系统通知权限与通知连接状态以当前设备为准。"),
        status,
        rows,
        systemSettingsButton,
      );
      panelHost.append(page);
      showAppearancePage(page, "通知事件", notificationEntry);
      let state = null;
      const setBusy = busy => {
        for (const [key, control] of controls)
          control.disabled =
            busy ||
            !state ||
            !sharedSettingsState.notificationsReady ||
            !sharedSettingsWritable(session) ||
            !getConnected() ||
            (key !== "enabled" && !state.settings.enabled);
        categories.setAttribute("aria-disabled", String(!state?.settings.enabled));
        systemSettingsButton.disabled = busy || !state;
      };
      activeNotificationPage = {
        setBusy,
        syncShared() {
          if (state) renderStatus(state);
        },
      };
      let changedVersion = 0;
      let queuedChangedStatus = null;
      const renderStatus = value => {
        if (!notificationPageIsCurrent(page, revision)) return;
        if (!value?.supported) {
          state = null;
          rows.hidden = true;
          rows.removeAttribute("aria-busy");
          systemSettingsButton.hidden = true;
          status.textContent = "当前 Android App 版本暂不支持通知设置，请更新 App。";
          return;
        }
        state = sharedSettingsState.ready ? { ...value, settings: sharedSettingsState.settings.notifications } : value;
        rows.hidden = false;
        rows.removeAttribute("aria-busy");
        for (const [key, control] of controls) {
          setSwitchState(control, { checked: Boolean(state.settings[key]) });
        }
        setBusy(notificationOperations > 0);
        const permissionText = {
          prompt: "尚未申请系统通知权限",
          granted: "系统通知权限已开启",
          denied: "系统通知权限未开启",
        }[value.permission];
        const deliveryText = {
          disabled: state.settings.enabled ? "通知连接等待启动" : "通知连接已关闭",
          "permission-required": "通知连接等待系统通知权限",
          connecting: "通知连接正在建立",
          connected: "通知连接已建立",
          disconnected: "通知连接已断开",
          unsupported: "当前客户端不支持通知连接",
          "auth-required": "通知连接需要重新授权",
        }[value.delivery];
        let summary = `接收通知${state.settings.enabled ? "已开启" : "已关闭"}；${permissionText}；${deliveryText}。`;
        if (value.permission === "denied") summary += "当前设备暂不接收通知，请开启系统通知权限。";
        if (value.message) summary += ` ${value.message}`;
        status.textContent = summary;
        systemSettingsButton.hidden = false;
      };
      const renderError = (error, action) => {
        if (!notificationPageIsCurrent(page, revision)) return;
        if (!state) rows.hidden = true;
        rows.removeAttribute("aria-busy");
        const message = notificationErrorMessage(error);
        status.textContent =
          action === "read"
            ? `无法读取通知设置：${message}`
            : action === "permission"
              ? `通知设置已保存；系统权限请求未完成。${message}`
              : `保存失败，页面保留上次读取的设置。${message}`;
        systemSettingsButton.hidden = !state?.supported;
      };
      const isCurrent = () => notificationPageIsCurrent(page, revision);
      const finishPageOperation = () => {
        endNotificationOperation();
        if (!notificationOperations && queuedChangedStatus) {
          const latest = queuedChangedStatus;
          queuedChangedStatus = null;
          if (isCurrent()) renderStatus(latest);
        }
      };
      const readSettings = async () => {
        const previousChangedVersion = changedVersion;
        beginNotificationOperation();
        try {
          const value = await getAndroidNotificationSettings();
          if (!isCurrent() || changedVersion !== previousChangedVersion) return;
          queuedChangedStatus = null;
          renderStatus(value);
        } catch (error) {
          renderError(error, "read");
        } finally {
          finishPageOperation();
        }
      };
      const saveSetting = async (key, enabled) => {
        if (!isCurrent() || !state || notificationOperations) return;
        const oldValue = state.settings[key];
        setSwitchState(controls.get(key), { checked: Boolean(oldValue) });
        beginNotificationOperation();
        let saveCompleted = false;
        try {
          await saveSharedSettings({ notifications: { [key]: enabled } });
          saveCompleted = true;
          const saved = await getAndroidNotificationSettings();
          if (!isCurrent()) return;
          if (!saved?.supported)
            throw Object.assign(new Error("当前 Android App 版本暂不支持通知设置，请更新 App。"), { code: "unsupported" });
          queuedChangedStatus = null;
          renderStatus(saved);
          if (key === "enabled" && enabled) {
            try {
              const permission = await requestAndroidNotificationPermission();
              if (!isCurrent()) return;
              if (permission?.supported) {
                queuedChangedStatus = null;
                renderStatus(permission);
              } else status.textContent = "通知已开启，但当前 Android App 版本无法申请系统权限，请更新 App。";
            } catch (error) {
              if (!isCurrent()) return;
              renderError(error, "permission");
            }
          }
        } catch (error) {
          if (saveCompleted || error.sharedSaved) {
            if (isCurrent())
              status.textContent = `通知设置已保存，但无法确认当前状态；页面保留上次读取的设置。${notificationErrorMessage(error)}`;
          } else {
            queuedChangedStatus = null;
            renderError(error, "save");
          }
        } finally {
          finishPageOperation();
        }
      };
      for (const [key, control] of controls) {
        control.addEventListener("change", () => {
          if (state) void saveSetting(key, control.checked);
        });
      }
      notificationPageUnsubscribe = subscribeAndroidNotificationSettings(value => {
        if (!isCurrent()) return;
        changedVersion++;
        if (notificationOperations) queuedChangedStatus = value;
        else renderStatus(value);
      });
      void readSettings();
      updateNotificationOperationState();
    };
  let leaving = null;
  let leaveWait = null;
  const clearLeaveWait = () => {
    leaveWait?.cancel();
    leaveWait = null;
    leaving = null;
  };
  const returnFromSettings = () => {
    if (!isOpen() || leaving !== null) return;
    if (screen.dataset.settingsMobile !== "true" || prefersReducedMotion()) {
      onBack();
      return;
    }
    if (screen.contains(document.activeElement)) document.activeElement.blur();
    // 用户要求（2026-12-09）：手机端返回过渡开始前先通知宿主恢复底层原页面可见，避免右滑期间底部露出空白区域。
    onBeforeBack?.();
    // 手机保留 165ms 整页退出过渡（220ms 弹入的 75%，不低于 150ms 兜底最小值），统一经 ui/motion.js 等待动画结束。
    screen.dataset.settingsLeaving = "true";
    screen.inert = true;
    leaving = true;
    leaveWait = waitForMotionEnd(screen, {
      type: "animation",
      name: "related-session-exit",
      fallbackMs: MOTION_EXIT_FALLBACK_MS,
      listenAnimationCancel: true,
      onFinish: () => {
        if (leaving === null) return;
        clearLeaveWait();
        onBack();
      },
    });
  };
  closeButton.onclick = () => guardSubpageLeave(returnFromSettings);
  if (loginReturn) loginReturn.onclick = () => guardSubpageLeave(returnFromSettings);
  const onNativeBack = event => {
    if (event.defaultPrevented || !isOpen()) return;
    const dialog = [...document.querySelectorAll("dialog[open]")].at(-1);
    // 顶层打开着原生 <dialog>（含 confirmAction 与 createModalDialog）时，直接放行由弹窗自身的 elves-native-back 处理器播放 165ms 退场动效。
    if (dialog) return;
    event.preventDefault();
    if (activePopup) closePopup(true);
    else if (dismissPinnedRichTooltip()) return;
    else returnFromSettings();
  };
  const onAppearanceEscape = event => {
    // 设置是普通页面；其上的确认弹窗优先处理返回，设置内先退出下拉/固定说明浮层/编辑子页或非空搜索框，再返回原页面。
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || !isOpen() || $("dialog[open]")) return;
    // 外观输入先恢复未确认的 HEX/数值；捕获阶段不能抢在输入框的 Escape 处理前关闭整个设置页。
    if (event.target?.getAttribute?.("data-appearance-escape") === "restore") return;
    if (activePopup) {
      event.preventDefault();
      event.stopImmediatePropagation();
      closePopup(true);
      return;
    }
    if (dismissPinnedRichTooltip()) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (instancePages?.get("types")?.handleApiSettingsEscape?.()) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    // 非空搜索输入框交由公共 createSearchInput 在冒泡阶段先清空，不直接关闭设置页。
    if (event.target?.classList?.contains?.("ui-input-search-field") && String(event.target.value || "").length > 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    returnFromSettings();
  };
  if (androidContainer) {
    // 原生返回先于隐藏会话的返回处理；有真正的弹窗时交还它自己的处理器。
    window.addEventListener("elves-native-back", onNativeBack, true);
  }
  window.addEventListener("keydown", onAppearanceEscape, true);
  const modeButtons = new Map();
  for (const [mode, label] of [
    ["auto", "自动"],
    ["light", "浅色"],
    ["dark", "深色"],
  ]) {
    const control = button(
      "",
      `${label}模式`,
      () => setAppearanceThemeMode(mode === "auto" ? "auto" : "manual", { theme: mode }),
      "appearance-mode-option",
    );
    control.dataset.themeMode = mode;
    const preview = element("span", `appearance-mode-preview appearance-mode-${mode}`);
    preview.setAttribute("aria-hidden", "true");
    preview.append(element("span", "appearance-mode-sidebar"), element("span", "appearance-mode-lines"));
    control.append(preview, element("span", "appearance-mode-label", label));
    modeButtons.set(mode, control);
    find("#appearance-theme-slot").append(control);
  }
  const themePresetOptions = () => {
    const list = listAppearanceThemes().map(preset => ({ value: preset.id, label: preset.label }));
    return list.length ? list : [{ value: appearance.themePreset, label: appearance.themePreset }];
  };
  let renderedThemeOptionsSignature = "";
  const initialThemeOptions = themePresetOptions();
  renderedThemeOptionsSignature = initialThemeOptions.map(option => `${option.value}\u0000${option.label}`).join("\u0001");
  find("#appearance-preset-slot").append(selectControl("appearance-preset", "主题", initialThemeOptions, appearance.themePreset));
  const syncAutomaticLightSetting = mountAutomaticThemeLightSetting(find("#appearance-auto-light-setting"));
  find("#appearance-project-thread-limit-slot").append(
    selectControl(
      "appearance-project-thread-limit",
      "每个项目显示会话数",
      projectThreadLimits.map(value => ({ value: String(value), label: `${value}个` })),
      String(appearance.projectThreadLimit),
    ),
  );
  // 用户要求（OPT-010 + OPT-003）：常规页「会话发送」分组使用公共分段切换器（36px 等高对齐），修改即保存并存入服务端共享设置；
  // 连接旧版服务（未声明对应 capabilities）时禁用并显示更新提示；离线/只读态禁用但保留正常副标题说明。
  const sendShortcutHint = find("#appearance-send-shortcut-hint");
  const sendModeHint = find("#appearance-send-mode-hint");
  const isMacShortcuts = isMacShortcutPlatform();
  const ctrlEnterOptionLabel = formatSendShortcutLabels("ctrl_enter", { isMac: isMacShortcuts }).sendKey;
  const currentSendShortcut = () => normalizeSendShortcut(sharedSettingsState.settings?.sendShortcut);
  const currentSessionSendMode = () => normalizeSessionSendMode(sharedSettingsState.settings?.sessionSendMode);
  let sendShortcutSaving = false;
  let sendModeSaving = false;
  let pendingSendShortcut = null;
  let pendingSessionSendMode = null;
  const syncSendPreferences = () => {
    const writable = Boolean(getConnected() && sharedSettingsWritable(session));
    const shortcutUnsupported = Boolean(session && session.capabilities?.sendShortcut !== true);
    const modeUnsupported = Boolean(session && session.capabilities?.sessionSendMode !== true);
    const shortcut = pendingSendShortcut ?? currentSendShortcut();
    const sendMode = pendingSessionSendMode ?? currentSessionSendMode();
    sendShortcutControl.setValue(shortcut);
    sendShortcutControl.setDisabled(!writable || shortcutUnsupported || sendShortcutSaving);
    if (sendShortcutHint) {
      sendShortcutHint.textContent = shortcutUnsupported
        ? "当前服务版本暂不支持切换，请更新服务。"
        : formatSendShortcutLabels(shortcut, { isMac: isMacShortcuts }).settingSummary;
    }
    sendModeControl.setValue(sendMode);
    sendModeControl.setDisabled(!writable || modeUnsupported || sendModeSaving);
    if (sendModeHint) {
      sendModeHint.textContent = modeUnsupported ? "当前服务版本暂不支持切换，请更新服务。" : "执行中发消息时的处理方式";
    }
  };
  const sendShortcutControl = createSegmented({
    ariaLabel: "发送快捷键",
    className: "appearance-send-segmented",
    value: currentSendShortcut(),
    options: [
      { value: "enter", label: "Enter" },
      { value: "ctrl_enter", label: ctrlEnterOptionLabel },
    ],
    onChange(nextValue) {
      const normalized = normalizeSendShortcut(nextValue);
      const current = currentSendShortcut();
      if (sendShortcutSaving || normalized === current) {
        syncSendPreferences();
        return;
      }
      sendShortcutSaving = true;
      pendingSendShortcut = normalized;
      syncSendPreferences();
      void saveSharedSettings({ sendShortcut: normalized })
        .catch(error => {
          pendingSendShortcut = null;
          if (isOpen()) syncSendPreferences();
          notice(error?.message || "保存发送快捷键失败。", true);
        })
        .finally(() => {
          sendShortcutSaving = false;
          pendingSendShortcut = null;
          if (isOpen()) sync();
        });
    },
  });
  const sendModeControl = createSegmented({
    ariaLabel: "发送当前",
    className: "appearance-send-segmented",
    value: currentSessionSendMode(),
    options: [
      { value: "queue", label: "排队方式" },
      { value: "steer", label: "引导方式" },
    ],
    onChange(nextValue) {
      const normalized = normalizeSessionSendMode(nextValue);
      const current = currentSessionSendMode();
      if (sendModeSaving || normalized === current) {
        syncSendPreferences();
        return;
      }
      sendModeSaving = true;
      pendingSessionSendMode = normalized;
      syncSendPreferences();
      void saveSharedSettings({ sessionSendMode: normalized })
        .catch(error => {
          pendingSessionSendMode = null;
          if (isOpen()) syncSendPreferences();
          notice(error?.message || "保存会话发送方式失败。", true);
        })
        .finally(() => {
          sendModeSaving = false;
          pendingSessionSendMode = null;
          if (isOpen()) sync();
        });
    },
  });
  find("#appearance-send-shortcut-slot").append(sendShortcutControl.root);
  find("#appearance-send-mode-slot").append(sendModeControl.root);
  find("#appearance-shortcuts-edit-send").onclick = () =>
    guardSubpageLeave(() => {
      if (!showAppearancePage(primaryBody, "常规", generalEntry)) return;
      find("#appearance-send-section")?.scrollIntoView?.({
        block: "nearest",
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      });
      const focusTarget =
        sendShortcutControl.items.find(item => !item.disabled && item.tabIndex === 0) ||
        sendShortcutControl.items.find(item => !item.disabled);
      focusTarget?.focus?.({ preventScroll: true });
    });
  const liveThreadLimitInput = find("#appearance-live-thread-limit");
  const liveThreadLimitCopy = liveThreadLimitInput.closest(".appearance-field").firstElementChild;
  const syncLiveThreadLimit = bindAppearanceNumberValue(
    liveThreadLimitInput,
    liveThreadCacheMin,
    liveThreadCacheMax,
    () => appearance.liveThreadCacheLimit,
    value => {
      appearance.liveThreadCacheLimit = value;
      applyAppearance(true);
      pruneLiveThreadStores(privateInputScope(session), readMainSessionState().selectedId);
      sync();
    },
    "个",
    appearanceInputFeedback(liveThreadLimitInput, liveThreadLimitCopy, `请输入 ${liveThreadCacheMin}～${liveThreadCacheMax} 个的整数。`),
  );
  const backgroundAction = find("#appearance-background-action");
  const backgroundOpacityInput = find("#appearance-background-opacity");
  const backgroundOpacityCopy = backgroundOpacityInput.closest(".appearance-field").firstElementChild;
  const syncBackgroundOpacity = bindAppearanceNumberValue(
    backgroundOpacityInput,
    backgroundOpacityMin,
    backgroundOpacityMax,
    () => appearance.backgroundOpacity,
    value => {
      appearance.backgroundOpacity = value;
      applyAppearance(true);
    },
    "%",
    appearanceInputFeedback(backgroundOpacityInput, backgroundOpacityCopy, `范围 ${backgroundOpacityMin}～${backgroundOpacityMax}% 整数`),
  );
  find("#appearance-background-fit-slot").append(
    selectControl(
      "appearance-background-fit",
      "图片铺法",
      [
        { value: "cover", label: "铺满裁切" },
        { value: "contain", label: "完整不裁" },
      ],
      appearance.backgroundFit,
    ),
  );
  // 用户要求只增加普通按钮配色，复用现有色盘、HEX 校验和主题/明暗隔离，不改其他设置项。
  const colorHost = find("#appearance-colors");
  const colorFields = [
    ["accent", "强调色"],
    ["background", "背景"],
    ["foreground", "前景"],
    ["button", "按钮颜色"],
  ];
  const getColor = name =>
    name === "button"
      ? (appearanceButtonColor(appearance.colors[appearance.theme]) ?? appearance.colors[appearance.theme].foreground)
      : appearance.colors[appearance.theme][name];
  const setColor = (name, color) => {
    appearance.colors[appearance.theme][name] = color;
    recordAppearanceColorOverride(appearance.themePreset, appearance.theme, name, color);
    applyAppearance(true);
    sync();
  };
  const colorControls = colorFields.map(([name, label]) => {
    const row = element("div", "appearance-field");
    const control = element("div", "appearance-color-control");
    const swatch = button(
      "",
      name === "button" ? label : `${label}颜色`,
      () => openAppearanceColorPicker(swatch, label, getColor(name), color => setColor(name, color)),
      "color-swatch",
    );
    // 色块 ID 与主导航的 appearance-button 区分，颜色更新直接使用本行节点。
    swatch.id = `appearance-${name}-swatch`;
    swatch.setAttribute("aria-haspopup", "dialog");
    swatch.setAttribute("aria-expanded", "false");
    swatch.append(element("span", "appearance-color-dot"));
    const hex = createTextInput({
      id: `appearance-${name}-hex`,
      size: "md",
      width: 120,
      maxLength: 7,
      spellcheck: false,
      autocomplete: "off",
      ariaLabel: name === "button" ? "按钮色值" : `${label}色值`,
      className: "color-hex appearance-color-value",
    });
    const copy = element("span", "appearance-field-copy appearance-field-copy--compact");
    copy.append(element("span", "appearance-field-title", label));
    const syncValue = bindAppearanceColorValue(
      hex,
      () => getColor(name),
      color => setColor(name, color),
      appearanceInputFeedback(hex, copy, "格式 #RRGGBB"),
    );
    control.append(swatch, hex);
    row.append(copy, control);
    colorHost.append(row);
    return { name, swatch, syncValue };
  });
  const contrastInput = find("#appearance-contrast"),
    contrastOutput = find("#appearance-contrast-value");
  const syncThemePreviews = () => {
    const selectedMode = appearance.themeMode === "auto" ? "auto" : appearance.theme;
    const presetPalette = appearance.palettes[appearance.themePreset] || appearance.colors;
    const modeColors = Object.fromEntries(["light", "dark"].map(mode => [mode, appearanceThemeColors(mode, presetPalette[mode])]));
    for (const [mode, control] of modeButtons) {
      control.setAttribute("aria-pressed", String(mode === selectedMode));
      // 用户要求现有外观逻辑统一：模式缩略图实时反映所选主题的独立明暗调色，不能仍显示固定黑白示意。
      const preview = control.querySelector(".appearance-mode-preview"),
        sidebar = control.querySelector(".appearance-mode-sidebar");
      sidebar.style.opacity = "1";
      if (mode === "auto") {
        preview.style.background = `linear-gradient(to right,${modeColors.light.bg} 50%,${modeColors.dark.bg} 50%)`;
        sidebar.style.background = `linear-gradient(to right,${modeColors.light.side} 50%,${modeColors.dark.side} 50%)`;
        preview.style.color = modeColors[appearance.theme].text;
      } else {
        preview.style.background = modeColors[mode].bg;
        preview.style.color = modeColors[mode].text;
        sidebar.style.background = modeColors[mode].side;
      }
    }
    const contrast = appearance.colors[appearance.theme].contrast;
    const label = `${contrast}%`;
    contrastInput.value = String(contrast);
    contrastInput.setAttribute("aria-valuetext", label);
    contrastOutput.textContent = label;
    // 滑块填充按 0～100 的跨度归一化，两个端点恰好为 0% 和 100%。
    contrastInput.style.setProperty(
      "--range-fill",
      `${((contrast - appearanceContrastMin) / (appearanceContrastMax - appearanceContrastMin)) * 100}%`,
    );
  };
  const sync = () => {
    syncThemePreviews();
    syncAutomaticLightSetting();
    setSelectValue(find("#appearance-project-thread-limit"), String(appearance.projectThreadLimit));
    syncLiveThreadLimit();
    syncSendPreferences();
    find("#appearance-project-thread-limit").disabled = !getConnected() || !sharedSettingsWritable(session);
    find("#appearance-conversation-width").disabled = !getConnected() || !sharedSettingsWritable(session);
    const hasBackground = !!remoteBackground.dataUrl;
    backgroundAction.disabled = remoteBackgroundBusy;
    backgroundAction.replaceChildren(icon(hasBackground ? "trash" : "image"), element("span", "", hasBackground ? "移除" : "上传"));
    resetButton.disabled = remoteBackgroundBusy;
    find("#appearance-background-preview").hidden = !hasBackground;
    find("#appearance-background-name").textContent = remoteBackground.name;
    if (hasBackground && find("#appearance-background-thumbnail").getAttribute("src") !== remoteBackground.dataUrl)
      find("#appearance-background-thumbnail").src = remoteBackground.dataUrl;
    if (!hasBackground) find("#appearance-background-thumbnail").removeAttribute("src");
    backgroundOpacityInput.disabled = remoteBackgroundBusy || !hasBackground;
    syncBackgroundOpacity();
    find("#appearance-background-fit").disabled = remoteBackgroundBusy || !hasBackground;
    setSelectValue(find("#appearance-background-fit"), appearance.backgroundFit);
    find("#appearance-background-status").hidden = !remoteBackgroundError;
    find("#appearance-background-status").textContent = remoteBackgroundError;
    for (const { name, swatch, syncValue } of colorControls) {
      const color = getColor(name);
      swatch.style.setProperty("--swatch", color);
      syncValue();
      swatch.setAttribute("aria-description", color.toUpperCase());
      if (activePopup?.trigger === swatch) activePopup.syncColor?.(color);
    }
    if (document.activeElement !== find("#appearance-font")) find("#appearance-font").value = appearance.fontSize;
    const nextThemeOptions = themePresetOptions();
    const nextThemeSignature = nextThemeOptions.map(option => `${option.value}\u0000${option.label}`).join("\u0001");
    if (nextThemeSignature !== renderedThemeOptionsSignature) {
      renderedThemeOptionsSignature = nextThemeSignature;
      setSelectOptions(find("#appearance-preset"), nextThemeOptions);
    }
    setSelectValue(find("#appearance-preset"), appearance.themePreset);
    for (const [id, value] of [
      ["ui-font", appearance.uiFont],
      ["code-font", appearance.codeFont],
    ])
      setSelectValue(find(`#appearance-${id}`), value);
    for (const [id, value] of [
      ["code-font-size", appearance.codeFontSize],
      ["conversation-width", appearance.conversationWidth],
    ]) {
      const control = find(`#appearance-${id}`);
      if (document.activeElement !== control) control.value = value;
    }
    setSelectValue(find("#appearance-ui-font-weight"), appearance.uiFontWeight);
    setSelectValue(find("#appearance-code-font-weight"), appearance.codeFontWeight);
    renderSessionInstances();
    const readingFontSize = currentFileReadingFontSize();
    if (document.activeElement !== find("#appearance-file-reading-font")) find("#appearance-file-reading-font").value = readingFontSize;
    find("#appearance-file-reading-font-reset").disabled = readingFontSize === fileReadingFontDefault;
  };
  sync.lightReading = syncAutomaticLightSetting.lightReading;
  setSyncAppearanceThemeControls(sync);
  let settingsInstance = "";
  // 权限、自定义指令等仅支持已安装实例的子页与悬停预读统一经 installedSessionInstances() 过滤未安装默认槽位。
  const preferredInstalledSettingsInstance = () => {
    const installed = installedSessionInstances();
    if (settingsInstance && installed.some(item => item.id === settingsInstance && !item.error)) return settingsInstance;
    const remembered = readRememberedSettingsInstance();
    if (remembered && installed.some(item => item.id === remembered && !item.error)) return remembered;
    return installed.find(item => !item.error)?.id || "";
  };
  const permissionCache = settingsPageCache("permissions"),
    instructionCache = settingsPageCache("instructions");
  const remoteSettings = mountRemoteSettings(screen, {
    cache: instructionCache,
    loadInstances: settingsEnvironments,
    preferredInstance: preferredInstalledSettingsInstance,
  });
  const instancePermissions = mountInstancePermissions({
    page: find("#instance-permissions"),
    element,
    selectControl,
    setSelectOptions,
    setSelectValue,
    api,
    getInstances: availableSessionInstances,
    readOnly: () => !session || session.readOnly || !getConnected(),
    authorizationScope: () => privateInputScope(session),
    cache: permissionCache,
    confirmReload: () => confirmAction("重新读取实例权限", "当前未保存的权限修改将被原生配置替换。", "重新读取"),
    onLoaded: rememberInstancePermissionCatalog,
    onSaved(id, result) {
      rememberInstancePermissionCatalog(id, result);
      updateComposer();
    },
  });
  const typesPageSection = find("#appearance-types-page");
  const typesPageHeading = find("#appearance-types-heading");
  const typesPageTitle = find("#appearance-types-title");
  const typesPageInstanceTag = find("#appearance-types-instance-tag");
  const typesPageDescription = find("#appearance-types-description");
  // 用户要求按方案 B：从会话实例进入 API 设置子页时，外层顶部主标题原地切为「API 设置」（右侧附当前实例标识）
  // 并隐藏「按实例管理…」说明块；返回会话实例页、保存完成或销毁页面时同步还原。
  const syncTypesApiHeader = apiTarget => {
    const active = !!apiTarget;
    typesPageHeading?.classList.toggle("is-api-subpage", active);
    if (typesPageTitle) typesPageTitle.textContent = active ? "API 设置" : "会话实例";
    if (typesPageDescription) typesPageDescription.hidden = active;
    if (typesPageSection) {
      typesPageSection.setAttribute("aria-label", active ? "API 设置" : "会话实例");
      if (active) typesPageSection.scrollTop = 0;
    }
    if (typesPageInstanceTag) {
      if (active) {
        const glyph = icon(apiTarget.backend);
        glyph.classList.add("instance-settings-brand");
        glyph.dataset.backend = apiTarget.backend;
        typesPageInstanceTag.replaceChildren(glyph, document.createTextNode(apiTarget.label || ""));
        typesPageInstanceTag.hidden = false;
      } else {
        typesPageInstanceTag.replaceChildren();
        typesPageInstanceTag.hidden = true;
      }
    }
  };
  const instancePages = new Map(
    instanceSettingPages.map(page => [
      page.id,
      mountInstanceSettingsPage({
        page: find(`#appearance-${page.id}-settings`),
        section: page.section,
        getSelectedInstance: () => settingsInstance,
        setSelectedInstance: value => {
          settingsInstance = value;
        },
        ...(page.id === "types"
          ? {
              apiTitleElement: typesPageTitle,
              onApiSettingsChange: syncTypesApiHeader,
            }
          : {}),
      }),
    ]),
  );
  const shortcutsSettings = mountShortcuts(find("#appearance-shortcuts-settings"));
  const namingSettings = mountConversationNaming(find("#appearance-naming-settings"));
  mcpSettings = mountMcpSettings(find("#appearance-mcp-settings"));
  skillsSettings = mountSkillsSettings(find("#appearance-skills-settings"));
  // 用户要求可提前准备的设置按操作意图预读：只在导航悬停或聚焦时准备目标，不因打开设置扫描全部 CLI。
  for (const [id, prepare] of [
    [
      "permissions",
      () => {
        const target = preferredInstalledSettingsInstance();
        return target ? permissionCache.read(target, { background: true }) : null;
      },
    ],
    [
      "instructions",
      () => {
        const target = preferredInstalledSettingsInstance();
        return target ? instructionCache.read(target, { background: true }) : null;
      },
    ],
    [
      "naming",
      () => {
        const id = sharedSettingsState.settings.conversationNaming?.instanceId;
        const namingReady = !!id && installedSessionInstances().some(item => item.id === id && item.ready && !item.error);
        return Promise.all([
          settingsPageCache("naming-info").read("", { background: true }),
          namingReady ? settingsPageCache("naming-models").read(id, { background: true }) : null,
        ]);
      },
    ],
    ["mcp", () => mcpSettings.preload()],
    ["skills", () => skillsSettings.preload()],
  ]) {
    const entry = find(`#appearance-${id}-entry`);
    entry.onpointerenter = entry.onfocus = () => {
      if (isOpen() && getConnected() && session && privateInputScope(session) === sharedSettingsState.scope)
        void Promise.resolve(prepare()).catch(() => {});
    };
  }
  sync();
  contrastInput.oninput = () => {
    const value = contrastInput.valueAsNumber,
      palette = appearance.colors[appearance.theme];
    if (!Number.isInteger(value) || value < appearanceContrastMin || value > appearanceContrastMax || value === palette.contrast) return;
    palette.contrast = value;
    recordAppearanceColorOverride(appearance.themePreset, appearance.theme, "contrast", value);
    // 拖动时只同步主题预览和百分比，不重复刷新无关设置项。
    applyAppearance(true);
    syncThemePreviews();
  };
  // 用户要求普通设置改动即保存；输入校验和原有共享设置回执不依赖页面返回或“完成”按钮。
  const conversationWidth = find("#appearance-conversation-width");
  const conversationWidthCopy = conversationWidth.closest(".appearance-field").firstElementChild;
  const showConversationWidthError = appearanceInputFeedback(
    conversationWidth,
    conversationWidthCopy,
    `请输入 ${conversationWidthMin}～${conversationWidthMax}px 的整数。`,
  );
  const validateConversationWidth = () => {
    const value = Number(conversationWidth.value);
    const valid = Number.isInteger(value) && value >= conversationWidthMin && value <= conversationWidthMax;
    conversationWidth.setAttribute("aria-invalid", String(!valid));
    showConversationWidthError(!valid);
    return valid;
  };
  conversationWidth.oninput = validateConversationWidth;
  conversationWidth.onchange = () => {
    if (!validateConversationWidth()) {
      conversationWidth.value = appearance.conversationWidth;
      validateConversationWidth();
      return;
    }
    void saveSharedSettings({ conversationWidth: Number(conversationWidth.value) }).catch(error => {
      if (isOpen()) sync();
      notice(error.message, true);
    });
  };
  find("#appearance-preset").onchange = event => {
    if (!selectAppearanceThemePreset(event.target.value)) return;
    applyAppearance(true);
    sync();
  };
  for (const [id, key] of [
    ["ui-font", "uiFont"],
    ["code-font", "codeFont"],
  ])
    find(`#appearance-${id}`).onchange = event => {
      const value = event.target.value.trim();
      if (!validFontFamily(value)) {
        event.target.value = appearance[key];
        return;
      }
      appearance[key] = value;
      applyAppearance(true);
    };
  for (const [id, key] of [
    ["ui-font-weight", "uiFontWeight"],
    ["code-font-weight", "codeFontWeight"],
  ])
    find(`#appearance-${id}`).onchange = event => {
      const value = Number(event.target.value);
      if (![400, 500, 600].includes(value)) {
        event.target.value = appearance[key];
        return;
      }
      appearance[key] = value;
      applyAppearance(true);
    };
  find("#appearance-project-thread-limit").onchange = event => {
    void saveSharedSettings({ projectThreadLimit: Number(event.target.value) }).catch(error => {
      if (isOpen()) sync();
      notice(error.message, true);
    });
  };
  find("#appearance-background-input").onchange = async event => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || remoteBackgroundBusy) return;
    const operation = setRemoteBackgroundOperation(remoteBackgroundOperation + 1);
    setRemoteBackgroundBusy(true);
    setRemoteBackgroundError("");
    syncAppearanceThemeControls?.();
    try {
      const dataUrl = await readRemoteBackgroundFile(file);
      const record = { dataUrl, name: file.name || "背景图片" };
      await writeRemoteBackground(record);
      if (operation !== remoteBackgroundOperation) return;
      setRemoteBackground(record);
      syncRemoteBackground();
    } catch (error) {
      if (operation === remoteBackgroundOperation) setRemoteBackgroundError(error.message || "背景图片保存失败。");
    } finally {
      if (operation === remoteBackgroundOperation) {
        setRemoteBackgroundBusy(false);
        syncAppearanceThemeControls?.();
      }
    }
  };
  backgroundAction.onclick = async () => {
    if (remoteBackgroundBusy) return;
    if (!remoteBackground.dataUrl) {
      find("#appearance-background-input").click();
      return;
    }
    const operation = setRemoteBackgroundOperation(remoteBackgroundOperation + 1);
    setRemoteBackgroundBusy(true);
    setRemoteBackgroundError("");
    syncAppearanceThemeControls?.();
    try {
      await deleteRemoteBackground();
      if (operation !== remoteBackgroundOperation) return;
      setRemoteBackground({ dataUrl: "", name: "" });
      syncRemoteBackground();
    } catch (error) {
      if (operation === remoteBackgroundOperation) setRemoteBackgroundError(error.message || "背景图片移除失败。");
    } finally {
      if (operation === remoteBackgroundOperation) {
        setRemoteBackgroundBusy(false);
        syncAppearanceThemeControls?.();
      }
    }
  };
  find("#appearance-background-fit").onchange = event => {
    appearance.backgroundFit = event.target.value;
    applyAppearance(true);
    sync();
  };
  for (const [id, key, min, max] of [
    ["font", "fontSize", 10, fontSizeMax],
    ["code-font-size", "codeFontSize", 8, fontSizeMax],
    ["file-reading-font", "fileReadingFontSize", fileReadingFontMin, fileReadingFontMax],
  ]) {
    const input = find(`#appearance-${id}`);
    const copy = input.closest(".appearance-field").firstElementChild;
    bindAppearanceFontSize(
      input,
      min,
      max,
      () => (key === "fileReadingFontSize" ? currentFileReadingFontSize() : appearance[key]),
      value => {
        appearance[key] = value;
        applyAppearance(true);
        sync();
      },
      appearanceInputFeedback(input, copy, `范围 ${min}～${max}px 整数`),
    );
  }
  find("#appearance-file-reading-font-reset").onclick = () => {
    appearance.fileReadingFontSize = fileReadingFontDefault;
    applyAppearance(true);
    sync();
  };
  resetButton.onclick = async () => {
    if (remoteBackgroundBusy || !isOpen()) return;
    const scope = privateInputScope(session);
    // 用户要求外观恢复先二次确认；名称明确为“恢复默认外观”，只恢复当前客户端外观，不重置共享设置。
    if (
      !(await confirmAction("恢复默认外观", "将恢复当前客户端的默认配色、字体和字号，并移除背景图片。是否继续？", "恢复默认外观", true)) ||
      remoteBackgroundBusy ||
      !isOpen() ||
      scope !== privateInputScope(session)
    )
      return;
    const operation = setRemoteBackgroundOperation(remoteBackgroundOperation + 1);
    setRemoteBackgroundBusy(true);
    setRemoteBackgroundError("");
    sync();
    try {
      await deleteRemoteBackground();
      if (operation !== remoteBackgroundOperation) return;
      setRemoteBackground({ dataUrl: "", name: "" });
      const shared = Object.fromEntries(
        ["conversationWidth", "projectThreadLimit", "liveThreadCacheLimit", "sessionTypes", "sessionInstances", "sessionFilter"].map(
          key => [key, appearance[key]],
        ),
      );
      clearPendingThemeOverrides();
      setAppearance({ ...defaultAppearance(appearance.theme), ...shared });
      applyAppearance(true);
      projectVisibleThreadCounts.clear();
      renderSidebar();
      updateComposer();
      sessionMenu?.close();
      void loadSidebar(null, { fresh: true }).catch(error => notice(error.message, true));
    } catch (error) {
      if (operation === remoteBackgroundOperation) setRemoteBackgroundError(error.message || "恢复默认外观失败。");
    } finally {
      if (operation === remoteBackgroundOperation) {
        setRemoteBackgroundBusy(false);
        syncAppearanceThemeControls?.();
      }
    }
  };
  const unsubscribeShared = subscribeSharedSettings(change => {
    if (!isOpen()) return;
    sync();
    // 原生通知服务可能先收到相同设置；页面须直接使用共享快照，不能等待本机再次发出变更事件。
    activeNotificationPage?.syncShared();
    activeNotificationPage?.setBusy(notificationOperations > 0);
    if (change.instance) {
      if (!find("#appearance-permissions-page").hidden) instancePermissions.refreshInstance(change.instanceId);
      if (change.instructionsChanged !== false && !find("#appearance-instructions-page").hidden)
        remoteSettings.refreshInstance(change.instanceId);
    }
  });
  stopSelectSizing = installSettingsSelectWidths(screen);
  // 用户要求可行时提前准备实例设置；只预读本次当前实例，点击实例页时复用缓存或同一请求，不扫描其他 CLI。
  if (session && getConnected()) void instancePages.get("types").show();
  find("#appearance-title").focus({ preventScroll: true });
  return () => {
    if (disposed) return;
    disposed = true;
    stopSelectSizing();
    clearLeaveWait();
    screen.inert = false;
    delete screen.dataset.settingsLeaving;
    loginMobileMedia?.removeEventListener("change", syncLoginLayout);
    if (ownsPopup()) closePopup();
    unsubscribeShared();
    shortcutsSettings?.dispose?.();
    remoteSettings.dispose();
    namingSettings.dispose();
    mcpSettings.dispose();
    skillsSettings.dispose();
    instancePermissions.dispose();
    for (const page of instancePages.values()) page.dispose();
    if (syncAppearanceThemeControls === sync) setSyncAppearanceThemeControls(null);
    clearNotificationPage();
    window.removeEventListener("elves-pwa-state", onPwaStateChange);
    window.removeEventListener("elves-native-back", onNativeBack, true);
    window.removeEventListener("keydown", onAppearanceEscape, true);
    screen.replaceChildren();
  };
}
