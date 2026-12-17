import type { Token } from "marked";
import type { MarkdownRendererInstance } from "../../engines/markdown/markdownRenderer";

export interface TextIndex {
  offsets: Uint32Array;
  widest: number;
}

// 保留 CRLF、单独 CR 和末尾空行的原始偏移，只为虚拟列表实际读取的行创建字符串。
export function indexText(text: string): TextIndex {
  const starts = [0];
  let widest = 0;
  let width = 0;
  for (let i = 0; i <= text.length; i++) {
    const code = text.charCodeAt(i);
    if (i !== text.length && code !== 10 && code !== 13) continue;
    const length = i - starts[starts.length - 1]!;
    if (length > width) {
      widest = starts.length - 1;
      width = length;
    }
    if (code === 13 && text.charCodeAt(i + 1) === 10) i++;
    if (i < text.length) starts.push(i + 1);
  }
  return { offsets: Uint32Array.from(starts), widest };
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
