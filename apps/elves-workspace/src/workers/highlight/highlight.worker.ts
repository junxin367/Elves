import { advanceIncrementalShikiHighlight, ensureShikiLanguageLoaded } from "../../engines/highlight/sharedHighlighter";

// 只处理已闭合的长代码块。语法状态留在线程内，跨线程只传原文和现有主题的 CSS 类名。
self.onmessage = async ({ data }) => {
  const {
    taskId,
    input: { lines, language },
  } = data;
  try {
    const lang = await ensureShikiLanguageLoaded(language);
    const state = lang && advanceIncrementalShikiHighlight(lines, lang, null, { budgetMs: Infinity });
    if (!state) throw new Error("高亮不可用");
    const result = { ...state, lines: state.lines.map(({ raw, tokens }) => ({ raw, tokens, stateOut: undefined })) };
    self.postMessage({ taskId, result });
  } catch {
    self.postMessage({ taskId, error: true });
  }
};
