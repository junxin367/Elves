// 共享高亮主题调色板、WCAG 2.1 对比度核算与零行内样式类名映射。
// 用户要求：对齐线上效果，高亮只用 shiki，不自己实现分词器/高亮器；颜色通过静态 CSS 类名或 adoptedStyleSheets 输出，
// 严禁行内样式属性以满足生产 CSP（style-src 'self'）；浅色/深色/自定义背景图三种主题下每种词法颜色对比度均 >= 4.5:1。

import type { ThemedToken } from "shiki/core";

export const ELVES_SHIKI_LIGHT_THEME = "github-light-high-contrast" as const;
export const ELVES_SHIKI_DARK_THEME = "github-dark-high-contrast" as const;

export const ELVES_SHIKI_THEMES = {
  light: ELVES_SHIKI_LIGHT_THEME,
  dark: ELVES_SHIKI_DARK_THEME,
} as const;

export const ELVES_LIGHT_DEFAULT_FG = "#0e1116" as const;
export const ELVES_DARK_DEFAULT_FG = "#f0f3f6" as const;

/**
 * github-light-high-contrast 全部静态类名颜色表（小写 #rrggbb）。
 * 注：
 * 1. 原始注释色 #66707b 在 --code (#f7f7f7) 上对比度为 4.70:1，但在自定义背景图最坏压暗 5% 场景 (#f2f2f2) 下为 4.4999:1；
 *    因此同色系微调至 #59636e（#f7f7f7 下 5.72:1、#ffffff 下 6.14:1、#f2f2f2 下 5.47:1），确保三主题全余量 >= 4.5:1；
 * 2. 原始主题中仅有的两处反色徽章 scope（carriage-return 的 #ffffff on #a0111f 与 markup.ignored 的 #e7ecf0 on #023b95）
 *    因 Elves 保留自身 --code 代码块底色不绘制 token 背景，分别映射至同源高对比前景色（#6e011a / #023b95）。
 */
export const LIGHT_THEME_COLOR_CLASS_MAP: Readonly<Record<string, string>> = Object.freeze({
  "#0e1116": "elves-hl-l-0e1116",
  "#66707b": "elves-hl-l-59636e",
  "#59636e": "elves-hl-l-59636e",
  "#4b535d": "elves-hl-l-4b535d",
  "#a0111f": "elves-hl-l-a0111f",
  "#023b95": "elves-hl-l-023b95",
  "#702c00": "elves-hl-l-702c00",
  "#622cbc": "elves-hl-l-622cbc",
  "#024c1a": "elves-hl-l-024c1a",
  "#032563": "elves-hl-l-032563",
  "#6e011a": "elves-hl-l-6e011a",
  "#ffffff": "elves-hl-l-6e011a",
  "#e7ecf0": "elves-hl-l-023b95",
});

/**
 * github-dark-high-contrast 全部静态类名颜色表（小写 #rrggbb）。
 * 同样将反色徽章 scope（#272b33 / #ffffff）映射至高对比深色前景色（#91cbff / #f0f3f6），确保 >= 4.5:1。
 */
export const DARK_THEME_COLOR_CLASS_MAP: Readonly<Record<string, string>> = Object.freeze({
  "#f0f3f6": "elves-hl-d-f0f3f6",
  "#bdc4cc": "elves-hl-d-bdc4cc",
  "#ff9492": "elves-hl-d-ff9492",
  "#91cbff": "elves-hl-d-91cbff",
  "#ffb757": "elves-hl-d-ffb757",
  "#dbb7ff": "elves-hl-d-dbb7ff",
  "#72f088": "elves-hl-d-72f088",
  "#addcff": "elves-hl-d-addcff",
  "#ffb1af": "elves-hl-d-ffb1af",
  "#272b33": "elves-hl-d-91cbff",
  "#ffffff": "elves-hl-d-f0f3f6",
});

