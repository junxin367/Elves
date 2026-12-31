// 共享 Shiki（4.6.1）代码高亮实例与按行增量词法状态续接引擎（零 WASM、按需动态 import()）。
// 用户要求：对齐线上效果；代码语法高亮只用 shiki，不自己实现分词器或高亮器；
// 实测确认 @pierre/diffs@1.7.3 导出的 getSharedHighlighter 返回的 DiffsHighlighter 公开 API 未提供
// getLastGrammarState 且 CodeToTokensOptions / TokensResult 未声明 grammarState（ShikiHighlighter.raw 为私有成员），
// 因此按第 3.2 节第 4a 条使用 shiki@4.6.1 的 createHighlighterCore + createJavaScriptRegexEngine 建立共享实例，
// 供 Markdown（A 组）与后续 Diff（B 组）共同复用；语言语法与主题均按需动态 import()，无代码块首屏零下载。

import { type GrammarState, type HighlighterCore, type LanguageInput, type ThemeInput, createHighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import { bundledLanguages } from "shiki/langs";
import { bundledThemes } from "shiki/themes";
import { ELVES_SHIKI_DARK_THEME, ELVES_SHIKI_LIGHT_THEME, ELVES_SHIKI_THEMES, ensureHighlightAdoptedStyleSheet, shikiTokenToClassName } from "./themePalette";

export interface ShikiClassToken {
  readonly text: string;
  readonly className: string;
}

export interface ShikiTokenizedLine {
  readonly raw: string;
  readonly tokens: readonly ShikiClassToken[];
  readonly stateOut: GrammarState | undefined;
}

export interface ShikiCodeHighlightState {
  readonly lang: string;
  readonly lines: readonly ShikiTokenizedLine[];
  readonly highlightedCount: number;
  readonly complete: boolean;
  readonly totalProcessedLines: number;
}

export interface IncrementalShikiHighlightOptions {
  readonly budgetMs?: number;
  readonly now?: () => number;
  readonly knownUnchangedPrefixLines?: number;
}

export interface ShikiHighlightCacheBridge {
  readonly peek: (cacheKey: string) => ShikiCodeHighlightState | null;
  readonly store: (cacheKey: string, state: ShikiCodeHighlightState) => void;
  readonly clear: () => void;
  readonly tokenizeOffThread?: (
    lines: readonly string[],
    lang: string,
    target: { readonly scopeKey: string; readonly targetId: string; readonly revision: string },
    signal: AbortSignal,
  ) => Promise<ShikiCodeHighlightState | null>;
}

let shikiHighlightCacheBridge: ShikiHighlightCacheBridge | null = null;
let shikiHighlightCacheWarmupPromise: Promise<void> | null = null;

function isDedicatedWorkerThread(): boolean {
  const g = globalThis as { readonly WorkerGlobalScope?: unknown };
  return (
    typeof g.WorkerGlobalScope === "function" && typeof self !== "undefined" && self instanceof (g.WorkerGlobalScope as new (...args: unknown[]) => unknown)
  );
}

export function registerShikiHighlightCacheBridge(bridge: ShikiHighlightCacheBridge): void {
  shikiHighlightCacheBridge = bridge;
}

function ensureShikiHighlightCacheBridgeAsync(): Promise<void> | null {
  if (shikiHighlightCacheBridge || isDedicatedWorkerThread()) return null;
  if (!shikiHighlightCacheWarmupPromise) {
    shikiHighlightCacheWarmupPromise = import("./shikiHighlightCache")
      .then(() => undefined)
      .catch(() => {
        shikiHighlightCacheWarmupPromise = null;
      });
  }
  return shikiHighlightCacheWarmupPromise;
}

// 明确排除纯文本与 Mermaid（Mermaid 块仍由 markdownRenderer.ts::renderDiagram 按需渲染图表，不走 Shiki 着色）。
const NON_HIGHLIGHT_LANGUAGES = new Set(["", "plain", "plaintext", "text", "txt", "mermaid", "none", "nohighlight"]);

const LANGUAGE_NORMALIZE_MAP: Readonly<Record<string, string>> = Object.freeze({
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  py: "python",
  rb: "ruby",
  rs: "rust",
  sh: "shellscript",
  bash: "shellscript",
  zsh: "shellscript",
  shell: "shellscript",
  yml: "yaml",
  md: "markdown",
  "c++": "cpp",
  "c#": "csharp",
  cs: "csharp",
  ps1: "powershell",
  pwsh: "powershell",
  dockerfile: "docker",
  objc: "objective-c",
  "obj-c": "objective-c",
  kt: "kotlin",
});

const FILENAME_TO_SHIKI_LANG: Readonly<Record<string, string>> = Object.freeze({
  "cargo.lock": "toml",
  "poetry.lock": "toml",
  "uv.lock": "toml",
  "pdm.lock": "toml",
  pipfile: "toml",
  "pipfile.lock": "json",
  "composer.lock": "json",
  "flake.lock": "json",
  "yarn.lock": "yaml",
  dockerfile: "docker",
  containerfile: "docker",
  makefile: "make",
  gnumakefile: "make",
  justfile: "make",
  "cmakelists.txt": "cmake",
  gemfile: "ruby",
  rakefile: "ruby",
  podfile: "ruby",
  vagrantfile: "ruby",
  jenkinsfile: "groovy",
  ".gitignore": "ini",
  ".gitattributes": "ini",
  ".gitmodules": "ini",
  ".editorconfig": "ini",
  ".dockerignore": "ini",
  ".npmignore": "ini",
  ".npmrc": "ini",
  ".env": "dotenv",
});

const EXTENSION_TO_SHIKI_LANG: Readonly<Record<string, string>> = Object.freeze({
  rs: "rust",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  json: "json",
  jsonc: "jsonc",
  json5: "json5",
  jsonl: "jsonl",
  ndjson: "jsonl",
  toml: "toml",
  yaml: "yaml",
  yml: "yaml",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  config: "ini",
  properties: "properties",
  env: "dotenv",
  md: "markdown",
  markdown: "markdown",
  mdx: "mdx",
  html: "html",
  htm: "html",
  xhtml: "html",
  css: "css",
  scss: "scss",
  sass: "sass",
  less: "less",
  xml: "xml",
  svg: "xml",
  plist: "xml",
  csproj: "xml",
  xaml: "xml",
  py: "python",
  pyi: "python",
  pyw: "python",
  sh: "shellscript",
  bash: "shellscript",
  zsh: "shellscript",
  ksh: "shellscript",
  fish: "shellscript",
  ps1: "powershell",
  psm1: "powershell",
  psd1: "powershell",
  bat: "bat",
  cmd: "bat",
  go: "go",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  scala: "scala",
  sc: "scala",
  groovy: "groovy",
  gradle: "groovy",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  cs: "csharp",
  m: "objective-c",
  mm: "objective-c",
  swift: "swift",
  rb: "ruby",
  php: "php",
  lua: "lua",
  pl: "perl",
  pm: "perl",
  r: "r",
  dart: "dart",
  zig: "zig",
  sql: "sql",
  graphql: "graphql",
  gql: "graphql",
  proto: "proto",
  prisma: "prisma",
  vue: "vue",
  svelte: "svelte",
  astro: "astro",
  diff: "diff",
  patch: "diff",
  tf: "terraform",
  tfvars: "terraform",
  hcl: "hcl",
  ex: "elixir",
  exs: "elixir",
  erl: "erlang",
  hrl: "erlang",
  hs: "haskell",
  ml: "ocaml",
  mli: "ocaml",
  clj: "clojure",
  cljs: "clojure",
  cljc: "clojure",
  sol: "solidity",
  glsl: "glsl",
  wgsl: "wgsl",
  tex: "latex",
  rst: "rst",
  cmake: "cmake",
  nginx: "nginx",
});

// 按 v0.1.3 基线还原（UIP-0332）：纯文本与日志文件不强行着色，避免误染色或超大日志开销。
const NON_HIGHLIGHT_FILE_EXTENSIONS = new Set(["txt", "text", "plain", "log", "out", "csv", "tsv"]);

const bundledLanguageMap = bundledLanguages as Readonly<Record<string, () => Promise<{ default: LanguageInput }>>>;
const bundledThemeMap = bundledThemes as Readonly<Record<string, () => Promise<{ default: ThemeInput }>>>;

let sharedHighlighter: HighlighterCore | null = null;
let sharedHighlighterPromise: Promise<HighlighterCore> | null = null;
let themesLoaded = false;
let themesLoadPromise: Promise<void> | null = null;
const loadedLanguageSet = new Set<string>();
const failedLanguageSet = new Set<string>();
const loadingLanguagePromises = new Map<string, Promise<string | null>>();

function defaultNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

/**
 * 将围栏 info string 语言标识规范化为 Shiki 支持的语言 ID；
 * 未写语言、纯文本标识、mermaid 或 Shiki 不支持的语言一律返回 null（保持纯文本展示）。
 */
export function normalizeShikiLanguage(rawLanguage: string | null | undefined): string | null {
  const token = String(rawLanguage ?? "")
    .trim()
    .split(/\s+/u, 1)[0]
    ?.toLowerCase();
  if (!token || NON_HIGHLIGHT_LANGUAGES.has(token)) return null;
  const mapped = LANGUAGE_NORMALIZE_MAP[token] ?? token;
  if (NON_HIGHLIGHT_LANGUAGES.has(mapped)) return null;
  if (Object.hasOwn(bundledLanguageMap, mapped)) return mapped;
  if (Object.hasOwn(bundledLanguageMap, token)) return token;
  return null;
}

export function isShikiLanguageSupported(rawLanguage: string | null | undefined): boolean {
  return normalizeShikiLanguage(rawLanguage) !== null;
}

/**
 * 按 v0.1.3 基线还原（UIP-0332）：将工作区文件路径（如 Cargo.lock、.cargo/config.toml、src/main.rs）
 * 或显式语言标识解析为现有共享 Shiki 链路支持的语言 ID；纯文本与不受支持类型返回 null。
 */
export function resolveShikiLanguageFromFilePath(filePath: string | null | undefined, explicitLanguage?: string | null): string | null {
  const explicit = normalizeShikiLanguage(explicitLanguage);
  if (explicit) return explicit;
  const raw = String(filePath ?? "").trim();
  if (!raw) return null;
  const baseName = (raw.split(/[\\/]/).filter(Boolean).at(-1) ?? raw).toLowerCase();
  if (!baseName) return null;
  const exact = FILENAME_TO_SHIKI_LANG[baseName];
  if (exact) return normalizeShikiLanguage(exact);
  if (baseName.startsWith("dockerfile.")) return normalizeShikiLanguage("docker");
  if (baseName.startsWith(".env.")) return normalizeShikiLanguage("dotenv");
  const dotIdx = baseName.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === baseName.length - 1) return null;
  const ext = baseName.slice(dotIdx + 1);
  if (NON_HIGHLIGHT_FILE_EXTENSIONS.has(ext)) return null;
  const mapped = EXTENSION_TO_SHIKI_LANG[ext];
  return normalizeShikiLanguage(mapped ?? ext);
}

