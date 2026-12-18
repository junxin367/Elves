// React 19 按块增量 Markdown 视图组件（建于 marked@18.1.1 + dompurify@3.4.17 + NSH 5 算法 + 共享 Shiki 高亮之上）：
// 1. 仅对 DOMPurify 净化后的块级 HTML 使用 dangerouslySetInnerHTML；代码块完全通过 DOM API（textContent + CSS 类名）
//    写入三段式分桶（256 行 / 16 行 / 尾部余行）<span>，零行内 style 属性（满足生产 CSP style-src 'self'）；
// 2. 冻结块（settledBlocks）、表格已完成行与代码块已满桶均按引用 === 严格复用，绝不重渲染（保留划词选区、横向滚动与 Mermaid 图表）；
// 3. 完整保留 6072e9be6 交互：原始代码复制、图片/Mermaid 右键菜单（@elves/ui ContextMenu）、Mermaid 放大预览（@elves/ui Dialog）与源码切换、
//    本地文件链接预热与打开、大 Markdown 文件预览（OPT-029 fileDocument:true）分段解析与按视口挂载。

import { ContextMenu, type ContextMenuItem, type ContextMenuPoint, Icon, type IconName, copyImage } from "@elves/ui";
import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { WorkerDocument } from "../../workers/document/WorkerDocument";
import { type ComputeTarget, workerRuntime } from "../../workers/runtime/workerRuntime";
import { SharedImageLightbox, SharedVideoLightbox } from "../../workspace/media";
import {
  type ShikiCodeHighlightState,
  type ShikiTokenizedLine,
  advanceIncrementalShikiHighlight,
  ensureHighlightAdoptedStyleSheet,
  ensureShikiLanguageLoaded,
  normalizeShikiLanguage,
} from "../highlight/index";
import "../highlight/highlight.css";
import { type RemoteImageAssetLike, type RemoteVideoAssetLike, remoteVideoPattern } from "./attachments";
import { DEFAULT_FRAME_BUDGET_MS, FrameBudgetScheduler } from "./frameScheduler";
import { createIncrementalMarkdownEngine } from "./incrementalEngine";
import {
  type LocalFileMenuOption,
  type LocalFileReferenceBindOptions,
  bindLocalFileReferences,
  prepareMessageImage,
  releaseMermaidBlocks,
  renderMermaidBlocks,
  settleMessageImage,
} from "./markdown";
import "./markdown.css";
import type { ImplicitFileVerdict, InlineQuoteInputLike, SkillDescriptorLike } from "./markdownRenderer";
import { COMPACT_MEDIA_MENU_MIN_WIDTH, type CopyImageResult, type MediaPreviewTarget, resolveImagePreviewTarget } from "./mediaActions";
import type {
  CodeLineBucket,
  CodeMarkdownBlock,
  HtmlMarkdownBlock,
  IncrementalMarkdownEngine,
  IncrementalMarkdownSnapshot,
  MarkdownBlock,
  TableMarkdownBlock,
  TableRowBlock,
} from "./types";

const LONG_FILE_PARSE_THRESHOLD_CHARS = 32 * 1024;
const VIEWPORT_EAGER_BLOCKS = 30;
const VIEWPORT_OBSERVER_ROOT_MARGIN = "600px 0px";

export interface MermaidBlockRenderProps {
  readonly source: string;
  readonly block: CodeMarkdownBlock;
  readonly onCopy: () => void;
}

export interface MarkdownVideoPreviewTarget {
  readonly src: string;
  readonly poster?: string;
  readonly title: string;
}

export interface MarkdownLocalFileContextTarget {
  readonly path: string;
  readonly line: number | null;
  readonly element: HTMLAnchorElement;
}

export interface MarkdownViewProps {
  readonly text: string;
  readonly streaming?: boolean;
  readonly disableSetextHeading?: boolean;
  readonly className?: string;
  readonly onCopyCode?: (code: string, language: string) => void;
  readonly onOpenFileLink?: (path: string, line?: number | null) => void;
  readonly onOpenBrowser?: (path: string, line?: number | null) => void;
  readonly getFileMenuOptions?: (path: string, line: number | null) => readonly LocalFileMenuOption[];
  readonly openFileContextMenu?: LocalFileReferenceBindOptions["openContextMenu"];
  readonly onLocalFileContextMenu?: (event: MouseEvent, target: MarkdownLocalFileContextTarget) => void;
  readonly prefetchFileContextMenu?: (path: string) => void | Promise<void>;
  readonly renderMermaidBlock?: (props: MermaidBlockRenderProps) => ReactNode;
  /** 手动切换 Mermaid 源码/图表视图时触发（UI-021 / A5：递增 nonAbsorbingResizeToken 清零收缩缓冲） */
  readonly onMermaidModeToggle?: () => void;
  readonly onPreviewMedia?: (target: MediaPreviewTarget) => void;
  readonly onPreviewVideo?: (target: MarkdownVideoPreviewTarget) => void;
  readonly onCopyImageStatus?: (result: CopyImageResult) => void;
  readonly userMessage?: boolean;
  readonly fileDocument?: boolean;
  readonly documentTarget?: ComputeTarget;
  readonly documentVisible?: boolean;
  readonly onDocumentReady?: () => void;
  readonly breaks?: boolean;
  readonly skills?: readonly SkillDescriptorLike[];
  readonly slashSkills?: readonly SkillDescriptorLike[];
  readonly skillLink?: ((href: string, text: string) => SkillDescriptorLike | null | undefined) | undefined;
  readonly remoteImages?: readonly RemoteImageAssetLike[];
  readonly remoteVideos?: readonly RemoteVideoAssetLike[];
  readonly inlineQuotes?: readonly InlineQuoteInputLike[];
  readonly verifyImplicitFileRefs?: boolean;
  readonly resolveImplicitFileRef?: (path: string) => ImplicitFileVerdict;
  readonly allowHttpImages?: boolean;
  readonly registeredImages?: ReadonlyMap<string, string>;
  readonly frameBudgetMs?: number;
  readonly viewportMount?: boolean;
}

interface ActiveContextMenuState {
  readonly open: boolean;
  readonly anchorPoint: ContextMenuPoint;
  readonly items: readonly ContextMenuItem[];
  readonly ariaLabel: string;
  readonly minWidth: number;
}

