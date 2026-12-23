import babel from "@rolldown/plugin-babel";
import tailwindcss from "@tailwindcss/vite";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

const WORKSPACE_ROOT = import.meta.dirname;
const UI_PACKAGE_SRC = resolve(WORKSPACE_ROOT, "../../packages/elves-ui/src");
const HARNESS_ASSET_ROOT = resolve(WORKSPACE_ROOT, "../../assets/harness");
const PIERRE_DIFF_WORKER_ENTRY = fileURLToPath(import.meta.resolve("@pierre/diffs/worker/worker.js"));

const HOST_RUNTIME_EXTERNAL_PREFIX = "@elves-host-runtime/";
// 宿主顶层共享运行时单例（由 /app.js、/workspace-preview.js、/events-client.js 直接加载）：
// 生产构建必须保留指向 assets/harness/<file> 的外部相对引用，严禁打包出第二份副本，
// 避免双份 channels.js / diagnostics.js 在远程冷启动二次 /api/session 时触发 clearRemoteChannels 中止在途请求。
const HOST_RUNTIME_SHARED_MODULES = new Map(
  ["channels.js", "diagnostics.js", "events-client.js", "platform.js", "pwa.js", "recovery-store.js"].map(file => {
    const absPath = resolve(HARNESS_ASSET_ROOT, file).replaceAll("\\", "/");
    return [process.platform === "win32" ? absPath.toLowerCase() : absPath, file];
  }),
);

