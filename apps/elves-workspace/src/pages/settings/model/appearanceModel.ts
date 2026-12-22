// 外观设置核心模型与数值钳位（零 React 依赖，对齐 assets/harness/features/appearance/theme.js 与 dialog.js）：
// 色彩转换、字体检测与背景图校验拆分至 ./appearanceColorFont 并在此统一重导出。

import { normalizeFontFamily } from "./appearanceColorFont";

export * from "./appearanceColorFont";

// 按 6072e9be6 恢复（LP-0332）：旧位置 assets/harness/features/appearance/theme.js:380,419；
// themeMode 统一为 manual/auto 单一口径（默认 manual），与 theme.js 及 runtimeBridge.ts 保持一致。
export type ThemeMode = "auto" | "manual";
export type StoredAppearanceThemeMode = ThemeMode;
export type ResolvedThemeSurface = "light" | "dark";
export type ThemeModeSelection = ThemeMode | ResolvedThemeSurface | "system";
export type BackgroundFit = "cover" | "contain";
export type BuiltinBackgroundPresetId = "parity-mist" | "dawn-silk" | "mint-breeze" | "aurora-mist" | "twilight-iris" | "midnight-nebula" | "misty-peaks";
export type BackgroundPresetId = "none" | "custom" | BuiltinBackgroundPresetId;
export type FontWeightChoice = 400 | 500 | 600;
export type ProjectThreadLimit = 5 | 10 | 20 | 50;

export interface BackgroundPresetDefinition {
  readonly id: BuiltinBackgroundPresetId;
  readonly label: string;
  readonly src: string;
}

export const BACKGROUND_PRESET_NONE = "none" as const;
export const BACKGROUND_PRESET_CUSTOM = "custom" as const;
// 用户特定要求（2026-12-22）：默认背景按主题明暗区分——白色系列（浅色 light）用「晴雾波纹」（parity-mist），否则（深色 dark）用「远山层岚」（misty-peaks），默认透明度 30%。
export const DEFAULT_LIGHT_BACKGROUND_PRESET_ID: BuiltinBackgroundPresetId = "parity-mist";
export const DEFAULT_DARK_BACKGROUND_PRESET_ID: BuiltinBackgroundPresetId = "misty-peaks";
export const DEFAULT_BACKGROUND_PRESET_ID: BuiltinBackgroundPresetId = DEFAULT_LIGHT_BACKGROUND_PRESET_ID;

export function defaultBackgroundPresetForTheme(theme: ResolvedThemeSurface): BuiltinBackgroundPresetId {
  return theme === "light" ? DEFAULT_LIGHT_BACKGROUND_PRESET_ID : DEFAULT_DARK_BACKGROUND_PRESET_ID;
}

// 与 assets/harness/features/appearance/background-presets.js 保持同构内置背景图清单。
export const BUILTIN_BACKGROUND_PRESETS: readonly BackgroundPresetDefinition[] = Object.freeze([
  Object.freeze({ id: "parity-mist", label: "晴雾波纹", src: "/backgrounds/parity-mist.png" }),
  Object.freeze({ id: "dawn-silk", label: "晨曦霞光", src: "/backgrounds/dawn-silk.svg" }),
  Object.freeze({ id: "mint-breeze", label: "薄荷云影", src: "/backgrounds/mint-breeze.svg" }),
  Object.freeze({ id: "aurora-mist", label: "极光青黛", src: "/backgrounds/aurora-mist.svg" }),
  Object.freeze({ id: "twilight-iris", label: "暮色紫霓", src: "/backgrounds/twilight-iris.svg" }),
  Object.freeze({ id: "midnight-nebula", label: "深海星尘", src: "/backgrounds/midnight-nebula.svg" }),
  Object.freeze({ id: "misty-peaks", label: "远山层岚", src: "/backgrounds/misty-peaks.svg" }),
]);

const BUILTIN_BACKGROUND_PRESET_MAP = new Map<string, BackgroundPresetDefinition>(BUILTIN_BACKGROUND_PRESETS.map(item => [item.id, item]));

