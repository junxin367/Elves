// React 19 按块增量 Markdown 视图组件（建于 marked@18.1.1 + dompurify@3.4.17 + NSH 5 算法 + 共享 Shiki 高亮之上）：
// 1. 仅对 DOMPurify 净化后的块级 HTML 使用 dangerouslySetInnerHTML；代码块完全通过 DOM API（textContent + CSS 类名）
//    写入三段式分桶（256 行 / 16 行 / 尾部余行）<span>，零行内 style 属性（满足生产 CSP style-src 'self'）；
// 2. 冻结块（settledBlocks）、表格已完成行与代码块已满桶均按引用 === 严格复用，绝不重渲染（保留划词选区、横向滚动与 Mermaid 图表）；
// 3. 完整保留 6072e9be6 交互：原始代码复制、图片/Mermaid 右键菜单（@elves/ui ContextMenu）、Mermaid 放大预览（@elves/ui Dialog）与源码切换、
//    本地文件链接预热与打开、大 Markdown 文件预览（OPT-029 fileDocument:true）分段解析与按视口挂载。

import { Button, ContextMenu, type ContextMenuItem, type ContextMenuPoint, Icon, type IconName } from "@elves/ui";
import { copyText } from "@elves/ui/lib/clipboard";
import { type ReactNode, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  ELVES_SHIKI_THEMES,
  type ShikiClassToken,
  type ShikiCodeHighlightState,
  type ShikiTokenizedLine,
  advanceIncrementalShikiHighlight,
  buildShikiHighlightCacheKey,
  ensureHighlightAdoptedStyleSheet,
  ensureShikiLanguageLoaded,
  getSharedShikiHighlighterIfReady,
  isShikiLanguageLoaded,
  normalizeShikiLanguage,
  peekCachedShikiHighlightState,
  shikiTokenToClassName,
  storeCachedShikiHighlightState,
} from "../highlight/index";
import "../highlight/highlight.css";
import "../highlight/shikiHighlightCache";
import { type RemoteImageAssetLike, type RemoteVideoAssetLike, remoteImagePattern, remoteVideoPattern } from "./attachments";
import { DEFAULT_FRAME_BUDGET_MS, FrameBudgetScheduler } from "./frameScheduler";
import { bindHtmlBlockCodeCopyDelegation, enhanceHtmlBlockCodeWrapButtons, isCodeBlockWrapped, setCodeBlockWrapped } from "./htmlBlockCopyDelegation";
import {
  expandTableLockForOverflowingActiveRow,
  isActiveRowTrailingCellFilled,
  lockStreamingTableColumns,
  unlockStreamingTableColumns,
} from "./tableColumnLock";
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
import { stageNextLayoutMotionTarget } from "../panel/layoutMotionTarget";
import {
  buildSettledMarkdownCacheKey,
  peekSettledMarkdownSnapshot,
  snapshotHasPendingImplicitFileRefs,
  storeSettledMarkdownSnapshot,
} from "./settledSnapshotCache";
import {
  type StreamFadeLedger,
  applyStreamMountFade,
  bindStreamFadeHostVisibility,
  canAnimateStreamFade,
  captureRetiredStreamFade,
  createStreamFadeLedger,
  fadeNewElementText,
  isStreamFadeSuppressed,
  patchStreamingHtml,
  recordRetiredStreamFade,
  seedStreamAtomicRawHtml,
  syncStreamFadeCommitState,
  unwrapStreamFadeSpans,
} from "./streamFadePatch";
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

// 阶段 3.7 [MUST-6]：文件预览启用 WorkerDocument 的阈值与 readerStageMachine 重文件门槛（16 KiB）对齐，
// 让 40 KiB UTF-8 中文 Markdown（约 21K~24.5K UTF-16 字符）直接进 WorkerDocument 离线程分页，避免主线程同步解析长任务 >50ms；
// 8K~16K 中等文档走冷挂载 2 KiB 分帧步进解析，完成后回写 settledSnapshotCache。
const LONG_FILE_PARSE_THRESHOLD_CHARS = 16 * 1024;
const CHUNKED_FILE_PARSE_THRESHOLD_CHARS = 8 * 1024;
const CHUNKED_FILE_PARSE_SLICE_CHARS = 2 * 1024;
const FILE_DOCUMENT_EAGER_BLOCKS = 12;
const WORKER_DOCUMENT_PAGE_SIZE = 8;
const SHARED_VIEWPORT_MAX_MOUNTS_PER_FRAME = 5;
const VIEWPORT_OBSERVER_ROOT_MARGIN = "600px 0px";
const WORKER_DOCUMENT_OBSERVER_ROOT_MARGIN = "320px 0px";
const EMPTY_BLOCK_ID_SET: ReadonlySet<string> = new Set();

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
  /** 阶段 1 返工（E16/F2/F3）：会话前台就绪后新诞生的流式回复首次挂载时允许首块走 0.35s 渐显；切回/重挂已有条目默认 false 直接全显。 */
  readonly fadeInitialBlocksOnMount?: boolean;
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
  /** R36-2（OPT-047）：按会话条目或文档路径隔离的单块代码折行记忆作用域键（空字符串时不读写全局集合，防裸单测串扰） */
  readonly wrapScopeKey?: string;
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
  readonly wrapScopeKey: string;
  readonly isDocumentVisible: () => boolean;
  readonly frameBudgetMs: number;
  readonly verifyImplicitFileRefs: boolean;
  readonly hasImplicitFileRefProber?: boolean;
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
  readonly onImplicitFileRefsSettled?: () => void;
  readonly getLatestCallbacks?: () => MarkdownInteractionCallbacks | null;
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
  const current = () => resolveLatestMarkdownCallbacks(callbacks);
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

const PARTIAL_LINE_HIGHLIGHT_MAX_CHARS = 4096;

/**
 * 阶段 1-3（用户要求：正在写的那一行代码即时上色，不等换行）：
 * 仅对当前末尾未换行半行执行单行 Shiki 分词，复用前一完整行的 GrammarState 而不污染持久化语法状态。
 */
function tokenizePartialCodeLine(
  partialTailLine: string,
  shikiLang: string | null,
  prevGrammarState: ShikiTokenizedLine["stateOut"],
): readonly ShikiClassToken[] | null {
  if (!shikiLang || !partialTailLine || partialTailLine.length > PARTIAL_LINE_HIGHLIGHT_MAX_CHARS) return null;
  const highlighter = getSharedShikiHighlighterIfReady();
  if (!highlighter || !isShikiLanguageLoaded(shikiLang)) return null;
  try {
    const result = highlighter.codeToTokens(partialTailLine, {
      lang: shikiLang,
      themes: ELVES_SHIKI_THEMES,
      grammarState: prevGrammarState,
    });
    const lineTokens = result.tokens[0];
    if (!lineTokens || lineTokens.length === 0) return null;
    const out: ShikiClassToken[] = new Array(lineTokens.length);
    for (let i = 0; i < lineTokens.length; i += 1) {
      const tok = lineTokens[i]!;
      out[i] = { text: tok.content, className: shikiTokenToClassName(tok) };
    }
    return out;
  } catch {
    return null;
  }
}