interface MarkdownInteractionCallbacks {
  readonly fileDocument: boolean;
  readonly frameBudgetMs: number;
  readonly onCopyCode?: (code: string, language: string) => void;
  readonly onOpenFileLink?: (path: string, line?: number | null) => void;
  readonly onOpenBrowser?: (path: string, line?: number | null) => void;
  readonly getFileMenuOptions?: (path: string, line: number | null) => readonly LocalFileMenuOption[];
  readonly openFileContextMenu?: LocalFileReferenceBindOptions["openContextMenu"];
  readonly onLocalFileContextMenu?: (event: MouseEvent, target: MarkdownLocalFileContextTarget) => void;
  readonly prefetchFileContextMenu?: (path: string) => void | Promise<void>;
  readonly renderMermaidBlock?: (props: MermaidBlockRenderProps) => ReactNode;
  readonly onMermaidModeToggle?: () => void;
  readonly openManagedContextMenu: (anchor: ContextMenuPoint, items: readonly ContextMenuItem[], ariaLabel: string, minWidth?: number) => () => void;
  readonly openMediaPreview: (target: MediaPreviewTarget) => void;
  readonly openVideoPreview: (target: MarkdownVideoPreviewTarget) => void;
  readonly onCopyImage: (imageOrGetter: HTMLImageElement | (() => HTMLImageElement | null)) => void;
}

function toMenuIconNode(iconName: string | undefined): ReactNode {
  if (!iconName) return undefined;
  const known: Readonly<Record<string, IconName>> = {
    folder: "folder",
    globe: "globe",
    copy: "copy",
    file: "file",
    open: "externalLink",
    externalLink: "externalLink",
    window: "window",
    quote: "quote",
    edit: "edit",
    terminal: "terminal",
  };
  const mapped = known[iconName];
  return mapped ? <Icon name={mapped} size="1em" /> : undefined;
}

function mapLocalFileOptionToContextItem(opt: LocalFileMenuOption): ContextMenuItem {
  return {
    id: opt.value,
    label: opt.label,
    icon: (opt.iconNode as ReactNode | undefined) ?? toMenuIconNode(opt.icon),
    disabled: opt.disabled,
    danger: opt.danger,
    separatorBefore: opt.separatorBefore,
    submenu: opt.submenu ? opt.submenu.map(mapLocalFileOptionToContextItem) : undefined,
    loadSubmenu: opt.loadSubmenu
      ? async ctx => {
          const loaded = await opt.loadSubmenu!(ctx);
          return loaded.map(mapLocalFileOptionToContextItem);
        }
      : undefined,
    peekSubmenu: opt.peekSubmenu
      ? () => {
          const cached = opt.peekSubmenu!();
          return cached ? cached.map(mapLocalFileOptionToContextItem) : null;
        }
      : undefined,
    preloadSubmenu: opt.preloadSubmenu,
    submenuKey: opt.submenuKey,
    submenuWidth: opt.submenuWidth,
    submenuAutoWidth: opt.submenuAutoWidth,
    onSelect: opt.action
      ? () => {
          void opt.action?.();
        }
      : undefined,
  };
}

function resolveAnchorPointFromElement(element: Element | null, position: { x: number; y: number } | null): ContextMenuPoint {
  if (position && Number.isFinite(position.x) && Number.isFinite(position.y)) {
    return { x: position.x, y: position.y };
  }
  const rect = element?.getBoundingClientRect();
  if (rect && (rect.width > 0 || rect.height > 0)) {
    return { x: Math.round(rect.left + 8), y: Math.round(rect.bottom + 4) };
  }
  return { x: 16, y: 16 };
}

function createLocalFileBindOptions(callbacks: MarkdownInteractionCallbacks): LocalFileReferenceBindOptions {
  return {
    openFile: callbacks.onOpenFileLink ? (path, line) => callbacks.onOpenFileLink?.(path, line) : undefined,
    openBrowser: callbacks.onOpenBrowser ? (path, line) => callbacks.onOpenBrowser?.(path, line) : undefined,
    getMenuOptions: callbacks.getFileMenuOptions,
    openContextMenu: callbacks.openFileContextMenu,
    prefetchContextMenu: callbacks.prefetchFileContextMenu,
    allowFilename: callbacks.fileDocument,
    openPopupMenu: (link, options, position) => {
      const point = resolveAnchorPointFromElement(link, position);
      const items: ContextMenuItem[] = options.map(mapLocalFileOptionToContextItem);
      return callbacks.openManagedContextMenu(point, items, "文件引用操作", COMPACT_MEDIA_MENU_MIN_WIDTH);
    },
  };
}

/**
 * 使用纯 DOM API（createElement("span") + className + textContent）向代码分桶 <span> 写入词法着色或纯文本行。
 * 绝不使用 innerHTML 或行内 style 属性。
 */
function renderLinesRangeIntoBucketSpan(
  container: HTMLSpanElement,
  lines: readonly string[],
  highlightedLines: readonly ShikiTokenizedLine[] | null,
  lineStartOffset: number,
  needLeadingNewline: boolean,
  partialTailLine: string | null = null,
): void {
  const fragment = document.createDocumentFragment();
  let wroteAny = false;

  for (let i = 0; i < lines.length; i++) {
    if (wroteAny || needLeadingNewline) {
      fragment.appendChild(document.createTextNode("\n"));
    }
    const rawLine = lines[i] ?? "";
    const globalLineIdx = lineStartOffset + i;
    const hlLine = highlightedLines && globalLineIdx < highlightedLines.length ? highlightedLines[globalLineIdx] : undefined;
    if (hlLine && hlLine.raw === rawLine && hlLine.tokens.length > 0) {
      for (let t = 0; t < hlLine.tokens.length; t++) {
        const tok = hlLine.tokens[t]!;
        if (!tok.text) continue;
        if (!tok.className) {
          fragment.appendChild(document.createTextNode(tok.text));
        } else {
          const span = document.createElement("span");
          span.className = tok.className;
          span.textContent = tok.text;
          fragment.appendChild(span);
        }
      }
    } else if (rawLine) {
      fragment.appendChild(document.createTextNode(rawLine));
    }
    wroteAny = true;
  }

  // 末尾尚未收到换行的半行直接以纯文本追加，不送入 Shiki，避免中途拆词造成闪烁。
  if (partialTailLine !== null) {
    if (wroteAny || needLeadingNewline) {
      fragment.appendChild(document.createTextNode("\n"));
    }
    if (partialTailLine) {
      fragment.appendChild(document.createTextNode(partialTailLine));
    }
  }

  container.replaceChildren(fragment);
}

