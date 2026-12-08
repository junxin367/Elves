// 用户确认的彩色文件图标：保留独立轮廓、轻填充和浅深配色，列表与文件标签共用。
// 图形只由本地常量生成，路径只用于识别类型，不进入 SVG 字符串。
const workspaceFileIcons = {
  image: {
    light: "#2f7d53", dark: "#86c69a",
    paths: "<rect x=\"2.5\" y=\"3.5\" width=\"15\" height=\"13\" rx=\"1.7\" fill=\"currentColor\" fill-opacity=\".10\"/><circle cx=\"6.8\" cy=\"7.2\" r=\"1.3\" fill=\"currentColor\" stroke=\"none\"/><path d=\"m4.5 14 4-4 3 3 2-2 2 3\"/>",
  },
  video: {
    light: "#7852b2", dark: "#bda0ed",
    paths: "<rect x=\"2.5\" y=\"3.5\" width=\"15\" height=\"13\" rx=\"1.7\" fill=\"currentColor\" fill-opacity=\".10\"/><path d=\"M5 3.5v13M15 3.5v13M2.5 7H5M2.5 12H5M15 7h2.5M15 12h2.5\"/><path d=\"m8 7.2 4.3 2.8L8 12.8Z\" fill=\"currentColor\" stroke=\"none\"/>",
  },
  audio: {
    light: "#167c89", dark: "#78c4ce",
    paths: "<path d=\"M8 14V5l8-2v9M8 7.5l8-2\"/><ellipse cx=\"5.6\" cy=\"14.5\" rx=\"2.6\" ry=\"2\" fill=\"currentColor\" fill-opacity=\".18\"/><ellipse cx=\"13.5\" cy=\"12.5\" rx=\"2.5\" ry=\"2\" fill=\"currentColor\" fill-opacity=\".18\"/>",
  },
  pdf: {
    light: "#bb4a45", dark: "#ed9690",
    paths: "<path d=\"M4.5 2.5h7l4 4v11h-11Z\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"M11.5 2.5v4h4\"/><rect x=\"2\" y=\"10\" width=\"16\" height=\"6.5\" rx=\"1.2\" fill=\"currentColor\" stroke=\"none\"/><text x=\"10\" y=\"14.8\" text-anchor=\"middle\" font-family=\"Arial,sans-serif\" font-size=\"5.5\" font-weight=\"700\" letter-spacing=\".2\" fill=\"var(--bg,#fff)\" stroke=\"none\">PDF</text>",
  },
  spreadsheet: {
    light: "#2b7b50", dark: "#82c69b",
    paths: "<rect x=\"3\" y=\"2.5\" width=\"14\" height=\"15\" rx=\"1.3\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"M3 7h14M3 12h14M8 7v10.5\"/><path d=\"M3.7 3.2h12.6v3.1H3.7Z\" fill=\"currentColor\" fill-opacity=\".24\" stroke=\"none\"/>",
  },
  document: {
    light: "#3e70ae", dark: "#91b7e9",
    paths: "<path d=\"M4.5 2.5h7l4 4v11h-11Z\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"M11.5 2.5v4h4\"/><path d=\"m6.7 9 1.2 5.5 2.1-3.6 2.1 3.6 1.2-5.5\"/>",
  },
  presentation: {
    light: "#b96b32", dark: "#e9ad79",
    paths: "<rect x=\"2.5\" y=\"3\" width=\"15\" height=\"11\" rx=\"1.2\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"M10 14v3.5M6.5 18l3.5-3 3.5 3\"/><path d=\"M8 6v3h3a3 3 0 1 1-3-3Z\" fill=\"currentColor\" fill-opacity=\".16\"/><path d=\"M12.5 6.5h2M12.5 9.5h2\"/>",
  },
  markdown: {
    light: "#59758e", dark: "#a2b9cd",
    paths: "<rect x=\"2.5\" y=\"4.5\" width=\"15\" height=\"11\" rx=\"1.4\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"M5 12V8l2.1 2.1L9.2 8v4M13 8v4m-1.8-1.5L13 12.3l1.8-1.8\"/>",
  },
  text: {
    light: "#747f8c", dark: "#adb7c3",
    paths: "<path d=\"M4.5 2.5h7l4 4v11h-11Z\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"M11.5 2.5v4h4\"/><path d=\"M7.2 9h5.6M7.2 12h5.6M7.2 15h3.9\"/>",
  },
  archive: {
    light: "#9c7531", dark: "#d6b77b",
    paths: "<path d=\"M4.5 2.5h7l4 4v11h-11Z\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"M11.5 2.5v4h4\"/><path d=\"M9.7 3v9\" stroke-opacity=\".45\"/><path d=\"M8.5 4h1.2M9.7 6h1.2M8.5 8h1.2M9.7 10h1.2\"/><rect x=\"8.1\" y=\"12.5\" width=\"3.5\" height=\"2.7\" rx=\".8\" fill=\"currentColor\" fill-opacity=\".15\"/>",
  },
  code: {
    light: "#3c7eaa", dark: "#8ebcde",
    paths: "<path d=\"m6.5 5-4 5 4 5m7-10 4 5-4 5M11.7 3 8.3 17\"/>",
  },
  config: {
    light: "#a67139", dark: "#dcb78e",
    paths: "<path d=\"M7.5 3.5h-1A2 2 0 0 0 4.5 5.5V8l-2 2 2 2v2.5a2 2 0 0 0 2 2h1m5-13h1a2 2 0 0 1 2 2V8l2 2-2 2v2.5a2 2 0 0 1-2 2h-1\"/><circle cx=\"10\" cy=\"10\" r=\"1\" fill=\"currentColor\" stroke=\"none\"/>",
  },
  design: {
    light: "#6b70a7", dark: "#b3b7e0",
    paths: "<path d=\"m10 2.5 7.5 4-7.5 4-7.5-4Z\" fill=\"currentColor\" fill-opacity=\".12\"/><path d=\"m2.5 10.5 7.5 4 7.5-4M2.5 14.5l7.5 4 7.5-4\"/>",
  },
  data: {
    light: "#6c78a2", dark: "#aebbe0",
    paths: "<ellipse cx=\"10\" cy=\"4.5\" rx=\"6.5\" ry=\"2.5\" fill=\"currentColor\" fill-opacity=\".12\"/><path d=\"M3.5 4.5v5c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5v-5M3.5 9.5v5c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5v-5\"/>",
  },
  file: {
    light: "#7b8590", dark: "#adb8c4",
    paths: "<path d=\"M4.5 2.5h7l4 4v11h-11Z\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"M11.5 2.5v4h4\"/>",
  },
  javascript: {
    light: "#9c7531", dark: "#d6b77b",
    paths: "<rect x=\"2.5\" y=\"2.5\" width=\"15\" height=\"15\" rx=\"1.7\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"M8.1 7.2v5.6c0 2-2.8 2.2-3.2.3M14.7 8c-.7-1.2-3.8-1.4-3.8.5 0 2 4 .9 4 3.3 0 2.1-3.1 2.8-4.3 1.1\"/>",
  },
  typescript: {
    light: "#3e70ae", dark: "#91b7e9",
    paths: "<rect x=\"2.5\" y=\"2.5\" width=\"15\" height=\"15\" rx=\"1.7\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"M4.5 7h5M7 7v7M15 8c-.6-1.2-3.8-1.4-3.8.5 0 2 4 .9 4 3.3 0 2.1-3.1 2.8-4.3 1.1\"/>",
  },
  style: {
    light: "#3c7eaa", dark: "#8ebcde",
    paths: "<path d=\"M3.5 2.8h13L15 16l-5 1.7L5 16Z\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"M6.7 6.5h6.6l-.4 3.4H8l.3 3.2 1.7.5 1.8-.5.2-1.3\"/>",
  },
  html: {
    light: "#b96b32", dark: "#e9ad79",
    paths: "<rect x=\"2.5\" y=\"3.5\" width=\"15\" height=\"13\" rx=\"1.7\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"m7.1 7.6-2.4 2.4 2.4 2.4m5.8-4.8 2.4 2.4-2.4 2.4M11 6.3l-2 7.4\"/>",
  },
  package: {
    light: "#a67139", dark: "#dcb78e",
    paths: "<path d=\"m10 2.3 7 3.9v7.6l-7 3.9-7-3.9V6.2Z\" fill=\"currentColor\" fill-opacity=\".10\"/><path d=\"m3 6.2 7 3.9 7-3.9M10 10.1v7.6M6.5 4.3l7 3.9v3\"/>",
  },
  lock: {
    light: "#7852b2", dark: "#bda0ed",
    paths: "<rect x=\"3.5\" y=\"8\" width=\"13\" height=\"9.5\" rx=\"1.7\" fill=\"currentColor\" fill-opacity=\".10\"/><path d=\"M6.5 8V5.8a3.5 3.5 0 1 1 7 0V8\"/><circle cx=\"10\" cy=\"12\" r=\"1.1\" fill=\"currentColor\" stroke=\"none\"/><path d=\"M10 13.2v1.4\"/>",
  },
  git: {
    light: "#bb4a45", dark: "#ed9690",
    paths: "<path d=\"m10 2.4 7.6 7.6-7.6 7.6L2.4 10Z\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"M7.5 5v7.5M7.5 7.2l5 3.3\"/><circle cx=\"7.5\" cy=\"13.5\" r=\"1.2\" fill=\"currentColor\" fill-opacity=\".16\"/><circle cx=\"12.5\" cy=\"11.7\" r=\"1.2\" fill=\"currentColor\" fill-opacity=\".16\"/>",
  },
  docker: {
    light: "#3c7eaa", dark: "#8ebcde",
    paths: "<path d=\"M2.5 11h13c1.4 0 2.4-.5 3-1.6-.4 3.8-3.6 7-8.5 7-4.3 0-6.8-2-7.5-5.4Z\" fill=\"currentColor\" fill-opacity=\".10\"/><path d=\"M5 7h3v3H5zM9 7h3v3H9zM13 7h3v3h-3zM9 3h3v3H9z\"/>",
  },
  rust: {
    light: "#b96b32", dark: "#e9ad79",
    paths: "<path d=\"m10 2 1.3 2.1 2.4-.4.5 2.4 2.2 1-1.1 2.2 1.1 2.2-2.2 1-.5 2.4-2.4-.4L10 17l-1.3-2.1-2.4.4-.5-2.4-2.2-1 1.1-2.2-1.1-2.2 2.2-1 .5-2.4 2.4.4Z\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"M8 12.5v-6h2.2a1.7 1.7 0 0 1 0 3.4H8M10.2 9.9l2.3 2.6\"/>",
  },
  python: {
    light: "#3c7eaa", dark: "#8ebcde",
    paths: "<path d=\"M10 2.5H7.3a2.2 2.2 0 0 0-2.2 2.2v3.2H10v2.2H5.7a3.2 3.2 0 0 0-3.2 3.2v1.2h3.4\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"M10 17.5h2.7a2.2 2.2 0 0 0 2.2-2.2v-3.2H10V9.9h4.3a3.2 3.2 0 0 0 3.2-3.2V5.5h-3.4\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"M10 2.5h2.7a2.2 2.2 0 0 1 2.2 2.2v1M10 17.5H7.3a2.2 2.2 0 0 1-2.2-2.2v-1\"/><circle cx=\"7.8\" cy=\"5\" r=\".7\" fill=\"currentColor\" stroke=\"none\"/><circle cx=\"12.2\" cy=\"15\" r=\".7\" fill=\"currentColor\" stroke=\"none\"/>",
  },
  java: {
    light: "#bb4a45", dark: "#ed9690",
    paths: "<path d=\"M4 9h10v3.5a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3Z\" fill=\"currentColor\" fill-opacity=\".10\"/><path d=\"M14 9.5h1.5a2 2 0 0 1 0 4H14M3.5 18h12M8 2.5c2 1.8-2 2.1 0 4M11.3 3.5c1.6 1.4-1.6 1.8 0 3\"/>",
  },
  go: {
    light: "#167c89", dark: "#78c4ce",
    paths: "<path d=\"M9.5 6.1C6 3.5 3.7 6 3.7 10S6 16.5 9.5 13.9V10H7\"/><ellipse cx=\"14.2\" cy=\"11.4\" rx=\"3\" ry=\"3.7\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"M2.3 7H1M2 10H.8M2.3 13H1\"/>",
  },
  native: {
    light: "#3c7eaa", dark: "#8ebcde",
    paths: "<rect x=\"4.5\" y=\"4.5\" width=\"11\" height=\"11\" rx=\"1.7\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"M7 2v2.5M13 2v2.5M7 15.5V18M13 15.5V18M2 7h2.5M2 13h2.5M15.5 7H18M15.5 13H18M12 7.7a3 3 0 1 0 0 4.6\"/>",
  },
  shell: {
    light: "#2f7d53", dark: "#86c69a",
    paths: "<rect x=\"2.5\" y=\"3.5\" width=\"15\" height=\"13\" rx=\"1.7\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"m5.5 7 3 3-3 3M11 13h3.5\"/>",
  },
  component: {
    light: "#167c89", dark: "#78c4ce",
    paths: "<path d=\"m10 2.5 7 4v7l-7 4-7-4v-7Z\" fill=\"currentColor\" fill-opacity=\".10\"/><path d=\"m3 6.5 7 4 7-4M10 10.5v7M10 2.5v4\"/>",
  },
  folder: {
    light: "#9c7531", dark: "#d6b77b",
    paths: "<path d=\"M2.5 6A1.5 1.5 0 0 1 4 4.5h4.5l2 2H16A1.5 1.5 0 0 1 17.5 8v7A1.5 1.5 0 0 1 16 16.5H4a1.5 1.5 0 0 1-1.5-1.5Z\" fill=\"currentColor\" fill-opacity=\".10\"/><path d=\"M2.5 8.5h15\"/>",
  },
  folderOpen: {
    light: "#9c7531", dark: "#d6b77b",
    paths: "<path d=\"M2.5 14.5V6A1.5 1.5 0 0 1 4 4.5h4.5l2 2H16A1.5 1.5 0 0 1 17.5 8v1\" fill=\"currentColor\" fill-opacity=\".08\"/><path d=\"M5.2 9h12.3a1 1 0 0 1 .9 1.4l-2.2 5.1a1.6 1.6 0 0 1-1.5 1H4a1.5 1.5 0 0 1-1.4-2l1.2-4.4A1.5 1.5 0 0 1 5.2 9Z\" fill=\"currentColor\" fill-opacity=\".14\"/>",
  },
};

