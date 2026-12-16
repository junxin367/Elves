// 用户确认的彩色文件图标（对齐原 assets/harness/ui/file-icons.js）：
// 保留独立轮廓、轻填充和浅深配色，文件列表与普通文件标签共用，不参与语法高亮或预览能力判断。
// 全部矢量图形由本地 React JSX 常量生成，路径只用于识别图标类型，零 dangerouslySetInnerHTML。

import type { CSSProperties, ReactNode, Ref, SVGProps } from "react";
import { cn } from "../lib/cn";

export type WorkspaceFileIconKind =
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "spreadsheet"
  | "document"
  | "presentation"
  | "markdown"
  | "text"
  | "archive"
  | "code"
  | "config"
  | "design"
  | "data"
  | "file"
  | "javascript"
  | "typescript"
  | "style"
  | "html"
  | "package"
  | "lock"
  | "git"
  | "docker"
  | "rust"
  | "python"
  | "java"
  | "go"
  | "native"
  | "shell"
  | "component"
  | "folder"
  | "folderOpen";

export interface FileIconColorPair {
  readonly light: string;
  readonly dark: string;
}

export const WORKSPACE_FILE_ICON_COLORS: Readonly<Record<WorkspaceFileIconKind, FileIconColorPair>> = {
  image: { light: "#2f7d53", dark: "#86c69a" },
  video: { light: "#7852b2", dark: "#bda0ed" },
  audio: { light: "#167c89", dark: "#78c4ce" },
  pdf: { light: "#bb4a45", dark: "#ed9690" },
  spreadsheet: { light: "#2b7b50", dark: "#82c69b" },
  document: { light: "#3e70ae", dark: "#91b7e9" },
  presentation: { light: "#b96b32", dark: "#e9ad79" },
  markdown: { light: "#59758e", dark: "#a2b9cd" },
  text: { light: "#747f8c", dark: "#adb7c3" },
  archive: { light: "#9c7531", dark: "#d6b77b" },
  code: { light: "#3c7eaa", dark: "#8ebcde" },
  config: { light: "#a67139", dark: "#dcb78e" },
  design: { light: "#6b70a7", dark: "#b3b7e0" },
  data: { light: "#6c78a2", dark: "#aebbe0" },
  file: { light: "#7b8590", dark: "#adb8c4" },
  javascript: { light: "#9c7531", dark: "#d6b77b" },
  typescript: { light: "#3e70ae", dark: "#91b7e9" },
  style: { light: "#3c7eaa", dark: "#8ebcde" },
  html: { light: "#b96b32", dark: "#e9ad79" },
  package: { light: "#a67139", dark: "#dcb78e" },
  lock: { light: "#7852b2", dark: "#bda0ed" },
  git: { light: "#bb4a45", dark: "#ed9690" },
  docker: { light: "#3c7eaa", dark: "#8ebcde" },
  rust: { light: "#b96b32", dark: "#e9ad79" },
  python: { light: "#3c7eaa", dark: "#8ebcde" },
  java: { light: "#bb4a45", dark: "#ed9690" },
  go: { light: "#167c89", dark: "#78c4ce" },
  native: { light: "#3c7eaa", dark: "#8ebcde" },
  shell: { light: "#2f7d53", dark: "#86c69a" },
  component: { light: "#167c89", dark: "#78c4ce" },
  folder: { light: "#9c7531", dark: "#d6b77b" },
  folderOpen: { light: "#9c7531", dark: "#d6b77b" },
};