export interface ThemePaletteColors {
  readonly background: string;
  readonly foreground: string;
  readonly accent: string;
  readonly button?: string;
  readonly contrast: number;
}

export interface ThemePresetDefinition {
  readonly id: string;
  readonly label: string;
  readonly source: "builtin" | "custom";
  readonly colors: {
    readonly light: ThemePaletteColors;
    readonly dark: ThemePaletteColors;
  };
}

export interface AppearanceSettings {
  themeMode: ThemeMode;
  themePreset: string;
  fontSize: number;
  codeFontSize: number;
  fileReadingFontSize: number;
  contrast: number;
  backgroundPreset: BackgroundPresetId;
  backgroundPresetCustomized: boolean;
  backgroundOpacity: number;
  backgroundFit: BackgroundFit;
  conversationWidth: number;
  liveThreadCacheLimit: number;
  projectThreadLimit: ProjectThreadLimit;
  uiFontWeight: FontWeightChoice;
  codeFontWeight: FontWeightChoice;
  uiFont: string;
  codeFont: string;
}

export type AppearanceSettingsPatch = Partial<{
  [K in keyof AppearanceSettings]: AppearanceSettings[K] | string | number | null | undefined;
}>;

export const THEME_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const PROJECT_THREAD_LIMITS: readonly ProjectThreadLimit[] = Object.freeze([5, 10, 20, 50]);
export const FONT_WEIGHT_CHOICES: readonly FontWeightChoice[] = Object.freeze([400, 500, 600]);

// 用户特定要求（同步 assets/harness/features/appearance/theme.js 与产品规范）：
// - 默认字号为界面 14px（10～32px）、代码 12px（8～32px）、文件阅读 13px（6～32px）；
// - 对比度范围 0～100%（浅色默认 45、深色默认 60）；
// - 背景图片未手动选择时，浅色主题默认「晴雾波纹」（parity-mist）、深色主题默认「远山层岚」（misty-peaks），默认透明度 30%（范围 1～100%）；
// - 会话正文宽度上限默认 950px（范围 320～3840px）；
// - 实时会话缓存数默认 4 个（范围 1～20 个，仅保存于当前客户端）；
// - Android 自动主题光照阈值默认 10 lux（范围 5～40 lux）。
export const APPEARANCE_BOUNDS = Object.freeze({
  fontSize: Object.freeze({ min: 10, max: 32, default: 14 }),
  codeFontSize: Object.freeze({ min: 8, max: 32, default: 12 }),
  fileReadingFontSize: Object.freeze({ min: 6, max: 32, default: 13 }),
  contrast: Object.freeze({ min: 0, max: 100, lightDefault: 45, darkDefault: 60 }),
  backgroundOpacity: Object.freeze({ min: 1, max: 100, default: 30 }),
  conversationWidth: Object.freeze({ min: 320, max: 3840, default: 950 }),
  liveThreadCacheLimit: Object.freeze({ min: 1, max: 20, default: 4 }),
  automaticThemeLightLux: Object.freeze({ min: 5, max: 40, default: 10 }),
});

export const DEFAULT_APPEARANCE_SETTINGS: Readonly<AppearanceSettings> = Object.freeze({
  // 按 6072e9be6 恢复（LP-0332）：旧位置 assets/harness/features/appearance/theme.js:380，默认 manual。
  themeMode: "manual",
  themePreset: "elver",
  fontSize: APPEARANCE_BOUNDS.fontSize.default,
  codeFontSize: APPEARANCE_BOUNDS.codeFontSize.default,
  fileReadingFontSize: APPEARANCE_BOUNDS.fileReadingFontSize.default,
  contrast: APPEARANCE_BOUNDS.contrast.lightDefault,
  backgroundPreset: DEFAULT_BACKGROUND_PRESET_ID,
  backgroundPresetCustomized: false,
  backgroundOpacity: APPEARANCE_BOUNDS.backgroundOpacity.default,
  backgroundFit: "cover",
  conversationWidth: APPEARANCE_BOUNDS.conversationWidth.default,
  liveThreadCacheLimit: APPEARANCE_BOUNDS.liveThreadCacheLimit.default,
  projectThreadLimit: 5,
  uiFontWeight: 400,
  codeFontWeight: 400,
  uiFont: "",
  codeFont: "",
});

