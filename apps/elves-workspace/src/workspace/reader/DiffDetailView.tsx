import { Badge, Button, Icon, StateBlock, StateStage, cn } from "@elves/ui";
import { type CSSProperties, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  type DiffSelectionQuotePayload,
  type PierreUnifiedDiffView,
  VirtualizedDiffView,
  buildPierreUnifiedDiffView,
  countPierreDiffStats,
  parsePierrePatchFiles,
} from "../../engines/diff";
import type { FileDiffMetadata } from "@pierre/diffs";
import { guardDiffTextLimit, isDiffContentMatchingTab } from "./changesModels";
import { ImageDiffPreviewer } from "./RichFilePreviewers";
import {
  type ReaderTab,
  displayWorkspaceName,
  displayWorkspacePath,
  formatChangeByteSize,
  formatDiffSectionLabel,
  formatGitBranchLabel,
  formatMissingChangeMessage,
  normalizeReaderPath,
} from "./readerStore";
import { createPreviewControlsScrollController } from "./sideSessionMenuHooks";
import { MatchTickRail, TabSearchD1Layer, useReaderTabSearchHotkeys } from "./TabSearchMorphBar";
import { compileTabSearchRegex, findMatchesInPierreDiff } from "./tabSearchEngine";
import { type TabSearchStoreHook, useScopedTabSearchEntry, useTabSearchStore } from "./tabSearchStore";

export { createPreviewControlsScrollController };

export interface DiffDetailViewProps {
  tab: ReaderTab;
  visible?: boolean;
  searchStore?: TabSearchStoreHook;
  /** 移动端整页头栏已承载标题与刷新时隐藏桌面第 1 层详情页头 */
  hideDetailHeader?: boolean;
  isDesktopClient?: boolean;
  isAndroidContainer?: boolean;
  onToggleWrapLines: () => void;
  onCopyText?: (value: string) => void;
  /** 透传 @pierre/diffs VirtualizedDiffView 的 OPT-011 Shadow DOM 选区引用回调 */
  onQuoteSelection?: (quote: DiffSelectionQuotePayload | null) => void;
  onRefresh?: () => void | Promise<unknown>;
}

/**
 * Git 差异详情视图（diff）：
 * - 用户要求（2026-12-16）：对齐 6072e9be6 线上效果，Diff 渲染只用 @pierre/diffs@1.7.3 单栏 unified，不新增 Split 分栏切换；
 * - Elves 侧保留变更标签页双层头部（粗体文件名/路径/分支胶囊/刷新 + 增删计数与非亮蓝“自动换行”按钮）、4 MiB 文本差异上限与截断提示、
 *   图片前后并排对比（透传 visible 切签关灯箱）、二进制/不支持类型元数据展示及过期回包守卫；
 * - 文本差异将 data-quote-file-path / data-quote-diff-section / data-quote-diff-repo / data-quote-source-thread-id 挂载于宿主元素。
 */
type DiffSkeletonRow =
  | { readonly kind: "hunk"; readonly width: number }
  | { readonly kind: "ctx" | "del" | "add"; readonly indent: number; readonly primary: number; readonly secondary?: number };

// 用户确认方案 A（2026-12-17）：高保真单列行号 Diff 结构骨架，1:1 对齐 @pierre/diffs 统一视图（44px 单列行号 + +/- 标记位 + Hunk 蓝条 + 克制红/绿微透增删色带）。
const DIFF_SKELETON_ROWS: readonly DiffSkeletonRow[] = [
  { kind: "hunk", width: 170 },
  { kind: "ctx", indent: 0, primary: 42, secondary: 18 },
  { kind: "ctx", indent: 14, primary: 58 },
  { kind: "del", indent: 14, primary: 64, secondary: 14 },
  { kind: "del", indent: 28, primary: 46 },
  { kind: "add", indent: 14, primary: 72, secondary: 12 },
  { kind: "add", indent: 28, primary: 54, secondary: 20 },
  { kind: "add", indent: 28, primary: 38 },
  { kind: "ctx", indent: 14, primary: 34 },
  { kind: "ctx", indent: 0, primary: 16 },
  { kind: "hunk", width: 148 },
  { kind: "ctx", indent: 0, primary: 52, secondary: 16 },
  { kind: "ctx", indent: 14, primary: 62 },
  { kind: "del", indent: 28, primary: 50 },
  { kind: "add", indent: 28, primary: 68, secondary: 14 },
  { kind: "ctx", indent: 14, primary: 44 },
  { kind: "ctx", indent: 0, primary: 22 },
];

