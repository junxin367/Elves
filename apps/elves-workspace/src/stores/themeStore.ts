import { create } from "zustand";

export type ThemePreference = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";
export type InputModality = "pointer" | "keyboard";

export interface ThemeSnapshot {
  themePreference: ThemePreference;
  systemTheme: ResolvedTheme;
  resolvedTheme: ResolvedTheme;
  inputModality: InputModality;
  reducedMotion: boolean;
  uiFontFamily: string;
  codeFontFamily: string;
  fontSize: string;
  codeFontSize: string;
  fileReadingFontSize: string;
  uiFontWeight: string;
  codeFontWeight: string;
  accent: string;
}

export interface ThemeStoreState extends ThemeSnapshot {
  revision: number;
  syncFromDom: () => void;
}

function readThemeSnapshot(): ThemeSnapshot {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return {
      themePreference: "system",
      systemTheme: "light",
      resolvedTheme: "light",
      inputModality: "pointer",
      reducedMotion: false,
      uiFontFamily: "",
      codeFontFamily: "",
      fontSize: "14px",
      codeFontSize: "12px",
      fileReadingFontSize: "13px",
      uiFontWeight: "400",
      codeFontWeight: "400",
      accent: "",
    };
  }

  const root = document.documentElement;
  const rawTheme = root.dataset.theme;
  const themePreference: ThemePreference = rawTheme === "light" || rawTheme === "dark" ? rawTheme : "system";
  const systemDark = typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const systemTheme: ResolvedTheme = systemDark ? "dark" : "light";
  const resolvedTheme: ResolvedTheme = themePreference === "system" ? systemTheme : themePreference;

  const rawModality = root.dataset.inputModality;
  const inputModality: InputModality = rawModality === "keyboard" ? "keyboard" : "pointer";

  const reducedMotion = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const computed = typeof window.getComputedStyle === "function" ? window.getComputedStyle(root) : null;
  const uiFontFamily = computed?.getPropertyValue("--ui-font-family").trim() || computed?.fontFamily || "";
  const codeFontFamily = computed?.getPropertyValue("--code-font-family").trim() || "";
  const fontSize = computed?.getPropertyValue("--font-size").trim() || computed?.fontSize || "14px";
  const codeFontSize = computed?.getPropertyValue("--code-font-size").trim() || "12px";
  const fileReadingFontSize = computed?.getPropertyValue("--file-reading-font-size").trim() || "13px";
  const uiFontWeight = computed?.getPropertyValue("--ui-font-weight").trim() || "400";
  const codeFontWeight = computed?.getPropertyValue("--code-font-weight").trim() || "400";
  const accent = computed?.getPropertyValue("--accent").trim() || "";

  return {
    themePreference,
    systemTheme,
    resolvedTheme,
    inputModality,
    reducedMotion,
    uiFontFamily,
    codeFontFamily,
    fontSize,
    codeFontSize,
    fileReadingFontSize,
    uiFontWeight,
    codeFontWeight,
    accent,
  };
}

function isSameThemeSnapshot(prev: ThemeSnapshot, next: ThemeSnapshot): boolean {
  return (
    prev.themePreference === next.themePreference &&
    prev.systemTheme === next.systemTheme &&
    prev.resolvedTheme === next.resolvedTheme &&
    prev.inputModality === next.inputModality &&
    prev.reducedMotion === next.reducedMotion &&
    prev.uiFontFamily === next.uiFontFamily &&
    prev.codeFontFamily === next.codeFontFamily &&
    prev.fontSize === next.fontSize &&
    prev.codeFontSize === next.codeFontSize &&
    prev.fileReadingFontSize === next.fileReadingFontSize &&
    prev.uiFontWeight === next.uiFontWeight &&
    prev.codeFontWeight === next.codeFontWeight &&
    prev.accent === next.accent
  );
}

export const useThemeStore = create<ThemeStoreState>()((set, get) => ({
  ...readThemeSnapshot(),
  revision: 0,
  syncFromDom: () => {
    const next = readThemeSnapshot();
    const current = get();
    if (isSameThemeSnapshot(current, next)) return;
    set({ ...next, revision: current.revision + 1 });
  },
}));

let activeObserverCleanup: (() => void) | null = null;
let observerRefCount = 0;

/**
 * 安装文档级主题与交互模态观察器，实时同步 Elves 的 data-theme、data-input-modality、
 * prefers-color-scheme、prefers-reduced-motion 与字体变量到 themeStore。
 * 多次调用采用引用计数复用同一底层监听器，调用返回函数释放。
 */
export function installThemeObserver(): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }

  observerRefCount += 1;

  if (!activeObserverCleanup) {
    const sync = () => useThemeStore.getState().syncFromDom();
    sync();

    const mutationObserver =
      typeof MutationObserver === "function"
        ? new MutationObserver(() => {
            sync();
          })
        : null;

    mutationObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-input-modality", "style", "class"],
    });

    const colorSchemeQuery = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
    const reducedMotionQuery = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;

    const handleMediaChange = () => sync();
    colorSchemeQuery?.addEventListener?.("change", handleMediaChange);
    reducedMotionQuery?.addEventListener?.("change", handleMediaChange);
    window.addEventListener("elves-appearance-changed", handleMediaChange);

    activeObserverCleanup = () => {
      mutationObserver?.disconnect();
      colorSchemeQuery?.removeEventListener?.("change", handleMediaChange);
      reducedMotionQuery?.removeEventListener?.("change", handleMediaChange);
      window.removeEventListener("elves-appearance-changed", handleMediaChange);
      activeObserverCleanup = null;
    };
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    observerRefCount = Math.max(0, observerRefCount - 1);
    if (observerRefCount === 0) {
      activeObserverCleanup?.();
    }
  };
}
