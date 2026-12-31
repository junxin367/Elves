// 用户要求（2026-12-16 经 D8 确认选择选项 A）：
// 1. 对齐 6072e9be6 线上效果，Diff 渲染、语法高亮与行内词级对比只用 @pierre/diffs@1.7.3，不自己实现行解析、行渲染或虚拟化；
// 2. 固定 single-column unified 模式（diffStyle: "unified"），不新增分栏切换；
// 3. 固定 preferredHighlighter: "shiki-js"（禁用 WASM 以满足 script-src 'self'）；因 6,809 行实测无池首屏 1685.3ms（≥100ms），
//    按纠偏第 3.3 节第 2 条预设条件启用库自带 Worker 池（Vite ?worker&url，见 pierreWorkerPool.ts），不自写 Worker；
// 4. 虚拟化直接使用库自带 VirtualizedFileDiff + Virtualizer，不在外部叠加额外虚拟列表封装；
// 5. 引用元数据（data-quote-file-path / data-quote-diff-section / data-quote-diff-repo / data-quote-source-thread-id）
//    直接挂载在 @pierre/diffs 宿主元素上，并通过 Selection.getComposedRanges 支持 Shadow DOM 与超出视口 OPT-011 选区引用。

import { DIFFS_TAG_NAME, type FileDiffMetadata, VirtualizedFileDiff, Virtualizer } from "@pierre/diffs";
import { type MutableRefObject, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  type DiffQuoteSection,
  type DiffSelectionAnchor,
  type DiffSelectionQuotePayload,
  extractDiffSelectionQuote,
  getComposedSelectionRange,
  resolveShadowSelectionAnchor,
} from "./diffQuoteSelection";
import type { PierreDiffSearchResult } from "../../workspace/reader/tabSearchEngine";
import { ELVES_PIERRE_DIFF_METRICS, buildPierreUnifiedDiffView, createElvesPierreDiffOptions, parsePierreFileDiff } from "./pierreDiff";
import { usePierreDiffSearchSync } from "./pierreDiffSearch";
import { guardPierreVirtualizerWhileHidden } from "./pierreVirtualizerGuard";
import { acquirePierrePool } from "./pierreWorkerPool";
import "./pierreDiff.css";

export interface VirtualizedDiffViewProps {
  /** 文件相对路径（用于 OPT-011 引用归属与宿主 data-quote-file-path） */
  readonly filePath: string;
  /** Git 变更分区（staged / unstaged / untracked），挂载至宿主 data-quote-diff-section */
  readonly section?: DiffQuoteSection;
  /** 可选多仓库相对路径，挂载至宿主 data-quote-diff-repo */
  readonly repository?: string;
  /** 可选来源会话 ID，挂载至宿主 data-quote-source-thread-id */
  readonly sourceThreadId?: string;
  /** Unified Diff 原始文本 */
  readonly diffText: string;
  /** 可选预解析的 @pierre/diffs FileDiffMetadata，避免重复解析大 Diff */
  readonly fileDiff?: FileDiffMetadata | null;
  /** 是否开启自动换行（映射至库 overflow: "wrap" | "scroll"，默认 false） */
  readonly wrapLines?: boolean;
  /** 可选显式主题模式；省略时自动跟随 Elves :root[data-theme] 与系统配色 */
  readonly themeType?: "light" | "dark";
  /** 可选行定位目标（1-based 新侧行号） */
  readonly targetLine?: number | null;
  /** 额外容器样式类 */
  readonly className?: string;
  /** 用户在 Diff 视图内划词（PC 鼠标抬起或键盘选区）时触发的 OPT-011 引用回调 */
  readonly onQuoteSelection?: (quote: DiffSelectionQuotePayload | null) => void;
  /** 可选导出实际内部滚动容器节点供 DiffDetailView 绑定滚动收起控制栏（LP-0774） */
  readonly onScrollerRef?: (element: HTMLDivElement | null) => void;
  /** 方案 D1 标签页内 Diff 搜索高亮与跳转参数 */
  readonly visible?: boolean;
  readonly searchOpen?: boolean;
  readonly searchResult?: PierreDiffSearchResult | null;
  readonly searchActiveIndex?: number;
  readonly searchRevealSeq?: number;
}

