// 用户要求（2026-12-16 经 D8 确认选择选项 A）：
// 1. 对齐 6072e9be6 线上效果，Diff 渲染、语法高亮与行内词级对比只用 @pierre/diffs@1.7.3，不自己实现行解析、行渲染或虚拟化；
// 2. 固定 single-column unified 模式（diffStyle: "unified"），不新增分栏切换；
// 3. 固定 preferredHighlighter: "shiki-js"（禁用 WASM 以满足 script-src 'self'）；因 6,809 行实测无池首屏 1685.3ms（≥100ms），
//    按纠偏第 3.3 节第 2 条预设条件启用库自带 Worker 池（Vite ?worker&url，见 pierreWorkerPool.ts），不自写 Worker；
// 4. 虚拟化直接使用库自带 VirtualizedFileDiff + Virtualizer，不在外部叠加额外虚拟列表封装；
// 5. 引用元数据（data-quote-file-path / data-quote-diff-section / data-quote-diff-repo / data-quote-source-thread-id）
//    直接挂载在 @pierre/diffs 宿主元素上，并通过 Selection.getComposedRanges 支持 Shadow DOM 与超出视口 OPT-011 选区引用。

import { DIFFS_TAG_NAME, type FileDiffMetadata, VirtualizedFileDiff, Virtualizer } from "@pierre/diffs";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  const pointerDownInsideRef = useRef(false);
  const pointerUpEmittedRef = useRef(false);
  const selectionAnchorRef = useRef<DiffSelectionAnchor | null>(null);

  const themeType = useResolvedElvesThemeType(explicitThemeType);

  const resolvedFileDiff = useMemo(
    () => (providedFileDiff !== undefined ? providedFileDiff : parsePierreFileDiff(diffText, filePath)),
    [diffText, filePath, providedFileDiff],
  );

  const diffView = useMemo(
    () => (resolvedFileDiff && resolvedFileDiff.hunks.length > 0 ? buildPierreUnifiedDiffView(resolvedFileDiff) : null),
    [resolvedFileDiff],
  );

  const pierreOptions = useMemo(() => createElvesPierreDiffOptions({ wrapLines, themeType }), [themeType, wrapLines]);

  const diffViewRef = useRef(diffView);
  diffViewRef.current = diffView;
  const latestOptionsRef = useRef(pierreOptions);
  latestOptionsRef.current = pierreOptions;
  const latestQuoteMetaRef = useRef({ filePath, section, repository, sourceThreadId });
  latestQuoteMetaRef.current = { filePath, section, repository, sourceThreadId };

  const hasRenderableDiff = Boolean(resolvedFileDiff && resolvedFileDiff.hunks.length > 0);
  const fileIdentityKey = hasRenderableDiff ? `${repository}\0${section}\0${filePath}` : "";
  const [pool, setPool] = useState<Awaited<ReturnType<typeof acquirePierrePool>["ready"]> | null>(null);
  useEffect(() => {
    if (!hasRenderableDiff) {
      setPool(null);
      return;
    }
    let active = true;
    const lease = acquirePierrePool();
    void lease.ready.then(result => {
      if (active) setPool(result);
    });
    return () => {
      active = false;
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

    scroller.scrollTop = 0;
    scroller.scrollLeft = 0;

    const hostEl = document.createElement(DIFFS_TAG_NAME);
    hostEl.className = "elves-pierre-diff-host session-tools-diff";
    syncQuoteDatasetAttributes(hostEl, latestQuoteMetaRef.current);
    content.replaceChildren(hostEl);
    diffsHostRef.current = hostEl;

    // 12,000 行大 Diff 虚拟化预算（F6 / 6.2）：上下预渲染边界收紧至 500px（约 44 行），兼顾 60fps 滚动流畅与极低挂载行开销
    const virtualizer = new Virtualizer({
      overscrollSize: 500,
      intersectionObserverMargin: 500,
      resizeDebugging: false,
    });
    virtualizer.setup(scroller, content);
    virtualizerRef.current = virtualizer;

    const instance = new VirtualizedFileDiff(latestOptionsRef.current, virtualizer, ELVES_PIERRE_DIFF_METRICS, pool);
    instanceRef.current = instance;

    return () => {
      instance.cleanUp();
      instanceRef.current = null;
      virtualizer.cleanUp();
      virtualizerRef.current = null;
      hostEl.remove();
      diffsHostRef.current = null;
      selectionAnchorRef.current = null;
    };
  }, [fileIdentityKey, pool]);

  // 同步宿主元素上的 OPT-011 引用元数据属性，绝不丢失或串位
  useEffect(() => {
    const hostEl = diffsHostRef.current;
    if (!hostEl) return;
    syncQuoteDatasetAttributes(hostEl, { filePath, section, repository, sourceThreadId });
  }, [filePath, repository, section, sourceThreadId]);

  // 选项（自动换行 / 深浅主题）或 Diff 数据变化时增量驱动 VirtualizedFileDiff 渲染
  useEffect(() => {
    const instance = instanceRef.current;
    const hostEl = diffsHostRef.current;
    if (!fileIdentityKey || !instance || !hostEl || !resolvedFileDiff || resolvedFileDiff.hunks.length === 0) return;

    selectionAnchorRef.current = null;
    instance.setOptions(pierreOptions);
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
    diffView,
    visible,
    open: searchOpen,
    searchResult,
    activeIndex: searchActiveIndex,
    revealSeq: searchRevealSeq,
  });

  const emitSelectionQuote = useCallback(() => {
    if (!onQuoteSelection || typeof window === "undefined") return;
    const hostEl = diffsHostRef.current;
    const currentView = diffViewRef.current;
    if (!hostEl || !currentView) return;
    const selection = window.getSelection?.() ?? null;
    const payload = extractDiffSelectionQuote(selection, hostEl, currentView, { filePath, section, repository, sourceThreadId }, selectionAnchorRef.current);
    onQuoteSelection(payload);
  }, [filePath, onQuoteSelection, repository, section, sourceThreadId]);

  // 追踪 Shadow DOM 内选区锚点（供超出虚拟化视口滚动拖选时无损恢复）与 PC 跨容器松手提取
  useEffect(() => {
    if (typeof document === "undefined") return;

    const handleSelectionChange = () => {
      const hostEl = diffsHostRef.current;
      const currentView = diffViewRef.current;
      if (!hostEl || !currentView || typeof window === "undefined") return;
      const selection = window.getSelection?.();
      if (!selection) return;
      const composed = getComposedSelectionRange(selection, hostEl.shadowRoot ?? null);
      if (!composed) {
        if (selection.isCollapsed) selectionAnchorRef.current = null;
        return;
      }
      if (composed.collapsed) {
        const anchor = resolveShadowSelectionAnchor(composed.startContainer, composed.startOffset, currentView);
        if (anchor) selectionAnchorRef.current = anchor;
        return;
      }
      // 一旦非空选区建立且尚无锚点，立即锁定其仍在视口内的起点逻辑坐标
      if (!selectionAnchorRef.current) {
        const startAnchor = resolveShadowSelectionAnchor(composed.startContainer, composed.startOffset, currentView);
        if (startAnchor) selectionAnchorRef.current = startAnchor;
      }
    };

    const handleDocumentPointerUp = (event: PointerEvent) => {
      if (!pointerDownInsideRef.current) return;
      pointerDownInsideRef.current = false;
      // 手机与 Android 触屏保持系统原生选字气泡，不在 touchend/pointerup 抢占浮动引用回调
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
  }, [emitSelectionQuote]);

  const handlePointerDown = useCallback(() => {
    pointerDownInsideRef.current = true;
    selectionAnchorRef.current = null;
  }, []);

  const handleMouseUp = useCallback(() => {
    if (pointerUpEmittedRef.current) return;
    emitSelectionQuote();
  }, [emitSelectionQuote]);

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
