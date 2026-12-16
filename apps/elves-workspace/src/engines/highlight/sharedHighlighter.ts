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
import { ELVES_SHIKI_DARK_THEME, ELVES_SHIKI_LIGHT_THEME, ELVES_SHIKI_THEMES, shikiTokenToClassName } from "./themePalette";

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

/**
 * 仅用于自动化测试重置共享单例状态，验证无代码块会话首屏零语言下载。
 */
export function resetSharedShikiHighlighterForTests(): void {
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
