// React 19 按块增量 Markdown 视图组件（建于 marked@18.1.1 + dompurify@3.4.17 + NSH 5 算法 + 共享 Shiki 高亮之上）：
// 1. 仅对 DOMPurify 净化后的块级 HTML 使用 dangerouslySetInnerHTML；代码块完全通过 DOM API（textContent + CSS 类名）
//    写入三段式分桶（256 行 / 16 行 / 尾部余行）<span>，零行内 style 属性（满足生产 CSP style-src 'self'）；
// 2. 冻结块（settledBlocks）、表格已完成行与代码块已满桶均按引用 === 严格复用，绝不重渲染（保留划词选区、横向滚动与 Mermaid 图表）；
// 3. 完整保留 6072e9be6 交互：原始代码复制、图片/Mermaid 右键菜单（@elves/ui ContextMenu）、Mermaid 放大预览（@elves/ui Dialog）与源码切换、
//    本地文件链接预热与打开、大 Markdown 文件预览（OPT-029 fileDocument:true）分段解析与按视口挂载。

import { ContextMenu, type ContextMenuItem, type ContextMenuPoint, Icon, type IconName } from "@elves/ui";
import { memo, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { computeFileMentionDisplayMap } from "../../../../../assets/harness/features/composer/file-mentions.js";
import { quoteIconName, quotePreviewText } from "../../../../../assets/harness/features/quotes/model.js";
import {
  commandSkillBackendFromPath,
  isCommandSkillPath,
  isOpenableSkillPath,
  normalizeSkillFilePath,
  skillVisibleName,
} from "../../../../../assets/harness/skill-path.js";
import { notice as protocolNotice } from "../../protocol/ui/host-hooks";
import { WorkerDocument } from "../../workers/document/WorkerDocument";
import { type ComputeTarget, workerRuntime } from "../../workers/runtime/workerRuntime";
import { SharedImageLightbox, SharedVideoLightbox, useImageContextMenu } from "../../workspace/media";
import {
  type ShikiCodeHighlightState,
  type ShikiTokenizedLine,
  advanceIncrementalShikiHighlight,
  ensureHighlightAdoptedStyleSheet,
  ensureShikiLanguageLoaded,
  normalizeShikiLanguage,
} from "../highlight/index";
import "../highlight/highlight.css";
import { type RemoteImageAssetLike, type RemoteVideoAssetLike, remoteImagePattern, remoteVideoPattern } from "./attachments";
import { DEFAULT_FRAME_BUDGET_MS, FrameBudgetScheduler } from "./frameScheduler";
import { createIncrementalMarkdownEngine } from "./incrementalEngine";
import {
  type DeferredLocalFileMenuHost,
  type ImplicitFileRefProberLike,
  type LocalFileMenuOption,
  type LocalFileReferenceBindOptions,
  bindLocalFileReferences,
  createImplicitFileRefResolveOptions,
  createLongPressPointerController,
  getDeferredLocalFileMenuDriver,
  prepareMessageImage,
  releaseMermaidBlocks,
  renderMermaidBlocks,
  resolvePendingFileReferencesInRoot,
  settleMessageImage,
  withStableMessageLayout,
} from "./markdown";
import "./markdown.css";
import type { ImplicitFileVerdict, InlineQuoteInputLike, SkillDescriptorLike } from "./markdownRenderer";
import {
  COMPACT_MEDIA_MENU_MIN_WIDTH,
  type CopyImageResult,
  type ImageWithRecovery,
  type MediaPreviewTarget,
  formatVideoPreviewAriaLabel,
  loadAttachmentThumbnail,
  loadVideoPoster,
  mountMermaidBlockWithRoot,
  resolveImagePreviewTarget,
} from "./mediaActions";
import { buildSettledMarkdownCacheKey, peekSettledMarkdownSnapshot, storeSettledMarkdownSnapshot } from "./settledSnapshotCache";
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
// 对齐 6072e9be6 media.js:899-906 同步 bindMarkdownSubtree 时序：浏览器环境下在绘制前同步完成图标前置与链接增强，SSR 环境安全回退 useEffect。
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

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

export type MediaPreviewTargetWithTrigger = MediaPreviewTarget & {
  readonly trigger?: HTMLElement | null;
};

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
  readonly onOpenSkillFile?: (path: string) => void | Promise<void>;
  readonly onActivateInlineQuote?: (quote: InlineQuoteInputLike) => void | Promise<void>;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onOpenBrowser?: (path: string, line?: number | null) => void;
  readonly getFileMenuOptions?: (path: string, line: number | null, trigger?: HTMLAnchorElement | null) => readonly LocalFileMenuOption[];
  readonly openFileContextMenu?: LocalFileReferenceBindOptions["openContextMenu"];
  readonly onLocalFileContextMenu?: (event: MouseEvent, target: MarkdownLocalFileContextTarget) => void;
  readonly prefetchFileContextMenu?: (path: string) => void | Promise<void>;
  readonly renderMermaidBlock?: (props: MermaidBlockRenderProps) => ReactNode;
  /** 手动切换 Mermaid 源码/图表视图时触发（UI-021 / A5：递增 nonAbsorbingResizeToken 清零收缩缓冲） */
  readonly onMermaidModeToggle?: () => void;
  readonly onPreviewMedia?: (target: MediaPreviewTarget) => void;
  readonly onPreviewVideo?: (target: MarkdownVideoPreviewTarget) => void;
  readonly onCopyImageStatus?: (result: CopyImageResult) => void;
  /** 按 6072e9be6 恢复（LP-0610）：直接接收 localFileMenuController 的路径存在性探活器（含 workspacePathsExist 能力门控） */
  readonly implicitFileRefProber?: ImplicitFileRefProberLike;
  /** 按 6072e9be6 恢复（LP-0622）：正文图片失败重试占位点击触发单轮异步重读，支持会话归属守卫与 mediaReadVersion 推进自动重载 */
  readonly onRetryMedia?: (
    source: string,
    alt: string,
  ) =>
    | void
    | boolean
    | { readonly url?: string; readonly mime?: string }
    | null
    | Promise<boolean | { readonly url?: string; readonly mime?: string } | null | void>;
  readonly retryOwnerKey?: string;
  readonly mediaReadVersion?: number;
  readonly userMessage?: boolean;
  readonly fileDocument?: boolean;
  readonly fileDocumentPath?: string;
  readonly fileDocumentThreadId?: string;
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
  readonly resolveImplicitFileRef?: (path: string, options?: { readonly includeDirectories?: boolean }) => ImplicitFileVerdict;
  /** 按 6072e9be6 恢复（LP-0303）：批量校验工作区路径存在性并原位升级待定隐式文件引用节点 */
  readonly probeImplicitFileRefs?: (
    paths: readonly string[],
    options?: { readonly includeKinds?: boolean },
  ) => Promise<Map<string, ImplicitFileVerdict> | null>;
  readonly implicitFileRefOwnerKey?: string | null;
  /** 工作区级隐式路径存在性缓存作用域键（同工作区跨会话共享，未水合或测试匿名闭包时为空以跳过定态快照缓存） */
  readonly implicitFileRefCacheKey?: string | null;
  readonly isImplicitFileRefOwnerReady?: () => boolean;
  readonly ownsImplicitFileRefOwner?: (ownerKey: string | null) => boolean;
  readonly allowHttpImages?: boolean;
  readonly registeredImages?: ReadonlyMap<string, string>;
  readonly frameBudgetMs?: number;
  readonly viewportMount?: boolean;
}

interface ActiveContextMenuState {
  readonly sessionId: number;
  readonly trigger: HTMLElement | null;
  readonly open: boolean;
  readonly anchorPoint: ContextMenuPoint;
  readonly items: readonly ContextMenuItem[];
  readonly ariaLabel: string;
  readonly minWidth: number;
  readonly keyboardTriggered: boolean;
}

type MarkdownSharedCallbackProps = Pick<
  MarkdownViewProps,
  | "onCopyCode"
  | "onOpenFileLink"
  | "onOpenSkillFile"
  | "onActivateInlineQuote"
  | "onNotice"
  | "inlineQuotes"
  | "onOpenBrowser"
  | "getFileMenuOptions"
  | "openFileContextMenu"
  | "onLocalFileContextMenu"
  | "prefetchFileContextMenu"
  | "resolveImplicitFileRef"
  | "probeImplicitFileRefs"
  | "implicitFileRefOwnerKey"
  | "isImplicitFileRefOwnerReady"
  | "ownsImplicitFileRefOwner"
  | "renderMermaidBlock"
  | "onMermaidModeToggle"
  | "implicitFileRefProber"
  | "onRetryMedia"
  | "retryOwnerKey"
  | "mediaReadVersion"
>;

interface MarkdownInteractionCallbacks extends MarkdownSharedCallbackProps {
  readonly fileDocument: boolean;
  readonly documentVisible: boolean;
  readonly documentVisibleRef: React.RefObject<boolean>;
  readonly frameBudgetMs: number;
  readonly verifyImplicitFileRefs: boolean;
  readonly openManagedContextMenu: (
    anchor: ContextMenuPoint,
    items: readonly ContextMenuItem[],
    ariaLabel: string,
    minWidth?: number,
    trigger?: HTMLElement | null,
    keyboardTriggered?: boolean,
  ) => () => void;
  readonly deferredFileMenuHost: DeferredLocalFileMenuHost;
  readonly openMediaPreview: (target: MediaPreviewTargetWithTrigger) => void;
  readonly openVideoPreview: (target: MarkdownVideoPreviewTarget) => void;
  readonly openImageContextMenu: (event: MouseEvent, targetOrGetter: HTMLImageElement | (() => HTMLImageElement | null), fallbackEl?: Element | null) => void;
  readonly latestRef?: React.RefObject<MarkdownInteractionCallbacks | null>;
}