function appendTokenizedLineToFragment(fragment: DocumentFragment, rawLine: string, tokens: readonly ShikiClassToken[] | null | undefined): void {
  if (tokens && tokens.length > 0) {
    for (let t = 0; t < tokens.length; t += 1) {
      const tok = tokens[t]!;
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
  partialTailTokens: readonly ShikiClassToken[] | null = null,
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
    appendTokenizedLineToFragment(fragment, rawLine, hlLine && hlLine.raw === rawLine ? hlLine.tokens : null);
    wroteAny = true;
  }

  // 正在写的末尾未换行半行：Shiki 就绪时单行即时上色，否则安全回退纯文本。
  if (partialTailLine !== null) {
    if (wroteAny || needLeadingNewline) {
      fragment.appendChild(document.createTextNode("\n"));
    }
    if (partialTailLine) {
      appendTokenizedLineToFragment(fragment, partialTailLine, partialTailTokens);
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
  extra?: { readonly onSettled?: (settledCount: number) => void },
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
      {
        bindOptions,
        isDisposed,
        onSettled: settledCount => {
          extra?.onSettled?.(settledCount);
          if (settledCount > 0 && !isDisposed()) {
            resolveLatestMarkdownCallbacks(callbacks).onImplicitFileRefsSettled?.();
          }
        },
      },
    ),
  );
}

let highlightSequence = 0;

function nextHighlightSequence(): string {
  highlightSequence += 1;
  return String(highlightSequence);
}

function isCodeHighlightSynced(state: ShikiCodeHighlightState | null, shikiLang: string | null, committedLines: readonly string[]): boolean {
  return (
    state !== null &&
    state.lang === shikiLang &&
    state.complete &&
    state.lines.length === committedLines.length &&
    (committedLines.length === 0 ||
      (state.lines[0]?.raw === committedLines[0] && state.lines[committedLines.length - 1]?.raw === committedLines[committedLines.length - 1]))
  );
}

interface CodeBucketRenderKeys {
  major: { buckets: readonly CodeLineBucket[] | null; hlCovered: number };
  minor: { buckets: readonly CodeLineBucket[] | null; hasMajor: boolean; hlCovered: number };
  tail: { tailLines: readonly string[] | null; hasPrev: boolean; hlCovered: number };
  partial: { partial: string | null; colored: boolean; hasPrev: boolean };
}

function createInitialCodeBucketRenderKeys(): CodeBucketRenderKeys {
  return {
    major: { buckets: null, hlCovered: -1 },
    minor: { buckets: null, hasMajor: false, hlCovered: -1 },
    tail: { tailLines: null, hasPrev: false, hlCovered: -1 },
    partial: { partial: null, colored: false, hasPrev: false },
  };
}

function syncCodeBucketsToDom(
  block: CodeMarkdownBlock,
  shikiLang: string | null,
  effectiveHl: ShikiCodeHighlightState | null,
  nodes: {
    readonly codeEl: HTMLElement | null;
    readonly majorSpan: HTMLSpanElement;
    readonly minorSpan: HTMLSpanElement;
    readonly tailSpan: HTMLSpanElement;
    readonly partialSpan: HTMLSpanElement;
  },
  keys: CodeBucketRenderKeys,
): void {
  const { codeEl, majorSpan, minorSpan, tailSpan, partialSpan } = nodes;
  if (codeEl) {
    if (shikiLang) {
      const desiredComplete = effectiveHl?.complete ? "true" : "false";
      if (codeEl.dataset.highlightComplete !== desiredComplete) {
        codeEl.dataset.highlightComplete = desiredComplete;
      }
    } else if ("highlightComplete" in codeEl.dataset) {
      delete codeEl.dataset.highlightComplete;
    }
  }

  const { majorBuckets, minorBuckets, tailLines } = block.codeParts;
  const hlLines = effectiveHl ? effectiveHl.lines : null;
  const hlCount = hlLines ? hlLines.length : 0;

  const majorLineCount = majorBuckets.reduce((sum, bucket) => sum + bucket.lines.length, 0);
  const minorStartLine = majorLineCount;
  const minorLineCount = minorBuckets.reduce((sum, bucket) => sum + bucket.lines.length, 0);
  const tailStartLine = majorLineCount + minorLineCount;

  const majorHlCovered = Math.min(hlCount, majorLineCount);
  if (keys.major.buckets !== majorBuckets || keys.major.hlCovered !== majorHlCovered) {
    if (majorLineCount === 0) majorSpan.replaceChildren();
    else renderLinesRangeIntoBucketSpan(majorSpan, flattenBucketsLines(majorBuckets), hlLines, 0, false, null);
    keys.major = { buckets: majorBuckets, hlCovered: majorHlCovered };
  }

  const hasMajor = majorLineCount > 0;
  const minorHlCovered = Math.max(0, Math.min(hlCount - minorStartLine, minorLineCount));
  if (keys.minor.buckets !== minorBuckets || keys.minor.hasMajor !== hasMajor || keys.minor.hlCovered !== minorHlCovered) {
    if (minorLineCount === 0) minorSpan.replaceChildren();
    else renderLinesRangeIntoBucketSpan(minorSpan, flattenBucketsLines(minorBuckets), hlLines, minorStartLine, hasMajor, null);
    keys.minor = { buckets: minorBuckets, hasMajor, hlCovered: minorHlCovered };
  }

  const hasPrev = majorLineCount > 0 || minorLineCount > 0;
  const tailHlCovered = Math.max(0, Math.min(hlCount - tailStartLine, tailLines.length));
  if (keys.tail.tailLines !== tailLines || keys.tail.hasPrev !== hasPrev || keys.tail.hlCovered !== tailHlCovered) {
    if (tailLines.length === 0) tailSpan.replaceChildren();
    else renderLinesRangeIntoBucketSpan(tailSpan, tailLines, hlLines, tailStartLine, hasPrev, null);
    keys.tail = { tailLines, hasPrev, hlCovered: tailHlCovered };
  }

  const hasPrevForPartial = hasPrev || tailLines.length > 0;
  const canColorPartial =
    block.partialTailLine !== null &&
    block.partialTailLine.length > 0 &&
    Boolean(shikiLang) &&
    isShikiLanguageLoaded(block.rawLanguage) &&
    (block.committedLines.length === 0 || hlCount >= block.committedLines.length);
  const partialPrevGrammarState =
    canColorPartial && block.committedLines.length > 0 && hlLines ? hlLines[block.committedLines.length - 1]?.stateOut : undefined;
  const partialTokens = canColorPartial ? tokenizePartialCodeLine(block.partialTailLine!, shikiLang, partialPrevGrammarState) : null;
  const partialColored = Boolean(partialTokens && partialTokens.length > 0);
  if (keys.partial.partial !== block.partialTailLine || keys.partial.colored !== partialColored || keys.partial.hasPrev !== hasPrevForPartial) {
    if (block.partialTailLine === null) {
      partialSpan.replaceChildren();
    } else {
      const fragment = document.createDocumentFragment();
      if (hasPrevForPartial) fragment.appendChild(document.createTextNode("\n"));
      if (block.partialTailLine) {
        appendTokenizedLineToFragment(fragment, block.partialTailLine, partialTokens);
      }
      partialSpan.replaceChildren(fragment);
    }
    keys.partial = { partial: block.partialTailLine, colored: partialColored, hasPrev: hasPrevForPartial };
  }
}

/**
 * 阶段 4（4-1 / UI-022 热点 2）：聊天定态闭合代码块与 Markdown 文件详情（fileDocument）统一复用全站共享 Shiki 12 MiB 封顶 LRU。
 * 仅在代码块已闭合（block.closed）、非流式活跃尾块（!streamingActive）、无未固化末尾半行（block.partialTailLine === null）且语言受支持时生成缓存键；
 * OPT-047 单块折行开关按 wrapScopeKey::code::block.id 独立维护，绝不混入 ${shikiLang}\0${codeText} 缓存键。
 */
export function resolveSettledCodeHighlightCacheKey(
  block: Pick<CodeMarkdownBlock, "closed" | "partialTailLine" | "codeText">,
  shikiLang: string | null,
  streamingActive = false,
): string {
  return block.closed && !streamingActive && block.partialTailLine === null && shikiLang ? buildShikiHighlightCacheKey(shikiLang, block.codeText) : "";
}

export function readSyncedCachedCodeHighlight(cacheKey: string, shikiLang: string | null, committedLines: readonly string[]): ShikiCodeHighlightState | null {
  if (!cacheKey || !shikiLang) return null;
  const hit = peekCachedShikiHighlightState(cacheKey);
  return isCodeHighlightSynced(hit, shikiLang, committedLines) ? hit : null;
}

function storeCompletedCodeHighlight(cacheKey: string, state: ShikiCodeHighlightState | null): void {
  if (cacheKey && state && state.complete && state.highlightedCount > 0) {
    storeCachedShikiHighlightState(cacheKey, state);
  }
}

const CodePreBucketsView = memo(function CodePreBucketsView({
  block,
  frameBudgetMs,
  fileDocument = false,
  streamingActive = false,
}: {
  readonly block: CodeMarkdownBlock;
  readonly frameBudgetMs: number;
  readonly fileDocument?: boolean;
  readonly streamingActive?: boolean;
}) {
  const shikiLang = useMemo(() => normalizeShikiLanguage(block.rawLanguage), [block.rawLanguage]);
  // 阶段 3.7 & 阶段 4（4-1 / UI-022 热点 2）：定态闭合代码块（含聊天正文 !streamingActive 与 Markdown 文件详情 fileDocument）
  // 统一先查共享 Shiki LRU，虚拟列表滚出重挂首帧直接填桶上色零灰白闪烁；
  // fileDocument 未命中仍走 highlight-worker 离线程着色防冷文档 >50ms 阻塞，聊天流式活跃尾块（streamingActive=true）保持原 0 帧延迟路径不变。
  const cacheKey = resolveSettledCodeHighlightCacheKey(block, shikiLang, streamingActive);
  const [highlightState, setHighlightState] = useState<ShikiCodeHighlightState | null>(() =>
    readSyncedCachedCodeHighlight(cacheKey, shikiLang, block.committedLines),
  );
  const [langReady, setLangReady] = useState<boolean>(() => Boolean(shikiLang && isShikiLanguageLoaded(block.rawLanguage)));
  // 聊天正文仅对 >=256 行大桶启 Worker；fileDocument 闭合代码块（未命中共享缓存时）统一离线程高亮防主线程编译语法卡顿。
  const workerLines =
    block.closed && (block.codeParts.majorBuckets.length > 0 || (fileDocument && block.committedLines.length > 0)) && typeof Worker === "function"
      ? block.committedLines
      : null;

  const codeElRef = useRef<HTMLElement | null>(null);
  const majorSpanRef = useRef<HTMLSpanElement | null>(null);
  const minorSpanRef = useRef<HTMLSpanElement | null>(null);
  const tailSpanRef = useRef<HTMLSpanElement | null>(null);
  const partialSpanRef = useRef<HTMLSpanElement | null>(null);

  const hlStateRef = useRef<ShikiCodeHighlightState | null>(null);
  const schedulerRef = useFrameBudgetScheduler(frameBudgetMs);
  const bucketRenderKeysRef = useRef<CodeBucketRenderKeys | null>(null);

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
    if (isCodeHighlightSynced(hlStateRef.current, shikiLang, block.committedLines)) {
      return;
    }
    const cached = readSyncedCachedCodeHighlight(cacheKey, shikiLang, block.committedLines);
    if (cached) {
      hlStateRef.current = cached;
      setHighlightState(cached);
      return;
    }
    const controller = new AbortController();
    const loadLocal = () => {
      if (isShikiLanguageLoaded(block.rawLanguage)) {
        setLangReady(true);
        return;
      }
      void ensureShikiLanguageLoaded(block.rawLanguage).then(loaded => {
        if (!active) return;
        setLangReady(Boolean(loaded));
      });
    };
    if (workerLines) {
      const target = { authEpoch: workerRuntime.authEpoch, scopeKey: "code", targetId: nextHighlightSequence(), revision: block.id };
      setLangReady(false);
      setHighlightState(null);
      void workerRuntime.run<ShikiCodeHighlightState>("highlight", target, 1, { lines: workerLines, language: shikiLang }, controller.signal).then(
        result => {
          if (cacheKey && result.highlightedCount > 0) {
            storeCachedShikiHighlightState(cacheKey, result);
          }
          if (active) {
            hlStateRef.current = result;
            setHighlightState(result);
          }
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
  }, [block.committedLines, block.id, block.rawLanguage, cacheKey, shikiLang, workerLines]);

  // 增量 Shiki 分词（单帧同步推进超预算时经 rAF 续跑补完大代码块）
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
        storeCompletedCodeHighlight(cacheKey, next);
        setHighlightState(next);
      }
      if (!next.complete) {
        scheduler.schedule(runStep, `shiki-hl:${block.id}`);
      }
    };

    if (!isCodeHighlightSynced(hlStateRef.current, shikiLang, block.committedLines)) {
      scheduler.schedule(runStep, `shiki-hl:${block.id}`);
    } else {
      storeCompletedCodeHighlight(cacheKey, hlStateRef.current);
    }
    return () => {
      active = false;
    };
  }, [block.committedLines, block.id, block.rawLanguage, cacheKey, frameBudgetMs, langReady, shikiLang]);

  // 将 256 行 / 16 行 / 尾部余行 / 正在写的末尾半行在绘制前增量写入独立分桶 <span>（纯 DOM API，仅触碰变更段，避免代码块首挂载空帧闪烁与每字重建前 15 行）
  useIsomorphicLayoutEffect(() => {
    const majorSpan = majorSpanRef.current;
    const minorSpan = minorSpanRef.current;
    const tailSpan = tailSpanRef.current;
    const partialSpan = partialSpanRef.current;
    if (!majorSpan || !minorSpan || !tailSpan || !partialSpan) return;

    // 阶段 4（4-1）：虚拟列表卸载重挂或定态切换首帧绘制前，同步从 useState 初值或共享 Shiki LRU 命中并灌入 hlStateRef，零灰白闪烁。
    if (!isCodeHighlightSynced(hlStateRef.current, shikiLang, block.committedLines)) {
      const syncedCached = isCodeHighlightSynced(highlightState, shikiLang, block.committedLines)
        ? highlightState
        : readSyncedCachedCodeHighlight(cacheKey, shikiLang, block.committedLines);
      if (syncedCached) {
        ensureHighlightAdoptedStyleSheet();
        hlStateRef.current = syncedCached;
      } else if (!hlStateRef.current && highlightState && highlightState.lang === shikiLang) {
        ensureHighlightAdoptedStyleSheet();
        hlStateRef.current = highlightState;
      }
    }

    // 阶段 1-3：语言已同步就绪时，绘制前直接同步推进新增完整行的 Shiki 高亮，实现 0 帧延迟上色；
    // 流式新增少量行（<= 16 行）不受 2ms 预算截断，避免刚从 partialTailLine 换行固化的行短暂退回无色。
    if (shikiLang && !workerLines && isShikiLanguageLoaded(block.rawLanguage)) {
      ensureHighlightAdoptedStyleSheet();
      const cur = hlStateRef.current;
      if (!isCodeHighlightSynced(cur, shikiLang, block.committedLines)) {
        const pendingNewLines = cur && cur.lang === shikiLang ? Math.max(0, block.committedLines.length - cur.lines.length) : block.committedLines.length;
        const next = advanceIncrementalShikiHighlight(block.committedLines, block.rawLanguage, cur, {
          budgetMs: pendingNewLines <= 16 ? Number.POSITIVE_INFINITY : frameBudgetMs,
        });
        if (next) {
          hlStateRef.current = next;
          storeCompletedCodeHighlight(cacheKey, next);
        }
      }
    }

    if (isCodeHighlightSynced(hlStateRef.current, shikiLang, block.committedLines)) {
      storeCompletedCodeHighlight(cacheKey, hlStateRef.current);
    }

    const effectiveHl =
      hlStateRef.current && hlStateRef.current.lang === shikiLang
        ? hlStateRef.current
        : highlightState && highlightState.lang === shikiLang
          ? highlightState
          : null;
    if (!bucketRenderKeysRef.current) bucketRenderKeysRef.current = createInitialCodeBucketRenderKeys();
    syncCodeBucketsToDom(
      block,
      shikiLang,
      effectiveHl,
      { codeEl: codeElRef.current, majorSpan, minorSpan, tailSpan, partialSpan },
      bucketRenderKeysRef.current,
    );
  }, [block, cacheKey, frameBudgetMs, highlightState, langReady, shikiLang, workerLines]);

  return (
    <pre>
      {/* data-highlight-complete 统一由上方 layoutEffect 单源写入，避免流式重渲染期间 JSX 与 ref 状态来回覆写触发整棵 <code> 子树样式重算 */}
      <code ref={codeElRef} data-highlight-lang={shikiLang || undefined}>
        <span ref={majorSpanRef} data-code-bucket="major" />
        <span ref={minorSpanRef} data-code-bucket="minor" />
        <span ref={tailSpanRef} data-code-bucket="tail" />
        <span ref={partialSpanRef} data-code-bucket="partial" />
      </code>
    </pre>
  );
});

