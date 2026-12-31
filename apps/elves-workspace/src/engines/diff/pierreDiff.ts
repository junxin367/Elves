// 用户要求（2026-12-16 经 D8 确认选择选项 A）：
// 1. 对齐 6072e9be6 线上效果，不新增线上没有的功能（如 Split 分栏切换与公式）；
// 2. Diff 渲染、语法高亮与行内词级对比只用 @pierre/diffs@1.7.3，不自己实现分词器、高亮器、行解析器或 Diff 渲染器；
// 3. 固定 preferredHighlighter: "shiki-js"（严禁 "highlights" / "shiki-wasm"，满足 script-src 'self' 禁用 wasm-eval）；
// 4. 固定 diffStyle: "unified"；高亮主题复用 engines/highlight/themePalette.ts 的 ELVES_SHIKI_THEMES，与 Markdown 共享同一对主题；
// 5. 按纠偏第 3.3 节第 4 条与 F6：unsafeCSS 仅用于 CSS 变量映射（将增删行 --diffs-computed-diff-line-bg 精确绑定到宿主
//    --diffs-bg-addition-override / --diffs-bg-deletion-override，绕过库内 88%/80% --mix-light/dark 冲淡），生产 CSP 已放行零违规。

import { type FileDiffMetadata, type FileDiffOptions, type VirtualFileMetrics, parsePatchFiles } from "@pierre/diffs";
import { ELVES_SHIKI_THEMES } from "../highlight/themePalette";
import {
  buildPierreDiffCacheKeyPrefix,
  estimatePierrePatchBytes,
  peekCachedPierrePatchFiles,
  peekCachedPierreUnifiedDiffView,
  storeCachedPierrePatchFiles,
  storeCachedPierreUnifiedDiffView,
} from "./pierreDiffCache";

export const ELVES_PIERRE_DIFF_THEMES = ELVES_SHIKI_THEMES;

/** 与 6072e9be6 .session-tools-diff（默认 13px × 1.75 ≈ 22.75px）对齐的虚拟化估算指标（阶段 3.7：hunkLineCount=8 削减首开 Shadow DOM 量化溢出防 >50ms 长任务） */
export const ELVES_PIERRE_DIFF_METRICS: Readonly<Partial<VirtualFileMetrics>> = Object.freeze({
  lineHeight: 23,
  hunkLineCount: 8,
  diffHeaderHeight: 0,
  hunkSeparatorHeight: 32,
  spacing: 8,
});

export type PierreDiffLineKind = "hunk" | "context" | "add" | "delete";

export interface PierreDiffLineRecord {
  /** 在当前展开列表中的 0-based 序号 */
  readonly rowIndex: number;
  /** 所属 hunk 索引（从 0 开始） */
  readonly hunkIndex: number;
  /** 与 @pierre/diffs Shadow DOM data-line-index 第一段对应的 unified 行索引；hunk 标题行为 null */
  readonly unifiedLineIndex: number | null;
  readonly kind: PierreDiffLineKind;
  /** 旧文件 1-based 行号（add / hunk 为 null） */
  readonly oldLine: number | null;
  /** 新文件 1-based 行号（delete / hunk 为 null） */
  readonly newLine: number | null;
  /** Unified Diff 行前缀符号（"+" / "-" / " " / ""） */
  readonly prefix: "+" | "-" | " " | "";
  /** 与旧版 renderDiff 逐字一致的原始 Unified Diff 行文本（不含行尾换行符） */
  readonly rawLine: string;
  /** 剥离单个 Diff 前缀后的纯代码正文（与 Shadow DOM [data-line] 文本一致）；hunk 行为 rawLine */
  readonly codeText: string;
}

export interface PierreUnifiedDiffView {
  readonly fileDiff: FileDiffMetadata;
  readonly lines: readonly PierreDiffLineRecord[];
  readonly lineByUnifiedIndex: ReadonlyMap<number, PierreDiffLineRecord>;
  readonly additions: number;
  readonly deletions: number;
}

export interface CreateElvesPierreDiffOptionsInput {
  readonly wrapLines: boolean;
  readonly themeType: "light" | "dark";
}