function flattenBucketsLines(buckets: readonly CodeLineBucket[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < buckets.length; i++) {
    const lines = buckets[i]!.lines;
    for (let j = 0; j < lines.length; j++) {
      out.push(lines[j]!);
    }
  }
  return out;
}

/**
 * 代码块三段式分桶视图（NSH 算法 ⑤ CodeParts）：
 * - 同一个 <pre><code> 内仅存在 major(256行) / minor(16行) / tail(<16行 + 未收换行半行) 三个 <span>；
 * - 仅在语言非空且 Shiki 支持时按需加载语法并按每行 grammarState 增量续高亮（单帧 2ms 预算 + rAF）；
 * - 仅重绘发生变更或刚补色的分桶 <span>，流式输出几乎只更新 tail <span>，完好保护前序选区与横向滚动。
 */
let highlightSequence = 0;

const CodePreBucketsView = memo(function CodePreBucketsView({ block, frameBudgetMs }: { readonly block: CodeMarkdownBlock; readonly frameBudgetMs: number }) {
  const shikiLang = useMemo(() => normalizeShikiLanguage(block.rawLanguage), [block.rawLanguage]);
  const [highlightState, setHighlightState] = useState<ShikiCodeHighlightState | null>(null);
  const [langReady, setLangReady] = useState(false);
  // 至少一个完整的 256 行大桶才值得冷启动；流式已有语法状态时继续增量，不重做前缀。
  const workerLines = block.closed && block.codeParts.majorBuckets.length && typeof Worker === "function" ? block.committedLines : null;

  const majorSpanRef = useRef<HTMLSpanElement | null>(null);
  const minorSpanRef = useRef<HTMLSpanElement | null>(null);
  const tailSpanRef = useRef<HTMLSpanElement | null>(null);

  const hlStateRef = useRef<ShikiCodeHighlightState | null>(null);
  const schedulerRef = useRef<FrameBudgetScheduler | null>(null);
  const majorRenderKeyRef = useRef<{ buckets: readonly CodeLineBucket[] | null; hlCovered: number }>({ buckets: null, hlCovered: -1 });
  const minorRenderKeyRef = useRef<{ buckets: readonly CodeLineBucket[] | null; hasMajor: boolean; hlCovered: number }>({
    buckets: null,
    hasMajor: false,
    hlCovered: -1,
  });
  const tailRenderKeyRef = useRef<{
    tailLines: readonly string[] | null;
    partial: string | null;
    hasPrev: boolean;
    hlCovered: number;
  }>({
    tailLines: null,
    partial: null,
    hasPrev: false,
    hlCovered: -1,
  });

  useEffect(() => {
    const scheduler = new FrameBudgetScheduler({ frameBudgetMs });
    schedulerRef.current = scheduler;
    return () => {
      scheduler.cancel();
      if (schedulerRef.current === scheduler) schedulerRef.current = null;
    };
  }, [frameBudgetMs]);

  // 语言按需动态 import()：仅对写了语言且 Shiki 支持的代码块触发，无代码块或不支持语言时零下载。
  useEffect(() => {
    let active = true;
    if (!shikiLang) {
      setLangReady(false);
      hlStateRef.current = null;
      setHighlightState(null);
      return;
    }
    ensureHighlightAdoptedStyleSheet();
    const controller = new AbortController();
    const loadLocal = () =>
      void ensureShikiLanguageLoaded(block.rawLanguage).then(loaded => {
        if (!active) return;
        setLangReady(Boolean(loaded));
      });
    if (workerLines && !hlStateRef.current) {
      const target = { authEpoch: workerRuntime.authEpoch, scopeKey: "code", targetId: String(++highlightSequence), revision: block.id };
      setLangReady(false);
      setHighlightState(null);
      void workerRuntime.run<ShikiCodeHighlightState>("highlight", target, 1, { lines: workerLines, language: shikiLang }, controller.signal).then(
        result => {
          if (active) setHighlightState(result);
        },
        error => {
          if (active && error.name !== "AbortError") loadLocal();
        },
      );
    } else loadLocal();
    return () => {
      active = false;
      controller.abort();
    };
  }, [block.rawLanguage, shikiLang, workerLines, block.id]);

  // 增量 Shiki 分词（仅处理已收换行的 committedLines，单帧超 2ms 让出并经 rAF 续跑）
  useEffect(() => {
    if (!shikiLang || !langReady) return;
    const scheduler = schedulerRef.current;
    if (!scheduler) return;

    let active = true;
    const runStep = () => {
      if (!active) return;
      const next = advanceIncrementalShikiHighlight(block.committedLines, block.rawLanguage, hlStateRef.current, {
        budgetMs: frameBudgetMs,
      });
      if (!next) return;
      if (next !== hlStateRef.current) {
        hlStateRef.current = next;
        setHighlightState(next);
      }
      if (!next.complete) {
        scheduler.schedule(runStep, `shiki-hl:${block.id}`);
      }
    };

    const current = hlStateRef.current;
    const synced =
      current !== null &&
      current.lang === shikiLang &&
      current.complete &&
      current.lines.length === block.committedLines.length &&
      (block.committedLines.length === 0 || current.lines[block.committedLines.length - 1]?.raw === block.committedLines[block.committedLines.length - 1]);
    if (!synced) {
      scheduler.schedule(runStep, `shiki-hl:${block.id}`);
    }
    return () => {
      active = false;
    };
  }, [block.committedLines, block.id, block.rawLanguage, frameBudgetMs, langReady, shikiLang]);

  // 将 256 行 / 16 行 / 尾部余行增量写入三个分桶 <span>（纯 DOM API，仅触碰变更段）
  useEffect(() => {
    const majorSpan = majorSpanRef.current;
    const minorSpan = minorSpanRef.current;
    const tailSpan = tailSpanRef.current;
    if (!majorSpan || !minorSpan || !tailSpan) return;

    const { majorBuckets, minorBuckets, tailLines } = block.codeParts;
    const hlLines = highlightState && highlightState.lang === shikiLang ? highlightState.lines : null;
    const hlCount = hlLines ? hlLines.length : 0;

    const majorLineCount = majorBuckets.reduce((sum, bucket) => sum + bucket.lines.length, 0);
    const minorStartLine = majorLineCount;
    const minorLineCount = minorBuckets.reduce((sum, bucket) => sum + bucket.lines.length, 0);
    const tailStartLine = majorLineCount + minorLineCount;

    const majorHlCovered = Math.min(hlCount, majorLineCount);
    if (majorRenderKeyRef.current.buckets !== majorBuckets || majorRenderKeyRef.current.hlCovered !== majorHlCovered) {
      if (majorLineCount === 0) {
        majorSpan.replaceChildren();
      } else {
        renderLinesRangeIntoBucketSpan(majorSpan, flattenBucketsLines(majorBuckets), hlLines, 0, false, null);
      }
      majorRenderKeyRef.current = { buckets: majorBuckets, hlCovered: majorHlCovered };
    }

    const hasMajor = majorLineCount > 0;
    const minorHlCovered = Math.max(0, Math.min(hlCount - minorStartLine, minorLineCount));
    if (
      minorRenderKeyRef.current.buckets !== minorBuckets ||
      minorRenderKeyRef.current.hasMajor !== hasMajor ||
      minorRenderKeyRef.current.hlCovered !== minorHlCovered
    ) {
      if (minorLineCount === 0) {
        minorSpan.replaceChildren();
      } else {
        renderLinesRangeIntoBucketSpan(minorSpan, flattenBucketsLines(minorBuckets), hlLines, minorStartLine, hasMajor, null);
      }
      minorRenderKeyRef.current = { buckets: minorBuckets, hasMajor, hlCovered: minorHlCovered };
    }

    const hasPrev = majorLineCount > 0 || minorLineCount > 0;
    const tailHlCovered = Math.max(0, Math.min(hlCount - tailStartLine, tailLines.length));
    if (
      tailRenderKeyRef.current.tailLines !== tailLines ||
      tailRenderKeyRef.current.partial !== block.partialTailLine ||
      tailRenderKeyRef.current.hasPrev !== hasPrev ||
      tailRenderKeyRef.current.hlCovered !== tailHlCovered
    ) {
      if (tailLines.length === 0 && block.partialTailLine === null) {
        tailSpan.replaceChildren();
      } else {
        renderLinesRangeIntoBucketSpan(tailSpan, tailLines, hlLines, tailStartLine, hasPrev, block.partialTailLine);
      }
      tailRenderKeyRef.current = {
        tailLines,
        partial: block.partialTailLine,
        hasPrev,
        hlCovered: tailHlCovered,
      };
    }
  }, [block.codeParts, block.partialTailLine, highlightState, shikiLang]);

  return (
    <pre>
      <code data-highlight-lang={shikiLang || undefined} data-highlight-complete={shikiLang ? (highlightState?.complete ? "true" : "false") : undefined}>
        <span ref={majorSpanRef} data-code-bucket="major" />
        <span ref={minorSpanRef} data-code-bucket="minor" />
        <span ref={tailSpanRef} data-code-bucket="tail" />
      </code>
    </pre>
  );
});

