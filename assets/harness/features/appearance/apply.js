// 外观应用：把主题、字体与背景应用到页面，自动主题的光感切换与设置挂载，以及外观启动；外观状态、默认值与背景存储在 theme.js。

import { isAndroidContainer, subscribeAndroidAmbientLight, syncAndroidSystemBars } from "../../platform.js";
import {
  BACKGROUND_PRESET_CUSTOM,
  BACKGROUND_PRESET_NONE,
  ambientLightStatus,
  appearance,
  appearanceButtonColor,
  appearanceRuntime,
  appearanceThemeColors,
  automaticAppearanceTheme,
  automaticThemeAtNight,
  automaticThemeLightLuxMax,
  automaticThemeLightLuxMin,
  automaticThemeStableMs,
  beginThemeDiagnosticTransition,
  clearThemeDiagnosticTimers,
  consumeRepairedThemeFallback,
  currentAutomaticThemeLightLux,
  currentFileReadingFontSize,
  defaultAppearance,
  defaultCodeFont,
  defaultUiFont,
  deleteRemoteBackground,
  finishThemeDiagnosticTransition,
  fontStack,
  hasKnownCustomRemoteBackground,
  hasSavedAppearancePalette,
  isBuiltinThemesLoaded,
  listAppearanceThemes,
  listBuiltinBackgroundPresets,
  loadBuiltinThemes,
  localAppearance,
  observeAutomaticThemeShift,
  observeThemeLight,
  persistLegacyPaletteOverrideMigration,
  readRemoteBackground,
  reconcileAppearanceWithThemes,
  recordAppearanceColorOverride,
  recordThemeDiagnostic,
  rememberCustomRemoteBackgroundPresence,
  remoteBackground,
  remoteBackgroundDataPattern,
  resetAutomaticThemeCompensation,
  resolveActiveBackground,
  resolveThemePalette,
  selectAppearanceThemePreset,
  setAmbientLightStatus,
  setAppearance,
  setAutomaticThemeCandidate,
  setAutomaticThemeLightDrop,
  setAutomaticThemeLuxShift,
  setAutomaticThemeShiftProbe,
  setRemoteBackground,
  setRemoteBackgroundError,
  setRemoteBackgroundOperation,
  writeRemoteBackground,
} from "./theme.js";
import { hydrateCachedBuiltinThemes } from "./theme-files.js";

let appearanceTransition = null;

function queryNode(selector) {
  return typeof document !== "undefined" && typeof document.querySelector === "function" ? document.querySelector(selector) : null;
}

