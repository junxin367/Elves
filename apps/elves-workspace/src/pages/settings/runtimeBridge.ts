// 设置中心运行时宿主桥接契约（SettingsRuntimeBridge）与安全默认 fallback。
// 零 DOM、零 React 依赖；统一收口对宿主 api()、外观引擎、共享设置、平台能力与工作区动作的调用。

import {
  APPEARANCE_BOUNDS,
  BACKGROUND_PRESET_CUSTOM,
  BACKGROUND_PRESET_NONE,
  BUILTIN_BACKGROUND_PRESETS,
  BUILTIN_THEME_PRESETS,
  DEFAULT_APPEARANCE_SETTINGS,
  defaultBackgroundPresetForTheme,
  type BackgroundPresetDefinition,
  type BackgroundPresetId,
  type ThemePaletteColors,
  type ThemePresetDefinition,
} from "./model/appearanceModel";
import {
  DEFAULT_SHARED_NOTIFICATION_SETTINGS,
  DEFAULT_SHARED_WORKSPACE_SETTINGS,
  type SettingsCapabilities,
  type SharedNotificationSettings,
} from "./model/sharedSettingsModel";

export interface SettingsRuntimeRequestOptions {
  resourcePriority?: "foreground" | "background";
}

export type SettingsRuntimeRequestFn = (
  path: string,
  body?: unknown,
  methodOrNull?: string | null,
  signal?: AbortSignal,
  options?: SettingsRuntimeRequestOptions,
) => Promise<unknown>;

export interface RemoteBackgroundRecord {
  dataUrl: string;
  name: string;
}

export interface AndroidAmbientLightStatus {
  supported: boolean;
  lux: number | null;
  sampleAgeMs?: number | null;
}

export interface SettingsAppearanceRuntimeState {
  theme: "light" | "dark";
  themeMode: "auto" | "manual";
  automaticThemeLightLux: number;
  fontSize: number;
  codeFontSize: number;
  fileReadingFontSize: number;
  uiFont: string;
  codeFont: string;
  uiFontWeight: 400 | 500 | 600;
  codeFontWeight: 400 | 500 | 600;
  themePreset: string;
  palettes: Record<string, { light: ThemePaletteColors; dark: ThemePaletteColors }>;
  colors: { light: ThemePaletteColors; dark: ThemePaletteColors };
  conversationWidth: number;
  projectThreadLimit: 5 | 10 | 20 | 50;
  liveThreadCacheLimit: number;
  backgroundPreset: BackgroundPresetId;
  backgroundPresetCustomized?: boolean;
  backgroundOpacity: number;
  backgroundFit: "cover" | "contain";
  remoteBackground: RemoteBackgroundRecord;
}

export interface SettingsAppearanceBridge {
  getState: () => SettingsAppearanceRuntimeState;
  updateState: (patch: Partial<SettingsAppearanceRuntimeState>) => SettingsAppearanceRuntimeState;
  applyAppearance: (save?: boolean) => void;
  listAppearanceThemes: () => readonly ThemePresetDefinition[];
  listBackgroundPresets?: () => readonly BackgroundPresetDefinition[];
  resolveThemePalette: (themeId: string) => { light: ThemePaletteColors; dark: ThemePaletteColors };
  appearanceThemeColors: (theme: "light" | "dark", palette: ThemePaletteColors, options?: { highContrast?: boolean }) => Record<string, string>;
  appearanceButtonColor: (palette: ThemePaletteColors) => string | null;
  readRemoteBackground: () => Promise<RemoteBackgroundRecord | null>;
  saveRemoteBackground: (record: RemoteBackgroundRecord) => Promise<void>;
  clearRemoteBackground: () => Promise<void>;
  setAppearanceThemeMode: (mode: "auto" | "manual", options?: { theme?: "light" | "dark" | null }) => void;
  resetAppearanceToDefaults: () => Promise<void>;
  // 按 6072e9be6 恢复（LP-0428）：旧位置 assets/harness/features/appearance/apply.js:372-378；同步读取已缓存的 Android 环境光读数。
  getAmbientLightStatus?: () => AndroidAmbientLightStatus;
  subscribeAndroidAmbientLight: (listener: (status: AndroidAmbientLightStatus) => void) => () => void;
  currentAutomaticThemeLightLux: () => number;
  setAutomaticThemeLightLux: (lux: number) => boolean;
  selectAppearanceThemePreset?: (presetId: string) => boolean;
  recordAppearanceColorOverride?: (presetId: string, mode: "light" | "dark", field: string, value: string | number) => void;
}