const CodeBlockView = memo(function CodeBlockView({
  block,
  callbacks,
}: {
  readonly block: CodeMarkdownBlock;
  readonly callbacks: MarkdownInteractionCallbacks;
}) {
  const blockRef = useRef<HTMLDivElement | null>(null);

  const handleCopy = useCallback(() => {
    const codeText = block.codeText;
    if (callbacks.onCopyCode) {
      callbacks.onCopyCode(codeText, block.rawLanguage);
    } else if (typeof globalThis.navigator?.clipboard?.writeText === "function") {
      void globalThis.navigator.clipboard.writeText(codeText);
    }
  }, [block.codeText, block.rawLanguage, callbacks]);

  // 闭合的 Mermaid 块走迁移后的 renderMermaidBlocks（按需动态加载 /vendor/mermaid.esm.js，支持源码切换与放大预览）
  useEffect(() => {
    const el = blockRef.current;
    if (!el || !block.isMermaid || callbacks.renderMermaidBlock) return;

    const handleMermaidPreview = (_trigger: HTMLElement, image: HTMLImageElement) => {
      const target = resolveImagePreviewTarget(image, "mermaid");
      if (target) callbacks.openMediaPreview(target);
    };

    const handleContextMenu = (event: MouseEvent) => {
      const targetEl = event.target instanceof Element ? event.target : null;
      const trigger = targetEl?.closest(".mermaid-diagram-trigger, .mermaid-diagram");
      if (!trigger) return;
      event.preventDefault();
      event.stopPropagation();
      const point = { x: event.clientX, y: event.clientY };
      // 用户要求三处图片展示都能复制原图；方案 B 紧凑自适应宽度统一下限 112px，消除 4 字文案右侧空白。
      // 允许 image 传入函数，支持 Mermaid 主题切换替换内部 <img> 后仍准确复制当前最新图表。
      const getCurrentDiagramImg = () => el.querySelector<HTMLImageElement>("img.mermaid-diagram");
      callbacks.openManagedContextMenu(
        point,
        [
          {
            id: "copyImage",
            label: "复制图片",
            icon: <Icon name="copy" size={14} />,
            onSelect: () => callbacks.onCopyImage(getCurrentDiagramImg),
          },
        ],
        "Mermaid 图表操作",
        COMPACT_MEDIA_MENU_MIN_WIDTH,
      );
    };

    const handleMermaidLayout = (change: () => void, options?: { allowShrinkAbsorb?: boolean }) => {
      if (options?.allowShrinkAbsorb === false) {
        callbacks.onMermaidModeToggle?.();
      }
      change();
    };

    el.addEventListener("contextmenu", handleContextMenu);
    renderMermaidBlocks(el, undefined, handleMermaidLayout, handleMermaidPreview);

    return () => {
      el.removeEventListener("contextmenu", handleContextMenu);
      releaseMermaidBlocks(el);
    };
  }, [block.codeText, block.isMermaid, callbacks]);

  const langAttr = block.safeDataCodeLang || undefined;

  if (block.isMermaid && callbacks.renderMermaidBlock) {
    return (
      <div className="code-block mermaid-block" data-code-lang={langAttr}>
        {callbacks.renderMermaidBlock({ source: block.codeText, block, onCopy: handleCopy })}
      </div>
    );
  }

  if (block.isMermaid) {
    return (
      <div ref={blockRef} className="code-block mermaid-block" data-code-lang={langAttr}>
        <div className="code-header">
          <span>{block.language}</span>
          <button className="copy-code" type="button" onClick={handleCopy}>
            复制
          </button>
        </div>
        <pre>
          <code>{block.codeText}</code>
        </pre>
      </div>
    );
  }

  return (
    <div ref={blockRef} className="code-block" data-code-lang={langAttr}>
      <div className="code-header">
        <span>{block.language}</span>
        <button className="copy-code" type="button" onClick={handleCopy}>
          复制
        </button>
      </div>
      <CodePreBucketsView block={block} frameBudgetMs={callbacks.frameBudgetMs} />
    </div>
  );
});