function externalizeHostRuntimeModules(): Plugin {
  return {
    name: "elves-externalize-host-runtime-modules",
    apply: "build",
    enforce: "pre",
    resolveId(source, importer) {
      if (!source || !importer || (!source.startsWith("./") && !source.startsWith("../"))) return null;
      const cleanImporter = importer.split(/[?#]/)[0] ?? "";
      const cleanSource = source.split(/[?#]/)[0] ?? "";
      if (!cleanImporter || !cleanSource) return null;
      const normalized = resolve(dirname(cleanImporter), cleanSource).replaceAll("\\", "/");
      const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
      const relFile = HOST_RUNTIME_SHARED_MODULES.get(key);
      if (!relFile) return null;
      return { id: `${HOST_RUNTIME_EXTERNAL_PREFIX}${relFile}`, external: true };
    },
    renderChunk(code, chunk) {
      if (!code.includes(HOST_RUNTIME_EXTERNAL_PREFIX)) return null;
      // outDir 固定在 assets/harness/app/：根级入口（depth=1）向上 1 层（../），chunks/ 子目录（depth=2）向上 2 层（../../）。
      const relativePrefix = "../".repeat(chunk.fileName.split("/").length);
      return {
        code: code.replaceAll(HOST_RUNTIME_EXTERNAL_PREFIX, relativePrefix),
        map: null,
      };
    },
  };
}

// 构建期按需裁剪 Shiki / @pierre/diffs 中永不触发的 WASM 引擎、闲置主题与 170+ 冷门语言包（零修改 node_modules）：
// 1. 生产 CSP（script-src 'self'）禁用了 wasm-eval，且已锁死 preferredHighlighter: "shiki-js" 与 createJavaScriptRegexEngine；
// 2. 主题固定使用 github-light-high-contrast / github-dark-high-contrast（保留 github-light/dark 兜底）；
// 3. 保留开发场景高频主流语言及其别名，未收录冷门语言（如 emacs-lisp 790kB / wolfram 262kB）自动降级纯文本；
//    用户明确授权（2026-12-19，LP-0882）：额外裁剪 cpp（含别名 c++/hpp）、php 与 objective-c（含别名 objc/obj-c）语言包，
//    以将产物总体积与 chunk 数稳定控制在 build-workspace.mjs（8 MiB）与 sw.js（512 文件）预算内。
const KEPT_SHIKI_THEMES = new Set(["github-light-high-contrast", "github-dark-high-contrast", "github-light", "github-dark"]);

const KEPT_SHIKI_LANGS = [
  "bat",
  "c",
  "cmake",
  "csharp",
  "css",
  "dart",
  "diff",
  "docker",
  "dotenv",
  "go",
  "graphql",
  "groovy",
  "hcl",
  "html",
  "http",
  "ini",
  "java",
  "javascript",
  "json",
  "json5",
  "jsonc",
  "jsx",
  "kotlin",
  "less",
  "lua",
  "make",
  "markdown",
  "nginx",
  "perl",
  "powershell",
  "prisma",
  "proto",
  "python",
  "regexp",
  "ruby",
  "rust",
  "scala",
  "scss",
  "shellscript",
  "sql",
  "svelte",
  "swift",
  "terraform",
  "toml",
  "tsx",
  "typescript",
  "vue",
  "xml",
  "yaml",
  "zig",
] as const;

const KEPT_SHIKI_LANG_ALIASES: Readonly<Record<string, string>> = {
  bash: "shellscript",
  batch: "bat",
  "c#": "csharp",
  cjs: "javascript",
  cs: "csharp",
  cts: "typescript",
  dockerfile: "docker",
  env: "dotenv",
  golang: "go",
  gql: "graphql",
  h: "c",
  htm: "html",
  js: "javascript",
  kt: "kotlin",
  kts: "kotlin",
  makefile: "make",
  md: "markdown",
  mjs: "javascript",
  mts: "typescript",
  patch: "diff",
  ps: "powershell",
  ps1: "powershell",
  pwsh: "powershell",
  py: "python",
  rb: "ruby",
  rs: "rust",
  sh: "shellscript",
  shell: "shellscript",
  tf: "terraform",
  ts: "typescript",
  yml: "yaml",
  zsh: "shellscript",
};

const VIRTUAL_SHIKI_LANGS_ID = "\0elves-shiki-langs";
const VIRTUAL_SHIKI_THEMES_ID = "\0elves-shiki-themes";
const VIRTUAL_PIERRE_THEMES_ID = "\0elves-pierre-themes";
const VIRTUAL_UNUSED_WASM_ID = "\0elves-unused-wasm-stub";
const VIRTUAL_UNUSED_HIGHLIGHTS_ID = "\0elves-unused-highlights-stub";
const VIRTUAL_UNUSED_PIERRE_THEMES_ID = "\0elves-unused-pierre-themes-stub";
const VIRTUAL_UNUSED_SHIKI_LANG_ID = "\0elves-unused-shiki-lang-stub";
const PRUNED_SHIKI_LANGS = new Set(["cpp", "cpp-macro", "php", "objective-c"]);

function pruneUnusedShikiAndWasmAssets({ workerBundle = false }: { readonly workerBundle?: boolean } = {}): Plugin {
  return {
    name: workerBundle ? "elves-prune-unused-shiki-and-wasm-worker" : "elves-prune-unused-shiki-and-wasm",
    enforce: "pre",
    resolveId(source, importer) {
      if (source === "shiki/langs") return VIRTUAL_SHIKI_LANGS_ID;
      if (source === "shiki/themes") return VIRTUAL_SHIKI_THEMES_ID;
      if (source === "shiki/wasm" || source === "shiki/engine/oniguruma") return VIRTUAL_UNUSED_WASM_ID;
      if (source === "@pierre/theming/themes") return VIRTUAL_PIERRE_THEMES_ID;
      if (source === "@pierre/highlights/themes/loader" || source === "@pierre/highlights") return VIRTUAL_UNUSED_PIERRE_THEMES_ID;
      if (source.startsWith("@shikijs/themes/")) {
        const themeId = source.slice("@shikijs/themes/".length);
        if (!KEPT_SHIKI_THEMES.has(themeId)) return VIRTUAL_UNUSED_PIERRE_THEMES_ID;
      }
      // 同步拦截 @shikijs/langs 内部语言包（如 ruby.mjs）对用户明确裁剪语言（cpp/php/objective-c）的嵌套静态导入，避免 789 KB cpp 语法被内联回保留语言 chunk。
      if (source.startsWith("@shikijs/langs/")) {
        const langId = source.slice("@shikijs/langs/".length).replace(/\.m?js$/, "");
        if (PRUNED_SHIKI_LANGS.has(langId)) return VIRTUAL_UNUSED_SHIKI_LANG_ID;
      }
      if (importer && importer.replaceAll("\\", "/").includes("/@shikijs/langs/") && source.startsWith("./")) {
        const langId = source.slice(2).replace(/\.m?js$/, "");
        if (PRUNED_SHIKI_LANGS.has(langId)) return VIRTUAL_UNUSED_SHIKI_LANG_ID;
      }
      if (
        importer &&
        importer.replaceAll("\\", "/").includes("/@pierre/diffs/") &&
        (source === "./backends/highlights.js" || source.endsWith("/backends/highlights.js") || source.includes("/highlights-"))
      ) {
        return VIRTUAL_UNUSED_HIGHLIGHTS_ID;
      }
      return null;
    },
    load(id) {
      if (id === VIRTUAL_SHIKI_LANGS_ID) {
        const baseEntries = KEPT_SHIKI_LANGS.map(lang => `  ${JSON.stringify(lang)}: () => import(${JSON.stringify(`@shikijs/langs/${lang}`)}),`).join("\n");
        const aliasEntries = Object.entries(KEPT_SHIKI_LANG_ALIASES)
          .map(([alias, target]) => `  ${JSON.stringify(alias)}: bundledLanguagesBase[${JSON.stringify(target)}],`)
          .join("\n");
        return [
          `export const bundledLanguagesBase = {\n${baseEntries}\n};`,
          `export const bundledLanguagesAlias = {\n${aliasEntries}\n};`,
          `export const bundledLanguages = { ...bundledLanguagesBase, ...bundledLanguagesAlias };`,
          `export const bundledLanguagesInfo = Object.keys(bundledLanguagesBase).map(id => ({ id, name: id, import: bundledLanguagesBase[id] }));`,
        ].join("\n");
      }
      if (id === VIRTUAL_SHIKI_THEMES_ID) {
        const themeEntries = [...KEPT_SHIKI_THEMES]
          .map(theme => `  ${JSON.stringify(theme)}: () => import(${JSON.stringify(`@shikijs/themes/${theme}`)}),`)
          .join("\n");
        return [
          `export const bundledThemes = {\n${themeEntries}\n};`,
          `export const bundledThemesInfo = Object.keys(bundledThemes).map(id => ({ id, displayName: id, type: id.includes("light") ? "light" : "dark", import: bundledThemes[id] }));`,
        ].join("\n");
      }
      if (id === VIRTUAL_PIERRE_THEMES_ID) {
        const descriptors = [...KEPT_SHIKI_THEMES]
          .map(
            theme =>
              `  { name: ${JSON.stringify(theme)}, colorScheme: ${JSON.stringify(theme.includes("light") ? "light" : "dark")}, collection: "shiki", load: () => import(${JSON.stringify(`@shikijs/themes/${theme}`)}) },`,
          )
          .join("\n");
        return [
          `const descriptors = [\n${descriptors}\n];`,
          `const byName = new Map(descriptors.map(d => [d.name, d]));`,
          `export const themes = {`,
          `  getTheme: name => byName.get(name),`,
          `  hasTheme: name => byName.has(name),`,
          `  getThemes: () => descriptors,`,
          `  getThemeNames: () => descriptors.map(d => d.name),`,
          `};`,
          `export const shikiThemes = themes;`,
          `export const pierreThemes = themes;`,
          `export default { themes };`,
        ].join("\n");
      }
      if (id === VIRTUAL_UNUSED_WASM_ID) {
        return `export default null; export function createOnigurumaEngine() { throw new Error("WASM engine disabled under CSP script-src 'self'"); }`;
      }
      if (id === VIRTUAL_UNUSED_HIGHLIGHTS_ID) {
        return `export class HighlightsHighlighter { constructor() { throw new Error("highlights WASM backend disabled under CSP script-src 'self'"); } }`;
      }
      if (id === VIRTUAL_UNUSED_PIERRE_THEMES_ID) {
        return `export default {}; export const themes = { getTheme: () => undefined, hasTheme: () => false, getThemes: () => [], getThemeNames: () => [] }; export const bundledThemes = {}; export const bundledLanguages = {}; export const bundledLanguagesBase = {}; export const bundledLanguagesAlias = {}; export const bundledLanguagesInfo = []; export class LiveTokenizer {} export const codeToTokens = () => []; export const isSupportedLanguage = () => false; export const registerLanguages = () => {};`;
      }
      if (id === VIRTUAL_UNUSED_SHIKI_LANG_ID) {
        return `export default [];`;
      }
      return null;
    },
  };
}

export default defineConfig({
  base: "/app/",
  plugins: [
    externalizeHostRuntimeModules(),
    pruneUnusedShikiAndWasmAssets(),
    react(),
    babel({
      presets: [reactCompilerPreset()],
      exclude: /[\\/]node_modules[\\/]/,
    }),
    tailwindcss(),
  ],
  resolve: {
    alias: [
      { find: "@", replacement: resolve(WORKSPACE_ROOT, "./src") },
      { find: /^@elves\/ui\/styles\/(.*)$/, replacement: `${resolve(UI_PACKAGE_SRC, "styles")}/$1` },
      { find: /^@elves\/ui\/lib\/(.*)$/, replacement: `${resolve(UI_PACKAGE_SRC, "lib")}/$1` },
      { find: "@elves/ui", replacement: resolve(UI_PACKAGE_SRC, "index.ts") },
    ],
  },
  worker: {
    format: "es",
    plugins: () => [pruneUnusedShikiAndWasmAssets({ workerBundle: true })],
  },
  build: {
    outDir: "../../assets/harness/app",
    emptyOutDir: true,
    // 关闭构建期 manifest.json，避免非运行时元数据污染 assets/harness/app 与 /app-resources.json。
    manifest: false,
    cssCodeSplit: false,
    modulePreload: false,
    rolldownOptions: {
      // 将官方 @pierre/diffs/worker/worker.js 纳入主构建同一 Rolldown 模块图，
      // 使主线程 Markdown Shiki 与 Worker Diff Shiki 100% 共享同一份按需语言/主题 chunks，彻底消除双份 3 MiB 冗余并恢复 Worker 词法高亮。
      input: {
        "workspace-islands": resolve(WORKSPACE_ROOT, "src/islands/entry.ts"),
        "pierre-diff-worker": PIERRE_DIFF_WORKER_ENTRY,
        "document-worker": resolve(WORKSPACE_ROOT, "src/workers/document/document.worker.ts"),
        "image-worker": resolve(WORKSPACE_ROOT, "src/workers/image/image.worker.ts"),
        "highlight-worker": resolve(WORKSPACE_ROOT, "src/workers/highlight/highlight.worker.ts"),
      },
      // 保留入口 ESM 命名导出（mountIsland / registerIsland / getRegisteredIslandIds / workspaceStores），供 Vanilla 宿主按需 import
      preserveEntrySignatures: "exports-only",
      output: {
        format: "es",
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js",
        codeSplitting: {
          groups: [
            // 文档线程不得因编辑器也使用 Markdown 而连带加载 React、媒体和输入区组件。
            { name: "markdown-core", test: /[\\/]markdown[\\/]markdownRenderer\.ts$/, priority: 35 },
            { name: "highlight-core", test: /[\\/]highlight[\\/]sharedHighlighter\.ts$/, priority: 34 },
            { name: "vendor-react", test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/, priority: 30 },
            { name: "vendor-baseui", test: /[\\/]node_modules[\\/](?:@base-ui|@floating-ui)[\\/]/, priority: 20 },
            { name: "workspace-media", test: /[\\/]workspace[\\/]media[\\/]/, priority: 18 },
            {
              name: "composer-dock",
              test: /[\\/]workspace[\\/]conversation[\\/](?:ApprovalDock|QuestionDeck|ElicitationForm|QueueSection|ComposerAuxBars|ComposerFooterBar|composerFooterHelpers)/,
              priority: 15,
            },
            { name: "vendor-virtual", test: /[\\/]node_modules[\\/](?:@tanstack|zustand)[\\/]/, priority: 10 },
          ],
        },
        assetFileNames: assetInfo => {
          const isCss = assetInfo.names?.some(name => name.endsWith(".css"));
          return isCss ? "workspace-islands.css" : "assets/[name]-[hash][extname]";
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 1421,
    strictPort: true,
    fs: {
      allow: [resolve(WORKSPACE_ROOT, "../..")],
    },
  },
});
