import type { Token } from "marked";
import type { MarkdownRendererInstance } from "../../engines/markdown/markdownRenderer";

// 按 6072e9be6 恢复（LP-0744）：旧位置 assets/harness/file-preview.js:40-66，超长单行按 4096 字符切片并保留原逻辑行号映射。
export const VIRTUAL_SOURCE_MAX_ROW_CHARS = 4096;

export interface TextIndex {
  offsets: Uint32Array;
  lineNumbers: Uint32Array;
  maxLineNumber: number;
  widest: number;
}

// 保留 CRLF、单独 CR 和末尾空行的原始偏移，只为虚拟列表实际读取的行创建字符串；超长单行按 cap=4096 切片（避开 UTF-16 代理对拆分）。
export function indexText(text: string, maxRowChars = VIRTUAL_SOURCE_MAX_ROW_CHARS): TextIndex {
  const cap = Number.isFinite(maxRowChars) && maxRowChars > 0 ? Math.floor(maxRowChars) : VIRTUAL_SOURCE_MAX_ROW_CHARS;
  const starts: number[] = [];
  const numbers: number[] = [];
  let widest = 0;
  let width = 0;
  let lineNo = 1;
  for (let pos = 0; pos <= text.length; lineNo += 1) {
    let end = pos;
    while (end < text.length) {
      const code = text.charCodeAt(end);
      if (code === 10 || code === 13) break;
      end += 1;
    }
    let sliceStart = pos;
    do {
      let next = Math.min(sliceStart + cap, end);
      if (next < end && next > sliceStart + 1) {
        const lastCode = text.charCodeAt(next - 1);
        if (lastCode >= 0xd800 && lastCode <= 0xdbff) next -= 1;
      }
      const rowIdx = starts.length;
      starts.push(sliceStart);
      numbers.push(lineNo);
      const segLen = next - sliceStart;
      if (segLen > width) {
        widest = rowIdx;
        width = segLen;
      }
      sliceStart = next;
    } while (sliceStart < end);
    if (end >= text.length) break;
    const nlCode = text.charCodeAt(end);
    pos = nlCode === 13 && text.charCodeAt(end + 1) === 10 ? end + 2 : end + 1;
  }
  return {
    offsets: Uint32Array.from(starts),
    lineNumbers: Uint32Array.from(numbers),
    maxLineNumber: Math.max(1, lineNo),
    widest,
  };
}

export function lineAt(text: string, offsets: Uint32Array, index: number) {
  const start = offsets[index];
  if (start === undefined) return "";
  let end = offsets[index + 1] ?? text.length;
  while (end > start && (text[end - 1] === "\r" || text[end - 1] === "\n")) end--;
  return text.slice(start, end);
}

export interface DocumentPage {
  count: number;
  tokens: Token[];
  links?: Record<string, { href: string | null; title: string | null }>;
}

// 引用定义可在文末，必须使用与正文相同的整份文件词法规则。线程不生成、也不信任 HTML。
export function indexMarkdown(renderer: MarkdownRendererInstance, text: string) {
  const options = { fileDocument: true };
  const prepared = renderer.prepareInput(text, options);
  const tokens = renderer.lexTokens(prepared.cleaned, options);
  const blocks = tokens.filter(token => token.type !== "space" && token.type !== "def");
  const links = Object.fromEntries(Object.entries(tokens.links).map(([name, link]) => [name, { href: link.href, title: link.title ?? null }]));
  return (start: number, size: number): DocumentPage => ({
    count: blocks.length,
    tokens: blocks.slice(start, start + size),
    links: start === 0 ? links : undefined,
  });
}
