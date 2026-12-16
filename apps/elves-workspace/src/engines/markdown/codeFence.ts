// NSH Algorithm ②: CodePrefix（PR #4216 顶层围栏代码行级检查点）+ Algorithm ⑤: CodeParts（256/16/tail 不可变分桶）
// 1. 严格匹配 marked@18.1.1 围栏开闭规则与缩进剥离：开围栏行仅走一次通用 marked 解析器获取权威 lang/meta，
//    后续追加仅扫描 suffix，仅把以 \n 结尾的完整代码行剥离缩进后固化进检查点；
// 2. 未换行的末尾半行暂不固化（防止下一字符将其变为闭合围栏或使闭合围栏失效），由视图以纯文本渲染；
// 3. 遇到 Tab 缩进、BOM、混用围栏字符或闭合后出现非空块时立即回退通用解析器，确保与 marked@18.1.1 逐字节一致；
// 4. CodeParts 按 256 行 majorBuckets、16 行 minorBuckets 与 <16 行 tailLines 组织，已满桶严格 === 引用复用。

import type { CodeFenceState, CodeLineBucket, CodeParts } from "./types";

export const CODE_MAJOR_BUCKET_SIZE = 256;
export const CODE_MINOR_BUCKET_SIZE = 16;

const EMPTY_STRING_ARRAY: readonly string[] = Object.freeze([]);
const EMPTY_BUCKET_ARRAY: readonly CodeLineBucket[] = Object.freeze([]);

export const EMPTY_CODE_PARTS: CodeParts = Object.freeze({
  majorBuckets: EMPTY_BUCKET_ARRAY,
  minorBuckets: EMPTY_BUCKET_ARRAY,
  tailLines: EMPTY_STRING_ARRAY,
  totalLines: 0,
});

export interface ParsedFenceOpen {
  readonly indent: number;
  readonly marker: "`" | "~";
  readonly fenceLength: number;
  readonly info: string;
  readonly rawLanguage: string;
  readonly language: string;
}

export interface CodePrefixCheckpoint {
  readonly startOffset: number;
  readonly openIndent: number;
  readonly marker: "`" | "~";
  readonly fenceLength: number;
  readonly info: string;
  readonly rawLanguage: string;
  readonly safeDataCodeLang: string;
  readonly language: string;
  readonly bodyStartOffset: number;
  readonly committedEndOffset: number;
  readonly committedLines: readonly string[];
  readonly codeParts: CodeParts;
  readonly permanentlyClosed: boolean;
  readonly closedEndOffset: number;
  readonly closedFenceRaw: string;
}

export interface CodePrefixAdvanceResult {
  readonly kind: "matched" | "fallback";
  readonly checkpoint?: CodePrefixCheckpoint;
  readonly state?: CodeFenceState;
  readonly hasTrailingBlankLineAfterClose?: boolean;
  readonly nextNonBlankOffset?: number;
}