/**
 * 表格已完成行单元（仅渲染 DOMPurify 净化后的 <tr> 内部单元格 HTML；引用 === 不变时 memo 跳过重渲染）。
 */
const TableRowView = memo(function TableRowView({ row }: { readonly row: TableRowBlock }) {
  // 仅允许来自 markdownRenderer.ts DOMPurify 净化后的单元格 HTML
  return <tr dangerouslySetInnerHTML={{ __html: row.trInnerHtml }} />;
});

const TableBlockView = memo(function TableBlockView({
  block,
  callbacks,
}: {
  readonly block: TableMarkdownBlock;
  readonly callbacks: MarkdownInteractionCallbacks;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    bindLocalFileReferences(el, createLocalFileBindOptions(callbacks));
  }, [block.committedRows.length, block.activeRow?.raw, callbacks]);

  const hasBody = block.committedRows.length > 0 || block.activeRow !== null;

  return (
    <div ref={rootRef} className="table-scroll">
      <table>
        {/* 仅允许来自 markdownRenderer.ts DOMPurify 净化后的表头 HTML */}
        <thead dangerouslySetInnerHTML={{ __html: block.theadInnerHtml }} />
        {hasBody ? (
          <tbody>
            {block.committedRows.map(row => (
              <TableRowView key={row.id} row={row} />
            ))}
            {block.activeRow ? <TableRowView key={block.activeRow.id} row={block.activeRow} /> : null}
          </tbody>
        ) : null}
      </table>
    </div>
  );
});

const HtmlBlockView = memo(function HtmlBlockView({
  block,
  callbacks,
}: {
  readonly block: HtmlMarkdownBlock;
  readonly callbacks: MarkdownInteractionCallbacks;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    bindLocalFileReferences(el, createLocalFileBindOptions(callbacks));

    const cleanups: Array<() => void> = [];
    for (const img of el.querySelectorAll<HTMLImageElement>("img.message-image")) {
      prepareMessageImage(img);
      const onDone = () => settleMessageImage(img);
      img.addEventListener("load", onDone);
      img.addEventListener("error", onDone);
      cleanups.push(() => {
        img.removeEventListener("load", onDone);
        img.removeEventListener("error", onDone);
      });
    }

    // 对齐 V-04 & 6072e9be6:attachments.js:842-862（bindMessageVideos）：
    // DOMPurify 净化后为正文视频卡片补齐 aria-haspopup / aria-label 并激活远程封面加载（失败降级暗底占位）。
    for (const button of el.querySelectorAll<HTMLButtonElement>("button.message-video-preview")) {
      const poster = button.querySelector<HTMLImageElement>("img.message-video-poster");
      const cover = button.querySelector<HTMLElement>(".message-video-cover");
      const posterUrl = poster?.getAttribute("data-remote-media") || poster?.getAttribute("src") || "";
      const source = posterUrl.replace(/\/poster$/u, "");
      if (!remoteVideoPattern.test(source) || posterUrl !== `${source}/poster`) continue;
      const name = button.querySelector(".message-video-name")?.textContent?.trim() || "视频";
      button.removeAttribute("title");
      button.setAttribute("aria-haspopup", "dialog");
      button.setAttribute("aria-label", `播放视频：${name}`);
      if (poster) {
        const onPosterLoad = () => {
          if (poster.naturalWidth > 0 && poster.naturalHeight > 0) {
            poster.hidden = false;
            cover?.classList.remove("message-video-cover-empty");
          } else {
            poster.hidden = true;
            cover?.classList.add("message-video-cover-empty");
          }
        };
        const onPosterError = () => {
          poster.hidden = true;
          cover?.classList.add("message-video-cover-empty");
        };
        poster.addEventListener("load", onPosterLoad);
        poster.addEventListener("error", onPosterError);
        if (poster.getAttribute("src") !== posterUrl) {
          poster.src = posterUrl;
        } else if (poster.complete) {
          onPosterLoad();
        }
        cleanups.push(() => {
          poster.removeEventListener("load", onPosterLoad);
          poster.removeEventListener("error", onPosterError);
        });
      }
    }

    const handleClick = (event: MouseEvent) => {
      const targetEl = event.target instanceof Element ? event.target : null;
      const videoButton = targetEl?.closest<HTMLButtonElement>("button.message-video-preview");
      if (videoButton) {
        const poster = videoButton.querySelector<HTMLImageElement>("img.message-video-poster");
        const posterUrl = poster?.getAttribute("data-remote-media") || poster?.getAttribute("src") || "";
        const source = posterUrl.replace(/\/poster$/u, "");
        if (!remoteVideoPattern.test(source) || posterUrl !== `${source}/poster`) return;
        const title = videoButton.querySelector(".message-video-name")?.textContent?.trim() || "视频";
        event.preventDefault();
        event.stopPropagation();
        callbacks.openVideoPreview({ src: source, poster: poster && !poster.hidden ? posterUrl : undefined, title });
        return;
      }

      const imageLink = targetEl?.closest<HTMLAnchorElement>("a.message-image-link");
      if (!imageLink) return;
      const img = imageLink.querySelector<HTMLImageElement>("img.message-image");
      const preview = resolveImagePreviewTarget(img, "image");
      if (!preview) return;
      event.preventDefault();
      callbacks.openMediaPreview(preview);
    };

    const handleContextMenu = (event: MouseEvent) => {
      const targetEl = event.target instanceof Element ? event.target : null;
      const img =
        targetEl?.closest<HTMLImageElement>("img.message-image") ||
        targetEl?.closest("a.message-image-link")?.querySelector<HTMLImageElement>("img.message-image");
      if (img) {
        event.preventDefault();
        event.stopPropagation();
        const point = { x: event.clientX, y: event.clientY };
        callbacks.openManagedContextMenu(
          point,
          [
            {
              id: "copyImage",
              label: "复制图片",
              icon: <Icon name="copy" size={14} />,
              onSelect: () => callbacks.onCopyImage(img),
            },
          ],
          "图片操作",
          COMPACT_MEDIA_MENU_MIN_WIDTH,
        );
        return;
      }

      if (callbacks.onLocalFileContextMenu) {
        const fileAnchor = targetEl?.closest<HTMLAnchorElement>("a.local-file-reference, a.message-file-reference");
        if (fileAnchor) {
          const path = fileAnchor.getAttribute("data-file-path") || fileAnchor.dataset.filePath || "";
          if (path) {
            const rawLine = fileAnchor.getAttribute("data-file-line") || fileAnchor.dataset.fileLine || "";
            const parsedLine = /^\d+$/.test(rawLine) ? Number(rawLine) : null;
            event.preventDefault();
            event.stopPropagation();
            callbacks.onLocalFileContextMenu(event, { path, line: parsedLine, element: fileAnchor });
          }
        }
      }
    };

    el.addEventListener("click", handleClick);
    el.addEventListener("contextmenu", handleContextMenu);
    return () => {
      el.removeEventListener("click", handleClick);
      el.removeEventListener("contextmenu", handleContextMenu);
      for (const cleanup of cleanups) cleanup();
    };
  }, [block.html, callbacks]);

  // 仅允许来自 markdownRenderer.ts DOMPurify 净化后的块级 HTML
  return <div ref={containerRef} className="md-block" dangerouslySetInnerHTML={{ __html: block.html }} />;
});