// 用户要求代码、配置、锁文件等也采用同一套图形；专用文件名先于扩展名，
// 此处只管图标展示，不能替代 session-files.js 的语法高亮分类。
export function workspaceFileIconKind(path) {
  const lower = String(path ?? "").toLowerCase();
  const name = lower.split(/[\\/]/).at(-1);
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
  if (/\.(?:md|mdx)$/u.test(lower)) return "markdown";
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

export function applyWorkspaceFileIcon(element, path, { folder = false, expanded = false, tab = false } = {}) {
  const kind = folder ? expanded ? "folderOpen" : "folder" : workspaceFileIconKind(path);
  const value = workspaceFileIcons[kind];
  if (element.classList?.add) element.classList.add("workspace-file-icon");
  else element.className = `${element.className ? `${element.className} ` : ""}workspace-file-icon`;
  element.setAttribute("data-file-icon", kind);
  element.setAttribute("aria-hidden", "true");
  element.style?.setProperty?.("--file-icon-light", value.light);
  element.style?.setProperty?.("--file-icon-dark", value.dark);
  // 用户指定沿用原粗细：20×20 网格下列表/文件夹为 1.35，文件标签为 1.3；
  // style.css 同步保留普通文件 16px、文件夹及标签 14px 占位，子路径不单独加粗。
  element.innerHTML = `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="${tab ? "1.3" : "1.35"}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${value.paths}</svg>`;
  return kind;
}