// 与 assets/harness/themes/{index,elver,chatgpt,vscode-plus}.json 保持同源默认色板定义。
export const BUILTIN_THEME_PRESETS: readonly ThemePresetDefinition[] = Object.freeze([
  Object.freeze({
    id: "elver",
    label: "Elver",
    source: "builtin" as const,
    colors: Object.freeze({
      light: Object.freeze({
        background: "#ffffff",
        foreground: "#1a1c1f",
        accent: "#0078d4",
        button: "#16a34a",
        contrast: 45,
      }),
      dark: Object.freeze({
        background: "#222222",
        foreground: "#d4d4d4",
        accent: "#0078d4",
        button: "#16a34a",
        contrast: 60,
      }),
    }),
  }),
  Object.freeze({
    id: "chatgpt",
    label: "ChatGPT",
    source: "builtin" as const,
    colors: Object.freeze({
      light: Object.freeze({
        background: "#ffffff",
        foreground: "#1f1f1f",
        accent: "#171717",
        contrast: 45,
      }),
      dark: Object.freeze({
        background: "#171717",
        foreground: "#ededed",
        accent: "#ededed",
        contrast: 60,
      }),
    }),
  }),
  Object.freeze({
    id: "vscode-plus",
    label: "VS Code Plus",
    source: "builtin" as const,
    colors: Object.freeze({
      light: Object.freeze({
        background: "#ffffff",
        foreground: "#3b3b3b",
        accent: "#0078d4",
        contrast: 45,
      }),
      dark: Object.freeze({
        background: "#1f1f1f",
        foreground: "#cccccc",
        accent: "#0078d4",
        contrast: 60,
      }),
    }),
  }),
]);

function parseFiniteNumber(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function clampInteger(raw: unknown, min: number, max: number, fallback: number): number {
  const num = parseFiniteNumber(raw);
  if (num === null) return Math.min(max, Math.max(min, Math.round(fallback)));
  return Math.min(max, Math.max(min, Math.round(num)));
}

// 按 6072e9be6 恢复（LP-0332）：旧位置 assets/harness/features/appearance/theme.js:419；
// 仅接受 "auto" | "manual"，其余非法值（含旧 "system"/"light"/"dark"）回退基线。
function normalizeThemeMode(raw: unknown, fallback: ThemeMode): ThemeMode {
  if (raw === "auto" || raw === "manual") return raw;
  return fallback;
}

// 用户要求自动/浅色/深色三个预览选项；浅色和深色仍沿用原有 manual 存储与自动模式切换约束。（LP-0333 按 6072e9be6 恢复：旧位置 assets/harness/features/appearance/apply.js:257-268）
export function resolveStoredAppearanceThemeSelection(
  selection: ThemeModeSelection,
  automaticTheme: ResolvedThemeSurface,
): { readonly themeMode: StoredAppearanceThemeMode; readonly theme: ResolvedThemeSurface } {
  if (selection === "auto" || selection === "system") {
    return { themeMode: "auto", theme: automaticTheme };
  }
  if (selection === "manual") {
    return { themeMode: "manual", theme: automaticTheme };
  }
  return { themeMode: "manual", theme: selection };
}

function normalizeBackgroundFit(raw: unknown, fallback: BackgroundFit): BackgroundFit {
  return raw === "cover" || raw === "contain" ? raw : fallback;
}

export function normalizeBackgroundPreset(raw: unknown, fallback: BackgroundPresetId = DEFAULT_BACKGROUND_PRESET_ID): BackgroundPresetId {
  if (raw === BACKGROUND_PRESET_NONE || raw === BACKGROUND_PRESET_CUSTOM) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (BUILTIN_BACKGROUND_PRESET_MAP.has(trimmed)) return trimmed as BuiltinBackgroundPresetId;
  }
  return fallback;
}

