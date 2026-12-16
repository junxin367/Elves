// 主题文件协议、校验、序列化、动态注册表与内置 JSON 主题加载器。
// 用户要求主题以独立文件储存与引用，便于后续扩展更多内置主题以及主题导入/导出，三者共用同一套 JSON 结构与校验规则。

import { isPlainObject } from "../../format.js";

export const THEME_FILE_SCHEMA_VERSION = 1;
export const THEME_MANIFEST_PATH = "/themes/index.json";
export const THEME_FILE_BASE_PATH = "/themes/";
export const THEME_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const THEME_FILE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}\.json$/;
const THEME_HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;
const THEME_MANIFEST_MAX_COUNT = 128;
const THEME_LOAD_TIMEOUT_MS = 8000;

// 对比度滑块范围保留 0～100%，浅色默认 45、深色默认 60，与 Codex 对比度曲线基线保持一致。
export const appearanceContrastMin = 0,
  appearanceContrastMax = 100;
export const DEFAULT_LIGHT_CONTRAST = 45,
  DEFAULT_DARK_CONTRAST = 60;
const FALLBACK_DEFAULT_THEME_ID = "elver";

// 仅在内置主题 JSON 尚未加载完成或全部读取失败时用于保底渲染，不重复硬编码各套正式主题。
export const fallbackThemePalette = Object.freeze({
  light: Object.freeze({
    background: "#ffffff",
    foreground: "#1f1f1f",
    accent: "#171717",
    contrast: DEFAULT_LIGHT_CONTRAST,
  }),
  dark: Object.freeze({
    background: "#171717",
    foreground: "#ededed",
    accent: "#ededed",
    contrast: DEFAULT_DARK_CONTRAST,
  }),
});

function normalizeHexColor(value, fieldName) {
  if (typeof value !== "string" || !THEME_HEX_COLOR_PATTERN.test(value.trim())) throw new Error(`主题颜色 ${fieldName} 必须是 #RRGGBB 格式。`);
  return value.trim().toLowerCase();
}

export function cloneThemeModePalette(palette) {
  const cloned = {
    background: palette.background,
    foreground: palette.foreground,
    accent: palette.accent,
    contrast: palette.contrast,
  };
  if (palette.button != null) cloned.button = palette.button;
  return cloned;
}

export function cloneThemeColors(colors) {
  return {
    light: cloneThemeModePalette(colors.light),
    dark: cloneThemeModePalette(colors.dark),
  };
}

export function normalizeThemeModePalette(raw, mode) {
  if (!isPlainObject(raw)) throw new Error(`主题缺少 ${mode} 模式配色。`);
  const defaultContrast = mode === "dark" ? DEFAULT_DARK_CONTRAST : DEFAULT_LIGHT_CONTRAST;
  const normalized = {
    background: normalizeHexColor(raw.background, `${mode}.background`),
    foreground: normalizeHexColor(raw.foreground, `${mode}.foreground`),
    accent: normalizeHexColor(raw.accent, `${mode}.accent`),
  };
  if (raw.button !== undefined && raw.button !== null) {
    normalized.button = normalizeHexColor(raw.button, `${mode}.button`);
  }
  if (raw.contrast === undefined || raw.contrast === null) {
    normalized.contrast = defaultContrast;
  } else if (Number.isInteger(raw.contrast) && raw.contrast >= appearanceContrastMin && raw.contrast <= appearanceContrastMax) {
    normalized.contrast = raw.contrast;
  } else {
    throw new Error(`主题对比度 ${mode}.contrast 必须是 ${appearanceContrastMin}～${appearanceContrastMax} 的整数。`);
  }
  return normalized;
}

