import babel from "@rolldown/plugin-babel";
import tailwindcss from "@tailwindcss/vite";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "oxc-parser";
import { defineConfig, type Plugin } from "vite";

const WORKSPACE_ROOT = import.meta.dirname;
const UI_PACKAGE_SRC = resolve(WORKSPACE_ROOT, "../../packages/elves-ui/src");
const HARNESS_ASSET_ROOT = resolve(WORKSPACE_ROOT, "../../assets/harness");
const PIERRE_DIFF_WORKER_ENTRY = fileURLToPath(import.meta.resolve("@pierre/diffs/worker/worker.js"));

const HOST_RUNTIME_EXTERNAL_PREFIX = "@elves-host-runtime/";
const HOST_RUNTIME_EXCLUDED_TOP_DIRS = new Set(["app", "management", "vendor"]);

// 宿主共享 ESM 模块统一外部化（OPT-054）：
// 所有落入 assets/harness/ 且首层目录不属于 app / management / vendor 的 .js 模块均由服务端直出，
// 生产构建必须统一保留指向 assets/harness/<rel> 的外部相对引用，严禁打包出第二份副本，
// 避免双份 channels.js / diagnostics.js / core/request-scheduler.js 单例分裂及挤占 8 MiB 内嵌预算。
const PURE_BARREL_ENTRY_PATHS = [
  resolve(UI_PACKAGE_SRC, "index.ts"),
  resolve(UI_PACKAGE_SRC, "components/index.ts"),
  resolve(WORKSPACE_ROOT, "src/workspace/conversation/index.ts"),
  resolve(WORKSPACE_ROOT, "src/workspace/reader/index.ts"),
  resolve(WORKSPACE_ROOT, "src/engines/markdown/index.ts"),
  resolve(WORKSPACE_ROOT, "src/engines/diff/index.ts"),
];