function DiffDetailSkeleton() {
  return (
    <div className="session-tools-diff-skeleton" aria-hidden="true" data-diff-skeleton="true">
      {DIFF_SKELETON_ROWS.map((row, idx) => {
        if (row.kind === "hunk") {
          return (
            <div key={idx} className="session-tools-diff-skeleton-hunk">
              <span className="session-tools-diff-skeleton-hunk-gutter">
                <span
                  className="elves-skeleton-shimmer session-tools-diff-skeleton-bar session-tools-diff-skeleton-bar--hunk"
                  style={{ width: 22, height: 9 }}
                />
              </span>
              <span className="session-tools-diff-skeleton-hunk-code">
                <span
                  className="elves-skeleton-shimmer session-tools-diff-skeleton-bar session-tools-diff-skeleton-bar--hunk"
                  style={{ width: row.width, height: 10 }}
                />
              </span>
            </div>
          );
        }
        const toneClass = row.kind === "add" ? "session-tools-diff-skeleton-row--add" : row.kind === "del" ? "session-tools-diff-skeleton-row--del" : "";
        const barToneClass = row.kind === "add" ? "session-tools-diff-skeleton-bar--add" : row.kind === "del" ? "session-tools-diff-skeleton-bar--del" : "";
        return (
          <div key={idx} className={cn("session-tools-diff-skeleton-row", toneClass)}>
            <span className="session-tools-diff-skeleton-gutter">
              <span className="elves-skeleton-shimmer session-tools-diff-skeleton-num" />
            </span>
            <span className="session-tools-diff-skeleton-sign">
              {row.kind !== "ctx" ? <span className={cn("elves-skeleton-shimmer session-tools-diff-skeleton-sign-dot", barToneClass)} /> : null}
            </span>
            <span className="session-tools-diff-skeleton-code" style={{ paddingLeft: row.indent }}>
              <span className={cn("elves-skeleton-shimmer session-tools-diff-skeleton-bar", barToneClass)} style={{ width: `${row.primary}%` }} />
              {row.secondary ? (
                <span
                  className={cn("elves-skeleton-shimmer session-tools-diff-skeleton-bar session-tools-diff-skeleton-bar--secondary", barToneClass)}
                  style={{ width: `${row.secondary}%` }}
                />
              ) : null}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function renderDiffNonTextMetadata(data: NonNullable<ReaderTab["diffData"]>) {
  const sides = [
    { key: "before", label: "修改前", value: data.before },
    { key: "after", label: "修改后", value: data.after },
  ] as const;
  const available = sides.filter(item => item.value != null);
  if (available.length === 0) return null;
  return (
    <div className="mt-2 flex flex-col gap-1 text-[0.85714rem] text-muted" data-diff-non-text-meta="true">
      {/* 按 6072e9be6 恢复（LP-0776）：旧位置 assets/harness/session-tools/changes-protocol.js:46-49，非有限字节数展示「大小未知」。 */}
      {available.map(({ key, label, value }) => (
        <p key={key} className="m-0">
          {value?.exists === false ? `${label}：文件不存在` : `${label}：${value?.mime || "二进制文件"} · ${formatChangeByteSize(value?.size)}`}
        </p>
      ))}
    </div>
  );
}

interface DiffDetailHeaderArgs {
  readonly displayDiffBaseName: string;
  readonly displayDiffPath: string;
  readonly branchLabel: string | null | undefined;
  readonly manualRefreshing: boolean;
  readonly hasRefresh: boolean;
  readonly onManualRefresh: () => void;
}

function renderDiffDetailHeader({ displayDiffBaseName, displayDiffPath, branchLabel, manualRefreshing, hasRefresh, onManualRefresh }: DiffDetailHeaderArgs) {
  return (
    <div className="session-tools-heading flex min-h-[52px] shrink-0 items-center justify-between gap-2 border-b border-line bg-bg/60 px-3 py-1.5">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Icon name="fileChange" size={16} className="shrink-0 text-fg-secondary" />
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-w-0 items-center gap-1.5">
            <strong title={displayDiffBaseName} className="truncate text-[0.92857rem] font-semibold leading-[1.3] text-fg">
              {displayDiffBaseName}
            </strong>
            {branchLabel ? (
              <Badge variant="neutral" size="sm" className="shrink-0 font-mono">
                {branchLabel}
              </Badge>
            ) : null}
          </div>
          <span title={displayDiffPath} className="truncate font-mono text-[0.78571rem] leading-[1.3] text-muted">
            {displayDiffPath}
          </span>
        </div>
      </div>
      {hasRefresh ? (
        <Button
          variant="plain"
          size="sm"
          iconOnly
          disabled={manualRefreshing}
          aria-busy={manualRefreshing ? "true" : undefined}
          aria-label="刷新变更差异"
          title="刷新"
          onClick={onManualRefresh}
          className="h-7 w-7 min-h-7 min-w-7 shrink-0 text-fg-secondary hover:enabled:text-fg"
        >
          <Icon name="refresh" size={16} />
        </Button>
      ) : null}
    </div>
  );
}

function useDiffTabSearchBinding(params: {
  readonly tab: ReaderTab;
  readonly visible: boolean;
  readonly canSearchDiff: boolean;
  readonly firstFile: FileDiffMetadata | null;
  readonly rootRef: RefObject<HTMLDivElement | null>;
  readonly diffScrollerEl: HTMLDivElement | null;
  readonly searchStore: TabSearchStoreHook;
}) {
  const { tab, visible, canSearchDiff, firstFile, rootRef, diffScrollerEl, searchStore } = params;
  const searchEntry = useScopedTabSearchEntry(tab.scopeKey, tab.id, searchStore);
  const diffView: PierreUnifiedDiffView | null = useMemo(
    () => (searchEntry.open && canSearchDiff && firstFile && firstFile.hunks.length > 0 ? buildPierreUnifiedDiffView(firstFile) : null),
    [canSearchDiff, firstFile, searchEntry.open],
  );
  const compiled = useMemo(
    () =>
      compileTabSearchRegex({
        query: searchEntry.open && canSearchDiff ? searchEntry.query : "",
        caseSensitive: searchEntry.caseSensitive,
        wholeWord: searchEntry.wholeWord,
        regex: searchEntry.regex,
      }),
    [canSearchDiff, searchEntry.caseSensitive, searchEntry.open, searchEntry.query, searchEntry.regex, searchEntry.wholeWord],
  );
  const searchResult = useMemo(
    () => (searchEntry.open && canSearchDiff ? findMatchesInPierreDiff(diffView, searchEntry.diffScope, compiled) : null),
    [canSearchDiff, compiled, diffView, searchEntry.diffScope, searchEntry.open],
  );
  const total = searchResult?.total ?? 0;
  const scrollerFocusRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    scrollerFocusRef.current = diffScrollerEl;
  }, [diffScrollerEl]);

  const openSearch = useCallback((sel?: string) => searchStore.getState().openSearch(tab.scopeKey, tab.id, sel), [searchStore, tab.id, tab.scopeKey]);
  const closeSearch = useCallback(() => {
    searchStore.getState().closeSearch(tab.scopeKey, tab.id);
    (diffScrollerEl ?? rootRef.current)?.focus?.({ preventScroll: true });
  }, [diffScrollerEl, rootRef, searchStore, tab.id, tab.scopeKey]);

  useReaderTabSearchHotkeys({
    hostRef: rootRef,
    returnFocusRef: scrollerFocusRef,
    enabled: visible && canSearchDiff,
    open: searchEntry.open,
    onOpen: openSearch,
    onStep: delta => searchStore.getState().stepMatch(tab.scopeKey, tab.id, delta, total),
    onToggleOption: opt => searchStore.getState().toggleOption(tab.scopeKey, tab.id, opt),
    onClose: closeSearch,
  });

  const scopeLabel = searchEntry.diffScope === "add" ? "+新增" : searchEntry.diffScope === "del" ? "−删除" : "全部";
  return { searchEntry, compiled, searchResult, total, scopeLabel, closeSearch };
}

function useDiffDetailParsedData(tab: ReaderTab, effectiveFilePath: string) {
  const rawDiffData = tab.diffData;
  const diffData = rawDiffData && isDiffContentMatchingTab(tab, rawDiffData) ? rawDiffData : null;
  const section = tab.section ?? diffData?.section ?? "unstaged";
  const isInitialLoading = tab.loadState === "loading" && !diffData;
  const isImageDiff = Boolean(
    diffData && (diffData.kind === "image" || diffData.before?.dataUrl || diffData.after?.dataUrl || diffData.before?.url || diffData.after?.url),
  );
  const isBinaryOrUnsupported = Boolean(diffData && !isImageDiff && (diffData.binary || diffData.kind === "binary" || diffData.kind === "unsupported"));
  const guardedText = useMemo(
    () => (diffData && !isImageDiff && !isBinaryOrUnsupported ? guardDiffTextLimit(diffData) : null),
    [diffData, isBinaryOrUnsupported, isImageDiff],
  );
  // 正文和统计只解析一次；正文仍展示首文件，缺少后端计数时按全部文件汇总。
  const files = useMemo(
    () => (guardedText?.diffText ? parsePierrePatchFiles(guardedText.diffText, effectiveFilePath) : []),
    [guardedText?.diffText, effectiveFilePath],
  );
  const computedStats = useMemo(() => {
    if (!diffData || isImageDiff || isBinaryOrUnsupported) return null;
    if (typeof diffData.additions === "number" || typeof diffData.deletions === "number") {
      return {
        additions: typeof diffData.additions === "number" ? diffData.additions : 0,
        deletions: typeof diffData.deletions === "number" ? diffData.deletions : 0,
      };
    }
    return countPierreDiffStats(files);
  }, [diffData, files, isBinaryOrUnsupported, isImageDiff]);
  return { diffData, section, isInitialLoading, isImageDiff, isBinaryOrUnsupported, guardedText, files, computedStats };
}

function useDiffDetailRefreshAndScroll({
  tabId,
  visible,
  isSearching,
  diffScrollerEl,
  controlsShellRef,
  controlsBarRef,
  detailBodyRef,
  onRefresh,
}: {
  readonly tabId: string;
  readonly visible: boolean;
  readonly isSearching: boolean;
  readonly diffScrollerEl: HTMLDivElement | null;
  readonly controlsShellRef: { readonly current: HTMLDivElement | null };
  readonly controlsBarRef: { readonly current: HTMLDivElement | null };
  readonly detailBodyRef: { readonly current: HTMLElement | null };
  readonly onRefresh?: () => void | Promise<unknown>;
}) {
  const isSearchingRef = useRef(isSearching);
  const visibleRef = useRef(visible);
  useLayoutEffect(() => {
    isSearchingRef.current = isSearching;
    visibleRef.current = visible;
  }, [isSearching, visible]);
  const controlsScrollRef = useRef<ReturnType<typeof createPreviewControlsScrollController> | null>(null);
  // 按 6072e9be6 恢复（LP-0271）：仅用户手动点击刷新期间禁用刷新按钮并标记 aria-busy 防重入，后台静默更新不禁用。
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const mountedRef = useRef(true);
  const manualRefreshingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleManualRefresh = useCallback(() => {
    if (!onRefresh || manualRefreshingRef.current) return;
    manualRefreshingRef.current = true;
    setManualRefreshing(true);
    void Promise.resolve(onRefresh()).finally(() => {
      manualRefreshingRef.current = false;
      if (mountedRef.current) setManualRefreshing(false);
    });
  }, [onRefresh]);

  // 按 6072e9be6 恢复（LP-0774）：变更详情控制栏直接绑定内部真实滚动容器（diffScrollerEl），避免外层 section 被 hasInnerScrollable 误判拦截。
  useEffect(() => {
    const shell = controlsShellRef.current;
    const controls = controlsBarRef.current;
    const body = diffScrollerEl ?? detailBodyRef.current;
    if (!shell || !controls || !body) return;
    const ctrl = createPreviewControlsScrollController({
      shell,
      body,
      controls,
      // 用户要求（UI-041）：收起后 shell 自身会置 inert=true，须只检测父级容器是否处于后台 inert，避免命中自身导致下滑无法恢复操作栏。
      isActive: () => visibleRef.current && !isSearchingRef.current && !shell.parentElement?.closest("[inert]"),
    });
    controlsScrollRef.current = ctrl;
    return () => {
      ctrl.dispose();
      if (controlsScrollRef.current === ctrl) controlsScrollRef.current = null;
    };
  }, [controlsBarRef, controlsShellRef, detailBodyRef, diffScrollerEl]);

  useEffect(() => {
    controlsScrollRef.current?.reset();
  }, [isSearching, tabId, visible]);

  return { manualRefreshing, handleManualRefresh };
}

export function DiffDetailView({
  tab,
  visible = true,
  searchStore = useTabSearchStore,
  hideDetailHeader = false,
  isDesktopClient = false,
  isAndroidContainer = false,
  onToggleWrapLines,
  onQuoteSelection,
  onRefresh,
}: DiffDetailViewProps) {
  const effectiveFilePath = tab.repository ? `${normalizeReaderPath(tab.repository)}/${normalizeReaderPath(tab.path)}` : tab.path;
  const { diffData, section, isInitialLoading, isImageDiff, isBinaryOrUnsupported, guardedText, files, computedStats } = useDiffDetailParsedData(
    tab,
    effectiveFilePath,
  );

  const rootRef = useRef<HTMLDivElement | null>(null);
  const controlsShellRef = useRef<HTMLDivElement | null>(null);
  const controlsBarRef = useRef<HTMLDivElement | null>(null);
  const detailBodyRef = useRef<HTMLElement | null>(null);
  const [diffScrollerEl, setDiffScrollerEl] = useState<HTMLDivElement | null>(null);
  const canSearchDiff = Boolean(diffData && !isInitialLoading && !isImageDiff && !isBinaryOrUnsupported);
  const diffSearch = useDiffTabSearchBinding({
    tab,
    visible,
    canSearchDiff,
    firstFile: files[0] ?? null,
    rootRef,
    diffScrollerEl,
    searchStore,
  });
  const isSearching = diffSearch.searchEntry.open && canSearchDiff;
  const { manualRefreshing, handleManualRefresh } = useDiffDetailRefreshAndScroll({
    tabId: tab.id,
    visible,
    isSearching,
    diffScrollerEl,
    controlsShellRef,
    controlsBarRef,
    detailBodyRef,
    onRefresh,
  });

  const displayDiffPath = displayWorkspacePath(effectiveFilePath || tab.title);
  const displayDiffBaseName = displayWorkspaceName((effectiveFilePath || tab.title || "").split(/[\\/]/).filter(Boolean).at(-1) || tab.title || "变更");
  const branchLabel = formatGitBranchLabel(diffData?.git ?? tab.changesMeta?.git);

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className="flex min-h-0 flex-1 flex-col outline-none"
      data-reader-view="diff"
      data-file-path={effectiveFilePath}
      data-diff-section={section}
    >
      {/* 第 1 层详情页头（D-Read ③）：粗体文件名 + 路径 + 分支胶囊 + 刷新按钮 */}
      {!hideDetailHeader
        ? renderDiffDetailHeader({
            displayDiffBaseName,
            displayDiffPath,
            branchLabel,
            manualRefreshing,
            hasRefresh: Boolean(onRefresh),
            onManualRefresh: handleManualRefresh,
          })
        : null}

      {/* 用户要求（2026-12-17）：变更控制栏已有确定的状态徽章，首次加载中不渲染统计或按钮骨架块；
          通过固定 min-h-[37px] 锁定行高，加载完成后平滑补入增删统计与换行按钮，保持 0px 纵向跳动。 */}
      <div
        ref={controlsShellRef}
        className="session-preview-controls shrink-0"
        style={
          {
            display: "grid",
            gridTemplateRows: "minmax(0, var(--preview-controls-rows, 1fr))",
            opacity: "var(--preview-controls-reveal, 1)",
            transition: "grid-template-rows .10s ease-out, opacity .10s ease-out",
          } as CSSProperties
        }
      >
        <div className="session-preview-controls-content min-h-0 overflow-hidden">
          <div
            ref={controlsBarRef}
            data-searching={isSearching ? "true" : "false"}
            className="session-tools-detail-controls flex min-h-[37px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-side/40 px-3 py-1 elves-tab-search-morph-host"
          >
            <div aria-hidden={isSearching ? "true" : undefined} inert={isSearching} className="elves-tab-search-normal-layer">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <Badge variant={section === "staged" ? "success" : section === "untracked" ? "info" : "warning"} size="sm">
                  {formatDiffSectionLabel(section)}
                </Badge>
                {tab.repository ? (
                  <Badge variant="neutral" size="sm">
                    {tab.repository}
                  </Badge>
                ) : null}
                {!isInitialLoading && computedStats ? (
                  <span className="session-tools-diff-stats font-mono text-[0.78571rem] tabular-nums">
                    <span className="session-tools-additions text-success-text">+{computedStats.additions}</span>
                    <span className="session-tools-deletions text-danger-text">−{computedStats.deletions}</span>
                  </span>
                ) : null}
              </div>

              {/* 用户要求：标签页打开的文件与变更详情统一去除「复制路径」按钮，变更控制栏右侧仅保留换行按钮（与 v0.1.3 基线一致）。 */}
              {/* 按 UIP-0335 保留新版可见文案「换行」，按 6072e9be6 恢复（LP-0774）补齐 aria-label / title="切换差异自动换行"。 */}
              <div className="flex shrink-0 items-center gap-1.5">
                {!isInitialLoading && !isImageDiff && !isBinaryOrUnsupported ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    compact
                    aria-label="切换差异自动换行"
                    title="切换差异自动换行"
                    aria-pressed={tab.wrapLines}
                    onClick={onToggleWrapLines}
                    className={cn("h-7 min-h-7 min-w-0 px-2", tab.wrapLines && "border-line-heavy bg-hover text-fg")}
                  >
                    换行
                  </Button>
                ) : null}
              </div>
            </div>

            {canSearchDiff ? (
              <TabSearchD1Layer
                entry={diffSearch.searchEntry}
                total={diffSearch.total}
                error={diffSearch.compiled.error}
                placeholder="搜索当前变更…"
                scopeAction={{
                  label: diffSearch.scopeLabel,
                  title: "点击切换范围：全部 / +新增 / −删除",
                  active: diffSearch.searchEntry.diffScope !== "all",
                  onClick: () => searchStore.getState().cycleDiffScope(tab.scopeKey, tab.id),
                }}
                onQueryChange={q => searchStore.getState().setQuery(tab.scopeKey, tab.id, q)}
                onToggleOption={opt => searchStore.getState().toggleOption(tab.scopeKey, tab.id, opt)}
                onStep={delta => searchStore.getState().stepMatch(tab.scopeKey, tab.id, delta, diffSearch.total)}
                onClose={diffSearch.closeSearch}
              />
            ) : null}
          </div>
        </div>
      </div>

      {/* 按 6072e9be6 恢复（LP-0778）：旧位置 assets/harness/session-tools/changes-views.js:641,667,688，有缓存失败或目录变化时明确提示。 */}
      {tab.errorMessage && diffData ? (
        <p
          role="status"
          data-diff-cache-notice="true"
          className="session-tools-status session-tools-cache-note m-0 shrink-0 border-b border-line bg-side/40 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-warning-text"
        >
          {tab.errorMessage}
        </p>
      ) : null}

      {/* 用户要求：二进制/不支持类型已在下方 StateBlock 展示完整原因，此处不再渲染重复的顶部描述横幅；仅文本截断与图片差异提示保留顶部告警条。 */}
      {guardedText?.noticeMessage || (isImageDiff && (diffData?.truncated || diffData?.message)) ? (
        <div
          role="status"
          data-diff-truncated={guardedText?.truncated || diffData?.truncated ? "true" : undefined}
          className="shrink-0 border-b border-line bg-side/40 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-warning-text"
        >
          {guardedText?.noticeMessage || diffData?.message || "文件较大，差异或预览已截断。"}
        </div>
      ) : null}

      {/* 用户要求：变更详情正文区不保留四周外边距，文本 Diff 平铺贴边；骨架屏、图片对比与空态/错误态各自维护自身内边距。 */}
      {/* 按 6072e9be6 恢复（LP-0774）：旧位置 assets/harness/session-tools/changes-pages.js:134-135，正文容器声明 aria-label="文件差异"。 */}
      <section ref={detailBodyRef} aria-label="文件差异" className="session-tools-detail relative flex min-h-0 flex-1 flex-col">
        <div className="relative flex min-h-0 flex-1 flex-col">
          {isInitialLoading ? (
            <DiffDetailSkeleton />
          ) : tab.loadState === "error" && !diffData ? (
            <StateStage className="px-4">
              <StateBlock
                kind="error"
                title="无法读取文件差异"
                description={tab.errorMessage || formatMissingChangeMessage(tab.changesMeta, { path: tab.path, repository: tab.repository })}
                actions={
                  onRefresh ? (
                    // 按 6072e9be6 恢复（LP-0781）：旧位置 assets/harness/session-tools/changes-views.js:693-698
                    <Button variant="secondary" size="sm" aria-label="重新读取该文件差异" disabled={manualRefreshing} onClick={handleManualRefresh}>
                      重试
                    </Button>
                  ) : undefined
                }
              />
            </StateStage>
          ) : !diffData ? (
            <StateStage className="px-4">
              <StateBlock
                kind="empty"
                title="暂无差异数据"
                description={formatMissingChangeMessage(tab.changesMeta, { path: tab.path, repository: tab.repository })}
              />
            </StateStage>
          ) : isImageDiff ? (
            <ImageDiffPreviewer
              filePath={effectiveFilePath}
              diffData={diffData}
              visible={visible}
              isDesktopClient={isDesktopClient}
              isAndroidContainer={isAndroidContainer}
            />
          ) : isBinaryOrUnsupported ? (
            <StateStage className="px-4">
              <StateBlock
                kind="empty"
                title={diffData.kind === "unsupported" ? "该文件类型暂不支持预览。" : "二进制文件，无法进行文本比较。"}
                description={diffData.message || (diffData.truncated ? "文件较大，差异或预览已截断。" : undefined)}
              />
              {renderDiffNonTextMetadata(diffData)}
            </StateStage>
          ) : (
            <>
              <VirtualizedDiffView
                filePath={effectiveFilePath}
                section={section}
                repository={tab.repository}
                sourceThreadId={tab.sourceThreadId}
                diffText={guardedText?.diffText ?? diffData.diffText}
                fileDiff={files[0] ?? null}
                wrapLines={tab.wrapLines}
                targetLine={tab.line}
                visible={visible}
                searchOpen={isSearching}
                searchResult={diffSearch.searchResult}
                searchActiveIndex={diffSearch.searchEntry.activeIndex}
                searchRevealSeq={diffSearch.searchEntry.revealSeq}
                onQuoteSelection={onQuoteSelection}
                onScrollerRef={setDiffScrollerEl}
                className="min-h-0 flex-1"
              />
              <MatchTickRail visible={visible && isSearching} ticks={diffSearch.searchResult?.ticks ?? []} activeIndex={diffSearch.searchEntry.activeIndex} />
            </>
          )}
        </div>
      </section>
    </div>
  );
}