export function getSharedShikiHighlighterIfReady(): HighlighterCore | null {
  return sharedHighlighter;
}

export function getLoadedShikiLanguages(): readonly string[] {
  return [...loadedLanguageSet];
}

export function isShikiLanguageLoaded(rawLanguage: string | null | undefined): boolean {
  const lang = normalizeShikiLanguage(rawLanguage);
  if (!lang || !sharedHighlighter || !themesLoaded) return false;
  return loadedLanguageSet.has(lang);
}

/**
 * 惰性创建全站共享 Shiki 实例（严格使用 JavaScript 正则引擎，绝不加载 WASM）。
 * 仅在首次遇到受支持语言的代码块时才初始化实例并按需加载主题，保证无代码块会话首屏零语法与主题下载。
 */
export async function getSharedShikiHighlighter(): Promise<HighlighterCore> {
  if (sharedHighlighter) return sharedHighlighter;
  if (!sharedHighlighterPromise) {
    sharedHighlighterPromise = createHighlighterCore({
      themes: [],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    })
      .then(instance => {
        sharedHighlighter = instance;
        return instance;
      })
      .catch(error => {
        sharedHighlighterPromise = null;
        throw error;
      });
  }
  return sharedHighlighterPromise;
}

async function ensureThemesLoaded(highlighter: HighlighterCore): Promise<void> {
  if (themesLoaded) return;
  if (!themesLoadPromise) {
    themesLoadPromise = (async () => {
      const loadLight = bundledThemeMap[ELVES_SHIKI_LIGHT_THEME];
      const loadDark = bundledThemeMap[ELVES_SHIKI_DARK_THEME];
      if (!loadLight || !loadDark) {
        throw new Error(`Missing Shiki theme loader for ${ELVES_SHIKI_LIGHT_THEME} / ${ELVES_SHIKI_DARK_THEME}`);
      }
      const [lightMod, darkMod] = await Promise.all([loadLight(), loadDark()]);
      await highlighter.loadTheme(lightMod.default, darkMod.default);
      themesLoaded = true;
    })().catch(error => {
      themesLoadPromise = null;
      throw error;
    });
  }
  await themesLoadPromise;
}

