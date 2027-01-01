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
const VISIBILITY_REVEAL_ATTRS = ["hidden", "data-keepalive-active", "data-keepalive-visible"] as const;

/** 同步单个引用文本节点的溢出标记，返回当前是否溢出。 */
export function syncQuoteLabelOverflow(el: HTMLElement): boolean {
  const clientWidth = el.clientWidth;
  const scrollWidth = el.scrollWidth;
  const current = el.getAttribute(QUOTE_OVERFLOW_ATTR) === "true";
  // 用户要求（阶段 1 返工 F8）：节点位于隐藏容器（如后台会话 display: none）导致宽度为 0 时，
  // 不清除也不改写既有溢出标记，待重新显示并拥有真实几何宽度后再重新测量。
  if (clientWidth <= 0) {
    return current;
  }
  const overflowing = scrollWidth > clientWidth + OVERFLOW_TOLERANCE_PX;
  if (overflowing && !current) {
    el.setAttribute(QUOTE_OVERFLOW_ATTR, "true");
  } else if (!overflowing && el.hasAttribute(QUOTE_OVERFLOW_ATTR)) {
    el.removeAttribute(QUOTE_OVERFLOW_ATTR);
  }
  return overflowing;
}

/** 先集中读取所有待测节点的水平尺寸，再集中写回溢出属性，避免交替读写触发布局抖动。 */
function syncQuoteLabelsBatch(nodes: Iterable<HTMLElement>): { readonly overflowCount: number; readonly hasZeroWidth: boolean } {
  const pendingWrites: Array<{ readonly el: HTMLElement; readonly overflowing: boolean; readonly current: boolean; readonly hasAttr: boolean }> = [];
  let overflowCount = 0;
  let hasZeroWidth = false;
  for (const el of nodes) {
    if (!el || el.isConnected === false) continue;
    const clientWidth = el.clientWidth;
    const scrollWidth = el.scrollWidth;
    // 用户要求（阶段 1 返工 F8）：隐藏态（display: none）宽度为 0 时跳过写回，不清除既有 data-quote-overflow="true"。
    if (clientWidth <= 0) {
      hasZeroWidth = true;
      continue;
    }
    const overflowing = scrollWidth > clientWidth + OVERFLOW_TOLERANCE_PX;
    if (overflowing) overflowCount += 1;
    const hasAttr = el.hasAttribute(QUOTE_OVERFLOW_ATTR);
    const current = hasAttr && el.getAttribute(QUOTE_OVERFLOW_ATTR) === "true";
    if ((overflowing && !current) || (!overflowing && hasAttr)) {
      pendingWrites.push({ el, overflowing, current, hasAttr });
    }
  }
  for (let i = 0; i < pendingWrites.length; i += 1) {
    const entry = pendingWrites[i]!;
    if (entry.overflowing && !entry.current) {
      entry.el.setAttribute(QUOTE_OVERFLOW_ATTR, "true");
    } else if (!entry.overflowing && entry.hasAttr) {
      entry.el.removeAttribute(QUOTE_OVERFLOW_ATTR);
    }
  }
  return { overflowCount, hasZeroWidth };
}

/** 批量同步容器内全部引用文本节点的溢出状态，返回溢出节点数。 */
export function syncQuoteOverflowInRoot(root: ParentNode | null | undefined): number {
  if (!root || typeof root.querySelectorAll !== "function") return 0;
  const nodes = root.querySelectorAll<HTMLElement>(QUOTE_FADE_LABEL_SELECTOR);
  return syncQuoteLabelsBatch(nodes).overflowCount;
}

function resolveRevealedContainer(rec: MutationRecord): HTMLElement | null {
  if (rec.type !== "attributes" || rec.target.nodeType !== 1) return null;
  const el = rec.target as HTMLElement;
  const attr = rec.attributeName;
  if (attr === "hidden") {
    return el.hasAttribute("hidden") ? null : el;
  }
  if (attr === "data-keepalive-active" || attr === "data-keepalive-visible") {
    return el.getAttribute(attr) === "true" ? el : null;
  }
  return null;
}