function readDocumentThemeType(): "light" | "dark" {
  if (typeof document !== "undefined") {
    const attr = document.documentElement?.dataset?.theme;
    if (attr === "dark") return "dark";
    if (attr === "light") return "light";
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

function useResolvedElvesThemeType(explicit?: "light" | "dark"): "light" | "dark" {
  const [detected, setDetected] = useState<"light" | "dark">(() => explicit ?? readDocumentThemeType());

  useEffect(() => {
    if (explicit) {
      setDetected(explicit);
      return;
    }
    if (typeof document === "undefined") return;

    const sync = () => setDetected(readDocumentThemeType());
    sync();

    const observer = typeof MutationObserver !== "undefined" ? new MutationObserver(sync) : null;
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    const media = typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
    media?.addEventListener?.("change", sync);

    return () => {
      observer?.disconnect();
      media?.removeEventListener?.("change", sync);
    };
  }, [explicit]);

  return explicit ?? detected;
}

function syncQuoteDatasetAttributes(
  hostEl: HTMLElement,
  { filePath, section, repository, sourceThreadId }: { filePath: string; section?: DiffQuoteSection; repository?: string; sourceThreadId?: string },
): void {
  if (filePath) hostEl.dataset.quoteFilePath = filePath;
  else delete hostEl.dataset.quoteFilePath;

  if (section) hostEl.dataset.quoteDiffSection = String(section);
  else delete hostEl.dataset.quoteDiffSection;

  if (repository) hostEl.dataset.quoteDiffRepo = repository;
  else delete hostEl.dataset.quoteDiffRepo;

  if (sourceThreadId) hostEl.dataset.quoteSourceThreadId = sourceThreadId;
  else delete hostEl.dataset.quoteSourceThreadId;
}

function usePierreDiffSelectionQuote(params: {
  readonly diffsHostRef: RefObject<HTMLElement | null>;
  readonly selectionAnchorRef: MutableRefObject<DiffSelectionAnchor | null>;
  readonly ensureLazyDiffView: () => ReturnType<typeof buildPierreUnifiedDiffView> | null;
  readonly onQuoteSelection?: (payload: DiffSelectionQuotePayload | null) => void;
  readonly filePath: string;
  readonly section: DiffQuoteSection;
  readonly repository?: string;
  readonly sourceThreadId?: string;
}) {
  const { diffsHostRef, selectionAnchorRef, ensureLazyDiffView, onQuoteSelection, filePath, section, repository, sourceThreadId } = params;
  const pointerDownInsideRef = useRef(false);
  const pointerUpEmittedRef = useRef(false);

  const emitSelectionQuote = useCallback(() => {
    if (!onQuoteSelection || typeof window === "undefined") return;
    const hostEl = diffsHostRef.current;
    if (!hostEl) return;
    const selection = window.getSelection?.() ?? null;
    if (!selection || (selection.isCollapsed && !selectionAnchorRef.current)) {
      onQuoteSelection(null);
      return;
    }
    const composed = getComposedSelectionRange(selection, hostEl.shadowRoot ?? null);
    if (!composed && !selectionAnchorRef.current) {
      onQuoteSelection(null);
      return;
    }
    const currentView = ensureLazyDiffView();
    if (!currentView) return;
    const payload = extractDiffSelectionQuote(selection, hostEl, currentView, { filePath, section, repository, sourceThreadId }, selectionAnchorRef.current);
    onQuoteSelection(payload);
  }, [diffsHostRef, ensureLazyDiffView, filePath, onQuoteSelection, repository, section, selectionAnchorRef, sourceThreadId]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const handleSelectionChange = () => {
      const hostEl = diffsHostRef.current;
      if (!hostEl || typeof window === "undefined") return;
      const selection = window.getSelection?.();
      if (!selection) return;
      const composed = getComposedSelectionRange(selection, hostEl.shadowRoot ?? null);
      if (!composed) {
        if (selection.isCollapsed) selectionAnchorRef.current = null;
        return;
      }
      const currentView = ensureLazyDiffView();
      if (!currentView) return;
      if (composed.collapsed) {
        const anchor = resolveShadowSelectionAnchor(composed.startContainer, composed.startOffset, currentView);
        if (anchor) selectionAnchorRef.current = anchor;
        return;
      }
      if (!selectionAnchorRef.current) {
        const startAnchor = resolveShadowSelectionAnchor(composed.startContainer, composed.startOffset, currentView);
        if (startAnchor) selectionAnchorRef.current = startAnchor;
      }
    };
    const handleDocumentPointerUp = (event: PointerEvent) => {
      if (!pointerDownInsideRef.current) return;
      pointerDownInsideRef.current = false;
      if (event.pointerType === "touch") return;
      pointerUpEmittedRef.current = true;
      emitSelectionQuote();
      queueMicrotask(() => {
        pointerUpEmittedRef.current = false;
      });
    };
    const handleDocumentPointerCancel = () => {
      pointerDownInsideRef.current = false;
    };
    document.addEventListener("selectionchange", handleSelectionChange);
    document.addEventListener("pointerup", handleDocumentPointerUp);
    document.addEventListener("pointercancel", handleDocumentPointerCancel);
    return () => {
      document.removeEventListener("selectionchange", handleSelectionChange);
      document.removeEventListener("pointerup", handleDocumentPointerUp);
      document.removeEventListener("pointercancel", handleDocumentPointerCancel);
    };
  }, [diffsHostRef, emitSelectionQuote, ensureLazyDiffView, selectionAnchorRef]);

  const handlePointerDown = useCallback(() => {
    pointerDownInsideRef.current = true;
    selectionAnchorRef.current = null;
  }, [selectionAnchorRef]);

  const handleMouseUp = useCallback(() => {
    if (pointerUpEmittedRef.current) return;
    emitSelectionQuote();
  }, [emitSelectionQuote]);

  return { emitSelectionQuote, handlePointerDown, handleMouseUp };
}

/**
 * 基于 @pierre/diffs@1.7.3 VirtualizedFileDiff + Virtualizer 的单栏虚拟化 Git Diff 视图：
 * - 零自写行解析/词级 Diff/语法高亮，零外层重复虚拟列表封装；
 * - 完整保留宿主 4 个 data-quote-* 属性与 Shadow DOM OPT-011 选区引用（含跨差异块与超出视口选区）。
 */
export function VirtualizedDiffView({
  filePath,
  section = "unstaged",
  repository,
  sourceThreadId,
  diffText,
  fileDiff: providedFileDiff,
  wrapLines = false,
  themeType: explicitThemeType,
  targetLine,
  className = "",
  onQuoteSelection,
  onScrollerRef,
  visible = true,
  searchOpen = false,
  searchResult = null,
  searchActiveIndex = 0,
  searchRevealSeq = 0,
}: VirtualizedDiffViewProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const assignScrollerRef = useCallback(
    (node: HTMLDivElement | null) => {
      scrollerRef.current = node;
      onScrollerRef?.(node);
    },
    [onScrollerRef],
  );
  const contentRef = useRef<HTMLDivElement | null>(null);
  const diffsHostRef = useRef<HTMLElement | null>(null);
  const virtualizerRef = useRef<Virtualizer | null>(null);
  const instanceRef = useRef<VirtualizedFileDiff<undefined, undefined> | null>(null);
  const selectionAnchorRef = useRef<DiffSelectionAnchor | null>(null);

  const themeType = useResolvedElvesThemeType(explicitThemeType);

  const resolvedFileDiff = useMemo(
    () => (providedFileDiff !== undefined ? providedFileDiff : parsePierreFileDiff(diffText, filePath)),
    [diffText, filePath, providedFileDiff],
  );

  // 阶段 3.7 [MUST-6]：移除挂载帧无条件同步 buildPierreUnifiedDiffView；
  // 仅在开启搜索或检测到 diffsHostRef 内实际选区时按需惰性构建并复用 pierreDiffCache，避免首开 1,500 行 Diff 主线程长任务 >50ms。
  const searchDiffView = useMemo(
    () => (searchOpen && resolvedFileDiff && resolvedFileDiff.hunks.length > 0 ? buildPierreUnifiedDiffView(resolvedFileDiff) : null),
    [resolvedFileDiff, searchOpen],
  );

  const pierreOptions = useMemo(() => createElvesPierreDiffOptions({ wrapLines, themeType }), [themeType, wrapLines]);

  const resolvedFileDiffRef = useRef(resolvedFileDiff);
  const searchDiffViewRef = useRef(searchDiffView);
  const lazyDiffViewRef = useRef<{ fileDiff: FileDiffMetadata | null; view: ReturnType<typeof buildPierreUnifiedDiffView> | null }>({
    fileDiff: null,
    view: null,
  });
  const latestOptionsRef = useRef(pierreOptions);
  const appliedOptionsRef = useRef<ReturnType<typeof createElvesPierreDiffOptions> | null>(null);
  const latestQuoteMetaRef = useRef({ filePath, section, repository, sourceThreadId });
  const lastScrollTopRef = useRef(0);
  const lastVisibleHeightRef = useRef(0);
  const prevVisibleRef = useRef(visible);

  useLayoutEffect(() => {
    resolvedFileDiffRef.current = resolvedFileDiff;
    searchDiffViewRef.current = searchDiffView;
    if (lazyDiffViewRef.current.fileDiff !== resolvedFileDiff) {
      lazyDiffViewRef.current = { fileDiff: resolvedFileDiff, view: searchDiffView };
    } else if (searchDiffView) {
      lazyDiffViewRef.current.view = searchDiffView;
    }
    latestOptionsRef.current = pierreOptions;
    latestQuoteMetaRef.current = { filePath, section, repository, sourceThreadId };
  }, [filePath, pierreOptions, repository, resolvedFileDiff, searchDiffView, section, sourceThreadId]);

  const ensureLazyDiffView = useCallback(() => {
    if (searchDiffViewRef.current) return searchDiffViewRef.current;
    const fileDiff = resolvedFileDiffRef.current;
    if (!fileDiff || fileDiff.hunks.length === 0) return null;
    if (lazyDiffViewRef.current.fileDiff === fileDiff && lazyDiffViewRef.current.view) {
      return lazyDiffViewRef.current.view;
    }
    const built = buildPierreUnifiedDiffView(fileDiff);
    lazyDiffViewRef.current = { fileDiff, view: built };
    return built;
  }, []);

  const hasRenderableDiff = Boolean(resolvedFileDiff && resolvedFileDiff.hunks.length > 0);
  const fileIdentityKey = hasRenderableDiff ? `${repository}\0${section}\0${filePath}` : "";
  const [pool, setPool] = useState<Awaited<ReturnType<typeof acquirePierrePool>["ready"]> | null>(null);
  useEffect(() => {
    if (!hasRenderableDiff) {
      setPool(null);
      return;
    }
    let active = true;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const lease = acquirePierrePool();
    // 阶段 3.7 [MUST-6]：预热池已就绪时 lease.ready 会在 Frame 2 的同一微任务里立即 setPool，
    // 若放到 rAF 回调也会与 BeginMainFrame 的 UpdateLayoutTree/Layout 粘在同一帧超 50ms；
    // 浏览器环境经独立 setTimeout(0) 宏任务提交 setPool 拆离实例初始化与首绘帧，Node 无 rAF 环境保持微任务兼容。
    void lease.ready.then(result => {
      if (!active) return;
      if (typeof requestAnimationFrame === "function") {
        timerId = setTimeout(() => {
          timerId = null;
          if (active) setPool(result);
        }, 0);
      } else {
        setPool(result);
      }
    });
    return () => {
      active = false;
      if (timerId !== null) clearTimeout(timerId);
      lease.release();
    };
  }, [hasRenderableDiff]);

  // 初始化并托管 @pierre/diffs Virtualizer + VirtualizedFileDiff 生命周期（接入库自带 Worker 池）；
  // 按文件目标键隔离实例，切文件时重置滚动位置并杜绝跨文件 scrollFix 误跳，同文件切换换行/主题保持增量更新。
  useEffect(() => {
    if (!fileIdentityKey || pool === null || typeof document === "undefined") return;
    const scroller = scrollerRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return;

    lastScrollTopRef.current = 0;
    scroller.scrollTop = 0;
    scroller.scrollLeft = 0;

    const hostEl = document.createElement(DIFFS_TAG_NAME);
    hostEl.className = "elves-pierre-diff-host session-tools-diff";
    syncQuoteDatasetAttributes(hostEl, latestQuoteMetaRef.current);
    content.replaceChildren(hostEl);
    diffsHostRef.current = hostEl;

    // 12,000 行大 Diff 虚拟化预算（F6 / 6.2 & 阶段 3.7 空载热点 #2）：
    // 1) 配合 hunkLineCount=8 将 overscrollSize 收紧至 64px，削减首帧 Shadow DOM 节点数与同步布局耗时；
    // 2) 在 setup() 前接入隐藏态守卫，防止保活切后台或推栏收起销毁 Shadow DOM 及展开中间帧强排 3,000+ 节点。
    const virtualizer = guardPierreVirtualizerWhileHidden(
      new Virtualizer({
        overscrollSize: 64,
        intersectionObserverMargin: 64,
        resizeDebugging: false,
      }),
      () => scrollerRef.current,
    );
    virtualizer.setup(scroller, content);
    virtualizerRef.current = virtualizer;

    const initialOptions = latestOptionsRef.current;
    appliedOptionsRef.current = initialOptions;
    const instance = new VirtualizedFileDiff(initialOptions, virtualizer, ELVES_PIERRE_DIFF_METRICS, pool);
    instanceRef.current = instance;

    return () => {
      instance.cleanUp();
      instanceRef.current = null;
      appliedOptionsRef.current = null;
      virtualizer.cleanUp();
      virtualizerRef.current = null;
      hostEl.remove();
      diffsHostRef.current = null;
      selectionAnchorRef.current = null;
    };
  }, [fileIdentityKey, pool]);

  // 仅在可见且容器已参与布局（clientHeight > 0）时记录最近阅读位置，避免保活槽切 display:none 产生的 0 滚动覆盖记忆。
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !visible) return;
    const handleScroll = () => {
      if (scroller.clientHeight > 0 && !scroller.closest?.("[hidden]")) {
        lastScrollTopRef.current = scroller.scrollTop;
      }
    };
    scroller.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", handleScroll);
    };
  }, [fileIdentityKey, visible]);

  // 保活槽从隐藏切回可见时，仅当存在非零阅读位置或容器高度真实变化时才标脏 Virtualizer 尺寸缓存，
  // 配合隐藏态守卫保留既有 Shadow DOM，避免同尺寸切回或面板展开触发冗余重排与 Shadow DOM 重建。
  useLayoutEffect(() => {
    const wasVisible = prevVisibleRef.current;
    prevVisibleRef.current = visible;
    const scroller = scrollerRef.current;
    if (visible && scroller && scroller.clientHeight > 0) {
      const prevHeight = lastVisibleHeightRef.current;
      const nextHeight = scroller.clientHeight;
      lastVisibleHeightRef.current = nextHeight;
      if (!wasVisible) {
        const virtualizer = virtualizerRef.current;
        if (!virtualizer) return;
        const heightChanged = prevHeight > 0 && Math.abs(nextHeight - prevHeight) > 1;
        if (lastScrollTopRef.current > 0) {
          virtualizer.markDOMDirty();
          virtualizer.scrollTo({ top: lastScrollTopRef.current, behavior: "instant" });
        } else if (heightChanged) {
          virtualizer.markDOMDirty();
        }
      }
    }
  }, [visible]);

  // 同步宿主元素上的 OPT-011 引用元数据属性，绝不丢失或串位
  useEffect(() => {
    const hostEl = diffsHostRef.current;
    if (!hostEl) return;
    syncQuoteDatasetAttributes(hostEl, { filePath, section, repository, sourceThreadId });
  }, [filePath, repository, section, sourceThreadId]);

  // 选项（自动换行 / 深浅主题）或 Diff 数据变化时增量驱动 VirtualizedFileDiff 渲染；首挂载已传入构造选项时跳过冗余 setOptions。
  useEffect(() => {
    const instance = instanceRef.current;
    const hostEl = diffsHostRef.current;
    if (!fileIdentityKey || !instance || !hostEl || !resolvedFileDiff || resolvedFileDiff.hunks.length === 0) return;

    selectionAnchorRef.current = null;
    if (appliedOptionsRef.current !== pierreOptions) {
      appliedOptionsRef.current = pierreOptions;
      instance.setOptions(pierreOptions);
    }
    instance.render({
      fileDiff: resolvedFileDiff,
      fileContainer: hostEl,
    });
  }, [fileIdentityKey, pierreOptions, resolvedFileDiff, pool]);

  // 可选目标行跳转（对齐旧版 scrollDiffToLine）
  useEffect(() => {
    const instance = instanceRef.current;
    if (!instance || !targetLine || !Number.isSafeInteger(targetLine) || targetLine <= 0) return;
    instance.scrollToLine(targetLine, "center", () => {
      // 滚动完成或被用户交互接管时无需额外动作
    });
  }, [resolvedFileDiff, targetLine, pool]);

  usePierreDiffSearchSync({
    hostRef: diffsHostRef,
    scrollerRef,
    instanceRef,
    diffView: searchDiffView,
    visible,
    open: searchOpen,
    searchResult,
    activeIndex: searchActiveIndex,
    revealSeq: searchRevealSeq,
  });

  const { emitSelectionQuote, handlePointerDown, handleMouseUp } = usePierreDiffSelectionQuote({
    diffsHostRef,
    selectionAnchorRef,
    ensureLazyDiffView,
    onQuoteSelection,
    filePath,
    section,
    repository,
    sourceThreadId,
  });

  if (!hasRenderableDiff) {
    return (
      <div
        role="status"
        data-quote-file-path={filePath || undefined}
        data-quote-diff-section={section || undefined}
        data-quote-diff-repo={repository || undefined}
        data-quote-source-thread-id={sourceThreadId || undefined}
        className={`flex min-h-[120px] items-center justify-center rounded-[var(--radius-control,8px)] border border-line bg-bg px-4 py-6 text-[0.92857rem] text-muted ${className}`}
      >
        没有可显示的文本差异。
      </div>
    );
  }

  return (
    <div
      ref={assignScrollerRef}
      role="region"
      tabIndex={0}
      aria-label="文本差异，可横向滚动"
      data-diff-wrap={wrapLines ? "true" : "false"}
      onPointerDown={handlePointerDown}
      onMouseUp={handleMouseUp}
      onKeyUp={emitSelectionQuote}
      className={`elves-pierre-diff-scroller ${className}`}
    >
      <div ref={contentRef} className="elves-pierre-diff-content" />
    </div>
  );
}
