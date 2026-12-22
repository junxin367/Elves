// 内置背景图片预设注册表（零 DOM 依赖，与 apps/elves-workspace/src/pages/settings/model/appearanceModel.ts 同步）：
// 用户特定要求（2026-12-22）：
// - 默认背景按当前主题明暗区分：白色系列（浅色 light）默认「晴雾波纹」（parity-mist），否则（深色 dark）默认「远山层岚」（misty-peaks）；
// - 默认背景透明度为 30%（见 theme.js backgroundOpacityDefault）；
// - 同时提供多张轻量离线自带背景图供用户选择，并与「无背景」（none）及用户本地上传图片（custom）互斥切换。

export const BACKGROUND_PRESET_NONE = "none";
export const BACKGROUND_PRESET_CUSTOM = "custom";
export const DEFAULT_LIGHT_BACKGROUND_PRESET_ID = "parity-mist";
export const DEFAULT_DARK_BACKGROUND_PRESET_ID = "misty-peaks";
export const DEFAULT_BACKGROUND_PRESET_ID = DEFAULT_LIGHT_BACKGROUND_PRESET_ID;

export function defaultBackgroundPresetForTheme(theme) {
  return theme === "light" ? DEFAULT_LIGHT_BACKGROUND_PRESET_ID : DEFAULT_DARK_BACKGROUND_PRESET_ID;
}

export const BUILTIN_BACKGROUND_PRESETS = Object.freeze([
  Object.freeze({ id: "parity-mist", label: "晴雾波纹", src: "/backgrounds/parity-mist.png" }),
  Object.freeze({ id: "dawn-silk", label: "晨曦霞光", src: "/backgrounds/dawn-silk.svg" }),
  Object.freeze({ id: "mint-breeze", label: "薄荷云影", src: "/backgrounds/mint-breeze.svg" }),
  Object.freeze({ id: "aurora-mist", label: "极光青黛", src: "/backgrounds/aurora-mist.svg" }),
  Object.freeze({ id: "twilight-iris", label: "暮色紫霓", src: "/backgrounds/twilight-iris.svg" }),
  Object.freeze({ id: "midnight-nebula", label: "深海星尘", src: "/backgrounds/midnight-nebula.svg" }),
  Object.freeze({ id: "misty-peaks", label: "远山层岚", src: "/backgrounds/misty-peaks.svg" }),
]);

const BUILTIN_BACKGROUND_MAP = new Map(BUILTIN_BACKGROUND_PRESETS.map(item => [item.id, item]));

export function listBuiltinBackgroundPresets() {
  return BUILTIN_BACKGROUND_PRESETS;
}

export function findBuiltinBackgroundPreset(id) {
  return typeof id === "string" ? BUILTIN_BACKGROUND_MAP.get(id) || null : null;
}

export function normalizeBackgroundPreset(value, fallback = DEFAULT_BACKGROUND_PRESET_ID) {
  if (value === BACKGROUND_PRESET_NONE || value === BACKGROUND_PRESET_CUSTOM) return value;
  if (typeof value === "string" && BUILTIN_BACKGROUND_MAP.has(value)) return value;
  return fallback;
}

export function resolveActiveBackground(backgroundPreset, customBackground) {
  const presetId = normalizeBackgroundPreset(backgroundPreset, DEFAULT_BACKGROUND_PRESET_ID);
  if (presetId === BACKGROUND_PRESET_NONE) return null;
  if (presetId === BACKGROUND_PRESET_CUSTOM) {
    const dataUrl = typeof customBackground?.dataUrl === "string" ? customBackground.dataUrl : "";
    if (!dataUrl) return null;
    return {
      kind: "custom",
      id: BACKGROUND_PRESET_CUSTOM,
      src: dataUrl,
      name: typeof customBackground?.name === "string" && customBackground.name.trim() ? customBackground.name.trim() : "背景图片",
    };
  }
  const preset = findBuiltinBackgroundPreset(presetId);
  if (!preset) return null;
  return {
    kind: "preset",
    id: preset.id,
    src: preset.src,
    name: preset.label,
  };
}