/**
 * 按需动态 import() 目标语言的 Shiki 语法与共享主题对。
 * 不支持的语言或加载失败时返回 null（不抛异常，视图优雅保持纯文本）。
 */
export async function ensureShikiLanguageLoaded(rawLanguage: string | null | undefined): Promise<string | null> {
  const lang = normalizeShikiLanguage(rawLanguage);
  if (!lang || failedLanguageSet.has(lang)) return null;
  if (sharedHighlighter && themesLoaded && loadedLanguageSet.has(lang)) return lang;

  const inflight = loadingLanguagePromises.get(lang);
  if (inflight) return inflight;

  const task = (async () => {
    try {
      const bridgeWarmup = ensureShikiHighlightCacheBridgeAsync();
      const highlighter = await getSharedShikiHighlighter();
      await ensureThemesLoaded(highlighter);
      if (!loadedLanguageSet.has(lang)) {
        const loader = bundledLanguageMap[lang];
        if (!loader) {
          failedLanguageSet.add(lang);
          return null;
        }
        const mod = await loader();
        await highlighter.loadLanguage(mod.default);
        for (const loaded of highlighter.getLoadedLanguages()) {
          loadedLanguageSet.add(loaded);
        }
        loadedLanguageSet.add(lang);
      }
      if (bridgeWarmup) await bridgeWarmup;
      return lang;
    } catch {
      failedLanguageSet.add(lang);
      return null;
    } finally {
      loadingLanguagePromises.delete(lang);
    }
  })();

  loadingLanguagePromises.set(lang, task);
  return task;
}