export interface SettingsSharedRuntimeState {
  scope: string | null;
  ready: boolean;
  saving: boolean;
  notificationsReady: boolean;
  error: string;
  revision: number;
  epoch: string;
  instanceRevision: number;
  settings: Record<string, unknown>;
  stored: Record<string, unknown>;
}

export interface SettingsSharedChangeEvent {
  preferences?: boolean;
  instance?: boolean;
  instanceId?: string;
  epoch?: string;
  instanceRevision?: number;
  readOnlyChanged?: boolean;
  modelCatalogChanged?: boolean;
  skillCatalogChanged?: boolean;
  instructionsChanged?: boolean;
  runtimeChanged?: boolean;
  mcpChanged?: boolean;
  skillsChanged?: boolean;
}

export interface SettingsSharedBridge {
  getSnapshot: () => SettingsSharedRuntimeState;
  subscribe: (listener: (change: SettingsSharedChangeEvent) => void) => () => void;
  saveSharedSettings: (
    patch: Record<string, unknown>,
    options?: { base?: Record<string, unknown>; expectedRevision?: number },
  ) => Promise<Record<string, unknown> | void>;
  refreshSharedSettings: (force?: boolean) => Promise<SettingsSharedRuntimeState | null>;
  sharedSettingsWritable: () => boolean;
}

export interface PwaCacheState {
  status: "ready" | "unsupported" | "caching" | "error" | string;
  message: string;
  retryable: boolean;
}

export interface AndroidNotificationSettingsState {
  supported: boolean;
  permission: "prompt" | "granted" | "denied" | string;
  delivery: "disabled" | "permission-required" | "connecting" | "connected" | "disconnected" | "unsupported" | "auth-required" | string;
  message?: string;
  settings: SharedNotificationSettings;
}

export interface SettingsAndroidNotificationsBridge {
  read: () => Promise<AndroidNotificationSettingsState>;
  requestPermission: () => Promise<AndroidNotificationSettingsState>;
  openSystemSettings: () => Promise<AndroidNotificationSettingsState>;
  subscribe: (listener: (state: AndroidNotificationSettingsState) => void) => () => void;
}

export interface SettingsAndroidDiagnosticsBridge {
  diagnosticsVersion: () => Promise<number | null>;
  exportDiagnostics: () => Promise<void>;
  sendDiagnostics: () => Promise<void>;
}

export interface SettingsPlatformBridge {
  isDesktopClient: boolean;
  isAndroidContainer: boolean;
  isMobileViewport: () => boolean;
  isConnected: () => boolean;
  readOnly: () => boolean;
  authorizationScope: () => string;
  waitForAuthSettled?: () => Promise<void>;
  nativeConnectionVersion?: () => number;
  wslIcon?: string | null;
  capabilities: SettingsCapabilities;
  pwaState: () => PwaCacheState;
  subscribePwaState: (listener: (state: PwaCacheState) => void) => () => void;
  retryPwaCache: () => Promise<void>;
  androidNotifications: SettingsAndroidNotificationsBridge;
  androidDiagnostics: SettingsAndroidDiagnosticsBridge;
}

export interface SettingsHostActionsBridge {
  updateComposer: () => void;
  loadModels: (force?: boolean, options?: { background?: boolean; includeAvailable?: boolean }) => Promise<void>;
  refreshSkillCatalog: (options?: { reload?: boolean }) => Promise<void>;
  pruneLiveThreadStores: (scope?: string, selectedThreadId?: string | null) => void;
  rememberInstancePermissionCatalog: (instanceId: string, result: unknown, options?: { readonly resetNewChatChoice?: boolean }) => void;
  invalidateModelCatalog: (scope: string, options?: { mode?: "soft" | "hard"; instanceId?: string | null; notifySidePanes?: boolean }) => Promise<void>;
  syncInstanceCatalog: (force?: boolean) => Promise<unknown>;
  renderSidebar: () => void;
  copyText: (text: string, options?: { silent?: boolean }) => Promise<boolean>;
  openExternalHelp: (url: string) => void;
  setInstanceDisplay?: (instanceId: string, displayed: boolean) => Promise<void>;
  getActiveInstanceId?: () => string;
  clearUltraEffortInPanes?: () => void;
  onBeforeBack?: () => void;
  onBack?: () => void;
}