export function parseThemeDocument(input, { expectedId = null } = {}) {
  let raw = input;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new Error("主题文件不是有效的 JSON。");
    }
  }
  if (!isPlainObject(raw)) throw new Error("主题文件内容必须是 JSON 对象。");
  if (raw.schemaVersion !== THEME_FILE_SCHEMA_VERSION) throw new Error(`不支持的主题文件版本：${String(raw.schemaVersion)}`);
  if (typeof raw.id !== "string" || !THEME_ID_PATTERN.test(raw.id)) throw new Error("主题标识无效，仅允许小写字母、数字、连字符和下划线。");
  if (expectedId != null && raw.id !== expectedId) throw new Error(`主题标识不匹配：期望 ${expectedId}，实际 ${raw.id}。`);
  if (typeof raw.label !== "string") throw new Error("主题名称无效。");
  const label = raw.label.trim();
  if (!label || label.length > 64 || /[\u0000-\u001f\u007f]/u.test(label)) throw new Error("主题名称不能为空、超过 64 个字符或包含控制字符。");
  if (!isPlainObject(raw.colors)) throw new Error("主题缺少 colors 配色定义。");
  return {
    schemaVersion: THEME_FILE_SCHEMA_VERSION,
    id: raw.id,
    label,
    colors: {
      light: normalizeThemeModePalette(raw.colors.light, "light"),
      dark: normalizeThemeModePalette(raw.colors.dark, "dark"),
    },
  };
}

// 序列化为标准主题文件文本；未来导出主题直接复用此函数，保证导出文件与内置主题文件格式完全一致且可无损重新导入。
export function serializeThemeDocument(theme, { id = null, label = null, colors = null } = {}) {
  if (!isPlainObject(theme)) throw new Error("无法序列化无效的主题对象。");
  const normalized = parseThemeDocument({
    schemaVersion: THEME_FILE_SCHEMA_VERSION,
    id: id ?? theme.id,
    label: label ?? theme.label,
    colors: colors ?? theme.colors,
  });
  return `${JSON.stringify(normalized, null, 2)}\n`;
}

export function parseThemeManifest(input) {
  let raw = input;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new Error("主题清单不是有效的 JSON。");
    }
  }
  if (!isPlainObject(raw)) throw new Error("主题清单必须是 JSON 对象。");
  if (raw.schemaVersion !== THEME_FILE_SCHEMA_VERSION) throw new Error(`不支持的主题清单版本：${String(raw.schemaVersion)}`);
  if (!Array.isArray(raw.themes) || raw.themes.length === 0 || raw.themes.length > THEME_MANIFEST_MAX_COUNT)
    throw new Error("主题清单必须包含 1～128 个主题条目。");
  const seen = new Set();
  const themes = [];
  for (const entry of raw.themes) {
    if (!isPlainObject(entry) || typeof entry.id !== "string" || !THEME_ID_PATTERN.test(entry.id)) throw new Error("主题清单包含无效的主题标识。");
    if (seen.has(entry.id)) throw new Error(`主题清单包含重复标识：${entry.id}。`);
    if (typeof entry.file !== "string" || !THEME_FILE_NAME_PATTERN.test(entry.file)) throw new Error(`主题文件名称无效：${String(entry.file)}`);
    seen.add(entry.id);
    themes.push({ id: entry.id, file: entry.file });
  }
  if (typeof raw.defaultTheme !== "string" || !seen.has(raw.defaultTheme)) throw new Error("主题清单缺少有效的默认主题标识。");
  return {
    schemaVersion: THEME_FILE_SCHEMA_VERSION,
    defaultTheme: raw.defaultTheme,
    themes,
  };
}

// 已注册主题表（按清单与注册顺序维护，原位更新以保持所有引用方同步）。
export const appearanceThemes = {};
export const themeRegistryState = {
  defaultThemePresetId: FALLBACK_DEFAULT_THEME_ID,
  builtinThemesLoaded: false,
};

export function getDefaultThemePresetId() {
  return themeRegistryState.defaultThemePresetId;
}

export function isBuiltinThemesLoaded() {
  return themeRegistryState.builtinThemesLoaded;
}

let builtinThemesLoadPromise = null;

function createRegisteredTheme(doc, { source = "builtin", file = null } = {}) {
  return {
    schemaVersion: doc.schemaVersion,
    id: doc.id,
    label: doc.label,
    colors: cloneThemeColors(doc.colors),
    source,
    ...(file ? { file } : {}),
  };
}

