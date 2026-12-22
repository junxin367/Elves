// 折叠过程摘要行轻量星号强调解析器（零 DOM、零 React 依赖）。
// 用户要求（2026-12-22）：思考摘要行避免引入完整 Markdown 引擎，仅轻量支持 `*` / `**` / `***` 强调标记。

export interface ActivityTitleRun {
  readonly kind: "text" | "em" | "strong" | "strong-em";
  readonly text: string;
}

function findEmphasisClose(text: string, from: number, marker: "***" | "**" | "*"): number {
  const len = marker.length;
  let pos = text.indexOf(marker, from);
  while (pos !== -1) {
    const prev = text[pos - 1];
    const next = text[pos + len];
    // 闭合标记前须为非空白字符，且避免将更长星号串（如 `***`）误判为较短标记的闭合。
    const hasExactBoundary = prev !== undefined && !/\s/u.test(prev) && prev !== "*" && next !== "*";
    if (pos > from && hasExactBoundary) {
      return pos;
    }
    pos = text.indexOf(marker, pos + 1);
  }
  return -1;
}

/** 轻量解析折叠过程摘要行中的成对星号强调标记（`***` / `**` / `*`），未闭合或空白相邻按原文保留。 */
export function parseActivityTitleEmphasis(text: string): readonly ActivityTitleRun[] {
  if (!text || !text.includes("*")) {
    return text ? [{ kind: "text", text }] : [];
  }
  const runs: ActivityTitleRun[] = [];
  let plainStart = 0;
  let i = 0;

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      runs.push({ kind: "text", text: text.slice(plainStart, end) });
    }
  };

  while (i < text.length) {
    if (text[i] === "*") {
      let starCount = 1;
      while (text[i + starCount] === "*") starCount += 1;
      if (starCount <= 3) {
        const marker: "***" | "**" | "*" = starCount === 3 ? "***" : starCount === 2 ? "**" : "*";
        const contentStart = i + starCount;
        const firstInner = text[contentStart];
        if (firstInner !== undefined && !/\s/u.test(firstInner) && firstInner !== "*") {
          const closeIndex = findEmphasisClose(text, contentStart, marker);
          if (closeIndex !== -1) {
            flushPlain(i);
            const kind: ActivityTitleRun["kind"] = starCount === 3 ? "strong-em" : starCount === 2 ? "strong" : "em";
            runs.push({ kind, text: text.slice(contentStart, closeIndex) });
            i = closeIndex + starCount;
            plainStart = i;
            continue;
          }
        }
      }
      // 跳过连续星号整段，避免把 `****` 或未闭合 `***` 的后缀误拆成 `*`/`**`。
      i += starCount;
      continue;
    }
    i += 1;
  }

  flushPlain(text.length);
  return runs;
}

/** 供无障碍标签等纯文本出口去除思考摘要中的成对星号强调标记。 */
export function stripActivityTitleEmphasis(text: string): string {
  if (!text || !text.includes("*")) return text;
  return parseActivityTitleEmphasis(text)
    .map(run => run.text)
    .join("");
}