/**
 * 按 6072e9be6 恢复（LP-0622）：旧位置 assets/harness/features/messages/media.js:213-217。
 * 仅主鼠标左键且无 Ctrl/Meta/Shift/Alt 修饰键时拦截图片链接打开缩放灯箱，其余修饰键点击放行浏览器默认行为。
 */
export function shouldOpenMarkdownImagePreviewClick(event: {
  readonly defaultPrevented?: boolean;
  readonly button?: number;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly shiftKey?: boolean;
  readonly altKey?: boolean;
}): boolean {
  if (event.defaultPrevented) return false;
  if (event.button !== undefined && event.button !== 0) return false;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  return true;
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

// 按 6072e9be6 恢复（LP-0152 / LP-0754）：旧位置 assets/harness/markdown.js:1131-1166；
// 通过动态回调引用确保首次缓存绑定后补齐会话上下文、浏览器回调或异步能力驱动时，已绑定链接始终执行最新菜单回调。
function createLocalFileBindOptions(callbacks: MarkdownInteractionCallbacks): LocalFileReferenceBindOptions {
  const current = () => callbacks.latestRef?.current ?? callbacks;
  const resolveDeferredDriver = () => {
    const cur = current();
    return !cur.openFileContextMenu ? getDeferredLocalFileMenuDriver(cur.getFileMenuOptions) : null;
  };
  const hasContextMenu = () => Boolean(current().openFileContextMenu || resolveDeferredDriver());
  return {
    openFile: current().onOpenFileLink ? (path, line) => current().onOpenFileLink?.(path, line) : undefined,
    openBrowser: current().onOpenBrowser ? (path, line) => current().onOpenBrowser?.(path, line) : undefined,
    getMenuOptions: current().getFileMenuOptions ? (path, line, trigger) => current().getFileMenuOptions?.(path, line, trigger) ?? [] : undefined,
    openContextMenu: hasContextMenu()
      ? (link, path, line, position, onOpened) => {
          const cur = current();
          if (cur.openFileContextMenu) return cur.openFileContextMenu(link, path, line, position, onOpened);
          const driver = getDeferredLocalFileMenuDriver(cur.getFileMenuOptions);
          return driver ? driver(link, path, line, position, cur.deferredFileMenuHost, onOpened) : undefined;
        }
      : undefined,
    prefetchContextMenu: current().prefetchFileContextMenu ? path => current().prefetchFileContextMenu?.(path) : undefined,
    allowFilename: current().fileDocument,
    openPopupMenu: (link, options, position) => {
      const cur = current();
      const point = resolveAnchorPointFromElement(link, position);
      const items: ContextMenuItem[] = options.map(mapLocalFileOptionToContextItem);
      return cur.openManagedContextMenu(point, items, "文件引用操作", COMPACT_MEDIA_MENU_MIN_WIDTH, link, position === null);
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
function useFrameBudgetScheduler(frameBudgetMs: number): React.RefObject<FrameBudgetScheduler | null> {
  const schedulerRef = useRef<FrameBudgetScheduler | null>(null);
  useEffect(() => {
    const scheduler = new FrameBudgetScheduler({ frameBudgetMs });
    schedulerRef.current = scheduler;
    return () => {
      scheduler.cancel();
      if (schedulerRef.current === scheduler) schedulerRef.current = null;
    };
  }, [frameBudgetMs]);
  return schedulerRef;
}

function resolveImplicitFileRefsInElement(
  el: HTMLElement,
  callbacks: MarkdownInteractionCallbacks,
  bindOptions: LocalFileReferenceBindOptions,
  isDisposed: () => boolean,
  extra?: { readonly onSettled?: () => void },
): void {
  const current = resolveLatestMarkdownCallbacks(callbacks);
  if (
    current.fileDocument ||
    !(current.implicitFileRefProber || (current.verifyImplicitFileRefs && (current.probeImplicitFileRefs || current.resolveImplicitFileRef)))
  ) {
    return;
  }
  void resolvePendingFileReferencesInRoot(
    el,
    createImplicitFileRefResolveOptions(
      current.implicitFileRefProber ?? {
        canVerifyPaths: () => resolveLatestMarkdownCallbacks(callbacks).verifyImplicitFileRefs,
        isOwnerReady: current.isImplicitFileRefOwnerReady,
        getOwnerKey: () => resolveLatestMarkdownCallbacks(callbacks).implicitFileRefOwnerKey ?? null,
        ownsKey: key => {
          const latest = resolveLatestMarkdownCallbacks(callbacks);
          if (latest.ownsImplicitFileRefOwner) return latest.ownsImplicitFileRefOwner(key);
          return (latest.implicitFileRefOwnerKey ?? null) === key;
        },
        peekPathExists: (filePath, options) => resolveLatestMarkdownCallbacks(callbacks).resolveImplicitFileRef?.(filePath, options) ?? null,
        probePaths: (paths, options) => resolveLatestMarkdownCallbacks(callbacks).probeImplicitFileRefs?.(paths, options) ?? Promise.resolve(null),
      },
      { bindOptions, isDisposed, ...(extra?.onSettled ? { onSettled: extra.onSettled } : {}) },
    ),
  );
}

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
  const schedulerRef = useFrameBudgetScheduler(frameBudgetMs);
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

  // 将 256 行 / 16 行 / 尾部余行在绘制前增量写入三个分桶 <span>（纯 DOM API，仅触碰变更段，避免代码块首挂载空帧闪烁）
  useIsomorphicLayoutEffect(() => {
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
  const latestCallbacksRef = useRef(callbacks);
  latestCallbacksRef.current = callbacks;
  const hasCustomMermaidRenderer = Boolean(callbacks.renderMermaidBlock);
  const fileDocument = callbacks.fileDocument;

  const handleCopy = useCallback(() => {
    const codeText = block.codeText;
    if (callbacks.onCopyCode) {
      callbacks.onCopyCode(codeText, block.rawLanguage);
    } else if (typeof globalThis.navigator?.clipboard?.writeText === "function") {
      void globalThis.navigator.clipboard.writeText(codeText);
    }
  }, [block.codeText, block.rawLanguage, callbacks]);

  // 按 6072e9be6 恢复（LP-0342）：闭合的 Mermaid 块按各自滚动容器（消息区/文件预览区）独立复用 IntersectionObserver，
  // 监听 data-theme / prefers-color-scheme 自动重绘，文件预览使用自身滚动区布局事务（withStableMessageLayout）。
  // 通过 latestCallbacksRef 读取回调而非依赖整个 callbacks 对象，避免父组件重渲染（如视口切换触发 ResizeObserver 更新 gutter 或开关灯箱）
  // 反复销毁并重建 Mermaid 监听而中途取消手机端触屏长按计时器（LP-0753）。
  useEffect(() => {
    const el = blockRef.current;
    if (!el || !block.isMermaid || hasCustomMermaidRenderer) return;

    const getLatestCallbacks = () => latestCallbacksRef.current.latestRef?.current ?? latestCallbacksRef.current;

    // 按 6072e9be6 恢复（LP-0753）：旧位置 assets/harness/markdown-renderer.js:1271-1294
    // 用户要求会话中的 flowchart 渲染图支持点击放大查看，并与图片、视频查看共用同一个媒体预览容器（#image-preview-dialog）；
    // 使用原生 button 包裹 img 提供键盘访问、焦点归还与右键/长按复制，主题换图时仅替换内部 img 保持触发器稳定。（LP-0753 按 6072e9be6 恢复）
    const handleMermaidPreview = (trigger: HTMLElement, image: HTMLImageElement) => {
      const target = resolveImagePreviewTarget(image, "mermaid");
      if (target) getLatestCallbacks().openMediaPreview({ ...target, trigger });
    };

    const getCurrentDiagramImgFrom = (trigger: Element | null) => () =>
      trigger?.querySelector<HTMLImageElement>("img.mermaid-diagram") ?? el.querySelector<HTMLImageElement>("img.mermaid-diagram");

    // 按 6072e9be6 恢复（LP-0753）：手机/触屏端长按 .mermaid-diagram-trigger 弹出「复制图片」菜单并抑制紧随合成 click 防止误开灯箱。
    const longPress = createLongPressPointerController<PointerEvent>({
      canTrigger: event =>
        (event.pointerType === "touch" || event.pointerType === "pen") &&
        event.isPrimary !== false &&
        event.button === 0 &&
        Boolean((event.target instanceof Element ? event.target : null)?.closest(".mermaid-diagram-trigger, .mermaid-diagram")),
      canOpen: () => Boolean(el.isConnected && el.classList.contains("mermaid-ready")),
      suppressClickOnCancel: true,
      onSuppressClick: untilMs => {
        el.dataset.mermaidClickSuppressedUntil = String(untilMs);
      },
      onClearSuppressClick: () => {
        delete el.dataset.mermaidClickSuppressedUntil;
      },
      onLongPress: ({ x, y, event }) => {
        const targetEl = event.target instanceof Element ? event.target : null;
        const trigger = targetEl?.closest(".mermaid-diagram-trigger") ?? el.querySelector(".mermaid-diagram-trigger");
        if (!trigger) return;
        const syntheticEvent = {
          clientX: x,
          clientY: y,
          button: 0,
          pointerType: event.pointerType || "touch",
          pointerId: event.pointerId,
          target: trigger,
          currentTarget: trigger,
          preventDefault: () => event.preventDefault?.(),
          stopPropagation: () => event.stopPropagation?.(),
        } as unknown as MouseEvent;
        getLatestCallbacks().openImageContextMenu(syntheticEvent, getCurrentDiagramImgFrom(trigger), trigger);
      },
    });

    const handleSuppressedClick = (event: MouseEvent) => {
      const suppressedUntil = Number(el.dataset.mermaidClickSuppressedUntil) || 0;
      if (suppressedUntil > Date.now()) {
        delete el.dataset.mermaidClickSuppressedUntil;
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };

    const handleContextMenu = (event: MouseEvent) => {
      const targetEl = event.target instanceof Element ? event.target : null;
      const trigger = targetEl?.closest(".mermaid-diagram-trigger, .mermaid-diagram");
      if (!trigger) return;
      const alreadyOpened = longPress.wasRecentlyOpened();
      longPress.cancel(true);
      if (alreadyOpened) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      // 用户要求三处图片展示都能复制原图；方案 B 紧凑自适应宽度统一下限 112px，消除 4 字文案右侧空白。（LP-0814 按 6072e9be6 恢复）
      // 允许 image 传入函数，支持 Mermaid 主题切换替换内部 <img> 后仍准确复制当前最新图表。（LP-0814 按 6072e9be6 恢复）
      getLatestCallbacks().openImageContextMenu(event, getCurrentDiagramImgFrom(trigger), trigger);
    };

    el.addEventListener("pointerdown", longPress.handlePointerDown);
    el.addEventListener("pointermove", longPress.handlePointerMove);
    el.addEventListener("pointerup", longPress.handlePointerUp);
    el.addEventListener("pointercancel", longPress.handlePointerCancel);
    el.addEventListener("click", handleSuppressedClick, true);
    el.addEventListener("contextmenu", handleContextMenu);
    const handleMermaidLayout = (
      baseWithLayout: ((change: () => void, options?: { allowShrinkAbsorb?: boolean }) => void) | undefined,
      change: () => void,
      options?: { allowShrinkAbsorb?: boolean },
    ) => {
      if (options?.allowShrinkAbsorb === false) {
        const callbacks = getLatestCallbacks();
        callbacks.onMermaidModeToggle?.();
      }
      if (baseWithLayout) {
        baseWithLayout(change, options);
        return;
      }
      change();
    };
    const unmountMermaid = mountMermaidBlockWithRoot({
      blockEl: el,
      fileDocument,
      isVisible: () => getLatestCallbacks().documentVisibleRef.current,
      renderMermaidBlocks: (node, onRender, withLayout, onPreview) =>
        renderMermaidBlocks(node, onRender, (change, options) => handleMermaidLayout(withLayout, change, options), onPreview),
      releaseMermaidBlocks,
      withStableLayout: withStableMessageLayout,
      onPreview: handleMermaidPreview,
    });

    return () => {
      longPress.cancel(false);
      el.removeEventListener("pointerdown", longPress.handlePointerDown);
      el.removeEventListener("pointermove", longPress.handlePointerMove);
      el.removeEventListener("pointerup", longPress.handlePointerUp);
      el.removeEventListener("pointercancel", longPress.handlePointerCancel);
      el.removeEventListener("click", handleSuppressedClick, true);
      el.removeEventListener("contextmenu", handleContextMenu);
      unmountMermaid();
    };
  }, [block.codeText, block.isMermaid, fileDocument, hasCustomMermaidRenderer]);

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
const TableRowView = memo(function TableRowView({ row, streamingActive = false }: { readonly row: TableRowBlock; readonly streamingActive?: boolean }) {
  // 仅允许来自 markdownRenderer.ts DOMPurify 净化后的单元格 HTML
  return <tr data-streaming-active-block={streamingActive ? "true" : undefined} dangerouslySetInnerHTML={{ __html: row.trInnerHtml }} />;
});

const TableBlockView = memo(function TableBlockView({
  block,
  callbacks,
  streamingActive = false,
}: {
  readonly block: TableMarkdownBlock;
  readonly callbacks: MarkdownInteractionCallbacks;
  readonly streamingActive?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const latestCallbacksRef = useRef<MarkdownInteractionCallbacks>(callbacks);
  latestCallbacksRef.current = callbacks;
  const hasCustomProber = Boolean(callbacks.implicitFileRefProber);

  useIsomorphicLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    let disposed = false;
    const mentionCleanups: Array<() => void> = [];
    const currentCb = resolveLatestMarkdownCallbacks(latestCallbacksRef.current);
    const bindOptions = createLocalFileBindOptions(currentCb);
    const notify = () => resolveLatestMarkdownCallbacks(latestCallbacksRef.current).onNotice;
    bindLocalFileReferences(el, bindOptions);
    // 直接命中工作区缓存或 settledSnapshotCache 产出的 <a>/<span> 提及不含 data-pending-file-path，挂载时即须增强图标、消歧前缀与点击提示。
    mentionCleanups.push(...enhanceMessageFileMentions(el, notify()));
    resolveImplicitFileRefsInElement(el, currentCb, bindOptions, () => disposed, {
      onSettled: () => {
        if (!disposed) {
          mentionCleanups.push(...enhanceMessageFileMentions(el, notify()));
        }
      },
    });
    return () => {
      disposed = true;
      for (const cleanup of mentionCleanups) cleanup();
    };
  }, [
    block.theadInnerHtml,
    block.committedRows.length,
    block.activeRow?.raw,
    callbacks.implicitFileRefOwnerKey,
    callbacks.verifyImplicitFileRefs,
    hasCustomProber,
    streamingActive,
  ]);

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
            {block.activeRow ? <TableRowView key={block.activeRow.id} row={block.activeRow} streamingActive={streamingActive} /> : null}
          </tbody>
        ) : null}
      </table>
    </div>
  );
});

// 按 6072e9be6 恢复（LP-0623 & UI-023 & OPT-011 方案 F）：
// 已发送用户消息气泡内的行内 Skill（方案 J 双层技能卡）、@文件/目录与行内短引用芯片统一与编辑框 prosemirror-prompt.js:72-99 共用单一真源：
// 24×24 画布、1.6 线宽、外层 <span class="inline-*-icon" aria-hidden="true"><svg .../></span> 结构，消除父子双增强器图标不一致。
const SKILL_CARD_CHIP_SVG_PATH =
  '<path d="M8.5 6V5a2 2 0 0 1 2-2h7.5a2 2 0 0 1 2 2v10.5a2 2 0 0 1-2 2h-1"/><rect x="4.5" y="6.5" width="12" height="14.5" rx="2.2"/><path class="skill-card-glow" d="M10.5 10.6c.25 1.85 1 2.6 2.85 2.85-1.85.25-2.6 1-2.85 2.85-.25-1.85-1-2.6-2.85-2.85 1.85-.25 2.6-1 2.85-2.85Z" fill="currentColor" stroke="none"/><path class="skill-card-star" d="M10.5 10.6c.25 1.85 1 2.6 2.85 2.85-1.85.25-2.6 1-2.85 2.85-.25-1.85-1-2.6-2.85-2.85 1.85-.25 2.6-1 2.85-2.85Z"/>';

export const INLINE_CHIP_SVG_PATHS: Readonly<Record<string, string>> = Object.freeze({
  skill: SKILL_CARD_CHIP_SVG_PATH,
  skillCard: SKILL_CARD_CHIP_SVG_PATH,
  folder: '<path d="M3 9V5a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v2"/><path d="M3 10h18l-3 10H3a1 1 0 0 1-1-1Z"/>',
  folderClosed: '<path d="M20 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2Z"/><path d="M2 10h20"/>',
  document: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/>',
  fileChange: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z"/><path d="M14 3v6h6M8 14h8m-4-4v8"/>',
  code: '<path d="m8 7-5 5 5 5m8-10 5 5-5 5m-3-12-2 14"/>',
  quote: '<path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-6l-4 3v-3H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z"/><path d="M10.2 9.2 8.8 13M15.2 9.2 13.8 13"/>',
});

const INLINE_CHIP_SVG_ATTRS: ReadonlyArray<readonly [string, string]> = [
  ["viewBox", "0 0 24 24"],
  ["width", "14"],
  ["height", "14"],
  ["fill", "none"],
  ["stroke", "currentColor"],
  ["stroke-width", "1.6"],
  ["stroke-linecap", "round"],
  ["stroke-linejoin", "round"],
  ["aria-hidden", "true"],
];

export function createInlineChipSvgIcon(iconKey: string, className: string, dataAttr: readonly [string, string]): HTMLElement {
  const pathMarkup = INLINE_CHIP_SVG_PATHS[iconKey] ?? INLINE_CHIP_SVG_PATHS.quote!;
  const wrapper = document.createElement("span");
  wrapper.setAttribute("class", className);
  wrapper.setAttribute("aria-hidden", "true");
  if (wrapper.dataset) {
    wrapper.dataset[dataAttr[0]] = dataAttr[1];
    wrapper.dataset.chipIconSpec = "1.6";
  }
  if (typeof document.createElementNS === "function") {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg") as unknown as HTMLElement;
    for (const [attr, value] of INLINE_CHIP_SVG_ATTRS) {
      svg.setAttribute(attr, value);
    }
    if ("innerHTML" in svg) {
      try {
        svg.innerHTML = pathMarkup;
      } catch {
        // 轻 DOM 测试夹具可能无 innerHTML setter
      }
    }
    wrapper.append(svg);
  }
  return wrapper;
}

// 为可点击行内标签绑定指针按下与 6px 位移/非折叠选区守卫，避免划词复制气泡文本时误触点击动作。（LP-0623 按 6072e9be6 恢复）
export function bindGuardedClick(
  el: Pick<HTMLElement, "addEventListener"> & { readonly removeEventListener?: HTMLElement["removeEventListener"] },
  onActivate: (event: MouseEvent) => void | Promise<void>,
): () => void {
  let pointerDown: { readonly x: number; readonly y: number } | null = null;
  const handlePointerDown = (event: Event) => {
    const pe = event as PointerEvent;
    if (pe.isPrimary === false || pe.button !== 0) return;
    pointerDown = { x: pe.clientX, y: pe.clientY };
  };
  const handleClick = (event: Event) => {
    const me = event as MouseEvent;
    if (me.button > 0) return;
    const down = pointerDown;
    pointerDown = null;
    if (down && Math.hypot(me.clientX - down.x, me.clientY - down.y) > 6) return;
    const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
    if (sel && !sel.isCollapsed) return;
    me.preventDefault();
    me.stopPropagation();
    void onActivate(me);
  };
  el.addEventListener("pointerdown", handlePointerDown);
  el.addEventListener("click", handleClick);
  return () => {
    el.removeEventListener?.("pointerdown", handlePointerDown);
    el.removeEventListener?.("click", handleClick);
  };
}

function renderFileMentionNameInto(nameEl: HTMLElement, display: { readonly prefix?: string; readonly base?: string }): void {
  const prefix = display.prefix || "";
  const base = display.base || "";
  const expectedKey = `${prefix}\0${base}`;
  if (nameEl.dataset?.displayKey === expectedKey) return;
  if (nameEl.dataset) nameEl.dataset.displayKey = expectedKey;
  nameEl.textContent = "";
  if (prefix) {
    const prefixEl = document.createElement("span");
    prefixEl.className = "inline-file-dir-prefix";
    prefixEl.textContent = prefix;
    nameEl.append(prefixEl);
  }
  if (base) {
    nameEl.append(document.createTextNode(base));
  }
}

function bindUnresolvedFileMentionNode(node: HTMLElement, displayPath = "", onNotice?: (message: string, isError?: boolean) => void): (() => void) | null {
  if (!node || node.dataset?.unresolvedFileMentionBound === "true" || typeof node.addEventListener !== "function") return null;
  if (node.dataset) node.dataset.unresolvedFileMentionBound = "true";
  const pathLabel =
    displayPath ||
    (node.dataset?.fileMentionDir === "true" && node.dataset?.fileMentionPath ? `${node.dataset.fileMentionPath}/` : node.dataset?.fileMentionPath || "");
  const handleClick = (event: Event) => {
    const me = event as MouseEvent;
    if (me.button > 0) return;
    const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
    if (sel && !sel.isCollapsed) return;
    me.preventDefault();
    me.stopPropagation();
    // 历史已删除/不存在的行内工作区文件提及：点击给予温和提示而非错误红弹窗。
    const notify = onNotice ?? protocolNotice;
    notify(`文件当前不存在于工作区：${pathLabel}`);
  };
  node.addEventListener("click", handleClick);
  return () => {
    node.removeEventListener?.("click", handleClick);
    if (node.dataset) delete node.dataset.unresolvedFileMentionBound;
  };
}

// 用户拍板方案 A1（2026-12-08）：刷新当前气泡子树内全部行内 `@path` 芯片的 14×14px 线性图标与同消息重名消歧前缀，
// 保持与编辑区 .inline-file 100% 视觉同款；已不存在节点绑定温和点击提示。（LP-0623 按 6072e9be6 恢复）
export function enhanceMessageFileMentions(
  container: { readonly querySelectorAll?: (selector: string) => Iterable<HTMLElement> } | null | undefined,
  onNotice?: (message: string, isError?: boolean) => void,
): Array<() => void> {
  const cleanups: Array<() => void> = [];
  if (!container?.querySelectorAll) return cleanups;
  const mentionNodes = [...container.querySelectorAll(".message-file-mention[data-file-mention-path]")];
  if (!mentionNodes.length) return cleanups;
  const displayMap = computeFileMentionDisplayMap(
    mentionNodes.map(node => ({
      path: node.dataset?.fileMentionPath || "",
      isDir: node.dataset?.fileMentionDir === "true",
    })),
  );
  for (const node of mentionNodes) {
    const path = node.dataset?.fileMentionPath || "";
    const isDir = node.dataset?.fileMentionDir === "true";
    const displayPath = path ? (isDir ? `${path}/` : path) : "";
    const display = displayMap.get(path);
    const desiredIcon = isDir ? "folderClosed" : "document";
    const existingIcons = [...(node.querySelectorAll?.(".inline-file-icon") || [])] as HTMLElement[];
    const primaryIcon = existingIcons[0] || null;
    for (let idx = 1; idx < existingIcons.length; idx += 1) existingIcons[idx]?.remove?.();
    if (!primaryIcon) {
      node.prepend(createInlineChipSvgIcon(desiredIcon, "inline-file-icon", ["fileMentionIcon", desiredIcon]));
    } else if (primaryIcon.dataset?.fileMentionIcon !== desiredIcon || primaryIcon.dataset?.chipIconSpec !== "1.6") {
      primaryIcon.replaceWith(createInlineChipSvgIcon(desiredIcon, "inline-file-icon", ["fileMentionIcon", desiredIcon]));
    }
    let nameEl = node.querySelector?.(".inline-file-name") as HTMLElement | null;
    if (!nameEl) {
      nameEl = document.createElement("span");
      nameEl.className = "inline-file-name";
      node.append(nameEl);
    }
    if (display) renderFileMentionNameInto(nameEl, display);
    if (node.tagName === "SPAN" && node.dataset?.fileMentionUnresolved === "true") {
      const cleanup = bindUnresolvedFileMentionNode(node, displayPath, onNotice);
      if (cleanup) cleanups.push(cleanup);
    }
  }
  return cleanups;
}

// 用户要求（2026-12-09）：已发送用户消息中的行内短引用芯片与编辑区保持同款视觉，
// 前置 14×14px 语义图标并支持点击或键盘 Enter/Space 跳转定位原消息（含 6px 位移与划词选区防误触守卫）。（LP-0623 按 6072e9be6 恢复）
export function enhanceMessageInlineQuotes(
  container: { readonly querySelectorAll?: (selector: string) => Iterable<HTMLElement> } | null | undefined,
  inlineQuotes?: readonly InlineQuoteInputLike[],
  onActivateQuote?: (quote: InlineQuoteInputLike) => void | Promise<void>,
): Array<() => void> {
  const cleanups: Array<() => void> = [];
  if (!container?.querySelectorAll) return cleanups;
  const quoteNodes = [...container.querySelectorAll(".message-inline-quote[data-inline-quote-index]")];
  if (!quoteNodes.length) return cleanups;
  const quotes = Array.isArray(inlineQuotes) ? inlineQuotes : [];
  for (const node of quoteNodes) {
    const idx = Number(node.dataset?.inlineQuoteIndex);
    const quote = Number.isInteger(idx) && idx >= 0 ? quotes[idx] : null;
    if (!quote) continue;
    const kind = quote.kind === "code" ? "code" : "message";
    const role = typeof quote.role === "string" ? quote.role : "";
    const text = (typeof quote.text === "string" && quote.text.trim()) || quotePreviewText(quote);
    if (node.dataset) {
      node.dataset.kind = kind;
      if (role) node.dataset.role = role;
      if (text) node.dataset.inlineQuoteText = text;
      if (quote.sourceMessageId) node.dataset.inlineQuoteSourceMessageId = String(quote.sourceMessageId);
      if (quote.sourceThreadId) node.dataset.inlineQuoteSourceThreadId = String(quote.sourceThreadId);
      if (quote.language) node.dataset.inlineQuoteLanguage = String(quote.language);
    }
    node.setAttribute("role", "button");
    node.tabIndex = 0;
    node.setAttribute("aria-label", `定位引用 ${text || "内容"}`);
    if (text) node.title = text;

    const desiredIcon = quoteIconName({ kind, role });
    const svgKey = INLINE_CHIP_SVG_PATHS[desiredIcon] ? desiredIcon : "quote";
    const existingIcons = [...(node.querySelectorAll?.(".inline-quote-icon") || [])] as HTMLElement[];
    const primaryIcon = existingIcons[0] || null;
    for (let i = 1; i < existingIcons.length; i += 1) existingIcons[i]?.remove?.();
    if (!primaryIcon) {
      node.prepend(createInlineChipSvgIcon(svgKey, "inline-quote-icon", ["quoteIcon", desiredIcon]));
    } else if (primaryIcon.dataset?.quoteIcon !== desiredIcon || primaryIcon.dataset?.chipIconSpec !== "1.6") {
      primaryIcon.replaceWith(createInlineChipSvgIcon(svgKey, "inline-quote-icon", ["quoteIcon", desiredIcon]));
    }

    if (onActivateQuote && node.dataset?.inlineQuoteBound !== "true" && typeof node.addEventListener === "function") {
      if (node.dataset) node.dataset.inlineQuoteBound = "true";
      const unbindClick = bindGuardedClick(node, () => onActivateQuote(quote));
      const handleKeyDown = (event: Event) => {
        const ke = event as KeyboardEvent;
        if (ke.key === "Enter" || ke.key === " ") {
          ke.preventDefault();
          ke.stopPropagation();
          void onActivateQuote(quote);
        }
      };
      node.addEventListener("keydown", handleKeyDown);
      cleanups.push(() => {
        unbindClick();
        node.removeEventListener?.("keydown", handleKeyDown);
        if (node.dataset) delete node.dataset.inlineQuoteBound;
      });
    }
  }
  return cleanups;
}

// 用户要求参考 Codex App：用户气泡中的有效 Codex Skill 标签支持点击打开对应 SKILL.md（PC 打开右侧文件标签，手机打开预览页），
// 并通过位移与选区折叠守卫避免划词复制气泡文本时误触打开文件；优先走专用 openSkillFile 通道以兼容 UNC/扩展路径与字面 %/#。（LP-0623 按 6072e9be6 恢复）
export function enhanceMessageSkillReferences(
  container: { readonly querySelectorAll?: (selector: string) => Iterable<HTMLElement> } | null | undefined,
  onOpenSkillFile?: (path: string) => void | Promise<void>,
): Array<() => void> {
  const cleanups: Array<() => void> = [];
  if (!container?.querySelectorAll) return cleanups;
  const refs = [...container.querySelectorAll(".message-skill-reference")];
  for (const reference of refs) {
    const rawPath = (reference.getAttribute?.("title") || reference.title || "").trim();
    const displayName = (reference.textContent || "").trim();
    const rawName = (reference.dataset?.skillName || displayName).trim();
    const label = skillVisibleName({ name: rawName, displayName }) || displayName || rawName;
    const rawBackend = commandSkillBackendFromPath(rawPath);
    const isCommand = isCommandSkillPath(rawPath);

    const skill = document.createElement("span");
    skill.className = "inline-skill message-skill";
    skill.contentEditable = "false";
    if (skill.dataset) {
      skill.dataset.elvesSkill = "1";
      if (rawName) skill.dataset.skillName = rawName;
      if (rawPath) skill.dataset.skillPath = rawPath;
      if (rawBackend) skill.dataset.skillBackend = rawBackend;
      skill.dataset.skillDisplayName = label;
    }
    if (rawName) {
      skill.setAttribute("data-prompt-link-label", isCommand ? `/${rawName}` : `$${rawName}`);
    }
    if (rawPath) {
      skill.setAttribute("data-prompt-link-href", rawPath);
    }
    if (isOpenableSkillPath(rawPath)) {
      if (skill.dataset) skill.dataset.skillOpenable = "true";
    } else if (!rawPath) {
      if (skill.dataset) skill.dataset.skillUnresolved = "true";
    }
    skill.setAttribute("aria-label", `Skill：${label}`);
    // 正文 Skill 胶囊已直接展示名称，移除原生 title 避免冗余悬停提示，保留 aria-label。
    skill.removeAttribute("title");

    const nameEl = document.createElement("span");
    nameEl.className = "inline-skill-name";
    nameEl.textContent = label;
    skill.append(createInlineChipSvgIcon("skill", "inline-skill-icon", ["skillIcon", "skill"]), nameEl);

    if (skill.dataset?.skillOpenable === "true" && typeof onOpenSkillFile === "function" && typeof skill.addEventListener === "function") {
      const targetPath = normalizeSkillFilePath(rawPath);
      skill.dataset.skillInteractive = "true";
      cleanups.push(bindGuardedClick(skill, () => onOpenSkillFile(targetPath)));
    }
    reference.replaceWith(skill);
  }
  return cleanups;
}

/** 读取最新的 Markdown 交互回调对象，避免 HtmlBlockView 因父组件重渲染触发 DOM 增强 effect teardown（LP-0622 / LP-0623）。 */
export function resolveLatestMarkdownCallbacks<T extends { readonly latestRef?: { readonly current: T | null } }>(callbacks: T): T {
  return callbacks.latestRef?.current ?? callbacks;
}

const BLOCK_MEDIA_PRESERVE_SELECTOR = ".message-image, .image-load-retry, .message-video-preview";

function blockHtmlContainsPreservableMedia(html: string): boolean {
  return html.includes("message-image") || html.includes("message-video-preview");
}

function computeSingleMediaPreserveKey(el: Element): string {
  if (el.matches(".image-load-retry")) {
    return el.getAttribute("data-media-preserve-key") || "";
  }
  if (el.matches(".message-video-preview")) {
    const poster = el.querySelector("img");
    const src = poster?.getAttribute("data-remote-media") || poster?.getAttribute("src") || "";
    const name = el.querySelector(".message-video-name")?.textContent?.trim() || "";
    return JSON.stringify(["video", src, name]);
  }
  if (el.matches(".message-image")) {
    const src = el.getAttribute("data-remote-media") || el.getAttribute("src") || "";
    const alt = el.getAttribute("alt") || "";
    const href = el.closest(".message-image-link")?.getAttribute("href") || "";
    return JSON.stringify(["img", src, alt, href]);
  }
  return "";
}

function computeSubtreeMediaSignature(node: Node): string {
  if (node.nodeType !== 1) return "";
  const el = node as Element;
  const mediaEls = el.matches(BLOCK_MEDIA_PRESERVE_SELECTOR) ? [el] : [...el.querySelectorAll(BLOCK_MEDIA_PRESERVE_SELECTOR)];
  if (mediaEls.length === 0) return "";
  const keys = mediaEls.map(computeSingleMediaPreserveKey).filter(Boolean);
  return keys.length > 0 ? JSON.stringify(keys) : "";
}

function isAtomicMediaWrapperElement(el: Element): boolean {
  return el.matches("a.message-image-link, img.message-image, button.image-load-retry, button.message-video-preview");
}

/**
 * 按 6072e9be6 恢复（media.js:404-434,882-896）：活跃流式块含图片/重试按钮/视频封面时，
 * 原位保留既有媒体节点并仅对账周边新增文本与兄弟节点，先移除废弃兄弟再插入新节点，杜绝媒体节点被重挂载或触发二次加载闪烁。
 */
export function reconcileHtmlBlockPreservingMedia(target: Element, source: Element, mediaReadVersion = 0): void {
  const previous = [...target.childNodes];
  const nextChildren: Node[] = [];
  for (const child of [...source.childNodes]) {
    const sig = computeSubtreeMediaSignature(child);
    const matchIdx = sig
      ? previous.findIndex(prevNode => {
          if (prevNode.nodeType !== 1) return false;
          const prevEl = prevNode as HTMLElement;
          const isRetryReplacement = prevEl.classList?.contains("image-load-retry");
          if (isRetryReplacement && mediaReadVersion > Number(prevEl.dataset?.mediaReadVersion || "0")) {
            return false;
          }
          if (!isRetryReplacement && prevNode.nodeName !== child.nodeName) return false;
          return computeSubtreeMediaSignature(prevNode) === sig;
        })
      : -1;
    const retainedNode = matchIdx < 0 ? null : (previous.splice(matchIdx, 1)[0] ?? null);
    if (!retainedNode) {
      nextChildren.push(child);
      continue;
    }
    const retainedEl = retainedNode as Element;
    if (!isAtomicMediaWrapperElement(retainedEl) && child.nodeType === 1) {
      const childEl = child as Element;
      for (const attr of [...retainedEl.attributes]) {
        if (!childEl.hasAttribute(attr.name)) retainedEl.removeAttribute(attr.name);
      }
      for (const attr of [...childEl.attributes]) {
        if (retainedEl.getAttribute(attr.name) !== attr.value) retainedEl.setAttribute(attr.name, attr.value);
      }
      reconcileHtmlBlockPreservingMedia(retainedEl, childEl, mediaReadVersion);
    }
    nextChildren.push(retainedNode);
  }
  const retainedSet = new Set(nextChildren);
  for (const existing of [...target.childNodes]) {
    if (!retainedSet.has(existing)) existing.remove();
  }
  let cursor: ChildNode | null = target.firstChild;
  for (const desired of nextChildren) {
    if (cursor === desired) {
      cursor = cursor.nextSibling;
    } else {
      target.insertBefore(desired, cursor);
    }
  }
  while (cursor) {
    const after = cursor.nextSibling;
    cursor.remove();
    cursor = after;
  }
}

function bindHtmlBlockMessageImages(
  el: HTMLElement,
  mediaCleanups: Map<Element, () => void>,
  getLatestCallbacks: () => MarkdownInteractionCallbacks,
  isDisposed: () => boolean,
): void {
  // 按 6072e9be6 恢复（LP-0389 / LP-0622）：正文图片经 loadAttachmentThumbnail 先试缩略图再回退原图，已原位保留的图片跳过重复初始化。
  for (const rawImg of el.querySelectorAll<HTMLImageElement>("img.message-image")) {
    if (mediaCleanups.has(rawImg)) continue;
    const img = rawImg as ImageWithRecovery;
    const imageLink = img.closest("a.message-image-link");
    if (imageLink) {
      imageLink.removeAttribute("title");
      imageLink.setAttribute("aria-label", img.alt ? `预览图片：${img.alt}` : "预览图片");
    }
    const preserveKey = computeSingleMediaPreserveKey(img);
    const remoteSource = img.getAttribute("data-remote-media") || "";
    const currentAttrSrc = img.getAttribute("src") || "";
    const candidateSource = remoteSource || currentAttrSrc;
    if (
      candidateSource &&
      (remoteImagePattern.test(candidateSource) || /^\/api\/(?:desktop\/)?input-files\//u.test(candidateSource)) &&
      (!currentAttrSrc || remoteSource)
    ) {
      loadAttachmentThumbnail(img, candidateSource);
    }
    prepareMessageImage(img);
    const onLoad = () => settleMessageImage(img);
    const onError = () => {
      if (img.attachmentRecovery && !img.attachmentRecovery.failed) return;
      settleMessageImage(img);
      const link = img.closest("a.message-image-link");
      if (!link || !link.isConnected) return;
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "attachment-placeholder image-load-retry";
      retryBtn.textContent = "重试图片";
      retryBtn.title = `图片不可用：${img.alt || "附件"}，点击重新加载`;
      retryBtn.setAttribute("aria-label", `重新加载图片：${img.alt || "附件"}`);
      if (preserveKey) retryBtn.dataset.mediaPreserveKey = preserveKey;
      retryBtn.dataset.mediaReadVersion = String(getLatestCallbacks().mediaReadVersion ?? 0);
      const reloadIntoLink = (nextSource: string) => {
        if (!retryBtn.isConnected) return;
        retryBtn.replaceWith(link);
        if (nextSource) {
          if (img.attachmentRecovery) img.attachmentRecovery.failed = true;
          loadAttachmentThumbnail(img, nextSource);
        }
        prepareMessageImage(img);
      };
      (retryBtn as HTMLButtonElement & { __elvesRetryReload?: () => void }).__elvesRetryReload = () =>
        reloadIntoLink(img.originalImageSource || candidateSource);
      retryBtn.onclick = async () => {
        if (!retryBtn.isConnected || retryBtn.disabled) return;
        const capturedOwner = getLatestCallbacks().retryOwnerKey ?? "";
        const isCurrentOwner = () => !isDisposed() && retryBtn.isConnected && (getLatestCallbacks().retryOwnerKey ?? "") === capturedOwner;
        const retryFn = getLatestCallbacks().onRetryMedia;
        const source = img.originalImageSource || candidateSource;
        if (!retryFn) {
          reloadIntoLink(source);
          return;
        }
        retryBtn.disabled = true;
        retryBtn.setAttribute("aria-busy", "true");
        try {
          const refreshed = await retryFn(source, img.alt || "附件");
          if (!isCurrentOwner() || refreshed === false || refreshed === null) return;
          const nextUrl = typeof refreshed === "object" && refreshed && typeof refreshed.url === "string" && refreshed.url ? refreshed.url : source;
          reloadIntoLink(nextUrl);
        } catch (error) {
          if (isCurrentOwner()) {
            const errMsg = error instanceof Error && error.message ? error.message : String(error || "请稍后重试");
            retryBtn.title = `图片暂未恢复：${errMsg}，点击重试`;
          }
        } finally {
          if (isCurrentOwner()) {
            retryBtn.disabled = false;
            retryBtn.setAttribute("aria-busy", "false");
          }
        }
      };
      link.replaceWith(retryBtn);
    };
    img.addEventListener("load", onLoad);
    img.addEventListener("error", onError);
    mediaCleanups.set(rawImg, () => {
      img.removeEventListener("load", onLoad);
      img.removeEventListener("error", onError);
    });
  }
}

function bindHtmlBlockVideoPreviews(el: HTMLElement, mediaCleanups: Map<Element, () => void>): void {
  // 对齐 V-04 & 6072e9be6:attachments.js:842-862（bindMessageVideos）：已原位保留的视频卡片跳过重复加载封面。
  for (const button of el.querySelectorAll<HTMLButtonElement>("button.message-video-preview")) {
    if (mediaCleanups.has(button)) continue;
    const poster = button.querySelector<HTMLImageElement>("img.message-video-poster") as ImageWithRecovery | null;
    const cover = button.querySelector<HTMLElement>(".message-video-cover");
    const posterUrl = poster?.getAttribute("data-remote-media") || poster?.getAttribute("src") || "";
    const source = posterUrl.replace(/\/poster$/u, "");
    if (!remoteVideoPattern.test(source) || posterUrl !== `${source}/poster`) continue;
    const name = button.querySelector(".message-video-name")?.textContent?.trim() || "视频";
    button.removeAttribute("title");
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-label", formatVideoPreviewAriaLabel(name));
    if (poster) {
      const posterHandle = loadVideoPoster(
        poster,
        posterUrl,
        () => {
          if (poster.naturalWidth > 0 && poster.naturalHeight > 0) {
            poster.hidden = false;
            cover?.classList.remove("message-video-cover-empty");
          } else {
            poster.hidden = true;
            cover?.classList.add("message-video-cover-empty");
          }
        },
        () => {
          poster.hidden = true;
          cover?.classList.add("message-video-cover-empty");
        },
      );
      mediaCleanups.set(button, () => posterHandle.dispose());
    } else {
      mediaCleanups.set(button, () => {});
    }
  }
}

const HtmlBlockView = memo(function HtmlBlockView({
  block,
  callbacks,
  streamingActive = false,
}: {
  readonly block: HtmlMarkdownBlock;
  readonly callbacks: MarkdownInteractionCallbacks;
  readonly streamingActive?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const latestCallbacksRef = useRef<MarkdownInteractionCallbacks>(callbacks);
  latestCallbacksRef.current = callbacks;
  const mediaCleanupsRef = useRef<Map<Element, () => void>>(new Map());
  const appliedHtmlRef = useRef<string | null>(null);
  const unmountedRef = useRef(false);
  const [lockedMediaHtml, setLockedMediaHtml] = useState<string | null>(() => (blockHtmlContainsPreservableMedia(block.html) ? block.html : null));

  const nextHasMedia = blockHtmlContainsPreservableMedia(block.html);
  if (nextHasMedia && lockedMediaHtml === null) {
    setLockedMediaHtml(block.html);
  } else if (!nextHasMedia && lockedMediaHtml !== null) {
    setLockedMediaHtml(null);
  }
  const renderedHtmlProp = nextHasMedia ? (lockedMediaHtml ?? block.html) : block.html;

  useIsomorphicLayoutEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      for (const dispose of mediaCleanupsRef.current.values()) dispose();
      mediaCleanupsRef.current.clear();
    };
  }, []);

  useIsomorphicLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const getLatestCallbacks = () => resolveLatestMarkdownCallbacks(latestCallbacksRef.current);
    const initialCallbacks = getLatestCallbacks();

    if (appliedHtmlRef.current !== null && appliedHtmlRef.current !== block.html && nextHasMedia) {
      if (el.querySelector(BLOCK_MEDIA_PRESERVE_SELECTOR)) {
        const fresh = document.createElement("div");
        fresh.innerHTML = block.html;
        reconcileHtmlBlockPreservingMedia(el, fresh, initialCallbacks.mediaReadVersion ?? 0);
      } else {
        el.innerHTML = block.html;
      }
    }
    appliedHtmlRef.current = block.html;

    for (const [mediaEl, dispose] of [...mediaCleanupsRef.current.entries()]) {
      if (!el.contains(mediaEl)) {
        dispose();
        mediaCleanupsRef.current.delete(mediaEl);
      }
    }

    const bindOptions = createLocalFileBindOptions(initialCallbacks);
    bindLocalFileReferences(el, bindOptions);

    const cleanups: Array<() => void> = [];
    const hasSkillOpener = Boolean(initialCallbacks.onOpenSkillFile || initialCallbacks.onOpenFileLink);
    const skillOpener = hasSkillOpener
      ? (path: string) => {
          const cb = getLatestCallbacks();
          if (cb.onOpenSkillFile) return cb.onOpenSkillFile(path);
          cb.onOpenFileLink?.(path);
        }
      : undefined;
    const dynamicNotice = (message: string, isError?: boolean) => {
      const cb = getLatestCallbacks();
      if (cb.onNotice) cb.onNotice(message, isError);
      else protocolNotice(message, isError);
    };
    const dynamicQuoteActivator = initialCallbacks.onActivateInlineQuote
      ? (quote: InlineQuoteInputLike) => getLatestCallbacks().onActivateInlineQuote?.(quote)
      : undefined;
    cleanups.push(...enhanceMessageSkillReferences(el, skillOpener));
    cleanups.push(...enhanceMessageFileMentions(el, dynamicNotice));
    cleanups.push(...enhanceMessageInlineQuotes(el, initialCallbacks.inlineQuotes, dynamicQuoteActivator));

    bindHtmlBlockMessageImages(el, mediaCleanupsRef.current, getLatestCallbacks, () => unmountedRef.current);
    bindHtmlBlockVideoPreviews(el, mediaCleanupsRef.current);

    const handleClick = (event: MouseEvent) => {
      const targetEl = event.target instanceof Element ? event.target : null;
      const unresolvedMention = targetEl?.closest<HTMLElement>('span.message-file-mention[data-file-mention-unresolved="true"]');
      if (unresolvedMention && unresolvedMention.dataset.unresolvedFileMentionBound !== "true") {
        if (event.button > 0) return;
        const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
        if (sel && !sel.isCollapsed) return;
        event.preventDefault();
        event.stopPropagation();
        const path = unresolvedMention.dataset.fileMentionPath || "";
        const displayPath = unresolvedMention.dataset.fileMentionDir === "true" && path ? `${path}/` : path;
        (getLatestCallbacks().onNotice ?? protocolNotice)(`文件当前不存在于工作区：${displayPath}`);
        return;
      }

      const videoButton = targetEl?.closest<HTMLButtonElement>("button.message-video-preview");
      if (videoButton) {
        const poster = videoButton.querySelector<HTMLImageElement>("img.message-video-poster");
        const posterUrl = poster?.getAttribute("data-remote-media") || poster?.getAttribute("src") || "";
        const source = posterUrl.replace(/\/poster$/u, "");
        if (!remoteVideoPattern.test(source) || posterUrl !== `${source}/poster`) return;
        const title = videoButton.querySelector(".message-video-name")?.textContent?.trim() || "视频";
        event.preventDefault();
        event.stopPropagation();
        getLatestCallbacks().openVideoPreview({ src: source, poster: poster && !poster.hidden ? posterUrl : undefined, title });
        return;
      }

      const imageLink = targetEl?.closest<HTMLAnchorElement>("a.message-image-link");
      if (!imageLink) return;
      if (!shouldOpenMarkdownImagePreviewClick(event)) return;
      const img = imageLink.querySelector<HTMLImageElement>("img.message-image");
      const preview = resolveImagePreviewTarget(img, "image");
      if (!preview) return;
      event.preventDefault();
      getLatestCallbacks().openMediaPreview({ ...preview, trigger: imageLink });
    };

    const handleContextMenu = (event: MouseEvent) => {
      const targetEl = event.target instanceof Element ? event.target : null;
      const imageLink = targetEl?.closest<HTMLAnchorElement>("a.message-image-link");
      const img = targetEl?.closest<HTMLImageElement>("img.message-image") || imageLink?.querySelector<HTMLImageElement>("img.message-image");
      if (img) {
        getLatestCallbacks().openImageContextMenu(event, () => img, imageLink ?? img);
        return;
      }

      const onLocalFileContextMenu = getLatestCallbacks().onLocalFileContextMenu;
      if (onLocalFileContextMenu) {
        const fileAnchor = targetEl?.closest<HTMLAnchorElement>("a.local-file-reference, a.message-file-reference");
        if (fileAnchor) {
          const path = fileAnchor.getAttribute("data-file-path") || fileAnchor.dataset.filePath || "";
          if (path) {
            const rawLine = fileAnchor.getAttribute("data-file-line") || fileAnchor.dataset.fileLine || "";
            const parsedLine = /^\d+$/.test(rawLine) ? Number(rawLine) : null;
            event.preventDefault();
            event.stopPropagation();
            onLocalFileContextMenu(event, { path, line: parsedLine, element: fileAnchor });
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
  }, [block.html, nextHasMedia]);

  // 独立监听 mediaReadVersion 推进以自动重载失败图片占位，避免重渲染 teardown 已替换的 DOM 监听。（LP-0622 / LP-0623）
  useEffect(() => {
    const el = containerRef.current;
    const currentMediaReadVersion = callbacks.mediaReadVersion ?? 0;
    if (!el || currentMediaReadVersion <= 0) return;
    for (const retryBtn of el.querySelectorAll<HTMLButtonElement>("button.image-load-retry")) {
      const failedVer = Number(retryBtn.dataset.mediaReadVersion || "0");
      if (currentMediaReadVersion > failedVer) {
        (retryBtn as HTMLButtonElement & { __elvesRetryReload?: () => void }).__elvesRetryReload?.();
      }
    }
  }, [block.html, callbacks.mediaReadVersion]);

  // 按 6072e9be6 恢复（LP-0303 / LP-0610）并修复流式定态漏探盲区：
  // 统一在此单点监听块内容、隐式路径归属键、验证开关与流式尾块结束（streamingActive: true -> false，即便 block.html 引用复用未变），
  // 流式活跃尾块跳过半截路径探活，定态后立即执行同步缓存直定与异步双桶补探（不卸载已有 .message-skill / .image-load-retry 监听）。
  const hasCustomProber = Boolean(callbacks.implicitFileRefProber);
  useIsomorphicLayoutEffect(() => {
    const el = containerRef.current;
    if (!el || streamingActive) return;
    if (!el.querySelector(".pending-file-reference, [data-pending-file-path]")) return;
    let cancelled = false;
    const mentionCleanups: Array<() => void> = [];
    const currentCb = resolveLatestMarkdownCallbacks(latestCallbacksRef.current);
    const bindOptions = createLocalFileBindOptions(currentCb);
    const dynamicNotice = (message: string, isError?: boolean) => {
      const cb = resolveLatestMarkdownCallbacks(latestCallbacksRef.current);
      if (cb.onNotice) cb.onNotice(message, isError);
      else protocolNotice(message, isError);
    };
    resolveImplicitFileRefsInElement(el, currentCb, bindOptions, () => cancelled, {
      onSettled: () => {
        if (!cancelled) mentionCleanups.push(...enhanceMessageFileMentions(el, dynamicNotice));
      },
    });
    return () => {
      cancelled = true;
      for (const cleanup of mentionCleanups) cleanup();
    };
  }, [block.html, callbacks.implicitFileRefOwnerKey, callbacks.verifyImplicitFileRefs, hasCustomProber, streamingActive]);

  // 仅允许来自 markdownRenderer.ts DOMPurify 净化后的块级 HTML
  return (
    <div
      ref={containerRef}
      className="md-block"
      data-streaming-active-block={streamingActive ? "true" : undefined}
      dangerouslySetInnerHTML={{ __html: renderedHtmlProp }}
    />
  );
});

const MarkdownBlockView = memo(function MarkdownBlockView({
  block,
  callbacks,
  streamingActive = false,
}: {
  readonly block: MarkdownBlock;
  readonly callbacks: MarkdownInteractionCallbacks;
  readonly streamingActive?: boolean;
}) {
  switch (block.kind) {
    case "code":
      return <CodeBlockView block={block} callbacks={callbacks} />;
    case "table":
      return <TableBlockView block={block} callbacks={callbacks} streamingActive={streamingActive} />;
    case "html":
      return <HtmlBlockView block={block} callbacks={callbacks} streamingActive={streamingActive} />;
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
  readonly fileDocumentPath: string | undefined;
  readonly fileDocumentThreadId: string | undefined;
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
    params.fileDocumentPath ?? "",
    params.fileDocumentThreadId ?? "",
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
  fileDocumentPath,
  fileDocumentThreadId,
  skills,
  slashSkills,
  skillLink,
  remoteImages,
  remoteVideos,
  inlineQuotes,
  verifyImplicitFileRefs = false,
  resolveImplicitFileRef,
  implicitFileRefCacheKey,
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
        fileDocumentPath,
        fileDocumentThreadId,
        hasSkillLink: typeof skillLink === "function",
        verifyImplicitFileRefs,
        skills,
        slashSkills,
        inlineQuotes,
        remoteImages,
        remoteVideos,
        registeredImages,
      }),
    [
      userMessage,
      fileDocument,
      fileDocumentPath,
      fileDocumentThreadId,
      skillLink,
      verifyImplicitFileRefs,
      skills,
      slashSkills,
      inlineQuotes,
      remoteImages,
      remoteVideos,
      registeredImages,
    ],
  );

  const createEngine = useCallback(
    () =>
      createIncrementalMarkdownEngine({
        userMessage,
        fileDocument,
        fileDocumentPath,
        fileDocumentThreadId,
        skills,
        slashSkills,
        skillLink,
        remoteImages: mergedRemoteImages,
        remoteVideos,
        inlineQuotes,
        verifyImplicitFileRefs,
        resolveImplicitFileRef,
      }),
    [
      userMessage,
      fileDocument,
      fileDocumentPath,
      fileDocumentThreadId,
      skills,
      slashSkills,
      skillLink,
      mergedRemoteImages,
      remoteVideos,
      inlineQuotes,
      verifyImplicitFileRefs,
      resolveImplicitFileRef,
    ],
  );

  const settledCacheKey = buildSettledMarkdownCacheKey({
    text,
    streaming,
    fileDocument,
    configSignature,
    verifyImplicitFileRefs,
    implicitFileRefCacheKey,
    hasCustomSkillLinkOnText: typeof skillLink === "function" && /SKILL\.md/iu.test(text),
  });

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
  // 单一惰性初始化：命中已定态快照 LRU 缓存时零引擎构造、零 marked/DOMPurify 重算；未命中时创建引擎产出首帧快照并按定态条件入池。
  const [initialBoot] = useState<{
    readonly signature: string;
    readonly cacheKey: string | null;
    readonly engine: IncrementalMarkdownEngine | null;
    readonly snapshot: IncrementalMarkdownSnapshot;
    readonly longPending: boolean;
  }>(() => {
    if (!useDocumentWorker) {
      const cached = peekSettledMarkdownSnapshot(settledCacheKey);
      if (cached) return { signature: configSignature, cacheKey: settledCacheKey, engine: null, snapshot: cached, longPending: false };
    }
    const engine = createEngine();
    if (useDocumentWorker) return { signature: configSignature, cacheKey: null, engine, snapshot: engine.getSnapshot(), longPending: false };
    if (fileDocument && !streaming && text.length > LONG_FILE_PARSE_THRESHOLD_CHARS) {
      const progress = engine.beginLongParse(text);
      return { signature: configSignature, cacheKey: null, engine, snapshot: progress.snapshot, longPending: !progress.done };
    }
    const firstSnapshot = engine.update(text, { streaming });
    storeSettledMarkdownSnapshot(settledCacheKey, firstSnapshot);
    return { signature: configSignature, cacheKey: settledCacheKey, engine, snapshot: firstSnapshot, longPending: false };
  });

  const engineRef = useRef<IncrementalMarkdownEngine | null>(initialBoot.engine);
  const fileEngine = useMemo(
    () => (useDocumentWorker ? (initialBoot.signature === configSignature && initialBoot.engine ? initialBoot.engine : createEngine()) : null),
    [configSignature, createEngine, initialBoot, useDocumentWorker],
  );
  const engineSignatureRef = useRef<string>(initialBoot.signature);
  const snapshotCacheKeyRef = useRef<string | null>(initialBoot.cacheKey);
  const [snapshot, setSnapshot] = useState<IncrementalMarkdownSnapshot>(initialBoot.snapshot);
  const snapshotRef = useRef<IncrementalMarkdownSnapshot>(initialBoot.snapshot);
  snapshotRef.current = snapshot;

  useIsomorphicLayoutEffect(() => {
    if (useDocumentWorker) return;
    let active = true;
    const isLongFile = fileDocument && !streaming && text.length > LONG_FILE_PARSE_THRESHOLD_CHARS;
    const sameCacheScope = snapshotCacheKeyRef.current === settledCacheKey;

    if (
      !isLongFile &&
      engineSignatureRef.current === configSignature &&
      sameCacheScope &&
      snapshotRef.current.source === text &&
      snapshotRef.current.streaming === streaming
    ) {
      storeSettledMarkdownSnapshot(settledCacheKey, snapshotRef.current);
      return;
    }

    if (!isLongFile) {
      const cached = peekSettledMarkdownSnapshot(settledCacheKey);
      if (cached) {
        engineSignatureRef.current = configSignature;
        snapshotCacheKeyRef.current = settledCacheKey;
        snapshotRef.current = cached;
        setSnapshot(prev => (prev === cached ? prev : cached));
        return;
      }
    }

    let engine = engineRef.current;
    if (!engine || engineSignatureRef.current !== configSignature || (!isLongFile && !sameCacheScope)) {
      engine = createEngine();
      engineRef.current = engine;
      engineSignatureRef.current = configSignature;
      snapshotCacheKeyRef.current = null;
    }

    // 大 Markdown 文件预览（OPT-029）：按安全空行分片，每帧在预算内步进解析，避免长文首屏卡主线程。
    if (isLongFile) {
      let rafId: number | null = null;
      const startProgress = engine.beginLongParse(text);
      snapshotCacheKeyRef.current = null;
      snapshotRef.current = startProgress.snapshot;
      setSnapshot(startProgress.snapshot);
      if (!startProgress.done) {
        const pump = () => {
          if (!active) return;
          const step = engine!.stepLongParse(frameBudgetMs);
          snapshotRef.current = step.snapshot;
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
    if (current.source === text && current.streaming === streaming && snapshotCacheKeyRef.current === settledCacheKey) {
      snapshotRef.current = current;
      storeSettledMarkdownSnapshot(settledCacheKey, current);
      setSnapshot(prev => (prev === current ? prev : current));
      return;
    }

    const next = engine.update(text, { streaming });
    snapshotCacheKeyRef.current = settledCacheKey;
    snapshotRef.current = next;
    storeSettledMarkdownSnapshot(settledCacheKey, next);
    setSnapshot(prev => (prev === next ? prev : next));
    return () => {
      active = false;
    };
  }, [configSignature, createEngine, fileDocument, frameBudgetMs, settledCacheKey, streaming, text, useDocumentWorker]);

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
    onOpenSkillFile,
    onActivateInlineQuote,
    onNotice,
    inlineQuotes,
    onOpenBrowser,
    getFileMenuOptions,
    openFileContextMenu,
    onLocalFileContextMenu,
    prefetchFileContextMenu,
    verifyImplicitFileRefs = false,
    resolveImplicitFileRef,
    probeImplicitFileRefs,
    implicitFileRefOwnerKey,
    isImplicitFileRefOwnerReady,
    ownsImplicitFileRefOwner,
    renderMermaidBlock,
    onMermaidModeToggle,
    onPreviewMedia,
    onPreviewVideo,
    onCopyImageStatus,
    implicitFileRefProber,
    onRetryMedia,
    retryOwnerKey,
    mediaReadVersion,
    documentTarget,
    documentVisible = true,
    onDocumentReady,
    viewportMount,
  } = props;
  const [contextMenuState, setContextMenuState] = useState<ActiveContextMenuState | null>(null);
  const contextMenuStateRef = useRef<ActiveContextMenuState | null>(null);
  contextMenuStateRef.current = contextMenuState;
  const contextMenuSessionIdRef = useRef(0);
  const [previewTarget, setPreviewTarget] = useState<MediaPreviewTargetWithTrigger | null>(null);
  const [videoPreviewTarget, setVideoPreviewTarget] = useState<MarkdownVideoPreviewTarget | null>(null);

  const openManagedContextMenu = useCallback(
    (
      anchor: ContextMenuPoint,
      items: readonly ContextMenuItem[],
      ariaLabel: string,
      minWidth = COMPACT_MEDIA_MENU_MIN_WIDTH,
      trigger: HTMLElement | null = null,
      keyboardTriggered = false,
    ) => {
      const sessionId = ++contextMenuSessionIdRef.current;
      const next: ActiveContextMenuState = {
        sessionId,
        trigger,
        open: true,
        anchorPoint: anchor,
        items,
        ariaLabel,
        minWidth,
        keyboardTriggered,
      };
      contextMenuStateRef.current = next;
      setContextMenuState(next);
      return () => {
        setContextMenuState(prev => (prev && prev.sessionId === sessionId ? { ...prev, open: false } : prev));
      };
    },
    [],
  );

  const deferredFileMenuHost = useMemo<DeferredLocalFileMenuHost>(
    () => ({
      isActive: () => Boolean(contextMenuStateRef.current?.open),
      getActiveTrigger: () => (contextMenuStateRef.current?.open ? contextMenuStateRef.current.trigger : null),
      isSubmenuOpen: () => typeof document !== "undefined" && Boolean(document.querySelector(".elves-context-submenu, [data-elves-context-submenu='open']")),
      open: (trigger, options, position) => {
        const point = resolveAnchorPointFromElement(trigger, position);
        const items = options.map(mapLocalFileOptionToContextItem);
        openManagedContextMenu(point, items, "文件引用操作", COMPACT_MEDIA_MENU_MIN_WIDTH, trigger, position === null);
        return true;
      },
      update: (trigger, options) => {
        const cur = contextMenuStateRef.current;
        if (!cur?.open || cur.trigger !== trigger) return false;
        const items = options.map(mapLocalFileOptionToContextItem);
        const next: ActiveContextMenuState = { ...cur, items };
        contextMenuStateRef.current = next;
        setContextMenuState(prev => (prev && prev.sessionId === cur.sessionId && prev.open ? { ...prev, items } : prev));
        return true;
      },
      close: () => {
        const cur = contextMenuStateRef.current;
        if (cur?.open) {
          contextMenuStateRef.current = { ...cur, open: false };
          setContextMenuState(prev => (prev ? { ...prev, open: false } : null));
        }
      },
    }),
    [openManagedContextMenu],
  );

  const openMediaPreview = useCallback(
    (target: MediaPreviewTargetWithTrigger) => {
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

  // 按 6072e9be6 恢复（LP-0814 / LP-0117 / LP-0362）：旧位置 assets/harness/ui/media-menu.js:7-32 & ui/clipboard.js:431
  // 正文图片与 Mermaid 图表统一复用 useImageContextMenu（112px 紧凑菜单、键盘触发首项聚焦/回焦、多通道原图复制）。
  const imageContextMenu = useImageContextMenu({
    ariaLabel: "图片操作",
    onCopyStatus: onCopyImageStatus,
  });

  const documentVisibleRef = useRef(documentVisible);
  documentVisibleRef.current = documentVisible;
  const callbacksRef = useRef<MarkdownInteractionCallbacks | null>(null);

  const callbacks = useMemo<MarkdownInteractionCallbacks>(
    () => ({
      fileDocument,
      documentVisible,
      documentVisibleRef,
      frameBudgetMs,
      onCopyCode,
      onOpenFileLink,
      onOpenSkillFile,
      onActivateInlineQuote,
      onNotice,
      inlineQuotes,
      onOpenBrowser,
      getFileMenuOptions,
      openFileContextMenu,
      onLocalFileContextMenu,
      prefetchFileContextMenu,
      verifyImplicitFileRefs,
      resolveImplicitFileRef,
      probeImplicitFileRefs,
      implicitFileRefOwnerKey,
      isImplicitFileRefOwnerReady,
      ownsImplicitFileRefOwner,
      renderMermaidBlock,
      onMermaidModeToggle,
      openManagedContextMenu,
      deferredFileMenuHost,
      openMediaPreview,
      openVideoPreview,
      openImageContextMenu: imageContextMenu.openForImage,
      implicitFileRefProber,
      onRetryMedia,
      retryOwnerKey,
      mediaReadVersion,
      latestRef: callbacksRef,
    }),
    [
      fileDocument,
      documentVisible,
      frameBudgetMs,
      onCopyCode,
      onOpenFileLink,
      onOpenSkillFile,
      onActivateInlineQuote,
      onNotice,
      inlineQuotes,
      onOpenBrowser,
      getFileMenuOptions,
      openFileContextMenu,
      onLocalFileContextMenu,
      prefetchFileContextMenu,
      verifyImplicitFileRefs,
      resolveImplicitFileRef,
      probeImplicitFileRefs,
      implicitFileRefOwnerKey,
      isImplicitFileRefOwnerReady,
      ownsImplicitFileRefOwner,
      renderMermaidBlock,
      onMermaidModeToggle,
      openManagedContextMenu,
      deferredFileMenuHost,
      openMediaPreview,
      openVideoPreview,
      imageContextMenu.openForImage,
      implicitFileRefProber,
      onRetryMedia,
      retryOwnerKey,
      mediaReadVersion,
    ],
  );
  callbacksRef.current = callbacks;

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
            <MarkdownBlockView key={block.id} block={block} callbacks={callbacks} streamingActive={streaming && index >= snapshot.settledBlocks.length} />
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
          restoreFocusOnClose={contextMenuState.keyboardTriggered}
          restoreFocusTarget={contextMenuState.keyboardTriggered ? contextMenuState.trigger : null}
          onOpenChange={open => {
            if (!open) setContextMenuState(prev => (prev ? { ...prev, open: false } : null));
          }}
        />
      ) : null}

      {imageContextMenu.contextMenuNode}

      {/* 消灭第三套白框兜底弹窗（I-01 / V-04）：未传外部回调时直接复用全站唯一共享透明图片/视频灯箱；按 6072e9be6 恢复（LP-0753）透传 returnFocusTo 归还触发器焦点 */}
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
          returnFocusTo={previewTarget.trigger ?? null}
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