/** 仅检查节点本身或其所属的单个引用标签，绝不对父容器向下 querySelectorAll 重扫子树。 */
function collectDirectQuoteLabel(node: Node, bucket: Set<HTMLElement>): void {
  const el = node.nodeType === 1 ? (node as HTMLElement) : node.nodeType === 3 ? node.parentElement : null;
  if (!el || typeof el.closest !== "function") return;
  const label = el.closest<HTMLElement>(QUOTE_FADE_LABEL_SELECTOR);
  if (label) bucket.add(label);
}

function isCodeHighlightSubtreeNode(el: HTMLElement): boolean {
  const tag = el.tagName;
  if (tag === "SPAN") {
    const cls = el.className;
    if (typeof cls === "string" && cls.startsWith("elves-hl-")) return true;
    if (el.hasAttribute("data-code-bucket")) return true;
  }
  return tag === "CODE" || tag === "PRE";
}

function collectQuoteLabelsFromNode(node: Node, bucket: Set<HTMLElement>): void {
  if (node.nodeType === 1) {
    const el = node as HTMLElement;
    // 阶段 4（MUST-7）：跳过 Shiki 代码块分桶/分词 span 与 pre/code 子树（其中永不含引用/芯片标签），消除长会话快滚重挂时数百次无谓 DOM 扫描。
    if (isCodeHighlightSubtreeNode(el)) return;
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
    if (parent && !isCodeHighlightSubtreeNode(parent) && typeof parent.closest === "function") {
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
  let revealRafId: number | null = null;
  const pendingRevealNodes = new Set<HTMLElement>();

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

  const scheduleRevealSync = (nodes: Iterable<HTMLElement>) => {
    if (disposed) return;
    for (const node of nodes) pendingRevealNodes.add(node);
    if (pendingRevealNodes.size === 0 || revealRafId !== null) return;
    if (typeof requestAnimationFrame === "function") {
      revealRafId = requestAnimationFrame(() => {
        revealRafId = null;
        if (disposed || pendingRevealNodes.size === 0) return;
        const batch = Array.from(pendingRevealNodes);
        pendingRevealNodes.clear();
        syncQuoteLabelsBatch(batch);
      });
    } else {
      const batch = Array.from(pendingRevealNodes);
      pendingRevealNodes.clear();
      syncQuoteLabelsBatch(batch);
    }
  };

  syncQuoteOverflowInRoot(root);

  let mutationObserver: MutationObserver | null = null;
  if (typeof MutationObserver === "function") {
    mutationObserver = new MutationObserver(records => {
      if (disposed) return;
      const dirty = new Set<HTMLElement>();
      const revealedLabels = new Set<HTMLElement>();
      for (let i = 0; i < records.length; i += 1) {
        const rec = records[i];
        if (!rec) continue;
        if (rec.type === "characterData") {
          collectDirectQuoteLabel(rec.target, dirty);
        } else if (rec.type === "childList") {
          for (let j = 0; j < rec.addedNodes.length; j += 1) {
            const added = rec.addedNodes[j];
            if (added) collectQuoteLabelsFromNode(added, dirty);
          }
          // 阶段 1-10：只检查新增节点及目标自身所属标签，绝不对变动父容器调用 querySelectorAll 重扫整棵子树
          collectDirectQuoteLabel(rec.target, dirty);
        } else if (rec.type === "attributes") {
          // 阶段 1 返工 F8：仅在隐藏会话/保活容器从 display: none 恢复显示时，定向重测该容器子树内的引用标签
          const revealed = resolveRevealedContainer(rec);
          if (revealed) {
            collectQuoteLabelsFromNode(revealed, revealedLabels);
          }
        }
      }
      // 阶段 3.7（A-06）：可见性恢复（hidden/keepalive 切换）统一走 scheduleRevealSync 延后至 rAF 批测，
      // 避免推栏展开/切签瞬间在微任务里插入整页强制同步布局（24ms+）；新增文本/芯片仍保持同步判定防闪现。
      if (revealedLabels.size > 0) {
        scheduleRevealSync(revealedLabels);
      }
      if (dirty.size === 0) return;
      syncQuoteLabelsBatch(dirty);
    });
    mutationObserver.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: [...VISIBILITY_REVEAL_ATTRS],
    });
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
    if (revealRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(revealRafId);
      revealRafId = null;
    }
    pendingRevealNodes.clear();
    mutationObserver?.disconnect();
    resizeObserver?.disconnect();
  };
}