/**
 * 构造固定契约的 @pierre/diffs 渲染选项：
 * - preferredHighlighter 锁死 "shiki-js"（零 WASM，满足 script-src 'self'）；
 * - diffStyle 锁死 "unified"（对齐 6072e9be6 单栏视图，不提供分栏切换）；
 * - lineDiffType 使用库默认 "word-alt"；
 * - disableFileHeader 固定为 true，变更头部与增删统计保留在 Elves 侧渲染；
 * - hunkSeparators 使用 "metadata"，保留原始 @@ ... @@ 差异块头，不混入英文折行提示。
 */
/**
 * 仅用于 CSS 变量映射的 @pierre/diffs unsafeCSS（纠偏第 3.3 节第 4 条 & F6）：
 * 绕过库内对 --diffs-bg-addition-override / --diffs-bg-deletion-override 的 88%/80% color-mix 冲淡，
 * 让浅色（rgb(218, 243, 223) / rgb(255, 224, 221)）与深色（rgb(22, 63, 43) / rgb(73, 40, 38)）精确对齐 6072e9be6，
 * 同时保留 @pierre/diffs 下游的 hover / 选区高亮变量链。
 */
export const ELVES_PIERRE_DIFF_UNSAFE_CSS = `
[data-line][data-line-type="change-addition"],
[data-no-newline][data-line-type="change-addition"],
[data-column-number][data-line-type="change-addition"],
[data-gutter-buffer][data-line-type="change-addition"] {
  --diffs-computed-diff-line-bg: var(--diffs-bg-addition-override);
}
[data-line][data-line-type="change-deletion"],
[data-no-newline][data-line-type="change-deletion"],
[data-column-number][data-line-type="change-deletion"],
[data-gutter-buffer][data-line-type="change-deletion"] {
  --diffs-computed-diff-line-bg: var(--diffs-bg-deletion-override);
}
::highlight(elves-reader-find-hit) {
  background-color: rgba(250, 204, 21, 0.38);
  color: inherit;
}
::highlight(elves-reader-find-active) {
  background-color: #f59e0b;
  color: #141414;
}
`;

export function createElvesPierreDiffOptions({ wrapLines, themeType }: CreateElvesPierreDiffOptionsInput): FileDiffOptions<undefined, undefined> {
  return {
    theme: ELVES_PIERRE_DIFF_THEMES,
    themeType,
    preferredHighlighter: "shiki-js",
    diffStyle: "unified",
    overflow: wrapLines ? "wrap" : "scroll",
    lineDiffType: "word-alt",
    diffIndicators: "classic",
    hunkSeparators: "metadata",
    // 用户要求（2026-12-17）：Diff 内容不显示 diff --git / index / --- / +++ 等文件头信息，仅保留 Elves 侧标题栏与 @@ 差异块头。
    disableFileHeader: true,
    disableLineNumbers: false,
    disableBackground: false,
    unsafeCSS: ELVES_PIERRE_DIFF_UNSAFE_CSS,
  };
}

function normalizeDisplayPath(filePath?: string): string {
  const cleaned = String(filePath ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/+/, "");
  return cleaned || "diff.txt";
}

function stripSingleTrailingNewline(line: string): string {
  if (line.endsWith("\r\n")) return line.slice(0, -2);
  if (line.endsWith("\n")) return line.slice(0, -1);
  return line;
}

function hasPatchFileHeader(diffText: string): boolean {
  if (diffText.startsWith("diff --git ") || diffText.includes("\ndiff --git ")) {
    return true;
  }
  const lines = diffText.split("\n");
  for (let i = 0; i < lines.length - 1; i++) {
    const cur = lines[i] ?? "";
    const next = lines[i + 1] ?? "";
    if (cur.startsWith("--- ") && next.startsWith("+++ ")) {
      return true;
    }
    if (cur.startsWith("@@ ")) {
      return false;
    }
  }
  return false;
}

const GIT_DIFF_SECTION_HEADER_RE = /^diff --(?:git|cc|combined) /;
const GIT_DIFF_EXTENDED_HEADER_RE =
  /^(?:index [0-9a-f]+\.\.[0-9a-f]+|old mode |new mode |deleted file mode |new file mode |copy from |copy to |rename from |rename to |similarity index |dissimilarity index )/;

