/**
 * 统一引用与芯片标签水平溢出检测器（quoteOverflowObserver.ts）：
 * - 用户要求（2026-12-22）：编辑区与会话内容中的全部引用、行内芯片及附件标签（编辑器/正文行内短引用、
 *   输入框顶部引用胶囊、已发送气泡顶部引用条、@文件/目录、Skill/目标/定时、引用预览浮层标题与路径、
 *   纯文本降级外部芯片、已发送文件胶囊及待发送附件文件名）统一取消 "..." 省略号，
 *   改为 12px → 35%（alpha 0.35）右侧线性透明度渐隐（CSS mask-image）；
 * - 仅当标签文本实际发生水平溢出（scrollWidth > clientWidth + 1）时写入 data-quote-overflow="true"，
 *   未溢出的短文案保持 100% 实色清晰，不发生误淡出；
 * - 同时复用覆盖右侧标签页标题 .workspace-reader-tab-title（其在 workspace-app.css 单独使用 16px → transparent 渐隐）；
 * - 挂在工作区根容器与 Portal 引用预览浮层头部，零重复逻辑覆盖 React 组件、ProseMirror 原子节点与 Markdown HTML 渲染节点。
 */

export const QUOTE_FADE_LABEL_SELECTOR =
  ".inline-skill-name, .inline-file-name, .inline-quote-label, .quote-pill-label, .message-quote-label, .quote-preview-title, .quote-preview-path, .user-file-attachment-label, .composer-attachment-caption, .workspace-reader-tab-title";
export const QUOTE_OVERFLOW_ATTR = "data-quote-overflow";
const OVERFLOW_TOLERANCE_PX = 1;

/** 同步单个引用文本节点的溢出标记，返回当前是否溢出。 */
export function syncQuoteLabelOverflow(el: HTMLElement): boolean {
  const clientWidth = el.clientWidth;
  const scrollWidth = el.scrollWidth;
  const overflowing = clientWidth > 0 && scrollWidth > clientWidth + OVERFLOW_TOLERANCE_PX;
  const current = el.getAttribute(QUOTE_OVERFLOW_ATTR) === "true";
  if (overflowing && !current) {
    el.setAttribute(QUOTE_OVERFLOW_ATTR, "true");
  } else if (!overflowing && el.hasAttribute(QUOTE_OVERFLOW_ATTR)) {
    el.removeAttribute(QUOTE_OVERFLOW_ATTR);
  }
  return overflowing;
}

/** 批量同步容器内全部引用文本节点的溢出状态，返回溢出节点数。 */
export function syncQuoteOverflowInRoot(root: ParentNode | null | undefined): number {
  if (!root || typeof root.querySelectorAll !== "function") return 0;
  const nodes = root.querySelectorAll<HTMLElement>(QUOTE_FADE_LABEL_SELECTOR);
  let overflowCount = 0;
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (node && syncQuoteLabelOverflow(node)) overflowCount += 1;
  }
  return overflowCount;
}

function collectQuoteLabelsFromNode(node: Node, bucket: Set<HTMLElement>): void {
  if (node.nodeType === 1) {
    const el = node as HTMLElement;
    if (typeof el.matches === "function" && el.matches(QUOTE_FADE_LABEL_SELECTOR)) {
      bucket.add(el);
    }
    if (typeof el.querySelectorAll === "function") {
      const descendants = el.querySelectorAll<HTMLElement>(QUOTE_FADE_LABEL_SELECTOR);
      for (let i = 0; i < descendants.length; i += 1) {
        const child = descendants[i];
        if (child) bucket.add(child);
      }
    }
    return;
  }
  if (node.nodeType === 3) {
    const parent = node.parentElement;
    if (parent && typeof parent.closest === "function") {
      const label = parent.closest<HTMLElement>(QUOTE_FADE_LABEL_SELECTOR);
      if (label) bucket.add(label);
    }
  }
}

/**
 * 在容器根元素上挂载轻量 MutationObserver + ResizeObserver + 字体就绪监听：
 * - 普通流式文本变动不含引用标签节点时 O(1) 跳过，不触碰任何布局属性；
 * - 新增或更新引用标签文本时立即同步判定，避免首帧闪现未渐隐硬切；
 * - 容器缩放、开关侧栏/右侧标签页时合帧 rAF 批量重测。
 */
export function installQuoteOverflowObserver(root: HTMLElement): () => void {
  let disposed = false;
  let rafId: number | null = null;

  const scheduleFullSync = () => {
    if (disposed || rafId !== null) return;
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (!disposed) syncQuoteOverflowInRoot(root);
      });
    } else {
      syncQuoteOverflowInRoot(root);
    }
  };

  syncQuoteOverflowInRoot(root);

  let mutationObserver: MutationObserver | null = null;
  if (typeof MutationObserver === "function") {
    mutationObserver = new MutationObserver(records => {
      if (disposed) return;
      const dirty = new Set<HTMLElement>();
      for (let i = 0; i < records.length; i += 1) {
        const rec = records[i];
        if (!rec) continue;
        if (rec.type === "characterData") {
          collectQuoteLabelsFromNode(rec.target, dirty);
        } else if (rec.type === "childList") {
          for (let j = 0; j < rec.addedNodes.length; j += 1) {
            const added = rec.addedNodes[j];
            if (added) collectQuoteLabelsFromNode(added, dirty);
          }
          collectQuoteLabelsFromNode(rec.target, dirty);
        }
      }
      if (dirty.size === 0) return;
      for (const el of dirty) {
        if (el.isConnected) syncQuoteLabelOverflow(el);
      }
    });
    mutationObserver.observe(root, { childList: true, subtree: true, characterData: true });
  }

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver === "function") {
    resizeObserver = new ResizeObserver(() => scheduleFullSync());
    resizeObserver.observe(root);
  }

  if (typeof document !== "undefined" && document.fonts?.ready && typeof document.fonts.ready.then === "function") {
    void document.fonts.ready.then(() => scheduleFullSync());
  }

  return () => {
    disposed = true;
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    mutationObserver?.disconnect();
    resizeObserver?.disconnect();
  };
}