function canonicalFsKey(absPath: string): string {
  const normalized = resolve(absPath).replaceAll("\\", "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function resolveWorkspaceOrUiTsFile(fromFile: string, specifier: string): string | null {
  let base: string;
  if (specifier === "@elves/ui") {
    base = resolve(UI_PACKAGE_SRC, "index.ts");
  } else if (specifier.startsWith("@elves/ui/lib/")) {
    base = resolve(UI_PACKAGE_SRC, "lib", specifier.slice("@elves/ui/lib/".length));
  } else if (specifier.startsWith("@/")) {
    base = resolve(WORKSPACE_ROOT, "src", specifier.slice(2));
  } else if (specifier.startsWith("./") || specifier.startsWith("../")) {
    base = resolve(dirname(fromFile), specifier);
  } else {
    return null;
  }
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, resolve(base, "index.ts"), resolve(base, "index.tsx")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

interface FlattenedExportTarget {
  readonly targetFile: string;
  readonly exportedName: string;
}

// 生产构建期按 AST 将纯重导出 barrel（零顶层副作用）的具名值导入直连到真实定义文件：
// 防止 Rolldown codeSplitting 沿 barrel 静态边把未消费的兄弟重导出（如 DateTimePicker、ApprovalDock、PromptComposer）
// 拖入 workspace-islands.js 首屏静态闭包或 /file-preview.html 独立预览页分包（OPT-054）。
function flattenPureBarrelImports(): Plugin {
  const barrelMaps = new Map<string, Map<string, FlattenedExportTarget>>();
  const moduleExportMaps = new Map<string, Map<string, FlattenedExportTarget>>();

  const isPureReExportStmt = (stmt: { readonly type: string; readonly declaration?: unknown; readonly source?: unknown }): boolean =>
    (stmt.type === "ExportNamedDeclaration" && !stmt.declaration && Boolean(stmt.source)) || stmt.type === "ExportAllDeclaration";

  const collectExportsOfModule = (moduleFile: string, visiting: Set<string>): Map<string, FlattenedExportTarget> | null => {
    const key = canonicalFsKey(moduleFile);
    if (moduleExportMaps.has(key)) return moduleExportMaps.get(key) ?? null;
    if (visiting.has(key) || !existsSync(moduleFile)) return new Map();
    visiting.add(key);

    try {
      const code = readFileSync(moduleFile, "utf8");
      const parsed = parseSync(moduleFile, code, { sourceType: "module", lang: moduleFile.endsWith(".tsx") ? "tsx" : "ts" });
      if (parsed.errors.length > 0) return null;
      const isPureBarrel = parsed.program.body.every(stmt => isPureReExportStmt(stmt as { type: string; declaration?: unknown; source?: unknown }));
      const map = new Map<string, FlattenedExportTarget>();
      const normModuleFile = moduleFile.replaceAll("\\", "/");

      for (const exp of parsed.module.staticExports) {
        for (const entry of exp.entries) {
          if (entry.isType) continue;
          if (entry.importName.kind === "AllButDefault" && entry.moduleRequest?.value) {
            const target = resolveWorkspaceOrUiTsFile(moduleFile, entry.moduleRequest.value);
            if (!target) continue;
            const nested = collectExportsOfModule(target, visiting);
            if (!nested) continue;
            for (const [k, v] of nested.entries()) {
              if (!map.has(k)) map.set(k, v);
            }
            continue;
          }
          if (entry.exportName.kind !== "Name" || !entry.exportName.name) continue;
          if (isPureBarrel && entry.moduleRequest?.value && entry.importName.kind === "Name" && entry.importName.name) {
            const target = resolveWorkspaceOrUiTsFile(moduleFile, entry.moduleRequest.value);
            if (!target) continue;
            const nested = PURE_BARREL_ENTRY_PATHS.some(p => canonicalFsKey(p) === canonicalFsKey(target))
              ? buildBarrelMap(target, visiting)
              : null;
            const resolvedTarget = nested?.get(entry.importName.name);
            map.set(
              entry.exportName.name,
              resolvedTarget ?? { targetFile: target.replaceAll("\\", "/"), exportedName: entry.importName.name },
            );
          } else {
            map.set(entry.exportName.name, { targetFile: normModuleFile, exportedName: entry.exportName.name });
          }
        }
      }
      moduleExportMaps.set(key, map);
      return map;
    } finally {
      visiting.delete(key);
    }
  };

  const buildBarrelMap = (barrelFile: string, visiting = new Set<string>()): Map<string, FlattenedExportTarget> | null => {
    const key = canonicalFsKey(barrelFile);
    if (barrelMaps.has(key)) return barrelMaps.get(key) ?? null;
    if (!existsSync(barrelFile)) return null;
    const code = readFileSync(barrelFile, "utf8");
    const parsed = parseSync(barrelFile, code, { sourceType: "module", lang: "ts" });
    if (parsed.errors.length > 0) return null;
    // 安全守卫：仅处理 100% 纯 from 重导出文件（排除带本地声明/初始化器的 export const），若存在任意非纯重导出语句立即放弃展开以保留副作用。
    const hasNonExportStmt = parsed.program.body.some(stmt => !isPureReExportStmt(stmt as { type: string; declaration?: unknown; source?: unknown }));
    if (hasNonExportStmt) return null;
    const map = collectExportsOfModule(barrelFile, visiting);
    if (map) barrelMaps.set(key, map);
    return map;
  };

  return {
    name: "elves-flatten-pure-barrel-imports",
    apply: "build",
    enforce: "pre",
    buildStart() {
      barrelMaps.clear();
      moduleExportMaps.clear();
      for (const barrelPath of PURE_BARREL_ENTRY_PATHS) {
        buildBarrelMap(barrelPath);
      }
    },
    transform(code, id) {
      const cleanId = id.split(/[?#]/)[0] ?? "";
      if (!cleanId.endsWith(".ts") && !cleanId.endsWith(".tsx")) return null;
      const normId = cleanId.replaceAll("\\", "/");
      if (normId.includes("/node_modules/") || barrelMaps.has(canonicalFsKey(cleanId))) return null;
      if (!normId.includes("/apps/elves-workspace/src/") && !normId.includes("/packages/elves-ui/src/")) return null;

      const parsed = parseSync(cleanId, code, { sourceType: "module", lang: cleanId.endsWith(".tsx") ? "tsx" : "ts" });
      if (parsed.errors.length > 0 || parsed.module.staticImports.length === 0) return null;

      const replacements: Array<{ start: number; end: number; text: string }> = [];
      for (const imp of parsed.module.staticImports) {
        const spec = imp.moduleRequest?.value;
        if (!spec || imp.entries.length === 0) continue;
        const resolved = resolveWorkspaceOrUiTsFile(cleanId, spec);
        if (!resolved) continue;
        const bmap = barrelMaps.get(canonicalFsKey(resolved));
        if (!bmap) continue;

        const valueEntries = imp.entries.filter(e => !e.isType);
        if (valueEntries.length === 0) continue;
        if (valueEntries.some(e => e.importName.kind !== "Name" || !e.importName.name || !bmap.has(e.importName.name))) {
          continue;
        }

        const grouped = new Map<string, string[]>();
        for (const entry of valueEntries) {
          const target = bmap.get(entry.importName.name!)!;
          const local = entry.localName.value;
          const clause = target.exportedName === local ? local : `${target.exportedName} as ${local}`;
          const list = grouped.get(target.targetFile) ?? [];
          list.push(clause);
          grouped.set(target.targetFile, list);
        }

        const lines: string[] = [];
        const typeEntries = imp.entries.filter(e => e.isType && e.importName.kind === "Name" && e.importName.name);
        if (typeEntries.length > 0) {
          const typeClauses = typeEntries.map(e => (e.importName.name === e.localName.value ? e.localName.value : `${e.importName.name} as ${e.localName.value}`));
          lines.push(`import type { ${typeClauses.join(", ")} } from ${JSON.stringify(spec)};`);
        }
        for (const [targetFile, clauses] of grouped.entries()) {
          lines.push(`import { ${clauses.join(", ")} } from ${JSON.stringify(targetFile)};`);
        }
        replacements.push({ start: imp.start, end: imp.end, text: lines.join("\n") });
      }

      if (replacements.length === 0) return null;
      replacements.sort((a, b) => b.start - a.start);
      let nextCode = code;
      for (const rep of replacements) {
        nextCode = `${nextCode.slice(0, rep.start)}${rep.text}${nextCode.slice(rep.end)}`;
      }
      return { code: nextCode, map: null };
    },
  };
}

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
      const resolvedPath = resolve(dirname(cleanImporter), cleanSource);
      const relPathFromHarnessRoot = relative(HARNESS_ASSET_ROOT, resolvedPath).replaceAll("\\", "/");
      if (
        !relPathFromHarnessRoot ||
        relPathFromHarnessRoot === ".." ||
        relPathFromHarnessRoot.startsWith("../") ||
        isAbsolute(relPathFromHarnessRoot) ||
        !relPathFromHarnessRoot.endsWith(".js")
      ) {
        return null;
      }
      const topDir = relPathFromHarnessRoot.includes("/") ? (relPathFromHarnessRoot.split("/")[0] ?? "") : "";
      if (HOST_RUNTIME_EXCLUDED_TOP_DIRS.has(topDir.toLowerCase())) return null;
      return { id: `${HOST_RUNTIME_EXTERNAL_PREFIX}${relPathFromHarnessRoot}`, external: true };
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
const SHIKI_JSON_PARSE_CALL_RE = /JSON\.parse\(("(?:\\.|[^"\\])*")\)/g;
function collectMemoCacheSentinelCallRanges(root: unknown): Array<{ readonly start: number; readonly end: number }> {
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) stack.push(node[i]);
      continue;
    }
    const rec = node as Record<string, unknown>;
    if (rec.type === "CallExpression" && typeof rec.start === "number" && typeof rec.end === "number") {
      const callee = rec.callee as Record<string, unknown> | undefined;
      const args = Array.isArray(rec.arguments) ? (rec.arguments as Array<Record<string, unknown>>) : [];
      const arg0 = args[0];
      const isSymbolFor =
        callee?.type === "MemberExpression" &&
        callee.computed === false &&
        (callee.object as Record<string, unknown> | undefined)?.type === "Identifier" &&
        (callee.object as Record<string, unknown> | undefined)?.name === "Symbol" &&
        (callee.property as Record<string, unknown> | undefined)?.type === "Identifier" &&
        (callee.property as Record<string, unknown> | undefined)?.name === "for";
      const isSentinelLiteral =
        args.length === 1 &&
        ((arg0?.type === "Literal" && arg0.value === "react.memo_cache_sentinel") ||
          (arg0?.type === "TemplateLiteral" &&
            Array.isArray(arg0.expressions) &&
            arg0.expressions.length === 0 &&
            Array.isArray(arg0.quasis) &&
            arg0.quasis.length === 1 &&
            ((arg0.quasis[0] as Record<string, unknown>)?.value as Record<string, unknown> | undefined)?.cooked === "react.memo_cache_sentinel"));
      if (isSymbolFor && isSentinelLiteral) {
        ranges.push({ start: rec.start, end: rec.end });
        continue;
      }
    }
    for (const val of Object.values(rec)) {
      if (val && typeof val === "object") stack.push(val);
    }
  }
  return ranges;
}

// 经 oxc-parser AST 精确将单个生产 chunk 内重复的 Symbol.for("react.memo_cache_sentinel") 调用提升为顶层常量（跳过指令序言与字符串字面量）：
// Symbol.for 按 ECMAScript 规范全局幂等返回同一 Symbol，零语义变化且消除重复全局符号表查找，无损释放 ~16 KiB 产物空间（UI-050）。
function hoistReactMemoCacheSentinel(): Plugin {
  return {
    name: "elves-hoist-react-memo-cache-sentinel",
    apply: "build",
    renderChunk(code, chunk) {
      if (!chunk.fileName.endsWith(".js") || !code.includes("react.memo_cache_sentinel")) return null;
      const parsed = parseSync(chunk.fileName, code, { sourceType: "module", lang: "js" });
      if (parsed.errors.length > 0) return null;
      const ranges = collectMemoCacheSentinelCallRanges(parsed.program);
      if (ranges.length < 3) return null;
      const id = ["__eS", "__eM", "__elvesMemoSentinel"].find(name => !code.includes(name));
      if (!id) return null;
      let insertAt = 0;
      for (const stmt of parsed.program.body) {
        const isDirective = stmt.type === "ExpressionStatement" && typeof (stmt as unknown as { readonly directive?: unknown }).directive === "string";
        if (stmt.type === "ImportDeclaration" || isDirective) insertAt = stmt.end;
        else break;
      }
      ranges.sort((a, b) => b.start - a.start);
      let rewritten = code;
      for (const range of ranges) {
        if (range.start < insertAt) continue;
        rewritten = `${rewritten.slice(0, range.start)}${id}${rewritten.slice(range.end)}`;
      }
      const head = rewritten.slice(0, insertAt);
      const sep = insertAt > 0 && !head.endsWith(";") ? ";" : "";
      const decl = `${sep}var ${id}=Symbol.for("react.memo_cache_sentinel");`;
      const nextCode = `${head}${decl}${rewritten.slice(insertAt)}`;
      const verify = parseSync(chunk.fileName, nextCode, { sourceType: "module", lang: "js" });
      return verify.errors.length === 0 ? { code: nextCode, map: null } : null;
    },
  };
}

// 将 @shikijs/langs 与 @shikijs/themes 中 JSON.parse("...") 转为语义完全等价的紧凑 JS 字面量：
// - 消除正则反斜杠双重转义（\\\\ -> \\）与对象键多余引号，在零删减语言/主题的前提下释放 ~210 KB 产物空间（OPT-054）；
// - 权衡实测（2026-12-30）：全部 50 语言 + 4 主题 deepStrictEqual 与 Object.isFrozen 100% 一致，堆内存降 20%～45%、gzip 略降；
//   代价是首次按需懒加载单语言包时冷解析耗时从 ~1.5ms 增至 ~3.0ms（每语言仅触发一次），未来若预算大幅宽松可评估回退。
function serializeJsonValueAsCompactJs(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  }
  if (Array.isArray(value)) {
    return `[${value.map(serializeJsonValueAsCompactJs).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  return `{${entries
    .map(([key, item]) => {
      if (key === "__proto__") {
        return `["__proto__"]:${serializeJsonValueAsCompactJs(item)}`;
      }
      const keyCode = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
      return `${keyCode}:${serializeJsonValueAsCompactJs(item)}`;
    })
    .join(",")}}`;
}

function unwrapShikiJsonParseLiterals(code: string): string | null {
  if (!code.includes("JSON.parse(")) return null;
  let changed = false;
  const next = code.replace(SHIKI_JSON_PARSE_CALL_RE, (fullMatch, rawJsonStringLiteral: string) => {
    try {
      const jsonText = JSON.parse(rawJsonStringLiteral);
      if (typeof jsonText !== "string") return fullMatch;
      const parsed = JSON.parse(jsonText);
      const compact = serializeJsonValueAsCompactJs(parsed);
      if (compact.length >= fullMatch.length) return fullMatch;
      changed = true;
      return compact;
    } catch {
      return fullMatch;
    }
  });
  return changed ? next : null;
}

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
    transform(code, id) {
      const cleanId = id.split(/[?#]/)[0]?.replaceAll("\\", "/") ?? "";
      if (!cleanId.includes("/@shikijs/langs/dist/") && !cleanId.includes("/@shikijs/themes/dist/")) {
        return null;
      }
      const unwrapped = unwrapShikiJsonParseLiterals(code);
      return unwrapped ? { code: unwrapped, map: null } : null;
    },
  };
}

export default defineConfig({
  base: "/app/",
  plugins: [
    flattenPureBarrelImports(),
    externalizeHostRuntimeModules(),
    pruneUnusedShikiAndWasmAssets(),
    hoistReactMemoCacheSentinel(),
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
      treeshake: {
        moduleSideEffects: [
          // Toast.tsx 顶层注册剪贴板通知器，必须保留模块副作用。
          { test: /[\\/]packages[\\/]elves-ui[\\/]src[\\/]primitives[\\/]Toast\.tsx$/, sideEffects: true },
          // 经 AST 核实零顶层副作用的组件/纯模型与纯重导出 barrel：允许 Rolldown 精确跳过未消费的重导出目标，
          // 彻底切断 workspace-islands.js 经 stores/index.ts / @elves/ui 拖入 markdown / DateTimePicker，
          // 以及 /file-preview.html 经 useWorkspaceRuntime -> conversation/index.ts 误拉 composer-dock 编辑器包（OPT-054）。
          {
            test: /[\\/](?:packages[\\/]elves-ui[\\/]src[\\/].*\.tsx?$|apps[\\/]elves-workspace[\\/]src[\\/](?:stores|workspace[\\/]conversation)[\\/].*\.tsx?$|apps[\\/]elves-workspace[\\/]src[\\/](?:engines[\\/](?:markdown|diff)|workspace[\\/]reader)[\\/]index\.ts$)/,
            sideEffects: false,
          },
        ],
      },
      output: {
        format: "es",
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js",
        codeSplitting: {
          groups: [
            // 动态 import() 预加载辅助模块独立拆出，避免被 highlight-core 递归吸收拖累 workspace-islands.js 首屏闭包（OPT-054）。
            { name: "vite-preload", test: /\0vite\/preload-helper\.js$/, priority: 45 },
            { name: "vendor-react", test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/, priority: 40 },
            // 首屏入口仅依赖 Tooltip/Popover 与 zustand，将按需加载的 Dialog/Select/Menu 及 @tanstack 虚拟滚动拆出首屏闭包（OPT-054）。
            { name: "vendor-baseui-core", tags: ["$initial"], test: /[\\/]node_modules[\\/](?:@base-ui|@floating-ui)[\\/]/, priority: 39 },
            { name: "vendor-baseui", test: /[\\/]node_modules[\\/](?:@base-ui|@floating-ui)[\\/]/, priority: 38 },
            { name: "vendor-zustand", test: /[\\/]node_modules[\\/]zustand[\\/]/, priority: 37 },
            { name: "vendor-virtual", test: /[\\/]node_modules[\\/]@tanstack[\\/]/, priority: 36 },
            // 文档线程不得因编辑器也使用 Markdown 而连带加载 React、媒体和输入区组件。
            { name: "markdown-core", test: /[\\/]markdown[\\/]markdownRenderer\.ts$/, priority: 35 },
            { name: "highlight-core", test: /[\\/]highlight[\\/]sharedHighlighter\.ts$/, priority: 34 },
            // 仅归集 workspace-islands.js 首屏静态可达的共享核心模块（$initial，排除入口与 Worker 专属包），
            // 避免后续业务分包（workspace-media / composer-dock）递归吸走首屏 Store 或 @elves/ui 原语，且全图保持无环单向依赖（OPT-054）。
            {
              name: "workspace-core",
              tags: ["$initial"],
              test(id) {
                const norm = id.replaceAll("\\", "/");
                return (
                  !norm.includes("/src/islands/") &&
                  !norm.includes("/@pierre/") &&
                  !norm.includes("/workers/document/") &&
                  !norm.includes("/workers/highlight/") &&
                  !norm.includes("/workers/image/")
                );
              },
              priority: 32,
            },
            // 其余按需加载的 @elves/ui 控件（PopoverMenu / Select / Dialog / Input / DateTimePicker 等）独立置于业务分包之上，
            // 防止 composer-dock 吸走通用 UI 控件导致 /file-preview.html、SmokeProbeIsland 或设置页连带加载编辑器分包（OPT-054）。
            {
              name: "elves-ui-shared",
              test: /[\\/]packages[\\/]elves-ui[\\/]src[\\/]|[\\/]node_modules[\\/]tailwind-merge[\\/]/,
              priority: 28,
            },
            { name: "workspace-media", test: /[\\/]workspace[\\/]media[\\/]/, priority: 24 },
            // 独立文件预览页与主工作区共用的 Markdown/阅读器/运行时共享层置于 composer-dock 之上，
            // 命名为 reader-shared 以保持 reader-*.js 前缀契约兼容既有生产冒烟测试（workspace-side-session-prod-smoke.test.mjs），
            // 同时确保 /file-preview.html 零加载 composer-dock-*.js 且全图保持无环单向依赖（OPT-054）。
            {
              name: "reader-shared",
              test: /[\\/](?:engines[\\/]markdown|workspace[\\/]runtime[\\/](?:useWorkspaceRuntime|readerController|runtimeTransport)|workspace[\\/]conversation[\\/](?:composerFileMentions|composerModelHelpers|conversationCoreModel|QuoteSelectionToolbar|StaticUserQuotesBar|SubagentAvatarIcon|quoteOverflowObserver))/,
              priority: 20,
            },
            {
              name: "composer-dock",
              test: /[\\/]workspace[\\/]conversation[\\/](?:ApprovalDock|QuestionDeck|ElicitationForm|QueueSection|ComposerAuxBars|ComposerFooterBar|composerFooterHelpers)/,
              priority: 15,
            },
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
