import { createMarkdownRenderer } from "../../engines/markdown/markdownRenderer";
import { indexMarkdown, indexText } from "./documentModel";

const renderer = createMarkdownRenderer();
// 最多驻留一份文档；切文件或回收后仅在新视口需要时重新索引。
let cached: { id: number; read: ReturnType<typeof indexMarkdown> } | undefined;

self.onmessage = ({ data }) => {
  const { taskId, input } = data;
  try {
    if (input.kind === "discard") {
      if (cached?.id === input.id) cached = undefined;
      return;
    }
    if (input.kind === "text") {
      const result = indexText(input.text);
      self.postMessage({ taskId, result }, { transfer: [result.offsets.buffer, result.lineNumbers.buffer] });
      return;
    }
    const { id, text, start, size } = input;
    if (cached?.id !== id && typeof text === "string") cached = { id, read: indexMarkdown(renderer, text) };
    const result = cached?.id === id ? cached?.read(start, size) : null;
    self.postMessage({ taskId, result });
  } catch {
    self.postMessage({ taskId, error: true });
  }
};
