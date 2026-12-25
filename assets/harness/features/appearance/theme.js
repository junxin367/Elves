// 外观设置模型：主题预设与默认值、读取外观、自动明暗主题判定、远程背景图存储与主题诊断；把外观应用到页面在 apply.js。

import { recordDiagnostic } from "../../diagnostics.js";
import { isAndroidContainer } from "../../platform.js";
import {
  BACKGROUND_PRESET_CUSTOM,
  BACKGROUND_PRESET_NONE,
  BUILTIN_BACKGROUND_PRESETS,
  DEFAULT_BACKGROUND_PRESET_ID,
  DEFAULT_DARK_BACKGROUND_PRESET_ID,
  DEFAULT_LIGHT_BACKGROUND_PRESET_ID,
  defaultBackgroundPresetForTheme,
  findBuiltinBackgroundPreset,
  listBuiltinBackgroundPresets,
  normalizeBackgroundPreset,
  resolveActiveBackground,
} from "./background-presets.js";
import {
  THEME_ID_PATTERN,
  appearanceContrastMax,
  appearanceContrastMin,
  appearanceThemes,
  cloneThemeColors,
  fallbackThemePalette,
  getDefaultThemePresetId,
  isBuiltinThemesLoaded,
  listAppearanceThemes,
  loadBuiltinThemes,
  parseThemeDocument,
  parseThemeManifest,
  registerAppearanceThemes,
  removeAppearanceTheme,
  resetAppearanceThemeRegistry,
  resolveThemePalette,
  serializeThemeDocument,
  themeRegistryState,
  upsertAppearanceTheme,
} from "./theme-files.js";

// 用户要求主题以独立 JSON 文件储存和引用，便于后续扩展更多主题及导入导出；
// 各内置主题定义位于 assets/harness/themes/*.json（清单为 index.json），此处统一重导出主题注册表与文件工具。
export {
  BACKGROUND_PRESET_CUSTOM,
  BACKGROUND_PRESET_NONE,
  BUILTIN_BACKGROUND_PRESETS,
  DEFAULT_BACKGROUND_PRESET_ID,
  DEFAULT_DARK_BACKGROUND_PRESET_ID,
  DEFAULT_LIGHT_BACKGROUND_PRESET_ID,
  THEME_ID_PATTERN,
  appearanceContrastMax,
  appearanceContrastMin,
  appearanceThemes,
  cloneThemeColors,
  defaultBackgroundPresetForTheme,
  fallbackThemePalette,
  findBuiltinBackgroundPreset,
  getDefaultThemePresetId,
  isBuiltinThemesLoaded,
  listAppearanceThemes,
  listBuiltinBackgroundPresets,
  loadBuiltinThemes,
  normalizeBackgroundPreset,
  parseThemeDocument,
  parseThemeManifest,
  registerAppearanceThemes,
  removeAppearanceTheme,
  resetAppearanceThemeRegistry,
  resolveActiveBackground,
  resolveThemePalette,
  serializeThemeDocument,
  themeRegistryState,
  upsertAppearanceTheme,
};
const APPEARANCE_COLOR_FIELDS = ["background", "foreground", "accent", "button"];
const APPEARANCE_HEX_PATTERN = /^#[0-9a-f]{6}$/i;
// 按 v0.1.3 基线还原（UIP-0002、UIP-0245）：须声明在顶层 export const appearance = readAppearance() 之前，
// 避免模块初始化时 hasKnownCustomRemoteBackground() 命中 TDZ ReferenceError 并被 catch 返回 null，导致老版本自定义背景升级回落 parity-mist。
const REMOTE_BACKGROUND_PRESENCE_KEY = "elves-has-remote-background-v1";
let pendingThemeHydration = null;
let appearancePalettesHydrated = false;
let repairedFallbackPollutedPalette = false;
let pendingLegacyPaletteOverrideMigration = false;
// 记录最近一次水合所用的纯内置主题默认色板基准，用于与内存 appearance.palettes 求差量，
// 在缓存预热 + 后台 SWR 拉新时严格分离“用户自定义配色差量”与“旧版缓存内置默认色”。
let lastHydratedBuiltinPalettes = null;

function emptyPendingThemeHydration() {
  return { savedPreset: null, overrides: {}, hasSavedPalette: false };
}

function sameHex(left, right) {
  return typeof left === "string" && typeof right === "string" && left.trim().toLowerCase() === right.trim().toLowerCase();
}

// 识别并自愈冷启动竞态曾写入 localStorage 的兜底色污染：
// 仅当默认主题（Elver）的明暗两套配色均完整命中 fallbackThemePalette（背景/前景/强调/对比度）
// 且按钮色为空或等于主题默认按钮色、同时与真实 JSON 主题定义不同，才判定为旧版兜底色污染而非用户自定义。
function isFallbackPollutedDefaultOverride(presetId, modeOverrides, registeredColors) {
  if (presetId !== activeDefaultThemeId() || !isPlainRecord(modeOverrides) || !registeredColors) return false;
  let differsFromFallback = false;
  for (const mode of ["light", "dark"]) {
    const patch = modeOverrides[mode];
    const fallback = fallbackThemePalette[mode];
    const real = registeredColors[mode];
    if (!isPlainRecord(patch) || !fallback || !real) return false;
    if (
      !sameHex(real.background, fallback.background) ||
      !sameHex(real.foreground, fallback.foreground) ||
      !sameHex(real.accent, fallback.accent) ||
      real.contrast !== fallback.contrast
    ) {
      differsFromFallback = true;
    }
    if (
      !sameHex(patch.background, fallback.background) ||
      !sameHex(patch.foreground, fallback.foreground) ||
      !sameHex(patch.accent, fallback.accent) ||
      patch.contrast !== fallback.contrast
    ) {
      return false;
    }
    if (patch.button != null && !(real.button != null && sameHex(patch.button, real.button))) {
      return false;
    }
  }
  return differsFromFallback;
}

function sanitizeFallbackPollutedOverrides(overrides) {
  if (!isPlainRecord(overrides)) return overrides;
  let cleaned = null;
  for (const [presetId, modeOverrides] of Object.entries(overrides)) {
    const registered = Object.hasOwn(appearanceThemes, presetId) ? appearanceThemes[presetId]?.colors : null;
    if (!registered || !isFallbackPollutedDefaultOverride(presetId, modeOverrides, registered)) continue;
    if (!cleaned) cleaned = { ...overrides };
    delete cleaned[presetId];
    repairedFallbackPollutedPalette = true;
  }
  return cleaned || overrides;
}

export function consumeRepairedThemeFallback() {
  const repaired = repairedFallbackPollutedPalette;
  repairedFallbackPollutedPalette = false;
  return repaired;
}