export function registerAppearanceThemes(themes, { defaultTheme = null, replaceBuiltins = false, source = "builtin" } = {}) {
  const normalized = [];
  for (const item of themes || []) {
    const doc = parseThemeDocument(item);
    normalized.push(createRegisteredTheme(doc, { source: item?.source || source, file: item?.file || null }));
  }
  if (replaceBuiltins) {
    const preservedCustom = Object.values(appearanceThemes).filter(item => item.source === "custom");
    for (const key of Object.keys(appearanceThemes)) delete appearanceThemes[key];
    for (const item of normalized) appearanceThemes[item.id] = item;
    for (const item of preservedCustom) {
      if (!Object.hasOwn(appearanceThemes, item.id)) appearanceThemes[item.id] = item;
    }
  } else {
    for (const item of normalized) appearanceThemes[item.id] = item;
  }
  if (typeof defaultTheme === "string" && Object.hasOwn(appearanceThemes, defaultTheme)) {
    themeRegistryState.defaultThemePresetId = defaultTheme;
  } else if (!Object.hasOwn(appearanceThemes, themeRegistryState.defaultThemePresetId)) {
    themeRegistryState.defaultThemePresetId = Object.keys(appearanceThemes)[0] || FALLBACK_DEFAULT_THEME_ID;
  }
  if (source === "builtin" && normalized.length > 0) themeRegistryState.builtinThemesLoaded = true;
  return appearanceThemes;
}

// 供后续自定义主题导入或热注册单个主题使用。
export function upsertAppearanceTheme(input, { source = "custom", file = null } = {}) {
  const doc = parseThemeDocument(input);
  const entry = createRegisteredTheme(doc, { source, file });
  appearanceThemes[entry.id] = entry;
  return entry;
}

export function removeAppearanceTheme(id) {
  if (!Object.hasOwn(appearanceThemes, id)) return false;
  if (appearanceThemes[id].source === "builtin") return false;
  delete appearanceThemes[id];
  return true;
}

export function resetAppearanceThemeRegistry() {
  for (const key of Object.keys(appearanceThemes)) delete appearanceThemes[key];
  themeRegistryState.defaultThemePresetId = FALLBACK_DEFAULT_THEME_ID;
  themeRegistryState.builtinThemesLoaded = false;
  builtinThemesLoadPromise = null;
}

export function listAppearanceThemes() {
  return Object.values(appearanceThemes);
}

export function resolveThemePalette(themeId) {
  const preset = Object.hasOwn(appearanceThemes, themeId) ? appearanceThemes[themeId] : null;
  return cloneThemeColors(preset ? preset.colors : fallbackThemePalette);
}

