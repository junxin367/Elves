import { Button, Icon, MobileScreen, cn } from "@elves/ui";
import { type ReactNode, useRef } from "react";
import { RemoteBackgroundMirrorLayer } from "../shell/RemoteBackgroundMirrorLayer";
import { formatSubagentsSummaryLabel } from "./ReaderExtensionViews";
import { type ReaderTab, displayWorkspaceName, displayWorkspacePath, formatGitBranchLabel } from "./readerStore";

function MobileReaderScreenPane({
  open,
  scopeKey,
  activeTab: incomingTab,
  layer,
  suspended = false,
  onBack,
  onRefresh,
  renderTab,
  renderHtmlPreview,
  className,
}: {
  readonly open: boolean;
  readonly scopeKey: string | null;
  readonly activeTab: ReaderTab | null;
  readonly layer: "list" | "detail";
  readonly suspended?: boolean;
  readonly onBack: () => void;
  readonly onRefresh?: () => void;
  readonly renderTab: (scopeKey: string, tab: ReaderTab, visible: boolean) => ReactNode;
  readonly renderHtmlPreview: (scopeKey: string, tab: ReaderTab) => ReactNode;
  readonly className?: string;
}) {
  // 退场 165ms 期间保留最后一次有效快照，防止 open 切为 false 时整页变空壳滑出（对准基线 .session-tools-screen / .session-tools-file-screen）。
  const lastSnapshotRef = useRef<{ readonly scopeKey: string; readonly tab: ReaderTab } | null>(null);
  if (open && scopeKey && incomingTab) {
    lastSnapshotRef.current = { scopeKey, tab: incomingTab };
  }
  const renderScopeKey = open && scopeKey ? scopeKey : (lastSnapshotRef.current?.scopeKey ?? scopeKey);
  const activeTab = open && incomingTab ? incomingTab : (lastSnapshotRef.current?.tab ?? incomingTab);

  // 按 v0.1.3 基线还原（手机连带 UIP-0324 / UIP-0346，对齐 S-mobile-READER-003/006 与 style.css:3379-3392）并同步 UIP-0333 根目录文件名去重与 UIP-0359/0363 单页头定制：
  // 1) 文件列表标题固定「文件」+ 工作区路径 + Git 分支胶囊，不挂载刷新按钮；
  // 2) 变更列表与 Diff 详情补回工作区/父目录路径并将带图标的 Git 分支胶囊移至第二行路径行；
  // 3) 文件详情根目录文件（路径与文件名相同）省略第二行重复路径，不加回 Git 分支；
  // 4) 子智能体列表在顶栏第二行展示计数摘要（如「55 已完成」，对齐 S-mobile-READER-009 与 subagent-views.js:724,912），与后台任务列表共由外层单顶栏承载无框刷新与返回，消除双页头；
  // 5) 顶栏维持 48px 最小高度、padding-block 3px、padding-inline 12px 8px、gap 6px，32×32 刷新按钮与 48×32 返回按钮严格等高。
  const headingTitle =
    activeTab?.kind === "files"
      ? "文件"
      : activeTab?.kind === "changes"
        ? "变更"
        : activeTab?.kind === "subagents"
          ? "子智能体"
          : activeTab?.kind === "records"
            ? "后台任务"
            : activeTab?.kind === "task"
              ? "任务详情"
              : activeTab?.kind === "file" || activeTab?.kind === "diff" || activeTab?.kind === "html-preview"
                ? displayWorkspaceName((activeTab.path || activeTab.title || "").split(/[\\/]/).filter(Boolean).at(-1) || activeTab.title || "文件")
                : (activeTab?.title ?? "工作区");

  const headingSubtitle = (() => {
    if (!activeTab) return "";
    if (activeTab.kind === "files") {
      const subPath = activeTab.filesMeta?.path ?? activeTab.path;
      const raw = activeTab.filesMeta?.root ? (subPath ? `${activeTab.filesMeta.root}/${subPath}` : activeTab.filesMeta.root) : subPath || "当前会话工作目录";
      return displayWorkspacePath(raw);
    }
    if (activeTab.kind === "changes") {
      return displayWorkspacePath(activeTab.changesMeta?.root || "当前会话工作目录");
    }
    if (activeTab.kind === "subagents") {
      const snap = activeTab.subagentsData;
      const activeCount = snap?.subagents?.length ?? 0;
      const completedCount = Math.max(snap?.completedSubagents?.length ?? 0, snap?.completedSubagentCount ?? 0);
      return formatSubagentsSummaryLabel(activeCount, completedCount);
    }
    if (activeTab.kind === "diff") {
      const parts = String(activeTab.path || "").split(/[\\/]/);
      parts.pop();
      const dir = displayWorkspacePath(parts.join("/")) || "项目根目录";
      return activeTab.repository ? `${displayWorkspacePath(activeTab.repository)} / ${dir}` : dir;
    }
    if (activeTab.kind === "file" || activeTab.kind === "html-preview") {
      const displayPath = displayWorkspacePath(activeTab.path || "");
      const normalized = displayPath.replace(/^(?:\.[\\/])+/u, "");
      return displayPath && normalized !== headingTitle ? displayPath : "";
    }
    return "";
  })();

  const branchInfo =
    activeTab?.kind === "files"
      ? activeTab.filesMeta?.git
      : activeTab?.kind === "changes"
        ? activeTab.changesMeta?.git
        : activeTab?.kind === "diff"
          ? (activeTab.diffData?.git ?? activeTab.changesMeta?.git)
          : null;
  const branchLabel = formatGitBranchLabel(branchInfo);
  const branchTitle = branchLabel ? (branchInfo?.branch === branchLabel ? `当前分支：${branchLabel}` : branchLabel) : "";

  return (
    <MobileScreen
      open={open}
      onClose={onBack}
      showBackButton={false}
      closeOnEscape={!suspended}
      ariaLabel={headingTitle}
      className={cn("isolate overflow-hidden", suspended && "subagents-mobile-suspended pointer-events-none", className)}
      bodyClassName="overflow-hidden"
    >
      {/* 手机独立工具/阅读器全屏覆盖层保留不透明 var(--bg) 阻隔底层会话，并在隔离层叠上下文内镜像同一背景图 */}
      <RemoteBackgroundMirrorLayer dataSlot="mobile-reader-background" />
      {/* 手机整页头栏（对齐 style.css:3379-3392）：min-h 48px、上下 3px、左 12px / 右 8px、gap 6px，左双行标题/路径+分支，右按页承接 32×32 刷新与 48×32 返回 */}
      <header
        data-slot="mobile-reader-header"
        inert={suspended ? true : undefined}
        className="session-tools-heading flex min-h-[48px] shrink-0 items-center justify-between gap-[6px] border-b border-line bg-[color-mix(in_srgb,var(--bg)_72%,transparent)] py-[3px] pr-2 pl-3 [[data-has-background=true]_&]:backdrop-blur-[10px]"
      >
        <div className="session-tools-heading-copy flex min-w-0 flex-1 flex-col gap-[3px]">
          <h1 className="m-0 min-w-0 truncate text-[0.85714rem] leading-[normal] font-semibold text-fg">{headingTitle}</h1>
          {headingSubtitle || branchLabel ? (
            <div className="session-tools-heading-location flex min-h-0 min-w-0 items-center gap-[6px] text-[0.64286rem] leading-[normal]">
              {headingSubtitle ? (
                <span title={headingSubtitle} className="session-tools-heading-path min-w-0 flex-[0_1_auto] truncate text-fg-secondary">
                  {headingSubtitle}
                </span>
              ) : null}
              {branchLabel ? (
                <span
                  title={branchTitle}
                  aria-label={branchTitle}
                  className="workspace-branch inline-flex min-w-0 max-w-[45%] flex-none items-center gap-1 rounded-[5px] border border-line bg-side px-1 py-0 align-middle whitespace-nowrap text-[length:inherit] leading-none text-fg"
                >
                  <span aria-hidden="true" className="workspace-branch-icon inline-flex h-[0.75em] w-[0.75em] shrink-0 items-center justify-center text-muted">
                    <Icon name="gitBranch" size="100%" className="h-full w-full" />
                  </span>
                  <span className="workspace-branch-label min-w-0 truncate">{branchLabel}</span>
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-[6px]">
          {onRefresh
            ? (() => {
                // 按 v0.1.3 基线还原（UIP-0351 手机连带）：移动端顶栏刷新按钮 title 与 aria-label 统一按页签类型展示。
                const refreshLabel =
                  activeTab?.kind === "changes"
                    ? "刷新变更"
                    : activeTab?.kind === "diff"
                      ? "刷新当前差异"
                      : activeTab?.kind === "subagents"
                        ? "刷新子智能体列表"
                        : activeTab?.kind === "records"
                          ? "刷新后台任务记录"
                          : "刷新";
                return (
                  <Button
                    variant="plain"
                    size="sm"
                    iconOnly
                    aria-label={refreshLabel}
                    title={refreshLabel}
                    onClick={onRefresh}
                    className="session-tools-refresh h-8 w-8 min-h-8 min-w-8 shrink-0 border-0 bg-transparent text-fg-secondary hover:enabled:text-fg"
                  >
                    <Icon name="refresh" size={16} />
                  </Button>
                );
              })()
            : null}
          <Button
            variant="ghost"
            size="sm"
            compact
            onClick={onBack}
            className="session-tools-back h-8 min-h-8 min-w-[48px] px-[5px] text-[length:var(--control-font-size-sm,12px)] font-medium text-fg"
          >
            返回
          </Button>
        </div>
      </header>

      <div
        key={activeTab ? `mobile-${layer}::${activeTab.id}` : `mobile-${layer}::empty`}
        data-mobile-stack-layer={layer}
        inert={suspended ? true : undefined}
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {renderScopeKey && activeTab
          ? activeTab.kind === "html-preview"
            ? renderHtmlPreview(renderScopeKey, activeTab)
            : renderTab(renderScopeKey, activeTab, open && !suspended)
          : null}
      </div>
    </MobileScreen>
  );
}

/**
 * 手机端双层独立整页栈（用户要求 2026-12-18 13:46 对准基线 #session-tools-screen z-500 与 #session-tools-file-screen z-501）：
 * - 第一层承载一级列表（变更/文件/后台任务/子智能体）或直达详情页，从右侧 100% 推入（220ms）/ 推出（165ms）；
 * - 从列表进入二级详情（Diff/文件/HTML预览/任务详情/子智能体详情）时，第一层保持可见垫底（仅置 inert 保活滚动与搜索状态），
 *   第二层作为独立 MobileScreen 从右侧 100% 滑入覆盖，返回时向右 100% 滑出丝滑露出底层列表。
 */
export function MobileReaderOverlay({
  open,
  scopeKey,
  activeTab,
  parentListTab,
  onBack,
  onRefreshTab,
  renderTab,
  renderHtmlPreview,
}: {
  readonly open: boolean;
  readonly scopeKey: string | null;
  readonly activeTab: ReaderTab | null;
  readonly parentListTab: ReaderTab | null;
  readonly onBack: () => void;
  readonly onRefreshTab?: (tab: ReaderTab) => (() => void) | undefined;
  readonly renderTab: (scopeKey: string, tab: ReaderTab, visible: boolean) => ReactNode;
  readonly renderHtmlPreview: (scopeKey: string, tab: ReaderTab) => ReactNode;
}) {
  const hasDetailLayer = Boolean(open && parentListTab && activeTab);
  const baseTab = hasDetailLayer ? parentListTab : activeTab;
  const detailTab = hasDetailLayer ? activeTab : null;

  return (
    <>
      <MobileReaderScreenPane
        open={open}
        scopeKey={scopeKey}
        activeTab={baseTab}
        layer="list"
        suspended={hasDetailLayer}
        onBack={onBack}
        onRefresh={baseTab && onRefreshTab ? onRefreshTab(baseTab) : undefined}
        renderTab={renderTab}
        renderHtmlPreview={renderHtmlPreview}
      />
      <MobileReaderScreenPane
        open={hasDetailLayer}
        scopeKey={scopeKey}
        activeTab={detailTab}
        layer="detail"
        onBack={onBack}
        onRefresh={detailTab && onRefreshTab ? onRefreshTab(detailTab) : undefined}
        renderTab={renderTab}
        renderHtmlPreview={renderHtmlPreview}
        className="session-tools-file-screen z-[calc(var(--z-modal,500)+1)]"
      />
    </>
  );
}