const SAFE_DATA_CODE_LANG_RE = /^[a-zA-Z0-9_+#.-]{1,48}$/u;

export function resolveSafeDataCodeLang(rawLanguage: string): string {
  return SAFE_DATA_CODE_LANG_RE.test(rawLanguage) ? rawLanguage : "";
}

function createCodeLineBucket(startLine: number, lines: readonly string[]): CodeLineBucket {
  const frozenLines = Object.freeze(lines.slice());
  return Object.freeze({
    startLine,
    lines: frozenLines,
    text: frozenLines.join("\n"),
  });
}

function bucketMatchesSlice(bucket: CodeLineBucket, nextLines: readonly string[], startOffset: number): boolean {
  const bucketLines = bucket.lines;
  const len = bucketLines.length;
  if (startOffset + len > nextLines.length) return false;
  for (let i = 0; i < len; i++) {
    if (bucketLines[i] !== nextLines[startOffset + i]) return false;
  }
  return true;
}

/**
 * 将代码行数组切分为不可变 256 / 16 / tail 三级分桶结构。
 */
export function bucketCodeLines(lines: readonly string[]): CodeParts {
  const totalLines = lines.length;
  if (totalLines === 0) return EMPTY_CODE_PARTS;

  const majorCount = Math.floor(totalLines / CODE_MAJOR_BUCKET_SIZE);
  const majorBuckets: CodeLineBucket[] = [];
  let cursor = 0;
  for (let i = 0; i < majorCount; i++) {
    majorBuckets.push(createCodeLineBucket(cursor, lines.slice(cursor, cursor + CODE_MAJOR_BUCKET_SIZE)));
    cursor += CODE_MAJOR_BUCKET_SIZE;
  }

  const remainingAfterMajor = totalLines - cursor;
  const minorCount = Math.floor(remainingAfterMajor / CODE_MINOR_BUCKET_SIZE);
  const minorBuckets: CodeLineBucket[] = [];
  for (let i = 0; i < minorCount; i++) {
    minorBuckets.push(createCodeLineBucket(cursor, lines.slice(cursor, cursor + CODE_MINOR_BUCKET_SIZE)));
    cursor += CODE_MINOR_BUCKET_SIZE;
  }

  const tailLines = cursor < totalLines ? Object.freeze(lines.slice(cursor)) : EMPTY_STRING_ARRAY;

  return Object.freeze({
    majorBuckets: majorBuckets.length > 0 ? Object.freeze(majorBuckets) : EMPTY_BUCKET_ARRAY,
    minorBuckets: minorBuckets.length > 0 ? Object.freeze(minorBuckets) : EMPTY_BUCKET_ARRAY,
    tailLines,
    totalLines,
  });
}

/**
 * 增量追加代码行并最大化复用已满 256 行与 16 行桶对象引用（=== 严格引用相等）。
 */
export function appendCodeLines(prevParts: CodeParts | null, nextLines: readonly string[], knownUnchangedPrefixLines?: number): CodeParts {
  const totalLines = nextLines.length;
  if (totalLines === 0) return EMPTY_CODE_PARTS;
  if (!prevParts || prevParts.totalLines === 0) return bucketCodeLines(nextLines);

  const trustedPrefix =
    typeof knownUnchangedPrefixLines === "number" && knownUnchangedPrefixLines >= 0
      ? Math.min(knownUnchangedPrefixLines, prevParts.totalLines, totalLines)
      : -1;

  const nextMajorCount = Math.floor(totalLines / CODE_MAJOR_BUCKET_SIZE);
  const prevMajors = prevParts.majorBuckets;

  let reusedMajorCount = 0;
  const maxCheckMajors = Math.min(prevMajors.length, nextMajorCount);
  for (let i = 0; i < maxCheckMajors; i++) {
    const prevBucket = prevMajors[i];
    if (!prevBucket) break;
    const endLine = (i + 1) * CODE_MAJOR_BUCKET_SIZE;
    const matched = trustedPrefix >= endLine || bucketMatchesSlice(prevBucket, nextLines, i * CODE_MAJOR_BUCKET_SIZE);
    if (!matched) break;
    reusedMajorCount++;
  }

  let majorBuckets: readonly CodeLineBucket[];
  const allPrevMajorsReused = reusedMajorCount === prevMajors.length && nextMajorCount === prevMajors.length;
  if (allPrevMajorsReused) {
    majorBuckets = prevMajors;
  } else if (nextMajorCount === 0) {
    majorBuckets = EMPTY_BUCKET_ARRAY;
  } else {
    const builtMajors: CodeLineBucket[] = [];
    for (let i = 0; i < reusedMajorCount; i++) {
      const reused = prevMajors[i];
      if (reused) builtMajors.push(reused);
    }
    for (let i = reusedMajorCount; i < nextMajorCount; i++) {
      const start = i * CODE_MAJOR_BUCKET_SIZE;
      builtMajors.push(createCodeLineBucket(start, nextLines.slice(start, start + CODE_MAJOR_BUCKET_SIZE)));
    }
    majorBuckets = Object.freeze(builtMajors);
  }

  const minorBase = nextMajorCount * CODE_MAJOR_BUCKET_SIZE;
  const remainingAfterMajor = totalLines - minorBase;
  const nextMinorCount = Math.floor(remainingAfterMajor / CODE_MINOR_BUCKET_SIZE);
  const prevMinors = prevParts.minorBuckets;

  let reusedMinorCount = 0;
  if (allPrevMajorsReused) {
    const maxCheckMinors = Math.min(prevMinors.length, nextMinorCount);
    for (let i = 0; i < maxCheckMinors; i++) {
      const prevBucket = prevMinors[i];
      if (!prevBucket) break;
      const start = minorBase + i * CODE_MINOR_BUCKET_SIZE;
      const end = start + CODE_MINOR_BUCKET_SIZE;
      const matched = trustedPrefix >= end || bucketMatchesSlice(prevBucket, nextLines, start);
      if (!matched) break;
      reusedMinorCount++;
    }
  }

  let minorBuckets: readonly CodeLineBucket[];
  const allPrevMinorsReused = allPrevMajorsReused && reusedMinorCount === prevMinors.length && nextMinorCount === prevMinors.length;
  if (allPrevMinorsReused) {
    minorBuckets = prevMinors;
  } else if (nextMinorCount === 0) {
    minorBuckets = EMPTY_BUCKET_ARRAY;
  } else {
    const builtMinors: CodeLineBucket[] = [];
    for (let i = 0; i < reusedMinorCount; i++) {
      const reused = prevMinors[i];
      if (reused) builtMinors.push(reused);
    }
    for (let i = reusedMinorCount; i < nextMinorCount; i++) {
      const start = minorBase + i * CODE_MINOR_BUCKET_SIZE;
      builtMinors.push(createCodeLineBucket(start, nextLines.slice(start, start + CODE_MINOR_BUCKET_SIZE)));
    }
    minorBuckets = Object.freeze(builtMinors);
  }

  const tailStart = minorBase + nextMinorCount * CODE_MINOR_BUCKET_SIZE;
  const nextTailCount = totalLines - tailStart;
  if (allPrevMinorsReused && nextTailCount === prevParts.tailLines.length) {
    let tailSame = true;
    for (let i = 0; i < nextTailCount; i++) {
      if (prevParts.tailLines[i] !== nextLines[tailStart + i]) {
        tailSame = false;
        break;
      }
    }
    if (tailSame) return prevParts;
  }

  const tailLines = nextTailCount > 0 ? Object.freeze(nextLines.slice(tailStart)) : EMPTY_STRING_ARRAY;

  return Object.freeze({
    majorBuckets,
    minorBuckets,
    tailLines,
    totalLines,
  });
}

export function joinCodePartsText(parts: CodeParts, partialTailLine: string | null = null): string {
  const segments: string[] = [];
  for (const bucket of parts.majorBuckets) {
    segments.push(bucket.text);
  }
  for (const bucket of parts.minorBuckets) {
    segments.push(bucket.text);
  }
  if (parts.tailLines.length > 0) {
    segments.push(parts.tailLines.join("\n"));
  }
  if (partialTailLine !== null) {
    segments.push(partialTailLine);
  }
  return segments.join("\n");
}

/**
 * 解析顶层开围栏行（严格 0-3 空格缩进、非 Tab、非 BOM、反引号围栏 info 不含反引号）。
 */
export function parseCodeFenceOpen(line: string): ParsedFenceOpen | null {
  if (!line || line.charCodeAt(0) === 0xfeff || line[0] === "\t") return null;
  const match = /^( {0,3})(`{3,}|~{3,})(.*)$/u.exec(line);
  if (!match) return null;
  const indentStr = match[1] ?? "";
  const fence = match[2] ?? "";
  const info = match[3] ?? "";
  const marker = fence[0] as "`" | "~";
  if (marker === "`" && info.includes("`")) return null;
  const rawLanguage = info.trim().split(/\s+/u, 1)[0] ?? "";
  return {
    indent: indentStr.length,
    marker,
    fenceLength: fence.length,
    info: info.trim(),
    rawLanguage,
    language: rawLanguage || "代码",
  };
}

/**
 * 判定闭合围栏行状态：
 * - "close": 标准闭合围栏（0-3 空格 + >= fenceLength 个同字符 + 仅尾部空格，与 marked@18.1.1 Ce 正则精确一致）；
 * - "ambiguous": 含尾部 Tab 或混合反引号/波浪线（回退通用 marked 解析器，避免细微正则差异）；
 * - "none": 普通代码行。
 */
export function classifyFenceCloseLine(line: string, marker: "`" | "~", fenceLength: number): "close" | "ambiguous" | "none" {
  if (line.length > 0 && line[0] === "\t") return "none";
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i++;
  let count = 0;
  while (i < line.length && line[i] === marker) {
    count++;
    i++;
  }
  if (count < fenceLength) return "none";
  if (i === line.length) return "close";
  let sawMixedFenceChar = false;
  let sawTab = false;
  while (i < line.length) {
    const ch = line[i];
    if (ch === " ") {
      i++;
      continue;
    }
    if (ch === "\t") {
      sawTab = true;
      i++;
      continue;
    }
    if (ch === "`" || ch === "~") {
      sawMixedFenceChar = true;
      i++;
      continue;
    }
    return "none";
  }
  if (sawMixedFenceChar || sawTab) return "ambiguous";
  return "close";
}

function stripLeadingSpaces(line: string, maxSpaces: number): string {
  if (maxSpaces <= 0 || !line) return line;
  let removed = 0;
  while (removed < maxSpaces && removed < line.length && line[removed] === " ") {
    removed++;
  }
  return removed > 0 ? line.slice(removed) : line;
}

/**
 * 初始化 CodePrefix 检查点：开围栏行仅走一次通用 marked 解析器获取权威 lang（含反斜杠转义解码）。
 */
export function tryCreateCodePrefixCheckpoint(
  sourceText: string,
  boundaryOffset: number,
  resolveAuthoritativeLang: (openLineWithNewline: string) => { readonly rawLanguage: string; readonly safeDataCodeLang: string } | null,
): CodePrefixCheckpoint | null {
  let pos = boundaryOffset;
  if (pos < sourceText.length && sourceText.charCodeAt(pos) === 0xfeff) return null;

  // 跳过边界后的纯空格空行（遇 Tab 立即回退通用解析器）
  while (pos < sourceText.length) {
    const nl = sourceText.indexOf("\n", pos);
    const lineEnd = nl >= 0 ? nl : sourceText.length;
    const line = sourceText.slice(pos, lineEnd);
    if (line.includes("\t")) return null;
    if (line.trim() === "" && nl >= 0) {
      pos = nl + 1;
      continue;
    }
    break;
  }

  const firstNl = sourceText.indexOf("\n", pos);
  // 开围栏行尚未收到换行符时暂不进入 CodePrefix（待 info string 完整后一次解析）
  if (firstNl < 0) return null;

  const openLine = sourceText.slice(pos, firstNl);
  const parsed = parseCodeFenceOpen(openLine);
  if (!parsed) return null;

  const auth = resolveAuthoritativeLang(`${openLine}\n`);
  if (!auth) return null;

  const bodyStartOffset = firstNl + 1;
  return Object.freeze({
    startOffset: pos,
    openIndent: parsed.indent,
    marker: parsed.marker,
    fenceLength: parsed.fenceLength,
    info: parsed.info,
    rawLanguage: auth.rawLanguage,
    safeDataCodeLang: auth.safeDataCodeLang,
    language: auth.rawLanguage || "代码",
    bodyStartOffset,
    committedEndOffset: bodyStartOffset,
    committedLines: EMPTY_STRING_ARRAY,
    codeParts: EMPTY_CODE_PARTS,
    permanentlyClosed: false,
    closedEndOffset: bodyStartOffset,
    closedFenceRaw: "",
  });
}

function buildCodeFenceState(
  sourceText: string,
  checkpoint: CodePrefixCheckpoint,
  closed: boolean,
  endOffset: number,
  partialTailLine: string | null,
): CodeFenceState {
  const codeText = joinCodePartsText(checkpoint.codeParts, partialTailLine);
  const isMermaid = closed && checkpoint.rawLanguage.toLowerCase() === "mermaid";
  return Object.freeze({
    startOffset: checkpoint.startOffset,
    endOffset,
    marker: checkpoint.marker,
    fenceLength: checkpoint.fenceLength,
    info: checkpoint.info,
    rawLanguage: checkpoint.rawLanguage,
    safeDataCodeLang: checkpoint.safeDataCodeLang,
    language: checkpoint.language,
    closed,
    isMermaid,
    raw: sourceText.slice(checkpoint.startOffset, endOffset),
    codeText,
    committedLines: checkpoint.committedLines,
    partialTailLine,
    codeParts: checkpoint.codeParts,
  });
}

/**
 * NSH PR #4216 行级增量推进：
 * - 仅扫描 sourceText.slice(checkpoint.committedEndOffset)；
 * - 仅将已收到 \n 的完整代码行写入 checkpoint.committedLines 与 256/16/tail CodeParts；
 * - 未收到 \n 的末尾行作为 partialTailLine 展示（不推进 committedEndOffset），若其恰似闭合围栏则与 marked 同步呈现 closed=true；
 * - 闭合后仅允许空白行继续留在检查点；一旦出现非空块，返回 nextNonBlankOffset 供上层结算或回退通用解析。
 */
export function advanceCodePrefixCheckpoint(sourceText: string, checkpoint: CodePrefixCheckpoint): CodePrefixAdvanceResult {
  if (checkpoint.permanentlyClosed) {
    let pos = checkpoint.closedEndOffset;
    let sawBlankLine = false;
    while (pos < sourceText.length) {
      const nl = sourceText.indexOf("\n", pos);
      const lineEnd = nl >= 0 ? nl : sourceText.length;
      const line = sourceText.slice(pos, lineEnd);
      if (line.trim() === "") {
        if (nl >= 0) {
          sawBlankLine = true;
          pos = nl + 1;
          continue;
        }
        // 末尾纯空格无换行，仍是纯空白尾部
        pos = sourceText.length;
        break;
      }
      // 闭合后出现非空块：通知上层（有空行可安全推进 boundary 结算，否则退回通用解析器）
      return {
        kind: "fallback",
        checkpoint,
        state: buildCodeFenceState(sourceText, checkpoint, true, checkpoint.closedEndOffset, null),
        hasTrailingBlankLineAfterClose: sawBlankLine,
        nextNonBlankOffset: pos,
      };
    }

    return {
      kind: "matched",
      checkpoint,
      state: buildCodeFenceState(sourceText, checkpoint, true, checkpoint.closedEndOffset, null),
    };
  }

  let pos = checkpoint.committedEndOffset;
  let committedEndOffset = pos;
  let appendedLines: string[] | null = null;
  let partialTailLine: string | null = null;
  let closed = false;
  let permanentlyClosed = false;
  let closedEndOffset = sourceText.length;
  let closedFenceRaw = "";

  while (pos < sourceText.length) {
    const nl = sourceText.indexOf("\n", pos);
    const hasNewline = nl >= 0;
    const lineEnd = hasNewline ? nl : sourceText.length;
    const rawLine = sourceText.slice(pos, lineEnd);

    // 含缩进剥离时遇前导 Tab 保守退回通用解析器，对齐 CommonMark 制表位展开规则
    if (checkpoint.openIndent > 0 && rawLine.length > 0 && rawLine[0] === "\t") {
      return { kind: "fallback" };
    }

    const closeKind = classifyFenceCloseLine(rawLine, checkpoint.marker, checkpoint.fenceLength);
    if (closeKind === "ambiguous") {
      return { kind: "fallback" };
    }
    if (closeKind === "close") {
      closed = true;
      closedEndOffset = hasNewline ? nl + 1 : sourceText.length;
      closedFenceRaw = rawLine;
      if (hasNewline) {
        permanentlyClosed = true;
        committedEndOffset = closedEndOffset;
      }
      break;
    }

    const stripped = stripLeadingSpaces(rawLine, checkpoint.openIndent);
    if (hasNewline) {
      if (!appendedLines) appendedLines = [];
      appendedLines.push(stripped);
      pos = nl + 1;
      committedEndOffset = pos;
    } else {
      // 末尾未收换行半行：不固化进 committedLines，也不推进 committedEndOffset
      partialTailLine = stripped;
      break;
    }
  }

  const unchangedPrefix = checkpoint.committedLines.length;
  const nextCommittedLines = appendedLines ? Object.freeze([...checkpoint.committedLines, ...appendedLines]) : checkpoint.committedLines;
  const nextParts = appendedLines ? appendCodeLines(checkpoint.codeParts, nextCommittedLines, unchangedPrefix) : checkpoint.codeParts;

  const nextCheckpoint: CodePrefixCheckpoint = Object.freeze({
    ...checkpoint,
    committedEndOffset,
    committedLines: nextCommittedLines,
    codeParts: nextParts,
    permanentlyClosed,
    closedEndOffset: permanentlyClosed ? closedEndOffset : sourceText.length,
    closedFenceRaw: permanentlyClosed ? closedFenceRaw : "",
  });

  // 如果本步刚刚永久闭合且后面紧跟更多内容，再扫描闭合后尾部
  if (permanentlyClosed && closedEndOffset < sourceText.length) {
    return advanceCodePrefixCheckpoint(sourceText, nextCheckpoint);
  }

  const stateEndOffset = closed ? closedEndOffset : sourceText.length;
  return {
    kind: "matched",
    checkpoint: nextCheckpoint,
    state: buildCodeFenceState(sourceText, nextCheckpoint, closed, stateEndOffset, closed ? null : partialTailLine),
  };
}