export interface SettingsReadCacheBridge {
  get: (scope: string, kind: string, key: string) => Promise<unknown>;
  put: (scope: string, kind: string, key: string, value: unknown, options?: { maxAge?: number }) => Promise<unknown>;
  remove: (scope: string, kind: string, key: string) => Promise<void>;
}

export interface SettingsRuntimeBridge {
  request: SettingsRuntimeRequestFn;
  appearance: SettingsAppearanceBridge;
  sharedSettings: SettingsSharedBridge;
  platform: SettingsPlatformBridge;
  hostActions: SettingsHostActionsBridge;
  readCache?: SettingsReadCacheBridge;
}

export interface PartialSettingsRuntimeBridge {
  request?: SettingsRuntimeRequestFn;
  appearance?: Partial<SettingsAppearanceBridge>;
  sharedSettings?: Partial<SettingsSharedBridge>;
  platform?: Partial<Omit<SettingsPlatformBridge, "androidNotifications" | "androidDiagnostics" | "capabilities">> & {
    capabilities?: SettingsCapabilities;
    androidNotifications?: Partial<SettingsAndroidNotificationsBridge>;
    androidDiagnostics?: Partial<SettingsAndroidDiagnosticsBridge>;
  };
  hostActions?: Partial<SettingsHostActionsBridge>;
  readCache?: SettingsReadCacheBridge;
}

function defaultPalettesRecord(): Record<string, { light: ThemePaletteColors; dark: ThemePaletteColors }> {
  const result: Record<string, { light: ThemePaletteColors; dark: ThemePaletteColors }> = {};
  for (const preset of BUILTIN_THEME_PRESETS) {
    result[preset.id] = {
      light: { ...preset.colors.light },
      dark: { ...preset.colors.dark },
    };
  }
  return result;
}

function createInitialAppearanceRuntimeState(theme: "light" | "dark" = "light"): SettingsAppearanceRuntimeState {
  const palettes = defaultPalettesRecord();
  const fallbackPalette = palettes.elver ?? {
    light: { background: "#ffffff", foreground: "#1a1c1f", accent: "#0078d4", button: "#16a34a", contrast: 45 },
    dark: { background: "#222222", foreground: "#d4d4d4", accent: "#0078d4", button: "#16a34a", contrast: 60 },
  };
  return {
    theme,
    themeMode: "manual",
    automaticThemeLightLux: APPEARANCE_BOUNDS.automaticThemeLightLux.default,
    fontSize: DEFAULT_APPEARANCE_SETTINGS.fontSize,
    codeFontSize: DEFAULT_APPEARANCE_SETTINGS.codeFontSize,
    fileReadingFontSize: DEFAULT_APPEARANCE_SETTINGS.fileReadingFontSize,
    uiFont: DEFAULT_APPEARANCE_SETTINGS.uiFont,
    codeFont: DEFAULT_APPEARANCE_SETTINGS.codeFont,
    uiFontWeight: DEFAULT_APPEARANCE_SETTINGS.uiFontWeight,
    codeFontWeight: DEFAULT_APPEARANCE_SETTINGS.codeFontWeight,
    themePreset: DEFAULT_APPEARANCE_SETTINGS.themePreset,
    palettes,
    colors: fallbackPalette,
    conversationWidth: DEFAULT_APPEARANCE_SETTINGS.conversationWidth,
    projectThreadLimit: DEFAULT_APPEARANCE_SETTINGS.projectThreadLimit,
    liveThreadCacheLimit: DEFAULT_APPEARANCE_SETTINGS.liveThreadCacheLimit,
    backgroundPreset: defaultBackgroundPresetForTheme(theme),
    backgroundPresetCustomized: false,
    backgroundOpacity: DEFAULT_APPEARANCE_SETTINGS.backgroundOpacity,
    backgroundFit: DEFAULT_APPEARANCE_SETTINGS.backgroundFit,
    remoteBackground: { dataUrl: "", name: "" },
  };
}