function mapLineTokens(rawLine: string, shikiLine: readonly import("shiki/core").ThemedToken[] | undefined): readonly ShikiClassToken[] {
  if (!shikiLine || shikiLine.length === 0) {
    return rawLine ? Object.freeze([Object.freeze({ text: rawLine, className: "" })]) : Object.freeze([]);
  }
  const out: ShikiClassToken[] = new Array(shikiLine.length);
  for (let i = 0; i < shikiLine.length; i++) {
    const tok = shikiLine[i]!;
    out[i] = Object.freeze({
      text: tok.content,
      className: shikiTokenToClassName(tok),
    });
  }
  return Object.freeze(out);
}

/**
 * 使用共享 Shiki 实例对完整代码串一次性执行 codeToTokens（供一致性校验与静态复用）。
 */
export function tokenizeCodeOneShot(code: string, rawLanguage: string): readonly ShikiTokenizedLine[] | null {
  const lang = normalizeShikiLanguage(rawLanguage);
  if (!lang || !sharedHighlighter || !themesLoaded || !loadedLanguageSet.has(lang)) return null;
  const result = sharedHighlighter.codeToTokens(code, {
    lang,
    themes: ELVES_SHIKI_THEMES,
  });
  const rawLines = code.split("\n");
  const out: ShikiTokenizedLine[] = new Array(rawLines.length);
  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i] ?? "";
    out[i] = Object.freeze({
      raw: rawLine,
      tokens: mapLineTokens(rawLine, result.tokens[i]),
      stateOut: undefined,
    });
  }
  return Object.freeze(out);
}

/**
 * NSH 算法 ⑤ 增量 Shiki 高亮推进器：
 * 1. 仅对已收到换行的完整行（committedLines）执行 Shiki 分词；末尾未收换行的半行不送入本函数，由视图保持纯文本；
 * 2. 缓存每行行尾的 Shiki GrammarState（经 result.grammarState / getLastGrammarState 获取），
 *    流式追加时直接从上一完整行的 grammarState 续高亮，不重复处理前序已着色行；
 * 3. 单帧高亮耗时超过 budgetMs（默认 2ms）时立刻让出，剩余行先显示纯文本，下一帧经 rAF 从断点继续补色；
 * 4. 累计记录 totalProcessedLines，用于验证整个流式过程 Shiki 处理行数接近代码总行数。
 */
export function advanceIncrementalShikiHighlight(
  committedLines: readonly string[],
  rawLanguage: string,
  prevState: ShikiCodeHighlightState | null,
  options: IncrementalShikiHighlightOptions = {},
): ShikiCodeHighlightState | null {
  const lang = normalizeShikiLanguage(rawLanguage);
  if (!lang || !sharedHighlighter || !themesLoaded || !loadedLanguageSet.has(lang)) return null;

  const totalLines = committedLines.length;
  const budgetMs = options.budgetMs ?? 2;
  const now = options.now ?? defaultNow;

  if (totalLines === 0) {
    if (prevState && prevState.lang === lang && prevState.lines.length === 0 && prevState.complete) {
      return prevState;
    }
    return Object.freeze({
      lang,
      lines: Object.freeze([]),
      highlightedCount: 0,
      complete: true,
      totalProcessedLines: prevState && prevState.lang === lang ? prevState.totalProcessedLines : 0,
    });
  }

  let reusablePrefix = 0;
  let totalProcessedLines = 0;
  if (prevState && prevState.lang === lang) {
    totalProcessedLines = prevState.totalProcessedLines;
    const maxReusable = Math.min(prevState.highlightedCount, prevState.lines.length, totalLines);
    const trusted =
      typeof options.knownUnchangedPrefixLines === "number" && options.knownUnchangedPrefixLines >= 0
        ? Math.min(options.knownUnchangedPrefixLines, maxReusable)
        : 0;
    reusablePrefix = trusted;
    while (reusablePrefix < maxReusable && prevState.lines[reusablePrefix]?.raw === committedLines[reusablePrefix]) {
      reusablePrefix++;
    }
    if (reusablePrefix === totalLines && prevState.lines.length === totalLines && prevState.complete) {
      return prevState;
    }
  }

  const nextLines: ShikiTokenizedLine[] = prevState && prevState.lang === lang ? prevState.lines.slice(0, reusablePrefix) : [];
  let grammarState: GrammarState | undefined = reusablePrefix > 0 ? nextLines[reusablePrefix - 1]?.stateOut : undefined;
  const startTime = now();

  let cursor = reusablePrefix;
  while (cursor < totalLines) {
    if (cursor > reusablePrefix && Number.isFinite(budgetMs) && now() - startTime >= budgetMs) {
      break;
    }
    const lineText = committedLines[cursor] ?? "";
    const result = sharedHighlighter.codeToTokens(lineText, {
      lang,
      themes: ELVES_SHIKI_THEMES,
      grammarState,
    });
    const nextStateOut = result.grammarState ?? sharedHighlighter.getLastGrammarState(result.tokens);
    nextLines.push(
      Object.freeze({
        raw: lineText,
        tokens: mapLineTokens(lineText, result.tokens[0]),
        stateOut: nextStateOut,
      }),
    );
    grammarState = nextStateOut;
    totalProcessedLines++;
    cursor++;
  }

  return Object.freeze({
    lang,
    lines: Object.freeze(nextLines),
    highlightedCount: nextLines.length,
    complete: nextLines.length === totalLines,
    totalProcessedLines,
  });
}