const FILE_ICON_GLYPHS: Record<WorkspaceFileIconKind, ReactNode> = {
  image: (
    <>
      <rect x={2.5} y={3.5} width={15} height={13} rx={1.7} fill="currentColor" fillOpacity={0.1} />
      <circle cx={6.8} cy={7.2} r={1.3} fill="currentColor" stroke="none" />
      <path d="m4.5 14 4-4 3 3 2-2 2 3" />
    </>
  ),
  video: (
    <>
      <rect x={2.5} y={3.5} width={15} height={13} rx={1.7} fill="currentColor" fillOpacity={0.1} />
      <path d="M5 3.5v13M15 3.5v13M2.5 7H5M2.5 12H5M15 7h2.5M15 12h2.5" />
      <path d="m8 7.2 4.3 2.8L8 12.8Z" fill="currentColor" stroke="none" />
    </>
  ),
  audio: (
    <>
      <path d="M8 14V5l8-2v9M8 7.5l8-2" />
      <ellipse cx={5.6} cy={14.5} rx={2.6} ry={2} fill="currentColor" fillOpacity={0.18} />
      <ellipse cx={13.5} cy={12.5} rx={2.5} ry={2} fill="currentColor" fillOpacity={0.18} />
    </>
  ),
  pdf: (
    <>
      <path d="M4.5 2.5h7l4 4v11h-11Z" fill="currentColor" fillOpacity={0.08} />
      <path d="M11.5 2.5v4h4" />
      <rect x={2} y={10} width={16} height={6.5} rx={1.2} fill="currentColor" stroke="none" />
      <text
        x={10}
        y={14.8}
        textAnchor="middle"
        fontFamily="Arial,sans-serif"
        fontSize={5.5}
        fontWeight={700}
        letterSpacing={0.2}
        fill="var(--bg,#fff)"
        stroke="none"
      >
        PDF
      </text>
    </>
  ),
  spreadsheet: (
    <>
      <rect x={3} y={2.5} width={14} height={15} rx={1.3} fill="currentColor" fillOpacity={0.08} />
      <path d="M3 7h14M3 12h14M8 7v10.5" />
      <path d="M3.7 3.2h12.6v3.1H3.7Z" fill="currentColor" fillOpacity={0.24} stroke="none" />
    </>
  ),
  document: (
    <>
      <path d="M4.5 2.5h7l4 4v11h-11Z" fill="currentColor" fillOpacity={0.08} />
      <path d="M11.5 2.5v4h4" />
      <path d="m6.7 9 1.2 5.5 2.1-3.6 2.1 3.6 1.2-5.5" />
    </>
  ),
  presentation: (
    <>
      <rect x={2.5} y={3} width={15} height={11} rx={1.2} fill="currentColor" fillOpacity={0.08} />
      <path d="M10 14v3.5M6.5 18l3.5-3 3.5 3" />
      <path d="M8 6v3h3a3 3 0 1 1-3-3Z" fill="currentColor" fillOpacity={0.16} />
      <path d="M12.5 6.5h2M12.5 9.5h2" />
    </>
  ),
  markdown: (
    <>
      <rect x={2.5} y={4.5} width={15} height={11} rx={1.4} fill="currentColor" fillOpacity={0.08} />
      <path d="M5 12V8l2.1 2.1L9.2 8v4M13 8v4m-1.8-1.5L13 12.3l1.8-1.8" />
    </>
  ),
  text: (
    <>
      <path d="M4.5 2.5h7l4 4v11h-11Z" fill="currentColor" fillOpacity={0.08} />
      <path d="M11.5 2.5v4h4" />
      <path d="M7.2 9h5.6M7.2 12h5.6M7.2 15h3.9" />
    </>
  ),
  archive: (
    <>
      <path d="M4.5 2.5h7l4 4v11h-11Z" fill="currentColor" fillOpacity={0.08} />
      <path d="M11.5 2.5v4h4" />
      <path d="M9.7 3v9" strokeOpacity={0.45} />
      <path d="M8.5 4h1.2M9.7 6h1.2M8.5 8h1.2M9.7 10h1.2" />
      <rect x={8.1} y={12.5} width={3.5} height={2.7} rx={0.8} fill="currentColor" fillOpacity={0.15} />
    </>
  ),
  code: <path d="m6.5 5-4 5 4 5m7-10 4 5-4 5M11.7 3 8.3 17" />,
  config: (
    <>
      <path d="M7.5 3.5h-1A2 2 0 0 0 4.5 5.5V8l-2 2 2 2v2.5a2 2 0 0 0 2 2h1m5-13h1a2 2 0 0 1 2 2V8l2 2-2 2v2.5a2 2 0 0 1-2 2h-1" />
      <circle cx={10} cy={10} r={1} fill="currentColor" stroke="none" />
    </>
  ),
  design: (
    <>
      <path d="m10 2.5 7.5 4-7.5 4-7.5-4Z" fill="currentColor" fillOpacity={0.12} />
      <path d="m2.5 10.5 7.5 4 7.5-4M2.5 14.5l7.5 4 7.5-4" />
    </>
  ),
  data: (
    <>
      <ellipse cx={10} cy={4.5} rx={6.5} ry={2.5} fill="currentColor" fillOpacity={0.12} />
      <path d="M3.5 4.5v5c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5v-5M3.5 9.5v5c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5v-5" />
    </>
  ),
  file: (
    <>
      <path d="M4.5 2.5h7l4 4v11h-11Z" fill="currentColor" fillOpacity={0.08} />
      <path d="M11.5 2.5v4h4" />
    </>
  ),
  javascript: (
    <>
      <rect x={2.5} y={2.5} width={15} height={15} rx={1.7} fill="currentColor" fillOpacity={0.08} />
      <path d="M8.1 7.2v5.6c0 2-2.8 2.2-3.2.3M14.7 8c-.7-1.2-3.8-1.4-3.8.5 0 2 4 .9 4 3.3 0 2.1-3.1 2.8-4.3 1.1" />
    </>
  ),
  typescript: (
    <>
      <rect x={2.5} y={2.5} width={15} height={15} rx={1.7} fill="currentColor" fillOpacity={0.08} />
      <path d="M4.5 7h5M7 7v7M15 8c-.6-1.2-3.8-1.4-3.8.5 0 2 4 .9 4 3.3 0 2.1-3.1 2.8-4.3 1.1" />
    </>
  ),
  style: (
    <>
      <path d="M3.5 2.8h13L15 16l-5 1.7L5 16Z" fill="currentColor" fillOpacity={0.08} />
      <path d="M6.7 6.5h6.6l-.4 3.4H8l.3 3.2 1.7.5 1.8-.5.2-1.3" />
    </>
  ),
  html: (
    <>
      <rect x={2.5} y={3.5} width={15} height={13} rx={1.7} fill="currentColor" fillOpacity={0.08} />
      <path d="m7.1 7.6-2.4 2.4 2.4 2.4m5.8-4.8 2.4 2.4-2.4 2.4M11 6.3l-2 7.4" />
    </>
  ),
  package: (
    <>
      <path d="m10 2.3 7 3.9v7.6l-7 3.9-7-3.9V6.2Z" fill="currentColor" fillOpacity={0.1} />
      <path d="m3 6.2 7 3.9 7-3.9M10 10.1v7.6M6.5 4.3l7 3.9v3" />
    </>
  ),
  lock: (
    <>
      <rect x={3.5} y={8} width={13} height={9.5} rx={1.7} fill="currentColor" fillOpacity={0.1} />
      <path d="M6.5 8V5.8a3.5 3.5 0 1 1 7 0V8" />
      <circle cx={10} cy={12} r={1.1} fill="currentColor" stroke="none" />
      <path d="M10 13.2v1.4" />
    </>
  ),
  git: (
    <>
      <path d="m10 2.4 7.6 7.6-7.6 7.6L2.4 10Z" fill="currentColor" fillOpacity={0.08} />
      <path d="M7.5 5v7.5M7.5 7.2l5 3.3" />
      <circle cx={7.5} cy={13.5} r={1.2} fill="currentColor" fillOpacity={0.16} />
      <circle cx={12.5} cy={11.7} r={1.2} fill="currentColor" fillOpacity={0.16} />
    </>
  ),
  docker: (
    <>
      <path d="M2.5 11h13c1.4 0 2.4-.5 3-1.6-.4 3.8-3.6 7-8.5 7-4.3 0-6.8-2-7.5-5.4Z" fill="currentColor" fillOpacity={0.1} />
      <path d="M5 7h3v3H5zM9 7h3v3H9zM13 7h3v3h-3zM9 3h3v3H9z" />
    </>
  ),
  rust: (
    <>
      <path
        d="m10 2 1.3 2.1 2.4-.4.5 2.4 2.2 1-1.1 2.2 1.1 2.2-2.2 1-.5 2.4-2.4-.4L10 17l-1.3-2.1-2.4.4-.5-2.4-2.2-1 1.1-2.2-1.1-2.2 2.2-1 .5-2.4 2.4.4Z"
        fill="currentColor"
        fillOpacity={0.08}
      />
      <path d="M8 12.5v-6h2.2a1.7 1.7 0 0 1 0 3.4H8M10.2 9.9l2.3 2.6" />
    </>
  ),
  python: (
    <>
      <path d="M10 2.5H7.3a2.2 2.2 0 0 0-2.2 2.2v3.2H10v2.2H5.7a3.2 3.2 0 0 0-3.2 3.2v1.2h3.4" fill="currentColor" fillOpacity={0.08} />
      <path d="M10 17.5h2.7a2.2 2.2 0 0 0 2.2-2.2v-3.2H10V9.9h4.3a3.2 3.2 0 0 0 3.2-3.2V5.5h-3.4" fill="currentColor" fillOpacity={0.08} />
      <path d="M10 2.5h2.7a2.2 2.2 0 0 1 2.2 2.2v1M10 17.5H7.3a2.2 2.2 0 0 1-2.2-2.2v-1" />
      <circle cx={7.8} cy={5} r={0.7} fill="currentColor" stroke="none" />
      <circle cx={12.2} cy={15} r={0.7} fill="currentColor" stroke="none" />
    </>
  ),
  java: (
    <>
      <path d="M4 9h10v3.5a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3Z" fill="currentColor" fillOpacity={0.1} />
      <path d="M14 9.5h1.5a2 2 0 0 1 0 4H14M3.5 18h12M8 2.5c2 1.8-2 2.1 0 4M11.3 3.5c1.6 1.4-1.6 1.8 0 3" />
    </>
  ),
  go: (
    <>
      <path d="M9.5 6.1C6 3.5 3.7 6 3.7 10S6 16.5 9.5 13.9V10H7" />
      <ellipse cx={14.2} cy={11.4} rx={3} ry={3.7} fill="currentColor" fillOpacity={0.08} />
      <path d="M2.3 7H1M2 10H.8M2.3 13H1" />
    </>
  ),
  native: (
    <>
      <rect x={4.5} y={4.5} width={11} height={11} rx={1.7} fill="currentColor" fillOpacity={0.08} />
      <path d="M7 2v2.5M13 2v2.5M7 15.5V18M13 15.5V18M2 7h2.5M2 13h2.5M15.5 7H18M15.5 13H18M12 7.7a3 3 0 1 0 0 4.6" />
    </>
  ),
  shell: (
    <>
      <rect x={2.5} y={3.5} width={15} height={13} rx={1.7} fill="currentColor" fillOpacity={0.08} />
      <path d="m5.5 7 3 3-3 3M11 13h3.5" />
    </>
  ),
  component: (
    <>
      <path d="m10 2.5 7 4v7l-7 4-7-4v-7Z" fill="currentColor" fillOpacity={0.1} />
      <path d="m3 6.5 7 4 7-4M10 10.5v7M10 2.5v4" />
    </>
  ),
  folder: (
    <>
      <path
        d="M2.5 6A1.5 1.5 0 0 1 4 4.5h4.5l2 2H16A1.5 1.5 0 0 1 17.5 8v7A1.5 1.5 0 0 1 16 16.5H4a1.5 1.5 0 0 1-1.5-1.5Z"
        fill="currentColor"
        fillOpacity={0.1}
      />
      <path d="M2.5 8.5h15" />
    </>
  ),
  folderOpen: (
    <>
      <path d="M2.5 14.5V6A1.5 1.5 0 0 1 4 4.5h4.5l2 2H16A1.5 1.5 0 0 1 17.5 8v1" fill="currentColor" fillOpacity={0.08} />
      <path
        d="M5.2 9h12.3a1 1 0 0 1 .9 1.4l-2.2 5.1a1.6 1.6 0 0 1-1.5 1H4a1.5 1.5 0 0 1-1.4-2l1.2-4.4A1.5 1.5 0 0 1 5.2 9Z"
        fill="currentColor"
        fillOpacity={0.14}
      />
    </>
  ),
};

