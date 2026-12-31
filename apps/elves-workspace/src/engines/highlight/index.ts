// Elves 共享 Shiki（4.6.1）代码语法高亮引擎统一导出入口（供 Markdown 与 Diff 共用）

export {
  advanceIncrementalShikiHighlight,
  ensureShikiLanguageLoaded,
  getLoadedShikiLanguages,
  getSharedShikiHighlighter,
  getSharedShikiHighlighterIfReady,
  isShikiLanguageLoaded,
  isShikiLanguageSupported,
  normalizeShikiLanguage,
  resetSharedShikiHighlighterForTests,
  tokenizeCodeOneShot,
  type IncrementalShikiHighlightOptions,
  type ShikiClassToken,
  type ShikiCodeHighlightState,
  type ShikiTokenizedLine,
} from "./sharedHighlighter";
export {
  MAX_SHIKI_HIGHLIGHT_CACHE_BYTES,
  buildShikiHighlightCacheKey,
  clearCachedShikiHighlightStates,
  estimateShikiHighlightStateBytes,
  getCachedShikiHighlightStats,
  peekCachedShikiHighlightState,
  storeCachedShikiHighlightState,
  type ShikiHighlightCacheStats,
} from "./shikiHighlightCache";
export {
  computeWcagContrastRatio,
  DARK_THEME_COLOR_CLASS_MAP,
  ELVES_CODE_SURFACE_BACKGROUNDS,
  ELVES_DARK_DEFAULT_FG,
  ELVES_HIGHLIGHT_PALETTE_HEX,
  ELVES_LIGHT_DEFAULT_FG,
  ELVES_SHIKI_DARK_THEME,
  ELVES_SHIKI_LIGHT_THEME,
  ELVES_SHIKI_THEMES,
  ensureHighlightAdoptedStyleSheet,
  LIGHT_THEME_COLOR_CLASS_MAP,
  normalizeHexColor,
  shikiTokenToClassName,
} from "./themePalette";