function createEl(tag, className = "", text = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function syncProductLogos(theme) {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return;
  const href = theme === "light" ? "/icons/elves-logo-light.svg" : "/icons/elves-logo.svg";
  for (const node of document.querySelectorAll("img.brand-mark[data-brand-theme-sync='true']")) {
    if (node.getAttribute("src") !== href) node.setAttribute("src", href);
  }
}

function emitAppearanceNotice(message, error = false) {
  if (typeof globalThis.dispatchEvent === "function" && typeof CustomEvent === "function") {
    globalThis.dispatchEvent(new CustomEvent("elves-notice", { detail: { message, error: Boolean(error) } }));
  }
}

function isLightHexColor(hex) {
  if (typeof hex !== "string" || !/^#[0-9a-f]{6}$/i.test(hex.trim())) return true;
  const value = hex.trim();
  const r = parseInt(value.slice(1, 3), 16);
  const g = parseInt(value.slice(3, 5), 16);
  const b = parseInt(value.slice(5, 7), 16);
  return r * 299 + g * 587 + b * 114 > 128000;
}

function sampleRegionIsLight(ctx, width, startY, rowCount) {
  const safeRows = Math.max(1, rowCount);
  const data = ctx.getImageData(0, startY, width, safeRows).data;
  let total = 0;
  let pixels = 0;
  for (let index = 0; index < data.length; index += 4) {
    total += data[index] * 299 + data[index + 1] * 587 + data[index + 2] * 114;
    pixels += 1;
  }
  return pixels > 0 ? total / pixels > 128000 : true;
}

function readSafeAreaPx(name, fallback) {
  const raw = typeof document !== "undefined" ? document.documentElement?.style?.getPropertyValue?.(name) : "";
  const parsed = parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// 按当前主题底色、背景图片、铺法（cover/contain）与透明度在离屏小画布合成顶部状态栏与底部导航栏采样带，
// 分别计算真实可见亮度以决定 Android 系统栏图标明暗；无图片或图片未就绪时回退纯底色亮度。
export function computeAndroidSystemBarLights(background, image = queryNode("#remote-background")) {
  const baseLight = isLightHexColor(background);
  const activeBackground = resolveActiveBackground(appearance.backgroundPreset, remoteBackground);
  if (!activeBackground?.src || !image || !image.complete || !(image.naturalWidth > 0) || !(image.naturalHeight > 0)) {
    return { statusBarLight: baseLight, navigationBarLight: baseLight };
  }
  const alpha = Math.min(1, Math.max(0, Number(appearance.backgroundOpacity || 0) / 100));
  if (alpha <= 0 || typeof document === "undefined" || typeof document.createElement !== "function") {
    return { statusBarLight: baseLight, navigationBarLight: baseLight };
  }
  try {
    const vw = Math.max(1, Number(globalThis.innerWidth) || 390);
    const vh = Math.max(1, Number(globalThis.innerHeight) || 844);
    const cw = 48;
    const ch = Math.min(96, Math.max(48, Math.round((cw * vh) / vw)));
    const canvas = document.createElement("canvas");
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext?.("2d", { willReadFrequently: true }) || canvas.getContext?.("2d");
    if (!ctx) return { statusBarLight: baseLight, navigationBarLight: baseLight };
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, cw, ch);
    const iw = image.naturalWidth;
    const ih = image.naturalHeight;
    const fit = appearance.backgroundFit === "contain" ? "contain" : "cover";
    const scale = fit === "contain" ? Math.min(vw / iw, vh / ih) : Math.max(vw / iw, vh / ih);
    const dw = iw * scale;
    const dh = ih * scale;
    const dx = (vw - dw) / 2;
    const dy = (vh - dh) / 2;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.drawImage(image, (dx * cw) / vw, (dy * ch) / vh, (dw * cw) / vw, (dh * ch) / vh);
    ctx.restore();
    const topRatio = Math.min(0.14, Math.max(0.04, readSafeAreaPx("--android-safe-top", 32) / vh));
    const bottomRatio = Math.min(0.12, Math.max(0.03, readSafeAreaPx("--android-safe-bottom", 24) / vh));
    const topRows = Math.max(2, Math.round(ch * topRatio));
    const bottomRows = Math.max(2, Math.round(ch * bottomRatio));
    return {
      statusBarLight: sampleRegionIsLight(ctx, cw, 0, topRows),
      navigationBarLight: sampleRegionIsLight(ctx, cw, Math.max(0, ch - bottomRows), bottomRows),
    };
  } catch {
    return { statusBarLight: baseLight, navigationBarLight: baseLight };
  }
}

function syncCurrentAndroidSystemBars(background = appearance.colors[appearance.theme]?.background) {
  if (typeof background !== "string") return false;
  return syncAndroidSystemBars(background, computeAndroidSystemBarLights(background));
}

// 用户要求背景图片覆盖整个工作区（含设置页、远程会话等功能页及会话栏）：
// 桌面端全部非叠层容器透过透明底或 --side-tint 共用顶层 #remote-background（仅绘制一次）；
// 移动端固定抽屉（#session-sidebar）、关联会话整页（.workspace.related-session-view>.conversation）及独立工具整页（.session-tools-screen）
// 须保留不透明 var(--bg) 遮挡底层页面，因此按需在其内部镜像挂载 .remote-background-layer 同步底图、铺法与透明度（桌面端 CSS 隐藏不绘制）。
export function syncRemoteBackground() {
  const image = queryNode("#remote-background");
  if (!image) return;
  const activeBackground = resolveActiveBackground(appearance.backgroundPreset, remoteBackground);
  const activeSrc = activeBackground?.src || "";
  const hasBackground = Boolean(activeSrc);
  const opacity = String(appearance.backgroundOpacity / 100);
  const fit = appearance.backgroundFit;
  if (typeof document !== "undefined" && document.documentElement?.dataset) {
    document.documentElement.dataset.hasBackground = String(hasBackground);
  }
  image.hidden = !hasBackground;
  image.style.opacity = opacity;
  image.style.objectFit = fit;
  if (hasBackground) {
    if (!image._elvesSystemBarsLoadBound && typeof image.addEventListener === "function") {
      image._elvesSystemBarsLoadBound = true;
      image.addEventListener("load", () => syncCurrentAndroidSystemBars());
    }
    if (image.getAttribute("src") !== activeSrc) image.src = activeSrc;
  } else image.removeAttribute("src");
  syncOverlayBackgroundLayers(hasBackground, activeSrc, opacity, fit);
  syncOverlayBackgroundObserver(hasBackground);
  if (typeof syncCurrentAndroidSystemBars === "function") syncCurrentAndroidSystemBars();
}
function overlayBackgroundHosts() {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return [];
  const hosts = [];
  for (const node of document.querySelectorAll("#session-sidebar, .workspace > .conversation, .session-tools-screen, .appearance-screen")) {
    if (node.classList?.contains?.("session-tools-screen") && node.closest?.(".workspace-reader-view")) continue;
    hosts.push(node);
  }
  return hosts;
}
function syncOverlayBackgroundLayers(hasBackground, dataUrl, opacity, fit) {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return;
  if (!hasBackground) {
    for (const layer of document.querySelectorAll("img.remote-background-layer")) layer.remove();
    return;
  }
  for (const host of overlayBackgroundHosts()) {
    let layer = null;
    for (const child of host.children || []) {
      if (child.tagName === "IMG" && child.classList?.contains?.("remote-background-layer")) {
        layer = child;
        break;
      }
    }
    if (!layer && typeof document.createElement === "function") {
      layer = document.createElement("img");
      layer.className = "remote-background-layer";
      layer.alt = "";
      layer.setAttribute?.("aria-hidden", "true");
      if (typeof host.prepend === "function") host.prepend(layer);
      else if (typeof host.insertBefore === "function") host.insertBefore(layer, host.firstChild || null);
      else host.append?.(layer);
    }
    if (!layer) continue;
    layer.hidden = false;
    layer.style.opacity = opacity;
    layer.style.objectFit = fit;
    if (layer.getAttribute?.("src") !== dataUrl) layer.src = dataUrl;
  }
}
function mayContainOverlayBackgroundHost(node) {
  if (!node || node.nodeType !== 1) return false;
  if (node.id === "session-sidebar") return true;
  const classes = node.classList;
  if (!classes?.contains) return false;
  return classes.contains("session-tools-screen") || classes.contains("appearance-screen") || classes.contains("workspace") || classes.contains("remote-shell");
}
function disconnectOverlayBackgroundObserver() {
  syncRemoteBackground._overlayObserver?.disconnect?.();
  syncRemoteBackground._overlayObserver = null;
}
function syncOverlayBackgroundObserver(hasBackground) {
  if (!hasBackground || typeof document === "undefined" || typeof MutationObserver !== "function") {
    disconnectOverlayBackgroundObserver();
    return;
  }
  if (syncRemoteBackground._overlayObserver) return;
  const root = document.getElementById?.("app") || document.querySelector?.("#app");
  if (!root) return;
  const observer = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes || []) {
        if (mayContainOverlayBackgroundHost(node)) {
          const activeBackground = resolveActiveBackground(appearance.backgroundPreset, remoteBackground);
          const activeSrc = activeBackground?.src || "";
          syncOverlayBackgroundLayers(Boolean(activeSrc), activeSrc, String(appearance.backgroundOpacity / 100), appearance.backgroundFit);
          return;
        }
      }
    }
  });
  observer.observe(root, { childList: true, subtree: true });
  syncRemoteBackground._overlayObserver = observer;
}
function applyAutomaticAppearance(save = false, { immediate = false, reason = "timer", now = Date.now() } = {}) {
  if (appearance.themeMode !== "auto") {
    resetAutomaticThemeCompensation();
    return false;
  }
  const android = isAndroidContainer();
  // 用户要求 PC 端与独立 Harness 网页按系统颜色即时切换自动主题，仅 Android App 使用时间、光照偏移补偿与 5 秒稳定防抖。
  const night = android && automaticThemeAtNight();
  if (!night && (appearanceRuntime.automaticThemeShiftProbe || appearanceRuntime.automaticThemeLuxShift || appearanceRuntime.automaticThemeLightDrop)) {
    resetAutomaticThemeCompensation();
  }
  if (android) observeAutomaticThemeShift(now, reason);
  const next = automaticAppearanceTheme();
  if (next === appearance.theme) {
    if (appearanceRuntime.automaticThemeCandidate)
      recordThemeDiagnostic("theme.decision", {
        targetTheme: appearanceRuntime.automaticThemeCandidate.theme,
        decision: "cancelled",
        reason,
        durationMs: Math.max(0, now - appearanceRuntime.automaticThemeCandidate.since),
      });
    setAutomaticThemeCandidate(null);
    return false;
  }
  if (android && !immediate) {
    if (appearanceRuntime.automaticThemeCandidate?.theme !== next) {
      setAutomaticThemeCandidate({ theme: next, since: now, reason });
      recordThemeDiagnostic("theme.decision", { targetTheme: next, decision: "pending", reason, stableMs: automaticThemeStableMs });
      return false;
    }
    if (now - appearanceRuntime.automaticThemeCandidate.since < automaticThemeStableMs) return false;
  }
  const stableDurationMs = appearanceRuntime.automaticThemeCandidate ? Math.max(0, now - appearanceRuntime.automaticThemeCandidate.since) : 0;
  const previousTheme = appearance.theme;
  const transition = beginThemeDiagnosticTransition(next, reason);
  setAutomaticThemeCandidate(null);
  appearance.theme = next;
  if (android && night && next === "dark" && previousTheme === "light") {
    setAutomaticThemeLuxShift(0);
    setAutomaticThemeLightDrop(0);
    setAutomaticThemeShiftProbe(
      ambientLightStatus.supported && Number.isFinite(ambientLightStatus.lux)
        ? { target: "dark", lux: ambientLightStatus.lux, since: now, observed: false }
        : null,
    );
  } else if (android && night && next === "light" && previousTheme === "dark") {
    setAutomaticThemeLuxShift(0);
    setAutomaticThemeLightDrop(0);
    setAutomaticThemeShiftProbe(
      ambientLightStatus.supported && Number.isFinite(ambientLightStatus.lux)
        ? { target: "light", lux: ambientLightStatus.lux, since: now, observed: false }
        : null,
    );
  }
  applyAppearance(save);
  appearanceRuntime.syncAppearanceThemeControls?.();
  recordThemeDiagnostic("theme.decision", {
    targetTheme: next,
    decision: "applied",
    reason,
    stableMs: automaticThemeStableMs,
    durationMs: stableDurationMs,
  });
  finishThemeDiagnosticTransition(transition);
  return true;
}
export function setAppearanceThemeMode(mode, { theme = null } = {}) {
  if (!["auto", "manual"].includes(mode)) return;
  const previousTheme = appearance.theme,
    previousMode = appearance.themeMode;
  // 用户主动选择模式或修改阈值时重置采样补偿；估计偏移只保留在当前页面内存中。
  resetAutomaticThemeCompensation();
  appearance.themeMode = mode;
  if (mode === "auto") appearance.theme = automaticAppearanceTheme();
  // 用户要求自动/浅色/深色三个预览选项；浅色和深色仍沿用原有 manual 存储与自动模式切换约束。
  else if (["light", "dark"].includes(theme)) appearance.theme = theme;
  const transition =
    previousMode !== mode || previousTheme !== appearance.theme
      ? beginThemeDiagnosticTransition(appearance.theme, "manual", { previousTheme, previousMode })
      : null;
  applyAppearance(true);
  appearanceRuntime.syncAppearanceThemeControls?.();
  finishThemeDiagnosticTransition(transition);
  recordThemeDiagnostic("theme.snapshot", { reason: "manual" });
}
export function setAutomaticThemeLightLux(value) {
  if (!Number.isInteger(value) || value < automaticThemeLightLuxMin || value > automaticThemeLightLuxMax) return false;
  if (appearance.automaticThemeLightLux === value) return true;
  appearance.automaticThemeLightLux = value;
  // 用户调整阈值后清除采样补偿并重新累计 5 秒，不能沿用旧候选；暗色阈值和昼夜范围继续沿用原规则。
  resetAutomaticThemeCompensation();
  applyAutomaticAppearance(false, { reason: "manual" });
  applyAppearance(true);
  appearanceRuntime.syncAppearanceThemeControls?.();
  recordThemeDiagnostic("theme.snapshot", { reason: "manual" });
  return true;
}
export function mountAutomaticThemeLightSetting(host) {
  // 用户要求光照阈值设置仅在 Android App 自动模式下显示；PC 端与独立 Harness 网页跟随系统颜色，不挂载此行。
  if (!isAndroidContainer()) {
    host.hidden = true;
    host.replaceChildren?.();
    const sync = () => {
      host.hidden = true;
    };
    sync.lightReading = () => {};
    return sync;
  }
  // 用户要求设置行统一使用非交互 div 容器，避免点击左侧标题误触右侧滑块；无障碍名称由 input aria-label 提供。
  const row = createEl("div", "appearance-field"),
    controls = createEl("span", "appearance-font");
  const input = createEl("input"),
    output = createEl("output");
  input.id = "appearance-auto-light-lux";
  input.type = "range";
  input.min = String(automaticThemeLightLuxMin);
  input.max = String(automaticThemeLightLuxMax);
  input.step = "1";
  input.setAttribute("aria-label", "切换浅色的光照阈值");
  input.setAttribute("aria-describedby", "appearance-auto-light-hint");
  output.setAttribute("for", input.id);
  controls.append(input, output);
  row.append(createEl("span", "", "光照阈值"), controls);
  const hint = createEl("p", "appearance-reading-font-hint");
  hint.id = "appearance-auto-light-hint";
  host.append(row, hint);
  const lightReading = () => {
    // 用户要求展示当前光照：保留最多两位小数，不套用阈值的 5～40 范围；缺少读数时不伪装成 0 lux。
    const lux = ambientLightStatus.lux;
    const current = ambientLightStatus.supported && Number.isFinite(lux) && lux >= 0 ? Number(lux.toFixed(2)) : "--";
    const text = `光线达到此数值后切换为浅色，当前 ${current} lux`;
    if (hint.textContent !== text) hint.textContent = text;
  };
  const sync = () => {
    const automatic = appearance.themeMode === "auto",
      value = currentAutomaticThemeLightLux();
    host.hidden = !automatic;
    input.disabled = !automatic;
    input.value = String(value);
    output.textContent = `${value} lux`;
    input.style.setProperty("--range-fill", `${((value - automaticThemeLightLuxMin) / (automaticThemeLightLuxMax - automaticThemeLightLuxMin)) * 100}%`);
    lightReading();
  };
  sync.lightReading = lightReading;
  input.oninput = () => setAutomaticThemeLightLux(Number(input.value));
  sync();
  return sync;
}
function systemPrefersHighContrast() {
  // 遵循系统 prefers-contrast: more（对齐 Apple Increase Contrast）：开启时主按钮自动升格为纯黑白 >= 4.5:1。
  try {
    return typeof matchMedia === "function" && Boolean(matchMedia("(prefers-contrast: more)")?.matches);
  } catch {
    return false;
  }
}
export function applyAppearance(save = false) {
  const root = document.documentElement;
  const palette = appearance.colors[appearance.theme];
  const { background } = palette;
  const customButtonColor = String(appearanceButtonColor(palette) !== null);
  const highContrast = systemPrefersHighContrast();
  const values = {
    // 所有入口、侧边页面及管理页继承同一套派生色；每次完整写入，不能残留上一主题的强调色或主按钮色。
    ...appearanceThemeColors(appearance.theme, palette, { highContrast }),
    "font-size": `${appearance.fontSize}px`,
    // 用户要求控件视觉层级对齐 Codex App：以界面字号 S 按 100% / 92.86% / 85.71% / 78.57% 一次四舍五入取整，
    // Select 触发器、普通按钮、输入框、输入区工具栏及菜单主文字共用 92.86%，紧凑控件与搜索框共用 85.71%，不得嵌套二次缩放。
    "control-font-size-lg": `${appearance.fontSize}px`,
    "control-font-size-md": `${Math.round(appearance.fontSize * 0.9286)}px`,
    "control-font-size-sm": `${Math.round(appearance.fontSize * 0.8571)}px`,
    "menu-font-size": `${Math.round(appearance.fontSize * 0.9286)}px`,
    "menu-description-font-size": `${Math.round(appearance.fontSize * 0.7857)}px`,
    "menu-search-font-size": `${Math.round(appearance.fontSize * 0.8571)}px`,
    "ui-font-family": fontStack(appearance.uiFont, defaultUiFont),
    "code-font-family": fontStack(appearance.codeFont, defaultCodeFont),
    "ui-font-weight": String(appearance.uiFontWeight),
    "code-font-weight": String(appearance.codeFontWeight),
    "code-font-size": `${appearance.codeFontSize}px`,
    "conversation-max-width": `${appearance.conversationWidth}px`,
    "file-reading-font-size": `${currentFileReadingFontSize()}px`,
  };
  const signature = JSON.stringify([appearance.theme, customButtonColor, highContrast, values]);
  const unchanged =
    signature === root.__elvesLastAppearanceSignature && root.dataset.theme === appearance.theme && root.dataset.customButtonColor === customButtonColor;
  if (unchanged && !save) {
    syncRemoteBackground();
    return;
  }
  const themeChanged = root.dataset.theme && root.dataset.theme !== appearance.theme;
  if (themeChanged) root.classList.add("theme-transition");
  root.dataset.theme = appearance.theme;
  // 管理页在当前调色提供独立按钮色时同步覆盖普通按钮，包括 Elver 预设；其他主题保留原有默认和悬停色。
  root.dataset.customButtonColor = customButtonColor;
  root.style.colorScheme = appearance.theme;
  if (!unchanged) {
    for (const [name, value] of Object.entries(values)) root.style.setProperty(`--${name}`, value);
    root.__elvesLastAppearanceSignature = signature;
  }
  if (themeChanged || appearanceTransition) settleAppearanceTransition(root);
  queryNode('meta[name="theme-color"]')?.setAttribute("content", background);
  syncProductLogos(appearance.theme);
  syncRemoteBackground();
  syncCurrentAndroidSystemBars(background);
  if (save) {
    try {
      localStorage.setItem("elves-web-appearance", JSON.stringify(localAppearance()));
    } catch {
      emitAppearanceNotice("外观已应用，但浏览器不允许保存；重新打开页面后将恢复默认。", true);
    }
  }
  if (!unchanged && typeof globalThis.dispatchEvent === "function" && typeof CustomEvent === "function") {
    globalThis.dispatchEvent(new CustomEvent("elves-appearance-changed", { detail: { theme: appearance.theme, themeMode: appearance.themeMode } }));
  }
}