/**
 * 用户要求（2026-12-17）：Diff 内容去除 git / unified 文件头信息显示（diff --git、index、mode/rename/similarity、--- / +++），
 * 仅保留 @@ 差异块头与实际增删/上下文代码行；供会话内联差异等纯文本展示入口复用（主 Diff 详情页另由 @pierre/diffs 的 disableFileHeader: true 保障）。
 * 注意：仅在文件头阶段跳过 --- / +++ 成对头行，进入 @@ 差异块正文后绝不误删以 --- 或 +++ 开头的代码变更行。
 */
export function stripDiffFileHeaders(diffText: string): string {
  if (!diffText || !diffText.trim()) return "";
  const rawLines = diffText.split("\n");
  const output: string[] = [];
  let inFileHeader = true;

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i] ?? "";
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    if (GIT_DIFF_SECTION_HEADER_RE.test(line)) {
      inFileHeader = true;
      continue;
    }

    if (inFileHeader) {
      if (GIT_DIFF_EXTENDED_HEADER_RE.test(line)) {
        continue;
      }
      const nextRaw = rawLines[i + 1];
      const nextLine = nextRaw !== undefined && nextRaw.endsWith("\r") ? nextRaw.slice(0, -1) : nextRaw;
      if (line.startsWith("--- ") && typeof nextLine === "string" && nextLine.startsWith("+++ ")) {
        i += 1;
        inFileHeader = false;
        continue;
      }
      inFileHeader = false;
    }

    output.push(line);
  }

  return output.join("\n").replace(/\n+$/, "");
}

/**
 * 为裸 hunk 片段补齐合成 --- / +++ 文件头以便 @pierre/diffs 的 parsePatchFiles 识别；
 * 已含标准 git diff 或 unified diff 文件头的文本保持原样不改写。
 */
export function preparePatchTextForPierre(diffText: string, filePath?: string): string {
  if (!diffText || !diffText.trim()) return "";
  if (hasPatchFileHeader(diffText)) return diffText;
  if (!diffText.startsWith("@@ -") && !diffText.includes("\n@@ -")) {
    return diffText;
  }
  const safeName = normalizeDisplayPath(filePath);
  return `--- ${safeName}\n+++ ${safeName}\n${diffText}`;
}

/**
 * 使用 @pierre/diffs@1.7.3 官方 parsePatchFiles 解析 Unified Diff：
 * 传入 disableLineMatching: true 严格保留原 patch 变更块与行顺序，确保与 6072e9be6 renderDiff 100% 逐行一致，
 * 同时保留 @pierre/diffs 内置 word-alt 行内词级对比能力。
 */
export function parsePierrePatchFiles(diffText: string, filePath?: string): FileDiffMetadata[] {
  const prepared = preparePatchTextForPierre(diffText, filePath);
  if (!prepared) return [];
  const normalizedPath = normalizeDisplayPath(filePath);
  const cacheKeyPrefix = buildPierreDiffCacheKeyPrefix(prepared, normalizedPath);
  const cached = peekCachedPierrePatchFiles(cacheKeyPrefix);
  if (cached) return [...cached];

  const patches = parsePatchFiles(prepared, { disableLineMatching: true, cacheKeyPrefix });
  const files: FileDiffMetadata[] = [];
  for (const patch of patches) {
    for (const file of patch.files) {
      files.push(file);
    }
  }
  if (files.length === 1 && filePath) {
    const single = files[0];
    if (single && (!single.name || single.name === "/dev/null" || single.name === "diff.txt")) {
      single.name = normalizedPath;
    }
  }
  storeCachedPierrePatchFiles(cacheKeyPrefix, files, estimatePierrePatchBytes(prepared.length));
  return [...files];
}

export function parsePierreFileDiff(diffText: string, filePath?: string): FileDiffMetadata | null {
  const files = parsePierrePatchFiles(diffText, filePath);
  return files[0] ?? null;
}

/**
 * 从 @pierre/diffs parsePatchFiles 已解析的 FileDiffMetadata 投影只读 Unified 行索引表，
 * 供 OPT-011 Shadow DOM 选区引用（含跨差异块、超出虚拟化视口选区）与 Elves 头部增删计数使用。
 */