// 用户要求代码、配置、锁文件等也采用同一套图形；专用文件名先于扩展名，
// 此处只管图标展示，不能替代阅读器的语法高亮或预览能力判断。
export function workspaceFileIconKind(path: string | null | undefined): Exclude<WorkspaceFileIconKind, "folder" | "folderOpen"> {
  const lower = String(path ?? "").toLowerCase();
  const name = lower.split(/[\\/]/).at(-1) ?? "";
  if (["package.json", "tsconfig.json", "cargo.toml"].includes(name)) return "package";
  if (["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "cargo.lock"].includes(name)) return "lock";
  if (name === "dockerfile" || name.startsWith(".dockerfile")) return "docker";
  if ([".gitignore", ".gitattributes", ".editorconfig"].includes(name)) return "git";
  if (/\.(?:png|apng|jpe?g|gif|webp|avif|bmp|ico|svg)$/u.test(lower)) return "image";
  if (/\.(?:mp4|webm|mov|mkv|avi|m4v|ogv)$/u.test(lower)) return "video";
  if (/\.(?:mp3|wav|m4a|flac|aac|ogg|opus)$/u.test(lower)) return "audio";
  if (/\.pdf$/u.test(lower)) return "pdf";
  if (/\.(?:xlsx?|xlsm|xltx|ods|csv|tsv)$/u.test(lower)) return "spreadsheet";
  if (/\.(?:docx?|odt)$/u.test(lower)) return "document";
  if (/\.(?:pptx?)$/u.test(lower)) return "presentation";
  if (/\.(?:md|mdx|markdown|mdown|mkd)$/u.test(lower)) return "markdown";
  if (/\.(?:txt|log|rst)$/u.test(lower)) return "text";
  if (/\.(?:zip|7z|rar|tar|gz|bz2|xz)$/u.test(lower)) return "archive";
  if (/\.(?:psd|ai|sketch|fig)$/u.test(lower)) return "design";
  if (/\.(?:sqlite|sqlite3|db|sql|graphql|gql|proto)$/u.test(lower)) return "data";
  if (/\.(?:css|scss|sass|less|styl)$/u.test(lower)) return "style";
  if (/\.(?:html?|xhtml)$/u.test(lower)) return "html";
  if (/\.(?:js|jsx|mjs|cjs)$/u.test(lower)) return "javascript";
  if (/\.(?:ts|tsx)$/u.test(lower)) return "typescript";
  if (/\.(?:vue|svelte|astro)$/u.test(lower)) return "component";
  if (/\.(?:json|ya?ml|toml|ini|conf|config|properties|env)$/u.test(lower)) return "config";
  if (/\.rs$/u.test(lower)) return "rust";
  if (/\.py$/u.test(lower)) return "python";
  if (/\.(?:java|kt|kts)$/u.test(lower)) return "java";
  if (/\.go$/u.test(lower)) return "go";
  if (/\.(?:c|h|cc|cpp|hpp|cs|swift)$/u.test(lower)) return "native";
  if (/\.(?:sh|bash|zsh|ps1|bat|cmd)$/u.test(lower)) return "shell";
  if (/\.(?:rb|php|lua|dart|ex|exs|r|pl|zig|clj|scala)$/u.test(lower)) return "code";
  return "file";
}

export function resolveWorkspaceFileIconKind(
  path: string | null | undefined,
  { folder = false, expanded = false }: { folder?: boolean; expanded?: boolean } = {},
): WorkspaceFileIconKind {
  if (folder) return expanded ? "folderOpen" : "folder";
  return workspaceFileIconKind(path);
}

export interface FileIconProps extends Omit<SVGProps<SVGSVGElement>, "width" | "height" | "children" | "path"> {
  /** 文件或文件夹路径（仅用于类型识别） */
  path?: string | null;
  /** 显式指定文件图标类型，优先于 path 推导 */
  kind?: WorkspaceFileIconKind;
  /** 是否为文件夹 */
  folder?: boolean;
  /** 文件夹是否处于展开态 */
  expanded?: boolean;
  /** 是否用于文件标签栏（控制 1.3 vs 1.35 描边粗细与 14px vs 16px 默认尺寸） */
  tab?: boolean;
  /** 覆盖默认图形边长（未指定时普通文件 16px、文件夹及文件标签 14px） */
  size?: number | string;
  ref?: Ref<SVGSVGElement>;
}

/**
 * 文件列表与普通文件标签共用的彩色文件/文件夹类型图标组件。
 */
export function FileIcon({ path, kind, folder = false, expanded = false, tab = false, size, strokeWidth, className, style, ref, ...props }: FileIconProps) {
  const resolvedKind = kind ?? resolveWorkspaceFileIconKind(path, { folder, expanded });
  const colors = WORKSPACE_FILE_ICON_COLORS[resolvedKind];
  // 用户指定沿用原粗细：20×20 网格下列表/文件夹为 1.35，文件标签为 1.3；
  // 同步保留普通文件 16px、文件夹及标签 14px 占位，子路径不单独加粗。
  const resolvedStrokeWidth = strokeWidth ?? (tab ? 1.3 : 1.35);
  const resolvedSize = size ?? (tab || folder || resolvedKind === "folder" || resolvedKind === "folderOpen" ? 14 : 16);
  const colorStyle: CSSProperties = {
    ["--file-icon-light" as string]: colors.light,
    ["--file-icon-dark" as string]: colors.dark,
    ...style,
  };

  return (
    <svg
      ref={ref}
      viewBox="0 0 20 20"
      width={resolvedSize}
      height={resolvedSize}
      fill="none"
      stroke="currentColor"
      strokeWidth={resolvedStrokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-file-icon={resolvedKind}
      style={colorStyle}
      className={cn("workspace-file-icon elves-file-icon block shrink-0 p-0 m-0", className)}
      {...props}
    >
      {FILE_ICON_GLYPHS[resolvedKind]}
    </svg>
  );
}