export interface FileCodeHighlightSyncInput {
  readonly enabled: boolean;
  readonly visible: boolean;
  readonly tabId: string;
  readonly filePath: string;
  readonly explicitLanguage?: string;
  readonly sourceText: string;
  readonly linesPending: boolean;
  readonly lineCount: number;
  readonly getLine: (index: number) => string;
  readonly lastVisibleRowIndex: number;
  readonly targetLine?: number | null;
}

export interface FileCodeHighlightSnapshot {
  readonly sourceKey: string;
  readonly lang: string;
  readonly lines: readonly ShikiTokenizedLine[];
}

export interface FileCodeHighlightDriver {
  readonly subscribe: (listener: (snapshot: FileCodeHighlightSnapshot | null) => void) => () => void;
  readonly sync: (input: FileCodeHighlightSyncInput) => void;
  readonly dispose: () => void;
}

const FILE_HIGHLIGHT_INITIAL_LINES = 120;
const FILE_HIGHLIGHT_LOOKAHEAD_LINES = 120;
const FILE_HIGHLIGHT_STEP_LINES = 120;
const FILE_HIGHLIGHT_MAX_LINES = 20_000;
const FILE_HIGHLIGHT_MAX_LINE_LENGTH = 8_192;
// 阶段 3.7 [MUST-3]：常规源码离线程单次完成整文件分词，既保证关签后任意 targetLine 首帧同步命中，又消除向下滚动 O(N²) 重复 Worker 分词。
const FILE_HIGHLIGHT_FULL_WORKER_MAX_LINES = 4_000;
const FILE_HIGHLIGHT_FULL_WORKER_MAX_CHARS = 128 * 1024;
// 阶段 1（A1-2）：单块高亮预算控制在 8ms 内，防止与首次挂载/布局叠加形成 >50ms 长任务。
const FILE_HIGHLIGHT_FIRST_CHUNK_BUDGET_MS = 8;
const FILE_HIGHLIGHT_FRAME_BUDGET_MS = 8;

function normalizeFileHighlightState(state: ShikiCodeHighlightState, totalFileLines: number): ShikiCodeHighlightState {
  const isFullFile = totalFileLines > 0 && state.lines.length >= totalFileLines && state.highlightedCount >= totalFileLines;
  return state.complete === isFullFile ? state : Object.freeze({ ...state, complete: isFullFile });
}

function buildWorkerHighlightLineSnapshot(input: FileCodeHighlightSyncInput, bufferedLines: readonly string[], targetLines: number): string[] {
  const canFullWorker = input.lineCount <= FILE_HIGHLIGHT_FULL_WORKER_MAX_LINES && input.sourceText.length <= FILE_HIGHLIGHT_FULL_WORKER_MAX_CHARS;
  const workerLines = canFullWorker ? Math.min(input.lineCount, FILE_HIGHLIGHT_MAX_LINES) : targetLines;
  const snapshot = bufferedLines.slice(0, workerLines);
  for (let i = snapshot.length; i < workerLines; i += 1) {
    const rawLine = input.getLine(i);
    snapshot.push(rawLine.length <= FILE_HIGHLIGHT_MAX_LINE_LENGTH ? rawLine : "");
  }
  return snapshot;
}

export function buildFileCodeHighlightKey(enabled: boolean, tabId: string, filePath: string, explicitLanguage: string | undefined, sourceText: string): string {
  if (!enabled) return "";
  const lang = resolveShikiLanguageFromFilePath(filePath, explicitLanguage);
  return lang ? `${tabId}\0${lang}\0${sourceText}` : "";
}