/** 创建安全的无副作用默认运行时桥接，供单元测试、Storybook 或独立挂载兜底使用。 */
export function createNoopSettingsRuntimeBridge(overrides: PartialSettingsRuntimeBridge = {}): SettingsRuntimeBridge {
  let appearanceState = createInitialAppearanceRuntimeState();
  let sharedState: SettingsSharedRuntimeState = {
    scope: "local",
    ready: true,
    saving: false,
    notificationsReady: false,
    error: "",
    revision: 0,
    epoch: "",
    instanceRevision: 0,
    settings: {
      ...DEFAULT_SHARED_WORKSPACE_SETTINGS,
      notifications: { ...DEFAULT_SHARED_NOTIFICATION_SETTINGS },
    },
    stored: {},
  };

  const defaultAppearance: SettingsAppearanceBridge = {
    getState: () => appearanceState,
    updateState: patch => {
      appearanceState = { ...appearanceState, ...patch };
      return appearanceState;
    },
    applyAppearance: () => {},
    listAppearanceThemes: () => BUILTIN_THEME_PRESETS,
    listBackgroundPresets: () => BUILTIN_BACKGROUND_PRESETS,
    resolveThemePalette: themeId => {
      const found = BUILTIN_THEME_PRESETS.find(item => item.id === themeId) ?? BUILTIN_THEME_PRESETS[0];
      return {
        light: { ...(found?.colors.light ?? { background: "#ffffff", foreground: "#1f1f1f", accent: "#171717", contrast: 45 }) },
        dark: { ...(found?.colors.dark ?? { background: "#171717", foreground: "#ededed", accent: "#ededed", contrast: 60 }) },
      };
    },
    appearanceThemeColors: (_theme, palette) => ({
      bg: palette.background,
      text: palette.foreground,
      accent: palette.accent,
      side: palette.background,
    }),
    appearanceButtonColor: palette => (typeof palette.button === "string" && /^#[0-9a-f]{6}$/i.test(palette.button) ? palette.button : null),
    readRemoteBackground: async () => (appearanceState.remoteBackground.dataUrl ? { ...appearanceState.remoteBackground } : null),
    saveRemoteBackground: async record => {
      appearanceState = {
        ...appearanceState,
        backgroundPreset: BACKGROUND_PRESET_CUSTOM,
        backgroundPresetCustomized: true,
        remoteBackground: { ...record },
      };
    },
    clearRemoteBackground: async () => {
      const wasCustom = appearanceState.backgroundPreset === BACKGROUND_PRESET_CUSTOM;
      appearanceState = {
        ...appearanceState,
        backgroundPreset: wasCustom ? BACKGROUND_PRESET_NONE : appearanceState.backgroundPreset,
        backgroundPresetCustomized: wasCustom ? true : appearanceState.backgroundPresetCustomized,
        remoteBackground: { dataUrl: "", name: "" },
      };
    },
    setAppearanceThemeMode: (mode, options) => {
      const nextTheme = mode === "manual" && (options?.theme === "light" || options?.theme === "dark") ? options.theme : appearanceState.theme;
      appearanceState = {
        ...appearanceState,
        themeMode: mode,
        theme: nextTheme,
        ...(!appearanceState.backgroundPresetCustomized ? { backgroundPreset: defaultBackgroundPresetForTheme(nextTheme) } : {}),
      };
    },
    resetAppearanceToDefaults: async () => {
      appearanceState = createInitialAppearanceRuntimeState(appearanceState.theme);
    },
    getAmbientLightStatus: () => ({ supported: false, lux: null }),
    subscribeAndroidAmbientLight: () => () => {},
    currentAutomaticThemeLightLux: () => appearanceState.automaticThemeLightLux,
    setAutomaticThemeLightLux: lux => {
      if (!Number.isInteger(lux) || lux < APPEARANCE_BOUNDS.automaticThemeLightLux.min || lux > APPEARANCE_BOUNDS.automaticThemeLightLux.max) {
        return false;
      }
      appearanceState = { ...appearanceState, automaticThemeLightLux: lux };
      return true;
    },
  };

  const defaultShared: SettingsSharedBridge = {
    getSnapshot: () => sharedState,
    subscribe: () => () => {},
    saveSharedSettings: async patch => {
      sharedState = {
        ...sharedState,
        settings: { ...sharedState.settings, ...patch },
      };
      return { snapshot: sharedState };
    },
    refreshSharedSettings: async () => sharedState,
    sharedSettingsWritable: () => true,
  };

  const unsupportedNotification: AndroidNotificationSettingsState = {
    supported: false,
    permission: "prompt",
    delivery: "unsupported",
    settings: { ...DEFAULT_SHARED_NOTIFICATION_SETTINGS },
  };

  const defaultPlatform: SettingsPlatformBridge = {
    isDesktopClient: false,
    isAndroidContainer: false,
    isMobileViewport: () =>
      typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 760px)").matches : false,
    isConnected: () => true,
    readOnly: () => false,
    authorizationScope: () => "local",
    nativeConnectionVersion: () => 0,
    wslIcon: null,
    capabilities: {},
    pwaState: () => ({ status: "unsupported", message: "", retryable: false }),
    subscribePwaState: () => () => {},
    retryPwaCache: async () => {},
    androidNotifications: {
      read: async () => unsupportedNotification,
      requestPermission: async () => unsupportedNotification,
      openSystemSettings: async () => unsupportedNotification,
      subscribe: () => () => {},
      ...overrides.platform?.androidNotifications,
    },
    androidDiagnostics: {
      diagnosticsVersion: async () => null,
      exportDiagnostics: async () => {},
      sendDiagnostics: async () => {},
      ...overrides.platform?.androidDiagnostics,
    },
  };

  const defaultHostActions: SettingsHostActionsBridge = {
    updateComposer: () => {},
    loadModels: async () => {},
    refreshSkillCatalog: async () => {},
    pruneLiveThreadStores: () => {},
    rememberInstancePermissionCatalog: () => {},
    invalidateModelCatalog: async () => {},
    syncInstanceCatalog: async () => null,
    renderSidebar: () => {},
    // 按 6072e9be6 恢复（LP-0690）：旧位置 assets/harness/ui/clipboard.js:16-42；
    // 无 navigator.clipboard.writeText 时回退为只读 textarea + document.execCommand("copy")，清理节点、恢复原焦点并在成功时派发 elves-copy。
    copyText: async text => {
      try {
        if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
          await navigator.clipboard.writeText(text);
        } else if (
          typeof document !== "undefined" &&
          typeof document.createElement === "function" &&
          document.body &&
          typeof document.execCommand === "function"
        ) {
          const previous = document.activeElement as HTMLElement | null;
          const field = document.createElement("textarea");
          field.value = text;
          field.readOnly = true;
          field.style.position = "fixed";
          field.style.opacity = "0";
          document.body.append(field);
          try {
            field.select();
            if (!document.execCommand("copy")) return false;
          } finally {
            field.remove();
            previous?.focus?.({ preventScroll: true });
          }
        } else {
          return false;
        }
        if (typeof document !== "undefined" && typeof document.dispatchEvent === "function") {
          const EventCtor = typeof CustomEvent === "function" ? CustomEvent : typeof Event === "function" ? Event : null;
          if (EventCtor) document.dispatchEvent(new EventCtor("elves-copy"));
        }
        return true;
      } catch {
        return false;
      }
    },
    openExternalHelp: url => {
      if (typeof window !== "undefined" && typeof window.open === "function") {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    },
  };

  const defaultRequest: SettingsRuntimeRequestFn = async path => {
    throw new Error(`未配置 SettingsRuntimeBridge.request，无法请求 ${path}`);
  };

  return {
    request: overrides.request ?? defaultRequest,
    appearance: { ...defaultAppearance, ...overrides.appearance },
    sharedSettings: { ...defaultShared, ...overrides.sharedSettings },
    platform: {
      ...defaultPlatform,
      ...overrides.platform,
      // 按 v0.1.3 基线还原（UIP-0265）：保留宿主透传的原生 WSL 企鹅 PNG，未传入时回退 null。
      wslIcon: overrides.platform?.wslIcon ?? defaultPlatform.wslIcon,
      capabilities: { ...defaultPlatform.capabilities, ...overrides.platform?.capabilities },
      androidNotifications: {
        ...defaultPlatform.androidNotifications,
        ...overrides.platform?.androidNotifications,
      },
      androidDiagnostics: {
        ...defaultPlatform.androidDiagnostics,
        ...overrides.platform?.androidDiagnostics,
      },
    },
    hostActions: { ...defaultHostActions, ...overrides.hostActions },
    readCache: overrides.readCache,
  };
}
