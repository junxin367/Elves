import { copyText } from "@elves/ui/lib/clipboard";

/**
 * 为 `HtmlBlockView`（列表 `<ul>/<ol>` 与引用块 `<blockquote>` 内嵌套代码块）挂载单次容器级点击事件委托（UI-038）：
 * - 严格校验点击链路 `button.copy-code` -> `.code-header` -> `.code-block` 均位于目标容器内，避免 `.code-header` 外伪造按钮误触发；
 * - 流式 HTML 补丁更新期间零重绑；回调经 `getOnCopyCode()` 延迟读取，满足 React Compiler `E15.coreFileBailouts === 0` 约束。
 */
export function bindHtmlBlockCodeCopyDelegation(
  container: HTMLElement,
  getOnCopyCode: () => ((code: string, language: string) => void) | undefined,
): () => void {
  const handleClick = (event: MouseEvent) => {
    if (event.button > 0) return;
    const rawTarget = event.target;
    const targetEl = rawTarget instanceof Element ? rawTarget : rawTarget instanceof Node ? rawTarget.parentElement : null;
    const button = targetEl?.closest<HTMLButtonElement>("button.copy-code") ?? null;
    if (!button || !container.contains(button)) return;

    const header = button.closest<HTMLElement>(".code-header");
    if (!header || !container.contains(header)) return;

    const block = header.closest<HTMLElement>(".code-block");
    if (!block || !container.contains(block) || header.parentElement !== block) return;

    const codeEl = block.querySelector<HTMLElement>(":scope > pre > code") ?? block.querySelector<HTMLElement>("pre code");
    if (!codeEl) return;

    const codeText = codeEl.textContent ?? "";
    const rawLang = block.getAttribute("data-code-lang") ?? "";
    event.preventDefault();
    event.stopPropagation();

    const onCopyCode = getOnCopyCode();
    if (onCopyCode) {
      onCopyCode(codeText, rawLang);
    } else {
      void copyText(codeText);
    }
  };

  container.addEventListener("click", handleClick);
  return () => {
    container.removeEventListener("click", handleClick);
  };
}