export const ELVES_HIGHLIGHT_PALETTE_HEX = Object.freeze({
  light: Object.freeze(["#0e1116", "#59636e", "#4b535d", "#a0111f", "#023b95", "#702c00", "#622cbc", "#024c1a", "#032563", "#6e011a"] as const),
  dark: Object.freeze(["#f0f3f6", "#bdc4cc", "#ff9492", "#91cbff", "#ffb757", "#dbb7ff", "#72f088", "#addcff", "#ffb1af"] as const),
});

export const ELVES_CODE_SURFACE_BACKGROUNDS = Object.freeze({
  light: Object.freeze({
    defaultCode: "#f7f7f7",
    whiteThemeCode: "#ffffff",
    customBackgroundCode: "#f2f2f2",
  }),
  dark: Object.freeze({
    defaultCode: "#222222",
    elverDarkCode: "#2e2e2e",
    customBackgroundCode: "#333333",
  }),
});

const HEX_6_RE = /^#([0-9a-f]{6})$/i;
const HEX_3_RE = /^#([0-9a-f]{3})$/i;

export function normalizeHexColor(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim().toLowerCase();
  if (HEX_6_RE.test(trimmed)) return trimmed;
  const shortMatch = HEX_3_RE.exec(trimmed);
  if (shortMatch) {
    const g = shortMatch[1] ?? "";
    return `#${g[0]}${g[0]}${g[1]}${g[1]}${g[2]}${g[2]}`;
  }
  if (/^#[0-9a-f]{8}$/i.test(trimmed)) return trimmed.slice(0, 7);
  return "";
}

function relativeLuminance(hex: string): number {
  const norm = normalizeHexColor(hex);
  if (!norm) return 0;
  const r = Number.parseInt(norm.slice(1, 3), 16) / 255;
  const g = Number.parseInt(norm.slice(3, 5), 16) / 255;
  const b = Number.parseInt(norm.slice(5, 7), 16) / 255;
  const linear = (channel: number) => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

export function computeWcagContrastRatio(foregroundHex: string, backgroundHex: string): number {
  const l1 = relativeLuminance(foregroundHex);
  const l2 = relativeLuminance(backgroundHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

let adoptedSheetRegistered = false;
let adoptedSheetInstance: CSSStyleSheet | null = null;
const dynamicColorClasses = new Map<string, string>();

function buildStaticHighlightCssText(): string {
  const lines: string[] = [];
  for (const hex of ELVES_HIGHLIGHT_PALETTE_HEX.light) {
    lines.push(`.elves-hl-l-${hex.slice(1)} { color: ${hex}; }`);
  }
  lines.push(".elves-hl-b { font-weight: 600; }");
  lines.push(".elves-hl-i { font-style: italic; }");
  lines.push(".elves-hl-u { text-decoration: underline; }");
  lines.push(".elves-hl-s { text-decoration: line-through; }");
  lines.push(".elves-hl-u.elves-hl-s { text-decoration: underline line-through; }");
  for (const hex of ELVES_HIGHLIGHT_PALETTE_HEX.dark) {
    lines.push(`:root[data-theme="dark"] .elves-hl-d-${hex.slice(1)} { color: ${hex}; }`);
  }
  lines.push("@media (prefers-color-scheme: dark) {");
  for (const hex of ELVES_HIGHLIGHT_PALETTE_HEX.dark) {
    lines.push(`  :root:not([data-theme="light"]) .elves-hl-d-${hex.slice(1)} { color: ${hex}; }`);
  }
  lines.push("}");
  return lines.join("\n");
}

/**
 * 在支持 Constructable Stylesheets（adoptedStyleSheets）的宿主文档中按需注册兜底样式表：
 * 生产环境已由 Vite 外链静态 CSS 提供完整规则；在测试沙盒或未载入外链 CSS 时仍可 0 CSP 违规生效。
 */
export function ensureHighlightAdoptedStyleSheet(targetDoc: Document | null | undefined = typeof document !== "undefined" ? document : null): void {
  if (!targetDoc || typeof CSSStyleSheet === "undefined" || !("adoptedStyleSheets" in targetDoc)) return;
  if (!adoptedSheetInstance) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(buildStaticHighlightCssText());
    adoptedSheetInstance = sheet;
  }
  if (!adoptedSheetRegistered || !targetDoc.adoptedStyleSheets.includes(adoptedSheetInstance)) {
    targetDoc.adoptedStyleSheets = [...targetDoc.adoptedStyleSheets, adoptedSheetInstance];
    adoptedSheetRegistered = true;
  }
}

function registerDynamicColorClass(mode: "light" | "dark", hex: string): string {
  const key = `${mode}:${hex}`;
  const existing = dynamicColorClasses.get(key);
  if (existing) return existing;
  const cls = mode === "light" ? `elves-hl-l-${hex.slice(1)}` : `elves-hl-d-${hex.slice(1)}`;
  dynamicColorClasses.set(key, cls);
  if (adoptedSheetInstance) {
    try {
      if (mode === "light") {
        adoptedSheetInstance.insertRule(`.${cls} { color: ${hex}; }`, adoptedSheetInstance.cssRules.length);
      } else {
        adoptedSheetInstance.insertRule(`:root[data-theme="dark"] .${cls} { color: ${hex}; }`, adoptedSheetInstance.cssRules.length);
        adoptedSheetInstance.insertRule(
          `@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) .${cls} { color: ${hex}; } }`,
          adoptedSheetInstance.cssRules.length,
        );
      }
    } catch {
      // 忽略旧环境 CSSOM 规则插入异常
    }
  }
  return cls;
}

function readTokenStyleValue(token: ThemedToken, key: string): string {
  const htmlStyle = token.htmlStyle;
  if (!htmlStyle || typeof htmlStyle === "string") return "";
  const val = htmlStyle[key];
  return typeof val === "string" ? val : "";
}

/**
 * 将 Shiki 双主题（light/dark）ThemedToken 转换为零行内样式的纯 CSS 类名串。
 * 默认前景色且无字形修饰时返回空串，避免为普通空白和默认字符创建多余 DOM span。
 */
export function shikiTokenToClassName(token: ThemedToken): string {
  const rawLight = normalizeHexColor(readTokenStyleValue(token, "color") || token.color) || ELVES_LIGHT_DEFAULT_FG;
  const rawDark = normalizeHexColor(readTokenStyleValue(token, "--shiki-dark")) || ELVES_DARK_DEFAULT_FG;
  const classes: string[] = [];

  // 只要浅色或深色任一主题非默认前景色，就成对输出浅色与深色类名，确保深色模式下精确覆盖浅色类、绝不串色。
  if (rawLight !== ELVES_LIGHT_DEFAULT_FG || rawDark !== ELVES_DARK_DEFAULT_FG) {
    classes.push(LIGHT_THEME_COLOR_CLASS_MAP[rawLight] ?? registerDynamicColorClass("light", rawLight));
    classes.push(DARK_THEME_COLOR_CLASS_MAP[rawDark] ?? registerDynamicColorClass("dark", rawDark));
  }

  const fontStyleBits = typeof token.fontStyle === "number" ? token.fontStyle : 0;
  const cssFontStyle = readTokenStyleValue(token, "font-style") || readTokenStyleValue(token, "--shiki-dark-font-style");
  const cssFontWeight = readTokenStyleValue(token, "font-weight") || readTokenStyleValue(token, "--shiki-dark-font-weight");
  const cssTextDeco = readTokenStyleValue(token, "text-decoration") || readTokenStyleValue(token, "--shiki-dark-text-decoration");

  if ((fontStyleBits & 1) !== 0 || cssFontStyle === "italic") classes.push("elves-hl-i");
  if ((fontStyleBits & 2) !== 0 || cssFontWeight === "bold" || cssFontWeight === "600" || cssFontWeight === "700") classes.push("elves-hl-b");
  if ((fontStyleBits & 4) !== 0 || cssTextDeco.includes("underline")) classes.push("elves-hl-u");
  if ((fontStyleBits & 8) !== 0 || cssTextDeco.includes("line-through")) classes.push("elves-hl-s");

  return classes.join(" ");
}