export function findBackgroundPreset(id: unknown): BackgroundPresetDefinition | null {
  return typeof id === "string" ? (BUILTIN_BACKGROUND_PRESET_MAP.get(id) ?? null) : null;
}

export function resolveActiveBackground(
  backgroundPreset: unknown,
  customBackground?: { readonly dataUrl?: string; readonly name?: string } | null,
): { readonly kind: "preset" | "custom"; readonly id: BackgroundPresetId; readonly src: string; readonly name: string } | null {
  const presetId = normalizeBackgroundPreset(backgroundPreset, DEFAULT_BACKGROUND_PRESET_ID);
  if (presetId === BACKGROUND_PRESET_NONE) return null;
  if (presetId === BACKGROUND_PRESET_CUSTOM) {
    const dataUrl = typeof customBackground?.dataUrl === "string" ? customBackground.dataUrl : "";
    if (!dataUrl) return null;
    const trimmedName = typeof customBackground?.name === "string" ? customBackground.name.trim() : "";
    return { kind: "custom", id: BACKGROUND_PRESET_CUSTOM, src: dataUrl, name: trimmedName || "背景图片" };
  }
  const preset = findBackgroundPreset(presetId);
  if (!preset) return null;
  return { kind: "preset", id: preset.id, src: preset.src, name: preset.label };
}

function normalizeFontWeight(raw: unknown, fallback: FontWeightChoice): FontWeightChoice {
  const num = parseFiniteNumber(raw);
  if (num === 400 || num === 500 || num === 600) return num;
  return fallback;
}

function normalizeProjectThreadLimit(raw: unknown, fallback: ProjectThreadLimit): ProjectThreadLimit {
  const num = parseFiniteNumber(raw);
  if (num === 5 || num === 10 || num === 20 || num === 50) return num;
  return fallback;
}

export function clampAutomaticThemeLightLux(raw: unknown): number {
  const { min, max, default: fallback } = APPEARANCE_BOUNDS.automaticThemeLightLux;
  return typeof raw === "number" && Number.isInteger(raw) ? Math.min(max, Math.max(min, raw)) : fallback;
}

/**
 * 校验并解析设置页数字框提交值（对齐 dialog.js bindAppearanceNumberValue）：
 * - clampToMax 开启时（三项字号统一使用），输入超过上限的整数视为有效并钳位至 max（32px）；
 * - 空值、小数、非数字或低于 min 均判定无效，由调用方恢复原值并显示字段错误。
 */
export function parseAppearanceNumberInput(raw: string, options: { min: number; max: number; clampToMax?: boolean }): { valid: boolean; value: number | null } {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return { valid: false, value: null };
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < options.min) {
    return { valid: false, value: null };
  }
  if (!options.clampToMax && parsed > options.max) {
    return { valid: false, value: null };
  }
  return { valid: true, value: Math.min(options.max, parsed) };
}