function settleAppearanceTransition(root) {
  // 不按 300ms 定时截断：首帧延迟、反向切换和减少动态效果都以浏览器本次真正运行的过渡为准。
  const colors = root.getAnimations?.().filter(animation => animation.transitionProperty?.startsWith("--")) ?? [];
  const pending = Promise.allSettled(colors.map(animation => animation.finished));
  appearanceTransition = pending;
  void pending.then(() => {
    if (appearanceTransition !== pending) return;
    // 结束通知可能早于子控件应用最后一帧；先在停用二次过渡时完成布局，再恢复控件自己的动效。
    void root.offsetWidth;
    appearanceTransition = null;
    root.classList.remove("theme-transition");
  });
}

export function applyLoadedBuiltinThemes(result) {
  if (!result?.ok) return false;
  reconcileAppearanceWithThemes();
  applyAppearance(consumeRepairedThemeFallback());
  if (!result.failed?.length) persistLegacyPaletteOverrideMigration();
  appearanceRuntime.syncAppearanceThemeControls?.();
  return true;
}

// 启动时优先复用本机缓存的内置主题（免首屏 2-RTT 4 次主题请求，空闲时后台静默核对更新）、
// 应用外观，仅在存在自定义背景图或首次未建档时打开背景图 IDB，并开始自动主题与环境光订阅。
export function startAppearance() {
  const hydratedFromCache = hydrateCachedBuiltinThemes();
  if (hydratedFromCache) reconcileAppearanceWithThemes();
  applyAutomaticAppearance(false, { immediate: true, reason: "startup" });
  const waitingFirstLoad = !isBuiltinThemesLoaded() && !hasSavedAppearancePalette();
  if (waitingFirstLoad) {
    // 首次无本地色板缓存时先同步明暗模式，待内置主题文件就绪后一次性应用默认主题，避免先闪中性兜底色再切 Elver。
    const root = document.documentElement;
    root.dataset.theme = appearance.theme;
    root.style.colorScheme = appearance.theme;
    syncProductLogos(appearance.theme);
    syncRemoteBackground();
    syncCurrentAndroidSystemBars(appearance.colors[appearance.theme]?.background);
  } else {
    applyAppearance(consumeRepairedThemeFallback());
    if (hydratedFromCache) persistLegacyPaletteOverrideMigration();
  }
  if (!isBuiltinThemesLoaded()) {
    void loadBuiltinThemes().then(applyLoadedBuiltinThemes);
  } else if (hydratedFromCache) {
    // 命中本地主题缓存后延后 4s 后台静默核对内置主题更新，避免与首屏 API 抢占带宽和连接槽。
    setTimeout(() => {
      void loadBuiltinThemes({ force: true }).then(applyLoadedBuiltinThemes);
    }, 4000);
  }
  recordThemeDiagnostic("theme.snapshot", { reason: "startup" });
  if (hasKnownCustomRemoteBackground() !== "0") {
    const initialRemoteBackgroundOperation = setRemoteBackgroundOperation(appearanceRuntime.remoteBackgroundOperation + 1);
    void readRemoteBackground()
      .then(record => {
        if (initialRemoteBackgroundOperation !== appearanceRuntime.remoteBackgroundOperation) return;
        if (record && typeof record.dataUrl === "string" && remoteBackgroundDataPattern.test(record.dataUrl)) {
          rememberCustomRemoteBackgroundPresence(true);
          setRemoteBackground({ dataUrl: record.dataUrl, name: String(record.name || "背景图片") });
        } else {
          rememberCustomRemoteBackgroundPresence(false);
        }
        syncRemoteBackground();
        appearanceRuntime.syncAppearanceThemeControls?.();
      })
      .catch(() => {
        if (initialRemoteBackgroundOperation !== appearanceRuntime.remoteBackgroundOperation) return;
        setRemoteBackgroundError("无法读取已保存的背景图片。");
        appearanceRuntime.syncAppearanceThemeControls?.();
      });
  }
  setInterval(() => {
    applyAutomaticAppearance(true);
    recordThemeDiagnostic("theme.snapshot", { reason: "timer" });
  }, 60_000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      applyAutomaticAppearance(true, { reason: "visibility" });
      recordThemeDiagnostic("theme.snapshot", { reason: "visibility" });
    }
  });
  globalThis.addEventListener("pagehide", () => {
    clearThemeDiagnosticTimers();
  });
  globalThis.addEventListener("pageshow", () => {
    if (resolveActiveBackground(appearance.backgroundPreset, remoteBackground)?.src && typeof syncRemoteBackground === "function") syncRemoteBackground();
  });
  // 用户要求 PC 端与独立 Harness 网页的自动主题跟随系统颜色实时切换；仅 Android App 订阅环境光线传感器。
  // 独立桌面客户端额外监听原生系统主题变更事件（elves-system-theme-change），与浏览器 matchMedia 双重兜底且不触碰 Android 分支。
  if (!isAndroidContainer()) {
    const onSystemThemeChange = () => {
      applyAutomaticAppearance(true, { immediate: true, reason: "system" });
    };
    if (typeof matchMedia === "function") {
      const colorSchemeQuery = matchMedia("(prefers-color-scheme: dark)");
      if (typeof colorSchemeQuery?.addEventListener === "function") colorSchemeQuery.addEventListener("change", onSystemThemeChange);
      else colorSchemeQuery?.addListener?.(onSystemThemeChange);
    }
    if (typeof globalThis.addEventListener === "function") {
      globalThis.addEventListener("elves-system-theme-change", onSystemThemeChange);
    }
  }
  if (typeof matchMedia === "function") {
    const contrastQuery = matchMedia("(prefers-contrast: more)");
    const onHighContrastChange = () => {
      applyAppearance(false);
    };
    if (typeof contrastQuery?.addEventListener === "function") contrastQuery.addEventListener("change", onHighContrastChange);
    else contrastQuery?.addListener?.(onHighContrastChange);
  }
  if (isAndroidContainer() && typeof globalThis.addEventListener === "function") {
    const resyncSystemBars = () => {
      syncCurrentAndroidSystemBars();
    };
    globalThis.addEventListener("elves-android-insets-change", resyncSystemBars);
    globalThis.addEventListener("resize", resyncSystemBars);
  }
  subscribeAndroidAmbientLight(status => {
    if (!isAndroidContainer()) return;
    setAmbientLightStatus(status);
    observeThemeLight(status);
    recordThemeDiagnostic("theme.ambient", { reason: "sensor" });
    applyAutomaticAppearance(true, { reason: "sensor" });
    appearanceRuntime.syncAppearanceThemeControls?.lightReading?.();
  });
}

