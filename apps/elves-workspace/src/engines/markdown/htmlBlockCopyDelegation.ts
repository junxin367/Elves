import { copyText } from "@elves/ui/lib/clipboard";
import { createLinearSvgElement } from "./markdown";

const WRAP_TEXT_SVG_PATH = "M3 6h18M3 11h14a4 4 0 0 1 0 8h-4m3-3-3 3 3 3M3 17h4";
const MAX_WRAPPED_CODE_BLOCK_KEYS = 512;

/**
 * R36-2（OPT-047）：跨虚拟列表卸载重挂与含媒体 HtmlBlockView 刷新保留单块围栏代码折行状态的 LRU 记忆集合（容量 512）。
 * 空作用域键（如独立裸单测）绝不读写本集合，避免跨测试串扰。
 */
const wrappedCodeBlockKeys = new Map<string, true>();

export function isCodeBlockWrapped(key: string): boolean {
  if (!key || !wrappedCodeBlockKeys.has(key)) return false;
  wrappedCodeBlockKeys.delete(key);
  wrappedCodeBlockKeys.set(key, true);
  return true;
}

export function setCodeBlockWrapped(key: string, wrapped: boolean): void {
  if (!key) return;
  if (!wrapped) {
    wrappedCodeBlockKeys.delete(key);
    return;
  }
  wrappedCodeBlockKeys.delete(key);
  wrappedCodeBlockKeys.set(key, true);
  if (wrappedCodeBlockKeys.size > MAX_WRAPPED_CODE_BLOCK_KEYS) {
    const oldest = wrappedCodeBlockKeys.keys().next().value;
    if (oldest !== undefined) wrappedCodeBlockKeys.delete(oldest);
  }
}

export function clearWrappedCodeBlocks(): void {
  wrappedCodeBlockKeys.clear();
}

function createWrapTextIconNode(): HTMLSpanElement {
  const wrap = document.createElement("span");
  wrap.className = "code-wrap-icon";
  wrap.setAttribute("aria-hidden", "true");
  const svg = createLinearSvgElement([WRAP_TEXT_SVG_PATH], true);
  if (svg) wrap.appendChild(svg);
  return wrap;
}

function resolveOwnedCodeBlockForButton(container: HTMLElement, button: HTMLButtonElement): HTMLElement | null {
  if (!container.contains(button)) return null;
  const header = button.closest<HTMLElement>(".code-header");
  if (!header || !container.contains(header)) return null;
  const block = header.closest<HTMLElement>(".code-block");
  if (!block || !container.contains(block) || header.parentElement !== block) return null;
  return block;
}

function listOwnedWrapButtons(container: HTMLElement): HTMLButtonElement[] {
  const list: HTMLButtonElement[] = [];
  for (const button of container.querySelectorAll<HTMLButtonElement>(".code-block > .code-header button.code-wrap-toggle")) {
    if (resolveOwnedCodeBlockForButton(container, button)) list.push(button);
  }
  return list;
}

/**
 * 为 `HtmlBlockView` 内嵌套围栏代码块的「换行」按钮补齐与 `CodeBlockView` 一致的无障碍属性、图标与折行状态同步（OPT-047）：
 * - 用户要求：会话正文与 Markdown 文档中的围栏代码块统一在复制按钮左侧提供单块换行开关，外观与交互对齐后台任务详情；
 * - 嵌套块经 DOMPurify 净化后由本函数以纯 DOM API 补齐 `aria-label`、`aria-pressed` 与 `wrapText` SVG 图标（零行内样式属性）；
 * - R36-2：提供 `getWrapKeyPrefix` 时按嵌套块序号从 `wrappedCodeBlockKeys` LRU 恢复折行态，虚拟列表重挂与含媒体刷新均不丢失。
 */
export function enhanceHtmlBlockCodeWrapButtons(container: HTMLElement, getWrapKeyPrefix?: () => string): void {
  if (!container?.querySelectorAll) return;
  const prefix = getWrapKeyPrefix?.() ?? "";
  const buttons = listOwnedWrapButtons(container);
  for (let idx = 0; idx < buttons.length; idx += 1) {
    const button = buttons[idx]!;
    const block = resolveOwnedCodeBlockForButton(container, button);
    if (!block) continue;
    const storageKey = prefix ? `${prefix}::${idx}` : "";
    const pressed = storageKey ? isCodeBlockWrapped(storageKey) : button.getAttribute("aria-pressed") === "true" || block.classList.contains("is-wrapped");
    button.setAttribute("aria-label", "自动换行");
    button.setAttribute("title", "自动换行");
    button.setAttribute("aria-pressed", pressed ? "true" : "false");
    button.dataset.variant = pressed ? "accent" : "secondary";
    button.dataset.size = "sm";
    block.classList.toggle("is-wrapped", pressed);
    if (button.dataset.wrapEnhanced !== "true" || !button.querySelector(".code-wrap-icon")) {
      const labelText = (button.textContent || "换行").trim() || "换行";
      const labelSpan = document.createElement("span");
      labelSpan.textContent = labelText;
      button.replaceChildren(createWrapTextIconNode(), labelSpan);
      button.dataset.wrapEnhanced = "true";
    }
  }
}

/**
 * 为 `HtmlBlockView`（列表 `<ul>/<ol>` 与引用块 `<blockquote>` 内嵌套代码块）挂载单次容器级点击事件委托（UI-038 & OPT-047）：
 * - 严格校验点击链路 `button.(copy-code|code-wrap-toggle)` -> `.code-header` -> `.code-block` 均位于目标容器内，避免 `.code-header` 外伪造按钮误触发；
 * - 流式 HTML 补丁更新期间零重绑；回调经延迟读取函数获取，满足 React Compiler `E15.coreFileBailouts === 0` 约束；
 * - 换行切换仅改当前 `.code-block` 的 `.is-wrapped` 类名、同步写入 `wrappedCodeBlockKeys` LRU 并触发非吸收重排信号，复制始终读取原始 `codeEl.textContent`。
 */
export function bindHtmlBlockCodeCopyDelegation(
  container: HTMLElement,
  getOnCopyCode: () => ((code: string, language: string) => void) | undefined,
  getOnToggleWrap?: () => (() => void) | undefined,
  getWrapKeyPrefix?: () => string,
): () => void {
  const handleClick = (event: MouseEvent) => {
    if (event.button > 0) return;
    const rawTarget = event.target;
    const targetEl = rawTarget instanceof Element ? rawTarget : rawTarget instanceof Node ? rawTarget.parentElement : null;

    const wrapButton = targetEl?.closest<HTMLButtonElement>("button.code-wrap-toggle") ?? null;
    if (wrapButton) {
      const block = resolveOwnedCodeBlockForButton(container, wrapButton);
      if (!block) return;
      const nextWrapped = !block.classList.contains("is-wrapped");
      block.classList.toggle("is-wrapped", nextWrapped);
      wrapButton.setAttribute("aria-pressed", nextWrapped ? "true" : "false");
      wrapButton.dataset.variant = nextWrapped ? "accent" : "secondary";
      const prefix = getWrapKeyPrefix?.() ?? "";
      if (prefix) {
        const idx = listOwnedWrapButtons(container).indexOf(wrapButton);
        if (idx >= 0) setCodeBlockWrapped(`${prefix}::${idx}`, nextWrapped);
      }
      event.preventDefault();
      event.stopPropagation();
      getOnToggleWrap?.()?.();
      return;
    }

    const button = targetEl?.closest<HTMLButtonElement>("button.copy-code") ?? null;
    if (!button) return;
    const block = resolveOwnedCodeBlockForButton(container, button);
    if (!block) return;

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