const MarkdownBlockView = memo(function MarkdownBlockView({
  block,
  callbacks,
}: {
  readonly block: MarkdownBlock;
  readonly callbacks: MarkdownInteractionCallbacks;
}) {
  switch (block.kind) {
    case "code":
      return <CodeBlockView block={block} callbacks={callbacks} />;
    case "table":
      return <TableBlockView block={block} callbacks={callbacks} />;
    case "html":
      return <HtmlBlockView block={block} callbacks={callbacks} />;
  }
});

/**
 * 大 Markdown 文件（OPT-029 fileDocument:true）按视口挂载包装器：
 * 进入近视口（600px 提前量）前仅占位，进入后挂载真实块并保持常驻防回滚闪烁。
 */
const ViewportMountedBlock = memo(function ViewportMountedBlock({
  block,
  eager,
  callbacks,
}: {
  readonly block: MarkdownBlock;
  readonly eager: boolean;
  readonly callbacks: MarkdownInteractionCallbacks;
}) {
  const [mounted, setMounted] = useState(eager);
  const slotRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (eager) {
      setMounted(true);
      return;
    }
    if (mounted) return;
    if (typeof IntersectionObserver !== "function") {
      setMounted(true);
      return;
    }
    const node = slotRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          setMounted(true);
          observer.disconnect();
        }
      },
      { rootMargin: VIEWPORT_OBSERVER_ROOT_MARGIN },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [eager, mounted]);

  if (mounted) {
    return (
      <div className="md-viewport-slot" data-block-id={block.id}>
        <MarkdownBlockView block={block} callbacks={callbacks} />
      </div>
    );
  }

  return <div ref={slotRef} className="md-viewport-slot md-viewport-placeholder" data-block-id={block.id} />;
});

function serializeSkillsSignature(skills: readonly SkillDescriptorLike[] | undefined): string {
  if (!skills || skills.length === 0) return "";
  return skills.map(item => `${item.name}\u001F${item.command ?? ""}\u001F${item.displayName ?? ""}\u001F${item.path}`).join("\u001E");
}

function serializeInlineQuotesSignature(inlineQuotes: readonly InlineQuoteInputLike[] | undefined): string {
  if (!inlineQuotes || inlineQuotes.length === 0) return "";
  return inlineQuotes
    .map(
      item =>
        `${item.placement ?? ""}\u001F${item.promptRange?.[0] ?? ""},${item.promptRange?.[1] ?? ""}\u001F${item.kind ?? ""}\u001F${item.role ?? ""}\u001F${item.preview ?? ""}\u001F${item.text ?? ""}`,
    )
    .join("\u001E");
}

function serializeRemoteImagesSignature(images: readonly RemoteImageAssetLike[] | undefined): string {
  if (!images || images.length === 0) return "";
  return images.map(img => `${img.source ?? ""}\u001F${img.url ?? ""}\u001F${img.name ?? ""}\u001F${img.mime ?? ""}`).join("\u001E");
}

function serializeRemoteVideosSignature(videos: readonly RemoteVideoAssetLike[] | undefined): string {
  if (!videos || videos.length === 0) return "";
  return videos.map(v => `${v.source ?? ""}\u001F${v.url ?? ""}\u001F${v.poster ?? ""}\u001F${v.name ?? ""}`).join("\u001E");
}