// 供 React 工作区设置中心消费的统一外观桥接对象，避免入口重复拼装底层主题接口。
export function createAppearanceRuntimeBridge() {
  return {
    getState: () => ({ ...appearance, remoteBackground: { ...remoteBackground } }),
    updateState: patch => {
      if (patch && typeof patch === "object") {
        const { remoteBackground: nextBg, ...rest } = patch;
        Object.assign(appearance, rest);
        if (nextBg && typeof nextBg === "object") setRemoteBackground(nextBg);
      }
      return { ...appearance, remoteBackground: { ...remoteBackground } };
    },
    applyAppearance: (save = false) => applyAppearance(save),
    listAppearanceThemes,
    listBackgroundPresets: listBuiltinBackgroundPresets,
    resolveThemePalette,
    appearanceThemeColors,
    appearanceButtonColor,
    readRemoteBackground,
    saveRemoteBackground: async record => {
      await writeRemoteBackground(record);
      setRemoteBackground(record);
      appearance.backgroundPreset = BACKGROUND_PRESET_CUSTOM;
      rememberCustomRemoteBackgroundPresence(true);
      applyAppearance(true);
    },
    clearRemoteBackground: async () => {
      await deleteRemoteBackground();
      setRemoteBackground({ dataUrl: "", name: "" });
      rememberCustomRemoteBackgroundPresence(false);
      // 删除自定义图片时：若当前正使用该自定义图则切回「无背景」并禁用透明度/铺法；若当前使用自带背景则保持原自带背景不变。
      if (appearance.backgroundPreset === BACKGROUND_PRESET_CUSTOM) {
        appearance.backgroundPreset = BACKGROUND_PRESET_NONE;
      }
      applyAppearance(true);
    },
    setAppearanceThemeMode,
    resetAppearanceToDefaults: async () => {
      setAppearance(defaultAppearance());
      await deleteRemoteBackground().catch(() => {});
      setRemoteBackground({ dataUrl: "", name: "" });
      rememberCustomRemoteBackgroundPresence(false);
      applyAppearance(true);
    },
    subscribeAndroidAmbientLight,
    currentAutomaticThemeLightLux,
    setAutomaticThemeLightLux,
    selectAppearanceThemePreset,
    recordAppearanceColorOverride,
  };
}