export function getHighlightedLineTokens(
  snapshot: FileCodeHighlightSnapshot | null,
  sourceKey: string,
  lineIndex: number,
  lineText: string,
): readonly ShikiClassToken[] | null {
  if (!snapshot || !sourceKey || snapshot.sourceKey !== sourceKey || lineIndex < 0 || lineIndex >= snapshot.lines.length) return null;
  const line = snapshot.lines[lineIndex];
  return line && line.raw === lineText && line.tokens.length > 0 ? line.tokens : null;
}

/**
 * 按 v0.1.3 基线还原（UIP-0332）：单文件源码视图共享 Shiki 增量高亮驱动器（纯 TS 无 React 依赖）。
 * - 按文件路径/显式语言按需动态加载单语言语法块，纯文本与不支持类型零下载；
 * - 按可见尾行 + 预读步进（200 行对齐）增量推进，复用 GrammarState 与已高亮前缀；
 * - 超过单行保护长度的超长压缩行自动跳过着色，由视图校验 raw === lineText 安全降级为原文。
 */
export function createFileCodeHighlightDriver(): FileCodeHighlightDriver {
  void ensureShikiHighlightCacheBridgeAsync();
  let listener: ((snapshot: FileCodeHighlightSnapshot | null) => void) | null = null;
  let disposed = false;
  let activeSourceKey = "";
  let activeCacheKey = "";
  let activeLang: string | null = null;
  let activeFileLineCount = 0;
  let bufferedLines: string[] = [];
  let hlState: ShikiCodeHighlightState | null = null;
  let fallbackPreservedLines: readonly ShikiTokenizedLine[] | null = null;
  let latestSnapshot: FileCodeHighlightSnapshot | null = null;
  let rafId: number | null = null;
  let chunkSeq = 0;
  let loadSeq = 0;
  let workerAbort: AbortController | null = null;
  let workerInFlightKey = "";
  let workerInFlightLines = 0;

  const cancelWorkerJob = () => {
    if (workerAbort) {
      workerAbort.abort();
      workerAbort = null;
    }
    workerInFlightKey = "";
    workerInFlightLines = 0;
  };

  const cancelScheduledFrame = () => {
    chunkSeq++;
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
  };

  const emit = (snapshot: FileCodeHighlightSnapshot | null) => {
    latestSnapshot = snapshot;
    if (!disposed && listener) listener(snapshot);
  };

  const resetState = () => {
    cancelScheduledFrame();
    cancelWorkerJob();
    activeSourceKey = "";
    activeCacheKey = "";
    activeLang = null;
    activeFileLineCount = 0;
    bufferedLines = [];
    hlState = null;
    fallbackPreservedLines = null;
    emit(null);
  };

  const runChunk = (expectedKey: string, expectedCacheKey: string, lang: string, expectedChunkSeq: number) => {
    if (disposed || !listener || expectedChunkSeq !== chunkSeq || activeSourceKey !== expectedKey || activeLang !== lang) return;
    const isInitialChunk = hlState === null;
    // 若先前由 highlight-worker 产出了无 grammarState 的缓存态，回退主线程补色时从头重建以保证跨行词法状态正确；
    // 同时暂存旧已着色行供中间预算截断帧兜底展示，避免已上色前序行瞬间退回无色（灰白闪烁）。
    const needsRebuildFromZero = Boolean(hlState && hlState.lines.length > 0 && !hlState.lines[hlState.lines.length - 1]?.stateOut);
    if (needsRebuildFromZero && hlState) {
      fallbackPreservedLines = hlState.lines;
    }
    const reusablePrev = needsRebuildFromZero ? null : hlState;
    const next = advanceIncrementalShikiHighlight(bufferedLines, lang, reusablePrev, {
      budgetMs: isInitialChunk ? FILE_HIGHLIGHT_FIRST_CHUNK_BUDGET_MS : FILE_HIGHLIGHT_FRAME_BUDGET_MS,
      knownUnchangedPrefixLines: reusablePrev?.highlightedCount ?? 0,
    });
    if (!next) return;
    if (next !== hlState) {
      hlState = next;
      let emittedLines = next.lines;
      if (fallbackPreservedLines && next.lines.length < fallbackPreservedLines.length) {
        const merged = next.lines.slice();
        for (let i = next.lines.length; i < fallbackPreservedLines.length && i < bufferedLines.length; i += 1) {
          const prevLine = fallbackPreservedLines[i];
          if (!prevLine || prevLine.raw !== bufferedLines[i]) break;
          merged.push(prevLine);
        }
        emittedLines = merged;
      } else if (next.complete || (fallbackPreservedLines && next.lines.length >= fallbackPreservedLines.length)) {
        fallbackPreservedLines = null;
      }
      if (expectedCacheKey && next.highlightedCount > 0 && (!fallbackPreservedLines || next.lines.length >= fallbackPreservedLines.length)) {
        shikiHighlightCacheBridge?.store(expectedCacheKey, normalizeFileHighlightState(next, activeFileLineCount));
      }
      emit({ sourceKey: expectedKey, lang, lines: emittedLines });
    }
    if (!next.complete) {
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          runChunk(expectedKey, expectedCacheKey, lang, expectedChunkSeq);
        });
      } else {
        queueMicrotask(() => runChunk(expectedKey, expectedCacheKey, lang, expectedChunkSeq));
      }
    }
  };

  return {
    subscribe: nextListener => {
      disposed = false;
      listener = nextListener;
      if (latestSnapshot) nextListener(latestSnapshot);
      return () => {
        cancelScheduledFrame();
        cancelWorkerJob();
        if (listener === nextListener) listener = null;
      };
    },
    sync: input => {
      if (disposed) return;
      const lang = input.enabled ? resolveShikiLanguageFromFilePath(input.filePath, input.explicitLanguage) : null;
      if (!input.enabled || !lang) {
        if (activeSourceKey || hlState) resetState();
        return;
      }
      if (!input.visible || input.linesPending || input.lineCount <= 0) return;

      const sourceKey = `${input.tabId}\0${lang}\0${input.sourceText}`;
      const cacheKey = `${lang}\0${input.sourceText}`;
      const rawTarget = Math.max(
        FILE_HIGHLIGHT_INITIAL_LINES,
        input.lastVisibleRowIndex + FILE_HIGHLIGHT_LOOKAHEAD_LINES,
        (input.targetLine ?? 0) + FILE_HIGHLIGHT_LOOKAHEAD_LINES,
      );
      const targetLines = Math.min(input.lineCount, FILE_HIGHLIGHT_MAX_LINES, Math.ceil(rawTarget / FILE_HIGHLIGHT_STEP_LINES) * FILE_HIGHLIGHT_STEP_LINES);
      if (targetLines <= 0) return;

      activeFileLineCount = input.lineCount;
      const sourceChanged = activeSourceKey !== sourceKey;
      if (sourceChanged) {
        cancelScheduledFrame();
        cancelWorkerJob();
        activeSourceKey = sourceKey;
        activeCacheKey = cacheKey;
        activeLang = lang;
        bufferedLines = [];
        hlState = null;
        fallbackPreservedLines = null;
      }
      while (bufferedLines.length < targetLines) {
        const rawLine = input.getLine(bufferedLines.length);
        bufferedLines.push(rawLine.length <= FILE_HIGHLIGHT_MAX_LINE_LENGTH ? rawLine : "");
      }
      if (sourceChanged) {
        const cachedRaw = shikiHighlightCacheBridge?.peek(cacheKey) ?? null;
        const cached = cachedRaw ? normalizeFileHighlightState(cachedRaw, input.lineCount) : null;
        const firstMatches = bufferedLines.length === 0 || cached?.lines[0]?.raw === bufferedLines[0];
        const checkEnd = cached ? Math.min(cached.lines.length, bufferedLines.length) - 1 : -1;
        const endMatches = checkEnd < 0 || cached?.lines[checkEnd]?.raw === bufferedLines[checkEnd];
        if (cached && cached.lang === lang && cached.highlightedCount > 0 && firstMatches && endMatches) {
          let initial = cached;
          const visibleNeed = Math.max(input.targetLine ?? 0, input.lastVisibleRowIndex + 1);
          // 阶段 3.7 [MUST-3]：超大文件命中局部前缀缓存但目标行超出已覆盖范围时，语言已就绪且保留词法状态则在首块 8ms 预算内同步补齐。
          if (initial.highlightedCount < visibleNeed && isShikiLanguageLoaded(lang) && initial.lines[initial.lines.length - 1]?.stateOut) {
            const advanced = advanceIncrementalShikiHighlight(bufferedLines, lang, initial, {
              budgetMs: FILE_HIGHLIGHT_FIRST_CHUNK_BUDGET_MS,
              knownUnchangedPrefixLines: initial.highlightedCount,
            });
            if (advanced && advanced.highlightedCount > initial.highlightedCount) {
              initial = normalizeFileHighlightState(advanced, input.lineCount);
              shikiHighlightCacheBridge?.store(cacheKey, initial);
            }
          }
          hlState = initial;
          ensureHighlightAdoptedStyleSheet();
          emit({ sourceKey, lang, lines: initial.lines });
        }
      }
      if (hlState && hlState.lang === lang && hlState.highlightedCount >= bufferedLines.length) {
        return;
      }
      if (workerAbort && workerInFlightKey === sourceKey && workerInFlightLines >= bufferedLines.length) {
        return;
      }

      ensureHighlightAdoptedStyleSheet();
      const scheduleStart = (targetLang: string) => {
        cancelScheduledFrame();
        const expectedSeq = chunkSeq;
        if (typeof requestAnimationFrame === "function") {
          // 阶段 1（A1-2）：将首块高亮错开至挂载后的下一帧执行，避免与文件视图首次挂载和虚拟列表测量挤在同一帧产生 >50ms 停顿。
          rafId = requestAnimationFrame(() => {
            rafId = null;
            runChunk(sourceKey, activeCacheKey, targetLang, expectedSeq);
          });
        } else {
          runChunk(sourceKey, activeCacheKey, targetLang, expectedSeq);
        }
      };

      const startMainThreadFallback = () => {
        if (disposed || !listener || activeSourceKey !== sourceKey) return;
        if (isShikiLanguageLoaded(lang)) {
          scheduleStart(lang);
          return;
        }
        const token = ++loadSeq;
        void ensureShikiLanguageLoaded(lang).then(loaded => {
          if (disposed || !listener || token !== loadSeq || !loaded || activeSourceKey !== sourceKey) return;
          scheduleStart(loaded);
        });
      };

      // 阶段 3.7：冷代码文件在浏览器环境优先经 highlight-worker 离主线程完成 Shiki 语法编译与分词，避免首次主线程正则编译阻塞 80~110ms。
      const dispatchOffThread = () => {
        loadSeq += 1;
        const tokenizeOffThread = shikiHighlightCacheBridge?.tokenizeOffThread;
        if (!tokenizeOffThread || typeof Worker !== "function") {
          startMainThreadFallback();
          return;
        }
        cancelWorkerJob();
        const controller = new AbortController();
        const linesSnapshot = buildWorkerHighlightLineSnapshot(input, bufferedLines, targetLines);
        workerAbort = controller;
        workerInFlightKey = sourceKey;
        workerInFlightLines = linesSnapshot.length;
        const targetRevision = `${lang}:${linesSnapshot.length}:${input.sourceText.length}`;
        void tokenizeOffThread(
          linesSnapshot,
          lang,
          { scopeKey: "file-code", targetId: input.tabId || input.filePath, revision: targetRevision },
          controller.signal,
        ).then(result => {
          if (workerAbort === controller) {
            workerAbort = null;
            workerInFlightKey = "";
            workerInFlightLines = 0;
          }
          if (disposed || !listener || controller.signal.aborted || activeSourceKey !== sourceKey) return;
          if (result && result.highlightedCount > 0) {
            const normalized = normalizeFileHighlightState(result, input.lineCount);
            hlState = normalized;
            fallbackPreservedLines = null;
            ensureHighlightAdoptedStyleSheet();
            if (activeCacheKey) shikiHighlightCacheBridge?.store(activeCacheKey, normalized);
            emit({ sourceKey, lang, lines: normalized.lines });
            return;
          }
          startMainThreadFallback();
        });
      };

      if (typeof Worker === "function" && !isDedicatedWorkerThread()) {
        if (shikiHighlightCacheBridge?.tokenizeOffThread) {
          dispatchOffThread();
          return;
        }
        const warmup = ensureShikiHighlightCacheBridgeAsync();
        if (warmup) {
          const token = ++loadSeq;
          void warmup.then(() => {
            if (disposed || !listener || token !== loadSeq || activeSourceKey !== sourceKey) return;
            const cachedAfterWarmup = shikiHighlightCacheBridge?.peek(cacheKey) ?? null;
            if (cachedAfterWarmup && cachedAfterWarmup.lang === lang && cachedAfterWarmup.highlightedCount >= bufferedLines.length) {
              hlState = cachedAfterWarmup;
              emit({ sourceKey, lang, lines: cachedAfterWarmup.lines });
              return;
            }
            dispatchOffThread();
          });
          return;
        }
      }

      startMainThreadFallback();
    },
    dispose: () => {
      disposed = true;
      cancelScheduledFrame();
      cancelWorkerJob();
      activeCacheKey = "";
      listener = null;
      bufferedLines = [];
      hlState = null;
      latestSnapshot = null;
    },
  };
}

/**
 * 仅用于自动化测试重置共享单例状态，验证无代码块会话首屏零语言下载。
 */
export function resetSharedShikiHighlighterForTests(): void {
  shikiHighlightCacheBridge?.clear();
  if (sharedHighlighter) {
    try {
      sharedHighlighter.dispose();
    } catch {
      // 忽略清理异常
    }
  }
  sharedHighlighter = null;
  sharedHighlighterPromise = null;
  themesLoaded = false;
  themesLoadPromise = null;
  loadedLanguageSet.clear();
  failedLanguageSet.clear();
  loadingLanguagePromises.clear();
}