function resolveBaseAppearance(base: Partial<AppearanceSettings>): AppearanceSettings {
  return {
    themeMode: normalizeThemeMode(base.themeMode, DEFAULT_APPEARANCE_SETTINGS.themeMode),
    themePreset: typeof base.themePreset === "string" && THEME_ID_PATTERN.test(base.themePreset) ? base.themePreset : DEFAULT_APPEARANCE_SETTINGS.themePreset,
    fontSize: clampInteger(base.fontSize, APPEARANCE_BOUNDS.fontSize.min, APPEARANCE_BOUNDS.fontSize.max, APPEARANCE_BOUNDS.fontSize.default),
    codeFontSize: clampInteger(
      base.codeFontSize,
      APPEARANCE_BOUNDS.codeFontSize.min,
      APPEARANCE_BOUNDS.codeFontSize.max,
      APPEARANCE_BOUNDS.codeFontSize.default,
    ),
    fileReadingFontSize: clampInteger(
      base.fileReadingFontSize,
      APPEARANCE_BOUNDS.fileReadingFontSize.min,
      APPEARANCE_BOUNDS.fileReadingFontSize.max,
      APPEARANCE_BOUNDS.fileReadingFontSize.default,
    ),
    contrast: clampInteger(base.contrast, APPEARANCE_BOUNDS.contrast.min, APPEARANCE_BOUNDS.contrast.max, APPEARANCE_BOUNDS.contrast.lightDefault),
    backgroundPreset: normalizeBackgroundPreset(base.backgroundPreset, DEFAULT_APPEARANCE_SETTINGS.backgroundPreset),
    backgroundPresetCustomized: typeof base.backgroundPresetCustomized === "boolean" ? base.backgroundPresetCustomized : false,
    backgroundOpacity: clampInteger(
      base.backgroundOpacity,
      APPEARANCE_BOUNDS.backgroundOpacity.min,
      APPEARANCE_BOUNDS.backgroundOpacity.max,
      APPEARANCE_BOUNDS.backgroundOpacity.default,
    ),
    backgroundFit: normalizeBackgroundFit(base.backgroundFit, DEFAULT_APPEARANCE_SETTINGS.backgroundFit),
    conversationWidth: clampInteger(
      base.conversationWidth,
      APPEARANCE_BOUNDS.conversationWidth.min,
      APPEARANCE_BOUNDS.conversationWidth.max,
      APPEARANCE_BOUNDS.conversationWidth.default,
    ),
    liveThreadCacheLimit: clampInteger(
      base.liveThreadCacheLimit,
      APPEARANCE_BOUNDS.liveThreadCacheLimit.min,
      APPEARANCE_BOUNDS.liveThreadCacheLimit.max,
      APPEARANCE_BOUNDS.liveThreadCacheLimit.default,
    ),
    projectThreadLimit: normalizeProjectThreadLimit(base.projectThreadLimit, DEFAULT_APPEARANCE_SETTINGS.projectThreadLimit),
    uiFontWeight: normalizeFontWeight(base.uiFontWeight, DEFAULT_APPEARANCE_SETTINGS.uiFontWeight),
    codeFontWeight: normalizeFontWeight(base.codeFontWeight, DEFAULT_APPEARANCE_SETTINGS.codeFontWeight),
    uiFont: normalizeFontFamily(base.uiFont, DEFAULT_APPEARANCE_SETTINGS.uiFont),
    codeFont: normalizeFontFamily(base.codeFont, DEFAULT_APPEARANCE_SETTINGS.codeFont),
  };
}

/**
 * 钳位并规范化外观与常规布局设置补丁：
 * 将字号、对比度、背景透明度、会话内容宽度与实时线程缓存数统一限制在产品规范允许范围内。
 */