// 旧版存档在全部内置主题完整加载后，仅向已有 localStorage["elves-web-appearance"] 原位补写精准 customPaletteOverrides：
// - 不经由 applyAppearance(true) 整条覆写，保留尚未迁移至共享设置的 conversationWidth/projectThreadLimit/sessionTypes/sessionInstances/sessionFilter 等旧字段；
// - 仅在无 partial failure（全部内置主题就绪）时执行，防止弱网单文件失败永久抹除用户原选中主题与配色。
export function persistLegacyPaletteOverrideMigration() {
  if (!isBuiltinThemesLoaded() || !pendingLegacyPaletteOverrideMigration || !lastHydratedBuiltinPalettes) return false;
  pendingLegacyPaletteOverrideMigration = false;
  try {
    const raw = localStorage.getItem("elves-web-appearance");
    if (!raw) return false;
    const saved = JSON.parse(raw);
    if (!isPlainRecord(saved) || isPlainRecord(saved.customPaletteOverrides)) return false;
    const overrides = diffPaletteOverrides(appearance.palettes, lastHydratedBuiltinPalettes);
    localStorage.setItem(
      "elves-web-appearance",
      JSON.stringify({
        ...saved,
        customPaletteOverrides: overrides,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

function isPlainRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readModeColorOverrides(primary, fallback) {
  const result = {};
  for (const name of APPEARANCE_COLOR_FIELDS) {
    const color = primary?.[name] ?? fallback?.[name];
    if (typeof color === "string" && APPEARANCE_HEX_PATTERN.test(color)) result[name] = color;
  }
  const contrast = primary?.contrast ?? fallback?.contrast;
  // 旧设置缺失此项时保留默认值；零值有效，损坏或小数值不能改变当前调色。
  if (Number.isInteger(contrast)) {
    result.contrast = Math.min(appearanceContrastMax, Math.max(appearanceContrastMin, contrast));
  }
  return result;
}

function diffPaletteOverrides(palettes, basePalettes) {
  const overrides = {};
  if (!isPlainRecord(palettes)) return overrides;
  for (const [preset, modes] of Object.entries(palettes)) {
    if (!THEME_ID_PATTERN.test(preset) || !isPlainRecord(modes)) continue;
    // 若 basePalettes 中尚未记录新建/导入的自定义主题，以当前注册表默认色板为基准，避免把自定义主题默认色全量固化进覆盖。
    const baseModes = basePalettes?.[preset] || (Object.hasOwn(appearanceThemes, preset) ? appearanceThemes[preset]?.colors : null);
    const presetDiff = {};
    for (const mode of ["light", "dark"]) {
      const current = modes[mode];
      if (!isPlainRecord(current)) continue;
      const base = baseModes?.[mode];
      const modeDiff = {};
      for (const name of APPEARANCE_COLOR_FIELDS) {
        const color = current[name];
        if (typeof color === "string" && APPEARANCE_HEX_PATTERN.test(color)) {
          const baseColor = base?.[name];
          if (typeof baseColor !== "string" || !sameHex(color, baseColor)) {
            modeDiff[name] = color;
          }
        }
      }
      if (Number.isInteger(current.contrast)) {
        const clamped = Math.min(appearanceContrastMax, Math.max(appearanceContrastMin, current.contrast));
        if (!base || clamped !== base.contrast) modeDiff.contrast = clamped;
      }
      if (Object.keys(modeDiff).length) presetDiff[mode] = modeDiff;
    }
    if (Object.keys(presetDiff).length) overrides[preset] = presetDiff;
  }
  return overrides;
}

function extractSavedPaletteOverrides(saved) {
  const overrides = {};
  if (!isPlainRecord(saved)) return { savedPreset: null, overrides, hasSavedPalette: false };
  let savedPreset = typeof saved.themePreset === "string" && THEME_ID_PATTERN.test(saved.themePreset) ? saved.themePreset : null;
  // 主题预设出现前的 colors 属于 ChatGPT；升级默认主题不能把旧配色迁入 Elver。
  if (!savedPreset && isPlainRecord(saved.colors)) savedPreset = "chatgpt";
  // 新版存档显式记录了用户自定义差量 customPaletteOverrides 时，优先按差量还原，
  // 避免保存字号等其他外观项时把旧版缓存内置主题全量固化并屏蔽后续内置主题升级。
  if (isPlainRecord(saved.customPaletteOverrides)) {
    for (const [preset, modes] of Object.entries(saved.customPaletteOverrides)) {
      if (!THEME_ID_PATTERN.test(preset) || !isPlainRecord(modes)) continue;
      const presetOverride = {};
      for (const mode of ["light", "dark"]) {
        const modeOverride = readModeColorOverrides(modes[mode], null);
        if (Object.keys(modeOverride).length) presetOverride[mode] = modeOverride;
      }
      if (Object.keys(presetOverride).length) overrides[preset] = presetOverride;
    }
    return { savedPreset, overrides, hasSavedPalette: Boolean(savedPreset || Object.keys(overrides).length) };
  }
  const candidatePresets = new Set();
  if (isPlainRecord(saved.palettes)) {
    for (const preset of Object.keys(saved.palettes)) {
      if (THEME_ID_PATTERN.test(preset)) candidatePresets.add(preset);
    }
  }
  if (savedPreset) candidatePresets.add(savedPreset);
  for (const preset of candidatePresets) {
    const presetOverride = {};
    for (const mode of ["light", "dark"]) {
      const modeOverride = readModeColorOverrides(saved.palettes?.[preset]?.[mode], preset === savedPreset ? saved.colors?.[mode] : null);
      if (Object.keys(modeOverride).length) presetOverride[mode] = modeOverride;
    }
    if (Object.keys(presetOverride).length) overrides[preset] = presetOverride;
  }
  return { savedPreset, overrides, hasSavedPalette: Boolean(savedPreset || Object.keys(overrides).length) };
}

function applyPaletteOverrides(palettes, overrides, { allowUnregistered = false } = {}) {
  for (const [preset, modes] of Object.entries(overrides || {})) {
    if (!allowUnregistered && !Object.hasOwn(appearanceThemes, preset)) continue;
    if (!palettes[preset]) palettes[preset] = resolveThemePalette(preset);
    for (const mode of ["light", "dark"]) {
      const patch = modes?.[mode];
      if (!isPlainRecord(patch)) continue;
      for (const name of APPEARANCE_COLOR_FIELDS) {
        if (typeof patch[name] === "string" && APPEARANCE_HEX_PATTERN.test(patch[name])) {
          palettes[preset][mode][name] = patch[name];
        }
      }
      if (Number.isInteger(patch.contrast)) {
        palettes[preset][mode].contrast = Math.min(appearanceContrastMax, Math.max(appearanceContrastMin, patch.contrast));
      }
    }
  }
}

function buildRegisteredPalettes() {
  const registeredIds = Object.keys(appearanceThemes);
  if (!registeredIds.length) {
    return { [getDefaultThemePresetId()]: cloneThemeColors(fallbackThemePalette) };
  }
  return Object.fromEntries(registeredIds.map(key => [key, cloneThemeColors(appearanceThemes[key].colors)]));
}

function activeDefaultThemeId() {
  const registeredIds = Object.keys(appearanceThemes);
  const presetId = getDefaultThemePresetId();
  if (Object.hasOwn(appearanceThemes, presetId)) return presetId;
  return registeredIds[0] || presetId;
}

export function hasSavedAppearancePalette() {
  return Boolean(pendingThemeHydration?.hasSavedPalette);
}

export function clearPendingThemeOverrides() {
  // 内置主题 JSON 尚未加载完成时保留空覆盖哨兵，防止后续 reconcile 把临时 fallbackThemePalette 误当用户自定义合并进默认主题。
  const loaded = isBuiltinThemesLoaded();
  pendingThemeHydration = loaded ? null : emptyPendingThemeHydration();
  appearancePalettesHydrated = loaded;
  lastHydratedBuiltinPalettes = loaded ? buildRegisteredPalettes() : null;
}

export function recordAppearanceColorOverride(presetId, mode, field, fieldValue) {
  if (isBuiltinThemesLoaded() || !THEME_ID_PATTERN.test(String(presetId || "")) || !["light", "dark"].includes(mode)) return;
  if (!pendingThemeHydration) pendingThemeHydration = { savedPreset: presetId, overrides: {}, hasSavedPalette: true };
  pendingThemeHydration.hasSavedPalette = true;
  if (!pendingThemeHydration.overrides[presetId]) pendingThemeHydration.overrides[presetId] = {};
  if (!pendingThemeHydration.overrides[presetId][mode]) pendingThemeHydration.overrides[presetId][mode] = {};
  pendingThemeHydration.overrides[presetId][mode][field] = fieldValue;
}

export function selectAppearanceThemePreset(presetId) {
  if (!THEME_ID_PATTERN.test(String(presetId || ""))) return false;
  const loaded = isBuiltinThemesLoaded();
  if (loaded && !Object.hasOwn(appearanceThemes, presetId)) return false;
  if (!appearance.palettes[presetId]) appearance.palettes[presetId] = resolveThemePalette(presetId);
  if (loaded && lastHydratedBuiltinPalettes && !lastHydratedBuiltinPalettes[presetId] && Object.hasOwn(appearanceThemes, presetId)) {
    lastHydratedBuiltinPalettes[presetId] = cloneThemeColors(appearanceThemes[presetId].colors);
  }
  appearance.themePreset = presetId;
  appearance.colors = appearance.palettes[presetId];
  if (!loaded) {
    if (!pendingThemeHydration) pendingThemeHydration = { savedPreset: presetId, overrides: {}, hasSavedPalette: true };
    else {
      pendingThemeHydration.savedPreset = presetId;
      pendingThemeHydration.hasSavedPalette = true;
    }
  }
  return true;
}

// 内置主题 JSON 异步加载完成后，以真实主题文件默认色板为底合并用户已保存或刚修改的自定义覆盖，
// 确保不覆盖用户自定义配色、不污染其他主题默认值，并把不存在的旧预设回退到默认主题。
export function reconcileAppearanceWithThemes() {
  const registeredIds = Object.keys(appearanceThemes);
  if (!registeredIds.length) return false;
  const basePalettes = buildRegisteredPalettes();
  const palettes = buildRegisteredPalettes();
  if (pendingThemeHydration) {
    const overrides = sanitizeFallbackPollutedOverrides(pendingThemeHydration.overrides);
    applyPaletteOverrides(palettes, overrides, { allowUnregistered: false });
  } else if (appearancePalettesHydrated && isPlainRecord(appearance.palettes)) {
    // 仅抽取与上一版内置主题基准不同的真实用户自定义差量，叠加到新版内置默认色板上，
    // 确保后台 SWR 拉取到新版内置主题时未自定义字段自动生效，且用户已修改配色完整保留。
    const customDelta = lastHydratedBuiltinPalettes ? diffPaletteOverrides(appearance.palettes, lastHydratedBuiltinPalettes) : appearance.palettes;
    applyPaletteOverrides(palettes, customDelta, { allowUnregistered: false });
  }
  const desiredPreset = pendingThemeHydration?.savedPreset || appearance.themePreset;
  const nextPreset = Object.hasOwn(appearanceThemes, desiredPreset) ? desiredPreset : activeDefaultThemeId();
  appearance.themePreset = nextPreset;
  appearance.palettes = palettes;
  appearance.colors = palettes[nextPreset];
  lastHydratedBuiltinPalettes = basePalettes;
  pendingThemeHydration = null;
  appearancePalettesHydrated = true;
  return true;
}
export const defaultUiFont = '-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif';
export const defaultCodeFont = 'ui-monospace,"SFMono-Regular","SF Mono",Menlo,Consolas,"Liberation Mono",monospace';
// 用户要求先保留正文宽度上限，仅在右侧实际空间不足时收窄；有足够留白才对齐整个可视窗口中心，与 style.css 同步。
export const conversationWidthDefault = 950,
  conversationWidthMin = 320,
  conversationWidthMax = 3840;
export const validFontFamily = value => typeof value === "string" && value.length <= 100 && !/[{};<>\u0000-\u001f]/u.test(value);
export const fontStack = (family, fallback) => (family ? `${JSON.stringify(family)},${fallback}` : fallback);
export const projectThreadLimits = [5, 10, 20, 50];
export const backgroundOpacityMin = 1,
  backgroundOpacityMax = 100;
// 用户特定要求（2026-12-22）：默认背景按主题明暗区分（浅色「晴雾波纹」parity-mist、深色「远山层岚」misty-peaks），默认透明度 30%（范围 1～100%），
// 未手动选择背景时随主题明暗切换自动更新；已保存的自定义透明度与自定义背景继续保留。同步核对 appearanceModel.ts、BackgroundImageCard.tsx 及产品规范。
export const backgroundOpacityDefault = 30;
const LEGACY_BACKGROUND_OPACITY_DEFAULT = 5;
// 用户要求界面、代码、文件阅读三项字号的最大值统一为 32px（最小值与默认值：界面 10/14、代码 8/12、阅读 6/13）；
// 设置页输入超过 32 时按 32 填入（见 dialog.js bindAppearanceNumberValue 的 clampToMax），已保存的旧值同样以此上限读取。
// 修改上限时需同步核对 dialog.js 的 input max 属性与 clamp 范围、产品规范及 scripts/harness-ui-state 测试。
export const fontSizeMax = 32;
// 用户要求文件阅读字号统一控制变更预览和文件查看，范围 6～32px、默认 13px、步长 1px；文件列表继续使用原字号。
export const fileReadingFontMin = 6,
  fileReadingFontMax = fontSizeMax,
  fileReadingFontDefault = 13;
// 用户要求在常规设置中提供“会话缓存数”，默认 4 个（范围 1～20 个），仅保存于当前客户端；执行中会话始终保留不淘汰。
export const liveThreadCacheMin = 1,
  liveThreadCacheMax = 20,
  liveThreadCacheDefault = 4;
// 用户要求光照阈值范围为 5～40 lux、默认 10 lux、步长 1 lux；存储校验和滑块共用此范围，已保存的有效选择继续保留。
export const automaticThemeLightLuxMin = 5,
  automaticThemeLightLuxMax = 40,
  automaticThemeLightLuxDefault = 10;
function normalizeAutomaticThemeLightLux(value) {
  return Number.isInteger(value) ? Math.min(automaticThemeLightLuxMax, Math.max(automaticThemeLightLuxMin, value)) : automaticThemeLightLuxDefault;
}
export function systemAppearanceTheme() {
  // 用户要求 PC 端与独立 Harness 网页的自动主题根据系统颜色判断；仅 Android App 使用本地时间与光线阈值。
  // 独立桌面客户端优先读取桌面壳提供的 Windows 真实系统主题，避免 WebView2 共享 Profile 历史缓存干扰；
  // 普通网页与 PWA 无桌面桥，继续使用浏览器 matchMedia("(prefers-color-scheme: dark)")。
  try {
    const nativeTheme = !isAndroidContainer() ? globalThis.__ELVES_CLIENT__?.getSystemTheme?.() : null;
    if (nativeTheme === "dark" || nativeTheme === "light") return nativeTheme;
    return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)")?.matches ? "dark" : "light";
  } catch {
    return "light";
  }
}
export function defaultAppearance(theme = systemAppearanceTheme()) {
  const palettes = buildRegisteredPalettes();
  const themePreset = activeDefaultThemeId();
  return {
    theme,
    themeMode: "manual",
    automaticThemeLightLux: automaticThemeLightLuxDefault,
    // 用户要求默认字号为界面 14px、代码 12px、文件阅读 13px；同步核对 fileReadingFontDefault、设置说明和 CSS 回退值，保留已保存字号。
    fontSize: 14,
    codeFontSize: 12,
    uiFont: "",
    codeFont: "",
    uiFontWeight: 400,
    codeFontWeight: 400,
    conversationWidth: conversationWidthDefault,
    sessionTypes: { codex: true, claude: false, antigravity: false },
    sessionInstances: null,
    sessionFilter: "all",
    // 首次使用及“恢复默认外观”均选择主题清单声明的默认主题（Elver）；读取时继续保留已保存的主题和自定义配色。
    themePreset,
    palettes,
    colors: palettes[themePreset],
    fileReadingFontSize: fileReadingFontDefault,
    projectThreadLimit: 5,
    liveThreadCacheLimit: liveThreadCacheDefault,
    // 用户特定要求（2026-12-22）：首次使用与「恢复默认外观」按主题明暗选择默认背景（浅色「晴雾波纹」、深色「远山层岚」），配 30% 透明度并保持未手动锁定态。
    backgroundPreset: defaultBackgroundPresetForTheme(theme),
    backgroundPresetCustomized: false,
    backgroundOpacity: backgroundOpacityDefault,
    backgroundFit: "cover",
  };
}
export function readAppearance() {
  const value = defaultAppearance();
  const loaded = isBuiltinThemesLoaded();
  // 首次启动无本地存档时也必须显式记录空覆盖哨兵，避免主题 JSON 就绪后把临时 fallbackThemePalette 合并覆盖掉 Elver 真实配色。
  pendingThemeHydration = loaded ? null : emptyPendingThemeHydration();
  appearancePalettesHydrated = loaded;
  lastHydratedBuiltinPalettes = loaded ? buildRegisteredPalettes() : null;
  repairedFallbackPollutedPalette = false;
  pendingLegacyPaletteOverrideMigration = false;
  try {
    const saved = JSON.parse(localStorage.getItem("elves-web-appearance") || "null");
    if (!saved || typeof saved !== "object") {
      if (hasKnownCustomRemoteBackground() === "1") {
        value.backgroundPreset = BACKGROUND_PRESET_CUSTOM;
        value.backgroundPresetCustomized = true;
      }
      return value;
    }
    if (!isPlainRecord(saved.customPaletteOverrides) && (isPlainRecord(saved.palettes) || isPlainRecord(saved.colors))) {
      pendingLegacyPaletteOverrideMigration = true;
    }
    if (["light", "dark"].includes(saved.theme)) value.theme = saved.theme;
    if (["auto", "manual"].includes(saved.themeMode)) value.themeMode = saved.themeMode;
    const extracted = extractSavedPaletteOverrides(saved);
    if (!loaded) pendingThemeHydration = extracted;
    if (extracted.savedPreset && (Object.hasOwn(appearanceThemes, extracted.savedPreset) || !loaded)) {
      value.themePreset = extracted.savedPreset;
    }
    // 用户要求除外观外跨端共用；旧字段仅由迁移流程读取，不能在连接新服务前恢复成设备独有配置。
    for (const key of ["uiFont", "codeFont"]) if (validFontFamily(saved[key])) value[key] = saved[key].trim();
    for (const key of ["uiFontWeight", "codeFontWeight"]) if ([400, 500, 600].includes(saved[key])) value[key] = saved[key];
    if (Number.isInteger(saved.codeFontSize)) value.codeFontSize = Math.min(fontSizeMax, Math.max(8, saved.codeFontSize));
    value.automaticThemeLightLux = normalizeAutomaticThemeLightLux(saved.automaticThemeLightLux);
    const themeDefaultPreset = defaultBackgroundPresetForTheme(value.theme);
    const rawSavedPreset = typeof saved.backgroundPreset === "string" ? saved.backgroundPreset.trim() : "";
    const hasSavedBackgroundPreset = rawSavedPreset.length > 0;
    const hasKnownCustomBg = hasKnownCustomRemoteBackground() === "1";
    if (hasSavedBackgroundPreset) {
      const isKnownSavedPreset =
        rawSavedPreset === BACKGROUND_PRESET_NONE || rawSavedPreset === BACKGROUND_PRESET_CUSTOM || Boolean(findBuiltinBackgroundPreset(rawSavedPreset));
      if (!isKnownSavedPreset) {
        value.backgroundPreset = themeDefaultPreset;
        value.backgroundPresetCustomized = false;
      } else {
        // 升级兼容：旧版无 backgroundPresetCustomized 字段且统一写死默认 parity-mist；
        // 非旧默认预设（含 none、custom、其他内置背景）均视为用户手动选择予以保留，未标记的旧 parity-mist 视为未手动锁定并随当前主题解析。
        const customized =
          typeof saved.backgroundPresetCustomized === "boolean" ? saved.backgroundPresetCustomized : rawSavedPreset !== DEFAULT_LIGHT_BACKGROUND_PRESET_ID;
        value.backgroundPresetCustomized = customized;
        value.backgroundPreset = customized ? rawSavedPreset : themeDefaultPreset;
      }
      if (Number.isInteger(saved.backgroundOpacity)) {
        value.backgroundOpacity = Math.min(backgroundOpacityMax, Math.max(backgroundOpacityMin, saved.backgroundOpacity));
      }
    } else if (hasKnownCustomBg) {
      // 按 v0.1.3 基线还原（UIP-0002、UIP-0245）：老版本存档升级且此前已上传自定义背景图（elves-has-remote-background-v1="1"、无 backgroundPreset）时，
      // 无缝继承为 custom 并保留用户已调透明度（桌面与手机共用同一顶层外观初始化链路）。
      value.backgroundPreset = BACKGROUND_PRESET_CUSTOM;
      value.backgroundPresetCustomized = true;
      if (Number.isInteger(saved.backgroundOpacity)) {
        value.backgroundOpacity = Math.min(backgroundOpacityMax, Math.max(backgroundOpacityMin, saved.backgroundOpacity));
      }
    } else {
      // 老版本存档升级：此前未启用背景图且未记录 backgroundPreset，升级后按主题明暗默认启用「晴雾波纹」或「远山层岚」；
      // 若存档仅残留旧版不可编辑默认值 5%，自动切至新默认 30%，避免默认底图几乎不可见。
      value.backgroundPreset = themeDefaultPreset;
      value.backgroundPresetCustomized = false;
      if (Number.isInteger(saved.backgroundOpacity) && saved.backgroundOpacity !== LEGACY_BACKGROUND_OPACITY_DEFAULT) {
        value.backgroundOpacity = Math.min(backgroundOpacityMax, Math.max(backgroundOpacityMin, saved.backgroundOpacity));
      }
    }
    if (["cover", "contain"].includes(saved.backgroundFit)) value.backgroundFit = saved.backgroundFit;
    if (Number.isInteger(saved.fontSize)) value.fontSize = Math.min(fontSizeMax, Math.max(10, saved.fontSize));
    if (Number.isInteger(saved.fileReadingFontSize))
      value.fileReadingFontSize = Math.min(fileReadingFontMax, Math.max(fileReadingFontMin, saved.fileReadingFontSize));
    if (Number.isInteger(saved.liveThreadCacheLimit))
      value.liveThreadCacheLimit = Math.min(liveThreadCacheMax, Math.max(liveThreadCacheMin, saved.liveThreadCacheLimit));
    const overridesToApply = loaded ? sanitizeFallbackPollutedOverrides(extracted.overrides) : extracted.overrides;
    applyPaletteOverrides(value.palettes, overridesToApply, { allowUnregistered: !loaded });
    if (!value.palettes[value.themePreset]) value.palettes[value.themePreset] = resolveThemePalette(value.themePreset);
    value.colors = value.palettes[value.themePreset];
  } catch {}
  return value;
}
export function localAppearance(value = appearance) {
  const keys = [
    "theme",
    "themeMode",
    "automaticThemeLightLux",
    "fontSize",
    "codeFontSize",
    "uiFont",
    "codeFont",
    "uiFontWeight",
    "codeFontWeight",
    "themePreset",
    "palettes",
    "colors",
    "fileReadingFontSize",
    "liveThreadCacheLimit",
    "backgroundPreset",
    "backgroundPresetCustomized",
    "backgroundOpacity",
    "backgroundFit",
  ];
  const record = Object.fromEntries(keys.map(key => [key, value[key]]));
  const loaded = isBuiltinThemesLoaded();
  // 内置主题 JSON 尚未加载完成时，不把临时兜底色板固化写入 localStorage，仅持久化用户真实保存/修改过的配色覆盖。
  if (!loaded && value === appearance) {
    record.palettes = pendingThemeHydration?.overrides || {};
    record.colors = pendingThemeHydration?.overrides?.[value.themePreset] || {};
    // 旧版存档在内置主题尚未加载前（pendingLegacyPaletteOverrideMigration === true）不写入未求差的全量色板到 customPaletteOverrides，
    // 防止提前短路 persistLegacyPaletteOverrideMigration() 导致永久固化旧版内置主题颜色。
    if (typeof pendingLegacyPaletteOverrideMigration === "undefined" || !pendingLegacyPaletteOverrideMigration) {
      record.customPaletteOverrides = pendingThemeHydration?.overrides || {};
    }
  } else if (
    loaded &&
    value === appearance &&
    typeof lastHydratedBuiltinPalettes !== "undefined" &&
    lastHydratedBuiltinPalettes &&
    typeof diffPaletteOverrides === "function"
  ) {
    // 同步落盘精准用户配色差量：兼容旧结构的同时，确保未改色的用户后续自动继承新版内置主题。
    record.customPaletteOverrides = diffPaletteOverrides(value.palettes, lastHydratedBuiltinPalettes);
  }
  return record;
}
export function legacySharedAppearance() {
  try {
    const saved = JSON.parse(localStorage.getItem("elves-web-appearance") || "null"),
      patch = {};
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return patch;
    if (Number.isInteger(saved.conversationWidth) && saved.conversationWidth >= 320 && saved.conversationWidth <= 3840)
      patch.conversationWidth = saved.conversationWidth;
    if (projectThreadLimits.includes(saved.projectThreadLimit)) patch.projectThreadLimit = saved.projectThreadLimit;
    for (const key of ["sessionTypes", "sessionInstances"]) {
      if (saved[key] && typeof saved[key] === "object" && !Array.isArray(saved[key]))
        patch[key] = Object.fromEntries(
          Object.entries(saved[key]).filter(([id, enabled]) => /^[a-z][a-z0-9:_-]{0,159}$/.test(id) && typeof enabled === "boolean"),
        );
    }
    const filter = saved.sessionFilter;
    const filters = Array.isArray(filter) ? filter : typeof filter === "string" ? [filter] : [];
    const ids = [...new Set(filters.filter(id => typeof id === "string" && /^[a-z][a-z0-9:_-]{0,159}$/.test(id)))];
    if (filters.includes("all")) patch.sessionFilter = "all";
    else if (ids.length) patch.sessionFilter = ids;
    return patch;
  } catch {
    return {};
  }
}
export function currentFileReadingFontSize() {
  // 默认文件阅读字号为 13px（fileReadingFontDefault），缺失或旧版 null 回退默认，其余有效值钳制在 6～32px。
  return Math.min(fileReadingFontMax, Math.max(fileReadingFontMin, appearance.fileReadingFontSize ?? fileReadingFontDefault));
}
export function currentAutomaticThemeLightLux() {
  return normalizeAutomaticThemeLightLux(appearance.automaticThemeLightLux);
}
export const ambientLightStatus = { supported: false, lux: null };
export function setAmbientLightStatus(value) {
  if (value && typeof value === "object") {
    for (const key of Object.keys(ambientLightStatus)) {
      if (!Object.hasOwn(value, key)) delete ambientLightStatus[key];
    }
    Object.assign(ambientLightStatus, value);
  }
  return ambientLightStatus;
}
export const appearanceRuntime = {
  syncAppearanceThemeControls: null,
  remoteBackgroundOperation: 0,
  remoteBackgroundBusy: false,
  remoteBackgroundError: "",
  automaticThemeCandidate: null,
  automaticThemeLuxShift: 0,
  automaticThemeLightDrop: 0,
  automaticThemeShiftProbe: null,
};
export function getSyncAppearanceThemeControls() {
  return appearanceRuntime.syncAppearanceThemeControls;
}
export function setSyncAppearanceThemeControls(value) {
  return (appearanceRuntime.syncAppearanceThemeControls = value);
}
export const appearance = readAppearance();
export function setAppearance(value) {
  if (value && typeof value === "object") {
    for (const key of Object.keys(appearance)) {
      if (!Object.hasOwn(value, key)) delete appearance[key];
    }
    Object.assign(appearance, value);
  }
  return appearance;
}
const remoteBackgroundKey = "remote-session";
const remoteBackgroundMimes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const remoteBackgroundDataPattern = /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/=]+$/i;
export const remoteBackground = { dataUrl: "", name: "" };
export function setRemoteBackground(value) {
  remoteBackground.dataUrl = typeof value?.dataUrl === "string" ? value.dataUrl : "";
  remoteBackground.name = typeof value?.name === "string" ? value.name : "";
  return remoteBackground;
}
export function getRemoteBackgroundOperation() {
  return appearanceRuntime.remoteBackgroundOperation;
}
export function setRemoteBackgroundOperation(value) {
  return (appearanceRuntime.remoteBackgroundOperation = value);
}
export function isRemoteBackgroundBusy() {
  return appearanceRuntime.remoteBackgroundBusy;
}
export function setRemoteBackgroundBusy(value) {
  return (appearanceRuntime.remoteBackgroundBusy = value);
}
export function getRemoteBackgroundError() {
  return appearanceRuntime.remoteBackgroundError;
}
export function setRemoteBackgroundError(value) {
  return (appearanceRuntime.remoteBackgroundError = value);
}
function openRemoteBackgroundDatabase() {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) {
      reject(new Error("当前浏览器无法保存背景图片。"));
      return;
    }
    const request = indexedDB.open("elves-appearance-v1", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("images");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("无法打开背景图片存储。"));
    request.onblocked = () => reject(new Error("背景图片存储被其他页面占用，请关闭旧页面后重试。"));
  });
}
async function remoteBackgroundStore(mode, operation) {
  const database = await openRemoteBackgroundDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction("images", mode);
      const request = operation(transaction.objectStore("images"));
      let result;
      request.onsuccess = () => {
        result = request.result;
      };
      request.onerror = () => reject(request.error || new Error("背景图片存储操作失败。"));
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => reject(transaction.error || new Error("背景图片存储操作失败。"));
      transaction.onabort = () => reject(transaction.error || new Error("背景图片存储操作已取消。"));
    });
  } finally {
    database.close();
  }
}
export function hasKnownCustomRemoteBackground() {
  try {
    return localStorage.getItem(REMOTE_BACKGROUND_PRESENCE_KEY);
  } catch {
    return null;
  }
}
export function rememberCustomRemoteBackgroundPresence(present) {
  try {
    localStorage.setItem(REMOTE_BACKGROUND_PRESENCE_KEY, present ? "1" : "0");
  } catch {}
}
export function readRemoteBackground() {
  return remoteBackgroundStore("readonly", store => store.get(remoteBackgroundKey));
}
export async function writeRemoteBackground(record) {
  const result = await remoteBackgroundStore("readwrite", store => store.put(record, remoteBackgroundKey));
  rememberCustomRemoteBackgroundPresence(true);
  return result;
}
export async function deleteRemoteBackground() {
  const result = await remoteBackgroundStore("readwrite", store => store.delete(remoteBackgroundKey));
  rememberCustomRemoteBackgroundPresence(false);
  return result;
}
export function readRemoteBackgroundFile(file) {
  if (!remoteBackgroundMimes.has(file.type)) return Promise.reject(new Error("请选择 PNG、JPG、WebP 或 GIF 图片。"));
  if (!file.size || file.size > 15 * 1024 * 1024) return Promise.reject(new Error("背景图片不能超过 15 MB。"));
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("无法读取所选图片。"));
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      if (!remoteBackgroundDataPattern.test(dataUrl)) {
        reject(new Error("图片内容无法识别。"));
        return;
      }
      const image = new Image();
      image.onerror = () => reject(new Error("图片内容损坏或无法解码。"));
      image.onload = () => {
        if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth * image.naturalHeight > 100_000_000) {
          reject(new Error("图片尺寸无效或超过 1 亿像素。"));
        } else resolve(dataUrl);
      };
      image.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });
}
export const automaticThemeStableMs = 5000;
const automaticThemeDarkLux = 10;
// 用户要求按切换前后光照变化双向补偿，从第一次切换就处理，不等待往返次数、不改写用户阈值。
// 原生光照节流为 2 秒；切深色/切浅色后均只在 3 秒内估计界面引起的偏移，之后真实环境变化仍稳定 5 秒判断；
// 单次正向屏幕补偿上限 20 lux（覆盖实测 8～14 lux 屏下过扣，避免手移开或开灯造成的大幅真实环境变化把阈值锁死）。
const automaticThemeShiftWindowMs = 3000;
const automaticThemeShiftMaxLux = 20;
export function getAutomaticThemeCandidate() {
  return appearanceRuntime.automaticThemeCandidate;
}
export function setAutomaticThemeCandidate(value) {
  return (appearanceRuntime.automaticThemeCandidate = value);
}
export function getAutomaticThemeLuxShift() {
  return appearanceRuntime.automaticThemeLuxShift;
}
export function setAutomaticThemeLuxShift(value) {
  return (appearanceRuntime.automaticThemeLuxShift = value);
}
export function getAutomaticThemeLightDrop() {
  return appearanceRuntime.automaticThemeLightDrop;
}
export function setAutomaticThemeLightDrop(value) {
  return (appearanceRuntime.automaticThemeLightDrop = value);
}
export function getAutomaticThemeShiftProbe() {
  return appearanceRuntime.automaticThemeShiftProbe;
}
export function setAutomaticThemeShiftProbe(value) {
  return (appearanceRuntime.automaticThemeShiftProbe = value);
}
function automaticThemeThresholds() {
  const lightLux = currentAutomaticThemeLightLux();
  // 深色采样按实测偏移还原到切换前基准；浅色非零采样在判定时补回白屏压低量，阈值设置保持 5～40 lux。
  return {
    lightLux,
    darkLux: Math.min(automaticThemeDarkLux, lightLux - 1),
    effectiveLightLux: lightLux + (appearance.theme === "dark" ? appearanceRuntime.automaticThemeLuxShift : 0),
  };
}
export function resetAutomaticThemeCompensation() {
  appearanceRuntime.automaticThemeCandidate = null;
  appearanceRuntime.automaticThemeLuxShift = 0;
  appearanceRuntime.automaticThemeLightDrop = 0;
  appearanceRuntime.automaticThemeShiftProbe = null;
}
export function automaticThemeAtNight(date = new Date()) {
  // 用户要求夜间按设备本地时间从 21:00（含）到次日 08:00（不含），21:00 前不按光照切换深色；白天不保留夜间采样补偿。
  const hour = date.getHours();
  return hour < 8 || hour >= 21;
}
export function observeAutomaticThemeShift(now, reason) {
  const probe = appearanceRuntime.automaticThemeShiftProbe;
  if (!probe) return;
  const durationMs = Math.max(0, now - probe.since);
  const expectedTheme = probe.target === "light" ? "light" : "dark";
  if (appearance.theme !== expectedTheme || durationMs > automaticThemeShiftWindowMs) {
    appearanceRuntime.automaticThemeShiftProbe = null;
    return;
  }
  if (reason !== "sensor" || !ambientLightStatus.supported || !Number.isFinite(ambientLightStatus.lux)) return;
  // 有采样年龄时排除切换前的缓存；旧 APK 未提供年龄时沿用真实传感器回调，不伪造采样时间。
  if (Number.isFinite(ambientLightStatus.sampleAgeMs) && ambientLightStatus.sampleAgeMs > durationMs) return;
  if (expectedTheme === "light") {
    // 切浅色后若读数因屏下白屏扣光骤降但仍 > 0（未饱和归零），记录压低量供浅色态还原；
    // 若读数直接跌至 0（饱和截断），不盲目补偿，避免真正关灯时卡死浅色。
    const drop = ambientLightStatus.lux > 0 ? Math.min(automaticThemeShiftMaxLux, Math.max(0, probe.lux - ambientLightStatus.lux)) : 0;
    if (probe.observed && drop === appearanceRuntime.automaticThemeLightDrop) return;
    probe.observed = true;
    appearanceRuntime.automaticThemeLightDrop = drop;
    recordThemeDiagnostic("theme.calibration", { reason, phase: "after", previousLux: probe.lux, durationMs });
    return;
  }
  const rawShift = ambientLightStatus.lux - probe.lux;
  const shift = rawShift > 0 ? Math.min(automaticThemeShiftMaxLux, rawShift) : rawShift;
  if (probe.observed && shift === appearanceRuntime.automaticThemeLuxShift) return;
  probe.observed = true;
  appearanceRuntime.automaticThemeLuxShift = shift;
  recordThemeDiagnostic("theme.calibration", { reason, phase: "after", previousLux: probe.lux, durationMs });
}
// 切换诊断只观测、不推进主题判断。最多留 8 个观测点，回看最近 30 秒；无近期点时标注旧读数年龄。
const themeLightSamples = [];
let themeDiagnosticSequence = 0;
const themeDiagnosticTimers = new Set();
function themeDiagnosticNow() {
  return globalThis.performance?.now?.() ?? Date.now();
}
function themeDiagnosticFields(extra = {}, sample = themeLightSamples.at(-1)) {
  const date = new Date();
  return {
    theme: appearance.theme,
    themeMode: appearance.themeMode,
    themeSequence: themeDiagnosticSequence,
    ...automaticThemeThresholds(),
    themeLuxShift:
      appearance.theme === "dark"
        ? appearanceRuntime.automaticThemeLuxShift
        : appearanceRuntime.automaticThemeLightDrop > 0
          ? -appearanceRuntime.automaticThemeLightDrop
          : 0,
    supported: sample?.supported ?? ambientLightStatus.supported,
    lux: sample ? sample.lux : ambientLightStatus.lux,
    previousLux: sample?.previousLux,
    sampleAgeMs: sample?.sampledAtMs != null ? Math.max(0, Math.round(themeDiagnosticNow() - sample.sampledAtMs)) : undefined,
    localHour: date.getHours(),
    timezoneOffsetMinutes: date.getTimezoneOffset(),
    visible: !document.hidden,
    ...extra,
  };
}
export function recordThemeDiagnostic(name, extra = {}, sample) {
  if (isAndroidContainer()) recordDiagnostic(name, themeDiagnosticFields(extra, sample));
}
export function observeThemeLight(status) {
  if (!isAndroidContainer()) return;
  const now = themeDiagnosticNow(),
    previous = themeLightSamples.at(-1);
  themeLightSamples.push({
    supported: status.supported,
    lux: status.lux,
    previousLux: previous?.lux,
    observedAtMs: now,
    // 老 APK 没有真实采样年龄时保持未知；不能把收到缓存回调的时间当成传感器采样时间。
    sampledAtMs: status.supported && Number.isSafeInteger(status.sampleAgeMs) && status.sampleAgeMs >= 0 ? now - status.sampleAgeMs : null,
  });
  if (themeLightSamples.length > 8) themeLightSamples.shift();
}
export function clearThemeDiagnosticTimers() {
  for (const timer of themeDiagnosticTimers) clearTimeout(timer);
  themeDiagnosticTimers.clear();
}
export function beginThemeDiagnosticTransition(targetTheme, reason, { previousTheme = appearance.theme, previousMode = appearance.themeMode } = {}) {
  if (!isAndroidContainer()) return null;
  clearThemeDiagnosticTimers();
  const transition = {
    previousTheme,
    targetTheme,
    reason,
    themeSequence: ++themeDiagnosticSequence,
  };
  const now = themeDiagnosticNow(),
    recent = themeLightSamples.filter(sample => now - sample.observedAtMs <= 30_000);
  for (const sample of recent.length ? recent : themeLightSamples.slice(-1))
    recordThemeDiagnostic("theme.sample", { ...transition, phase: "before", theme: previousTheme, themeMode: previousMode }, sample);
  recordThemeDiagnostic("theme.transition", { ...transition, phase: "before", theme: previousTheme, themeMode: previousMode });
  return { ...transition, startedAtMs: now };
}
export function finishThemeDiagnosticTransition(transition) {
  if (!transition) return;
  const { startedAtMs, ...fields } = transition;
  recordThemeDiagnostic("theme.transition", { ...fields, phase: "after" });
  // 2/5/10 秒回调只记录最新可用读数及实际间隔，不调用主题判断、不推进 5 秒稳定候选。
  for (const delayMs of [2000, 5000, 10_000]) {
    const timer = setTimeout(() => {
      themeDiagnosticTimers.delete(timer);
      if (fields.themeSequence === themeDiagnosticSequence)
        recordThemeDiagnostic("theme.sample", {
          ...fields,
          phase: "after",
          delayMs,
          durationMs: Math.max(0, themeDiagnosticNow() - startedAtMs),
        });
    }, delayMs);
    themeDiagnosticTimers.add(timer);
  }
}
export function automaticAppearanceTheme(date = new Date(), currentTheme = appearance.theme) {
  // 用户要求仅 Android App 按本地时间与光线阈值判断自动主题；PC 端与独立 Harness 网页一律按系统颜色判断。
  if (!isAndroidContainer()) return systemAppearanceTheme();
  if (automaticThemeAtNight(date)) {
    if (!ambientLightStatus.supported || ambientLightStatus.lux === null) return "dark";
    const { lightLux, darkLux } = automaticThemeThresholds();
    let lux = ambientLightStatus.lux;
    if (currentTheme === "dark") {
      lux = Math.max(0, lux - appearanceRuntime.automaticThemeLuxShift);
    } else if (currentTheme === "light" && lux > 0 && appearanceRuntime.automaticThemeLightDrop > 0) {
      // 浅色非零读数补回切浅色后实测的白屏压低量，避免室内灯光下刚切浅色就误弹回深色；
      // 读数跌至 0（饱和暗区）时直接按 0 判定，确保关灯仍可切回深色。
      lux += appearanceRuntime.automaticThemeLightDrop;
    }
    if (lux <= darkLux) return "dark";
    if (lux >= lightLux) return "light";
  } else return "light";
  return currentTheme;
}
export function mixColor(left, right, weight) {
  // Codex 的混色权重在 0～1 内收敛；对比度为 0 或 100 时也不能生成负通道或越界 HEX。
  weight = Math.min(1, Math.max(0, weight));
  return (
    "#" +
    [1, 3, 5]
      .map(index =>
        Math.round(parseInt(left.slice(index, index + 2), 16) * (1 - weight) + parseInt(right.slice(index, index + 2), 16) * weight)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}
function appearanceContrast(theme, value) {
  // 对齐 Codex 原生对比度曲线：45/60 是浅/深色默认值，60 是变化灵敏度的分母；
  // 高于默认值后加倍增强，保持默认表面颜色不变；与各套 appearanceThemes 默认值同步核对。
  const baseline = theme === "dark" ? 60 : 45;
  const setting = Number.isInteger(value) ? Math.min(appearanceContrastMax, Math.max(appearanceContrastMin, value)) : baseline;
  const scaled = setting / 100 + ((setting - baseline) / 60) * 0.7;
  return setting <= baseline ? scaled : baseline / 100 + (scaled - baseline / 100) * 2;
}
function isChromaticColor(color) {
  if (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)) return false;
  const r = parseInt(color.slice(1, 3), 16);
  const g = parseInt(color.slice(3, 5), 16);
  const b = parseInt(color.slice(5, 7), 16);
  return Math.max(r, g, b) - Math.min(r, g, b) >= 18;
}
function appearanceAlphaColor(color, alpha) {
  if (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)) {
    return `rgba(128, 128, 128, ${Math.min(1, Math.max(0, alpha)).toFixed(3)})`;
  }
  const channels = [1, 3, 5].map(index => parseInt(color.slice(index, index + 2), 16));
  return `rgba(${channels.join(", ")}, ${Math.min(1, Math.max(0, alpha)).toFixed(3)})`;
}
function appearanceMinAlphaForContrast(foreground, backgrounds, minimum, baseAlpha) {
  const isHex = value => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
  const validSurfaces = (backgrounds || []).filter(isHex);
  // 与 appearanceAlphaColor 的三位小数输出对齐，先量化基准 alpha 再校验，避免边界值向下舍入跌破 4.5:1。
  const base = Number(Math.min(1, Math.max(0, baseAlpha)).toFixed(3));
  if (!validSurfaces.length || !isHex(foreground)) return base;
  const clears = alpha => validSurfaces.every(surface => appearanceContrastRatio(mixColor(surface, foreground, alpha), surface) >= minimum);
  if (clears(base)) return base;
  if (!clears(1)) return 1;
  let low = base,
    high = 1;
  // 按 16 次二分求最小满足 WCAG 对比度门槛的三位 alpha，保留原透明混色层次且不改写用户配置的 HEX。
  for (let index = 0; index < 16; index++) {
    const middle = (low + high) / 2;
    if (clears(middle)) high = middle;
    else low = middle;
  }
  const rounded = Math.min(1, Math.ceil(high * 1000) / 1000);
  return clears(rounded) ? rounded : Math.min(1, Number((rounded + 0.001).toFixed(3)));
}
export function appearanceTextColors(theme, { background, foreground, contrast: setting }, surfaces = null, secondarySurfaces = null) {
  const dark = theme === "dark",
    contrast = appearanceContrast(theme, setting);
  // 用户确认方案 B（2026-12-07）遵循 DESIGN.md 第 14 条：--muted 与 --text-secondary 继续使用前景色三位 alpha
  // 保持各层表面与背景图自然透出，但均按真实页面表面集合兜底 ≥ 4.5:1 对比度；
  // 当 --muted 为满足 4.5:1 上调时，--text-secondary 保持 >= mutedAlpha 且尽量维持 +0.09 alpha 阶差。
  const checkSurfaces =
    Array.isArray(surfaces) && surfaces.length ? surfaces : typeof background === "string" && /^#[0-9a-f]{6}$/i.test(background) ? [background] : [];
  const checkSecondarySurfaces = Array.isArray(secondarySurfaces) && secondarySurfaces.length ? secondarySurfaces : checkSurfaces;
  const baseMuted = dark ? 0.42 + 0.13 * contrast : 0.45 + 0.1 * contrast;
  const baseSecondary = 0.65 + 0.1 * contrast;
  const mutedAlpha = appearanceMinAlphaForContrast(foreground, checkSurfaces, 4.5, baseMuted);
  const secondaryAlpha = Math.min(
    1,
    Math.max(
      mutedAlpha,
      appearanceMinAlphaForContrast(foreground, checkSecondarySurfaces, 4.5, baseSecondary),
      Math.min(1, Number((mutedAlpha + 0.09).toFixed(3))),
    ),
  );
  return {
    "text-secondary": appearanceAlphaColor(foreground, secondaryAlpha),
    muted: appearanceAlphaColor(foreground, mutedAlpha),
    "sidebar-row-highlight": appearanceAlphaColor(foreground, dark ? 0.06 + 0.03 * contrast : 0.04 + 0.03 * contrast),
  };
}
function appearanceLuminance(color) {
  const channels = [1, 3, 5].map(index => {
    const channel = parseInt(color.slice(index, index + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}
export function appearanceContrastRatio(left, right) {
  const first = appearanceLuminance(left),
    second = appearanceLuminance(right);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}
function appearanceReadableForeground(background, preferred) {
  if (preferred && appearanceContrastRatio(background, preferred) >= 4.5) return preferred;
  return appearanceContrastRatio(background, "#000000") >= appearanceContrastRatio(background, "#ffffff") ? "#000000" : "#ffffff";
}
function appearanceAccessibleColor(color, background, minimum = 4.5) {
  if (appearanceContrastRatio(color, background) >= minimum) return color;
  const target = appearanceReadableForeground(background);
  let low = 0,
    high = 1;
  // 仅修正派生色的亮度，不改写用户填写的 HEX；16 次二分覆盖 8 位 RGB 的精度。
  for (let index = 0; index < 16; index++) {
    const middle = (low + high) / 2;
    if (appearanceContrastRatio(mixColor(color, target, middle), background) >= minimum) high = middle;
    else low = middle;
  }
  return mixColor(color, target, high);
}
function appearanceSettingsStroke(color, backgrounds, minimum) {
  const ratio = (stroke, surface) => appearanceContrastRatio(stroke, surface);
  const clears = stroke => backgrounds.every(surface => ratio(stroke, surface) >= minimum);
  if (clears(color)) return color;
  const closest = backgrounds.reduce((left, right) => (ratio(color, left) <= ratio(color, right) ? left : right));
  const adjusted = appearanceAccessibleColor(color, closest, minimum);
  if (clears(adjusted)) return adjusted;
  const score = stroke => Math.min(...backgrounds.map(surface => ratio(stroke, surface)));
  return score("#ffffff") > score("#000000") ? "#ffffff" : "#000000";
}
export function appearanceButtonColor(palette) {
  // Elver 自带默认按钮色；没有按钮色的其他主题继续沿用前景色派生。
  return /^#[0-9a-f]{6}$/i.test(palette.button) ? palette.button : null;
}
function appearanceHexToRgb(color) {
  return [parseInt(color.slice(1, 3), 16), parseInt(color.slice(3, 5), 16), parseInt(color.slice(5, 7), 16)];
}
function appearanceRgbToHex(r, g, b) {
  const byte = value =>
    Math.min(255, Math.max(0, Math.round(value)))
      .toString(16)
      .padStart(2, "0");
  return `#${byte(r)}${byte(g)}${byte(b)}`;
}
function appearanceRgbToHsl(r, g, b) {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b),
    min = Math.min(r, g, b);
  let h = 0,
    s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const delta = max - min;
    s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min);
    if (max === r) h = ((g - b) / delta + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / delta + 2) / 6;
    else h = ((r - g) / delta + 4) / 6;
  }
  return [h * 360, s, l];
}
function appearanceHslToHex(h, s, l) {
  const hue = (((h % 360) + 360) % 360) / 360;
  const sat = Math.min(1, Math.max(0, s));
  const lig = Math.min(1, Math.max(0, l));
  if (sat === 0) {
    const channel = lig * 255;
    return appearanceRgbToHex(channel, channel, channel);
  }
  const hue2rgb = (p, q, t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  const q = lig < 0.5 ? lig * (1 + sat) : lig + sat - lig * sat;
  const p = 2 * lig - q;
  return appearanceRgbToHex(hue2rgb(p, q, hue + 1 / 3) * 255, hue2rgb(p, q, hue) * 255, hue2rgb(p, q, hue - 1 / 3) * 255);
}
// 用户确认采用“极性固定 + 明暗视觉适应”按钮配色方案（与 DESIGN.md 普通 Button 规范及 docs/product-standards/core/settings.md#普通主按钮文字与状态层 同步）：
// - 按钮浅字/深字极性仅由配置底色 B 决定，跨浅色/深色背景永不翻转；
// - 宿主页面背景亮度 L(G) 仅通过单一连续因子 darkAdapt（L<=0.18 为 1，L>=0.35 为 0）调节明暗视觉适应：
//   浅底保持 Apple HIG 般的脆亮纯白与鲜明原色，深底启用柔和同色柔白与死区/荧光护栏去眩光；
// - 用户配置的原始 B 始终原样保存与展示，不回写任何派生微调结果；高对比度（prefers-contrast: more）下升格为纯黑白 >= 4.5:1。
function appearanceButtonDarkAdapt(programBackground) {
  const luminance = appearanceLuminance(programBackground);
  return Math.min(1, Math.max(0, (0.35 - luminance) / 0.17));
}
function appearanceButtonAdjustToWhiteCr(color, targetCr, satCap = 0.88) {
  const [r, g, b] = appearanceHexToRgb(color);
  const [h, s, l] = appearanceRgbToHsl(r, g, b);
  const effectiveSat = s > satCap ? satCap + (s - satCap) * 0.4 : s;
  let low = 0,
    high = l;
  for (let index = 0; index < 20; index++) {
    const middle = (low + high) / 2;
    if (appearanceContrastRatio(appearanceHslToHex(h, effectiveSat, middle), "#ffffff") >= targetCr) low = middle;
    else high = middle;
  }
  return appearanceHslToHex(h, effectiveSat, low);
}
function appearanceButtonRefineLightCanvas(color, { minLum = 0.54, greenMaxSat = 0.6, otherMaxSat = 0.84 } = {}) {
  const [r, g, b] = appearanceHexToRgb(color);
  const [h, s, l] = appearanceRgbToHsl(r, g, b);
  if (s < 0.15) return color;
  // 荧光绿/青绿（80°~175°）在深底易刺眼需轻收饱和度；暖黄（35°~65°）保持 >=86% 鲜度防发灰变泥。
  const isFluorescentGreen = h >= 80 && h <= 175;
  const isWarmYellow = h >= 35 && h <= 65;
  const satCap = isFluorescentGreen ? greenMaxSat : isWarmYellow ? Math.max(0.86, s * 0.96) : otherMaxSat;
  const effectiveSat = Math.min(s, satCap);
  const candidate = appearanceHslToHex(h, effectiveSat, l);
  if (appearanceLuminance(candidate) >= minLum) return candidate;
  let low = l,
    high = 0.9;
  for (let index = 0; index < 20; index++) {
    const middle = (low + high) / 2;
    if (appearanceLuminance(appearanceHslToHex(h, effectiveSat, middle)) < minLum) low = middle;
    else high = middle;
  }
  return appearanceHslToHex(h, effectiveSat, high);
}
function appearanceButtonSoftLightInk(bg, { minContrast = 3, highContrast = false, darkAdapt = 1 } = {}) {
  const adapt = Math.min(1, Math.max(0, darkAdapt));
  if (highContrast || adapt <= 0.001) return "#ffffff";
  const [r, g, b] = appearanceHexToRgb(bg);
  const [, s] = appearanceRgbToHsl(r, g, b);
  const crPure = appearanceContrastRatio(bg, "#ffffff");
  const baseWhite = s < 0.15 ? "#f3f4f6" : crPure >= 5 ? "#f5f7f9" : "#f8f9fb";
  const darkSoft = s < 0.15 ? baseWhite : mixColor(baseWhite, bg, crPure >= 5 ? 0.055 : 0.045);
  const candidate = mixColor("#ffffff", darkSoft, adapt);
  if (appearanceContrastRatio(bg, candidate) >= minContrast) return candidate;
  let low = 0,
    high = 1;
  for (let index = 0; index < 16; index++) {
    const middle = (low + high) / 2;
    if (appearanceContrastRatio(bg, mixColor(candidate, "#ffffff", middle)) >= minContrast) high = middle;
    else low = middle;
  }
  return mixColor(candidate, "#ffffff", high);
}
function appearanceButtonDarkInk(bg, { highContrast = false, darkAdapt = 1 } = {}) {
  const [r, g, b] = appearanceHexToRgb(bg);
  const [h, s] = appearanceRgbToHsl(r, g, b);
  if (s < 0.15) return highContrast || darkAdapt < 0.2 ? "#000000" : "#111111";
  // 黄色区（42°~66°）压暗向暖琥珀轻偏 -8° 避免暗橄榄绿脏边；白底压深至 L=0.004 保持锐利，黑底温润 L=0.018。
  const shiftedH = h >= 42 && h <= 66 ? h - 8 : h;
  const inkSat = Math.min(0.88, Math.max(0.45, s * 0.9));
  const targetY = highContrast ? 0.004 : 0.004 + 0.014 * Math.min(1, Math.max(0, darkAdapt));
  let low = 0,
    high = 0.25;
  for (let index = 0; index < 20; index++) {
    const middle = (low + high) / 2;
    if (appearanceLuminance(appearanceHslToHex(shiftedH, inkSat, middle)) < targetY) low = middle;
    else high = middle;
  }
  let ink = appearanceHslToHex(shiftedH, inkSat, (low + high) / 2);
  const crBlack = appearanceContrastRatio(bg, "#000000");
  const required = Math.min(highContrast ? 7 : 6.5, Math.max(4.5, crBlack * 0.8));
  if (appearanceContrastRatio(bg, ink) < required) {
    let lo = 0,
      hi = 1;
    for (let index = 0; index < 16; index++) {
      const middle = (lo + hi) / 2;
      if (appearanceContrastRatio(bg, mixColor(ink, "#000000", middle)) >= required) hi = middle;
      else lo = middle;
    }
    ink = mixColor(ink, "#000000", hi);
  }
  return ink;
}
function appearanceButtonDarkenClean(color, deltaL) {
  const [r, g, b] = appearanceHexToRgb(color);
  const [h, s, l] = appearanceRgbToHsl(r, g, b);
  if (s < 0.15) return mixColor(color, "#000000", Math.min(1, deltaL * 1.6));
  const hueShift = h >= 42 && h <= 66 ? -deltaL * 75 : 0;
  return appearanceHslToHex(h + hueShift, Math.min(1, s * (1 + deltaL * 0.6)), Math.max(0.02, l - deltaL));
}
function appearanceButtonColors(color, programBackground, { highContrast = false } = {}) {
  const white = "#ffffff";
  const [r, g, b] = appearanceHexToRgb(color);
  const [h, s, hslL] = appearanceRgbToHsl(r, g, b);
  const crWOrig = appearanceContrastRatio(color, white);
  const isYellow = s >= 0.25 && h >= 36 && h <= 76;
  const darkAdapt = appearanceButtonDarkAdapt(programBackground);
  // 极性仅由 B 决定：CR(B, 白)>=3.0 或非黄系且 HSL 明度 <=0.54 归浅字派，其余归深字派，跨明暗背景不翻转。
  const useLightInk = crWOrig >= 3 || (!isYellow && hslL <= 0.54);

  let bg = color;
  if (useLightInk) {
    // 浅底保留 Apple HIG 鲜明原色（仅兜底 <2.75 的荧光死区）；深底微压至 3.18 去荧光眩光并留出柔白空间。
    const targetWhiteCr = highContrast ? 4.5 : 2.75 + 0.43 * darkAdapt;
    if (crWOrig < targetWhiteCr) {
      bg = appearanceButtonAdjustToWhiteCr(color, targetWhiteCr, 0.94 - 0.06 * darkAdapt);
    }
  } else {
    bg = appearanceButtonRefineLightCanvas(color, {
      minLum: 0.5 + 0.04 * darkAdapt,
      greenMaxSat: 0.7 - 0.1 * darkAdapt,
      otherMaxSat: 0.92 - 0.08 * darkAdapt,
    });
  }

  const lumBg = appearanceLuminance(bg);
  const crW = appearanceContrastRatio(bg, white);
  const textMin = highContrast ? 4.5 : useLightInk ? Math.min(3, crW) : 3;
  const text = useLightInk
    ? appearanceButtonSoftLightInk(bg, { minContrast: textMin, highContrast, darkAdapt })
    : appearanceButtonDarkInk(bg, { highContrast, darkAdapt });
  const crDefault = appearanceContrastRatio(bg, text);

  // 状态层：极黑底（L<0.03）向白提亮 10%/16%；其余采用 HSL 保饱和压暗 4.5%/8.5%，
  // 使浅字按钮越按越清晰（避免旧版向白混色触发二分收缩粘连）、深字亮底不发泥且守住 >=4.5:1。
  const safeMix = (target, requestedWeight, floor) => {
    const candidate = mixColor(bg, target, requestedWeight);
    if (appearanceContrastRatio(candidate, text) >= floor) return candidate;
    let low = 0,
      high = requestedWeight;
    for (let index = 0; index < 16; index++) {
      const middle = (low + high) / 2;
      if (appearanceContrastRatio(mixColor(bg, target, middle), text) >= floor) low = middle;
      else high = middle;
    }
    return mixColor(bg, target, low);
  };
  const safeDarken = (requestedDelta, floor) => {
    const candidate = appearanceButtonDarkenClean(bg, requestedDelta);
    if (appearanceContrastRatio(candidate, text) >= floor) return candidate;
    let low = 0,
      high = requestedDelta;
    for (let index = 0; index < 16; index++) {
      const middle = (low + high) / 2;
      if (appearanceContrastRatio(appearanceButtonDarkenClean(bg, middle), text) >= floor) low = middle;
      else high = middle;
    }
    return appearanceButtonDarkenClean(bg, low);
  };

  let hover, active;
  if (lumBg < 0.03) {
    hover = safeMix(white, 0.1, textMin);
    active = safeMix(white, 0.16, textMin);
  } else if (useLightInk) {
    const lightFloor = Math.min(textMin, crDefault);
    hover = safeDarken(0.045, lightFloor);
    active = safeDarken(0.085, lightFloor);
  } else {
    const darkFloor = Math.min(4.5, crDefault);
    hover = safeDarken(0.045, darkFloor);
    active = safeDarken(0.085, darkFloor);
  }
  return { bg, text, hover, active, outline: "transparent" };
}
export function appearanceThemeColors(theme, palette, options = {}) {
  const { background, foreground, contrast: setting } = palette;
  const accent = /^#[0-9a-f]{6}$/i.test(palette.accent) ? palette.accent : foreground;
  const dark = theme === "dark",
    contrast = appearanceContrast(theme, setting);
  const surfaces = appearanceSurfaceColors(theme, palette);
  const configuredContrast = Number.isInteger(setting) ? Math.min(appearanceContrastMax, Math.max(appearanceContrastMin, setting)) : dark ? 60 : 45;
  // 用户要求整体参考 Codex：对比度同时驱动侧栏、边框、辅助文字、控件及强调底色。
  // 45/60 为浅/深默认值；侧栏是原生 surfaceUnder，代码区是 editorBackground，不能继续共用固定 3.5%/5% 混色。
  // 用户要求背景图片在会话栏、主导航、设置页与功能页同样生效：--side-tint 使用与 --side 同源的透明色罩，
  // --appearance-card-translucent 为卡片保留 52% 半透明底色，兼顾底图透出与高/低亮度壁纸上的文字可读性；
  // 原始不透明 --side 与 --appearance-card-bg 保持不变，供无背景图模式与主题过渡 contrast-color() 使用。
  const sideTintWeight = dark ? 0.16 + (configuredContrast - 60) * 0.0015 : 0.04 + (configuredContrast - 45) * 0.0012;
  const side = mixColor(background, dark ? "#000000" : foreground, sideTintWeight);
  const sideTint = appearanceAlphaColor(dark ? "#000000" : foreground, sideTintWeight);
  const accentText = appearanceAccessibleColor(dark ? mixColor(accent, "#ffffff", 0.3 + 0.15 * contrast) : accent, background);
  // 实色强调操作与普通主按钮分开：相对亮度超过 0.6 的明亮颜色保留黑字，其余优先白字；文字至少 4.5:1，焦点至少 3:1。
  const onAccent = appearanceLuminance(accent) > 0.6 ? "#000000" : "#ffffff";
  const accentSolid = appearanceAccessibleColor(accent, onAccent);
  const accentHover = appearanceAccessibleColor(mixColor(accentSolid, onAccent, 0.08), onAccent);
  const accentActive = appearanceAccessibleColor(mixColor(accentSolid, onAccent, 0.14), onAccent);
  const selection = dark ? mixColor("#000000", accent, 0.22 + 0.12 * contrast) : mixColor(background, accent, 0.13 + 0.05 * contrast);
  const primaryText = appearanceReadableForeground(foreground, surfaces["control-bg"]);
  const primaryHover = appearanceAccessibleColor(mixColor(foreground, background, 0.08), primaryText);
  const primaryActive = appearanceAccessibleColor(mixColor(foreground, background, 0.14), primaryText);
  const customButton = appearanceButtonColor(palette);
  // 设置和管理卡片共用 68% 输入框表面 + 32% 页面背景；背景和按钮引用同一份舍入后的实色。
  const card = mixColor(background, surfaces["composer-bg"], 0.68);
  const cardTranslucent = appearanceAlphaColor(card, 0.52);
  const danger = dark ? "#ff9c97" : "#b42318";
  // 顶部提醒和输入区状态提示使用独立语义层，不复用普通控件底色；深色背景提高强调色混合比例。
  const noticeBg = mixColor(background, accent, dark ? 0.22 : 0.12);
  const noticeText = appearanceReadableForeground(noticeBg, foreground);
  const noticeBorder = appearanceAccessibleColor(accent, noticeBg, 3);
  // 用户要求错误 Toast 采用轻透语义红（方案 A）：使用纯正红基准色派生底色、边框和红系可读文字，
  // 不再用深色淡粉文字色 danger 混底色，避免深色模式下发灰发褐；同时按 4.5:1 / 3:1 核对对比度。
  const noticeErrorBase = dark ? "#dc2626" : "#ef4444";
  const noticeErrorBg = mixColor(background, noticeErrorBase, dark ? 0.24 : 0.1);
  const noticeErrorText = appearanceAccessibleColor(dark ? "#fecaca" : "#991b1b", noticeErrorBg, 4.5);
  const noticeErrorBorder = appearanceAccessibleColor(dark ? "#ef4444" : "#dc2626", noticeErrorBg, 3);
  const focus = appearanceAccessibleColor(dark ? mixColor(background, accentText, 0.7 + 0.1 * contrast) : accent, background, 3);
  // 设置内描边同时邻接控件填充与卡片；独立校验实际表面，保留其他区域既有焦点和错误颜色。
  const settingsSurfaces = [background, card, surfaces["composer-bg"], surfaces["composer-hover"], surfaces["control-bg"]];
  // 与 appearanceTextColors / appearanceAlphaColor 的侧栏选中层同步，以实际三位 alpha 合成底色。
  const sidebarHighlight = Number(Math.min(1, Math.max(0, dark ? 0.06 + 0.03 * contrast : 0.04 + 0.03 * contrast)).toFixed(3));
  const hoverSolid = mixColor(background, foreground, sidebarHighlight);
  const sessionStatusSurfaces = [side, background, surfaces["control-bg"], mixColor(side, foreground, sidebarHighlight)];
  const buttons = {};
  const highContrast = Boolean(options?.highContrast);
  // 与 style.css 的审批/设置卡片及管理页的 card/popover 表面对齐；不改变发送、危险、强调按钮和无自定义色主题。
  for (const [prefix, _surface] of Object.entries({
    button: background,
    "button-side": side,
    "button-card": card,
    "button-composer": surfaces["composer-bg"],
    "button-control": surfaces["control-bg"],
  })) {
    const colors = customButton
      ? appearanceButtonColors(customButton, background, { highContrast })
      : { bg: foreground, text: primaryText, hover: primaryHover, active: primaryActive, outline: "transparent" };
    for (const [part, value] of Object.entries(colors)) buttons[`${prefix}-${part}`] = value;
  }
  const code = mixColor(background, dark ? foreground : "#ffffff", dark ? 0.07 : 0.12);
  const skill = dark ? "#75b7ef" : "#3f86c7";
  const sideHoverSolid = mixColor(side, foreground, sidebarHighlight);
  // 架构分层（2026-12-07）：--muted 负责基底与常规悬停表面，--text-secondary 额外兜底 appearanceSurfaceColors 的全部抬升悬停表面
  // （composer-hover / control-hover）以及选中/定位高亮底，避免抬升悬停态绑架全站 --muted 压平三层视觉层次。
  const elevatedSurfaceBgs = Object.entries(surfaces)
    .filter(([key]) => key !== "tooltip-bg" && (key.endsWith("-bg") || key.endsWith("-hover")))
    .map(([, value]) => value);
  const textSurfaces = [background, side, code, surfaces["control-bg"], card, surfaces["composer-bg"], hoverSolid, sideHoverSolid];
  const secondaryTextSurfaces = [
    ...textSurfaces,
    ...elevatedSurfaceBgs,
    mixColor(side, skill, 0.18),
    mixColor(side, skill, 0.24),
    mixColor(background, "#3b82f6", 0.16),
  ];
  const semanticTextSurfaces = [side, background, card, surfaces["control-bg"], surfaces["control-hover"], hoverSolid, sideHoverSolid];
  return {
    bg: background,
    text: foreground,
    accent,
    "on-accent": onAccent,
    ...appearanceTextColors(theme, palette, textSurfaces, secondaryTextSurfaces),
    ...surfaces,
    side,
    "side-tint": sideTint,
    "appearance-card-bg": card,
    "appearance-card-translucent": cardTranslucent,
    code,
    hover: appearanceAlphaColor(foreground, dark ? 0.06 + 0.03 * contrast : 0.04 + 0.03 * contrast),
    line: appearanceAlphaColor(foreground, 0.06 + 0.04 * contrast),
    "line-heavy": appearanceAlphaColor(foreground, dark ? 0.12 + 0.06 * contrast : 0.09 + 0.06 * contrast),
    "line-light": appearanceAlphaColor(foreground, dark ? 0.03 + 0.02 * contrast : 0.04 + 0.02 * contrast),
    "accent-text": accentText,
    "accent-text-hover": appearanceAccessibleColor(mixColor(accentText, foreground, 0.18), background),
    "accent-solid": accentSolid,
    "accent-solid-hover": accentHover,
    "accent-solid-active": accentActive,
    "accent-soft": dark ? mixColor("#000000", accent, 0.2 + 0.08 * contrast) : mixColor(background, accent, 0.11 + 0.04 * contrast),
    "accent-soft-hover": dark ? mixColor("#000000", accent, 0.21 + 0.1 * contrast) : mixColor(background, accent, 0.12 + 0.045 * contrast),
    "accent-soft-active": selection,
    "accent-indicator": appearanceAccessibleColor(accent, background, 3),
    "focus-ring": focus,
    "settings-field-focus": appearanceSettingsStroke(focus, settingsSurfaces, 3),
    "settings-field-error": appearanceSettingsStroke(danger, settingsSurfaces, 3),
    "settings-error-text": appearanceSettingsStroke(danger, [card, surfaces["control-bg"]], 4.5),
    "selection-bg": selection,
    "selection-text": appearanceReadableForeground(selection, foreground),
    // 当前外观通过 HEX 独立配置，不借用 Codex 账号强调色来源；按原生自定义配色路径保留中性发送按钮和用户气泡。
    "primary-bg": foreground,
    "primary-text": primaryText,
    "primary-hover": primaryHover,
    "primary-active": primaryActive,
    ...buttons,
    "user-message-bg": appearanceAlphaColor(foreground, 0.05),
    "user-message-text": foreground,
    "notice-bg": noticeBg,
    "notice-text": noticeText,
    "notice-border": noticeBorder,
    "notice-accent": accent,
    "notice-error-bg": noticeErrorBg,
    "notice-error-text": noticeErrorText,
    "notice-error-border": noticeErrorBorder,
    // 用户确认状态语义色：审批琥珀、占用紫红、回复深色偏白/浅色中灰、执行中星轨彗星跟随主题强调色、定时蓝紫、后台青绿。
    // 不改已认可的未读蓝点和异常红；各入口及自定义主题共用至少 3:1 的图标对比度。
    warning: appearanceSettingsStroke(dark ? "#f4bb4f" : "#a56200", [side, background, surfaces["control-bg"]], 3),
    // 用户确认（2026-12-02 / 2026-12-07）：小号警告文字、会话限流/过载报错及阅读页等待态文字须满足 DESIGN.md 4.5:1 对比度，
    // 在浅色/自定义主题下同时按 semanticTextSurfaces（含 bg/side 悬停）校验，深色保持 #f4bb4f。
    "warning-text": appearanceSettingsStroke(dark ? "#f4bb4f" : "#8a5000", semanticTextSurfaces, 4.5),
    // 用户确认（2026-12-03 / 2026-12-07）：会话终态、过程错误及变更页删除/冲突状态文字统一使用经 4.5:1 校验的 --danger-text，
    // 同时覆盖 10% 语义徽章轻底色，浅色默认 #b42318、深色默认 #ff9c97，自定义主题同步校验各表面对比度。
    "danger-text": appearanceSettingsStroke(danger, [...semanticTextSurfaces, mixColor(background, danger, 0.1)], 4.5),
    // 用户确认（2026-12-07 方案 B）：变更页新增徽章、增行统计与阅读页运行/完成态文字统一使用经 4.5:1 校验的 --green-text，
    // 同时覆盖主背景、侧栏、控件底、悬停态及不透明 10% 绿底徽章表面（color-mix 基准为 --green 混 --bg）。
    "green-text": appearanceSettingsStroke(
      dark ? "#77c7a0" : "#126e42",
      [...semanticTextSurfaces, mixColor(background, dark ? "#77c7a0" : "#168350", 0.1)],
      4.5,
    ),
    // 参考 Codex App 与 DESIGN.md 第 14 条：编辑区/气泡内联 Skill、变更页修改/重命名徽章及表格激活工作表标签须同时满足 4.5:1 对比度，
    // 浅色默认 #2563a6、深色默认 #75b7ef；--skill 由主题显式输出并与 10%/12% 轻底色同源校验，消除跨 OS 深浅模式偏差。
    "skill-text": appearanceSettingsStroke(
      dark ? "#75b7ef" : "#2563a6",
      [
        surfaces["composer-bg"],
        mixColor(background, foreground, 0.05),
        ...semanticTextSurfaces,
        mixColor(background, skill, 0.1),
        mixColor(background, skill, 0.12),
      ],
      4.5,
    ),
    // 用户确认对齐 Codex App（2026-12-08）：编辑区与会话气泡内联 Skill 标签（及同组行内原子标签）
    // 在有彩主题下跟随当前主题强调色 palette.accent 派生，黑白/极低饱和度中性主题（如 ChatGPT）回退经典蓝，
    // 并同时按编辑区表面、用户消息气泡底色与主背景校验 >= 4.5:1 对比度；不影响变更页/文件树复用的 --skill/--skill-text。
    "skill-mention-text": appearanceSettingsStroke(
      isChromaticColor(accent) ? (dark ? mixColor(accent, "#ffffff", 0.3 + 0.15 * contrast) : accent) : dark ? "#75b7ef" : "#2563a6",
      [surfaces["composer-bg"], mixColor(background, foreground, 0.05), background, side],
      4.5,
    ),
    // 用户拍板方案 A1（2026-12-08）：编辑区与会话气泡行内 `@` 工作区文件/目录提及采用青绿基准色（浅色 #0d6e6e，深色 #5eead4），
    // 与跟随主题强调色的行内 Skill 标签（--skill-mention-text）清晰区分，并同步在编辑区、用户气泡底、主背景与侧栏四表面校验 >= 4.5:1 对比度。
    "file-mention-text": appearanceSettingsStroke(
      dark ? "#5eead4" : "#0d6e6e",
      [surfaces["composer-bg"], mixColor(background, foreground, 0.05), background, side],
      4.5,
    ),
    ...Object.fromEntries(
      Object.entries({
        occupied: dark ? "#d68abb" : "#9f4f84",
        reply: dark ? "#e6e8ed" : "#626b77",
        // 用户确认方案 B（星轨彗星）：执行中状态主色由当前主题强调色派生（深色适度提亮 24% 避免发暗），并校验四表面至少 3:1 对比度。
        active: dark ? mixColor(accent, "#ffffff", 0.24) : accent,
        scheduled: dark ? "#b4a1f4" : "#7153c1",
        background: dark ? "#6bcba7" : "#138564",
      }).map(([name, color]) => [`session-status-${name}`, appearanceSettingsStroke(color, sessionStatusSurfaces, 3)]),
    ),
    danger,
    "on-danger": dark ? "#171717" : "#ffffff",
    // 用户确认（2026-12-08 方案 A 消息弹窗）：实心危险按钮与危险语义柔底槽使用纯正语义红基准色配白字，
    // 与深色文字色 --danger（#ff9c97）解耦，保证浅/深色与自定义主题下的警示感及 >= 4.5:1 文字对比度。
    "danger-solid": dark ? "#dc2626" : "#c81e1e",
    "danger-solid-hover": dark ? "#e53535" : "#b41a1a",
    "danger-solid-active": dark ? "#c81e1e" : "#9b1616",
    "on-danger-solid": "#ffffff",
    "confirmation-danger-bg": dark ? "rgba(239, 68, 68, 0.13)" : "rgba(220, 38, 38, 0.08)",
    "confirmation-danger-border": dark ? "rgba(248, 113, 113, 0.24)" : "rgba(220, 38, 38, 0.18)",
    "confirmation-danger-icon": dark ? "#f87171" : "#c81e1e",
    green: dark ? "#77c7a0" : "#168350",
    skill,
  };
}
export function appearanceSurfaceColors(theme, { background, foreground, contrast: setting }) {
  // 用户要求排队、菜单和 hover 按 Codex 外观派生，不能把某个主题的 HEX 值作为其他主题的固定背景。
  // 对比度来自当前主题/模式；缺项兼容原来的深色 60、浅色 45，两种表面保留各自的原生公式。
  const dark = theme === "dark",
    contrast = appearanceContrast(theme, setting);
  const control = mixColor(background, dark ? foreground : "#ffffff", dark ? 0.06 + 0.05 * contrast : 0.09 + 0.04 * contrast);
  const composer = mixColor(background, dark ? foreground : "#ffffff", dark ? 0.08 + 0.08 * contrast : 0.16 + 0.12 * contrast);
  const hoverStrength = dark ? 0.06 + 0.03 * contrast : 0.04 + 0.03 * contrast;
  return {
    "composer-bg": composer,
    // 用户要求模型按钮 hover 参考 Codex：在输入框表面叠加随对比度变化的文字基色，不能使用更暗的页面 hover。
    "composer-hover": mixColor(composer, foreground, hoverStrength),
    "control-bg": control,
    "control-hover": mixColor(control, foreground, hoverStrength),
    // 用户要求深色模型／推理分组线更清晰：原生重边框比例随对比度变化，默认 .12 + .06 * .6 = .156；浅色保留原页面线色。
    "menu-divider": dark ? mixColor(control, foreground, 0.12 + 0.06 * contrast) : mixColor(background, foreground, 0.14),
    // 普通文字提示在浅色下反色；上下文等详细提示沿用控件表面，不使用这组普通 tooltip 颜色。
    "tooltip-bg": dark ? control : foreground,
    "tooltip-text": dark ? foreground : background,
  };
}