function serializeRegisteredImagesSignature(registeredImages: ReadonlyMap<string, string> | undefined): string {
  if (!registeredImages || registeredImages.size === 0) return "";
  return [...registeredImages.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}\u001F${v}`)
    .join("\u001E");
}

function computeMarkdownEngineConfigSignature(params: {
  readonly userMessage: boolean;
  readonly fileDocument: boolean;
  readonly hasSkillLink: boolean;
  readonly verifyImplicitFileRefs: boolean;
  readonly skills: readonly SkillDescriptorLike[] | undefined;
  readonly slashSkills: readonly SkillDescriptorLike[] | undefined;
  readonly inlineQuotes: readonly InlineQuoteInputLike[] | undefined;
  readonly remoteImages: readonly RemoteImageAssetLike[] | undefined;
  readonly remoteVideos: readonly RemoteVideoAssetLike[] | undefined;
  readonly registeredImages: ReadonlyMap<string, string> | undefined;
}): string {
  return [
    params.userMessage ? "1" : "0",
    params.fileDocument ? "1" : "0",
    params.hasSkillLink ? "1" : "0",
    params.verifyImplicitFileRefs ? "1" : "0",
    serializeSkillsSignature(params.skills),
    serializeSkillsSignature(params.slashSkills),
    serializeInlineQuotesSignature(params.inlineQuotes),
    serializeRemoteImagesSignature(params.remoteImages),
    serializeRemoteVideosSignature(params.remoteVideos),
    serializeRegisteredImagesSignature(params.registeredImages),
  ].join("\u001D");
}

function mergeRemoteImages(
  remoteImages: readonly RemoteImageAssetLike[] | undefined,
  registeredImages: ReadonlyMap<string, string> | undefined,
): readonly RemoteImageAssetLike[] {
  const base = remoteImages ? [...remoteImages] : [];
  if (registeredImages && registeredImages.size > 0) {
    for (const [name, url] of registeredImages.entries()) {
      base.push({ source: name, name, url });
    }
  }
  return base;
}

function useMarkdownContent({
  text,
  streaming = false,
  userMessage = false,
  fileDocument = false,
  skills,
  slashSkills,
  skillLink,
  remoteImages,
  remoteVideos,
  inlineQuotes,
  verifyImplicitFileRefs = false,
  resolveImplicitFileRef,
  registeredImages,
  frameBudgetMs = DEFAULT_FRAME_BUDGET_MS,
  viewportMount,
}: MarkdownViewProps) {
  const mergedRemoteImages = useMemo(() => mergeRemoteImages(remoteImages, registeredImages), [remoteImages, registeredImages]);

  // 语义配置签名：仅在配置值真正变化时才重建引擎，避免父组件传入新数组引用导致清空冻结块缓存退化为 O(N)
  const configSignature = useMemo(
    () =>
      computeMarkdownEngineConfigSignature({
        userMessage,
        fileDocument,
        hasSkillLink: typeof skillLink === "function",
        verifyImplicitFileRefs,
        skills,
        slashSkills,
        inlineQuotes,
        remoteImages,
        remoteVideos,
        registeredImages,
      }),
    [userMessage, fileDocument, skillLink, verifyImplicitFileRefs, skills, slashSkills, inlineQuotes, remoteImages, remoteVideos, registeredImages],
  );

  const createEngine = useCallback(
    () =>
      createIncrementalMarkdownEngine({
        userMessage,
        fileDocument,
        skills,
        slashSkills,
        skillLink,
        remoteImages: mergedRemoteImages,
        remoteVideos,
        inlineQuotes,
        verifyImplicitFileRefs,
        resolveImplicitFileRef,
      }),
    [userMessage, fileDocument, skills, slashSkills, skillLink, mergedRemoteImages, remoteVideos, inlineQuotes, verifyImplicitFileRefs, resolveImplicitFileRef],
  );

  const [workerFailed, setWorkerFailed] = useState(false);
  const failDocument = useCallback(() => setWorkerFailed(true), []);
  // 只迁移文件预览；聊天、流式和明确禁用视口挂载的调用保留原增量引擎。
  const useDocumentWorker =
    fileDocument &&
    !userMessage &&
    !streaming &&
    viewportMount !== false &&
    text.length > LONG_FILE_PARSE_THRESHOLD_CHARS &&
    !workerFailed &&
    typeof Worker === "function";
  // 单一惰性初始化：首次挂载仅创建一个引擎并产出首帧快照，后续由 engineRef 直接复用
  const [initialBoot] = useState<{
    readonly signature: string;
    readonly engine: IncrementalMarkdownEngine;
    readonly snapshot: IncrementalMarkdownSnapshot;
    readonly longPending: boolean;
  }>(() => {
    const engine = createEngine();
    if (useDocumentWorker) return { signature: configSignature, engine, snapshot: engine.getSnapshot(), longPending: false };
    if (fileDocument && !streaming && text.length > LONG_FILE_PARSE_THRESHOLD_CHARS) {
      const progress = engine.beginLongParse(text);
      return { signature: configSignature, engine, snapshot: progress.snapshot, longPending: !progress.done };
    }
    return { signature: configSignature, engine, snapshot: engine.update(text, { streaming }), longPending: false };
  });

  const engineRef = useRef<IncrementalMarkdownEngine>(initialBoot.engine);
  const fileEngine = useMemo(
    () => (useDocumentWorker ? (initialBoot.signature === configSignature ? initialBoot.engine : createEngine()) : null),
    [configSignature, createEngine, initialBoot, useDocumentWorker],
  );
  const engineSignatureRef = useRef<string>(initialBoot.signature);
  const schedulerRef = useRef<FrameBudgetScheduler | null>(null);
  const [snapshot, setSnapshot] = useState<IncrementalMarkdownSnapshot>(initialBoot.snapshot);

  useEffect(() => {
    const scheduler = new FrameBudgetScheduler({ frameBudgetMs });
    schedulerRef.current = scheduler;
    return () => {
      scheduler.cancel();
      if (schedulerRef.current === scheduler) schedulerRef.current = null;
    };
  }, [frameBudgetMs]);

  useEffect(() => {
    if (useDocumentWorker) return;
    let active = true;
    const scheduler = schedulerRef.current;
    let engine = engineRef.current;

    if (engineSignatureRef.current !== configSignature) {
      engine = createEngine();
      engineRef.current = engine;
      engineSignatureRef.current = configSignature;
    }

    // 大 Markdown 文件预览（OPT-029）：按安全空行分片，每帧在预算内步进解析，避免长文首屏卡主线程。
    if (fileDocument && !streaming && text.length > LONG_FILE_PARSE_THRESHOLD_CHARS) {
      let rafId: number | null = null;
      const startProgress = engine.beginLongParse(text);
      setSnapshot(startProgress.snapshot);
      if (!startProgress.done) {
        const pump = () => {
          if (!active) return;
          const step = engine.stepLongParse(frameBudgetMs);
          setSnapshot(step.snapshot);
          if (!step.done) {
            rafId = typeof requestAnimationFrame === "function" ? requestAnimationFrame(pump) : (setTimeout(pump, 0) as unknown as number);
          }
        };
        rafId = typeof requestAnimationFrame === "function" ? requestAnimationFrame(pump) : (setTimeout(pump, 0) as unknown as number);
      }
      return () => {
        active = false;
        if (rafId !== null) {
          if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
          else clearTimeout(rafId);
        }
      };
    }

    const current = engine.getSnapshot();
    if (current.source === text && current.streaming === streaming) {
      setSnapshot(prev => (prev === current ? prev : current));
      return;
    }

    const commit = () => {
      if (!active) return;
      const next = engine.update(text, { streaming });
      setSnapshot(prev => (prev === next ? prev : next));
    };

    if (scheduler && streaming) {
      scheduler.schedule(commit, "markdown-stream-update");
    } else {
      commit();
    }
    return () => {
      active = false;
    };
  }, [configSignature, createEngine, fileDocument, frameBudgetMs, streaming, text, useDocumentWorker]);

  return { fileEngine, snapshot, failDocument, frameBudgetMs, fileDocument };
}

/** Elves 增量 Markdown 视图：保留交互、DOM 与安全净化的主线程边界。 */
export function MarkdownView(props: MarkdownViewProps) {
  const { fileEngine, snapshot, failDocument, frameBudgetMs, fileDocument } = useMarkdownContent(props);
  const {
    text,
    streaming = false,
    className,
    onCopyCode,
    onOpenFileLink,
    onOpenBrowser,
    getFileMenuOptions,
    openFileContextMenu,
    onLocalFileContextMenu,
    prefetchFileContextMenu,
    renderMermaidBlock,
    onMermaidModeToggle,
    onPreviewMedia,
    onPreviewVideo,
    onCopyImageStatus,
    documentTarget,
    documentVisible = true,
    onDocumentReady,
    viewportMount,
  } = props;
  const [contextMenuState, setContextMenuState] = useState<ActiveContextMenuState | null>(null);
  const [previewTarget, setPreviewTarget] = useState<MediaPreviewTarget | null>(null);
  const [videoPreviewTarget, setVideoPreviewTarget] = useState<MarkdownVideoPreviewTarget | null>(null);

  const openManagedContextMenu = useCallback(
    (anchor: ContextMenuPoint, items: readonly ContextMenuItem[], ariaLabel: string, minWidth = COMPACT_MEDIA_MENU_MIN_WIDTH) => {
      setContextMenuState({
        open: true,
        anchorPoint: anchor,
        items,
        ariaLabel,
        minWidth,
      });
      return () => {
        setContextMenuState(prev => (prev ? { ...prev, open: false } : null));
      };
    },
    [],
  );

  const openMediaPreview = useCallback(
    (target: MediaPreviewTarget) => {
      if (onPreviewMedia) {
        onPreviewMedia(target);
      } else {
        setPreviewTarget(target);
      }
    },
    [onPreviewMedia],
  );

  const openVideoPreview = useCallback(
    (target: MarkdownVideoPreviewTarget) => {
      if (onPreviewVideo) {
        onPreviewVideo(target);
      } else {
        setVideoPreviewTarget(target);
      }
    },
    [onPreviewVideo],
  );

  // 对齐 I-04：统一经 @elves/ui copyImage 写入剪贴板（内置 Toast 反馈），并兼顾外部 onCopyImageStatus 监听
  const handleCopyImage = useCallback(
    (imageOrGetter: HTMLImageElement | (() => HTMLImageElement | null)) => {
      const target = typeof imageOrGetter === "function" ? imageOrGetter() : imageOrGetter;
      if (!target) {
        onCopyImageStatus?.({ ok: false, message: "图片不可用，无法复制。" });
        return;
      }
      void copyImage(target).then(ok => {
        onCopyImageStatus?.({ ok, message: ok ? "图片已复制" : "图片复制失败，请稍后重试。" });
      });
    },
    [onCopyImageStatus],
  );

  const callbacks = useMemo<MarkdownInteractionCallbacks>(
    () => ({
      fileDocument,
      frameBudgetMs,
      onCopyCode,
      onOpenFileLink,
      onOpenBrowser,
      getFileMenuOptions,
      openFileContextMenu,
      onLocalFileContextMenu,
      prefetchFileContextMenu,
      renderMermaidBlock,
      onMermaidModeToggle,
      openManagedContextMenu,
      openMediaPreview,
      openVideoPreview,
      onCopyImage: handleCopyImage,
    }),
    [
      fileDocument,
      frameBudgetMs,
      onCopyCode,
      onOpenFileLink,
      onOpenBrowser,
      getFileMenuOptions,
      openFileContextMenu,
      onLocalFileContextMenu,
      prefetchFileContextMenu,
      renderMermaidBlock,
      onMermaidModeToggle,
      openManagedContextMenu,
      openMediaPreview,
      openVideoPreview,
      handleCopyImage,
    ],
  );

  const useViewportMounting = viewportMount ?? (fileDocument && snapshot.blocks.length > VIEWPORT_EAGER_BLOCKS);
  const rootClassName = className ? `markdown ${className}` : fileDocument ? "markdown session-files-markdown" : "markdown";

  return (
    <div className={rootClassName} data-streaming={streaming ? "true" : undefined} data-file-document={fileDocument ? "true" : undefined}>
      {fileEngine ? (
        <WorkerDocument
          text={text}
          target={documentTarget}
          visible={documentVisible}
          engine={fileEngine}
          pageSize={VIEWPORT_EAGER_BLOCKS}
          margin={VIEWPORT_OBSERVER_ROOT_MARGIN}
          onFailure={failDocument}
          onReady={onDocumentReady}
          renderBlock={block => <ViewportMountedBlock key={block.id} block={block} eager callbacks={callbacks} />}
        />
      ) : (
        snapshot.blocks.map((block, index) =>
          useViewportMounting ? (
            <ViewportMountedBlock key={block.id} block={block} eager={index < VIEWPORT_EAGER_BLOCKS} callbacks={callbacks} />
          ) : (
            <MarkdownBlockView key={block.id} block={block} callbacks={callbacks} />
          ),
        )
      )}

      {contextMenuState ? (
        <ContextMenu
          open={contextMenuState.open}
          anchorPoint={contextMenuState.anchorPoint}
          items={contextMenuState.items}
          ariaLabel={contextMenuState.ariaLabel}
          minWidth={contextMenuState.minWidth}
          onOpenChange={open => {
            if (!open) setContextMenuState(prev => (prev ? { ...prev, open: false } : null));
          }}
        />
      ) : null}

      {/* 消灭第三套白框兜底弹窗（I-01 / V-04）：未传外部回调时直接复用全站唯一共享透明图片/视频灯箱 */}
      {previewTarget ? (
        <SharedImageLightbox
          open
          onOpenChange={open => {
            if (!open) setPreviewTarget(null);
          }}
          src={previewTarget.src}
          originalSrc={previewTarget.src}
          alt={previewTarget.alt}
          isDiagram={previewTarget.kind === "mermaid"}
          allowSvg={previewTarget.kind === "mermaid"}
        />
      ) : null}

      {videoPreviewTarget ? (
        <SharedVideoLightbox
          open
          src={videoPreviewTarget.src}
          poster={videoPreviewTarget.poster}
          title={videoPreviewTarget.title}
          onClose={() => setVideoPreviewTarget(null)}
        />
      ) : null}
    </div>
  );
}