const CodeBlockView = memo(function CodeBlockView({
  block,
  callbacks,
  streamingActive = false,
}: {
  readonly block: CodeMarkdownBlock;
  readonly callbacks: MarkdownInteractionCallbacks;
  readonly streamingActive?: boolean;
}) {
  const blockRef = useRef<HTMLDivElement | null>(null);
  // OPT-047 & 4-1：单块折行状态按稳定块身份（wrapScopeKey::code::block.id）独立存储，跨虚拟滚动卸载重挂保留且不污染 Shiki 缓存键。
  const wrapKey = callbacks.wrapScopeKey ? `${callbacks.wrapScopeKey}::code::${block.id}` : "";
  const [wrap, setWrap] = useState(() => (wrapKey ? isCodeBlockWrapped(wrapKey) : false));
  const latestCallbacksRef = useRef(callbacks);
  useIsomorphicLayoutEffect(() => {
    latestCallbacksRef.current = callbacks;
  });
  useIsomorphicLayoutEffect(() => {
    setWrap(wrapKey ? isCodeBlockWrapped(wrapKey) : false);
  }, [wrapKey]);
  const renderMermaidBlock = callbacks.renderMermaidBlock;
  const hasCustomMermaidRenderer = Boolean(renderMermaidBlock);
  const fileDocument = callbacks.fileDocument;
  const getLatestFromCallbacks = callbacks.getLatestCallbacks;
  const fallbackOnCopyCode = callbacks.onCopyCode;
  const fallbackOnMermaidModeToggle = callbacks.onMermaidModeToggle;

  const handleCopy = useCallback(() => {
    const codeText = block.codeText;
    const onCopyCode = getLatestFromCallbacks?.()?.onCopyCode ?? fallbackOnCopyCode;
    if (onCopyCode) {
      onCopyCode(codeText, block.rawLanguage);
    } else {
      void copyText(codeText);
    }
  }, [block.codeText, block.rawLanguage, fallbackOnCopyCode, getLatestFromCallbacks]);

  // 用户要求（2026-12-29，OPT-047 & R36-2）：会话正文与 Markdown 文档中的非 Mermaid 围栏代码块在复制按钮左侧提供单块「换行」开关，
  // 切换折行同步持久化至 512 容量 LRU 记忆（跨虚拟列表卸载重挂不丢失）并复用 onMermaidModeToggle 通知非吸收收缩，绝不改原文与复制结果。
  const handleToggleWrap = useCallback(() => {
    setWrap(prev => {
      const next = !prev;
      if (wrapKey) setCodeBlockWrapped(wrapKey, next);
      return next;
    });
    const onMermaidModeToggle = getLatestFromCallbacks?.()?.onMermaidModeToggle ?? fallbackOnMermaidModeToggle;
    onMermaidModeToggle?.();
  }, [fallbackOnMermaidModeToggle, getLatestFromCallbacks, wrapKey]);

  // 按 6072e9be6 恢复（LP-0342）：闭合的 Mermaid 块按各自滚动容器（消息区/文件预览区）独立复用 IntersectionObserver，
  // 监听 data-theme / prefers-color-scheme 自动重绘，文件预览使用自身滚动区布局事务（withStableMessageLayout）。
  // 通过 latestCallbacksRef 读取回调而非依赖整个 callbacks 对象，避免父组件重渲染（如视口切换触发 ResizeObserver 更新 gutter 或开关灯箱）
  // 反复销毁并重建 Mermaid 监听而中途取消手机端触屏长按计时器（LP-0753）。
  useEffect(() => {
    const el = blockRef.current;
    if (!el || !block.isMermaid || hasCustomMermaidRenderer) return;

    const getLatestCallbacks = () => resolveLatestMarkdownCallbacks(latestCallbacksRef.current);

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
      isVisible: () => getLatestCallbacks().isDocumentVisible(),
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

  if (block.isMermaid && renderMermaidBlock) {
    return (
      <div className="code-block mermaid-block" data-code-lang={langAttr}>
        {renderMermaidBlock({ source: block.codeText, block, onCopy: handleCopy })}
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

  const isMermaidFence = block.language.toLowerCase() === "mermaid";

  return (
    <div ref={blockRef} className={!isMermaidFence && wrap ? "code-block is-wrapped" : "code-block"} data-code-lang={langAttr}>
      <div className="code-header">
        <span>{block.language}</span>
        {isMermaidFence ? (
          <button className="copy-code" type="button" onClick={handleCopy}>
            复制
          </button>
        ) : (
          <div className="code-header-actions">
            <Button
              variant={wrap ? "accent" : "secondary"}
              size="sm"
              compact
              aria-label="自动换行"
              title="自动换行"
              aria-pressed={wrap}
              leadingIcon={<Icon name="wrapText" size="1em" />}
              onClick={handleToggleWrap}
              className="code-wrap-toggle h-7 min-h-7 min-w-0 px-2"
            >
              换行
            </Button>
            <button className="copy-code" type="button" onClick={handleCopy}>
              复制
            </button>
          </div>
        )}
      </div>
      <CodePreBucketsView block={block} frameBudgetMs={callbacks.frameBudgetMs} fileDocument={fileDocument} streamingActive={streamingActive} />
    </div>
  );
});

/**
 * 表格已完成行单元（仅渲染 DOMPurify 净化后的 <tr> 内部单元格 HTML；引用 === 不变时 memo 跳过重渲染）。
 */
const TableRowView = memo(function TableRowView({
  row,
  streamingActive = false,
  isActiveRow = false,
  fadeOnMount = false,
  fadeLedger,
}: {
  readonly row: TableRowBlock;
  readonly streamingActive?: boolean;
  readonly isActiveRow?: boolean;
  readonly fadeOnMount?: boolean;
  readonly fadeLedger?: StreamFadeLedger;
}) {
  const rowRef = useRef<HTMLTableRowElement | null>(null);
  // React 只写第一次的内容，之后都由 patchStreamingHtml 就地改。用 useState 存，渲染时不读 ref，否则 React Compiler 会放弃优化这个组件。
  const [firstHtml] = useState(row.trInnerHtml);
  const appliedHtmlRef = useRef<string | null>(null);
  const initialFadeOnMountRef = useRef<boolean>(fadeOnMount);
  const fadeLedgerRef = useRef<StreamFadeLedger | undefined>(fadeLedger);

  useIsomorphicLayoutEffect(() => {
    fadeLedgerRef.current = fadeLedger;
  });

  useIsomorphicLayoutEffect(() => {
    const el = rowRef.current;
    if (!el) return;
    const suppressed = isStreamFadeSuppressed(el, fadeLedgerRef.current);
    if (appliedHtmlRef.current === null) {
      appliedHtmlRef.current = firstHtml;
      if (streamingActive || initialFadeOnMountRef.current) {
        seedStreamAtomicRawHtml(el);
        if (initialFadeOnMountRef.current && streamingActive && !suppressed && canAnimateStreamFade()) {
          fadeNewElementText(el, 0, true);
        }
      }
    }
    if (appliedHtmlRef.current !== row.trInnerHtml) {
      patchStreamingHtml(el, row.trInnerHtml, streamingActive && !suppressed);
      appliedHtmlRef.current = row.trInnerHtml;
    } else if (!canAnimateStreamFade() || suppressed) {
      unwrapStreamFadeSpans(el);
    }
  }, [firstHtml, row.trInnerHtml, streamingActive]);

  // 仅允许来自 markdownRenderer.ts DOMPurify 净化后的单元格 HTML
  return (
    <tr
      ref={rowRef}
      data-streaming-active-block={streamingActive ? "true" : undefined}
      data-table-active-row={isActiveRow ? "true" : undefined}
      dangerouslySetInnerHTML={{ __html: firstHtml }}
    />
  );
});

const TableBlockView = memo(function TableBlockView({
  block,
  callbacks,
  streamingActive = false,
  fadeActive = streamingActive,
  fadeOnMount = false,
  fadeLedger,
}: {
  readonly block: TableMarkdownBlock;
  readonly callbacks: MarkdownInteractionCallbacks;
  readonly streamingActive?: boolean;
  readonly fadeActive?: boolean;
  readonly fadeOnMount?: boolean;
  readonly fadeLedger?: StreamFadeLedger;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const theadRef = useRef<HTMLTableSectionElement | null>(null);
  const tbodyRef = useRef<HTMLTableSectionElement | null>(null);
  const lastLockedWidthRef = useRef<number>(0);
  const [firstTheadHtml] = useState(block.theadInnerHtml);
  const appliedTheadHtmlRef = useRef<string | null>(null);
  const hadTableFadeRef = useRef<boolean>(fadeActive || fadeOnMount);
  const initialFadeOnMountRef = useRef<boolean>(fadeOnMount);
  const fadeLedgerRef = useRef<StreamFadeLedger | undefined>(fadeLedger);
  // 首次挂载时已有的表格行交由表级 applyStreamMountFade 统一处理（覆盖切回/刷新零淡入与换组件接力）；挂载后流式新增的行由 TableRowView 自行渐显。
  const [initialRowIds] = useState<ReadonlySet<string>>(() => {
    const ids = block.committedRows.map(row => row.id);
    if (block.activeRow) ids.push(block.activeRow.id);
    return new Set(ids);
  });
  const [initialCommittedRowIds] = useState<ReadonlySet<string>>(() => new Set(fadeOnMount ? [] : block.committedRows.map(row => row.id)));
  const latestCallbacksRef = useRef<MarkdownInteractionCallbacks>(callbacks);
  const hasCustomProber = Boolean(callbacks.hasImplicitFileRefProber ?? callbacks.implicitFileRefProber);

  useIsomorphicLayoutEffect(() => {
    fadeLedgerRef.current = fadeLedger;
    latestCallbacksRef.current = callbacks;
  });

  useIsomorphicLayoutEffect(() => {
    if (fadeActive) hadTableFadeRef.current = true;
    const thead = theadRef.current;
    if (!thead) return;
    const suppressed = isStreamFadeSuppressed(thead, fadeLedgerRef.current);
    if (appliedTheadHtmlRef.current === null) {
      appliedTheadHtmlRef.current = firstTheadHtml;
      if (hadTableFadeRef.current) seedStreamAtomicRawHtml(thead);
    }
    if (appliedTheadHtmlRef.current !== block.theadInnerHtml) {
      patchStreamingHtml(thead, block.theadInnerHtml, fadeActive && !suppressed);
      appliedTheadHtmlRef.current = block.theadInnerHtml;
    } else if (!canAnimateStreamFade() || suppressed) {
      unwrapStreamFadeSpans(thead);
    }
  }, [block.theadInnerHtml, fadeActive, firstTheadHtml]);

  // 表格首次挂载（含新诞生表格与换组件接力）统一处理表头与首帧行的渐显；卸载切换为 HtmlBlockView 时交出仍在播的渐显区间，防止已全显表格字重新变淡。
  useIsomorphicLayoutEffect(() => {
    const el = rootRef.current;
    const tbl = tableRef.current;
    if (el && initialFadeOnMountRef.current && fadeActive) {
      applyStreamMountFade(el, true, fadeLedgerRef.current);
    }
    return () => {
      if (el && hadTableFadeRef.current) {
        recordRetiredStreamFade(fadeLedgerRef.current, captureRetiredStreamFade(el));
      }
      unlockStreamingTableColumns(tbl);
    };
  }, []);

  // UI-043 & R36-1（陷阱 P2 防护）：只要流式活跃且已有 >=1 行已提交完整行（禁加 activeRow !== null 防换行空窗拆锁），
  // 无论表宽占比如何一律挂 <colgroup data-stream-col-lock> 锁死已完成列宽；活跃行有内容期间单调扩宽且绝不缩小任意列；流式结束归还原生 auto。
  const colLockActive = streamingActive && block.committedRows.length >= 1;
  const activeRowHtml = colLockActive ? (block.activeRow?.trInnerHtml ?? "") : "";
  const activeRowAllCellsFilled = Boolean(activeRowHtml && isActiveRowTrailingCellFilled(activeRowHtml));

  useIsomorphicLayoutEffect(() => {
    if (!colLockActive) {
      unlockStreamingTableColumns(tableRef.current);
      lastLockedWidthRef.current = 0;
      return;
    }
    const measuredWidth = lockStreamingTableColumns(rootRef.current, tableRef.current, theadRef.current, tbodyRef.current);
    if (measuredWidth !== null) {
      lastLockedWidthRef.current = measuredWidth;
    }
  }, [colLockActive, block.committedRows.length, block.theadInnerHtml]);

  useIsomorphicLayoutEffect(() => {
    if (!colLockActive || !activeRowHtml) return;
    expandTableLockForOverflowingActiveRow(rootRef.current, tableRef.current, theadRef.current, tbodyRef.current, activeRowAllCellsFilled);
  }, [colLockActive, activeRowHtml, activeRowAllCellsFilled]);

  useEffect(() => {
    const container = rootRef.current;
    if (!colLockActive || !container || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => {
      const nextWidth = container.clientWidth;
      if (!(nextWidth > 0) || Math.abs(nextWidth - lastLockedWidthRef.current) < 1) return;
      const measured = lockStreamingTableColumns(container, tableRef.current, theadRef.current, tbodyRef.current);
      if (measured !== null) lastLockedWidthRef.current = measured;
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [colLockActive]);

  // F7：表格行上的 data-streaming-active-block 与路径校验副作用统一使用同一条件（fadeActive），
  // 防止表格先于正文进入 settledBlocks（streamingActive 先变 false 但 fadeActive 仍为 true）后，渐显结束时漏补路径校验。
  const tableStreamingGuardActive = fadeActive;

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
    block.committedRows,
    block.activeRow?.raw,
    callbacks.implicitFileRefOwnerKey,
    callbacks.verifyImplicitFileRefs,
    hasCustomProber,
    tableStreamingGuardActive,
  ]);

  const allRows = block.activeRow ? [...block.committedRows, block.activeRow] : block.committedRows;
  const activeRowId = block.activeRow?.id ?? null;
  const hasBody = allRows.length > 0;

  return (
    <div ref={rootRef} className="table-scroll">
      <table ref={tableRef}>
        {/* 仅允许来自 markdownRenderer.ts DOMPurify 净化后的表头 HTML */}
        <thead
          ref={theadRef}
          data-streaming-active-block={tableStreamingGuardActive ? "true" : undefined}
          dangerouslySetInnerHTML={{ __html: firstTheadHtml }}
        />
        {hasBody ? (
          <tbody ref={tbodyRef}>
            {/* 将 committedRows 与 activeRow 合并在同一子数组渲染，确保行提交时沿用相同 row.id 原位复用 <tr> 与增量补丁，绝不卸载重挂闪暗。 */}
            {allRows.map(row => (
              <TableRowView
                key={row.id}
                row={row}
                streamingActive={tableStreamingGuardActive && !initialCommittedRowIds.has(row.id)}
                isActiveRow={activeRowId !== null && row.id === activeRowId}
                fadeOnMount={!initialRowIds.has(row.id)}
                fadeLedger={fadeLedger}
              />
            ))}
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
      cleanups.push(
        bindGuardedClick(skill, () => {
          stageNextLayoutMotionTarget(skill);
          onOpenSkillFile(targetPath);
        }),
      );
    }
    reference.replaceWith(skill);
  }
  return cleanups;
}

/** 读取最新的 Markdown 交互回调对象，避免 HtmlBlockView 因父组件重渲染触发 DOM 增强 effect teardown（LP-0622 / LP-0623）。 */
export function resolveLatestMarkdownCallbacks<T extends { readonly latestRef?: { readonly current: T | null }; readonly getLatestCallbacks?: () => T | null }>(
  callbacks: T,
): T {
  return callbacks.getLatestCallbacks?.() ?? callbacks.latestRef?.current ?? callbacks;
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
  fadeActive = streamingActive,
  fadeOnMount = false,
  fadeLedger,
}: {
  readonly block: HtmlMarkdownBlock;
  readonly callbacks: MarkdownInteractionCallbacks;
  readonly streamingActive?: boolean;
  readonly fadeActive?: boolean;
  readonly fadeOnMount?: boolean;
  readonly fadeLedger?: StreamFadeLedger;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fadeLedgerRef = useRef<StreamFadeLedger | undefined>(fadeLedger);
  const fadeActiveRef = useRef<boolean>(fadeActive);
  const initialFadeOnMountRef = useRef<boolean>(fadeOnMount);
  const latestCallbacksRef = useRef<MarkdownInteractionCallbacks>(callbacks);
  const blockIdRef = useRef<string>(block.id);
  const mediaCleanupsRef = useRef<Map<Element, () => void>>(new Map());
  const appliedHtmlRef = useRef<string | null>(null);
  const unmountedRef = useRef(false);

  useIsomorphicLayoutEffect(() => {
    fadeLedgerRef.current = fadeLedger;
    latestCallbacksRef.current = callbacks;
    blockIdRef.current = block.id;
  });

  const nextHasMedia = blockHtmlContainsPreservableMedia(block.html);
  // 媒体块与流式块锁定传给 React 的初始 HTML，后续更新由 reconcileHtmlBlockPreservingMedia / patchStreamingHtml 就地修改，
  // 防止流式追加或结束时 React 整块重写 innerHTML 打断渐显、重建链接图标或重载媒体。
  const [lockedState, setLockedState] = useState<{ readonly html: string; readonly streamed: boolean } | null>(() =>
    fadeActive || fadeOnMount ? { html: block.html, streamed: true } : nextHasMedia ? { html: block.html, streamed: false } : null,
  );
  if ((fadeActive || fadeOnMount) && !lockedState?.streamed) {
    setLockedState({ html: lockedState?.html ?? block.html, streamed: true });
  } else if (nextHasMedia && lockedState === null) {
    setLockedState({ html: block.html, streamed: false });
  } else if (!nextHasMedia && lockedState !== null && !lockedState.streamed) {
    setLockedState(null);
  }
  const isStreamManaged = Boolean(lockedState?.streamed);
  const isStreamManagedRef = useRef<boolean>(isStreamManaged);
  const renderedHtmlProp = lockedState ? lockedState.html : block.html;

  useIsomorphicLayoutEffect(() => {
    fadeActiveRef.current = fadeActive;
    if (isStreamManaged) isStreamManagedRef.current = true;
    const el = containerRef.current;
    if (el && (!canAnimateStreamFade() || isStreamFadeSuppressed(el, fadeLedgerRef.current))) {
      unwrapStreamFadeSpans(el);
    }
  }, [fadeActive, isStreamManaged]);

  useIsomorphicLayoutEffect(() => {
    const el = containerRef.current;
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (el && isStreamManagedRef.current) {
        recordRetiredStreamFade(fadeLedgerRef.current, captureRetiredStreamFade(el));
      }
      for (const dispose of mediaCleanupsRef.current.values()) dispose();
      mediaCleanupsRef.current.clear();
    };
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const getLatestCallbacks = () => resolveLatestMarkdownCallbacks(latestCallbacksRef.current);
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

    const getLatestHtmlWrapPrefix = () => {
      const scope = getLatestCallbacks().wrapScopeKey;
      return scope ? `${scope}::html::${blockIdRef.current}` : "";
    };
    const unbindCodeCopy = bindHtmlBlockCodeCopyDelegation(
      el,
      () => getLatestCallbacks().onCopyCode,
      () => getLatestCallbacks().onMermaidModeToggle,
      getLatestHtmlWrapPrefix,
    );
    el.addEventListener("click", handleClick);
    el.addEventListener("contextmenu", handleContextMenu);
    return () => {
      unbindCodeCopy();
      el.removeEventListener("click", handleClick);
      el.removeEventListener("contextmenu", handleContextMenu);
    };
  }, []);

  useIsomorphicLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const getLatestCallbacks = () => resolveLatestMarkdownCallbacks(latestCallbacksRef.current);
    const initialCallbacks = getLatestCallbacks();
    const isFirstMount = appliedHtmlRef.current === null;
    const html = block.html;

    if (isFirstMount) {
      if (isStreamManagedRef.current && (html.includes("<a") || html.includes("<button") || html.includes("message-") || html.includes("local-file"))) {
        seedStreamAtomicRawHtml(el);
      }
    } else if (appliedHtmlRef.current !== html) {
      if (nextHasMedia) {
        if (el.querySelector(BLOCK_MEDIA_PRESERVE_SELECTOR)) {
          const fresh = document.createElement("div");
          fresh.innerHTML = html;
          reconcileHtmlBlockPreservingMedia(el, fresh, initialCallbacks.mediaReadVersion ?? 0);
        } else {
          el.innerHTML = html;
        }
      } else if (isStreamManagedRef.current) {
        const suppressed = isStreamFadeSuppressed(el, fadeLedgerRef.current);
        patchStreamingHtml(el, html, fadeActiveRef.current && !suppressed);
      }
    }
    appliedHtmlRef.current = html;

    if (mediaCleanupsRef.current.size > 0) {
      for (const [mediaEl, dispose] of [...mediaCleanupsRef.current.entries()]) {
        if (!el.contains(mediaEl)) {
          dispose();
          mediaCleanupsRef.current.delete(mediaEl);
        }
      }
    }

    if (html.includes("data-local-file-path")) {
      bindLocalFileReferences(el, createLocalFileBindOptions(initialCallbacks));
    }
    if (html.includes("code-wrap-toggle")) {
      const getLatestHtmlWrapPrefix = () => {
        const scope = getLatestCallbacks().wrapScopeKey;
        return scope ? `${scope}::html::${blockIdRef.current}` : "";
      };
      enhanceHtmlBlockCodeWrapButtons(el, getLatestHtmlWrapPrefix);
    }

    const cleanups: Array<() => void> = [];
    if (html.includes("message-skill-reference")) {
      const hasSkillOpener = Boolean(initialCallbacks.onOpenSkillFile || initialCallbacks.onOpenFileLink);
      const skillOpener = hasSkillOpener
        ? (path: string) => {
            const cb = getLatestCallbacks();
            if (cb.onOpenSkillFile) return cb.onOpenSkillFile(path);
            cb.onOpenFileLink?.(path);
          }
        : undefined;
      cleanups.push(...enhanceMessageSkillReferences(el, skillOpener));
    }
    if (html.includes("message-file-mention")) {
      const dynamicNotice = (message: string, isError?: boolean) => {
        const cb = getLatestCallbacks();
        if (cb.onNotice) cb.onNotice(message, isError);
        else protocolNotice(message, isError);
      };
      cleanups.push(...enhanceMessageFileMentions(el, dynamicNotice));
    }
    if (html.includes("message-inline-quote")) {
      const dynamicQuoteActivator = initialCallbacks.onActivateInlineQuote
        ? (quote: InlineQuoteInputLike) => getLatestCallbacks().onActivateInlineQuote?.(quote)
        : undefined;
      cleanups.push(...enhanceMessageInlineQuotes(el, initialCallbacks.inlineQuotes, dynamicQuoteActivator));
    }

    if (nextHasMedia) {
      bindHtmlBlockMessageImages(el, mediaCleanupsRef.current, getLatestCallbacks, () => unmountedRef.current);
      bindHtmlBlockVideoPreviews(el, mediaCleanupsRef.current);
    }

    if (isFirstMount && isStreamManagedRef.current && !nextHasMedia) {
      applyStreamMountFade(el, initialFadeOnMountRef.current && fadeActiveRef.current, fadeLedgerRef.current);
    }

    if (cleanups.length === 0) return;
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, [block.html, nextHasMedia]);

  // 独立监听 mediaReadVersion 推进以自动重载失败图片占位，避免重渲染 teardown 已替换的 DOM 监听。（LP-0622 / LP-0623）
  // 注意：button.image-load-retry 是图片加载失败后在 DOM 中动态 replaceWith 插入的，block.html 原文永不含 "image-load-retry"，须按 nextHasMedia 过滤无媒体块。
  useEffect(() => {
    const el = containerRef.current;
    const currentMediaReadVersion = callbacks.mediaReadVersion ?? 0;
    if (!el || currentMediaReadVersion <= 0 || !nextHasMedia) return;
    for (const retryBtn of el.querySelectorAll<HTMLButtonElement>("button.image-load-retry")) {
      const failedVer = Number(retryBtn.dataset.mediaReadVersion || "0");
      if (currentMediaReadVersion > failedVer) {
        (retryBtn as HTMLButtonElement & { __elvesRetryReload?: () => void }).__elvesRetryReload?.();
      }
    }
  }, [block.html, callbacks.mediaReadVersion, nextHasMedia]);

  // 按 6072e9be6 恢复（LP-0303 / LP-0610）并修复流式定态漏探盲区：
  // 统一在此单点监听块内容、隐式路径归属键、验证开关与流式尾块结束（streamingActive: true -> false，即便 block.html 引用复用未变），
  // 流式活跃尾块跳过半截路径探活，定态后立即执行同步缓存直定与异步双桶补探（不卸载已有 .message-skill / .image-load-retry 监听）。
  const hasCustomProber = Boolean(callbacks.hasImplicitFileRefProber ?? callbacks.implicitFileRefProber);
  useIsomorphicLayoutEffect(() => {
    const el = containerRef.current;
    if (!el || streamingActive || !block.html.includes("pending-file")) return;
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
  fadeActive = streamingActive,
  fadeOnMount = false,
  fadeLedger,
}: {
  readonly block: MarkdownBlock;
  readonly callbacks: MarkdownInteractionCallbacks;
  readonly streamingActive?: boolean;
  readonly fadeActive?: boolean;
  readonly fadeOnMount?: boolean;
  readonly fadeLedger?: StreamFadeLedger;
}) {
  switch (block.kind) {
    case "code":
      return <CodeBlockView block={block} callbacks={callbacks} streamingActive={streamingActive} />;
    case "table":
      return (
        <TableBlockView
          block={block}
          callbacks={callbacks}
          streamingActive={streamingActive}
          fadeActive={fadeActive}
          fadeOnMount={fadeOnMount}
          fadeLedger={fadeLedger}
        />
      );
    case "html":
      return (
        <HtmlBlockView
          block={block}
          callbacks={callbacks}
          streamingActive={streamingActive}
          fadeActive={fadeActive}
          fadeOnMount={fadeOnMount}
          fadeLedger={fadeLedger}
        />
      );
  }
});

// 阶段 3.7（含 [MUST-6]）：所有非首屏 ViewportMountedBlock 共享单一视口 IntersectionObserver，
// 且回调内按每帧上限（5 块）分批激活挂载、剩余经 rAF 续批，避免 600px rootMargin 单帧同步批量挂出 20+ 块形成 >50ms 主线程长任务。
let sharedViewportObserver: IntersectionObserver | null = null;
let sharedViewportObserverCtor: typeof IntersectionObserver | null = null;
const sharedViewportCallbacks = new WeakMap<Element, () => void>();
let sharedViewportObservedCount = 0;
const sharedViewportPendingQueue: Array<{ cancelled: boolean; readonly run: () => void }> = [];
let sharedViewportDrainRaf: number | null = null;

function flushSharedViewportQueue(): void {
  let activated = 0;
  while (sharedViewportPendingQueue.length > 0 && activated < SHARED_VIEWPORT_MAX_MOUNTS_PER_FRAME) {
    const task = sharedViewportPendingQueue.shift()!;
    if (task.cancelled) continue;
    activated += 1;
    task.run();
  }
  if (sharedViewportPendingQueue.length > 0 && sharedViewportDrainRaf === null && typeof requestAnimationFrame === "function") {
    sharedViewportDrainRaf = requestAnimationFrame(() => {
      sharedViewportDrainRaf = null;
      flushSharedViewportQueue();
    });
  }
}

function observeSharedViewportSlot(node: Element, onVisible: () => void): () => void {
  const Ctor = typeof IntersectionObserver === "function" ? IntersectionObserver : null;
  if (!Ctor) return () => {};
  let pendingTask: { cancelled: boolean; readonly run: () => void } | null = null;
  if (!sharedViewportObserver || sharedViewportObserverCtor !== Ctor) {
    sharedViewportObserver?.disconnect();
    sharedViewportObservedCount = 0;
    sharedViewportObserverCtor = Ctor;
    sharedViewportObserver = new Ctor(
      entries => {
        let enqueued = false;
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i]!;
          if (!entry.isIntersecting) continue;
          const cb = sharedViewportCallbacks.get(entry.target);
          if (cb) {
            sharedViewportCallbacks.delete(entry.target);
            sharedViewportObserver?.unobserve(entry.target);
            sharedViewportObservedCount = Math.max(0, sharedViewportObservedCount - 1);
            enqueued = true;
            cb();
          }
        }
        if (enqueued && sharedViewportDrainRaf === null) {
          flushSharedViewportQueue();
        }
        if (sharedViewportObservedCount === 0 && sharedViewportObserver) {
          sharedViewportObserver.disconnect();
          sharedViewportObserver = null;
        }
      },
      { rootMargin: VIEWPORT_OBSERVER_ROOT_MARGIN },
    );
  }
  const activeObserver = sharedViewportObserver;
  sharedViewportCallbacks.set(node, () => {
    if (typeof requestAnimationFrame !== "function") {
      onVisible();
      return;
    }
    pendingTask = { cancelled: false, run: onVisible };
    sharedViewportPendingQueue.push(pendingTask);
  });
  sharedViewportObservedCount += 1;
  activeObserver.observe(node);
  return () => {
    if (pendingTask) pendingTask.cancelled = true;
    if (sharedViewportCallbacks.delete(node)) {
      activeObserver.unobserve(node);
      sharedViewportObservedCount = Math.max(0, sharedViewportObservedCount - 1);
      if (sharedViewportObservedCount === 0 && sharedViewportObserver === activeObserver) {
        activeObserver.disconnect();
        sharedViewportObserver = null;
      }
    }
  };
}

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
    return observeSharedViewportSlot(node, () => setMounted(true));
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

function joinSigList<T>(list: readonly T[] | undefined, fmt: (item: T) => string): string {
  return list && list.length > 0 ? list.map(fmt).join("\u001E") : "";
}

function serializeSkillsSignature(skills: readonly SkillDescriptorLike[] | undefined): string {
  return joinSigList(skills, item => `${item.name}\u001F${item.command ?? ""}\u001F${item.displayName ?? ""}\u001F${item.path}`);
}

function serializeInlineQuotesSignature(inlineQuotes: readonly InlineQuoteInputLike[] | undefined): string {
  return joinSigList(
    inlineQuotes,
    item =>
      `${item.placement ?? ""}\u001F${item.promptRange?.[0] ?? ""},${item.promptRange?.[1] ?? ""}\u001F${item.kind ?? ""}\u001F${item.role ?? ""}\u001F${item.preview ?? ""}\u001F${item.text ?? ""}`,
  );
}

function serializeRemoteImagesSignature(images: readonly RemoteImageAssetLike[] | undefined): string {
  return joinSigList(images, img => `${img.source ?? ""}\u001F${img.url ?? ""}\u001F${img.name ?? ""}\u001F${img.mime ?? ""}`);
}

function serializeRemoteVideosSignature(videos: readonly RemoteVideoAssetLike[] | undefined): string {
  return joinSigList(videos, v => `${v.source ?? ""}\u001F${v.url ?? ""}\u001F${v.poster ?? ""}\u001F${v.name ?? ""}`);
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

interface MarkdownIncrementalSession {
  engineSignature: string;
  cacheKey: string | null;
  engine: IncrementalMarkdownEngine | null;
  snapshot: IncrementalMarkdownSnapshot;
  /** 记录当前活引擎正在分片解析的目标全文，防止同实例静默追加更新时误复用旧文本分片。 */
  longParseTargetText: string | null;
  /** 阶段 3.7 [MUST-4]：记录该实例是否已提交过完整文档快照；已完整提交后同文件刷新走活引擎增量 update，避免 beginLongParse reset 塌缩 scrollHeight。 */
  hasCommittedFullDocument: boolean;
}

// 按组件令牌持有同配置单引擎增量会话：命中已定态 LRU 缓存时零引擎构造，流式推进时复用同一活引擎保持块 ID 不变（防 E3 重建/掉色）。
const MARKDOWN_SESSIONS_BY_TOKEN = new WeakMap<object, MarkdownIncrementalSession>();

function shouldUseChunkedColdParse(
  token: object,
  configSignature: string,
  useDocumentWorker: boolean,
  fileDocument: boolean,
  streaming: boolean,
  hasSettledCacheHit: boolean,
  textLength: number,
): boolean {
  if (useDocumentWorker || !fileDocument || streaming || hasSettledCacheHit || textLength <= CHUNKED_FILE_PARSE_THRESHOLD_CHARS) {
    return false;
  }
  const existing = MARKDOWN_SESSIONS_BY_TOKEN.get(token);
  if (existing && existing.engineSignature === configSignature && existing.hasCommittedFullDocument && existing.longParseTargetText === null) {
    return false;
  }
  return true;
}

function getOrCreateMarkdownSession(
  token: object,
  configSignature: string,
  settledCacheKey: string | null,
  createEngine: () => IncrementalMarkdownEngine,
  text: string,
  streaming: boolean,
  fileDocument: boolean,
  useDocumentWorker: boolean,
  isLongFile: boolean,
): MarkdownIncrementalSession {
  const existing = MARKDOWN_SESSIONS_BY_TOKEN.get(token);
  if (existing) return existing;
  if (!useDocumentWorker) {
    const cached = peekSettledMarkdownSnapshot(settledCacheKey, text);
    if (cached) {
      const created: MarkdownIncrementalSession = {
        engineSignature: configSignature,
        cacheKey: settledCacheKey,
        engine: null,
        snapshot: cached,
        longParseTargetText: null,
        hasCommittedFullDocument: true,
      };
      MARKDOWN_SESSIONS_BY_TOKEN.set(token, created);
      return created;
    }
  }
  const engine = createEngine();
  if (useDocumentWorker) {
    const created: MarkdownIncrementalSession = {
      engineSignature: configSignature,
      cacheKey: null,
      engine,
      snapshot: engine.getSnapshot(),
      longParseTargetText: null,
      hasCommittedFullDocument: false,
    };
    MARKDOWN_SESSIONS_BY_TOKEN.set(token, created);
    return created;
  }
  if (isLongFile) {
    const progress = engine.beginLongParse(text, CHUNKED_FILE_PARSE_SLICE_CHARS);
    const created: MarkdownIncrementalSession = {
      engineSignature: configSignature,
      cacheKey: progress.done ? settledCacheKey : null,
      engine,
      snapshot: progress.snapshot,
      longParseTargetText: progress.done ? null : text,
      hasCommittedFullDocument: progress.done,
    };
    MARKDOWN_SESSIONS_BY_TOKEN.set(token, created);
    return created;
  }
  const firstSnapshot = engine.update(text, { streaming });
  storeSettledMarkdownSnapshot(settledCacheKey, firstSnapshot);
  const created: MarkdownIncrementalSession = {
    engineSignature: configSignature,
    cacheKey: settledCacheKey,
    engine,
    snapshot: firstSnapshot,
    longParseTargetText: null,
    hasCommittedFullDocument: true,
  };
  MARKDOWN_SESSIONS_BY_TOKEN.set(token, created);
  return created;
}

function resolveMarkdownSyncSnapshot(
  token: object,
  configSignature: string,
  settledCacheKey: string | null,
  createEngine: () => IncrementalMarkdownEngine,
  text: string,
  streaming: boolean,
  fileDocument: boolean,
  useDocumentWorker: boolean,
  isLongFile: boolean,
  longSnapshot: IncrementalMarkdownSnapshot,
): IncrementalMarkdownSnapshot {
  const session = getOrCreateMarkdownSession(
    token,
    configSignature,
    settledCacheKey,
    createEngine,
    text,
    streaming,
    fileDocument,
    useDocumentWorker,
    isLongFile,
  );
  if (isLongFile) {
    session.snapshot = longSnapshot;
    return longSnapshot;
  }
  if (useDocumentWorker) {
    return session.snapshot;
  }
  const sameConfig = session.engineSignature === configSignature;
  const sameCacheKey = session.cacheKey === settledCacheKey;
  if (!sameConfig || !sameCacheKey || session.snapshot.source !== text || session.snapshot.streaming !== streaming) {
    let engine = session.engine;
    let resolved: IncrementalMarkdownSnapshot | null = null;
    if (!engine || !sameConfig) {
      const cached = peekSettledMarkdownSnapshot(settledCacheKey, text);
      if (cached) {
        session.engine = null;
        session.engineSignature = configSignature;
        session.cacheKey = settledCacheKey;
        resolved = cached;
      }
    }
    if (!resolved) {
      if (!engine || !sameConfig) {
        engine = createEngine();
        session.engine = engine;
        session.engineSignature = configSignature;
        session.cacheKey = null;
      }
      const current = engine.getSnapshot();
      resolved = current.source === text && current.streaming === streaming ? current : engine.update(text, { streaming });
      session.cacheKey = settledCacheKey;
    }
    session.snapshot = resolved;
    session.longParseTargetText = null;
    session.hasCommittedFullDocument = true;
  }
  return session.snapshot;
}

function resolveMarkdownWorkerEngine(token: object, configSignature: string, createEngine: () => IncrementalMarkdownEngine): IncrementalMarkdownEngine {
  const session = MARKDOWN_SESSIONS_BY_TOKEN.get(token);
  if (session && session.engineSignature === configSignature && session.engine) {
    return session.engine;
  }
  const engine = createEngine();
  if (session) {
    session.engine = engine;
    session.engineSignature = configSignature;
    session.cacheKey = null;
  }
  return engine;
}

interface MarkdownSettleRefreshArgs {
  readonly configSignature: string;
  readonly buildCurrentSettledCacheKey: () => string | null;
  readonly createEngine: () => IncrementalMarkdownEngine;
  readonly text: string;
  readonly streaming: boolean;
  readonly useDocumentWorker: boolean;
  readonly isLongFile: boolean;
}

const MARKDOWN_SETTLE_REFRESH_ARGS_BY_TOKEN = new WeakMap<object, MarkdownSettleRefreshArgs>();

/**
 * UI-050（用户要求：隐式文件引用异步探活定态后同实例重算与折叠重挂零 +15px 宽度横跳）：
 * 探活定态（settledCount > 0）后基于已同步落入路径缓存的存在性真值重生成定态快照，
 * 实时按当前 settledMarkdownPathsEpoch 计算最新缓存键（防冷启代次推进后写旧死键），
 * 纯内存静默覆盖 MARKDOWN_SESSIONS_BY_TOKEN 会话快照并写入 settledSnapshotCache（零 setState 零重渲染）。
 */
function refreshMarkdownSessionAfterImplicitSettle(token: object): void {
  const args = MARKDOWN_SETTLE_REFRESH_ARGS_BY_TOKEN.get(token);
  if (!args || args.streaming || args.useDocumentWorker || args.isLongFile) return;
  const session = MARKDOWN_SESSIONS_BY_TOKEN.get(token);
  if (!session || session.engineSignature !== args.configSignature || session.snapshot.source !== args.text || session.snapshot.streaming) {
    return;
  }
  const latestCacheKey = args.buildCurrentSettledCacheKey();
  if (!snapshotHasPendingImplicitFileRefs(session.snapshot)) {
    if (latestCacheKey && !peekSettledMarkdownSnapshot(latestCacheKey, args.text)) {
      session.cacheKey = latestCacheKey;
      storeSettledMarkdownSnapshot(latestCacheKey, session.snapshot);
    }
    return;
  }
  const settledSnapshot = args.createEngine().update(args.text, { streaming: false });
  if (!settledSnapshot.streaming && settledSnapshot.source === args.text && !snapshotHasPendingImplicitFileRefs(settledSnapshot)) {
    session.snapshot = settledSnapshot;
    session.engine = null;
    session.cacheKey = latestCacheKey;
    storeSettledMarkdownSnapshot(latestCacheKey, settledSnapshot);
  }
}

function useMarkdownContent({
  text,
  streaming = false,
  userMessage = false,
  fileDocument = false,
  fileDocumentPath,
  fileDocumentThreadId,
  documentTarget,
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
  onDocumentReady,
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
        deferUnclosedCodeFileLink: true,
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

  const buildCurrentSettledCacheKey = () =>
    buildSettledMarkdownCacheKey({
      text,
      streaming,
      fileDocument,
      fileDocumentPath,
      documentTarget,
      configSignature,
      verifyImplicitFileRefs,
      implicitFileRefCacheKey,
      hasCustomSkillLinkOnText: typeof skillLink === "function" && /SKILL\.md/iu.test(text),
    });
  const settledCacheKey = buildCurrentSettledCacheKey();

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

  const hasSettledCacheHit = !useDocumentWorker && Boolean(peekSettledMarkdownSnapshot(settledCacheKey, text));
  const [sessionToken] = useState<object>(() => ({}));
  const isLongFile = shouldUseChunkedColdParse(sessionToken, configSignature, useDocumentWorker, fileDocument, streaming, hasSettledCacheHit, text.length);
  const [chunkedReadySeq, setChunkedReadySeq] = useState(0);
  const onDocumentReadyRef = useRef(onDocumentReady);
  useIsomorphicLayoutEffect(() => {
    onDocumentReadyRef.current = onDocumentReady;
  });
  useIsomorphicLayoutEffect(() => {
    if (chunkedReadySeq > 0) onDocumentReadyRef.current?.();
  }, [chunkedReadySeq]);
  const [longSnapshot, setLongSnapshot] = useState<IncrementalMarkdownSnapshot>(
    () =>
      getOrCreateMarkdownSession(sessionToken, configSignature, settledCacheKey, createEngine, text, streaming, fileDocument, useDocumentWorker, isLongFile)
        .snapshot,
  );
  const fileEngine = useMemo(
    () => (useDocumentWorker ? resolveMarkdownWorkerEngine(sessionToken, configSignature, createEngine) : null),
    [configSignature, createEngine, sessionToken, useDocumentWorker],
  );

  // 阶段 1（E11）：聊天与流式正文在渲染阶段同步推进增量引擎，消除每次流式出字先画旧快照再经 layoutEffect setSnapshot 引发的二次提交；
  // 同时沿用同配置活引擎与既有分块编号（1-3），防止正文重建与代码块掉色。
  const activeSnapshot = resolveMarkdownSyncSnapshot(
    sessionToken,
    configSignature,
    settledCacheKey,
    createEngine,
    text,
    streaming,
    fileDocument,
    useDocumentWorker,
    isLongFile,
    longSnapshot,
  );

  // 将非长文稳态缓存写入与无 Worker 长文分片解析拆分为两个独立 layoutEffect：
  // 避免 isLongFile=true 时因依赖 activeSnapshot 在每次 setLongSnapshot 后重复触发 beginLongParse 导致 React #185 无限重渲染。
  useIsomorphicLayoutEffect(() => {
    if (useDocumentWorker || isLongFile) return;
    storeSettledMarkdownSnapshot(settledCacheKey, activeSnapshot);
  }, [activeSnapshot, isLongFile, settledCacheKey, useDocumentWorker]);

  useIsomorphicLayoutEffect(() => {
    if (useDocumentWorker || !isLongFile) return;

    let active = true;
    const session = getOrCreateMarkdownSession(
      sessionToken,
      configSignature,
      settledCacheKey,
      createEngine,
      text,
      streaming,
      fileDocument,
      useDocumentWorker,
      isLongFile,
    );
    const sameConfig = session.engineSignature === configSignature;
    let engine = session.engine;
    if (!engine || !sameConfig) {
      engine = createEngine();
      session.engine = engine;
      session.engineSignature = configSignature;
      session.cacheKey = null;
    }

    // 大 Markdown 文件预览（OPT-029 & 阶段 3.7）：按 2 KiB 安全空行分片，每帧在预算内步进解析，完成后回写定态缓存供二次重开零耗时命中。
    // 仅当初始化阶段已由同一引擎针对同一目标原文（longParseTargetText === text）切出首片前缀时才续步，
    // 避免同实例末尾静默追加更新 textA -> textB 时误跳过 beginLongParse(textB) 吞掉新内容或污染 textB 缓存键。
    let rafId: number | null = null;
    const reuseInitialChunk =
      sameConfig &&
      session.engine === engine &&
      session.longParseTargetText === text &&
      session.snapshot.blocks.length > 0 &&
      session.snapshot.source.length > 0 &&
      session.snapshot.source.length < text.length &&
      text.startsWith(session.snapshot.source);
    const startProgress = reuseInitialChunk ? null : engine.beginLongParse(text, CHUNKED_FILE_PARSE_SLICE_CHARS);
    if (startProgress) {
      session.longParseTargetText = startProgress.done ? null : text;
      session.hasCommittedFullDocument = startProgress.done;
      session.cacheKey = startProgress.done && startProgress.snapshot.source === text ? settledCacheKey : null;
      session.snapshot = startProgress.snapshot;
      if (startProgress.done && startProgress.snapshot.source === text) {
        storeSettledMarkdownSnapshot(settledCacheKey, startProgress.snapshot);
        setChunkedReadySeq(seq => seq + 1);
      }
      setLongSnapshot(startProgress.snapshot);
    }
    if (reuseInitialChunk || (startProgress && !startProgress.done)) {
      const pump = () => {
        if (!active) return;
        const step = engine!.stepLongParse(frameBudgetMs);
        session.snapshot = step.snapshot;
        if (step.done) {
          session.longParseTargetText = null;
          session.hasCommittedFullDocument = true;
          if (step.snapshot.source === text) {
            session.cacheKey = settledCacheKey;
            storeSettledMarkdownSnapshot(settledCacheKey, step.snapshot);
          }
          setChunkedReadySeq(seq => seq + 1);
        }
        setLongSnapshot(step.snapshot);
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
  }, [configSignature, createEngine, fileDocument, frameBudgetMs, isLongFile, sessionToken, settledCacheKey, streaming, text, useDocumentWorker]);

  MARKDOWN_SETTLE_REFRESH_ARGS_BY_TOKEN.set(sessionToken, {
    configSignature,
    buildCurrentSettledCacheKey,
    createEngine,
    text,
    streaming,
    useDocumentWorker,
    isLongFile,
  });

  const onImplicitFileRefsSettled = useCallback(() => {
    refreshMarkdownSessionAfterImplicitSettle(sessionToken);
  }, [sessionToken]);

  return { fileEngine, snapshot: activeSnapshot, failDocument, frameBudgetMs, fileDocument, onImplicitFileRefsSettled };
}

interface MarkdownLatestBridge {
  contextMenuState: ActiveContextMenuState | null;
  documentVisible: boolean;
  latestCallbacks: MarkdownInteractionCallbacks;
}

let contextMenuSessionSeq = 0;

function nextContextMenuSessionId(): number {
  contextMenuSessionSeq += 1;
  return contextMenuSessionSeq;
}

const MARKDOWN_LATEST_BRIDGES = new WeakMap<object, MarkdownLatestBridge>();

function writeMarkdownLatestBridge(
  bridgeToken: object,
  contextMenuState: ActiveContextMenuState | null,
  documentVisible: boolean,
  latestCallbacks: MarkdownInteractionCallbacks,
): void {
  const existing = MARKDOWN_LATEST_BRIDGES.get(bridgeToken);
  if (existing) {
    existing.contextMenuState = contextMenuState;
    existing.documentVisible = documentVisible;
    existing.latestCallbacks = latestCallbacks;
  } else {
    MARKDOWN_LATEST_BRIDGES.set(bridgeToken, { contextMenuState, documentVisible, latestCallbacks });
  }
}

function MarkdownViewOverlays({
  contextMenuState,
  onCloseContextMenu,
  imageContextMenuNode,
  previewTarget,
  onClosePreview,
  videoPreviewTarget,
  onCloseVideoPreview,
}: {
  readonly contextMenuState: ActiveContextMenuState | null;
  readonly onCloseContextMenu: () => void;
  readonly imageContextMenuNode: ReactNode;
  readonly previewTarget: MediaPreviewTargetWithTrigger | null;
  readonly onClosePreview: () => void;
  readonly videoPreviewTarget: MarkdownVideoPreviewTarget | null;
  readonly onCloseVideoPreview: () => void;
}) {
  return (
    <>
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
            if (!open) onCloseContextMenu();
          }}
        />
      ) : null}

      {imageContextMenuNode}

      {/* 消灭第三套白框兜底弹窗（I-01 / V-04）：未传外部回调时直接复用全站唯一共享透明图片/视频灯箱；按 6072e9be6 恢复（LP-0753）透传 returnFocusTo 归还触发器焦点 */}
      {previewTarget ? (
        <SharedImageLightbox
          open
          onOpenChange={open => {
            if (!open) onClosePreview();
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
          onClose={onCloseVideoPreview}
        />
      ) : null}
    </>
  );
}

function useMarkdownInteractiveOverlays({
  bridgeToken,
  onPreviewMedia,
  onPreviewVideo,
  onCopyImageStatus,
}: {
  readonly bridgeToken: object;
  readonly onPreviewMedia: MarkdownViewProps["onPreviewMedia"];
  readonly onPreviewVideo: MarkdownViewProps["onPreviewVideo"];
  readonly onCopyImageStatus: MarkdownViewProps["onCopyImageStatus"];
}) {
  const [contextMenuState, setContextMenuState] = useState<ActiveContextMenuState | null>(null);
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
      const sessionId = nextContextMenuSessionId();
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
      const bridge = MARKDOWN_LATEST_BRIDGES.get(bridgeToken);
      if (bridge) bridge.contextMenuState = next;
      setContextMenuState(next);
      return () => {
        setContextMenuState(prev => (prev && prev.sessionId === sessionId ? { ...prev, open: false } : prev));
      };
    },
    [bridgeToken],
  );

  const deferredFileMenuHost = useMemo<DeferredLocalFileMenuHost>(
    () => ({
      isActive: () => Boolean(MARKDOWN_LATEST_BRIDGES.get(bridgeToken)?.contextMenuState?.open),
      getActiveTrigger: () => {
        const cur = MARKDOWN_LATEST_BRIDGES.get(bridgeToken)?.contextMenuState;
        return cur?.open ? cur.trigger : null;
      },
      isSubmenuOpen: () => typeof document !== "undefined" && Boolean(document.querySelector(".elves-context-submenu, [data-elves-context-submenu='open']")),
      open: (trigger, options, position) => {
        const point = resolveAnchorPointFromElement(trigger, position);
        const items = options.map(mapLocalFileOptionToContextItem);
        openManagedContextMenu(point, items, "文件引用操作", COMPACT_MEDIA_MENU_MIN_WIDTH, trigger, position === null);
        return true;
      },
      update: (trigger, options) => {
        const bridge = MARKDOWN_LATEST_BRIDGES.get(bridgeToken);
        const cur = bridge?.contextMenuState;
        if (!cur?.open || cur.trigger !== trigger) return false;
        const items = options.map(mapLocalFileOptionToContextItem);
        const next: ActiveContextMenuState = { ...cur, items };
        if (bridge) bridge.contextMenuState = next;
        setContextMenuState(prev => (prev && prev.sessionId === cur.sessionId && prev.open ? { ...prev, items } : prev));
        return true;
      },
      close: () => {
        const bridge = MARKDOWN_LATEST_BRIDGES.get(bridgeToken);
        const cur = bridge?.contextMenuState;
        if (cur?.open) {
          if (bridge) bridge.contextMenuState = { ...cur, open: false };
          setContextMenuState(prev => (prev ? { ...prev, open: false } : null));
        }
      },
    }),
    [bridgeToken, openManagedContextMenu],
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

  const handleCloseContextMenu = useCallback(() => {
    setContextMenuState(prev => (prev ? { ...prev, open: false } : null));
  }, []);
  const handleClosePreview = useCallback(() => setPreviewTarget(null), []);
  const handleCloseVideoPreview = useCallback(() => setVideoPreviewTarget(null), []);

  return {
    contextMenuState,
    previewTarget,
    videoPreviewTarget,
    openManagedContextMenu,
    deferredFileMenuHost,
    openMediaPreview,
    openVideoPreview,
    imageContextMenu,
    handleCloseContextMenu,
    handleClosePreview,
    handleCloseVideoPreview,
  };
}

/** Elves 增量 Markdown 视图：保留交互、DOM 与安全净化的主线程边界。 */
export function MarkdownView(props: MarkdownViewProps) {
  const { fileEngine, snapshot, failDocument, frameBudgetMs, fileDocument, onImplicitFileRefsSettled } = useMarkdownContent(props);
  const {
    text,
    streaming = false,
    fadeInitialBlocksOnMount = false,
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
  const [bridgeToken] = useState<object>(() => ({}));
  const {
    contextMenuState,
    previewTarget,
    videoPreviewTarget,
    openManagedContextMenu,
    deferredFileMenuHost,
    openMediaPreview,
    openVideoPreview,
    imageContextMenu,
    handleCloseContextMenu,
    handleClosePreview,
    handleCloseVideoPreview,
  } = useMarkdownInteractiveOverlays({ bridgeToken, onPreviewMedia, onPreviewVideo, onCopyImageStatus });

  const isDocumentVisible = useCallback(() => MARKDOWN_LATEST_BRIDGES.get(bridgeToken)?.documentVisible ?? true, [bridgeToken]);
  const getLatestCallbacks = useCallback(() => MARKDOWN_LATEST_BRIDGES.get(bridgeToken)?.latestCallbacks ?? null, [bridgeToken]);
  const hasImplicitFileRefProber = Boolean(implicitFileRefProber);
  const effectiveWrapScopeKey =
    props.wrapScopeKey ||
    (fileDocument && (props.fileDocumentThreadId || props.fileDocumentPath) ? `doc:${props.fileDocumentThreadId ?? ""}::${props.fileDocumentPath ?? ""}` : "");

  const latestCallbacks: MarkdownInteractionCallbacks = {
    fileDocument,
    wrapScopeKey: effectiveWrapScopeKey,
    isDocumentVisible,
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
    hasImplicitFileRefProber,
    openManagedContextMenu,
    deferredFileMenuHost,
    openMediaPreview,
    openVideoPreview,
    openImageContextMenu: imageContextMenu.openForImage,
    implicitFileRefProber,
    onRetryMedia,
    retryOwnerKey,
    mediaReadVersion,
    onImplicitFileRefsSettled,
    getLatestCallbacks,
  };

  // 阶段 1（E11）& 阶段 3.7：各块视图的交互回调均通过 getLatestCallbacks() / isDocumentVisible() 读取最新桥接状态，
  // 不将 documentVisible 放入 callbacks 依赖，避免右侧阅读器面板隐藏/展开瞬间击穿全文档上百个块的 memo 引发整树重渲染。
  const callbacks = useMemo<MarkdownInteractionCallbacks>(
    () => ({
      fileDocument,
      wrapScopeKey: effectiveWrapScopeKey,
      isDocumentVisible,
      frameBudgetMs,
      inlineQuotes,
      verifyImplicitFileRefs,
      implicitFileRefOwnerKey,
      renderMermaidBlock,
      hasImplicitFileRefProber,
      retryOwnerKey,
      mediaReadVersion,
      openManagedContextMenu,
      deferredFileMenuHost,
      openMediaPreview,
      openVideoPreview,
      openImageContextMenu: imageContextMenu.openForImage,
      getLatestCallbacks,
    }),
    [
      deferredFileMenuHost,
      effectiveWrapScopeKey,
      fileDocument,
      frameBudgetMs,
      getLatestCallbacks,
      hasImplicitFileRefProber,
      imageContextMenu.openForImage,
      implicitFileRefOwnerKey,
      inlineQuotes,
      isDocumentVisible,
      mediaReadVersion,
      openManagedContextMenu,
      openMediaPreview,
      openVideoPreview,
      renderMermaidBlock,
      retryOwnerKey,
      verifyImplicitFileRefs,
    ],
  );

  // UI-050（用户要求：隐式文件引用首屏直开 100% 同步升级，保持 DOMPurify FORBID_TAGS 禁 <svg> 不变）：
  // React useLayoutEffect 按子先于父顺序执行，渲染期直接同步刷新实例私有桥接（纯内存覆盖零外部副作用），
  // 确保首屏水合（verifyImplicitFileRefs: false -> true）提交帧中子级 HtmlBlockView / TableBlockView 立即读到最新闭包。
  writeMarkdownLatestBridge(bridgeToken, contextMenuState, documentVisible, latestCallbacks);

  // 阶段 1-9 & 阶段 1 返工（F2/F3）：
  // 1. 组件挂载时已经存在的全部块（含 settledBlocks 与初始 tailBlocks）直接全显不淡入，只有挂载后新追加的字与新诞生的块执行 0.35s 渐显；
  // 2. 会话切入后台保活槽（data-keepalive-active="false"）或页面切后台时立即拆掉残留渐显包裹层，且切回第一帧积压文字直接全显不淡入。
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [fadeLedger] = useState<StreamFadeLedger>(() => createStreamFadeLedger());
  const [initialMountedBlockIds] = useState<ReadonlySet<string>>(() =>
    !streaming || fadeInitialBlocksOnMount ? EMPTY_BLOCK_ID_SET : new Set(snapshot.blocks.map(b => b.id)),
  );
  const [everStreamed, setEverStreamed] = useState<boolean>(streaming);
  if (streaming && !everStreamed) setEverStreamed(true);
  useIsomorphicLayoutEffect(() => (everStreamed ? bindStreamFadeHostVisibility(rootRef.current, fadeLedger) : undefined), [everStreamed, fadeLedger]);
  useIsomorphicLayoutEffect(() => {
    if (everStreamed) syncStreamFadeCommitState(rootRef.current, fadeLedger, text.length);
  }, [everStreamed, fadeLedger, streaming, text]);

  const renderWorkerBlock = useCallback(
    (block: MarkdownBlock) => <ViewportMountedBlock key={block.id} block={block} eager callbacks={callbacks} />,
    [callbacks],
  );

  // 阶段 3.7：>8 KiB 长 Markdown 文件从首帧即稳定启用 ViewportMountedBlock，避免分片步进跨过首屏阈值时翻转组件类型引发整树卸载重建；
  // 非 Worker 路径首屏只急迫挂载 12 块（覆盖完整可视区），其余块交由共享 IntersectionObserver 按需挂出防单帧重排。
  const useViewportMounting =
    viewportMount ?? (fileDocument && (snapshot.blocks.length > FILE_DOCUMENT_EAGER_BLOCKS || text.length > CHUNKED_FILE_PARSE_THRESHOLD_CHARS));
  const rootClassName = className ? `markdown ${className}` : fileDocument ? "markdown session-files-markdown" : "markdown";

  return (
    <div ref={rootRef} className={rootClassName} data-streaming={streaming ? "true" : undefined} data-file-document={fileDocument ? "true" : undefined}>
      {fileEngine ? (
        <WorkerDocument
          text={text}
          target={documentTarget}
          visible={documentVisible}
          engine={fileEngine}
          pageSize={WORKER_DOCUMENT_PAGE_SIZE}
          margin={WORKER_DOCUMENT_OBSERVER_ROOT_MARGIN}
          onFailure={failDocument}
          onReady={onDocumentReady}
          renderBlock={renderWorkerBlock}
        />
      ) : (
        snapshot.blocks.map((block, index) => {
          const isInitialBlock = initialMountedBlockIds.has(block.id);
          return useViewportMounting ? (
            <ViewportMountedBlock key={block.id} block={block} eager={index < FILE_DOCUMENT_EAGER_BLOCKS} callbacks={callbacks} />
          ) : (
            <MarkdownBlockView
              key={block.id}
              block={block}
              callbacks={callbacks}
              streamingActive={streaming && index >= snapshot.settledBlocks.length}
              fadeActive={streaming && (index >= snapshot.settledBlocks.length || !isInitialBlock)}
              fadeOnMount={streaming && !isInitialBlock}
              fadeLedger={fadeLedger}
            />
          );
        })
      )}

      <MarkdownViewOverlays
        contextMenuState={contextMenuState}
        onCloseContextMenu={handleCloseContextMenu}
        imageContextMenuNode={imageContextMenu.contextMenuNode}
        previewTarget={previewTarget}
        onClosePreview={handleClosePreview}
        videoPreviewTarget={videoPreviewTarget}
        onCloseVideoPreview={handleCloseVideoPreview}
      />
    </div>
  );
}