async function fetchJsonWithTimeout(fetchImpl, url, timeoutMs) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(new Error(`加载主题资源超时：${url}`)), timeoutMs) : null;
  try {
    const response = await fetchImpl(url, {
      credentials: "same-origin",
      redirect: "error",
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response?.ok) throw new Error(`读取主题资源失败（HTTP ${response?.status ?? "unknown"}）：${url}`);
    return await response.json();
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

const BUILTIN_THEMES_CACHE_KEY = "elves-builtin-themes-cache-v1";

function readCachedBuiltinThemes() {
  try {
    const raw = globalThis.localStorage?.getItem(BUILTIN_THEMES_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.themes) || !parsed.themes.length) return null;
    const validated = [];
    for (const entry of parsed.themes) {
      if (!entry || typeof entry.file !== "string") return null;
      const doc = parseThemeDocument(entry, { expectedId: entry.id });
      validated.push({ ...doc, source: "builtin", file: entry.file });
    }
    return {
      themes: validated,
      defaultTheme: typeof parsed.defaultTheme === "string" ? parsed.defaultTheme : undefined,
    };
  } catch {
    return null;
  }
}

function writeCachedBuiltinThemes(themes, defaultTheme) {
  try {
    globalThis.localStorage?.setItem(BUILTIN_THEMES_CACHE_KEY, JSON.stringify({ themes, defaultTheme }));
  } catch {}
}

/** 同步尝试从本机缓存预热内置主题，免除首屏 2-RTT 4 次主题 JSON 请求与首帧默认色闪切。 */
export function hydrateCachedBuiltinThemes() {
  if (themeRegistryState.builtinThemesLoaded) return true;
  const cached = readCachedBuiltinThemes();
  if (!cached) return false;
  registerAppearanceThemes(cached.themes, {
    defaultTheme: cached.defaultTheme,
    replaceBuiltins: true,
    source: "builtin",
  });
  return true;
}

export async function loadBuiltinThemes({
  fetchImpl = globalThis.fetch,
  manifestUrl = THEME_MANIFEST_PATH,
  baseUrl = THEME_FILE_BASE_PATH,
  timeoutMs = THEME_LOAD_TIMEOUT_MS,
  force = false,
} = {}) {
  if (themeRegistryState.builtinThemesLoaded && !force) {
    return {
      ok: true,
      themes: listAppearanceThemes().filter(item => item.source === "builtin"),
      defaultTheme: themeRegistryState.defaultThemePresetId,
      failed: [],
    };
  }
  if (builtinThemesLoadPromise && !force) return builtinThemesLoadPromise;
  if (typeof fetchImpl !== "function") {
    return {
      ok: false,
      error: new Error("当前运行环境不支持加载主题文件。"),
      themes: [],
      defaultTheme: themeRegistryState.defaultThemePresetId,
      failed: [],
    };
  }
  const task = (async () => {
    try {
      const manifestRaw = await fetchJsonWithTimeout(fetchImpl, manifestUrl, timeoutMs);
      const manifest = parseThemeManifest(manifestRaw);
      const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
      const results = await Promise.allSettled(
        manifest.themes.map(async entry => {
          const raw = await fetchJsonWithTimeout(fetchImpl, `${normalizedBase}${entry.file}`, timeoutMs);
          const doc = parseThemeDocument(raw, { expectedId: entry.id });
          return { ...doc, source: "builtin", file: entry.file };
        }),
      );
      const loaded = [];
      const failed = [];
      for (let index = 0; index < manifest.themes.length; index++) {
        const entry = manifest.themes[index];
        const outcome = results[index];
        if (outcome.status === "fulfilled") loaded.push(outcome.value);
        else failed.push({ id: entry.id, file: entry.file, error: outcome.reason });
      }
      if (!loaded.length) {
        return {
          ok: false,
          error: failed[0]?.error || new Error("未能加载任何有效主题文件。"),
          themes: [],
          defaultTheme: themeRegistryState.defaultThemePresetId,
          failed,
        };
      }
      // 若内存中已有完整的内置主题（例如缓存预热或先前成功加载），后台刷新仅部分成功时绝不用残缺列表清空既有主题，
      // 防止拉取失败的内置主题被删除进而强行重置用户当前选中的主题和自定义配色。
      const replaceExistingBuiltins = !themeRegistryState.builtinThemesLoaded || failed.length === 0;
      const nextDefaultTheme =
        !failed.length || Object.hasOwn(appearanceThemes, manifest.defaultTheme) || loaded.some(theme => theme.id === manifest.defaultTheme)
          ? manifest.defaultTheme
          : themeRegistryState.defaultThemePresetId;
      registerAppearanceThemes(loaded, {
        defaultTheme: nextDefaultTheme,
        replaceBuiltins: replaceExistingBuiltins,
        source: "builtin",
      });
      if (!failed.length) {
        writeCachedBuiltinThemes(loaded, manifest.defaultTheme);
      }
      return {
        ok: true,
        themes: loaded,
        defaultTheme: themeRegistryState.defaultThemePresetId,
        failed,
      };
    } catch (error) {
      return {
        ok: false,
        error,
        themes: [],
        defaultTheme: themeRegistryState.defaultThemePresetId,
        failed: [],
      };
    } finally {
      if (builtinThemesLoadPromise === task) builtinThemesLoadPromise = null;
    }
  })();
  builtinThemesLoadPromise = task;
  return task;
}
