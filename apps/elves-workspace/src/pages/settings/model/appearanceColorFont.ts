// 外观色彩模型（HEX <-> RGB <-> HSV、12 预设色块）、字体列表与 Canvas 可用字体检测、背景图片校验。
// 零 React 依赖，对齐 assets/harness/features/appearance/theme.js 与 dialog.js。

export type AppearanceColorFieldKey = "accent" | "background" | "foreground" | "button";

export interface RgbColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface HsvColor {
  readonly h: number;
  readonly s: number;
  readonly v: number;
}

export interface FontFamilyOption {
  readonly value: string;
  readonly label: string;
}

export interface BackgroundFileValidationResult {
  readonly valid: boolean;
  readonly error: string;
}

export const APPEARANCE_HEX_PATTERN = /^#[0-9a-f]{6}$/i;

// 用户要求保留既有 12 个预设色块，位于取色器色相条下方。
export const APPEARANCE_COLOR_PRESETS: readonly string[] = Object.freeze([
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
]);

export const APPEARANCE_COLOR_FIELDS: ReadonlyArray<{ readonly key: AppearanceColorFieldKey; readonly label: string }> = Object.freeze([
  Object.freeze({ key: "accent" as const, label: "强调色" }),
  Object.freeze({ key: "background" as const, label: "背景" }),
  Object.freeze({ key: "foreground" as const, label: "前景" }),
  Object.freeze({ key: "button" as const, label: "按钮颜色" }),
]);

// 对齐 assets/harness/features/appearance/dialog.js 常用字体清单（38 种常见字体 + 首项「系统」= 39 项）。
export const APPEARANCE_FONT_FAMILIES: readonly string[] = Object.freeze([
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
]);

export const REMOTE_BACKGROUND_MIMES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const REMOTE_BACKGROUND_DATA_URL_PATTERN = /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/=]+$/i;
export const REMOTE_BACKGROUND_MAX_BYTES = 15 * 1024 * 1024;
export const REMOTE_BACKGROUND_MAX_PIXELS = 100_000_000;

export function isValidFontFamily(raw: unknown): raw is string {
  return typeof raw === "string" && raw.trim().length <= 100 && !/[{};<>\u0000-\u001f]/u.test(raw.trim());
}

export function normalizeFontFamily(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (trimmed.length > 100 || /[{};<>\u0000-\u001f]/u.test(trimmed)) return fallback;
  return trimmed;
}

/* ---------- HEX <-> RGB <-> HSV 色彩转换 ---------- */

export function isValidHexColor(value: unknown): value is string {
  return typeof value === "string" && APPEARANCE_HEX_PATTERN.test(value.trim());
}

export function normalizeHexColor(value: unknown, fallback = ""): string {
  if (!isValidHexColor(value)) return fallback;
  return value.trim().toLowerCase();
}

export function hexToRgb(hex: string): RgbColor | null {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return null;
  return {
    r: Number.parseInt(normalized.slice(1, 3), 16),
    g: Number.parseInt(normalized.slice(3, 5), 16),
    b: Number.parseInt(normalized.slice(5, 7), 16),
  };
}