export function clampAppearanceSettings(
  patch: AppearanceSettingsPatch = {},
  base: Partial<AppearanceSettings> = DEFAULT_APPEARANCE_SETTINGS,
): AppearanceSettings {
  const resolvedBase = resolveBaseAppearance(base);
  const has = (key: keyof AppearanceSettings) => Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== undefined;

  return {
    themeMode: has("themeMode") ? normalizeThemeMode(patch.themeMode, resolvedBase.themeMode) : resolvedBase.themeMode,
    themePreset:
      has("themePreset") && typeof patch.themePreset === "string" && THEME_ID_PATTERN.test(patch.themePreset.trim())
        ? patch.themePreset.trim()
        : resolvedBase.themePreset,
    fontSize: has("fontSize")
      ? clampInteger(patch.fontSize, APPEARANCE_BOUNDS.fontSize.min, APPEARANCE_BOUNDS.fontSize.max, resolvedBase.fontSize)
      : resolvedBase.fontSize,
    codeFontSize: has("codeFontSize")
      ? clampInteger(patch.codeFontSize, APPEARANCE_BOUNDS.codeFontSize.min, APPEARANCE_BOUNDS.codeFontSize.max, resolvedBase.codeFontSize)
      : resolvedBase.codeFontSize,
    fileReadingFontSize: has("fileReadingFontSize")
      ? clampInteger(
          patch.fileReadingFontSize,
          APPEARANCE_BOUNDS.fileReadingFontSize.min,
          APPEARANCE_BOUNDS.fileReadingFontSize.max,
          resolvedBase.fileReadingFontSize,
        )
      : resolvedBase.fileReadingFontSize,
    contrast: has("contrast")
      ? clampInteger(patch.contrast, APPEARANCE_BOUNDS.contrast.min, APPEARANCE_BOUNDS.contrast.max, resolvedBase.contrast)
      : resolvedBase.contrast,
    backgroundPreset: has("backgroundPreset")
      ? normalizeBackgroundPreset(patch.backgroundPreset, resolvedBase.backgroundPreset)
      : resolvedBase.backgroundPreset,
    backgroundPresetCustomized:
      has("backgroundPresetCustomized") && typeof patch.backgroundPresetCustomized === "boolean"
        ? patch.backgroundPresetCustomized
        : resolvedBase.backgroundPresetCustomized,
    backgroundOpacity: has("backgroundOpacity")
      ? clampInteger(patch.backgroundOpacity, APPEARANCE_BOUNDS.backgroundOpacity.min, APPEARANCE_BOUNDS.backgroundOpacity.max, resolvedBase.backgroundOpacity)
      : resolvedBase.backgroundOpacity,
    backgroundFit: has("backgroundFit") ? normalizeBackgroundFit(patch.backgroundFit, resolvedBase.backgroundFit) : resolvedBase.backgroundFit,
    conversationWidth: has("conversationWidth")
      ? clampInteger(patch.conversationWidth, APPEARANCE_BOUNDS.conversationWidth.min, APPEARANCE_BOUNDS.conversationWidth.max, resolvedBase.conversationWidth)
      : resolvedBase.conversationWidth,
    liveThreadCacheLimit: has("liveThreadCacheLimit")
      ? clampInteger(
          patch.liveThreadCacheLimit,
          APPEARANCE_BOUNDS.liveThreadCacheLimit.min,
          APPEARANCE_BOUNDS.liveThreadCacheLimit.max,
          resolvedBase.liveThreadCacheLimit,
        )
      : resolvedBase.liveThreadCacheLimit,
    projectThreadLimit: has("projectThreadLimit")
      ? normalizeProjectThreadLimit(patch.projectThreadLimit, resolvedBase.projectThreadLimit)
      : resolvedBase.projectThreadLimit,
    uiFontWeight: has("uiFontWeight") ? normalizeFontWeight(patch.uiFontWeight, resolvedBase.uiFontWeight) : resolvedBase.uiFontWeight,
    codeFontWeight: has("codeFontWeight") ? normalizeFontWeight(patch.codeFontWeight, resolvedBase.codeFontWeight) : resolvedBase.codeFontWeight,
    uiFont: has("uiFont") ? normalizeFontFamily(patch.uiFont, resolvedBase.uiFont) : resolvedBase.uiFont,
    codeFont: has("codeFont") ? normalizeFontFamily(patch.codeFont, resolvedBase.codeFont) : resolvedBase.codeFont,
  };
}

/** 按产品规范以界面字号 S 为唯一基数派生四档控件与菜单字号（100% / 92.86% / 85.71% / 78.57%）。 */
export function computeControlFontSizes(uiFontSize: number): { lg: number; md: number; sm: number; description: number } {
  const s = clampInteger(uiFontSize, APPEARANCE_BOUNDS.fontSize.min, APPEARANCE_BOUNDS.fontSize.max, APPEARANCE_BOUNDS.fontSize.default);
  return {
    lg: s,
    md: Math.round(s * 0.9286),
    sm: Math.round(s * 0.8571),
    description: Math.round(s * 0.7857),
  };
}