export function buildPierreUnifiedDiffView(fileDiff: FileDiffMetadata): PierreUnifiedDiffView {
  const cached = peekCachedPierreUnifiedDiffView(fileDiff);
  if (cached) return cached;

  const lines: PierreDiffLineRecord[] = [];
  const lineByUnifiedIndex = new Map<number, PierreDiffLineRecord>();
  let additions = 0;
  let deletions = 0;

  for (let hunkIndex = 0; hunkIndex < fileDiff.hunks.length; hunkIndex++) {
    const hunk = fileDiff.hunks[hunkIndex];
    if (!hunk) continue;

    const hunkHeader = stripSingleTrailingNewline(
      hunk.hunkSpecs ?? `@@ -${hunk.deletionStart},${hunk.deletionCount} +${hunk.additionStart},${hunk.additionCount} @@`,
    );
    lines.push({
      rowIndex: lines.length,
      hunkIndex,
      unifiedLineIndex: null,
      kind: "hunk",
      oldLine: null,
      newLine: null,
      prefix: "",
      rawLine: hunkHeader,
      codeText: hunkHeader,
    });

    let oldCursor = hunk.deletionCount === 0 ? 1 : hunk.deletionStart;
    let newCursor = hunk.additionCount === 0 ? 1 : hunk.additionStart;
    let unifiedCursor = hunk.unifiedLineStart;

    for (const content of hunk.hunkContent) {
      if (content.type === "context") {
        for (let i = 0; i < content.lines; i++) {
          const rawFromLib = fileDiff.additionLines[content.additionLineIndex + i] ?? fileDiff.deletionLines[content.deletionLineIndex + i] ?? "";
          const codeText = stripSingleTrailingNewline(rawFromLib);
          const record: PierreDiffLineRecord = {
            rowIndex: lines.length,
            hunkIndex,
            unifiedLineIndex: unifiedCursor,
            kind: "context",
            oldLine: oldCursor,
            newLine: newCursor,
            prefix: " ",
            rawLine: ` ${codeText}`,
            codeText,
          };
          lines.push(record);
          lineByUnifiedIndex.set(unifiedCursor, record);
          oldCursor += 1;
          newCursor += 1;
          unifiedCursor += 1;
        }
        continue;
      }

      for (let i = 0; i < content.deletions; i++) {
        const rawFromLib = fileDiff.deletionLines[content.deletionLineIndex + i] ?? "";
        const codeText = stripSingleTrailingNewline(rawFromLib);
        const record: PierreDiffLineRecord = {
          rowIndex: lines.length,
          hunkIndex,
          unifiedLineIndex: unifiedCursor,
          kind: "delete",
          oldLine: oldCursor,
          newLine: null,
          prefix: "-",
          rawLine: `-${codeText}`,
          codeText,
        };
        lines.push(record);
        lineByUnifiedIndex.set(unifiedCursor, record);
        oldCursor += 1;
        unifiedCursor += 1;
        deletions += 1;
      }

      for (let i = 0; i < content.additions; i++) {
        const rawFromLib = fileDiff.additionLines[content.additionLineIndex + i] ?? "";
        const codeText = stripSingleTrailingNewline(rawFromLib);
        const record: PierreDiffLineRecord = {
          rowIndex: lines.length,
          hunkIndex,
          unifiedLineIndex: unifiedCursor,
          kind: "add",
          oldLine: null,
          newLine: newCursor,
          prefix: "+",
          rawLine: `+${codeText}`,
          codeText,
        };
        lines.push(record);
        lineByUnifiedIndex.set(unifiedCursor, record);
        newCursor += 1;
        unifiedCursor += 1;
        additions += 1;
      }
    }
  }

  const view: PierreUnifiedDiffView = {
    fileDiff,
    lines,
    lineByUnifiedIndex,
    additions,
    deletions,
  };
  storeCachedPierreUnifiedDiffView(fileDiff, view);
  return view;
}

/**
 * 通过 @pierre/diffs parsePatchFiles 汇总文本差异的增删行数（供 Elves 侧变更标签页头部展示）。
 */
export function countPierreDiffStats(files: readonly FileDiffMetadata[]): { readonly additions: number; readonly deletions: number } | null {
  if (files.length === 0) return null;
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    for (const hunk of file.hunks) {
      additions += hunk.additionLines;
      deletions += hunk.deletionLines;
    }
  }
  return { additions, deletions };
}