export function rgbToHex({ r, g, b }: RgbColor): string {
  const toByte = (channel: number) =>
    Math.min(255, Math.max(0, Math.round(channel)))
      .toString(16)
      .padStart(2, "0");
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

export function rgbToHsv({ r, g, b }: RgbColor): HsvColor {
  const rn = Math.min(255, Math.max(0, r)) / 255;
  const gn = Math.min(255, Math.max(0, g)) / 255;
  const bn = Math.min(255, Math.max(0, b)) / 255;
  const high = Math.max(rn, gn, bn);
  const low = Math.min(rn, gn, bn);
  const delta = high - low;
  const rawHue = !delta ? 0 : high === rn ? ((gn - bn) / delta) % 6 : high === gn ? (bn - rn) / delta + 2 : (rn - gn) / delta + 4;
  return {
    h: (rawHue * 60 + 360) % 360,
    s: high ? delta / high : 0,
    v: high,
  };
}

export function hsvToRgb({ h, s, v }: HsvColor): RgbColor {
  const sat = Math.min(1, Math.max(0, s));
  const val = Math.min(1, Math.max(0, v));
  const hue = (((h % 360) + 360) % 360) / 60;
  const chroma = val * sat;
  const part = chroma * (1 - Math.abs((hue % 2) - 1));
  const base = val - chroma;
  const sector = Math.floor(hue) % 6;
  const sectors: ReadonlyArray<readonly [number, number, number]> = [
    [chroma, part, 0],
    [part, chroma, 0],
    [0, chroma, part],
    [0, part, chroma],
    [part, 0, chroma],
    [chroma, 0, part],
  ];
  const [rc, gc, bc] = sectors[sector] ?? [0, 0, 0];
  return {
    r: Math.round((rc + base) * 255),
    g: Math.round((gc + base) * 255),
    b: Math.round((bc + base) * 255),
  };
}

export function hexToHsv(hex: string): HsvColor | null {
  const rgb = hexToRgb(hex);
  return rgb ? rgbToHsv(rgb) : null;
}

export function hsvToHex(hsv: HsvColor): string {
  return rgbToHex(hsvToRgb(hsv));
}

/* ---------- Canvas 可用字体检测 ---------- */

/**
 * 通过 Canvas 2D 宽度测量在当前设备检测可用常用字体（对齐 dialog.js appearanceFontOptions），
 * 不申请本地字体权限，同时保留用户已保存的合法自定义字体。
 */
export function detectAvailableFontOptions(current = ""): FontFamilyOption[] {
  const sample = "AaBbWw0123456789汉字";
  const bases = ["monospace", "sans-serif", "serif"] as const;
  let fonts: string[] = [...APPEARANCE_FONT_FAMILIES];
  try {
    if (typeof document !== "undefined" && typeof document.createElement === "function") {
      const ctx = document.createElement("canvas").getContext("2d");
      if (ctx) {
        const measure = (family: string) => {
          ctx.font = `16px ${family}`;
          return ctx.measureText(sample).width;
        };
        const baseWidths = bases.map(measure);
        fonts = fonts.filter(family => bases.some((base, index) => Math.abs(measure(`${JSON.stringify(family)},${base}`) - (baseWidths[index] ?? 0)) > 0.01));
      }
    }
  } catch {
    // 浏览器或无头环境不支持 Canvas 2D 时安全回退完整列表
  }
  const trimmedCurrent = current.trim();
  if (trimmedCurrent && isValidFontFamily(trimmedCurrent) && !fonts.includes(trimmedCurrent)) {
    fonts = [...fonts, trimmedCurrent];
  }
  const sorted = [...fonts].sort((left, right) => left.localeCompare(right));
  return [{ value: "", label: "系统" }, ...sorted.map(family => ({ value: family, label: family }))];
}

/* ---------- 背景图文件校验（格式 / <=15MB / <=1亿像素） ---------- */

export function validateBackgroundFileMeta(file: { readonly type?: string; readonly size?: number } | null | undefined): BackgroundFileValidationResult {
  if (!file) {
    return { valid: false, error: "请选择背景图片文件。" };
  }
  if (!file.type || !REMOTE_BACKGROUND_MIMES.has(file.type)) {
    return { valid: false, error: "请选择 PNG、JPG、WebP 或 GIF 图片。" };
  }
  if (!file.size || file.size > REMOTE_BACKGROUND_MAX_BYTES) {
    return { valid: false, error: "背景图片不能超过 15 MB。" };
  }
  return { valid: true, error: "" };
}

export function validateBackgroundDataUrl(dataUrl: string): BackgroundFileValidationResult {
  if (!REMOTE_BACKGROUND_DATA_URL_PATTERN.test(String(dataUrl || ""))) {
    return { valid: false, error: "图片内容无法识别。" };
  }
  return { valid: true, error: "" };
}

export function validateBackgroundImageDimensions(width: number, height: number): BackgroundFileValidationResult {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || width * height > REMOTE_BACKGROUND_MAX_PIXELS) {
    return { valid: false, error: "图片尺寸无效或超过 1 亿像素。" };
  }
  return { valid: true, error: "" };
}

/** 读取并校验用户选择的背景图片文件（对齐 theme.js readRemoteBackgroundFile）。 */
export function readAndValidateBackgroundFile(file: File): Promise<{ dataUrl: string; name: string }> {
  const metaCheck = validateBackgroundFileMeta(file);
  if (!metaCheck.valid) {
    return Promise.reject(new Error(metaCheck.error));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("无法读取所选图片。"));
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      const urlCheck = validateBackgroundDataUrl(dataUrl);
      if (!urlCheck.valid) {
        reject(new Error(urlCheck.error));
        return;
      }
      const image = new Image();
      image.onerror = () => reject(new Error("图片内容损坏或无法解码。"));
      image.onload = () => {
        const dimCheck = validateBackgroundImageDimensions(image.naturalWidth, image.naturalHeight);
        if (!dimCheck.valid) {
          reject(new Error(dimCheck.error));
        } else {
          resolve({ dataUrl, name: file.name || "背景图片" });
        }
      };
      image.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });
}
